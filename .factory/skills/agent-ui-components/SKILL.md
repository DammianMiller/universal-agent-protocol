---
name: agent-ui-components
description: Builds AI and agent product surfaces in React from a published item catalog: chat transcripts, streaming tool-call cards, thinking states, approval prompts, agent run traces, token and cost readouts, context meters. Use when a screen must expose what an agent is actually doing. Not for marketing pages (landing-pages) or in-app admin panels (ui-critique).
version: '1.0.0'
category: Frontend
priority: 7
triggers:
  - agent ui
  - ai chat ui
  - tool call card
  - thinking state
  - approval prompt
  - agent run trace
  - token usage display
  - cost readout
  - streaming response ui
  - affectui
  - shadcn registry
  - llms.txt component catalog
compatibility: CLAUDE.md v2.3.0+
---

# Agent and AI Product UI

> **Integration**: Load via `@Skill:agent-ui-components.md` in DECISION LOOP step 5

## Overview

Agent interfaces have a vocabulary that generic component libraries do not cover: a streamed
tool call that resolves into a result, a thinking state that must not look like an error, an
approval that stays legible after it is decided, a trace where costs and tokens belong to each
node rather than the whole run. Hand-rolling these produces surfaces that read as fake.

The reference implementation here is [affectui](https://github.com/flohoeller/affectui): React
items installed from a shadcn-compatible registry, published with a machine-readable catalog
(`https://www.affectui.com/llms.txt`, full text `llms-full.txt`) and an MCP server at
`https://www.affectui.com/api/mcp` exposing `search_components` and `get_component`.

## When to Activate

- Building a chat, agent-run, or approval screen and about to invent the markup.
- A tool-call or streaming state renders but communicates the wrong status.
- Costs, durations, or token counts need to be displayed and the units are unclear.
- The user asks for an "agent dashboard" or "AI chat" surface in React.

## Detection Keywords

"agent UI", "AI chat UI", "tool call card", "thinking state", "approval prompt", "agent trace",
"token usage", "cost readout", "streaming response", "affectUI", "shadcn registry", "llms.txt"

## Protocol

### 1. Search the catalog before writing markup

Query `llms.txt` or the MCP `search_components` tool, then read the item's docs with
`get_component`. Each item documents what it is for **and when not to use it**; honour the
second part. Only reach for hand-written markup after the catalog comes back empty.

### 2. Install items, never fork them

```bash
npx shadcn@latest add https://www.affectui.com/r/<slug>.json
```

Use `<slug>-clean` for the clean style and pick one style per app. Edit the installed file as
little as possible: change content and props, not internals, and do not restyle from outside by
wrapping items in Tailwind utilities. Brand color, font, and radius belong in the shared `--aui-`
tokens in global CSS, set once and read by every item.

### 3. Wire real state, not demo shape

Every status, timer, cost, and step comes from the app: the chat hook's status and tool parts,
the agent's spans and events. Sample data in the docs is a shape to copy, never content to ship,
and labels must name what genuinely happens. Costs and tokens are per node and the items sum the
branches; report times in the unit the docs specify.

Pro-tier items need the user's `AFFECTUI_TOKEN` as a Bearer header on the registry request. Never
ask for it in chat and never write it into a file.

### 4. Restraint rules that make it look professional

- One animated item per area (a message, a card, a panel, the composer), never two side by side.
- Summaries and progress stay gray. No colored dots, rings, or backgrounds around items.
- Nothing jumps: rows and cards keep their size across state changes, and no information is
  duplicated next to an item that already shows it.
- Approvals and decisions remain visible after they are made.
- For a whole new page, start from a published screen (app shell, agent chat, agent run,
  settings, analytics) and replace its demo data.

## Common Pitfalls

- **Editing installed files under `components/ui`.** The next install overwrites the change and the diff becomes unreviewable.
- **Demo content surviving to production.** Check for placeholder names before finishing.
- **Two animated items adjacent.** Visually noisy and the worst tell of generated UI.
- **Aggregating costs wrong.** Summing at the top level instead of per node double-counts branches.
- **Reaching for a colored status dot.** The items already encode status.

## Verification Checklist

- [ ] Catalog searched before hand-writing any agent-surface markup
- [ ] No edits inside installed item files (`git diff` shows content changes only)
- [ ] Every timer, cost, and status bound to real app state
- [ ] No access token anywhere in the diff or in logs
- [ ] One animated item per area, sizes stable across states
- [ ] Type check passes

## References

- [flohoeller/affectui](https://github.com/flohoeller/affectui) - MIT, React items for agent and AI UI
- [affectUI catalog for agents](https://www.affectui.com/llms.txt) - machine-readable item index
- Related skills: `motion-polish` for entrance behavior, `ui-critique` before shipping, `design-system` if the project pins a DESIGN.md

## UAP Protocol Compliance

### MANDATORY Worktree Enforcement

Before applying this skill:
- [ ] **MANDATORY**: Worktree created (`uap worktree create <slug>`)
- [ ] Environment check performed
- [ ] Memory queried for relevant past failures

### Completion Gates Checklist

```
[x] Tests: X/Y (must be 100%)
[x] Outputs verified: ls -la
[x] Type check passes
[x] Worktree created and PR prepared
```

## Memory Integration

```bash
uap memory query "agent ui <component>"   # before starting
uap memory store "<surface> uses <slug> item, needs real <state>" --tags frontend --importance 6
```
