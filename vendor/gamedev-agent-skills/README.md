# Vendored game-dev skill catalog

Reference copy of [`gamedev-skills/awesome-gamedev-agent-skills`](https://github.com/gamedev-skills/awesome-gamedev-agent-skills)
(Apache-2.0), pinned to the commit recorded in `SOURCE.json`.

**This is a lookup library, not a skill directory.** Nothing here is routable. UAP's
skill loaders (`src/evals/routing-corpus.ts`, `src/cli/skill.ts`), the dashboard
skill roster, and the skill counters in `src/state/manifest.ts` and
`src/analyzers/index.ts` all read `.factory/skills/` only. This tree deliberately
lives outside it: two of those counters count any top-level entry they find, so a
nested copy inside `.factory/skills/` would inflate the reported skill count by 82
and leak catalogue noise into generated agent config.

## Using it

Read the entry you need, then follow it as documentation. Start at
`skills/README.md` for the category index. Entries cover engines UAP does not ship a
first-party skill for (Godot, Phaser, three.js, Babylon, Bevy, GameMaker, LÖVE,
MonoGame, ebitengine), genre-specific recipes, and publishing workflows such as
Steam packaging.

The twelve first-party game-dev skills in `.factory/skills/` are original UAP
material. Where they overlap with this catalogue they link here for depth rather
than duplicating text.

## Updating

Re-download the pinned subtree, replace `skills/`, and update the commit and date in
`SOURCE.json`. Keep `LICENSE` and `NOTICE` in place: Apache-2.0 requires the notice
to travel with the copy. Do not edit mirrored files in place, that makes the next
update a merge conflict and loses provenance.

`src/quality/config.ts` already lists `vendor` in `DEFAULT_EXCLUDE_DIRS`, so the
mirrored scripts in here are not scored by the quality gate.
