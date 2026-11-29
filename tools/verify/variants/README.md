# Variant pixel parity (`tools/verify/variants`)

Pixel parity for **detailed editor variations**, not just the fixed canonical screenshots.
Each case is a Scratch project plus a capture recipe. The runner loads the project into
both RustWarp's `web/dist` and the pinned Reference TurboWarp build
(`tools/pixeldiff/out/scratch-gui/build`), applies the recipe identically, captures
1280×720 at devicePixelRatio 1, diffs the configured region and fails when a case exceeds
its ceiling.

`.github/workflows/verify-variants.yml` runs the suite on `workflow_dispatch`, on pushes to
`integration`, and on pull requests that touch `tools/verify/variants/**` or
`crates/rw-blocks/**`.

## Case contract

Case groups live in `cases/<group>/`. Each case is two files:

- `<case>.project.json` — a Scratch 3 `project.json`. Use only the bundled default assets
  (`tools/verify/variants/assets/`); the runner packs them into an `.sb3` so neither editor
  needs a network fetch. Default assets:
  - `cd21514d0531fdffb22204e0ec5ed84a.svg` (backdrop1)
  - `927d672925e7b99f7813735c484c6922.svg` (costume1)
- `<case>.meta.json`:

```json
{
  "title": "Custom block with no arguments",
  "zoom": 0.675,
  "target": "Sprite1",
  "scrollToBlock": null,
  "region": null,
  "locale": "en",
  "theme": "light",
  "actions": [],
  "ceiling": 0.5
}
```

| Field | Meaning |
| --- | --- |
| `title` | Human label for the Markdown table. |
| `zoom` | Workspace scale (`0.3` … `3.0`), default `0.675`. |
| `target` | Editing target name (must exist in the project). |
| `scrollToBlock` | Block id to center before capture, or `null`. |
| `region` | `[x, y, w, h]` capture rect in CSS px, or `null` for the workspace area (`[311, 93, 470, 593]`). |
| `locale` | `en`, `ja`, … — sets both the UI language and the browser locale. |
| `theme` | `light` or `dark`. |
| `actions` | Optional `{ "type": "click" \| "rightclick" \| "hover" \| "key", "x": 0, "y": 0, "key": "Enter" }` entries applied before capture. |
| `ceiling` | Maximum percentage of pixels whose max channel delta is `> 16/255` inside `region`. Default `0.5`. |

Ceilings are a ratchet: set them to the measured value rounded up (the runner prints
`Suggested ceilings` for every run) and only ever lower them. Passing a ceiling means "no
regression above the recorded value", not "parity achieved".

## Running

```sh
# validate every case offline (no browser; also run as a CI pre-step)
node tools/verify/variants/run.mjs --self-test

# run one group against a built web/dist and the reference build
node tools/verify/variants/run.mjs --group=custom-blocks

# single case, custom paths
node tools/verify/variants/run.mjs --case=zoom-200 \
  --build=web/dist --ref=tools/pixeldiff/out/scratch-gui/build \
  --out=tools/verify/out/variants
```

Artifacts (`--out`, default `tools/verify/out/variants`):

- `report.json` — every case's diff stats, ceiling, status and error text.
- `summary.md` — the Markdown table plus the cases over the 0.5% parity goal and the
  suggested ceilings.
- `shots/<group>/<case>/{ref,rw,diff}.png` — captures and the red/amber diff heatmap.

Environment: `RUSTWARP_BUILD_DIR`, `TURBOWARP_BUILD_DIR`, `VERIFY_OUT_DIR`,
`VERIFY_GPU_ARGS` (same meanings as `tools/verify/README.md`).

## How the pair is aligned

- **Zoom.** RustWarp receives one exact `ctrl`+wheel pinch event at a pivot
  (`eframe` uses `zoom_factor = exp(0.01 * -deltaY)`); Reference TurboWarp gets
  `workspace.setScale(zoom)` plus the `scrollX`/`scrollY` that put the same world point
  under the same screen pixel. The pivot is the top-left of the first top-level block of the
  editing target (clamped inside the workspace), so that block stays anchored at every zoom
  level.
- **Scroll.** `scrollToBlock` centres the block's bounding box in the workspace. RustWarp
  has no pan API, so the runner applies the remaining delta with a middle-button drag, which
  translates the workspace 1:1 with the pointer (`crates/rw-blocks/src/input.rs`).
- **Project loading.** Both editors use TurboWarp's scratch-vm, so both receive the same
  block XML; the runner selects `meta.target`, waits for the marker block (Reference) or the
  workspace settle (RustWarp), then applies the view.
- **Noise.** CSS animation/transition freeze, cursor hidden, default-enabled addons
  disabled, pointer parked outside the workspace, workspace chrome (zoom controls /
  scrollbars) faded before capture.

## Adding a group

1. Create `cases/<group>/` with `<case>.project.json` + `<case>.meta.json` pairs.
2. `node tools/verify/variants/run.mjs --self-test` — it validates the block graph,
   argument mutations, target names, regions and default assets.
3. Run the group in CI (dispatch `verify-variants` with `group=<group>`), then copy the
   suggested ceilings into the case metadata. Ceilings are the worst observed value plus
   0.25 points: run-to-run font rasterization moves individual cases by up to ~0.2 points.
   Pin to `max(run1, run2) + 0.25` from two runs before calling it done, so a case that
   drifts upward between the first and second measurement still has headroom. Case groups
   without a `build-cases.mjs` generator keep their ceilings in `<case>.meta.json` directly.

A project that scratch-blocks rejects (for example a text shadow in a boolean socket) makes
TurboWarp log `Workspace Update Error` and leave the workspace half loaded; the runner
records any such message as a case failure, because a missing block would otherwise look
like a parity difference.

## Flyout palettes

The `palette` group runs one SB3 per category in English and Japanese, with light and dark
block colors. It scrolls each flyout, captures the rendered blocks at 0.675×, then aligns
crops by opcode and occurrence. Each result includes the per-block pixel difference and
any mismatches in shape, shadow status, field kind, text, arrows, fill, or stroke.
The flyout camera stays fixed through the screenshot, including at the end of a category.

Update the measured ceilings in `cases/palette/build-cases.mjs`, then run that script to
regenerate the fixtures. The capture report and its suggested ceilings are available
in the `verify-variants` CI artifact.
