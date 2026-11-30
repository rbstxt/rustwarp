// vreg_19 — the sprite info pane: x / y / size / direction fields, the direction dial, the
// Show/Hide eye buttons, a rejected non-numeric x and a stage drag feeding the x/y fields.
//
// Sources:
//   components/sprite-info/sprite-info.jsx:99-190   x/y in `row-primary`; Show + size/direction
//                                                   in `row-secondary`; the eye toggles
//   components/sprite-info/sprite-info.jsx:205-235  DirectionPicker wraps the direction input
//   components/forms/input.css:5,44-49              input 2rem tall, `small` 3rem wide, centred
//   components/sprite-info/sprite-info.css:71-77    `.larger-input input { width: 4rem }`
//   components/forms/buffered-input-hoc.jsx:23-48   submit on Enter / blur / Tab; a number input
//                                                   rejects non-numeric characters
//   components/direction-picker/direction-picker.jsx:96-110  focusing the input opens the dial
//   components/direction-picker/dial.jsx:52-104     drag: pointer angle + the grab offset recorded
//                                                   at mousedown (90 = right, 0 = up)
//   containers/sprite-info.jsx:12-25                eye buttons -> onChangeVisibility
//
// Reference TurboWarp lays the four fields out in the DOM and exposes their real rects; RustWarp
// paints them on the egui canvas, so its rects are recovered from the rendered pill borders inside
// the sprite-info panel and must agree with the reference's within 3px before anything is clicked.
// No control coordinate is hard-coded.

const modKey = process.platform === 'darwin' ? 'Meta' : 'Control';

const SPRITE_INFO_FIELD_HEIGHT = 32; // components/forms/input.css:5 `height: 2rem`
const SPRITE_INFO_INPUT_WIDTH = { small: 48, large: 64 }; // input.css:44 `3rem`; sprite-info.css:75 `4rem`
const SPRITE_X = 100;
const SPRITE_Y = -50;
const SPRITE_SIZE = 150;
const SPRITE_DIRECTION = 45;
const SPRITE_DIAL_DIRECTION = 135;
const STAGE_DRAG = { dx: 40, dy: 30 }; // screen px, converted to stage units from the canvas width

// `$ui-black-transparent` (15% black over the white panel, lib/themes/gui/light.js:19,64) is
// rgb(217,217,217); the rounded ends anti-alias up to ~236 (same test as vreg_17).
function spriteInfoBorderRuns(png, rect, lib) {
    const runs = [];
    const x0 = Math.max(0, Math.floor(rect.x));
    const x1 = Math.min(png.width, Math.ceil(rect.x + rect.w));
    const y0 = Math.max(0, Math.floor(rect.y));
    const y1 = Math.min(png.height, Math.ceil(rect.y + rect.h));
    for (let x = x0; x < x1; x++) {
        let start = null;
        for (let y = y0; y <= y1; y++) {
            const idx = (y * png.width + x) * 4;
            const on = y < y1 && lib.isFieldBorderPixel(png.data[idx], png.data[idx + 1], png.data[idx + 2]);
            if (on) {
                if (start === null) start = y;
            } else if (start !== null) {
                if (y - start >= 3) runs.push({ x, y0: start, y1: y - 1 });
                start = null;
            }
        }
    }
    return runs;
}

// Pair the pill's two border columns. Each pill side is anti-aliased across ~3 columns, each
// covering a different arc segment of the 16px-radius end (`.input-form` `border-radius: 2rem`,
// components/forms/input.css:4-17), and two pills stacked in the same column (the y field above
// the direction field) share border columns at different rows — so every run is kept and pairs
// are matched by their vertical centres, not by "the longest run per column".
function spriteInfoFieldBoxes(png, rect, lib) {
    const byX = new Map();
    for (const run of spriteInfoBorderRuns(png, rect, lib)) {
        if (!byX.has(run.x)) byX.set(run.x, []);
        byX.get(run.x).push(run);
    }
    const columns = [...byX.entries()].sort((a, b) => a[0] - b[0]);
    const boxes = new Map();
    for (let i = 0; i < columns.length; i++) {
        for (let j = i + 1; j < columns.length; j++) {
            const [leftX, leftRuns] = columns[i];
            const [rightX, rightRuns] = columns[j];
            const w = rightX - leftX + 1;
            if (Math.abs(w - SPRITE_INFO_INPUT_WIDTH.small) > 3 && Math.abs(w - SPRITE_INFO_INPUT_WIDTH.large) > 3) {
                continue;
            }
            for (const left of leftRuns) {
                for (const right of rightRuns) {
                    const lc = (left.y0 + left.y1) / 2;
                    const rc = (right.y0 + right.y1) / 2;
                    // The two sides of one pill meet at the same vertical centre.
                    if (Math.abs(lc - rc) > 6) continue;
                    const y = Math.round((lc + rc) / 2 - SPRITE_INFO_FIELD_HEIGHT / 2);
                    const key = `${leftX}:${y}:${w}`;
                    if (!boxes.has(key)) boxes.set(key, { x: leftX, y, w, h: SPRITE_INFO_FIELD_HEIGHT });
                }
            }
        }
    }
    return [...boxes.values()];
}

function matchSpriteInfoFields(png, refLayout, lib) {
    const search = {
        x: refLayout.panel.x - 2,
        y: refLayout.panel.y - 2,
        w: refLayout.panel.w + 4,
        h: refLayout.panel.h + 4,
    };
    const boxes = spriteInfoFieldBoxes(png, search, lib);
    const found = {};
    for (const key of ['x', 'y', 'size', 'direction']) {
        const want = refLayout[key];
        if (!want) continue;
        // The rounded ends yield several near-identical boxes per pill; take the closest match.
        let best = null;
        for (const box of boxes) {
            if (Math.abs(box.x - want.x) > 3 || Math.abs(box.y - want.y) > 3 || Math.abs(box.w - want.w) > 2) continue;
            const score =
                Math.abs(box.x - want.x) + Math.abs(box.y - want.y) + 2 * Math.abs(box.w - want.w) + Math.abs(box.h - want.h);
            if (!best || score < best.score) best = { box, score };
        }
        found[key] = best?.box;
    }
    return { found, boxes };
}

