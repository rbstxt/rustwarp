// vreg_16 — costume-editor keyboard handling (arrow nudge, Delete, undo, Escape).
//
// Reference behaviour, both taken from reference/scratch-paint:
//   * hocs/keyboard-shortcuts-hoc.jsx:53-70 — Escape clears the selection, Delete/Backspace deletes
//     the selection, Ctrl/Cmd+Z undoes, and the vector tool hotkeys switch mode.
//   * helper/selection-tools/nudge-tool.js:6,28-31 — arrow keys translate the selection by
//     `1 / paper.view.zoom` project px and `NUDGE_MORE_MULTIPLIER = 15` times that with Shift.
//
// Everything is asserted in RustWarp *and* Reference TurboWarp: the exported VM costume, the painted
// canvas and (reference only) paper's own item/selection state. See
// docs/verify-coverage/vreg_16.md for the measured results.

// `Meta` on macOS, `Control` elsewhere: both are the "command" modifier scratch-paint accepts.
const modKey = process.platform === 'darwin' ? 'Meta' : 'Control';

// Paint panel area used to find the seeded shape and the selection overlay (same window as
// tools/verify/extras/verify_paint_tools.mjs:53; it excludes the tool column and the colour swatches,
// so no accent-red UI pixel can be mistaken for the seeded shape). Nothing inside it is clicked at a
// fixed point: the click goes to the shape's own centre.
const PAINT_SCAN = { x: 160, y: 220, w: 620, h: 412 };

// Seeded costume: 480x360 SVG with a 200x120 #ff1744 rectangle centred on the artboard, imported at
// 2x (scratch-paint helper/layer.js:5-10, so project space is 960x720 — verify_paint_tools.mjs:55-63).
const SEED_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="480" height="360" viewBox="0 0 480 360">' +
    '<rect x="140" y="120" width="200" height="120" fill="#ff1744"/></svg>';
// helper/guides.js:5 GUIDE_BLUE = '#009dec' is the selection box / handle colour in both builds
// (crates/rw-paint/src/canvas.rs:21 cites the same constant).
const GUIDE_BLUE = [0, 157, 236];
// Artboard in project space: resizeView(480, 360) (helper/view.js:38-42) makes it 960x720.
const ART_BOARD = { w: 960, h: 720 };

/** Bounding box + pixel count of the seeded #ff1744 artwork (not the #ff4c4c accent, so g is tight). */
function seedRedStats(lib, png, rect) {
    const margin = 2;
    const scan = lib.scanRegion(
        png,
        { x: rect.x - margin, y: rect.y - margin, w: rect.w + margin * 2, h: rect.h + margin * 2 },
        (r, g, b, a) => a > 128 && r >= 200 && g <= 60 && b >= 40 && b <= 120
    );
    return scan;
}

/** Selection box + handle pixels (GUIDE_BLUE) inside the paint panel. */
function guideStats(lib, png, rect = PAINT_SCAN) {
    return lib.scanRegion(png, rect, (r, g, b, a) => a > 100 &&
        Math.abs(r - GUIDE_BLUE[0]) <= 24 &&
        Math.abs(g - GUIDE_BLUE[1]) <= 24 &&
        Math.abs(b - GUIDE_BLUE[2]) <= 24);
}


/**
 * The costume the editor wrote to the VM, normalised to project ("paper") space.
 * Same normalisation as verify_paint_tools.mjs:357-424: the export is cropped to its ink and the VM
 * stores the rotation centre relative to that crop (hocs/update-image-hoc.jsx:123-159), so
 * `cropOrigin = boardCentre - rotationCentre` and each image pixel is `unit` project px
 * (2 for SVG user units, 1 for bitmap pixels).
 */
