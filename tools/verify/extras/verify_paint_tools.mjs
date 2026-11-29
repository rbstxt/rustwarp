#!/usr/bin/env node
// Behavioural parity harness for the RustWarp costume editor (rw-paint) tools.
//
// It drives the *same scripted pointer sequences* on the paint canvas in Reference TurboWarp
// (scratch-paint) and in RustWarp, then compares:
//   (a) the resulting costume content, normalised to artboard (project) coordinates through the
//       exported costume's rotation centre, and
//   (b) on-canvas overlays (selection box, scale/rotation handles, reshape anchors, brush cursor)
//       by locating guide-blue pixels and comparing their project-space bounds.
//
// The mapping from project coordinates to page coordinates is derived per app from a seeded
// costume: a 200x120 SVG rectangle centred on the artboard. Locating that rectangle's red pixels in
// a screenshot yields `screen = origin + project * zoom` for the running app, so a mismatch in
// layout zoom cannot masquerade as a tool-behaviour difference.
//
// Usage:
//   node tools/verify/extras/verify_paint_tools.mjs [--build-dir=...] [--ref-build-dir=...]
//        [--out=report.json] [--artifacts-dir=dir] [--no-ref] [--no-shots] [--check=id1,id2]
//
// Reference sources for every scripted step:
//   scratch-paint helper/selection-tools/{select-tool,move-tool,scale-tool,rotate-tool,reshape-tool,
//   point-tool,nudge-tool,bounding-box-tool}.js, helper/tools/{rect-tool,oval-tool,fill-tool}.js,
//   helper/bit-tools/brush-tool.js, helper/guides.js, helper/view.js, containers/*-mode.jsx.

import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { withStaticSite } from '../../pixeldiff/static-site.mjs';
import {
    DEFAULT_BUILD_DIR,
    DEFAULT_OUT_DIR,
    DEFAULT_REF_BUILD_DIR,
    PNG,
    capturePngSafe,
    chromium,
    getChromiumLaunchOptions,
    waitFrames,
} from '../helpers.mjs';

// ---------------------------------------------------------------------------
// Canonical layout (1280x720 CSS px, DPR 1)
// ---------------------------------------------------------------------------
const VIEWPORT = { width: 1280, height: 720 };
// scratch-gui canonical layout: paper canvas rect 294,238 465x393, tool column x=168/240.
const COSTUMES_TAB = { x: 148, y: 74 };
const CODE_TAB = { x: 48, y: 74 };
// scratch-paint components/paint-editor/paint-editor.jsx:270-305: Zoom Out, Zoom Reset, Zoom In.
const ZOOM_OUT_BUTTON = { x: 680, y: 655 };
const ZOOM_RESET_BUTTON = { x: 713, y: 655 };
const ZOOM_IN_BUTTON = { x: 745, y: 655 };
const CONVERT_BITMAP_BUTTON = { x: 366, y: 655 };
// Paint panel area used for overlay scans (excludes the tool column and colour swatches).
const PAINT_SCAN = { x: 160, y: 220, w: 620, h: 412 };

// Artboard in project ("paper") space: scratch-paint helper/view.js:38-42 resizeView(480, 360)
// makes ART_BOARD 960x720 project px.
const BOARD = { x0: 0, y0: 0, x1: 960, y1: 720, cx: 480, cy: 360 };

// Seeded costume: 480x360 SVG with a 200x120 red rectangle centred on the artboard.
const SEED_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="480" height="360" viewBox="0 0 480 360">' +
    '<rect x="140" y="120" width="200" height="120" fill="#ff1744"/></svg>';
// That rectangle in project coordinates = SVG coords x2 (paper-canvas import at 2x).
const SEED_RECT = { x0: 280, y0: 240, x1: 680, y1: 480 };

// A smaller seed used by the zoom ladder check, so the selection and its handles still fit inside
// the canvas at 2x (the paint canvas is 465x393 CSS px at the canonical viewport).
const SMALL_SEED_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="480" height="360" viewBox="0 0 480 360">' +
    '<rect x="190" y="145" width="100" height="70" fill="#ff1744"/></svg>';
const SMALL_SEED_RECT = { x0: 380, y0: 290, x1: 580, y1: 430 };

// scratch-paint helper/guides.js:5 GUIDE_BLUE = '#009dec'
const GUIDE_BLUE = [0, 157, 236];
// scratch-paint helper/guides.js:6 GUIDE_GREY = '#aaaaaa'
const GUIDE_GREY = [170, 170, 170];
// The seeded costume colour (#ff1744).
const SEED_RED = [255, 23, 68];

const DISABLED_ADDONS = {
    'bitmap-copy': { enabled: false },
    'paint-skew': { enabled: false },
    'paint-snap': { enabled: false },
    'onion-skinning': { enabled: false },
    'pick-colors-from-stage': { enabled: false },
};

function parseCliArgs(argv) {
    const args = {
        buildDir: DEFAULT_BUILD_DIR,
        refBuildDir: DEFAULT_REF_BUILD_DIR,
        noRef: false,
        outPath: null,
        noShots: false,
        artifactsDir: join(DEFAULT_OUT_DIR, 'paint-tools/artifacts'),
        checks: null,
    };
    for (const arg of argv.slice(2)) {
        if (arg.startsWith('--build-dir=')) args.buildDir = resolve(arg.slice('--build-dir='.length));
        else if (arg.startsWith('--ref-build-dir=')) args.refBuildDir = resolve(arg.slice('--ref-build-dir='.length));
        else if (arg === '--no-ref') args.noRef = true;
        else if (arg === '--no-shots' || arg === '--no-screenshots') args.noShots = true;
        else if (arg.startsWith('--out=')) args.outPath = resolve(arg.slice('--out='.length));
        else if (arg.startsWith('--artifacts-dir=')) args.artifactsDir = resolve(arg.slice('--artifacts-dir='.length));
        else if (arg.startsWith('--check=')) args.checks = arg.slice('--check='.length).split(',').filter(Boolean);
    }
    return args;
}

// ---------------------------------------------------------------------------
// Pixel helpers (pngjs)
// ---------------------------------------------------------------------------
function pixelAt(png, x, y) {
    const ix = Math.max(0, Math.min(png.width - 1, Math.round(x)));
    const iy = Math.max(0, Math.min(png.height - 1, Math.round(y)));
    const index = (iy * png.width + ix) * 4;
    return [png.data[index], png.data[index + 1], png.data[index + 2], png.data[index + 3]];
}

function near(color, target, tolerance) {
    return Math.abs(color[0] - target[0]) <= tolerance &&
        Math.abs(color[1] - target[1]) <= tolerance &&
        Math.abs(color[2] - target[2]) <= tolerance;
}

/** Bounding box + count of pixels matching `predicate` inside `rect` (screenshot space). */
function maskStats(png, rect, predicate) {
    let x0 = Infinity;
    let y0 = Infinity;
    let x1 = -Infinity;
    let y1 = -Infinity;
    let count = 0;
    for (let y = rect.y; y < rect.y + rect.h; y++) {
        for (let x = rect.x; x < rect.x + rect.w; x++) {
            if (x < 0 || y < 0 || x >= png.width || y >= png.height) continue;
            if (!predicate(pixelAt(png, x, y))) continue;
            count++;
            if (x < x0) x0 = x;
            if (x > x1) x1 = x;
            if (y < y0) y0 = y;
            if (y > y1) y1 = y;
        }
    }
    return count === 0 ? { count: 0, bbox: null } : { count, bbox: { x0, y0, x1, y1 } };
}

function redBbox(png, rect = PAINT_SCAN) {
    // Tolerances absorb screenshot antialiasing / GPU AA on the rectangle edge.
    return maskStats(png, rect, color =>
        color[0] > 200 && color[1] < 90 && color[2] < 110 && color[3] > 200).bbox;
}

function guideStats(png) {
    return maskStats(png, PAINT_SCAN, color => near(color, GUIDE_BLUE, 26) && color[3] > 100);
}

function greyGuideStats(png) {
    return maskStats(png, PAINT_SCAN, color => near(color, GUIDE_GREY, 8) && color[3] > 100);
}

