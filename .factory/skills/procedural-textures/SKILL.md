---
name: procedural-textures
description: Authors tileable PBR texture sets procedurally with tools like Material Maker: node-graph authoring, seamless tiling checks, height-to-normal derivation, roughness and metallic maps, atlas packing, and export at the engine's channel layout. Use when surfaces need materials or when a texture repeats visibly. Not for shader code (see the shader catalog entries) or 3D mesh modelling (blender-mcp).
version: '1.0.0'
category: GameDev
priority: 6
triggers:
  - procedural texture
  - material maker
  - pbr material
  - tileable texture
  - seamless tiling
  - normal map
  - roughness map
  - atlas packing
  - texture authoring
  - albedo
compatibility: CLAUDE.md v2.3.0+
---

# Procedural Textures and Material Authoring

> **Integration**: Load via `@Skill:procedural-textures.md` in DECISION LOOP step 5

## Overview

Procedural materials are graphs that emit texture sets, so changing one node restates the whole material instead of repainting pixels. That makes them the right tool for environment kits, variants, and any surface that must scale across many assets. Most procedural texture pain is not generation, it is tiling seams and channel-layout mismatch between the authoring tool and the engine.

## When to Activate

- A surface needs a material and no photographed texture fits the art direction.
- Many variants of one material are needed (ten colourways, weathering levels, biomes).
- A texture shows a visible repeat or a seam at tile boundaries.
- Materials must stay tunable at runtime or per-instance without re-baking.

## Detection Keywords

"procedural texture", "Material Maker", "PBR material", "tileable", "seamless", "normal map", "roughness", "atlas", "albedo"

## Protocol Integration

### DECISION LOOP Position

This skill applies at **step 5** of the DECISION LOOP:

```
1. CLASSIFY  -> complexity? backup needed? tools?
2. PROTECT   -> cp file file.bak (for configs, DBs)
3. MEMORY    -> query relevant context + past failures
4. AGENTS    -> check overlaps (if multi-agent)
5. SKILLS    -> @Skill:procedural-textures.md for domain-specific guidance
6. WORK      -> implement (ALWAYS use worktree for ANY file changes)
7. REVIEW    -> self-review diff before testing
8. TEST      -> completion gates pass
9. LEARN     -> store outcome in memory
```

## Protocol

### 1. Detect the authoring tool

```bash
command -v material-maker || flatpak list 2>/dev/null | grep -i material
# Material Maker is Godot-based, headless-capable for batch export
```

Blender's shader nodes and Substance-style tools are equivalent routes; the checks below are the same.

### 2. Tiling is the first test, not the last

A generator that looks great and tiles badly is unusable. Test immediately, at the smallest tile:

| Check | Method | Failure look |
|-------|--------|--------------|
| 2x2 seam | render the tile four times in a grid | visible line or block discontinuity |
| Edge continuity | offset the image by half in both axes | seam revealed at centre |
| Scale sweep | same graph at 1x, 4x, 16x tiling | features break down or blur out |
| Derivative sanity | generate normal from height at each scale | shading pops between scales |

Author with periodic functions (modulo-based noise, wrapping coordinates) rather than letting the tool crop a non-periodic field.

### 3. Channel layout is a contract with the engine

State the target layout before exporting and verify the packed file against it:

| Engine | Expected packing |
|--------|------------------|
| glTF / WebGL | occlusion-roughness-metallic in R-G-B of one texture |
| Unity HDRP/URP | metallic in one channel of the mask, occlusion separate |
| Unreal | packed as ORM, or separate channels per material function |
| Godot | separated or packed per its standard material |

Put each channel in the correct slot or the surface renders with the wrong specular response, which reads as plastic and is easy to miss in a preview.

### 4. Budget by texel density, not resolution

Pick one texel density (centimetres per texel) for the whole kit and let object size choose resolution. Two densities in one scene is what makes one wall look crisp and its floor look soft. For kit pieces, pack an atlas and confirm the borders have padding; without padding, bilinear filtering bleeds neighbouring tiles into each face.

### 5. Batch and verify

Export every map in the set and assert on the output rather than trusting the graph:

```bash
# every expected map exists, is the expected size, and is not uniformly flat
for m in albedo normal roughness metallic height; do
  test -s "$m.png" || echo "MISSING $m"
done
python3 -c "from PIL import Image; im=Image.open('height.png').convert('L'); print('height variance', im.getextrema())"
```

A flat extrema tuple means the generator collapsed to a solid colour, which happens silently when a node loses its input.

## Common Pitfalls

1. **Tiling checked after export**: seams discovered in-engine cost a rebuild of the graph. Check at
   authoring time, at the smallest tile.
2. **Wrong ORM packing**: reads as a wet or plastic surface in-engine and photographs fine in the
   authoring preview, so nobody connects the two.
3. **Mixed texel density across a kit**: makes the scene look inconsistent rather than low quality.
4. **Zero border padding in an atlas**: filtering bleeds and appears as coloured fringes on edges.
5. **Graph drift without versioning**: procedural graphs are code. Commit them; committing only PNGs
   means the material cannot be changed later.

## Verification Checklist

- [ ] 2x2 tiling render exists with no visible seam, plus half-offset check
- [ ] Channel packing matches the stated engine contract and verified in the exported file
- [ ] Every map in the set exists, is the right resolution, and has non-flat content range
- [ ] Texel density stated and consistent across the kit
- [ ] Source graph committed alongside the exported maps

## References

- [RodZill4/material-maker](https://github.com/RodZill4/material-maker) - procedural texture authoring and 3D model painting, built on Godot
- Deeper catalog: `vendor/gamedev-agent-skills/skills/disciplines/game-visuals/SKILL.md`, `disciplines/shader-programming`, `godot/godot-shaders`
- Related skills: `blender-mcp` (apply and export), `image-to-3d` (generated meshes usually need real materials)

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
