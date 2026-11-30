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
| (i) Bundled addon chrome — a Scratch Addons UI element that RustWarp draws itself (block-count label in the menu bar) | — | The block-count addon had no check at all: nothing asserted the label's text, its slot in `.menu-bar_main-menu`, or that RustWarp's painted label matches TurboWarp's | The addon's label was invented as `Blocks: N` flush against the right edge of the bar; nothing tied the Rust menu-bar painter to the addon's `msg("blocks", {num})` plural span | `vreg_10_block_count_label` |
| (j) Undo / redo of a block gesture — Ctrl+Z restores a moved block, Ctrl+Shift+Z re-applies it | — | Nothing exercised the block workspace's undo/redo stack at all: no check dragged a block and pressed the shortcut, so a missing history entry, a lost block, or a redo that restored the wrong coordinates would have shipped silently | The workspace history was never compared with TurboWarp's `Blockly.onKeyDown_` undo/redo path, and no rendered assertion tied the VM coordinates to the pixels | `vreg_12_undo_redo_block_edit` |
| (k) Renaming a sprite through the sprite-info name field — the new name reaches the VM, the field itself and the sprite-pane tile | — | Nothing renamed a sprite through its name field and then checked that the rest of the chrome followed: the VM could rename while the field or the tile kept the old string, and no check tied the committed `renameSprite` to any rendered surface | `b12_extra_4` types into the same field but only asserts cursor/IME semantics (the field's own text, never the tile); no check compared the tile label or the field's repaint with TurboWarp | `vreg_13_sprite_rename_propagates` |
| (l) Sharing a script between sprites — dragging a block script from the workspace onto another sprite's tile copies it there, and the `of [sprite]` menu lists a renamed sprite | — | Nothing dragged a script out of the workspace: the sprite pane's drop path (`handleBlockDragEnd` → `shareBlocksToTarget`), the `.raised` drop-hover tile feedback and the block-to-tile hit test had no coverage, so a drop that did nothing, a copy that lost the script's shadow or a drag that deleted the source would have shipped silently. `vreg_13` left the `of [sprite]` dropdown out of scope because it needs a second target | No check called `vm.shareBlocksToTarget` from the UI, none asserted that a non-editing tile is raised while blocks are dragged, and nothing compared the `sensing_of` object menu with the live target list after a rename | `vreg_15_drag_script_to_sprite` |
| (m) Renaming a costume in the paint editor / a sound in the sound editor — the new name reaches the VM, the editor field, the costume/sound tile and the `switch costume to [ ]` / `play sound [ ]` option lists | — | The paint and sound editor name fields had no rename check at all: `b8_extra_3` types into the sound field only to assert Escape cancels, and no check tied `renameCostume` / `renameSound` to the asset tile or to the block dropdown menus, so a stale tile label or a menu built from the pre-rename name would have shipped silently | `vreg_13` covers the sprite field only; neither the paint editor nor the sound editor was driven through its own name field, and the asset-list tiles / `looks_costume` / `sound_sounds_menu` menus were never compared with TurboWarp | `vreg_17_costume_sound_rename` |
| Screenshot reliability (Part 2) | `tools/verify/verify_batches.mjs` :: `b9_settings_modal_dark_and_uploads` | Dark Advanced Settings + sprite uploads | Timed out at `page.screenshot` on `dde28c3` | harness fix in `helpers.mjs` + `vreg_9_selected_shape_screenshot` |

## Adding a check

New `vreg` checks go one per file in `tools/verify/extras/vreg/` (see its README) and are
documented in `docs/verify-coverage/vreg_NN.md`. Check PRs do not edit this file; the integrator
adds the summary row when merging, so parallel check PRs do not conflict.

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
- **`vreg_10_block_count_label`** — enables the `block-count` addon and asserts the label three ways
  per (locale, theme), for en/ja × light/dark:
  1. **Text** — Reference TurboWarp's span is `order: 1`, 8px after the feedback link, `12px/700`,
     and RustWarp paints the identical string: `0 blocks` in English (`{num, plural, one {1 block}
     other {# blocks}}`, `addons-l10n/en.json:112`) and `0 ブロック` in Japanese
     (`addons-l10n/ja.json:91`) — never `Blocks: N`.
  2. **Slot** — in pixels, the label ink starts the same distance after the **Feedback button's right
     edge** as in the reference (one `gap: 0.5rem`, `menu-bar.css:5-11`, plus the glyph's left side
     bearing), and it is not flush against the account-info group (the original P0). The comparison
     is deliberately relative: the two builds' Feedback labels differ by construction
     (`RustWarp GitHub` vs the localized `TurboWarp Feedback`, `docs/pixel-parity.md:62`), which moves
     every absolute x in the band, so an absolute screen-rect diff can never be green.
  3. **Form** — the label's ink box (width/height/top row, `12px` bold inherited from `.menu-bar`,
     `menu-bar.css:31-33` + `css/units.css:25`) and its per-column glyph-coverage profile match the
     reference at the best sub-pixel phase (L1 < 0.25 of the reference ink mass, ink-mass ratio
     0.9–1.11). A `Blocks: N` prefix, a different font size/weight, or a label pinned elsewhere all
     fail this.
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
- **`vreg_12_undo_redo_block_edit`** — injects one top-level `move (10) steps` at workspace
  `(40, 40)` in both editors, drags it 150×150 screen px by a point taken from the rendered
  Motion-blue ink (`#4C97FF`, `scratch-blocks/core/colours.js:29`), then presses Ctrl/Meta+Z and
  Ctrl/Meta+Shift+Z. It requires the same four states from both builds: after the drop the VM
  block moved (`|x-40| > 20`), after undo the VM position is back at `(40, 40)` and the block's
  painted ink box is within 2px of the pre-drag box, after redo the VM position is the dropped one
  and the ink box is back within 2px of the moved box. The frames are also compared with
  `diffRegion`: the undo frame must match the pre-drag frame (≤150px at `>16/255`) and must differ
  from the redo frame (>300px). Cross-build, the start and undone ink boxes agree within 3px and
  the dropped/redone boxes within 8px (drag rounding). `scratch-blocks/core/blockly.js:212-251`
  maps Ctrl/Cmd+Z to undo and Ctrl/Cmd+Shift+Z (or Ctrl+Y) to redo.
