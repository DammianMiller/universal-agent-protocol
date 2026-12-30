---
name: blender-mcp
description: Drives Blender through MCP to author and inspect 3D assets: model and modify meshes, apply modifiers, UV unwrap, assign materials, set up lighting and camera, run headless renders, export to glTF or FBX. Use when 3D mesh or scene work must happen inside Blender from an agent. Not for game-engine import setup (unity-mcp, unreal-engine-developer).
version: '1.0.0'
category: GameDev
priority: 7
triggers:
  - blender
  - blender mcp
  - mesh
  - uv unwrap
  - sculpt
  - modifier stack
  - blender scene
  - gltf export
  - fbx export
  - headless render
  - blend file
compatibility: CLAUDE.md v2.3.0+
---

# Blender MCP Control (3D Asset Authoring)

> **Integration**: Load via `@Skill:blender-mcp.md` in DECISION LOOP step 5

## Overview

Blender is scriptable end to end, and an MCP bridge lets an agent do real asset work instead of guessing at binary files. Two things dominate outcomes: the scene must be in a known state before you mutate it, and every export has to be verified by re-importing, because Blender happily exports assets a game engine cannot use.

## When to Activate

- Generating or modifying meshes, materials, or scene layout in Blender from an agent.
- Batch work across many assets: retopology presets, renaming, re-exporting, LOD passes.
- Producing renders or turntables for review without touching the GUI.
- Preparing a model for a game engine: scale, origin, pivot, materials, export format.

## Detection Keywords

"Blender", "Blender MCP", "mesh", "UV unwrap", "sculpt", "modifier", "Blender scene", "glTF export", "FBX export", "render"

## Protocol Integration

### DECISION LOOP Position

This skill applies at **step 5** of the DECISION LOOP:

```
1. CLASSIFY  -> complexity? backup needed? tools?
2. PROTECT   -> cp file file.bak (for configs, DBs)
3. MEMORY    -> query relevant context + past failures
4. AGENTS    -> check overlaps (if multi-agent)
5. SKILLS    -> @Skill:blender-mcp.md for domain-specific guidance
6. WORK      -> implement (ALWAYS use worktree for ANY file changes)
7. REVIEW    -> self-review diff before testing
8. TEST      -> completion gates pass
9. LEARN     -> store outcome in memory
```

## Protocol

### 1. Detect and connect

```bash
command -v blender || ls /opt/blender*/blender /snap/bin/blender 2>/dev/null
blender --version | head -2
# The community MCP bridge is ahujasid/mcp-for-blender: an addon in Blender plus an MCP server
# Blender must be running with the addon's connect button pressed (GUI action - ask the operator)
```

For unattended batch work, skip the addon and drive Blender directly in background mode:

```bash
blender --background input.blend --python script.py -- --out out.glb
```

### 2. Read scene state before mutating

Ask for the object list, active object, units, and the collection layout first. Blind mutation on a
scene you have not read is how an agent deletes the wrong mesh. Snapshot before destructive steps:
save a versioned copy of the `.blend` (or copy the file) so a bad modifier stack is recoverable.

### 3. Game-ready export checklist

| Check | Why the engine cares |
|-------|----------------------|
| 1 unit = 1 metre, scale applied | wrong size makes physics unusable |
| Origin at the logical pivot (feet, centre) | offset origins break placement and animation |
| Faces outward, no non-manifold geometry | shadow artifacts, collision failures |
| Named materials, packed or relative textures | missing textures on import |
| Tri count within the target budget | mobile budgets are small and hard |
| UVs unwritten overlap-free, one atlas where required | lightmaps and atlases need it |
| Modifiers applied or explicitly kept | unapplied subdivision explodes on import |
| Armature named and rest pose sane | skinned meshes import wrong otherwise |

### 4. Verify by re-import, not by eye

```bash
# Round-trip proof: export, then read the exported file back and assert on it
python3 - <<'PY'
import json, struct
path = 'out.glb'
data = open(path, 'rb').read()
assert data[:4] == b'glTF', 'not a glb'
json_len = struct.unpack('<I', data[12:16])[0]
gltf = json.loads(data[20:20 + json_len])
print('meshes', len(gltf.get('meshes', [])), 'materials', len(gltf.get('materials', [])),
      'images', len(gltf.get('images', [])), 'animations', len(gltf.get('animations', [])))
PY
```

Zero materials or zero images in the readback means the export dropped them, even though Blender
looked correct. Render a turntable to a folder and check the frames exist and are non-blank.

## Common Pitfalls

1. **Exporting with unapplied scale**: the model imports at the wrong size and every collision
   setting tuned against it is now wrong.
2. **Applying modifiers permanently on the only copy**: save a version before you apply; you cannot
   un-apply a modifier stack.
3. **Texture paths absolute**: works on this machine, breaks for everyone else. Pack or use relative.
4. **Assuming the addon is connected**: an MCP call against a Blender that never pressed connect
   fails in a confusing way. Verify the connection first and report it honestly.
5. **Editing a shared library asset**: asset libraries are referenced by many scenes; make a copy or
   you have silently changed every scene using it.

## Verification Checklist

- [ ] Scene state read and recorded before mutation; .blend backed up before destructive steps
- [ ] Game-ready export checklist evaluated, failures listed rather than skipped
- [ ] Exported file re-read programmatically with expected mesh/material/image/animation counts
- [ ] Render or turntable frames exist on disk and are non-blank
- [ ] Source .blend and exported asset both committed or delivered where the project expects them

## References

- [ahujasid/mcp-for-blender](https://github.com/ahujasid/mcp-for-blender) - community Blender MCP plugin (create and modify meshes, materials, lighting, scene control)
- Deeper catalog: `vendor/gamedev-agent-skills/skills/disciplines/create-game-assets/SKILL.md` and `game-visuals`
- Related skills: `image-to-3d` (generates the base mesh), `auto-rigging` (skeleton next), `procedural-textures` (its materials)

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
