---
name: voice-overs
description: Produces character and narration voice locally with models like Kokoro: voice and speed selection per character, line delivery from a script file, pronunciation and phoneme fixes for fantasy names, several takes per line, and loudness matching to the game's dialogue spec. Use for voiced dialogue, tutorials, barks, or accessibility narration. Not for music (music-generation) or effects (retro-sfx).
version: '1.0.0'
category: GameDev
priority: 5
triggers:
  - text to speech
  - tts
  - voice acting
  - narration
  - character voice
  - kokoro
  - dialogue audio
  - voice line
  - phoneme pronunciation
  - accessibility narration
compatibility: CLAUDE.md v2.3.0+
---

# Voice Overs and Character Dialogue (TTS)

> **Integration**: Load via `@Skill:voice-overs.md` in DECISION LOOP step 5

## Overview

Neural TTS is good enough for placeholder voice at prototype stage and increasingly for shipped indie dialogue, at a fraction of the cost of hiring. What determines whether it reads as intentional rather than cheap is consistency per character, corrected pronunciation of invented names, and matched loudness, not the model choice.

## When to Activate

- Dialogue needs to be heard to evaluate pacing, length, or localization fit.
- A game wants voice for tutorials, barks, or accessibility narration without a voice budget.
- Character voices must stay consistent across hundreds of lines generated over weeks.
- Text-to-speech replaces real recordings and must not read as a placeholder by accident.

## Detection Keywords

"text to speech", "TTS", "voice acting", "narration", "character voice", "Kokoro", "dialogue audio", "phoneme", "accessibility"

## Protocol Integration

### DECISION LOOP Position

This skill applies at **step 5** of the DECISION LOOP:

```
1. CLASSIFY  -> complexity? backup needed? tools?
2. PROTECT   -> cp file file.bak (for configs, DBs)
3. MEMORY    -> query relevant context + past failures
4. AGENTS    -> check overlaps (if multi-agent)
5. SKILLS    -> @Skill:voice-overs.md for domain-specific guidance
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

### 2. Set the voice cast before generating lines

Create one mapping of character to voice configuration and commit it. Never pick a voice per line: consistency across a scene is what makes TTS audible as intentional.

```json
// config/voices.json - committed, reviewed like code
{
  "narrator":  { "voice": "af_heart",  "speed": 0.95 },
  "vex":       { "voice": "bf_emma",   "speed": 1.05 },
  "grum":      { "voice": "am_adam",   "speed": 0.90 }
}
```

### 3. Run it locally

```bash
# hexgrad/kokoro - small Apache-2.0 TTS model, CPU-viable
pip install kokoro soundfile
python - <<'PY'
from kokoro import KPipeline
import soundfile as sf, json
pipe = KPipeline(lang_code="a")
voices = json.load(open("config/voices.json"))
lines = json.load(open("content/dialogue.json"))
for i, line in enumerate(lines):
    v = voices[line["speaker"]]
    for j, (_, _, audio) in enumerate(pipe(line["text"], voice=v["voice"], speed=v["speed"])):
        sf.write(f"vo/{line['id']}_take{j}.wav", audio, 24000)
PY
```

Batch from the dialogue data file, generating two or three takes per line. Takes cost little and give the operator something to choose between.
### 4. Fix pronunciation deliberately

Invented names are where TTS breaks immersion. Maintain a pronunciation substitution table applied before synthesis, and keep it versioned so a name sounds the same in every line generated next month:

```json
// config/pronunciation.json - applied as a text pass before synthesis
{ "Xyl'thari": "ZILL tah ree", "Kae'moor": "KAY moor" }
```

Check numbers, units, and abbreviations explicitly. "3" may be spoken as "three" when the line means "level three" and reads as nonsense spoken aloud.

### 5. Deliver to the dialogue spec

```bash
# consistent loudness across every line, then verify
ffmpeg -i vo/line_004_take0.wav -af loudnorm=I=-23:TP=-2:LRA=11 -ar 48000 delivery/line_004.wav
ffmpeg -i delivery/line_004.wav -af ebur128 -f null - 2>&1 | tail -5
```

Match sample rate and integrated loudness to the game's dialogue spec, name files by line id so the audio pipeline can bind them mechanically, and keep take provenance out of the delivery folder. Real recordings remain better for hero lines and emotional delivery: say so when the scene needs them rather than shipping TTS silently.

## Common Pitfalls

1. **Per-line voice selection**: the same character changes timbre mid-scene, which is immediately
   noticeable and reads as a bug.
2. **Unversioned pronunciations**: an invented name that is corrected twice will be corrected a third
   time unless the substitution table is committed.
3. **Mismatched loudness between lines**: each line generated independently needs normalization before
   delivery or the conversation pumps in volume.
4. **Shipping TTS for a hero scene without saying so**: TTS is right for prototypes and wrong for the
   emotional climax. Flag the gap explicitly.
5. **Generated content and consent**: never synthesize a real person's voice without documented
   permission, and check the model licence before shipping a game commercially.

## Verification Checklist

- [ ] Voice cast mapping committed and used for every line
- [ ] Pronunciation table applied and checked for every invented name in the script
- [ ] Two or more takes generated per line with take provenance preserved outside delivery
- [ ] Every delivered line matches the project sample rate and loudness spec
- [ ] File names bind to dialogue line ids so the audio pipeline needs no manual mapping

## References

- [hexgrad/kokoro](https://github.com/hexgrad/kokoro) - small open-weight TTS model (Apache-2.0), viable on CPU
- Related skills: `game-design` (what each line must do), `music-generation` and `retro-sfx` (what shares the mix bus)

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
