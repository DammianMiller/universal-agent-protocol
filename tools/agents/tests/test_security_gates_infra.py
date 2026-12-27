"""Tests for the infra-facing security gates (2026-12-27).

Covers ci_supply_chain_gate (CWE-1104/1357/829), k8s_rbac_gate (CWE-269/284)
and auth_trust_boundary_gate (CWE-290/287).
"""
import json
import os
import subprocess
import sys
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


def run_gate(name: str, op: str, args: dict):
    e = dict(os.environ)
    e["UAP_REPO_ROOT"] = str(REPO)
    p = subprocess.run(
        [sys.executable, str(enforcer(name)), "--operation", op,
         "--args", json.dumps(args)],
        capture_output=True, text=True, env=e,
    )
    out = json.loads(p.stdout) if p.stdout.strip() else {}
    return p.returncode, out


CI_PATH = "/tmp/repo/.github/workflows/ci.yml"


class CiSupplyChainGateTest(unittest.TestCase):
    def test_blocks_mutable_and_unpinned_action_refs(self):
        for content in [
            "- uses: aquasecurity/trivy-action@master\n",
            "- uses: actions/checkout\n",
        ]:
            rc, out = run_gate("ci_supply_chain_gate.py", "Write",
                               {"file_path": CI_PATH, "content": content})
            self.assertEqual(rc, 2, out.get("reason", ""))

    def test_allows_sha_and_semver_pins(self):
        for content in [
            "- uses: actions/checkout@8f4b7f84864484a7bf31766abe9204da3cbe65b3\n",
            "- uses: actions/checkout@v4.1.1\n",
        ]:
            rc, out = run_gate("ci_supply_chain_gate.py", "Write",
                               {"file_path": CI_PATH, "content": content})
            self.assertEqual(rc, 0, out.get("reason", ""))

    def test_blocks_latest_image_and_curl_pipe(self):
        for content in [
            "  image: falcosecurity/falco:latest\n",
            "  run: curl -fsSL https://get.docker.com | sh\n",
        ]:
            rc, out = run_gate("ci_supply_chain_gate.py", "Write",
                               {"file_path": CI_PATH, "content": content})
            self.assertEqual(rc, 2, out.get("reason", ""))

    def test_warns_on_untagged_image(self):
        rc, out = run_gate("ci_supply_chain_gate.py", "Write",
                           {"file_path": CI_PATH,
                            "content": "  image: falcosecurity/falco\n"})
        self.assertEqual(rc, 0, out.get("reason", ""))
        self.assertIn("WARNING", out["reason"])


class K8sRbacGateTest(unittest.TestCase):
    def test_blocks_wildcard_rbac_and_superuser(self):
        for content in [
            "rules:\n- apiGroups: [\"*\"]\n  resources: [\"*\"]\n  verbs: [\"*\"]\n",
            "enableSuperuserAccess: true\n",
        ]:
            rc, out = run_gate("k8s_rbac_gate.py", "Write",
                               {"file_path": MANI, "content": content})
            self.assertEqual(rc, 2, out.get("reason", ""))

    def test_allows_scoped_rbac(self):
        content = (
            "rules:\n- apiGroups: [\"\"]\n  resources: [\"pods\"]\n"
            "  verbs: [\"get\", \"list\"]\n")
        rc, out = run_gate("k8s_rbac_gate.py", "Write",
                           {"file_path": MANI, "content": content})
        self.assertEqual(rc, 0, out.get("reason", ""))

    def test_warns_on_allowed_routes_all_and_empty_egress(self):
        content = "allowedRoutes:\n  namespaces:\n    from: All\negress:\n- {}\n"
        rc, out = run_gate("k8s_rbac_gate.py", "Write",
                           {"file_path": MANI, "content": content})
        self.assertEqual(rc, 0, out.get("reason", ""))
        self.assertIn("WARNING", out["reason"])


MANI = "/tmp/repo/manifests/app.yaml"


class AuthTrustBoundaryGateTest(unittest.TestCase):
    def test_warns_on_unstripped_claim_headers(self):
        content = "outputClaimToHeaders:\n- name: x-jwt-sub\n"
        rc, out = run_gate("auth_trust_boundary_gate.py", "Write",
                           {"file_path": MANI, "content": content})
        self.assertEqual(rc, 0, out.get("reason", ""))
        self.assertIn("WARNING", out["reason"])
        self.assertIn("strip", out["reason"])

    def test_quiet_when_strip_present(self):
        content = (
            "outputClaimToHeaders:\n- name: x-jwt-sub\n"
            "---\nrequestHeaderOperations:\n- remove: x-jwt-sub\n")
        rc, out = run_gate("auth_trust_boundary_gate.py", "Write",
                           {"file_path": MANI, "content": content})
        self.assertEqual(rc, 0, out.get("reason", ""))
        self.assertNotIn("WARNING", out["reason"])

    def test_warns_on_bearer_passthrough(self):
        content = (
            "pass_through_matcher:\n- prefix: \"Bearer \"\n")
        rc, out = run_gate("auth_trust_boundary_gate.py", "Write",
                           {"file_path": MANI, "content": content})
        self.assertEqual(rc, 0, out.get("reason", ""))
        self.assertIn("WARNING", out["reason"])


if __name__ == "__main__":
    unittest.main()
