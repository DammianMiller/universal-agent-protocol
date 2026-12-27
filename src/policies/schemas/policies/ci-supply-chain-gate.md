# ci-supply-chain-gate

**Category**: custom
**Level**: REQUIRED
**Enforcement Stage**: pre-exec
**Tags**: security, pentest-2026-12-27, supply-chain

## Rule

No mutable references in CI/manifest files: `uses:` must pin a full commit SHA
or version tag (never `@master`/`@main`/`@HEAD`, never unpinned); container
images must pin a version tag or digest (never `:latest`); no `curl|sh`
installer pipes; `npx` and `pip install` packages must be version-pinned inside
GitHub Actions run blocks.

**Gate**: `src/policies/enforcers/ci_supply_chain_gate.py` blocks the write;
untagged (but not `:latest`) images are warn-level.

## Why

Pentest classes CWE-1104/1357/829: `trivy-action@master` in three workflows,
`cert-manager-cainjector:latest` and `falco:latest` in live security manifests,
unpinned installers. A moved ref executes attacker-chosen code with the
workflow identity. Install with `uap policy install ci-supply-chain-gate`.
