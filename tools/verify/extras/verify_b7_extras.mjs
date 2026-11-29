#!/usr/bin/env node
/**
 * Batch 7 Deep Extra Verification Harness for RustWarp
 *
 * Independently verifies critical Batch 7 paint/SVG/font/addon fixes beyond
 * `verify_batches.mjs --suite=batch7`:
 *   1A. 600-<g> nested SVG depth cap (0 WASM stack overflow / 0 pageerrors)
 *   1B. CostumeAsset replace safety (stale selection / active text OOB guard)
 *   2A. Vector XML `font-family="Pixel"` (no inline `style="font-family:..."`)
 *   2B. CJK ("日本語テスト") Vector & Bitmap zero tofu vs Reference width/density
 *   3A. Line tool polyline join/close -> 1 closed <path> (Z) + Fill tool fills it
 *   3B. Line tool does not wipe self.fill when switching directly to Rect tool
 *   3C. Select tool partial marquee touching left edge selects Rect
 *   4A. Reshape Anchor 0 drag on closed Circle stays closed (no Pac-Man rip)
 *   4B. Reshape Pointed on Anchor 1 preserves Anchor 0's outgoing handle
 *   4C. Reshape multi-anchor Shift+Click & drag moves both anchors
 *   4D. Reshape inside <g> group subselects child shape without moving sibling
 *   5A. Cross-mode Vector <-> Bitmap copy/paste
 *   5B. pick-colors-from-stage direct click samples stage color
 *   5C. Bitmap whole-canvas Flip H/V (no selection) mirrors across artboard center
 *   5D. Text tool over selected shape creates <text> instead of moving shape
 *   5E. Color picker popover dismisses on canvas drag
 *
 * Usage:
 *   node verify_b7_extras.mjs [--build <dir>] [--ref <dir>] [--out <jsonPath>] [--no-ref]
 */

import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { withStaticSite } from '../../pixeldiff/static-site.mjs';
import {
    capturePngSafe,
    DEFAULT_BUILD_DIR as DEFAULT_BUILD,
    DEFAULT_OUT_DIR,
    DEFAULT_REF_BUILD_DIR as DEFAULT_REF,
    PNG,
    chromium,
    getChromiumLaunchOptions,
} from '../helpers.mjs';

const { values: cli } = parseArgs({
    options: {
        build: { type: 'string', default: DEFAULT_BUILD },
        ref: { type: 'string', default: DEFAULT_REF },
        out: { type: 'string', default: join(DEFAULT_OUT_DIR, 'b7-extras/report.json') },
        'no-ref': { type: 'boolean', default: false },
    },
});

const VIEWPORT = { width: 1280, height: 720 };
const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';

// Canonical TurboWarp baseline: disable all addons unless a check enables one explicitly
const DISABLED_ADDONS = Object.fromEntries(
    [
        'bitmap-copy',
        'block-cherry-picking',
        'block-switching',
        'block-duplicate',
        'color-picker',
        'disable-paste-offset',
        'drag-drop',
        'editor-searchable-dropdowns',
        'editor-comment-previews',
        'editor-devtools',
        'find-bar',
        'folders',
        'jump-to-def',
        'middle-click-popup',
        'move-to-top-bottom',
        'pause',
        'mute-project',
        'paint-skew',
        'paint-snap',
        'onion-skinning',
        'pick-colors-from-stage',
        'rename-broadcasts',
        'reorder-custom-inputs',
    ].map(id => [id, { enabled: false }])
);

// Exact 1280x720 CSS coordinates (verified against rw-paint & reference scratch-gui)
const UI = {
    tabCode: [48, 74],
    tabCostumes: [148, 74],
    undo: [375, 128],
    group: [456, 128],
    ungroup: [505, 128],
    forward: [570, 128],
    fillBtn: [210, 183],
    outlineBtn: [315, 183],
    outlineWidth: [375, 183],
    vecCopy: [453, 183],
    vecPaste: [501, 183],
    vecDel: [569, 183],
    reshapeCurved: [452, 183],
    reshapePointed: [500, 183],
    fontDropdownVec: [455, 183],
    fontDropdownBit: [330, 170],
    // Bitmap mode top options row (no Outline/Width controls, narrower row)
    bitFillBtn: [210, 170],
    bitCopy: [283, 170],
    bitPaste: [331, 170],
    bitDel: [400, 170],
    bitFlipH: [482, 170],
    bitFlipV: [550, 170],
    // Vector tool grid
    vecTools: {
        select: [188, 260],
        reshape: [260, 260],
        brush: [188, 308],
        eraser: [260, 308],
        fill: [188, 356],
        text: [260, 356],
        line: [188, 404],
        circle: [260, 404],
        rect: [188, 452],
    },
    // Bitmap tool grid (8 tools: Brush, Line, Circle, Rect, Text, Fill, Eraser, Select)
    bitTools: {
        brush: [188, 247],
        line: [260, 247],
        circle: [188, 295],
        rect: [260, 295],
        text: [188, 343],
        fill: [260, 343],
        eraser: [188, 391],
        select: [260, 391],
    },
    zoomReset: [712, 655],
    vecCanvas: { left: 294, top: 238, width: 465, height: 393, cx: 526.5, cy: 434.5 },
    bitCanvas: { left: 294, top: 225, width: 465, height: 406, cx: 526.5, cy: 428.0 },
    stage: { left: 791, top: 93, width: 480, height: 360, cx: 1031, cy: 273 },
    fillPopover: {
        hexInput: [215, 528],
        noFill: [137, 573],
        eyedropper: [260.8, 573],
        sliderX0: 136.8,
        sliderX1: 260.8,
        hueY: 297,
        satY: 361,
        briY: 425,
    },
    outlinePopover: {
        hexInput: [307, 528],
        noFill: [230, 573],
        sliderX0: 232.7,
        sliderX1: 356.7,
        hueY: 297,
    },
};

const svgToScreen = (sx, sy) => [UI.vecCanvas.cx + (sx - 240), UI.vecCanvas.cy + (sy - 180)];

// ---------------------------------------------------------------------------
// Minimal deterministic store-only ZIP builder for synthetic .sb3 fixtures
// ---------------------------------------------------------------------------
const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
        let c = i;
        for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
        t[i] = c >>> 0;
    }
    return t;
})();

function crc32(buf) {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
}

function buildZip(entries) {
    const locals = [];
    const centrals = [];
    let offset = 0;
    for (const { name, data } of entries) {
        const nameBuf = Buffer.from(name, 'utf8');
        const dataBuf = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
        const crc = crc32(dataBuf);
        const local = Buffer.alloc(30 + nameBuf.length);
        local.writeUInt32LE(0x04034b50, 0);
        local.writeUInt16LE(20, 4);
        local.writeUInt16LE(0, 6);
        local.writeUInt16LE(0, 8); // store
        local.writeUInt16LE(0, 10);
        local.writeUInt16LE(0, 12);
        local.writeUInt32LE(crc, 14);
        local.writeUInt32LE(dataBuf.length, 18);
        local.writeUInt32LE(dataBuf.length, 22);
        local.writeUInt16LE(nameBuf.length, 26);
        local.writeUInt16LE(0, 28);
        nameBuf.copy(local, 30);
        locals.push(local, dataBuf);

        const central = Buffer.alloc(46 + nameBuf.length);
        central.writeUInt32LE(0x02014b50, 0);
        central.writeUInt16LE(20, 4);
        central.writeUInt16LE(20, 6);
        central.writeUInt16LE(0, 8);
        central.writeUInt16LE(0, 10);
        central.writeUInt16LE(0, 12);
        central.writeUInt16LE(0, 14);
        central.writeUInt32LE(crc, 16);
        central.writeUInt32LE(dataBuf.length, 20);
        central.writeUInt32LE(dataBuf.length, 24);
        central.writeUInt16LE(nameBuf.length, 28);
        central.writeUInt16LE(0, 30);
        central.writeUInt16LE(0, 32);
        central.writeUInt16LE(0, 34);
        central.writeUInt16LE(0, 36);
        central.writeUInt32LE(0, 38);
        central.writeUInt32LE(offset, 42);
        nameBuf.copy(central, 46);
        centrals.push(central);
        offset += local.length + dataBuf.length;
    }
    const cdBuf = Buffer.concat(centrals);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(0, 4);
    eocd.writeUInt16LE(0, 6);
    eocd.writeUInt16LE(entries.length, 8);
    eocd.writeUInt16LE(entries.length, 10);
    eocd.writeUInt32LE(cdBuf.length, 12);
    eocd.writeUInt32LE(offset, 16);
    eocd.writeUInt16LE(0, 20);
    return Buffer.concat([...locals, cdBuf, eocd]);
}

function buildDeepNestedGSb3(depth = 600) {
    const backdropId = 'cd21514d0531fdffb22204e0ec5ed84a';
    const backdropSvg = '<svg xmlns="http://www.w3.org/2000/svg" width="480" height="360" viewBox="0 0 480 360"><rect width="480" height="360" fill="#ffffff"/></svg>';
    const deepId = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
    const deepSvg =
        '<svg xmlns="http://www.w3.org/2000/svg" width="480" height="360" viewBox="0 0 480 360">' +
        '<g>'.repeat(depth) +
        '<rect x="160" y="120" width="160" height="120" fill="#ff3366" stroke="#000000" stroke-width="2"/>' +
        '</g>'.repeat(depth) +
        '</svg>';
    const projectJson = {
        targets: [
            {
                isStage: true,
                name: 'Stage',
                variables: {},
                lists: {},
                broadcasts: {},
                blocks: {},
                comments: {},
                currentCostume: 0,
                costumes: [
                    {
                        name: 'backdrop1',
                        dataFormat: 'svg',
                        assetId: backdropId,
                        md5ext: `${backdropId}.svg`,
                        rotationCenterX: 240,
                        rotationCenterY: 180,
                    },
                ],
                sounds: [],
                volume: 100,
                layerOrder: 0,
            },
            {
                isStage: false,
                name: 'DeepGroupSprite',
                variables: {},
                lists: {},
                broadcasts: {},
                blocks: {},
                comments: {},
                currentCostume: 0,
                costumes: [
                    {
                        name: `nested_${depth}_g`,
                        dataFormat: 'svg',
                        assetId: deepId,
                        md5ext: `${deepId}.svg`,
                        rotationCenterX: 240,
                        rotationCenterY: 180,
                    },
                ],
                sounds: [],
                volume: 100,
                layerOrder: 1,
                visible: true,
                x: 0,
                y: 0,
                size: 100,
                direction: 90,
                draggable: false,
                rotationStyle: 'all around',
            },
        ],
        monitors: [],
        extensions: [],
        meta: { semver: '3.0.0', vm: '0.2.0', agent: 'rustwarp-verify' },
    };
    return buildZip([
        { name: 'project.json', data: JSON.stringify(projectJson) },
        { name: `${backdropId}.svg`, data: backdropSvg },
        { name: `${deepId}.svg`, data: deepSvg },
    ]);
}

// ---------------------------------------------------------------------------
// Playwright & Image Helpers
// ---------------------------------------------------------------------------
async function launchChromium() {
    return chromium.launch(getChromiumLaunchOptions());
}

async function waitFrames(page, n = 5) {
    await page.evaluate(async count => {
        for (let i = 0; i < count; i++) {
            await new Promise(r => requestAnimationFrame(r));
        }
    }, n);
}