// The four `input[type=number]`s of `components/sprite-info/sprite-info.jsx:110-235` in DOM order
// (x, y, size, direction) with their real rects and `index` for value read-back.
async function readSpriteInfoLayout(page) {
    return page.evaluate(() => {
        const root = document.querySelector('[class*="sprite-info_sprite-info"]');
        if (!root) return null;
        const rectOf = el => {
            const r = el.getBoundingClientRect();
            return { x: r.x, y: r.y, w: r.width, h: r.height };
        };
        const numbers = [...root.querySelectorAll('input')]
            .filter(el => el.getAttribute('type') === 'number')
            .map((el, index) => ({ index, ...rectOf(el) }));
        const panel = rectOf(root);
        if (numbers.length !== 4) {
            return { panel, error: `sprite info has ${numbers.length} number inputs, expected 4` };
        }
        const byRow = [...numbers].sort((a, b) => a.y - b.y || a.x - b.x);
        const top = byRow.slice(0, 2).sort((a, b) => a.x - b.x);
        const bottom = byRow.slice(2).sort((a, b) => a.x - b.x);
        const keep = el => ({ x: el.x, y: el.y, w: el.w, h: el.h, index: el.index });
        const buttons = [...root.querySelectorAll('button')]
            .map(el => ({ title: el.getAttribute('title') || '', ...rectOf(el) }))
            .sort((a, b) => a.x - b.x);
        return {
            panel,
            x: keep(top[0]),
            y: keep(top[1]),
            size: keep(bottom[0]),
            direction: keep(bottom[1]),
            buttons,
        };
    });
}

function readSpriteInfoNumberValues(page) {
    return page.evaluate(() => {
        const root = document.querySelector('[class*="sprite-info_sprite-info"]');
        if (!root) return null;
        return [...root.querySelectorAll('input[type="number"]')].map(el => el.value);
    });
}

function readStageCanvasRect(page, isRef) {
    return page.evaluate(ref => {
        const el = ref
            ? document.querySelector('[class*="stage_stage_"] canvas')
            : document.getElementById('stage-canvas');
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { x: r.x, y: r.y, w: r.width, h: r.height };
    }, isRef);
}

const isStageInkPixel = (r, g, b) => !(r > 244 && g > 244 && b > 244);

// Scan the stage canvas, two pixels inside its edge: the egui canvas above it draws the stage
// border/shadow around (not over) the stage, and that must not be mistaken for sprite ink.
function stageInk(png, rect, lib) {
    const scan = lib.scanRegion(png, { x: rect.x + 2, y: rect.y + 2, w: rect.w - 4, h: rect.h - 4 }, isStageInkPixel);
    return { px: scan.matches, bbox: scan.bbox };
}

// `$text-primary` #575E75 (lib/themes/gui/light.js:64,68) in the input's `0.625rem` bold face
// (components/forms/input.css:9-16); the pill border (217) stays out of the ink test.
function spriteInfoFieldInk(png, field, lib) {
    const scan = lib.scanRegion(
        png,
        { x: field.x + 5, y: field.y + 3, w: field.w - 10, h: field.h - 6 },
        (r, g, b) => {
            const max = Math.max(r, g, b);
            return max <= 200 && max - Math.min(r, g, b) <= 70;
        }
    );
    return scan.bbox ? { ...scan.bbox, px: scan.matches } : null;
}

function countButtonInk(png, button, lib) {
    return lib.scanRegion(
        png,
        { x: button.x + 3, y: button.y + 3, w: button.w - 6, h: button.h - 6 },
        (r, g, b) => !(r > 240 && g > 240 && b > 240)
    ).matches;
}

// The bounding-box centre can fall on a transparent gap of the costume (the cat silhouette is not
// a rectangle), so grab the nearest pixel that is part of a 2x2 ink run.
function inkPointNear(png, rect, target) {
    const isInk = (x, y) => {
        if (x < rect.x || y < rect.y || x >= rect.x + rect.w || y >= rect.y + rect.h) return false;
        const idx = (Math.round(y) * png.width + Math.round(x)) * 4;
        return isStageInkPixel(png.data[idx], png.data[idx + 1], png.data[idx + 2]);
    };
    let best = null;
    for (let dy = -24; dy <= 24; dy++) {
        for (let dx = -24; dx <= 24; dx++) {
            const x = Math.round(target.x + dx);
            const y = Math.round(target.y + dy);
            if (!isInk(x, y) || !isInk(x + 1, y) || !isInk(x, y + 1)) continue;
            const d = dx * dx + dy * dy;
            if (!best || d < best.d) best = { x, y, d };
        }
    }
    return best ? { x: best.x, y: best.y } : null;
}

const relInkCenter = (ink, field) => (ink ? ink.x + ink.w / 2 - field.x : null);

