# Platform & Harness Reference

> Universal Agent Protocol (UAP) v2.51.0

> **🏭 Where this fits:** Cross-cutting, the same line, whichever floor you work
> on. **What it delivers:** every station of your [delivery pipeline](../guides/DELIVERY_PIPELINE.md)
>, the guards, the policy gate, the lean-context router, shows up in whichever
> agent harness you already use, so your rules travel with you instead of living
> in one tool.

You shouldn't have to rebuild the factory just because you switched agents. UAP
integrates with 10 agent harnesses so the same enforcement layer follows you
across all of them. The canonical list is `ALL_TARGETS` in `src/cli/hooks.ts`.
Every platform receives the UAP enforcement layer: lifecycle hooks, the
DB-driven policy gate, and (where supported) the hierarchical MCP router.

Once those hooks are installed, UAP runs automatically in that harness: it
mediates the agent's tool calls, memory recall and writes, worktree isolation,
policy blocks, output compression, with nothing invoked by hand. Agent use is
hands-off; the CLI stays the operator surface for direct work.

## Supported platforms

| Target flag | Platform | Config location | Integration style |
|-------------|----------|-----------------|-------------------|
| `claude` | Claude Code | `.claude/settings.local.json` + `.claude/hooks/` | Native hook events |
| `factory` | Factory.AI Droid | `.factory/settings.local.json` + `.factory/hooks/` | Native hook events (`$FACTORY_PROJECT_DIR`) |
| `cursor` | Cursor | `.cursor/hooks.json` + `.cursor/hooks/` | Native hook events |
| `vscode` | VSCode | `.claude/settings.local.json` + `.claude/hooks/` | Claude Code hook format (via third-party skills) |
| `opencode` | OpenCode | `.opencode/plugin/uap-session-hooks.ts` + `.opencode/hooks/` | TypeScript plugin |
| `codex` | Codex CLI | `AGENTS.md`, `.codex/config.toml`, `.codex/hooks/`, `.agents/skills/` | AGENTS.md + skills + MCP server |
| `forgecode` | ForgeCode | `.forge/forgecode.plugin.sh` + `.forge/hooks/` | ZSH plugin |
| `omp` | Oh-My-Pi | `.uap/omp/settings.json` + `.uap/omp/hooks/{pre,post}/` | omp pre/post hook dirs |
| `hermes` | Hermes Agent (NousResearch) | `~/.hermes/config.yaml` + `~/.hermes/agent-hooks/` | **Global** YAML config + MCP |
| `pi` | Pi coding agent | `~/.pi/agent/models.json` + `~/.pi/agent/mcp.json` | **Global** models list (guardrail proxy) + MCP |

> **Hermes is global.** Its config lives under `~/.hermes` (or `$HERMES_HOME`),
> so it is excluded from the default project install loop (`PROJECT_TARGETS`).
> Installing it requires an explicit `-t hermes`. `status`/`doctor` still report it.
>
> **Pi is global too.** Its UAP surface is the models list — a `uap` provider in
> `~/.pi/agent/models.json` (configurable via `$PI_CODING_AGENT_DIR`) pointing at
> the guardrail proxy, with per-model profile headers capping each session — plus
> the MCP router in `~/.pi/agent/mcp.json`. Installing it requires an explicit
> `-t pi`. Pi has no native lifecycle hook events, so its policy gating is
> MCP-routed (the codex class); `/model` lists the UAP local models and `/mcp`
> manages the router inside a session.

## Support matrix

| Platform | Lifecycle hooks | Worktree/Bash guards | Policy gate | MCP router |
|----------|-----------------|----------------------|-------------|------------|
| Claude Code | Native | Yes | Hard (PreToolUse) | Yes |
| Factory.AI | Native | Yes | Hard (PreToolUse) | Yes |
| Cursor | Native | Yes | Hard (preToolUse) | Yes |
| VSCode | Native (Claude format) | Yes | Hard (PreToolUse) | Yes |
| OpenCode | Plugin events | Yes | Hard (`tool.execute.before` → exit 2 blocks) | Yes |
| Codex CLI | Advisory (no native pre-tool event) | Advisory | Hard for MCP-routed tools; advisory for native edit/bash | Yes (`[mcp_servers.uap]`) |
| ForgeCode | ZSH plugin | Yes (scripts) | Via gate script | — |
| Oh-My-Pi | pre/post dirs | Yes | Yes (`uap-policy-gate.sh`) | — |
| Hermes | `pre_tool_call` / `on_session_start` | `pre_tool_call` matcher | Hard via `uap-policy-gate-hermes.sh` (emits block JSON) | Yes (`mcp_servers.uap`) |
| Pi | — (no native lifecycle events) | — | Hard for MCP-routed tools; advisory for native edit/bash | Yes (`~/.pi/agent/mcp.json`) |