async function openRustWarp(browser, baseUrl, { addons = {} } = {}) {
    const context = await browser.newContext({
        viewport: VIEWPORT,
        deviceScaleFactor: 1,
        locale: 'en',
        timezoneId: 'UTC',
        colorScheme: 'light',
        reducedMotion: 'reduce',
        serviceWorkers: 'block',
    });
    context.setDefaultTimeout(15000);
    const page = await context.newPage();
    const diag = { pageErrors: [], consoleErrors: [] };
    page.on('pageerror', err => diag.pageErrors.push(String(err?.stack || err?.message || err)));
    page.on('console', msg => {
        if (msg.type() === 'error') diag.consoleErrors.push(msg.text());
    });
    await page.addInitScript(storage => {
        localStorage.setItem('tw:language', 'en');
        localStorage.setItem('tw:addons', JSON.stringify(storage));
    }, { ...DISABLED_ADDONS, ...addons });
    // `web/index.html` (`/`) is the player-only homepage since PR #102 (`web/routing.js`);
    // the costume/sound/text checks here all drive the editor document.
    await page.goto(new URL('editor.html', baseUrl).href, { waitUntil: 'domcontentloaded', timeout: 25000 });
    await page.waitForFunction(
        () => {
            const c = document.getElementById('rustwarp-canvas');
            return Boolean(
                window.vm &&
                window.vm.editingTarget &&
                window.rustwarpHost &&
                c && c.width > 0 && c.height > 0
            );
        },
        null,
        { timeout: 25000 }
    );
    await page.waitForTimeout(600);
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
    context.setDefaultTimeout(15000);
    const page = await context.newPage();
    await page.addInitScript(storage => {
        localStorage.setItem('tw:language', 'en');
        localStorage.setItem('tw:addons', JSON.stringify(storage));
    }, DISABLED_ADDONS);
    await page.goto(new URL('editor.html?lang=en', baseUrl).href, { waitUntil: 'domcontentloaded', timeout: 25000 });
    await page.locator('[class*="stage_stage_"] canvas').waitFor({ timeout: 20000 });
    await page.locator('[class*="loader_background_"]').first().waitFor({ state: 'hidden', timeout: 20000 });
    await page.locator('[class*="sprite-selector-item_sprite-name_"]').first().waitFor({ timeout: 15000 });
    await page.evaluate(() => {
        const el = document.querySelector('[class*="gui_page-wrapper_"]');
        const fk = Object.keys(el).find(k => k.startsWith('__reactInternalInstance$'));
        for (let f = el[fk]; f; f = f.return) {
            if (f.memoizedProps?.store?.getState?.().scratchGui) {
                window.__refStore = f.memoizedProps.store;
                window.vm = f.memoizedProps.store.getState().scratchGui.vm;
                return;
            }
        }
    });
    await waitFrames(page, 6);
    return { context, page };
}

async function capturePng(page) {
    return capturePngSafe(page);
}

function getPixel(png, x, y) {
    const ix = Math.max(0, Math.min(png.width - 1, Math.round(x)));
    const iy = Math.max(0, Math.min(png.height - 1, Math.round(y)));
    const idx = (iy * png.width + ix) * 4;
    return [png.data[idx], png.data[idx + 1], png.data[idx + 2], png.data[idx + 3]];
}

function scanRegion(png, rect, predicate) {
    const x0 = Math.max(0, Math.floor(rect.x));
    const y0 = Math.max(0, Math.floor(rect.y));
    const x1 = Math.min(png.width, Math.ceil(rect.x + rect.w));
    const y1 = Math.min(png.height, Math.ceil(rect.y + rect.h));
    let matches = 0;
    let total = 0;
    let minX = Infinity, minY = Infinity, maxX = -1, maxY = -1;
    for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
            const idx = (y * png.width + x) * 4;
            const r = png.data[idx], g = png.data[idx + 1], b = png.data[idx + 2], a = png.data[idx + 3];
            total++;
            if (predicate(r, g, b, a, x, y)) {
                matches++;
                if (x < minX) minX = x;
                if (y < minY) minY = y;
                if (x > maxX) maxX = x;
                if (y > maxY) maxY = y;
            }
        }
    }
    return {
        matches,
        total,
        bbox: matches > 0 ? { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 } : null,
    };
}

function diffRegion(pngA, pngB, rect, threshold = 18) {
    const x0 = Math.max(0, Math.floor(rect.x));
    const y0 = Math.max(0, Math.floor(rect.y));
    const x1 = Math.min(pngA.width, pngB.width, Math.ceil(rect.x + rect.w));
    const y1 = Math.min(pngA.height, pngB.height, Math.ceil(rect.y + rect.h));
    let changed = 0;
    let total = 0;
    for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
            const idx = (y * pngA.width + x) * 4;
            const diff =
                Math.abs(pngA.data[idx] - pngB.data[idx]) +
                Math.abs(pngA.data[idx + 1] - pngB.data[idx + 1]) +
                Math.abs(pngA.data[idx + 2] - pngB.data[idx + 2]);
            total++;
            if (diff > threshold) changed++;
        }
    }
    return { changed, total };
}

/**
 * Analyze glyph diversity across horizontal slices of an ink mask to distinguish
 * real CJK glyphs ("日本語テスト") from repeated identical .notdef tofu boxes.
 */
function analyzeInkSlices(png, bbox, predicate, numSlices = 6) {
    if (!bbox || bbox.w < 12 || bbox.h < 6) {
        return { inkPixels: 0, sliceCounts: [], uniqueProfiles: 0, looksLikeTofu: true };
    }
    const colCounts = new Array(bbox.w).fill(0);
    let inkPixels = 0;
    for (let dx = 0; dx < bbox.w; dx++) {
        for (let dy = 0; dy < bbox.h; dy++) {
            const idx = ((bbox.y + dy) * png.width + (bbox.x + dx)) * 4;
            if (predicate(png.data[idx], png.data[idx + 1], png.data[idx + 2], png.data[idx + 3])) {
                colCounts[dx]++;
                inkPixels++;
            }
        }
    }
    const sliceW = bbox.w / numSlices;
    const sliceCounts = [];
    for (let s = 0; s < numSlices; s++) {
        const s0 = Math.floor(s * sliceW);
        const s1 = Math.floor((s + 1) * sliceW);
        let sum = 0;
        for (let x = s0; x < s1; x++) sum += colCounts[x];
        sliceCounts.push(sum);
    }
    const mean = sliceCounts.reduce((a, b) => a + b, 0) / numSlices;
    const variance = sliceCounts.reduce((acc, v) => acc + (v - mean) ** 2, 0) / numSlices;
    const cv = mean > 0 ? Math.sqrt(variance) / mean : 0;
    // Tofu boxes for 6 characters have nearly identical pixel counts per slice (cv < 0.04)
    // OR have hollow interior (top/bottom row full, middle rows only 2 vertical edges).
    return {
        inkPixels,
        width: bbox.w,
        height: bbox.h,
        density: Number((inkPixels / (bbox.w * bbox.h)).toFixed(4)),
        sliceCounts,
        sliceCv: Number(cv.toFixed(4)),
        looksLikeTofu: inkPixels < 80 || cv < 0.035,
    };
}

async function drag(page, x1, y1, x2, y2, { steps = 10, modifiers = [] } = {}) {
    for (const m of modifiers) await page.keyboard.down(m);
    await page.mouse.move(x1, y1);
    await waitFrames(page, 2);
    await page.mouse.down();
    await waitFrames(page, 2);
    await page.mouse.move(x2, y2, { steps });
    await waitFrames(page, 2);
    await page.mouse.up();
    for (const m of [...modifiers].reverse()) await page.keyboard.up(m);
    await waitFrames(page, 5);
    await page.waitForTimeout(120);
}

let uniqueSvgCounter = 0;

/**
 * Cleanly load an SVG into costume 0 via Code tab -> updateSvg -> Costumes tab
 * so rw-paint fully resets document/view/selection/undo and zoom is 0.5 (1:1 SVG->screen).
 */
async function loadCleanVectorSvg(page, svg, rcx = 240, rcy = 180) {
    uniqueSvgCounter++;
    const taggedSvg = svg.replace('</svg>', `<!-- rw_v_${uniqueSvgCounter} --></svg>`);
    await page.mouse.click(...UI.tabCode);
    await waitFrames(page, 5);
    await page.evaluate(
        ({ s, cx, cy }) => {
            const vm = window.vm;
            const target = vm.editingTarget;
            target.setCostume(0);
            vm.updateSvg(0, s, cx, cy);
            vm.emitTargetsUpdate();
        },
        { s: taggedSvg, cx: rcx, cy: rcy }
    );
    await waitFrames(page, 5);
    await page.mouse.click(...UI.tabCostumes);
    await page.waitForTimeout(350);
    await waitFrames(page, 6);
    await page.mouse.click(...UI.zoomReset);
    await waitFrames(page, 4);
}

/**
 * Load a clean blank vector costume (0x0) and reset zoom to 0.5.
 */
async function resetBlankVector(page) {
    uniqueSvgCounter++;
    const svg = `<svg version="1.1" xmlns="http://www.w3.org/2000/svg" width="0" height="0" viewBox="0,0,0,0"><!-- blank_${uniqueSvgCounter} --></svg>`;
    await page.mouse.click(...UI.tabCode);
    await waitFrames(page, 4);
    await page.evaluate(s => {
        const vm = window.vm;
        vm.editingTarget.setCostume(0);
        vm.updateSvg(0, s, 0, 0);
        vm.emitTargetsUpdate();
    }, svg);
    await waitFrames(page, 5);
    await page.mouse.click(...UI.tabCostumes);
    await page.waitForTimeout(320);
    await waitFrames(page, 6);
    await page.mouse.click(...UI.zoomReset);
    await waitFrames(page, 4);
}

async function getCurrentCostumeSvg(page) {
    await waitFrames(page, 5);
    await page.waitForTimeout(160);
    return page.evaluate(() => {
        const t = window.vm.editingTarget;
        const c = t.sprite.costumes[t.currentCostume];
        const raw = c?.asset?.data;
        return {
            index: t.currentCostume,
            name: c?.name,
            dataFormat: c?.dataFormat,
            rotationCenterX: c?.rotationCenterX,
            rotationCenterY: c?.rotationCenterY,
            size: c?.size,
            svg: c?.dataFormat === 'svg' && raw ? new TextDecoder().decode(raw) : '',
        };
    });
}

async function setColorHex(page, field, hex) {
    const btn = field === 'fill' ? UI.fillBtn : UI.outlineBtn;
    const pop = field === 'fill' ? UI.fillPopover : UI.outlinePopover;
    await page.mouse.click(...btn);
    await waitFrames(page, 4);
    if (hex === 'none') {
        await page.mouse.click(...pop.noFill);
        await waitFrames(page, 3);
    } else {
        await page.mouse.click(...pop.hexInput, { clickCount: 3 });
        await page.keyboard.press(`${MOD}+a`);
        await page.keyboard.type(hex);
        await page.keyboard.press('Enter');
        await waitFrames(page, 3);
    }
    // Close popover by clicking top header area (safe, never draws)
    await page.mouse.click(740, 200);
    await waitFrames(page, 4);
}

async function setOutlineWidth(page, width) {
    await page.mouse.click(...UI.outlineWidth, { clickCount: 3 });
    await page.keyboard.press(`${MOD}+a`);
    await page.keyboard.type(String(width));
    await page.keyboard.press('Enter');
    await waitFrames(page, 3);
}

async function addSvgCostume(page, name, svg, rcx = 240, rcy = 180) {
    return page.evaluate(
        async ({ name, svg, rcx, rcy }) => {
            const vm = window.vm;
            const storage = vm.runtime.storage;
            const bytes = new TextEncoder().encode(svg);
            const asset = storage.createAsset(
                storage.AssetType.ImageVector,
                storage.DataFormat.SVG,
                bytes,
                null,
                true
            );
            await vm.addCostume(`${asset.assetId}.svg`, {
                name,
                dataFormat: 'svg',
                asset,
                assetId: asset.assetId,
                md5: `${asset.assetId}.svg`,
                rotationCenterX: rcx,
                rotationCenterY: rcy,
            });
            return vm.editingTarget.sprite.costumes.length - 1;
        },
        { name, svg, rcx, rcy }
    );
}

async function addPngCostume(page, name, width, height, drawBody, rcx, rcy, bitmapResolution = 2) {
    return page.evaluate(
        async ({ name, width, height, drawBody, rcx, rcy, bitmapResolution }) => {
            const vm = window.vm;
            const storage = vm.runtime.storage;
            const cv = document.createElement('canvas');
            cv.width = width;
            cv.height = height;
            const ctx = cv.getContext('2d');
            if (drawBody) {
                new Function('ctx', 'width', 'height', drawBody)(ctx, width, height);
            }
            const blob = await new Promise(r => cv.toBlob(r, 'image/png'));
            const bytes = new Uint8Array(await blob.arrayBuffer());
            const asset = storage.createAsset(
                storage.AssetType.ImageBitmap,
                storage.DataFormat.PNG,
                bytes,
                null,
                true
            );
            await vm.addCostume(`${asset.assetId}.png`, {
                name,
                dataFormat: 'png',
                bitmapResolution,
                asset,
                assetId: asset.assetId,
                md5: `${asset.assetId}.png`,
                rotationCenterX: rcx,
                rotationCenterY: rcy,
            });
            return vm.editingTarget.sprite.costumes.length - 1;
        },
        { name, width, height, drawBody, rcx, rcy, bitmapResolution }
    );
}

async function selectCostumeIndex(page, index) {
    // Switch via Code tab -> setCostume -> Costumes tab so rw-paint cleanly reloads that costume
    await page.mouse.click(...UI.tabCode);
    await waitFrames(page, 4);
    await page.evaluate(idx => {
        window.vm.editingTarget.setCostume(idx);
        window.vm.emitTargetsUpdate();
    }, index);
    await waitFrames(page, 4);
    await page.mouse.click(...UI.tabCostumes);
    await page.waitForTimeout(350);
    await waitFrames(page, 6);
    await page.mouse.click(...UI.zoomReset);
    await waitFrames(page, 4);
}

