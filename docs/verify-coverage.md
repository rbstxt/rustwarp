# User regression coverage

This page maps the bug classes users reported to the checks in `tools/verify/`, and records the
checks added in `tools/verify/extras/verify_user_regressions.mjs` (workflow job `Verify Extras (vreg)`).

Canonical environment for every assertion: 1280×720 CSS px, DPR 1, English unless the check says
otherwise, default red accent, Reference TurboWarp pinned by
`TURBOWARP_REF_COMMIT=28132778f766e97d1cc7553bc5e4f269c6737bb8`. Checks that compare pixels use
that build as the source of truth; checks that do not take exact values from `reference/` with the
source location written next to the assertion.

## Summary table

| Bug class | Existing checks (file :: check id) | What they assert | Gaps found | New check |
| --- | --- | --- | --- | --- |
| (a) Text / number inputs — focus, typing, commit on blur / Enter / Tab, IME, prompts | `tools/verify/verify_batches.mjs` :: `b10_buffered_input_and_small_stage_info` | Sprite-info `x` commits `42` on click-outside blur, `y` commits `-33` on Shift+Tab; Small Stage info card is 90–99px with no `ShowDirection` text overlap | Block text/number fields (`math_number`, `text` shadows) had no typing/commit test; `#answer` had no autofocus/typing/Enter test | `vreg_1_block_field_commit`, `vreg_2_ask_prompt_focus_enter` |
| | `tools/verify/extras/verify_b12_extras.mjs` :: `b12_extra_4_textinput_grapheme_cursor_and_ime_escape` | Sprite name / project title ZWJ + combining + Japanese cursor stepping and single Backspace; IME Escape cancels composition but preserves the existing prefix | — | — |
| | `tools/verify/extras/verify_b12_extras.mjs` :: `b12_extra_5_regression_guard_rtl_question_and_ext_color1` | Arabic RTL `#question` wrapper, button 0–10px from the answer left edge, answer padding, light-blue accent | Layout only, no typing/commit | covered by `vreg_2` |
| | `tools/verify/extras/verify_b5_extras.mjs` :: `b5_extra_5_fullscreen_escape_after_monitor_and_question` | `#answer` accepts text, `QUESTION(null)` hides the prompt and clears stale text, Escape exits fullscreen | — | — |
| | `tools/verify/extras/verify_w4_extras.mjs` :: `w4_project_title_select_all_and_clean_blur` | Project-title select-all and blur commit | — | — |
| (b) Dropdowns — block fields and searchable dropdowns | `tools/verify/verify_batches.mjs` :: `b3_searchable_dropdowns` | Searchable dropdown typed text is dark on white, ArrowDown+Enter selects a filtered option, non-shadow variable dropdown is orange not yellow | Plain `field_dropdown` (addon off) had no anchor / width / height / select check | `vreg_3_block_dropdown_plain` |
| | `tools/verify/verify_batches.mjs` :: `b6_blocks_i18n_and_define_return` | `sensing_of` PROPERTY searchable dropdown filters and selects the sprite-local `s2_secret` | — | — |
| | `tools/verify/extras/verify_b11_extras.mjs` :: `b11x_block_switching` | Block-switching menus show clean localized labels, no `%1` / raw opcodes | — | — |
| | `tools/verify/extras/verify_b9_extras.mjs` :: `g4_restore_points_player_embed_guard_and_dropdown_escape` | Restore-points interval dropdown: first Escape closes the dropdown, second closes the modal | — | — |
| (c) Card colours — sprite / costume / sound tiles, library cards, selected / hover per theme | `tools/verify/extras/verify_b12_extras.mjs` :: `b12_extra_1_light_blue_and_theme_tokens` | Dark selected Sprite1 card: white label text, accent footer/bar; dark Stage selector header white text; theme CSS vars | Only the *selected* sprite card; no hover/unselected or costume/sound tile pixels, no reference capture | `vreg_4_cards_reference_colors` |
| | `tools/verify/extras/verify_b4_extras.mjs` :: `b4_extra_5_folders_deep` | Folder tile tint composited over `$ui-secondary`, 2×2 collage, folder menus | Folder-specific tint only | — |
| | `tools/verify/extras/verify_b10_extras.mjs` :: `b10_extra_5_libraries_and_backpack_parity` | Library list cards, thumbnail strip, dark-mode card body colours | Libraries only, no selected/hover sprite/costume/sound tiles | covered by `vreg_4` for selector tiles |
| (d) Custom block definitions — define hat, arguments, make-a-block dialog | `tools/verify/verify_batches.mjs` :: `b2_custom_block_inputs` | Make-a-Block modal creates a `procedures_definition` + prototype with number + boolean inputs, 2 argument ids, 0 TypeErrors | No rendered pixel check of the define hat with all three argument kinds | `vreg_5_define_args_reference` |
| | `tools/verify/verify_batches.mjs` :: `b6_blocks_i18n_and_define_return` | Inline 1-row define hat (`<=108px`), `return` label localized, no raw opcode | — | — |
| | `tools/verify/extras/verify_b11_extras.mjs` :: `b11x_block_switching` | Custom argument switches per argument | — | — |
| (e) Ctrl/Cmd+F find bar | `tools/verify/verify_batches.mjs` :: `b3_find_bar` | Ctrl/Cmd+F from focused workspace, dropdown ≥200px, tab-scoped results, carousel, two-step Escape | No green-flag result colour, no `min-height: 128px` panel check | `vreg_6_find_bar_flag_green_min_height` (green + 128px list) |
| | `tools/verify/extras/verify_b11_extras.mjs` :: `b11x_find_bar_scroll_height` | 1st Escape restores full list height; 10 costumes are not clipped | Updated with the `min-height: 128px` fix | `vreg_6` covers the value; b11x keeps the scroll-height behavior |
| | `tools/verify/extras/verify_b4_extras.mjs` :: `b4_extra_3_modal_key_guards` | Find bar cannot be focused / hijack Ctrl+F behind a modal | — | — |
| (f) Multiple languages — en/ja, layout, translated labels, live switch | `tools/verify/verify_batches.mjs` :: `b6_blocks_i18n_and_define_return` | `ja` block labels (`動かす` present, English absent), inline define hat | Blocks only; no menu/tab/sprite-info labels, no layout-vs-reference, no live switch | `vreg_7_ja_chrome_layout`, `vreg_8_locale_live_switch` |
| | `tools/verify/extras/verify_b9_extras.mjs` :: `g3_locale_ja_reload_vm_html_no_pollution` | `?locale=ja` / `?locale=ar`, `vm.getLocale()`, `<html lang/dir>`, reload, no `tw:language` pollution | Requires a page load | `vreg_8` covers the in-app switch |
| | `tools/verify/extras/verify_b12_extras.mjs` :: `b12_extra_5_...` | Arabic RTL question input layout | — | — |
| | `tools/verify/extras/verify_b8_extras.mjs` :: `b8_extra_6_multilocale_labels_and_rtl_duration` | Sound editor multi-locale labels and RTL duration order | — | — |
| (g) Zoom rendering — scale with zoom, crisp at max | `tools/verify/verify_zoom_pixeldiff.mjs` (all cases) | 20-case matrix `zmin 0.3 / zdefault 0.675 / z1.0 / z2.0 / zmax 3.0` × light/dark × en/ja against Reference TurboWarp, `>16/255` workspace ceilings 0.72–3.13%, 11-region breakdown | Covered; no gap | — (this file also probes the selected-shape paint stall that broke the b4 extras screenshots) |
| (h) Extra animations — RustWarp fading/animating chrome that TurboWarp switches instantly | — | Nothing asserted timing: menu/context-menu/popup/modal open, tab switch, hover fill and wheel scroll were never compared across frames | egui's `Style::animation_time` (0.2 s) faded every area, window, popup, collapsing header and scroll bar; `ScrollAnimation` animated `scroll_to_rect`; `unprocessed_wheel_delta` spread a mouse-wheel notch over ~0.2 s; the stage-header toggle icons ran an invented `scale(0.92)` press animation | `vreg_11_no_extra_menu_animation` |
| Screenshot reliability (Part 2) | `tools/verify/verify_batches.mjs` :: `b9_settings_modal_dark_and_uploads` | Dark Advanced Settings + sprite uploads | Timed out at `page.screenshot` on `dde28c3` | harness fix in `helpers.mjs` + `vreg_9_selected_shape_screenshot` |

