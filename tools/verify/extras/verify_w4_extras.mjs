#!/usr/bin/env node
// Wave 4 Core TurboWarp Parity Deep Verification Harness for RustWarp
// Covers WP-2, WP-3, WP-4, WP-6, WP-7, WP-9.
//
// Strictly read-only against the build directory.
// Uses ephemeral port 0 via tools/pixeldiff/static-site.mjs and Playwright/pngjs
// from tools/pixeldiff/node_modules.
//
// Usage:
//   node verify_w4_extras.mjs [--build /path/to/web/dist] [--out /path/to/report.json] [--only id1,id2] [--shots|--no-shots]

import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { deflateRawSync, deflateSync } from 'node:zlib';

import { withStaticSite } from '../../pixeldiff/static-site.mjs';
import {
    capturePngSafe,
    DEFAULT_BUILD_DIR as DEFAULT_BUILD,
    DEFAULT_OUT_DIR,
    PNG,
    chromium,
    getChromiumLaunchOptions,
} from '../helpers.mjs';

const DEFAULT_OUT = join(DEFAULT_OUT_DIR, 'w4-extras/report.json');

const VIEWPORT = { width: 1280, height: 720 };
const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';

const DEFAULT_ENABLED_ADDONS = [
    'bitmap-copy', 'block-cherry-picking', 'block-switching', 'block-duplicate', 'color-picker',
    'drag-drop', 'editor-searchable-dropdowns', 'editor-comment-previews', 'editor-devtools',
    'find-bar', 'folders', 'jump-to-def', 'middle-click-popup', 'move-to-top-bottom', 'pause',
    'mute-project', 'paint-skew', 'onion-skinning', 'pick-colors-from-stage', 'rename-broadcasts',
    'reorder-custom-inputs',
];
const DISABLED_ADDONS = Object.fromEntries(DEFAULT_ENABLED_ADDONS.map(id => [id, { enabled: false }]));

function parseCli(argv) {
    const opts = {
        build: DEFAULT_BUILD,
        out: DEFAULT_OUT,
        only: null,
        shots: true,
    };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--build' && argv[i + 1]) opts.build = resolve(argv[++i]);
        else if (a.startsWith('--build=')) opts.build = resolve(a.slice('--build='.length));
        else if (a === '--out' && argv[i + 1]) opts.out = resolve(argv[++i]);
        else if (a.startsWith('--out=')) opts.out = resolve(a.slice('--out='.length));
        else if (a === '--only' && argv[i + 1]) opts.only = new Set(argv[++i].split(',').map(s => s.trim()).filter(Boolean));
        else if (a.startsWith('--only=')) opts.only = new Set(a.slice('--only='.length).split(',').map(s => s.trim()).filter(Boolean));
        else if (a === '--no-shots') opts.shots = false;
        else if (a === '--shots') opts.shots = true;
    }
    return opts;
}

const OPTS = parseCli(process.argv.slice(2));
const SHOTS_DIR = join(dirname(OPTS.out), 'shots');

// ============================================================================
// Minimal deterministic ZIP / SB3 / PNG builders (zero external deps)
// ============================================================================

const CRC32_TABLE = (() => {
    const tbl = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
        let c = i;
        for (let k = 0; k < 8; k++) {
            c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
        }
        tbl[i] = c >>> 0;
    }
    return tbl;
})();

function crc32(buf) {
    let crc = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
        crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
    }
    return (crc ^ 0xffffffff) >>> 0;
}

function buildZip(entries) {
    const localParts = [];
    const centralParts = [];
    let offset = 0;

    for (const { name, data, compress = true } of entries) {
        const nameBuf = Buffer.from(name, 'utf8');
        const rawBuf = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
        const compBuf = compress ? deflateRawSync(rawBuf) : rawBuf;
        const method = compress ? 8 : 0;
        const crc = crc32(rawBuf);

        const local = Buffer.alloc(30 + nameBuf.length);
        local.writeUInt32LE(0x04034b50, 0);
        local.writeUInt16LE(20, 4);
        local.writeUInt16LE(0, 6);
        local.writeUInt16LE(method, 8);
        local.writeUInt16LE(0, 10);
        local.writeUInt16LE(0, 12);
        local.writeUInt32LE(crc, 14);
        local.writeUInt32LE(compBuf.length, 18);
        local.writeUInt32LE(rawBuf.length, 22);
        local.writeUInt16LE(nameBuf.length, 26);
        local.writeUInt16LE(0, 28);
        nameBuf.copy(local, 30);

        localParts.push(local, compBuf);

        const central = Buffer.alloc(46 + nameBuf.length);
        central.writeUInt32LE(0x02014b50, 0);
        central.writeUInt16LE(20, 4);
        central.writeUInt16LE(20, 6);
        central.writeUInt16LE(0, 8);
        central.writeUInt16LE(method, 10);
        central.writeUInt16LE(0, 12);
        central.writeUInt16LE(0, 14);
        central.writeUInt32LE(crc, 16);
        central.writeUInt32LE(compBuf.length, 20);
        central.writeUInt32LE(rawBuf.length, 24);
        central.writeUInt16LE(nameBuf.length, 28);
        central.writeUInt16LE(0, 30);
        central.writeUInt16LE(0, 32);
        central.writeUInt16LE(0, 34);
        central.writeUInt16LE(0, 36);
        central.writeUInt32LE(0, 38);
        central.writeUInt32LE(offset, 42);
        nameBuf.copy(central, 46);
        centralParts.push(central);

        offset += local.length + compBuf.length;
    }

    const centralDir = Buffer.concat(centralParts);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(0, 4);
    eocd.writeUInt16LE(0, 6);
    eocd.writeUInt16LE(entries.length, 8);
    eocd.writeUInt16LE(entries.length, 10);
    eocd.writeUInt32LE(centralDir.length, 12);
    eocd.writeUInt32LE(offset, 16);
    eocd.writeUInt16LE(0, 20);

    return Buffer.concat([...localParts, centralDir, eocd]);
}

function makeSolidPng(width, height, r, g, b, a = 255) {
    const png = new PNG({ width, height });
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const idx = (y * width + x) * 4;
            png.data[idx] = r;
            png.data[idx + 1] = g;
            png.data[idx + 2] = b;
            png.data[idx + 3] = a;
        }
    }
    return PNG.sync.write(png);
}

function md5Hex(buf) {
    return createHash('md5').update(buf).digest('hex');
}

const STAGE_SVG = Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" width="480" height="360" viewBox="0 0 480 360"><rect width="480" height="360" fill="#ffffff"/></svg>',
    'utf8'
);
const STAGE_SVG_MD5 = md5Hex(STAGE_SVG);

const SPRITE1_SVG = Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="80" viewBox="0 0 80 80"><rect x="4" y="4" width="72" height="72" rx="12" fill="#4c97ff"/></svg>',
    'utf8'
);
const SPRITE1_SVG_MD5 = md5Hex(SPRITE1_SVG);

const SPRITE2_SVG = Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="80" viewBox="0 0 80 80"><circle cx="40" cy="40" r="34" fill="#9966ff"/></svg>',
    'utf8'
);
const SPRITE2_SVG_MD5 = md5Hex(SPRITE2_SVG);

function makeStageTarget(extraVariables = {}) {
    return {
        isStage: true,
        name: 'Stage',
        variables: extraVariables,
        lists: {},
        broadcasts: {},
        blocks: {},
        comments: {},
        currentCostume: 0,
        costumes: [
            {
                assetId: STAGE_SVG_MD5,
                name: 'backdrop1',
                md5ext: `${STAGE_SVG_MD5}.svg`,
                dataFormat: 'svg',
                rotationCenterX: 240,
                rotationCenterY: 180,
            },
        ],
        sounds: [],
        volume: 100,
        layerOrder: 0,
    };
}

function buildTwoSpriteBlockDropSb3() {
    const project = {
        targets: [
            makeStageTarget(),
            {
                isStage: false,
                name: 'Sprite1',
                variables: {},
                lists: {},
                broadcasts: {},
                blocks: {
                    w4_move_blk: {
                        opcode: 'motion_movesteps',
                        next: null,
                        parent: null,
                        inputs: {
                            STEPS: [1, [4, '10']],
                        },
                        fields: {},
                        shadow: false,
                        topLevel: true,
                        x: 80,
                        y: 80,
                    },
                },
                comments: {},
                currentCostume: 0,
                costumes: [
                    {
                        assetId: SPRITE1_SVG_MD5,
                        name: 'costume1',
                        md5ext: `${SPRITE1_SVG_MD5}.svg`,
                        dataFormat: 'svg',
                        bitmapResolution: 1,
                        rotationCenterX: 40,
                        rotationCenterY: 40,
                    },
                ],
                sounds: [],
                volume: 100,
                visible: true,
                x: -70,
                y: 0,
                size: 100,
                direction: 90,
                draggable: false,
                rotationStyle: 'all around',
                layerOrder: 1,
            },
            {
                isStage: false,
                name: 'Sprite2',
                variables: {},
                lists: {},
                broadcasts: {},
                blocks: {},
                comments: {},
                currentCostume: 0,
                costumes: [
                    {
                        assetId: SPRITE2_SVG_MD5,
                        name: 'costume1',
                        md5ext: `${SPRITE2_SVG_MD5}.svg`,
                        dataFormat: 'svg',
                        bitmapResolution: 1,
                        rotationCenterX: 40,
                        rotationCenterY: 40,
                    },
                ],
                sounds: [],
                volume: 100,
                visible: true,
                x: 80,
                y: 0,
                size: 100,
                direction: 90,
                draggable: false,
                rotationStyle: 'all around',
                layerOrder: 2,
            },
        ],
        monitors: [],
        extensions: [],
        meta: {
            semver: '3.0.0',
            vm: '0.2.0',
            agent: 'RustWarp-W4-Verifier',
        },
    };
    return buildZip([
        { name: 'project.json', data: JSON.stringify(project) },
        { name: `${STAGE_SVG_MD5}.svg`, data: STAGE_SVG },
        { name: `${SPRITE1_SVG_MD5}.svg`, data: SPRITE1_SVG },
        { name: `${SPRITE2_SVG_MD5}.svg`, data: SPRITE2_SVG },
    ]);
}

