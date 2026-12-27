#!/usr/bin/env python3
"""gha-input-injection gate (CWE-78): untrusted expressions must not reach run: script text.

Blocks Write/Edit/MultiEdit to GitHub Actions workflow and composite-action
files whose prospective content interpolates `${{ inputs.* }}` or
`${{ github.event.* }}` directly into `run:` shell text, or evals a variable
assigned from such an expression. WARNs on `${{ steps.*.outputs.* }}` in run
text (attacker-influenced via branch names / commit messages, but commonly
benign) and stays silent about the same expressions in `env:` / `with:` values
— that indirection is exactly the prescribed fix:

    - name: approved op            - name: approved op (safe)
      env:                           run: echo "${{ inputs.parameters }}"   # BLOCKED
        PARAMS: ${{ inputs.parameters }}
      run: |
        [[ "$PARAMS" =~ ^[a-z0-9_ -]+$ ]] || exit 1
        echo "$PARAMS"

Verified origin: platform pentest 2026-12-27 — the largest finding class
(`PARAMS='${{ inputs.parameters }}'` in ops-approved-operations.yml,
`eval $PLAN_CMD` in iac-terraform-cicd.yml, `eval $SYNC_CMD` in the s3-upload
composite action, and ~40 sibling workflows).
"""
from __future__ import annotations

import json
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from pentest_common import emit, iter_run_blocks, proposed_content, target_path  # noqa: E402

WRITE_OPS = {"Write", "Edit", "MultiEdit", "write", "edit", "multiedit"}

# Untrusted expression roots inside run: text → hard block.
BLOCKED_EXPR_RE = re.compile(r"\$\{\{\s*(inputs\.|github\.event)", re.IGNORECASE)
# Attacker-influenced but frequently benign → warn only.
WARN_EXPR_RE = re.compile(r"\$\{\{\s*(steps\.[A-Za-z0-9_-]+\.outputs\.|matrix\.)", re.IGNORECASE)

ASSIGN_RE = re.compile(r"^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$")
EVAL_RE = re.compile(r"(?:^|[\s;&(])eval\s+")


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


def scan(content: str) -> tuple[list[str], list[str]]:
    """Return (blocked descriptions, warn descriptions) for run: script text."""
    blocked: list[str] = []
    warned: list[str] = []
    for block in iter_run_blocks(content):
        untrusted_vars: dict[str, str] = {}
        block_lines = [text for _, text in block]
        # First pass: variables assigned from untrusted expressions.
        for text in block_lines:
            m = ASSIGN_RE.match(text)
            if m and BLOCKED_EXPR_RE.search(m.group(2)):
                untrusted_vars[m.group(1)] = m.group(2).strip()[:60]
        for lineno, text in block:
            stripped = text.strip()
            if stripped.startswith("#"):
                continue
            for m in BLOCKED_EXPR_RE.finditer(text):
                blocked.append(
                    f"line {lineno + 1}: untrusted ${{{{ {m.group(1)}… }}}} "
                    "interpolated into run: script text"
                )
            for m in WARN_EXPR_RE.finditer(text):
                warned.append(
                    f"line {lineno + 1}: ${{{{ {m.group(1)}… }}}} in run: script text"
                )
            em = EVAL_RE.search(text)
            if em:
                tail = text[em.end():]
                for vm in re.finditer(r"\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?", tail):
                    var = vm.group(1)
                    if var in untrusted_vars:
                        blocked.append(
                            f"line {lineno + 1}: eval of ${var}, which is assigned "
                            f"from an untrusted expression ({untrusted_vars[var]})"
                        )
    return blocked, warned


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
    blocked, warned = scan(content)
    if not blocked and not warned:
        emit(True, "no untrusted expression reaches run: script text")
    fix = (
        "  Fix: pass the input through a step-level env: mapping and reference it\n"
        "  quoted in the script; validate against an allowlist regex before any\n"
        "  second-order use (eval, psql, kubectl):\n"
        "      env:\n"
        "        PARAMS: ${{ inputs.parameters }}\n"
        "      run: |\n"
        "        [[ \"$PARAMS\" =~ ^[a-z0-9_ -]+$ ]] || exit 1"
    )
    if blocked:
        lines = [
            "gha-input-injection gate (CWE-78): workflow inputs must not reach shell text.",
            *(f"  BLOCKED {b}" for b in dict.fromkeys(blocked)),
            fix,
        ]
        emit(False, "\n".join(lines))
    lines = [
        "gha-input-injection gate WARNING:",
        *(f"  {w}" for w in dict.fromkeys(warned)),
        "  step/matrix outputs can be attacker-influenced; prefer the same env: indirection.",
    ]
    emit(True, "\n".join(lines))


if __name__ == "__main__":
    main()
