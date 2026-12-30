---
name: game-director
description: Coordinates a game project end to end like a director: concept pitch and approval, preproduction vertical slice, phase gates between milestones, scope cuts when a milestone slips, sign-off before implementation. Use for milestone planning, go/no-go decisions, and keeping a multi-session game build on scope. Not for mechanic math (game-design) or engine-specific code.
version: '1.0.0'
category: GameDev
priority: 7
triggers:
  - game director
  - producer
  - milestone
  - phase gate
  - preproduction
  - vertical slice
  - scope cut
  - prototype plan
  - shippable build
  - design review
  - go for production
compatibility: CLAUDE.md v2.3.0+
---

# Game Director (Studio Pipeline Coordinator)

> **Integration**: Load via `@Skill:game-director.md` in DECISION LOOP step 5

## Overview

Runs a game the way a studio runs it: a sequence of decisions with explicit approval points, where each phase produces an artifact the next phase consumes. The director does not write gameplay code; it decides what gets built next, what gets cut, and whether a phase may open. Most stalled game projects are not blocked by code, they are blocked by an unanswered decision nobody wrote down.

## When to Activate

- A game idea needs to become a scoped plan with phases and a slice.
- A milestone is slipping and something has to be cut, not postponed.
- Work is spread thin: many half-finished systems, nothing playable end to end.
- Several sessions or agents are working the same game and need one authoritative direction.
- A build is proposed for release and needs a structured go/no-go.

## Detection Keywords

"game director", "producer", "milestone", "phase gate", "preproduction", "vertical slice", "scope", "roadmap", "go/no-go", "shippable"

## Protocol Integration

### DECISION LOOP Position

This skill applies at **step 5** of the DECISION LOOP:

```
1. CLASSIFY  -> complexity? backup needed? tools?
2. PROTECT   -> cp file file.bak (for configs, DBs)
3. MEMORY    -> query relevant context + past failures
4. AGENTS    -> check overlaps (if multi-agent)
5. SKILLS    -> @Skill:game-director.md for domain-specific guidance
6. WORK      -> implement (ALWAYS use worktree for ANY file changes)
7. REVIEW    -> self-review diff before testing
8. TEST      -> completion gates pass
9. LEARN     -> store outcome in memory
```

## Protocol

### 1. Establish the one-page brief

Write `docs/design/vision.md` before any code: premise in two sentences, the fantasy (what the
player gets to be), three pillars (qualities every feature is judged against), the target session
length, and the explicit non-goals. Every later dispute resolves against this file, not memory.

### 2. Gate the phases

| Gate | Artifact that must exist and pass review |
|------|------------------------------------------|
| Concept | one-page brief, comparable titles, reason this is fun |
| Prototype | one mechanic proven playable, throwaway code allowed |
| Preproduction | vertical slice at final quality for one segment, control scheme settled |
| Production | full feature list with owners and estimate per feature |
| Polish | content complete, bug bar set, no new features without a scope change |
| Release | release checklist run, rollback plan written |

A gate is passed by reading the artifact and recording the verdict with a date. Verbal approval is
how scope creep enters.

### 3. Slice by experience, not by system

Do not schedule "inventory system, then combat, then audio". Schedule "the player survives the
first two minutes and wants to play again", which touches all three. A slice is the smallest
complete experience you would show someone.

### 4. Cut forward

When a milestone slips, remove features from the milestone, never quality from the feature. Record
every cut with its reason in `docs/design/decisions.md` so it is not re-proposed next week. Keep one
line per decision: date, decision, reason, revisit condition.

### 5. Read the playtest, then decide

Playtest output (`playtest-qa`) is the only evidence that counts at a gate. Ask three questions of
every report: did players understand the goal, did they do the thing you designed, where did they
stop having fun. A green technical report with confused players is a failed gate.

## Common Pitfalls

1. **Prototyping into production**: prototype code proves a mechanic, it does not become the shipped
   system. Expect to rewrite it, budget for that, keep the prototype on a branch.
2. **Estimating the fun**: you cannot schedule "fun". Schedule the number of playtest iterations you
   can afford and let each one change the design.
3. **Silent scope growth**: a feature added without a written decision was traded against nothing.
   Every addition names what it displaces.
4. **Gateless acceleration**: skipping a review to save a day typically costs a week when the wrong
   mechanic reaches production.
5. **Direction by committee with no record**: three agents each improving a mechanic in a different
   direction is worse than one mediocre mechanic.

## Verification Checklist

- [ ] `docs/design/vision.md` exists and states pillars and non-goals
- [ ] Every open phase gate has a dated verdict recorded
- [ ] `docs/design/decisions.md` has an entry for each scope change made this session
- [ ] The milestone slice is playable start to finish, even if short
- [ ] Playtest evidence is attached to the gate verdict it informed

## References

- [Donchitos/Claude-Code-Game-Studios](https://github.com/Donchitos/Claude-Code-Game-Studios) - director-style agent roster (creative director, game designer, producer, QA lead) plus director phase gates; the reference model for this skill
- Deeper catalog: `vendor/gamedev-agent-skills/skills/workflows/game-loop/SKILL.md` and `workflows/game-jam/SKILL.md`
- Related skills: `game-design` (the artifact this skill gates), `playtest-qa` (the evidence it consumes)

## UAP Protocol Compliance

### MANDATORY Worktree Enforcement

Before applying this skill:
- [ ] **MANDATORY**: Worktree created (`uap worktree create <slug>`)
- [ ] Schema diff gate completed (if tests involved)
- [ ] Environment check performed
- [ ] Memory queried for relevant past failures

### Completion Gates Checklist

```
[x] Schema diffed against test expectations
[x] Tests: X/Y (must be 100%, run 3+ times)
[x] Outputs verified: ls -la
[x] Worktree created and PR prepared
[x] MANDATORY cleanup after PR merge
```

## Memory Integration

```bash
uap memory query "<domain keywords>"   # before starting
uap memory store "<lesson>" --tags gamedev --importance 7
```
