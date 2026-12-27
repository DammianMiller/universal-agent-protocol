#!/usr/bin/env python3
"""sql-interpolation gate (CWE-89): untrusted values must not reach psql -c strings.

Blocks Write/Edit/MultiEdit to GitHub Actions workflow/action files whose
prospective content builds a `psql` command string from a shell variable that
was assigned from an UNTRUSTED source (a `${{ inputs.* }}`/`${{ github.event.* }}`
expression, or a `jq -r` extraction of a workflow input/payload) and passes it
to `psql -c`/`--command` — unless the variable was validated against a strict
allowlist regex (`[[ "$VAR" =~ ^...$ ]]`) earlier in the same run block.

The prescribed fix: allowlist-validate the value (or use `psql -v` with
`format('%I', ...)` / `%L` inside the SQL), never interpolate raw input into a
superuser SQL string.

Verified origin: platform pentest 2026-12-27 — `vacuum_type`, `usename`,
`service_role`, `app_role`, `table_name`, `db_user` extracted from workflow
input JSON via jq and interpolated into psql superuser commands across
dr-operations.yml, cd-postgres-spock.yml, db-postgres-replication.yml and
ops-approved-operations.yml.
"""
from __future__ import annotations

import json
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from pentest_common import emit, iter_run_blocks, proposed_content, target_path  # noqa: E402

WRITE_OPS = {"Write", "Edit", "MultiEdit", "write", "edit", "multiedit"}

BLOCKED_EXPR_RE = re.compile(r"\$\{\{\s*(inputs\.|github\.event)", re.IGNORECASE)
# jq extraction of workflow-provided JSON (ops payloads): untrusted by construction.
UNTRUSTED_JQ_RE = re.compile(
    r"jq\s+(?:-\w+\s+)*-r?\s*['\"]\s*\.(?:parameters|inputs|payload|client_payload)\b"
)
ASSIGN_RE = re.compile(r"^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$")
VALIDATE_RE = re.compile(
    r"\[\[\s*\"\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?\"?\s+(?:=~|==)\s+\^"
)
PSQL_C_RE = re.compile(r"psql\b[^#\n]*?(?:-c|--command)\s*")
VAR_IN_ARG_RE = re.compile(r"\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?")


def is_gha_file(path: str) -> bool:
    p = Path(path)
    parts = p.parts
    if ".github" not in parts:
        return False
    if p.name in ("action.yml", "action.yaml"):
        return True
    return (
        len(parts) > 2
        and parts[parts.index(".github") + 1] == "workflows"
        and p.suffix in (".yml", ".yaml")
    )


def scan(content: str) -> list[str]:
    """Descriptions of unvalidated untrusted variables reaching psql -c."""
    blocked: list[str] = []
    for block in iter_run_blocks(content):
        untrusted: dict[str, str] = {}
        validated: set[str] = set()
        texts = [text for _, text in block]
        for text in texts:
            m = ASSIGN_RE.match(text)
            if not m:
                continue
            var, val = m.group(1), m.group(2)
            if BLOCKED_EXPR_RE.search(val) or UNTRUSTED_JQ_RE.search(val):
                untrusted[var] = val.strip()[:60]
            # `VAR=$(jq -r ...)` command substitution is covered by ASSIGN_RE above.
            elif UNTRUSTED_JQ_RE.search(val) or BLOCKED_EXPR_RE.search(val):
                untrusted[var] = val.strip()[:60]
        for lineno, text in block:
            for vm in VALIDATE_RE.finditer(text):
                validated.add(vm.group(1))
            pm = PSQL_C_RE.search(text)
            if not pm:
                continue
            tail = text[pm.end():]
            for vm in VAR_IN_ARG_RE.finditer(tail):
                var = vm.group(1)
                if var in untrusted and var not in validated:
                    blocked.append(
                        f"line {lineno + 1}: psql -c interpolates ${var}, assigned from "
                        f"untrusted input ({untrusted[var]}) with no allowlist validation"
                    )
    return blocked


def main() -> None:
    import argparse
    p = argparse.ArgumentParser()
    p.add_argument("--operation", required=True)
    p.add_argument("--args", default="{}")
    ns = p.parse_args()
    try:
        args = json.loads(ns.args)
    except json.JSONDecodeError:
        args = {}
    op, args = ns.operation, args
    if op not in WRITE_OPS:
        emit(True, "not a file-write operation")
    target = target_path(args)
    if not is_gha_file(target):
        emit(True, "not a GitHub Actions workflow/action file")
    content = proposed_content(op, args)
    if not content:
        emit(True, "no proposed content to scan")
    blocked = scan(content)
    if not blocked:
        emit(True, "no untrusted interpolation reaches psql command strings")
    lines = [
        "sql-interpolation gate (CWE-89): workflow input reaches psql unvalidated:",
        *(f"  BLOCKED {b}" for b in dict.fromkeys(blocked)),
        "  Fix: allowlist-validate before use —",
        '      USNAME=$(jq -r \'.parameters.usename\' <<<"$PARAMS")',
        '      [[ "$USNAME" =~ ^[a-z_][a-z0-9_]*$ ]] || exit 1',
        "      psql -U postgres -c \"REASSIGN OWNED BY \"$USNAME\" TO ...\"",
        "  or bind with psql -v + format('%I', ...) / %L — never interpolate raw input",
        "  into a superuser SQL string.",
    ]
    emit(False, "\n".join(lines))


if __name__ == "__main__":
    main()
