# The UAP plugin registry contract (groundwork)
> **🧭 Where this fits in your management job:** SCALING, the hiring pipeline for community capability. A manager does not hire without a reference check. **What it delivers:** the manifest a future plugin registry would validate, and what stays out of scope until a trust root exists.

UAP's ecosystem is one vendor against LangChain-scale communities, and
harness-specific integrations lag upstream harness changes (see
[COMPARISON.md](COMPARISON.md), losses 6 and 8). The long-term answer to both
is a registry other people can publish to. That is not a one-operator task —
this document is the contract such a registry would validate against, so the
community route has a concrete starting point instead of a wish.

Nothing here is implemented yet. No `uap registry` command exists, nothing
consumes these manifests, and the schema below is a proposal frozen as text
so a future implementation (or an outside contributor) has something to agree
with or amend.

## What a plugin is

A UAP plugin is a distributable unit that adds one or more of:

- **Enforcers** — Python modules under the same contract as
  `src/policies/enforcers/` (stdin JSON in, decision JSON out, exit 2 blocks).
- **Patterns** — entries for the pattern library (`.factory/patterns/`).
- **Skills** — SKILL.md directories a droid can activate.
- **Droids** — subagent definitions (`.factory/droids/`).
- **Hook fixtures** — templates for a harness target not in the core nine.

## Manifest

Every distributable ships a `uap-plugin.json` at its root:

```json
{
  "manifestVersion": 1,
  "name": "acme-team-conventions",
  "version": "1.2.0",
  "description": "Acme's review and delivery conventions as UAP enforcers",
  "license": "MIT",
  "provides": {
    "enforcers": ["enforcers/no-direct-kubectl.py"],
    "patterns": ["patterns/review-pairing.json"],
    "skills": ["skills/incident-drill/"],
    "droids": [],
    "hookTargets": []
  },
  "requires": { "uap": ">=2.97.0" },
  "links": { "source": "https://github.com/acme/uap-plugin" }
}
```

Validation rules the future registry would enforce:

1. `manifestVersion` is an integer; version 1 is the only one defined.
2. `name` is lowercase, hyphen-separated, unique in a registry index.
3. Every path in `provides` must exist in the package and must NOT escape it
   (`..`, absolute paths, and symlinked escapes are invalid).
4. Enforcer paths must end in `.py` and must not import `_common.py` from
   outside the package (the installer copies it in, the same way core does).
5. `hookTargets` may only name targets that are NOT in the core nine — core
   owns those fixtures; a plugin claiming `claude` is a conflict, not a
   contribution.
6. `requires.uap` is a semver range the installer checks against the running
   CLI.

## Deliberately out of scope for v1

- **Signing and provenance.** Core learned with `.uap/operator-overrides.json`
  and the enforcer integrity manifest that anything the agent can write is
  distrusted on read. A registry that installs executable policy code needs a
  trust root first; shipping the manifest format without one invites a
  supply-chain hole. Signing is a prerequisite for merge, not a follow-up.
- **Self-protect interaction.** Enforcers land under `src/policies/`, which
  the self-protect gate blocks agents from writing by design. A plugin
  installer is an operator action, and the installer — not the publishing
  author — owns that boundary.
- **Discovery and hosting.** The contract above is pure validation; where
  indexes live and who reviews submissions is the community question this
  groundwork deliberately leaves open.
