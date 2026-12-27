# sql-interpolation-gate

**Category**: custom
**Level**: REQUIRED
**Enforcement Stage**: pre-exec
**Tags**: security, pentest-2026-12-27, sql

## Rule

Shell variables assigned from workflow inputs (`${{ inputs.* }}`,
`${{ github.event.* }}`, or `jq -r` extraction of a workflow payload) must not
reach a `psql -c` / `--command` string unless they were allowlist-validated
earlier in the same run block (`[[ "$VAR" =~ ^...$ ]] || exit 1`). Bind values
with `psql -v` + `format('%I', ...)` / `%L` instead of interpolating raw input
into superuser SQL.

**Gate**: `src/policies/enforcers/sql_interpolation_gate.py` blocks the write
with the prescribed validation shape.

## Why

Pentest class CWE-89: `vacuum_type`, `usename`, `service_role`, `app_role`,
`table_name`, `db_user` extracted from workflow input JSON and interpolated
into psql superuser commands across dr-operations.yml, cd-postgres-spock.yml,
db-postgres-replication.yml, ops-approved-operations.yml. Install with
`uap policy install sql-interpolation-gate`.
