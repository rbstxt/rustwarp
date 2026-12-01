# `vreg_14_sb3_save_load_roundtrip`

Saving a project and loading it back: the File menu down to an `.sb3` download, and those exact
bytes back into the editor — in RustWarp and in Reference TurboWarp.

## What it does

Both editors build the same small project:

- a top-level `move (10) steps` at workspace `(40, 40)` with its `math_number` shadow (`10`),
- the sprite renamed to `RoundTrip` through `vm.renameSprite`
  (`virtual-machine.js:1359-1390`, the entry point the sprite-info field uses),
- a sprite variable `roundTripVar = 42`.

Then, in each build:

1. **File → Save to your computer** is opened and clicked, and the Playwright `download` is
   captured. The suggested name must end in `.sb3` and the bytes must start with the ZIP magic
   `PK` (`vm.saveProjectSb3`, `web/host.js::saveProject`, `containers/sb3-downloader.jsx`).
2. The document is reloaded (`page.reload`) and **the captured `.sb3` is loaded again** through
   File → Load from your computer (its file chooser).
3. The VM state is read before the save and after the load and must be identical.

## Assertions

1. **Menu located from rendered text/rects, never a fixed coordinate.**
   - Reference: the `File` `.menu-bar-item` box and the drop-down `<li>` rects come from the DOM.
   - RustWarp: a sweep of the bar reads egui's PointingHand canvas cursor (every `.menu-bar-item`
     sets it while hovered, `components/menu-bar/menu-bar.css:64-67`, `rw-gui/src/menu_bar.rs`),
     the File item is the one whose drop-down paints `Save to your computer` in the text
     telemetry, and the rows are the white ink bands measured inside the painted accent drop-down
     rectangle (`components/menu/menu.css:1-31`), in the order the labels were rasterized.
   - The File System Access pickers are hidden in both contexts (`hideFilePickers`), so the menu is
     the documented five-item one whose save item downloads the project
     (`menu-bar.jsx:670-688`, `containers/sb3-downloader.jsx:203-215`) instead of opening a native
     picker Playwright cannot drive.
2. **The download is a real `.sb3`.** A download event fires, the name ends in `.sb3`, the bytes
   start with `PK`.
3. **The round-trip is exact within each build.** The full target summary — sprite and stage names,
   every block's opcode, top-level flag, workspace `x`/`y`, input wiring (by the child block's
   opcode) and field values, every variable name/value/type, costume and sound names — is equal
   before the save and after the load. Block and comment ids are deliberately excluded:
   TurboWarp's `tw-compress-sb3.js` rewrites them on save, and `deserializeInputDesc` re-creates
   compressed primitives with fresh ids, so ids are not a round-trip invariant.
4. **The rendered surfaces come back.** The loaded editing target is `RoundTrip`, the
   `motion_movesteps` ink box in the workspace is within 4px of the pre-save box, the reloaded
   sprite pane is within 900 changed px of the pre-save frame, and the selected tile's label ink
   is unchanged (±6px).
5. **Both builds agree.** Cross-build, each sprite's block signatures, variables and costume/sound
   counts match before the save and after the load, the loaded block ink boxes agree within 8px,
   the tile label ink within 6px, and the `Save to your computer` / `Load from your computer` rows
   sit at the same offset (±2px, row centres) inside the drop-down.

## Load path

The File menu row is always located and clicked first, in both builds, and the check asserts the
row exists and sits at the reference's offset. The bytes then go in through the chooser Playwright
catches for that click; when the programmatic click of the menu's own hidden `<input type=file>`
does not surface a chooser in time, they go in through that same element — the reference's
`sb-file-uploader-hoc.jsx:112-131` input appended to `<body>`, or RustWarp's host `#project-file`
that the menu row clicks in `web/host.js` (`loadProjectFile: () => file.click()`). Up to three
attempts re-open the menu, so a missed click cannot leave it closed, and the report records
`menuFileChooser`, `usedLoadHook` and the per-attempt `loadAttempts` path in the artifact. The
menu → chooser wiring by itself is covered by `b9/g2_file_load_sb2_no_mouse_move_and_title`, which
is green on integration.

## Measured result

Dispatch on `test/verify-sb3-roundtrip` (`gh workflow run verify.yml --ref
test/verify-sb3-roundtrip -f only=extras -f extras=vreg`, run
[46543085960](https://github.com/rbstxt/rustwarp/actions/runs/46543085960)): **17/17 passed**,
`vreg_14_sb3_save_load_roundtrip` in 157 s. The first green run was
[46536180928](https://github.com/rbstxt/rustwarp/actions/runs/46536180928) (16/16, 184 s); in that
one both builds' menus surfaced a Playwright `filechooser`, in the final one neither did and both
loaded through the input element the menu row clicks (`loadAttempts` in the report), which is why
the load path retries through that element.

| | RustWarp | Reference TurboWarp |
| --- | --- | --- |
| download | `Project.sb3`, 2538 bytes, `PK` | `Project.sb3`, 2538 bytes, `PK` |
| File menu rows | `New`, `Load from your computer`, `Save to your computer`, `Package project`, `Restore points` | same five |
| save row centre offset | 87px | 87px |
| load row centre offset | 53px | 52.5px |
| menu row clicked, then loaded via | menu file chooser (first green run) / host `#project-file` | menu file chooser (first green run) / body-level `<input type=file>` |
| motion block ink before/after | `(339,121)` 99×36, 2294px / identical | `(339,121)` 99×36, 2275px / identical |
| tile label ink before/after | `(812,620)` 45×10 / identical | `(812,620)` 45×10 / identical |
| saved-vs-reloaded frame | workspace 0px, sprite pane 0px | workspace 527px, sprite pane 0px |

Earlier dispatches on this branch found two real invariants and two harness bugs:

- **Block ids do not survive a save/load.** TurboWarp's `serialization/tw-compress-sb3.js`
  rewrites block and comment ids on save ("We only compress block and comment IDs"), and
  `sb3.js::deserializeInputDesc` re-creates compressed input primitives with fresh `uid()`s, so
  `vreg14_move` comes back as `a`. The check compares opcode, top-level flag, `x`/`y`, input wiring
  (by the child's opcode) and field values instead of ids.
- **The reference prefers `showOpenFilePicker`** over its own `<input type=file>`
  (`sb-file-uploader-hoc.jsx:92-131`), so hiding only `showSaveFilePicker` left no file chooser to
  catch; both pickers are hidden now.
- A `download` promise armed before the RustWarp hover sweep had already expired when the row was
  clicked (the sweep takes seconds); the event is armed immediately before the click.
- Sampling the bar with 2×2 clip screenshots tripped the SwiftShader capture stall and the CDP
  retry path (which reads `clip.w/h`) failed with `Invalid parameters`; the sweep now reads
  egui's canvas cursor instead of pixels.
