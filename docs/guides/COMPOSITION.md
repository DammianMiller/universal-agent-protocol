# Composing UAP with OPA and PR review tools
> **🧭 Where this fits in your management job:** STANDARDS & REVIEW, the tooling boundary. No single layer covers every need. **What it delivers:** where OPA at the tool plane and PR-review bots stop, and what only UAP's executable gates pick up, so you staff the review stack deliberately instead of by accident.

UAP is a single-operator tool. It has no user auth, no teams, no hosted tier.
When more than one person (or more than one trust boundary) touches the same
agent fleet, you meet those needs with the surrounding tools rather than by
adding a team tier to UAP. This guide is the recipe: OPA for org-wide
authorization, CodeRabbit or Greptile for PR-stage review, and where each one
stops and UAP picks up.

## The three planes

| Plane | Who governs it | What it answers |
|---|---|---|
| Org authorization | OPA | Which agent may call which tool, with what parameters, right now |
| Edit / commit / ship | UAP | Where edits land, which gates ran, is the work verified |
| Pull request | CodeRabbit / Greptile | Post-hoc review of the finished diff |

The planes do not overlap much, which is why they compose. OPA sits at
runtime and decides per-call. UAP sits between the agent and your repository
and gates the work while it is being written. PR review sees the diff after
the fact. A violation UAP blocks never reaches the PR; a finding OPA denies
never becomes a tool call.

## OPA for agent authorization

OPA is the general-purpose, deterministic policy engine. Use it when the
question is "may this agent do this?" across a whole org — many repos, many
agents, central policy. UAP's enforcers are the complement, not the
substitute: they are pre-built for coding-agent failure modes (worktree
discipline, test gates, self-protection) and hook directly into harness
events with no sidecar to run.

A typical split:

- OPA decides tool permissions per identity, repo, and environment — for
  example, deny writes outside project directories for unreviewed agents, or
  deny destructive commands outside maintenance windows.
- UAP decides repository integrity per project — the worktree gate, the
  build/test gates, the quality budgets, the evidence artifact.

Wire OPA in front of whatever serves tool calls in your setup (a gateway, a
proxy sidecar, or a harness that consults policy at call time). A deny rule
has the shape of any other Rego deny: match the agent identity, the tool,
and the arguments, and return a decision with a reason the harness can show
the agent. Keep OPA rules about *who may do what*; keep UAP gates about
*whether the work is done and verified*. Duplicating one in the other is the
main maintenance trap.

## PR-stage review

CodeRabbit and Greptile review the pull request after the code is written.
UAP's gates run earlier, so the PR reviewer inherits a smaller, cleaner
diff: the agent's work already passed build, tests, lint, and quality
budgets before the commit existed.

What to expect from the combination:

- UAP reduces what the reviewer has to catch. It cannot eliminate review:
  UAP's declared gates prove what was declared, not that the requirement was
  met. A reviewer (human or LLM) still reads for intent.
- PR review tools are advisory by default on their own; treat their findings
  as a second net, not a gate UAP depends on.
- UAP's quality gate is deterministic budgets (complexity, coverage,
  duplication, explicit `any`). Review bots are LLM judgment. They catch
  different defect classes; run both rather than choosing.

## What composition does not give you

- UAP's ceiling stays local. The dashboard binds unauthenticated on your
  machine, and the evidence artifact is only trustworthy inside this
  checkout. Do not point a hosted reviewer at `.uap/` state; it is not a
  portable attestation.
- OPA does not make UAP multi-tenant. It governs the tool plane; it does not
  add user accounts, hosted memory, or shared dashboards.

If you later need CI-consumable signed evidence, that is a separate design
problem (a signature scheme and a new trust root) and is tracked as such in
[COMPARISON.md](../reference/COMPARISON.md) — not something the composition
recipe provides.
