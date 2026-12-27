#!/usr/bin/env python3
"""ci-supply-chain gate (CWE-1104/1357/829): mutable references are blocked.

Blocks Write/Edit/MultiEdit whose prospective content introduces:

  - `uses:` GitHub Actions references that are unpinned or branch-pinned
    (`@master`, `@main`, `@HEAD`) — a workflow executing attacker-controllable
    code the moment the ref moves. Require a version tag or full commit SHA.
  - container images pinned to `:latest` (image: / FROM) — require a version
    tag or digest.
  - `curl | sh` / `wget | bash` pipes (remote code execution by design).
  - unpinned `npx <pkg>` / `pip install <pkg>` in GitHub Actions run blocks
    (CI-resolved dependencies change under you).

Warns (allowed) for images with NO tag at all — common in dev manifests —
while still nudging toward a pin.

Verified origin: platform pentest 2026-12-27 — `trivy-action@master` (3
workflows), `quay.io/jetstack/cert-manager-cainjector:latest`,
`falcosecurity/falco:latest`, and unpinned installer pipes across iac-* and
security-* files.
"""
from __future__ import annotations

import json
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from pentest_common import emit, iter_run_blocks, proposed_content, target_path  # noqa: E402

WRITE_OPS = {"Write", "Edit", "MultiEdit", "write", "edit", "multiedit"}

USES_RE = re.compile(r"(?:^|\s)uses:\s*([^\s#]+)")
MUTABLE_REF_RE = re.compile(r"@(master|main|HEAD|head|trunk|develop|default)$")
IMAGE_RE = re.compile(r"(?:^\s*(?:-\s+)?image:\s*|^\s*FROM\s+)([^\s\"'#]+)", re.MULTILINE)
CURL_PIPE_RE = re.compile(
    r"\b(?:curl|wget)\b[^|#;\n]*\|\s*(?:sudo\s+)?(?:ba|z|da)?sh\b"
)
NPX_RE = re.compile(r"(?:^|[\s;&(])npx\s+(?:-y\s+)?([A-Za-z@][^\s;&|)#]+)")
PIP_RE = re.compile(
    r"(?:^|[\s;&(])pip3?(?:\s+install)\s+((?:[^\n;&|])*?)\s*(?:$|[;&|>#])",
    re.MULTILINE,
)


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


def scan(content: str, gha: bool) -> tuple[list[str], list[str]]:
    blocked: list[str] = []
    warned: list[str] = []
    for m in USES_RE.finditer(content):
        ref = m.group(1)
        if ref.startswith(("docker://", "./")):
            continue
        if "@" not in ref:
            blocked.append(f"uses: {ref} — no ref pin at all")
        elif MUTABLE_REF_RE.search(ref):
            blocked.append(f"uses: {ref} — branch-pinned (mutable)")
        elif not re.search(r"@[A-Za-z0-9]+([.\-][A-Za-z0-9]+)*$|@[0-9a-fA-F]{40}$", ref):
            # Not obviously semver/SHA — e.g. @release — treat as mutable.
            if not re.match(r"^v?\d+(\.\d+)*$", ref.split("@")[1]):
                blocked.append(f"uses: {ref} — ref is not a version tag or SHA")
    for m in IMAGE_RE.finditer(content):
        img = m.group(1).rstrip('"\'')
        if img.endswith(":latest"):
            blocked.append(f"image pinned to :latest — {img}")
        elif ":" not in img.split("/")[-1] and not img.endswith(("Latest",)):
            warned.append(f"image has no version tag — {img}")
    for m in CURL_PIPE_RE.finditer(content):
        blocked.append(f"curl|sh installer pipe — {m.group(0)[:50]}")
    if gha:
        for block in iter_run_blocks(content):
            for lineno, text in block:
                for m in NPX_RE.finditer(text):
                    pkg = m.group(1)
                    base = pkg.split("@")[0]
                    specs = [s for s in pkg.split("@")[1:]] if "@" in pkg else []
                    if not specs:
                        blocked.append(f"line {lineno + 1}: unpinned npx package — {base}")
                for m in PIP_RE.finditer(text):
                    for req in m.group(1).split():
                        if re.match(r"^[A-Za-z0-9_.\-]+$", req):
                            blocked.append(
                                f"line {lineno + 1}: unpinned pip package — {req}"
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
    gha = is_gha_file(target)
    if not gha and not re.search(r"\.(yml|yaml|Dockerfile[^/]*|dockerfile)$", target, re.IGNORECASE):
        emit(True, "not a CI/manifest file")
    content = proposed_content(op, args)
    if not content:
        emit(True, "no proposed content to scan")
    blocked, warned = scan(content, gha)
    if not blocked and not warned:
        emit(True, "no mutable references introduced")
    fix = (
        "  Fix: pin `uses:` to a full commit SHA (or version tag), pin images to a\n"
        "  version tag or digest, replace curl|sh with a verified download + checksum,\n"
        "  and pin npx/pip packages by version in CI."
    )
    if blocked:
        lines = [
            "ci-supply-chain gate (CWE-1104/1357): mutable reference in this write:",
            *(f"  BLOCKED {b}" for b in dict.fromkeys(blocked)),
            fix,
        ]
        emit(False, "\n".join(lines))
    lines = [
        "ci-supply-chain gate WARNING:",
        *(f"  {w}" for w in dict.fromkeys(warned)),
        "  Untagged images resolve unpredictably; pin a tag or digest.",
    ]
    emit(True, "\n".join(lines))


if __name__ == "__main__":
    main()
