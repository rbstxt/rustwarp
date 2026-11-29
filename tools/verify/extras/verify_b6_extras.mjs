#!/usr/bin/env node
// Batch 6 Deep Verification Harness for RustWarp (read-only against repo).
// Verifies all critical Batch 6 fixes beyond verify_batches.mjs --suite=batch6.

import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { withStaticSite } from '../../pixeldiff/static-site.mjs';
import {
    capturePngSafe,
    DEFAULT_BUILD_DIR,
    DEFAULT_OUT_DIR,
    PNG,
    chromium,
    getChromiumLaunchOptions,
} from '../helpers.mjs';

const VIEWPORT = { width: 1280, height: 720 };

const { values: cli } = parseArgs({
    options: {
        build: { type: 'string', default: DEFAULT_BUILD_DIR },
        out: { type: 'string', default: '' },
        check: { type: 'string', default: '' },
        'no-screenshots': { type: 'boolean', default: false },
        strict: { type: 'boolean', default: false },
    },
});

const SAVE_SHOTS = !cli['no-screenshots'];
const BUILD_DIR = resolve(cli.build);
const OUT_PATH = cli.out ? resolve(cli.out) : join(DEFAULT_OUT_DIR, 'b6-extras/last-report.json');
const SHOTS_DIR = join(dirname(OUT_PATH), 'shots');
const CHECK_FILTER = cli.check
    ? new Set(cli.check.split(',').map(s => s.trim()).filter(Boolean))
    : null;

function shotPath(name) {
    return SAVE_SHOTS ? join(SHOTS_DIR, `${name}.png`) : null;
}

// ---------------------------------------------------------------------------
// Generic Browser, Telemetry & Image Helpers
// ---------------------------------------------------------------------------

async function launchBrowser() {
    return chromium.launch(getChromiumLaunchOptions());
}

function makeInitScript({ localStorageInit = null, hookBridge = false } = {}) {
    return ({ ls, hook }) => {
        if (ls && typeof ls === 'object') {
            try {
                for (const [k, v] of Object.entries(ls)) {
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
            visualReports: [],
        };
        window.__rwB6 = state;

        // Stub window.open to capture OPEN_EXTENSION_DOCS without spawning popups.
        window.open = function (url, target, features) {
            state.openedUrls.push({
                url: url == null ? '' : String(url),
                target: target == null ? '' : String(target),
                features: features == null ? '' : String(features),
                t: performance.now(),
            });
            return null;
        };

        // Capture Canvas2D text calls (used by rw_theme::text::web & rw-blocks render/context menus).
        const origFillText = CanvasRenderingContext2D.prototype.fillText;
        CanvasRenderingContext2D.prototype.fillText = function (text, x, y, ...rest) {
            if (typeof text === 'string' && text.length > 0 && state.fillTexts.length < 6000) {
                state.fillTexts.push({ text, x, y, font: this.font, t: performance.now() });
            }
            return origFillText.call(this, text, x, y, ...rest);
        };

        const origMeasureText = CanvasRenderingContext2D.prototype.measureText;
        CanvasRenderingContext2D.prototype.measureText = function (text) {
            const m = origMeasureText.call(this, text);
            if (typeof text === 'string' && text.length > 0 && state.measureTexts.length < 6000) {
                state.measureTexts.push({ text, width: m.width, font: this.font, t: performance.now() });
            }
            return m;
        };

        if (hook) {
            window.__injectedBinaryQueue = [];
            let realHost;
            Object.defineProperty(window, 'rustwarpHost', {
                configurable: true,
                get() {
                    return realHost;
                },
                set(v) {
                    const origPollBinary = v.pollBinary.bind(v);
                    v.pollBinary = function () {
                        if (window.__injectedBinaryQueue.length > 0) {
                            return window.__injectedBinaryQueue.shift();
                        }
                        return origPollBinary();
                    };
                    realHost = v;
                },
            });
        }
    };
}

const PANIC_RE =
    /panicked at|RuntimeError: unreachable|memory access out of bounds|call stack size exceeded|allocation failed|out of memory|RangeError: Maximum call stack/i;

async function openEditorPage(browser, baseUrl, { localStorageInit = null, hookBridge = false } = {}) {
    const context = await browser.newContext({
        viewport: VIEWPORT,
        deviceScaleFactor: 1,
        locale: 'en',
        timezoneId: 'UTC',
        colorScheme: 'light',
        serviceWorkers: 'block',
    });
    await context.addInitScript(makeInitScript({ localStorageInit, hookBridge }), {
        ls: localStorageInit,
        hook: hookBridge,
    });
    const page = await context.newPage();
    const diag = {
        consoleErrors: [],
        pageErrors: [],
        panics: [],
        crashed: false,
    };
    const record = (kind, text) => {
        if (PANIC_RE.test(text)) diag.panics.push({ kind, text });
    };
    page.on('console', msg => {
        if (msg.type() === 'error') {
            const text = msg.text();
            diag.consoleErrors.push(text);
            record('console.error', text);
        }
    });
    page.on('pageerror', err => {
        const text = String(err?.stack || err?.message || err);
        diag.pageErrors.push(text);
        record('pageerror', text);
    });
    page.on('crash', () => {
        diag.crashed = true;
        diag.panics.push({ kind: 'crash', text: 'Page crashed' });
    });

    // `web/index.html` (`/`) is the player-only homepage since PR #102 (`web/routing.js`);
    // the editor document is `editor.html`, which the local static server answers and
    // Cloudflare Pages canonicalises to `/editor`.
    await page.goto(new URL('editor.html', baseUrl).href, { waitUntil: 'domcontentloaded', timeout: 25000 });
    await page.waitForFunction(
        () => {
            const canvas = document.getElementById('rustwarp-canvas');
            return Boolean(
                window.vm &&
                    window.rustwarpHost &&
                    window.vm.runtime?.targets?.length >= 2 &&
                    canvas &&
                    canvas.width > 0 &&
                    canvas.height > 0
            );
        },
        null,
        { timeout: 25000 }
    );
    await waitForFrames(page, 6);
    await page.waitForTimeout(300);

    // Attach VISUAL_REPORT spy on VM
    await page.evaluate(() => {
        if (window.vm && !window.__rwB6VisualReportHooked) {
            window.__rwB6VisualReportHooked = true;
            window.vm.on('VISUAL_REPORT', payload => {
                window.__rwB6?.visualReports?.push({
                    id: payload?.id ?? null,
                    value: payload?.value != null ? String(payload.value) : null,
                    t: performance.now(),
                });
            });
        }
    });

    return {
        context,
        page,
        diag,
        async close() {
            await context.close().catch(() => {});
        },
    };
}

async function waitForFrames(page, count = 5) {
    await page.evaluate(
        n =>
            new Promise(resolve => {
                let left = n;
                const step = () => {
                    if (--left <= 0) resolve();
                    else requestAnimationFrame(step);
                };
                requestAnimationFrame(step);
            }),
        count
    );
}

async function clearTelemetry(page) {
    await page.evaluate(() => {
        if (window.__rwB6) {
            window.__rwB6.fillTexts.length = 0;
            window.__rwB6.measureTexts.length = 0;
        }
    });
}

async function getTelemetry(page) {
    return page.evaluate(() => ({
        fillTexts: window.__rwB6?.fillTexts?.slice() ?? [],
        measureTexts: window.__rwB6?.measureTexts?.slice() ?? [],
        openedUrls: window.__rwB6?.openedUrls?.slice() ?? [],
        visualReports: window.__rwB6?.visualReports?.slice() ?? [],
    }));
}

async function capturePng(page, saveTo = null) {
    return capturePngSafe(page, { savePath: saveTo });
}

function scanRegion(png, rect, predicate) {
    const x0 = Math.max(0, Math.floor(rect.x));
    const y0 = Math.max(0, Math.floor(rect.y));
    const x1 = Math.min(png.width, Math.ceil(rect.x + rect.w));
    const y1 = Math.min(png.height, Math.ceil(rect.y + rect.h));
    let matches = 0;
    let total = 0;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -1;
    let maxY = -1;
    for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
            const idx = (y * png.width + x) * 4;
            const r = png.data[idx];
            const g = png.data[idx + 1];
            const b = png.data[idx + 2];
            const a = png.data[idx + 3];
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
        ratio: total ? matches / total : 0,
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
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -1;
    let maxY = -1;
    for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
            const idx = (y * pngA.width + x) * 4;
            const d =
                Math.abs(pngA.data[idx] - pngB.data[idx]) +
                Math.abs(pngA.data[idx + 1] - pngB.data[idx + 1]) +
                Math.abs(pngA.data[idx + 2] - pngB.data[idx + 2]);
            total++;
            if (d > threshold) {
                changed++;
                if (x < minX) minX = x;
                if (y < minY) minY = y;
                if (x > maxX) maxX = x;
                if (y > maxY) maxY = y;
            }
        }
    }
    return {
        changed,
        total,
        ratio: total ? changed / total : 0,
        bbox: changed > 0 ? { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 } : null,
    };
}

// Find horizontal bands (vertical clusters) of matching pixels in a vertical strip.
function findBands(png, rect, predicate, { minRowPx = 12, minHeight = 14, gapTolerance = 3 } = {}) {
    const x0 = Math.max(0, Math.floor(rect.x));
    const y0 = Math.max(0, Math.floor(rect.y));
    const x1 = Math.min(png.width, Math.ceil(rect.x + rect.w));
    const y1 = Math.min(png.height, Math.ceil(rect.y + rect.h));
    const bands = [];
    let active = null;
    let emptyRun = 0;
    for (let y = y0; y < y1; y++) {
        let count = 0;
        let rowMinX = Infinity;
        let rowMaxX = -1;
        for (let x = x0; x < x1; x++) {
            const idx = (y * png.width + x) * 4;
            if (predicate(png.data[idx], png.data[idx + 1], png.data[idx + 2], png.data[idx + 3], x, y)) {
                count++;
                if (x < rowMinX) rowMinX = x;
                if (x > rowMaxX) rowMaxX = x;
            }
        }
        if (count >= minRowPx) {
            if (!active) {
                active = { minX: rowMinX, maxX: rowMaxX, minY: y, maxY: y };
            } else {
                if (rowMinX < active.minX) active.minX = rowMinX;
                if (rowMaxX > active.maxX) active.maxX = rowMaxX;
                active.maxY = y;
            }
            emptyRun = 0;
        } else if (active) {
            emptyRun++;
            if (emptyRun > gapTolerance) {
                const h = active.maxY - active.minY + 1;
                if (h >= minHeight) {
                    bands.push({
                        x: active.minX,
                        y: active.minY,
                        w: active.maxX - active.minX + 1,
                        h,
                        cx: Math.round((active.minX + active.maxX) / 2),
                        cy: Math.round((active.minY + active.maxY) / 2),
                    });
                }
                active = null;
                emptyRun = 0;
            }
        }
    }
    if (active) {
        const h = active.maxY - active.minY + 1;
        if (h >= minHeight) {
            bands.push({
                x: active.minX,
                y: active.minY,
                w: active.maxX - active.minX + 1,
                h,
                cx: Math.round((active.minX + active.maxX) / 2),
                cy: Math.round((active.minY + active.maxY) / 2),
            });
        }
    }
    return bands;
}