## What the new checks assert

- **`vreg_1_block_field_commit`** — injects `move (10) steps`, clicks the white number pill, types
  `42` + Enter → VM field `NUM` is `42` and `42` is painted; types `7` + click-outside → `7`; types
  `9` + Tab → `9`; typing after focus is lost must not mutate the field.
- **`vreg_2_ask_prompt_focus_enter`** — `QUESTION` focuses `#answer`, typing without a click reaches
  it, Enter emits `ANSWER` with the typed text and hides the prompt.
- **`vreg_3_block_dropdown_plain`** — with `editor-searchable-dropdowns` off, clicking the
  `KEY_OPTION` pill opens a menu horizontally anchored to the pill, below it, ≥60px tall, and
  clicking the second row changes `KEY_OPTION`.
- **`vreg_4_cards_reference_colors`** — for light and dark, compares RustWarp and Reference
  TurboWarp pixel counts for the sprite tile selected/hover (fill `$ui-white`, accent `#ff4c4c`),
  unselected (`$ui-secondary` background), plus selected costume and sound tile fill/border.
- **`vreg_5_define_args_reference`** — creates `define do %s with %n and %b` with text/number/boolean
  arguments in both editors; compares the pink My-Blocks bounding box (anchor ≤8px, size ≤8×6px) and
  requires all three argument labels painted.
