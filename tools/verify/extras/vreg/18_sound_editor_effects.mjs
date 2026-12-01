// vreg_18 — sound editor effects: Faster, Slower, Louder, Softer, Reverse, Robot, then Undo/Redo.
//
// Reference: `components/sound-editor/sound-editor.jsx:287-345` (button order inside `.effects`),
// `containers/sound-editor.jsx:249-316` (apply -> `submitNewSamples` -> `vm.updateSoundBuffer`,
// undo/redo of the sample buffer) and `lib/audio/audio-effects.js:36-59` (Faster/Slower apply the
// 2^(4/12) pitch ratio so the sound changes length by that ratio; Louder/Softer are 1.25x / 0.75x
// gain; Reverse and Robot keep the sample count).
//
// Every step must (1) reach the VM as a new sound asset, (2) change `sounds[0].sampleCount` /
// `rate` the way Reference TurboWarp does, and (3) repaint the waveform panel. Undo then has to
// restore the pre-Robot buffer and Redo the Robot one, in both builds.
//
// Controls are read from the reference DOM (the `[role="button"]` items of `.effects`, the
// `<button title="Undo"/"Redo">` pair and the `.waveform-container` rect) and applied to RustWarp
// as offsets from the waveform panel it actually painted — so nothing is hard-coded and a shifted
// pane cannot move a click onto a different control.

const PITCH_RATIO = Math.pow(2, 4 / 12); // lib/audio/audio-effects.js:36 (A major third)
const SOUND_EFFECT_STEPS = [
    { key: 'faster', label: 'Faster', kind: 'shorter' },
    { key: 'slower', label: 'Slower', kind: 'longer' },
    { key: 'louder', label: 'Louder', kind: 'same' },
    { key: 'softer', label: 'Softer', kind: 'same' },
    { key: 'reverse', label: 'Reverse', kind: 'same' },
    { key: 'robot', label: 'Robot', kind: 'same' },
];
// Changed pixels (per-pixel >18/255) in the 1px-bordered waveform panel (~570x160). A settled
// reverse/robot/gain envelope moves thousands of pixels; a single 1-2px playhead line is only
// ~200, and the settled frames used here have no playhead at all.
const SOUND_WAVE_REPAINT_MIN = 500;
// Faster/Slower are the only steps whose *drawn* change is small: the waveform normalizes the
// sound to the panel width (`computeChunkedRMS`, 1024-sample chunks, x = width * i / (chunks-1)),
// so a uniform 1.26x time scaling maps the envelope onto nearly the same curve — what moves the
// pixels is the chunk-average window (9.3% vs 11.7% of the duration), i.e. a few px of the decay
// curve. The real proof of a faster/slower edit is the VM sample-count ratio asserted below; this
// threshold only separates "the panel was recomputed and redrawn" from "the panel is stale".
const SOUND_WAVE_REDRAW_MIN = 100;
const SOUND_WAVE_TOLERANCE_PX = 3;
// Asset-detail pane of the canonical 1280x720 window (the asset panel is 150px wide, the stage
// header 92px tall) — wide enough to hold the waveform panel and nothing else that paints the
// border colour used to locate it.
const SOUND_DETAIL_PANE = { x: 150, y: 90, w: 640, h: 600 };

// Standalone copy of `helpers.mjs`'s `getPixel` (it is not exported through `sharedLib()`).
function getPixel(png, x, y) {
    const ix = Math.max(0, Math.min(png.width - 1, Math.round(x)));
    const iy = Math.max(0, Math.min(png.height - 1, Math.round(y)));
    const idx = (iy * png.width + ix) * 4;
    return [png.data[idx], png.data[idx + 1], png.data[idx + 2], png.data[idx + 3]];
}