const isMotionBlue = (r, g, b) => r >= 55 && r <= 95 && g >= 130 && g <= 170 && b >= 225;
const isSensingCyan = (r, g, b) => r >= 70 && r <= 115 && g >= 155 && g <= 200 && b >= 195 && b <= 235;
const isVariablesOrange = (r, g, b) => r >= 225 && g >= 115 && g <= 160 && b <= 55;
const isPinkProcedure = (r, g, b) => r >= 220 && g >= 75 && g <= 125 && b >= 105 && b <= 150;
const isExtBlue = (r, g, b) => r >= 20 && r <= 60 && g >= 85 && g <= 125 && b >= 180 && b <= 225;
const isCheckboxActiveBlue = (r, g, b) => r >= 50 && r <= 110 && g >= 125 && g <= 180 && b >= 220;

// In the flyout (x=61..311), blocks without a checkbox start at x ~ 69 (`MARGIN=12 * 0.675 = 8.1`).
// Blocks WITH a checkbox start at x ~ 94 (`(12 + 37) * 0.675 = 33.1`, so `61 + 33 = 94`),
// and their checkbox center is at `x = 61 + (12 + 12.5) * 0.675 = 77.5`.
const FLYOUT_CHECKBOX_X = 78;

function hasCheckboxLeftOf(band) {
    return band.x >= 88 && band.x <= 108;
}

function isCheckboxVisuallyChecked(png, cy) {
    const hit = scanRegion(
        png,
        { x: FLYOUT_CHECKBOX_X - 9, y: cy - 9, w: 18, h: 18 },
        isCheckboxActiveBlue
    );
    return hit.matches >= 40;
}

// Category rail center Y for 0-based category index (Motion=0, Looks=1, Sound=2, Events=3, Control=4, Sensing=5, Operators=6, Variables=7, MyBlocks=8, Ext0=9)
function categoryY(idx) {
    return 93 + idx * 46 + 23;
}

async function clickCategory(page, idx) {
    await page.mouse.click(30, categoryY(idx));
    await waitForFrames(page, 10);
    await page.waitForTimeout(450);
}

async function scrollFlyout(page, deltaY) {
    await page.mouse.move(185, 360);
    await page.mouse.wheel(0, deltaY);
    await waitForFrames(page, 6);
    await page.waitForTimeout(180);
}

async function injectBlocksViaVm(page, blocks, { clearExisting = true } = {}) {
    await page.evaluate(
        ({ list, clear }) => {
            const vm = window.vm;
            const target = vm.editingTarget;
            if (clear) {
                for (const id of Object.keys({ ...target.blocks._blocks })) {
                    target.blocks.deleteBlock(id);
                }
                if (target.comments) {
                    for (const cid of Object.keys({ ...target.comments })) {
                        delete target.comments[cid];
                    }
                }
            }
            for (const b of list) {
                target.blocks.createBlock(b);
            }
            vm.emitWorkspaceUpdate();
        },
        { list: blocks, clear: clearExisting }
    );
    await waitForFrames(page, 8);
    await page.waitForTimeout(250);
}

// ---------------------------------------------------------------------------
// Minimal Pure-JS ZIP & SB3 Builder (for Check 3 Fuzz/Panic Safety)
// ---------------------------------------------------------------------------

const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    CRC_TABLE[i] = c >>> 0;
}

function crc32(buf) {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
}

function buildZip(files) {
    const enc = new TextEncoder();
    const parts = [];
    const central = [];
    let offset = 0;
    for (const [name, content] of Object.entries(files)) {
        const nameBytes = enc.encode(name);
        const data = content instanceof Uint8Array ? content : enc.encode(content);
        const crc = crc32(data);
        const lh = new Uint8Array(30 + nameBytes.length);
        const lhv = new DataView(lh.buffer);
        lhv.setUint32(0, 0x04034b50, true);
        lhv.setUint16(4, 20, true);
        lhv.setUint32(14, crc, true);
        lhv.setUint32(18, data.length, true);
        lhv.setUint32(22, data.length, true);
        lhv.setUint16(26, nameBytes.length, true);
        lh.set(nameBytes, 30);
        parts.push(lh, data);

        const ch = new Uint8Array(46 + nameBytes.length);
        const chv = new DataView(ch.buffer);
        chv.setUint32(0, 0x02014b50, true);
        chv.setUint16(4, 20, true);
        chv.setUint16(6, 20, true);
        chv.setUint32(16, crc, true);
        chv.setUint32(20, data.length, true);
        chv.setUint32(24, data.length, true);
        chv.setUint16(28, nameBytes.length, true);
        chv.setUint32(42, offset, true);
        ch.set(nameBytes, 46);
        central.push(ch);
        offset += lh.length + data.length;
    }
    const centralSize = central.reduce((s, b) => s + b.length, 0);
    const eocd = new Uint8Array(22);
    const ev = new DataView(eocd.buffer);
    ev.setUint32(0, 0x06054b50, true);
    ev.setUint16(8, central.length, true);
    ev.setUint16(10, central.length, true);
    ev.setUint32(12, centralSize, true);
    ev.setUint32(16, offset, true);
    const out = new Uint8Array(offset + centralSize + 22);
    let pos = 0;
    for (const p of [...parts, ...central, eocd]) {
        out.set(p, pos);
        pos += p.length;
    }
    return out;
}

function buildTinyWav() {
    const sampleRate = 8000;
    const sampleCount = 800;
    const dataLen = sampleCount * 2;
    const buf = new Uint8Array(44 + dataLen);
    const v = new DataView(buf.buffer);
    const put = (off, s) => {
        for (let i = 0; i < s.length; i++) buf[off + i] = s.charCodeAt(i);
    };
    put(0, 'RIFF');
    v.setUint32(4, 36 + dataLen, true);
    put(8, 'WAVE');
    put(12, 'fmt ');
    v.setUint32(16, 16, true);
    v.setUint16(20, 1, true);
    v.setUint16(22, 1, true);
    v.setUint32(24, sampleRate, true);
    v.setUint32(28, sampleRate * 2, true);
    v.setUint16(32, 2, true);
    v.setUint16(34, 16, true);
    put(36, 'data');
    v.setUint32(40, dataLen, true);
    for (let i = 0; i < sampleCount; i++) {
        v.setInt16(44 + i * 2, Math.round(Math.sin(i * 0.2) * 8000), true);
    }
    return buf;
}