async function readBitmapPixels(page, costumeIndex = null, sampleArtboardPts = []) {
    await waitFrames(page, 5);
    await page.waitForTimeout(160);
    return page.evaluate(
        async ({ costumeIndex, sampleArtboardPts }) => {
            const t = window.vm.editingTarget;
            const idx = costumeIndex ?? t.currentCostume;
            const c = t.sprite.costumes[idx];
            if (!c || c.dataFormat !== 'png') {
                return { dataFormat: c?.dataFormat ?? null, error: 'not png' };
            }
            const img = new Image();
            img.src = c.asset.encodeDataURI();
            await img.decode();
            const cv = document.createElement('canvas');
            cv.width = img.naturalWidth;
            cv.height = img.naturalHeight;
            const ctx = cv.getContext('2d');
            ctx.drawImage(img, 0, 0);
            const data = ctx.getImageData(0, 0, cv.width, cv.height).data;
            let nonZero = 0;
            let redPixels = 0;
            let bluePixels = 0;
            let darkPixels = 0;
            let minX = Infinity, minY = Infinity, maxX = -1, maxY = -1;
            for (let y = 0; y < cv.height; y++) {
                for (let x = 0; x < cv.width; x++) {
                    const i = (y * cv.width + x) * 4;
                    const r = data[i], g = data[i + 1], b = data[i + 2], a = data[i + 3];
                    if (a > 10) {
                        nonZero++;
                        if (x < minX) minX = x;
                        if (y < minY) minY = y;
                        if (x > maxX) maxX = x;
                        if (y > maxY) maxY = y;
                        if (r > 180 && g < 60 && b < 60) redPixels++;
                        if (b > 180 && r < 60 && g < 60) bluePixels++;
                        if (r < 120 && g < 120 && b < 120 && a > 40) darkPixels++;
                    }
                }
            }
            const res = c.bitmapResolution || 2;
            // Artboard is 960x720 at bitmapResolution=2 (center 480,360)
            const scale = 2 / res;
            const artX0 = 480 - c.rotationCenterX * scale;
            const artY0 = 360 - c.rotationCenterY * scale;
            const samples = {};
            for (const [label, ax, ay] of sampleArtboardPts) {
                const px = Math.round((ax - artX0) / scale);
                const py = Math.round((ay - artY0) / scale);
                if (px < 0 || py < 0 || px >= cv.width || py >= cv.height) {
                    samples[label] = [0, 0, 0, 0];
                } else {
                    const i = (py * cv.width + px) * 4;
                    samples[label] = [data[i], data[i + 1], data[i + 2], data[i + 3]];
                }
            }
            // Slice counts across ink bbox for tofu analysis
            let sliceCounts = [];
            let sliceCv = 0;
            if (nonZero > 0 && maxX >= minX && maxY >= minY) {
                const bw = maxX - minX + 1;
                const bh = maxY - minY + 1;
                const numSlices = 6;
                const sliceW = bw / numSlices;
                for (let s = 0; s < numSlices; s++) {
                    const sx0 = minX + Math.floor(s * sliceW);
                    const sx1 = minX + Math.floor((s + 1) * sliceW);
                    let cnt = 0;
                    for (let y = minY; y <= maxY; y++) {
                        for (let x = sx0; x < sx1; x++) {
                            if (data[(y * cv.width + x) * 4 + 3] > 30) cnt++;
                        }
                    }
                    sliceCounts.push(cnt);
                }
                const mean = sliceCounts.reduce((a, b) => a + b, 0) / numSlices;
                const variance = sliceCounts.reduce((acc, v) => acc + (v - mean) ** 2, 0) / numSlices;
                sliceCv = mean > 0 ? Number((Math.sqrt(variance) / mean).toFixed(4)) : 0;
            }
            const bbox = nonZero > 0 ? { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 } : null;
            return {
                dataFormat: c.dataFormat,
                naturalWidth: cv.width,
                naturalHeight: cv.height,
                rotationCenterX: c.rotationCenterX,
                rotationCenterY: c.rotationCenterY,
                bitmapResolution: res,
                nonZero,
                redPixels,
                bluePixels,
                darkPixels,
                bbox,
                density: bbox ? Number((nonZero / (bbox.w * bbox.h)).toFixed(4)) : 0,
                sliceCounts,
                sliceCv,
                samples,
            };
        },
        { costumeIndex, sampleArtboardPts }
    );
}

/**
 * Parse SVG path `d` attribute into structured absolute commands (M, L, C, Z).
 */
function parsePathCommands(d) {
    if (!d) return [];
    const tokens = d.match(/[a-zA-Z]|[-+]?(?:\d*\.\d+|\d+)(?:[eE][-+]?\d+)?/g) || [];
    const cmds = [];
    let i = 0;
    let curCmd = null;
    let cx = 0, cy = 0, sx = 0, sy = 0;
    const nextNum = () => Number(tokens[i++]);
    while (i < tokens.length) {
        if (/^[a-zA-Z]$/.test(tokens[i])) {
            curCmd = tokens[i++];
            if (curCmd === 'Z' || curCmd === 'z') {
                cmds.push({ cmd: 'Z' });
                cx = sx;
                cy = sy;
                continue;
            }
        }
        if (curCmd === 'M' || curCmd === 'm') {
            const x = nextNum(), y = nextNum();
            cx = curCmd === 'm' ? cx + x : x;
            cy = curCmd === 'm' ? cy + y : y;
            sx = cx; sy = cy;
            cmds.push({ cmd: 'M', x: cx, y: cy });
            curCmd = curCmd === 'm' ? 'l' : 'L';
        } else if (curCmd === 'L' || curCmd === 'l') {
            const x = nextNum(), y = nextNum();
            cx = curCmd === 'l' ? cx + x : x;
            cy = curCmd === 'l' ? cy + y : y;
            cmds.push({ cmd: 'L', x: cx, y: cy });
        } else if (curCmd === 'H' || curCmd === 'h') {
            const x = nextNum();
            cx = curCmd === 'h' ? cx + x : x;
            cmds.push({ cmd: 'L', x: cx, y: cy });
        } else if (curCmd === 'V' || curCmd === 'v') {
            const y = nextNum();
            cy = curCmd === 'v' ? cy + y : y;
            cmds.push({ cmd: 'L', x: cx, y: cy });
        } else if (curCmd === 'C' || curCmd === 'c') {
            const x1 = nextNum(), y1 = nextNum(), x2 = nextNum(), y2 = nextNum(), x = nextNum(), y = nextNum();
            const c1x = curCmd === 'c' ? cx + x1 : x1;
            const c1y = curCmd === 'c' ? cy + y1 : y1;
            const c2x = curCmd === 'c' ? cx + x2 : x2;
            const c2y = curCmd === 'c' ? cy + y2 : y2;
            cx = curCmd === 'c' ? cx + x : x;
            cy = curCmd === 'c' ? cy + y : y;
            cmds.push({ cmd: 'C', x1: c1x, y1: c1y, x2: c2x, y2: c2y, x: cx, y: cy });
        } else {
            // Skip unsupported/unexpected token safely
            i++;
        }
    }
    return cmds;
}

async function inspectSvgElements(page, svg) {
    return page.evaluate(svgText => {
        const doc = new DOMParser().parseFromString(svgText || '', 'image/svg+xml');
        const root = doc.documentElement;
        const parseStyle = str => {
            const map = {};
            for (const part of (str || '').split(';')) {
                const idx = part.indexOf(':');
                if (idx > 0) map[part.slice(0, idx).trim()] = part.slice(idx + 1).trim();
            }
            return map;
        };
        const getWorldMatrix = el => {
            // Use the SVG transform list so unitless translations and rotations about a point parse correctly.
            let matrix = new DOMMatrix();
            for (let cur = el; cur; cur = cur.parentElement) {
                const transforms = cur.transform?.baseVal;
                if (!transforms?.numberOfItems) continue;
                let local = new DOMMatrix();
                for (let i = 0; i < transforms.numberOfItems; i++) {
                    local = local.multiply(transforms.getItem(i).matrix);
                }
                matrix = local.multiply(matrix);
            }
            return [matrix.a, matrix.b, matrix.c, matrix.d, matrix.e, matrix.f];
        };
        const paths = [...doc.querySelectorAll('path')].map(el => {
            const d = el.getAttribute('d') || '';
            const style = el.getAttribute('style') || '';
            const sm = parseStyle(style);
            return {
                d,
                hasCloseZ: /[zZ]\s*$/.test(d.trim()),
                fillAttr: el.getAttribute('fill'),
                strokeAttr: el.getAttribute('stroke'),
                style,
                effectiveFill: sm.fill ?? el.getAttribute('fill'),
                effectiveStroke: sm.stroke ?? el.getAttribute('stroke'),
                transform: el.getAttribute('transform') || '',
                worldMatrix: getWorldMatrix(el),
            };
        });
        const rects = [...doc.querySelectorAll('rect')].map(el => {
            const style = el.getAttribute('style') || '';
            const sm = parseStyle(style);
            return {
                x: Number(el.getAttribute('x') ?? 0),
                y: Number(el.getAttribute('y') ?? 0),
                width: Number(el.getAttribute('width') ?? 0),
                height: Number(el.getAttribute('height') ?? 0),
                fillAttr: el.getAttribute('fill'),
                style,
                effectiveFill: sm.fill ?? el.getAttribute('fill'),
                transform: el.getAttribute('transform') || '',
            };
        });
        const circles = [...doc.querySelectorAll('circle')].map(el => ({
            cx: Number(el.getAttribute('cx') ?? 0),
            cy: Number(el.getAttribute('cy') ?? 0),
            r: Number(el.getAttribute('r') ?? 0),
            effectiveFill: parseStyle(el.getAttribute('style')).fill ?? el.getAttribute('fill'),
            transform: el.getAttribute('transform') || '',
            worldMatrix: getWorldMatrix(el),
        }));
        const texts = [...doc.querySelectorAll('text')].map(el => ({
            text: el.textContent || '',
            fontFamilyAttr: el.getAttribute('font-family'),
            style: el.getAttribute('style') || '',
            hasStyleFontFamily: /font-family\s*:/i.test(el.getAttribute('style') || ''),
            fillAttr: el.getAttribute('fill'),
            transform: el.getAttribute('transform') || '',
        }));
        const images = [...doc.querySelectorAll('image')].map(el => ({
            href: el.getAttribute('href') || el.getAttribute('xlink:href') || '',
            width: el.getAttribute('width'),
            height: el.getAttribute('height'),
        }));
        const groups = [...doc.querySelectorAll('g')].map(el => ({
            transform: el.getAttribute('transform') || '',
            childTags: [...el.children].map(c => c.tagName),
        }));
        return {
            viewBox: root?.getAttribute?.('viewBox') || null,
            width: root?.getAttribute?.('width') || null,
            height: root?.getAttribute?.('height') || null,
            paths,
            rects,
            circles,
            texts,
            images,
            groups,
        };
    }, svg);
}

function checkResult(id, title, pass, details = {}, reason = null) {
    return { id, title, pass: Boolean(pass), reason: pass ? null : reason, details };
}

function isRedPaint(val) {
    if (!val) return false;
    const s = val.trim().toLowerCase();
    return /^#ff0000$|^#f[ef]0[0-9a-f]0[0-9a-f]$|^rgb\(\s*25[0-5]\s*,\s*[0-9]\s*,\s*[0-9]\s*\)$/.test(s);
}

function isCyanPaint(val) {
    if (!val) return false;
    const s = val.trim().toLowerCase();
    const hex = /^#([0-9a-f]{6})$/.exec(s);
    if (hex) {
        const n = parseInt(hex[1], 16);
        const r = (n >> 16) & 0xff, g = (n >> 8) & 0xff, b = n & 0xff;
        return r < 45 && g > 170 && b > 220;
    }
    const rgb = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/.exec(s);
    if (rgb) {
        return Number(rgb[1]) < 45 && Number(rgb[2]) > 170 && Number(rgb[3]) > 220;
    }
    return false;
}

