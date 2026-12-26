"""Tests for the post-incident-review enforcer (ship-action gate).

Scenario replay: the 2026-12-27 stale-main incident — a history-rewrite push
replaced shared history with a stale lineage. The policy must allow corrective
pushes inside the grace window, block ship actions once the grace window
passes without a complete review, and allow again once the review carries the
three required sections with real content.
"""
import json
import os
import subprocess
import sys
import tempfile
import time
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path

ENF = Path(__file__).resolve().parents[3] / "src" / "policies" / "enforcers" / "post_incident_review.py"

REVIEW_OK = """# review

## Root cause
The rewrite refspec builder preferred the stale local refs/heads/main over the remote tip.

## Preventive policy
Map the REMOTE tip through the filter-repo commit-map; verify tree-diff vs the old remote tip.

## Validation against this incident
Unit test replays the refspec selection and asserts the remote tip wins.
"""


def run_enforcer(root: Path, command: str):
    e = dict(os.environ)
    e["UAP_REPO_ROOT"] = str(root)
    e.pop("UAP_PIR_OFF", None)
    e["UAP_PIR_NOW_SECONDS"] = str(int(time.time()))
    p = subprocess.run(
        [sys.executable, str(ENF), "--operation", "Bash",
         "--args", json.dumps({"command": command})],
        capture_output=True, text=True, env=e,
    )
    out = json.loads(p.stdout) if p.stdout.strip() else {}
    return p.returncode, out


def declare(root: Path, title: str, age_minutes: float, grace: int = 120) -> str:
    d = root / ".uap" / "incidents"
    d.mkdir(parents=True, exist_ok=True)
    inc = {
        "id": "inc-test-0001",
        "title": title,
        "declaredAt": (datetime.now(timezone.utc) - timedelta(minutes=age_minutes)).isoformat(),
        "source": "test",
        "graceMinutes": grace,
    }
    (d / "open.json").write_text(json.dumps([inc]))
    return inc["id"]


class PostIncidentReviewTest(unittest.TestCase):
    def test_allow_without_incidents(self):
        with tempfile.TemporaryDirectory() as td:
            rc, out = run_enforcer(Path(td), "git push origin main")
            self.assertEqual(rc, 0)
            self.assertTrue(out["allowed"])

    def test_non_ship_actions_always_allowed(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            declare(root, "bad push", age_minutes=1000)
            rc, out = run_enforcer(root, "git status && npm test")
            self.assertEqual(rc, 0)
            self.assertTrue(out["allowed"])

    def test_corrective_push_allowed_within_grace_window(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            declare(root, "stale main lineage pushed", age_minutes=30)
            rc, out = run_enforcer(root, "git push origin '+e1c8202d:refs/heads/main'")
            self.assertEqual(rc, 0)
            self.assertTrue(out["allowed"])

    def test_blocks_ship_after_grace_without_review(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            declare(root, "stale main lineage pushed", age_minutes=200)
            rc, out = run_enforcer(root, "git push origin feature/x")
            self.assertEqual(rc, 2)
            self.assertFalse(out["allowed"])
            self.assertIn("inc-test-0001", out["reason"])
            self.assertIn("Root cause", out["reason"])

    def test_blocks_pr_create_and_merge_too(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            declare(root, "stale main lineage pushed", age_minutes=200)
            for cmd in ("gh pr create --title x", "gh pr merge 1281"):
                rc, out = run_enforcer(root, cmd)
                self.assertEqual(rc, 2, cmd)

    def test_scaffold_placeholders_do_not_satisfy_gate(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            inc_id = declare(root, "stale main lineage pushed", age_minutes=200)
            (root / ".uap" / "incidents" / f"{inc_id}-review.md").write_text(
                "# review\n\n## Root cause\n<<fill in\n\n## Preventive policy\n<<fill in\n\n"
                "## Validation against this incident\n<<fill in\n"
            )
            rc, out = run_enforcer(root, "git push origin main")
            self.assertEqual(rc, 2)

    def test_complete_review_reopens_shipping(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            inc_id = declare(root, "stale main lineage pushed", age_minutes=200)
            (root / ".uap" / "incidents" / f"{inc_id}-review.md").write_text(REVIEW_OK)
            rc, out = run_enforcer(root, "git push origin main")
            self.assertEqual(rc, 0)
            self.assertTrue(out["allowed"])

    def test_review_missing_a_section_still_blocks(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            inc_id = declare(root, "stale main lineage pushed", age_minutes=200)
            (root / ".uap" / "incidents" / f"{inc_id}-review.md").write_text(
                "# review\n\n## Root cause\nsomething\n"  # no policy/validation sections
            )
            rc, out = run_enforcer(root, "git push origin main")
            self.assertEqual(rc, 2)

    def test_override_env_allows(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            declare(root, "stale main lineage pushed", age_minutes=200)
            e = dict(os.environ)
            e["UAP_REPO_ROOT"] = str(root)
            e["UAP_PIR_OFF"] = "1"
            p = subprocess.run(
                [sys.executable, str(ENF), "--operation", "Bash",
                 "--args", json.dumps({"command": "git push origin main"})],
                capture_output=True, text=True, env=e,
            )
            self.assertEqual(p.returncode, 0)

    def test_fail_open_on_unreadable_store(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            d = root / ".uap" / "incidents"
            d.mkdir(parents=True)
            (d / "open.json").write_text("not-json{{{")
            rc, out = run_enforcer(root, "git push origin main")
            self.assertEqual(rc, 0)


if __name__ == "__main__":
    unittest.main()
