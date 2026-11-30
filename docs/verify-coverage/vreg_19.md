# `vreg_19_sprite_info_fields`

`tools/verify/extras/vreg/19_sprite_info_fields.mjs` — the sprite info pane driven through every one
of its controls, in RustWarp and in Reference TurboWarp, in one run.

Coverage gap (m): the pane's number fields had no end-to-end check. `b10_buffered_input_and_small_stage_info`
committed two values once and `b12_extra_4` only tested cursor/IME semantics in the sprite *name*;
nothing tied `postSpriteInfo` to the rendered stage or compared the direction dial and the eye
buttons with the reference.

## Sources

| Upstream | Used for |
| --- | --- |
| `components/sprite-info/sprite-info.jsx:99-190` | x/y in `row-primary`; Show label + eye toggles, size, direction in `row-secondary`; `input[type=number]` |
| `components/sprite-info/sprite-info.jsx:205-235` | `DirectionPicker` wraps the direction number input |
| `components/forms/input.css:5,44-49` | input `height: 2rem`, `small` `width: 3rem`, centred text, border `$ui-black-transparent` |
| `components/sprite-info/sprite-info.css:71-77` | `.larger-input input { width: 4rem }` (size, direction) |
| `components/forms/buffered-input-hoc.jsx:23-48` | submit on Enter, blur and Tab; Enter blurs |
| `components/direction-picker/direction-picker.jsx:96-110` | focusing the input opens the dial popover |
| `components/direction-picker/dial.jsx:52-104` | drag = pointer angle + the offset recorded at mousedown (90 = right, 0 = up); handle at the current direction |
| `containers/sprite-info.jsx:12-25` | eye buttons → `onChangeVisibility` |

## How the controls are located

* Reference TurboWarp is DOM: the panel, the four `input[type=number]`s and the two `<button>`s are
  read with `getBoundingClientRect()`; the fields are classified into x/y (top row) and
  size/direction (bottom row) by row then x, never by index.
* RustWarp is an egui canvas: the reference's panel rect is the search window and the four pills are
  recovered from their two border columns (width 48±3 for x/y, 64±3 for size/direction, ≥3-row
  vertical runs). Each pill side is anti-aliased across ~3 columns that each cover a different arc
  segment of the rounded end, and the y and direction fields share columns at different rows, so
  *every* run is kept and paired by vertical centre; the closest box wins. 34/68-wide eye-button
  borders and the 128-wide name field cannot match.
* Each detected RustWarp rect must land within 3px of the reference's *before* a click is sent, and
  the stage canvas rects must agree within 2px; the eye buttons and the dial are clicked at the
  reference's rects. No screen coordinate is hard-coded.

## What it asserts

