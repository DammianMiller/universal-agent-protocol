#!/usr/bin/env python3
"""auth-trust-boundary gate (CWE-290/287): identity headers and bearer tokens
must not be trusted across the mesh boundary without stripping/verification.

WARN-level (allowed, surfaced) on Write/Edit/MultiEdit to YAML manifests whose
prospective content adds:

  - `outputClaimToHeaders` / `outputClaimToHeader` (RequestAuthentication
    emitting `x-jwt-sub`-style headers) with NO header-strip/removal of those
    headers anywhere in the same file — spoofable by any in-mesh caller
  - `pass_through_matcher` with a `Bearer ` prefix match — requests carrying an
    opaque token skip JWT validation entirely
  - `strategy: anonymous` in a file that also defines a public Ingress/Gateway

The prescribed fix for the first (dominant) class: pair every
outputClaimToHeaders block with an EnvoyFilter/AuthorizationPolicy that strips
the inbound `x-jwt-*` / `x-jwt-sub` / `x-jwt-org-id` headers, and require the
ingress gateway to set them.

Verified origin: platform pentest 2026-12-27 — RequestAuthentication outputs
`x-jwt-sub`/`x-jwt-org-id` with no inbound stripping; `X-Forwarded-Access-Token`
trusted in-cluster without proxy validation; ext_authz `pass_through_matcher`
prefix "Bearer " bypass; Kiali `anonymous` + public ingress.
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

OUTPUT_CLAIM_RE = re.compile(r"^\s*outputClaimsToHeaders?:|^\s*outputClaimToHeaders?:")
CLAIM_HEADER_RE = re.compile(r"^\s*(?:- )?name:\s*['\"]?((?:x-)?jwt[A-Za-z0-9_-]*)", re.IGNORECASE)
STRIP_OPS_RE = re.compile(r"^\s*-(?:\s*remove:|\s*operation:\s*REMOVE)", re.IGNORECASE)
REMOVE_HEADER_RE = re.compile(
    r"^\s*(?:- )?(?:header_name|header|name):\s*['\"]?(x-)?jwt", re.IGNORECASE
)
BEARER_PASSTHROUGH_RE = re.compile(
    r"pass_through_matcher:[\s\S]{0,200}?prefix:\s*['\"]Bearer ['\"]",
    re.IGNORECASE,
)
ANON_STRATEGY_RE = re.compile(r"^\s*strategy:\s*anonymous\s*$", re.MULTILINE)
PUBLIC_INGRESS_RE = re.compile(r"^\s*kind:\s*(Ingress|Gateway)\b", re.MULTILINE)


def scan(content: str) -> list[str]:
    warned: list[str] = []
    lines = content.split("\n")
    # outputClaimToHeaders without a header-strip in the same file.
    emitted: list[str] = []
    for i, line in enumerate(lines):
        if OUTPUT_CLAIM_RE.search(line):
            # Claim header names on the following few lines.
            for j in range(i, min(i + 8, len(lines))):
                hm = CLAIM_HEADER_RE.match(lines[j])
                if hm:
                    emitted.append(hm.group(1).lower())
    if emitted:
        stripped = {
            rm.group(0).strip().lower()
            for line in lines
            for rm in [REMOVE_HEADER_RE.match(line)]
            if rm
        }
        has_strip_op = any(STRIP_OPS_RE.match(line) for line in lines)
        if not (has_strip_op and stripped):
            warned.append(
                "outputClaimToHeaders emits identity headers ("
                + ", ".join(sorted(set(emitted))[:3])
                + ") with no inbound strip — any in-mesh caller can spoof them. "
                "Pair with an EnvoyFilter/AuthorizationPolicy REMOVE for the same headers."
            )
    if BEARER_PASSTHROUGH_RE.search(content):
        warned.append(
            'pass_through_matcher prefix "Bearer " lets opaque tokens bypass JWT '
            "validation — remove it or validate at the ext_authz server."
        )
    if ANON_STRATEGY_RE.search(content) and PUBLIC_INGRESS_RE.search(content):
        warned.append(
            "strategy: anonymous combined with a public Ingress/Gateway in the same "
            "file — the surface is unauthenticated by construction."
        )
    return warned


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
    warned = scan(content)
    if not warned:
        emit(True, "no trust-boundary weakening introduced")
    lines = [
        "auth-trust-boundary gate WARNING (CWE-290/287):",
        *(f"  {w}" for w in dict.fromkeys(warned)),
        "  Identity headers crossing the mesh boundary MUST be stripped inbound and",
        "  re-emitted only by the gateway; bearer passthroughs MUST validate.",
    ]
    emit(True, "\n".join(lines))


if __name__ == "__main__":
    main()