async function paintCostumeSignature(page, isRef) {
    return page.evaluate(async isRefBuild => {
        const vm = isRefBuild ? window.__vregGetVm?.() : window.vm;
        const target = vm?.editingTarget;
        if (!target) return null;
        const costume = target.getCostumes()[target.currentCostume];
        if (!costume) return null;
        const unit = costume.dataFormat === 'svg' ? 2 : 1;
        const rcX = costume.rotationCenterX;
        const rcY = costume.rotationCenterY;
        const originX = Number.isFinite(rcX) ? 480 - rcX * unit : 0;
        const originY = Number.isFinite(rcY) ? 360 - rcY * unit : 0;
        const source = costume.dataFormat === 'svg' ? costume.asset.decodeText() : null;
        const url = costume.dataFormat === 'svg'
            ? URL.createObjectURL(new Blob([source], { type: 'image/svg+xml' }))
            : URL.createObjectURL(new Blob([costume.asset.data], { type: 'image/png' }));
        const base = {
            format: costume.dataFormat,
            rotationCenter: [rcX, rcY],
            assetSize: source === null ? costume.asset.data.length : source.length,
        };
        try {
            const image = new Image();
            image.src = url;
            await image.decode();
            const width = image.naturalWidth || 0;
            const height = image.naturalHeight || 0;
            if (!width || !height) return { ...base, imageSize: [width, height], ink: 0, red: 0, bbox: null };
            const canvas = document.createElement('canvas');
            canvas.width = width;
            canvas.height = height;
            const context = canvas.getContext('2d', { willReadFrequently: true });
            context.drawImage(image, 0, 0);
            const { data } = context.getImageData(0, 0, width, height);
            let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity, ink = 0, red = 0;
            for (let y = 0; y < height; y++) {
                for (let x = 0; x < width; x++) {
                    const i = (y * width + x) * 4;
                    if (data[i + 3] <= 24) continue;
                    ink++;
                    if (x < x0) x0 = x;
                    if (x > x1) x1 = x;
                    if (y < y0) y0 = y;
                    if (y > y1) y1 = y;
                    if (data[i] >= 200 && data[i + 1] <= 60) red++;
                }
            }
            const toProject = value => value * unit;
            return {
                ...base,
                imageSize: [width, height],
                ink,
                red,
                bbox: ink === 0 ? null : {
                    x0: originX + toProject(x0),
                    y0: originY + toProject(y0),
                    x1: originX + toProject(x1 + 1),
                    y1: originY + toProject(y1 + 1),
                },
            };
        } catch {
            return { ...base, imageSize: [0, 0], ink: 0, red: 0, bbox: null };
        } finally {
            URL.revokeObjectURL(url);
        }
    }, isRef);
}

/** Reference-only: paper's own state (`window.paper = paper`, paint-editor.jsx:32). */
async function paperState(page) {
    return page.evaluate(() => {
        const paper = window.paper;
        if (!paper?.project) return null;
        const layer = paper.project.activeLayer;
        const items = layer ? layer.children.slice() : [];
        return {
            zoom: paper.view?.zoom ?? null,
            itemCount: items.length,
            selectedCount: (paper.project.selectedItems || []).length,
            bounds: items.map(item => {
                const b = item.bounds;
                return [Math.round(b.left * 100) / 100, Math.round(b.top * 100) / 100,
                    Math.round(b.right * 100) / 100, Math.round(b.bottom * 100) / 100];
            }),
        };
    });
}

/** Load the seed SVG into costume 0 through the Code tab, then open the Costumes tab. */
async function seedPaintCostume(lib, page, isRef) {
    await page.mouse.click(48, 74); // Code tab, canonical layout (verify_paint_tools.mjs:46).
    await page.waitForTimeout(200);
    await lib.waitForFrames(page, 4);
    await page.evaluate(async ({ source, isRefBuild }) => {
        const vm = isRefBuild ? window.__vregGetVm?.() : window.vm;
        const target = vm.editingTarget;
        while (target.getCostumes().length > 1) {
            vm.deleteCostume(target.getCostumes().length - 1);
        }
        if (target.getCostumes().length === 0) throw new Error('The target has no costumes to replace');
        target.setCostume(0);
        await vm.updateSvg(0, source, 240, 180);
        vm.emitTargetsUpdate();
    }, { source: SEED_SVG, isRefBuild: isRef });
    await page.waitForTimeout(300);
    await lib.waitForFrames(page, 5);
    await page.mouse.click(148, 74); // Costumes tab (verify_paint_tools.mjs:45).
    await page.waitForTimeout(400);
    await lib.waitForFrames(page, 6);
}

