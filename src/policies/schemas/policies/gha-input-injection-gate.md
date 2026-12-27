# gha-input-injection-gate

**Category**: custom
**Level**: REQUIRED
**Enforcement Stage**: pre-exec
**Tags**: security, pentest-2026-12-27, ci

## Rule

Workflow inputs (`${{ inputs.* }}`, `${{ github.event.* }}`) must never be
interpolated directly into `run:` shell text, and no variable assigned from
them may be `eval`ed. Pass inputs through a step-level `env:` mapping, reference
them quoted, and allowlist-validate them before any second-order use.

**Gate**: `src/policies/enforcers/gha_input_injection_gate.py` blocks the write
(exit 2) with the prescribed fix. `${{ steps.*.outputs.* }}` in run text is
warn-level (attacker-influenced via branch names and commit messages; prefer
the same env indirection). Expressions in `env:`/`with:` values stay allowed.

## Why

Largest class of the 2026-12-27 platform pentest (CWE-78): `PARAMS='${{ inputs.parameters }}'`
in ops-approved-operations.yml, `eval $PLAN_CMD` in iac-terraform-cicd.yml,
`eval $SYNC_CMD` in the s3-upload composite action, and ~40 sibling workflows —
any workflow_dispatch/dispatch event lets the caller run arbitrary shell as the
workflow identity. Prevents the class at authoring time; install with
`uap policy install gha-input-injection-gate`.
