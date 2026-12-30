---
name: image-to-3d
description: Generates 3D models from a single image or a text prompt using local generative models like TRELLIS: produces a textured mesh or Gaussian representation, then decimates and retopologizes it for game use. Use for concept-to-mesh, prop fill, greyboxing art, or when an artist is unavailable. Not for precise hard-surface modelling (blender-mcp) or skeletal rigs (auto-rigging).
version: '1.0.0'
category: GameDev
priority: 6
triggers:
  - image to 3d
  - text to 3d
  - generate 3d model
  - trellis
  - picture to mesh
  - 3d generation
  - image to model
  - reconstruct mesh
  - generate prop
compatibility: CLAUDE.md v2.3.0+
---

# Image and Text to 3D Generation

> **Integration**: Load via `@Skill:image-to-3d.md` in DECISION LOOP step 5

## Overview

A single concept image can now become a textured mesh in minutes, which changes the economics of prop fill and greybox art. The output is a beautiful, topology-oblivious mesh: great for look-dev and props, wrong for animated characters or tight budgets until it has been cleaned up. This skill covers choosing the model, running it locally, and making the result usable in a game.

## When to Activate

- A concept drawing or reference photo needs to become a mesh quickly.
- A level needs many unique props and no artist hours exist for all of them.
- Look-dev needs a plausible mesh to judge lighting and scale before committing art hours.
- An existing 3D render needs an alternative variant fast.

## Detection Keywords

"image to 3D", "text to 3D", "generate 3D model", "TRELLIS", "picture to mesh", "3D generation", "reconstruct mesh"

## Protocol Integration

### DECISION LOOP Position

This skill applies at **step 5** of the DECISION LOOP:

```
1. CLASSIFY  -> complexity? backup needed? tools?
2. PROTECT   -> cp file file.bak (for configs, DBs)
3. MEMORY    -> query relevant context + past failures
4. AGENTS    -> check overlaps (if multi-agent)
5. SKILLS    -> @Skill:image-to-3d.md for domain-specific guidance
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

### 2. Pick the representation deliberately

| Output | Use it for | Avoid it for |
|--------|-----------|--------------|
| Gaussian splats | look-dev, cinematics, previews | runtime characters, engines without splat support |
| Extracted mesh | props, statics, kit pieces | animation-ready characters |
| 3D latent / voxel texture | further generation passes | direct shipping |

### 3. Run it locally

```bash
# microsoft/TRELLIS: single image or text to textured 3D (SLat representation)
git clone https://github.com/microsoft/TRELLIS.git && cd TRELLIS
pip install -e .
python app.py                        # gradio UI for interactive exploration
python tool_batch.py --config configs/finetune_ft_test.yaml   # batch path
```

For an agent, batch is the right shape: one script, one input folder of reference images, one output folder of `.glb` files, so a whole prop set is produced and diffed in one run. Log the seed for every generation; without seeds the run is not reproducible and you cannot re-generate the one variant you liked.

### 4. Clean up for games

Generated meshes arrive at generation resolution, typically far above budget:

1. Decimate to the budget, checking silhouettes at distance rather than poly count alone.
2. Re-bake textures from the high-poly onto the decimated mesh so detail survives reduction.
3. Fix the pivot and scale, apply transforms.
4. Check for interior geometry the generator filled in (closed shells with invisible interiors), which costs triangles and confuses raycasts.
5. Confirm material setup matches the engine's shader expectations.

### 5. Provenance and licensing

Model outputs are not automatically yours to ship in a commercial build; weights carry their own licences and training-data provenance is unsettled. Record which model and weights version produced each asset, and raise licensing as an explicit question before shipping generated assets rather than after.

## Common Pitfalls

1. **Shipping raw generated topology**: dense, non-manifold, unloopable meshes wreck performance and
   cannot be animated well. Clean up is part of the pipeline, not optional polish.
2. **No seed discipline**: an unseeded run cannot reproduce the accepted variant, so art review
   becomes a lottery you replay forever.
3. **Blind-side geometry**: generators invent plausible backs and undersides. Inspect all six sides.
4. **Interpolated scale guesswork**: a generated prop has no real-world scale. State the intended
   size and set it before the engine imports it.
5. **Silent licensing risk**: recording weight versions and licence terms at generation time is cheap;
   retro-fitting it before a release is not.

## Verification Checklist

- [ ] GPU headroom measured and stated before loading weights
- [ ] Seed and weight version logged per generated asset
- [ ] Mesh decimated to the stated budget with silhouette checked, textures re-baked
- [ ] Pivot, scale, and transforms corrected and applied
- [ ] Licensing question raised in writing for any asset intended to ship

## References

- [microsoft/TRELLIS](https://github.com/microsoft/TRELLIS) - structured 3D latents for scalable and versatile 3D generation (CVPR'25), image and text to textured 3D
- Related skills: `blender-mcp` (cleanup and export), `auto-rigging` (character pipeline), `procedural-textures` (material replacement)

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
