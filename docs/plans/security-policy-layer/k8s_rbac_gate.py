#!/usr/bin/env python3
"""k8s-rbac gate (CWE-269/284): wildcard privileges are blocked, permissive
network posture warned.

Blocks Write/Edit/MultiEdit to YAML manifests whose prospective content
introduces:

  - an RBAC rule combining `resources: ["*"]` with `verbs: ["*"]` (and/or
    `apiGroups: ["*"]`) — cluster-admin-by-another-name
  - `enableSuperuserAccess: true`

Warns (allowed) on the two permissive-but-sometimes-legitimate patterns:

  - Gateway API `allowedRoutes.namespaces.from: All`
  - NetworkPolicy `egress: - {}` (allow-all egress)

Verified origin: platform pentest 2026-12-27 — Chaos Mesh cluster-admin
wildcards, Zitadel SA secret CRUD, Gateway API `allowedRoutes: All`, and
openobserve-actions ClusterRole with cross-namespace secrets access.
"""
from __future__ import annotations

import json
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from pentest_common import emit, proposed_content, target_path  # noqa: E402

WRITE_OPS = {"Write", "Edit", "MultiEdit", "write", "edit", "multiedit"}
YAML_EXT = {".yml", ".yaml"}

WILDCARD_LIST_INLINE_RE = re.compile(
    r"^\s*(resources|verbs|apiGroups):\s*\[\s*['\"]?\*['\"]?\s*\]"
)
WILDCARD_LIST_ITEM_RE = re.compile(r"^\s*-\s*['\"]?\*['\"]?\s*(#.*)?$")
LIST_KEY_RE = re.compile(r"^\s*(resources|verbs|apiGroups):\s*$")
ENABLE_SUPERUSER_RE = re.compile(r"^\s*enableSuperuserAccess:\s*true\b")
ALLOWED_ROUTES_ALL_RE = re.compile(
    r"^\s*from:\s*['\"]?All['\"]?\s*$"
)
EMPTY_EGRESS_RE = re.compile(r"^\s*-\s*\{\}\s*$")
EGRESS_KEY_RE = re.compile(r"^\s*egress:\s*$")
WINDOW = 4  # lines a `- '*'` item may sit below its list key


def scan(content: str) -> tuple[list[str], list[str]]:
    blocked: list[str] = []
    warned: list[str] = []
    lines = content.split("\n")

    # Wildcard list members with their owning key + line no.
    wildcards: list[tuple[str, int]] = []
    current_key: str | None = None
    current_key_line = -1
    for i, line in enumerate(lines):
        im = WILDCARD_LIST_INLINE_RE.match(line)
        if im:
            wildcards.append((im.group(1), i))
            continue
        km = LIST_KEY_RE.match(line)
        if km:
            current_key = km.group(1)
            current_key_line = i
            continue
        wm = WILDCARD_LIST_ITEM_RE.match(line)
        if wm and current_key and i - current_key_line <= WINDOW:
            wildcards.append((current_key, i))
            continue
        if line.strip() and not line.startswith((" ", "-", "\t")):
            current_key = None

    has_res = any(k == "resources" for k, _ in wildcards)
    has_verbs = any(k == "verbs" for k, _ in wildcards)
    if has_res and has_verbs:
        blocked.append(
            "RBAC rule combines resources wildcard with verbs wildcard "
            + ", ".join(f"line {i + 1}" for k, i in wildcards if k in ("resources", "verbs"))
        )

    for i, line in enumerate(lines):
        if ENABLE_SUPERUSER_RE.match(line):
            blocked.append(f"line {i + 1}: enableSuperuserAccess: true")

    # Warns: `from: All` under an allowedRoutes block, `- {}` under egress.
    in_allowed_routes = False
    in_egress = False
    egress_indent = 0
    for i, line in enumerate(lines):
        if "allowedRoutes" in line and ":" in line:
            in_allowed_routes = True
            continue
        if in_allowed_routes:
            if ALLOWED_ROUTES_ALL_RE.match(line):
                warned.append(
                    f"line {i + 1}: allowedRoutes.namespaces.from: All — any namespace's "
                    "routes can attach to this gateway"
                )
                in_allowed_routes = False
            elif line.strip() and not line.startswith((" ", "-", "\t")):
                in_allowed_routes = False
        if EGRESS_KEY_RE.match(line):
            in_egress = True
            egress_indent = len(line) - len(line.lstrip(" "))
            continue
        if in_egress:
            if EMPTY_EGRESS_RE.match(line):
                warned.append(
                    f"line {i + 1}: NetworkPolicy egress - {{}} — allows ALL egress"
                )
                in_egress = False
            elif line.strip() and len(line) - len(line.lstrip(" ")) <= egress_indent:
                in_egress = False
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
    if Path(target).suffix.lower() not in YAML_EXT:
        emit(True, "not a YAML manifest")
    content = proposed_content(op, args)
    if not content:
        emit(True, "no proposed content to scan")
    blocked, warned = scan(content)
    if not blocked and not warned:
        emit(True, "no wildcard privileges or permissive network posture introduced")
    if blocked:
        lines = [
            "k8s-rbac gate (CWE-269/284): wildcard privilege in this manifest:",
            *(f"  BLOCKED {b}" for b in dict.fromkeys(blocked)),
            "  Fix: enumerate the specific apiGroups/resources/verbs the workload needs",
            "  (least privilege). For Chaos Mesh, scope to the target namespaces and",
            "  experiment kinds; for superuser needs, document why in an ADR and use a",
            "  root-owned waiver.",
        ]
        emit(False, "\n".join(lines))
    lines = [
        "k8s-rbac gate WARNING:",
        *(f"  {w}" for w in dict.fromkeys(warned)),
        "  If this posture is deliberate, note the justification beside the manifest.",
    ]
    emit(True, "\n".join(lines))


if __name__ == "__main__":
    main()