// ---------------------------------------------------------------------------
// Reference CJK Baseline Measurement (Reference TurboWarp if available)
// ---------------------------------------------------------------------------
async function measureReferenceCjk(browser, refUrl) {
    if (!refUrl) return null;
    const { context, page } = await openReference(browser, refUrl);
    try {
        // Switch to Costumes tab
        await page.locator('[role="tab"]').nth(1).click();
        await page.locator('[class*="paper-canvas_paper-canvas_"]').waitFor({ timeout: 15000 });
        await waitFrames(page, 6);

        // 1. Vector CJK on white-backed costume
        const whiteSvg = '<svg xmlns="http://www.w3.org/2000/svg" width="480" height="360" viewBox="0 0 480 360"><rect x="0" y="0" width="480" height="360" fill="#ffffff"/></svg>';
        await page.evaluate(async s => {
            const vm = window.vm;
            vm.editingTarget.setCostume(0);
            await vm.updateSvg(0, s, 240, 180);
            vm.emitTargetsUpdate();
        }, whiteSvg);
        await waitFrames(page, 6);
        await page.mouse.click(...UI.zoomReset);
        await waitFrames(page, 4);

        // Select Text tool in Reference (index 5)
        await page.locator('[class*="tool-select-base_mod-tool-select_"]').nth(5).click();
        await waitFrames(page, 4);
        // Set Fill to #000000 via brightness slider or click text directly with default purple (#9966ff) — use default purple or set brightness=0!
        // Place text above the center crosshair (y=434.5) so only text glyphs are in scan region!
        await page.mouse.click(355, 385);
        await waitFrames(page, 4);
        await page.keyboard.insertText('日本語テスト');
        await waitFrames(page, 4);
        await page.mouse.click(720, 260);
        await waitFrames(page, 6);
        await page.mouse.click(720, 260); // deselect handles so only glyph ink is measured!
        await waitFrames(page, 6);
        const refVecPng = await capturePng(page);
        const vecPred = (r, g, b) => r < 220 || g < 220 || b < 220;
        const refVecScan = scanRegion(refVecPng, { x: 325, y: 345, w: 380, h: 72 }, vecPred);
        const refVecMetrics = analyzeInkSlices(refVecPng, refVecScan.bbox, vecPred, 6);

        // 2. Bitmap CJK on blank bitmap costume
        const bitIdx = await addPngCostume(page, 'ref_cjk_bit', 4, 4, '', 2, 2, 2);
        await page.evaluate(idx => {
            window.vm.editingTarget.setCostume(idx);
            window.vm.emitTargetsUpdate();
        }, bitIdx);
        await page.locator('[class*="selector_list-item_"]').last().click();
        await waitFrames(page, 6);
        await page.mouse.click(...UI.zoomReset);
        await waitFrames(page, 4);
        // Bitmap Text tool in Reference is index 4
        await page.locator('[class*="tool-select-base_mod-tool-select_"]').nth(4).click();
        await waitFrames(page, 4);
        await page.mouse.click(380, 420);
        await waitFrames(page, 4);
        await page.keyboard.insertText('日本語テスト');
        await waitFrames(page, 4);
        await page.mouse.click(720, 260);
        await waitFrames(page, 5);
        await page.mouse.click(720, 260);
        await waitFrames(page, 6);
        const refBitMetrics = await readBitmapPixels(page, bitIdx);

        return {
            source: 'reference-turbowarp',
            vector: refVecMetrics,
            bitmap: {
                naturalWidth: refBitMetrics.naturalWidth,
                naturalHeight: refBitMetrics.naturalHeight,
                inkPixels: refBitMetrics.nonZero,
                width: refBitMetrics.bbox?.w ?? 0,
                height: refBitMetrics.bbox?.h ?? 0,
                density: refBitMetrics.density,
                sliceCv: refBitMetrics.sliceCv,
            },
        };
    } finally {
        await context.close();
    }
}

// ---------------------------------------------------------------------------
// Check Runners
// ---------------------------------------------------------------------------

// 1A: 600-<g> Nested SVG Depth Cap
async function runCheck1A(browser, rwUrl) {
    const { context, page, diag } = await openRustWarp(browser, rwUrl);
    try {
        const sb3Buf = buildDeepNestedGSb3(600);
        await page.locator('#project-file').setInputFiles({
            name: 'nested_600_g.sb3',
            mimeType: 'application/x.scratch.sb3',
            buffer: sb3Buf,
        });
        await page.waitForTimeout(900);
        await waitFrames(page, 8);

        // Ensure sprite is selected and open Costumes tab
        const loadedSprite = await page.evaluate(() => {
            const sp = window.vm.runtime.targets.find(t => !t.isStage);
            if (sp) {
                window.vm.setEditingTarget(sp.id);
                window.vm.emitTargetsUpdate();
            }
            return {
                spriteName: sp?.getName?.() ?? null,
                costumeName: sp?.sprite?.costumes?.[0]?.name ?? null,
                svgLen: sp?.sprite?.costumes?.[0]?.asset?.data?.length ?? 0,
            };
        });
        await waitFrames(page, 5);
        await page.mouse.click(...UI.tabCostumes);
        await page.waitForTimeout(800);
        await waitFrames(page, 10);

        // Verify WASM is still alive by interacting with paint toolbar & canvas
        let wasmAlive = true;
        try {
            await page.mouse.click(...UI.vecTools.rect);
            await waitFrames(page, 4);
            await drag(page, 480, 390, 560, 460);
            await waitFrames(page, 6);
        } catch {
            wasmAlive = false;
        }
        const afterErrors = [...diag.pageErrors];
        const stackOverflowErrors = [...diag.pageErrors, ...diag.consoleErrors].filter(e =>
            /stack|overflow|unreachable|panicked|RuntimeError|memory access/i.test(e)
        );
        const pass =
            loadedSprite.spriteName === 'DeepGroupSprite' &&
            diag.pageErrors.length === 0 &&
            stackOverflowErrors.length === 0 &&
            wasmAlive;
        const reasons = [];
        if (loadedSprite.spriteName !== 'DeepGroupSprite') reasons.push('600-<g> .sb3 did not load DeepGroupSprite');
        if (diag.pageErrors.length > 0) reasons.push(`pageErrors (${diag.pageErrors.length}): ${diag.pageErrors[0].slice(0, 160)}`);
        if (stackOverflowErrors.length > 0) reasons.push(`WASM/stack error: ${stackOverflowErrors[0].slice(0, 160)}`);
        if (!wasmAlive) reasons.push('WASM unresponsive after opening 600-<g> costume');
        return checkResult(
            'b7_extra_1a_deep_600_g_svg_cap',
            'P0: 600-<g> nested SVG .sb3 loads in Costumes tab with 0 WASM stack overflow / pageerrors',
            pass,
            { loadedSprite, wasmAlive, pageErrorCount: diag.pageErrors.length, pageErrors: afterErrors.slice(0, 3), consoleErrorCount: diag.consoleErrors.length },
            reasons.join('; ') || null
        );
    } finally {
        await context.close();
    }
}

