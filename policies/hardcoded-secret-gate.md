# hardcoded-secret-gate

**Category**: custom
**Level**: REQUIRED
**Enforcement Stage**: pre-exec + pre-commit
**Tags**: security, pentest-2026-12-27, secrets

## Rule

No new secret literals enter the tree: secret-named keys with high-entropy
long values, known credential prefixes (AKIA/ASIA, ghp_/gho_/github_pat_,
dop_v1_, DO00, sk-, xox*, AIza, glpat-, shpat_), k8s Secret data/stringData
blobs, `last-applied-configuration` annotations carrying secret material, and
connection strings with embedded credentials are blocked at write time and at
`git commit` (staged diff). Placeholders (`${VAR}`, `<PASSWORD>`, `REDACTED`)
pass. Rotate credentials into a secrets manager and reference them by name.

**Gate**: `src/policies/enforcers/hardcoded_secret_gate.py`. Existing debt is
frozen in `.uap/secret-baseline.json` (content fingerprints — position-
independent); only NEW or previously-unseen occurrences block. Re-freeze only
with reviewer sign-off:
`python3 src/policies/enforcers/hardcoded_secret_gate.py --baseline-update .`

## Why

Second-largest pentest class (CWE-798/532): `AWS_SECRET_ACCESS_KEY="LDEw9…"`
committed in infra/terraform/*.sh, OpenObserve admin passwords, DO Spaces keys,
the committed openobserve-backup-20260115/secrets-metadata/ directory, pgcat
ConfigMaps, password-checksum SealedSecret annotations. Install with
`uap policy install hardcoded-secret-gate`.