/**
 * Derive the app's project->page mapping from the seeded red rectangle.
 * Returns null when the seeded costume is not visible (e.g. the view is panned off it).
 */
function calibrate(png, expected = SEED_RECT) {
    const box = redBbox(png);
    if (!box) return null;
    const width = box.x1 - box.x0 + 1;
    const height = box.y1 - box.y0 + 1;
    if (width < 20 || height < 10) return null;
    // Red ink covers [expected.x0, expected.x1) in project space.
    const zoomX = width / (expected.x1 - expected.x0);
    const zoomY = height / (expected.y1 - expected.y0);
    return {
        zoom: (zoomX + zoomY) / 2,
        zoomX,
        zoomY,
        originX: box.x0 - expected.x0 * zoomX,
        originY: box.y0 - expected.y0 * zoomY,
        screenBbox: box,
    };
}

function projectToPage(cal, x, y) {
    return { x: cal.originX + x * cal.zoomX, y: cal.originY + y * cal.zoomY };
}

function pageToProject(cal, x, y) {
    return { x: (x - cal.originX) / cal.zoomX, y: (y - cal.originY) / cal.zoomY };
}

function projectBox(cal, bbox) {
    if (!bbox) return null;
    const a = pageToProject(cal, bbox.x0, bbox.y0);
    const b = pageToProject(cal, bbox.x1 + 1, bbox.y1 + 1);
    return { x0: round2(a.x), y0: round2(a.y), x1: round2(b.x), y1: round2(b.y) };
}

function round2(value) {
    return Math.round(value * 100) / 100;
}

function boxDelta(a, b) {
    if (!a || !b) return null;
    return {
        x0: round2(b.x0 - a.x0),
        x1: round2(b.x1 - a.x1),
        y0: round2(b.y0 - a.y0),
        y1: round2(b.y1 - a.y1),
    };
}

function boxSize(box) {
    return box ? { w: round2(box.x1 - box.x0), h: round2(box.y1 - box.y0) } : null;
}

function boxesClose(a, b, tolerance) {
    if (!a || !b) return false;
    return Math.abs(a.x0 - b.x0) <= tolerance &&
        Math.abs(a.y0 - b.y0) <= tolerance &&
        Math.abs(a.x1 - b.x1) <= tolerance &&
        Math.abs(a.y1 - b.y1) <= tolerance;
}

