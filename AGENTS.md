<!-- UAP-MEMORY-BRIDGE:START (managed by `uap memory bridge`) -->
## Memory — managed by UAP (unified, cross-agent)

Your persistent memory is the **UAP memory system** — ONE store shared by every
coding agent on this project, NOT a per-agent memory file. Use it, not a local one:

- **Recall FIRST** on non-trivial work: `uap memory query "<topic>"` (semantic long-term search).
- **Store** durable facts/decisions/lessons: `uap memory store "<fact>"`.
- **Status**: `uap memory status`.

Recent UAP memories (auto-mirrored — do not hand-edit; refresh with `uap memory bridge`):
  - (goal, i9) basalt-fn-bf16ple LIVE 2026-12-20 (:8080, alias qwen3.8-flash-next-bf16-engram-basalt; strata-nvfp4 stopped). KEY POSTURE LESSON: for the 95
  - (goal, i9) basalt-BF16-engram VERDICT REVERSED to YES (supersedes earlier NO): basalt 0.9.0 reads BF16 PLE rows natively (ngram.hpp PleFormat::BF16; lo
  - (goal, i9) sevo3 wall-extension campaign final (910e6837, same binary as sevo2, wall 225→330min): 3/5 = 60% (r1/r3/r5 ACCEPT 7/7, r4 6/7 P6-game-over, 
  - (goal, i9) sevo2 uplift campaign final (feature/102-sevo2-uplift, 6c4c23a4): uap-agile 1/5 = 20% (r9 ACCEPT 7/7 — the uplifted stack cleared the full f
  - (goal, i9) sevo-bench sevo1 FINAL: uap-agile 1/5 (r3 ACCEPT 7/7; r4 FAIL P6; r5 FAIL P4-P7), raw 5/5, se-style 5/5. Thresholds: harness-lift NOT MET, u
  - (goal, i9) sevo-bench uap-agile r3 = ACCEPT 7/7 frozen probes (incl P5 score-increments, P6 game-over) on feature/100-sevo-bench dist 2.100.2. Fix chai
  - (goal, i9) CONTINUATION uap-fd4940f8 v2.100.0 2026-12-10T02:02: queue recovery now uses descriptor-anchored atomic exchange (Linux renameat2/Darwin ren
  - (goal, i9) CONTINUATION uap-fd4940f8 2026-12-10: final 15-file candidate uses Node built-in IPC socketpair, not FIFOs, after reviewer confirmed fd0 cha

Read and write here so every agent compounds the same knowledge instead of siloed recall.
<!-- UAP-MEMORY-BRIDGE:END -->

# AGENTS.md - UAP Integration for Codex CLI

## Universal Agent Protocol (UAP)

This project uses UAP for persistent memory, multi-agent coordination,
pattern libraries, and policy enforcement across sessions.

## Session Start

At the beginning of each session, run the following to load context:

```
bash .codex/hooks/session-start.sh
```

## Memory System

Use the UAP memory system to query and store knowledge:

- **Query memory**: `uap memory query "<search terms>"`
- **Store lesson**: `uap memory store "<content>" --importance <1-10>`
- **Memory status**: `uap memory status`

## Worktree Workflow

All code changes MUST use worktrees for safe git workflow:

1. `uap worktree create <slug>` - Create isolated worktree
2. Make changes in the worktree directory
3. `uap worktree cleanup <id>` - Clean up after merge
4. `uap worktree list` - List active worktrees

## Pattern Library

Query task-relevant patterns before starting work:

- `uap patterns query "<task description>"`

## Task Management

- `uap task create "<description>"` - Create a new task
- `uap task list` - List current tasks
- `uap task ready` - Check task readiness

## Agent Coordination

- `uap agent status` - Show agent coordination status
- `uap dashboard` - Show UAP session dashboard

## Quality Gate

When `.uap/quality-metrics.json` exists, the quality-metrics gate polices
complexity, coverage, duplication, and explicit `any` types on changed code:

- `uap quality check` - Check for new or worsened metric violations
- `uap quality baseline --update` - Freeze current debt into `.uap/quality-baseline.json` (reviewer sign-off required)

## Pre-Compact

Before context compaction, save state:

```
bash .codex/hooks/pre-compact.sh
```