- **`vreg_6_find_bar_flag_green_min_height`** — find bar query `flag`: ≥8 pixels of `#4cbf56`
  (`find-bar/userstyle.css:108-109`) and a ≥150px panel for one match (`min-height: 128px` at
  `userstyle.css:78` plus the input card).
- **`vreg_7_ja_chrome_layout`** — menu/tab/sprite-info/toolbox labels translated in ja and
  `tabs_bar`/`sprite_info`/`sprite_list` region diffs vs Reference TurboWarp ≤4%/5%/5%.
- **`vreg_8_locale_live_switch`** — Settings → Language → 日本語 updates blocks (`歩動かす`), menu
  (`ファイル`) and tabs (`コード`) without a reload, and persists `tw:language=ja`.
- **`vreg_9_selected_shape_screenshot`** — reproduces the b4 check-3a stall (Costumes tab, selected
  shape, select all): the rAF loop must stay ≥5fps with max gap ≤1s, and a clipped 540×540 capture
  must complete in 8s. Full-surface timing and frame/canvas diagnostics are reported in `details`.
- **`vreg_10_block_count_label`** — enables the `block-count` addon and requires RustWarp to paint
  `N blocks` / `N ブロック` (`/^(\d+) (blocks?|ブロック)$/`) in the menu-bar band right after the
  Feedback button, for en/ja × light/dark, plus a menu-bar scrim band diff ≤12%. Currently failing
  (pre-existing): no label is painted in any of the four combinations.
- **`vreg_11_no_extra_menu_animation`** — opens the menu-bar `File` drop-down and the Sprite1 context
  menu and captures the frame right after the opening click plus a settled frame 12 frames later.
  Both menus must have painted (`changed ≥ 200` px versus the closed state) and the settled frame
  must be identical within 2 px (`>16/255`), i.e. no fade. TurboWarp has no transition on either
  surface: `components/menu/menu.css:1-16` and `components/context-menu/context-menu.css:5-18`
  (the latter only transitions `opacity` while *closing*), while egui fades a new area over
  `Style::animation_time`. The unit tests in `crates/rw-theme/src/style.rs` assert that the
  installed style sets `animation_time == 0.0` and `scroll_animation == ScrollAnimation::none()`,
  and `crates/rw-app/src/lib.rs` asserts that a wheel notch is delivered to egui as sub-8-point
  pieces so it is applied on the frame it arrives.

## Screenshot timeout (integration `dde28c3`, run 46147554222)

