---
name: dashboard-ui
description: Builds and audits dashboards, admin consoles, and data tables for scanability instead of decoration: buried actions surfaced, dense tables that stay readable, filters and sorts that persist, alignment of numeric columns, drill-down paths, and empty or partial data states. Use when data density makes a screen hard to read, or for internal tools, analytics, and operations views. Not for marketing pages.
version: '1.0.0'
category: Frontend
priority: 7
triggers:
  - dashboard
  - admin panel
  - data table
  - internal tool
  - analytics view
  - dense table
  - filters and sorting
  - scan the data
  - hard to read table
  - drill down
  - bulk actions
  - pagination
compatibility: CLAUDE.md v2.3.0+
---

# Dashboard and Data-Dense UI

> **Integration**: Load via `@Skill:dashboard-ui.md` in DECISION LOOP step 5

## Overview

Operational screens fail in the opposite way to marketing pages: they prioritize looking arranged
over being readable. The common defects are predictable and checkable: the action most users need
sits behind a hover or an icon, numbers are left-aligned so magnitudes cannot be compared, and
filters reset when you navigate away.

[no-slop-ui](https://github.com/LeoStehlik/no-slop-ui) (MIT) is a review checklist written
specifically to spot buried actions and hard-to-scan tables in generated frontends; its
`references/banned-patterns.md` enumerates the tells.

## When to Activate

- A table, console, analytics view, or admin screen is being built, or someone complains it is hard to read.
- Users cannot find the primary action on a data screen.
- Numeric columns, filters, pagination, or drill-down behavior need to be decided.
- An internal tool needs to work for someone who uses it eight hours a day.

## Detection Keywords

"dashboard", "admin panel", "data table", "internal tool", "analytics view", "dense table",
"filters and sorting", "scan the data", "hard to read", "drill down", "bulk actions", "pagination"

## Protocol

### 1. Rank the actions by real frequency, then place them

List what users actually do on the screen and how often. The frequent action gets a visible,
labeled control. Icon-only and hover-only treatments are reserved for rare or destructive actions,
and every icon-only control needs a tooltip and a keyboard path.

### 2. Make tables scannable

- Numbers right-aligned or decimal-aligned so magnitudes compare visually; use tabular figures.
- One column carries emphasis (usually the identifying column); the rest stay quiet.
- Consistent row height, and consistent alignment within a column across every page.
- Units and currencies shown once in the header, not repeated per cell.
- Columns that matter most survive narrow widths; the rest collapse behind a details view.
- Truncation always reveals the full value on demand.

### 3. Make the data plumbing durable

Filters, sort column and direction, pagination position, and active tab belong in the URL so a
screen is shareable and a back navigation lands where the user expects. Show result counts next to
filters. Bulk actions state exactly how many rows are selected and what will happen.

### 4. Design the boring states

Empty because no data exists, empty because filters exclude everything, loading, partial failure,
and stale data all need to be distinguishable. Zero results must offer a way out (clear filters),
not just an illustration. If the screen is empty for a new user, the empty state is the onboarding.

### 5. Give every aggregate a drill-down

A KPI tile that cannot be clicked into its underlying rows is decoration. Each number should lead
to the records that produced it, with the filter state carried through.

### 6. Bench against real volume

Test with one row, twenty rows, and ten thousand. Sortable columns and filters must still behave at
scale, and long values must not break the grid. A screen verified against three rows of demo data
tells you nothing.

## Common Pitfalls

- **Hover-only actions.** Invisible on touch devices and to anyone using a keyboard.
- **Left-aligned numbers.** Destroys magnitude comparison.
- **Filter state in component memory only.** Breaks refresh, back, and share.
- **One empty state for both empties.** Users conclude the tool is broken.
- **KPI tiles with no drill-down.** Numbers nobody can audit.
- **A colored card grid as the whole design.** Equal-weight cards are the generated-UI tell.

## Verification Checklist

- [ ] Action list ranked by frequency, with placement justified
- [ ] Numbers aligned and tabular; units in headers
- [ ] Filters, sort, and page reflected in the URL
- [ ] Four distinct no-data/loading states implemented
- [ ] Every aggregate opens its underlying rows
- [ ] Verified with one, twenty, and ten thousand rows

## References

- [LeoStehlik/no-slop-ui](https://github.com/LeoStehlik/no-slop-ui) - MIT, dashboard and table review checklist
- Related skills: `ui-critique` for the general pass, `design-system` for token compliance

## UAP Protocol Compliance

### MANDATORY Worktree Enforcement

Before applying this skill:
- [ ] **MANDATORY**: Worktree created (`uap worktree create <slug>`)
- [ ] Environment check performed
- [ ] Memory queried for relevant past failures

### Completion Gates Checklist

```
[x] States verified at one, twenty, and ten thousand rows
[x] URL state round-trips (refresh and back)
[x] Type check passes
[x] Worktree created and PR prepared
```

## Memory Integration

```bash
uap memory query "dashboard <surface>"   # before starting
uap memory store "<screen> readability defect: <defect>" --tags frontend --importance 6
```
