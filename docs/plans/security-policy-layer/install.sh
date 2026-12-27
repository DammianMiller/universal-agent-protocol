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

echo "== 2b. mirror into the installed global package (best-effort) =="
# resolvePolicyDir prefers the INSTALLED package's own src/policies — a policy
# md copied only into this repo is invisible to `uap policy install` until the
# release that bundles it ships. Mirror the new files into the global package
# so this install activates without waiting for that release.
PKG_SRC="$(npm root -g 2>/dev/null)/@miller-tech/uap/src/policies"
if [ -d "$PKG_SRC/schemas/policies" ]; then
  for md in gha-input-injection-gate hardcoded-secret-gate sql-interpolation-gate \
            ci-supply-chain-gate k8s-rbac-gate auth-trust-boundary-gate; do
    install -m 0644 "$STAGE/policy-md/$md.md" "$PKG_SRC/schemas/policies/$md.md"
  done
  for g in gha_input_injection_gate hardcoded_secret_gate sql_interpolation_gate \
           ci_supply_chain_gate k8s_rbac_gate auth_trust_boundary_gate pentest_common; do
    install -m 0644 "$STAGE/$g.py" "$PKG_SRC/enforcers/$g.py"
  done
  echo "  mirrored into $PKG_SRC"
else
  echo "  SKIPPED (no global @miller-tech/uap package found)"
fi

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

echo "== 4b. apply the same patches to every live hook copy =="
# test_gate_failclosed_schema_diff enforces every TRACKED copy == the .claude
# primary; the gitignored agent-dir copies (.codex/.cursor/...) run the LIVE
# gates. Patch all of them — templates alone leaves the runtime unhardened and
# the drift test red.
ok=0; failed=0
for pair in "uap-policy-gate.sh:uap-policy-gate-hardening.patch" \
            "session-start.sh:session-start-hardening.patch" \
            "coordinate-file.sh:coordinate-file-hardening.patch" \
            "deliver_autoroute.py:deliver-autoroute-hardening.patch"; do
  f="${pair%%:*}"; p="${pair##*:}"
  copies="$(git ls-files --full-name "*$f" 2>/dev/null | grep -v '^docs/' || true)"
  copies="$copies .codex/hooks/$f .cursor/hooks/$f .forge/hooks/$f .opencode/hooks/$f"
  for c in $copies; do
    [ -f "$c" ] || continue
    [ -L "$c" ] && continue   # symlink: the resolved target is patched instead
    if patch -s --forward "$c" < "$SH/hooks/$p" 2>/dev/null; then
      ok=$((ok + 1))
    else
      failed=$((failed + 1))
      echo "  WARN: $c did not take $p (context moved? — inspect manually)"
    fi
  done
done
echo "  hook copies patched=$ok failed=$failed"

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
