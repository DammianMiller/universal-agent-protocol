---
name: music-generation
description: Generates licensed-for-use background music locally with open models like ACE-Step: prompt to track with structure control, stems separated for adaptive layers, loudness normalized to game standards, loop points trimmed seamlessly, and format converted for the engine's audio pipeline. Use for soundtrack, menu theme, or stem-based adaptive music. Not for short sound effects (retro-sfx) or voice (voice-overs).
version: '1.0.0'
category: GameDev
priority: 5
triggers:
  - music generation
  - generate a track
  - ace-step
  - soundtrack
  - background music
  - menu theme
  - adaptive music
  - music stems
  - loop the music
  - loudness normalize
compatibility: CLAUDE.md v2.3.0+
---

# Game Music Generation

> **Integration**: Load via `@Skill:music-generation.md` in DECISION LOOP step 5

## Overview

Local music models produce complete, listenable tracks from a prompt, which removes the licensing and budget barrier for small games. Games rarely want a finished pop song, they want a loopable bed with controllable intensity, so the real work is in stems, loop points, and loudness rather than the generation itself.

## When to Activate

- A game needs original music and no composer hours exist.
- Adaptive music is wanted: intensity layers that crossfade without a volume ramp.
- A menu or hub theme needs several candidate directions to choose from.
- Existing music needs to loop seamlessly or match a loudness target.

## Detection Keywords

"music generation", "generate a track", "ACE-Step", "soundtrack", "background music", "menu theme", "stems", "adaptive music", "loudness"

## Protocol Integration

### DECISION LOOP Position

This skill applies at **step 5** of the DECISION LOOP:

```
1. CLASSIFY  -> complexity? backup needed? tools?
2. PROTECT   -> cp file file.bak (for configs, DBs)
3. MEMORY    -> query relevant context + past failures
4. AGENTS    -> check overlaps (if multi-agent)
5. SKILLS    -> @Skill:music-generation.md for domain-specific guidance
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

### 2. Generate candidates, not one answer

```bash
# ace-step/ACE-Step: local music generation (lyrics optional; instrumental for game beds)
git clone https://github.com/ACE-Music/ACE-Step.git && cd ACE-Step
pip install -r requirements.txt
python generate.py --prompt 'tense orchestral loop, percussion driven, no vocals' \
  --instrumental --duration 60 --seed 1234 --out dir/
```

Generate three to five candidates per brief with logged seeds and prompts. Music taste is the least transferable judgement an agent has: the deliverable is a shortlist for the operator, not a decision.

### 3. Structure it for games

| Requirement | What to do |
|--------------|------------|
| Seamless loop | trim at a bar boundary with matching harmony; crossfade the tail over the head and verify by looping for two minutes |
| Adaptive intensity | separate stems (drums, bass, harmony, melody) so layers can mute in and out instead of fading one recording |
| Predictable start | avoid long intros; games need to be in the theme within a bar or two |
| Headroom | leave peaks below the mix target so SFX and voice sit on top |
| Format | decode to WAV for editing, deliver the engine's compressed format (OGG/Vorbis commonly, AAC on mobile) |

### 4. Loudness is specified, not felt

```bash
# measure integrated loudness and true peak; match the game's audio spec
ffmpeg -i bed.wav -af loudness_normalizer=target_lufs=-23 -c:a pcm_s16le out.wav 2>&1 | tail -3
ffmpeg -i out.wav -af ebur128 -f null - 2>&1 | tail -6
```

Games mix in LUFS, not percent volume. Music beds typically sit well below dialogue and critical SFX, and the number has to be consistent across every track or the menu will be louder than the boss fight.

### 5. Rights and credit

Local open-weight generation avoids per-track licensing fees, but the weights carry their own licence and generated output may resemble training material. Record model version, prompt, and seed per delivered track, and route commercial releases through an explicit licensing check.

## Common Pitfalls

1. **Shipping a song where a bed belongs**: full arrangements with vocals and dramatic builds fight
   gameplay instead of supporting it. Prompt for instrumental beds explicitly.
2. **Loop point on a beat boundary but wrong harmony**: it clicks and then sounds wrong two bars later.
   Loop test for minutes, not seconds.
3. **Volume fades instead of stems**: a fade reads as the game getting quiet, layer changes read as
   the game getting intense.
4. **Unmeasured loudness across tracks**: inconsistent integrated loudness between menu and gameplay
   is one of the most common amateur-audio tells.
5. **Choosing music alone**: an agent's own selection is the weakest judgement in this pipeline.
   Shortlist with seeds recorded and let the operator decide.

## Verification Checklist

- [ ] GPU headroom measured and stated before loading weights
- [ ] Three or more candidates per brief with prompt and seed logged
- [ ] Loop verified by continuous playback for at least two minutes
- [ ] Stems separated where adaptive intensity is required
- [ ] Integrated loudness and true peak measured against the game's audio spec

## References

- [ACE-Music/ACE-Step](https://github.com/ACE-Music/ACE-Step) - open local music generation model (see also ACE-Step-1.5)
- Related skills: `retro-sfx` (short sounds, different tool entirely), `voice-overs` (dialogue that must sit above the bed), `game-director` (audio direction)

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
