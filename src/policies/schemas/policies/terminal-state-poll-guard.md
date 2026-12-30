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

Python enforcer `terminal_state_poll_guard.py` (pre-exec, shell tools only). It
cannot see tool RESULTS, so it cannot read the terminal flag directly; it
enforces the enforceable half of the rule — the poll budget. A status-shaped
command (`gh run|job|pr view|checks|api actions/...`, `systemctl
is-active|show|status`, `curl` of a status endpoint, `ps -p`/`pgrep`, `tail` of
a log) is fingerprinted after quoted text and leading env assignments are
stripped, and the 4th identical query inside `TERMINAL_POLL_WINDOW` (default
900s) is blocked with the strategies that actually move the target. Budget and
window are `TERMINAL_POLL_BUDGET` / `TERMINAL_POLL_WINDOW`; the whole guard is
`UAP_TERMINAL_POLL_OFF=1`. State is `.uap/terminal_poll.json` (honouring
`UAP_STATE_DIR`); unwritable state fails open rather than wedging work.

The self-check still applies where the enforcer cannot see: before any status
query, ask whether you already hold a terminal answer for that exact target. If
you do, report it and move on — the enforcer only catches the repeat, not the
intent.

CI-side companion: `.github/workflows/*.yml` jobs must carry `timeout-minutes`
so a runner that never attaches cannot hold a required check open indefinitely.

```rules
- title: "A terminal status query is never re-issued; a non-terminal one has a 3-poll budget"
  keywords: [gh, run, job, pr, checks, systemctl, status, poll, wait, curl, ps]
  antiPatterns: [re-poll-terminal-target, identical-status-command-repeat, unbounded-wait]
```
