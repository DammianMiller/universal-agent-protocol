# Security Policy

## Reporting a vulnerability

Do **not** open a public issue for a security problem.

Please use GitHub's **private vulnerability reporting** for this repository
(Security → Report a vulnerability), or email the maintainer address listed in
the npm package (`@miller-tech/uap`). Include a description, affected versions,
and a proof of concept if you have one.

You will get an acknowledgement within a few days. We will keep your report
private while a fix is developed, credit you in the advisory if you wish, and
request a CVE ID for vulnerabilities that affect published releases.

## Supported versions

Only the latest minor line of the 2.x series receives security fixes.

## Scope notes

- `uap dashboard serve` is a localhost-bound developer tool by default.
  Remote exposure (`--host 0.0.0.0` or a LAN bind) is supported but treated as
  a higher-severity surface in triage.
- Reports against published npm releases are triaged against the published
  `dist/` output, not only the repository sources.
