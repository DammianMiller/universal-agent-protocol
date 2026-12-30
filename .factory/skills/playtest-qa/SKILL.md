---
name: playtest-qa
description: Playtests a game the way a player does and reports what breaks: scripted playthroughs, input fuzzing, death and pause edge-case sweeps, save corruption and resume checks, frame-drop capture, regression replay of a reported bug. Use for game QA, 'play it and tell me what breaks', and pre-build verification. Not for unit tests or browser page QA.
version: '1.0.0'
category: GameDev
priority: 8
triggers:
  - playtest
  - game qa
  - playthrough
  - bug hunt
  - fuzz inputs
  - edge case sweep
  - save load check
  - game smoke test
  - regression replay
  - frame drop capture
compatibility: CLAUDE.md v2.3.0+
---

# Playtest and Game QA

> **Integration**: Load via `@Skill:playtest-qa.md` in DECISION LOOP step 5

## Overview

Games fail in ways unit tests cannot see, because the failure lives in the interaction between systems over time: pausing during death, saving during a transition, holding jump at a ledge, dying on the exact frame a checkpoint writes. This skill drives the game as an adversary and records what happens with enough evidence to reproduce it.

## When to Activate

- A mechanic just shipped and needs to be attacked, not admired.
- A bug was reported and needs a deterministic reproduction before it is fixed.
- A build is about to ship and needs a smoke pass across the states that break games.
- Frame rate or memory regressed and needs the exact input pattern that causes it.
- A design change needs player-facing evidence: did it make the game better?

## Detection Keywords

"playtest", "game QA", "playthrough", "bug hunt", "fuzz", "edge cases", "save/load", "smoke test", "regression", "frame drops"

## Protocol Integration

### DECISION LOOP Position

This skill applies at **step 5** of the DECISION LOOP:

```
1. CLASSIFY  -> complexity? backup needed? tools?
2. PROTECT   -> cp file file.bak (for configs, DBs)
3. MEMORY    -> query relevant context + past failures
4. AGENTS    -> check overlaps (if multi-agent)
5. SKILLS    -> @Skill:playtest-qa.md for domain-specific guidance
6. WORK      -> implement (ALWAYS use worktree for ANY file changes)
7. REVIEW    -> self-review diff before testing
8. TEST      -> completion gates pass
9. LEARN     -> store outcome in memory
```

## Protocol

### 1. Play it before you judge it

Run the real build. Read the log stream while you play; a game can be playable and spam errors every
frame. Record the starting state (build commit, platform, resolution, settings) in the report header.

### 2. The adversarial state sweep

Every row below has broken a shipped game. Run them against each interactive system:

| Sweep | Input pattern | Failure to watch for |
|-------|---------------|----------------------|
| Pause boundary | pause and resume at every state, incl. mid-animation | stuck input, timers running while paused |
| Death boundary | die during transition, cutscene, save, menu open | soft lock, lost progression, respawn in the void |
| Save boundary | save, quit mid-level, resume ten times | duplicated items, stat drift, corrupted slot |
| Input storm | mash every button, hold two directions, alt-tab | queued actions firing after the fact |
| Boundary geometry | run into every wall and ledge, clip corners | stuck geometry, falling through floors |
| Window stress | resize, minimize, lose focus mid-action | camera desync, resolution-dependent hitboxes |
| Time abuse | long pause then act; leave idle for an hour | overflow timers, audio desync, stale AI |

### 3. Instrument for evidence, not opinions

```bash
rg -n 'ERROR|Exception|assert' player.log | head -20
# Frame time distribution, not "it felt laggy"
rg -o 'frame_ms=[0-9.]+' player.log | sort -t= -k2 -n | tail -5
```

Keep a bounded ring buffer of input plus entity state so a report can name the frame that broke. A
bug report is: build, exact steps, expected, actual, frequency out of N attempts, log excerpt, saved
state or capture. Frequency matters: one-in-fifty bugs are real and get closed as unreproducible
without it.

### 4. Regression replay

Every fixed bug becomes a scripted replay: the input sequence that triggered it plus the assertion
that failed. Add it to a suite that runs before a build ships. A fix without a replay is a fix that
will regress.

### 5. Playtest with humans, measure behaviour

For design questions, scripted playtesting proves correctness, not fun. Hand the build to someone who
has not seen it, say nothing, and record where they look for the goal, what they try, and where they
quit. Do not answer their questions; the questions are the finding.

## Common Pitfalls

1. **Testing your own happy path**: you know where the secret door is. The report must come from a
   player state you do not have.
2. **Fixing without a reproduction**: an unreproducible bug fix is a guess that changes timing.
3. **Treating a crash as the only failure**: progression loss, unfair deaths, unreadable text and
   dead ends outrank a clean crash.
4. **Silent flake dismissal**: an intermittent failure has a deterministic cause. Log enough to find
   it before closing the ticket.
5. **Automating the wrong layer**: a bot that only clicks buttons proves the UI works, not that the
   game is winnable.

## Verification Checklist

- [ ] Sweep table run against each interactive system, results recorded per row
- [ ] Every finding has steps, frequency out of N attempts, expected vs actual, and a log excerpt
- [ ] Fixed bugs have a scripted replay added and passing
- [ ] Frame time and memory measured and compared against the previous build
- [ ] Ship blockers separated from polish items, both reviewed

## References

- [genex-games/genex-desktop](https://github.com/genex-games/genex-desktop) - open-source app that builds and plays games across Unreal, Unity, Godot, Roblox, and Three.js; useful as a harness target for automated playthroughs
- Deeper catalog: `vendor/gamedev-agent-skills/skills/web-engines/web-game-playtest/SKILL.md` and `workflows/game-loop/SKILL.md`
- Related skills: `game-director` (consumes the report at gates), `game-design` (owns the balance verdict)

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
