# Pixel parity

## Region-by-Region Root Cause Analysis & Remediation Plan (Baseline `e455314`)

This section records the canonical region-by-region pixel parity audit captured on commit `e455314` (`Verify 46125940078`) and defines the structural vs. fixable residual budget and parallel remediation tracks.

### Measurement Methodology

- **Viewport & profile:** `1280×720` CSS px at `devicePixelRatio = 1`, default block workspace zoom `0.675`, TurboWarp default red accent (`light` + `blocks: three` and `dark` + `blocks: dark`), English (`en`) and Japanese (`ja`) locales, default-enabled addons disabled.
- **Capture & diff harness:** `tools/verify/verify_zoom_pixeldiff.mjs` captures paired Reference TurboWarp (`ref.png`) and RustWarp (`rw.png`) screenshots across `theme × locale × zoom` with CSS animations/transitions paused and carets hidden.
- **Per-region breakdown helper:** `tools/verify/region_diff.mjs` partitions any `ref.png`/`rw.png` pair (or a full `--shots=<dir>` directory) into the 11 canonical UI regions below and outputs `>16/255`%, `>64/255`%, exact%, diff share%, MAE, and RMSE:

```sh
node tools/verify/region_diff.mjs ref.png rw.png
node tools/verify/region_diff.mjs --shots=tools/verify/out/zoom-pixeldiff/shots --filter=zdefault
```

- **Metric definition:** A pixel counts toward `>16/255` if `max(|ΔR|, |ΔG|, |ΔB|, |ΔA|) > 16`, matching `tools/pixeldiff/diff.mjs` and `tools/verify/verify_zoom_pixeldiff.mjs`. Pixels with `>64/255` isolate geometry/alignment shifts and missing elements from subpixel anti-aliasing.

### Full-Screen Baseline (`e455314`, `Verify 46125940078`, Default Zoom `0.675`)

| Case | Theme | Locale | Full-Screen `>16/255` |
| --- | --- | --- | ---: |
| `light_en_zdefault` | Light | `en` | **4.040%** |
| `dark_en_zdefault` | Dark | `en` | **4.122%** |
| `light_ja_zdefault` | Light | `ja` | **5.020%** |
| `dark_ja_zdefault` | Dark | `ja` | **5.014%** |

### Per-Region Baseline Breakdown (Sorted by Diff Pixel Share)

| # | Region | CSS Rect `[x0,y0,x1,y1]` | `light_en` `>16` (Share) | `dark_en` `>16` | `light_ja` `>16` (Share) | `dark_ja` `>16` | Structural Floor (`>16`) | Fixable Residual | Track |
| ---: | --- | --- | ---: | ---: | ---: | ---: | ---: | --- | --- |
| 1 | `workspace` | `[310,92,782,686]` | `4.85%` (36.6%) | `4.88%` | `6.24%` (37.8%) | `6.01%` | `1.2–1.8%` (`en`) / `1.8–2.5%` (`ja`) | Dot-grid origin/spacing/color delta, 1px block label baseline Y offset, dark-mode sprite watermark opacity/visibility | Wave B (`rw-blocks`) |
| 2 | `flyout` | `[60,92,310,686]` | `5.23%` (20.8%) | `4.76%` | `6.21%` | `6.33%` | `1.5–2.2%` | 1–2px cumulative vertical gap drift across flyout blocks, 1px text baseline Y offset | Wave B (`rw-blocks`) |
| 3 | `category_rail` | `[0,92,60,686]` | **`14.21%`** (13.6%, `>64=10.22%`, MAE `11.08`) | **`14.80%`** | **`19.60%`** (15.1%, `>64=15.68%`, MAE `15.33`) | **`18.64%`** | `0.5–1.0%` | **PRIMARY NUMERIC BUG:** +3px/row height overshoot in `toolbox.rs` `category_row_height` causing 24–30px cumulative downward drift by `My Blocks` / `ブロック定義` | Wave B (`rw-blocks`) |
| 4 | `menu_bar` | `[0,0,1280,48]` | `6.03%` (9.9%) | `6.98%` (11.3% share) | `6.47%` | `7.52%` | `1.0–1.5%` (+ ~3.1% intentional `RustWarp GitHub` branding) | `Project` title input width (`190` vs `192px`), `background-clip: padding-box`, `(3,3)` dashed stroke & dark focused fill; `TWSaveStatus` 8px right-edge alignment & dirty state on `vm.loadProject` | Wave A (`rw-gui`) |
| 5 | `backpack_bar` | `[0,686,782,720]` | **`9.97%`** (7.1%) | **`10.07%`** | `1.03%` | `1.20%` | `0.3–0.6%` | **1px vertical shift in `en`:** hardcoded `.max(26.0)` macOS floor overrode Linux Liberation Sans DOM height (`15 + 10 = 25px`), shifting top border & workspace bottom border up 1px across all 782px | Wave A (`rw-gui`) |
| 6 | `sprite_info` | `[782,464,1280,560]` | `4.76%` | `5.57%` | **`6.82%`** | **`7.46%`** | `1.0–1.5%` | **+6px `ja` height overshoot:** hardcoded `measured.max(15.0)` CJK label height (+3px/row vs Linux DOM `12px`); secondary label alpha `204` vs opaque `$text-primary`; `18px` vs `16px` show/hide icons; missing `$filter-icon-gray` on `x`/`y` & dark-mode toggle icons; toggle divider +0.5px alignment | Wave A (`rw-gui`) |
| 7 | `sprite_list` | `[782,560,1208,720]` | `1.29%` | `1.36%` | **`6.27%`** (9.2%) | **`5.81%`** (8.6%) | `0.3–0.6%` | Directly caused by `sprite_info` being +6px taller in `ja`, shifting `Sprite1` card & red delete badge down 6px | Wave A (`rw-gui`) |
| 8 | `stage_selector` | `[1208,464,1280,720]` | `5.13%` | `6.17%` | `3.65%` | `4.80%` | `0.5–1.0%` | Overly dark backdrop inset shadow (`alpha=38/20/10` vs Gaussian `15/9/4`), unclipped backdrop corners bleeding past 4px radius, hardcoded `12px` `Backdrops` label height (`11px` in `en`, dynamic in `ja`), header content box vertical centering & spurious bottom border | Wave A (`rw-gui`) |
| 9 | `tabs_bar` | `[0,48,782,92]` | `0.77%–2.02%` | — | — | — | `0.5–1.2%` | Minor text/icon AA | Monitor |
| 10 | `stage_header` | `[782,48,1280,92]` | `0.98%–0.99%` | — | — | — | `0.5–1.0%` | Minor icon/border AA | Monitor |
| 11 | `stage` | `[782,92,1280,464]` | **`0.02%–0.03%`** | — | — | — | `<0.05%` | Virtually pixel-identical (shared `scratch-render` stage canvas) | Done |