// The default project ships no sounds (`web/default-project/project.json`), so the check seeds the
// same fixture `vreg_17` renames with: 0.25 s of 44.1 kHz mono 16-bit WAV added through the VM,
// exactly like a library import. The amplitude ramps down (`vreg_17` uses a flat 0.3 tone) so the
// effects that only reorder or modulate samples (Reverse, Robot) visibly change the RMS envelope
// the waveform draws (`lib/audio/audio-util.js computeChunkedRMS` ->
// `components/waveform/waveform.jsx`). Peak 0.5 stays well under the sound editor's 1.2 RMS
// "too loud" guard (`containers/sound-editor.jsx:22,283`), so Louder is never disabled.
async function seedFixtureSound(page, isRef, lib) {
    await page.evaluate(async ({ isRef, name }) => {
        const vm = isRef ? window.__vregGetVm() : window.vm;
        while (vm.editingTarget.sprite.sounds.length > 0) vm.deleteSound(0);
        const sampleRate = 44100;
        const n = Math.round(sampleRate * 0.25);
        const bytes = new Uint8Array(44 + n * 2);
        const view = new DataView(bytes.buffer);
        const writeStr = (off, s) => {
            for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i));
        };
        writeStr(0, 'RIFF');
        view.setUint32(4, 36 + n * 2, true);
        writeStr(8, 'WAVE');
        writeStr(12, 'fmt ');
        view.setUint32(16, 16, true);
        view.setUint16(20, 1, true);
        view.setUint16(22, 1, true);
        view.setUint32(24, sampleRate, true);
        view.setUint32(28, sampleRate * 2, true);
        view.setUint16(32, 2, true);
        view.setUint16(34, 16, true);
        writeStr(36, 'data');
        view.setUint32(40, n * 2, true);
        for (let i = 0; i < n; i++) {
            const amp = 0.02 + 0.48 * (1 - i / n);
            const sample = amp * Math.sin((2 * Math.PI * 440 * i) / sampleRate);
            view.setInt16(44 + i * 2, Math.round(sample * 32767), true);
        }
        const storage = vm.runtime.storage;
        const asset = storage.createAsset(
            storage.AssetType.Sound, storage.DataFormat.WAV, bytes, null, true
        );
        await vm.addSound({
            name,
            format: '',
            dataFormat: 'wav',
            rate: sampleRate,
            sampleCount: n,
            assetId: asset.assetId,
            md5: `${asset.assetId}.wav`,
            asset,
        }, vm.editingTarget.id);
        vm.emitTargetsUpdate();
    }, { isRef, name: lib.FIXTURE_SOUND });
    await page.waitForFunction(
        () => (window.vm?.editingTarget?.sprite?.sounds?.length ?? 0) === 1 ||
            ((window.__vregGetVm?.()?.editingTarget?.sprite?.sounds?.length ?? 0) === 1),
        null,
        { timeout: 15000 }
    );
    await lib.waitForFrames(page, 4);
    await page.waitForTimeout(200);
}

// `sound-editor.css:62-69`: the waveform panel is the only rectangle in the detail pane with a 1px
// `$ui-black-transparent` border over the `hsla(300, 53%, 60%, 0.15)` fill; over the light theme's
// white the border blends to rgb(210,197,210). The waveform itself is a filled
// `hsl(300, 54%, 72%)` area (`components/waveform/waveform.css:5`).
function isWaveformBorder(r, g, b) {
    return Math.abs(r - 210) <= 6 && Math.abs(g - 197) <= 6 && Math.abs(b - 210) <= 6 &&
        Math.abs(r - b) <= 4;
}

function isWaveformFill(r, g, b) {
    return r > 185 && g < 190 && b > 185 && r - g > 40 && b - g > 40;
}

function locateWaveformPanel(png, searchRect = SOUND_DETAIL_PANE) {
    const x0 = Math.max(0, Math.floor(searchRect.x));
    const y0 = Math.max(0, Math.floor(searchRect.y));
    const x1 = Math.min(png.width, Math.ceil(searchRect.x + searchRect.w));
    const y1 = Math.min(png.height, Math.ceil(searchRect.y + searchRect.h));
    const rows = [];
    for (let y = y0; y < y1; y++) {
        let count = 0;
        for (let x = x0; x < x1; x++) {
            const [r, g, b] = getPixel(png, x, y);
            if (isWaveformBorder(r, g, b)) count++;
        }
        if (count > 50) rows.push(y);
    }
    const cols = [];
    for (let x = x0; x < x1; x++) {
        let count = 0;
        for (let y = y0; y < y1; y++) {
            const [r, g, b] = getPixel(png, x, y);
            if (isWaveformBorder(r, g, b)) count++;
        }
        if (count > 50) cols.push(x);
    }
    if (rows.length < 2 || cols.length < 2) return null;
    return {
        x: cols[0],
        y: rows[0],
        w: cols[cols.length - 1] - cols[0] + 1,
        h: rows[rows.length - 1] - rows[0] + 1,
    };
}

