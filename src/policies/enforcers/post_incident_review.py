#!/usr/bin/env python3
"""post-incident-review enforcer: ship actions are gated while an ops incident
is open and unreviewed.

An incident is declared (uap incident declare, or automatically when a peer
raises a board flag) when a mistake with real consequences happened — e.g. a
push that replaced shared history with a stale lineage. The policy forces the
loop: root cause -> preventive policy -> validation against THIS incident.

A corrective push inside the incident's grace window (default 120 minutes) is
allowed — recovering from the incident comes first. After the grace window,
ship actions block until `.uap/incidents/<id>-review.md` exists with all three
required sections filled in (scaffold placeholders do not count).

Fail-open: no incident store or unreadable store -> allow. Override:
UAP_PIR_OFF=1.
"""
from __future__ import annotations

import json
import os
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from _common import emit, parse_cli  # noqa: E402

SHIP_PATTERNS = (
    re.compile(r"\bgit\s+push\b"),
    re.compile(r"\bgh\s+pr\s+create\b"),
    re.compile(r"\bgh\s+pr\s+merge\b"),
)

REQUIRED_SECTIONS = ("## Root cause", "## Preventive policy", "## Validation against this incident")
PLACEHOLDER_MARK = "<<fill"
DEFAULT_GRACE_MINUTES = 120


def main_root() -> Path:
    env = os.environ.get("UAP_REPO_ROOT")
    if env:
        return Path(env)
    cwd = Path.cwd()
    for p in [cwd, *cwd.parents]:
        if (p / ".git").exists():
            return p
    return cwd


def load_open_incidents(root: Path) -> list[dict]:
    p = root / ".uap" / "incidents" / "open.json"
    if not p.exists():
        return []
    try:
        parsed = json.loads(p.read_text())
        return parsed if isinstance(parsed, list) else []
    except Exception:  # noqa: BLE001
        return []


def section_body(content: str, heading: str) -> str:
    idx = content.find(heading)
    if idx == -1:
        return ""
    rest = content[idx + len(heading):]
    nxt = rest.find("\n## ")
    body = (rest if nxt == -1 else rest[:nxt]).strip()
    return body


def review_complete(review_path: Path) -> bool:
    if not review_path.exists():
        return False
    try:
        content = review_path.read_text()
    except Exception:  # noqa: BLE001
        return False
    for heading in REQUIRED_SECTIONS:
        body = section_body(content, heading)
        if not body or PLACEHOLDER_MARK in body:
            return False
    return True


def main() -> None:
    op, args = parse_cli()

    if os.environ.get("UAP_PIR_OFF") == "1":
        emit(True, "UAP_PIR_OFF override set")

    if op.lower() != "bash":
        emit(True, "not a bash operation")

    cmd = args.get("command") or args.get("cmd") or ""
    if not any(p.search(cmd) for p in SHIP_PATTERNS):
        emit(True, "not a ship action")

    root = main_root()
    open_incidents = load_open_incidents(root)
    if not open_incidents:
        emit(True, "no open incidents")

    now_ms = 1000 * int(os.environ.get("UAP_PIR_NOW_SECONDS", "0") or 0) or _now_ms()
    unreviewed: list[str] = []
    for inc in open_incidents:
        if not isinstance(inc, dict) or "id" not in inc:
            continue
        if review_complete(root / ".uap" / "incidents" / f"{inc['id']}-review.md"):
            continue
        grace_min = inc.get("graceMinutes", DEFAULT_GRACE_MINUTES)
        declared = inc.get("declaredAt")
        try:
            elapsed_min = (now_ms - _parse_iso(declared)) / 60000.0
        except Exception:  # noqa: BLE001
            elapsed_min = grace_min + 1
        if elapsed_min <= grace_min:
            continue
        unreviewed.append(str(inc["id"]))

    if not unreviewed:
        emit(True, "open incidents all have complete reviews or are within grace")

    emit(
        False,
        "BLOCKED by Post Incident Review: open incident(s) without a complete "
        f"review: {', '.join(unreviewed)}. Write the review with the three "
        "required sections (## Root cause / ## Preventive policy / "
        "## Validation against this incident), then re-run the ship action. "
        "Scaffold: `uap incident review <id>`. Declare/close: `uap incident "
        "declare|close`. Override for emergencies: UAP_PIR_OFF=1.",
    )


def _now_ms() -> float:
    import time

    return time.time() * 1000


def _parse_iso(value: object) -> float:
    from datetime import datetime

    return datetime.fromisoformat(str(value).replace("Z", "+00:00")).timestamp() * 1000


if __name__ == "__main__":
    main()