### Root-Cause Taxonomy

Every pixel difference in the baseline captures falls into one of five classes:

1. **Numeric / Geometry Drift (Fixable — highest leverage):**
   - `category_rail`: `+3px/row` overshoot in `toolbox.rs` (`category_row_height`) accumulates to `24–30px` by the bottom category (`My Blocks` / `ブロック定義`), producing `>64/255 = 10.22%` (`light_en`) and `15.68%` (`light_ja`).
   - `sprite_info` & `sprite_list` (`ja`): hardcoded `measured.max(15.0)` in `sprite_info.rs` added `+3px/row = +6px` on Linux where Chromium's DOM CJK line-height at `10px` is `12px`, pushing the entire `sprite_list` (`Sprite1` card + red delete badge) down `6px`.
   - `backpack_bar` (`en`): hardcoded `.max(26.0)` in `backpack.rs` forced `26px` height when Linux `Liberation Sans` DOM line-height is `15px` (`15 + 10 = 25px`), shifting the full 782px top border and workspace bottom border up `1px` (`3 × 782 px = 8.82%` + text shift = `9.97%`).
   - `menu_bar`: `Project` title input was shrunk to `190px` instead of `192px` (`menu-bar.css:78,83`), and `TWSaveStatus` had a double `8px` right inset (`16px` instead of `8px` per `save-status.css:5`).
   - `stage_selector`: hardcoded `12px` `Backdrops` line height (`11px` in `en`, dynamic in `ja`) and `18px` vs `16px` toggle-button icons in `sprite_info`.
   - `flyout` & `workspace`: `1–2px` cumulative flyout block gap drift, workspace dot-grid origin/spacing, and `1px` block label baseline Y offset.
2. **Color & Filter Mismatch (Fixable):**
   - `sprite_info`: `secondary` labels (`Show`, `Size`, `Direction`) used `alpha = 204` (`0.8`) instead of opaque `$text-primary` (`forms/label.css:20-38`); `x`/`y` icons omitted `$filter-icon-gray`; unselected toggle icons used Rec.601 grayscale without dark-mode `brightness(1.7)` (`theme.apply_filter_icon_gray`).
   - `stage_selector`: backdrop inset shadow used `alpha = 38/20/10` instead of Gaussian `15/9/4` for `inset 0 0 4px rgba(0,0,0,0.15)` and did not clip backdrop corners inside the 4px rounded border.
   - `menu_bar`: `Project` title input filled under its 1px dashed border instead of `background-clip: padding-box` (`project-title-input.css:17`) and used `input_background` instead of `ui_white` when focused (`project-title-input.css:47`).
   - `workspace`: dark-mode sprite watermark opacity/visibility and grid dot color.
3. **Missing / Divergent Elements (Partly Fixable, Partly Intentional):**
   - **Intentional branding divergence (`menu_bar`):** RustWarp renders `"RustWarp GitHub"` (`menu_bar.rs`) instead of `"TurboWarp Feedback"`, accounting for ~`3.1%` of `menu_bar` (`~0.20%` of the full viewport).
   - **Harness / host state (`menu_bar` `TWSaveStatus`):** Reference TurboWarp displays `"Save to your computer"` on the right after `verify_zoom_pixeldiff.mjs` calls `vm.loadProject(...)` directly (leaving Redux `projectChanged = true`), whereas `rustwarpHost.send({ type: 'loadProject' })` clears `projectChanged = false`. `menu_bar.rs` renders `TWSaveStatus` whenever `state.project_changed` is true and now aligns it flush to the right edge (`8px` text inset per `save-status.css:5`).
4. **Font / Text Rasterization (Structural — Irreducible Cross-Engine Floor):**
   - RustWarp rasterizes GUI and block text via `CanvasRenderingContext2D` into premultiplied RGBA textures uploaded to WebGPU/egui, whereas Reference TurboWarp renders HTML/SVG text directly through Chromium's Skia pipeline with LCD/subpixel hinting. Even at exact pixel coordinates, glyph edges differ along 1px strokes (`~1.2–1.8%` in `workspace` for `en`, `~1.8–2.5%` for `ja` CJK glyphs).
5. **Vector / Bezier & Rounded-Corner Anti-Aliasing (Structural — Irreducible Floor):**
   - Tessellated egui/WGSL geometry (`rw-blocks` SDF/mesh paths, rounded pills, circular buttons) vs Chromium Skia SVG Bezier rasterization contributes `~0.3–1.0%` across chrome panels and `~1.5–2.2%` across dense flyout blocks.

