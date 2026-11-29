# Paper Minecraft (real-project) E2E

[`paper-minecraft-web.mjs`](paper-minecraft-web.mjs) loads griffpatch's **Paper Minecraft**
(Scratch `#10128407`, 30 targets / 748 costumes / 90 sounds / 4.8 MB `project.json`) into the
RustWarp **editor** (`editor.html#10128407`; `/` alone is the player-only homepage since PR #102,
`web/routing.js`) and plays it, run by
[`.github/workflows/paper-minecraft-web.yml`](../../.github/workflows/paper-minecraft-web.yml).

It is the regression gate for the parts a small fixture cannot reach: the real trampoline metadata
lookup, a 4.8 MB project JSON, 745 distinct remote assets, 31 vector + 717 bitmap skins, a project
with ~15 000 blocks and 259 live clones.

Checks:

1. **Load** — metadata, `project.json` and every distinct asset fetched with HTTP 200; no 404/CORS/
   failed request; every costume has asset bytes plus a renderer skin (0×0 only for the project's
   own zero-area `viewBox` costume).
2. **Green flag** — real click on the egui stage-header button; `PROJECT_RUN_START`, threads > 0,
   and a heartbeat proving the runtime keeps stepping without a blocking step.
3. **Title screen** — frame captured with `renderer.requestSnapshot` and reduced to RGBA numbers
   (colour count, luminance mean/σ, 32×24 grid signature, pixel diff); hovering "New Game" must
   redraw via the project's own hover-pop script.
4. **Gameplay** — New Game → world options → Done, world generation (25 600-tile `_Level`),
   `d`/`a` (`_sx = ±0.15` and position change), `w`/`Space` jump arc, world click (dig/place),
   hotbar `2` (`_HeldInvID`), inventory `e` (`_Mode = "i"`), pause `p`.
5. **Health** — VM alive, clones alive, all 90 WAVs decode through the project audio path
   (native decoder, then scratch-audio's IMA-ADPCM fallback for the 65 ADPCM sounds), and zero
   pageerror / unhandledrejection / VM runtime error / console.error / crash overlay.

Frames are never judged by eye: statistics are computed in-page from the renderer's own pixels, and
PNGs are only written as failure artifacts. `report.json` / `paper-minecraft.md` are uploaded with
the workflow run.

`compare-reference` re-runs the same project in the pinned TurboWarp build (shared with
`verify.yml`) and compares the splash frame statistics numerically; its findings are recorded as
`WARN` rows so a reference-build problem cannot fail the RustWarp gate.

# Production E2E

Real-browser checks against the deployed site (`https://rustwarp.1zworks.com/` by default),
run by [`.github/workflows/e2e-prod.yml`](../../.github/workflows/e2e-prod.yml) on GitHub
Actions runners.

It covers:

1. **Routes** — `/`, `/editor`, `/fullscreen`, `/embed`, `/#104`, `/addons`, `/addons.html`.
2. **URL parameters** — `size`, `fps`, `turbo`, `interpolate`, `stuck`, `clones`,
   `limitless`, `username`, `autoplay`, `addons`, `project_url`.
3. **Addons** — enable an addon through the `tw:addons` store, reload the editor, verify the
   documented visible effect (stage border radius), then disable it again.
4. **Load/save** — `File > Load` through the file picker, drag-and-drop, `Ctrl+S`
   download (validated as a zip whose `project.json` matches the VM), and `File > New`.
5. **No uncaught errors** — page errors, unhandled rejections, panics and the crash overlay.

Each check records measured values (`prod-e2e.json`) and the workflow publishes a markdown
summary. The job fails when any check fails.

## Running

Per repository policy, do not run Playwright on a development machine; push the branch and
use the workflow:

```sh
gh workflow run e2e-prod.yml --ref <branch>
gh run view --log
```

`workflow_dispatch` (and the schedule / deploy triggers) only exist once the workflow file is
on the default branch; before that, use a temporary `push` trigger or wait for the PR to land.

The script needs `playwright` from `tools/e2e/node_modules` (installed by the workflow).

Environment variables:

| Variable | Default | Meaning |
| --- | --- | --- |
| `E2E_BASE_URL` | `https://rustwarp.1zworks.com/` | Site under test |
| `E2E_TIMEOUT_MS` | `120000` | Per-navigation / wait timeout |
| `E2E_GPU_ARGS` | SwiftShader flags from the workflow | Chromium GPU flags |
| `E2E_HEADED` | unset (headless) | Set to `1` for a headed run |
| `CHROMIUM_PATH` | Playwright's Chromium | Override the browser binary |

## Notes on canvas pages

The editor and Addon Settings page are drawn by egui in a single `<canvas>`, so menu items and
addon toggles are not DOM elements. The tests therefore use the menu-bar keyboard shortcuts,
the same runtime commands the menu items send, and the same `tw:addons` localStorage store the
settings page writes. The method notes in the generated summary spell out which path each
check used, and the measured values make a regression visible even when a canvas interaction
cannot be automated.
