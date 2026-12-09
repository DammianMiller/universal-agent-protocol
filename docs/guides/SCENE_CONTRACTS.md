# Scene contracts and temporal visual verification

Scene contracts add executable, renderer-agnostic requirements to a Phase 0 Outcome Blueprint. Use them for rendered scenes, games, simulations, animations, and other visual runtime artifacts. Nonvisual and older blueprints need no changes.

## Blueprint shape

The blueprint generator can emit an optional `sceneContract`. This underwater example shows the format; the mechanism has no dependency on Three.js or a particular scene type.

```json
{
  "reportGlobal": "__uapSceneReport",
  "viewGlobal": "__uapSceneView",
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
    }
  ]
}
```

Requirement IDs must be stable and unique. Paths support dotted object access and numeric array segments such as `crew[0].role`. Assertions can describe required or forbidden objects, exact or bounded counts, materials, lighting, post-processing, animation state, and framing. Keep implementation choices out of the contract when they are not observable requirements.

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

## Temporal evidence

Deliver and verify both use the same evidence selector. Each included page reserves a playing/final frame before menu context and evenly spaced intermediate frames are added. Tier and adversarial review use bounded per-page evidence with a total cap of 12. Vision review uses at most four images, matching the vision judge's input cap. If the total cap is smaller than the page count, the earliest pages that fit are included; otherwise every page retains its final frame.

## Corroborated aesthetic blocking

A low aesthetic score alone does not reject a deliver turn or fail verification. Findings must survive `corroborateFindings` against the temporal images. Dropped findings and corroboration errors remain advisory instead of sending repairs after an unsupported still-frame claim. Deterministic scene assertions and structural runtime failures can still block independently.

Iteration retention stays on the existing keep-best rail. It snapshots improved deterministic gate scores, vetoes capability regressions, and restores only run-written files. Flaky vision scores are not a standalone rollback authority.
