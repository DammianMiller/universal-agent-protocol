# se-harness — SearchEvo-style harness for paradigm-bench

The `se-style` arm's treatment surface, built to the recipe of arXiv
2612.15230 (SearchEvo) with its four evolvable execution layers mapped to
coding tasks. It contains NO UAP code: the comparison isolates the recipe,
not the implementation. Preregistration: `docs/plans/searchevo-benchmark.md`.

- `layers/` — the four evolvable layer files (P planning, R retrieval,
  M evidence memory, L loop control). `evolve.sh` is the ONLY writer during
  evolution; measurement runs read them frozen.
- `edits/` — candidate single-layer edits, `<layer>-<n>.md`, applied in name
  order, each at most once (tracked in `ledger.jsonl`).
- `assemble.sh` — composes the sandbox `AGENTS.md` from the current layer
  files (preamble + P→R→M→L).
- `evolve.sh` — the evolution loop: practice tasks from
  `benchmarks/suites/real-gate-medium`, judge-independent execution signals,
  deterministic diagnosis, single-layer edits, three-state acceptance gate,
  JSONL ledger.
- `run-transfer.sh` — zero-shot transfer: frozen evolved harness vs raw
  opencode on `benchmarks/suites/real-gate-heldout`.
- `ledger.jsonl` — append-only evolution record; ship it with results.
