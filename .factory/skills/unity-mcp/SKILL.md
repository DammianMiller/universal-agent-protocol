---
name: unity-mcp
description: Drives the Unity Editor through MCP: create and edit GameObjects and prefabs, arrange scenes, inspect AssetDatabase references and GUIDs, add components, run menu items, read editor console errors. Use when Unity editor state must be manipulated or inspected from outside the editor. Not for gameplay C# math or balance work (game-design).
version: '1.0.0'
category: GameDev
priority: 7
triggers:
  - unity
  - unity editor
  - gameobject
  - prefab
  - assetdatabase
  - unity scene
  - unity mcp
  - unity component
  - menu item
  - unity console
  - scriptableobject
compatibility: CLAUDE.md v2.3.0+
---

# Unity Editor MCP Control

> **Integration**: Load via `@Skill:unity-mcp.md` in DECISION LOOP step 5

## Overview

Unity's editor is a live process with a scriptable API, and the fastest way for an agent to work in it is an MCP bridge calling that API rather than hand-editing YAML scenes. Scene and prefab files are YAML with GUID references; writing them by hand is possible and routinely corrupts imports, meta files, and prefab overrides.

## When to Activate

- Unity editor state must change while the editor is open, without clicking through UI.
- Many similar assets or objects need the same edit (rename, retag, reassign a material).
- A bug needs facts from inside the editor: what references this asset, what the console said.
- A build must be produced and its size inspected from the command line.

## Detection Keywords

"Unity", "Unity Editor", "GameObject", "Prefab", "AssetDatabase", "Unity scene", "Unity MCP", "component", "ScriptableObject", "menu item"

## Protocol Integration

### DECISION LOOP Position

This skill applies at **step 5** of the DECISION LOOP:

```
1. CLASSIFY  -> complexity? backup needed? tools?
2. PROTECT   -> cp file file.bak (for configs, DBs)
3. MEMORY    -> query relevant context + past failures
4. AGENTS    -> check overlaps (if multi-agent)
5. SKILLS    -> @Skill:unity-mcp.md for domain-specific guidance
6. WORK      -> implement (ALWAYS use worktree for ANY file changes)
7. REVIEW    -> self-review diff before testing
8. TEST      -> completion gates pass
9. LEARN     -> store outcome in memory
```

## Protocol

### 1. Detect the bridge before assuming one

```bash
# CoplayDev/unity-mcp is the common bridge: an editor package plus a server process
command -v uvx || command -v uv
rg -l 'UnityMcpBridge|unity-mcp' Assets/ Packages/ 2>/dev/null
# The Unity editor must already be running with the bridge package imported
```

If no bridge exists, install the editor package and register the server in the agent's MCP config,
then ask the operator to open the project. Opening an editor is a GUI action; do not fake it or
claim a bridge is live when it is not.

### 2. Prefer API calls over file writes

Work through the bridge (execute C# in the editor domain) for anything touching scenes, prefabs, or
materials. Reserve direct file writes for plain-text assets: scripts, ShaderLab, assembly defs,
project settings you can verify. If you must write a scene or prefab, close the editor, back up the
file, and reimport to confirm nothing dropped.

### 3. Read the console before and after every batch

Editor console errors are the ground truth for a failed edit. After each mutation, fetch console
entries of type Error and fail the step if any appeared. An MCP call that returns success while the
editor logged a compile error has failed. Never stack a second mutation on a failed compile; the
editor is running stale assemblies.

### 4. Assets and references

- Reference assets by path through `AssetDatabase`, never by copying files around the tree. Moving a
  file without its `.meta` sibling reassigns its GUID and silently severs references.
- After adding assets, force `AssetDatabase.Refresh()` and wait for import before using them.
- Prefab edits go through the prefab asset or an explicit override, not by editing a scene instance
  and assuming it propagates.

### 5. Batch, then save explicitly

Editor mutations are not persisted until saved. Batch the work, then mark dirty and save the scene,
or call `AssetDatabase.SaveAssets()`. Verify by re-reading the value through the bridge, not by
trusting the setter.

## Common Pitfalls

1. **Editing scene YAML by hand while the editor is open**: the editor overwrites your change, or
   worse, writes its stale copy on the next save.
2. **Assuming domain reload finished**: after a script change the editor reloads and in-flight calls
   land in a half-initialized domain. Poll until the bridge reports ready.
3. **Deleting a `.meta` file**: breaks that asset's GUID and every reference to it.
4. **Forgetting to save the scene**: everything you did is lost when the editor closes.
5. **Build size panic without a report**: enable the build report before concluding what got large.

## Verification Checklist

- [ ] Bridge reachable and editor domain reloaded after script changes
- [ ] Console has zero errors after the last mutation
- [ ] Edited scene or asset actually saved and re-read back with expected values
- [ ] Reference integrity checked for any asset moved or renamed
- [ ] Screenshot or scene dump captured as evidence of the resulting state

## References

- [CoplayDev/unity-mcp](https://github.com/CoplayDev/unity-mcp) - Unity Editor MCP bridge: asset and scene tooling, console access
- Deeper catalog: `vendor/gamedev-agent-skills/skills/unity/` (animation, input system, physics, NavMesh, ScriptableObjects, build pipeline, build size)
- Related skills: `game-design` for rules, `game-director` for scope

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