async function spriteInfoScenario(browser, url, isRef, refLayout, lib) {
    const prefix = isRef ? 'ref' : 'rw';
    const { context, page, diag } = await lib.openHost(browser, url, { isRef });
    const state = { isRef, pageErrors: diag.pageErrors, steps: {} };
    try {
        const readVm = () =>
            page.evaluate(ref => {
                const vm = ref ? window.__vregGetVm() : window.vm;
                const t = vm?.editingTarget;
                return t
                    ? {
                          name: t.getName?.(),
                          x: t.x,
                          y: t.y,
                          size: t.size,
                          direction: t.direction,
                          visible: t.visible,
                      }
                    : null;
            }, isRef);
        const waitVm = async (key, expected, tol = 0.6) => {
            try {
                await page.waitForFunction(
                    ({ isRef, key, expected, tol }) => {
                        const vm = isRef ? window.__vregGetVm() : window.vm;
                        const target = vm?.editingTarget;
                        if (!target) return false;
                        const value = target[key];
                        if (typeof expected === 'boolean') return value === expected;
                        return typeof value === 'number' && Math.abs(value - expected) <= tol;
                    },
                    { isRef, key, expected, tol },
                    { timeout: 8000 }
                );
                return true;
            } catch {
                return false;
            }
        };
        const capture = name => lib.capturePngSafe(page, { savePath: lib.shot(`${prefix}_spriteinfo_${name}`) });

        // ---- locate the four number fields ------------------------------------------------
        let layout = null;
        let basePng = null;
        if (isRef) {
            layout = await readSpriteInfoLayout(page);
            if (!layout || layout.error) {
                return { ...state, missingFields: true, layoutError: layout?.error ?? 'no sprite info panel' };
            }
            basePng = await capture('initial');
        } else {
            if (!refLayout?.panel) return { ...state, missingFields: true, layoutError: 'no reference layout' };
            const png = await capture('initial');
            const match = matchSpriteInfoFields(png, refLayout, lib);
            const missing = ['x', 'y', 'size', 'direction'].filter(key => !match.found[key]);
            if (missing.length) {
                return {
                    ...state,
                    missingFields: true,
                    layoutError: `no pill border matching the reference ${missing.join('/')} field`,
                    detected: match.boxes,
                    reference: {
                        panel: refLayout.panel,
                        x: refLayout.x,
                        y: refLayout.y,
                        size: refLayout.size,
                        direction: refLayout.direction,
                    },
                };
            }
            layout = { panel: refLayout.panel, ...match.found, buttons: refLayout.buttons || [] };
            basePng = png;
        }
        state.layout = {
            panel: {
                x: Math.round(layout.panel.x),
                y: Math.round(layout.panel.y),
                w: Math.round(layout.panel.w),
                h: Math.round(layout.panel.h),
            },
            x: { ...layout.x, x: Math.round(layout.x.x), y: Math.round(layout.x.y) },
            y: { ...layout.y, x: Math.round(layout.y.x), y: Math.round(layout.y.y) },
            size: { ...layout.size, x: Math.round(layout.size.x), y: Math.round(layout.size.y) },
            direction: { ...layout.direction, x: Math.round(layout.direction.x), y: Math.round(layout.direction.y) },
            buttonTitles: (layout.buttons || []).map(button => button.title),
        };
        if (isRef) {
            state.layout.raw = {
                panel: layout.panel,
                x: layout.x,
                y: layout.y,
                size: layout.size,
                direction: layout.direction,
            };
            state.layout.buttons = layout.buttons.map(button => ({
                title: button.title,
                x: Math.round(button.x),
                y: Math.round(button.y),
                w: Math.round(button.w),
                h: Math.round(button.h),
            }));
            // Handed to the RustWarp run: its search window, the field rects it has to reproduce
            // and the eye-button rects it has to paint (recovered from the reference DOM).
            state.shared = {
                panel: layout.panel,
                x: layout.x,
                y: layout.y,
                size: layout.size,
                direction: layout.direction,
                buttons: layout.buttons,
                dial: null,
            };
        }

        const stage = await readStageCanvasRect(page, isRef);
        if (!stage) return { ...state, missingStage: true };
        state.stage = {
            x: Math.round(stage.x),
            y: Math.round(stage.y),
            w: Math.round(stage.w),
            h: Math.round(stage.h),
        };
        const unit = stage.w / 480; // scratch-render stage width in stage units (runtime.stageWidth)
        const centre = rect => ({ x: rect.x + rect.w / 2, y: rect.y + rect.h / 2 });

        // The panel's blank bottom-left corner: no control, outside the dial popover (which sits
        // above the direction field on the right), so a click there only blurs / closes it.
        const dismiss = async () => {
            await page.keyboard.press('Escape');
            await lib.waitForFrames(page, 4);
            await page.mouse.click(layout.panel.x + 20, layout.panel.y + layout.panel.h - 6);
            await lib.waitForFrames(page, 4);
            await page.waitForTimeout(120);
        };
        const commit = async (field, text, key) => {
            const point = centre(field);
            await page.mouse.click(point.x, point.y);
            await lib.waitForFrames(page, 5);
            await page.keyboard.press(`${modKey}+a`);
            await page.keyboard.type(text);
            await lib.waitForFrames(page, 3);
            await page.keyboard.press(key);
            await lib.waitForFrames(page, 6);
            await page.waitForTimeout(140);
            await dismiss();
        };

        state.initial = {
            vm: await readVm(),
            stage: stageInk(basePng, stage, lib),
            fieldInk: {
                x: spriteInfoFieldInk(basePng, layout.x, lib),
                y: spriteInfoFieldInk(basePng, layout.y, lib),
                size: spriteInfoFieldInk(basePng, layout.size, lib),
                direction: spriteInfoFieldInk(basePng, layout.direction, lib),
            },
        };
        if (isRef) state.initial.values = await readSpriteInfoNumberValues(page);
        state.unit = unit;

        // ---- x, y, size (Tab), direction (Enter) -------------------------------------------
        let prevPng = basePng;
        const runStep = async (key, field, text, commitKey, expectedKey, expectedValue, inkKey) => {
            await commit(layout[field], text, commitKey);
            const committed = await waitVm(expectedKey, expectedValue);
            const png = await capture(key);
            const box = stageInk(png, stage, lib);
            state.steps[key] = {
                committed,
                vm: await readVm(),
                ink: spriteInfoFieldInk(png, layout[inkKey], lib),
                inkBox: box.bbox,
                inkPx: box.px,
                stageDiffPx: lib.diffRegion(prevPng, png, stage, 18).changed,
                values: isRef ? await readSpriteInfoNumberValues(page) : null,
            };
            prevPng = png;
            return state.steps[key];
        };

        await runStep('x', 'x', String(SPRITE_X), 'Enter', 'x', SPRITE_X, 'x');
        await runStep('y', 'y', String(SPRITE_Y), 'Enter', 'y', SPRITE_Y, 'y');
        await runStep('size', 'size', String(SPRITE_SIZE), 'Tab', 'size', SPRITE_SIZE, 'size');
        await runStep('direction', 'direction', String(SPRITE_DIRECTION), 'Enter', 'direction', SPRITE_DIRECTION, 'direction');

        // ---- direction dial popover (opened by focusing the direction field) --------------
        const directionField = layout.direction;
        const beforeDialPng = prevPng;
        const directionPoint = centre(directionField);
        await page.mouse.click(directionPoint.x, directionPoint.y);
        await lib.waitForFrames(page, 8);
        await page.waitForTimeout(250);
        const openPng = await capture('dial_open');
        let dialRect = null;
        if (isRef) {
            dialRect = await page.evaluate(() => {
                const el = document.querySelector('[class*="dial_dial-container"]');
                if (!el) return null;
                const r = el.getBoundingClientRect();
                return { x: r.x, y: r.y, w: r.width, h: r.height };
            });
        }
        if (!dialRect && refLayout?.dial) dialRect = refLayout.dial;
        if (isRef && state.shared) state.shared.dial = dialRect;
        state.dialRect = dialRect
            ? {
                  x: Math.round(dialRect.x),
                  y: Math.round(dialRect.y),
                  w: Math.round(dialRect.w),
                  h: Math.round(dialRect.h),
              }
            : null;
        const dialRegion = dialRect
            ? { x: dialRect.x - 20, y: dialRect.y - 20, w: dialRect.w + 40, h: dialRect.h + 40 }
            : null;
        const dial = {
            popoverDiffPx: dialRegion ? lib.diffRegion(beforeDialPng, openPng, dialRegion, 18).changed : 0,
            accentPx: dialRegion
                ? lib.scanRegion(openPng, dialRegion, (r, g, b) => r - g >= 12 && r >= 150).matches
                : 0,
            dragged: false,
        };
        state.steps.dial = dial;
        if (dialRect && dial.popoverDiffPx >= 300 && dial.accentPx >= 150) {
            // `dial.jsx:52-104`: mousedown records the offset between the sprite direction and the
            // pointer angle, so dragging from the handle (direction 45) to the 135 degree point on
            // the same radius lands on 135 in both builds. The press is held still first: egui only
            // turns a press into a drag after the click window (`InputOptions::max_click_duration`),
            // and the hold makes that decision happen at the handle — where the reference records its
            // grab offset — instead of a few pixels into the stroke. Both endpoints are snapped to
            // whole CSS px so the browser reports the same angle to both builds.
            const cx = dialRect.x + dialRect.w / 2;
            const cy = dialRect.y + dialRect.h / 2;
            const radius = dialRect.w / 2;
            const at = degrees =>
                ({
                    x: Math.round(cx + radius * Math.sin((degrees * Math.PI) / 180)),
                    y: Math.round(cy - radius * Math.cos((degrees * Math.PI) / 180)),
                });
            const from = at(SPRITE_DIRECTION);
            const to = at(SPRITE_DIAL_DIRECTION);
            const beforeDragVm = await readVm();
            await page.mouse.move(from.x, from.y);
            await page.mouse.down();
            await lib.waitForFrames(page, 3);
            await page.waitForTimeout(1000);
            await page.mouse.move(to.x, to.y, { steps: 10 });
            await lib.waitForFrames(page, 3);
            await page.mouse.up();
            await lib.waitForFrames(page, 8);
            await page.waitForTimeout(200);
            const draggedPng = await capture('dial_dragged');
            dial.from = from;
            dial.to = to;
            dial.vmBefore = beforeDragVm;
            dial.dragged = true;
            dial.dragDiffPx = lib.diffRegion(openPng, draggedPng, dialRegion, 18).changed;
            dial.vm = await readVm();
            await dismiss();
            const settledPng = await capture('dial_after');
            dial.ink = spriteInfoFieldInk(settledPng, directionField, lib);
            if (isRef) dial.values = await readSpriteInfoNumberValues(page);
            prevPng = settledPng;
        } else {
            await dismiss();
            prevPng = await capture('dial_closed');
        }

        // ---- Show / Hide through the eye toggles ------------------------------------------
        const buttons = layout.buttons || [];
        state.buttonInk = buttons.map(button => ({ title: button.title, px: countButtonInk(basePng, button, lib) }));
        const showButton = buttons[0];
        const hideButton = buttons[1];
        if (hideButton && showButton) {
            const hidePoint = centre(hideButton);
            await page.mouse.click(hidePoint.x, hidePoint.y);
            await lib.waitForFrames(page, 6);
            await page.waitForTimeout(160);
            const hidePng = await capture('hidden');
            const hiddenInk = stageInk(hidePng, stage, lib);
            state.steps.hide = {
                committed: await waitVm('visible', false),
                vm: await readVm(),
                stageInkPx: hiddenInk.px,
                inkBoxBefore: stageInk(prevPng, stage, lib).bbox,
                stageDiffPx: lib.diffRegion(prevPng, hidePng, stage, 18).changed,
            };
            prevPng = hidePng;

            const showPoint = centre(showButton);
            await page.mouse.click(showPoint.x, showPoint.y);
            await lib.waitForFrames(page, 6);
            await page.waitForTimeout(160);
            const showPng = await capture('shown');
            state.steps.show = {
                committed: await waitVm('visible', true),
                vm: await readVm(),
                inkBox: stageInk(showPng, stage, lib).bbox,
                stageDiffPx: lib.diffRegion(prevPng, showPng, stage, 18).changed,
            };
            prevPng = showPng;
        }

        // ---- non-numeric x: the reference number input rejects the characters -------------
        // The caret is put at the end of the committed value first (`End`), so the entry appends:
        // a `type=number` input silently drops the letters and keeps `100`, and RustWarp's buffer
        // (`100abc`) fails the `parse::<f64>` on submit and keeps the committed value too. (Selecting
        // all first is *not* used: Chrome then clears the selection on the rejected key and the
        // reference's BufferedInput commits `Number('') === 0` — an upstream quirk, see the notes.)
        const beforeJunk = await readVm();
        const junkPoint = centre(layout.x);
        await page.mouse.click(junkPoint.x, junkPoint.y);
        await lib.waitForFrames(page, 5);
        await page.keyboard.press('End');
        await page.keyboard.type('abc');
        await lib.waitForFrames(page, 4);
        const typingPng = await capture('junk_typing');
        await page.keyboard.press('Enter');
        await lib.waitForFrames(page, 6);
        await page.waitForTimeout(150);
        await dismiss();
        const junkPng = await capture('junk_after');
        state.steps.junk = {
            xBefore: beforeJunk.x,
            vm: await readVm(),
            ink: spriteInfoFieldInk(junkPng, layout.x, lib),
            typingInk: spriteInfoFieldInk(typingPng, layout.x, lib),
            values: isRef ? await readSpriteInfoNumberValues(page) : null,
        };
        prevPng = junkPng;

        // ---- dragging the sprite on the stage updates the x/y fields -----------------------
        const beforeDrag = await readVm();
        const dragInk = stageInk(prevPng, stage, lib);
        const grab = dragInk.bbox
            ? inkPointNear(prevPng, stage, {
                  x: dragInk.bbox.x + dragInk.bbox.w / 2,
                  y: dragInk.bbox.y + dragInk.bbox.h / 2,
              })
            : null;
        if (!grab) return { ...state, missingGrab: true };
        await page.mouse.move(grab.x, grab.y);
        await page.mouse.down();
        await lib.waitForFrames(page, 2);
        await page.mouse.move(grab.x + STAGE_DRAG.dx, grab.y + STAGE_DRAG.dy, { steps: 8 });
        await lib.waitForFrames(page, 3);
        await page.mouse.up();
        await lib.waitForFrames(page, 8);
        await page.waitForTimeout(200);
        const afterDragPng = await capture('drag_after');
        state.steps.drag = {
            grab,
            before: beforeDrag,
            vm: await readVm(),
            ink: {
                x: spriteInfoFieldInk(afterDragPng, layout.x, lib),
                y: spriteInfoFieldInk(afterDragPng, layout.y, lib),
            },
            inkBox: stageInk(afterDragPng, stage, lib).bbox,
            stageDiffPx: lib.diffRegion(prevPng, afterDragPng, stage, 18).changed,
            values: isRef ? await readSpriteInfoNumberValues(page) : null,
        };

        return state;
    } finally {
        await context.close();
    }
}

