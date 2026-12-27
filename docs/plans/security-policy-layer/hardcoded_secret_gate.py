#!/usr/bin/env python3
"""hardcoded-secret gate (CWE-798/532): no new secret literals enter the tree.

Blocks Write/Edit/MultiEdit whose prospective content — and `git commit` whose
STAGED diff — introduces a high-confidence secret literal:

  - long literals assigned to secret-named keys (password/secret/token/
    api_key/client_secret/masterkey/...), with an entropy floor
  - known credential prefixes (AKIA/ASIA, ghp_/gho_/github_pat_, dop_v1_,
    DO00, sk-, xox*, AIza, glpat-, shpat_)
  - k8s Secret `data:`/`stringData:` blobs and `last-applied-configuration`
    annotations carrying secret material
  - connection strings with embedded credentials (postgres://user:pass@...)

Placeholders (`${VAR}`, `<PASSWORD>`, `REDACTED`, `***`) pass. Existing debt is
frozen in `.uap/secret-baseline.json` (content fingerprints — position-
independent): only NEW or previously-unseen occurrences block. Regenerate the
baseline deliberately (reviewer sign-off):

    python3 hardcoded_secret_gate.py --baseline-update <repo-root>

Escape hatch: UAP_SECRET_GATE_OFF=1 in the launch environment; setting it
INLINE in the mediated command is rejected (self-attestation, CWE-284).

Verified origin: platform pentest 2026-12-27 — `AWS_SECRET_ACCESS_KEY="LDEw9…"`
committed in infra/terraform/*.sh, OpenObserve admin passwords, DO Spaces keys,
the committed openobserve-backup-20260115/secrets-metadata/ directory, pgcat
ConfigMaps, and `password-checksum` annotations on SealedSecrets.
"""
from __future__ import annotations

import json
import os
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from pentest_common import (  # noqa: E402
    emit, fingerprint, git_tracked_files, inline_override_in_command,
    proposed_content, shannon_entropy, target_path,
)

WRITE_OPS = {"Write", "Edit", "MultiEdit", "write", "edit", "multiedit"}
OVERRIDE_VARS = ("UAP_SECRET_GATE_OFF",)
BASELINE_REL = ".uap/secret-baseline.json"

SECRET_KEY_RE = re.compile(
    r"(?i)(?:^|[^A-Za-z0-9])(?:pass(?:word|wd)|secret|token|api[_-]?key|apikey|"
    r"access[_-]?key|secret[_-]?access[_-]?key|client[_-]?secret|master[_-]?key|"
    r"private[_-]?key|auth[_-]?token|db[_-]?pass(?:word)?|admin[_-]?pass(?:word)?)"
    r"[\"']?\s*[:=]\s*[\"']?([^\s\"'#,;)}]{10,})"
)
KNOWN_PREFIX_RE = re.compile(
    r"\b(?:AKIA[0-9A-Z]{16}|ASIA[0-9A-Z]{16}|ghp_[A-Za-z0-9]{30,}|gho_[A-Za-z0-9]{30,}|"
    r"github_pat_[A-Za-z0-9_]{20,}|dop_v1_[a-f0-9]{60,}|DO00[A-Za-z0-9]{28,32}|"
    r"sk-[A-Za-z0-9_-]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_\-]{35}|"
    r"glpat-[A-Za-z0-9_\-]{20,}|shpat_[A-Za-z0-9]{20,})"
)
CONN_STRING_RE = re.compile(
    r"\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|rediss|amqps?)://"
    r"[^\s:/@]+:([^\s@]{6,})@"
)
B64_ENTRY_RE = re.compile(r"^\s+[\w.\-/]+:\s*([A-Za-z0-9+/]{16,}={0,2})\s*$")
KIND_SECRET_RE = re.compile(r"^\s*kind:\s*Secret\b", re.MULTILINE)
SECRET_DATA_KEY_RE = re.compile(r"^\s+(?:stringData|data):\s*$")
LAST_APPLIED_RE = re.compile(r"last-applied-configuration", re.IGNORECASE)
SECRET_JSON_KEY_RE = re.compile(r"\"[^\"]*(?:passw|secret|token|apikey|api_key)[^\"]*\"", re.IGNORECASE)

PLACEHOLDER_RE = re.compile(
    r"^(?:\$\{[^}]*\}|\$[A-Za-z_][A-Za-z0-9_]*|<[^>]+>|\{[^}]+\}|%[A-Za-z_(][^\s)]*|"
    r"REDACTED|\*+|x+|X+|nil|null|true|false|none|__)$",
    re.IGNORECASE,
)
HEX_DIGEST_RE = re.compile(r"^[0-9a-f]{32,}$", re.IGNORECASE)

