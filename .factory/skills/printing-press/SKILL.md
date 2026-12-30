---
name: printing-press
description: Finds and wires up agent-native CLIs from the printingpress.dev catalog of 634 tools: search the catalog, read a record's install command and MCP binary, then register that MCP entry into uap mcp-router with env-var placeholders. Use before hand-writing an API client, or when a router entry for some vendor API is missing. Not for authoring the client itself.
version: '1.0.0'
category: Integration
priority: 7
triggers:
  - printingpress
  - printing press
  - printingpress.dev
  - agent-native cli
  - pp search
  - pp register
  - mcp server catalog
  - mcp router
  - install cli for api
  - community cli library
compatibility: CLAUDE.md v2.3.0+
---

# Printing Press Catalog Integration

> **Integration**: Load via `@Skill:printing-press.md` in DECISION LOOP step 5

## Overview

[printingpress.dev](https://printingpress.dev/) is a public catalogue of 634 agent-native
CLIs, each printed as a Go binary plus a skill and usually an MCP server. The design bets
are the ones an agent benefits from directly: a local SQLite mirror instead of a remote API
call, compound commands instead of ten round trips, and a CLI instead of raw HTTP.

The catalogue API is read-only, public, and needs no key, so discovery is cheap. The
expensive part of adopting one of these tools used to be reading its README and hand-writing
an `mcpServers` block. `uap pp` does that mechanically: a catalogue record already names the
MCP binary, its transports, its auth type, and the env vars it needs.

## When to Activate

- A task needs access to some external service and you do not know whether a good CLI exists.
- The user names a service and asks for an agent-friendly way to drive it.
- An MCP server for a specific API must be added to `uap mcp-router` and the config format is unclear.
- You are about to write an API client and want to check for prior art first (pattern 38).

## Detection Keywords

"printingpress", "printing press", "agent-native CLI", "pp search", "pp register", "MCP server catalog", "mcp router", "install CLI for API", "community CLI library"

## Protocol Integration

### DECISION LOOP Position

This skill applies at **step 5** of the DECISION LOOP:

```
1. CLASSIFY  -> complexity? backup needed? tools?
2. PROTECT   -> cp file file.bak (for configs, DBs)
3. MEMORY    -> query relevant context + past failures
4. AGENTS    -> check overlaps (if multi-agent)
5. SKILLS    -> @Skill:printing-press.md for domain-specific guidance
6. WORK      -> implement (ALWAYS use worktree for ANY file changes)
7. REVIEW    -> self-review diff before testing
8. TEST      -> completion gates pass
9. LEARN     -> store outcome in memory
```

## Protocol

### 1. Search before you build

```bash
uap pp search --query slack                  # free text
uap pp categories                            # 22 shelves with counts
uap pp search --category developer-tools --mcp-ready full
```

`mcp` in the left column means the catalogue lists an MCP server binary; `mcp~` means
partial; `cli` means binary only. Prefer `full` when the goal is a router entry.

### 2. Read the record before installing anything

```bash
uap pp show linear
```

This prints the binary name, the MCP binary, transports, tool count, and the required env
vars, flagging which ones are unset in your environment. The env list is the decision
point: a tool whose key you do not have is not usable no matter how good it is.

### 3. Install only with explicit consent

```bash
uap pp install linear --yes
```

Installation shells out to `npx -y @mvanhorn/printing-press-library install <slug>`, which
runs third-party code from npm. The command refuses without `--yes`, and it builds that
argument list itself from a validated slug rather than executing a command string from the
catalogue. On an unattended run, do not add `--yes` on your own initiative.

### 4. Register into the router

```bash
uap pp register linear                 # ./mcp.json (wins over every harness config)
uap pp register linear --global        # ~/.factory/mcp.json
uap pp register linear --config path   # explicit
```

The written entry looks like this, and the placeholder is the point:

```json
{
  "mcpServers": {
    "linear-pp": {
      "command": "linear-pp-mcp",
      "args": [],
      "transport": "stdio",
      "env": { "LINEAR_API_KEY": "${LINEAR_API_KEY}" }
    }
  }
}
```

`src/mcp-router/config/parser.ts` expands `${VAR}` at load time, so the secret stays in the
environment and never lands in a file that might get committed. Registration backs up the
previous file, writes atomically, and is idempotent. It refuses to touch a file whose JSON is
broken rather than overwriting it.

### 5. Bulk registration is scoped and dry-run by default

```bash
uap pp sync --category auth              # dry run, lists what would change
uap pp sync --category auth --yes        # writes them
uap pp sync --query project --yes        # search-scoped
```

`sync` only considers entries with `mcp_ready: full`. Registering servers whose binaries are
not installed produces a router that lists them and fails to connect, so follow with
`uap pp install <slug> --yes` for the ones you actually intend to use.

### 6. Confirm through the router

```bash
uap mcp-router list
uap mcp-router discover --query linear
```

`list` reading the new key is the proof the write landed where the router looks.

## Common Pitfalls

- **Registering before installing.** The config entry is valid and the server will not start. Install first, or install immediately after.
- **Unset env var.** The entry is fine but the server cannot authenticate. `pp show` flags this before you register; heed it.
- **Transport mismatch.** Records can list `http` as well as `stdio`. Registration prefers `stdio` because it is constructible offline; an HTTP entry needs a URL the catalogue does not publish. If a service is HTTP-only, hand-write that entry.
- **Writing to the wrong file.** `./mcp.json` takes priority over every harness config because the parser loads it last. Use `--global` when you want the server available to every project.
- **Treating the site as an installer.** printingpress.dev describes tools; installing is the npm package's job. Never run an install command copied off a web page.
- **Assuming a key exists because a CLI exists.** Roughly half the catalogue needs credentials.

## Verification Checklist

- [ ] `uap pp show <slug>` returned the MCP binary and its env vars
- [ ] Every required env var is set, or the user has been told which is missing
- [ ] `uap pp install <slug> --yes` succeeded (with consent), or the binary was already present
- [ ] `uap mcp-router list` shows `<slug>-pp`
- [ ] No secret value appears in any written file: `grep -n "API_KEY" mcp.json` shows `${...}` only

## References

- [printingpress.dev](https://printingpress.dev/) - catalogue site
- [API for developers](https://printingpress.dev/developers) - read-only, no key, 600 req/min advisory
- [cli-printing-press](https://github.com/mvanhorn/cli-printing-press) - the generator
- [printing-press-library](https://github.com/mvanhorn/printing-press-library) - the printed CLIs and their skills
- Related UAP surfaces: `uap mcp-router`, `uap mcp-setup`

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
uap memory query "printingpress <service>"   # before starting
uap memory store "<service> works via <slug>-pp, needs <ENV_VAR>" --tags integration --importance 6
```