- **`vreg_13_sprite_rename_propagates`** — renames `Sprite1` to `Sprite Bot` through the
  sprite-info name field in both editors and requires the whole chain, not just the VM call:
  1. **Field located from pixels** — the name field is the only `width: 8rem`
     (`components/sprite-info/sprite-info.css:75-77`) pill in the `sprite_info` region
     (`region_diff.mjs` 782,464–1208,560). The check finds the two vertical border columns of a
     128±8px pill with a ≥4-row vertical run (the `2rem` radius, `components/forms/input.css:4-17`,
     makes the side borders vertical only around the pill's middle) and clicks 12px inside it — no
     hard-coded control coordinate.
  2. **VM** — after Ctrl/Cmd+A, typing `Sprite Bot` and Enter, the editing target's name is
     `Sprite Bot` in both builds (`vm.renameSprite`).
  3. **Name field** — its pixels change by ≥10 at `>18/255` in both builds, and the reference's
     `<input>` value reads `Sprite Bot`.
  4. **Sprite pane** — the pane changes by ≥40px, the selected tile's white label ink on the
     accent footer (`sprite-selector-item.css:64-72,90-93`) is >8px wider than before, and the
     reference's `.sprite-selector-item_sprite-name` no longer contains `Sprite1`.
  5. **Cross-build** — the tile label ink boxes agree within 6px wide / 4px tall both before and
     after, so a stale label (the old, shorter string) or a different string cannot pass.
  Out of scope: the `of [sprite]` block dropdown, because upstream `spriteMenu`
  (`reference/scratch-gui/src/lib/blocks.js:119-133`) excludes the editing target, so it needs a
  second target and an editing-target switch — covered by `vreg_15_drag_script_to_sprite`.
- **`vreg_15_drag_script_to_sprite`** — adds a second sprite through `vm.duplicateSprite`
  (`scratch-vm src/virtual-machine.js:1444`), injects one top-level `move (10) steps` into the
  first sprite and drags it out of the workspace onto the second sprite's tile, then renames the
  second sprite and opens the first sprite's `of [sprite]` menu. Both editors must agree on:
  1. **Tiles from pixels** — the selected tile is the pane's only accent (`$looks-secondary`)
     card; its bottom row band gives the card's bottom, the walk up to the pane background gives
     its top, and the second tile is the next full-height card column to the right, past the 4px
     selection ring (`sprite-selector-item.css:25-29`) and the 8px `$space` wrapper gap
     (`sprite-selector.css:33`). No hard-coded tile coordinate; the two builds' rects must agree
     within 6px.
  2. **Drop-hover feedback** — with the script held over the sprite pane but not over a tile, the
     target tile carries `$drop-highlight` (`#FF8C8C`, `lib/themes/accent/red.js:16`) in both
     builds: `.raised` fills every non-editing tile while blocks are dragged
     (`sprite-list.jsx:68-77`, `sprite-selector.css:88-95`; RustWarp
     `crates/rw-gui/src/target_pane/sprite_list.rs:283-295`). Zero such pixels at rest, ≥1200 while
     dragging, and the covered fraction of the tile within 0.25 of the reference. The tile must
     also repaint when the script leaves the workspace (≥300px) and while it hovers the tile
     (≥200px).
  3. **The copy** — on release over the tile TurboWarp shares the script
     (`containers/target-pane.jsx:163-171` → `vm.shareBlocksToTarget`,
     `src/virtual-machine.js:1618-1645`; RustWarp `crates/rw-blocks/src/input.rs:888-906`): the
     second sprite gains a top-level `motion_movesteps` whose `STEPS` shadow still holds `10`, the
     first sprite keeps its own script with the same value, and the two blocks are different ids
     (a copy, not a move).
  4. **`of [sprite]` menu** — the reporter is injected with its object menu on `_stage_`
     deliberately (`renameSprite` rewrites a stale object field,
     `src/engine/blocks.js:1045-1066`, which would hide a bad menu), then the second sprite is
     renamed to `Robot 2` and the object pill is clicked at a point taken from the reporter's
     rendered ink. The menu must open in both builds, list `Stage` then `Robot 2` (scratch-gui
     `lib/blocks.js:119-133,211-216`; RustWarp `crates/rw-blocks/src/toolbox.rs:1056-1067`), and
     clicking the second row must commit `OBJECT = 'Robot 2'` in the VM — a stale menu cannot pass,
     because its second row would select the old name.
- **`vreg_17_costume_sound_rename`** — renames the current costume to `costume two` through the
  paint editor's name field and the current sound to `sound two` through the sound editor's name
  field, in both editors, and requires the whole chain. The default project has no sounds, so both
  builds first get the same 0.25s WAV sound named `snd1` through the VM.
  1. **Fields located from pixels** — RustWarp's editors are egui canvases, so the name pill is
     found from the two long horizontal border rows of the `2rem` input
     (`scratch-paint components/forms/input.css:4-17`, `scratch-gui
     components/sound-editor/sound-editor.css:55-57`; border `hsl(0,0,0,0.15)` over `#ffffff`),
     32px apart, in the editors' first row. Reference TurboWarp exposes the real `<input>` rect;
     both are used exactly as rendered, and the tab rects come from the reference DOM
     (`[role="tab"]`, `gui.jsx:339-387`) so both builds click the same pixels.
  2. **VM** — after Ctrl/Cmd+A, typing the new name and Enter, `editingTarget.sprite.costumes[0]`
     and `.sounds[0]` carry the new names in both builds (`renameCostume` / `renameSound`).
  3. **Name field** — its pixels change by ≥10 at `>18/255`, and the reference's `<input>` values
     read the new names.
  4. **Asset tile** — the selected tile's white label ink on the accent footer
     (`sprite-selector-item.css:64-72,90-93`) is >6px wider than before in both builds; the
     reference's `.sprite-selector-item_sprite-name` reads the new names, and the list region
     changes by ≥20px.
  5. **Dropdown option lists** — `switch costume to [ ]` and `play sound [ ]` are injected at
     `(40,40)` / `(40,200)` with a deliberately stale shadow field. The menu is opened by clicking
     the pill, located from its rendered secondary colour (`scratch-blocks/core/colours.js:34-45`;
     the shadow block's fill is `looks.secondary` / `sounds.secondary`), and the first row is
     selected. The shadow field must become the new name in both builds, the reference's
     `.blocklyDropDownDiv .goog-menuitem` list must contain it, and RustWarp must have rasterized
     the new option string after the menu opened.
  6. **Menu frame** — the open menu's `.blocklyDropDownDiv` frame is measured in both builds from
     the painted fill (the div is filled with the owner block's primary colour,
     `scratch-blocks/core/field_dropdown.js:215-221`, `core/dropdowndiv.js:162-165`) grown by the
     `1px` border, and must agree within 2px wide and tall and within 2px vertically, since the
     menu opens `PADDING_Y` 20px below the 32px field row (`core/dropdowndiv.js:89`,
     `core/field_dropdown.js:232-241`). Rows are counted so the 16px `.blocklyDropDownArrow`
     (`core/css.js:258-268`) and the drop shadow (`core/css.js:247`) cannot extend the frame. On the
     reference the painted frame is additionally checked against the real `.blocklyDropDownDiv`
     rect within 3px, so the pixel method cannot silently drift.
  7. **Cross-build** — the tile label ink boxes agree within 6px wide / 4px tall before and after,
     so a stale label call cannot pass both the growth and the parity check.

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

Final run: [46245563855](https://github.com/rbstxt/rustwarp/actions/runs/46245563855) (dispatch on
`fix/vreg10-block-count-label` at `6d8a6cc`, merged `origin/integration` `9e80e7b`).
`Verify Extras (vreg)`: **11/11 passed**.

| Check | Result | Measured |
| --- | --- | --- |
| `vreg_1_block_field_commit` | pass | Enter/blur/Tab committed `42`/`7`/`9`; field pixels changed 72px |
| `vreg_2_ask_prompt_focus_enter` | pass | `#answer` focused, typed `RustWarp`, `ANSWER='RustWarp'`, prompt hidden |
| `vreg_3_block_dropdown_plain` | pass | popup 180×315 anchored at the pill, second row selected `up arrow` |
| `vreg_4_cards_reference_colors` | pass | selected sprite tile fill/accent 4582/3153 vs ref 4520/3166 (light) and 6872/3131 vs 6786/3147 (dark); unselected background 61126 vs 61158 (light), 59187 vs 59222 (dark); costume and sound tiles within the reference counts |
| `vreg_5_define_args_reference` | pass | pink define bbox identical (338,106,311×63) in both; labels `textArg`, `numArg`, `boolArg` |
| `vreg_6_find_bar_flag_green_min_height` | pass | one-match list 138px (≥128), 160 `#4cbf56` pixels |
| `vreg_7_ja_chrome_layout` | pass | all ja labels present; tabs 0.53%, sprite_info 1.12%, sprite_list 1.72% vs reference |
| `vreg_8_locale_live_switch` | pass | `vm.getLocale()==='ja'`, block region changed 1237px, `歩動かす` / `ファイル` / `コード` painted without a reload |
| `vreg_9_selected_shape_screenshot` | pass | 60fps, max gap 17ms; clipped 50ms, full 78ms, Settings modal 52ms |
| `vreg_10_block_count_label` | pass | all four combinations: label `0 blocks` / `0 ブロック` equal to the reference, ink gap 9px after the button (ref 9–10), ink box identical, ink-mass ratio 0.993–1.006, glyph-coverage L1 0.083–0.140 at a 0.40–0.45px phase — see *`vreg_10` — why it failed on `integration`* |
| `vreg_12_undo_redo_block_edit` | pass | run [46508958843](https://github.com/rbstxt/rustwarp/actions/runs/46508958843) (12/12): both builds start at ink `(339,121)` 99×36, drop at `(489,271)`, undo back to `(339,121)`, redo to `(489,271)`; VM `(40,40)` → `(262,262)` → `(40,40)` → `(262,262)` (reference drops at `262.222`); the undo frame is 0px from the pre-drag frame in both and 6964 (RustWarp) / 6971 (reference) px from the redo frame |
| `vreg_13_sprite_rename_propagates` | pass | run [46516577957](https://github.com/rbstxt/rustwarp/actions/runs/46516577957) (13/13): both builds rename `Sprite1` → `Sprite Bot`; the name field repaints (388 / 496 px), the sprite pane 304 / 303 px, and the tile label ink widens `30×8` → `43×8` (RustWarp) and `30×10` → `43×10` (reference) at the same `x=813`, with the reference's tile text reading `Sprite Bot` |
| `vreg_15_drag_script_to_sprite` | pass | run [46526312208](https://github.com/rbstxt/rustwarp/actions/runs/46526312208) (14/14): both builds place the two tiles at `(799,568)` / `(877,568)`, 70×68, and the script ink at `(339,121)` 99×36; the drop gives the target sprite a new top-level `motion_movesteps` whose `STEPS` shadow still holds `10` (the source keeps `vreg15_move`, different id); the target tile has 0 `$drop-highlight` px at rest and 3576 (RustWarp) / 3593 (reference) while the script is held over the pane — 75.1% / 75.5% of the tile — repainting 4317 / 4372 px when the script leaves the workspace and 5325 / 5671 px under the hover; the `of [sprite]` menu opens (RustWarp popup 173×91 painting `Stage` + `Robot 2`; reference rows `['Stage', 'Robot 2']`) and both commit `OBJECT = 'Robot 2'` |
| `vreg_17_costume_sound_rename` | pass | run [46534723687](https://github.com/rbstxt/rustwarp/actions/runs/46534723687) (14/14): both builds locate the paint-editor field at `(215,112)` 128×32 and the sound-editor field at `(207,116)` 160×32, rename `costume1` → `costume two` and `snd1` → `sound two` in the VM, repaint the fields (539 / 526 and 696 / 681 px) and the lists (338 / 344 and 257 / 261 px), and widen the tile label ink `42×8` → `55×7` (costume) and `20×8` → `44×8` (sound) identically in both builds; the `switch costume to` menu lists `costume two` and the `play sound` menu lists `sound two`, `record...`, and selecting the first row sets the shadow field in both (`optionPainted: true` in RustWarp); the menu frames are `switch costume to` 209×42 at y=172 in both builds (reference div 208.47×42) and `play sound` 194×74 at y=281 vs 280 — the diff bbox is 222×58 vs 221×57 |

The new `vreg_12` check was dispatched on `test/verify-coverage-gap` with
`only=extras -f extras="vreg"`; that run is 12/12 (the table above keeps the earlier 11-check run
for the historical numbers).

`vreg_13` was dispatched the same way on `test/verify-coverage-gap-2`([46516577957](https://github.com/rbstxt/rustwarp/actions/runs/46516577957), `only=extras -f
extras="vreg"`): **13/13 passed**, including the new check. The first dispatch
([46514572728](https://github.com/rbstxt/rustwarp/actions/runs/46514572728)) failed the new check
only because its tile-label measurement picked up chrome instead of the label: the selected tile's
red delete badge overhangs the top-right corner (extending the accent bbox past the footer), the
4px `$looks-transparent` ring and the `$ui-secondary` list background also pass a "light pixel"
threshold, and the footer's 50%-accent row test stops below the glyphs once the label covers most
of the row width. The measurement now takes the footer's own columns from its two top rows and the
label is renamed to `Sprite Bot`, which fits the 69px tile (no ellipsis, so both builds measure the
same ink; an ellipsized label is 48px in RustWarp vs 54px in the reference). Re-run on the merged
head `b200d22` ([46520495838](https://github.com/rbstxt/rustwarp/actions/runs/46520495838)):
13/13 again.

`vreg_15_drag_script_to_sprite` was dispatched the same way on
`test/verify-drag-to-sprite` ([46526312208](https://github.com/rbstxt/rustwarp/actions/runs/46526312208),
`only=extras -f extras="vreg"`): **14/14 passed**, including the new check on its first run. No
RustWarp difference turned up: the drag-to-sprite copy (script + `STEPS` shadow, source kept), the
`$drop-highlight` raise of the target tile and the `of [sprite]` menu with the renamed second
sprite all match the reference, with the tile rects and the script ink identical in both builds.

`vreg_17` was dispatched the same way on `test/verify-asset-rename`
([46526789253](https://github.com/rbstxt/rustwarp/actions/runs/46526789253), `only=extras -f
extras=vreg`): **14/14 passed** on the first run. The check passed unweakened — the fields, tile
label inks and dropdown option lists all matched the reference, so it found no RustWarp bug in this
area. It left one number unasserted: the drop-down *frame* was 187×53 px in RustWarp vs 221×57 px
in the reference for `switch costume to`. That gap was a real menu-geometry bug (see
`fix/blocks-dropdown-menu-frame` below) and is now asserted by step 6.

### `fix/blocks-dropdown-menu-frame` — the drop-down frame was too narrow and 5px high

`.blocklyDropDownDiv .goog-menuitem` is `font: normal 13px bold` with `padding: 4px 7em 4px 28px`
(`scratch-blocks/core/css.js:1106-1115`), so a menu row is `label + 28 + 91` px wide and the div
grows by `padding: 4px` + `border: 1px` on each side (`core/css.js:239-251`). RustWarp's generic
`field_dropdown` path used a 56px trailing pad instead of `7em` = 91px, so every menu built that way
was 35px narrow: the reference's `switch costume to` row is 198.5×32 px (`getBoundingClientRect` of
its only `.goog-menuitem`, i.e. a 208.5×42 div) against a 183px RustWarp frame. The recorded diff
bbox for the same menu was 187×53 in the reference-vs-RustWarp comparison, i.e. the same 34px gap
plus the reference's wider drop shadow (`box-shadow: 0px 0px 8px 1px`, `core/css.js:247`) and a 5px
vertical offset. The sound menu already used the `7em` formula (`sound_content_width`) and matched.

A second bug sat in the same path: scratch-blocks opens the menu at
`primaryY = fieldGroup.top + size_.height` with `size_.height = Blockly.BlockSvg.FIELD_HEIGHT` (32px)
and then adds `PADDING_Y` 20 (`core/field_dropdown.js:232-241`, `core/field.js:53`,
`core/block_render_svg_vertical.js:330`, `core/dropdowndiv.js:89`). A shadow dropdown pill is painted
22px tall inside that 32px row, and RustWarp anchored the menu to the painted rect, so
`switch costume to` opened at y=167 instead of 172.

The fix derives `MENU_RIGHT_PAD` from `7em × 13px`, reuses it in `sound_content_width`, and places
drop-downs from the field row (`field centre ± FIELD_HEIGHT/2`), which is a no-op for the 32px
body-block fields and matches the sound path that already went through `sound_field_anchor`.
Measured by `vreg_17` on run
[46534723687](https://github.com/rbstxt/rustwarp/actions/runs/46534723687): the `switch costume to`
frame is 209×42 at y=172 in RustWarp and 209×42 at y=172 in the reference (div rect 208.47), the
`play sound` frame 194×74 at y=281 vs 194×74 at y=280, and the diff bbox 222×58 vs 221×57.
On the merged head (run
[46537030871](https://github.com/rbstxt/rustwarp/actions/runs/46537030871), `only=extras -f
extras=vreg`) the suite is **15/15** including `vreg_15`: its `of [sprite]` popup is now 191×91
instead of the 173×91 recorded above, i.e. the same `7em` width fix, and it still lists
`Stage` + `Robot 2` and commits the value.

### Branch vs integration (Verify)

Integration push run [46235960051](https://github.com/rbstxt/rustwarp/actions/runs/46235960051)
against this branch's final dispatch
[46243649317](https://github.com/rbstxt/rustwarp/actions/runs/46243649317) (`cba9ac8`):

| Job | Integration | This branch |
| --- | --- | --- |
| `Verify Extras (vreg)` | failure (`vreg_10`) | **success** (11/11) |
| `Verify Batches (b10-b12)` | failure (`b10_sound_lib_hover_spinner_and_backpack_rtl`: spinner `visible=false`) | flaky, same check: **pass** in `46243649317`, the same spinner reason in `46245563855` |
| `Verify Batches (b1-b3)` | failure | failure (same batch checks) |
| `Verify Batches (b4-b6)` | failure | failure (same batch checks) |
| `Verify Batches (b7-b9)` | success | success |
| `Verify Extras (b4)` / `b11` / `drag` / `paint-addons` / `spl` | failure | failure (same checks) |
| `Verify Multi-Zoom Pixeldiff` | failure | failure (same regions) |
| `Verify Extras (b5..b10, b12, w4, glow, paint-text)` | success | success |
| PR `CI` (`Native`, `Web`, `CI gate`) | — | success |

Note that `Verify` reports `success` overall on integration too: every job is `continue-on-error`,
so the per-job conclusions above — not the run status, and not `gh pr checks` — are the signal. The
`b10-b12` spinner check drives a loading spinner in the Sound Library and depends on catching it
mid-rotation; it is unrelated to the menu bar and fails the same way on integration.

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

### `vreg_10` — why it failed on `integration` (check bug, not a product bug)

`vreg_10_block_count_label` failed on every integration push run before this change
([46231262783](https://github.com/rbstxt/rustwarp/actions/runs/46231262783)):
`en/light: RustWarp painted no block-count label match in []; ...; ja/light: menu-bar band 16.32% >
12% (2506px in 320x48)`. The product was already correct — PR #129 (`ac6e7bf`) had moved the label to
`N blocks` one 8px bar gap after the Feedback button, and the captured frames show it there. Two
defects were in the check:

1. **Telemetry race.** The check called `clearTextTelemetry(page)` and then captured after a fixed
   "6 rAF + 250 ms" window. `rw-theme` rasterizes each run's glyph tile once and caches it
   (`crates/rw-theme/src/text/web.rs` `TextureCache`), so `fillText` is only called on the frame that
   *first* paints a run; the label repaints from the cache afterwards. The cleared array therefore
   stayed empty even though `0 blocks` / `0 ブロック` was on screen, and the check reported "painted no
   block-count label in []". Fixed with `waitForPaintedLabel`, a wall-clock poll of the telemetry for
   `/^(\d+) (blocks?|ブロック)$/` (the reason `helpers.mjs` already exposes `waitForPaintedText`
   for the Make-a-Block flow).
2. **Absolute screen-rect diff over an intentionally different label.** The pixel assertion was
   `diffRegion(refPng, rwPng, { x: 960, y: 0, w: 320, h: 48 }) <= 12%`. That band contains the
   Feedback button, whose label is intentionally different (`RustWarp GitHub` vs the localized
   `TurboWarp Feedback`, `docs/pixel-parity.md:62`); that difference alone moves the button's right
   edge by 21px (en) / 48px (ja) and shifts every label x with it. Measured on the same captures,
   the band diffs were 7.57% (en/light), 7.92% (en/dark), 16.32% (ja/light) and 16.84% (ja/dark) with
   the label in the right place, so the ja cases could never pass at any threshold below the brand
   difference. It now measures the label itself: ink start relative to the button edge, and the ink
   box + per-column coverage profile against the reference label.

Measured on the failing run's own captures (offline replay of the new functions):

| Case | ink gap rw/ref | ink box rw vs ref | mass ratio | profile L1 |
| --- | --- | --- | --- | --- |
| en/light | 9 / 10 px | (979,19) 47×9 vs (1001,19) 47×9 | 0.996 | 0.140 |
| en/dark | 9 / 10 px | (979,19) 47×9 vs (1001,19) 47×9 | 0.993 | 0.120 |
| ja/light | 9 / 9 px | (1042,18) 57×12 vs (1091,18) 56×12 | 1.001 | 0.099 |
| ja/dark | 9 / 9 px | (1042,18) 57×11 vs (1091,18) 56×11 | 1.006 | 0.083 |

Negative cases replayed against the same reference: a label re-pasted flush at the trailing edge
(P0) fails `gap`/`flush`/`width`/`mass`/`profile`; a `N ブロック` label substituted for `0 blocks`
(wrong string) fails `height`/`width`/`mass`/`profile` (L1 0.66); a vertically shifted label fails
`top`; a deleted label fails `no ink`.

Two other checks in the same job had real product bugs behind them: `vreg_8_locale_live_switch`
(`0ab5776` + the rw-i18n revision in the rw-blocks palette signature) and the find-bar bug
(`vreg_6_find_bar_flag_green_min_height`; `9df613d` → 138px list, 160 green pixels). `vreg_10` had
none — the label was already where TurboWarp puts it.

## Running

```sh
node tools/verify/extras/verify_user_regressions.mjs \
  --build-dir=web/dist \
  --ref-build-dir=tools/pixeldiff/out/scratch-gui/build \
  --out=tools/verify/out/extras/vreg.json [--shots] [--check=vreg_1_block_field_commit]
```

In CI: workflow `Verify`, job `Verify Extras (vreg)` (`.github/workflows/verify.yml`).

## Paint addon row + sprite list (`paint-addons`, `spl`)

`tools/verify/extras/verify_paint_addon_row.mjs` (job `Verify Extras (paint-addons)`) diffs the
costume editor's bottom row — the `paint-snap` and `onion-skinning` button groups
(`reference/scratch-gui/src/addons/addons/paint-snap/ui.js:31-78`,
`addons/onion-skinning/userscript.js:582-606`) — against the Reference build for light/dark ×
en/ja, then diffs both addon settings popovers and checks that the settings half of each group
opens one. `tools/verify/extras/verify_sprite_list_behaviour.mjs` (job `Verify Extras (spl)`)
covers sprite card selection/hover, the add-button drawer animation (`CLOSE_DELAY` 300ms then the
1s `max-height` collapse, `action-menu.css:76-80`), the right-click menu rows, delete,
drag-reorder, add-sprite and keyboard navigation.

Both jobs failed on every integration push for a long time. All four causes were harness bugs, not
product bugs:

- **RustWarp's chrome is an egui canvas, not DOM.** `paint-addons` clicked
  `[class*="gui_tab_"]` and `.sa-paint-snap-group` / `.sa-onion-group` to switch tabs and open the
  popovers. Those elements only exist in the Reference build, so on RustWarp every click was a
  no-op: the block workspace got captured as the "paint row" and the popover region never
  contained a popover. Every RustWarp click now uses the geometry the Reference DOM reports for
  the same theme/locale (`referenceChrome`, `clickRustWarp`), falling back to the documented
  1280×720 positions (`--no-ref`) — the measurements `crates/rw-addons/src/paint.rs:33-40`
  records for the addon `.button-group`s.
- **The Reference paint editor mounts on demand.** `scratch-gui` renders the costume editor only
  while the Costumes tab is active, so waiting for
  `[class*="paint-editor_canvas-controls"]` *before* clicking the tab could never resolve. The
  reference flow is now `waitForReferenceReady` → click Costumes → wait for the paint editor
  (`openReferenceCostumes`).
- **`spl_3` left both editors at once.** The 300ms `CLOSE_DELAY` and the 1s collapse are
  wall-clock, and a SwiftShader screenshot costs about a second, so the second capture always
  landed after the collapse: the reference measured 0px while RustWarp's earlier capture still saw
  the open drawer. The leave/wait/capture sequence now runs per editor (`closeTiming`).
- **`spl_4` counted every mounted context menu.** `react-contextmenu` keeps one `<ContextMenu>` per
  sprite tile mounted and hides the others with inline `opacity: 0; pointer-events: none`
  (`ContextMenu.componentDidUpdate`), so the document-wide query returned 3 rows per sprite (12
  for four sprites) instead of the opened menu's three. `readReferenceMenu` keeps only the menu
  whose `pointer-events` is not `none`, and both the first menu and the re-opened one are read
  through it.

The first runs after that fix found four more harness bugs and two product bugs:

- **The boot script never ran.** `context.addInitScript(contextScript({...}))` handed Playwright a
  function whose *parameter* was destructured, but `addInitScript` is called without an argument
  (and Playwright serializes callbacks with `toString()`, so a closure loses its variables), so
  every page threw `TypeError: Cannot destructure property 'addons' of 'undefined'` and both
  editors booted on defaults: addons off, light theme, browser locale. Only `onion-skinning`
  appeared, because it is the one addon with `enabledByDefault`. The data now goes through
  `addInitScript(fn, arg)`, `tw:theme` is written in TurboWarp's object form
  (`lib/themes/themePersistance.js:84-92` only migrates the raw strings), so light/dark and en/ja
  are real for the first time.
- **The reference page was the project page.** `refUrl` is the site root; the editor (menu bar,
  sprite pane, costume editor) is `editor.html` (`scratch-gui` `webpack.config.js:189-192`), the
  entry `verify_paint_text.mjs` and `verify_sprite_list_behaviour.mjs` already used.
- **The structural scans read the wrong rects.** `ADDON_BAND_RECT` is in page coordinates while
  the capture is clipped to `ROW_RECT`, so `rwAccentPx`/`rwBorderPx` were always 0.
- **The row's fallback origins** are the reference DOM's own rects at 1280×720
  (`paint-snap` 475.5, `onion-skinning` 548.875, y = 638), and the settings click point is a few
  px inside each settings button's left edge (`sa-onion-group` is 65.375px: toggle then settings).
- **Product: the addon icons were `⚠️`.** The icon URI had no `.svg` extension, so
  `egui_extras`' `SvgLoader` (which claims by extension) never loaded it and `egui::Image` painted
  its error glyph. The four icons also carried the reference's `width="1em"` root.
- **Product: the settings popover never stayed open.** `addon_popup` builds an `egui::Popup` with
  `OpenKind::Open`, which does not refresh the popup's `Memory` entry, so `Memory::end_pass`
  dropped it after the frame that painted it.

`Verify` can run just these jobs (see the workflow header):

```sh
gh workflow run verify.yml --ref <branch> -f only=extras -f extras="paint-addons spl"
```

Locally:

```sh
node tools/verify/extras/verify_paint_addon_row.mjs \
  --build=web/dist --ref=tools/pixeldiff/out/scratch-gui/build \
  --out=tools/verify/out/extras/paint-addons/report.json [--no-shots]
node tools/verify/extras/verify_sprite_list_behaviour.mjs \
  --build=web/dist --ref-build=tools/pixeldiff/out/scratch-gui/build \
  --out=tools/verify/out/extras/spl/report.json [--shots]
```

## hide-flyout animation parity (`hf`)

`tools/verify/extras/verify_hide_flyout.mjs` (workflow job `Verify Extras (hf)`) enables the
addon in both Reference TurboWarp and RustWarp under the canonical environment
(1280×720 CSS px, DPR 1, light theme, red accent, en), hovers the category rail, leaves to the
workspace, and samples `.blocklyFlyout`'s live x offset every animation frame for the whole
transition. It compares the normalised progress curve (`0` = the closed
`margin-left: calc(0px - var(--sa-flyout-width) - 10px)` at hide-flyout/style.css:38-41, `1` = the
open margin) against the reference with linear interpolation at shared times
(`CURVE_VALUE_TOLERANCE = 0.09`, `END_STATE_TOLERANCE_PX = 2`) and asserts the end states match.
The two editors run at different frame rates (a RustWarp wasm frame can take ~200 ms on the CI
software GPU), so the reference curve is placed on its own measured 25%/75% progress crossings
and the RustWarp mirror publishes the transition instant (`slideElapsedMs`, `slideSeq`) next to
the progress, so a slow frame moves the sample in time instead of distorting its value. The
RustWarp sampler also keeps its frame loop running until the editor publishes the end of the
slide (`sliding === false` at the target progress) instead of stopping at a fixed window: with
the 0.3 s default the first close-move frame can arrive after the whole window, which used to
leave the close series empty (`closeSamples = 0`, delta `Infinity`, run 46410133449). The two
frames taken after the end guarantee the final value is recorded; an editor that never leaves
the start value still produces an empty series, which still fails.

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

## Batch 1–6 and Batch 4 extras

The two integration reports [46235960051](https://github.com/rbstxt/rustwarp/actions/runs/46235960051)
and [46260619850](https://github.com/rbstxt/rustwarp/actions/runs/46260619850) both show three failures:

- `b2_ui_text_and_addons_settings` checks the four straight edges of the unchecked 20px
  volume-slider checkbox. The light theme's 15%-black border over white is about #d9d9d9
  (`scratch-gui/src/lib/themes/gui/light.js:19`). The previous scan discarded that color.
- `b4_drag_drop_and_reorder_inputs` waits for each add-input card to become interactive and
  for the new argument field to appear and receive focus before typing. The check still
  requires the left arrow to reorder both named arguments in the VM prototype.
- `b4_extra_5_folders_deep` verifies the remove label on first open and uses the popup pixels
  on reopen, when the unchanged menu labels can come from the text texture cache. It checks
  that removal preserves the five sprites and their order.

The later report also failed `b3_find_bar`, `b3_searchable_dropdowns`,
`b5_modal_monitor_zorder_and_bleed`, `b6_blocks_i18n_and_define_return`, and
`b6_extension_buttons_icons_and_script_glow`. The workspace encoder rejected ordinary
projects when both the script list and the block records supplied the same root ID.
Integration commit `34934d0` deduplicates those roots before the ownership check.

`b3_find_bar` also had a stale fixture. TurboWarp indexes event hats on the Code tab
(`scratch-gui/src/addons/addons/find-bar/userscript.js:183-190,218-244,278-280`).
Querying `move` could measure only the popup shadow and still report a wide result.
The check now uses two flag hats and requires a visible matching row, both carousel
positions, and a costume result that appears only on the Costumes tab.

`b5_modal_monitor_zorder_and_bleed` waits for the Advanced Settings header before
checking monitor stacking and input routing. A failure to open the modal is reported
at that step so interactions with the uncovered stage do not count as modal failures.

## Batch 11 settings and block drag

`b11x_addons_html_polish` gives the Motion swatch a unique fixture color and clicks
the Import button in the rendered footer row with search focused. The hex test
requires the valid edit to be saved and the invalid edit to leave that same
value in storage. The import test requires the first click to open the chooser
and the selected file to change an addon setting.

`verify_drag_parity.mjs` opens `editor.html` in both builds, loads the same SB3
fixture with serialized shadow inputs, and starts at the default zoom and
zero pan. It checks the insertion marker and mid-drag pixels, the VM splice and
post-drop pixels, deletion and cursor feedback over both palette areas, and
clicking a child block to run its stack root. The workflow uploads `drag.json`
even if editor setup fails. Failed visual or interaction checks also save the
idle, mid-drag and post-drop frames.

## Harness locators (b2 footer export, w4 player Edit menu)

`b2_ui_text_and_addons_settings` and `w4_player_metadata_author_description` failed on
integration run [46410133449](https://github.com/rbstxt/rustwarp/actions/runs/46410133449)
inside their locators, not in the product:

- The addon-settings export test guessed the footer row from a white gap in one column of the
  card list (`footerBtnY`) and then looked for button-sized runs of non-white pixels. That only
  holds while `addons.html#<id>` has already narrowed the list to a single card: the hash
  prefills the search one frame after the first paint, and the document still renders the whole
  catalog, with the footer below the fold (`footerBtns=[]`, `footerBtnY=306` on a card). The
  check now scrolls the list to its end and reads the `.footer-buttons` row from the rendered
  pixels — the 32px `$ui-secondary` (`settings.css:70-90,534-540`) fills whose centre row
  carries the `$text-primary` labels. Export is the second label, and the download must still be
  `rustwarp-addon-settings.json` with an `addons` object.
- The player Edit-menu test clicked a hard-coded `(240, 24)`. The player document is a single
  scroll (`crates/rw-app/src/lib.rs::show_player` — `.menu` is in normal flow, not fixed), so the
  earlier scroll that renders the below-stage Description had already carried the menu bar off
  the top and the click hit page content. The check now scrolls the document back to the start,
  scans the 48px bar's centre row for the item spans (`crates/rw-gui/src/menu_bar.rs` lays
  Settings, File, Edit, Addons, Advanced out from the left edge; 4px gaps inside an item, 24px
  between items) and clicks the third span, retrying the other spans only until the dropdown
  answers with the Edit-only labels (`Turn on Turbo Mode`, `Turn on/off 60 FPS Mode`). `Restore`
  must still be absent from it.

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
| `ac6e7bf` (PR #129) | Block-count label: `N blocks` plural one 8px bar gap after the Feedback item | `vreg_10_block_count_label` (check fixed here: telemetry poll + label-relative pixel assertions) |
| (this branch) | `tw-disable-cloud-variables` cleared the `canUseCloudVariables` capability as well as the cloud state. The reference addon only dispatches `tw/SET_CLOUD {cloud:false}` (`addons/addons/tw-disable-cloud-variables/userscript.js:1-6`) and its manifest promises the Edit menu can re-enable cloud variables, so the row stays (disabled "Cloud Variables are not Available" in the web editor: `components/menu-bar/menu-bar.jsx:803-841`, `containers/tw-cloud-toggler.jsx:57`, `reducers/mode.js:8`) | `b11x_tw_disable_cloud_variables` (check fixed: it asserted the row disappeared; it now requires the disabled row and forbids an actionable Enable/Disable row) |
| (this branch) | The sound editor "Sound" label was measured with an all-channel "pure black" threshold and a "any bluish pixel" slate test, so the saturated blue/orange LCD subpixel fringes of black text counted as slate `$text-primary`. The label is `CanvasText` — `components/forms/label.css` sets no colour, so it inherits the initial value | `b12_extra_3_cursors_and_global_tooltips_5_surfaces` (black-core + neutral-slate pixel predicates) |
| `35b889b` / `ac1b098` | Zoom-scaled strokes, atlas text, dropdown pill at zoom | `verify_zoom_pixeldiff.mjs` (20-case matrix) |
| `381d2a5` | Same-frame modifier races, text focus leaks | `b4_extra_4_canvas_mod_shift_f` + `b3_find_bar` |
| (this branch) | Dragging a deletable block over the category rail kept the row's `pointer` cursor instead of the toolbox handdelete cursor; scratch-blocks tags `.blocklyToolboxDiv` with `.blocklyToolboxDelete` for the whole drag (`core/block_dragger.js:182-187`, `core/css.js:440-446`) | `verify_drag_parity.mjs` — "drag over category rail: delete cursor + deletion" |
| (this branch) | Addon-settings export located the footer from a card-column white gap, which misses once the whole catalog is on screen (`footerBtns=[]`) | `b2_ui_text_and_addons_settings` (footer row read from the rendered `$ui-secondary` buttons after scrolling to the end) |
| (this branch) | Player Edit-menu check clicked a hard-coded `(240, 24)` that missed the item | `w4_player_metadata_author_description` (clicks the rendered menu-bar span) |