# Test-fixture and example trees: fake secrets are the point there.
SKIP_DIR_PARTS = {"tests", "test", "__tests__", "fixtures", "testdata", "evals"}
SKIP_FILE_RE = re.compile(r"(?:\.test\.|\.spec\.|_test\.|test_)", re.IGNORECASE)


def _scan_line(line: str) -> list[tuple[str, str]]:
    """(kind, matched-value) findings for one line."""
    out: list[tuple[str, str]] = []
    if line.lstrip().startswith("#"):
        return out
    for m in KNOWN_PREFIX_RE.finditer(line):
        out.append(("known-prefix", m.group(0)))
    cm = CONN_STRING_RE.search(line)
    if cm:
        out.append(("conn-string", cm.group(0)[:60]))
    km = SECRET_KEY_RE.search(line)
    if km:
        val = km.group(1)
        if not PLACEHOLDER_RE.match(val) and not val.startswith("${"):
            if KNOWN_PREFIX_RE.search(val) or (
                len(val) >= 12
                and shannon_entropy(val) >= 3.0
                and not HEX_DIGEST_RE.match(val)
            ):
                out.append(("secret-literal", val[:40]))
    if LAST_APPLIED_RE.search(line):
        low = line.lower()
        if ('"stringData"' in low or '"data"' in low) and SECRET_JSON_KEY_RE.search(line):
            out.append(("last-applied-secret", "annotation"))
    return out


def scan(content: str) -> list[tuple[int, str, str]]:
    """(lineno, kind, matched) findings, including k8s Secret data blobs."""
    out: list[tuple[int, str, str]] = []
    lines = content.split("\n")
    in_secret_data = False
    secret_data_indent = 0
    saw_kind_secret = bool(KIND_SECRET_RE.search(content))
    for i, line in enumerate(lines):
        for kind, matched in _scan_line(line):
            out.append((i, kind, matched))
        if saw_kind_secret:
            if in_secret_data:
                indent = len(line) - len(line.lstrip(" "))
                if line.strip() and indent <= secret_data_indent:
                    in_secret_data = False
                else:
                    bm = B64_ENTRY_RE.match(line)
                    if bm and shannon_entropy(bm.group(1)) >= 3.5:
                        out.append((i, "k8s-secret-blob", bm.group(1)[:40]))
            elif SECRET_DATA_KEY_RE.match(line):
                in_secret_data = True
                secret_data_indent = len(line) - len(line.lstrip(" "))
    return out


# --- baseline ratchet + commit-time scan (appended below) ---

def load_baseline(root: Path) -> dict:
    try:
        data = json.loads((root / BASELINE_REL).read_text())
        if isinstance(data, dict) and isinstance(data.get("fingerprints"), dict):
            return data["fingerprints"]
    except Exception:  # noqa: BLE001
        pass
    return {}


def rel_of(root: Path, path: Path | None) -> str:
    if path is None:
        return "<unsaved>"
    try:
        return str(path.resolve().relative_to(root.resolve()))
    except ValueError:
        return str(path)


def unknown_findings(root: Path, rel: str, findings: list[tuple[int, str, str]]) -> list[tuple[int, str, str]]:
    known = set(load_baseline(root).get(rel, []))
    return [
        (ln, kind, matched)
        for (ln, kind, matched) in findings
        if fingerprint(rel, kind, matched) not in known
    ]


def build_baseline(root: Path) -> None:
    """Scan all git-tracked files and freeze current findings as known debt."""
    fps: dict[str, list[str]] = {}
    for path in git_tracked_files(root):
        parts = {p.lower() for p in path.parts}
        if parts & SKIP_DIR_PARTS or SKIP_FILE_RE.search(path.name):
            continue
        try:
            content = path.read_text()
        except Exception:  # noqa: BLE001
            continue
        rel = rel_of(root, path)
        for _, kind, matched in scan(content):
            fps.setdefault(rel, []).append(fingerprint(rel, kind, matched))
    dest = root / BASELINE_REL
    dest.parent.mkdir(parents=True, exist_ok=True)
    dest.write_text(json.dumps({"version": 1, "fingerprints": fps}, indent=1))
    total = sum(len(v) for v in fps.values())
    print(json.dumps({"written": str(dest), "files": len(fps), "findings": total}))


