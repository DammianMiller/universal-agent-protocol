# Post Incident Review

**Category**: safety
**Level**: REQUIRED
**Enforcement Stage**: pre-exec
**Tags**: incidents, learning, process, ship-gate

## Statement

When a mistake with real consequences occurs (e.g. a push that replaced shared
history with a stale lineage, a destructive deploy, a leaked credential), an
**incident** must be declared and closed only after a post-incident review that
(1) states the root cause with evidence, (2) proposes a new or updated UAP
policy that prevents recurrence, and (3) validates that the new policy would
have caught this incident.

## Enforcement

- **Declare**: `uap incident declare "<what went wrong>"` — or automatically
  when a peer raises an integrity flag on the collaboration board
  (`uap coord post --kind flag`).
- **Gate**: `src/policies/enforcers/post_incident_review.py` blocks ship
  actions while an open incident is past its grace window (default 120
  minutes — corrective pushes recover first) without a complete review at
  `.uap/incidents/<id>-review.md`.
- **Review scaffold**: `uap incident review <id>` writes the template with the
  three required sections. Scaffold placeholders do not satisfy the gate.
- **Close**: `uap incident close <id>` (refuses while the review is
  incomplete).
- **Override**: `UAP_PIR_OFF=1` — emergencies only, never for convenience.

## Rationale

A mistake that ships without a review repeats. The stale-main incident
(2026-12-27: a history-rewrite refspec builder preferred a stale local branch
ref over the remote tip, silently dropping 383 changed files from `main`) was
caught by a peer agent's handoff hours later — the fix shipped, but nothing
forced the preventive-policy step. This policy makes that step the price of
the next push.