// 1B: CostumeAsset Replace Safety (stale self.selection / self.text OOB panic)
async function runCheck1B(browser, rwUrl) {
    const { context, page, diag } = await openRustWarp(browser, rwUrl);
    try {
        const threeItemSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="480" height="360" viewBox="0 0 480 360">
            <rect x="60" y="120" width="80" height="80" fill="#ff0000"/>
            <rect x="190" y="120" width="80" height="80" fill="#00cc00"/>
            <rect x="320" y="120" width="80" height="80" fill="#0000ff"/>
        </svg>`;
        const oneItemSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="480" height="360" viewBox="0 0 480 360">
            <rect x="190" y="120" width="100" height="100" fill="#9966ff"/>
        </svg>`;

        await loadCleanVectorSvg(page, threeItemSvg);
        // Select item index 2 (blue rect at SVG 360, 160)
        await page.mouse.click(...UI.vecTools.select);
        await waitFrames(page, 3);
        await page.mouse.click(...svgToScreen(360, 160));
        await waitFrames(page, 5);

        // Now trigger CostumeAsset replacement with a 1-item SVG WHILE staying on Costumes tab (stale selection=[2]!)
        await page.evaluate(s => {
            const vm = window.vm;
            vm.updateSvg(vm.editingTarget.currentCostume, s, 240, 180);
            vm.emitTargetsUpdate();
        }, oneItemSvg);
        await page.waitForTimeout(400);
        await waitFrames(page, 10);

        // Exercise toolbar actions (Ungroup, Forward, Delete) that inspect self.selection
        await page.mouse.click(...UI.ungroup);
        await waitFrames(page, 4);
        await page.mouse.click(...UI.forward);
        await waitFrames(page, 4);

        // Part 2: Active text editing on item index 2 -> replace with 1-item SVG -> click Group
        const threeWithTextSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="480" height="360" viewBox="0 0 480 360">
            <rect x="60" y="120" width="60" height="60" fill="#ff0000"/>
            <rect x="150" y="120" width="60" height="60" fill="#00cc00"/>
            <text x="260" y="180" font-size="40" font-family="Sans Serif" fill="#0000ff"><tspan x="260" dy="0">TEXT2</tspan></text>
        </svg>`;
        await loadCleanVectorSvg(page, threeWithTextSvg);
        await page.mouse.click(...UI.vecTools.text);
        await waitFrames(page, 3);
        await page.mouse.click(...svgToScreen(300, 168));
        await waitFrames(page, 4);
        await page.evaluate(s => {
            const vm = window.vm;
            vm.updateSvg(vm.editingTarget.currentCostume, s, 240, 180);
            vm.emitTargetsUpdate();
        }, oneItemSvg + '<!-- r2 -->');
        await page.waitForTimeout(400);
        await waitFrames(page, 8);
        await page.mouse.click(...UI.group);
        await waitFrames(page, 5);

        const pass = diag.pageErrors.length === 0;
        return checkResult(
            'b7_extra_1b_costume_asset_replace_safety',
            'P0: CostumeAsset replacement clears stale selection/text with 0 WASM OOB panics',
            pass,
            { pageErrorCount: diag.pageErrors.length, pageErrors: diag.pageErrors.slice(0, 3), consoleErrorCount: diag.consoleErrors.length },
            pass ? null : `WASM/page error after CostumeAsset replace: ${diag.pageErrors[0]?.slice(0, 200)}`
        );
    } finally {
        await context.close();
    }
}

// 2A: Vector XML font-family="Pixel" (not style="font-family:...")
async function runCheck2A(browser, rwUrl) {
    const { context, page, diag } = await openRustWarp(browser, rwUrl);
    try {
        await resetBlankVector(page);
        await page.mouse.click(...UI.vecTools.text);
        await waitFrames(page, 4);

        // Step 1: Create text with default font, then switch font dropdown to Pixel while editing/selected
        // (This specifically exercises editor.commit_font / replace_text / apply_property!)
        await page.mouse.click(440, 390);
        await waitFrames(page, 4);
        await page.keyboard.type('PIXEL1');
        await waitFrames(page, 4);

        // Open font dropdown (455, 183) and click Pixel (index 5: Sans Serif, Serif, Handwriting, Marker, Curly, Pixel)
        // Popup opens below y=199 with 4px inner margin; each row is 36px + ~3px spacing -> scan or use exact center:
        // Let's compute dynamically from dropdown bottom: row i center ~ 202 + i * 36 + 18 => Pixel (i=5) ~ 400!
        // Even better: check telemetry or click inside dropdown after measuring popup bbox via diff!
        const beforeMenuPng = await capturePng(page);
        await page.mouse.click(...UI.fontDropdownVec);
        await waitFrames(page, 6);
        const menuOpenPng = await capturePng(page);
        // Find menu bbox below (390..540, 198..500)
        const menuScan = scanRegion(
            menuOpenPng,
            { x: 380, y: 198, w: 170, h: 310 },
            (r, g, b, _a, x, y) => {
                const p0 = getPixel(beforeMenuPng, x, y);
                return Math.abs(r - p0[0]) + Math.abs(g - p0[1]) + Math.abs(b - p0[2]) > 20;
            }
        );
        // Inside the popup frame (4px margin), ScrollArea has 288px max_height; each row is 36px (no extra item_spacing in toolbar? Wait: egui default item_spacing.y = 3px inside ScrollArea unless zeroed).
        // Let's probe hover highlight or step down precisely: in toolbar.rs, font_menu_row is 36px tall; let's check both hover on Pixel row!
        // Actually in toolbar.rs, ui.spacing_mut().item_spacing is default (3px) in popup, so row stride is 36 + 3 = 39px (or 36px if 0).
        // Wait: 8 rows * 36 = 288px fits inside max_height(288)! Let's click row 5 via exact formula AND verify we hit Pixel; if not Pixel, adjust!
        let pickedPixel = false;
        const menuTop = menuScan.bbox ? menuScan.bbox.y + 5 : 204;
        const menuX = menuScan.bbox ? Math.round(menuScan.bbox.x + menuScan.bbox.w / 2) : 455;
        for (const stride of [39, 36]) {
            const py = Math.round(menuTop + 5 * stride + 18);
            await page.mouse.click(menuX, py);
            await waitFrames(page, 5);
            // Commit text by clicking outside
            await page.mouse.click(720, 260);
            await waitFrames(page, 6);
            const cur = await getCurrentCostumeSvg(page);
            if (/Pixel/i.test(cur.svg)) {
                pickedPixel = true;
                break;
            }
            // Re-select the text and retry with alternate stride
            await page.mouse.click(...UI.vecTools.select);
            await waitFrames(page, 3);
            await page.mouse.click(480, 385);
            await waitFrames(page, 4);
            await page.mouse.click(...UI.vecTools.text);
            await waitFrames(page, 4);
            await page.mouse.click(...UI.fontDropdownVec);
            await waitFrames(page, 5);
        }

        // Also select the committed text and switch font via Select/Text toolbar if needed, then create a 2nd text with Pixel already active
        await page.mouse.click(...UI.vecTools.text);
        await waitFrames(page, 3);
        await page.mouse.click(440, 470);
        await waitFrames(page, 4);
        await page.keyboard.type('PIXEL2');
        await waitFrames(page, 4);
        await page.mouse.click(720, 260);
        await waitFrames(page, 6);

        const finalCostume = await getCurrentCostumeSvg(page);
        const inspected = await inspectSvgElements(page, finalCostume.svg);
        const pixelTexts = inspected.texts.filter(
            t => t.fontFamilyAttr === 'Pixel' || /font-family\s*:\s*Pixel/i.test(t.style)
        );
        const allHaveXmlAttr =
            pixelTexts.length >= 2 && pixelTexts.every(t => t.fontFamilyAttr === 'Pixel');
        const noInlineStyleFontFamily =
            inspected.texts.length >= 2 && inspected.texts.every(t => !t.hasStyleFontFamily);

        const pass = pickedPixel && allHaveXmlAttr && noInlineStyleFontFamily && diag.pageErrors.length === 0;
        const reasons = [];
        if (!pickedPixel) reasons.push('Could not select Pixel font from dropdown');
        if (!allHaveXmlAttr) reasons.push(`Expected >=2 <text> with XML font-family="Pixel", got ${JSON.stringify(inspected.texts)}`);
        if (!noInlineStyleFontFamily) reasons.push(`Found inline style="font-family:..." in <text>: ${JSON.stringify(inspected.texts.map(t => t.style))}`);
        if (diag.pageErrors.length > 0) reasons.push(`pageErrors: ${diag.pageErrors[0]}`);

        return checkResult(
            'b7_extra_2a_vector_xml_font_family_pixel',
            'P0: Vector Pixel text exports XML font-family="Pixel" with no inline style="font-family:..."',
            pass,
            { pickedPixel, texts: inspected.texts, svgSnippet: finalCostume.svg.slice(0, 600) },
            reasons.join('; ') || null
        );
    } finally {
        await context.close();
    }
}

// 2B: CJK Vector & Bitmap Zero Tofu ("日本語テスト")
async function runCheck2B(browser, rwUrl, refCjk) {
    const { context, page, diag } = await openRustWarp(browser, rwUrl);
    try {
        // --- Vector CJK ---
        const whiteBgSvg = '<svg xmlns="http://www.w3.org/2000/svg" width="480" height="360" viewBox="0 0 480 360"><rect x="0" y="0" width="480" height="360" fill="#ffffff"/></svg>';
        await loadCleanVectorSvg(page, whiteBgSvg);
        await page.mouse.click(...UI.vecTools.text);
        await waitFrames(page, 4);
        await setColorHex(page, 'fill', '#000000');

        // Place text above the center crosshair (y=434.5) matching Reference scan box
        await page.mouse.click(355, 385);
        await waitFrames(page, 4);
        await page.keyboard.insertText('日本語テスト');
        await waitFrames(page, 5);
        // Click outside twice to commit and clear selection handles
        await page.mouse.click(720, 260);
        await waitFrames(page, 6);
        await page.mouse.click(720, 260);
        await waitFrames(page, 6);

        const vecCostume = await getCurrentCostumeSvg(page);
        const vecPng = await capturePng(page);
        const darkPred = (r, g, b) => r < 140 && g < 140 && b < 140;
        const vecScan = scanRegion(vecPng, { x: 325, y: 345, w: 380, h: 72 }, darkPred);
        const vecMetrics = analyzeInkSlices(vecPng, vecScan.bbox, darkPred, 6);

        // --- Bitmap CJK ---
        const bitIdx = await addPngCostume(page, 'rw_cjk_bit', 4, 4, '', 2, 2, 2);
        await selectCostumeIndex(page, bitIdx);
        await page.mouse.click(...UI.bitTools.text);
        await waitFrames(page, 4);
        // Set bitmap fill to black (#000000)
        await page.mouse.click(...UI.bitFillBtn);
        await waitFrames(page, 4);
        await page.mouse.click(...UI.fillPopover.hexInput, { clickCount: 3 });
        await page.keyboard.press(`${MOD}+a`);
        await page.keyboard.type('#000000');
        await page.keyboard.press('Enter');
        await waitFrames(page, 3);
        await page.mouse.click(740, 200);
        await waitFrames(page, 4);

        await page.mouse.click(380, 420);
        await waitFrames(page, 4);
        await page.keyboard.insertText('日本語テスト');
        await waitFrames(page, 5);
        await page.mouse.click(720, 260);
        await waitFrames(page, 6);
        await page.mouse.click(720, 260);
        await waitFrames(page, 6);

        const bitMetrics = await readBitmapPixels(page, bitIdx);

        // Compare against Reference TurboWarp metrics (or reasonable physical CJK glyph bounds if --no-ref)
        const refVecW = refCjk?.vector?.width ?? 120;
        const refVecDensity = refCjk?.vector?.density ?? 0.22;
        const refBitW = refCjk?.bitmap?.width ?? 240;
        const refBitDensity = refCjk?.bitmap?.density ?? 0.22;

        const vecWidthRatio = refVecW > 0 ? vecMetrics.width / refVecW : 0;
        const vecDensityRatio = refVecDensity > 0 ? vecMetrics.density / refVecDensity : 0;
        const vecOk =
            vecCostume.svg.includes('日本語テスト') &&
            !vecMetrics.looksLikeTofu &&
            vecMetrics.inkPixels >= 200 &&
            vecWidthRatio >= 0.55 &&
            vecWidthRatio <= 1.65 &&
            vecDensityRatio >= 0.4 &&
            vecDensityRatio <= 2.4;

        const bitW = bitMetrics.bbox?.w ?? 0;
        const bitWidthRatio = refBitW > 0 ? bitW / refBitW : 0;
        const bitDensityRatio = refBitDensity > 0 ? bitMetrics.density / refBitDensity : 0;
        const bitLooksLikeTofu = bitMetrics.nonZero < 400 || bitMetrics.sliceCv < 0.035;
        const bitOk =
            !bitLooksLikeTofu &&
            bitMetrics.nonZero >= 400 &&
            bitWidthRatio >= 0.45 &&
            bitWidthRatio <= 1.75 &&
            bitDensityRatio >= 0.35 &&
            bitDensityRatio <= 2.5;

        const pass = vecOk && bitOk && diag.pageErrors.length === 0;
        const reasons = [];
        if (!vecOk) {
            reasons.push(
                `Vector CJK failed (ink=${vecMetrics.inkPixels}, w=${vecMetrics.width} vs ref=${refVecW}, density=${vecMetrics.density} vs ref=${refVecDensity}, sliceCv=${vecMetrics.sliceCv}, tofu=${vecMetrics.looksLikeTofu})`
            );
        }
        if (!bitOk) {
            reasons.push(
                `Bitmap CJK failed (ink=${bitMetrics.nonZero}, w=${bitW} vs ref=${refBitW}, density=${bitMetrics.density} vs ref=${refBitDensity}, sliceCv=${bitMetrics.sliceCv}, tofu=${bitLooksLikeTofu})`
            );
        }
        if (diag.pageErrors.length > 0) reasons.push(`pageErrors: ${diag.pageErrors[0]}`);

        return checkResult(
            'b7_extra_2b_cjk_vector_and_bitmap_zero_tofu',
            'P0: CJK ("日本語テスト") renders real glyphs (zero tofu) in both Vector & Bitmap matching Reference width/density',
            pass,
            {
                reference: refCjk,
                vector: { ...vecMetrics, widthRatio: Number(vecWidthRatio.toFixed(3)), densityRatio: Number(vecDensityRatio.toFixed(3)), svgHasCjk: vecCostume.svg.includes('日本語テスト') },
                bitmap: {
                    natural: [bitMetrics.naturalWidth, bitMetrics.naturalHeight],
                    inkPixels: bitMetrics.nonZero,
                    bbox: bitMetrics.bbox,
                    density: bitMetrics.density,
                    sliceCounts: bitMetrics.sliceCounts,
                    sliceCv: bitMetrics.sliceCv,
                    widthRatio: Number(bitWidthRatio.toFixed(3)),
                    densityRatio: Number(bitDensityRatio.toFixed(3)),
                },
            },
            reasons.join('; ') || null
        );
    } finally {
        await context.close();
    }
}

// 3A, 3B, 3C: Line tool polyline join/close + Fill, Line -> Rect fill preservation, Select partial marquee
async function runChecks3(browser, rwUrl) {
    const { context, page, diag } = await openRustWarp(browser, rwUrl);
    const results = [];
    try {
        // --- 3A: Line tool 4 connected sides -> 1 closed <path> (Z) + Fill fills it ---
        await resetBlankVector(page);
        await setColorHex(page, 'fill', '#9966ff');
        await setColorHex(page, 'outline', '#000000');
        await setOutlineWidth(page, 4);
        await page.mouse.click(...UI.vecTools.line);
        await waitFrames(page, 4);

        await drag(page, 460, 380, 560, 380); // top
        await drag(page, 561, 381, 560, 480); // right
        await drag(page, 559, 481, 460, 480); // bottom
        await drag(page, 459, 479, 461, 381); // left -> close

        const beforeFill = await getCurrentCostumeSvg(page);
        const beforeInspect = await inspectSvgElements(page, beforeFill.svg);

        await page.mouse.click(...UI.vecTools.fill);
        await waitFrames(page, 4);
        await setColorHex(page, 'fill', '#ff0000');
        await page.mouse.click(510, 430);
        await waitFrames(page, 6);

        const afterFill = await getCurrentCostumeSvg(page);
        const afterInspect = await inspectSvgElements(page, afterFill.svg);

        const oneClosedPath =
            beforeInspect.paths.length === 1 && beforeInspect.paths[0].hasCloseZ === true;
        const filledRed =
            afterInspect.paths.length === 1 && isRedPaint(afterInspect.paths[0].effectiveFill);
        const pass3A = oneClosedPath && filledRed && diag.pageErrors.length === 0;
        const reasons3A = [];
        if (beforeInspect.paths.length !== 1) reasons3A.push(`expected 1 joined <path>, got ${beforeInspect.paths.length}`);
        if (!beforeInspect.paths[0]?.hasCloseZ) reasons3A.push(`expected closed path (Z), got d="${beforeInspect.paths[0]?.d?.slice(0, 80)}"`);
        if (!filledRed) reasons3A.push(`Fill tool did not fill closed polygon red (effectiveFill=${afterInspect.paths[0]?.effectiveFill})`);
        results.push(
            checkResult(
                'b7_extra_3a_line_polyline_join_close_and_fill',
                'P0: Line tool 4 connected sides join into 1 closed <path> (Z) and Fill tool fills interior',
                pass3A,
                {
                    beforePathCount: beforeInspect.paths.length,
                    beforeHasCloseZ: beforeInspect.paths.map(p => p.hasCloseZ),
                    afterFills: afterInspect.paths.map(p => p.effectiveFill),
                },
                reasons3A.join('; ') || null
            )
        );

        // --- 3B: Line tool does not wipe self.fill when switching directly to Rect ---
        await resetBlankVector(page);
        await page.mouse.click(...UI.vecTools.select);
        await waitFrames(page, 3);
        await setColorHex(page, 'fill', '#ff0000');
        await setColorHex(page, 'outline', '#0000ff');
        await setOutlineWidth(page, 4);

        await page.mouse.click(...UI.vecTools.line);
        await waitFrames(page, 4);
        await drag(page, 440, 380, 500, 380);

        // Switch DIRECTLY to Rect without touching fill color
        await page.mouse.click(...UI.vecTools.rect);
        await waitFrames(page, 4);
        await drag(page, 520, 380, 600, 460);

        const afterRect = await getCurrentCostumeSvg(page);
        const rectInspect = await inspectSvgElements(page, afterRect.svg);
        const rectShape =
            rectInspect.paths.length >= 2
                ? rectInspect.paths[rectInspect.paths.length - 1]
                : rectInspect.rects[rectInspect.rects.length - 1] ?? null;
        const fillPreserved = Boolean(rectShape && isRedPaint(rectShape.effectiveFill));
        const pass3B = fillPreserved && diag.pageErrors.length === 0;
        results.push(
            checkResult(
                'b7_extra_3b_line_preserves_fill_for_rect',
                'P0: Switching directly from Line tool to Rect tool preserves self.fill (not wiped to none)',
                pass3B,
                {
                    pathCount: rectInspect.paths.length,
                    rectCount: rectInspect.rects.length,
                    rectEffectiveFill: rectShape?.effectiveFill ?? null,
                    allFills: rectInspect.paths.map(p => p.effectiveFill),
                },
                pass3B ? null : `Rect fill after Line tool was ${rectShape?.effectiveFill ?? 'missing'} (expected #ff0000)`
            )
        );

        // --- 3C: Select partial marquee touching left edge of Rect ---
        await resetBlankVector(page);
        await setColorHex(page, 'fill', '#9966ff');
        await setColorHex(page, 'outline', '#000000');
        await setOutlineWidth(page, 4);
        await page.mouse.click(...UI.vecTools.rect);
        await waitFrames(page, 4);
        await drag(page, 460, 384, 580, 484);

        await page.mouse.click(...UI.vecTools.select);
        await waitFrames(page, 3);
        await page.mouse.click(320, 260); // deselect
        await waitFrames(page, 4);

        // Drag partial marquee touching ONLY left edge (x=460)
        await drag(page, 430, 410, 485, 455);
        await page.keyboard.press('Delete');
        await waitFrames(page, 6);

        const afterDel = await getCurrentCostumeSvg(page);
        const delInspect = await inspectSvgElements(page, afterDel.svg);
        const remaining = delInspect.paths.length + delInspect.rects.length;
        const pass3C = remaining === 0 && diag.pageErrors.length === 0;
        results.push(
            checkResult(
                'b7_extra_3c_select_partial_marquee',
                'P0: Select partial marquee touching left edge of Rect selects it',
                pass3C,
                { remainingShapesAfterDelete: remaining },
                pass3C ? null : `Rect was NOT selected by partial marquee (${remaining} shape(s) remained after Delete)`
            )
        );
    } finally {
        await context.close();
    }
    return results;
}