> **Gating notes.** Codex CLI has no native pre-tool-use hook event, so policy
> gating is **hard** only for tools routed through the UAP MCP server
> (`execute_tool` runs the PolicyGate) and **advisory** for Codex-native
> edit/bash. `uap hooks doctor` reports Codex as MCP-gated. Hermes hooks are
> fail-open by design, but the UAP gate always emits a decision JSON so real
> blocks are enforced; Hermes prompts once to approve each hook command
> (`~/.hermes/shell-hooks-allowlist.json`) unless `hooks_auto_accept: true`.
> Pi is in the Codex class: no native pre-tool event (its extension seam is a
> separate round), so `uap hooks doctor` reports Pi as MCP-gated too, and its
> distinguishing UAP surface is the models list — the `uap` provider routes
> every session through the guardrail proxy with per-model profile headers.

> **OpenCode seam notes.** OpenCode never runs the shared `.sh` lifecycle
> scripts, the plugin (`uap-session-hooks.ts`) IS the seam, so two steering
> surfaces live there: the `session.created` handler injects the
> `uap loops --steer` digest (recurring loop classes across sessions) beside
> the memory context, and `session.idle` runs the runtime gate then applies a
> **bounded auto-continue** when the gate fails, opencode cannot hard-block a
> stop, so a premature stop with a failing gate is resumed through
> `client.session.prompt` instead of left wedged. Bounds: never after a proxy
> hard stop (ERROR-LOOP / LOOP-ESCALATE deliberately ended the session), never
> past `UAP_AUTO_CONTINUE_MAX` (default 2), never twice for the identical
> failure. `UAP_AUTO_CONTINUE=0` disables; a stop with green gates is left
> alone (usually a human interrupt).

## Lifecycle hooks installed

The shared hook scripts (copied from `templates/hooks/`) are wired into each
platform's lifecycle events:

| Script | Event | Purpose |
|--------|-------|---------|
| `session-start.sh` | SessionStart | Injects recent memory context. |
| `pre-tool-use-edit-write.sh` | PreToolUse (Edit/Write/MultiEdit) | Worktree file guard, **blocks** edits outside worktree dirs. |
| `pre-tool-use-bash.sh` | PreToolUse (Bash) | Dangerous-command guard, **blocks** force push, `terraform apply`, etc. |
| `uap-policy-gate.sh` | PreToolUse | DB-driven policy gate (`policies.db` + `.policy-tools/*.py`). |
| `post-tool-use-edit-write.sh` | PostToolUse (Edit/Write) | Build gate + backup reminder after edits. |
| `post-tool-use-read.sh` | PostToolUse (Read/Grep/Glob) | Writes `.uap/read_log.state`, the evidence `codebase-read-before-plan` gates on. |
| `pre-compact.sh` | PreCompact | Flushes a compaction marker to memory. |
| `post-compact.sh` | PostCompact | Re-injects policy awareness after compaction. |
| `stop.sh` | Stop | Completion-gate checklist + session cleanup. |
| `session-end.sh` | SessionEnd | Agent deregistration + backup retention. |
| `loop-protection.sh` | — | Loop/spawn protection. |

## Install & verify

```bash
uap hooks install              # install for all PROJECT_TARGETS (excludes hermes and pi)
uap hooks install -t claude    # install for a single platform
uap hooks install -t hermes    # required to install the global Hermes config
uap hooks install -t pi        # required to install the global Pi models list + MCP
uap hooks status               # per-platform script + settings status (all targets)
uap hooks doctor               # health check across all targets
```

The MCP router is configured separately and across all harnesses with:

```bash
uap mcp-setup                  # configure the hierarchical MCP router everywhere
uap mcp-router start           # run the stdio MCP router server
```