// ---------------------------------------------------------------------------
// App drivers
// ---------------------------------------------------------------------------
async function openRustWarp(browser, baseUrl) {
    const context = await browser.newContext({
        viewport: VIEWPORT,
        deviceScaleFactor: 1,
        locale: 'en',
        timezoneId: 'UTC',
        colorScheme: 'light',
        reducedMotion: 'reduce',
        serviceWorkers: 'block',
    });
    context.setDefaultTimeout(20000);
    const page = await context.newPage();
    const diag = { pageErrors: [], consoleErrors: [] };
    page.on('pageerror', err => diag.pageErrors.push(String(err?.stack || err?.message || err)));
    page.on('console', msg => {
        if (msg.type() === 'error') diag.consoleErrors.push(msg.text());
    });
    await page.addInitScript(addons => {
        localStorage.setItem('tw:language', 'en');
        localStorage.setItem('tw:addons', JSON.stringify(addons));
    }, DISABLED_ADDONS);
    // `web/index.html` (`/`) is the player-only homepage since PR #102 (`web/routing.js`);
    // the RustWarp editor document is `editor.html`.
    await page.goto(new URL('editor.html', baseUrl).href, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForFunction(() => {
        const canvas = document.getElementById('rustwarp-canvas');
        return Boolean(
            window.vm &&
            window.vm.editingTarget &&
            window.rustwarpHost &&
            canvas && canvas.width > 0 && canvas.height > 0
        );
    }, null, { timeout: 30000 });
    await page.waitForTimeout(700);
    await waitFrames(page, 6);
    return { context, page, diag };
}

async function openReference(browser, baseUrl) {
    const context = await browser.newContext({
        viewport: VIEWPORT,
        deviceScaleFactor: 1,
        locale: 'en',
        timezoneId: 'UTC',
        colorScheme: 'light',
        reducedMotion: 'reduce',
        serviceWorkers: 'block',
    });
    context.setDefaultTimeout(20000);
    const page = await context.newPage();
    const diag = { pageErrors: [], consoleErrors: [] };
    page.on('pageerror', err => diag.pageErrors.push(String(err?.stack || err?.message || err)));
    page.on('console', msg => {
        if (msg.type() === 'error') diag.consoleErrors.push(msg.text());
    });
    await page.addInitScript(addons => {
        localStorage.setItem('tw:language', 'en');
        localStorage.setItem('tw:addons', JSON.stringify(addons));
    }, DISABLED_ADDONS);
    await page.goto(new URL('editor.html?lang=en', baseUrl).href, {
        waitUntil: 'domcontentloaded',
        timeout: 30000,
    });
    await page.locator('[class*="stage_stage_"] canvas').waitFor({ timeout: 25000 });
    await page.locator('[class*="sprite-selector-item_sprite-name_"]').first().waitFor({ timeout: 20000 });
    await page.evaluate(() => {
        const element = document.querySelector('[class*="gui_page-wrapper_"]');
        const fiberKey = Object.keys(element).find(key => key.startsWith('__reactInternalInstance$'));
        for (let fiber = element[fiberKey]; fiber; fiber = fiber.return) {
            const store = fiber.memoizedProps?.store;
            if (store?.getState?.().scratchGui) {
                window.__refStore = store;
                window.vm = store.getState().scratchGui.vm;
                return;
            }
        }
        throw new Error('Reference Redux store not found');
    });
    await page.waitForTimeout(500);
    await waitFrames(page, 6);
    return { context, page, diag };
}

/** Load an SVG into costume 0 through the Code tab so the editor re-imports the document. */
async function seedCostume(page, svg) {
    await page.mouse.click(CODE_TAB.x, CODE_TAB.y);
    await page.waitForTimeout(200);
    await waitFrames(page, 4);
    await page.evaluate(async (source) => {
        const vm = window.vm;
        const target = vm.editingTarget;
        while (target.getCostumes().length > 1) {
            vm.deleteCostume(target.getCostumes().length - 1);
        }
        if (target.getCostumes().length === 0) {
            throw new Error('The target has no costumes to replace');
        }
        target.setCostume(0);
        await vm.updateSvg(0, source, 240, 180);
        vm.emitTargetsUpdate();
    }, svg);
    await page.waitForTimeout(300);
    await waitFrames(page, 5);
    await page.mouse.click(COSTUMES_TAB.x, COSTUMES_TAB.y);
    await page.waitForTimeout(400);
    await waitFrames(page, 6);
}

async function resetZoom(page) {
    await page.mouse.click(ZOOM_RESET_BUTTON.x, ZOOM_RESET_BUTTON.y);
    await page.waitForTimeout(250);
    await waitFrames(page, 4);
}

async function pressTool(page, key) {
    await page.keyboard.press(key);
    await page.waitForTimeout(120);
    await waitFrames(page, 3);
}

async function shot(page, path) {
    return capturePngSafe(page, { savePath: path });
}

/**
 * Normalise the current costume to project (artboard) space:
 * the exported costume is cropped to its ink bounds and the VM stores the rotation centre relative
 * to that crop (scratch-paint hocs/update-image-hoc.jsx:123-159), so
 *   cropOrigin = boardCentre - rotationCentre
 * and each image pixel is `unit` project px (2 for SVG user units, 1 for bitmap pixels).
 */
async function contentSignature(page) {
    return page.evaluate(async () => {
        const target = window.vm.editingTarget;
        const costume = target.getCostumes()[target.currentCostume];
        const unit = costume.dataFormat === 'svg' ? 2 : 1;
        const originX = 480 - costume.rotationCenterX * unit;
        const originY = 360 - costume.rotationCenterY * unit;
        const url = costume.dataFormat === 'svg'
            ? URL.createObjectURL(new Blob([costume.asset.decodeText()], { type: 'image/svg+xml' }))
            : URL.createObjectURL(new Blob([costume.asset.data], { type: 'image/png' }));
        try {
            const image = new Image();
            image.src = url;
            await image.decode();
            const width = image.naturalWidth || 480;
            const height = image.naturalHeight || 360;
            const canvas = document.createElement('canvas');
            canvas.width = width;
            canvas.height = height;
            const context = canvas.getContext('2d', { willReadFrequently: true });
            context.drawImage(image, 0, 0);
            const { data } = context.getImageData(0, 0, width, height);
            let x0 = Infinity;
            let y0 = Infinity;
            let x1 = -Infinity;
            let y1 = -Infinity;
            let ink = 0;
            let red = 0;
            let grey = 0;
            let opaqueColours = new Set();
            for (let y = 0; y < height; y++) {
                for (let x = 0; x < width; x++) {
                    const index = (y * width + x) * 4;
                    if (data[index + 3] <= 24) continue;
                    ink++;
                    if (x < x0) x0 = x;
                    if (x > x1) x1 = x;
                    if (y < y0) y0 = y;
                    if (y > y1) y1 = y;
                    const r = data[index];
                    const g = data[index + 1];
                    const b = data[index + 2];
                    if (r > 200 && g < 90 && b < 110) red++;
                    if (Math.abs(r - g) < 12 && Math.abs(g - b) < 12) grey++;
                    if (opaqueColours.size < 64) opaqueColours.add((r >> 4) << 8 | (g >> 4) << 4 | (b >> 4));
                }
            }
            const toProject = value => value * unit;
            return {
                format: costume.dataFormat,
                imageSize: [width, height],
                cropOrigin: [originX, originY],
                ink,
                red,
                grey,
                colours: opaqueColours.size,
                bbox: ink === 0 ? null : {
                    x0: originX + toProject(x0),
                    y0: originY + toProject(y0),
                    x1: originX + toProject(x1 + 1),
                    y1: originY + toProject(y1 + 1),
                },
            };
        } finally {
            URL.revokeObjectURL(url);
        }
    });
}

/** Reference-side diagnostics: paper's own view state (paint-editor.jsx:32 `window.paper = paper`). */
async function referenceView(page) {
    return page.evaluate(() => {
        const paper = window.paper;
        if (!paper || !paper.view) return null;
        return {
            zoom: paper.view.zoom,
            center: [paper.view.center.x, paper.view.center.y],
            bounds: [paper.view.bounds.left, paper.view.bounds.top,
                paper.view.bounds.right, paper.view.bounds.bottom],
        };
    });
}

// ---------------------------------------------------------------------------
// Pointer script helpers
// ---------------------------------------------------------------------------
async function drag(page, from, to, { steps = 12, modifiers = [] } = {}) {
    for (const key of modifiers) await page.keyboard.down(key);
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    for (let step = 1; step <= steps; step++) {
        const t = step / steps;
        await page.mouse.move(from.x + (to.x - from.x) * t, from.y + (to.y - from.y) * t);
        if (step % 3 === 0) await waitFrames(page, 1);
    }
    await page.mouse.up();
    for (const key of modifiers) await page.keyboard.up(key);
    await page.waitForTimeout(220);
    await waitFrames(page, 4);
}

async function dragAndPeek(page, from, to, options = {}) {
    const { steps = 12, modifiers = [] } = options;
    for (const key of modifiers) await page.keyboard.down(key);
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    for (let step = 1; step <= steps; step++) {
        const t = step / steps;
        await page.mouse.move(from.x + (to.x - from.x) * t, from.y + (to.y - from.y) * t);
        if (step % 3 === 0) await waitFrames(page, 1);
    }
    await waitFrames(page, 3);
    const peek = await shot(page);
    await page.mouse.up();
    for (const key of modifiers) await page.keyboard.up(key);
    await page.waitForTimeout(220);
    await waitFrames(page, 4);
    return peek;
}

// ---------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------

/**
 * Runs one scenario against one app and returns a behaviour record in project coordinates.
 * Each scenario receives a calibrated mapping (project -> page).
 */
async function runScenario(app, scenario, shotPath) {
    const { page } = app;
    const failures = [];
    const expect = (condition, message) => {
        if (!condition) failures.push(message);
    };

    await seedCostume(page, SEED_SVG);
    await resetZoom(page);
    await waitFrames(page, 4);

    const basePng = await shot(page, shotPath && shotPath('base'));
    const cal = calibrate(basePng);
    if (!cal) return { failures: ['could not calibrate: seeded red rectangle is not visible'], cal: null };

    const context = {
        page,
        cal,
        expect,
        shot,
        shotPath,
        project: (x, y) => projectToPage(cal, x, y),
        basePng,
    };

    await scenario.run(context);

    const signature = await contentSignature(page);
    return {
        failures,
        cal,
        signature,
        details: context.details ?? {},
        overlayProject: context.overlayProject ?? null,
        nudgeRatio: context.nudgeRatio ?? null,
        shiftMoveDelta: context.shiftMoveDelta ?? null,
        rotateSizes: context.rotateSizes ?? null,
        rotateGuideDuring: context.rotateGuideDuring ?? null,
        reshapePixels: context.reshapePixels ?? null,
        brushCursorPixels: context.brushCursorPixels ?? null,
        rectSquare: context.rectSquare ?? null,
        rectCentred: context.rectCentred ?? null,
        bitmapFilledInk: context.bitmapFilledInk ?? null,
        bitmapStrokeBbox: context.bitmapStrokeBbox ?? null,
        zoomRatio: context.zoomRatio ?? null,
        overlaySamples: context.overlaySamples ?? null,
    };
}

function withScenario(plan) {
    return plan;
}

/** Shared assertion helper: both apps' records must agree on a content signature. */
function compareSignatures(refSig, rwSig, { bboxTolerance = 6, inkTolerance = 0.18 } = {}) {
    const reasons = [];
    if (!refSig || !rwSig) return { pass: false, reasons: ['missing content signature'] };
    if (refSig.format !== rwSig.format) {
        reasons.push(`format ${refSig.format} != ${rwSig.format}`);
    }
    if (!boxClose(refSig.bbox, rwSig.bbox, bboxTolerance)) {
        reasons.push(`ink bounds ${JSON.stringify(refSig.bbox)} != ${JSON.stringify(rwSig.bbox)}`);
    }
    if (refSig.ink > 0) {
        const ratio = Math.abs(rwSig.ink - refSig.ink) / refSig.ink;
        if (ratio > inkTolerance) {
            reasons.push(`ink coverage ${rwSig.ink} vs ${refSig.ink} (${(ratio * 100).toFixed(1)}% > ${(inkTolerance * 100).toFixed(0)}%)`);
        }
    }
    return { pass: reasons.length === 0, reasons };
}

function boxClose(a, b, tolerance) {
    return boxesClose(a, b, tolerance);
}

function compareOverlays(refOverlay, rwOverlay, { tolerance = 6, countTolerance = 0.5 } = {}) {
    const reasons = [];
    if (!refOverlay.bbox !== !rwOverlay.bbox) {
        reasons.push(`overlay presence ${Boolean(refOverlay.bbox)} != ${Boolean(rwOverlay.bbox)}`);
        return { pass: false, reasons };
    }
    if (refOverlay.bbox && !boxesClose(refOverlay.bbox, rwOverlay.bbox, tolerance)) {
        reasons.push(`overlay bounds ${JSON.stringify(refOverlay.bbox)} != ${JSON.stringify(rwOverlay.bbox)}`);
    }
    if (refOverlay.count > 0) {
        const ratio = Math.abs(rwOverlay.count - refOverlay.count) / refOverlay.count;
        if (ratio > countTolerance) {
            reasons.push(`overlay pixel count ${rwOverlay.count} vs ${refOverlay.count}`);
        }
    }
    return { pass: reasons.length === 0, reasons };
}

const SCENARIOS = {
    // CHECK 1 - select: bounding box handles, arrow-key nudge (1px / shift 15x).
    // scratch-paint helper/selection-tools/bounding-box-tool.js:210-230 (box/handles),
    // helper/selection-tools/nudge-tool.js:6,29-30 (1/zoom, NUDGE_MORE_MULTIPLIER = 15).
    paint_select_bbox_and_nudge: withScenario({
        title: 'Select: bounding box + handles, ArrowRight nudge, Shift+ArrowRight x15',
        async run(ctx) {
            const { page, cal, project, expect } = ctx;
            await pressTool(page, 's');
            const centre = project((SEED_RECT.x0 + SEED_RECT.x1) / 2, (SEED_RECT.y0 + SEED_RECT.y1) / 2);
            await page.mouse.click(centre.x, centre.y);
            // Keep clear of DOUBLE_CLICK_MILLIS (select-tool.js:23-25) so the drag below is not a double click.
            await page.waitForTimeout(450);
            await waitFrames(page, 4);

            const selectedPng = await ctx.shot(page, ctx.shotPath && ctx.shotPath('selected'));
            const overlay = guideStats(selectedPng);
            const overlayProject = projectBox(cal, overlay.bbox);
            const before = await contentSignature(page);

            await page.keyboard.press('ArrowRight');
            await page.waitForTimeout(150);
            await waitFrames(page, 3);
            const afterNudge = await contentSignature(page);

            await page.keyboard.down('Shift');
            await page.keyboard.press('ArrowRight');
            await page.keyboard.up('Shift');
            await page.waitForTimeout(150);
            await waitFrames(page, 3);
            const afterShiftNudge = await contentSignature(page);

            const nudge = boxDelta(before.bbox, afterNudge.bbox);
            const shiftNudge = boxDelta(afterNudge.bbox, afterShiftNudge.bbox);
            // Handle shadows are 5.5 screen px (bounding-box-tool.js:249-267) and the rotation arrow
            // spans 15..21 screen px below the box (bounding-box-tool.js:277-292); convert to project
            // units with this app's zoom.
            const expectedOverlay = {
                x0: SEED_RECT.x0 - 6 / cal.zoom,
                y0: SEED_RECT.y0 - 6 / cal.zoom,
                x1: SEED_RECT.x1 + 6 / cal.zoom,
                y1: SEED_RECT.y1 + 27 / cal.zoom,
            };
            expect(overlay.count > 100, 'selection box/handles not drawn');
            expect(overlayProject && boxesClose(overlayProject, expectedOverlay,
                Math.max(6, 8 / cal.zoom)),
                `selection box ${JSON.stringify(overlayProject)} does not match ${JSON.stringify(expectedOverlay)}`);
            expect(nudge && Math.abs(nudge.x0) > 0.1 && Math.abs(nudge.y0) < 1.0,
                `ArrowRight did not nudge horizontally (${JSON.stringify(nudge)})`);
            expect(shiftNudge && nudge && Math.abs(shiftNudge.x0 / nudge.x0 - 15) < 1.5,
                `Shift+ArrowRight is not 15x the plain nudge (${JSON.stringify([nudge, shiftNudge])})`);

            ctx.details.select = {
                overlayProject,
                overlayPixels: overlay.count,
                nudge,
                shiftNudge,
                nudgeRatio: nudge && shiftNudge ? round2(shiftNudge.x0 / nudge.x0) : null,
            };
            ctx.overlayProject = overlayProject;
            ctx.nudgeRatio = nudge && shiftNudge ? shiftNudge.x0 / nudge.x0 : null;
        },
    }),

    // CHECK 2 - marquee selection and shift-constrained move.
    // scratch-paint helper/guides.js:44-56 (dashed grey rect), helper/selection-tools/select-tool.js:140-184,
    // helper/selection-tools/move-tool.js:140-160 (snapDeltaToAngle(dragVector, PI/4)).
    paint_marquee_and_shift_move: withScenario({
        title: 'Select: marquee (dashed box) and Shift-constrained move',
        async run(ctx) {
            const { page, cal, project, expect } = ctx;
            await pressTool(page, 's');
            // Start in an empty corner and marquee over the whole rectangle.
            const from = project(120, 100);
            const to = project(840, 620);
            const peek = await dragAndPeek(page, from, to, { steps: 10 });
            const marquee = greyGuideStats(peek);
            const marqueeProject = projectBox(cal, marquee.bbox);

            const selectedPng = await ctx.shot(page, ctx.shotPath && ctx.shotPath('marquee-selected'));
            const overlay = guideStats(selectedPng);

            await page.mouse.move(project(SEED_RECT.x0 + 100, SEED_RECT.y0 + 60).x,
                project(SEED_RECT.x0 + 100, SEED_RECT.y0 + 60).y);
            await page.waitForTimeout(80);

            const before = await contentSignature(page);
            // Shift-drag at ~18 degrees so the 45-degree snap must flatten it to horizontal.
            await drag(page, project(SEED_RECT.x0 + 100, SEED_RECT.y0 + 60),
                project(SEED_RECT.x0 + 260, SEED_RECT.y0 + 120), { modifiers: ['Shift'] });
            const after = await contentSignature(page);
            const delta = boxDelta(before.bbox, after.bbox);

            expect(marquee.count > 20, 'marquee dashed rectangle was not drawn while dragging');
            expect(marqueeProject && boxesClose(marqueeProject, { x0: 120, y0: 100, x1: 840, y1: 620 }, 10),
                `marquee ${JSON.stringify(marqueeProject)} does not follow the pointer`);
            expect(overlay.count > 100, 'marquee did not leave a selection box behind');
            expect(delta && Math.abs(delta.x0) > 0.1 && Math.abs(delta.y0) < 1.5,
                `Shift move did not snap to a 45-degree axis (${JSON.stringify(delta)})`);

            ctx.details.marquee = {
                marqueeProject,
                marqueePixels: marquee.count,
                overlayPixels: overlay.count,
                shiftMove: delta,
            };
            ctx.marqueePixels = marquee.count;
            ctx.shiftMoveDelta = delta;
        },
    }),

    // CHECK 3 - rotation handle: hidden bounds while rotating, Shift snaps to 45 degrees.
    // scratch-paint helper/selection-tools/bounding-box-tool.js:135-139,270-292,
    // helper/selection-tools/rotate-tool.js:34-50.
    paint_rotate_handle: withScenario({
        title: 'Select: rotation handle (box hidden while rotating, Shift 45-degree snap)',
        async run(ctx) {
            const { page, cal, project, expect } = ctx;
            await pressTool(page, 's');
            const centre = project((SEED_RECT.x0 + SEED_RECT.x1) / 2, (SEED_RECT.y0 + SEED_RECT.y1) / 2);
            await page.mouse.click(centre.x, centre.y);
            // Keep clear of DOUBLE_CLICK_MILLIS (select-tool.js:23-25) so the drag below is not a double click.
            await page.waitForTimeout(450);
            await waitFrames(page, 4);

            // The rotation handle sits 20 screen px below the selection's bottom edge
            // (bounding-box-tool.js:277 `offset = Point(0, 20)`, scaled 1/zoom).
            const handle = { x: centre.x, y: project(0, SEED_RECT.y1).y + 20 };
            const before = await contentSignature(page);
            // Rotate 90 degrees: from straight below the centre to straight right of it.
            const middle = { x: centre.x, y: centre.y };
            const target = { x: centre.x + Math.abs(handle.y - middle.y), y: centre.y };
            const peek = await dragAndPeek(page, handle, target, { steps: 14, modifiers: ['Shift'] });
            const overlayDuring = guideStats(peek);
            const after = await contentSignature(page);

            const beforeSize = boxSize(before.bbox);
            const afterSize = boxSize(after.bbox);
            expect(beforeSize && afterSize, 'rotation lost the artwork');
            if (beforeSize && afterSize) {
                expect(Math.abs(afterSize.h - beforeSize.w) < 8 && Math.abs(afterSize.w - beforeSize.h) < 8,
                    `90-degree rotation did not swap width/height (${JSON.stringify([beforeSize, afterSize])})`);
            }
            // Scratch-paint removes the whole bounds path during rotation (bounding-box-tool.js:137).
            expect(overlayDuring.count < 40,
                `selection box/handles stayed visible while rotating (${overlayDuring.count} guide pixels)`);

            const afterPng = await ctx.shot(page, ctx.shotPath && ctx.shotPath('rotated'));
            const overlayAfter = guideStats(afterPng);
            expect(overlayAfter.count > 100, 'selection box did not return after rotating');

            ctx.details.rotate = {
                beforeSize,
                afterSize,
                guidePixelsDuringRotate: overlayDuring.count,
                guidePixelsAfter: overlayAfter.count,
            };
            ctx.rotateSizes = [beforeSize, afterSize];
            ctx.rotateGuideDuring = overlayDuring.count;
        },
    }),

    // CHECK 4 - reshape: anchor handles on the selected path, dragging an anchor.
    // scratch-paint helper/selection-tools/reshape-tool.js:35-49 (TOLERANCE, HANDLE_RADIUS 5.25),
    // helper/selection-tools/point-tool.js:100-130 (drag selected segments).
    paint_reshape_anchor: withScenario({
        title: 'Reshape: anchor points and dragging an anchor',
        async run(ctx) {
            const { page, cal, project, expect } = ctx;
            await pressTool(page, 'a');
            const corner = project(SEED_RECT.x0, SEED_RECT.y0);
            await page.mouse.click(corner.x, corner.y);
            // Keep clear of DOUBLE_CLICK_MILLIS (reshape-tool.js:55-57): a double click deletes the anchor.
            await page.waitForTimeout(450);
            await waitFrames(page, 4);

            const selectedPng = await ctx.shot(page, ctx.shotPath && ctx.shotPath('reshape-selected'));
            const anchors = guideStats(selectedPng);
            const anchorsProject = projectBox(cal, anchors.bbox);
            const before = await contentSignature(page);

            const target = project(SEED_RECT.x0 + 120, SEED_RECT.y0 + 120);
            await drag(page, corner, target, { steps: 10 });
            const after = await contentSignature(page);
            const delta = boxDelta(before.bbox, after.bbox);

            expect(anchors.count > 20, 'reshape did not draw anchor points for the selected path');
            // Anchor handles are r=4 with a 1px stroke (reshape-tool.js:48,92) in screen px.
            expect(anchorsProject && boxesClose(anchorsProject, SEED_RECT, Math.max(8, 11 / cal.zoom)),
                `reshape handles ${JSON.stringify(anchorsProject)} do not cover the path bounds ${JSON.stringify(SEED_RECT)}`);
            expect(delta && Math.abs(delta.x0 - 120) < 8 && Math.abs(delta.y0 - 120) < 8,
                `dragging the corner anchor did not move the corner by (120,120) (${JSON.stringify(delta)})`);

            ctx.details.reshape = { anchorsProject, anchorsPixels: anchors.count, cornerDelta: delta };
            ctx.reshapePixels = anchors.count;
            ctx.reshapeDelta = delta;
        },
    }),

    // CHECK 5 - brush: cursor preview mark and a stroke.
    // scratch-paint helper/blob-tools/blob.js:90-94,158-186 (ellipse preview) +
    // helper/style-path.js:605-616, helper/tools/rect-tool.js (new shape selection).
    paint_brush_cursor_and_stroke: withScenario({
        title: 'Brush: cursor preview mark and a vector stroke',
        async run(ctx) {
            const { page, cal, project, expect } = ctx;
            await pressTool(page, 'b');
            const hover = project(480, 360);
            await page.mouse.move(hover.x + 150, hover.y + 120);
            await waitFrames(page, 3);
            const awayPng = await ctx.shot(page, ctx.shotPath && ctx.shotPath('brush-away'));
            await page.mouse.move(hover.x, hover.y);
            await page.waitForTimeout(150);
            await waitFrames(page, 4);
            const hoverPng = await ctx.shot(page, ctx.shotPath && ctx.shotPath('brush-hover'));

            // The preview mark is the brush colour over the artboard: count changed pixels in a
            // small window around the pointer and their red-channel dominance.
            const window = {
                x: Math.round(hover.x - 30),
                y: Math.round(hover.y - 30),
                w: 60,
                h: 60,
            };
            let changed = 0;
            let coloured = 0;
            for (let y = window.y; y < window.y + window.h; y++) {
                for (let x = window.x; x < window.x + window.w; x++) {
                    const a = pixelAt(awayPng, x, y);
                    const b = pixelAt(hoverPng, x, y);
                    if (Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]) + Math.abs(a[2] - b[2]) > 18) {
                        changed++;
                        if (b[0] > 120 && b[1] < 140) coloured++;
                    }
                }
            }

            const before = await contentSignature(page);
            // Below the seeded rectangle (which ends at project y=480) and inside the artboard.
            await drag(page, project(120, 700), project(840, 700), { steps: 16 });
            const after = await contentSignature(page);
            const grew = boxDelta(before.bbox, after.bbox);

            expect(changed > 8, `brush cursor preview not visible (${changed} changed pixels)`);
            expect(coloured > 3, `brush cursor preview is not drawn in the brush colour (${coloured} pixels)`);
            expect(after.ink > before.ink, 'brush stroke did not add ink');
            expect(grew && grew.x0 < -100 && grew.x1 > 100,
                `brush stroke did not extend 320 project px each way (${JSON.stringify(grew)})`);

            ctx.details.brush = {
                cursorChangedPixels: changed,
                cursorColouredPixels: coloured,
                inkBefore: before.ink,
                inkAfter: after.ink,
                strokeGrowth: grew,
            };
            ctx.brushCursorPixels = changed;
            ctx.brushGrowth = grew;
        },
    }),

    // CHECK 6 - rectangle tool: Shift makes a square, Alt centres the shape.
    // scratch-paint helper/tools/rect-tool.js:92-113, helper/math.js:142-166 (getSquareDimensions),
    // helper/bit-tools/rect-tool.js:129-153 (bitmap equivalents).
    paint_rect_shift_and_alt: withScenario({
        title: 'Rectangle: Shift = square and Alt = centred',
        async run(ctx) {
            const { page, project, expect } = ctx;
            await pressTool(page, 'r');
            const from = project(700, 520);
            const to = project(700 + 160, 520 + 60);
            const before = await contentSignature(page);
            await drag(page, from, to, { steps: 10, modifiers: ['Shift'] });
            const squared = await contentSignature(page);

            // Drag direction is right+down, so the square grows to the right and below the seed:
            // width == height == max(|dx|, |dy|) = 160.
            const squareBox = squared.bbox;
            const squareSize = boxSize(squareBox);
            expect(squareSize && Math.abs(squareSize.w - squareSize.h) <= 3,
                `Shift-drag did not produce a square (${JSON.stringify(squareSize)})`);
            expect(squareBox && Math.abs(squareBox.x1 - 860) <= 10 && Math.abs(squareBox.y1 - 680) <= 10,
                `Shift-drag square is misplaced (${JSON.stringify(squareBox)})`);

            // Alt: the rectangle is centred on the drag origin.
            await pressTool(page, 'r');
            await drag(page, project(200, 100), project(200 + 80, 100 + 40), { steps: 8, modifiers: ['Alt'] });
            const centred = await contentSignature(page);
            const centredBox = centred.bbox;
            expect(centredBox && Math.abs(centredBox.x0 - 160) <= 10 && Math.abs(centredBox.y0 - 80) <= 10,
                `Alt-drag rectangle is not centred on its origin (${JSON.stringify(centredBox)})`);

            ctx.details.rect = {
                inkBefore: before.ink,
                squareSize,
                squareBox,
                centredBox,
            };
            ctx.rectSquare = squareSize;
            ctx.rectCentred = centredBox;
        },
    }),

    // CHECK 7 - bitmap brush and fill.
    // scratch-paint helper/bit-tools/brush-tool.js:53-88 (forEachLinePoint stamps),
    // helper/bit-tools/fill-tool.js:48-63 (floodFillAll on Shift).
    paint_bitmap_brush_and_fill: withScenario({
        title: 'Bitmap: brush stroke and flood fill',
        async run(ctx) {
            const { page, project, expect } = ctx;
            await page.mouse.click(CONVERT_BITMAP_BUTTON.x, CONVERT_BITMAP_BUTTON.y);
            await page.waitForTimeout(500);
            await waitFrames(page, 6);

            await pressTool(page, 'b');
            const before = await contentSignature(page);
            await drag(page, project(300, 200), project(660, 200), { steps: 14 });
            const stroked = await contentSignature(page);
            expect(stroked.format === 'png', `costume did not convert to bitmap (${stroked.format})`);
            expect(stroked.ink > before.ink, 'bitmap brush stroke did not add ink');
            expect(stroked.bbox && stroked.bbox.y0 < 240,
                `bitmap brush stroke did not reach above the seeded rectangle (${JSON.stringify(stroked.bbox)})`);

            await pressTool(page, 'f');
            await page.mouse.click(project(480, 100).x, project(480, 100).y);
            await page.waitForTimeout(400);
            await waitFrames(page, 6);
            const filled = await contentSignature(page);
            expect(filled.ink > stroked.ink * 1.2,
                `bitmap fill did not cover the empty artboard (${stroked.ink} -> ${filled.ink})`);

            await ctx.shot(page, ctx.shotPath && ctx.shotPath('bitmap-filled'));
            expect(filled.ink > 0, 'bitmap fill cleared the costume');

            ctx.details.bitmap = {
                beforeInk: before.ink,
                strokedInk: stroked.ink,
                filledInk: filled.ink,
                strokeBbox: stroked.bbox,
                filledBbox: filled.bbox,
            };
            ctx.bitmapStrokedInk = stroked.ink;
            ctx.bitmapFilledInk = filled.ink;
            ctx.bitmapStrokeBbox = stroked.bbox;
        },
    }),

    // CHECK 8 - zoom buttons and wheel pan.
    // scratch-paint helper/view.js:120-139 (zoomOnFixedPoint, OUTERMOST_ZOOM_LEVEL),
    // containers/scrollable-canvas.jsx:135-165 (wheel pan / ctrl-wheel zoom), helper/view.js:166
    // (resetZoom = 0.5).
    paint_zoom_and_pan: withScenario({
        title: 'Zoom reset/out and wheel pan',
        async run(ctx) {
            const { page, expect } = ctx;
            // Leave fill mode first: its hover preview recolours the artwork while the pointer sits
            // on the canvas (helper/tools/fill-tool.js:120-140).
            await pressTool(page, 's');
            const basePng = ctx.basePng;
            const baseBox = redBbox(basePng);
            expect(baseBox, 'seeded rectangle not visible before zooming');

            await page.mouse.move(520, 430);
            await page.mouse.wheel(0, 40);
            await page.waitForTimeout(200);
            await waitFrames(page, 4);
            const pannedPng = await ctx.shot(page, ctx.shotPath && ctx.shotPath('wheel-pan'));
            const pannedBox = redBbox(pannedPng);
            const panShift = baseBox && pannedBox
                ? { x: pannedBox.x0 - baseBox.x0, y: pannedBox.y0 - baseBox.y0 }
                : null;
            // scrollable-canvas.jsx:158-160 pans project space by delta/zoom, so the drawn shape
            // follows the wheel by exactly `deltaY` screen px (40 here).
            expect(panShift && Math.abs(panShift.y + 40) <= 4,
                `wheel pan did not move the artwork by 40px (${JSON.stringify(panShift)})`);

            await page.mouse.click(ZOOM_RESET_BUTTON.x, ZOOM_RESET_BUTTON.y);
            await page.waitForTimeout(200);
            await page.mouse.click(ZOOM_OUT_BUTTON.x, ZOOM_OUT_BUTTON.y);
            await page.waitForTimeout(250);
            await waitFrames(page, 4);
            const zoomedPng = await ctx.shot(page, ctx.shotPath && ctx.shotPath('zoom-out'));
            const zoomedBox = redBbox(zoomedPng);
            const beforeWidth = baseBox ? baseBox.x1 - baseBox.x0 : 0;
            const zoomedWidth = zoomedBox ? zoomedBox.x1 - zoomedBox.x0 : 0;
            // 0.5 - ZOOM_INCREMENT(0.5) = OUTERMOST_ZOOM_LEVEL 0.333 -> ratio 0.666.
            const ratio = beforeWidth > 0 ? zoomedWidth / beforeWidth : 0;
            expect(Math.abs(ratio - 2 / 3) <= 0.06,
                `zoom out did not use ZOOM_INCREMENT 0.5 from the reset zoom (ratio ${ratio.toFixed(3)})`);

            await page.mouse.click(ZOOM_RESET_BUTTON.x, ZOOM_RESET_BUTTON.y);
            await page.waitForTimeout(200);
            await waitFrames(page, 3);
            const resetPng = await ctx.shot(page, ctx.shotPath && ctx.shotPath('zoom-reset'));
            const resetBox = redBbox(resetPng);
            const resetWidth = resetBox ? resetBox.x1 - resetBox.x0 : 0;
            expect(beforeWidth > 0 && Math.abs(resetWidth - beforeWidth) <= 3,
                `zoom reset did not restore the 0.5 zoom (${beforeWidth} -> ${resetWidth})`);

            ctx.details.zoom = { baseBox, panShift, ratio: round2(ratio), resetWidth };
            ctx.zoomRatio = ratio;
            ctx.panShift = panShift;
        },
    }),
    // CHECK 9 - the selection overlay keeps a constant on-screen size at every zoom.
    // scratch-paint helper/guides.js:9 (strokeWidth = 1 / paper.view.zoom) and
    // helper/selection-tools/bounding-box-tool.js:249-267,277-292 (handles and the rotation offset
    // are all divided by paper.view.zoom). Zooming in must NOT thicken the box, grow the handles or
    // push the rotation handle further away.
    paint_overlay_constant_at_zoom: withScenario({
        title: 'Selection overlay keeps 1px box / 4px handles / 20px rotate offset at 0.5x, 1x, 2x',
        async run(ctx) {
            const { page, expect } = ctx;
            // Re-seed with a small shape so the box, its 8 handles and the rotation handle all stay
            // inside the canvas at 2x zoom.
            await seedCostume(page, SMALL_SEED_SVG);
            await page.mouse.click(ZOOM_RESET_BUTTON.x, ZOOM_RESET_BUTTON.y);
            await page.waitForTimeout(220);
            await waitFrames(page, 4);
            const smallPng = await ctx.shot(page, ctx.shotPath && ctx.shotPath('overlay-base'));
            const smallCal = calibrate(smallPng, SMALL_SEED_RECT);
            expect(smallCal !== null, 'could not calibrate the small seeded shape');
            if (smallCal) Object.assign(ctx.cal, smallCal);
            const cal = ctx.cal;
            const project = (x, y) => projectToPage(cal, x, y);

            await pressTool(page, 's');
            const centre = project((SMALL_SEED_RECT.x0 + SMALL_SEED_RECT.x1) / 2,
                (SMALL_SEED_RECT.y0 + SMALL_SEED_RECT.y1) / 2);
            await page.mouse.click(centre.x, centre.y);
            await page.waitForTimeout(450);
            await waitFrames(page, 4);

            // Measure the overlay in screen px only. Both engines antialias a 1px line at fractional
            // positions, so coverage is measured as "ink weight" (fractional row/column count) rather
            // than a hard pixel count: a 1 CSS px line weighs ~1 px at any zoom, a 2px line weighs ~2.
            const boxBlue = color => color[2] > 140 && color[2] - color[0] > 60 && color[1] > 80;
            const ink = color => {
                // Distance of the pixel from the dark workspace background towards guide blue.
                const lum = (color[0] + color[1] + color[2]) / 3;
                const blueness = Math.max(0, color[2] - color[0] - 30) / 206;
                return lum < 40 ? blueness : blueness * Math.min(1, lum / 90);
            };
            const measure = (png) => {
                // Overall blue extent (box plus handles/shadow).
                let bx0 = Infinity; let by0 = Infinity; let bx1 = -Infinity; let by1 = -Infinity;
                for (let y = PAINT_SCAN.y; y < PAINT_SCAN.y + PAINT_SCAN.h; y++) {
                    for (let x = PAINT_SCAN.x; x < PAINT_SCAN.x + PAINT_SCAN.w; x++) {
                        if (!boxBlue(pixelAt(png, x, y))) continue;
                        if (x < bx0) bx0 = x;
                        if (x > bx1) bx1 = x;
                        if (y < by0) by0 = y;
                        if (y > by1) by1 = y;
                    }
                }
                if (bx0 === Infinity) return null;

                const rowAt = fraction => Math.round(by0 + (by1 - by0) * fraction);
                const colAt = fraction => Math.round(bx0 + (bx1 - bx0) * fraction);

                // Box outline edges: scan rows/columns offset from the mid-point handles.
                // Left edge: leftmost blue in the row at 33% height (the mid-left handle lives at 50%).
                const scanY = rowAt(0.33);
                let boxLeft = null;
                for (let x = bx0; x <= bx1; x++) {
                    if (ink(pixelAt(png, x, scanY)) > 0.15) { boxLeft = x; break; }
                }
                // Bottom edge: lowest blue in the column at 25% width (the rotation stem is centred).
                const scanX = colAt(0.25);
                let boxBottom = null;
                for (let y = by1; y >= by0; y--) {
                    if (ink(pixelAt(png, scanX, y)) > 0.15) { boxBottom = y; break; }
                }
                if (boxLeft === null || boxBottom === null) return null;

                // Left outline weight: summed horizontal ink coverage across the edge.
                let edgeWeight = 0;
                let edgeColumns = 0;
                for (let x = boxLeft - 3; x <= boxLeft + 4; x++) {
                    const weight = ink(pixelAt(png, x, scanY));
                    edgeWeight += weight;
                    if (weight > 0.15) edgeColumns++;
                }

                // Top-middle scale handle: vertical ink extent through the box's horizontal centre
                // (r=4 plus its 1px stroke is ~9 CSS px, far thicker than the 1px outline).
                const midX = colAt(0.5);
                let handleTop = null;
                let handleBottom = null;
                for (let y = by0; y <= by1; y++) {
                    if (ink(pixelAt(png, midX, y)) > 0.15) {
                        handleTop = y;
                        break;
                    }
                }
                // The top-middle handle is the first blue run in that column: measure the whole run.
                if (handleTop !== null) {
                    handleBottom = handleTop;
                    for (let y = handleTop; y <= by1; y++) {
                        if (ink(pixelAt(png, midX, y)) <= 0.15) break;
                        handleBottom = y;
                    }
                }

                // Rotation handle: bottommost ink in the centre column (stem end or arrow below it).
                let rotateEnd = null;
                for (let y = boxBottom; y < Math.min(png.height, boxBottom + 40); y++) {
                    if (ink(pixelAt(png, midX, y)) > 0.15) rotateEnd = y;
                }

                return {
                    boxLeft,
                    boxBottom,
                    edgeWeight: round2(edgeWeight),
                    edgeColumns,
                    handle: handleTop === null ? 0 : handleBottom - handleTop + 1,
                    rotateOffset: rotateEnd === null ? null : rotateEnd - boxBottom,
                };
            };

            const samples = [];
            // Zoom ladder from the outermost level up to 2x. paint-editor.jsx:231-247 steps by
            // ZOOM_INCREMENT (0.5) and view.js:21 clamps at OUTERMOST_ZOOM_LEVEL (0.333).
            const ladder = [
                ['0.333x', [ZOOM_OUT_BUTTON]],
                ['0.5x', [ZOOM_RESET_BUTTON]],
                ['1x', [ZOOM_RESET_BUTTON, ZOOM_IN_BUTTON]],
                ['2x', [ZOOM_RESET_BUTTON, ZOOM_IN_BUTTON, ZOOM_IN_BUTTON]],
            ];
            for (const [label, actions] of ladder) {
                for (const button of actions) {
                    await page.mouse.click(button.x, button.y);
                    await page.waitForTimeout(180);
                }
                await waitFrames(page, 4);
                const png = await ctx.shot(page, ctx.shotPath && ctx.shotPath(`overlay-${label.replace('.', 'p')}`));
                const measurement = measure(png);
                samples.push({ label, ...measurement });
                // Re-derive the mapping so a later scenario step still calibrates.
                const nextCal = calibrate(png, SMALL_SEED_RECT);
                if (nextCal) Object.assign(cal, nextCal);
            }

            for (const sample of samples) {
                expect(sample !== null && sample.edgeWeight !== undefined,
                    `${sample.label}: no selection overlay found`);
                if (!sample || sample.edgeWeight === undefined) continue;
                // helpers/guides.js:9 -> exactly 1 CSS px of ink, at every zoom level.
                expect(sample.edgeWeight >= 0.55 && sample.edgeWeight <= 1.6,
                    `${sample.label}: selection outline weighs ${sample.edgeWeight}px, scratch-paint draws 1px (guides.js:9)`);
                // bounding-box-tool.js:261 -> r=4 circle plus its 1px stroke.
                expect(sample.handle >= 7 && sample.handle <= 13,
                    `${sample.label}: scale handle is ${sample.handle}px, scratch-paint draws ~9px (bounding-box-tool.js:261)`);
                // bounding-box-tool.js:277 -> the stem is 20 CSS px long, independent of zoom.
                expect(sample.rotateOffset !== null && Math.abs(sample.rotateOffset - 20) <= 5,
                    `${sample.label}: rotation handle extends ${sample.rotateOffset}px below the box, offset is 20px (bounding-box-tool.js:277)`);
            }

            ctx.details.overlay = { samples };
            ctx.overlaySamples = samples;
        },
    }),
};