// 4A, 4B, 4C, 4D: Reshape deep checks
async function runChecks4(browser, rwUrl) {
    const { context, page, diag } = await openRustWarp(browser, rwUrl);
    const results = [];
    const PINNED_EMPTY_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="480" height="360" viewBox="0 0 480 360">
        <rect x="4" y="4" width="2" height="2" fill="#cccccc"/>
        <rect x="474" y="354" width="2" height="2" fill="#cccccc"/>
    </svg>`;
    const GROUPED_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="480" height="360" viewBox="0 0 480 360">
        <rect x="4" y="4" width="2" height="2" fill="#cccccc"/>
        <rect x="474" y="354" width="2" height="2" fill="#cccccc"/>
        <g>
            <rect x="120" y="100" width="110" height="120" fill="#9966ff" stroke="#000000" stroke-width="4"/>
            <circle cx="310" cy="160" r="55" fill="#ff9900" stroke="#000000" stroke-width="4"/>
        </g>
    </svg>`;

    async function setupDrawnCircle() {
        await loadCleanVectorSvg(page, PINNED_EMPTY_SVG);
        await page.mouse.click(...UI.vecTools.circle);
        await waitFrames(page, 3);
        const [x0, y0] = svgToScreen(160, 100);
        const [x1, y1] = svgToScreen(320, 260);
        await drag(page, x0, y0, x1, y1, { steps: 8 });
        await page.mouse.click(...UI.vecTools.reshape);
        await waitFrames(page, 3);
        await page.mouse.click(...svgToScreen(240, 180));
        await waitFrames(page, 5);
        return getCurrentCostumeSvg(page);
    }

    function getCirclePath(inspected) {
        // The drawn circle is the <path> (pinned corners are <rect>)
        return inspected.paths[inspected.paths.length - 1] ?? null;
    }

    try {
        // --- 4A: Drag Anchor 0 on closed Circle -> still closed, no Pac-Man seam rip ---
        const before4A = await setupDrawnCircle();
        const before4AInspect = await inspectSvgElements(page, before4A.svg);
        const beforePath4A = getCirclePath(before4AInspect);
        const beforeCmds4A = parsePathCommands(beforePath4A?.d);

        const [rightX, rightY] = svgToScreen(320, 180);
        await drag(page, rightX, rightY, rightX + 55, rightY - 35, { steps: 10 });

        const after4A = await getCurrentCostumeSvg(page);
        const after4AInspect = await inspectSvgElements(page, after4A.svg);
        const afterPath4A = getCirclePath(after4AInspect);
        const afterCmds4A = parsePathCommands(afterPath4A?.d);

        const mCmd = afterCmds4A.find(c => c.cmd === 'M');
        const segCmds = afterCmds4A.filter(c => c.cmd === 'C' || c.cmd === 'L');
        const lastSeg = segCmds[segCmds.length - 1];
        const hasCloseZ = afterCmds4A.some(c => c.cmd === 'Z');
        const seamGap = mCmd && lastSeg ? Math.hypot(lastSeg.x - mCmd.x, lastSeg.y - mCmd.y) : Infinity;
        const origM = beforeCmds4A.find(c => c.cmd === 'M');
        const anchor0Move = mCmd && origM ? Math.hypot(mCmd.x - origM.x, mCmd.y - origM.y) : 0;

        const pass4A = hasCloseZ && seamGap <= 1.5 && anchor0Move >= 30 && diag.pageErrors.length === 0;
        const reasons4A = [];
        if (!hasCloseZ) reasons4A.push('path missing closing Z');
        if (seamGap > 1.5) reasons4A.push(`closed circle ripped open (Pac-Man seam gap = ${seamGap.toFixed(1)}px between M and last segment end)`);
        if (anchor0Move < 30) reasons4A.push(`Anchor 0 barely moved (${anchor0Move.toFixed(1)}px)`);
        results.push(
            checkResult(
                'b7_extra_4a_reshape_anchor0_closed_circle',
                'P0: Reshape dragging Anchor 0 on closed Circle stays seamlessly closed (no Pac-Man rip)',
                pass4A,
                { hasCloseZ, seamGap: Number(seamGap.toFixed(2)), anchor0Move: Number(anchor0Move.toFixed(2)), mCmd, lastSeg },
                reasons4A.join('; ') || null
            )
        );

        // --- 4B: Pointed on Anchor 1 preserves Anchor 0's outgoing handle ---
        const before4B = await setupDrawnCircle();
        const before4BInspect = await inspectSvgElements(page, before4B.svg);
        const beforeCmds4B = parsePathCommands(getCirclePath(before4BInspect)?.d);
        const beforeSegs4B = beforeCmds4B.filter(c => c.cmd === 'C' || c.cmd === 'L');
        const beforeM4B = beforeCmds4B.find(c => c.cmd === 'M');
        const beforeSeg0 = beforeSegs4B[0]; // Anchor 0 -> Anchor 1

        // Click Anchor 1 (bottom: 240, 260) and click Pointed
        await page.mouse.click(...svgToScreen(240, 260));
        await waitFrames(page, 4);
        await page.mouse.click(...UI.reshapePointed);
        await waitFrames(page, 6);

        const after4B = await getCurrentCostumeSvg(page);
        const after4BInspect = await inspectSvgElements(page, after4B.svg);
        const afterCmds4B = parsePathCommands(getCirclePath(after4BInspect)?.d);
        const afterSegs4B = afterCmds4B.filter(c => c.cmd === 'C' || c.cmd === 'L');
        const afterM4B = afterCmds4B.find(c => c.cmd === 'M');
        const afterSeg0 = afterSegs4B[0]; // Anchor 0 -> Anchor 1
        const afterSeg1 = afterSegs4B[1]; // Anchor 1 -> Anchor 2

        // Anchor 1's incoming handle (afterSeg0.x2,y2) should collapse to Anchor 1 (afterSeg0.x,y)
        // (or if segment converted to L, Anchor 0's outgoing handle was ALSO destroyed -> must stay C with cp1 preserved!)
        const a0OutDistBefore =
            beforeM4B && beforeSeg0?.cmd === 'C'
                ? Math.hypot(beforeSeg0.x1 - beforeM4B.x, beforeSeg0.y1 - beforeM4B.y)
                : 0;
        const a0OutDistAfter =
            afterM4B && afterSeg0?.cmd === 'C'
                ? Math.hypot(afterSeg0.x1 - afterM4B.x, afterSeg0.y1 - afterM4B.y)
                : 0;
        const a0OutDrift =
            beforeSeg0?.cmd === 'C' && afterSeg0?.cmd === 'C'
                ? Math.hypot(afterSeg0.x1 - beforeSeg0.x1, afterSeg0.y1 - beforeSeg0.y1)
                : Infinity;
        const a1InDistAfter =
            afterSeg0?.cmd === 'C'
                ? Math.hypot(afterSeg0.x2 - afterSeg0.x, afterSeg0.y2 - afterSeg0.y)
                : 0;
        const a1OutDistAfter =
            afterSeg1?.cmd === 'C'
                ? Math.hypot(afterSeg1.x1 - afterSeg0.x, afterSeg1.y1 - afterSeg0.y)
                : 0;

        const a1BecamePointed = a1InDistAfter <= 2.0 && a1OutDistAfter <= 2.0 && before4B.svg !== after4B.svg;
        const a0HandlePreserved = afterSeg0?.cmd === 'C' && a0OutDistAfter >= 20.0 && a0OutDrift <= 3.0;
        const pass4B = a1BecamePointed && a0HandlePreserved && diag.pageErrors.length === 0;
        const reasons4B = [];
        if (!a1BecamePointed) reasons4B.push(`Anchor 1 did not become pointed (inDist=${a1InDistAfter.toFixed(1)}, outDist=${a1OutDistAfter.toFixed(1)})`);
        if (!a0HandlePreserved) reasons4B.push(`Anchor 0 outgoing handle destroyed (cmd=${afterSeg0?.cmd}, outDistAfter=${a0OutDistAfter.toFixed(1)} vs before=${a0OutDistBefore.toFixed(1)})`);
        results.push(
            checkResult(
                'b7_extra_4b_reshape_pointed_preserves_neighbor',
                "P0: Reshape Pointed on Anchor 1 collapses Anchor 1 handles while preserving Anchor 0's outgoing handle",
                pass4B,
                {
                    beforeSeg0,
                    afterSeg0,
                    afterSeg1,
                    a0OutDistBefore: Number(a0OutDistBefore.toFixed(2)),
                    a0OutDistAfter: Number(a0OutDistAfter.toFixed(2)),
                    a0OutDrift: Number.isFinite(a0OutDrift) ? Number(a0OutDrift.toFixed(2)) : null,
                    a1InDistAfter: Number(a1InDistAfter.toFixed(2)),
                    a1OutDistAfter: Number(a1OutDistAfter.toFixed(2)),
                },
                reasons4B.join('; ') || null
            )
        );

        // --- 4C: Multi-Anchor Shift+Click 2 anchors & drag -> BOTH move ---
        const before4C = await setupDrawnCircle();
        const before4CInspect = await inspectSvgElements(page, before4C.svg);
        const beforeAnchors4C = parsePathCommands(getCirclePath(before4CInspect)?.d)
            .filter(c => c.cmd === 'M' || c.cmd === 'C' || c.cmd === 'L')
            .slice(0, 4)
            .map(c => ({ x: c.x, y: c.y }));

        const [botX, botY] = svgToScreen(240, 260);
        const [leftX, leftY] = svgToScreen(160, 180);
        await page.mouse.click(botX, botY);
        await waitFrames(page, 4);
        await page.keyboard.down('Shift');
        await page.mouse.click(leftX, leftY);
        await waitFrames(page, 4);
        await page.keyboard.up('Shift');
        await drag(page, leftX, leftY, leftX - 40, leftY + 30, { steps: 8 });

        const after4C = await getCurrentCostumeSvg(page);
        const after4CInspect = await inspectSvgElements(page, after4C.svg);
        const afterAnchors4C = parsePathCommands(getCirclePath(after4CInspect)?.d)
            .filter(c => c.cmd === 'M' || c.cmd === 'C' || c.cmd === 'L')
            .slice(0, 4)
            .map(c => ({ x: c.x, y: c.y }));

        // Identify bottom (max y) and left (min x) anchors dynamically (works in both 480x360 and 960x720 coords!)
        let botIdx = 0, leftIdx = 0, topIdx = 0, rightIdx = 0;
        beforeAnchors4C.forEach((p, idx) => {
            if (p.y > beforeAnchors4C[botIdx].y) botIdx = idx;
            if (p.y < beforeAnchors4C[topIdx].y) topIdx = idx;
            if (p.x < beforeAnchors4C[leftIdx].x) leftIdx = idx;
            if (p.x > beforeAnchors4C[rightIdx].x) rightIdx = idx;
        });
        const afterUniqueAnchors = afterAnchors4C.filter((p, idx, arr) =>
            idx === 0 || Math.hypot(p.x - arr[0].x, p.y - arr[0].y) > 2
        );
        const sameAnchorCount = afterUniqueAnchors.length === beforeAnchors4C.length;
        const botDelta =
            sameAnchorCount && afterAnchors4C[botIdx]
                ? { dx: afterAnchors4C[botIdx].x - beforeAnchors4C[botIdx].x, dy: afterAnchors4C[botIdx].y - beforeAnchors4C[botIdx].y }
                : { dx: 0, dy: 0 };
        const leftDelta =
            sameAnchorCount && afterAnchors4C[leftIdx]
                ? { dx: afterAnchors4C[leftIdx].x - beforeAnchors4C[leftIdx].x, dy: afterAnchors4C[leftIdx].y - beforeAnchors4C[leftIdx].y }
                : { dx: 0, dy: 0 };
        const topDelta =
            sameAnchorCount && afterAnchors4C[topIdx]
                ? Math.hypot(afterAnchors4C[topIdx].x - beforeAnchors4C[topIdx].x, afterAnchors4C[topIdx].y - beforeAnchors4C[topIdx].y)
                : Infinity;
        const bothMoved =
            sameAnchorCount &&
            botDelta.dx <= -20 && botDelta.dy >= 15 &&
            leftDelta.dx <= -20 && leftDelta.dy >= 15 &&
            topDelta <= 5;
        const pass4C = bothMoved && diag.pageErrors.length === 0;
        results.push(
            checkResult(
                'b7_extra_4c_reshape_multi_anchor_shift_click',
                'P0: Reshape Shift+Click selects 2 anchors and dragging moves both together',
                pass4C,
                {
                    sameAnchorCount,
                    botDelta: { dx: Number(botDelta.dx.toFixed(1)), dy: Number(botDelta.dy.toFixed(1)) },
                    leftDelta: { dx: Number(leftDelta.dx.toFixed(1)), dy: Number(leftDelta.dy.toFixed(1)) },
                    topDrift: Number.isFinite(topDelta) ? Number(topDelta.toFixed(1)) : null,
                    beforeAnchors4C,
                    afterAnchors4C,
                },
                pass4C ? null : `Expected both bottom and left anchors to move ~(-40,+30) while top stays fixed; sameAnchorCount=${sameAnchorCount}, bot=(${botDelta.dx.toFixed(1)},${botDelta.dy.toFixed(1)}), left=(${leftDelta.dx.toFixed(1)},${leftDelta.dy.toFixed(1)})`
            )
        );

        // --- 4D: <g> Group Subselect in Reshape ---
        await loadCleanVectorSvg(page, GROUPED_SVG);
        await page.mouse.click(...UI.vecTools.reshape);
        await waitFrames(page, 4);
        // Click purple rect inside <g>
        await page.mouse.click(...svgToScreen(175, 160));
        await waitFrames(page, 5);
        const before4D = await getCurrentCostumeSvg(page);
        const before4DInspect = await inspectSvgElements(page, before4D.svg);

        // Drag top-left corner of purple rect (120, 100) by (-30, -30)
        const [gx, gy] = svgToScreen(120, 100);
        await drag(page, gx, gy, gx - 30, gy - 30, { steps: 8 });
        const after4D = await getCurrentCostumeSvg(page);
        const after4DInspect = await inspectSvgElements(page, after4D.svg);

        // Scratch Paint exports a crop translation and adjusts the saved rotation center by the same offset.
        // Compare transformed points in the original costume's coordinate frame.
        const originalCostumePoint = (costume, [a, b, c, d, e, f], x, y) => ({
            x: a * x + c * y + e - costume.rotationCenterX + before4D.rotationCenterX,
            y: b * x + d * y + f - costume.rotationCenterY + before4D.rotationCenterY,
        });
        const purplePath = after4DInspect.paths.find(p => /9966ff|153,\s*102,\s*255/i.test(p.effectiveFill || p.fillAttr || p.style || ''));
        let rectCornerReshaped = false;
        let pathVertices = [];
        if (purplePath) {
            const cmds = parsePathCommands(purplePath.d).filter(cmd => cmd.cmd === 'M' || cmd.cmd === 'L' || cmd.cmd === 'C');
            const worldPts = cmds.map(pt => originalCostumePoint(after4D, purplePath.worldMatrix, pt.x, pt.y));
            pathVertices = worldPts.map(p => [Number(p.x.toFixed(1)), Number(p.y.toFixed(1))]);
            const hasMovedTopLeft = worldPts.some(p => p.x <= 105 && p.y <= 85);
            const hasUnmovedBottomRight = worldPts.some(p => Math.abs(p.x - 230) <= 6 && Math.abs(p.y - 220) <= 6);
            rectCornerReshaped = hasMovedTopLeft && hasUnmovedBottomRight;
        }
        const orangeCirclePoints = (costume, inspection) => {
            const circle = inspection.circles.find(c => /ff9900|255,\s*153,\s*0/i.test(c.effectiveFill || ''));
            if (!circle) return null;
            const { cx, cy, r, worldMatrix } = circle;
            return [[cx, cy], [cx + r, cy], [cx, cy + r]]
                .map(([x, y]) => originalCostumePoint(costume, worldMatrix, x, y));
        };
        const beforeCircle = orangeCirclePoints(before4D, before4DInspect);
        const afterCircle = orangeCirclePoints(after4D, after4DInspect);
        const orangeCircleUnmoved = Boolean(beforeCircle && afterCircle && afterCircle.every(({ x, y }, i) =>
            Math.abs(x - beforeCircle[i].x) <= 3 && Math.abs(y - beforeCircle[i].y) <= 3
        ));
        const pass4D = before4D.svg !== after4D.svg && rectCornerReshaped && orangeCircleUnmoved && diag.pageErrors.length === 0;
        const reasons4D = [];
        if (before4D.svg === after4D.svg) reasons4D.push('Dragging corner of child inside <g> did not modify SVG');
        if (!rectCornerReshaped) reasons4D.push(`Purple rect corner was not reshaped (vertices=${JSON.stringify(pathVertices)})`);
        if (!orangeCircleUnmoved) reasons4D.push('Sibling orange circle inside <g> moved unexpectedly');
        results.push(
            checkResult(
                'b7_extra_4d_reshape_group_subselect',
                'P0: Reshape subselects child path inside <g> and reshapes its vertex without moving sibling',
                pass4D,
                {
                    svgChanged: before4D.svg !== after4D.svg,
                    rectCornerReshaped,
                    orangeCircleUnmoved,
                    beforeCircle,
                    afterCircle,
                    pathVertices,
                    groups: after4DInspect.groups,
                    circles: after4DInspect.circles,
                },
                reasons4D.join('; ') || null
            )
        );
    } finally {
        await context.close();
    }
    return results;
}

