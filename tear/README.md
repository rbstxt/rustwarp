# Tear tests

Property and model tests written with [tear](https://github.com/anomalyco/tear), run only in
GitHub Actions (`.github/workflows/tear.yml`). Never run them locally.

- `rust/` — a standalone crate (not a workspace member) with `tear-pbt` property tests in
  `rust/tests/<target>.rs`, depending on the RustWarp crates by path.
- `js/` — Bun tests for `web/` modules: property tests (`*.test.ts`, `@anomaly/tear/pbt/bun`)
  and model tests (`*.tear.ts`, run with `bunx tear test`).

A failure prints a `tpbt1_…` replay token. Reproduce it in CI with `PBT_REPLAY=<token>` (see the
workflow's `replay` input). Once a bug is fixed, pin its minimal input with `.example(...)`.