`Verify Extras (b4)` died fatally with `page.screenshot: Timeout 30000ms exceeded` at
`verify_b4_extras.mjs` check 3a (`c3a_settings_over_costumes`), and
`b9_settings_modal_dark_and_uploads` failed the same way ("waiting for fonts to load... fonts
loaded" then timeout). The b4 failure was deterministic: runs 46145461120, 46145697964 and
46146574926 all stopped at the same capture.

Root cause: `openAdvancedSettingsModal()` tried x=335 first. At 1280px the top bar is Settings
(0–104), File, Edit, Addons (~286–370), Advanced (~378–480), so x=335 clicked **Addons** and opened
the Addons settings modal, not Advanced Settings. The next capture (that modal over the costume
editor) never completed under SwiftShader — neither Playwright's 30s attempt nor the clipped 540×540
retry. The Advanced Settings modal itself is not the problem: `vreg_9` captures it in 49ms, and the
paint editor keeps running at 60fps with a 17ms maximum rAF gap after selecting a shape. The app
never-idles hypothesis is therefore not supported; the stall is specific to the Addons settings modal
surface copy.

The harness change has three parts:

1. `helpers.mjs` captures with `animations: 'disabled'`, `caret: 'hide'` and a 15s timeout, retries
   once through CDP `Page.captureScreenshot` with the same clip, then collects rAF/canvas/frame
   diagnostics and throws `ScreenshotTimeoutError`.
2. `verify_b4_extras.mjs` catches that per check (checks 4 and 5 now run instead of being lost with
   the file), captures the paint region as a 540×540 clip, and aims at the Advanced button (420px).
3. `vreg_9_selected_shape_screenshot` records the idle cadence plus clipped/full-surface/Advanced
   Settings capture timings in the report artifact.

Result: `Verify Extras (b4)` is 5/5 on run 46172204529 (`b4_extra_3_modal_key_guards` passes
with `settingsOpened: true` and a 0px paint delta), `Verify Extras (b9)` is green, and the batched
`b4-b6`/`b7-b9` suites that previously died on analogous screenshots are green on the merged runs.

## Measured results

Final run: [46231262783](https://github.com/rbstxt/rustwarp/actions/runs/46231262783) on integration
head `f0bfc41`. `Verify Extras (vreg)`: **10/11 passed, 1 failed**.

| Check | Result | Measured |
| --- | --- | --- |
| `vreg_1_block_field_commit` | pass | Enter/blur/Tab committed `42`/`7`/`9`; field pixels changed 72px |
| `vreg_2_ask_prompt_focus_enter` | pass | `#answer` focused, typed `RustWarp`, `ANSWER='RustWarp'`, prompt hidden |
| `vreg_3_block_dropdown_plain` | pass | popup 180×315 anchored at the pill, second row selected `up arrow` |
| `vreg_4_cards_reference_colors` | pass | light selected fill 4618 vs ref 4520, accent 3183 vs 3166; dark 6906 vs 6786, accent 3161 vs 3147; unselected background 61219 vs 61158; costume/sound tiles within reference counts |
| `vreg_5_define_args_reference` | pass | pink define bbox identical (338,106,311×63) in both; labels `textArg`, `numArg`, `boolArg` |
| `vreg_6_find_bar_flag_green_min_height` | pass | one-match list 138px (≥128), 160 `#4cbf56` pixels |
| `vreg_7_ja_chrome_layout` | pass | all ja labels present; tabs 1.44%, sprite_info 1.47%, sprite_list 1.72% vs reference |
| `vreg_8_locale_live_switch` | pass | Settings → Language → 日本語: `vm.getLocale()==='ja'`, `tw:language=ja`, block region changed 1237px (bbox 344,119 109×34), `歩動かす` / `ファイル` / `コード` all painted without a reload |
| `vreg_9_selected_shape_screenshot` | pass | 60fps, max gap 17ms; clipped 60ms, full 96ms, Settings modal 63ms |
| `vreg_10_block_count_label` | fail (pre-existing) | RustWarp paints no block-count label in any of en/light, en/dark, ja/light, ja/dark; the ja scrim band is also 16.3%/16.8% over its 12% ceiling. Fails the same way on the integration push run |

### Branch vs integration (`14400ae2`, run 46171527327)

| Job | Integration | This branch |
| --- | --- | --- |
| `Verify Extras (b4)` | failure (`page.screenshot` timeout) | **success** |
| `Verify Extras (b9)` | success | success |
| `Verify Extras (b11)` | success | success |
| `Verify Extras (w4)` | pending at comparison time | success |
| `Verify Batches (b4-b6)` | failure | failure (same batch checks) |
| `Verify Batches (b7-b9)` | failure | success |
| `Verify Batches (b10-b12)` | failure | failure (same batch checks) |
| `Verify Batches (b1-b3)` | success | success |
| `Verify Multi-Zoom Pixeldiff` | success | success |

### Live locale switch (fixed)

**`vreg_8_locale_live_switch`** used to be kept as a failing check: after Settings → Language →
日本語 the menu bar (`ファイル`, `編集`), tabs (`コード`, `コスチューム`, `音`) and sprite info
switched, and `vm.getLocale()` was `ja`, but the injected `move 10 steps` block still read
`move 10 steps`, the category rail and flyout stayed English, and no `歩動かす` text was ever
rasterized (block-region diff exactly 0 px).

`0ab5776` and `e42b994` fixed it the way TurboWarp does
(`reference/scratch-gui/src/containers/blocks.jsx:273-280,304-318`: on a locale change
`ScratchMsgs.setLocale` → re-render → `updateToolbox` → refresh the placed blocks):

- `rw-i18n` exposes a monotonic `revision()` that is bumped by `init_locale`, `set_locale` and
  `install_locale_pack`, so a lazily fetched wasm pack also invalidates caches when the locale
  code did not change;
- the `rw-blocks` palette signature `(mode, accent, dark, high_contrast, locale, revision)`
  drives `layout_dirty` / `flyout_dirty`, so block text, category names, flyout labels, cached
  dropdown options and the LRU target cache are rebuilt in the new locale.

All the localized block-editor strings are now resolved at draw time. That includes the variable
/ list / message prompt title and name label (`Blockly.Msg.VARIABLE_MODAL_TITLE` and friends, with
scratch-blocks' `Rename all "%1" ...` text for renames), and a new custom block's default name
(`Blockly.Msg.PROCEDURE_DEFAULT_NAME`), which used to be hardcoded English.

Measured on `f0bfc41` (integration push run `46231262783`, job `Verify Extras (vreg)`): the block
region changes 1237 px (bbox 344,119 109×34) and `歩動かす` / `ファイル` / `コード` are all
painted without a reload.

The one remaining failure in that job, `vreg_10_block_count_label`, is unrelated and pre-existing:
RustWarp paints no block-count label in any theme/locale and the ja scrim band is over its 12%
ceiling. It fails identically on the integration push run.

The find-bar bug (`green flag` colour / 128px minimum) was real on `dde28c3` (39px panel, 0 green
pixels) and is fixed by the `9df613d` change that landed in integration during this task; the check
now measures 138px and 160 green pixels and passes.

## Running

```sh
node tools/verify/extras/verify_user_regressions.mjs \
  --build-dir=web/dist \
  --ref-build-dir=tools/pixeldiff/out/scratch-gui/build \
  --out=tools/verify/out/extras/vreg.json [--shots] [--check=vreg_1_block_field_commit]
```

In CI: workflow `Verify`, job `Verify Extras (vreg)` (`.github/workflows/verify.yml`).

## hide-flyout animation parity (`hf`)

`tools/verify/extras/verify_hide_flyout.mjs` (workflow job `Verify Extras (hf)`) enables the
addon in both Reference TurboWarp and RustWarp under the canonical environment
(1280×720 CSS px, DPR 1, light theme, red accent, en), hovers the category rail, leaves to the
workspace, and samples `.blocklyFlyout`'s live x offset every animation frame for the whole
transition. It compares the normalised progress curve (`0` = the closed
`margin-left: calc(0px - var(--sa-flyout-width) - 10px)` at hide-flyout/style.css:38-41, `1` = the
open margin) against the reference with linear interpolation at shared times
(`CURVE_VALUE_TOLERANCE = 0.09`, `END_STATE_TOLERANCE_PX = 2`) and asserts the end states match.

| Check | What it asserts |
| --- | --- |
| `hf_speed_none` | Instant (`0s`, userscript.js:19): first frame already at the open/closed margin |
| `hf_speed_short` | 0.2s `margin` transition, CSS `ease` curve (userscript.js:20, style.css:33-36) |
| `hf_speed_default` | 0.3s curve (userscript.js:23 — the addon default) |
| `hf_speed_long` | 0.5s curve (userscript.js:22) |
| `hf_modes` | "Palette area hover": same curve and the 32×32 lock (style.css:63-68) is present |
| `hf_lock_load` | "Open by default": both editors start locked and ignore `mouseleave` (userscript.js:49-61, 83) |

RustWarp paints the palette into its own canvas, so `rw-blocks` mirrors the live `.blocklyFlyout`
rect onto `window.__rwBlocksDebug` when the page defines it
(`crates/rw-blocks/src/addon_hooks.rs::publish_debug_flyout`). The reference side reads the real
`.blocklyFlyout` element.

```sh
node tools/verify/extras/verify_hide_flyout.mjs \
  --build=web/dist \
  --ref-build=tools/pixeldiff/out/scratch-gui/build \
  --out=tools/verify/out/extras/hf.json [--check=hf_speed_default]
```

## Past fixes and where they are checked

| Fix commit | Bug | Check |
| --- | --- | --- |
| `af13cb6` | Inline block field input (focus, caret, commit) | `b10_buffered_input_and_small_stage_info` + `vreg_1_block_field_commit` |
| `b95214a` | Block geometry / input field geometry | `b6_blocks_i18n_and_define_return` + `vreg_5_define_args_reference` |
| `22d44c0` | Dropdown anchors tied to menu geometry | `vreg_3_block_dropdown_plain` |
| `fba4421` / `23865fd` | Searchable dropdown UI (blank search, width, dark checkmark) | `b3_searchable_dropdowns` |
| `9c96e62` | Filtered `sensing_of` dropdown commit via ArrowDown + Enter | `b6_blocks_i18n_and_define_return` |
| `40e61be` | Dark-mode sprite card drop-shadow / drag tint | `b12_extra_1_light_blue_and_theme_tokens` (selected card) + `vreg_4_cards_reference_colors` (selected/hover/unselected, light/dark) |
| `1f72bf2` | Selector item delete/card layout, pixel-snapped block text | `vreg_4_cards_reference_colors` + `verify_zoom_pixeldiff` |
| `d193b2e` | Sprite-info buffered input blur/Escape, dynamic columns | `b10_buffered_input_and_small_stage_info` |
| `2af2379` | Grapheme-cluster cursor / IME cancel | `b12_extra_4_textinput_grapheme_cursor_and_ime_escape` |
| `0ab5776` / `e42b994` | Live locale refresh of the block workspace, toolbox and dropdowns | `vreg_8_locale_live_switch` |
| (this branch) | Variable/list/message prompt and new-block default name follow the live locale | `crates/rw-blocks/src/widgets.rs` unit tests + `vreg_8_locale_live_switch` |
| `698151b` / `4d72184` | Find-bar UI and Escape routing | `b3_find_bar` (two-step Escape) |
| `5a3c833` | Find-bar dynamic sizing / empty collapse | `b11x_find_bar_scroll_height` |
| `eaaa557` | Find-bar fixtures match indexed items | `b11x_find_bar_scroll_height` |
| `9df613d` (landed during this task) | Green-flag find result colour + 128px min height | `vreg_6_find_bar_flag_green_min_height` (failed on `dde28c3`: 39px/0 green px; now 138px/160 green px) |
| `35b889b` / `ac1b098` | Zoom-scaled strokes, atlas text, dropdown pill at zoom | `verify_zoom_pixeldiff.mjs` (20-case matrix) |
| `381d2a5` | Same-frame modifier races, text focus leaks | `b4_extra_4_canvas_mod_shift_f` + `b3_find_bar` |
