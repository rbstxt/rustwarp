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

The reference loads through the menu's file chooser. RustWarp clicks the same menu row first
(the row must exist and sit at the reference's offset) and uses the row's file chooser when it
appears; when the programmatic input click produces no chooser, it loads through the page's own
load hook (`#project-file`), which is the input the menu row clicks in `web/host.js`
(`loadProjectFile: () => file.click()`). The menu → chooser wiring itself is covered by
`b9/g2_file_load_sb2_no_mouse_move_and_title`, which passes on integration. The report records
`menuFileChooser` / `usedLoadHook` per build so the path taken is visible in the artifact.

## Measured result

First green dispatch: see the run linked from the PR. The report artifact
(`verify-extras-vreg` → `vreg.json`) carries the full before/after summaries, the menu rects, the
download size and the rendered ink boxes for both builds.
