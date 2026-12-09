# Target-selectable voxel pagoda reference prompt

This expanded prompt targets the visible composition, geometry, palette, and motion of the Kimi-left and Opus-right reference outputs. It does not claim to recover their original source, camera parameters, random seeds, or renderer settings from the MP4.

```text
Create one animated Three.js voxel-art pagoda island in the current workspace.

TARGET = Kimi-left
# Before starting, replace TARGET with exactly one of: Kimi-left | Opus-right.
# Build only that artifact, not a side-by-side comparison.

## Reference priority and deliverable

- Use the selected half of the supplied MP4 and its extracted frames as visual reference only. Do not display the reference, its labels, prices, borders, or the other model's output in the artifact.
- Match the reference's visible silhouettes, relative sizes, feature placement, palette, and animation paths. Where this prompt and the visible reference disagree, follow the visible reference and record the discrepancy.
- Deliver a browser-runnable artifact with an index.html entry and readable source modules. Build one scene, not a comparison page.
- Use Three.js and OrbitControls from one pinned JavaScript CDN version. “Zero external assets” means no external textures, models, images, video, audio, fonts, or media in the artifact. Pinned CDN JavaScript is allowed. Never use the reference video or frames as a texture, backdrop, billboard, or substitute for geometry.
- Generate all geometry, colors, particles, and animation in code. Use instancing or merged geometry for repeated voxels where useful.
- Use a seeded PRNG for every placement and variation. Reconstruction seeds are 3101 for Kimi-left and 5505 for Opus-right; these provide repeatable rebuilding and are not claimed to be the original seeds.
- Animate with requestAnimationFrame and delta time. The artifact must load without console errors or failed asset requests.

## Viewport and shared composition

- Render the canonical scene in a nearly square 960×960 viewport, matching the reference panes rather than the outer 1920×1080 comparison video. Use a near-frontal, elevated, three-quarter diorama view with visible island top and vertical pagoda walls. An orthographic camera is a suitable reconstruction choice; do not claim it was the original camera type.
- Keep the pagoda as the tall central subject, slightly behind the island center. Fill the frame with the island and pagoda while retaining sky room for the dragon and phoenix.
- Build one broad oval floating island with a grassy voxel top, layered tan and gray rock cliffs, dark soil, hanging roots, and vines. Add small detached floating rocks, pale block clouds, and distant pale cliff silhouettes for depth.
- Cover the island with paths, flower beds, shrubs, grass tufts, turquoise ponds or streams, and clustered cherry trees. Use distinct pink, white, red, and orange foliage rather than uniform green blobs.
- Construct the pagoda from stacked red wall segments, cream window panels, dark lattice, railings, broad stepped eaves, raised corners, and a gold spire. Count each distinct roof/wall tier once, including the top occupied tier but not treating the spire as another tier. Make every roof from visible rows of small voxel tiles, not a smooth cone or a single flat slab.
- Add small ancillary houses, red torii gates, red arched bridges, stone steps, lanterns, and garden walls in the positions described for the selected target.
- Include exactly one animated windmill, one long emerald-jade East Asian dragon, and one separate red-orange phoenix. Do not model the phoenix as a second dragon.
- Give the dragon a segmented serpentine body, pale belly, antler-like gold horns, whiskers, dorsal details, legs, and a fan-shaped tail. Its flight path must span the sky and island perimeter, not a tight helix around the middle roofs.
- Give the phoenix a small body, gold beak or crest, broad flapping wings, and long trailing tail feathers. Keep it visibly distinct from the emerald dragon.
- Add a small flock of dark birds, drifting gold lanterns, falling petals, waterfall spray, and subtle foliage motion. Animate the dragon, phoenix, birds, waterfalls, windmill, and particles continuously with no long static interval.

## Target-specific reconstruction

For TARGET = Kimi-left:
- Use exactly 8 pagoda roof/wall tiers. Make the tower moderately broad, with dark forest-jade roofs, saturated vermilion walls, warm amber edges, and a tall ribbed gold spire.
- Start with roof colors near deep forest green #0b4f42, wall red #b83224, and amber trim #f3b34c. Tune against the frames; preserve dark roof detail instead of bleaching it with bloom.
- Use a warm peach-to-pink sky, tall pale block cliffs behind the pagoda, and low soft cloud masses. Keep waterfall-base mist subtle.
- Place the windmill near the front-center/right of the island. Cluster pink, red, and orange cherry trees around the pagoda base and small traditional houses. Include a red torii and narrow garden bridges.
- Route narrow turquoise streams through the gardens into bright white-cyan waterfalls at the island edges. Keep the floating underside less elongated than Opus-right.
- Do not add a waterwheel or golden-domed shrine. The gold spire is not a dome.

For TARGET = Opus-right:
- Use exactly 9 pagoda roof/wall tiers. Make the tower slender and tall, with bright turquoise-jade roofs, high-contrast mint tile rows, crisp red lattice walls, cream panels, and gold accents.
- Start with roof teal #0b8a68, structural red #d52825, and pale cream #f3d8a9. Bloom may be stronger than Kimi-left, but roof tiles, lattice, dragon geometry, and foliage must retain color and contrast.
- Use a pale blush-pink sky with sparse pale floating cliffs, numerous floating gold lanterns, and soft white mist at waterfall bases.
- Include exactly one brown waterwheel on the right, visibly coupled to a stream or waterfall, and exactly one small golden-domed shrine on the left side of the pagoda base. These are separate from the windmill and spire.
- Place the windmill on the right foreground, a red arched bridge over a turquoise pond on the front-right, and a tall red torii near that side. Use abundant pink, white, and deep-red cherry trees.
- Give the island a strongly layered underside with long jagged rock formations and dense hanging vines. Include prominent waterfalls at the left and right edges.

## Camera and interaction

- Open on the target's reference-like overview with the pagoda, spire, island, windmill, waterfalls, emerald dragon, and phoenix visible. Keep critical geometry inside a 5% safe frame during the acceptance orbit; temporary partial exit of a long dragon tail is acceptable only when the reference does the same.
- Enable OrbitControls rotate and zoom. Start a slow orbit that preserves the pagoda as the central subject. Pause immediately on user drag and resume after 4 seconds without input. Provide an R-key reset and a short controls hint.
- Expose `overview`, `waterfall`, and `roof-detail` through `window.__uapSceneView(id)`. Each view must show the named feature without cutting off pagoda tiers or hiding the selected subject.

## Live acceptance report

Expose `window.__uapSceneReport()` returning measured live state, not hardcoded answers to the checks. Use this shape:

{
  target,
  seed,
  pagoda: { roofTiers },
  features: { windmill, waterwheel, goldenDome },
  flyingCreatures: { dragons: 1, phoenixes: 1, birdFlocks },
  flight: { dragonPathStyle, phoenixPathStyle, insideSafeFrame },
  animation: { running, elapsedSeconds, windmillRotating, waterwheelRotating, waterfallFlowing, phoenixWingsFlapping },
  framing: { islandVisible, spireVisible, allCriticalSubjectsVisible }
}

Counts must come from scene registries or other real construction state. Update animation and framing values as the scene runs.

## Acceptance and reference comparison

1. Run the real index.html entry at 960×960. Record zero runtime errors, zero missing assets, and a stable frame rate.
2. Capture the overview at approximately 0, 5, 10, 15, 20, 25, and 29.5 seconds. Capture `waterfall` and `roof-detail` as additional evidence. Compare the sequence with the same target's reference frames, not with the other model's output.
3. Compare the pagoda silhouette, exact tier count, roof curvature, tile scale, wall spacing, spire proportions, and relative pagoda/island size. Correct structural mismatches before tuning particles or bloom.
4. Compare the island outline, underside depth, tree clusters, paths, bridges, torii, houses, windmill, ponds, and waterfalls. For Opus-right, also verify the waterwheel and golden dome in the rendered frames.
5. Verify one emerald dragon and one phoenix, their distinct silhouettes, broad flight paths, wing or body motion, bird flock, lanterns, petals, flowing water, foliage, windmill, and target-specific waterwheel.
6. Exercise drag, zoom, auto-orbit pause/resume, R reset, and all canonical views. Verify the live report from measured scene state in every view.
7. Tune the sky, roof, wall, foliage, water, and gold palette against the reference. Check bloom, exposure, mist density, shadows, and safe framing at every sampled time.
8. Report commands, evidence paths, assertion results, and remaining visible mismatches. Do not claim pixel-perfect or source-identical reproduction from the MP4.

Finish by listing created files, controls, and verification evidence. Do not stop at a static mockup, a single still, or an explanatory answer.
```