export default {
    id: 'vreg_19_sprite_info_fields',
    needsRef: true,
    async run({ browser, rwUrl, refUrl, lib }) {
        const { checkResult } = lib;
        const title =
            'Sprite info x/y/size/direction commit to the VM and repaint the stage, the direction dial and the Show/Hide eye buttons match the reference, a non-numeric x is rejected and a stage drag updates the x/y fields in both editors';
        const failures = [];
        const ref = await spriteInfoScenario(browser, refUrl, true, null, lib);
        const rw = await spriteInfoScenario(browser, rwUrl, false, ref.shared || null, lib);

        for (const [name, side] of [
            ['rustwarp', rw],
            ['reference', ref],
        ]) {
            if (side.missingFields) {
                failures.push(
                    `${name}: could not locate the four sprite info number fields (${side.layoutError || 'no layout'})`
                );
            }
            if (side.missingStage) failures.push(`${name}: could not read the stage canvas rect`);
            if (side.missingGrab) failures.push(`${name}: no sprite ink on the stage to drag`);
            if (side.pageErrors?.length) failures.push(...side.pageErrors.map(e => `${name} pageError: ${e}`));
        }

        // ---- the fields must be at the same pixels before anything is clicked -------------
        if (ref.layout?.raw && rw.layout) {
            for (const key of ['x', 'y', 'size', 'direction']) {
                const a = rw.layout[key];
                const b = ref.layout.raw[key];
                if (!a || !b) {
                    failures.push(`${key}: field rect missing`);
                    continue;
                }
                if (
                    Math.abs(a.x - b.x) > 3 ||
                    Math.abs(a.y - b.y) > 3 ||
                    Math.abs(a.w - b.w) > 2 ||
                    Math.abs(a.h - b.h) > 2
                ) {
                    failures.push(
                        `${key} field rect differs: rustwarp (${a.x},${a.y}) ${a.w}x${a.h} vs reference (${Math.round(b.x)},${Math.round(b.y)}) ${Math.round(b.w)}x${Math.round(b.h)}`
                    );
                }
            }
            if (ref.stage && rw.stage) {
                if (
                    Math.abs(ref.stage.x - rw.stage.x) > 2 ||
                    Math.abs(ref.stage.y - rw.stage.y) > 2 ||
                    Math.abs(ref.stage.w - rw.stage.w) > 2 ||
                    Math.abs(ref.stage.h - rw.stage.h) > 2
                ) {
                    failures.push(
                        `stage canvas rect differs: rustwarp (${rw.stage.x},${rw.stage.y}) ${rw.stage.w}x${rw.stage.h} vs reference (${ref.stage.x},${ref.stage.y}) ${ref.stage.w}x${ref.stage.h}`
                    );
                }
            }
        }

        // ---- starting state ----------------------------------------------------------------
        for (const [name, side] of [
            ['rustwarp', rw],
            ['reference', ref],
        ]) {
            const vm = side.initial?.vm;
            if (!vm) continue; // the missing-fields / missing-stage failures above already say why
            if (vm.name !== 'Sprite1') failures.push(`${name}: editing target is ${JSON.stringify(vm.name)}, expected Sprite1`);
            if (Math.abs(vm.x) > 0.01 || Math.abs(vm.y) > 0.01) {
                failures.push(`${name}: sprite started at (${vm.x}, ${vm.y}), expected (0, 0)`);
            }
            if (vm.size !== 100 || vm.direction !== 90 || vm.visible !== true) {
                failures.push(`${name}: sprite started at size ${vm.size}, direction ${vm.direction}, visible ${vm.visible}`);
            }
            if (!side.initial?.stage?.bbox) failures.push(`${name}: no sprite ink on the stage at start`);
        }

        // ---- committed values, VM state and stage repaint, step by step -------------------
        const expectedStates = {
            x: { x: SPRITE_X, y: 0, size: 100, direction: 90, visible: true },
            y: { x: SPRITE_X, y: SPRITE_Y, size: 100, direction: 90, visible: true },
            size: { x: SPRITE_X, y: SPRITE_Y, size: SPRITE_SIZE, direction: 90, visible: true },
            direction: { x: SPRITE_X, y: SPRITE_Y, size: SPRITE_SIZE, direction: SPRITE_DIRECTION, visible: true },
        };
        for (const [name, side] of [
            ['rustwarp', rw],
            ['reference', ref],
        ]) {
            const unit = side.unit;
            if (!unit) continue;
            for (const [key, expected] of Object.entries(expectedStates)) {
                const step = side.steps?.[key];
                if (!step) {
                    failures.push(`${name}: step ${key} did not run`);
                    continue;
                }
                if (!step.committed) failures.push(`${name}: the ${key} field did not commit ${expected[key]} to the VM`);
                const vm = step.vm;
                if (!vm) {
                    failures.push(`${name}: no VM state after the ${key} step`);
                    continue;
                }
                for (const [field, value] of Object.entries(expected)) {
                    if (typeof value === 'boolean') {
                        if (vm[field] !== value) failures.push(`${name}: after ${key}, VM ${field}=${vm[field]}, expected ${value}`);
                    } else if (typeof vm[field] !== 'number' || Math.abs(vm[field] - value) > 0.01) {
                        failures.push(`${name}: after ${key}, VM ${field}=${vm[field]}, expected ${value}`);
                    }
                }
                if (!(step.stageDiffPx >= 300)) {
                    failures.push(`${name}: the ${key} step did not repaint the stage (${step.stageDiffPx}px changed)`);
                }
                if (!step.ink) failures.push(`${name}: the ${key} field shows no number after the commit`);
            }

            const boxes = {
                initial: side.initial?.stage?.bbox,
                x: side.steps?.x?.inkBox,
                y: side.steps?.y?.inkBox,
                size: side.steps?.size?.inkBox,
                direction: side.steps?.direction?.inkBox,
            };
            if (boxes.initial && boxes.x) {
                const dx = boxes.x.x + boxes.x.w / 2 - (boxes.initial.x + boxes.initial.w / 2);
                const dy = boxes.x.y + boxes.x.h / 2 - (boxes.initial.y + boxes.initial.h / 2);
                if (Math.abs(dx - SPRITE_X * unit) > 2 || Math.abs(dy) > 2) {
                    failures.push(
                        `${name}: x=${SPRITE_X} moved the sprite ink by (${dx.toFixed(1)}, ${dy.toFixed(1)}), expected (${(SPRITE_X * unit).toFixed(1)}, 0)`
                    );
                }
            }
            if (boxes.x && boxes.y) {
                const dx = boxes.y.x + boxes.y.w / 2 - (boxes.x.x + boxes.x.w / 2);
                const dy = boxes.y.y + boxes.y.h / 2 - (boxes.x.y + boxes.x.h / 2);
                if (Math.abs(dy + SPRITE_Y * unit) > 2 || Math.abs(dx) > 2) {
                    failures.push(
                        `${name}: y=${SPRITE_Y} moved the sprite ink by (${dx.toFixed(1)}, ${dy.toFixed(1)}), expected (0, ${(-SPRITE_Y * unit).toFixed(1)})`
                    );
                }
            }
            if (boxes.y && boxes.size) {
                const ratioW = boxes.size.w / boxes.y.w;
                const ratioH = boxes.size.h / boxes.y.h;
                if (Math.abs(ratioW - SPRITE_SIZE / 100) > 0.08 || Math.abs(ratioH - SPRITE_SIZE / 100) > 0.08) {
                    failures.push(
                        `${name}: size=${SPRITE_SIZE} scaled the sprite ink by ${ratioW.toFixed(2)}x/${ratioH.toFixed(2)}y, expected 1.5`
                    );
                }
                const dx = boxes.size.x + boxes.size.w / 2 - (boxes.y.x + boxes.y.w / 2);
                const dy = boxes.size.y + boxes.size.h / 2 - (boxes.y.y + boxes.y.h / 2);
                if (Math.abs(dx) > 2 || Math.abs(dy) > 2) {
                    failures.push(`${name}: resizing moved the sprite ink centre by (${dx.toFixed(1)}, ${dy.toFixed(1)})`);
                }
                const pxBefore = side.steps.y.inkPx;
                const pxAfter = side.steps.size.inkPx;
                if (pxBefore > 0) {
                    const ratio = pxAfter / pxBefore;
                    if (ratio < 1.9 || ratio > 2.7) {
                        failures.push(
                            `${name}: size=${SPRITE_SIZE} changed the ink pixel count by ${ratio.toFixed(2)}x, expected ~2.25`
                        );
                    }
                }
            }
            if (boxes.size && boxes.direction) {
                const grew =
                    Math.abs(boxes.direction.w - boxes.size.w) >= 6 || Math.abs(boxes.direction.h - boxes.size.h) >= 6;
                if (!grew) failures.push(`${name}: direction=${SPRITE_DIRECTION} did not change the sprite ink box`);
                const pxBefore = side.steps.size.inkPx;
                const pxAfter = side.steps.direction.inkPx;
                if (pxBefore > 0 && Math.abs(pxAfter - pxBefore) / pxBefore > 0.15) {
                    failures.push(`${name}: rotating to ${SPRITE_DIRECTION} changed the ink pixel count ${pxBefore} -> ${pxAfter}`);
                }
            }

            // ---- the direction dial --------------------------------------------------------
            const dial = side.steps?.dial;
            if (!dial) {
                failures.push(`${name}: the direction field did not open the dial popover`);
            } else {
                if (!side.dialRect) failures.push(`${name}: no direction dial rendered`);
                if (!(dial.popoverDiffPx >= 300)) {
                    failures.push(`${name}: focusing the direction field painted no popover (${dial.popoverDiffPx}px changed)`);
                }
                if (!(dial.accentPx >= 150)) {
                    failures.push(`${name}: no accent dial face in the popover (${dial.accentPx} accent px)`);
                }
                if (!dial.dragged) {
                    failures.push(
                        `${name}: the dial drag was not performed (popover ${dial.popoverDiffPx}px, accent ${dial.accentPx}px)`
                    );
                } else {
                    const vm = dial.vm;
                    if (!vm || Math.abs(vm.direction - SPRITE_DIAL_DIRECTION) > 2) {
                        failures.push(
                            `${name}: dragging the dial from ${SPRITE_DIRECTION} to ${SPRITE_DIAL_DIRECTION} degrees set direction=${vm?.direction}`
                        );
                    }
                    if (!dial.ink) failures.push(`${name}: the direction field shows no value after the dial drag`);
                    // Only the direction may change: the popover has to swallow the pointer, like the
                    // reference's DOM popover does, instead of letting the drag reach the stage below.
                    const before = dial.vmBefore;
                    if (before && vm && dial.from && dial.to) {
                        for (const key of ['x', 'y', 'size']) {
                            if (typeof vm[key] !== 'number' || Math.abs(vm[key] - before[key]) > 0.01) {
                                failures.push(
                                    `${name}: dragging the dial (${dial.from.x},${dial.from.y}) -> (${dial.to.x},${dial.to.y}) also moved the sprite (${key} ${before[key]} -> ${vm[key]}); the dial popover does not block stage pointer input`
                                );
                            }
                        }
                    }
                }
            }

            // ---- eye toggles ----------------------------------------------------------------
            const hide = side.steps?.hide;
            const show = side.steps?.show;
            if (!hide || !show) {
                failures.push(`${name}: the Show/Hide eye buttons were not exercised`);
            } else {
                if (!hide.committed || hide.vm?.visible !== false) {
                    failures.push(`${name}: the eye button did not hide the sprite (visible=${hide.vm?.visible})`);
                }
                if (typeof hide.stageInkPx !== 'number' || hide.stageInkPx > 20) {
                    failures.push(`${name}: the stage still shows ${hide.stageInkPx}px of the hidden sprite`);
                }
                if (!(hide.stageDiffPx >= 300)) failures.push(`${name}: hiding the sprite did not repaint the stage`);
                if (!show.committed || show.vm?.visible !== true) {
                    failures.push(`${name}: the eye button did not show the sprite again (visible=${show.vm?.visible})`);
                }
                if (hide.inkBoxBefore && show.inkBox) {
                    const a = hide.inkBoxBefore;
                    const b = show.inkBox;
                    if (
                        Math.abs(a.x - b.x) > 2 ||
                        Math.abs(a.y - b.y) > 2 ||
                        Math.abs(a.w - b.w) > 2 ||
                        Math.abs(a.h - b.h) > 2
                    ) {
                        failures.push(
                            `${name}: showing the sprite again moved its ink box from (${a.x},${a.y}) ${a.w}x${a.h} to (${b.x},${b.y}) ${b.w}x${b.h}`
                        );
                    }
                }
            }

            // ---- non-numeric x --------------------------------------------------------------
            const junk = side.steps?.junk;
            if (!junk) {
                failures.push(`${name}: the non-numeric x step did not run`);
            } else {
                if (!(Math.abs(junk.vm?.x - junk.xBefore) <= 0.01)) {
                    failures.push(`${name}: typing "abc" into x changed the VM x from ${junk.xBefore} to ${junk.vm?.x}`);
                }
                if (!junk.ink) failures.push(`${name}: the x field shows no number after the rejected entry`);
            }

            // ---- drag the sprite on the stage -------------------------------------------------
            const drag = side.steps?.drag;
            if (!drag) {
                failures.push(`${name}: the stage drag did not run`);
            } else {
                const expectedDx = STAGE_DRAG.dx / unit;
                const expectedDy = -STAGE_DRAG.dy / unit;
                const dx = drag.vm.x - drag.before.x;
                const dy = drag.vm.y - drag.before.y;
                if (Math.abs(dx - expectedDx) > 2 || Math.abs(dy - expectedDy) > 2) {
                    failures.push(
                        `${name}: dragging the sprite ${STAGE_DRAG.dx}x${STAGE_DRAG.dy}px moved it by (${dx.toFixed(1)}, ${dy.toFixed(1)}), expected (${expectedDx.toFixed(1)}, ${expectedDy.toFixed(1)})`
                    );
                }
                if (!drag.ink?.x || !drag.ink?.y) failures.push(`${name}: the x/y fields show no value after the stage drag`);
                if (!(drag.stageDiffPx >= 300)) failures.push(`${name}: the stage drag did not repaint the stage`);
            }
        }

        // ---- cross-build: the field text is the same string in both editors ----------------
        const inkChecks = [
            ['x=100', rw.steps?.x?.ink, ref.steps?.x?.ink, 'x'],
            ['y=-50', rw.steps?.y?.ink, ref.steps?.y?.ink, 'y'],
            ['size=150', rw.steps?.size?.ink, ref.steps?.size?.ink, 'size'],
            ['direction=45', rw.steps?.direction?.ink, ref.steps?.direction?.ink, 'direction'],
            ['rejected "abc"', rw.steps?.junk?.ink, ref.steps?.junk?.ink, 'x'],
            ['drag x', rw.steps?.drag?.ink?.x, ref.steps?.drag?.ink?.x, 'x'],
            ['drag y', rw.steps?.drag?.ink?.y, ref.steps?.drag?.ink?.y, 'y'],
        ];
        for (const [label, a, b, field] of inkChecks) {
            if (!a || !b) continue;
            if (Math.abs(a.w - b.w) > 3) {
                failures.push(`${label}: the field value ink width differs: rustwarp ${a.w}px vs reference ${b.w}px`);
            }
            const ra = relInkCenter(a, rw.layout[field]);
            const rb = relInkCenter(b, ref.layout.raw[field]);
            if (ra !== null && rb !== null && Math.abs(ra - rb) > 3) {
                failures.push(
                    `${label}: the field value is not centred like the reference (${ra.toFixed(1)}px vs ${rb.toFixed(1)}px from the field left edge)`
                );
            }
        }
        if (rw.steps?.dial?.dragged && ref.steps?.dial?.dragged) {
            const da = rw.steps.dial.vm?.direction;
            const db = ref.steps.dial.vm?.direction;
            if (typeof da === 'number' && typeof db === 'number' && Math.abs(da - db) > 2) {
                failures.push(`the dial drag ended at different directions: rustwarp ${da} vs reference ${db}`);
            }
            // The field shows `Math.round(direction)`; the drag lands within a degree of the 135
            // degree point, so only compare the glyphs when both builds round to the same integer.
            const a = rw.steps.dial.ink;
            const b = ref.steps.dial.ink;
            if (a && b && typeof da === 'number' && typeof db === 'number' && Math.round(da) === Math.round(db)) {
                if (Math.abs(a.w - b.w) > 3) {
                    failures.push(`dial direction: the field value ink width differs: rustwarp ${a.w}px vs reference ${b.w}px`);
                }
                const ra = relInkCenter(a, rw.layout.direction);
                const rb = relInkCenter(b, ref.layout.raw.direction);
                if (ra !== null && rb !== null && Math.abs(ra - rb) > 3) {
                    failures.push(
                        `dial direction: the field value is not centred like the reference (${ra.toFixed(1)}px vs ${rb.toFixed(1)}px)`
                    );
                }
            }
        }

        // ---- cross-build: the sprite ink box before/after each step ------------------------
        for (const [label, a, b] of [
            ['start', rw.initial?.stage?.bbox, ref.initial?.stage?.bbox],
            ['x=100', rw.steps?.x?.inkBox, ref.steps?.x?.inkBox],
            ['y=-50', rw.steps?.y?.inkBox, ref.steps?.y?.inkBox],
            ['size=150', rw.steps?.size?.inkBox, ref.steps?.size?.inkBox],
            ['direction=45', rw.steps?.direction?.inkBox, ref.steps?.direction?.inkBox],
            ['shown again', rw.steps?.show?.inkBox, ref.steps?.show?.inkBox],
            ['after drag', rw.steps?.drag?.inkBox, ref.steps?.drag?.inkBox],
        ]) {
            if (!a || !b) continue;
            if (
                Math.abs(a.x - b.x) > 2 ||
                Math.abs(a.y - b.y) > 2 ||
                Math.abs(a.w - b.w) > 2 ||
                Math.abs(a.h - b.h) > 2
            ) {
                failures.push(
                    `${label}: the sprite ink box differs: rustwarp (${a.x},${a.y}) ${a.w}x${a.h} vs reference (${b.x},${b.y}) ${b.w}x${b.h}`
                );
            }
        }
        // The same input must move the ink by the same number of pixels in both editors.
        if (rw.steps?.x?.inkBox && ref.steps?.x?.inkBox && rw.initial?.stage?.bbox && ref.initial?.stage?.bbox) {
            const rwMoveX =
                rw.steps.x.inkBox.x + rw.steps.x.inkBox.w / 2 - (rw.initial.stage.bbox.x + rw.initial.stage.bbox.w / 2);
            const refMoveX =
                ref.steps.x.inkBox.x + ref.steps.x.inkBox.w / 2 - (ref.initial.stage.bbox.x + ref.initial.stage.bbox.w / 2);
            if (Math.abs(rwMoveX - refMoveX) > 2) {
                failures.push(
                    `x=${SPRITE_X} moved the sprite ink ${rwMoveX.toFixed(1)}px in rustwarp vs ${refMoveX.toFixed(1)}px in the reference`
                );
            }
            const rwMoveY =
                rw.steps.y.inkBox.y + rw.steps.y.inkBox.h / 2 - (rw.steps.x.inkBox.y + rw.steps.x.inkBox.h / 2);
            const refMoveY =
                ref.steps.y.inkBox.y + ref.steps.y.inkBox.h / 2 - (ref.steps.x.inkBox.y + ref.steps.x.inkBox.h / 2);
            if (Math.abs(rwMoveY - refMoveY) > 2) {
                failures.push(
                    `y=${SPRITE_Y} moved the sprite ink ${rwMoveY.toFixed(1)}px in rustwarp vs ${refMoveY.toFixed(1)}px in the reference`
                );
            }
        }

        // ---- cross-build: the drag result and the rejected entry --------------------------
        if (rw.steps?.drag?.vm && ref.steps?.drag?.vm) {
            const a = rw.steps.drag.vm;
            const b = ref.steps.drag.vm;
            if (Math.abs(a.x - b.x) > 2 || Math.abs(a.y - b.y) > 2) {
                failures.push(
                    `the stage drag ended at (${a.x.toFixed(1)}, ${a.y.toFixed(1)}) in rustwarp vs (${b.x.toFixed(1)}, ${b.y.toFixed(1)}) in the reference`
                );
            }
        }
        if (rw.steps?.junk?.vm && ref.steps?.junk?.vm) {
            const a = rw.steps.junk.vm.x;
            const b = ref.steps.junk.vm.x;
            if (Math.abs(a - b) > 0.01) {
                failures.push(`the rejected "abc" in x left rustwarp x=${a} vs reference x=${b}`);
            }
        }

        // ---- the reference's own field values (direct evidence for "shows the value") ----
        const valueAt = (step, field) =>
            ref.steps?.[step]?.values && ref.layout?.raw?.[field]
                ? ref.steps[step].values[ref.layout.raw[field].index]
                : null;
        const expectRefValue = (when, step, field, expected) => {
            const actual = valueAt(step, field);
            if (actual !== expected) {
                failures.push(
                    `reference: the ${field} field shows ${JSON.stringify(actual)} ${when}, expected ${JSON.stringify(expected)}`
                );
            }
        };
        expectRefValue('after x=100', 'x', 'x', String(SPRITE_X));
        expectRefValue('after y=-50', 'y', 'y', String(SPRITE_Y));
        expectRefValue('after size=150', 'size', 'size', String(SPRITE_SIZE));
        expectRefValue('after direction=45', 'direction', 'direction', String(SPRITE_DIRECTION));
        expectRefValue('after typing "abc"', 'junk', 'x', String(SPRITE_X));
        if (ref.steps?.dial?.dragged) {
            // The dial commit is a pointer angle, so the field shows the VM value rounded to the
            // integer degree it landed on (135 here, `136` if the drag lands one pixel over).
            expectRefValue(
                'after the dial drag',
                'dial',
                'direction',
                String(Math.round(ref.steps.dial.vm.direction))
            );
        }
        if (ref.steps?.drag?.vm) {
            expectRefValue('after the stage drag', 'drag', 'x', String(Math.round(ref.steps.drag.vm.x)));
            expectRefValue('after the stage drag', 'drag', 'y', String(Math.round(ref.steps.drag.vm.y)));
        }

        return checkResult(this.id, title, failures.length === 0, { rustwarp: rw, reference: ref }, failures.join('; ') || null);
    },
};
