# Security Policy Layer — staging directory

Authored 2026-12-27 from the platform pentest (1,213 findings → 7 root-cause
classes). Spec: `~/.factory/specs/2026-12-27-uap-security-policy-layer-from-the-platform-pentest.md`.
Map: `docs/reference/SECURITY_FINDINGS_POLICY_MAP.md`.

Everything here is VERIFIED (21 enforcer unit tests in
`tools/agents/tests/test_security_gates_{core,infra}.py`, 4 vitest cases in
`test/memory-bridge-sanitize.test.ts`, py_compile/tsc/bash -n on every
artifact, `patch --dry-run` on every hook patch) but NOT yet installed: the
install targets are the enforcement-self-protect control surface, which only
the operator (or the `deliver` pipeline) may write.

## Layout

- `pentest_common.py` — shared helpers (run-block tracker, inline-override
  rejection, entropy/fingerprint, emit). Installed beside the enforcers.
- `<gate>_gate.py` ×6 — the new enforcers (CWE-78/798/89/1104/269/290).
- `policy-md/` ×6 — policy definitions for `uap policy install`.
- `self-hardening/*.py` — patched FULL copies of four existing enforcers
  (diff against src/ shows only the hardening change):
  - `design_token_gate.py`, `local_build_before_push.py`,
    `iac_plan_destruction_check.py` — inline env-override rejection
    (same-command `UAP_*=` self-attestation blocked; launch-env override still
    honored).
  - `adr_guard.py` — fails CLOSED when PyYAML is missing (was: zero rules,
    approve everything).
  - `_common.py`, `pentest_common.py` — import shims so the staged copies run
    pre-install; NOT installed (the real `_common.py` is untouched).
- `self-hardening/hooks/*.patch` — reviewable diffs for the protected hook
  scripts (agent edits to the real files are blocked by self-protect, by
  design). Applied by `install.sh` with `patch -p1`:
  - `uap-policy-gate-hardening.patch` — record_execution SQLi hex-binding;
    fail-closed when no timeout binary.
  - `coordinate-file-hardening.patch` — hex-bound values + JSON-escaped path.
  - `session-start-hardening.patch` — SESSION_ID charset validation.
  - `deliver-autoroute-hardening.patch` — pending-replay default OFF (was the
    policy-gate bypass: a blocked write re-entered the tree without the policy
    layer re-judging it). Opt back in with UAP_DELIVER_PENDING_REPLAY=1 or a
    scoped `uap deliver --pending <file>`.
- `self-hardening/ts/enforcer-manifest.ts` — patched full copy: shadow
  integrity manifest in the installed package root (agent-writable
  `.policy-tools` manifest can no longer vouch for itself) + recorded
  `.integrity.source` dirs inside the project tree are ignored. Diff against
  `src/integrity/enforcer-manifest.ts` shows only the hardening.
- `install.sh` — the operator landing script (copies, patches, baseline
  freeze, `uap policy install`, test run).

Already landed directly (src/ is not self-protect-protected there):
`src/memory/bridge.ts` (memory-mirror sanitization, CWE-74) with tests.
