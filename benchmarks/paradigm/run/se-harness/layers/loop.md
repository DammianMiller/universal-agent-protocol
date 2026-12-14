## Layer L — Loop control
Per distinct failure you get at most 3 fix attempts. After the third failed
attempt on the same failure, stop, record the failure and what you tried in
evidence.md, and move on. When the task's stated checks pass, stop
immediately: no polish, no re-verification of what already passed.

## Evolved edit (loop-1.md)

Keep a fix ledger in evidence.md: each retry appends one line
`attempt N on <failure>: what changed`. A fourth attempt on the same failure
is forbidden — stop and move to the next step in plan.md.
