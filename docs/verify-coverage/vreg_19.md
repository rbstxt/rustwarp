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
| `components/forms/input.css:5,44-49` | input `height: 2rem`, `small` `width: 3rem`, centred text, the border is `$ui-black-transparent` |
| `components/sprite-info/sprite-info.css:71-77` | `.larger-input input { width: 4rem }` (size, direction) |
| `components/forms/buffered-input-hoc.jsx:23-48` | submit on Enter, blur and Tab; Enter blurs |
| `components/direction-picker/direction-picker.jsx:96-110` | focusing the input opens the dial popover |
| `components/direction-picker/dial.jsx:52-104` | drag = pointer angle + the offset recorded at mousedown (90 = right, 0 = up), handle at the current direction |
| `containers/sprite-info.jsx:12-25` | eye buttons → `onChangeVisibility` |

## How the controls are located

* Reference TurboWarp is DOM: the panel, the four `input[type=number]`s and the two `<button>`s are
  read with `getBoundingClientRect()`; the fields are classified into x/y (top row) and
  size/direction (bottom row) by row then x, never by index.
* RustWarp is an egui canvas: the panel rect from the reference is used as a search window and the
  four pills are recovered from their two vertical border columns (width 48±3 for x/y, 64±3 for
  size/direction, ≥3-row vertical run — the fully rounded ends are only vertical around the middle,
  `components/forms/input.css:4-17`). The 34px eye buttons (34/68 wide) cannot match, and the name
  field is 128 wide, so the pairing is unambiguous.
* Each detected RustWarp rect must land within 3px of the reference rect *before* a click is sent,
  and the stage canvas rects must agree within 2px; the eye buttons and the dial popover are clicked
  at the reference's rects. No screen coordinate is hard-coded.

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
   dial rect ±20px) with an accent dial face (≥150 accent pixels), in both builds. The drag starts on
   the handle at the current direction and ends on the 135° point of the same radius; both builds
   must report `direction` 135 ±2 and agree within 1°, and the direction field must show `135`.
   The press is held still for 1 s before moving so egui's click window (`InputOptions::
   max_click_duration`) elapses at the handle — where the reference records its grab offset — instead
   of a few pixels into the stroke.
4. **Show / Hide** — the second eye button hides the sprite (`visible === false`), leaves ≤20
   non-white stage pixels and repaints ≥300; the first button shows it again at the same ink box (±2px).
5. **Non-numeric `x`** — after select-all + typing `abc` + Enter, the VM `x` must be unchanged in both
   builds (a `type=number` input never accepts the letters, and RustWarp's `parse::<f64>` rejects the
   buffer), the x field must show a number again and the reference's `<input>` must still read `100`.
6. **Stage drag** — the sprite is grabbed at an opaque pixel near its ink centre and dragged
   `(40, 30)` screen px; the VM must move by the pointer delta in stage units (±2) in both builds,
   both builds must end at the same `(x, y)` (±2), the stage must repaint, and the x/y fields must
   show the new VM values (same ink as the reference's rounded fields).

## Measured result

_To be filled in from the dispatch run._

## Dispatch

`gh workflow run verify.yml --ref test/verify-sprite-info-fields -f only=extras -f extras=vreg`