// ---------------------------------------------------------------------------
// Report plumbing
// ---------------------------------------------------------------------------
function checkResult(id, title, pass, details = {}, reason = null) {
    return { id, title, pass: Boolean(pass), reason: pass ? null : reason, details };
}

async function main() {
    const args = parseCliArgs(process.argv);
    await mkdir(args.artifactsDir, { recursive: true });
    const shotFor = kind => (name) => (args.noShots ? null : join(args.artifactsDir, `${kind}-${name}.png`));

    const browser = await chromium.launch(getChromiumLaunchOptions());
    const checks = [];
    const shouldRun = id => !args.checks || args.checks.includes(id);
    const hasRef = !args.noRef && existsSync(join(args.refBuildDir, 'editor.html'));

    try {
        await withStaticSite(args.buildDir, async rwUrl => {
            let refUrl = null;
            if (hasRef) {
                await withStaticSite(args.refBuildDir, async refBaseUrl => {
                    refUrl = new URL('editor.html', refBaseUrl).href;
                    await runAll(rwUrl, refUrl);
                });
            } else {
                await runAll(rwUrl, null);
            }

            async function runAll(rwUrlInner, refUrlInner) {
                let rustWarp = null;
                let reference = null;
                try {
                    rustWarp = await openRustWarp(browser, rwUrlInner);
                    if (refUrlInner) reference = await openReference(browser, refUrlInner);
                } catch (err) {
                    checks.push(checkResult('paint_app_boot', 'Editor boots', false, {}, `boot failed: ${err?.message || err}`));
                    return;
                }
                try {
                    for (const [id, scenario] of Object.entries(SCENARIOS)) {
                        if (!shouldRun(id)) continue;
                        const t0 = Date.now();
                        // Only report page errors raised by this scenario, not earlier ones.
                        const errorMark = rustWarp.diag.pageErrors.length;
                        let result;
                        try {
                            const rwRecord = await runScenario(rustWarp, scenario, shotFor('rustwarp'));
                            if (reference) {
                                const refRecord = await runScenario(reference, scenario, shotFor('reference'));
                                result = compareRecords(id, scenario, refRecord, rwRecord, {
                                    pageErrors: rustWarp.diag.pageErrors.slice(errorMark),
                                });
                            } else {
                                result = checkResult(
                                    id,
                                    scenario.title,
                                    rwRecord.failures.length === 0,
                                    {
                                        rustWarp: { failures: rwRecord.failures, ...rwRecord.details },
                                        calibration: rwRecord.cal,
                                        skippedReference: true,
                                    },
                                    rwRecord.failures.join('; ') || 'RustWarp self-checks only'
                                );
                                if (rwRecord.failures.length === 0) {
                                    result.reason = 'reference build unavailable (set TURBOWARP_BUILD_DIR to compare)';
                                    result.details.note = 'RustWarp self-checks passed; cross-app comparison skipped';
                                }
                            }
                        } catch (err) {
                            result = checkResult(id, scenario.title, false, {}, `threw: ${err?.message || err}`);
                        }
                        result.ms = Date.now() - t0;
                        checks.push(result);
                        console.log(`[${result.pass ? 'PASS' : 'FAIL'}] ${id} (${result.ms}ms)` +
                            (result.pass ? '' : ` - ${result.reason}`));
                    }
                } finally {
                    for (const app of [rustWarp, reference]) {
                        if (app?.context) await app.context.close().catch(() => {});
                    }
                }
            }
        });
    } finally {
        await browser.close();
    }

    const passed = checks.filter(check => check.pass).length;
    const failed = checks.length - passed;
    const report = {
        timestamp: new Date().toISOString(),
        buildDir: args.buildDir,
        refBuildDir: hasRef ? args.refBuildDir : null,
        summary: { total: checks.length, passed, failed },
        checks,
    };
    if (args.outPath) {
        await mkdir(dirname(args.outPath), { recursive: true });
        await writeFile(args.outPath, JSON.stringify(report, null, 2) + '\n');
    }
    console.log(`\nSummary: ${passed}/${checks.length} passed, ${failed} failed.`);
    process.exit(failed === 0 ? 0 : 1);
}