// 5A: Cross-Mode Vector <-> Bitmap Copy/Paste
async function runCheck5A(browser, rwUrl) {
    const { context, page, diag } = await openRustWarp(browser, rwUrl);
    try {
        const redSvg = '<svg xmlns="http://www.w3.org/2000/svg" width="480" height="360" viewBox="0 0 480 360"><rect x="200" y="140" width="80" height="80" fill="#ff0000" stroke="#000000" stroke-width="2"/></svg>';
        const blankSvg = '<svg xmlns="http://www.w3.org/2000/svg" width="2" height="2" viewBox="0 0 2 2"></svg>';

        const idxVecSrc = await addSvgCostume(page, 'v_src', redSvg, 240, 180);
        const idxBitDst = await addPngCostume(page, 'b_dst', 200, 200, `ctx.fillStyle='#0000ff'; ctx.fillRect(0,0,40,40);`, 100, 100, 2);
        const idxBitSrc = await addPngCostume(page, 'b_src', 200, 200, `ctx.fillStyle='#0000ff'; ctx.fillRect(40,40,120,120);`, 100, 100, 2);
        const idxVecDst = await addSvgCostume(page, 'v_dst', blankSvg, 1, 1);

        // 1. Vector -> Bitmap
        await selectCostumeIndex(page, idxVecSrc);
        await page.mouse.click(...UI.vecTools.select);
        await waitFrames(page, 3);
        await page.mouse.click(UI.vecCanvas.cx, UI.vecCanvas.cy);
        await waitFrames(page, 4);
        await page.mouse.click(...UI.vecCopy);
        await waitFrames(page, 5);

        await selectCostumeIndex(page, idxBitDst);
        const bitBefore = await readBitmapPixels(page, idxBitDst);
        await page.mouse.click(...UI.bitTools.select);
        await waitFrames(page, 4);
        await page.mouse.click(...UI.bitPaste);
        await waitFrames(page, 5);
        // Commit floating bitmap selection by clicking outside center
        await page.mouse.click(UI.bitCanvas.cx - 180, UI.bitCanvas.cy - 150);
        await waitFrames(page, 6);
        const bitAfter = await readBitmapPixels(page, idxBitDst);
        const vecToBitOk = bitBefore.redPixels === 0 && bitAfter.redPixels >= 200;

        // 2. Bitmap -> Vector
        await selectCostumeIndex(page, idxBitSrc);
        await page.mouse.click(...UI.bitTools.select);
        await waitFrames(page, 4);
        await drag(page, UI.bitCanvas.cx - 50, UI.bitCanvas.cy - 50, UI.bitCanvas.cx + 50, UI.bitCanvas.cy + 50, { steps: 8 });
        await page.mouse.click(...UI.bitCopy);
        await waitFrames(page, 5);

        await selectCostumeIndex(page, idxVecDst);
        await page.mouse.click(...UI.vecTools.select);
        await waitFrames(page, 4);
        await page.mouse.click(...UI.vecPaste);
        await waitFrames(page, 6);
        const vecAfter = await getCurrentCostumeSvg(page);
        const vecInspect = await inspectSvgElements(page, vecAfter.svg);
        const bitToVecOk = vecInspect.images.some(img => /^data:image\/png;base64,/i.test(img.href));

        const pass = vecToBitOk && bitToVecOk && diag.pageErrors.length === 0;
        const reasons = [];
        if (!vecToBitOk) reasons.push(`Vector -> Bitmap paste failed (redPixels: ${bitBefore.redPixels} -> ${bitAfter.redPixels})`);
        if (!bitToVecOk) reasons.push(`Bitmap -> Vector paste failed (images=${vecInspect.images.length})`);
        if (diag.pageErrors.length > 0) reasons.push(`pageErrors: ${diag.pageErrors[0]}`);
        return checkResult(
            'b7_extra_5a_cross_mode_copy_paste',
            'P0: Cross-mode Vector <-> Bitmap copy/paste works in both directions',
            pass,
            {
                vecToBit: { redBefore: bitBefore.redPixels, redAfter: bitAfter.redPixels },
                bitToVec: { imageCount: vecInspect.images.length, hasPngDataUri: bitToVecOk },
            },
            reasons.join('; ') || null
        );
    } finally {
        await context.close();
    }
}