// Wait until RustWarp has painted the waveform panel *and* its waveform fill, i.e. the editor has
// loaded the fixture samples (the border appears before the samples arrive).
async function waitForWaveformPanel(page, lib) {
    for (let attempt = 0; attempt < 50; attempt++) {
        const png = await lib.capturePngSafe(page, {});
        const rect = locateWaveformPanel(png);
        if (rect && rect.w > 400 && rect.h > 120 && rect.h < 240) {
            let fill = 0;
            for (let y = rect.y + 2; y < rect.y + rect.h - 2; y++) {
                for (let x = rect.x + 2; x < rect.x + rect.w - 2; x++) {
                    const [r, g, b] = getPixel(png, x, y);
                    if (isWaveformFill(r, g, b)) fill++;
                }
            }
            if (fill > 1000) return rect;
        }
        await page.waitForTimeout(150);
    }
    return null;
}

// Both editors play the sound after every effect (`containers/sound-editor.jsx:264-268`;
// `rw-sound` `apply_effect` -> `play`), so the playhead sweeps the panel for up to the sound's
// duration. Capture until two consecutive frames of the panel are identical: that is the edited,
// stopped state (the playhead is only painted while playing). `mustDifferFrom` waits out a slow
// waveform image swap as well, so a stale pre-edit frame can never be mistaken for the result.
async function captureSettledWave(page, rect, lib, mustDifferFrom = null) {
    let previous = null;
    for (let attempt = 0; attempt < 60; attempt++) {
        const png = await lib.capturePngSafe(page, {});
        if (previous && lib.diffRegion(previous, png, rect, 18).changed === 0 &&
            (!mustDifferFrom || lib.diffRegion(mustDifferFrom, png, rect, 18).changed > 0)) {
            return png;
        }
        previous = png;
        await page.waitForTimeout(120);
    }
    return previous;
}

function readFirstSound(page, isRef) {
    return page.evaluate(isRef => {
        const vm = isRef ? window.__vregGetVm() : window.vm;
        const sound = vm?.editingTarget?.sprite?.sounds?.[0];
        if (!sound) return null;
        // `updateSoundBuffer` (`virtual-machine.js:1133-1146`) stores the encoded WAV as a new
        // asset, so an FNV-1a digest of `asset.data` proves which buffer the VM really holds — the
        // only way to tell a restored buffer from an unchanged one for effects that keep the
        // sample count.
        const data = sound.asset?.data;
        let digest = null;
        if (data && typeof data.length === 'number') {
            let hash = 2166136261;
            for (let i = 0; i < data.length; i++) {
                hash ^= data[i];
                hash = Math.imul(hash, 16777619) >>> 0;
            }
            digest = `${data.length}:${hash.toString(16)}`;
        }
        return {
            name: sound.name,
            sampleCount: sound.sampleCount,
            rate: sound.rate,
            assetId: sound.assetId,
            digest,
        };
    }, isRef);
}

// `updateSoundBuffer` stores a fresh asset, so a new `assetId` is the "the edit reached the VM"
// signal for every effect — including the four that keep the length.
async function waitForSoundAsset(page, isRef, previousAssetId, timeout = 12000) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
        const sound = await readFirstSound(page, isRef);
        if (sound && sound.assetId && sound.assetId !== previousAssetId) return sound;
        await page.waitForTimeout(100);
    }
    return null;
}

// Control rects of the reference sound editor. Effect buttons are the `role="button"` IconButtons
// of the `.effects` row whose title text is the localized label (`icon-button.jsx:14-38`);
// Undo/Redo are the two real `<button title=...>` of the button group.
async function readSoundEditorControls(page) {
    return page.evaluate(() => {
        const rectOf = el => {
            const r = el.getBoundingClientRect();
            return { x: r.x, y: r.y, w: r.width, h: r.height };
        };
        const out = { effects: {}, undo: null, redo: null, wave: null };
        const effects = document.querySelector('[class*="sound-editor_effects"]');
        if (effects) {
            for (const el of effects.querySelectorAll('[role="button"]')) {
                const label = (el.textContent || '').trim();
                if (label) out.effects[label] = rectOf(el);
            }
        }
        for (const title of ['Undo', 'Redo']) {
            const el = [...document.querySelectorAll('button[title]')].find(b => b.title === title);
            if (el) out[title.toLowerCase()] = rectOf(el);
        }
        const wave = document.querySelector('[class*="sound-editor_waveform-container"]');
        if (wave) out.wave = rectOf(wave);
        return out;
    });
}

