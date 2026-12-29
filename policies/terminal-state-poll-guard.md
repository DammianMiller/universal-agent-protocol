# terminal-state-poll-guard

**Category**: custom
**Level**: REQUIRED
**Enforcement Stage**: pre-exec
**Tags**: loop-guard, ci, polling, idempotence

## Rule

Never re-issue a read-only query whose result has already reached a terminal
state. A query is terminal when the answer cannot change without an external
actor acting (a CI run reported `completed`, a job reported a `conclusion`, a
PR reported `MERGED`/`CLOSED`, a process exited, a lock was released).

Concretely:

1. Record the last observed value of any status you poll. If the new value is
   identical AND terminal, stop polling that target. Do not "check once more".
2. A hard budget of 3 polls applies to any single non-terminal target. After
   3 unchanged polls, change strategy: cancel the job, re-run it, take the
   admin path, or escalate to the operator. Repeating the same call is not a
   strategy.
3. `in_progress` with `updated_at: null` and `runner: null` is a dead ghost, not
   pending work. It will not resolve by waiting. Cancel it or override it.
4. Waiting is only valid when the target can change on its own AND you have a
   bounded expectation of when. Otherwise the wait is a busy-loop.

## Why

On 2026-12-29 an agent polled a wedged GitHub Actions run 175 times. The run
had `runner: null`, `updated_at: null`, and steps reporting success with
duration 0. It reached `completed/failure` after roughly 55 minutes and the
agent continued polling it for another ~150 calls. Every call after the first
terminal observation was wasted work, and the pattern is the one this repo's
own loop-hazard ledger already records for `waitforscript` ("script run already
finished and reported its result").

The general form: an agent treats "status may have changed" as unfalsifiable,
so it never stops asking. Terminality is what makes it falsifiable, and a
terminal answer is by definition not going to change.

## Enforcement

Self-check before issuing any status query: have I already seen a terminal
value for this exact target? If yes, do not query it. Report the terminal
value and move on.

CI-side companion: `.github/workflows/deploy-verify.yml` jobs must carry
`timeout-minutes` so a runner that never attaches cannot hold a required
check open indefinitely.
