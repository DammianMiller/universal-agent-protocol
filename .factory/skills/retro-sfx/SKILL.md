---
name: retro-sfx
description: Generates sound effects programmatically rather than by recording or downloading: jsfxr-style parameter synthesis for retro bleeps and explosions, variation families so repeated sounds do not fatigue, pitch and duration randomization, and export at the engine's sample rate. Use for game sound effects, placeholder audio, and 8-bit or synth-flavoured palettes. Not for music (music-generation) or speech (voice-overs).
version: '1.0.0'
category: GameDev
priority: 5
triggers:
  - sound effect
  - sfx
  - jsfxr
  - 8-bit sound
  - beep
  - explosion sound
  - placeholder audio
  - procedural audio
  - ui click sound
  - sound variation
compatibility: CLAUDE.md v2.3.0+
---

# Retro and Procedural Sound Effects

> **Integration**: Load via `@Skill:retro-sfx.md` in DECISION LOOP step 5

## Overview

Sound effects are the highest-count, lowest-individual-value audio task in a game, which makes them ideal for synthesis. A parameterized generator produces a whole coherent family in seconds, and variation is trivial to add, which matters more than the quality of any single hit sound because the player hears each one forty times.

## When to Activate

- A game needs many short sounds and has no audio asset budget.
- Placeholder audio is needed urgently so feel can be evaluated.
- Retro or synth-styled audio is the art direction.
- A repeated sound is fatiguing and needs variation rather than replacement.

## Detection Keywords

"sound effect", "SFX", "jsfxr", "8-bit sound", "beep", "explosion", "placeholder audio", "procedural audio", "variation"

## Protocol Integration

### DECISION LOOP Position

This skill applies at **step 5** of the DECISION LOOP:

```
1. CLASSIFY  -> complexity? backup needed? tools?
2. PROTECT   -> cp file file.bak (for configs, DBs)
3. MEMORY    -> query relevant context + past failures
4. AGENTS    -> check overlaps (if multi-agent)
5. SKILLS    -> @Skill:retro-sfx.md for domain-specific guidance
6. WORK      -> implement (ALWAYS use worktree for ANY file changes)
7. REVIEW    -> self-review diff before testing
8. TEST      -> completion gates pass
9. LEARN     -> store outcome in memory
```

## Protocol

### 1. Choose the synthesis route

| Route | Use for |
|-------|---------|
| jsfxr-style parameter synthesis | retro bleeps, jumps, pickups, explosions; instant and cohesive |
| Scripted DSP in code (sine, noise, envelope, filter) | precise UI feedback, laser, whoosh, custom curves |
| Layered recordings | anything needing realism (footsteps on real surfaces) |

### 2. Generate with jsfxr parameters

jsfxr is a port of sfxr. It exposes named presets, a serializable parameter struct, and offline
buffer/WAV output, which is exactly what an agent needs (no browser required):

```bash
npm i jsfxr
```

```javascript
// generate_sfx.mjs - run in CI so parameter sets are versioned with the project
import { sfxr } from "jsfxr";
import { writeFileSync } from "node:fs";

// Presets: pickupCoin, laserShoot, explosion, powerUp, hitHurt, jump,
//          blipSelect, synth, tone, click, random
const events = {
  jump:       "jump",
  pickup:     "pickupCoin",
  explode:    "explosion",
  ui_confirm: "blipSelect",
};

for (const [event, preset] of Object.entries(events)) {
  const params = sfxr.generate(preset);          // parameter struct, JSON-serializable
  const wav = sfxr.toWave(params);               // renders at 44100 by default
  writeFileSync(`sfx/${event}.wav`, Buffer.from(wav.dataURI.split(",")[1], "base64"));
}
```

Two properties make this usable in a real project. First, the parameter struct is plain JSON, so
tune a sound once in the https://sfxr.me UI, press serialize, and commit the struct rather than the
WAV; regeneration is then reproducible and diffable. Second, `toWave()` is fixed at 44100 Hz, mono, 8-bit unsigned PCM. For a game project at
48 kHz or 16-bit depth, take `sfxr.toBuffer(params)` (a plain sample array) and write the WAV header
yourself at the project's rate and bit depth rather than shipping 8-bit audio into the bank.

### 3. Variation is the whole trick

One sound played forty times is annoying. Two is slightly better. Six with correlated variation is
pleasant. Vary these together, keeping the family recognisable:

- pitch: plus or minus 2 to 4 semitones, chosen from a fixed set rather than continuous random
- duration: 5 to 15 percent, so repeated hits do not phase together
- filter or brightness: alternate darker and brighter variants
- layering: for impacts, alternate two or three attack transients

Correlated means one seed picks pitch, duration, and brightness together, so variants stay coherent
instead of drifting randomly.

### 4. Technical correctness

```bash
# every delivered effect must satisfy these; check in bulk
for f in sfx/*.wav; do ffprobe -hide_banner -i "$f" 2>&1 | grep -E 'Duration|Audio' | tr '\n' ' '; echo " <- $f"; done
# peak check: silence and clipping both fail
ffmpeg -i sfx/hit_01.wav -af astats=metadata=1 -f null - 2>&1 | grep -E 'Peak level|RMS level' | head -4
```

- Match the engine's project sample rate exactly. Mismatched rates resample at runtime and add cost.
- Normalize to the game's peak target with headroom for layering; never leave anything at digital full scale.
- Trim leading silence to a couple of milliseconds for tight UI feedback; leave a short tail for impacts.
- Mono for positional effects, stereo only for non-positional beds.
- DC offset check: a non-zero mean causes click-and-thump on every play.

## Common Pitfalls

1. **One sound per event**: repetition fatigue is the most common cheap-game audio symptom, and the
   fix is variation families, not better sounds.
2. **Clipping on layer**: several sounds at full scale playing at once distort. Leave headroom.
3. **Sample-rate mismatch**: silently resampled audio costs CPU and loses transient sharpness.
4. **Leading silence on UI feedback**: anything above a few milliseconds reads as lag, not as audio.
5. **DC offset**: reads as a thump under every effect and is invisible in a waveform view.

## Verification Checklist

- [ ] Each game event maps to a variation family, not a single file
- [ ] Sample rate matches the engine project setting for every delivered file
- [ ] No file clips; peak level measured and within headroom target
- [ ] Leading silence trimmed on UI-class sounds; tails present on impacts
- [ ] Parameter sets or generator scripts committed alongside the audio output

## References

- [chr15m/jsfxr](https://github.com/chr15m/jsfxr) - JavaScript sound effect generator (port of jsfxr), suitable for scripted offline generation
- Deeper catalog: `vendor/gamedev-agent-skills/skills/disciplines/audio-design/SKILL.md`, `godot/godot-audio`, `unity/unity-audio` equivalents under `unity/`
- Related skills: `music-generation` (beds), `game-design` (what each sound must communicate)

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
