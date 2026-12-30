---
name: landing-pages
description: Builds marketing, brand, and campaign pages that do not look machine-made: persuasive above-the-fold structure, copy hierarchy and real claims, a distinct visual world instead of defaults, section-by-section intent, and conversion checks at every width. Use for homepages, product launches, pricing, campaign microsites, and portfolio sites. Not for in-app product screens (dashboard-ui) or agent chat surfaces.
version: '1.0.0'
category: Frontend
priority: 7
triggers:
  - landing page
  - marketing page
  - homepage
  - product page
  - pricing page
  - campaign page
  - microsite
  - brand page
  - above the fold
  - hero section
  - call to action
  - conversion copy
compatibility: CLAUDE.md v2.3.0+
---

# Landing and Brand Pages

> **Integration**: Load via `@Skill:landing-pages.md` in DECISION LOOP step 5

## Overview

Marketing surfaces are where generated design is most obvious, because the goal is persuasion and
the defaults optimize for nothing. The failure is structural, not cosmetic: sections that all
carry equal weight, claims with no evidence behind them, and a hero that could belong to any
product.

References: [hallmark](https://github.com/Nutlope/hallmark) (MIT) targets exactly this problem for
Claude Code, Cursor, and Codex; [taste-skill](https://github.com/Leonxlnx/taste-skill) (MIT) brings
art direction with reference imagery. Set the visual world first with `design-direction`.

## When to Activate

- A homepage, launch page, pricing page, or campaign microsite is needed.
- A page exists but reads flat, generic, or indistinguishable from competitors.
- Copy needs a hierarchy and the real numbers behind its claims.

## Detection Keywords

"landing page", "marketing page", "homepage", "product page", "pricing page", "campaign page",
"microsite", "brand page", "above the fold", "hero section", "call to action", "conversion"

## Protocol

### 1. Establish persuasion structure before visuals

Write the argument first in one line per section: who this is for, what changes for them, why
believe it, what to do next. Every section earns its place by advancing that argument. Cut sections
that only add bulk.

### 2. Above the fold does one job

One proposition, one supporting line, one primary action. A headline that names the product rather
than the outcome is the most common miss. The primary action must be unmistakable: count the
competing primaries and reduce to one, with at most one quiet secondary.

### 3. Make claims checkable

Specific numbers with a stated source, named customers who agreed to be named, real screenshots of
the real product. Never invent stats, logos, testimonials, or review scores. If the fact is not
available, the section waits or says something honest instead.

### 4. Vary section weight so the page has rhythm

Three identical feature cards is the tell. Decide which section is the hero argument and give it
more room, then let supporting sections be quieter. Alternate structure, not just background
color, between sections.

### 5. Render and read it at shipped widths

Check 1440, 1024, 768, and 390. At 390 the fold is much shorter than it appears on desktop, so the
proposition and action must both survive there. Read the copy aloud end to end; awkward sentences
are obvious out loud and invisible in source.

### 6. Restraint on effects

Ambition is appropriate on a persuasive surface, but effects that delay content, scroll-jack, or
loop behind the text cost more than they add. Content stays readable and reachable at all times.

## Common Pitfalls

- **Invented proof.** Fake logos and stats are the worst possible trade. Ship without the section.
- **Equal-weight sections.** Flat, skimmable-to-nothing, and instantly recognizable as generated.
- **Two primary buttons in the hero.** Pick one.
- **Gradient on everything.** One treatment, applied deliberately.
- **Desktop-only composition.** Most traffic is the narrow width you checked last.

## Verification Checklist

- [ ] One line per section written before building, each earning its place
- [ ] Single primary action in the fold, verified at all four widths
- [ ] Every number has a source or the claim is removed
- [ ] Real screenshots and real names only
- [ ] Rendered at 1440/1024/768/390 and actually looked at
- [ ] Copy read end to end for awkwardness

## References

- [Nutlope/hallmark](https://github.com/Nutlope/hallmark) - MIT, anti-slop skill for marketing surfaces
- [Leonxlnx/taste-skill](https://github.com/Leonxlnx/taste-skill) - MIT, art direction with references
- Related skills: `design-direction` first for the visual world, `ui-critique` before shipping, `motion-polish` for entrances

## UAP Protocol Compliance

### MANDATORY Worktree Enforcement

Before applying this skill:
- [ ] **MANDATORY**: Worktree created (`uap worktree create <slug>`)
- [ ] Environment check performed
- [ ] Memory queried for relevant past failures

### Completion Gates Checklist

```
[x] Copy and structure reviewed before implementation
[x] Rendered evidence at four widths
[x] No invented claims (checked against source list)
[x] Type check passes
[x] Worktree created and PR prepared
```

## Memory Integration

```bash
uap memory query "landing page <product>"   # before starting
uap memory store "<page> argument: <line>, proof gap: <what is missing>" --tags frontend --importance 6
```
