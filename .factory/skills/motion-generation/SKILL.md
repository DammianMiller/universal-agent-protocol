---
name: motion-generation
description: Produces character animation from text or reference using motion models like HY-Motion: generate walk, attack, or idle clips, extract them to a game format, retarget onto a rig, and blend them into a locomotion or state machine. Use when animation clips are needed without a mocap stage or animator hours. Not for building the skeleton (auto-rigging) or modelling the mesh (blender-mcp).
version: '1.0.0'
category: GameDev
priority: 6
triggers:
  - character animation
  - motion generation
  - walk cycle
  - text to motion
  - animation clip
  - locomotion animation
  - idle animation
  - animation blend tree
  - hy-motion
compatibility: CLAUDE.md v2.3.0+
---

# Character Motion and Animation Generation

> **Integration**: Load via `@Skill:motion-generation.md` in DECISION LOOP step 5

## Overview

Text-to-motion models produce usable short clips for locomotion, attacks, and idles, which removes the mocap-stage bottleneck for small teams. Two properties decide whether the output is usable: foot contact (generated motion slides unless corrected) and clip duration (models emit seconds, games need transitions). Treat each generated clip as a candidate that must be cleaned, trimmed, and matched to its blend neighbours.

## When to Activate

- A rigged character needs locomotion or action clips and no animator is available.
- Animation variety is needed for a crowd or many enemy variants.
- A prototype needs plausible movement to evaluate game feel.
- Existing clips need retargeting onto a differently proportioned character.

## Detection Keywords

"character animation", "motion generation", "walk cycle", "text to motion", "animation clip", "idle", "locomotion", "blend tree", "HY-Motion"

## Protocol Integration

### DECISION LOOP Position

This skill applies at **step 5** of the DECISION LOOP:

```
1. CLASSIFY  -> complexity? backup needed? tools?
2. PROTECT   -> cp file file.bak (for configs, DBs)
3. MEMORY    -> query relevant context + past failures
4. AGENTS    -> check overlaps (if multi-agent)
5. SKILLS    -> @Skill:motion-generation.md for domain-specific guidance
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

### 2. Generate, then clean, then blend

Generated clips are raw material. The pipeline is always: generate several candidates, pick by eye against the game's speed, clean contacts, trim to loop points, then wire into the state machine.

```bash
# Tencent-Hunyuan/HY-Motion: 3D human motion and character animation generation
git clone https://github.com/Tencent-Hunyuan/HY-Motion-1.0.git && cd HY-Motion-1.0
pip install -r requirements.txt
python generate.py --prompt 'a tired walk, slightly hunched' --out walk_tired.npz --num 4
```

Generate in batches of three or four candidates per request with logged seeds, matching how you would treat an image model. One candidate is not a search.

### 3. The foot-sliding problem

The dominant defect in generated motion is sliding feet. Fix it in this order:

1. Retiming: match clip duration to the character's configured locomotion speed, not the reverse.
2. Contact correction: detect foot-plant frames (foot joint velocity near zero) and pin those positions.
3. Root motion extraction: bake or export in-place motion plus separate root displacement so the engine drives speed from game logic, keeping animation and velocity consistent at any speed.

In-place plus root-motion separation is what lets one walk cycle work at slow-walk and sprint without sliding at either.

### 4. Transitions decide whether it looks good

Two clean clips with a bad crossfade look worse than two mediocre clips with a good one:

- Blend by speed for locomotion (idle-walk-run as one blend space, not three clipped animations).
- Trim every loop point at a foot-plant, so loops restart where the foot lands.
- Match pose at handoff: an attack into a run needs the same contact state on the same foot.
- Add short in-engine blends (0.1-0.25s) before authoring more clips; many apparent motion problems are blend problems.

### 5. Validate in the game, at speed

Judge motion in the engine at gameplay speed and camera, not in a viewport at 1x in a bare scene. Record short captures of each clip in situ for review, and check the pair that plays most often together first.

## Common Pitfalls

1. **Accepting sliding feet**: it is the single clearest tell of generated animation and reads as
   broken even to players who cannot name it.
2. **Judging motion in a viewport**: without the game camera, speed, and audio, motion that looks
   fine in isolation is often wrong in context.
3. **Authoring more clips to fix a transition**: usually a blend-time or loop-point problem.
4. **Ignoring root motion coupling**: an animation driving position while game logic also drives it
   produces moonwalking at any speed other than the authored one.
5. **One candidate per prompt**: motion models vary wildly per seed. Sample, then choose.

## Verification Checklist

- [ ] GPU headroom measured and stated before loading weights
- [ ] Multiple candidates generated per request with seeds logged
- [ ] Foot contact corrected, or sliding explicitly accepted as prototype-only
- [ ] In-place clips separated from root motion; verified at slow, normal, and sprint speed
- [ ] Loop points at foot-plants and pair transitions captured in-engine for review

## References

- [Tencent-Hunyuan/HY-Motion-1.0](https://github.com/Tencent-Hunyuan/HY-Motion-1.0) - 3D human motion and character animation generation
- Related skills: `auto-rigging` (the rig motion drives), `blender-mcp` (clip cleanup host), `game-design` (what the motion must communicate)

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
