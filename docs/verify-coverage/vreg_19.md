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
| `components/direction-picker/dial.jsx:40-96` | drag = pointer angle + the offset recorded at mousedown (90 = right, 0 = up); handle at the current direction |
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

Dispatch [46544613708](https://github.com/rbstxt/rustwarp/actions/runs/46544613708) on head `4801894`
(`only=extras -f extras=vreg`): **17/18 pass** (`vreg_18` merged into integration in the meantime),
`vreg_19` fails with the same two failures reported on `ccac58ea`
([46543101186](https://github.com/rbstxt/rustwarp/actions/runs/46543101186), 16/17) and `9b7da2c`
([46541140982](https://github.com/rbstxt/rustwarp/actions/runs/46541140982), 15/16):

```
rustwarp: dragging the dial from 45 to 135 degrees set direction=128.65981110552212
rustwarp: dragging the dial (1187,344) -> (1187,424) also moved the sprite (y -50 -> -130);
          the dial popover does not block stage pointer input
the dial drag ended at different directions: rustwarp 128.65981110552212 vs reference 135
drag y / shown again / after drag: the sprite ink box (and the x/y fields) differ afterwards,
          because the sprite was dragged one step earlier in RustWarp
```

(The first dispatch, [46536397492](https://github.com/rbstxt/rustwarp/actions/runs/46536397492), was
14/15 and reported the same two bugs — plus its own detector gap: the y and direction fields share
border columns, so keeping one run per column lost the direction pill. In the same run the eye
buttons had to prove 0 stage pixels after hiding, so `!stageInkPx` was wrong there too. Both are
fixed. The two bugs below reproduce identically across four dispatches on four heads, so they are not
a one-off landing of the drag; they are not fixed here.)

Everything before the dial drag matches the reference exactly:

| Measurement | RustWarp | Reference |
| --- | --- | --- |
| field rects (panel 400×101 at 791,463) | x 1025,476 · y 1131,476 · size 968,518 · direction 1115,518 | x 1025.17,476 · y 1131,476 · size 967.5,518 · direction 1115,518 |
| `x`=100, `y`=-50, `size`=150, `direction`=45 → VM | identical after every step | identical |
| sprite ink box `x`=100 / `y`=-50 / `size`=150 / `direction`=45 | (1100,214) 62×118 → (1100,264) → (1085,235) 92×176 → (1039,287) 180×102 | identical |
| field text ink (all four, and the rejected `abc`) | within 1px of the reference | — |
| stage repaint per step | 6526 / 5802 / 4925 / 9226 px | 6526 / 5802 / 4925 / 9226 px |
| Show / Hide | `visible` false→true, 0 → 3263+ stage px, ink box restored | identical |
| stage drag (after the dial bug moved the sprite) | x 100 → 140, y −130 → −160 (both = the pointer delta) | x 100 → 140, y −50 → −80 |

### Bug 1 — the direction dial drags the sprite underneath it

The run's pointer path was `(1187,344) → (1187,424)` (an 80px drag on the dial handle at 45°). The
reference ends with `direction=135` and **`x`/`y` untouched**; RustWarp ends with `y` −50 → −130
(−80 units, exactly the pointer delta), so the sprite was dragged on the stage *through* the open
popover.

Cause: the stage only stops taking pointer input for popups that registered a rect with
`rw_theme::register_foreground_popup` (`crates/rw-app/src/lib.rs:1377-1379` →
`web/host.js:1540-1565`), and the only caller is the menu bar
(`crates/rw-gui/src/menu_bar.rs:1070-1072`). The sprite-info dial popover
(`crates/rw-gui/src/target_pane/sprite_info.rs:946-1106`) is an `egui::Area` on `Order::Foreground`
that never registers its rect, so `setInputBlocked` never learns about it and `web/stage.js` keeps
picking and dragging the sprite at the same coordinates.

### Bug 2 — the dial's grab offset is taken at the drag decision, not at mousedown

`dial.jsx:69-85` records the offset between the sprite direction and the pointer angle at
**mousedown**; the handle sits at the current direction, so pressing it gives offset 0 and the handle
then follows the pointer angle exactly. RustWarp records it in `drag_started`
(`sprite_info.rs:1207-1213`), which egui only raises after `InputOptions::max_click_dist` (6px,
`egui-0.37 src/input_state/mod.rs:114`) of movement. Playwright's first move step is 8px of the 80px
path, i.e. `(1187,352)`, whose pointer angle is 51.34°, so the recorded offset is
`45 − 51.34 = −6.34°` and the drag ends at `135 − 6.34 = 128.66°` — the measured value, exactly. A
real user gets the same small jump at the start of every dial drag.

Both are kept as failures on purpose (the check is not weakened). The dial's *field text* comparison
is skipped only when the two builds round a landed angle to different integers, since a 1° landing
tolerance cannot be compared glyph by glyph; the VM direction itself is compared (±2°) and fails
here.

## Dispatch

`gh workflow run verify.yml --ref test/verify-sprite-info-fields -f only=extras -f extras=vreg`
