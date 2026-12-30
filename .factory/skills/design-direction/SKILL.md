---
name: design-direction
description: Sets the visual direction before any frontend code: moodboard and references chosen first, one committed direction with a point of view, design tokens written down, anti-references named so the defaults are avoidable. Use when starting a new page or app with no pinned visual language, when a rebuild keeps landing on generic defaults, or when the brief names an era or aesthetic. Not for fixing existing screens (ui-critique).
version: '1.0.0'
category: Frontend
priority: 8
triggers:
  - design direction
  - moodboard
  - art direction
  - visual style
  - make it look unique
  - design tokens
  - design language
  - brand aesthetic
  - style reference
  - pick a style
  - looks generic
  - looks like every ai site
compatibility: CLAUDE.md v2.3.0+
---

# Commit to a Design Direction First

> **Integration**: Load via `@Skill:design-direction.md` in DECISION LOOP step 1

## Overview

Code-first frontend defaults to the statistical mean of the training data: centered hero, three
equal cards, indigo gradient, generous rounding. The fix is to make the aesthetic decision before
the first component exists, in a form someone can reject.

Two references encode this order of operations: [no-slop-design](https://github.com/agshinrajabov/no-slop-design)
(MIT) insists on research and a real moodboard producing tokens before implementation, and
[taste-skill](https://github.com/Leonxlnx/taste-skill) (MIT) pairs art direction with reference
images so the agent has something concrete to aim at.

## When to Activate

- A new page, app, or surface with no existing visual language to inherit.
- Output keeps landing on generic defaults and iterating on code has not helped.
- The brief names something specific: an era, a material, a brand, a mood.
- A design system needs its tokens written down for the first time.

## Detection Keywords

"design direction", "moodboard", "art direction", "visual style", "make it look unique",
"design tokens", "design language", "brand aesthetic", "style reference", "looks generic"

## Protocol

### 1. Gather references before generating anything

Collect 3-6 real examples, each with one line on what to take from it. Include at least one
anti-reference: something that looks like what the defaults would produce, named as the thing to
avoid. Screenshots beat adjectives, because adjectives collapse back to the mean.

### 2. Present distinct directions, then wait

Offer two or three genuinely different directions, not one direction at three intensities. Per
direction: palette with hex values, type pairing with sizes, surface treatment, radius and border
stance, motion posture, and the reference images it came from. Then stop and let the user pick.
A code-first path does not skip the pick: implementing a direction nobody chose wastes the whole
build.

### 3. Write the direction into tokens, not prose

The decision is only durable if it is machine-readable. Record palette, type scale, spacing scale,
radius, and shadow stance as tokens, in whatever the project already uses: CSS custom properties,
a Tailwind config, a theme file, or a DESIGN.md. If the project keeps a DESIGN.md, prefer the
`design-system` skill's interrogation flow so the file stays the single source of truth.

### 4. Honor the brief over your own taste

A pinned aesthetic wins even when it conflicts with what you would choose. Redirecting a clear
brief toward your preference is a failure, not a improvement. If you believe the brief will read
badly, say so once, plainly, and then build what was asked.

### 5. Check the first render against the references

Put the render beside the moodboard. Where it drifted back to defaults, fix the tokens rather
than patching one component: drift at the token level explains every instance at once.

## Common Pitfalls

- **Choosing with words only.** "Modern and clean" produces the generic result you are trying to escape.
- **Three intensities of one idea.** That is not a choice, it is a foregone conclusion.
- **Direction living in chat history.** If it is not in tokens or DESIGN.md, the next session re-derives the defaults.
- **Overriding the brief.** Build what was asked; flag concerns separately.

## Verification Checklist

- [ ] 3-6 references collected with what-to-take notes, plus at least one anti-reference
- [ ] User picked a direction before implementation began
- [ ] Tokens written down in the project's own format
- [ ] First render compared side by side with the references
- [ ] No unexplained drift back to default palettes or type

## References

- [agshinrajabov/no-slop-design](https://github.com/agshinrajabov/no-slop-design) - MIT, moodboard-and-tokens-first
- [Leonxlnx/taste-skill](https://github.com/Leonxlnx/taste-skill) - MIT, art direction with reference images
- [nextlevelbuilder/ui-ux-pro-max-skill](https://github.com/nextlevelbuilder/ui-ux-pro-max-skill) - MIT, broad UX rule catalog for direction setting
- Related skills: `design-system` for DESIGN.md interrogation, `ui-critique` after the build, `landing-pages` for marketing surfaces

## UAP Protocol Compliance

### MANDATORY Worktree Enforcement

Before applying this skill:
- [ ] **MANDATORY**: Worktree created (`uap worktree create <slug>`)
- [ ] Environment check performed
- [ ] Memory queried for relevant past failures

### Completion Gates Checklist

```
[x] Direction chosen by the user, evidence recorded
[x] Tokens committed
[x] Type check passes
[x] Worktree created and PR prepared
```

## Memory Integration

```bash
uap memory query "design direction <project>"   # before starting
uap memory store "<project> direction: <name>, tokens in <file>, anti-ref: <what>" --tags frontend --importance 7
```