/**
 * Poll screenshots until `probe(png)` reports `{done: true}`; returns the last probe value.
 * Every screenshot is a real capture, so a `done` value is by construction a painted state.
 */
async function waitForPixels(lib, page, probe, { timeoutMs = 6000, intervalMs = 160, savePath = null } = {}) {
    const deadline = Date.now() + timeoutMs;
    let result = null;
    let png = null;
    for (;;) {
        png = await lib.capturePngSafe(page, { timeout: 12000, savePath });
        result = probe(png) || { value: null, done: false };
        if (result.done || Date.now() >= deadline) break;
        await page.waitForTimeout(intervalMs);
    }
    return { ...result, png };
}

/** Poll the exported VM costume until `probe(signature)` reports `{done: true}`. */
async function waitForCostume(lib, page, isRef, probe, { timeoutMs = 6000, intervalMs = 120 } = {}) {
    const deadline = Date.now() + timeoutMs;
    let signature = null;
    let result = null;
    for (;;) {
        signature = await paintCostumeSignature(page, isRef);
        result = probe(signature) || { value: null, done: false };
        if (result.done || Date.now() >= deadline) break;
        await page.waitForTimeout(intervalMs);
    }
    return { ...result, signature };
}

const px2 = value => (Number.isFinite(value) ? Math.round(value * 100) / 100 : null);

/**
 * Drive one build through the keyboard contract of
 * reference/scratch-paint/src/hocs/keyboard-shortcuts-hoc.jsx:53-70 plus the nudge tool
 * (helper/selection-tools/nudge-tool.js:6,28-31):
 *   ArrowRight            -> selection moves 1 / paper.view.zoom project px (1.29 project px = 1
 *                            screen px at the canonical 0.775 zoom, `nudge-tool.js:28-31`)
 *   Shift+ArrowRight      -> NUDGE_MORE_MULTIPLIER = 15 => 15 screen px
 *   Delete                -> deleteSelection() drops the item (helper/selection.js:253-264)
 *   Ctrl/Cmd+Z            -> onUndo() restores it
 *   Escape                -> clearSelection() (helper/selection.js:140-143)
 *
 * The shape is located from rendered pixels and the click point is its own centre; the project ->
 * screen mapping is derived from the painted shape and the costume the editor exported. Every
 * VM/canvas state is captured after the editor has already painted it.
 */