function buildCloudProjectSb3() {
    const project = {
        targets: [
            makeStageTarget({
                w4_cloud_var_1: ['\u2601 HighScore', 9001, true],
            }),
            {
                isStage: false,
                name: 'CloudSprite',
                variables: {},
                lists: {},
                broadcasts: {},
                blocks: {},
                comments: {},
                currentCostume: 0,
                costumes: [
                    {
                        assetId: SPRITE1_SVG_MD5,
                        name: 'costume1',
                        md5ext: `${SPRITE1_SVG_MD5}.svg`,
                        dataFormat: 'svg',
                        bitmapResolution: 1,
                        rotationCenterX: 40,
                        rotationCenterY: 40,
                    },
                ],
                sounds: [],
                volume: 100,
                visible: true,
                x: 0,
                y: 0,
                size: 100,
                direction: 90,
                draggable: false,
                rotationStyle: 'all around',
                layerOrder: 1,
            },
        ],
        monitors: [],
        extensions: [],
        meta: {
            semver: '3.0.0',
            vm: '0.2.0',
            agent: 'RustWarp-W4-Verifier',
        },
    };
    return buildZip([
        { name: 'project.json', data: JSON.stringify(project) },
        { name: `${STAGE_SVG_MD5}.svg`, data: STAGE_SVG },
        { name: `${SPRITE1_SVG_MD5}.svg`, data: SPRITE1_SVG },
    ]);
}

// ============================================================================
// Playwright & image/telemetry helpers
// ============================================================================

async function launchBrowser() {
    return chromium.launch(getChromiumLaunchOptions());
}

function installTelemetryScript() {
    return ({ localStorageInit }) => {
        if (localStorageInit && typeof localStorageInit === 'object') {
            try {
                for (const [k, v] of Object.entries(localStorageInit)) {
                    if (v === null) localStorage.removeItem(k);
                    else localStorage.setItem(k, typeof v === 'string' ? v : JSON.stringify(v));
                }
            } catch {
                // ignore
            }
        }
        const state = {
            fillTexts: [],
            measureTexts: [],
            openedUrls: [],
            unhandledRejections: [],
        };
        window.__rwW4 = state;

        window.addEventListener('unhandledrejection', ev => {
            state.unhandledRejections.push(String(ev.reason?.stack || ev.reason?.message || ev.reason));
        });

        const origOpen = window.open;
        window.open = function (url, ...rest) {
            state.openedUrls.push(String(url ?? ''));
            return null;
        };

        const origFillText = CanvasRenderingContext2D.prototype.fillText;
        CanvasRenderingContext2D.prototype.fillText = function (text, x, y, ...rest) {
            if (typeof text === 'string' && text.length > 0 && state.fillTexts.length < 12000) {
                state.fillTexts.push({ text, font: this.font, fillStyle: this.fillStyle, t: performance.now() });
            }
            return origFillText.call(this, text, x, y, ...rest);
        };

        const origMeasureText = CanvasRenderingContext2D.prototype.measureText;
        CanvasRenderingContext2D.prototype.measureText = function (text) {
            const m = origMeasureText.call(this, text);
            if (typeof text === 'string' && text.length > 0 && state.measureTexts.length < 12000) {
                state.measureTexts.push({ text, font: this.font, width: m.width, t: performance.now() });
            }
            return m;
        };
    };
}

async function createIsolatedPage(browser, { disableDefaultAddons = true, extraLocalStorage = null } = {}) {
    const localStorageInit = {
        'tw:language': 'en',
        ...(disableDefaultAddons ? { 'tw:addons': DISABLED_ADDONS } : {}),
        ...(extraLocalStorage || {}),
    };
    const context = await browser.newContext({
        viewport: VIEWPORT,
        deviceScaleFactor: 1,
        locale: 'en',
        timezoneId: 'UTC',
        colorScheme: 'light',
        serviceWorkers: 'block',
        acceptDownloads: true,
    });
    await context.addInitScript(installTelemetryScript(), { localStorageInit });
    const page = await context.newPage();
    const pageErrors = [];
    const consoleErrors = [];
    page.on('pageerror', err => pageErrors.push(String(err?.stack || err?.message || err)));
    page.on('console', msg => {
        if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    return { context, page, pageErrors, consoleErrors };
}

async function waitForFrames(page, count = 6) {
    await page.evaluate(n => new Promise(resolve => {
        let left = n;
        const step = () => {
            if (--left <= 0) resolve();
            else requestAnimationFrame(step);
        };
        requestAnimationFrame(step);
    }), count);
}

async function waitForEditorReady(page, { requireTargets = true, timeout = 25000 } = {}) {
    await page.waitForFunction(needTargets => {
        const c = document.getElementById('rustwarp-canvas');
        return Boolean(
            window.vm?.initialized &&
            window.rustwarpHost &&
            (!needTargets || (window.vm.runtime?.targets?.length ?? 0) >= 2) &&
            c && c.width > 0 && c.height > 0
        );
    }, requireTargets, { timeout });
    await waitForFrames(page, 8);
    await page.waitForTimeout(250);
}

async function clearTelemetry(page) {
    await page.evaluate(() => {
        if (window.__rwW4) {
            window.__rwW4.fillTexts.length = 0;
            window.__rwW4.measureTexts.length = 0;
        }
    });
}

async function getTelemetryStrings(page) {
    return page.evaluate(() => {
        const s = window.__rwW4;
        if (!s) return { fill: [], measure: [], all: [] };
        const fill = s.fillTexts.map(e => e.text);
        const measure = s.measureTexts.map(e => e.text);
        return {
            fill,
            measure,
            all: Array.from(new Set([...fill, ...measure])),
        };
    });
}

async function capturePng(page, shotName = null) {
    const savePath = OPTS.shots && shotName ? join(SHOTS_DIR, `${shotName}.png`) : null;
    return capturePngSafe(page, { savePath });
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
        ratio: total ? Number((matches / total).toFixed(4)) : 0,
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
            const d =
                Math.abs(pngA.data[idx] - pngB.data[idx]) +
                Math.abs(pngA.data[idx + 1] - pngB.data[idx + 1]) +
                Math.abs(pngA.data[idx + 2] - pngB.data[idx + 2]);
            total++;
            if (d > threshold) changed++;
        }
    }
    return { changed, total, ratio: total ? Number((changed / total).toFixed(4)) : 0 };
}

// Menu bar item spans from the rendered row.
//
// `scratch-gui/src/components/menu-bar/menu-bar.css:48-76` gives the bar `$menu-bar-height`
// (3rem = 48px, `css/units.css:8`) and every `.menu-bar-item` holds an icon, its label and a caret.
// `crates/rw-gui/src/menu_bar.rs` lays the items out from the bar's left edge with 4px gaps inside
// an item, while two items are separated by `GAP` (8px) plus both 8px paddings, i.e. 24px of plain
// bar fill. Scanning the bar's centre row and merging runs closer than 12px therefore yields one
// span per item, so the harness clicks the painted rect instead of a hard-coded x.
function menuBarItemSpans(png) {
    const at = (x, yy) => {
        const idx = (yy * png.width + x) * 4;
        return [png.data[idx], png.data[idx + 1], png.data[idx + 2]];
    };
    const spansInRow = y => {
        const [barR, barG, barB] = at(2, 2); // bar fill; x=2 sits inside the first item's 8px padding
        const runs = [];
        let run = null;
        for (let x = 0; x < Math.min(png.width, 520); x++) {
            const [r, g, b] = at(x, y);
            const ink = Math.abs(r - barR) + Math.abs(g - barG) + Math.abs(b - barB) > 90;
            if (ink) {
                if (run) run.x1 = x;
                else run = { x0: x, x1: x };
            } else if (run) {
                runs.push(run);
                run = null;
            }
        }
        if (run) runs.push(run);
        const merged = [];
        for (const r of runs) {
            const prev = merged[merged.length - 1];
            if (prev && r.x0 - prev.x1 <= 12) prev.x1 = r.x1;
            else merged.push({ ...r });
        }
        return merged
            .filter(s => s.x1 - s.x0 >= 12)
            .map(s => ({ x0: s.x0, x1: s.x1, cx: Math.round((s.x0 + s.x1) / 2) }));
    };
    // The 48px bar centres its runs on y=24; the neighbouring rows are sampled only so a glyph
    // row that happens to be blank cannot hide the items.
    for (const y of [24, 20, 28, 16, 32]) {
        const spans = spansInRow(y);
        if (spans.length >= 3) return spans;
    }
    return [];
}

function makeResult(id, wp, name, pass, details = {}, reason = null) {
    return {
        id,
        wp,
        name,
        pass: Boolean(pass),
        ...(reason ? { reason } : {}),
        details,
    };
}

// ============================================================================
// Check 1: w4_mic_indicator (WP-2)
// ============================================================================

