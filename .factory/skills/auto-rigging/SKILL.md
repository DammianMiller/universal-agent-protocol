---
name: auto-rigging
description: Rigs a static mesh for animation using learned riggers like UniRig: generate a skeleton, bind skin weights, retarget onto an existing armature, and validate the rig by posing it. Use when a generated or modelled character needs bones and skinning, or when a rig must be transferred between meshes. Not for authoring animation clips (motion-generation) or engine import settings (unity-mcp).
version: '1.0.0'
category: GameDev
priority: 6
triggers:
  - rigging
  - autorig
  - skeleton
  - bones
  - skinning
  - skin weights
  - armature
  - retarget
  - bind pose
  - weight painting
  - unirig
compatibility: CLAUDE.md v2.3.0+
---

# Automatic Skeleton Rigging

> **Integration**: Load via `@Skill:auto-rigging.md` in DECISION LOOP step 5

## Overview

A mesh without a skeleton is a statue. Rigging is the unglamorous step that eats artist hours, and learned riggers now produce usable skeletons and skin weights for humanoids and quadrupeds in seconds. The catch is that rigs fail silently: weights look plausible in the viewer and then a shoulder inverts on the first animation. Validation means posing the rig, not looking at it.

## When to Activate

- A modelled or generated character has no skeleton and needs one.
- A rig exists on one mesh and must transfer to another (retargeting a pack of variants).
- Skin weights cause tearing or collapsing at joints and need diagnosis.
- An animation library must drive many differently-proportioned characters.

## Detection Keywords

"rigging", "autorig", "skeleton", "bones", "skinning", "weights", "armature", "retarget", "bind pose", "UniRig"

## Protocol Integration

### DECISION LOOP Position

This skill applies at **step 5** of the DECISION LOOP:

```
1. CLASSIFY  -> complexity? backup needed? tools?
2. PROTECT   -> cp file file.bak (for configs, DBs)
3. MEMORY    -> query relevant context + past failures
4. AGENTS    -> check overlaps (if multi-agent)
5. SKILLS    -> @Skill:auto-rigging.md for domain-specific guidance
6. WORK      -> implement (ALWAYS use worktree for ANY file changes)
7. REVIEW    -> self-review diff before testing
8. TEST      -> completion gates pass
9. LEARN     -> store outcome in memory
```

## Protocol

### Hardware reality check

These models are VRAM-hungry and slow without a discrete GPU. Before promising output:

```bash
nvidia-smi --query-gpu=name,memory.total,memory.used --format=csv,noheader
```

State the measured headroom, then choose: local run, hosted API, or hand the asset task to the
operator with a written spec. An agent that starts a 20+ GiB model load on a busy card disrupts
every other workload on that card. Check occupancy before loading, and release the model when done.

### 2. Choose the rigging route

| Route | When |
|-------|------|
| Engine auto-rig (Unity Humanoid, Unreal IK Retargeter) | humanoids conforming to a known layout; cheapest, most reliable |
| Learned rigger (UniRig) | arbitrary skeletons including quadrupeds and props; non-conforming meshes |
| Manual skin paint | hero characters, faces, and anywhere weights are the product |

### 3. Run a learned rigger

```bash
# VAST-AI-Research/UniRig: diverse skeleton rigging from a single mesh
git clone https://github.com/VAST-AI-Research/UniRig.git && cd UniRig
pip install -r requirements.txt
python scripts/infer_rigging.py --mesh character.glb --skeleton biped --out rigged.glb
```

Rig in batches with logged outputs so a whole cast is processed identically. Keep the input mesh and the rig file paired in version control; a rig bound to a mesh that later changes topology is broken silently.

### 4. Validate by posing, never by looking

A rest-pose mesh proves nothing. Force extreme angles on every joint and check for the three classic failures:

```python
# In Blender via the MCP bridge: rotate each bone to ~70 degrees, render, revert
import bpy
for bone in bpy.context.active_object.pose.bones:
    bone.rotation_mode = 'XYZ'
    for axis in ('rotation_euler',):
        bone[axis][0] = 1.22   # ~70 deg on one axis
    bpy.context.view_layer.update()
# export the posed mesh and inspect it: collapsing, tearing, and inverted normals show here
```

| Failure | Cause | Fix |
|---------|-------|-----|
| Candy-wrapping twist at the shoulder | weights spread across a rotating joint | tighten influence set, add twist bones |
| Tearing at the hip or armpit | missing influence or hard weight cut-off | smooth falloff, shared vertices at seams |
| Limb collapses to a point | two competing influences at ~50/50 | renormalize, cap influences per vertex |
| Mesh detached from limb | unweighted vertices | select zero-weight vertices, assign explicitly |

### 5. Retarget rather than re-animate

Author animation once on a source rig and retarget by bone-name or semantic mapping to every character. Store one canonical bone naming table in the project and enforce it; two naming conventions in one project is the root cause of most animation-not-playing bugs.

## Common Pitfalls

1. **Accepting a rest-pose preview as validation**: every rigging bug is invisible at rest.
2. **Unlimited influences per vertex**: mobile skinned shaders cap at four. Cap explicitly or the
   engine drops weights differently than Blender previewed them.
3. **Rigging then re-modelling the mesh**: any topology change invalidates the skin weights.
4. **Bone naming drift**: retargeting is name-driven. One canonical table or animation silently stops
   playing on the newest characters.
5. **Scaling the armature separately from the mesh**: non-uniform scale on bones produces sheared
   deformation no weight painting can fix.

## Verification Checklist

- [ ] Skeleton generated with expected bone count and hierarchy for the character type
- [ ] Every vertex has at least one influence; zero-weight vertex count is zero
- [ ] Influences per vertex capped for the target platform
- [ ] Extreme-pose renders produced for each joint group and inspected for the failure table above
- [ ] Bone naming matches the project's canonical retargeting table

## References

- [VAST-AI-Research/UniRig](https://github.com/VAST-AI-Research/UniRig) - SIGGRAPH 2025, one model for diverse skeleton rigging
- Related skills: `blender-mcp` (authoring and validation host), `motion-generation` (what drives the rig), `image-to-3d` (mesh source)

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