# --- staged-diff scan (appended below) ---

def scan_staged_diff(root: Path) -> dict[str, list[tuple[int, str, str]]]:
    """Findings on ADDED lines of the staged diff, for commit-time gating."""
    import subprocess
    r = subprocess.run(
        ["git", "-C", str(root), "diff", "--cached", "-U0"],
        capture_output=True, text=True, timeout=10,
    )
    if r.returncode != 0:
        return {}
    out: dict[str, list[tuple[int, str, str]]] = {}
    cur: str | None = None
    lineno = 0
    for line in r.stdout.split("\n"):
        if line.startswith("+++ b/"):
            cur = line[6:]
        elif line.startswith("@@"):
            m = re.search(r"\+(\d+)", line)
            lineno = int(m.group(1)) if m else 0
        elif line.startswith("+") and cur:
            for _, kind, matched in scan(line[1:]):
                out.setdefault(cur, []).append((lineno, kind, matched))
            lineno += 1
    return out


# --- CLI entry (appended below) ---

def main() -> None:
    if len(sys.argv) > 1 and sys.argv[1] == "--baseline-update":
        build_baseline(Path(sys.argv[2]) if len(sys.argv) > 2 else Path.cwd())
        return
    p = argparse.ArgumentParser()
    p.add_argument("--operation", required=True)
    p.add_argument("--args", default="{}")
    ns = p.parse_args()
    try:
        args = json.loads(ns.args)
    except json.JSONDecodeError:
        args = {}
    op, args = ns.operation, args

    inline = inline_override_in_command(op, args, OVERRIDE_VARS)
    if inline:
        emit(False, (
            f"secret gate: inline override rejected ({inline}) — self-attestation is "
            "not operator consent. Set UAP_SECRET_GATE_OFF=1 in the session launch "
            "environment or record a root-owned waiver, then retry."))
    if os.environ.get("UAP_SECRET_GATE_OFF") == "1":
        emit(True, "UAP_SECRET_GATE_OFF override set (launch environment)")

    root = Path(os.environ.get("UAP_REPO_ROOT") or Path.cwd())

    if op.lower() == "bash":
        if re.search(r"git(?:\s+\S+)*\s+commit\b", str(args.get("command", ""))):
            by_file = scan_staged_diff(root)
            for path in list(by_file):
                parts = {p2.lower() for p2 in (root / path).parts}
                if parts & SKIP_DIR_PARTS or SKIP_FILE_RE.search(Path(path).name):
                    del by_file[path]
            blocked = {
                path: unknown_findings(root, path, items)
                for path, items in by_file.items()
            }
            blocked = {k: v for k, v in blocked.items() if v}
            if blocked:
                lines = [
                    "secret gate (CWE-798): the staged diff introduces secret material:",
                    *(
                        f"  {path}:{ln}: {kind} {matched}"
                        for path, items in sorted(blocked.items())
                        for ln, kind, matched in items[:6]
                    ),
                    "  Rotate the credential and move it to a secrets manager. To move",
                    "  pre-existing debt deliberately, re-freeze via --baseline-update.",
                ]
                emit(False, "\n".join(lines))
        emit(True, "no commit in command / staged diff clean")

    if op not in WRITE_OPS:
        emit(True, "not a gated operation")

    path = Path(target_path(args)) if target_path(args) else None
    if path is not None:
        parts = {p2.lower() for p2 in path.parts}
        if parts & SKIP_DIR_PARTS or SKIP_FILE_RE.search(path.name):
            emit(True, "test fixture path — secret gate skipped")
    content = proposed_content(op, args)
    if not content:
        emit(True, "no proposed content to scan")
    findings = scan(content)
    if not findings:
        emit(True, "no secret material in proposed content")
    blocked = unknown_findings(root, rel_of(root, path), findings)
    if not blocked:
        emit(True, "only baselined (known-debt) findings present")
    lines = [
        "secret gate (CWE-798): new secret material in this write:",
        *(f"  line {ln + 1}: {kind} {matched}" for ln, kind, matched in blocked[:8]),
        "  Rotate the credential, move it to a secrets manager, reference it by name.",
        '  Placeholders ("${VAR}", "<PASSWORD>", "REDACTED") pass. Known debt must be',
        "  re-frozen deliberately via --baseline-update (reviewer sign-off).",
    ]
    emit(False, "\n".join(lines))


if __name__ == "__main__":
    import argparse  # noqa: F401  (kept beside main for the staged module)
    main()