async function check_w4_mic_indicator({ editorUrl }, browser) {
    const { context, page, pageErrors } = await createIsolatedPage(browser);
    try {
        await page.goto(editorUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
        await waitForEditorReady(page);

        const stageOverlaysRect = await page.evaluate(() => {
            const el = document.getElementById('stage-overlays');
            if (!el) return null;
            const r = el.getBoundingClientRect();
            return { x: r.left, y: r.top, w: r.width, h: r.height, hidden: el.hidden };
        });

        const bottomRightRect = stageOverlaysRect
            ? {
                x: stageOverlaysRect.x + stageOverlaysRect.w - 84,
                y: stageOverlaysRect.y + stageOverlaysRect.h - 84,
                w: 84,
                h: 84,
            }
            : { x: 1188, y: 370, w: 84, h: 84 };

        const readMicDom = () => page.evaluate(() => {
            const overlays = document.getElementById('stage-overlays');
            const oRect = overlays ? overlays.getBoundingClientRect() : null;
            const mic = document.getElementById('mic-indicator')
                || overlays?.querySelector('[id*="mic-indicator"], [class*="mic-indicator"]');
            if (!mic) return { exists: false, overlaysExists: Boolean(overlays) };
            const cs = getComputedStyle(mic);
            const r = mic.getBoundingClientRect();
            const img = mic.querySelector('img');
            const svg = mic.querySelector('svg');
            const imgRect = img ? img.getBoundingClientRect() : null;
            return {
                exists: true,
                insideStageOverlays: Boolean(overlays && overlays.contains(mic)),
                hidden: Boolean(mic.hidden),
                display: cs.display,
                visibility: cs.visibility,
                opacity: Number(cs.opacity),
                rect: { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) },
                overlaysRect: oRect
                    ? { x: Math.round(oRect.left), y: Math.round(oRect.top), w: Math.round(oRect.width), h: Math.round(oRect.height) }
                    : null,
                hasImg: Boolean(img),
                imgComplete: Boolean(img?.complete),
                imgNaturalWidth: img?.naturalWidth ?? 0,
                imgNaturalHeight: img?.naturalHeight ?? 0,
                imgRect: imgRect
                    ? { x: Math.round(imgRect.left), y: Math.round(imgRect.top), w: Math.round(imgRect.width), h: Math.round(imgRect.height) }
                    : null,
                hasSvg: Boolean(svg),
            };
        });

        const beforeDom = await readMicDom();
        const beforePng = await capturePng(page, 'w4_mic_before');

        // Emit MIC_LISTENING = true through vm.runtime (which forwards to vm.emit('MIC_LISTENING'))
        const listenerInfo = await page.evaluate(() => {
            const vmCount = window.vm.listenerCount('MIC_LISTENING');
            const rtCount = window.vm.runtime.listenerCount('MIC_LISTENING');
            window.vm.runtime.emit('MIC_LISTENING', true);
            return { vmListenerCount: vmCount, runtimeListenerCount: rtCount };
        });
        await waitForFrames(page, 6);
        await page.waitForTimeout(160);

        const onDom = await readMicDom();
        const onPng = await capturePng(page, 'w4_mic_on');
        const diffOn = diffRegion(beforePng, onPng, bottomRightRect, 15);

        // Emit MIC_LISTENING = false
        await page.evaluate(() => {
            window.vm.runtime.emit('MIC_LISTENING', false);
        });
        await waitForFrames(page, 6);
        await page.waitForTimeout(120);

        const offDom = await readMicDom();
        const offPng = await capturePng(page, 'w4_mic_off');
        const diffOffVsBefore = diffRegion(beforePng, offPng, bottomRightRect, 15);

        const isVisible = d => Boolean(
            d.exists &&
            d.insideStageOverlays &&
            !d.hidden &&
            d.display !== 'none' &&
            d.visibility !== 'hidden' &&
            d.opacity > 0.1 &&
            d.rect.w >= 10 &&
            d.rect.h >= 10
        );
        const isHidden = d => Boolean(
            !d.exists || d.hidden || d.display === 'none' || d.visibility === 'hidden' || d.rect.w === 0 || d.rect.h === 0
        );

        const visibleOn = isVisible(onDom);
        const hiddenBefore = isHidden(beforeDom);
        const hiddenOff = isHidden(offDom);
        const imgOk = Boolean((onDom.hasImg && onDom.imgComplete && onDom.imgNaturalWidth > 0) || onDom.hasSvg);

        let inBottomRight = false;
        if (visibleOn && onDom.overlaysRect) {
            const oRight = onDom.overlaysRect.x + onDom.overlaysRect.w;
            const oBottom = onDom.overlaysRect.y + onDom.overlaysRect.h;
            const mRight = onDom.rect.x + onDom.rect.w;
            const mBottom = onDom.rect.y + onDom.rect.h;
            inBottomRight =
                mRight <= oRight + 4 &&
                mRight >= oRight - 64 &&
                mBottom <= oBottom + 4 &&
                mBottom >= oBottom - 64;
        }

        const pixelShown = diffOn.changed >= 20;
        const pixelRestored = diffOffVsBefore.changed <= 10;

        const pass =
            onDom.exists &&
            hiddenBefore &&
            visibleOn &&
            inBottomRight &&
            imgOk &&
            pixelShown &&
            hiddenOff &&
            pixelRestored &&
            pageErrors.length === 0;

        const reasons = [];
        if (!onDom.exists) reasons.push('#mic-indicator element missing from #stage-overlays');
        if (!hiddenBefore) reasons.push('mic indicator was not initially hidden');
        if (!visibleOn) reasons.push('mic indicator did not become visible after MIC_LISTENING(true)');
        if (visibleOn && !inBottomRight) reasons.push(`mic indicator not in bottom-right of #stage-overlays (rect=${JSON.stringify(onDom.rect)})`);
        if (visibleOn && !imgOk) reasons.push('mic indicator image/SVG failed to load');
        if (!pixelShown) reasons.push(`bottom-right stage overlay did not paint mic pixels (diff=${diffOn.changed})`);
        if (!hiddenOff) reasons.push('mic indicator did not hide after MIC_LISTENING(false)');
        if (!pixelRestored) reasons.push(`bottom-right stage overlay did not clear after MIC_LISTENING(false) (diff=${diffOffVsBefore.changed})`);
        if (pageErrors.length) reasons.push(`pageErrors=${pageErrors.length}`);

        return makeResult(
            'w4_mic_indicator',
            'WP-2',
            'VM MIC_LISTENING true/false shows & hides bottom-right #stage-overlays mic indicator',
            pass,
            {
                stageOverlaysRect,
                listenerInfo,
                beforeDom,
                onDom,
                offDom,
                diffOn,
                diffOffVsBefore,
                pageErrors,
            },
            pass ? null : reasons.join('; ')
        );
    } finally {
        await context.close();
    }
}

// ============================================================================
// Check 2: w4_target_highlight_and_block_drop (WP-3)
// ============================================================================

