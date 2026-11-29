# Malicious-project E2E

Fixtures and runners for the **P0 requirement**: loading a malicious or huge project must never
freeze RustWarp. It opens normally, or it shows TurboWarp's load-error UI, within a bounded time.

Run by [`.github/workflows/malicious-projects.yml`](../../.github/workflows/malicious-projects.yml).
See [`docs/security.md`](../../docs/security.md#malicious-projects) for the full description.

## Files

| Path | What it does |
| --- | --- |
| `gen.mjs` | Deterministic fixture generator. Writes `out/fixtures/<id>/<id>.sb3` + `manifest.json`. |
| `web.mjs` | Playwright: loads every fixture through `File > Load` and `?project_url=`, records time to terminal state, longest task / frame gap, peak heap, crashes. |
| `native.mjs` | `rustwarp --smoke-sb3 <fixture>` per fixture with a timeout, records outcome / time / peak RSS. |
| `targets.json` | Per-fixture goals (`terminalStateMs`, `longestFrameGapMs`) with `enforce: false` until a limit lands. |
| `lib/zip.mjs` | Streaming ZIP writer (bomb entries are expanded-but-never-allocated, large assets stream from disk). |
| `lib/project.mjs` | Scratch 3 `project.json` builders mirroring `scratch-parser`'s schema. |
| `lib/harness.mjs` | Page instrumentation: long tasks, frame gaps, heap, terminal-state detection. |
| `lib/server.mjs` | Static server for `web/dist` plus `/__fixtures/` (CORS for the `?project_url=` path). |

## Fixtures

| Fixture | What it is |
| --- | --- |
| `huge-blocks-one-script` | 1 000 000 blocks in one stack |
| `huge-blocks-many-scripts` | 1 000 000 blocks over 500 scripts |
| `deep-c-blocks` | 10 000 nested `control_if` C-blocks |
| `deep-reporters` | 10 000 nested `operator_add` reporters |
| `deep-json` | a list value nested 10 000 JSON arrays |
| `zip-bomb` | three 1 GiB zero entries in a ~3 MB `.sb3` |
| `zip-ratio-entry` | one 512 MiB zero entry (≈1000:1) |
| `huge-list` | a 10 000 000-item list |
| `huge-svg` | 1 000 000 × 1 000 000 px SVG with 1 000 000 path nodes |
| `many-targets` | 10 000 sprites |
| `many-costumes` | 50 000 costumes |
| `oversized-asset` | a 200 MB costume asset |
| `real-700594743` | the real Scratch project `#700594743` (fetched at generation time; skipped if the API is down) |

## Generate locally

```sh
node tools/e2e/malicious/gen.mjs --out /tmp/malicious-fixtures --no-real   # ~40 s
node tools/e2e/malicious/gen.mjs --list                                    # fixture ids
node tools/e2e/malicious/gen.mjs --only huge-list,zip-bomb                 # a subset
```

Archives are byte-identical between runs (fixed DOS timestamps, seeded filler), so a measurement
can be diffed against a later one.

## Run the suites

Per repository policy, do not run Playwright locally; push and use the workflow. The runners are
plain `node` scripts the workflow calls:

```sh
# web (needs a built web/dist and tools/e2e/node_modules/playwright)
MALICIOUS_BUILD=$PWD/web/dist \
MALICIOUS_FIXTURES_DIR=$PWD/tools/e2e/malicious/out/fixtures \
node tools/e2e/malicious/web.mjs

# native (needs target/release/rustwarp)
MALICIOUS_NATIVE_BIN=$PWD/target/release/rustwarp \
node tools/e2e/malicious/native.mjs
```

| Variable | Default | Meaning |
| --- | --- | --- |
| `MALICIOUS_BUILD` | `web/dist` | Build served to the browser |
| `MALICIOUS_FIXTURES_DIR` | `out/fixtures` | Generated fixtures |
| `MALICIOUS_OUT` | `out/` | Where the JSON/Markdown report is written |
| `MALICIOUS_TERMINAL_MS` | `120000` | Per-fixture terminal-state budget |
| `MALICIOUS_ENFORCE_TERMINAL` | unset | `1` makes the terminal deadline a hard failure (the default records it as advisory) |
| `MALICIOUS_ENFORCE_PANIC` | unset | web only: `1` fails on a crash overlay / wasm panic in a live tab |
| `MALICIOUS_ENFORCE_CRASH` | unset | native only: `1` fails when the process dies from a signal |
| `MALICIOUS_ADVISORY_BUDGET_MS` | `30000` | Per-load budget while the terminal gate is advisory (the sweep was 37 s healthy / 12 min in the pathological all-timeout case) |
| `MALICIOUS_TEARDOWN_EVAL_MS` | `3000` | Deadline for reading the final page state |
| `MALICIOUS_TEARDOWN_CLOSE_MS` | `10000` | Deadline for closing a context / browser |
| `MALICIOUS_TIMEOUT_MS` | `60000` | Per-navigation Playwright timeout |
| `MALICIOUS_URL_MAX_BYTES` | `67108864` | Above this, only the `file` path runs (the URL path would re-download) |
| `MALICIOUS_NATIVE_BIN` | `target/release/rustwarp` | Desktop binary for the native runner |
| `MALICIOUS_GPU_ARGS` / `CHROMIUM_PATH` | SwiftShader flags | Chromium overrides |
