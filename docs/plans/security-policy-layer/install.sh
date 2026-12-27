#!/usr/bin/env bash
# install.sh — land the pentest-derived security policy layer into the UAP tree.
#
# Run from the REPO ROOT (after this staging round is merged, or from the
# worktree). Operator action by design: the targets are the
# enforcement-self-protect control surface (src/policies/, policies/,
# templates/hooks/), which agent sessions must not write directly.
#
#   bash docs/plans/security-policy-layer/install.sh
set -euo pipefail
STAGE="$(cd "$(dirname "$0")" && pwd)"
ENF_DIR="src/policies/enforcers"
MD_DIR="policies"
SCHEMA_MD_DIR="src/policies/schemas/policies"
SH="$STAGE/self-hardening"

echo "== 1. copy enforcers + shared module =="
install -m 0644 "$STAGE/pentest_common.py" "$ENF_DIR/pentest_common.py"
for g in gha_input_injection_gate hardcoded_secret_gate sql_interpolation_gate \
         ci_supply_chain_gate k8s_rbac_gate auth_trust_boundary_gate; do
  install -m 0644 "$STAGE/$g.py" "$ENF_DIR/$g.py"
  echo "  $ENF_DIR/$g.py"
done

echo "== 2. copy policy markdown (policies/ + schemas) =="
for md in gha-input-injection-gate hardcoded-secret-gate sql-interpolation-gate \
          ci-supply-chain-gate k8s-rbac-gate auth-trust-boundary-gate; do
  install -m 0644 "$STAGE/policy-md/$md.md" "$MD_DIR/$md.md"
  install -m 0644 "$STAGE/policy-md/$md.md" "$SCHEMA_MD_DIR/$md.md"
  echo "  $MD_DIR/$md.md"
done

echo "== 3. self-hardening: staged enforcer replacements =="
for g in design_token_gate local_build_before_push iac_plan_destruction_check adr_guard; do
  install -m 0644 "$SH/$g.py" "$ENF_DIR/$g.py"
  echo "  $ENF_DIR/$g.py (hardened)"
done

echo "== 4. self-hardening: hook patches (reviewable diffs) =="
for p in uap-policy-gate coordinate-file session-start deliver-autoroute; do
  patch -p1 --forward < "$SH/hooks/$p-hardening.patch" && echo "  applied: $p" \
    || echo "  SKIPPED $p (already applied or context moved — review the .patch)"
done

echo "== 5. secret-baseline ratchet (deliberate debt freeze) =="
python3 "$ENF_DIR/hardcoded_secret_gate.py" --baseline-update .

echo "== 6. install + attach the six policies =="
for md in gha-input-injection-gate hardcoded-secret-gate sql-interpolation-gate \
          ci-supply-chain-gate k8s-rbac-gate auth-trust-boundary-gate; do
  uap policy install "$md" && echo "  installed: $md"
done

echo "== 7. verify =="
npm run test:enforcers
npx vitest run test/memory-bridge-sanitize.test.ts
echo "DONE. Gates active; the src/memory/bridge.ts sanitization and integrity"
echo "shadow-manifest changes ride the normal build (already in the tree)."