function buildFuzzSb3Bytes() {
    const bgId = '11111111111111111111111111111111';
    const cId = '22222222222222222222222222222222';
    const sId = '33333333333333333333333333333333';
    const bgSvg =
        '<svg xmlns="http://www.w3.org/2000/svg" width="480" height="360" viewBox="0 0 480 360"><rect width="480" height="360" fill="#ffffff"/></svg>';
    const costumeSvg =
        '<svg xmlns="http://www.w3.org/2000/svg" width="60" height="60" viewBox="0 0 60 60"><rect x="5" y="5" width="50" height="50" fill="#ff5555"/></svg>';
    const project = {
        targets: [
            {
                isStage: true,
                name: 'Stage',
                variables: { v_ctrl: ['var\u0007bell', 0] },
                lists: {},
                broadcasts: {},
                blocks: {},
                comments: {},
                currentCostume: 0,
                costumes: [
                    {
                        name: 'backdrop\u0007bell',
                        assetId: bgId,
                        md5ext: `${bgId}.svg`,
                        dataFormat: 'svg',
                        bitmapResolution: 1,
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
                name: 'Sp\u0007rite1',
                variables: {},
                lists: {},
                broadcasts: {},
                blocks: {
                    // Cyclic block chain A -> B -> A
                    cycA: {
                        opcode: 'motion_movesteps',
                        next: 'cycB',
                        parent: 'cycB',
                        inputs: { STEPS: [1, [4, '10']] },
                        fields: {},
                        shadow: false,
                        topLevel: true,
                        x: 40,
                        y: 40,
                    },
                    cycB: {
                        opcode: 'motion_turnright',
                        next: 'cycA',
                        parent: 'cycA',
                        inputs: { DEGREES: [1, [4, '15']] },
                        fields: {},
                        shadow: false,
                        topLevel: false,
                    },
                    // Dangling next & input references
                    dangRoot: {
                        opcode: 'motion_movesteps',
                        next: 'MISSING_NEXT_BLOCK',
                        parent: null,
                        inputs: { STEPS: [2, 'MISSING_INPUT_BLOCK'] },
                        fields: {},
                        shadow: false,
                        topLevel: true,
                        x: 40,
                        y: 180,
                    },
                    // Dangling custom_block on procedures_definition
                    dangDef: {
                        opcode: 'procedures_definition',
                        next: null,
                        parent: null,
                        inputs: { custom_block: [1, 'MISSING_PROTO_BLOCK'] },
                        fields: {},
                        shadow: false,
                        topLevel: true,
                        x: 40,
                        y: 300,
                    },
                },
                comments: {},
                currentCostume: 0,
                costumes: [
                    {
                        name: 'costume\u0007bell',
                        assetId: cId,
                        md5ext: `${cId}.svg`,
                        dataFormat: 'svg',
                        bitmapResolution: 1,
                        rotationCenterX: 30,
                        rotationCenterY: 30,
                    },
                ],
                sounds: [
                    {
                        name: 'sound\u0007bell',
                        assetId: sId,
                        md5ext: `${sId}.wav`,
                        dataFormat: 'wav',
                        rate: 8000,
                        sampleCount: 800,
                    },
                ],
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
        meta: { semver: '3.0.0', vm: '0.2.0', agent: 'rw-b6-verify' },
    };
    return buildZip({
        'project.json': JSON.stringify(project),
        [`${bgId}.svg`]: bgSvg,
        [`${cId}.svg`]: costumeSvg,
        [`${sId}.wav`]: buildTinyWav(),
    });
}

function makeResult(id, title, pass, subchecks, details = {}, reason = null) {
    return { id, title, pass, subchecks, details, reason };
}

// ===========================================================================
// CHECK 1: Flyout Stack & Reporter Direct Click + VISUAL_REPORT Over Flyout
// ===========================================================================
async function check1FlyoutDirectClickAndVisualReport(baseUrl, browser) {
    const id = 'b6_flyout_direct_click_and_visual_report';
    const title = 'Flyout stack & reporter direct click + VISUAL_REPORT bubble over flyout';
    const session = await openEditorPage(browser, baseUrl);
    try {
        const { page, diag } = session;

        // 1A: Click `move 10 steps` (first Motion block in flyout) -> verify Sprite1 x: 0 -> 10
        const beforeMovePng = await capturePng(page, shotPath('c1_flyout_initial'));
        const xBefore = await page.evaluate(() => window.vm.editingTarget?.x ?? null);

        // Locate the first Motion blue block band in flyout (x=64..280, y=110..210)
        const topMotionBands = findBands(
            beforeMovePng,
            { x: 64, y: 110, w: 220, h: 110 },
            isMotionBlue,
            { minRowPx: 30, minHeight: 20 }
        );
        const moveBand = topMotionBands[0] ?? { x: 69, y: 138, w: 120, h: 32, cx: 129, cy: 154 };
        // Click left "move" label area (avoiding the "10" math_number shadow input in the middle)
        const moveClick = { x: moveBand.x + 14, y: moveBand.cy };
        await page.mouse.click(moveClick.x, moveClick.y);
        await waitForFrames(page, 8);
        await page.waitForTimeout(250);
        const xAfter = await page.evaluate(() => window.vm.editingTarget?.x ?? null);
        const flyoutStackMoveOk = xBefore === 0 && Math.round(xAfter) === 10;

        // 1B: Scroll Motion flyout down to reveal `x position` (first checkbox-bearing Motion blue block)
        let xPosBand = null;
        let beforeReportPng = null;
        for (let step = 0; step < 6; step++) {
            await scrollFlyout(page, 180);
            const png = await capturePng(page);
            const motionBands = findBands(
                png,
                { x: 64, y: 110, w: 230, h: 550 },
                isMotionBlue,
                { minRowPx: 20, minHeight: 16 }
            );
            const checkboxBands = motionBands.filter(hasCheckboxLeftOf);
            // Make sure the first checkbox band has >= 65px room below it for the VISUAL_REPORT bubble
            const candidate = checkboxBands.find(b => b.y >= 120 && b.y + b.h <= 630);
            if (candidate) {
                xPosBand = candidate;
                beforeReportPng = png;
                break;
            }
        }

        let visualReportEmitted = false;
        let visualReportValue = null;
        let bubblePixelsWhite = 0;
        let bubbleDiffChanged = 0;
        let bubbleDiffBbox = null;
        let bubbleRenderedOverFlyout = false;

        if (xPosBand && beforeReportPng) {
            await page.evaluate(() => {
                if (window.__rwB6) window.__rwB6.visualReports.length = 0;
            });
            await page.mouse.click(xPosBand.cx, xPosBand.cy);
            await waitForFrames(page, 8);
            await page.waitForTimeout(300);
            const afterReportPng = await capturePng(page, shotPath('c1_flyout_visual_report'));

            const tel = await getTelemetry(page);
            const lastReport = tel.visualReports[tel.visualReports.length - 1] ?? null;
            visualReportEmitted = lastReport !== null;
            visualReportValue = lastReport?.value ?? null;

            // VISUAL_REPORT bubble renders directly below the clicked block in the flyout (x=61..311)
            const bubbleZone = {
                x: Math.max(62, xPosBand.cx - 80),
                y: xPosBand.y + xPosBand.h - 2,
                w: 160,
                h: 56,
            };
            const diff = diffRegion(beforeReportPng, afterReportPng, bubbleZone, 18);
            bubbleDiffChanged = diff.changed;
            bubbleDiffBbox = diff.bbox;
            // Inside the changed bubble region (or bubbleZone), verify white/light valueReportBackground pixels (#FFFFFF)
            const scanBox = diff.bbox ?? bubbleZone;
            bubblePixelsWhite = scanRegion(
                afterReportPng,
                scanBox,
                (r, g, b) => r > 235 && g > 235 && b > 235
            ).matches;
            bubbleRenderedOverFlyout =
                bubbleDiffChanged >= 80 &&
                bubblePixelsWhite >= 60 &&
                bubbleDiffBbox !== null &&
                bubbleDiffBbox.x >= 61 &&
                bubbleDiffBbox.x + bubbleDiffBbox.w <= 315;
        }

        const reporterValueMatches = visualReportEmitted && Number(visualReportValue) === 10;
        const subchecks = {
            flyoutStackMoveOk,
            flyoutReporterEmittedOk: reporterValueMatches,
            visualReportBubbleOverFlyoutOk: bubbleRenderedOverFlyout,
            zeroPageErrors: diag.pageErrors.length === 0 && diag.panics.length === 0,
        };
        const pass = Object.values(subchecks).every(Boolean);
        const reasons = [];
        if (!subchecks.flyoutStackMoveOk) reasons.push(`move 10 steps flyout click: x ${xBefore} -> ${xAfter} (expected 0 -> 10)`);
        if (!subchecks.flyoutReporterEmittedOk) reasons.push(`x position flyout click VISUAL_REPORT: emitted=${visualReportEmitted}, value=${JSON.stringify(visualReportValue)}`);
        if (!subchecks.visualReportBubbleOverFlyoutOk) {
            reasons.push(
                `VISUAL_REPORT bubble did not render over flyout (diffChanged=${bubbleDiffChanged}, whitePx=${bubblePixelsWhite}, bbox=${JSON.stringify(bubbleDiffBbox)})`
            );
        }
        if (!subchecks.zeroPageErrors) reasons.push(`pageErrors=${diag.pageErrors.length}, panics=${diag.panics.length}`);

        return makeResult(
            id,
            title,
            pass,
            subchecks,
            {
                moveBand,
                moveClick,
                xBefore,
                xAfter,
                xPosBand,
                visualReportEmitted,
                visualReportValue,
                bubbleDiffChanged,
                bubblePixelsWhite,
                bubbleDiffBbox,
                pageErrors: diag.pageErrors,
            },
            reasons.join('; ') || null
        );
    } catch (err) {
        return makeResult(id, title, false, {}, { error: String(err?.stack || err) }, err.message);
    } finally {
        await session.close();
    }
}

// ===========================================================================
// CHECK 2: Stage-Hide Monitor isMonitored Sync & 5 Global Sensing Canonical IDs
// ===========================================================================
async function check2MonitorsStageHideAndGlobalSensingIds(baseUrl, browser) {
    const id = 'b6_monitors_stage_hide_sync_and_global_sensing_ids';
    const title = 'Stage-hide monitor isMonitored sync & 5 global sensing canonical IDs';
    const session = await openEditorPage(browser, baseUrl);
    try {
        const { page, diag } = session;

        // -------------------------------------------------------------------
        // Part A: Check `my variable` -> Hide via Stage right-click -> Re-check in flyout -> Reappears
        // -------------------------------------------------------------------
        await clickCategory(page, 7); // Variables
        const varsPng = await capturePng(page, shotPath('c2_variables_flyout'));
        const varOrangeBands = findBands(
            varsPng,
            { x: 64, y: 110, w: 230, h: 420 },
            isVariablesOrange,
            { minRowPx: 20, minHeight: 16 }
        );
        const myVarBand = varOrangeBands.find(hasCheckboxLeftOf) ?? varOrangeBands[0] ?? null;

        let shownAfterFirstCheck = false;
        let hiddenAfterStageMenu = false;
        let isMonitoredAfterStageHide = null;
        let reappearedAfterRecheck = false;
        let myVarId = null;

        if (myVarBand) {
            // Ensure initial state: if default project already shows my variable or not, read VM first
            const initialVisible = await page.evaluate(() => {
                const list = Array.from(window.vm.runtime.getMonitorState().values());
                const m = list.find(x => x.opcode === 'data_variable');
                return { id: m?.id ?? null, visible: Boolean(m?.visible) };
            });

            // If not visible yet, click checkbox to show it; if already visible, toggle off then on cleanly
            if (!initialVisible.visible) {
                await page.mouse.click(FLYOUT_CHECKBOX_X, myVarBand.cy);
                await waitForFrames(page, 8);
                await page.waitForTimeout(250);
            }

            const afterShow = await page.evaluate(() => {
                const dom = document.querySelector('.monitor[data-opcode="data_variable"]');
                const list = Array.from(window.vm.runtime.getMonitorState().values());
                const m = list.find(x => x.opcode === 'data_variable');
                return {
                    domPresent: Boolean(dom),
                    id: m?.id ?? null,
                    visible: Boolean(m?.visible),
                };
            });
            myVarId = afterShow.id;
            shownAfterFirstCheck = afterShow.domPresent && afterShow.visible;

            if (shownAfterFirstCheck) {
                // Right-click monitor on Stage -> click "hide"
                const monLocator = page.locator('.monitor[data-opcode="data_variable"]').first();
                await monLocator.click({ button: 'right' });
                await page.waitForTimeout(150);
                const hideBtn = page.locator('.monitor-menu button[role="menuitem"]', { hasText: /^hide$/i });
                if ((await hideBtn.count()) > 0) {
                    await hideBtn.first().click();
                    await waitForFrames(page, 8);
                    await page.waitForTimeout(250);
                }

                const afterHide = await page.evaluate(vid => {
                    const dom = document.querySelector('.monitor[data-opcode="data_variable"]');
                    const list = Array.from(window.vm.runtime.getMonitorState().values());
                    const m = list.find(x => x.opcode === 'data_variable');
                    const mb = vid ? window.vm.runtime.monitorBlocks?._blocks?.[vid] : null;
                    return {
                        domPresent: Boolean(dom),
                        visible: Boolean(m?.visible),
                        isMonitored: mb ? mb.isMonitored : null,
                    };
                }, myVarId);
                hiddenAfterStageMenu = !afterHide.domPresent && !afterHide.visible;
                isMonitoredAfterStageHide = afterHide.isMonitored;

                // Re-click `my variable` checkbox in flyout -> verify Stage monitor reappears!
                await page.mouse.click(FLYOUT_CHECKBOX_X, myVarBand.cy);
                await waitForFrames(page, 8);
                await page.waitForTimeout(300);
                await capturePng(page, shotPath('c2_myvar_rechecked'));

                const afterRecheck = await page.evaluate(() => {
                    const dom = document.querySelector('.monitor[data-opcode="data_variable"]');
                    const list = Array.from(window.vm.runtime.getMonitorState().values());
                    const m = list.find(x => x.opcode === 'data_variable');
                    return {
                        domPresent: Boolean(dom),
                        visible: Boolean(m?.visible),
                    };
                });
                reappearedAfterRecheck = afterRecheck.domPresent && afterRecheck.visible;
            }
        }

        // -------------------------------------------------------------------
        // Part B: 5 Global Sensing Canonical IDs + Sprite1 -> Stage switch for `username`
        // -------------------------------------------------------------------
        // Click Sensing category (index 5) on Sprite1
        await clickCategory(page, 5);
        // Click every checkbox-bearing Sensing cyan block across the Sensing section (scrolling down)
        const clickedGlobalSensing = new Set();
        const EXPECTED_5_GLOBAL = [
            'sensing_mousedown',
            'sensing_mousex',
            'sensing_mousey',
            'sensing_dayssince2000',
            'sensing_username',
        ];

        // Scroll through Sensing category and click unchecked sensing checkboxes
        for (let passIdx = 0; passIdx < 5; passIdx++) {
            const png = await capturePng(page);
            const cyanBands = findBands(
                png,
                { x: 64, y: 105, w: 230, h: 590 },
                isSensingCyan,
                { minRowPx: 18, minHeight: 16 }
            ).filter(hasCheckboxLeftOf);

            let clickedAnyThisPass = false;
            for (const band of cyanBands) {
                if (band.cy < 112 || band.cy > 695) continue;
                if (!isCheckboxVisuallyChecked(png, band.cy)) {
                    await page.mouse.click(FLYOUT_CHECKBOX_X, band.cy);
                    await waitForFrames(page, 4);
                    await page.waitForTimeout(100);
                    clickedAnyThisPass = true;
                }
            }
            const curMonitors = await page.evaluate(() =>
                Array.from(window.vm.runtime.getMonitorState().values()).map(m => ({
                    id: m.id,
                    opcode: m.opcode,
                    targetId: m.targetId ?? null,
                    visible: Boolean(m.visible),
                }))
            );
            for (const m of curMonitors) {
                if (EXPECTED_5_GLOBAL.includes(m.opcode)) clickedGlobalSensing.add(m.opcode);
            }
            if (clickedGlobalSensing.size === EXPECTED_5_GLOBAL.length) break;
            // Scroll down in Sensing flyout
            await scrollFlyout(page, clickedAnyThisPass ? 220 : 240);
        }

        const sprite1Monitors = await page.evaluate(() =>
            Array.from(window.vm.runtime.getMonitorState().values()).map(m => ({
                id: m.id,
                opcode: m.opcode,
                targetId: m.targetId ?? null,
                visible: Boolean(m.visible),
            }))
        );

        const globalIdCheck = {};
        for (const op of EXPECTED_5_GLOBAL) {
            const matching = sprite1Monitors.filter(m => m.opcode === op);
            globalIdCheck[op] = {
                count: matching.length,
                ids: matching.map(m => m.id),
                canonicalOk: matching.length === 1 && matching[0].id === op && matching[0].targetId === null && matching[0].visible,
            };
        }
        const all5GlobalCanonicalOk = EXPECTED_5_GLOBAL.every(op => globalIdCheck[op].canonicalOk);
        const usernameCanonicalOnSprite1 = globalIdCheck.sensing_username.canonicalOk;

        // Now switch editing target to Stage and check `username` checkbox state & zero duplicates!
        await page.evaluate(() => {
            const stage = window.vm.runtime.getTargetForStage();
            if (stage) window.vm.setEditingTarget(stage.id);
        });
        await waitForFrames(page, 10);
        await page.waitForTimeout(350);

        await clickCategory(page, 5); // Sensing on Stage
        // Scroll down to the bottom of Sensing on Stage so `username` (last cyan checkbox block in Sensing) is visible
        let stageUsernameBand = null;
        let stageUsernameChecked = false;
        let stageSensingPng = null;
        for (let step = 0; step < 5; step++) {
            const png = await capturePng(page);
            const cyanBands = findBands(
                png,
                { x: 64, y: 105, w: 230, h: 590 },
                isSensingCyan,
                { minRowPx: 18, minHeight: 16 }
            ).filter(hasCheckboxLeftOf);
            // Also check if Operators green (#59C059) appeared below Sensing -> last cyan checkbox band above Operators is `username`!
            const operatorsGreen = scanRegion(
                png,
                { x: 64, y: 140, w: 220, h: 560 },
                (r, g, b) => r >= 70 && r <= 115 && g >= 175 && g <= 215 && b >= 70 && b <= 115
            );
            if (operatorsGreen.bbox && cyanBands.length > 0) {
                const aboveOps = cyanBands.filter(b => b.y < operatorsGreen.bbox.y);
                if (aboveOps.length > 0) {
                    stageUsernameBand = aboveOps[aboveOps.length - 1];
                    stageSensingPng = png;
                    stageUsernameChecked = isCheckboxVisuallyChecked(png, stageUsernameBand.cy);
                    break;
                }
            }
            await scrollFlyout(page, 220);
        }
        if (stageSensingPng && SAVE_SHOTS) {
            await capturePng(page, shotPath('c2_stage_sensing_username'));
        }

        const stageMonitors = await page.evaluate(() =>
            Array.from(window.vm.runtime.getMonitorState().values())
                .filter(m => m.opcode === 'sensing_username')
                .map(m => ({ id: m.id, opcode: m.opcode, targetId: m.targetId ?? null, visible: Boolean(m.visible) }))
        );
        const zeroUsernameDuplicates =
            stageMonitors.length === 1 && stageMonitors[0].id === 'sensing_username';

        const subchecks = {
            myVarShownInitially: shownAfterFirstCheck,
            myVarHiddenViaStageMenu: hiddenAfterStageMenu,
            myVarReappearedAfterFlyoutRecheck: reappearedAfterRecheck,
            usernameCanonicalId: usernameCanonicalOnSprite1,
            all5GlobalSensingCanonicalIds: all5GlobalCanonicalOk,
            stageUsernameCheckboxChecked: stageUsernameChecked,
            zeroUsernameDuplicates,
            zeroPageErrors: diag.pageErrors.length === 0 && diag.panics.length === 0,
        };
        const pass = Object.values(subchecks).every(Boolean);
        const reasons = [];
        if (!subchecks.myVarShownInitially) reasons.push('my variable monitor did not show on initial check');
        if (!subchecks.myVarHiddenViaStageMenu) reasons.push('my variable monitor did not hide via Stage context menu');
        if (!subchecks.myVarReappearedAfterFlyoutRecheck) {
            reasons.push(`my variable did NOT reappear on flyout re-check (isMonitoredAfterStageHide=${isMonitoredAfterStageHide})`);
        }
        if (!subchecks.all5GlobalSensingCanonicalIds) {
            const bad = EXPECTED_5_GLOBAL.filter(op => !globalIdCheck[op].canonicalOk)
                .map(op => `${op}=${JSON.stringify(globalIdCheck[op].ids)}`);
            reasons.push(`non-canonical global sensing IDs: ${bad.join(', ')}`);
        }
        if (!subchecks.stageUsernameCheckboxChecked) reasons.push('username checkbox not checked after switching to Stage');
        if (!subchecks.zeroUsernameDuplicates) reasons.push(`username monitors on Stage=${JSON.stringify(stageMonitors)}`);

        return makeResult(
            id,
            title,
            pass,
            subchecks,
            {
                myVarBand,
                myVarId,
                isMonitoredAfterStageHide,
                globalIdCheck,
                stageUsernameBand,
                stageUsernameChecked,
                stageMonitors,
                pageErrors: diag.pageErrors,
            },
            reasons.join('; ') || null
        );
    } catch (err) {
        return makeResult(id, title, false, {}, { error: String(err?.stack || err) }, err.message);
    } finally {
        await session.close();
    }
}

// ===========================================================================
// CHECK 3: P0 Fuzz/Panic Safety (XML 1.0 \x07 Control Char + Cyclic/Dangling Graph)
// ===========================================================================
async function check3P0FuzzPanicSafety(baseUrl, browser) {
    const id = 'b6_p0_fuzz_panic_safety';
    const title = 'P0 fuzz/panic safety: \\x07 control chars in .sb3 names + cyclic/dangling block graph';

    // Sub-run A: Real .sb3 with \x07 in sprite/costume/backdrop/sound/var names + cyclic/dangling blocks
    let sb3Hang = false;
    let sb3Panics = [];
    let sb3PageErrors = [];
    let sb3Alive = false;
    {
        const session = await openEditorPage(browser, baseUrl);
        try {
            const { page, diag } = session;
            const sb3Bytes = Array.from(buildFuzzSb3Bytes());
            await Promise.race([
                (async () => {
                    await page.evaluate(async bytes => {
                        await window.rustwarpHost.send(JSON.stringify({ type: 'loadProject', bytes }));
                    }, sb3Bytes);
                    await waitForFrames(page, 8);
                    await page.waitForTimeout(500);
                    // Exercise workspace right-click -> Clean up Blocks, and tab switches
                    await page.mouse.click(560, 340, { button: 'right' });
                    await page.waitForTimeout(150);
                    await page.keyboard.press('Escape');
                    await page.mouse.click(140, 72); // Costumes tab
                    await page.waitForTimeout(250);
                    await page.mouse.click(40, 72); // Code tab
                    await waitForFrames(page, 6);
                    sb3Alive = (await page.evaluate(() => 2 + 2)) === 4;
                    await capturePng(page, shotPath('c3_fuzz_sb3'));
                })(),
                new Promise((_, rej) => setTimeout(() => rej(new Error('TIMEOUT_SB3_FUZZ')), 8000)),
            ]);
            sb3Panics = diag.panics.slice();
            sb3PageErrors = diag.pageErrors.slice();
        } catch (err) {
            if (String(err?.message).includes('TIMEOUT_SB3_FUZZ')) sb3Hang = true;
            else sb3PageErrors.push(String(err?.message || err));
            sb3Panics = session.diag.panics.slice();
            sb3PageErrors.push(...session.diag.pageErrors);
        } finally {
            await session.close();
        }
    }

    // Sub-run B: Direct RWB1 binary workspace with BOTH cyclic A<->B graph AND dangling root IDs
    let rwbHang = false;
    let rwbPanics = [];
    let rwbPageErrors = [];
    let rwbAlive = false;
    {
        const session = await openEditorPage(browser, baseUrl, { hookBridge: true });
        try {
            const { page, diag } = session;
            await Promise.race([
                (async () => {
                    await page.evaluate(() => {
                        const targetId = window.vm.editingTarget.id;
                        const enc = new TextEncoder();
                        // Strings: 0=A, 1=B, 2=motion_movesteps, 3=GHOST_1, 4=GHOST_2
                        const strings = ['A', 'B', 'motion_movesteps', 'GHOST_1', 'GHOST_2'];
                        const rwb = [];
                        const r32 = v => {
                            const b = new Uint8Array(4);
                            new DataView(b.buffer).setUint32(0, v, true);
                            rwb.push(b);
                        };
                        const r16 = v => {
                            const b = new Uint8Array(2);
                            new DataView(b.buffer).setUint16(0, v, true);
                            rwb.push(b);
                        };
                        const r8 = v => rwb.push(Uint8Array.of(v));
                        const rf32 = v => {
                            const b = new Uint8Array(4);
                            new DataView(b.buffer).setFloat32(0, v, true);
                            rwb.push(b);
                        };
                        r32(0x52574231); // RWB1
                        r32(strings.length);
                        for (const s of strings) {
                            const bs = enc.encode(s);
                            r32(bs.length);
                            rwb.push(bs);
                        }
                        r32(0); // vars
                        r32(0); // comments
                        // 3 roots: "A" (cyclic) + "GHOST_1" & "GHOST_2" (dangling!)
                        r32(3);
                        r32(0);
                        r32(3);
                        r32(4);
                        // 2 blocks: A.next = B, B.next = A
                        r32(2);
                        r32(0); r32(2); rf32(50); rf32(50); r8(2); r32(1); r16(0); r16(0);
                        r32(1); r32(2); rf32(50); rf32(100); r8(2); r32(0); r16(0); r16(0);

                        const rwbBuf = new Uint8Array(rwb.reduce((s, a) => s + a.length, 0));
                        let off = 0;
                        for (const a of rwb) {
                            rwbBuf.set(a, off);
                            off += a.length;
                        }
                        const tBytes = enc.encode(targetId);
                        const frame = new Uint8Array(1 + 4 + tBytes.length + 4 + rwbBuf.length);
                        const dv = new DataView(frame.buffer);
                        let p = 0;
                        frame[p++] = 1; // TAG_WORKSPACE_BINARY
                        dv.setUint32(p, tBytes.length, true);
                        p += 4;
                        frame.set(tBytes, p);
                        p += tBytes.length;
                        dv.setUint32(p, rwbBuf.length, true);
                        p += 4;
                        frame.set(rwbBuf, p);
                        window.__injectedBinaryQueue.push(frame);
                        window.rustwarpHost.notify();
                    });
                    await waitForFrames(page, 6);
                    await page.waitForTimeout(400);
                    // Trigger Clean up Blocks on dangling roots
                    await page.mouse.click(480, 340, { button: 'right' });
                    await page.waitForTimeout(200);
                    await page.mouse.click(520, 402); // Clean up Blocks (3rd menu item)
                    await waitForFrames(page, 6);
                    rwbAlive = (await page.evaluate(() => 3 + 3)) === 6;
                    await capturePng(page, shotPath('c3_fuzz_rwb1'));
                })(),
                new Promise((_, rej) => setTimeout(() => rej(new Error('TIMEOUT_RWB1_CYCLIC')), 6000)),
            ]);
            rwbPanics = diag.panics.slice();
            rwbPageErrors = diag.pageErrors.slice();
        } catch (err) {
            if (String(err?.message).includes('TIMEOUT_RWB1_CYCLIC')) rwbHang = true;
            else rwbPageErrors.push(String(err?.message || err));
            rwbPanics = session.diag.panics.slice();
            rwbPageErrors.push(...session.diag.pageErrors);
        } finally {
            await session.close();
        }
    }

    const subchecks = {
        sb3ControlCharAndGraphNoPanic: sb3Panics.length === 0,
        sb3ControlCharAndGraphNoPageError: sb3PageErrors.length === 0,
        sb3ControlCharAndGraphNoHang: !sb3Hang && sb3Alive,
        rwb1CyclicDanglingNoPanic: rwbPanics.length === 0,
        rwb1CyclicDanglingNoPageError: rwbPageErrors.length === 0,
        rwb1CyclicDanglingNoHang: !rwbHang && rwbAlive,
    };
    const pass = Object.values(subchecks).every(Boolean);
    const reasons = [];
    if (!subchecks.sb3ControlCharAndGraphNoPanic) reasons.push(`sb3 panics: ${sb3Panics.map(p => p.text.slice(0, 140)).join(' | ')}`);
    if (!subchecks.sb3ControlCharAndGraphNoHang) reasons.push(`sb3 hang=${sb3Hang}, alive=${sb3Alive}`);
    if (!subchecks.rwb1CyclicDanglingNoPanic) reasons.push(`rwb1 panics: ${rwbPanics.map(p => p.text.slice(0, 140)).join(' | ')}`);
    if (!subchecks.rwb1CyclicDanglingNoHang) reasons.push(`rwb1 hang=${rwbHang}, alive=${rwbAlive}`);
    if (sb3PageErrors.length > 0 && sb3Panics.length === 0) reasons.push(`sb3 pageErrors=${sb3PageErrors.length}`);
    if (rwbPageErrors.length > 0 && rwbPanics.length === 0) reasons.push(`rwb1 pageErrors=${rwbPageErrors.length}`);

    return makeResult(
        id,
        title,
        pass,
        subchecks,
        {
            sb3: { alive: sb3Alive, hang: sb3Hang, panics: sb3Panics, pageErrors: sb3PageErrors },
            rwb1: { alive: rwbAlive, hang: rwbHang, panics: rwbPanics, pageErrors: rwbPageErrors },
        },
        reasons.join('; ') || null
    );
}

// ===========================================================================
// CHECK 4: Procedures + Variables/Lists Auto-Show Monitor & Validation
// ===========================================================================
async function check4ProceduresAndVariablesLists(baseUrl, browser) {
    const id = 'b6_procedures_and_variables_lists';
    const title = 'Procedures (return %1, 1-row define, hide Duplicate, recursive delete) + Vars/Lists auto-show & validation';
    const session = await openEditorPage(browser, baseUrl);
    try {
        const { page, diag } = session;

        // -------------------------------------------------------------------
        // Part A: procedures_return "return %1", 1-row define hat height,
        //         hide Duplicate on define, recursive define delete
        // -------------------------------------------------------------------
        await clearTelemetry(page);
        await page.evaluate(async () => {
            await window.rustwarpHost.send(JSON.stringify({
                type: 'raw',
                method: 'procedures.enableReturn',
                args_json: '[]',
            }));
        });

        // Inject:
        // 1) Standalone `define soloProc` at (40, 40) to measure exact 1-row hat height unambiguously
        // 2) `define recProc` at (40, 220) with recursive `recProc` call + `procedures_return "val"` underneath
        await injectBlocksViaVm(page, [
            {
                id: 'p_solo_def',
                opcode: 'procedures_definition',
                inputs: { custom_block: { name: 'custom_block', block: 'p_solo_proto', shadow: 'p_solo_proto' } },
                fields: {},
                next: null,
                topLevel: true,
                shadow: false,
                x: 40,
                y: 40,
            },
            {
                id: 'p_solo_proto',
                opcode: 'procedures_prototype',
                parent: 'p_solo_def',
                inputs: {},
                fields: {},
                mutation: {
                    tagName: 'mutation',
                    children: [],
                    proccode: 'soloProc',
                    argumentids: '[]',
                    argumentnames: '[]',
                    argumentdefaults: '[]',
                    warp: 'false',
                },
                next: null,
                topLevel: false,
                shadow: true,
            },
            {
                id: 'p_rec_def',
                opcode: 'procedures_definition',
                inputs: { custom_block: { name: 'custom_block', block: 'p_rec_proto', shadow: 'p_rec_proto' } },
                fields: {},
                next: 'p_rec_call',
                topLevel: true,
                shadow: false,
                x: 40,
                y: 220,
            },
            {
                id: 'p_rec_proto',
                opcode: 'procedures_prototype',
                parent: 'p_rec_def',
                inputs: {},
                fields: {},
                mutation: {
                    tagName: 'mutation',
                    children: [],
                    proccode: 'recProc',
                    argumentids: '[]',
                    argumentnames: '[]',
                    argumentdefaults: '[]',
                    warp: 'false',
                },
                next: null,
                topLevel: false,
                shadow: true,
            },
            {
                id: 'p_rec_call',
                opcode: 'procedures_call',
                parent: 'p_rec_def',
                inputs: {},
                fields: {},
                mutation: {
                    tagName: 'mutation',
                    children: [],
                    proccode: 'recProc',
                    argumentids: '[]',
                    warp: 'false',
                },
                next: 'p_ret',
                topLevel: false,
                shadow: false,
            },
            {
                id: 'p_ret',
                opcode: 'procedures_return',
                parent: 'p_rec_call',
                inputs: { VALUE: { name: 'VALUE', block: 'p_ret_val', shadow: 'p_ret_val' } },
                fields: {},
                next: null,
                topLevel: false,
                shadow: false,
            },
            {
                id: 'p_ret_val',
                opcode: 'text',
                parent: 'p_ret',
                inputs: {},
                fields: { TEXT: { name: 'TEXT', value: 'ok42' } },
                next: null,
                topLevel: false,
                shadow: true,
            },
        ]);

        const procPng = await capturePng(page, shotPath('c4_procedures'));
        const procTel = await getTelemetry(page);
        const procTexts = [...procTel.fillTexts, ...procTel.measureTexts].map(e => e.text);

        // 1) procedures_return renders "return" + input socket ("ok42"), NOT raw "procedures return"
        const sawReturnWord = procTexts.some(t => t === 'return');
        const sawRawReturnOpcode = procTexts.some(t => /procedures[_ ]return/i.test(t));
        const sawReturnVal = procTexts.some(t => t === 'ok42');
        const proceduresReturnOk = sawReturnWord && !sawRawReturnOpcode && sawReturnVal;

        // 2) 1-row define hat height on standalone `p_solo_def` (around y=95..225, x=315..620)
        const soloDefinePink = scanRegion(
            procPng,
            { x: 315, y: 95, w: 320, h: 130 },
            isPinkProcedure
        );
        const soloDefineHeight = soloDefinePink.bbox?.h ?? 0;
        // At 0.675 zoom: 1-row inline define is ~60..72px; broken 2-row stacked define is >= 84px!
        const defineOneRowHeightOk = soloDefineHeight >= 45 && soloDefineHeight <= 76;

        // 3) Right-click `p_rec_def` -> verify "Duplicate" is HIDDEN on procedures_definition!
        const recDefinePink = scanRegion(
            procPng,
            { x: 315, y: 225, w: 320, h: 190 },
            isPinkProcedure
        );
        const recClick = recDefinePink.bbox
            ? { x: recDefinePink.bbox.x + 28, y: recDefinePink.bbox.y + 28 }
            : { x: 370, y: 270 };

        await clearTelemetry(page);
        await page.mouse.click(recClick.x, recClick.y, { button: 'right' });
        await waitForFrames(page, 6);
        await page.waitForTimeout(200);
        await capturePng(page, shotPath('c4_define_context_menu'));

        const defMenuTel = await getTelemetry(page);
        const defMenuLabels = [...new Set(defMenuTel.fillTexts.map(e => e.text))];
        const duplicateHiddenOnDefine = !defMenuLabels.some(t => /^Duplicate$/i.test(t));
        const hasEditOnDefine = defMenuLabels.some(t => /^Edit$/i.test(t));

        // 4) Click "Delete ... Block(s)" in that open context menu to test recursive define deletion!
        // Menu items are drawn with exact 23px row height starting 4px below menu top.
        const deleteEntry = defMenuTel.fillTexts.find(e => /^Delete\b/i.test(e.text));
        if (deleteEntry) {
            // Find menu rect by diffing or clicking at the index of Delete in the context menu items
            // Note: context menu items rendered top-to-bottom in fillTexts order!
            const menuOrder = [];
            for (const entry of defMenuTel.fillTexts) {
                if (!menuOrder.includes(entry.text)) menuOrder.push(entry.text);
            }
            const delIdx = menuOrder.findIndex(t => /^Delete\b/i.test(t));
            if (delIdx >= 0) {
                // Popup opens at recClick (y = recClick.y + 4 + delIdx * 23 + 11)
                await page.mouse.click(recClick.x + 48, recClick.y + 4 + delIdx * 23 + 11);
                await waitForFrames(page, 8);
                await page.waitForTimeout(250);
            }
        } else {
            await page.keyboard.press('Escape');
        }
        const recDefExistsAfterDelete = await page.evaluate(() =>
            Boolean(window.vm.editingTarget?.blocks?._blocks?.p_rec_def)
        );
        const recursiveDefineDeletedOk = !recDefExistsAfterDelete;

        // -------------------------------------------------------------------
        // Part B: Variables / Lists auto-show monitor & duplicate/empty validation
        // -------------------------------------------------------------------
        await clickCategory(page, 7); // Variables
        await clearTelemetry(page);
        // Trigger a fresh repaint on flyout to locate "Make a Variable" & "Make a List" buttons
        const varsPng = await capturePng(page, shotPath('c4_vars_before_create'));

        // Helper to open Make a Variable / Make a List prompt by clicking flyout button at (145, y)
        // First button ("Make a Variable") sits right below "Variables" label at top of Variables section:
        // In flyout, category header is 40*0.675=27px, +12*0.675=8px gap -> button is ~y=130..157!
        const openVarPrompt = async () => {
            await page.mouse.click(145, 142);
            await waitForFrames(page, 6);
            await page.waitForTimeout(200);
        };

        await openVarPrompt();
        const modalPng = await capturePng(page, shotPath('c4_new_var_modal'));
        // Check modal opened (diff center of screen)
        const modalDiff = diffRegion(varsPng, modalPng, { x: 420, y: 120, w: 440, h: 420 });
        const promptOpened = modalDiff.changed > 1000;

        // Test 1: Empty/whitespace name validation (press Enter with "   ")
        let emptyRejectedOk = false;
        let duplicateRejectedOk = false;
        let newVarCreated = false;
        let newVarAutoMonitored = false;
        let newListCreated = false;
        let newListAutoMonitored = false;

        if (promptOpened) {
            const countVars = () =>
                page.evaluate(() => {
                    const stage = window.vm.runtime.getTargetForStage();
                    const sprite = window.vm.editingTarget;
                    return (
                        Object.values(stage.variables || {}).filter(v => v.type === '').length +
                        (sprite && !sprite.isStage
                            ? Object.values(sprite.variables || {}).filter(v => v.type === '').length
                            : 0)
                    );
                });
            const varsBeforeEmpty = await countVars();
            await page.keyboard.type('   ');
            await page.keyboard.press('Enter');
            await waitForFrames(page, 6);
            await page.waitForTimeout(200);
            const varsAfterEmpty = await countVars();
            emptyRejectedOk = varsAfterEmpty === varsBeforeEmpty;

            // Ensure prompt is open for duplicate test ("my variable")
            const checkStillOpenPng = await capturePng(page);
            const stillOpenDiff = diffRegion(varsPng, checkStillOpenPng, { x: 420, y: 120, w: 440, h: 420 });
            if (stillOpenDiff.changed <= 1000) {
                await openVarPrompt();
            } else {
                const mod = process.platform === 'darwin' ? 'Meta' : 'Control';
                await page.keyboard.press(`${mod}+a`);
                await page.keyboard.press('Backspace');
            }

            // Test 2: Duplicate name ("my variable") validation
            await page.keyboard.type('my variable');
            await page.keyboard.press('Enter');
            await waitForFrames(page, 6);
            await page.waitForTimeout(200);
            const varsAfterDup = await countVars();
            duplicateRejectedOk = varsAfterDup === varsBeforeEmpty;

            // Test 3: Valid new variable "b6_auto_var" -> created AND auto-shown monitor on Stage!
            const afterDupPng = await capturePng(page);
            const afterDupOpen = diffRegion(varsPng, afterDupPng, { x: 420, y: 120, w: 440, h: 420 }).changed > 1000;
            if (!afterDupOpen) {
                await openVarPrompt();
            } else {
                const mod = process.platform === 'darwin' ? 'Meta' : 'Control';
                await page.keyboard.press(`${mod}+a`);
                await page.keyboard.press('Backspace');
            }
            await page.keyboard.type('b6_auto_var');
            await page.keyboard.press('Enter');
            await waitForFrames(page, 10);
            await page.waitForTimeout(350);

            const varState = await page.evaluate(() => {
                const stage = window.vm.runtime.getTargetForStage();
                const found = Object.values(stage.variables || {}).find(v => v.name === 'b6_auto_var') ?? null;
                const monitors = Array.from(window.vm.runtime.getMonitorState().values());
                const mon = found ? monitors.find(m => m.id === found.id) ?? null : null;
                const domLabels = Array.from(document.querySelectorAll('.monitor .monitor-label')).map(el => el.textContent);
                return {
                    created: Boolean(found),
                    varId: found?.id ?? null,
                    monVisible: Boolean(mon?.visible),
                    domVisible: domLabels.some(t => t?.includes('b6_auto_var')),
                };
            });
            newVarCreated = varState.created;
            newVarAutoMonitored = varState.monVisible && varState.domVisible;

            // Test 4: Make a List ("b6_auto_list") -> created AND auto-shown list monitor on Stage!
            // Find "Make a List" button below the variable blocks in Variables flyout (below last orange block)
            const varsAfterCreatePng = await capturePng(page, shotPath('c4_vars_after_create'));
            const orangeBands = findBands(
                varsAfterCreatePng,
                { x: 64, y: 120, w: 230, h: 560 },
                isVariablesOrange,
                { minRowPx: 20, minHeight: 16 }
            );
            const lastOrange = orangeBands[orangeBands.length - 1];
            const makeListY = lastOrange ? lastOrange.y + lastOrange.h + 24 : 365;
            await page.mouse.click(145, makeListY);
            await waitForFrames(page, 6);
            await page.waitForTimeout(200);
            await page.keyboard.type('b6_auto_list');
            await page.keyboard.press('Enter');
            await waitForFrames(page, 10);
            await page.waitForTimeout(350);
            await capturePng(page, shotPath('c4_list_after_create'));

            const listState = await page.evaluate(() => {
                const stage = window.vm.runtime.getTargetForStage();
                const found = Object.values(stage.variables || {}).find(
                    v => v.type === 'list' && v.name === 'b6_auto_list'
                ) ?? null;
                const monitors = Array.from(window.vm.runtime.getMonitorState().values());
                const mon = found ? monitors.find(m => m.id === found.id) ?? null : null;
                const domList = document.querySelector('.monitor[data-mode="list"]');
                return {
                    created: Boolean(found),
                    listId: found?.id ?? null,
                    monVisible: Boolean(mon?.visible),
                    monMode: mon?.mode ?? null,
                    domVisible: Boolean(domList),
                };
            });
            newListCreated = listState.created;
            newListAutoMonitored = listState.monVisible && listState.monMode === 'list' && listState.domVisible;
        }

        const subchecks = {
            proceduresReturnOk,
            defineOneRowHeightOk,
            duplicateHiddenOnDefine,
            hasEditOnDefine,
            recursiveDefineDeletedOk,
            emptyVarNameRejectedOk: emptyRejectedOk,
            duplicateVarNameRejectedOk: duplicateRejectedOk,
            newVarAutoMonitoredOk: newVarCreated && newVarAutoMonitored,
            newListAutoMonitoredOk: newListCreated && newListAutoMonitored,
            zeroPageErrors: diag.pageErrors.length === 0 && diag.panics.length === 0,
        };
        const pass = Object.values(subchecks).every(Boolean);
        const reasons = [];
        if (!subchecks.proceduresReturnOk) reasons.push(`procedures_return failed (return=${sawReturnWord}, raw=${sawRawReturnOpcode}, val=${sawReturnVal})`);
        if (!subchecks.defineOneRowHeightOk) reasons.push(`define hat height=${soloDefineHeight}px (expected 45..76px for 1-row)`);
        if (!subchecks.duplicateHiddenOnDefine) reasons.push(`Duplicate still shown on define menu (${JSON.stringify(defMenuLabels)})`);
        if (!subchecks.recursiveDefineDeletedOk) reasons.push('recursive define hat could not be deleted');
        if (!subchecks.emptyVarNameRejectedOk) reasons.push('empty variable name was not rejected');
        if (!subchecks.duplicateVarNameRejectedOk) reasons.push('duplicate variable name was not rejected');
        if (!subchecks.newVarAutoMonitoredOk) reasons.push(`new var auto-show monitor failed (created=${newVarCreated}, monitored=${newVarAutoMonitored})`);
        if (!subchecks.newListAutoMonitoredOk) reasons.push(`new list auto-show monitor failed (created=${newListCreated}, monitored=${newListAutoMonitored})`);

        return makeResult(
            id,
            title,
            pass,
            subchecks,
            {
                soloDefineHeight,
                sawReturnWord,
                sawRawReturnOpcode,
                sawReturnVal,
                defMenuLabels,
                recDefExistsAfterDelete,
                promptOpened,
                newVarCreated,
                newVarAutoMonitored,
                newListCreated,
                newListAutoMonitored,
                pageErrors: diag.pageErrors,
            },
            reasons.join('; ') || null
        );
    } catch (err) {
        return makeResult(id, title, false, {}, { error: String(err?.stack || err) }, err.message);
    } finally {
        await session.close();
    }
}

// ===========================================================================
// CHECK 5: Extensions + Workspace Comment Bidi Arabic + Context Menu Parity
// ===========================================================================
async function check5ExtensionsBidiCommentsAndContextMenu(baseUrl, browser) {
    const id = 'b6_extensions_bidi_comments_and_context_menu';
    const title = 'Extensions (callbackData, OPEN_EXTENSION_DOCS, dynamicMenu, menuIconURI, repeat.svg, white note pill) + Bidi Arabic comment + context menus';

    // Enable editor-devtools + enableCleanUpPlus explicitly for deterministic context menu verification
    const session = await openEditorPage(browser, baseUrl, {
        localStorageInit: {
            'tw:addons': JSON.stringify({
                'editor-devtools': {
                    enabled: true,
                    settings: { enableCleanUpPlus: true },
                },
            }),
        },
    });
    try {
        const { page, diag } = session;

        // -------------------------------------------------------------------
        // Part A: Extensions (6 sub-checks)
        // -------------------------------------------------------------------
        const DOCS_URL = 'https://example.com/b6ext-docs';
        await page.evaluate(async docsUrl => {
            window.__b6ExtBtnCalls = 0;
            const limeSvg =
                'data:image/svg+xml;base64,' +
                btoa(
                    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 40"><rect width="40" height="40" fill="#00ff00"/><rect x="10" y="10" width="20" height="20" fill="#003300"/></svg>'
                );
            const extCode = `
                class B6ExtraExt {
                    getInfo() {
                        return {
                            id: 'b6extra',
                            name: 'B6Extra',
                            color1: '#2266cc',
                            docsURI: '${docsUrl}',
                            menuIconURI: '${limeSvg}',
                            blocks: [
                                {
                                    blockType: Scratch.BlockType.BUTTON,
                                    text: 'Fire Callback Data',
                                    func: 'onB6ExtraButton'
                                },
                                {
                                    blockType: Scratch.BlockType.LOOP,
                                    opcode: 'extraLoop',
                                    text: 'extra loop [N]',
                                    arguments: {
                                        N: { type: Scratch.ArgumentType.NUMBER, defaultValue: 3 }
                                    }
                                },
                                {
                                    blockType: Scratch.BlockType.COMMAND,
                                    opcode: 'playNote',
                                    text: 'play note [NOTE]',
                                    arguments: {
                                        NOTE: { type: Scratch.ArgumentType.NOTE, defaultValue: 60 }
                                    }
                                },
                                {
                                    blockType: Scratch.BlockType.COMMAND,
                                    opcode: 'pickDyn',
                                    text: 'choose [DYN]',
                                    arguments: {
                                        DYN: { type: Scratch.ArgumentType.STRING, menu: 'dynMenu' }
                                    }
                                }
                            ],
                            menus: {
                                dynMenu: {
                                    acceptReporters: false,
                                    items: 'getDynOptions'
                                }
                            }
                        };
                    }
                    onB6ExtraButton() { window.__b6ExtBtnCalls = (window.__b6ExtBtnCalls || 0) + 1; }
                    extraLoop() {}
                    playNote() {}
                    pickDyn() {}
                    getDynOptions() { return ['DynOne', 'DynTwo', 'DynThree']; }
                }
                Scratch.extensions.register(new B6ExtraExt());
            `;
            const url = 'data:application/javascript,' + encodeURIComponent(extCode);
            await window.rustwarpHost.send(JSON.stringify({
                type: 'raw',
                method: 'setExtensionUnsandboxed',
                args_json: JSON.stringify([url]),
            }));
            await window.rustwarpHost.send(JSON.stringify({
                type: 'raw',
                method: 'extensionManager.loadExtensionURL',
                args_json: JSON.stringify([url]),
            }));
        }, DOCS_URL);
        await waitForFrames(page, 12);
        await page.waitForTimeout(400);

        // Select category 9 (B6Extra)
        await clickCategory(page, 9);
        const extFlyoutPng = await capturePng(page, shotPath('c5_ext_flyout'));

        // A1: menuIconURI bright green (#00FF00) pixels at category 9 icon (y = 93 + 9*46 = 507..553)
        const limeIconPixels = scanRegion(
            extFlyoutPng,
            { x: 14, y: 506, w: 32, h: 36 },
            (r, g, b) => g > 200 && r < 60 && b < 60
        ).matches;
        const menuIconUriOk = limeIconPixels >= 20;

        // A2 & A3: Click BOTH buttons in B6Extra flyout ("Open Documentation" -> OPEN_EXTENSION_DOCS,
        //          and "Fire Callback Data" -> BUTTON callbackData).
        // Button 1 (Open Documentation) sits at ~y=142; Button 2 (Fire Callback Data) sits at ~y=178.
        for (const y of [142, 160, 178, 198, 215]) {
            await page.mouse.click(145, y);
            await waitForFrames(page, 4);
            await page.waitForTimeout(80);
        }
        const extTel = await getTelemetry(page);
        const openExtensionDocsOk = extTel.openedUrls.some(u => u.url === DOCS_URL);
        const extBtnCalls = await page.evaluate(() => window.__b6ExtBtnCalls ?? 0);
        const buttonCallbackDataOk = extBtnCalls > 0;

        // Inject LOOP (`b6extra_extraLoop`), NOTE (`b6extra_playNote`), and DYNAMIC MENU (`b6extra_pickDyn`) onto workspace
        await injectBlocksViaVm(page, [
            {
                id: 'e_loop',
                opcode: 'b6extra_extraLoop',
                inputs: { N: { name: 'N', block: 'e_loop_n', shadow: 'e_loop_n' } },
                fields: {},
                next: null,
                topLevel: true,
                shadow: false,
                x: 40,
                y: 40,
            },
            {
                id: 'e_loop_n',
                opcode: 'math_number',
                parent: 'e_loop',
                inputs: {},
                fields: { NUM: { name: 'NUM', value: '3' } },
                next: null,
                topLevel: false,
                shadow: true,
            },
            {
                id: 'e_note',
                opcode: 'b6extra_playNote',
                inputs: { NOTE: { name: 'NOTE', block: 'e_note_s', shadow: 'e_note_s' } },
                fields: {},
                next: null,
                topLevel: true,
                shadow: false,
                x: 40,
                y: 190,
            },
            {
                id: 'e_note_s',
                opcode: 'note',
                parent: 'e_note',
                inputs: {},
                fields: { NOTE: { name: 'NOTE', value: '60' } },
                next: null,
                topLevel: false,
                shadow: true,
            },
            {
                id: 'e_dyn',
                opcode: 'b6extra_pickDyn',
                inputs: { DYN: { name: 'DYN', block: 'e_dyn_m', shadow: 'e_dyn_m' } },
                fields: {},
                next: null,
                topLevel: true,
                shadow: false,
                x: 40,
                y: 300,
            },
            {
                id: 'e_dyn_m',
                opcode: 'b6extra_menu_dynMenu',
                parent: 'e_dyn',
                inputs: {},
                fields: { dynMenu: { name: 'dynMenu', value: 'DynOne' } },
                next: null,
                topLevel: false,
                shadow: true,
            },
        ]);

        const extWsPng = await capturePng(page, shotPath('c5_ext_workspace'));

        // A4: media://repeat.svg white arrow pixels at bottom-right footer of `e_loop`
        const loopBlue = scanRegion(extWsPng, { x: 315, y: 95, w: 300, h: 120 }, isExtBlue);
        let repeatWhitePx = 0;
        if (loopBlue.bbox && loopBlue.bbox.h >= 50) {
            const footerBox = {
                x: loopBlue.bbox.x + loopBlue.bbox.w - 28,
                y: loopBlue.bbox.y + loopBlue.bbox.h - 17,
                w: 22,
                h: 11,
            };
            repeatWhitePx = scanRegion(
                extWsPng,
                footerBox,
                (r, g, b) => r > 220 && g > 220 && b > 220
            ).matches;
        }
        const repeatSvgOk = repeatWhitePx >= 12;

        // A5: White `note` pill inside `e_note` (`play note [60]`)
        // Scan right half of the blue `e_note` block for pure white (#FFFFFF) pill background pixels!
        const noteBlue = scanRegion(extWsPng, { x: 315, y: 205, w: 300, h: 80 }, isExtBlue);
        let notePillWhitePx = 0;
        if (noteBlue.bbox) {
            const pillRegion = {
                x: noteBlue.bbox.x + Math.floor(noteBlue.bbox.w * 0.45),
                y: noteBlue.bbox.y + 4,
                w: Math.ceil(noteBlue.bbox.w * 0.52),
                h: Math.max(10, noteBlue.bbox.h - 10),
            };
            notePillWhitePx = scanRegion(
                extWsPng,
                pillRegion,
                (r, g, b) => r > 240 && g > 240 && b > 240
            ).matches;
        }
        // A white rounded pill (~28x22px) has >= 200 white pixels; colored shadow pill only has ~20-40 white text pixels!
        const whiteNotePillOk = notePillWhitePx >= 150;

        // A6: Dynamic function menu dropdown opens and allows selecting "DynTwo"
        const dynBlue = scanRegion(extWsPng, { x: 315, y: 280, w: 300, h: 80 }, isExtBlue);
        let dynSelectedValue = null;
        if (dynBlue.bbox) {
            await page.mouse.click(
                Math.round(dynBlue.bbox.x + dynBlue.bbox.w * 0.7),
                Math.round(dynBlue.bbox.y + dynBlue.bbox.h / 2)
            );
            await waitForFrames(page, 8);
            await page.waitForTimeout(250);
            const dynDdPng = await capturePng(page, shotPath('c5_ext_dyn_menu'));
            const ddDiff = diffRegion(extWsPng, dynDdPng, { x: 312, y: 290, w: 350, h: 280 });
            if (ddDiff.bbox && ddDiff.bbox.h >= 60) {
                await page.keyboard.type('DynTwo');
                await waitForFrames(page, 6);
                await page.mouse.click(
                    Math.round(ddDiff.bbox.x + ddDiff.bbox.w / 2),
                    Math.round(ddDiff.bbox.y + 42)
                );
                await waitForFrames(page, 6);
                await page.waitForTimeout(150);
            }
            dynSelectedValue = await page.evaluate(
                () => window.vm.editingTarget?.blocks?._blocks?.e_dyn_m?.fields?.dynMenu?.value ?? null
            );
        }
        const dynamicMenuOk = dynSelectedValue === 'DynTwo';

        // -------------------------------------------------------------------
        // Part B: Workspace Comment Bidi Arabic Rendering
        // -------------------------------------------------------------------
        await clearTelemetry(page);
        await page.evaluate(() => {
            const vm = window.vm;
            const target = vm.editingTarget;
            for (const bid of Object.keys({ ...target.blocks._blocks })) target.blocks.deleteBlock(bid);
            for (const cid of Object.keys({ ...target.comments })) delete target.comments[cid];
            target.createComment('c_bidi', null, 'مرحبا بالعالم 123', 40, 40, 240, 100, false);
            vm.emitWorkspaceUpdate();
        });
        await waitForFrames(page, 10);
        await page.waitForTimeout(300);
        const bidiPng = await capturePng(page, shotPath('c5_bidi_arabic_comment'));
        const bidiTel = await getTelemetry(page);
        // Full shaped Arabic phrase/word must be passed to Canvas2D fillText (not 1-char isolated glyph fallback from egui's painter.layout).
        const arabicFillStrings = bidiTel.fillTexts
            .map(e => e.text)
            .filter(t => /[\u0600-\u06FF]/.test(t));
        const arabicFullRunInCanvas2d = arabicFillStrings.some(
            t => t.includes('مرحبا') || t.includes('بالعالم')
        );

        // Verify yellow comment body (#FEF49C — header has darker alpha overlay, so yellowComment.bbox is strictly the body)
        // has dark text ink pixels rendered inside it.
        const yellowComment = scanRegion(
            bidiPng,
            { x: 315, y: 95, w: 360, h: 200 },
            (r, g, b) => r > 235 && g > 225 && b >= 120 && b <= 185
        );
        let commentDarkInkPx = 0;
        if (yellowComment.bbox && yellowComment.bbox.h > 20) {
            const bodyBox = {
                x: yellowComment.bbox.x + 4,
                y: yellowComment.bbox.y + 4,
                w: Math.max(10, yellowComment.bbox.w - 8),
                h: Math.max(10, yellowComment.bbox.h - 8),
            };
            commentDarkInkPx = scanRegion(
                bidiPng,
                bodyBox,
                (r, g, b) => r < 90 && g < 90 && b < 90
            ).matches;
        }
        const bidiArabicCommentOk = arabicFullRunInCanvas2d && commentDarkInkPx >= 15;

        // -------------------------------------------------------------------
        // Part C: Context Menu Parity
        //   - 1-block immediate delete (no confirmation modal)
        //   - Delete N Blocks on 3-block stack
        //   - Make Space on root block
        //   - No duplicate Clean up Blocks +
        // -------------------------------------------------------------------
        // C1: 1-block immediate delete
        await injectBlocksViaVm(page, [
            {
                id: 'cm_one',
                opcode: 'motion_movesteps',
                inputs: { STEPS: { name: 'STEPS', block: 'cm_one_n', shadow: 'cm_one_n' } },
                fields: {},
                next: null,
                topLevel: true,
                shadow: false,
                x: 40,
                y: 40,
            },
            {
                id: 'cm_one_n',
                opcode: 'math_number',
                parent: 'cm_one',
                inputs: {},
                fields: { NUM: { name: 'NUM', value: '10' } },
                next: null,
                topLevel: false,
                shadow: true,
            },
        ]);

        await clearTelemetry(page);
        await page.mouse.click(560, 340, { button: 'right' });
        await waitForFrames(page, 6);
        await page.waitForTimeout(200);
        const wsMenu1Tel = await getTelemetry(page);
        const wsMenu1Order = [];
        for (const e of wsMenu1Tel.fillTexts) {
            if (!wsMenu1Order.includes(e.text)) wsMenu1Order.push(e.text);
        }

        // Check no duplicate "Clean up Blocks" / "Clean up Blocks +"
        const cleanupEntries = wsMenu1Order.filter(t => /^Clean up Blocks/i.test(t));
        const noDuplicateCleanupPlusOk =
            cleanupEntries.length === 1 && /\+/.test(cleanupEntries[0]);

        // Click Delete item in workspace menu (should delete the 1 block IMMEDIATELY without modal!)
        const delOneIdx = wsMenu1Order.findIndex(t => /^Delete\b/i.test(t));
        if (delOneIdx >= 0) {
            await page.mouse.click(610, 340 + 4 + delOneIdx * 23 + 11);
            await waitForFrames(page, 8);
            await page.waitForTimeout(250);
        }
        const blocksAfterOneDelete = await page.evaluate(
            () => Object.values(window.vm.editingTarget?.blocks?._blocks || {}).filter(b => !b.shadow).length
        );
        const oneBlockImmediateDeleteOk = blocksAfterOneDelete === 0;
        // Close any leftover modal (in pre-Batch-6, modal stays open!)
        await page.keyboard.press('Escape');
        await waitForFrames(page, 4);

        // C2 & C3: 3-block stack -> right-click root block -> check "Delete 3 Blocks" AND "Make Space"
        await injectBlocksViaVm(page, [
            {
                id: 'cm_hat',
                opcode: 'event_whenflagclicked',
                inputs: {},
                fields: {},
                next: 'cm_s1',
                topLevel: true,
                shadow: false,
                x: 40,
                y: 40,
            },
            {
                id: 'cm_s1',
                opcode: 'motion_movesteps',
                parent: 'cm_hat',
                inputs: { STEPS: { name: 'STEPS', block: 'cm_s1_n', shadow: 'cm_s1_n' } },
                fields: {},
                next: 'cm_s2',
                topLevel: false,
                shadow: false,
            },
            {
                id: 'cm_s1_n',
                opcode: 'math_number',
                parent: 'cm_s1',
                inputs: {},
                fields: { NUM: { name: 'NUM', value: '10' } },
                next: null,
                topLevel: false,
                shadow: true,
            },
            {
                id: 'cm_s2',
                opcode: 'motion_turnright',
                parent: 'cm_s1',
                inputs: { DEGREES: { name: 'DEGREES', block: 'cm_s2_n', shadow: 'cm_s2_n' } },
                fields: {},
                next: null,
                topLevel: false,
                shadow: false,
            },
            {
                id: 'cm_s2_n',
                opcode: 'math_number',
                parent: 'cm_s2',
                inputs: {},
                fields: { NUM: { name: 'NUM', value: '15' } },
                next: null,
                topLevel: false,
                shadow: true,
            },
        ]);

        const stackPng = await capturePng(page);
        // Locate yellow Events hat (`#FFBF00`) in workspace
        const hatYellow = scanRegion(
            stackPng,
            { x: 315, y: 95, w: 300, h: 120 },
            (r, g, b) => r > 225 && g >= 165 && g <= 215 && b < 45
        );
        const hatClick = hatYellow.bbox
            ? { x: hatYellow.bbox.x + 36, y: hatYellow.bbox.y + Math.round(hatYellow.bbox.h * 0.65) }
            : { x: 370, y: 140 };

        await clearTelemetry(page);
        await page.mouse.click(hatClick.x, hatClick.y, { button: 'right' });
        await waitForFrames(page, 6);
        await page.waitForTimeout(200);
        await capturePng(page, shotPath('c5_root_block_context_menu'));

        const rootMenuTel = await getTelemetry(page);
        const rootMenuLabels = [...new Set(rootMenuTel.fillTexts.map(e => e.text))];
        const deleteNBlocksOnStackOk = rootMenuLabels.some(t => /^Delete 3 Blocks$/i.test(t));
        const makeSpaceOnRootOk = rootMenuLabels.some(t => /^Make Space$/i.test(t));

        const subchecks = {
            extButtonCallbackDataOk: buttonCallbackDataOk,
            extOpenDocsOk: openExtensionDocsOk,
            extDynamicMenuOk: dynamicMenuOk,
            extMenuIconUriOk: menuIconUriOk,
            extRepeatSvgOk: repeatSvgOk,
            extWhiteNotePillOk: whiteNotePillOk,
            bidiArabicCommentOk,
            deleteNBlocksOnStackOk,
            oneBlockImmediateDeleteOk,
            makeSpaceOnRootOk,
            noDuplicateCleanupPlusOk,
            zeroPageErrors: diag.pageErrors.length === 0 && diag.panics.length === 0,
        };
        const pass = Object.values(subchecks).every(Boolean);
        const reasons = [];
        if (!subchecks.extButtonCallbackDataOk) reasons.push(`BUTTON callbackData did not fire (calls=${extBtnCalls})`);
        if (!subchecks.extOpenDocsOk) reasons.push(`OPEN_EXTENSION_DOCS did not open ${DOCS_URL} (opened=${JSON.stringify(extTel.openedUrls)})`);
        if (!subchecks.extDynamicMenuOk) reasons.push(`dynamicMenu expected "DynTwo", got ${JSON.stringify(dynSelectedValue)}`);
        if (!subchecks.extMenuIconUriOk) reasons.push(`menuIconURI limePixels=${limeIconPixels}`);
        if (!subchecks.extRepeatSvgOk) reasons.push(`media://repeat.svg whitePx=${repeatWhitePx}`);
        if (!subchecks.extWhiteNotePillOk) reasons.push(`note pill not white (whitePx=${notePillWhitePx})`);
        if (!subchecks.bidiArabicCommentOk) reasons.push(`Arabic comment Bidi failed (fullRunCanvas2d=${arabicFullRunInCanvas2d}, inkPx=${commentDarkInkPx}, sample=${JSON.stringify(arabicFillStrings.slice(0, 8))})`);
        if (!subchecks.deleteNBlocksOnStackOk) reasons.push(`root stack context menu missing "Delete 3 Blocks" (labels=${JSON.stringify(rootMenuLabels)})`);
        if (!subchecks.oneBlockImmediateDeleteOk) reasons.push(`1-block delete did not happen immediately (remaining=${blocksAfterOneDelete})`);
        if (!subchecks.makeSpaceOnRootOk) reasons.push(`"Make Space" missing on root block (labels=${JSON.stringify(rootMenuLabels)})`);
        if (!subchecks.noDuplicateCleanupPlusOk) reasons.push(`duplicate/wrong Clean up Blocks entries: ${JSON.stringify(cleanupEntries)}`);

        return makeResult(
            id,
            title,
            pass,
            subchecks,
            {
                ext: {
                    limeIconPixels,
                    extBtnCalls,
                    openedUrls: extTel.openedUrls,
                    repeatWhitePx,
                    notePillWhitePx,
                    dynSelectedValue,
                },
                bidi: {
                    arabicFullRunInCanvas2d,
                    arabicFillStringsSample: arabicFillStrings.slice(0, 12),
                    commentDarkInkPx,
                    yellowCommentBbox: yellowComment.bbox,
                },
                contextMenu: {
                    wsMenu1Order,
                    cleanupEntries,
                    blocksAfterOneDelete,
                    rootMenuLabels,
                },
                pageErrors: diag.pageErrors,
            },
            reasons.join('; ') || null
        );
    } catch (err) {
        return makeResult(id, title, false, {}, { error: String(err?.stack || err) }, err.message);
    } finally {
        await session.close();
    }
}

// ===========================================================================
// Main Runner
// ===========================================================================
const ALL_CHECKS = [
    { id: 'b6_flyout_direct_click_and_visual_report', fn: check1FlyoutDirectClickAndVisualReport },
    { id: 'b6_monitors_stage_hide_sync_and_global_sensing_ids', fn: check2MonitorsStageHideAndGlobalSensingIds },
    { id: 'b6_p0_fuzz_panic_safety', fn: check3P0FuzzPanicSafety },
    { id: 'b6_procedures_and_variables_lists', fn: check4ProceduresAndVariablesLists },
    { id: 'b6_extensions_bidi_comments_and_context_menu', fn: check5ExtensionsBidiCommentsAndContextMenu },
];

async function main() {
    const startMs = Date.now();
    const toRun = CHECK_FILTER ? ALL_CHECKS.filter(c => CHECK_FILTER.has(c.id)) : ALL_CHECKS;
    const results = [];

    await withStaticSite(BUILD_DIR, async baseUrl => {
        const browser = await launchBrowser();
        try {
            for (const entry of toRun) {
                const t0 = Date.now();
                const res = await entry.fn(baseUrl, browser);
                res.durationMs = Date.now() - t0;
                results.push(res);
                const subPass = Object.values(res.subchecks || {}).filter(Boolean).length;
                const subTotal = Object.keys(res.subchecks || {}).length;
                console.log(
                    `[${res.pass ? 'PASS' : 'FAIL'}] ${res.id} (${subPass}/${subTotal} subchecks, ${res.durationMs}ms)` +
                        (res.reason ? `\n       -> ${res.reason}` : '')
                );
            }
        } finally {
            await browser.close();
        }
    });

    const summary = {
        buildDir: BUILD_DIR,
        timestamp: new Date().toISOString(),
        durationMs: Date.now() - startMs,
        totalChecks: results.length,
        passedChecks: results.filter(r => r.pass).length,
        failedChecks: results.filter(r => !r.pass).length,
        crashedChecks: results.filter(r => Object.keys(r.subchecks || {}).length === 0).length,
        totalSubchecks: results.reduce((n, r) => n + Object.keys(r.subchecks || {}).length, 0),
        passedSubchecks: results.reduce(
            (n, r) => n + Object.values(r.subchecks || {}).filter(Boolean).length,
            0
        ),
        checks: results,
    };

    await mkdir(dirname(OUT_PATH), { recursive: true });
    await writeFile(OUT_PATH, JSON.stringify(summary, null, 2));
    console.log(`\nReport written to: ${OUT_PATH}`);
    console.log(
        `Summary: ${summary.passedChecks}/${summary.totalChecks} checks passed, ` +
            `${summary.passedSubchecks}/${summary.totalSubchecks} subchecks passed, ` +
            `${summary.crashedChecks} script crashes (${summary.durationMs}ms)`
    );

    if (cli.strict && (summary.failedChecks > 0 || summary.crashedChecks > 0)) {
        process.exit(1);
    }
}

main().catch(err => {
    console.error('[FATAL]', err);
    process.exit(2);
});
