# `vreg_18_sound_editor_effects`

Drives the sound editor's effect row in RustWarp and Reference TurboWarp in the reference order —
Faster, Slower, Louder, Softer, Reverse, Robot (`reference/scratch-gui/src/components/sound-editor/
sound-editor.jsx:287-345`) — then Undo once and Redo once
(`containers/sound-editor.jsx:249-316`, `lib/audio/audio-effects.js:36-59`), and requires the VM and
the pixels to follow every step.

## What it asserts

1. **Fixture** — the default project ships no sounds, so both builds get the same 0.25 s / 44.1 kHz
   mono 16-bit WAV through the VM (`vm.addSound`, the same shape `vreg_17` seeds) with a decaying
   envelope. A flat tone would mirror onto itself under Reverse, and Robot's ring modulator needs a
   real envelope to move; peak 0.5 stays under the sound editor's 1.2 RMS "too loud" guard
   (`containers/sound-editor.jsx:22,283`), so Louder is never disabled.
2. **Controls located from the reference DOM** — the six `[role="button"]` IconButtons of the
   `.effects` row (title text = label, `icon-button.jsx:14-38`), the `<button title="Undo">` /
   `title="Redo"` pair and the `.waveform-container` rect are read from Reference TurboWarp.
   RustWarp is clicked at the same offsets from the waveform panel **it** painted (located from the
   panel's 1px `$ui-black-transparent` border over the `hsla(300,53%,60%,0.15)` fill,
   `sound-editor.css:62-69`), so no coordinate is hard-coded and a shifted pane cannot move a click
   onto a different control. The painted panel must also match the reference DOM rect within 3px on
   x/y/w/h, which is what makes the shared offsets valid.
3. **VM** — after each click a new sound asset must appear (`updateSoundBuffer`,
   `virtual-machine.js:1118-1150`), the FNV-1a digest of its stored WAV bytes must change, and
   `sounds[0].sampleCount` / `.rate` must follow `lib/audio/audio-effects.js:36-59`:
   Faster multiplies the length by `2^(-4/12)`, Slower by `2^(4/12)` (each within 0.01 of the ratio
   and within 0.003 of the reference's own ratio); Louder / Softer / Reverse / Robot keep the sample
   count exactly; the rate stays 44100; every count agrees with the reference within 1 sample.
4. **Waveform** — the panel's *settled* frame (captured after the automatic preview playback stops,
   so no playhead is in the frame) changes by ≥500px at `>18/255` after Louder, Softer, Reverse,
   Robot, Undo and Redo, and by ≥100px after Faster/Slower. The lower bar for the two pitch changes
   is honest about the display: the waveform normalizes the sound to the panel width
   (`computeChunkedRMS`, 1024-sample chunks), so a uniform time scaling maps the envelope onto
   nearly the same curve and only the chunk-average window moves it — the sample-count ratio
   carries the real assertion, the pixel bar only separates "recomputed and redrawn" from "stale".
5. **Undo / Redo** — Undo restores exactly the pre-Robot sample count *and* the pre-Robot stored
   bytes, Redo exactly the Robot ones, in both builds, and each also repaints the panel by ≥500px.
   The byte digest is what makes this meaningful for Robot, which does not change the length.

## Measured result (pass)

Final dispatch (after merging `origin/integration` with #239's modular layout):
[46540086176](https://github.com/rbstxt/rustwarp/actions/runs/46540086176) —
`gh workflow run verify.yml --ref test/verify-sound-effects -f only=extras -f extras=vreg` —
`Verify Extras (vreg)`, **16/16 passed**, `vreg_18` PASS in 21.8 s. Earlier dispatches of the same
check: [46532187977](https://github.com/rbstxt/rustwarp/actions/runs/46532187977) (check still in
the runner, 15/15), [46534616338](https://github.com/rbstxt/rustwarp/actions/runs/46534616338) and
[46535997297](https://github.com/rbstxt/rustwarp/actions/runs/46535997297) (modular layout, 15/15
and 16/16) — all PASS, with identical measurements.

Both builds locate the same waveform panel at `(168,190)` 597×161 and report the same
`sounds[0]` numbers after every step:

| step | rustwarp count (diff px) | reference count (diff px) |
| --- | --- | --- |
| Faster | 11025 → 8750 (3214) | 11025 → 8750 (3231) |
| Slower | 8750 → 11024 (3190) | 8750 → 11024 (3201) |
| Louder | 11024 → 11024 (8131) | 11024 → 11024 (8188) |
| Softer | 11024 → 11024 (9764) | 11024 → 11024 (9808) |
| Reverse | 11024 → 11024 (25234) | 11024 → 11024 (25279) |
| Robot | 11024 → 11024 (9041) | 11024 → 11024 (9131) |
| Undo | 11024 → 11024, pre-Robot bytes restored (9041) | same (9131) |
| Redo | 11024 → 11024, Robot bytes restored (9041) | same (9131) |

Faster/Slower ratios are `0.79365` / `1.25989` in both builds (the `2^(-4/12)` / `2^(4/12)` pitch
ratio of `lib/audio/audio-effects.js:36`); `rate` stays 44100 throughout.

Two observations worth recording (not failures):

- The stored WAV digests match across the two builds for Faster, Slower, Louder, Softer and
  Reverse, and for the Robot Undo/Redo round-trip within each build; Robot's own output differs
  slightly (`919e4c82` vs `8dbea637`), which is the expected Web Audio ring-modulator/compressor
  difference — the check only requires the digest to *change* and to come back on Undo, never that
  the two builds produce identical samples for Robot.
- Faster/Slower really do repaint ~3.2k pixels of the panel: the chunk-average window is 9.3% of
  the duration before and 11.7% after, which shifts the decay curve by a few px.