// 5B: pick-colors-from-stage Direct Click
async function runCheck5B(browser, rwUrl) {
    const { context, page, diag } = await openRustWarp(browser, rwUrl, {
        addons: { 'pick-colors-from-stage': { enabled: true } },
    });
    try {
        const cyanBackdrop = '<svg xmlns="http://www.w3.org/2000/svg" width="480" height="360" viewBox="0 0 480 360"><rect x="0" y="0" width="480" height="360" fill="#00c8ff"/></svg>';
        const purpleRect = '<svg xmlns="http://www.w3.org/2000/svg" width="480" height="360" viewBox="0 0 480 360"><rect x="140" y="100" width="200" height="160" fill="#9966ff" stroke="#000000" stroke-width="4"/></svg>';

        await page.evaluate(async s => {
            const vm = window.vm;
            const stage = vm.runtime.getTargetForStage();
            const prev = vm.editingTarget;
            vm.setEditingTarget(stage.id);
            await vm.updateSvg(stage.currentCostume, s, 240, 180);
            vm.setEditingTarget(prev.id);
            vm.emitTargetsUpdate();
            vm.renderer.draw();
        }, cyanBackdrop);
        await waitFrames(page, 5);

        await loadCleanVectorSvg(page, purpleRect);
        await page.mouse.click(...UI.vecTools.select);
        await waitFrames(page, 3);
        await page.mouse.click(UI.vecCanvas.cx, UI.vecCanvas.cy);
        await waitFrames(page, 4);

        // Open Fill popover and click Eyedropper
        await page.mouse.click(...UI.fillBtn);
        await waitFrames(page, 5);
        await page.mouse.click(...UI.fillPopover.eyedropper);
        await waitFrames(page, 5);

        // Move directly over the cyan stage (top-left clear corner away from sprite) and click!
        const stagePt = [830, 130];
        await page.mouse.move(...stagePt);
        await waitFrames(page, 5);
        await page.mouse.click(...stagePt);
        await waitFrames(page, 6);
        await page.mouse.click(740, 200);
        await waitFrames(page, 5);

        const afterSvg = await getCurrentCostumeSvg(page);
        const inspected = await inspectSvgElements(page, afterSvg.svg);
        const rectFill = inspected.rects[0]?.effectiveFill ?? inspected.paths[0]?.effectiveFill ?? null;
        const shot = await capturePng(page);
        const swatchPx = getPixel(shot, 200, 183);
        const swatchIsCyan = swatchPx[0] < 45 && swatchPx[1] > 170 && swatchPx[2] > 220;
        const svgIsCyan = isCyanPaint(rectFill);

        const pass = (svgIsCyan || swatchIsCyan) && svgIsCyan && diag.pageErrors.length === 0;
        return checkResult(
            'b7_extra_5b_pick_colors_from_stage_direct_click',
            'P0: pick-colors-from-stage samples stage cyan (#00c8ff) on direct click',
            pass,
            { rectFill, swatchPx, svgIsCyan, swatchIsCyan },
            pass ? null : `Direct stage click did not sample cyan #00c8ff (rectFill=${rectFill}, swatchPx=${JSON.stringify(swatchPx)})`
        );
    } finally {
        await context.close();
    }
}

// 5C: Bitmap Whole-Canvas Flip H/V (No Selection)
async function runCheck5C(browser, rwUrl) {
    const { context, page, diag } = await openRustWarp(browser, rwUrl);
    try {
        // Red square ONLY in top-left quadrant (100..200, 100..200) of 960x720 artboard (center 480,360)
        const bitIdx = await addPngCostume(
            page,
            'bit_whole_flip',
            960,
            720,
            `ctx.fillStyle='#ff0000'; ctx.fillRect(100, 100, 100, 100);`,
            480,
            360,
            2
        );
        await selectCostumeIndex(page, bitIdx);
        await page.mouse.click(...UI.bitTools.select);
        await waitFrames(page, 4);

        const pts = [
            ['TL', 150, 150],
            ['TR', 810, 150],
            ['BL', 150, 570],
            ['BR', 810, 570],
        ];
        const isRedPx = px => px[0] > 200 && px[1] < 40 && px[2] < 40 && px[3] > 200;
        const isClearPx = px => px[3] < 10;

        const before = await readBitmapPixels(page, bitIdx, pts);

        // Flip Horizontal with NO selection -> red should mirror across x=480 from TL (150,150) to TR (810,150)
        await page.mouse.click(...UI.bitFlipH);
        await waitFrames(page, 6);
        const afterH = await readBitmapPixels(page, bitIdx, pts);

        // Flip Vertical with NO selection -> red should mirror across y=360 from TR (810,150) to BR (810,570)
        await page.mouse.click(...UI.bitFlipV);
        await waitFrames(page, 6);
        const afterV = await readBitmapPixels(page, bitIdx, pts);

        const flipHOk = isRedPx(afterH.samples.TR) && isClearPx(afterH.samples.TL);
        const flipVOk = isRedPx(afterV.samples.BR) && isClearPx(afterV.samples.TR);
        const pass = isRedPx(before.samples.TL) && flipHOk && flipVOk && diag.pageErrors.length === 0;
        const reasons = [];
        if (!flipHOk) reasons.push(`Bitmap whole-canvas Flip H failed (TL=${JSON.stringify(afterH.samples.TL)}, TR=${JSON.stringify(afterH.samples.TR)})`);
        if (!flipVOk) reasons.push(`Bitmap whole-canvas Flip V failed (TR=${JSON.stringify(afterV.samples.TR)}, BR=${JSON.stringify(afterV.samples.BR)})`);
        return checkResult(
            'b7_extra_5c_bitmap_whole_canvas_flip_hv',
            'P0: Bitmap Flip H/V with no selection mirrors whole canvas across artboard center',
            pass,
            { before: before.samples, afterFlipH: afterH.samples, afterFlipV: afterV.samples, flipHOk, flipVOk },
            reasons.join('; ') || null
        );
    } finally {
        await context.close();
    }
}

// 5D: Text Over Selected Shape
async function runCheck5D(browser, rwUrl) {
    const { context, page, diag } = await openRustWarp(browser, rwUrl);
    try {
        const rectSvg = '<svg xmlns="http://www.w3.org/2000/svg" width="480" height="360" viewBox="0 0 480 360"><rect x="140" y="100" width="200" height="160" fill="#9966ff" stroke="#000000" stroke-width="4"/></svg>';
        await loadCleanVectorSvg(page, rectSvg);

        // Switch to Text tool, then Select All (Cmd/Ctrl+A) so the non-text <rect> IS actively selected in Mode::Text!
        await page.mouse.click(...UI.vecTools.text);
        await waitFrames(page, 4);
        await page.keyboard.press(`${MOD}+a`);
        await waitFrames(page, 4);

        // Click right inside the selected non-text rect and type "OVER"
        await page.mouse.click(UI.vecCanvas.cx - 20, UI.vecCanvas.cy);
        await waitFrames(page, 4);
        await page.keyboard.type('OVER');
        await waitFrames(page, 4);
        await page.mouse.click(720, 260); // commit
        await waitFrames(page, 6);

        const afterSvg = await getCurrentCostumeSvg(page);
        const inspected = await inspectSvgElements(page, afterSvg.svg);
        const createdText = inspected.texts.some(t => t.text.includes('OVER'));
        const pass = createdText && diag.pageErrors.length === 0;
        return checkResult(
            'b7_extra_5d_text_over_selected_shape',
            'P0: Clicking inside a selected non-text shape in Mode::Text creates <text> instead of moving the shape',
            pass,
            { textCount: inspected.texts.length, texts: inspected.texts.map(t => t.text) },
            pass ? null : `No <text> containing "OVER" was created over selected rect (texts=${JSON.stringify(inspected.texts)})`
        );
    } finally {
        await context.close();
    }
}

// 5E: Color Picker Dismiss on Canvas Drag
async function runCheck5E(browser, rwUrl) {
    const { context, page, diag } = await openRustWarp(browser, rwUrl);
    try {
        await resetBlankVector(page);
        await page.mouse.click(...UI.vecTools.rect);
        await waitFrames(page, 4);

        // Popover area strictly left of paint canvas (canvas starts at x=294)
        const popRect = { x: 125, y: 225, w: 155, h: 355 };
        const preOpenPng = await capturePng(page);

        await page.mouse.click(...UI.fillBtn);
        await waitFrames(page, 6);
        const openPng = await capturePng(page);
        const openDiff = diffRegion(preOpenPng, openPng, popRect);

        // Perform a canvas DRAG (press -> move -> release, NOT a click!)
        await drag(page, 440, 380, 560, 470, { steps: 10 });
        await waitFrames(page, 6);
        const postDragPng = await capturePng(page);
        const afterDiff = diffRegion(preOpenPng, postDragPng, popRect);

        const popoverOpened = openDiff.changed >= 2000;
        const popoverDismissed = afterDiff.changed <= 120;
        const pass = popoverOpened && popoverDismissed && diag.pageErrors.length === 0;
        const reasons = [];
        if (!popoverOpened) reasons.push(`Fill popover did not open (diff=${openDiff.changed}px)`);
        if (!popoverDismissed) reasons.push(`Fill popover stayed open after canvas drag (residual diff=${afterDiff.changed}px)`);
        return checkResult(
            'b7_extra_5e_color_picker_dismiss_on_canvas_drag',
            'P0: Color picker popover dismisses cleanly when starting/performing a canvas drag',
            pass,
            { popoverOpened, openDiffPx: openDiff.changed, afterDragDiffPx: afterDiff.changed, popoverDismissed },
            reasons.join('; ') || null
        );
    } finally {
        await context.close();
    }
}

// ---------------------------------------------------------------------------
// Main Orchestrator
// ---------------------------------------------------------------------------
async function main() {
    const buildDir = resolve(cli.build);
    if (!existsSync(buildDir)) {
        throw new Error(`RustWarp build directory not found: ${buildDir}`);
    }
    const useRef = !cli['no-ref'] && existsSync(join(resolve(cli.ref), 'editor.html'));
    const startedAt = new Date().toISOString();
    const checks = [];

    const browser = await launchChromium();
    try {
        let refCjk = null;
        if (useRef) {
            await withStaticSite(resolve(cli.ref), async refUrl => {
                refCjk = await measureReferenceCjk(browser, refUrl);
            });
        }

        await withStaticSite(buildDir, async rwUrl => {
            const runSafe = async (id, title, fn) => {
                try {
                    const res = await fn();
                    if (Array.isArray(res)) checks.push(...res);
                    else checks.push(res);
                } catch (err) {
                    checks.push(checkResult(id, title, false, { exception: String(err?.stack || err) }, err.message));
                }
            };

            await runSafe('b7_extra_1a_deep_600_g_svg_cap', '600-<g> nested SVG depth cap', () => runCheck1A(browser, rwUrl));
            await runSafe('b7_extra_1b_costume_asset_replace_safety', 'CostumeAsset replace safety', () => runCheck1B(browser, rwUrl));
            await runSafe('b7_extra_2a_vector_xml_font_family_pixel', 'Vector XML font-family="Pixel"', () => runCheck2A(browser, rwUrl));
            await runSafe('b7_extra_2b_cjk_vector_and_bitmap_zero_tofu', 'CJK Vector & Bitmap zero tofu', () => runCheck2B(browser, rwUrl, refCjk));
            await runSafe('b7_extra_3_line_and_select', 'Line polyline + fill + partial marquee', () => runChecks3(browser, rwUrl));
            await runSafe('b7_extra_4_reshape', 'Reshape anchor0 / pointed / shift+click / <g>', () => runChecks4(browser, rwUrl));
            await runSafe('b7_extra_5a_cross_mode_copy_paste', 'Cross-mode Vector <-> Bitmap copy/paste', () => runCheck5A(browser, rwUrl));
            await runSafe('b7_extra_5b_pick_colors_from_stage_direct_click', 'pick-colors-from-stage direct click', () => runCheck5B(browser, rwUrl));
            await runSafe('b7_extra_5c_bitmap_whole_canvas_flip_hv', 'Bitmap whole-canvas Flip H/V', () => runCheck5C(browser, rwUrl));
            await runSafe('b7_extra_5d_text_over_selected_shape', 'Text over selected shape', () => runCheck5D(browser, rwUrl));
            await runSafe('b7_extra_5e_color_picker_dismiss_on_canvas_drag', 'Color picker dismiss on canvas drag', () => runCheck5E(browser, rwUrl));
        });
    } finally {
        await browser.close();
    }

    const passed = checks.filter(c => c.pass).length;
    const failed = checks.length - passed;
    const report = {
        suite: 'batch7_extras',
        startedAt,
        finishedAt: new Date().toISOString(),
        buildDir,
        refUsed: useRef ? resolve(cli.ref) : null,
        summary: { total: checks.length, passed, failed },
        checks,
    };

    const outPath = resolve(cli.out);
    await mkdir(dirname(outPath), { recursive: true });
    await writeFile(outPath, JSON.stringify(report, null, 2) + '\n', 'utf8');

    console.log(`\n=== Batch 7 Extra Verification (${passed}/${checks.length} passed, ${failed} failed) ===`);
    for (const c of checks) {
        const mark = c.pass ? 'PASS' : 'FAIL';
        console.log(`  [${mark}] ${c.id}${c.reason ? ` -- ${c.reason}` : ''}`);
    }
    console.log(`Report saved to: ${outPath}\n`);

    process.exitCode = failed === 0 ? 0 : 1;
}

main().catch(err => {
    console.error(err);
    process.exit(2);
});