### Structural vs. Fixable Budget Summary

- **Combined irreducible structural floor (full 1280×720 viewport):**
  - `en` (Light / Dark): **~1.1–1.6%** (plus ~`0.20%` from intentional `RustWarp GitHub` branding in `menu_bar`).
  - `ja` (Light / Dark): **~1.5–2.2%** (higher CJK glyph edge density in `workspace` and `flyout`).
- **Fixable delta on `e455314`:** ~**2.3–2.8 percentage points** in `en` and ~**2.8–3.3 percentage points** in `ja`.

### Parallel Remediation Tracks

- **Wave A — GUI & Chrome (`rw-gui`, `docs/pixel-parity.md`, `tools/verify/region_diff.mjs`, `web/_headers`):**
  - Fixes `backpack_bar` (`9.97%` → `<1.5%`), `sprite_info` + `sprite_list` `ja` `+6px` shift (`6.82%`/`6.27%` → `<2.0%`/`<1.5%`), `sprite_info` icons/labels/toggles (`en` light & dark), `stage_selector` backdrop/shadow/label alignment (`5.13%–6.17%` → `<1.5%`), and `menu_bar` title input + `TWSaveStatus` alignment.
- **Wave B — Block Workspace (`rw-blocks`, tracked in separate PR):**
  - Fixes `category_rail` `+3px/row` overshoot (`14.21%–19.60%` → `<1.5%`), `flyout` cumulative gap drift + text baseline, and `workspace` dot-grid / label baseline / dark watermark.

---

## Region goal and ratchet ceilings

`Verify Multi-Zoom Pixeldiff` (`.github/workflows/verify.yml`) runs `tools/verify/verify_zoom_pixeldiff.mjs`
over all 20 matrix cases (5 zooms × light/dark × en/ja) and reports the 11 canonical regions of
`tools/verify/region_diff.mjs` plus `full` (1280×720) for every case, not only the default zoom.

- **Goal.** Every (case, region) pair at or below **0.5%** `>16/255`, except the pairs in the structural
  allow-list below. The step summary prints
  `N of M (case, region) pairs at or below 0.5% (excluding K structural)`; the tables report measured
  percentages only, never a parity label.
- **Region matrix.** The report contains a 20×12 table of `>16/255` percentages (one row per case, one column per
  region plus `full`, with a trailing per-case maximum), a per-region maximum table (worst case per region), and
  the 15 worst (case, region) pairs. A bold cell exceeds its ratchet ceiling; `‡` marks a structural pair.
- **Ratchet ceilings.** `tools/verify/zoom_pixeldiff_ceilings.json` stores one ceiling per (case, region),
  initialised as `ceil(measured + 0.25 pt to 0.01)` from a measured CI run of this branch and never raised. The
  `workspace` region is additionally capped by `RATCHET_MAX_WORKSPACE_DIFF_PCT` in the script, so re-initialising
  can only tighten it. A pair above its ceiling fails the job, like the previous workspace-only ratchet. Rebuild
  the table from an artifact report with:

  ```sh
  node tools/verify/verify_zoom_pixeldiff.mjs --init-ceilings \
      --from-report=tools/verify/out/zoom-pixeldiff/report.json \
      --md=/tmp/zoom-pixeldiff.md --out=/tmp/zoom-pixeldiff.json
  ```

  `--init-ceilings` refuses to write a partial table: the report must cover the full 20 × 12 matrix. Until the
  table is initialised the run reports the missing pairs instead of failing them.
- **Structural allow-list.** `tools/verify/zoom_pixeldiff_structural.json` lists the (case, region) pairs whose
  residual difference this document records as a cross-engine structural floor. They are reported separately with
  their reason and quoted doc line, excluded from the goal count, and still ratcheted. It contains exactly two
  entries, both quoted from the Root-Cause Taxonomy above:

  > 4. **Font / Text Rasterization (Structural — Irreducible Cross-Engine Floor):**
  >
  > - RustWarp rasterizes GUI and block text via `CanvasRenderingContext2D` into premultiplied RGBA textures uploaded to WebGPU/egui, whereas Reference TurboWarp renders HTML/SVG text directly through Chromium's Skia pipeline with LCD/subpixel hinting. Even at exact pixel coordinates, glyph edges differ along 1px strokes (`~1.2–1.8%` in `workspace` for `en`, `~1.8–2.5%` for `ja` CJK glyphs).
  >
  > 5. **Vector / Bezier & Rounded-Corner Anti-Aliasing (Structural — Irreducible Floor):**
  >
  > - Tessellated egui/WGSL geometry (`rw-blocks` SDF/mesh paths, rounded pills, circular buttons) vs Chromium Skia SVG Bezier rasterization contributes `~0.3–1.0%` across chrome panels and `~1.5–2.2%` across dense flyout blocks.

  `workspace` and `flyout` are the only regions the taxonomy quantifies with a structural floor. The menu-bar
  `RustWarp GitHub` label and the `TWSaveStatus` difference are documented above as intentional or divergent, not
  structural, so `menu_bar` stays counted toward the goal. `--self-test` fails when a quoted line no longer
  matches this file.

### Final 12-region ceilings (all 20 cases ratcheted)

