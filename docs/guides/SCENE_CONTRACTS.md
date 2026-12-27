# Scene contracts and temporal visual verification
> **🧭 Where this fits in your management job:** QUALITY & DEFINITION OF DONE, the acceptance-testing station for anything that renders. "Looks fine" is not acceptance. **What it delivers:** renderer-agnostic runtime assertions and corroborated temporal screenshots that make visual evidence tamper-evident, so `visual_verification` blocks on proof, not on a screenshot someone claims is right.

Scene contracts add executable, renderer-agnostic requirements to a Phase 0 Outcome Blueprint. Use them for rendered scenes, games, simulations, animations, and other visual runtime artifacts. Nonvisual and older blueprints need no changes.

## Blueprint shape

The blueprint generator can emit an optional `sceneContract`. This underwater example shows the format; the mechanism has no dependency on Three.js or a particular scene type.

```json
{
  "reportGlobal": "__uapSceneReport",
  "viewGlobal": "__uapSceneView",
  "viewport": { "width": 1440, "height": 900 },
  "views": [
    { "id": "overview", "description": "All three research domes fit in the frame" },
    { "id": "interior", "description": "A diver and kelp lamps are visible" }
  ],
  "assertions": [
    { "id": "dome-count", "path": "structures.domes", "operator": "eq", "expected": 3 },
    { "id": "kelp-lamps", "path": "lights.kelpLamps", "operator": "gte", "expected": 12 },
    { "id": "no-sharks", "path": "wildlife.sharks", "operator": "eq", "expected": 0 },
    {
      "id": "diver-present",
      "path": "occupants",
      "operator": "includes",
      "expected": "diver",
      "view": "interior"
    },
    {
      "id": "dome-top-safe",
      "path": "framing.domeTopsSafe",
      "operator": "eq",
      "expected": true,
      "view": "overview"
    }
  ],
  "captures": [
    { "id": "hero", "view": "overview", "atMs": 0, "reference": "ref-1" },
    { "id": "interior-detail", "view": "interior", "atMs": 1500, "reference": "ref-2" }
  ]
}
```

Requirement IDs must be stable and unique. Paths support dotted object access and numeric array segments such as `crew[0].role`. Assertions are the requirement ledger: they can describe required or forbidden objects, exact or bounded counts, materials, lighting, post-processing, animation state, and framing. Keep implementation choices out of the contract when they are not observable requirements. Long specifications are split into bounded, lossless chunks for blueprint extraction; merged requirements keep stable IDs, with deterministic chunk suffixes for conflicts.

Scene contracts accept at most 256 views, 4,096 assertions, and 4,096 captures. An invalid or over-budget scene contract is omitted without truncation; the surrounding blueprint may still load without scene enforcement. Singleton metadata is first-declared-wins across chunks: a later chunk can supply an omitted `viewport`, `viewGlobal`, or `artDirection`, but a conflicting value does not override the first declaration.

`viewport` and `captures` are additive. A scene without `viewport` uses 1440×900; non-scene browser launches keep their existing behavior. Set an explicit viewport such as 960×960 when the reference or composition requires it. Width and height must be positive integers.

Each capture has a unique ID, a finite nonnegative `atMs`, and an optional declared `view`. Captures run in time order, with declaration order breaking ties. The gate records requested and actual times, the selected view, the screenshot path, a structural assertion score, and the exact failed assertion IDs. `actualAtMs` is recorded after selector/report probes when the screenshot attempt completes, so it describes the output image rather than the probe start. A required screenshot that cannot be captured blocks the page.

Capture scheduling and probe start decisions honor the page `timeoutMs`; screenshot completion is not separately bounded by that deadline. Captures not started before the deadline remain in `captureEvidence` with a null screenshot, zero score, the failed assertion IDs, and a timeout error instead of disappearing. One scheduled capture is supplemented with one timed playing sample for motion detection; the supplemental sample does not create another scheduled evidence record, and static output fails the motion floor when the page source declares `requestAnimationFrame`. If `captures` is absent, the gate keeps the original interval-based `t0`, `t1`, … sampling behavior.