1. **Fields commit to the VM** — `x` = `100` and `y` = `-50` typed + Enter, `size` = `150` typed +
   Tab, `direction` = `45` typed + Enter. After every step both builds' editing target must equal the
   whole cumulative state `(x, y, size, direction, visible)` and the reference's `<input>` must read
   the committed value; RustWarp's committed text is compared through the field's ink box (glyph
   width within 3px and centre within 3px of the reference's, i.e. the same string).
2. **The stage repaints at the new position/size** — every step changes ≥300 stage pixels, the sprite
   ink box moves one stage unit per VM unit (`x` +100px, `y` +50px down, ±2px), `size 150` scales the
   ink box 1.5× (±0.08) around an unchanged centre and the ink pixel count by ~2.25×, `direction 45`
   changes the ink box by ≥6px while keeping the pixel count within 15%, and the *same* input moves
   the ink by the same number of pixels in both builds (±2px).
3. **Direction dial** — focusing the direction field must paint a popover (≥300px changed inside the
   dial rect ±20px) with an accent dial face (≥150 accent pixels) in both builds. The drag starts on
   the handle at the current direction (45) and ends on the 135° point of the same radius: both
   builds must land within 2° of 135 and within 2° of each other, the field must show a number, and
   **only the direction may change** — the popover has to swallow the pointer exactly like the
   reference's DOM popover, so `x`, `y` and `size` must be unchanged when the drag ends.
4. **Show / Hide** — the second eye button hides the sprite (`visible === false`), leaves 0 stage ink
   and repaints ≥300px; the first button shows it again at the same ink box (±2px).
5. **Non-numeric `x`** — select-all is *not* used: Chrome clears the selection on the first rejected
   key and the reference then commits `Number('') === 0` (`buffered-input-hoc.jsx:34-38`), an upstream
   quirk that RustWarp's numeric parse deliberately does not copy. Instead the caret is put at the end
   (`End`) and `abc` is typed: a `type=number` input drops the letters, so both builds must keep the
   committed `100` in the VM and show it again in the field.
6. **Stage drag** — the sprite is grabbed at an opaque pixel near its ink centre and dragged
   `(40, 30)` screen px; the VM must move by the pointer delta in stage units (±2) in both builds,
   both builds must end at the same `(x, y)` (±2), the stage must repaint, and the x/y fields must
   show the new VM values (same ink as the reference's rounded fields).

## Measured result — **red: two real RustWarp bugs**

Dispatch [46536397492](https://github.com/rbstxt/rustwarp/actions/runs/46536397492) on head `a73053a`
(`only=extras -f extras=vreg`), 14/15 checks pass; `vreg_19` fails on `d4d6a1e`-era RustWarp. The
green parts match the reference exactly:

| Measurement | RustWarp | Reference |
| --- | --- | --- |
| field rects (panel 400×101 at 791,463) | x 1025,476 · y 1131,476 · size 968,518 · direction 1115,518 | x 1025.17,476 · y 1131,476 · size 967.5,518 · direction 1115,518 |
| `x`=100, `y`=-50, `size`=150, `direction`=45 → VM | identical after every step | identical |
| sprite ink box `x`=100 / `y`=-50 / `size`=150 / `direction`=45 | (1100,214) 62×118 → (1100,264) → (1085,235) 92×176 → (1039,287) 180×102 | identical |
| field text ink (all four + the rejected `abc`) | within 1px of the reference | — |
| Show / Hide | `visible` false→true, 0 → 3263+ stage px, ink box restored | identical |
| stage drag | x 100 → 140, y follows the pointer exactly | x 100 → 140, y −50 → −80 |

### Bug 1 — the direction dial drags the sprite underneath it

The run's pointer path was `(1187,344) → (1187,424)` (a 80px downward drag on the dial handle at
45°). The reference ends with `direction=135` and **`x`/`y` untouched**; RustWarp ends with
`direction=128.66` **and `y` −50 → −130 (−80 units, exactly the pointer delta)**, so the sprite was
dragged on the stage through the open popover. Every later assertion that depends on the sprite's
position then fails with it (`shown again` / `after drag` ink boxes, the drag's y delta, the y field
text).

Cause, in the code: the stage only stops taking pointer input for popups that registered a rect with
`rw_theme::register_foreground_popup` (`crates/rw-app/src/lib.rs:1377-1379` →
`web/host.js:1540-1565`), and the only caller is the menu bar
(`crates/rw-gui/src/menu_bar.rs:1070-1072`). The sprite-info dial popover
(`crates/rw-gui/src/target_pane/sprite_info.rs:946-1106`) is an `egui::Area` on
`Order::Foreground` that never registers its rect, so `setInputBlocked` never learns about it and
`web/stage.js` keeps picking/dragging the sprite at the same coordinates.

### Bug 2 — the dial drag lags the pointer by the click-distance window

`dial.jsx:71-77` records the grab offset at **mousedown** (the handle sits at the current direction,
so pressing it gives offset 0 and the handle then follows the pointer angle exactly). RustWarp
records it in `drag_started` (`sprite_info.rs:1207-1213`), which egui only raises after
`InputOptions::max_click_dist` (6px) of movement — the press is held still for 1s before the move, but
egui renders no frames while the pointer is idle, so the decision lands on the first move event, ~6px
into the stroke. The measured result is the 6.34° gap: RustWarp `128.66`, reference `135`.

Both are kept as failures on purpose (the check is not weakened); the dial's field-text comparison is
skipped only when the two builds round to different integers (a 1° landing tolerance cannot be
compared glyph-by-glyph).

## Dispatch

`gh workflow run verify.yml --ref test/verify-sprite-info-fields -f only=extras -f extras=vreg`