[Verify 46186334921](https://github.com/rbstxt/rustwarp/actions/runs/46186334921) measured the full 20 × 12 matrix,
and its tree is identical to `integration` `4e014d5` (the `integration` Verify dispatched as `46187139809` runs the
same content). Every (case, region) row in `tools/verify/zoom_pixeldiff_ceilings.json` now comes from that single
report with `ceiling = min(previous, ceil(measured + 0.25 pt to 0.01))`: **172 of 240 pairs tightened, 68 were
already at the measurement floor, 0 raised.** `RATCHET_MAX_WORKSPACE_DIFF_PCT` mirrors the `workspace` column.

| Region | Worst measured (case) | Max ceiling before | Max ceiling after | Pairs tightened | Residual floor / note |
| --- | ---: | ---: | ---: | ---: | --- |
| `menu_bar` | 7.19% (`dark_ja_z2.0`) | 9.67% | 7.45% | 20/20 | Intentional RustWarp `GitHub` link vs TurboWarp `Feedback`, plus the `TWSaveStatus` host-state difference and Canvas2D-vs-Skia glyph edges. |
| `tabs_bar` | 0.07% (`light_ja_zmin`) | 2.27% | 0.32% | 20/20 | Labels now rasterize on their opaque tab fill; the remainder is glyph-edge AA. |
| `stage_header` | 0.90% (`light_en_zmin`) | 1.24% | 1.15% | 20/20 | `resvg`-vs-Skia SVG anti-aliasing on the green flag / stop / fullscreen icons; no layout shift. |
| `category_rail` | 0.15% (`light_ja_zmin`) | 1.05% | 0.40% | 20/20 | Icon AA plus `ja` label wrapping at the 60px rail width. |
| `flyout` | 3.75% (`dark_ja_zmin`) | 4.01% | 4.01% | 5/20 | Structural: dense Bezier block outlines (egui/WGSL vs Skia SVG) under the text rasterization floor. Already at its floor. |
| `workspace` | 2.86% (`light_ja_zdefault`) | 3.13% | 3.12% | 11/20 | Structural text rasterization floor (Canvas2D grayscale vs Chromium LCD), worst at the default 0.675 zoom. |
| `backpack_bar` | 0.00% (`light_en_zmin`) | 3.05% | 0.25% | 20/20 | Empty backpack: the bar is now pixel-identical; ceiling is the 0.25 pt headroom. |
| `stage` | 0.03% (`dark_en_zmin`) | 0.28% | 0.28% | 0/20 | Stage canvas is the shared scratch-render output; already at its floor. |
| `sprite_info` | 0.64% (`dark_en_zmin`) | 3.76% | 0.90% | 16/20 | Label anti-aliasing plus the show/hide toggle icon edges. |
| `sprite_list` | 0.49% (`dark_ja_z2.0`) | 2.07% | 0.74% | 20/20 | Tile labels through the LCD rasterizer plus costume-thumbnail AA. |
| `stage_selector` | 0.73% (`dark_en_z2.0`) | 0.99% | 0.99% | 0/20 | Structural at zoom `>= 2.0`: sprite-thumbnail scaling, ratcheted in #74 and still at its floor. |
| `full` | 1.91% (`dark_ja_zdefault`) | 2.73% | 2.17% | 20/20 | Sum of the regions above; dominated by `menu_bar` + `workspace` + `flyout`. |

No (case, region) pair exceeds its ceiling. Outside the structural allow-list, the pairs still above the 0.5% goal are
`menu_bar` (5–7%, intentional branding / save status / glyph edges), `stage_header` (≤0.90%, `resvg`-vs-Skia icon AA),
`sprite_info` (≤0.64%, dark `en` label AA) and `stage_selector` (≤0.73% at zoom `>= 2.0`, thumbnail scaling).

---

## GUI chrome audit after Wave D

The default-zoom crops at 1280 × 720 and DPR 1 show where the menu bar's 7.077–9.932% difference comes from. Both screenshots have the same uninterrupted background, including the last row, with RGB `255,76,76` in light mode and `51,51,51` in dark mode. The first Settings icon is aligned at its 20 px size. Its 20 × 20 crop differs by 24 pixels above 16 in every profile, on the SVG edges. There is no logo in either captured editor menu bar. [Verify 46137701114](https://github.com/rbstxt/rustwarp/actions/runs/46137701114).

- **Intentional branding and capture state.** The Feedback area accounts for 1,578–2,500 pixels above 16 per profile. TurboWarp localizes its Feedback label and RustWarp links to its GitHub repository with a shorter label. The save-status area accounts for another 782–850 pixels. The comparison loads the fixture through the reference VM directly and through the RustWarp host's load command, which clears the dirty flag. The resulting save label is visible only in the reference. These two areas account for 50–59% of menu-bar differences across the four captures.
- **Text rasterization.** On dark English, the left edge of the Settings label shows colored fringes against the gray background in TurboWarp and equal RGB channels in RustWarp. The label crop accounts for 295 pixels above 16, and no whole-pixel shift within three pixels on either axis reduces that count. The same colored fringes are visible on the sprite name and stage labels. Both implementations request the Helvetica Neue / Helvetica / Arial stack at the upstream weight. The captured Chromium DOM uses LCD subpixel antialiasing, while Canvas2D text in the egui texture uses grayscale coverage. The remaining glyph-edge differences in these captures are structural.
- **Project title.** The host's default metadata can arrive after locale initialization. The Japanese capture rendered `Project` in the title input while the reference rendered `プロジェクト`. The menu now resolves default titles in the active locale and measures the control height from the primary font, as the HTML input does. The straight border rows exposed a separate error in the dash pattern. The reference uses roughly 3 px of ink and 2 px of gap, with the gap fitted around the closed border. RustWarp previously used fixed 3 px gaps.
- **Sprite info and backdrop paint order.** In the Show button, the reference's translucent border overlays the pressed fill, which RustWarp previously inset inside the border. At the top of the white backdrop thumbnail, pixel `(1243,510)` is RGB `255,255,255` in the reference and `240,240,240` in RustWarp. The reference uses an `img` whose content covers the inset shadow. RustWarp now draws the shadow behind the image.
- **Backdrop rasterization.** The reference displays the original SVG through `lib/get-costume-url.js:19-30`. Its 4:3 white rectangle fits a 62 × 46 px content box with one-third-pixel margins at both sides, from the 64 × 48 px bounds and 1 px border in `stage-selector.css:90-94`. In dark mode, pixel `(1266,525)` is RGB `180,180,180` in the reference and `255,255,255` in RustWarp. The bridge delivers a pre-rasterized PNG and the Rust selector draws it across the content box. Reproducing that edge for arbitrary SVGs requires preserving the source SVG's viewport and `preserveAspectRatio` settings through the thumbnail path. Small rounded-corner differences also remain from egui and Skia's edge coverage.

## Reference capture suite (`tools/pixeldiff/`)

Run these commands in `tools/pixeldiff/`. The runner requires Node.js 22 or newer, Playwright Chromium, and the fonts listed below.

```sh
npm ci
npx playwright install chromium
./build-reference.sh
npm run capture-reference
npm run capture-rustwarp
npm run diff
```

`build-reference.sh` archives scratch-gui commit `28132778f766e97d1cc7553bc5e4f269c6737bb8`, package version `3.2.37`, and runs upstream `npm ci` and `npm run build` there. It leaves the read-only checkout alone. Set `TURBOWARP_CHECKOUT` if the checkout is outside the default path in the script. The capture command starts a loopback server for the compiled files and shuts it down on completion. Set `REFERENCE_BUILD` to reuse an already prepared directory containing `build/editor.html` and the recorded commit pin.

If the local build is unavailable, set `REFERENCE_URL=https://turbowarp.org/editor` and `REFERENCE_VERSION` to the observed deployed version. The runner records that version and writes those captures to `out/hosted-reference/`. Set `REFERENCE_SOURCE=hosted` for a diff against those captures.

## Scenarios and output

The scenario list defines 92 stable names, upstream browser steps, and overrides. The menu cases cover the menus exposed by this web build, including the conditional compiler-error menu. The April Fools Mode menu and the desktop About menu depend on special entry-point props. [Scenario list](../tools/pixeldiff/scenarios.json)

Every capture starts with a fresh browser context at 1280×720 CSS pixels. The canonical profile uses English and DPR 1. The `dpr2` profile uses English and DPR 2, and `ja` uses Japanese and DPR 1. All start in light mode with the red accent. The runner disables the pinned revision's enabled-by-default addons, with the override for `addon-pause` in the scenario list.

Run `npm run capture-reference -- --profile canonical` to regenerate only the committed set. Each command accepts `--profile canonical|dpr2|ja|all` and repeatable `--state <name>` arguments. Reference capture defaults to all profiles, while RustWarp capture and diff default to canonical.

- `reference/<state>/reference.png` and its neighboring `layout.json` are the committed canonical captures. `reference/capture.json` records the browser and platform.
- `out/reference/{dpr2,ja}/<state>/` contains the secondary captures and layout dumps.
- `out/<profile>/<state>/` contains the comparison inputs, `diff.png` and `result.json`. Open `out/index.html` to browse the report. `out/results.json` contains the same counts in machine-readable form.

The diff compares RGBA bytes at device resolution. It counts a pixel once if any channel differs and divides that count by the unmasked pixel count. The JSON also records how many pixels differ by more than 16 in at least one channel and the corresponding percentage. Red marks mismatches, blue marks the mask, and gray shows the reference where the two images agree. The command exits with status 1 on a mismatch or a comparison error. Missing captures appear in the report as missing. Two captures of the default editor in separate Chromium sessions differed by 66 pixels along rounded edges on this host. The runner includes those pixels in the exact count.

The layout dump uses CSS pixels. Each element has an `[x, y, width, height]` rectangle and a `style` index into the shared `styles` table. `styleProperties` gives the column names for that table. `clippedRect` records the intersection with the viewport and scrolling ancestor bounds when it differs from the original rectangle. Text, focus, classes, and field values help identify controls. A canvas is represented by its element rectangle. The image contains its rendered pixels.

The runner pauses CSS animations, disables CSS transitions, and hides the native cursor and caret. It preserves pointer position for the sound effect hovers and Settings submenus. It waits for library thumbnails, which load from Scratch's CDN by content hash. The `library-extension` gallery metadata and card art are served from `tools/pixeldiff/fixtures/extensions-v0.json` and `tools/pixeldiff/fixtures/extensions/` (`extension-fixture.mjs`), because the live `extensions.turbowarp.org` feed let the same tree measure 0.517 % and 0.778 %. `sounds`, the sound-effect hovers, and `context-sound` import a one-second mono PCM fixture at 22,050 Hz. The loading scenario holds the file reader after the normal project upload starts and freezes the three blocks at 1,499 ms of their 1,500 ms animation. Alert and compiler-error scenarios use the pinned editor's Redux actions so their timing and content are repeatable. The fixed large stage button appears with a wider project, so `stage-large` uses the upstream `size=640x360` setting. [Pixel tone.wav](<../tools/pixeldiff/fixtures/Pixel tone.wav>)

The only mask is the running project canvas in `stage-running`. The runner records its CSS rectangle in the layout dump. The diff rounds the outer edges out to device pixels and applies the same rectangle to both images. The surrounding stage chrome and controls still count toward the diff.

## Font files

The reference was recorded on arm64 macOS 27.2.1 with Chromium 159.0.8154.6. CDP `CSS.getPlatformFontsForNode` identified `HelveticaNeue-Bold` for the Settings and File labels and the Motion flyout heading, and `HelveticaNeue-Medium` for the Code tab. Core Text's `kCTFontURLAttribute` resolves both faces and regular `HelveticaNeue` to `/System/Library/Fonts/HelveticaNeue.ttc`. The Japanese samples used `HiraKakuProN-W3` and `HiraKakuProN-W6` for the translated labels. Core Text maps those faces to the W3 and W6 Hiragino Kaku Gothic collections under `/System/Library/Fonts/`. The raw CDP records are in the default Code layout dump for each profile.

## RustWarp test hook

Build the production site with `npm run build` in `web/`. Then run `npm run capture-rustwarp` and `npm run diff` in `tools/pixeldiff/`. The capture serves `web/dist/` on loopback for the duration of the run. Use `RUSTWARP_BUILD` for another production directory or `RUSTWARP_URL` for a running server. If the production directory is absent, the runner tries the dev server at `http://127.0.0.1:5173/`. The capture opens the editor document: `capture-rustwarp.mjs` resolves `editor.html` from that address (`/` is the player-only homepage since PR #102), and `?pixeltest=1` selects the scenario driver (`crates/rw-app/src/pixel_test.rs`).

The runner adds `?pixeltest=1` and calls this hook after the canvas starts.

```ts
window.rustwarpTest.goto(
    stateName: string,
    options: {
        profile: "canonical" | "dpr2" | "ja";
        viewport: { width: number; height: number };
        locale: "en" | "ja";
        devicePixelRatio: 1 | 2;
    }
): Promise<boolean>;
```

The UI should register the hook only in test mode. Match the named scenario's project, locale, theme, addon settings, focus, and hover. Keep any canvas-drawn cursor or caret hidden and hold editor animations in the captured state. Resolve `true` after the target UI and stage have rendered and needed assets have loaded. Resolve `false` for an unimplemented state. A rejection fails capture. The runner skips an unavailable server or hook gracefully.

The hook handles all 92 scenarios, including the 12 `sounds` / `sounds-*` scenarios and `context-sound` (which load the `Pixel tone.wav` fixture through the VM's `addSound` / `getSoundBuffer` bridge path) as well as `library-sound`. The browser context supplies the viewport and DPR, and the hook checks them against the selected profile. Subsequent calls on the same page reload the default project before applying the next scenario.


## GUI integration measurements

The table compares production captures at 1280×720, DPR 1 and English. The before column uses the first build that could navigate the full scenario list (for the 13 sound scenarios, the initial build with the `test_state` sound hook and shared typography before the sound-editor pixel fixes). Both passes use the same committed reference images and the existing `stage-running` mask. The greater-than-16 columns count pixels where the largest RGBA channel difference exceeds 16.

The remaining Code and Costume differences include the Backpack strip on the separate addon integration branch and the block and costume renderers. In the costume editor specifically, the paint toolbar, tool column, and color picker now sit at ~0.12%–3.6% >16 mismatch (`0.12%–0.45%` on the tool column, `0.75%–2.82%` on the top row, `1.18%–3.65%` on the options row, and `0.06%–0.77%` on color-picker slider tracks); the remaining ~11–12% full-viewport >16 mismatch in `costumes-*` and `context-costume` is dominated by the absent 35 px Backpack strip (which makes the paint canvas 35 px taller, shifting the bottom controls down 35 px and changing zoom-to-fit from ~1.125× to ~1.225× and the checkerboard/artwork pitch), plus `rw-gui`'s menu bar (`Save to your computer` indicator in bitmap states) and asset/sprite panes, and minor subpixel Canvas2D/WebGPU glyph and shadow anti-aliasing. The Make a Block dialog, color pickers, and addon settings retain visible layout differences. The player capture holds the featured-project feed on its nine placeholder wells in both builds (`tools/pixeldiff/featured-stub.mjs` keeps the studio request pending; the live feed's titles and thumbnails follow the Scratch studio and CDN and differ between two captures of the same pinned commit), so `stage-player` needs no mask. Library thumbnails come from the Scratch CDN. Exact comparison also counts small differences from Canvas2D glyph rasterization, fractional placement, texture sampling, shadows, and WebGPU alpha blending.

In the block editor (`rw-blocks`), matching Scratch Blocks field padding (`EDITABLE_FIELD_PADDING`), `INPUT_AND_FIELD_MIN_X`, right-aligned loop icons, Data category flyout gaps, category circle inner stroke, flyout borders, opaque pre-blended flyout background, and viewport-clamped block shader projection reduced `editor-code` from 5.62% to 3.71% (>16) and `modal-make-a-block` from 24.67% to 1.26% (>16). Remaining residue in `editor-code` (3.71% >16) comes from non-`rw-blocks` areas or cross-branch omissions: the 32 px Backpack strip (1.19%) and the resulting 32 px vertical shift of the extension button (0.25%), workspace zoom controls, and scrollbars plus the workspace sprite watermark (0.67%), the stage and sprite pane (0.50%), the menu bar and tabs (0.21%), and 1 px stroke/glyph anti-aliasing across the category rail (0.07%) and flyout blocks (0.81%). In `code-sensing`, the three `colour_picker` shadows use random colors in reference TurboWarp. In `modal-variable`, `modal-list`, and `modal-make-a-block`, the reference captures shift the page behind the modal overlay by (-2, -7) px and use sRGB overlay compositing vs WebGPU linear blending.

In the 13 sound scenarios, the sound editor detail pane itself accounts for only 1,796 `>16` pixels (0.19% of the 1280×720 viewport), all from irreducible `resvg` vs Skia anti-aliasing along the 1px curved SVG waveform stroke and toolbar/effect icons, plus minor Canvas2D glyph rasterization differences; the remaining ~2.65% comes from the missing Backpack strip (1.20%, on the separate addon integration branch) and shared outer chrome (`asset_list`, `menu_bar`, `stage`/`target_pane`).

Two scenarios were also checked against the existing DPR 2 and Japanese references. The DPR 2 backing-buffer fix reduced `editor-code` from 37.88% to 5.58% and `menu-settings-language` from 60.84% to 5.17% at the greater-than-16 threshold. The Japanese captures measured 10.51% and 9.43%, respectively.

| Scenario | Before >16 | After >16 | Before exact | After exact |
| --- | ---: | ---: | ---: | ---: |
| `editor-code` | 8.05% | 3.71% | 12.84% | 7.53% |
| `code-motion` | 8.12% | 3.63% | 12.96% | 7.43% |
| `code-looks` | 8.60% | 3.84% | 13.23% | 7.18% |
| `code-sound` | 8.44% | 3.66% | 13.29% | 7.03% |
| `code-events` | 8.11% | 3.53% | 13.01% | 7.20% |
| `code-control` | 7.43% | 3.33% | 12.31% | 6.81% |
| `code-sensing` | 8.14% | 3.47% | 13.22% | 7.35% |
| `code-operators` | 7.86% | 3.61% | 12.78% | 6.93% |
| `code-variables` | 8.89% | 3.36% | 14.34% | 7.16% |
| `code-my-blocks` | 6.29% | 2.78% | 12.12% | 6.09% |
| `costumes-vector` | 17.07% | 12.31% | 21.19% | 19.18% |
| `costumes-bitmap` | 17.45% | 12.59% | 21.61% | 19.51% |
| `costumes-vector-select` | 17.07% | 12.31% | 21.19% | 19.18% |
| `costumes-vector-reshape` | 16.91% | 12.26% | 21.01% | 19.12% |
| `costumes-vector-brush` | 16.77% | 12.23% | 20.91% | 19.08% |
| `costumes-vector-eraser` | 16.90% | 12.23% | 21.00% | 19.08% |
| `costumes-vector-fill` | 16.67% | 12.22% | 20.80% | 19.04% |
| `costumes-vector-text` | 16.80% | 12.22% | 20.95% | 19.06% |
| `costumes-vector-line` | 16.80% | 12.22% | 20.88% | 19.04% |
| `costumes-vector-circle` | 16.73% | 12.22% | 20.80% | 19.03% |
| `costumes-vector-rectangle` | 16.73% | 12.22% | 20.80% | 19.03% |
| `costumes-vector-fill-picker` | 21.44% | 12.43% | 26.70% | 21.00% |
| `costumes-bitmap-brush` | 17.11% | 12.50% | 21.26% | 19.39% |
| `costumes-bitmap-line` | 17.10% | 12.50% | 21.26% | 19.39% |
| `costumes-bitmap-circle` | 17.32% | 12.52% | 21.47% | 19.40% |
| `costumes-bitmap-rectangle` | 17.33% | 12.53% | 21.48% | 19.41% |
| `costumes-bitmap-text` | 17.15% | 12.50% | 21.30% | 19.37% |
| `costumes-bitmap-fill` | 17.02% | 12.50% | 21.15% | 19.35% |
| `costumes-bitmap-eraser` | 17.17% | 12.50% | 21.34% | 19.39% |
| `costumes-bitmap-select` | 17.42% | 12.59% | 21.62% | 19.51% |
| `costumes-bitmap-fill-picker` | 20.57% | 12.71% | 25.69% | 21.36% |
| `costumes-vector-outline-picker` | 19.06% | 11.15% | 23.58% | 18.08% |
| `sounds-empty` | 2.46% | 2.46% | 3.42% | 3.42% |
| `sounds` | 2.88% | 2.84% | 4.57% | 4.38% |
| `sounds-hover-faster` | 2.88% | 2.84% | 4.57% | 4.38% |
| `sounds-hover-slower` | 2.88% | 2.84% | 4.57% | 4.38% |
| `sounds-hover-louder` | 2.88% | 2.84% | 4.57% | 4.38% |
| `sounds-hover-softer` | 2.88% | 2.84% | 4.57% | 4.38% |
| `sounds-hover-mute` | 2.88% | 2.84% | 4.57% | 4.38% |
| `sounds-hover-fade-in` | 2.88% | 2.84% | 4.57% | 4.38% |
| `sounds-hover-fade-out` | 2.88% | 2.84% | 4.57% | 4.38% |
| `sounds-hover-reverse` | 2.88% | 2.84% | 4.57% | 4.38% |
| `sounds-hover-robot` | 2.88% | 2.84% | 4.57% | 4.38% |
| `sounds-hover-echo` | 2.88% | 2.84% | 4.57% | 4.38% |
| `menu-settings` | 7.88% | 5.43% | 12.89% | 10.62% |
| `menu-settings-language` | 8.37% | 4.82% | 12.05% | 8.98% |
| `menu-settings-block-colors` | 8.59% | 5.84% | 13.45% | 10.98% |
| `menu-settings-accent` | 8.08% | 5.59% | 12.94% | 10.64% |
| `menu-file` | 9.16% | 6.60% | 13.75% | 11.43% |
| `menu-edit` | 8.99% | 5.78% | 13.98% | 11.13% |
| `menu-compiler-errors` | 8.52% | 6.28% | 13.50% | 11.46% |
| `modal-advanced-settings` | 9.54% | 9.23% | 31.96% | 30.76% |
| `addon-settings` | 18.74% | 18.74% | 31.94% | 31.94% |
| `library-sprite` | 18.86% | 3.30% | 23.51% | 9.79% |
| `library-backdrop` | 17.67% | 5.31% | 31.81% | 23.90% |
| `library-costume` | 18.63% | 4.07% | 24.47% | 11.88% |
| `library-sound` | 8.75% | 3.36% | 13.71% | 8.58% |
| `library-extension` | 16.43% | 2.90% | 26.06% | 13.74% |
| `sprite-info-focus-name` | 8.29% | 5.62% | 13.09% | 10.59% |
| `sprite-info-focus-x` | 8.17% | 5.62% | 12.96% | 10.59% |
| `sprite-info-focus-y` | 8.16% | 5.62% | 12.96% | 10.59% |
| `sprite-info-focus-size` | 8.19% | 5.62% | 12.99% | 10.59% |
| `sprite-info-focus-direction` | 9.49% | 6.71% | 14.97% | 12.42% |
| `sprite-info-focus-show` | 8.13% | 5.71% | 12.93% | 10.67% |
| `sprite-info-focus-hide` | 8.12% | 5.70% | 12.93% | 10.67% |
| `stage-small` | 8.02% | 6.64% | 13.38% | 12.01% |
| `stage-full` | 8.01% | 5.58% | 12.78% | 10.52% |
| `stage-large` | 8.09% | 5.65% | 12.94% | 10.63% |
| `stage-fullscreen` | 0.16% | 0.16% | 0.19% | 0.19% |
| `stage-player` | 93.39% | 6.08% | 93.79% | 7.01% |
| `stage-running` | 9.97% | 6.99% | 15.83% | 13.04% |
| `context-sprite` | 8.29% | 5.63% | 13.28% | 10.86% |
| `context-costume` | 17.11% | 12.35% | 21.45% | 19.44% |
| `context-sound` | 2.97% | 2.93% | 4.92% | 4.74% |
| `context-workspace` | 8.34% | 3.70% | 14.75% | 7.52% |
| `context-block` | 8.74% | 3.83% | 13.96% | 7.71% |
| `modal-variable` | 94.26% | 2.55% | 94.37% | 34.65% |
| `modal-list` | 96.36% | 2.52% | 96.40% | 35.34% |
| `modal-make-a-block` | 83.87% | 1.26% | 84.00% | 24.07% |
| `loading-project` | 2.73% | 0.01% | 3.08% | 0.49% |
| `alert-saving` | 8.12% | 5.71% | 12.93% | 10.69% |
| `alert-saved` | 8.14% | 5.72% | 12.95% | 10.70% |
| `alert-warning` | 12.58% | 6.03% | 17.33% | 11.08% |
| `alert-success` | 11.92% | 5.64% | 16.85% | 10.64% |
| `alert-importing` | 11.96% | 5.76% | 16.87% | 10.74% |
| `theme-dark` | 7.84% | 3.46% | 12.19% | 7.95% |
| `accent-red` | 8.05% | 3.71% | 12.84% | 7.53% |
| `accent-purple` | 8.04% | 3.70% | 13.18% | 7.96% |
| `accent-blue` | 8.05% | 3.73% | 18.57% | 13.71% |
| `accent-rainbow` | 13.48% | 3.70% | 18.21% | 11.37% |
| `addon-pause` | 7.99% | 5.57% | 12.79% | 10.52% |

## Verification coverage for user-reported regressions

The per-bug-class coverage table (input fields, dropdowns, card colours, custom block definitions,
find bar, locales, zoom) and the screenshot-timeout root cause live in
[verify-coverage.md](verify-coverage.md). New functional checks run in the `Verify Extras (vreg)`
job (`tools/verify/extras/verify_user_regressions.mjs`).

## Costume editor browser latency

The Pixeldiff Scenarios job reuses its RustWarp production web build, pinned
TurboWarp build and Chromium to produce the `costume-browser-latency` artifact.
Both editors load `tools/pixeldiff/fixtures/costume-latency.sb3` through the editor
URL. The project has one vector costume with a grid of 84 shapes and a green
measurement marker. The benchmark runs at 1280×720 CSS pixels, DPR 1, in English,
with addons disabled. Each trial opens a fresh browser context and uses the
costume editor's zoom controls to establish the same starting scale.

Chromium dispatches a vertical wheel event for pan, the release of a Zoom In
click for zoom and a held-button mouse move for a vector brush stroke. Zoom In
takes both editors from 1× to 1.5×. Ctrl-wheel produces different zoom steps
for the same wheel delta in the two editors. The probe checks the
trusted event and looks for the expected pixel change in a cropped compositor
screenshot. Pan must move the green marker upward, zoom must enlarge it, and a
stroke must cross the central crop and persist after release. A pair of identical
pre-input captures checks that the sample starts on a stable canvas. Each
gesture has two warmup pairs and 20 measured pairs by default. The editor order
alternates between rounds.

The reported time starts before input dispatch and ends when the first matching
screenshot reaches the runner. It includes CDP, compositor capture and PNG
transfer overhead. The raw report includes the no-input capture time, which
helps show the measurement floor. Hosted runner load and renderer configuration
can shift these results. This measures an isolated input against one vector
fixture. It cannot establish physical input-to-display latency, sustained drag
frame rate or performance on bitmap costumes and larger projects. Compare
repeated runs before drawing a speed conclusion. CI requires a valid
measurement and applies no latency threshold.

The artifact includes raw samples and build identifiers in `report.json`, p50
and p95 times and a paired median difference in `summary.md`, and before/after
crops for the first measured pair. To run against prepared builds locally:

```sh
npm ci --prefix tools/pixeldiff
(cd tools/pixeldiff && npx playwright install chromium)
RUSTWARP_BUILD=/path/to/web/dist REFERENCE_BUILD=/path/to/pinned/scratch-gui \
  node tools/pixeldiff/costume-latency.mjs --samples=20
```