## Canonical safe-frame reporting

Declare safe-framing assertions for every canonical view that must show a complete subject. Measure the rendered bounds against safe margins; do not infer framing from the camera position alone. Include all named extremities, including roof peaks and finials.

For a pagoda, use the stable assertion ID `roof-top-safe` and report a measured boolean such as `framing.roofTopSafe`. A report may also expose normalized subject bounds and safe margins for diagnostics:

```json
{
  "framing": {
    "roofTopSafe": true,
    "subjectBounds": { "left": 0.12, "top": 0.06, "right": 0.88, "bottom": 0.91 },
    "safeMargins": { "left": 0.05, "top": 0.05, "right": 0.05, "bottom": 0.05 }
  }
}
```

The assertion fails when any required part crosses its safe boundary. Rich detail and animation are separate requirements, so a detailed, animated but clipped pagoda still fails `roof-top-safe`.

## Page report

The page exposes `window.__uapSceneReport()` or a JSON object under that name. Return measured construction and runtime state, not hardcoded answers to assertions.

When views are declared, `viewGlobal` is required: `window.__uapSceneView(viewId)` selects a canonical camera or interaction state before sampling. A missing selector or a probe that exceeds the five-second default bound fails the sample instead of silently reusing another view. Declared views are sampled in sequence. An assertion with a `view` runs only in that view; unscoped assertions run in every sample. The merged report retains any failure observed in an earlier view or sample.

Supported operators:

| Operator | Meaning |
|---|---|
| `eq`, `neq` | JSON equality or inequality |
| `gt`, `gte`, `lt`, `lte` | Numeric comparison |
| `includes` | String substring or array membership |
| `exists` | Whether the path exists; expected is `true` or `false` |

A missing or malformed report fails the declared requirements and returns the requirement IDs and observed values in repair feedback. Missing paths also fail `neq`; use `exists` with `expected: false` to require intentional absence. A project without a contract follows the previous visual-gate path unchanged.

## Temporal and reference evidence

Reference images and video frames receive deterministic IDs: `ref-1`, `ref-2`, and so on. Video frames also retain their seek timestamps. Set a capture's optional `reference` to one of those IDs or to a directory-image filename stem. A capture pairs only through this explicit value, matched to a reference frame ID or directory-image filename stem; array position, image decoding, pixel distance, and SSIM never create a pair. Filename similarity without an explicit `reference` value does not create a pair. Missing outputs or references remain explicitly unpaired rather than borrowing a neighboring frame.

A complete pair gives the vision judge two images with capture ID, view, output time, reference ID, and reference time labels. Structural assertion scores and `failedIds` remain deterministic scene evidence; they are not image-similarity scores. Configuring a reference target also selects maximum fidelity unless `UAP_FIDELITY` explicitly overrides it.

For captures without scheduled reference pairs, deliver and verify use the same legacy evidence selector. Each included page reserves a playing/final frame before menu context and evenly spaced intermediate frames are added. Tier and adversarial review use bounded per-page evidence with a total cap of 12. Vision review accepts at most four unpaired images and four output/reference pairs. If the total cap is smaller than the page count, the earliest pages that fit are included; otherwise every page retains its final frame.

## Corroborated aesthetic blocking

A low aesthetic score alone does not reject a deliver turn or fail verification. Findings must survive `corroborateFindings` against the temporal images. A paired comparison must be supported by both the output and its explicitly paired reference image. Dropped findings and corroboration errors remain advisory instead of sending repairs after an unsupported still-frame claim. Deterministic scene assertions, missing scheduled captures, and structural runtime failures can still block independently.

Iteration retention stays on the existing keep-best rail. It snapshots improved deterministic gate scores, vetoes capability regressions, and restores only run-written files. Flaky vision scores are not a standalone rollback authority.