async function check_w4_target_highlight_and_block_drop({ editorUrl }, browser) {
    const { context, page, pageErrors } = await createIsolatedPage(browser);
    try {
        await page.goto(editorUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
        await waitForEditorReady(page);

        // Load deterministic 2-sprite SB3 (Sprite1 has motion_movesteps at (80,80); Sprite2 has 0 blocks)
        const sb3 = buildTwoSpriteBlockDropSb3();
        await page.setInputFiles('#project-file', {
            name: 'w4-two-sprites.sb3',
            mimeType: 'application/x.scratch.sb3',
            buffer: sb3,
        });
        await page.waitForFunction(() => {
            const names = (window.vm?.runtime?.targets || []).map(t => t.getName());
            return names.includes('Sprite1') && names.includes('Sprite2') &&
                window.vm.editingTarget?.getName() === 'Sprite1';
        }, null, { timeout: 15000 });
        await waitForFrames(page, 10);
        await page.waitForTimeout(300);

        // Compute Target Pane Sprite1 & Sprite2 tile centers from 1280x720 layout:
        // target_wrapper = (790, 462)..(1272, 720), selector_rect = (790, 462)..(1192, 720)
        // inner = (791, 463)..(1191, 721), sprite_info.HEIGHT = 101 => list_rect.top = 564
        // content_w = 392, tile_w = 70.4, step_x = 78.4, TILE_HEIGHT = 64, MARGIN = 4
        // Tile 0 (Sprite1): x = 799..869.4, y = 572..636 -> center (834, 604)
        // Tile 1 (Sprite2): x = 877.4..947.8, y = 572..636 -> center (912, 604)
        const SPRITE1_TILE = { x: 799, y: 572, w: 70, h: 64, cx: 834, cy: 604 };
        const SPRITE2_TILE = { x: 877, y: 572, w: 70, h: 64, cx: 912, cy: 604 };
        const STAGE_RECT = { x: 791, y: 93, w: 480, h: 360 };

        // --- Part A: Clicking a sprite triggers Stage accent bounding-box flash ---
        const stageBeforePng = await capturePng(page, 'w4_th_stage_before');

        // Install live DOM watcher for #target-highlight inside #stage-overlays
        await page.evaluate(() => {
            const overlays = document.getElementById('stage-overlays');
            const obsState = {
                elementFound: false,
                visibleSamples: [],
                peakOpacity: 0,
            };
            window.__rwThObs = obsState;
            const sample = () => {
                const el = document.getElementById('target-highlight')
                    || overlays?.querySelector('[id*="target-highlight"], [class*="target-highlight"]');
                if (!el) return;
                obsState.elementFound = true;
                const cs = getComputedStyle(el);
                const r = el.getBoundingClientRect();
                const op = Number(cs.opacity);
                if (!el.hidden && cs.display !== 'none' && r.width > 4 && r.height > 4) {
                    if (op > obsState.peakOpacity) obsState.peakOpacity = op;
                    if (obsState.visibleSamples.length < 20) {
                        obsState.visibleSamples.push({
                            t: Math.round(performance.now()),
                            x: Math.round(r.left),
                            y: Math.round(r.top),
                            w: Math.round(r.width),
                            h: Math.round(r.height),
                            opacity: Number(op.toFixed(3)),
                            borderColor: cs.borderColor,
                            backgroundColor: cs.backgroundColor,
                        });
                    }
                }
            };
            const start = performance.now();
            const tick = () => {
                sample();
                if (performance.now() - start < 950) requestAnimationFrame(tick);
            };
            requestAnimationFrame(tick);
        });

        // Click Sprite2 tile (switching Sprite1 -> Sprite2) to trigger TargetHighlight flash on Stage
        await page.mouse.click(SPRITE2_TILE.cx, SPRITE2_TILE.cy);
        await page.waitForTimeout(70);
        const stageFlashPng = await capturePng(page, 'w4_th_stage_flash');

        // Check red accent pixels around Stage during flash (Sprite2 is at x=+80, y=0 => stage px ~(1111, 273))
        const isRedAccent = (r, g, b) => r > 180 && (r - g) > 55 && (r - b) > 55;
        const stageRedBefore = scanRegion(stageBeforePng, STAGE_RECT, isRedAccent);
        const stageRedFlash = scanRegion(stageFlashPng, STAGE_RECT, isRedAccent);
        const stageFlashDiff = diffRegion(stageBeforePng, stageFlashPng, STAGE_RECT, 18);

        // Wait for 750ms flash animation to finish
        await page.waitForTimeout(900);
        const stageAfterFlashPng = await capturePng(page, 'w4_th_stage_after');
        const stageAfterDiff = diffRegion(stageBeforePng, stageAfterFlashPng, STAGE_RECT, 18);

        const thObs = await page.evaluate(() => {
            const overlays = document.getElementById('stage-overlays');
            const el = document.getElementById('target-highlight')
                || overlays?.querySelector('[id*="target-highlight"], [class*="target-highlight"]');
            const cs = el ? getComputedStyle(el) : null;
            return {
                ...window.__rwThObs,
                afterHidden: el ? (el.hidden || cs.display === 'none' || Number(cs.opacity) < 0.05) : null,
            };
        });

        // Switch back to Sprite1 so its motion_movesteps block is visible in the Code workspace for Part B
        await page.mouse.click(SPRITE1_TILE.cx, SPRITE1_TILE.cy);
        await page.waitForFunction(
            () => window.vm?.editingTarget?.getName() === 'Sprite1',
            null,
            { timeout: 5000 }
        );
        await waitForFrames(page, 8);
        await page.waitForTimeout(250);

        const stageHighlightDomShown = thObs.elementFound && thObs.visibleSamples.length > 0;
        const stageHighlightPixelsShown = (stageRedFlash.matches - stageRedBefore.matches) >= 80 && stageFlashDiff.changed >= 100;
        const stageHighlightShown = stageHighlightDomShown || stageHighlightPixelsShown;
        const stageHighlightFaded = stageHighlightDomShown
            ? Boolean(thObs.afterHidden) && stageAfterDiff.changed <= 40
            : stageHighlightPixelsShown && stageAfterDiff.changed <= 40;

        // --- Part B: Drag workspace block from Sprite1 onto Sprite2 tile in Target Pane ---
        // Spy on vm.shareBlocksToTarget
        await page.evaluate(() => {
            window.__rwShareCalls = [];
            const orig = window.vm.shareBlocksToTarget.bind(window.vm);
            window.vm.shareBlocksToTarget = async function (blocks, targetId, fromTargetId) {
                const list = Array.isArray(blocks) ? blocks : [];
                window.__rwShareCalls.push({
                    blocksCount: list.length,
                    opcodes: list.map(b => b?.opcode).filter(Boolean),
                    targetId,
                    fromTargetId,
                });
                return orig(blocks, targetId, fromTargetId);
            };
        });

        const beforeBlocksState = await page.evaluate(() => {
            const s1 = window.vm.runtime.targets.find(t => !t.isStage && t.getName() === 'Sprite1');
            const s2 = window.vm.runtime.targets.find(t => !t.isStage && t.getName() === 'Sprite2');
            const opcodes = t => Object.values(t?.blocks?._blocks || {}).map(b => b.opcode);
            return {
                editingTarget: window.vm.editingTarget?.getName() ?? null,
                sprite1Id: s1?.id ?? null,
                sprite2Id: s2?.id ?? null,
                sprite1Opcodes: opcodes(s1),
                sprite2Opcodes: opcodes(s2),
            };
        });

        // Locate Motion-blue block inside Code workspace (x: 315..760, y: 100..500)
        const workspacePng = await capturePng(page, 'w4_drop_before');
        const WORKSPACE_SCAN = { x: 318, y: 100, w: 440, h: 400 };
        const motionBlue = scanRegion(
            workspacePng,
            WORKSPACE_SCAN,
            (r, g, b) => b > 215 && r < 105 && g > 125 && g < 185
        );
        // Fallback center for block at VM (80,80): workspace.min (311,93) + (80,80)*0.675 = (365,147) -> body ~(405,163)
        const dragStart = motionBlue.bbox
            ? {
                x: Math.round(motionBlue.bbox.x + motionBlue.bbox.w * 0.35),
                y: Math.round(motionBlue.bbox.y + motionBlue.bbox.h * 0.5),
            }
            : { x: 405, y: 163 };

        const GLOW_SCAN = {
            x: SPRITE2_TILE.x - 14,
            y: SPRITE2_TILE.y - 14,
            w: SPRITE2_TILE.w + 28,
            h: SPRITE2_TILE.h + 28,
        };
        // #7fff1e (127, 255, 30) shadow halo blended onto light background produces high green, lower blue, g >= r + 14
        const isNeonGreenGlow = (r, g, b) => g >= 195 && (g - b) >= 30 && (g - r) >= 14;
        const greenBefore = scanRegion(workspacePng, GLOW_SCAN, isNeonGreenGlow);

        // Execute smooth drag from Sprite1's workspace block onto Sprite2's tile
        await page.mouse.move(dragStart.x, dragStart.y);
        await page.mouse.down();
        await page.mouse.move(dragStart.x + 16, dragStart.y + 8, { steps: 4 });
        await page.mouse.move(SPRITE2_TILE.cx, SPRITE2_TILE.cy, { steps: 24 });
        await waitForFrames(page, 3);
        const hoverPng = await capturePng(page, 'w4_drop_hover');
        const hoverTileDiff = diffRegion(workspacePng, hoverPng, GLOW_SCAN, 18);

        await page.mouse.up();
        // Capture rapidly inside the 250ms #7fff1e glow window!
        await waitForFrames(page, 1);
        const glowPng1 = await capturePng(page, 'w4_drop_glow_1');
        await waitForFrames(page, 2);
        const glowPng2 = await capturePng(page, 'w4_drop_glow_2');

        const greenGlow1 = scanRegion(glowPng1, GLOW_SCAN, isNeonGreenGlow);
        const greenGlow2 = scanRegion(glowPng2, GLOW_SCAN, isNeonGreenGlow);
        const peakGreenDelta = Math.max(greenGlow1.matches, greenGlow2.matches) - greenBefore.matches;

        // Wait for async shareBlocksToTarget & glow fade
        await page.waitForTimeout(450);
        const afterDropPng = await capturePng(page, 'w4_drop_after');
        const greenAfterFade = scanRegion(afterDropPng, GLOW_SCAN, isNeonGreenGlow);

        const afterBlocksState = await page.evaluate(() => {
            const s1 = window.vm.runtime.targets.find(t => !t.isStage && t.getName() === 'Sprite1');
            const s2 = window.vm.runtime.targets.find(t => !t.isStage && t.getName() === 'Sprite2');
            const opcodes = t => Object.values(t?.blocks?._blocks || {}).map(b => b.opcode);
            return {
                editingTarget: window.vm.editingTarget?.getName() ?? null,
                sprite1Opcodes: opcodes(s1),
                sprite2Opcodes: opcodes(s2),
                shareCalls: window.__rwShareCalls || [],
            };
        });

        const shareCalledForSprite2 = afterBlocksState.shareCalls.some(
            c => c.targetId === beforeBlocksState.sprite2Id && c.blocksCount >= 1
        );
        const sprite2ReceivedBlock = afterBlocksState.sprite2Opcodes.includes('motion_movesteps');
        const sprite1RetainedBlock = afterBlocksState.sprite1Opcodes.includes('motion_movesteps');
        const greenGlowDetected = peakGreenDelta >= 20;

        const pass =
            stageHighlightShown &&
            stageHighlightFaded &&
            shareCalledForSprite2 &&
            sprite2ReceivedBlock &&
            sprite1RetainedBlock &&
            greenGlowDetected &&
            pageErrors.length === 0;

        const reasons = [];
        if (!stageHighlightShown) reasons.push(`clicking Sprite1 did not trigger Stage TargetHighlight flash (domElement=${thObs.elementFound}, visibleSamples=${thObs.visibleSamples.length}, redDelta=${stageRedFlash.matches - stageRedBefore.matches})`);
        else if (!stageHighlightFaded) reasons.push('Stage TargetHighlight flash did not fade/hide after ~750ms');
        if (!shareCalledForSprite2) reasons.push(`dragging block onto Sprite2 did not call shareBlocksToTarget (calls=${afterBlocksState.shareCalls.length})`);
        if (!sprite2ReceivedBlock) reasons.push(`Sprite2 did not receive motion_movesteps block (opcodes=${JSON.stringify(afterBlocksState.sprite2Opcodes)})`);
        if (!sprite1RetainedBlock) reasons.push(`Sprite1 lost its motion_movesteps block on drop (opcodes=${JSON.stringify(afterBlocksState.sprite1Opcodes)})`);
        if (!greenGlowDetected) reasons.push(`#7fff1e receivedBlocks glow not detected on Sprite2 tile (peakGreenDelta=${peakGreenDelta})`);
        if (pageErrors.length) reasons.push(`pageErrors=${pageErrors.length}`);

        return makeResult(
            'w4_target_highlight_and_block_drop',
            'WP-3',
            'Sprite click flashes Stage TargetHighlight; dragging block onto Sprite2 calls shareBlocksToTarget (copy without deleting) and flashes #7fff1e',
            pass,
            {
                stageHighlight: {
                    thObs,
                    stageRedBefore: stageRedBefore.matches,
                    stageRedFlash: stageRedFlash.matches,
                    stageFlashDiff,
                    stageAfterDiff,
                    stageHighlightShown,
                    stageHighlightFaded,
                },
                blockDrop: {
                    motionBlueBbox: motionBlue.bbox,
                    dragStart,
                    beforeBlocksState,
                    afterBlocksState,
                    hoverTileDiff,
                    greenBefore: greenBefore.matches,
                    greenGlow1: greenGlow1.matches,
                    greenGlow2: greenGlow2.matches,
                    greenAfterFade: greenAfterFade.matches,
                    peakGreenDelta,
                    shareCalledForSprite2,
                    sprite2ReceivedBlock,
                    sprite1RetainedBlock,
                    greenGlowDetected,
                },
                pageErrors,
            },
            pass ? null : reasons.join('; ')
        );
    } finally {
        await context.close();
    }
}

// ============================================================================
// Check 3: w4_player_metadata_author_description (WP-4)
// ============================================================================

async function check_w4_player_metadata_author_description({ baseUrl, editorUrl }, browser) {
    const { context, page, pageErrors } = await createIsolatedPage(browser);
    try {
        const cloudSb3 = buildCloudProjectSb3();
        const avatarPng = makeSolidPng(32, 32, 0x3b, 0x82, 0xf6, 0xff);
        let metaFetches = 0;
        let projectFetches = 0;
        let avatarFetches = 0;

        await page.route(/^https:\/\/trampoline\.turbowarp\.(?:org|xyz)\/api\/projects\/123456789/i, route => {
            metaFetches++;
            return route.fulfill({
                status: 200,
                contentType: 'application/json',
                headers: { 'Access-Control-Allow-Origin': '*' },
                body: JSON.stringify({
                    id: 123456789,
                    title: 'Wave4 Cloud Showcase',
                    author: { id: 424242, username: 'AdaLovelace' },
                    instructions: 'Press green flag! Credit @griffpatch see https://turbowarp.org #games',
                    description: 'Built for #turbowarp thanks @GarboMuffin',
                    project_token: 'w4_tok_123456789',
                }),
            });
        });
        await page.route(/^https:\/\/trampoline\.turbowarp\.(?:org|xyz)\/avatars\/424242/i, route => {
            avatarFetches++;
            return route.fulfill({
                status: 200,
                contentType: 'image/png',
                headers: { 'Access-Control-Allow-Origin': '*' },
                body: avatarPng,
            });
        });
        await page.route(/^https:\/\/projects\.scratch\.mit\.edu\/123456789/i, route => {
            projectFetches++;
            return route.fulfill({
                status: 200,
                contentType: 'application/x.scratch.sb3',
                headers: { 'Access-Control-Allow-Origin': '*' },
                body: cloudSb3,
            });
        });
        // Prevent external studio/extension network hangs
        await page.route(/^https:\/\/trampoline\.turbowarp\.(?:org|xyz)\/api\/studios\//i, route =>
            route.fulfill({ status: 200, contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*' }, body: '[]' })
        );

        await page.goto(`${baseUrl}?player=1#123456789`, { waitUntil: 'domcontentloaded', timeout: 20000 });
        await waitForEditorReady(page);
        await page.waitForFunction(
            () => window.vm?.runtime?.targets?.some(t => t.getName() === 'CloudSprite'),
            null,
            { timeout: 15000 }
        ).catch(() => {});
        await waitForFrames(page, 10);
        await page.waitForTimeout(350);

        const vmState = await page.evaluate(() => ({
            hasCloudData: Boolean(window.vm?.runtime?.hasCloudData?.()),
            targets: (window.vm?.runtime?.targets || []).map(t => t.getName()),
            docTitle: document.title,
        }));

        await capturePng(page, 'w4_player_meta_top');

        // Scroll below-stage area so both TWCloudVariableBadge and Description are rendered
        await page.mouse.move(640, 600);
        for (let i = 0; i < 6; i++) {
            await page.mouse.wheel(0, 180);
            await waitForFrames(page, 3);
        }
        await page.waitForTimeout(150);
        const scrolledPng = await capturePng(page, 'w4_player_meta_scrolled');

        const metaTelemetry = await getTelemetryStrings(page);
        const allTextJoined = metaTelemetry.all.join('\n');

        const sawTitle = metaTelemetry.all.some(s => s.includes('Wave4 Cloud Showcase'));
        const sawAuthor = metaTelemetry.all.some(s => s.includes('AdaLovelace'));
        const sawAuthorInfo = sawTitle && sawAuthor;

        const sawCloudBadge = metaTelemetry.all.some(s => /this project uses cloud variables/i.test(s))
            || (metaTelemetry.all.some(s => /cloud variables/i.test(s)) && metaTelemetry.all.some(s => /change their username|learn more about cloud/i.test(s)));

        const sawInstructionsHeading = metaTelemetry.all.some(s => /^instructions$/i.test(s.trim()) || s.includes('Press green flag!'));
        const sawCreditsHeading = metaTelemetry.all.some(s => /notes and credits/i.test(s) || s.includes('Built for'));
        const sawDescription = sawInstructionsHeading && sawCreditsHeading;

        // Linkifier splits @user, #tag, and https:// URLs into distinct text runs
        const sawAtMention = metaTelemetry.all.some(s => s.trim() === '@griffpatch' || s.trim() === '@GarboMuffin');
        const sawHashtag = metaTelemetry.all.some(s => s.trim() === '#games' || s.trim() === '#turbowarp');
        const sawUrlLink = metaTelemetry.all.some(s => s.trim() === 'https://turbowarp.org');
        const sawLinkifiedTokens = sawAtMention && sawHashtag && sawUrlLink;

        // Also check link-colored blue pixels in below-stage column (x: 390..890, y: 500..718)
        const linkBlueBelowStage = scanRegion(
            scrolledPng,
            { x: 390, y: 500, w: 500, h: 218 },
            (r, g, b) => b > 170 && (b - r) > 70 && g < 160
        );

        // Open the player Edit menu from its rendered rect. The player document is one scroll
        // (`rw-app/src/lib.rs::show_player`: `.menu` is in normal flow, not fixed), so the
        // description scroll above carried the bar off the top — bring the document back to the
        // start first. `rw-gui/src/menu_bar.rs` then draws the bar items from the left edge in a
        // fixed order (Settings, File, Edit, Addons, Advanced, with Compiler only when compile
        // errors exist), so Edit is the third span; a hard-coded x drifts as soon as the label
        // metrics change. The Edit dropdown is identified by its own labels
        // (`menu_bar.rs::edit_entries`: "Turn on Turbo Mode", "Turn on/off 60 FPS Mode").
        await page.mouse.move(640, 600);
        for (let i = 0; i < 10; i++) {
            await page.mouse.wheel(0, -1200);
            await waitForFrames(page, 2);
        }
        await page.waitForTimeout(200);
        const barPng = await capturePng(page, 'w4_player_menu_bar');
        const barItems = menuBarItemSpans(barPng);
        const isEditMenu = all => all.some(s => /turbo mode/i.test(s)) && all.some(s => /fps/i.test(s));
        let editMenuOpened = false;
        let editMenuTelemetry = { all: [] };
        let editMenuClick = null;
        for (const index of [2, 3, 1, 4, 0].filter(i => i < barItems.length)) {
            const item = barItems[index];
            await clearTelemetry(page);
            await page.mouse.click(item.cx, 24);
            await waitForFrames(page, 6);
            await page.waitForTimeout(150);
            const tel = await getTelemetryStrings(page);
            if (isEditMenu(tel.all)) {
                editMenuOpened = true;
                editMenuTelemetry = tel;
                editMenuClick = { index, cx: item.cx, span: [item.x0, item.x1] };
                break;
            }
            // Clicking the same item again closes the dropdown it just opened, so the next
            // candidate starts from a clean bar.
            await page.mouse.click(item.cx, 24);
            await waitForFrames(page, 3);
        }
        await capturePng(page, 'w4_player_edit_menu');

        const editMenuRestoreHits = editMenuTelemetry.all.filter(s =>
            /^restore(\s+(sprite|costume|sound))?$/i.test(s.trim())
        );
        const restoreHiddenInEditMenu = editMenuOpened && editMenuRestoreHits.length === 0;

        const pass =
            vmState.hasCloudData &&
            sawAuthorInfo &&
            sawCloudBadge &&
            sawDescription &&
            sawLinkifiedTokens &&
            restoreHiddenInEditMenu &&
            pageErrors.length === 0;

        const reasons = [];
        if (!vmState.hasCloudData) reasons.push('loaded project did not report vm.runtime.hasCloudData() === true');
        if (!sawAuthorInfo) reasons.push(`AuthorInfo missing in menu bar (sawTitle=${sawTitle}, sawAuthor=${sawAuthor})`);
        if (!sawCloudBadge) reasons.push('TWCloudVariableBadge not rendered below stage');
        if (!sawDescription) reasons.push(`Description missing (instructions=${sawInstructionsHeading}, credits=${sawCreditsHeading})`);
        if (!sawLinkifiedTokens) reasons.push(`linkified @user/#tag/URL runs missing (@mention=${sawAtMention}, #tag=${sawHashtag}, url=${sawUrlLink})`);
        if (!editMenuOpened) reasons.push('Player Edit menu did not open on click');
        else if (!restoreHiddenInEditMenu) reasons.push(`Player Edit menu still renders Restore item(s): ${JSON.stringify(editMenuRestoreHits)}`);
        if (pageErrors.length) reasons.push(`pageErrors=${pageErrors.length}`);

        return makeResult(
            'w4_player_metadata_author_description',
            'WP-4',
            'Player mode (?player=1) renders AuthorInfo, linkified Description, TWCloudVariableBadge, and hides Restore in Edit menu',
            pass,
            {
                network: { metaFetches, projectFetches, avatarFetches },
                vmState,
                sawTitle,
                sawAuthor,
                sawAuthorInfo,
                sawCloudBadge,
                sawInstructionsHeading,
                sawCreditsHeading,
                sawDescription,
                linkifier: { sawAtMention, sawHashtag, sawUrlLink, sawLinkifiedTokens, linkBlueBelowStage: linkBlueBelowStage.matches },
                editMenu: {
                    opened: editMenuOpened,
                    click: editMenuClick,
                    barItems,
                    restoreHits: editMenuRestoreHits,
                    restoreHiddenInEditMenu,
                    sampleStrings: editMenuTelemetry.all.slice(0, 25),
                },
                metaTextSample: metaTelemetry.all.filter(s => s.length >= 3).slice(0, 60),
                pageErrors,
            },
            pass ? null : reasons.join('; ')
        );
    } finally {
        await context.close();
    }
}

// ============================================================================
// Check 4: w4_http_404_451_load_error (WP-6)
// ============================================================================

async function runProjectErrorCase(baseUrl, browser, { projectId, status, bodyObj, shotName }) {
    const { context, page, pageErrors, consoleErrors } = await createIsolatedPage(browser);
    try {
        let hits = 0;
        await page.route(new RegExp(`^https://trampoline\\.turbowarp\\.(?:org|xyz)/api/projects/${projectId}`, 'i'), route => {
            hits++;
            return route.fulfill({
                status,
                contentType: 'application/json',
                headers: { 'Access-Control-Allow-Origin': '*' },
                body: JSON.stringify(bodyObj),
            });
        });
        await page.route(/^https:\/\/trampoline\.turbowarp\.(?:org|xyz)\/api\/studios\//i, route =>
            route.fulfill({ status: 200, contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*' }, body: '[]' })
        );

        await page.goto(`${baseUrl}?player=1#${projectId}`, { waitUntil: 'domcontentloaded', timeout: 20000 });
        await waitForEditorReady(page, { requireTargets: false });
        // Give async fetch & error event time to reach WASM and paint
        await page.waitForTimeout(700);
        await waitForFrames(page, 8);

        const png = await capturePng(page, shotName);
        const telemetry = await getTelemetryStrings(page);
        const domText = await page.evaluate(() => ({
            startupError: document.getElementById('startup-error')?.hidden ? '' : (document.getElementById('startup-error')?.textContent || ''),
            bodyText: (document.body?.innerText || '').trim(),
            stageHidden: Boolean(document.getElementById('stage')?.hidden),
        }));

        // Check red error surface (#ff4c4c) or modal overlay in stage/center region
        const redSurface = scanRegion(
            png,
            { x: 400, y: 100, w: 480, h: 360 },
            (r, g, b) => r > 220 && g < 110 && b < 110
        );

        const combined = [...telemetry.all, domText.startupError, domText.bodyText].filter(Boolean);
        return {
            hits,
            combined,
            domText,
            redSurfaceRatio: redSurface.ratio,
            pageErrors,
            consoleErrors,
        };
    } finally {
        await context.close();
    }
}

async function check_w4_http_404_451_load_error({ baseUrl, editorUrl }, browser) {
    const res404 = await runProjectErrorCase(baseUrl, browser, {
        projectId: '999999404',
        status: 404,
        bodyObj: { error: 'Not found', sentinel: 'RAW_JSON_SENTINEL_404' },
        shotName: 'w4_err_404',
    });

    const res451 = await runProjectErrorCase(baseUrl, browser, {
        projectId: '999999451',
        status: 451,
        bodyObj: {
            error: 'Unavailable for legal reasons',
            url: 'https://example.com/dmca-notice-451',
            sentinel: 'RAW_JSON_SENTINEL_451',
        },
        shotName: 'w4_err_451',
    });

    const hasMatch = (arr, re) => arr.some(s => re.test(s));

    const friendly404 = hasMatch(res404.combined, /unshared/i);
    const rawJson404 = hasMatch(res404.combined, /RAW_JSON_SENTINEL_404|\{"error":/i);
    const corruptModal404 = hasMatch(res404.combined, /sb3fix/i);
    const notSilent404 = friendly404 && (res404.redSurfaceRatio > 0.25 || hasMatch(res404.combined, /reload|wrong|learn more|project id/i));

    const friendly451 = hasMatch(res451.combined, /copyright|legal|unavailable/i);
    const notice451 = hasMatch(res451.combined, /read the notice|notice|copyright claim/i);
    const rawJson451 = hasMatch(res451.combined, /RAW_JSON_SENTINEL_451|\{"error":/i);
    const corruptModal451 = hasMatch(res451.combined, /sb3fix/i);
    const notSilent451 = friendly451 && (res451.redSurfaceRatio > 0.25 || notice451);

    const distinct404vs451 =
        friendly404 &&
        friendly451 &&
        !hasMatch(res404.combined, /copyright claim|read the notice/i) &&
        !hasMatch(res451.combined, /this project is unshared/i);

    const allPageErrors = [...res404.pageErrors, ...res451.pageErrors];
    const pass =
        res404.hits >= 1 &&
        res451.hits >= 1 &&
        notSilent404 &&
        !rawJson404 &&
        !corruptModal404 &&
        notSilent451 &&
        !rawJson451 &&
        !corruptModal451 &&
        distinct404vs451 &&
        allPageErrors.length === 0;

    const reasons = [];
    if (res404.hits < 1) reasons.push('HTTP 404 metadata route was never requested');
    if (!friendly404) reasons.push('HTTP 404 did not render friendly unshared UX');
    if (rawJson404) reasons.push('HTTP 404 leaked raw JSON response');
    if (corruptModal404) reasons.push('HTTP 404 fell through to corrupt-sb3 sb3fix modal');
    if (res451.hits < 1) reasons.push('HTTP 451 metadata route was never requested');
    if (!friendly451) reasons.push('HTTP 451 did not render friendly legal/copyright unavailable UX');
    if (rawJson451) reasons.push('HTTP 451 leaked raw JSON response');
    if (corruptModal451) reasons.push('HTTP 451 fell through to corrupt-sb3 sb3fix modal');
    if (friendly404 && friendly451 && !distinct404vs451) reasons.push('HTTP 404 and 451 UX were not distinct');
    if (allPageErrors.length) reasons.push(`pageErrors=${allPageErrors.length}`);

    return makeResult(
        'w4_http_404_451_load_error',
        'WP-6',
        'Intercepting project fetch with HTTP 404 & 451 renders distinct friendly unshared / legal-unavailable UX (not silent or raw JSON)',
        pass,
        {
            case404: {
                hits: res404.hits,
                friendly404,
                notSilent404,
                rawJson404,
                corruptModal404,
                redSurfaceRatio: res404.redSurfaceRatio,
                domText: res404.domText,
                sampleStrings: res404.combined.filter(s => s.length >= 4).slice(0, 40),
                consoleErrors: res404.consoleErrors.slice(0, 5),
            },
            case451: {
                hits: res451.hits,
                friendly451,
                notice451,
                notSilent451,
                rawJson451,
                corruptModal451,
                redSurfaceRatio: res451.redSurfaceRatio,
                domText: res451.domText,
                sampleStrings: res451.combined.filter(s => s.length >= 4).slice(0, 40),
                consoleErrors: res451.consoleErrors.slice(0, 5),
            },
            distinct404vs451,
            pageErrors: allPageErrors,
        },
        pass ? null : reasons.join('; ')
    );
}

// ============================================================================
// Check 5: w4_auto_select_extension_category (WP-7)
// ============================================================================

async function check_w4_auto_select_extension_category({ editorUrl }, browser) {
    const { context, page, pageErrors } = await createIsolatedPage(browser);
    try {
        // Prevent Extension Library from stalling on external gallery metadata
        await page.route(/^https:\/\/extensions\.turbowarp\.org\//i, route =>
            route.fulfill({
                status: 200,
                contentType: 'application/json',
                headers: { 'Access-Control-Allow-Origin': '*' },
                body: JSON.stringify({ extensions: [] }),
            })
        );

        await page.goto(editorUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
        await waitForEditorReady(page);

        const FLYOUT_RECT = { x: 64, y: 100, w: 244, h: 550 };
        // The rail column is 60px wide (scratch-blocks/core/css.js:1300) and runs from the tab panel
        // top down to the Add Extension button (gui.css:236-248, 3.25rem = 52px). Scan the whole
        // visible rail so a category pinned at the bottom (where every extension lands, after
        // "Addons") still counts as "visible in the rail".
        const RAIL_RECT = { x: 2, y: 94, w: 56, h: 540 };
        const isPenTeal = (r, g, b) => r < 55 && g > 155 && g < 215 && b > 115 && b < 175 && (g - r) > 110;
        const isMotionBlue = (r, g, b) => b > 215 && r > 45 && r < 110 && g > 125 && g < 185;
        // A category carrying a `blockIconURI` renders `.scratchCategoryItemIcon` instead of the
        // coloured `.scratchCategoryItemBubble` (scratch-blocks/core/toolbox.js:717-728 and
        // scratch-vm/src/engine/runtime.js:1746-1755). Pen ships `blockIconURI`
        // (scratch-vm/src/extensions/scratch3_pen/index.js:17,304-312), so its rail row is the pen
        // glyph in #575e75/#4c97ff — never the #0FBD8C teal dot the check used to look for.
        // Verified against live TurboWarp: Pen row => {icon:true, bubble:false,
        // colors:['#575e75','#4c97ff']}, y=604.5 inside a rail spanning y=93..969.
        // `$colour_toolboxSelected` #e9eef2 (scratch-blocks/core/colours.js:99) fills the selected
        // row only (css.js:1338-1341), so its presence proves a category is selected; its position
        // proves *which* one, since the only other candidate (Motion) sits at the rail top.
        const isToolboxSelected = (r, g, b) => r >= 228 && r <= 238 && g >= 232 && g <= 242 && b >= 236 && b <= 246;
        const isPenIconInk = (r, g, b) => r >= 66 && r <= 86 && g >= 141 && g <= 161 && b >= 245 && b <= 255;

        const beforePng = await capturePng(page, 'w4_ext_before');
        const beforePenFlyout = scanRegion(beforePng, FLYOUT_RECT, isPenTeal);
        const beforeMotionFlyout = scanRegion(beforePng, FLYOUT_RECT, isMotionBlue);

        // Locate the "Add Extension" button at bottom of category rail (x=30, accent red button at bottom of categories).
        // Scan x=10..50, y=620..718 for red accent (#ff4c4c) button to be immune to backpack bar height changes.
        const addExtBtn = scanRegion(
            beforePng,
            { x: 5, y: 610, w: 52, h: 108 },
            (r, g, b) => r > 220 && g < 110 && b < 110
        );
        const addExtClick = addExtBtn.bbox
            ? {
                x: Math.round(addExtBtn.bbox.x + addExtBtn.bbox.w / 2),
                y: Math.round(addExtBtn.bbox.y + addExtBtn.bbox.h / 2),
            }
            : { x: 30, y: 660 };

        await clearTelemetry(page);
        await page.mouse.click(addExtClick.x, addExtClick.y);
        await waitForFrames(page, 8);
        await page.waitForTimeout(250);

        const libPng = await capturePng(page, 'w4_ext_library_open');
        const libTelemetry = await getTelemetryStrings(page);
        const libraryOpened = libTelemetry.all.some(s => /choose an extension/i.test(s))
            || libTelemetry.all.some(s => s.trim() === 'Pen');

        // Click the "Pen" card (index 1 in builtin_extensions: Music at x=8..324, Pen at x=324..640, y=130..360)
        await clearTelemetry(page);
        await page.mouse.click(482, 230);

        await page.waitForFunction(
            () => Boolean(window.vm?.extensionManager?.isExtensionLoaded?.('pen')),
            null,
            { timeout: 10000 }
        ).catch(() => {});
        await waitForFrames(page, 12);
        await page.waitForTimeout(350);

        // Nudge pointer inside flyout to guarantee fresh paint
        await page.mouse.move(180, 300);
        await waitForFrames(page, 6);

        const afterPng = await capturePng(page, 'w4_ext_after');
        const afterTelemetry = await getTelemetryStrings(page);
        const penLoaded = await page.evaluate(() => Boolean(window.vm?.extensionManager?.isExtensionLoaded?.('pen')));

        const afterPenFlyout = scanRegion(afterPng, FLYOUT_RECT, isPenTeal);
        const afterMotionFlyout = scanRegion(afterPng, FLYOUT_RECT, isMotionBlue);
        const afterPenRail = scanRegion(afterPng, RAIL_RECT, isPenTeal);
        const afterPenRailIcon = scanRegion(afterPng, RAIL_RECT, isPenIconInk);
        const afterRailSelected = scanRegion(afterPng, RAIL_RECT, isToolboxSelected);
        const flyoutDiff = diffRegion(beforePng, afterPng, FLYOUT_RECT, 18);

        const sawPenBlockText = afterTelemetry.all.some(s => /erase all|stamp|pen down|pen up|set pen/i.test(s));
        const flyoutScrolledToPen =
            afterPenFlyout.matches >= 1500 &&
            afterMotionFlyout.matches < Math.max(500, beforeMotionFlyout.matches * 0.25) &&
            flyoutDiff.changed >= 2000;
        // Pen is auto-selected once a `$colour_toolboxSelected` #e9eef2 band appears in the rail below
        // the Motion row (y<160), *or* the extension-category icon ink shows up there. Motion is row 0
        // at the rail top; extension categories are appended after "Addons", so a selected band or
        // pen glyph lower down can only be the newly added category.
        const railBandLow = bbox => Boolean(bbox) && bbox.y >= 160;
        const penRowSelected = railBandLow(afterRailSelected.bbox) && afterRailSelected.matches >= 120;
        const penIconVisible = railBandLow(afterPenRailIcon.bbox) && afterPenRailIcon.matches >= 12;
        const penCategoryVisibleInRail = penRowSelected || penIconVisible;

        const pass =
            libraryOpened &&
            penLoaded &&
            flyoutScrolledToPen &&
            penCategoryVisibleInRail &&
            pageErrors.length === 0;

        const reasons = [];
        if (!libraryOpened) reasons.push(`Extension Library did not open on Add Extension click at (${addExtClick.x},${addExtClick.y})`);
        if (!penLoaded) reasons.push('Pen extension was not loaded after clicking Pen card');
        if (!flyoutScrolledToPen) {
            reasons.push(
                `Toolbox flyout did not auto-scroll to Pen category (penTealPx=${afterPenFlyout.matches}, motionBlueBefore=${beforeMotionFlyout.matches}, motionBlueAfter=${afterMotionFlyout.matches}, flyoutDiff=${flyoutDiff.changed})`
            );
        }
        if (!penCategoryVisibleInRail) reasons.push(`Pen category not auto-selected in left category rail (selectedPx=${afterRailSelected.matches}, selectedBbox=${JSON.stringify(afterRailSelected.bbox)}, penRowSelected=${penRowSelected}, penIconInkPx=${afterPenRailIcon.matches})`);
        if (pageErrors.length) reasons.push(`pageErrors=${pageErrors.length}`);

        return makeResult(
            'w4_auto_select_extension_category',
            'WP-7',
            'Adding an extension (Pen) automatically selects & scrolls the Block Toolbox to the newly added extension category',
            pass,
            {
                addExtBtnBbox: addExtBtn.bbox,
                addExtClick,
                libraryOpened,
                penLoaded,
                beforePenFlyout: beforePenFlyout.matches,
                afterPenFlyout: afterPenFlyout.matches,
                beforeMotionFlyout: beforeMotionFlyout.matches,
                afterMotionFlyout: afterMotionFlyout.matches,
                afterPenRail: afterPenRail.matches,
                afterPenRailIcon: afterPenRailIcon.matches,
                afterPenRailIconBbox: afterPenRailIcon.bbox,
                afterRailSelected: afterRailSelected.matches,
                afterRailSelectedBbox: afterRailSelected.bbox,
                penRowSelected,
                penIconVisible,
                flyoutDiff,
                sawPenBlockText,
                flyoutScrolledToPen,
                penCategoryVisibleInRail,
                afterTextSample: afterTelemetry.all.slice(0, 30),
                pageErrors,
            },
            pass ? null : reasons.join('; ')
        );
    } finally {
        await context.close();
    }
}

// ============================================================================
// Check 6: w4_project_title_select_all_and_clean_blur (WP-9)
// ============================================================================

async function check_w4_project_title_select_all_and_clean_blur({ baseUrl, editorUrl }, browser) {
    // Part A: Editor Menu Bar Project Title Input (select-all on focus + unchanged blur does not mark dirty)
    let editorDetails = {};
    let playerDetails = {};
    const allPageErrors = [];

    // --- Part A: Editor Menu Bar Project Title Input ---
    {
        const { context, page, pageErrors } = await createIsolatedPage(browser);
        try {
            await page.goto(editorUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
            await waitForEditorReady(page);

            // Install PROJECT_CHANGED counter & beforeunload dirty probe
            await page.evaluate(() => {
                window.__rwProjectChangedCount = 0;
                window.vm.on('PROJECT_CHANGED', () => {
                    window.__rwProjectChangedCount++;
                });
                window.__rwProbeDirty = () => {
                    const ev = new Event('beforeunload', { cancelable: true });
                    window.dispatchEvent(ev);
                    const fnRes = typeof window.onbeforeunload === 'function' ? window.onbeforeunload(ev) : null;
                    return {
                        projectChangedCount: window.__rwProjectChangedCount,
                        beforeUnloadPrevented: Boolean(ev.defaultPrevented || fnRes != null),
                    };
                };
            });

            // Locate Editor Menu Bar project title input (to the right of the divider around x=520..730, y=8..40)
            // Compute exact center by clicking inside the title field (x=600, y=24)
            const editorBeforePng = await capturePng(page, 'w4_title_editor_before');
            const dirtyBefore = await page.evaluate(() => window.__rwProbeDirty());

            // Focus title input -> blur immediately WITHOUT editing
            await page.mouse.click(600, 24);
            await waitForFrames(page, 5);
            const focusedPng = await capturePng(page, 'w4_title_editor_focused');
            const titleBoxFocusedDiff = diffRegion(editorBeforePng, focusedPng, { x: 510, y: 4, w: 230, h: 40 }, 20);

            // Blur by clicking neutral area on workspace
            await page.mouse.click(520, 320);
            await waitForFrames(page, 6);
            await page.waitForTimeout(150);
            const dirtyAfterCleanBlur = await page.evaluate(() => window.__rwProbeDirty());

            // Now focus again and press a single character 'Q' to test select-all on focus!
            await clearTelemetry(page);
            await page.mouse.click(600, 24);
            await waitForFrames(page, 5);
            await page.keyboard.type('Q');
            await waitForFrames(page, 6);
            await capturePng(page, 'w4_title_editor_typed');
            const typedTelemetry = await getTelemetryStrings(page);

            // Commit blur
            await page.mouse.click(520, 320);
            await waitForFrames(page, 5);

            // Check whether typing 'Q' replaced "Project" with "Q" (select-all) vs inserted into "Project" (e.g. "ProjQect"/"ProjectQ")
            const sawMutatedOldTitle = typedTelemetry.all.some(s =>
                /pro.*q|q.*ject|projectq|qproject/i.test(s)
            );
            const sawStandaloneQ = typedTelemetry.all.some(s => s === 'Q');
            const selectAll = titleBoxFocusedDiff.changed > 100 && sawStandaloneQ && !sawMutatedOldTitle;
            const markedDirtyOnCleanBlur =
                dirtyAfterCleanBlur.projectChangedCount > dirtyBefore.projectChangedCount ||
                (!dirtyBefore.beforeUnloadPrevented && dirtyAfterCleanBlur.beforeUnloadPrevented);

            editorDetails = {
                titleBoxFocusedDiff: titleBoxFocusedDiff.changed,
                dirtyBefore,
                dirtyAfterCleanBlur,
                markedDirtyOnCleanBlur,
                sawStandaloneQ,
                sawMutatedOldTitle,
                selectAll,
                typedStringsSample: typedTelemetry.all.filter(s => s.length <= 24).slice(0, 20),
            };
            allPageErrors.push(...pageErrors);
        } finally {
            await context.close();
        }
    }

    // --- Part B: Player tw-project-input (WP-9.2: select-all on focus + clean blur no reload) ---
    {
        const { context, page, pageErrors } = await createIsolatedPage(browser);
        try {
            const sb3 = buildTwoSpriteBlockDropSb3();
            let customUrlFetches = 0;

            await page.route(/^https:\/\/example\.com\/w4-12345\.sb3/i, route => {
                customUrlFetches++;
                return route.fulfill({
                    status: 200,
                    contentType: 'application/x.scratch.sb3',
                    headers: { 'Access-Control-Allow-Origin': '*' },
                    body: sb3,
                });
            });
            await page.route(/^https:\/\/trampoline\.turbowarp\.(?:org|xyz)\/api\/studios\//i, route =>
                route.fulfill({ status: 200, contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*' }, body: '[]' })
            );

            await page.goto(`${baseUrl}?player=1`, { waitUntil: 'domcontentloaded', timeout: 20000 });
            await waitForEditorReady(page);

            // Player tw-project-input is at (399, 470, w=486, h=34) -> center (642, 487)
            const INPUT_CENTER = { x: 642, y: 487 };

            // First, type a custom URL into tw-project-input and press Enter to load it
            await page.mouse.click(INPUT_CENTER.x, INPUT_CENTER.y);
            await waitForFrames(page, 4);
            await page.keyboard.press(`${MOD}+a`);
            await page.keyboard.type('https://example.com/w4-12345.sb3');
            await page.keyboard.press('Enter');
            await page.waitForFunction(
                () => window.vm?.runtime?.targets?.some(t => t.getName() === 'Sprite2'),
                null,
                { timeout: 10000 }
            ).catch(() => {});
            await page.mouse.click(200, 300); // ensure blurred
            await waitForFrames(page, 8);
            await page.waitForTimeout(300);

            const fetchesAfterSubmit = customUrlFetches;

            // Now focus tw-project-input and blur WITHOUT changing text -> must NOT reload!
            await page.mouse.click(INPUT_CENTER.x, INPUT_CENTER.y);
            await waitForFrames(page, 5);
            await page.mouse.click(200, 300);
            await waitForFrames(page, 8);
            await page.waitForTimeout(350);

            const fetchesAfterCleanBlur = customUrlFetches;
            const reloadsOnCleanBlur = fetchesAfterCleanBlur - fetchesAfterSubmit;
            const cleanBlurNoReload = fetchesAfterSubmit >= 1 && reloadsOnCleanBlur === 0;

            // Now focus tw-project-input again and press single key 'Z' -> should select-all and replace URL with 'Z'!
            await clearTelemetry(page);
            await page.mouse.click(INPUT_CENTER.x, INPUT_CENTER.y);
            await waitForFrames(page, 5);
            await page.keyboard.type('Z');
            await waitForFrames(page, 6);
            await capturePng(page, 'w4_player_input_typed');
            const typedTelemetry = await getTelemetryStrings(page);

            const sawMutatedUrl = typedTelemetry.all.some(s =>
                s.includes('example.com') && s.includes('Z')
            );
            const sawStandaloneZ = typedTelemetry.all.some(s => s === 'Z');
            const selectAll = sawStandaloneZ && !sawMutatedUrl;

            playerDetails = {
                fetchesAfterSubmit,
                fetchesAfterCleanBlur,
                reloadsOnCleanBlur,
                cleanBlurNoReload,
                sawStandaloneZ,
                sawMutatedUrl,
                selectAll,
                typedStringsSample: typedTelemetry.all.filter(s => s.length <= 60).slice(0, 20),
            };
            allPageErrors.push(...pageErrors);
        } finally {
            await context.close();
        }
    }

    const selectAllPassed = Boolean(editorDetails.selectAll || playerDetails.selectAll);
    const editorCleanBlurOk = !editorDetails.markedDirtyOnCleanBlur;
    const playerCleanBlurOk = Boolean(playerDetails.cleanBlurNoReload);

    const pass =
        selectAllPassed &&
        editorCleanBlurOk &&
        playerCleanBlurOk &&
        allPageErrors.length === 0;

    const reasons = [];
    if (!selectAllPassed) {
        reasons.push(
            `focusing input did not select all text (editorTitle.selectAll=${editorDetails.selectAll}, playerProjectInput.selectAll=${playerDetails.selectAll})`
        );
    }
    if (!editorCleanBlurOk) reasons.push('blurring unchanged Editor project title marked project dirty');
    if (!playerCleanBlurOk) {
        if (playerDetails.fetchesAfterSubmit < 1) {
            reasons.push(
                `Player tw-project-input failed to focus/submit custom URL (fetchesAfterSubmit=${playerDetails.fetchesAfterSubmit})`
            );
        } else {
            reasons.push(
                `blurring unchanged Player tw-project-input reloaded custom URL (fetchesAfterSubmit=${playerDetails.fetchesAfterSubmit}, reloadsOnCleanBlur=${playerDetails.reloadsOnCleanBlur})`
            );
        }
    }
    if (allPageErrors.length) reasons.push(`pageErrors=${allPageErrors.length}`);

    return makeResult(
        'w4_project_title_select_all_and_clean_blur',
        'WP-9',
        'Focusing project input selects all text and blurring unchanged text does not mark project dirty or spuriously reload',
        pass,
        {
            editorTitle: editorDetails,
            playerProjectInput: playerDetails,
            pageErrors: allPageErrors,
        },
        pass ? null : reasons.join('; ')
    );
}

// ============================================================================
// Runner
// ============================================================================

const ALL_CHECKS = [
    ['w4_mic_indicator', check_w4_mic_indicator],
    ['w4_target_highlight_and_block_drop', check_w4_target_highlight_and_block_drop],
    ['w4_player_metadata_author_description', check_w4_player_metadata_author_description],
    ['w4_http_404_451_load_error', check_w4_http_404_451_load_error],
    ['w4_auto_select_extension_category', check_w4_auto_select_extension_category],
    ['w4_project_title_select_all_and_clean_blur', check_w4_project_title_select_all_and_clean_blur],
];

async function main() {
    const startedAt = new Date().toISOString();
    const t0 = Date.now();
    const checks = [];

    await withStaticSite(OPTS.build, async baseUrl => {
        // `web/index.html` (`/`) is the player-only homepage since PR #102
        // (`web/routing.js`). Editor checks load `editor.html`; the `?player=1`
        // project-page checks stay on the site root.
        const site = { baseUrl, editorUrl: new URL('editor.html', baseUrl).href };
        const browser = await launchBrowser();
        try {
            for (const [id, fn] of ALL_CHECKS) {
                if (OPTS.only && !OPTS.only.has(id)) continue;
                const ct0 = Date.now();
                try {
                    const res = await fn(site, browser);
                    res.durationMs = Date.now() - ct0;
                    checks.push(res);
                } catch (err) {
                    checks.push({
                        id,
                        wp: 'ERROR',
                        name: fn.name,
                        pass: false,
                        reason: `SCRIPT_CRASH: ${err?.message || err}`,
                        details: { stack: String(err?.stack || err) },
                        durationMs: Date.now() - ct0,
                    });
                }
            }
        } finally {
            await browser.close();
        }
    });

    const passed = checks.filter(c => c.pass).length;
    const failed = checks.length - passed;
    const crashes = checks.filter(c => typeof c.reason === 'string' && c.reason.startsWith('SCRIPT_CRASH:')).length;

    const report = {
        suite: 'w4-extras',
        build: OPTS.build,
        startedAt,
        durationMs: Date.now() - t0,
        summary: {
            total: checks.length,
            passed,
            failed,
            crashes,
        },
        checks,
    };

    const json = JSON.stringify(report, null, 2);
    if (OPTS.out) {
        await mkdir(dirname(OPTS.out), { recursive: true });
        await writeFile(OPTS.out, `${json}\n`, 'utf8');
    }
    console.log(json);
    if (crashes > 0) process.exitCode = 2;
    else if (failed > 0) process.exitCode = 1;
}

main().catch(err => {
    console.error(JSON.stringify({ fatal: String(err?.stack || err) }, null, 2));
    process.exit(2);
});