/**
 * Compares one scenario's reference record with the RustWarp record: both the scripted self-checks
 * (pointer -> content/overlay response) and the cross-app content/overlay agreement.
 */
function compareRecords(id, scenario, refRecord, rwRecord, rwDiag) {
    const reasons = [];
    for (const failure of refRecord.failures) reasons.push(`reference: ${failure}`);
    for (const failure of rwRecord.failures) reasons.push(`rustwarp: ${failure}`);

    const content = compareSignatures(refRecord.signature, rwRecord.signature);
    reasons.push(...content.reasons);

    if (refRecord.overlayProject || rwRecord.overlayProject) {
        const overlay = compareOverlays(
            { bbox: refRecord.overlayProject, count: refRecord.details?.select?.overlayPixels ?? 1 },
            { bbox: rwRecord.overlayProject, count: rwRecord.details?.select?.overlayPixels ?? 1 },
            { tolerance: 8 }
        );
        reasons.push(...overlay.reasons);
    }
    if (refRecord.nudgeRatio != null || rwRecord.nudgeRatio != null) {
        if (refRecord.nudgeRatio == null || rwRecord.nudgeRatio == null ||
            Math.abs(refRecord.nudgeRatio - rwRecord.nudgeRatio) > 2) {
            reasons.push(`nudge multiplier ${refRecord.nudgeRatio} != ${rwRecord.nudgeRatio}`);
        }
    }
    if (refRecord.shiftMoveDelta || rwRecord.shiftMoveDelta) {
        const a = refRecord.shiftMoveDelta;
        const b = rwRecord.shiftMoveDelta;
        if (!a || !b || Math.abs(a.x0 - b.x0) > 4 || Math.abs(a.y0 - b.y0) > 4) {
            reasons.push(`Shift-constrained move ${JSON.stringify(a)} != ${JSON.stringify(b)}`);
        }
    }
    if (refRecord.rotateSizes || rwRecord.rotateSizes) {
        const [ra, rb] = refRecord.rotateSizes ?? [];
        const [wa, wb] = rwRecord.rotateSizes ?? [];
        if (!ra || !wa || Math.abs(boxSize(ra)?.w - boxSize(wa)?.w) > 4) {
            reasons.push(`rotation start size ${JSON.stringify(ra)} != ${JSON.stringify(wa)}`);
        }
        if (!rb || !wb || Math.abs(boxSize(rb)?.w - boxSize(wb)?.w) > 8) {
            reasons.push(`rotated size ${JSON.stringify(rb)} != ${JSON.stringify(wb)}`);
        }
        const refGuide = refRecord.rotateGuideDuring ?? 0;
        const rwGuide = rwRecord.rotateGuideDuring ?? 0;
        if (Math.max(refGuide, rwGuide) > 40 && Math.abs(refGuide - rwGuide) > 40) {
            reasons.push(`guide pixels while rotating ${refGuide} != ${rwGuide}`);
        }
    }
    if (refRecord.reshapePixels != null || rwRecord.reshapePixels != null) {
        const a = refRecord.reshapePixels ?? 0;
        const b = rwRecord.reshapePixels ?? 0;
        if (a > 20 !== b > 20) reasons.push(`reshape handles ${a} vs ${b}`);
    }
    if (refRecord.brushCursorPixels != null || rwRecord.brushCursorPixels != null) {
        const a = refRecord.brushCursorPixels ?? 0;
        const b = rwRecord.brushCursorPixels ?? 0;
        if (a > 8 !== b > 8) reasons.push(`brush cursor preview ${a} vs ${b} changed pixels`);
        else if (a > 8 && Math.abs(a - b) > Math.max(20, a * 0.6)) {
            reasons.push(`brush cursor preview size ${a} vs ${b} pixels`);
        }
    }
    if (refRecord.rectSquare || rwRecord.rectSquare) {
        const a = refRecord.rectSquare;
        const b = rwRecord.rectSquare;
        if (!a || !b || Math.abs(a.w - b.w) > 4 || Math.abs(a.h - b.h) > 4) {
            reasons.push(`Shift square size ${JSON.stringify(a)} != ${JSON.stringify(b)}`);
        }
        const ca = refRecord.rectCentred;
        const cb = rwRecord.rectCentred;
        if (!ca || !cb || !boxesClose(ca, cb, 6)) {
            reasons.push(`Alt-centred rectangle ${JSON.stringify(ca)} != ${JSON.stringify(cb)}`);
        }
    }
    if (refRecord.bitmapFilledInk != null || rwRecord.bitmapFilledInk != null) {
        const a = refRecord.bitmapFilledInk ?? 0;
        const b = rwRecord.bitmapFilledInk ?? 0;
        if (Math.abs(a - b) / Math.max(a, 1) > 0.15) {
            reasons.push(`bitmap filled ink ${a} != ${b}`);
        }
        const ba = refRecord.bitmapStrokeBbox;
        const bb = rwRecord.bitmapStrokeBbox;
        if (!ba || !bb || !boxesClose(ba, bb, 8)) {
            reasons.push(`bitmap stroke bounds ${JSON.stringify(ba)} != ${JSON.stringify(bb)}`);
        }
    }
    if (refRecord.overlaySamples || rwRecord.overlaySamples) {
        const a = refRecord.overlaySamples ?? [];
        const b = rwRecord.overlaySamples ?? [];
        if (a.length !== b.length) {
            reasons.push(`overlay zoom samples ${a.length} != ${b.length}`);
        } else {
            for (let i = 0; i < a.length; i++) {
                if (Math.abs(a[i].edgeWeight - b[i].edgeWeight) > 0.7) {
                    reasons.push(`overlay outline weight ${a[i].label}: ${b[i].edgeWeight}px != ${a[i].edgeWeight}px`);
                }
                if (Math.abs(a[i].handle - b[i].handle) > 3) {
                    reasons.push(`overlay handle ${a[i].label}: ${b[i].handle}px != ${a[i].handle}px`);
                }
                if (a[i].rotateOffset != null && b[i].rotateOffset != null &&
                    Math.abs(a[i].rotateOffset - b[i].rotateOffset) > 3) {
                    reasons.push(`overlay rotate offset ${a[i].label}: ${b[i].rotateOffset} != ${a[i].rotateOffset}`);
                }
            }
        }
    }
    if (refRecord.zoomRatio != null || rwRecord.zoomRatio != null) {
        const a = refRecord.zoomRatio ?? 0;
        const b = rwRecord.zoomRatio ?? 0;
        if (Math.abs(a - b) > 0.03) reasons.push(`zoom-out ratio ${a} != ${b}`);
    }
    if (rwDiag && rwDiag.pageErrors.length > 0) {
        reasons.push(`rustwarp page errors: ${rwDiag.pageErrors.slice(0, 2).join(' | ')}`);
    }

    return checkResult(id, scenario.title, reasons.length === 0, {
        reference: { calibration: refRecord.cal, ...refRecord.details, signature: refRecord.signature },
        rustWarp: { calibration: rwRecord.cal, ...rwRecord.details, signature: rwRecord.signature },
    }, reasons.join('; '));
}

main().catch(err => {
    console.error('[verify_paint_tools] fatal error:', err);
    process.exit(2);
});