async function runPaintKeyboardCase(lib, browser, url, { isRef, prefix }) {
    const { context, page, diag } = await lib.openHost(browser, url, { isRef });
    const record = { build: isRef ? 'reference' : 'rustwarp', failures: [], steps: {} };
    try {
        await seedPaintCostume(lib, page, isRef);
        // `s` = select mode (keyboard-shortcuts-hoc.jsx:23 VECTOR_KEYBINDINGS.s = Modes.SELECT).
        await page.keyboard.press('s');
        await page.waitForTimeout(150);
        await lib.waitForFrames(page, 4);

        const located = await waitForPixels(lib, page, png => {
            const shape = seedRedStats(lib, png, PAINT_SCAN);
            return {
                value: { shape },
                done: Boolean(shape.bbox) && shape.bbox.w >= 60 && shape.bbox.h >= 40,
            };
        }, { timeoutMs: 15000, savePath: lib.shot(`${prefix}-1-located`) });
        const shape = located.value.shape;
        if (!shape.bbox) {
            record.failures.push(isRef
                ? 'reference: seeded costume is not on the canvas'
                : 'rustwarp: seeded costume is not on the canvas');
            return record;
        }
        record.steps.located = { shape: shape.bbox, seedPixels: shape.matches };

        // Click the shape's own centre (never a fixed point) to select it.
        await page.mouse.click(shape.bbox.x + shape.bbox.w / 2, shape.bbox.y + shape.bbox.h / 2);
        await page.waitForTimeout(400);
        await lib.waitForFrames(page, 4);

        const selected = await waitForPixels(lib, page, png => {
            const guides = guideStats(lib, png);
            return { value: { guides: guides.matches, guidesBbox: guides.bbox, shape: seedRedStats(lib, png, PAINT_SCAN).bbox },
                done: guides.matches >= 100 };
        }, { timeoutMs: 4000, savePath: lib.shot(`${prefix}-2-selected`) });
        const before = await waitForCostume(lib, page, isRef, signature =>
            ({ value: signature, done: Boolean(signature?.bbox) }));
        const refSelected = isRef ? await paperState(page) : null;

        const guidesBefore = selected.value.guides;
        const paintedBefore = selected.value.shape;
        if (guidesBefore < 100) record.failures.push(`${record.build}: clicking the shape did not draw a selection box (${guidesBefore} guide px)`);
        if (!before.value?.bbox) record.failures.push(`${record.build}: VM costume has no ink after selecting the shape`);
        if (isRef && !(refSelected?.selectedCount >= 1)) {
            record.failures.push(`reference: paper has no selected item after the click (selectedCount=${refSelected?.selectedCount})`);
        }

        // Project -> screen mapping, derived from what the canvas painted: the exported costume's ink
        // box and the painted shape are the same rectangle, so their ratio is the canvas zoom and the
        // two together give the artboard's screen rect. At the canonical viewport both builds render
        // at 0.775 (reference `paper.view.zoom`), so the nudge is 1/0.775 = 1.29 project px.
        const costumeBox = before.value?.bbox;
        const zoom = costumeBox && paintedBefore && costumeBox.x1 > costumeBox.x0
            ? paintedBefore.w / (costumeBox.x1 - costumeBox.x0) : null;
        const zoomY = costumeBox && paintedBefore && costumeBox.y1 > costumeBox.y0
            ? paintedBefore.h / (costumeBox.y1 - costumeBox.y0) : null;
        const artboard = zoom && costumeBox ? {
            x: paintedBefore.x - costumeBox.x0 * zoom,
            y: paintedBefore.y - costumeBox.y0 * zoom,
            w: ART_BOARD.w * zoom,
            h: ART_BOARD.h * zoom,
        } : null;
        record.steps.calibration = { zoom: px2(zoom), zoomY: px2(zoomY), artboard, costumeBounds: costumeBox };
        record.steps.selected = {
            guides: guidesBefore,
            paintedShape: paintedBefore,
            costume: before.value,
            paper: refSelected,
        };
        if (!(zoom > 0.1)) {
            record.failures.push(`${record.build}: could not derive the canvas zoom from the painted shape (${px2(zoom)})`);
        } else {
            if (Math.abs(zoomY - zoom) > zoom * 0.05) {
                record.failures.push(`${record.build}: painted shape is ${paintedBefore.w}x${paintedBefore.h} but the costume ink is ${px2(costumeBox.x1 - costumeBox.x0)}x${px2(costumeBox.y1 - costumeBox.y0)} project px (uneven canvas scale)`);
            }
            if (!(artboard.w > 200 && artboard.w < 1280 && artboard.h > 150 && artboard.h < 720)) {
                record.failures.push(`${record.build}: derived artboard ${JSON.stringify(artboard)} is not a 960x720 project artboard on screen`);
            }
            if (isRef && refSelected?.zoom && Math.abs(refSelected.zoom - zoom) > 0.02) {
                record.failures.push(`reference: derived canvas zoom ${px2(zoom)} does not match paper.view.zoom ${refSelected.zoom}`);
            }
        }

        // --- ArrowRight: 1 screen px ---------------------------------------
        await page.keyboard.press('ArrowRight');
        const nudged = await waitForCostume(lib, page, isRef, signature => {
            const moved = signature?.bbox && before.value?.bbox
                ? signature.bbox.x0 - before.value.bbox.x0 : null;
            return { value: { signature, movedX: moved }, done: Boolean(moved && moved > 0.4) };
        });
        const nudgedPainted = await waitForPixels(lib, page, png => {
            const box = seedRedStats(lib, png, PAINT_SCAN).bbox;
            const dx = box && paintedBefore ? box.x - paintedBefore.x : null;
            return { value: { shape: box, dx }, done: Boolean(dx && dx >= 1) };
        }, { timeoutMs: 4000, savePath: lib.shot(`${prefix}-3-nudged`) });
        const nudgeVmDx = nudged.value?.movedX ?? null;
        const nudgePxDx = nudgedPainted.value?.dx ?? null;
        record.steps.nudge = {
            vmDeltaX: px2(nudgeVmDx),
            screenDeltaX: nudgePxDx,
            paper: isRef ? await paperState(page) : null,
        };
        if (!(nudgeVmDx > 0.4)) record.failures.push(`${record.build}: ArrowRight did not move the VM costume (vmDeltaX=${px2(nudgeVmDx)})`);
        if (!(nudgePxDx >= 1)) record.failures.push(`${record.build}: ArrowRight did not move the painted shape (screenDeltaX=${nudgePxDx})`);
        if (nudgePxDx > 4) record.failures.push(`${record.build}: ArrowRight moved ${nudgePxDx}px, expected 1 screen px`);
        if (zoom && !(Math.abs(nudgeVmDx - 1 / zoom) <= 0.15 / zoom)) {
            record.failures.push(`${record.build}: ArrowRight moved ${px2(nudgeVmDx)} project px, expected 1 / zoom = ${px2(1 / zoom)} (nudge-tool.js:28)`);
        }

        // --- Shift+ArrowRight: 15 screen px --------------------------------
        const afterNudgeBox = nudgedPainted.value.shape;
        await page.keyboard.down('Shift');
        await page.keyboard.press('ArrowRight');
        await page.keyboard.up('Shift');
        const shifted = await waitForCostume(lib, page, isRef, signature => {
            const moved = signature?.bbox && nudged.value?.signature?.bbox
                ? signature.bbox.x0 - nudged.value.signature.bbox.x0 : null;
            return { value: { signature, movedX: moved }, done: Boolean(moved && moved > 6) };
        });
        const shiftedPainted = await waitForPixels(lib, page, png => {
            const stats = seedRedStats(lib, png, PAINT_SCAN);
            const dx = stats.bbox && afterNudgeBox ? stats.bbox.x - afterNudgeBox.x : null;
            return { value: { shape: stats.bbox, dx, red: stats.matches }, done: Boolean(dx && dx >= 10) };
        }, { timeoutMs: 4000, savePath: lib.shot(`${prefix}-4-shifted`) });
        const shiftVmDx = shifted.value?.movedX ?? null;
        const shiftPxDx = shiftedPainted.value?.dx ?? null;
        const shiftRatio = nudgePxDx && shiftPxDx ? shiftPxDx / nudgePxDx : null;
        record.steps.shiftNudge = {
            vmDeltaX: px2(shiftVmDx),
            screenDeltaX: shiftPxDx,
            ratio: px2(shiftRatio),
            paper: isRef ? await paperState(page) : null,
        };
        if (!(shiftPxDx >= 10)) record.failures.push(`${record.build}: Shift+ArrowRight moved ${shiftPxDx}px, expected 15 screen px`);
        if (!(shiftRatio >= 10 && shiftRatio <= 20)) {
            record.failures.push(`${record.build}: Shift+ArrowRight is not NUDGE_MORE_MULTIPLIER=15x the plain nudge (ratio=${px2(shiftRatio)})`);
        }
        if (zoom && !(Math.abs(shiftVmDx - 15 / zoom) <= 0.3 / zoom)) {
            record.failures.push(`${record.build}: Shift+ArrowRight moved ${px2(shiftVmDx)} project px, expected 15 / zoom = ${px2(15 / zoom)} (nudge-tool.js:6)`);
        }
        if (isRef) {
            const paper = record.steps.shiftNudge.paper;
            const beforeBounds = refSelected?.bounds?.[0];
            const afterBounds = paper?.bounds?.[0];
            const paperZoom = paper?.zoom || zoom;
            if (!beforeBounds || !afterBounds) {
                record.failures.push('reference: paper lost the item while nudging');
            } else {
                const movedScreen = (afterBounds[0] - beforeBounds[0]) * paperZoom;
                const expected = nudgePxDx + shiftPxDx;
                if (Math.abs(movedScreen - expected) > 2) {
                    record.failures.push(`reference: paper item moved ${px2(afterBounds[0] - beforeBounds[0])} project px (${px2(movedScreen)} screen px), painted ${expected}px`);
                }
            }
        }

        // --- Delete: the shape disappears from the costume and the canvas ---
        const beforeDelete = shifted.value?.signature;
        await page.keyboard.press('Delete');
        const deleted = await waitForCostume(lib, page, isRef, signature =>
            ({ value: signature, done: Boolean(signature) && signature.ink === 0 }));
        const deletedPainted = await waitForPixels(lib, page, png => {
            const red = seedRedStats(lib, png, PAINT_SCAN);
            return { value: { red: red.matches, bbox: red.bbox }, done: red.matches === 0 };
        }, { timeoutMs: 4000, savePath: lib.shot(`${prefix}-5-deleted`) });
        record.steps.delete = {
            costumeInk: deleted.value?.ink ?? null,
            costumeBbox: deleted.value?.bbox ?? null,
            redPixels: deletedPainted.value.red,
            paper: isRef ? await paperState(page) : null,
        };
        if ((deleted.value?.ink ?? -1) !== 0) record.failures.push(`${record.build}: Delete left ${deleted.value?.ink} ink px in the VM costume`);
        if (deletedPainted.value.red !== 0) record.failures.push(`${record.build}: Delete left ${deletedPainted.value.red} painted shape px on the canvas`);
        // Paper keeps its own guide item in the active layer (bounds -240,-180..1200,900), so the
        // assertion is the shape leaving the layer: exactly one item fewer, in both builds.
        if (isRef) {
            const itemCountBefore = refSelected?.itemCount;
            const itemCountAfter = record.steps.delete.paper?.itemCount;
            if (!(itemCountBefore >= 1) || itemCountAfter !== itemCountBefore - 1) {
                record.failures.push(`reference: paper item count ${itemCountBefore} -> ${itemCountAfter} after Delete (expected one item fewer)`);
            }
        }

        // --- Ctrl/Cmd+Z: the shape comes back where it was ------------------
        await page.keyboard.press(`${modKey}+z`);
        const undone = await waitForCostume(lib, page, isRef, signature =>
            ({ value: signature, done: Boolean(signature) && signature.ink > 0 }));
        const undonePainted = await waitForPixels(lib, page, png => {
            const red = seedRedStats(lib, png, PAINT_SCAN);
            return { value: { red: red.matches, bbox: red.bbox }, done: red.matches > 0 };
        }, { timeoutMs: 4000, savePath: lib.shot(`${prefix}-6-undone`) });
        const restoredDx = beforeDelete?.bbox && undone.value?.bbox
            ? Math.abs(undone.value.bbox.x0 - beforeDelete.bbox.x0) : null;
        const restoredRedRatio = shiftedPainted.value.red
            ? undonePainted.value.red / shiftedPainted.value.red : null;
        record.steps.undo = {
            costumeBbox: undone.value?.bbox ?? null,
            restoredDeltaX: px2(restoredDx),
            redPixels: undonePainted.value.red,
            redRatio: px2(restoredRedRatio),
            paper: isRef ? await paperState(page) : null,
        };
        if (!(undone.value?.ink > 0)) record.failures.push(`${record.build}: Ctrl/Cmd+Z did not restore the deleted shape in the VM costume`);
        if (!(restoredDx !== null && restoredDx <= 2)) {
            record.failures.push(`${record.build}: undo restored the shape at a different position (dx=${px2(restoredDx)} project px, expected the pre-delete position)`);
        }
        if (!(restoredRedRatio > 0.85)) record.failures.push(`${record.build}: undo restored ${px2(restoredRedRatio)}x the painted shape pixel count`);
        if (isRef) {
            const itemCountBefore = refSelected?.itemCount;
            const itemCountAfter = record.steps.undo.paper?.itemCount;
            if (itemCountAfter !== itemCountBefore) {
                record.failures.push(`reference: paper item count ${itemCountBefore} -> ${itemCountAfter} after undo (expected the item back)`);
            }
        }

        // --- Escape: the selection goes away --------------------------------
        const restoredBox = undonePainted.value.bbox;
        await page.mouse.click(restoredBox.x + restoredBox.w / 2, restoredBox.y + restoredBox.h / 2);
        await page.waitForTimeout(400);
        await lib.waitForFrames(page, 4);
        const reselected = await waitForPixels(lib, page, png => {
            const guides = guideStats(lib, png);
            return { value: guides.matches, done: guides.matches >= 100 };
        }, { timeoutMs: 4000, savePath: lib.shot(`${prefix}-7-reselected`) });
        await page.keyboard.press('Escape');
        // Escape has to remove the selection overlay itself (box, handles, rotation arrow), not just
        // the item's highlight. RustWarp also paints a GUIDE-blue outline around a *hovered,
        // unselected* item (crates/rw-paint/src/canvas.rs:1858-1869), which TurboWarp's select tool
        // never draws, so the pointer is recorded over the shape and then moved off it: the hover
        // outline is kept as evidence and the assertion runs on the selection overlay only.
        const escapedHovering = await waitForPixels(lib, page, png => {
            const guides = guideStats(lib, png).matches;
            return { value: guides, done: guides <= reselected.value * 0.9 };
        }, { timeoutMs: 3000, savePath: lib.shot(`${prefix}-8-escaped-hover`) });
        await page.mouse.move(shape.bbox.x - 20, shape.bbox.y - 20);
        const deselected = await waitForPixels(lib, page, png => {
            const guides = guideStats(lib, png).matches;
            return { value: guides, done: guides <= 30 };
        }, { timeoutMs: 3000, savePath: lib.shot(`${prefix}-9-escaped`) });
        record.steps.escape = {
            guidesBefore: reselected.value,
            guidesHoveringShape: escapedHovering.value,
            guidesAfterMovingPointer: deselected.value,
            paper: isRef ? await paperState(page) : null,
        };
        if (!(reselected.value >= 100)) record.failures.push(`${record.build}: the shape could not be re-selected for the Escape step (${reselected.value} guide px)`);
        if (!(escapedHovering.value <= reselected.value * 0.9)) {
            record.failures.push(`${record.build}: Escape did not remove the selection box (${escapedHovering.value} of ${reselected.value} guide px)`);
        }
        if (deselected.value > Math.max(30, reselected.value * 0.1)) {
            record.failures.push(`${record.build}: the selection overlay is still painted after Escape (${deselected.value} of ${reselected.value} guide px)`);
        }
        if (isRef && (record.steps.escape.paper?.selectedCount ?? 1) !== 0) {
            record.failures.push(`reference: paper still has ${record.steps.escape.paper?.selectedCount} selected item(s) after Escape`);
        }

        record.pageErrors = diag.pageErrors;
        record.consoleErrors = diag.consoleErrors.filter(text => /paint|paper|svg|undo/i.test(text));
        record.pass = record.failures.length === 0;
        return record;
    } finally {
        await context.close();
    }
}

