---
name: motion-polish
description: Judges and implements UI animation using the standard motion vocabulary: staggered entrances, spring physics, origin-aware popovers, morphs, rubber-banding, shared-element transitions, layout-shift fixes, and reduced-motion fallbacks. Use when something moves, feels sluggish or janky, or when a name for the effect you mean is missing. Not for color or layout work.
version: '1.0.0'
category: Frontend
priority: 7
triggers:
  - animation
  - motion
  - transition feels wrong
  - janky animation
  - spring animation
  - stagger
  - shared element transition
  - reduced motion
  - layout shift
  - easing curve
  - animate on mount
  - gesture feedback
compatibility: CLAUDE.md v2.3.0+
---

# UI Motion and Animation

> **Integration**: Load via `@Skill:motion-polish.md` in DECISION LOOP step 5

## Overview

Most motion work goes wrong because the effect was never named: the implementer reaches for
`transition: all` instead of deciding that a popover should grow from the button that opened it.
A shared vocabulary turns "make it feel nice" into a specific, reviewable instruction.

The reference library is [emilkowalski/skills](https://github.com/emilkowalski/skills) (MIT),
whose `animation-vocabulary`, `animate-expo`, `choreograph`, and `fix-layout-shift` skills cover
the glossary, recipes, orchestration, and CLS work respectively.

## When to Activate

- An interaction exists but feels wrong and nobody can say why.
- Motion must be named for review, or written down for another implementer.
- Jank, dropped frames, or a layout shift during animation is reported.
- A gesture needs physical feedback: overscroll, drag resistance, snap-back.

## Detection Keywords

"animation", "motion", "transition feels wrong", "janky", "spring", "stagger", "shared element",
"reduced motion", "layout shift", "easing", "animate on mount", "gesture feedback"

## Protocol

### 1. Name the effect before coding it

Say which of these it is, in that word: **stagger** (items entering in a cascade), **morph** (one
shape becomes another), **origin-aware entrance** (a popover grows from its trigger, not its own
center, which is the CSS default), **shared-element / crossfade**, **rubber-banding** (resistance
past a boundary), **parallax**, **reveal**. If no term fits, the effect is probably two effects and
should be split.

### 2. Choose physics or duration, deliberately

Fixed-duration easing is cheap and predictable. Springs feel physical, interrupt naturally
mid-flight, and are the right default for gestures and anything drag-driven. Do not mix the two on
one element. Never use `transition: all`: it animates properties you did not intend and stalls on
layout properties.

### 3. Animate cheap properties only

`transform` and `opacity` stay on the compositor. `width`, `height`, `top`, `left`, and `margin`
trigger layout every frame. For size changes, animate `transform: scale` and accept the visual
compromise, or use a grid-rows or FLIP technique. Confirm with a performance trace rather than
assuming smoothness.

### 4. Fix layout shift before adding motion

Anything that changes size after paint is a CLS bug dressed as animation: images without
dimensions, fonts without fallback metrics, late-mounted content pushing the page. Reserve space
first, then animate within it.

### 5. Choreograph multi-part moments

When several elements move together, decide the order and the overlap up front: what leads, what
follows, the per-item delay in a stagger, and what must never move at the same time. Keep total
duration under roughly 400ms for UI feedback and shorter for anything the user waits on repeatedly.

### 6. Honor reduced motion, and keep a fallback path

Wrap decorative movement in a reduced-motion check that leaves the interface fully usable:
elements appear in their end state rather than never appearing. Mount entrance animations must not
be the only path to visibility; if the animation is skipped, the content must still be there.

## Common Pitfalls

- **Animating layout properties.** Drops frames on every mid-range device.
- **`transition: all`.** Animates size and position unexpectedly and fights itself.
- **Motion as decoration on a task surface.** A data table does not need a staggered entrance every sort.
- **No reduced-motion branch.** Content that only appears via animation becomes invisible.
- **Duration creep.** 600ms feels luxurious once and maddening the hundredth time.

## Verification Checklist

- [ ] Effect named before implementation, and named in the diff description
- [ ] Trace shows no layout or paint thrash during the animation
- [ ] Reduced-motion path leaves everything visible and usable
- [ ] Interrupting mid-animation does not leave the element stranded
- [ ] No `transition: all` in the change

## References

- [emilkowalski/skills](https://github.com/emilkowalski/skills) - MIT motion vocabulary, recipes, orchestration, CLS fixes
- Related skills: `ui-critique` for judgment after implementing, `agent-ui-components` for one-animated-item-per-area

## UAP Protocol Compliance

### MANDATORY Worktree Enforcement

Before applying this skill:
- [ ] **MANDATORY**: Worktree created (`uap worktree create <slug>`)
- [ ] Environment check performed
- [ ] Memory queried for relevant past failures

### Completion Gates Checklist

```
[x] Performance trace captured for the animated path
[x] Reduced-motion verified by hand
[x] Type check passes
[x] Worktree created and PR prepared
```

## Memory Integration

```bash
uap memory query "motion <surface>"   # before starting
uap memory store "<effect> works via <technique>, avoids <property>" --tags frontend --importance 6
```
