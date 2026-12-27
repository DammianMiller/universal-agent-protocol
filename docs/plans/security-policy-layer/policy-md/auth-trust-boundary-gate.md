# auth-trust-boundary-gate

**Category**: custom
**Level**: RECOMMENDED
**Enforcement Stage**: pre-exec
**Tags**: security, pentest-2026-12-27, authz

## Rule

Identity headers and bearer tokens must not be trusted across the mesh
boundary. Warn-level (surfaced, allowed) on manifests that:

- emit identity headers via `outputClaimToHeaders` (`x-jwt-sub`-style) with no
  inbound strip of the same headers in the file — pair every emission with an
  EnvoyFilter/AuthorizationPolicy REMOVE, applied at the ingress gateway;
- add `pass_through_matcher` with `prefix: "Bearer "` — opaque tokens then
  bypass JWT validation;
- combine `strategy: anonymous` with a public Ingress/Gateway.

**Gate**: `src/policies/enforcers/auth_trust_boundary_gate.py`. Warn-level
because the check is file-scoped (cross-file strip definitions are legal);
treat every warning as a review requirement.

## Why

Pentest classes CWE-290/287: RequestAuthentication emitting `x-jwt-sub`/
`x-jwt-org-id` with no inbound stripping, `X-Forwarded-Access-Token` trusted
in-cluster without proxy validation, ext_authz Bearer passthrough bypass,
Kiali anonymous + public ingress. Install with
`uap policy install auth-trust-boundary-gate`.
