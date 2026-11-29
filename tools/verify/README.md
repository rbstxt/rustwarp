# RustWarp Verification Harnesses (`tools/verify`)

Portable Playwright verification suites covering RustWarp's Wave 3 batches (`batch1`..`batch12`), deep batch extras (`extras/verify_b4..b12_extras.mjs`), Wave 4 parity checks (`extras/verify_w4_extras.mjs`), running-script glow and reporter value-bubble parity (`extras/verify_glow_parity.mjs`), and user-reported regression classes (`extras/verify_user_regressions.mjs`, see `docs/verify-coverage.md`).

## Prerequisites

- Built RustWarp web bundle (`web/dist`, or override via `RUSTWARP_BUILD_DIR` / `--build`)
- Playwright and `pngjs` installed in `tools/pixeldiff` (`npm --prefix tools/pixeldiff ci`)
- Optional: pinned Reference TurboWarp `scratch-gui` build at `tools/pixeldiff/out/scratch-gui/build` (or override via `TURBOWARP_BUILD_DIR`) for reference-comparison checks in `verify_b4_extras.mjs`, `verify_b7_extras.mjs`, `verify_user_regressions.mjs` and `verify_glow_parity.mjs`

## Which document does a check open?

Since PR #102 (`be5f7f5e`, `web/routing.js`) the web build matches turbowarp.org's routing:

| URL | Document / mode |
| --- | --- |
| `/` | player-only **homepage** (default project, project input, footer) |
| `/editor` | editor — the file is `editor.html` |
| `/<id>` | project page (player) |
| `/<id>/editor` | editor for that project |
| `/addons`, `/embed`, `/fullscreen` | the `addons.html` / `embed.html` / `fullscreen.html` documents |
| `?player=1`, `?embed`, `?fullscreen` on `/` | the same player/embed/fullscreen modes |

Every harness here runs against a **static file server** (`tools/pixeldiff/static-site.mjs` and the
`serve.py` snippets in `.github/workflows`), which only answers the real files — unlike Cloudflare
Pages, which 308-canonicalises `/editor.html` to `/editor`. So:

- editor checks open `${baseUrl}editor.html` (add `?locale=` / `?lang=` / `?size=` / `?fps=` after it);
- `addons.html`, `?player=1`, `?embed`, `?fullscreen` and the homepage keep their own URLs;
- reference TurboWarp builds keep their own `editor.html` entry point
  (`tools/pixeldiff/reference-source.mjs`).

`tools/verify/helpers.mjs` exports `EDITOR_PAGE = 'editor.html'` and `editorUrl(baseUrl, search)`
for new harnesses. A check that opens the bare site root and expects the editor menu bar, workspace,
sprite pane or modals will silently compare the homepage instead — that is what turned
`Variant pixel parity` into 43/43 failing cases after PR #102 merged.

## Running Locally

```sh
# Run all batch suites (writes report + artifacts under tools/verify/out/)
node tools/verify/verify_batches.mjs --suite=all

# Run a single batch without screenshots
node tools/verify/verify_batches.mjs --suite=batch6 --no-screenshots

# Run an individual deep extra harness
node tools/verify/extras/verify_b4_extras.mjs --out=tools/verify/out/b4.json
node tools/verify/extras/verify_b7_extras.mjs --no-ref --out tools/verify/out/b7.json
node tools/verify/extras/verify_w4_extras.mjs --no-shots --out tools/verify/out/w4.json
node tools/verify/extras/verify_glow_parity.mjs --out tools/verify/out/glow.json
```

## Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `RUSTWARP_BUILD_DIR` | `<repo>/web/dist` | Path to the built RustWarp `web/dist` directory |
| `TURBOWARP_BUILD_DIR` | `<repo>/tools/pixeldiff/out/scratch-gui/build` | Path to the optional Reference TurboWarp build |
| `VERIFY_OUT_DIR` | `<repo>/tools/verify/out` | Default output directory for JSON reports and screenshots |
| `SOMATO_SB3_PATH` | *(unset)* | Optional path to a local Somato Labyrinth `.sb3` fixture for `batch2`'s playback benchmark; skipped cleanly when unset or missing |
| `VERIFY_GPU_ARGS` / `SMOKE_GPU_ARGS` | `--enable-unsafe-swiftshader --enable-unsafe-webgpu` | Space-separated Chromium GPU flags (set to SwiftShader Vulkan/WebGPU flags on headless Linux CI) |
| `CHROMIUM_PATH` | *(Playwright managed)* | Optional custom Chromium executable path |

## GitHub Actions

`.github/workflows/verify.yml` runs on pushes to `integration` (full suite) and on manual
`workflow_dispatch`:

1. **`build-web`** builds `web/dist` and uploads the `verify-web-dist` artifact.
2. **`build-reference`** restores or builds the pinned Reference TurboWarp `scratch-gui` bundle (`28132778f766e97d1cc7553bc5e4f269c6737bb8`) with `actions/cache`.
3. **`verify-batches`** and **`verify-extras`** run the Playwright verification harnesses on headless Ubuntu with SwiftShader WebGPU flags (`continue-on-error: true` where software GPU / font rasterization diverges from hardware baselines) and upload all JSON reports as workflow artifacts.
4. **`verify-zoom-pixeldiff`** runs `tools/verify/verify_zoom_pixeldiff.mjs` against the reference build and uploads `report.json`, `summary.md` and the shot PNGs.

### Reading zoom-pixeldiff region numbers (reduced dispatch)

A full run costs ~17 runners. When you only need the multi-zoom pixeldiff region numbers, dispatch
the reduced job set — `build-web`, `build-reference` and `Verify Multi-Zoom Pixeldiff`, with
`verify-batches` / `verify-extras` skipped:

```sh
gh workflow run verify.yml --ref <your-branch> -f only=zoom-pixeldiff

# then read the numbers
gh run download -n verify-zoom-pixeldiff -D tools/verify/out/zoom-pixeldiff
cat tools/verify/out/zoom-pixeldiff/summary.md
```

`only` is a `choice` input (`all` | `extras` | `zoom-pixeldiff`) and defaults to `all`, so a
dispatch without it keeps the full suite. `build-reference` is always built for
`only=zoom-pixeldiff` because the pixeldiff compares against the reference bundle. Pushes to
`integration` are unchanged and always run the full suite.

### Running a single extras job (reduced dispatch)

`only=extras` keeps `build-web`, `build-reference`, `extras-plan` and the `verify-extras` matrix,
and skips the batch suites and the zoom pixeldiff. The `extras` input narrows the matrix to the
ids you name (unknown ids fail `extras-plan` before any runner is spent on them):

```sh
gh workflow run verify.yml --ref <your-branch> -f only=extras -f extras="paint-addons spl"

# then read the reports
gh run download <run-id> -n verify-extras-spl -D /tmp/spl
```

