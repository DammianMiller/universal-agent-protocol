# k8s-rbac-gate

**Category**: custom
**Level**: REQUIRED
**Enforcement Stage**: pre-exec
**Tags**: security, pentest-2026-12-27, rbac

## Rule

No wildcard privileges in manifests: an RBAC rule combining
`resources: ["*"]` with `verbs: ["*"]` (and/or `apiGroups: ["*"]`) is blocked,
as is `enableSuperuserAccess: true`. Enumerate the specific
apiGroups/resources/verbs the workload needs. Warn-level: Gateway API
`allowedRoutes.namespaces.from: All` and NetworkPolicy `egress: - {}` —
legitimate in narrow cases, must carry an inline justification when used.

**Gate**: `src/policies/enforcers/k8s_rbac_gate.py`.

## Why

Pentest classes CWE-269/284: Chaos Mesh cluster-admin wildcards, Zitadel SA
secret CRUD, openobserve-actions ClusterRole with cross-namespace secrets
access, Gateway API `allowedRoutes: All`. Least privilege must be the default
 posture, not the exception. Install with `uap policy install k8s-rbac-gate`.