// Reference control rect -> click point in the build being driven. The control's offset from the
// reference waveform panel is applied to the panel this build painted, so the point follows the
// build's own layout (and the painted panel is asserted to match the reference one separately).
function relativeControlPoint(rect, referenceWave, wave) {
    if (!rect || !referenceWave || !wave) return null;
    return {
        x: Math.round(wave.x + (rect.x - referenceWave.x) + rect.w / 2),
        y: Math.round(wave.y + (rect.y - referenceWave.y) + rect.h / 2),
    };
}

async function soundEffectsScenario(browser, url, isRef, reference, lib) {
    const tag = isRef ? 'ref' : 'rw';
    const { context, page, diag } = await lib.openHost(browser, url, { isRef });
    const state = { pageErrors: diag.pageErrors, steps: [] };
    try {
        const tabs = isRef ? await lib.readTabRects(page) : reference?.tabs;
        if (!tabs?.Sounds) return { ...state, missingTab: true };
        state.tabs = tabs;

        await seedFixtureSound(page, isRef, lib);

        await lib.clickRect(page, tabs.Sounds);
        await page.mouse.move(900, 300);
        await lib.waitForFrames(page, 8);
        await page.waitForTimeout(400);

        state.controls = isRef ? await readSoundEditorControls(page) : (reference?.controls ?? null);
        if (!state.controls) return { ...state, missingControls: true };

        if (isRef) {
            state.wave = state.controls.wave;
        } else {
            state.wave = await waitForWaveformPanel(page, lib);
        }
        if (!state.wave) return { ...state, missingWaveform: true };
        state.wave = {
            x: Math.round(state.wave.x),
            y: Math.round(state.wave.y),
            w: Math.round(state.wave.w),
            h: Math.round(state.wave.h),
        };

        const referenceWave = state.controls.wave;
        const clickable = label =>
            relativeControlPoint(state.controls.effects?.[label], referenceWave, state.wave);

        let previous = await captureSettledWave(page, state.wave, lib);
        state.baseline = await readFirstSound(page, isRef);
        if (!state.baseline) return { ...state, missingSound: true };

        for (const step of SOUND_EFFECT_STEPS) {
            const point = clickable(step.label);
            const before = await readFirstSound(page, isRef);
            if (!point) {
                state.steps.push({ key: step.key, label: step.label, kind: step.kind, missingControl: true, before, after: before });
                continue;
            }
            await page.mouse.click(point.x, point.y);
            await page.mouse.move(900, 300);
            const settled = await waitForSoundAsset(page, isRef, before?.assetId);
            const png = await captureSettledWave(page, state.wave, lib, previous);
            const after = await readFirstSound(page, isRef);
            state.steps.push({
                key: step.key,
                label: step.label,
                kind: step.kind,
                point,
                applied: Boolean(settled),
                before,
                after,
                diff: lib.diffRegion(previous, png, state.wave, 18).changed,
            });
            previous = png;
        }

        for (const [key, label, control] of [
            ['undo', 'Undo', state.controls.undo],
            ['redo', 'Redo', state.controls.redo],
        ]) {
            const point = relativeControlPoint(control, referenceWave, state.wave);
            const before = await readFirstSound(page, isRef);
            if (!point) {
                state.steps.push({ key, label, missingControl: true, before, after: before });
                continue;
            }
            await page.mouse.click(point.x, point.y);
            await page.mouse.move(900, 300);
            const settled = await waitForSoundAsset(page, isRef, before?.assetId);
            const png = await captureSettledWave(page, state.wave, lib, previous);
            const after = await readFirstSound(page, isRef);
            state.steps.push({
                key,
                label,
                point,
                applied: Boolean(settled),
                before,
                after,
                diff: lib.diffRegion(previous, png, state.wave, 18).changed,
            });
            previous = png;
        }

        await lib.capturePngSafe(page, { savePath: lib.shot(`${tag}_sound_effects_after`) });
        return state;
    } finally {
        await context.close();
    }
}

