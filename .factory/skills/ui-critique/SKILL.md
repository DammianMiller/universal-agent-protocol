---
name: ui-critique
description: Judge a finished interface against a craft rubric before calling it done: hierarchy, contrast, alignment, spacing rhythm, states and edge cases, empty and error views, responsive collapse, and the tells that read as generated. Use after building or changing any screen, when the user says it looks off, or just before shipping a frontend change. Not for staying on a pinned design system (design-system) and not for backend code.
version: '1.0.0'
category: Frontend
priority: 8
triggers:
  - ui critique
  - design review
  - design critique
  - looks off
  - looks wrong
  - polish the ui
  - frontend self check
  - accessibility pass
  - empty state
  - error state
  - responsive check
  - ship the screen
compatibility: CLAUDE.md v2.3.0+
---

# Interface Self-Critique

> **Integration**: Load via `@Skill:ui-critique.md` in DECISION LOOP step 7

## Overview

The gap between working UI and good UI is almost entirely inspection: someone looked at the
rendered page at real sizes in real states. Agents skip that step and ship the first render.
This skill makes it a gate.

The most complete published version of this rubric is
[impeccable](https://github.com/pbakaus/impeccable) (Apache-2.0), whose
`reference/critique-rubric.md`, `audit.md`, and `component-review.md` encode what a design
director checks. Its two most transferable rules are the ones agents violate most: verify at
shipped sizes rather than by reading source, and treat the brief as authoritative over your own
taste.

## When to Activate

- A screen was just built or reshaped and is about to be declared finished.
- The user says something looks off, cheap, or obviously generated but cannot name it.
- A frontend pull request needs a reviewer's eye that is not a linter.
- A redesign versus refinement decision is on the table.

## Detection Keywords

"UI critique", "design review", "looks off", "looks wrong", "polish the UI", "frontend self
check", "accessibility pass", "empty state", "error state", "responsive check", "ship the screen"

## Protocol

### 1. Look at it rendered, at the sizes you ship

Read source for structure; judge only the rendered result. Drive a real browser or headless
capture and check at minimum: 1440, 1024, 768, and 390 width. Batch the findings, then fix in one
pass rather than editing blind between screenshots.

### 2. Separate refinement from redesign before touching anything

Refinement keeps the incumbent identity, behavior, copy, and everything outside the stated scope:
ask before replacing factual copy or adding claims. Redesign keeps product truth, content, and
constraints but treats the old look as evidence of what not to repeat. Do not split the
difference by polishing a look the user asked you to replace.

### 3. Work the rubric in this order

1. **Content truth.** Wrong labels, invented stats, placeholder names. Nothing else matters yet.
2. **States.** Loading, empty, error, partial, overflow, zero results, one result, ten thousand.
3. **Hierarchy.** Is the primary action unmistakable? Count the competing primaries.
4. **Space rhythm.** Distances should follow a scale, not a series of one-off margins.
5. **Alignment.** Edges line up across siblings; nothing is optically off by three pixels.
6. **Contrast and legibility.** Text on fills, focus rings visible, motion honoring reduced-motion.
7. **Responsive collapse.** What gets dropped or reordered at each break, deliberately.
8. **Microcopy.** Buttons say what happens. Errors say what to do next.

### 4. Hunt the generated-UI tells

Equal-weight cards in a row of three or four; a gradient on everything; centered hero plus
centered subtitle plus two buttons; rounded corners with a colored left border; gray text under a
heading that repeats the heading; icons in colored circles; lorem-derived copy; stats with no
source; a footer wider than the content. Each individually fine, together unmistakable.

### 5. Report what you found, then fix in one pass

List findings by severity against the rubric. Do not quietly rewrite scope: surface what you
changed and what you deliberately left alone.

## Common Pitfalls

- **Reviewing source code instead of the rendered page.** Layout bugs are invisible in JSX.
- **Fixing one finding, re-shooting, fixing the next.** State drifts and you ship incoherent spacing.
- **Treating the rubric as a taste override.** A pinned aesthetic wins over your preference.
- **Skipping the empty state.** It is the state every new user sees and the one nobody builds.

## Verification Checklist

- [ ] Rendered captures taken at all four widths and actually looked at
- [ ] Loading, empty, error, and overflow states exist and are not `TODO`
- [ ] Focus visible on every interactive element; reduced-motion honored
- [ ] Generated-UI tell list checked explicitly
- [ ] Findings recorded before fixes; scope unchanged outside the request

## References

- [pbakaus/impeccable](https://github.com/pbakaus/impeccable) - Apache-2.0 critique, audit, and component-review rubrics
- [agshinrajabov/no-slop-design](https://github.com/agshinrajabov/no-slop-design) - pre-build direction setting
- Related skills: `dashboard-ui` and `landing-pages` for surface-specific checks, `motion-polish` for animation judgment, `design-system` when a DESIGN.md is pinned

## UAP Protocol Compliance

### MANDATORY Worktree Enforcement

Before applying this skill:
- [ ] **MANDATORY**: Worktree created (`uap worktree create <slug>`)
- [ ] Environment check performed
- [ ] Memory queried for relevant past failures

### Completion Gates Checklist

```
[x] Rendered evidence captured and reviewed
[x] Tests: X/Y for any behavior change
[x] Type check passes
[x] Worktree created and PR prepared
```

## Memory Integration

```bash
uap memory query "ui critique <surface>"   # before starting
uap memory store "<surface> recurring defect: <finding>" --tags frontend --importance 6
```
