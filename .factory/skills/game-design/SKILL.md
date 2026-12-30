---
name: game-design
description: Designs the game itself: game design document, core loop, mechanic rules, difficulty curve, progression and unlocks, economy balance tables, win and lose conditions. Use when a mechanic is unclear, unfun, or unbalanced and you need explicit rules and numbers. Not for engine APIs, project scheduling (game-director), or interface styling (design-system).
version: '1.0.0'
category: GameDev
priority: 8
triggers:
  - game design
  - gdd
  - core loop
  - mechanic
  - balance
  - difficulty curve
  - progression
  - economy
  - reward schedule
  - win condition
  - tuning
  - gameplay rules
compatibility: CLAUDE.md v2.3.0+
---

# Game Design (Mechanics, Loops, and Balance)

> **Integration**: Load via `@Skill:game-design.md` in DECISION LOOP step 5

## Overview

Turns "the game should be fun" into rules and numbers a programmer can implement and a tester can falsify. The core unit is the loop: an action the player takes, a consequence they read, and a reason to take it again. Balance is the relationship between player capability and challenge over time, written as a table before it is tuned by feel.

## When to Activate

- A mechanic exists as a vibe and nobody can state its rules precisely.
- The game is too easy, too hard, or flat across the whole session.
- Currency, damage, drop rates, or cooldowns need values that hold together.
- Progression feels like a treadmill: bigger numbers, same decisions.
- A feature request arrives that is really a symptom of a broken loop.

## Detection Keywords

"game design", "GDD", "core loop", "mechanic", "balance", "difficulty", "progression", "economy", "rewards", "tuning", "win condition"

## Protocol Integration

### DECISION LOOP Position

This skill applies at **step 5** of the DECISION LOOP:

```
1. CLASSIFY  -> complexity? backup needed? tools?
2. PROTECT   -> cp file file.bak (for configs, DBs)
3. MEMORY    -> query relevant context + past failures
4. AGENTS    -> check overlaps (if multi-agent)
5. SKILLS    -> @Skill:game-design.md for domain-specific guidance
6. WORK      -> implement (ALWAYS use worktree for ANY file changes)
7. REVIEW    -> self-review diff before testing
8. TEST      -> completion gates pass
9. LEARN     -> store outcome in memory
```

## Protocol

### 1. Write the loop before the feature list

State it in one line each, at three depths:

```
Minute loop:  aim -> shoot -> read hit feedback -> reposition
Session loop: clear encounter -> spend reward on build -> harder encounter
Meta loop:    unlock archetype -> new build possible -> new reason to replay
```

If the minute loop is not fun in a grey-box prototype, no amount of meta progression saves the game.
Build and test the minute loop first.

### 2. Specify rules the way tests read them

For each mechanic write: the state it owns, the inputs that change it, the transition rule as a
formula, what the player is told happened, and the failure case. Ambiguity here is the bug source:

```
Dodge: state = cooldown (0..1.5s) | input = dash pressed while grounded
Rule: if cooldown == 0 -> velocity *= 6 for 0.18s, cooldown = 1.5
Feedback: trail VFX + audio cue; on blocked input play nothing (silence reads as broken)
Failure: mid-air dash -> ignored, no input buffer
```

### 3. Balance as a table, tuned by measurement

Write the intended curve before opening the engine. Player capability against challenge per hour:

| Hour | Player power | Challenge | Intended feeling |
|------|--------------|-----------|------------------|
| 0.0-0.5 | base | 0.8x base | competent |
| 0.5-2.0 | +2 unlocked abilities | 1.4x | growing |
| 2.0-4.0 | build-defining choice | 2.2x with respite | mastery |

Then measure the real distribution (deaths per minute, clear rate, time in area) and adjust the
table, not individual numbers in isolation. Store values in one data file the game reads, never
scattered through code.

### 4. Difficulty has three separate knobs

Difficulty (challenge magnitude), complexity (number of systems to manage), and friction (annoyance:
load times, unreadable text, tight timing windows). Players asking for "easier" mean any of the
three. Fix friction always, offer a difficulty option, keep complexity fixed unless the design changes.

### 5. Deeper catalog

`vendor/gamedev-agent-skills/skills/` holds 82 engine-agnostic design skills that are not routed
directly. Read them by path when the topic matches: `disciplines/game-feel`,
`disciplines/level-design`, `disciplines/physics-tuning`, `disciplines/procedural-gen`,
`genres/platformer`, `genres/roguelike`.

## Common Pitfalls

1. **Designing in prose instead of numbers**: "damage scales nicely" is not implementable. Write the
   formula, or hand the programmer an argument they will make anyway.
2. **Balancing against your own skill**: you are the worst possible playtester. Balance against the
   target player's measured performance.
3. **Rewarding the wrong verb**: whatever the score counts is what players do. If score rewards
   kills, players stop exploring.
4. **Scaling instead of tuning**: multiplying both enemy health and player damage by ten keeps the
   fight identical while every number looks bigger. Change ratios and timings.
5. **Feature requests taken literally**: "add a minimap" usually means navigation is failing. Fix the
   cause.

## Verification Checklist

- [ ] Core loop written at minute/session/meta depth
- [ ] Each mechanic has a rule spec with state, input, formula, feedback, and failure case
- [ ] All tunable values live in one data file the game loads (no magic numbers in code)
- [ ] Difficulty curve table exists and measured telemetry compared against it
- [ ] GDD updated to reflect what shipped, not what was planned

## References

- [gamedev-skills/awesome-gamedev-agent-skills](https://github.com/gamedev-skills/awesome-gamedev-agent-skills) - 82 design and engine skills; mirrored locally under `vendor/gamedev-agent-skills/` (Apache-2.0, see its NOTICE)
- [Donchitos/Claude-Code-Game-Studios](https://github.com/Donchitos/Claude-Code-Game-Studios) - game designer, systems designer, economy designer role definitions
- Related skills: `game-director` (approves this artifact), `playtest-qa` (tests it)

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