async function checkSoundEditorEffects(browser, rwUrl, refUrl, lib) {
    const id = 'vreg_18_sound_editor_effects';
    const title =
        'Faster / Slower / Louder / Softer / Reverse / Robot change the VM sound buffer (sample count at the reference pitch ratio) and repaint the waveform, and Undo/Redo restore the previous / next buffer, in both editors';
    const failures = [];
    const ref = await soundEffectsScenario(browser, refUrl, true, null, lib);
    const rw = await soundEffectsScenario(browser, rwUrl, false, { tabs: ref.tabs, controls: ref.controls }, lib);

    for (const step of SOUND_EFFECT_STEPS) {
        const rect = ref.controls?.effects?.[step.label];
        if (!rect || !(rect.w > 20) || !(rect.h > 20)) {
            failures.push(`reference: the sound editor has no ${step.label} effect button`);
        }
    }
    if (!ref.controls?.undo || !ref.controls?.redo) {
        failures.push('reference: the sound editor has no Undo/Redo buttons');
    }

    const expectedSteps = SOUND_EFFECT_STEPS.length + 2;

    for (const [name, side] of [['rustwarp', rw], ['reference', ref]]) {
        if (side.missingTab) failures.push(`${name}: could not read the Code/Costumes/Sounds tab rects`);
        if (side.missingControls) failures.push(`${name}: could not read the sound editor control rects`);
        if (side.missingWaveform) failures.push(`${name}: could not locate the waveform panel`);
        if (side.missingSound) failures.push(`${name}: the fixture sound never reached the sound editor`);
        const steps = side.steps ?? [];
        if (steps.length !== expectedSteps) {
            failures.push(`${name}: ${steps.length} of ${expectedSteps} steps were driven`);
        }

        steps.slice(0, SOUND_EFFECT_STEPS.length).forEach((step, index) => {
            const def = SOUND_EFFECT_STEPS[index];
            if (!step) {
                failures.push(`${name}: the ${def.label} step never ran`);
                return;
            }
            if (step.missingControl) {
                failures.push(`${name}: no ${def.label} button to click`);
                return;
            }
            if (!step.applied) {
                failures.push(`${name}: clicking ${def.label} never produced a new VM sound asset`);
            }
            if (!step.before || !step.after) {
                failures.push(`${name}: could not read sounds[0] around ${def.label}`);
                return;
            }
            if (!step.before.digest || !step.after.digest) {
                failures.push(`${name}: could not read sounds[0].asset.data around ${def.label}`);
            } else if (step.after.digest === step.before.digest) {
                failures.push(`${name}: ${def.label} left the stored sound bytes unchanged (${step.after.digest})`);
            }
            if (step.after.rate !== step.before.rate) {
                failures.push(`${name}: ${def.label} changed the sound's sample rate ${step.before.rate} -> ${step.after.rate}`);
            }
            if (def.kind === 'same' && step.after.sampleCount !== step.before.sampleCount) {
                failures.push(`${name}: ${def.label} changed the sample count ${step.before.sampleCount} -> ${step.after.sampleCount}, expected it unchanged`);
            }
            if (def.kind === 'shorter' && !(step.after.sampleCount < step.before.sampleCount)) {
                failures.push(`${name}: ${def.label} did not shorten the sound (${step.before.sampleCount} -> ${step.after.sampleCount})`);
            }
            if (def.kind === 'longer' && !(step.after.sampleCount > step.before.sampleCount)) {
                failures.push(`${name}: ${def.label} did not lengthen the sound (${step.before.sampleCount} -> ${step.after.sampleCount})`);
            }
            const repaintMin = def.kind === 'same' ? SOUND_WAVE_REPAINT_MIN : SOUND_WAVE_REDRAW_MIN;
            if (!(step.diff >= repaintMin)) {
                failures.push(`${name}: the waveform repainted only ${step.diff}px after ${def.label} (< ${repaintMin})`);
            }
        });

        const robot = steps[SOUND_EFFECT_STEPS.length - 1];
        const undo = steps[SOUND_EFFECT_STEPS.length];
        const redo = steps[SOUND_EFFECT_STEPS.length + 1];
        if (undo) {
            if (undo.missingControl) {
                failures.push(`${name}: no Undo button to click`);
            } else {
                if (!undo.applied) failures.push(`${name}: Undo did not produce a new VM sound asset`);
                if (robot?.before && undo.after && undo.after.sampleCount !== robot.before.sampleCount) {
                    failures.push(`${name}: Undo restored ${undo.after.sampleCount} samples, expected the pre-Robot ${robot.before.sampleCount}`);
                }
                if (robot?.before?.digest && undo.after?.digest && undo.after.digest !== robot.before.digest) {
                    failures.push(`${name}: Undo stored bytes ${undo.after.digest}, expected the pre-Robot buffer ${robot.before.digest}`);
                }
                if (!(undo.diff >= SOUND_WAVE_REPAINT_MIN)) {
                    failures.push(`${name}: the waveform repainted only ${undo.diff}px after Undo (< ${SOUND_WAVE_REPAINT_MIN})`);
                }
            }
        }
        if (redo) {
            if (redo.missingControl) {
                failures.push(`${name}: no Redo button to click`);
            } else {
                if (!redo.applied) failures.push(`${name}: Redo did not produce a new VM sound asset`);
                if (robot?.after && redo.after && redo.after.sampleCount !== robot.after.sampleCount) {
                    failures.push(`${name}: Redo restored ${redo.after.sampleCount} samples, expected the Robot ${robot.after.sampleCount}`);
                }
                if (robot?.after?.digest && redo.after?.digest && redo.after.digest !== robot.after.digest) {
                    failures.push(`${name}: Redo stored bytes ${redo.after.digest}, expected the Robot buffer ${robot.after.digest}`);
                }
                if (!(redo.diff >= SOUND_WAVE_REPAINT_MIN)) {
                    failures.push(`${name}: the waveform repainted only ${redo.diff}px after Redo (< ${SOUND_WAVE_REPAINT_MIN})`);
                }
            }
        }

        if (side.pageErrors.length) failures.push(...side.pageErrors.map(e => `${name} pageError: ${e}`));
    }

    // Same step, same VM sound in both builds (`sounds[0].sampleCount` / `rate`).
    for (let index = 0; index < expectedSteps; index++) {
        const a = rw.steps?.[index];
        const b = ref.steps?.[index];
        if (!a?.after || !b?.after) continue;
        if (Math.abs(a.after.sampleCount - b.after.sampleCount) > 1) {
            failures.push(
                `${a.label}: sample count differs, rustwarp ${a.after.sampleCount} vs reference ${b.after.sampleCount}`
            );
        }
        if (a.after.rate !== b.after.rate) {
            failures.push(`${a.label}: sample rate differs, rustwarp ${a.after.rate} vs reference ${b.after.rate}`);
        }
    }

    // Faster / Slower must change the length by lib/audio/audio-effects.js:36's pitch ratio, and by
    // the same ratio in both builds.
    [0, 1].forEach(index => {
        const a = rw.steps?.[index];
        const b = ref.steps?.[index];
        if (!a?.before || !a?.after || !b?.before || !b?.after) return;
        const ratioRw = a.after.sampleCount / a.before.sampleCount;
        const ratioRef = b.after.sampleCount / b.before.sampleCount;
        const expected = index === 0 ? 1 / PITCH_RATIO : PITCH_RATIO;
        if (Math.abs(ratioRw - ratioRef) > 0.003) {
            failures.push(
                `${a.label}: length ratio differs, rustwarp ${ratioRw.toFixed(5)} vs reference ${ratioRef.toFixed(5)}`
            );
        }
        if (Math.abs(ratioRw - expected) > 0.01) {
            failures.push(
                `${a.label}: length ratio ${ratioRw.toFixed(5)} is not the ${expected.toFixed(5)} pitch ratio of lib/audio/audio-effects.js:36`
            );
        }
    });

    // The panel the clicks are anchored to has to be the same rectangle in both builds.
    if (rw.wave && ref.wave) {
        for (const key of ['x', 'y', 'w', 'h']) {
            if (Math.abs(rw.wave[key] - ref.wave[key]) > SOUND_WAVE_TOLERANCE_PX) {
                failures.push(
                    `waveform panel ${key} differs: rustwarp ${rw.wave[key]} vs reference ${ref.wave[key]}`
                );
            }
        }
    }

    return lib.checkResult(id, title, failures.length === 0, { rustwarp: rw, reference: ref }, failures.join('; ') || null);
}

export default {
    id: 'vreg_18_sound_editor_effects',
    needsRef: true,
    async run({ browser, rwUrl, refUrl, lib }) {
        return checkSoundEditorEffects(browser, rwUrl, refUrl, lib);
    },
};