export default {
    id: 'vreg_16_paint_keyboard_actions',
    needsRef: true,
    async run({ browser, rwUrl, refUrl, lib }) {
        const id = this.id;
        const title = 'Costume editor keyboard: ArrowRight nudges 1px (Shift 15x), Delete removes the shape, Ctrl/Cmd+Z restores it, Escape deselects — same VM costume and painted canvas as Reference TurboWarp';
        const failures = [];
        const details = {};

        const rw = await runPaintKeyboardCase(lib, browser, rwUrl, { isRef: false, prefix: 'vreg16-rw' });
        const ref = await runPaintKeyboardCase(lib, browser, refUrl, { isRef: true, prefix: 'vreg16-ref' });

        details.rustwarp = rw;
        details.reference = ref;
        failures.push(...rw.failures, ...ref.failures);

        // Cross-build: the painted canvas must move by the same amount in both editors. Only meaningful
        // once both builds reached the shape at all (an early "not on the canvas" return is already a
        // failure on its own).
        const bothLocated = Boolean(rw.steps.located && ref.steps.located);
        // Both canvases must render the 960x720 artboard at the same zoom; the nudge sizes and the
        // painted deltas below are derived from it.
        const zoomRw = rw.steps.calibration?.zoom;
        const zoomRef = ref.steps.calibration?.zoom;
        details.canvasZoom = { rustwarp: zoomRw, reference: zoomRef };
        if (bothLocated && Number.isFinite(zoomRw) && Number.isFinite(zoomRef) && Math.abs(zoomRw - zoomRef) > 0.02) {
            failures.push(`canvas zoom: rustwarp ${zoomRw} vs reference ${zoomRef}`);
        }
        const compareScreen = (step, tolerance, label) => {
            if (!bothLocated) return;
            const a = rw.steps[step]?.screenDeltaX;
            const b = ref.steps[step]?.screenDeltaX;
            if (!Number.isFinite(a) || !Number.isFinite(b)) {
                failures.push(`${label}: no painted delta to compare (rustwarp=${a}, reference=${b})`);
                return;
            }
            if (Math.abs(a - b) > tolerance) {
                failures.push(`${label}: rustwarp moved ${a}px, reference moved ${b}px`);
            }
        };
        compareScreen('nudge', 1, 'ArrowRight painted delta');
        compareScreen('shiftNudge', 2, 'Shift+ArrowRight painted delta');
        const vmCompare = (step, tolerance, label) => {
            if (!bothLocated) return;
            const a = rw.steps[step]?.vmDeltaX;
            const b = ref.steps[step]?.vmDeltaX;
            if (!Number.isFinite(a) || !Number.isFinite(b)) {
                failures.push(`${label}: no VM costume delta to compare (rustwarp=${a}, reference=${b})`);
                return;
            }
            if (Math.abs(a - b) > tolerance) {
                failures.push(`${label}: rustwarp VM moved ${a} project px, reference ${b} project px`);
            }
        };
        vmCompare('nudge', 1, 'ArrowRight VM costume delta');
        vmCompare('shiftNudge', 2, 'Shift+ArrowRight VM costume delta');

        // Restored geometry after undo has to agree between the builds as well.
        const rwRestored = rw.steps.undo?.costumeBbox;
        const refRestored = ref.steps.undo?.costumeBbox;
        if (bothLocated && !rwRestored && !refRestored) {
            failures.push('undo: neither build restored costume ink');
        } else if (bothLocated && (!rwRestored || !refRestored)) {
            failures.push(`undo: one build restored no costume ink (rustwarp=${JSON.stringify(rwRestored)}, reference=${JSON.stringify(refRestored)})`);
        } else if (rwRestored && refRestored) {
            const diff = Math.max(...['x0', 'y0', 'x1', 'y1'].map(k => Math.abs(rwRestored[k] - refRestored[k])));
            details.undoBboxDiff = px2(diff);
            if (diff > 6) failures.push(`undo: restored costume bounds differ by ${px2(diff)} project px (rustwarp=${JSON.stringify(rwRestored)}, reference=${JSON.stringify(refRestored)})`);
        }

        details.pageErrors = { rustwarp: rw.pageErrors || [], reference: ref.pageErrors || [] };
        return lib.checkResult(id, title, failures.length === 0, details, failures.join('; '));
    },
};
