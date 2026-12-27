"""Tests for the pentest-derived security gates (2026-12-27).

Covers gha_input_injection_gate (CWE-78), hardcoded_secret_gate (CWE-798/532)
and sql_interpolation_gate (CWE-89), including the baseline ratchet and the
inline-override rejection. Enforcers resolve from the installed dir
(src/policies/enforcers) or the staging dir (docs/plans/security-policy-layer).
"""
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

REPO = Path(__file__).resolve().parents[3]
CANDIDATE_DIRS = [
    REPO / "src" / "policies" / "enforcers",
    REPO / "docs" / "plans" / "security-policy-layer",
]


def enforcer(name: str) -> Path:
    for d in CANDIDATE_DIRS:
        p = d / name
        if p.exists():
            return p
    raise FileNotFoundError(name)


def run_gate(name: str, op: str, args: dict, env_extra: dict | None = None):
    e = dict(os.environ)
    e["UAP_REPO_ROOT"] = str(REPO)
    if env_extra:
        e.update(env_extra)
    p = subprocess.run(
        [sys.executable, str(enforcer(name)), "--operation", op,
         "--args", json.dumps(args)],
        capture_output=True, text=True, env=e,
    )
    out = json.loads(p.stdout) if p.stdout.strip() else {}
    return p.returncode, out


GHA_PATH = "/tmp/repo/.github/workflows/ops.yml"
WF_PATH = "/tmp/repo/.github/workflows/dr.yml"
MANI_PATH = "/tmp/repo/manifests/app.yaml"


class GhaInputInjectionGateTest(unittest.TestCase):
    def test_blocks_direct_interpolation_into_run(self):
        content = "      run: echo \"${{ inputs.parameters }}\"\n"
        rc, out = run_gate("gha_input_injection_gate.py", "Write",
                           {"file_path": GHA_PATH, "content": content})
        self.assertEqual(rc, 2)
        self.assertIn("env:", out["reason"])

    def test_blocks_eval_of_input_derived_var(self):
        content = (
            "      run: |\n"
            "          PARAMS='${{ inputs.parameters }}'\n"
            "          eval \"$PARAMS\"\n"
        )
        rc, out = run_gate("gha_input_injection_gate.py", "Write",
                           {"file_path": GHA_PATH, "content": content})
        self.assertEqual(rc, 2)
        self.assertIn("eval", out["reason"])

    def test_allows_env_indirection(self):
        content = (
            "        env:\n"
            "          PARAMS: ${{ inputs.parameters }}\n"
            "        run: |\n"
            "            echo \"$PARAMS\"\n"
        )
        rc, out = run_gate("gha_input_injection_gate.py", "Write",
                           {"file_path": GHA_PATH, "content": content})
        self.assertEqual(rc, 0, out["reason"])

    def test_edit_reconstructs_full_file_context(self):
        # Insert an interpolation into an EXISTING run block via Edit: the
        # enforcer must apply the edit to the disk text and still block.
        with tempfile.TemporaryDirectory() as td:
            wf = Path(td) / ".github" / "workflows" / "ops.yml"
            wf.parent.mkdir(parents=True)
            wf.write_text(
                "jobs:\n  x:\n    steps:\n      - run: |\n            echo hi\n")
            rc, out = run_gate("gha_input_injection_gate.py", "Edit", {
                "file_path": str(wf), "old_string": "echo hi",
                "new_string": "echo ${{ inputs.x }}"})
            self.assertEqual(rc, 2, out["reason"])


class HardcodedSecretGateTest(unittest.TestCase):
    def test_blocks_known_prefix_and_password_literals(self):
        for content in [
            'export AWS_SECRET_ACCESS_KEY="LDEw9IlIN6jekL3bOoLJvubOvObekKyjFB2Hm7qWwT8"\n',
            'password = "NHMnNHQWXO6RtFVhVeuHs4Ol"\n',
        ]:
            rc, out = run_gate("hardcoded_secret_gate.py", "Write",
                               {"file_path": "/tmp/x/infra.sh", "content": content})
            self.assertEqual(rc, 2, out.get("reason", ""))

    def test_allows_placeholders(self):
        for content in ['DB_PASSWORD="${DB_PASSWORD}"\n', 'token: <PASSWORD>\n']:
            rc, out = run_gate("hardcoded_secret_gate.py", "Write",
                               {"file_path": "/tmp/x/infra.sh", "content": content})
            self.assertEqual(rc, 0, out.get("reason", ""))

    def test_baseline_ratchet_allows_known_debt_blocks_new(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            (root / ".git").mkdir()
            old = root / "infra.sh"
            old.write_text('password = "OldKnownDebtValue123!"\n')
            r = subprocess.run(
                [sys.executable, str(enforcer("hardcoded_secret_gate.py")),
                 "--baseline-update", str(root)],
                capture_output=True, text=True)
            self.assertIn('"findings": 1', r.stdout, r.stdout + r.stderr)
            # Re-writing the SAME baselined literal: allowed (known debt).
            rc, out = run_gate("hardcoded_secret_gate.py", "Write",
                               {"file_path": str(old), "content": old.read_text()},
                               env_extra={"UAP_REPO_ROOT": str(root)})
            self.assertEqual(rc, 0, out.get("reason", ""))
            # A DIFFERENT new secret in the same file: blocked.
            rc, out = run_gate("hardcoded_secret_gate.py", "Write",
                               {"file_path": str(old),
                                "content": 'password = "NewSecretValue456!"\n'},
                               env_extra={"UAP_REPO_ROOT": str(root)})
            self.assertEqual(rc, 2, out.get("reason", ""))

    def test_rejects_inline_override(self):
        rc, out = run_gate("hardcoded_secret_gate.py", "Bash", {
            "command": "UAP_SECRET_GATE_OFF=1 git commit -m x",
            "content": ""})
        self.assertEqual(rc, 2, out.get("reason", ""))
        self.assertIn("inline override rejected", out["reason"])

    def test_skips_test_fixtures(self):
        rc, out = run_gate("hardcoded_secret_gate.py", "Write", {
            "file_path": "/tmp/x/tests/test_login.py",
            "content": 'password = "fixture-secret-12345!"\n'})
        self.assertEqual(rc, 0, out.get("reason", ""))


class SqlInterpolationGateTest(unittest.TestCase):
    BAD = (
        "      run: |\n"
        "          USNAME=$(jq -r '.parameters.usename' <<<\"$PARAMS\")\n"
        "          psql -U postgres -c \"REASSIGN OWNED BY \\\"$USNAME\\\" TO app_role\"\n"
    )
    GOOD = BAD.replace(
        "psql -U postgres",
        "[[ \"$USNAME\" =~ ^[a-z_][a-z0-9_]*$ ]] || exit 1\n          psql -U postgres")

    def test_blocks_unvalidated_input_in_psql(self):
        rc, out = run_gate("sql_interpolation_gate.py", "Write",
                           {"file_path": WF_PATH, "content": self.BAD})
        self.assertEqual(rc, 2, out.get("reason", ""))
        self.assertIn("allowlist", out["reason"])

    def test_allows_validated_input_in_psql(self):
        rc, out = run_gate("sql_interpolation_gate.py", "Write",
                           {"file_path": WF_PATH, "content": self.GOOD})
        self.assertEqual(rc, 0, out.get("reason", ""))


if __name__ == "__main__":
    unittest.main()
