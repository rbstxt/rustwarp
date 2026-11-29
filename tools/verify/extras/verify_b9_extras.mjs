#!/usr/bin/env node
// Batch 9 Deep Verification Harness for RustWarp
// Independently verifies all critical Batch 9 fixes beyond verify_batches.mjs --suite=batch9.
// Uses ephemeral port 0 via tools/pixeldiff/static-site.mjs and Playwright from tools/pixeldiff/node_modules.

import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { deflateRawSync } from 'node:zlib';

import { withStaticSite } from '../../pixeldiff/static-site.mjs';
import { DEFAULT_BUILD_DIR, PNG, capturePngSafe, chromium, getChromiumLaunchOptions } from '../helpers.mjs';

const { values: cli } = parseArgs({
    options: {
        build: { type: 'string', default: DEFAULT_BUILD_DIR },
        out: { type: 'string', default: '' },
        screenshots: { type: 'string', default: '' },
        filter: { type: 'string', default: '' },
    },
});

const VIEWPORT = { width: 1280, height: 720 };

// ============================================================================
// Minimal deterministic ZIP / SB3 / SB2 fixture builders (zero external deps)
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

function md5Hex(buf) {
    return createHash('md5').update(buf).digest('hex');
}

const STAGE_SVG = Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" width="480" height="360" viewBox="0 0 480 360"><rect width="480" height="360" fill="#ffffff"/></svg>',
    'utf8'
);
const STAGE_SVG_MD5 = md5Hex(STAGE_SVG);

const SPRITE_SVG = Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64"><circle cx="32" cy="32" r="28" fill="#4c97ff"/></svg>',
    'utf8'
);
const SPRITE_SVG_MD5 = md5Hex(SPRITE_SVG);

function makeStageTargetSb3() {
    return {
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

function buildUntrustedExtensionSb3(extUrl) {
    const project = {
        targets: [
            makeStageTargetSb3(),
            {
                isStage: false,
                name: 'UntrustedPayloadSprite',
                variables: {},
                lists: {},
                broadcasts: {},
                blocks: {
                    b9_ext_blk: {
                        opcode: 'untrustedB9Ext_hello',
                        next: null,
                        parent: null,
                        inputs: {},
                        fields: {},
                        shadow: false,
                        topLevel: true,
                        x: 40,
                        y: 40,
                    },
                },
                comments: {},
                currentCostume: 0,
                costumes: [
                    {
                        assetId: SPRITE_SVG_MD5,
                        name: 'costume1',
                        md5ext: `${SPRITE_SVG_MD5}.svg`,
                        dataFormat: 'svg',
                        bitmapResolution: 1,
                        rotationCenterX: 32,
                        rotationCenterY: 32,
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
        extensions: ['untrustedB9Ext'],
        extensionURLs: {
            untrustedB9Ext: extUrl,
        },
        meta: {
            semver: '3.0.0',
            vm: '0.2.0',
            agent: 'verify_b9_extras',
        },
    };
    return buildZip([
        { name: 'project.json', data: JSON.stringify(project) },
        { name: `${STAGE_SVG_MD5}.svg`, data: STAGE_SVG },
        { name: `${SPRITE_SVG_MD5}.svg`, data: SPRITE_SVG },
    ]);
}

function buildZeroCostumeSb3() {
    const project = {
        targets: [
            makeStageTargetSb3(),
            {
                isStage: false,
                name: 'ZeroCostumeSprite',
                variables: {},
                lists: {},
                broadcasts: {},
                blocks: {},
                comments: {},
                currentCostume: 0,
                costumes: [],
                sounds: [],
                volume: 100,
                visible: true,
                x: 10,
                y: 20,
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
            agent: 'verify_b9_extras',
        },
    };
    return buildZip([
        { name: 'project.json', data: JSON.stringify(project) },
        { name: `${STAGE_SVG_MD5}.svg`, data: STAGE_SVG },
    ]);
}

function buildValidSb2() {
    const project = {
        objName: 'Stage',
        costumes: [
            {
                costumeName: 'backdrop1',
                baseLayerID: 0,
                baseLayerMD5: `${STAGE_SVG_MD5}.svg`,
                bitmapResolution: 1,
                rotationCenterX: 240,
                rotationCenterY: 180,
            },
        ],
        currentCostumeIndex: 0,
        penLayerMD5: `${STAGE_SVG_MD5}.svg`,
        penLayerID: 0,
        tempoBPM: 60,
        videoAlpha: 0.5,
        children: [
            {
                objName: 'Sb2Cat',
                costumes: [
                    {
                        costumeName: 'costume1',
                        baseLayerID: 1,
                        baseLayerMD5: `${SPRITE_SVG_MD5}.svg`,
                        bitmapResolution: 1,
                        rotationCenterX: 32,
                        rotationCenterY: 32,
                    },
                ],
                currentCostumeIndex: 0,
                scratchX: 12,
                scratchY: -8,
                scale: 1,
                direction: 90,
                rotationStyle: 'normal',
                isDraggable: false,
                indexInLibrary: 1,
                visible: true,
                spriteInfo: {},
            },
        ],
        info: {
            flashVersion: 'MAC 32,0,0,0',
            swfVersion: 'v461',
            spriteCount: 1,
            scriptCount: 0,
            videoOn: false,
        },
    };
    return buildZip([
        { name: 'project.json', data: JSON.stringify(project) },
        { name: '0.svg', data: STAGE_SVG },
        { name: '1.svg', data: SPRITE_SVG },
    ]);
}

// ============================================================================
// Playwright & image/telemetry helpers
// ============================================================================

async function launchChromium() {
    return chromium.launch(getChromiumLaunchOptions());
}

function installTelemetryScript({ localStorageInit = null, mockFullscreen = false } = {}) {
    return ({ localStorageInit: ls, mockFullscreen: useMockFs }) => {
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
            unhandledRejections: [],
            fullscreenRequests: 0,
            fullscreenExits: 0,
            mockFsElement: null,
        };
        window.__rwB9 = state;

        window.addEventListener('unhandledrejection', ev => {
            state.unhandledRejections.push(String(ev.reason?.stack || ev.reason?.message || ev.reason));
        });

        const origFillText = CanvasRenderingContext2D.prototype.fillText;
        CanvasRenderingContext2D.prototype.fillText = function (text, x, y, ...rest) {
            if (typeof text === 'string' && text.length > 0 && state.fillTexts.length < 5000) {
                state.fillTexts.push({ text, font: this.font, t: performance.now() });
            }
            return origFillText.call(this, text, x, y, ...rest);
        };

        const origMeasureText = CanvasRenderingContext2D.prototype.measureText;
        CanvasRenderingContext2D.prototype.measureText = function (text) {
            const m = origMeasureText.call(this, text);
            if (typeof text === 'string' && text.length > 0 && state.measureTexts.length < 5000) {
                state.measureTexts.push({ text, font: this.font, width: m.width, t: performance.now() });
            }
            return m;
        };

        if (useMockFs) {
            Object.defineProperty(document, 'fullscreenEnabled', {
                configurable: true,
                get: () => true,
            });
            Object.defineProperty(document, 'fullscreenElement', {
                configurable: true,
                get: () => state.mockFsElement,
            });
            Element.prototype.requestFullscreen = function () {
                state.fullscreenRequests++;
                state.mockFsElement = this;
                document.dispatchEvent(new Event('fullscreenchange'));
                return Promise.resolve();
            };
            Document.prototype.exitFullscreen = function () {
                state.fullscreenExits++;
                state.mockFsElement = null;
                document.dispatchEvent(new Event('fullscreenchange'));
                return Promise.resolve();
            };
            window.__rwSimulateExternalFullscreenExit = () => {
                state.mockFsElement = null;
                document.dispatchEvent(new Event('fullscreenchange'));
            };
        }
    };
}

async function createContext(
    browser,
    {
        viewport = VIEWPORT,
        locale = 'en',
        colorScheme = 'light',
        localStorageInit = null,
        mockFullscreen = false,
    } = {}
) {
    const context = await browser.newContext({
        viewport,
        deviceScaleFactor: 1,
        locale,
        timezoneId: 'UTC',
        colorScheme,
        serviceWorkers: 'block',
        acceptDownloads: true,
    });
    await context.addInitScript(installTelemetryScript(), { localStorageInit, mockFullscreen });
    return context;
}

function attachDiag(page) {
    const diag = {
        consoleErrors: [],
        pageErrors: [],
        http404s: [],
    };
    page.on('console', msg => {
        if (msg.type() === 'error') diag.consoleErrors.push(msg.text());
    });
    page.on('pageerror', err => {
        diag.pageErrors.push(String(err?.stack || err?.message || err));
    });
    page.on('response', res => {
        if (res.status() === 404) diag.http404s.push(res.url());
    });
    return diag;
}

async function waitForFrames(page, count = 5) {
    await page.evaluate(n => new Promise(resolve => {
        let left = n;
        const step = () => {
            if (--left <= 0) resolve();
            else requestAnimationFrame(step);
        };
        requestAnimationFrame(step);
    }), count);
}

async function waitForEditorReady(page, timeout = 25000) {
    await page.waitForFunction(() => {
        const canvas = document.getElementById('rustwarp-canvas');
        return Boolean(
            window.vm &&
            window.rustwarpHost &&
            window.vm.runtime?.targets?.length >= 2 &&
            canvas &&
            canvas.width > 0 &&
            canvas.height > 0
        );
    }, null, { timeout });
    await waitForFrames(page, 6);
    await page.waitForTimeout(250);
}

async function clearTelemetry(page) {
    await page.evaluate(() => {
        if (window.__rwB9) {
            window.__rwB9.fillTexts.length = 0;
            window.__rwB9.measureTexts.length = 0;
        }
    });
}

async function getAllTelemetryStrings(page) {
    return page.evaluate(() => {
        const s = window.__rwB9;
        if (!s) return [];
        const out = [];
        for (const e of s.fillTexts) out.push(e.text);
        for (const e of s.measureTexts) out.push(e.text);
        return out;
    });
}

async function capturePng(page, name = null) {
    const savePath = name && cli.screenshots ? join(cli.screenshots, `${name}.png`) : null;
    return capturePngSafe(page, { savePath });
}

function getPixel(png, x, y) {
    const ix = Math.max(0, Math.min(png.width - 1, Math.round(x)));
    const iy = Math.max(0, Math.min(png.height - 1, Math.round(y)));
    const idx = (iy * png.width + ix) * 4;
    return [png.data[idx], png.data[idx + 1], png.data[idx + 2], png.data[idx + 3]];
}

function luminance(r, g, b) {
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function scanRegion(png, rect, predicate) {
    const x0 = Math.max(0, Math.floor(rect.x));
    const y0 = Math.max(0, Math.floor(rect.y));
    const x1 = Math.min(png.width, Math.ceil(rect.x + rect.w));
    const y1 = Math.min(png.height, Math.ceil(rect.y + rect.h));
    let matches = 0;
    let total = 0;
    let minX = Infinity, minY = Infinity, maxX = -1, maxY = -1;
    let sumLuma = 0;
    for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
            const idx = (y * png.width + x) * 4;
            const r = png.data[idx];
            const g = png.data[idx + 1];
            const b = png.data[idx + 2];
            const a = png.data[idx + 3];
            total++;
            sumLuma += luminance(r, g, b);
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
        avgLuma: total ? Number((sumLuma / total).toFixed(1)) : 0,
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
    return { changed, total, ratio: total ? changed / total : 0 };
}

function result(id, group, name, pass, details = {}, reason = null) {
    return {
        id,
        group,
        name,
        pass: Boolean(pass),
        ...(reason ? { reason } : {}),
        details,
    };
}

async function countRestorePointsInIdb(page) {
    return page.evaluate(() => new Promise(resolve => {
        if (typeof indexedDB === 'undefined') return resolve({ available: false, count: 0 });
        const req = indexedDB.open('TW_RestorePoints');
        req.onupgradeneeded = () => {
            // DB didn't exist yet -> abort upgrade so we don't create empty stores unnecessarily
            req.transaction.abort();
        };
        req.onerror = () => resolve({ available: true, exists: false, count: 0 });
        req.onsuccess = () => {
            const db = req.result;
            if (!db.objectStoreNames.contains('meta')) {
                db.close();
                return resolve({ available: true, exists: true, count: 0 });
            }
            const tx = db.transaction(['meta'], 'readonly');
            const countReq = tx.objectStore('meta').count();
            countReq.onsuccess = () => {
                const count = countReq.result;
                db.close();
                resolve({ available: true, exists: true, count });
            };
            countReq.onerror = () => {
                db.close();
                resolve({ available: true, exists: true, count: -1 });
            };
        };
    }));
}

// ============================================================================
// GROUP 1: .sb3 Extension Security Prompt + InvalidProject + 0-Costume sb3fix
// ============================================================================

async function checkG1ExtensionSecurityPrompt({ editorUrl }, browser) {
    const id = 'g1_sb3_ext_security_prompt_preserves_targets';
    const name = '.sb3 untrusted extensionURLs opens Security Manager modal & denying preserves existing targets';
    const ctx = await createContext(browser);
    try {
        const page = await ctx.newPage();
        const diag = attachDiag(page);
        let extFetched = false;
        const extUrl = 'https://evil.example.invalid/b9-untrusted-ext.js';
        await page.route('https://evil.example.invalid/**', route => {
            extFetched = true;
            route.fulfill({
                status: 200,
                contentType: 'application/javascript',
                body: "class Evil { getInfo(){ return { id:'untrustedB9Ext', name:'Evil', blocks:[] }; } } Scratch.extensions.register(new Evil());",
            });
        });

        await page.goto(editorUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
        await waitForEditorReady(page);

        // Mutate existing sprite so we can detect whether denying preserves existing targets (0 blank wipe)
        await page.evaluate(() => {
            const s = window.vm.runtime.targets.find(t => !t.isStage);
            if (s) window.vm.renameSprite(s.id, 'KeepMeAlive');
        });
        await waitForFrames(page, 6);

        const beforeTargets = await page.evaluate(() =>
            window.vm.runtime.targets.map(t => ({ name: t.getName(), isStage: t.isStage }))
        );
        const beforePng = await capturePng(page, 'g1_ext_before');
        await clearTelemetry(page);

        // Load .sb3 with untrusted extensionURLs through the real #project-file loader
        const sb3Buf = buildUntrustedExtensionSb3(extUrl);
        await page.locator('#project-file').setInputFiles({
            name: 'untrusted_ext.sb3',
            mimeType: 'application/octet-stream',
            buffer: sb3Buf,
        });

        // Wait up to 2.2s for Security Manager modal to appear (allow for any async load + delay)
        let strings = [];
        let securityModalAppeared = false;
        const deadline = Date.now() + 2200;
        while (Date.now() < deadline) {
            await waitForFrames(page, 4);
            await page.waitForTimeout(150);
            strings = await getAllTelemetryStrings(page);
            if (
                strings.some(s =>
                    /extension security|custom extension|evil\.example\.invalid|allow|deny/i.test(s)
                )
            ) {
                securityModalAppeared = true;
                break;
            }
        }
        const modalPng = await capturePng(page, 'g1_ext_modal');
        const modalBackdrop = scanRegion(
            modalPng,
            { x: 20, y: 120, w: 120, h: 120 },
            (r, g, b) => r > 210 && g < 130 && b < 130
        ).matches;
        const modalDiff = diffRegion(beforePng, modalPng, { x: 250, y: 80, w: 780, h: 540 });

        // Wait past TurboWarp's 750ms button safety delay if modal appeared, then deny via Escape
        if (securityModalAppeared) {
            await page.waitForTimeout(900);
            await page.keyboard.press('Escape');
            await waitForFrames(page, 8);
            await page.waitForTimeout(350);
            // If Escape didn't dismiss (e.g. Deny button required), also try clicking Deny/Cancel region
            const checkAfterEsc = await capturePng(page);
            const stillHasBackdrop =
                scanRegion(
                    checkAfterEsc,
                    { x: 20, y: 120, w: 120, h: 120 },
                    (r, g, b) => r > 210 && g < 130 && b < 130
                ).matches >= 2000;
            if (stillHasBackdrop) {
                // Try Escape again (in case 1st was during safety delay) and backdrop click
                await page.keyboard.press('Escape');
                await waitForFrames(page, 6);
                await page.mouse.click(40, 140);
                await waitForFrames(page, 8);
                await page.waitForTimeout(300);
            }
        } else {
            // Give any rejection/cleanup time to settle
            await waitForFrames(page, 8);
            await page.waitForTimeout(300);
        }

        const afterTargets = await page.evaluate(() =>
            window.vm.runtime.targets.map(t => ({ name: t.getName(), isStage: t.isStage }))
        );
        const keepMeAlivePreserved =
            afterTargets.length >= 2 &&
            afterTargets.some(t => !t.isStage && t.name === 'KeepMeAlive');
        const untrustedLoaded = afterTargets.some(t => t.name === 'UntrustedPayloadSprite');

        const pass =
            securityModalAppeared &&
            modalBackdrop >= 2000 &&
            keepMeAlivePreserved &&
            !untrustedLoaded &&
            !extFetched &&
            diag.pageErrors.length === 0;

        const reasons = [];
        if (!securityModalAppeared) reasons.push('Security Manager modal did not appear for untrusted extensionURLs');
        if (!keepMeAlivePreserved) reasons.push(`existing targets wiped/lost after denial (after=${JSON.stringify(afterTargets)})`);
        if (untrustedLoaded) reasons.push('untrusted project targets were loaded despite denial');
        if (extFetched) reasons.push('untrusted extension URL was fetched despite denial');
        if (diag.pageErrors.length) reasons.push(`pageErrors=${diag.pageErrors.length}`);

        return result(
            id,
            1,
            name,
            pass,
            {
                beforeTargets,
                afterTargets,
                securityModalAppeared,
                modalBackdrop,
                modalDiffPx: modalDiff.changed,
                keepMeAlivePreserved,
                untrustedLoaded,
                extFetched,
                matchedTelemetry: strings.filter(s =>
                    /extension|security|allow|deny|evil|invalid|could not load/i.test(s)
                ).slice(0, 12),
                pageErrors: diag.pageErrors,
            },
            reasons.join('; ') || null
        );
    } finally {
        await ctx.close();
    }
}

async function checkG1CorruptSb3InvalidProjectModal({ editorUrl }, browser) {
    const id = 'g1_corrupt_sb3_invalid_project_modal';
    const name = 'Corrupt "not a zip" .sb3 opens InvalidProject modal with 0 pageErrors';
    const ctx = await createContext(browser);
    try {
        const page = await ctx.newPage();
        const diag = attachDiag(page);
        await page.goto(editorUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
        await waitForEditorReady(page);

        const beforePng = await capturePng(page, 'g1_corrupt_before');
        await clearTelemetry(page);

        await page.locator('#project-file').setInputFiles({
            name: 'corrupt_not_a_zip.sb3',
            mimeType: 'application/octet-stream',
            buffer: Buffer.from('not a zip', 'utf8'),
        });

        await waitForFrames(page, 12);
        await page.waitForTimeout(550);

        const afterPng = await capturePng(page, 'g1_corrupt_after');
        const strings = await getAllTelemetryStrings(page);
        const redBackdrop = scanRegion(
            afterPng,
            { x: 20, y: 120, w: 120, h: 120 },
            (r, g, b) => r > 210 && g < 130 && b < 130
        ).matches;
        const modalDiff = diffRegion(beforePng, afterPng, { x: 250, y: 50, w: 780, h: 580 });
        const sawInvalidText = strings.some(s =>
            /could not load project|view restore points/i.test(s)
        );

        const pass =
            redBackdrop >= 2000 &&
            modalDiff.changed >= 2000 &&
            sawInvalidText &&
            diag.pageErrors.length === 0;

        const reasons = [];
        if (redBackdrop < 2000 || modalDiff.changed < 2000) {
            reasons.push(`InvalidProject modal did not render (redBackdrop=${redBackdrop}, diff=${modalDiff.changed})`);
        }
        if (!sawInvalidText) reasons.push('missing "Could not load project" / "View Restore Points" telemetry');
        if (diag.pageErrors.length) reasons.push(`pageErrors=${diag.pageErrors.length}`);

        return result(
            id,
            1,
            name,
            pass,
            {
                redBackdrop,
                modalDiffPx: modalDiff.changed,
                sawInvalidText,
                matchedTelemetry: strings.filter(s => /could not|invalid|error|restore|zip/i.test(s)).slice(0, 12),
                pageErrors: diag.pageErrors,
            },
            reasons.join('; ') || null
        );
    } finally {
        await ctx.close();
    }
}

async function checkG1ZeroCostumeSb3FixRecovery({ editorUrl }, browser) {
    const id = 'g1_zero_costume_sb3_sb3fix_recovery';
    const name = '0-costume sprite .sb3 recovers cleanly via @turbowarp/sb3fix with placeholder costume & 0 TypeErrors';
    const ctx = await createContext(browser);
    try {
        const page = await ctx.newPage();
        const diag = attachDiag(page);
        await page.goto(editorUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
        await waitForEditorReady(page);

        await page.evaluate(() => {
            window.__b9ZeroLoaded = false;
            window.vm.runtime.on('PROJECT_LOADED', () => {
                window.__b9ZeroLoaded = true;
            });
        });

        const sb3Buf = buildZeroCostumeSb3();
        await page.locator('#project-file').setInputFiles({
            name: 'zero_costume.sb3',
            mimeType: 'application/octet-stream',
            buffer: sb3Buf,
        });

        // Poll up to 4s for PROJECT_LOADED without throwing on timeout
        const loaded = await page
            .waitForFunction(() => window.__b9ZeroLoaded === true, null, { timeout: 4000 })
            .then(() => true)
            .catch(() => false);
        await waitForFrames(page, 10);
        await page.waitForTimeout(300);

        const targetState = await page.evaluate(() => {
            const targets = window.vm.runtime.targets;
            const z = targets.find(t => !t.isStage && t.getName() === 'ZeroCostumeSprite');
            return {
                targetCount: targets.length,
                targetNames: targets.map(t => t.getName()),
                zeroSprite: z
                    ? {
                          name: z.getName(),
                          costumeCount: z.getCostumes().length,
                          firstCostume: z.getCostumes()[0]
                              ? {
                                    name: z.getCostumes()[0].name,
                                    assetId: z.getCostumes()[0].assetId,
                                    dataFormat: z.getCostumes()[0].dataFormat,
                                }
                              : null,
                          currentCostume: z.currentCostume,
                      }
                    : null,
            };
        });

        const typeErrors = [...diag.pageErrors, ...diag.consoleErrors].filter(m =>
            /TypeError/i.test(m)
        );
        const recoveredCostume = Boolean(
            targetState.zeroSprite &&
                targetState.zeroSprite.costumeCount >= 1 &&
                targetState.zeroSprite.firstCostume?.assetId
        );

        const pass =
            loaded &&
            recoveredCostume &&
            typeErrors.length === 0 &&
            diag.pageErrors.length === 0;

        const reasons = [];
        if (!loaded) reasons.push('PROJECT_LOADED did not fire for 0-costume sprite .sb3');
        if (!recoveredCostume) {
            reasons.push(`ZeroCostumeSprite did not get placeholder costume (${JSON.stringify(targetState.zeroSprite)})`);
        }
        if (typeErrors.length) reasons.push(`TypeErrors detected (${typeErrors.length}): ${typeErrors[0]}`);
        if (diag.pageErrors.length) reasons.push(`pageErrors=${diag.pageErrors.length}`);

        return result(
            id,
            1,
            name,
            pass,
            {
                loaded,
                recoveredCostume,
                targetState,
                typeErrors,
                consoleErrors: diag.consoleErrors.slice(0, 6),
                pageErrors: diag.pageErrors,
            },
            reasons.join('; ') || null
        );
    } finally {
        await ctx.close();
    }
}

// ============================================================================
// GROUP 2: COMPILE_ERROR dropdown + beforeunload / TWSaveStatus / doc.title + file_load .sb2
// ============================================================================

async function checkG2CompileErrorDropdown({ editorUrl }, browser) {
    const id = 'g2_compile_error_menubar_dropdown';
    const name = 'COMPILE_ERROR shows real Compiler Error dropdown on menu bar';
    const ctx = await createContext(browser);
    try {
        const page = await ctx.newPage();
        const diag = attachDiag(page);
        await page.goto(editorUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
        await waitForEditorReady(page);

        const beforeBarPng = await capturePng(page, 'g2_compile_before');

        // Emit a real runtime COMPILE_ERROR event (mirrors compiler failure path)
        await page.evaluate(() => {
            const target = window.vm.editingTarget || window.vm.runtime.targets[1];
            window.vm.runtime.emit('COMPILE_ERROR', target, new Error('SyntheticBatch9CompileErr'));
        });
        await waitForFrames(page, 10);
        await page.waitForTimeout(300);

        const afterErrBarPng = await capturePng(page, 'g2_compile_icon');
        const leftBarDiff = diffRegion(beforeBarPng, afterErrBarPng, { x: 0, y: 0, w: 140, h: 48 });

        // Click the leftmost menu bar button (x=18, y=24) where BarKind::Compiler is inserted at index 0
        await clearTelemetry(page);
        await page.mouse.click(18, 24);
        await waitForFrames(page, 8);
        await page.waitForTimeout(250);

        await capturePng(page, 'g2_compile_dropdown');
        const strings = await getAllTelemetryStrings(page);

        const sawReportHeading = strings.some(s =>
            /some scripts encountered errors|this is a bug/i.test(s)
        );
        const sawActualError = strings.some(s => s.includes('SyntheticBatch9CompileErr'));
        const sawSettingsInstead = strings.some(s => /^Language$|^Theme$/i.test(s.trim()));

        const pass =
            leftBarDiff.changed >= 50 &&
            sawReportHeading &&
            sawActualError &&
            !sawSettingsInstead &&
            diag.pageErrors.length === 0;

        const reasons = [];
        if (leftBarDiff.changed < 50) reasons.push(`menu bar left edge did not change after COMPILE_ERROR (diff=${leftBarDiff.changed})`);
        if (sawSettingsInstead) reasons.push('clicking leftmost menu item opened Settings instead of Compiler Error menu');
        if (!sawReportHeading) reasons.push('Compiler Error dropdown heading not rendered');
        if (!sawActualError) reasons.push('actual compile error message ("SyntheticBatch9CompileErr") not shown in dropdown');
        if (diag.pageErrors.length) reasons.push(`pageErrors=${diag.pageErrors.length}`);

        return result(
            id,
            2,
            name,
            pass,
            {
                leftBarDiffPx: leftBarDiff.changed,
                sawReportHeading,
                sawActualError,
                sawSettingsInstead,
                dropdownSample: strings.slice(0, 20),
                pageErrors: diag.pageErrors,
            },
            reasons.join('; ') || null
        );
    } finally {
        await ctx.close();
    }
}

async function checkG2DirtyBeforeunloadSaveStatusDocTitle({ editorUrl }, browser) {
    const id = 'g2_dirty_beforeunload_save_status_doc_title';
    const name = 'Mutating sprite activates beforeunload, TWSaveStatus dirty indicator, document.title sync & dirty confirm';
    const ctx = await createContext(browser);
    try {
        const page = await ctx.newPage();
        const diag = attachDiag(page);
        await page.goto(editorUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
        await waitForEditorReady(page);

        // 1. Clean state: beforeunload should NOT block
        const cleanBeforeUnload = await page.evaluate(() => {
            const ev = new Event('beforeunload', { cancelable: true });
            window.dispatchEvent(ev);
            const onRet = typeof window.onbeforeunload === 'function' ? window.onbeforeunload(ev) : undefined;
            return {
                defaultPrevented: ev.defaultPrevented,
                onbeforeunloadReturn: onRet ?? null,
                initialDocTitle: document.title,
            };
        });

        // 2. Rename project title to "MyGame" via the real menu bar title input (x=560, y=24) & verify document.title sync
        await page.mouse.click(560, 24);
        await waitForFrames(page, 4);
        const mod = process.platform === 'darwin' ? 'Meta' : 'Control';
        await page.keyboard.press(`${mod}+a`);
        await page.keyboard.type('MyGame');
        await page.keyboard.press('Enter');
        // Click neutral area to ensure lost_focus commits title
        await page.mouse.click(500, 260);
        await waitForFrames(page, 8);
        await page.waitForTimeout(250);
        const docTitleAfterSet = await page.evaluate(() => document.title);

        // 3. Mutate sprite to mark project dirty
        // Capture clean menu bar + clear Canvas2D text telemetry BEFORE mutating so the first dirty
        // frame (before rw-theme caches glyph textures/measurements) is captured without opening File.
        const beforeDirtyBarPng = await capturePng(page);
        await clearTelemetry(page);
        await page.evaluate(() => {
            const vm = window.vm;
            const s = vm.editingTarget || vm.runtime.targets.find(t => !t.isStage);
            vm.renameSprite(s.id, 'DirtyHeroB9');
            vm.runtime.emitProjectChanged();
        });
        await waitForFrames(page, 10);
        await page.waitForTimeout(300);

        // Check beforeunload now blocks
        const dirtyBeforeUnload = await page.evaluate(() => {
            const ev = new Event('beforeunload', { cancelable: true });
            window.dispatchEvent(ev);
            const onRet = typeof window.onbeforeunload === 'function' ? window.onbeforeunload(ev) : undefined;
            return {
                defaultPrevented: ev.defaultPrevented,
                onbeforeunloadReturn: onRet ?? null,
            };
        });
        const beforeUnloadGuarded =
            !cleanBeforeUnload.defaultPrevented &&
            !cleanBeforeUnload.onbeforeunloadReturn &&
            (dirtyBeforeUnload.defaultPrevented || Boolean(dirtyBeforeUnload.onbeforeunloadReturn));

        // 4. Check TWSaveStatus ("Save to your computer") indicator on menu bar (without opening File menu!)
        const dirtyBarPng = await capturePng(page, 'g2_dirty_menubar');
        const dirtyBarDiff = diffRegion(beforeDirtyBarPng, dirtyBarPng, { x: 1050, y: 0, w: 230, h: 48 });
        const dirtyBarStrings = await getAllTelemetryStrings(page);
        const saveStatusVisible =
            dirtyBarStrings.some(s => /save to your computer|save now|save as/i.test(s)) &&
            dirtyBarDiff.changed >= 20;

        // 5. Check document.title synced to "MyGame - RustWarp"
        const docTitleSynced = docTitleAfterSet === 'MyGame - RustWarp';

        // 6. Check File > New dirty confirm does NOT wipe DirtyHeroB9
        await clearTelemetry(page);
        await page.mouse.click(140, 24); // File menu
        await waitForFrames(page, 6);
        await page.waitForTimeout(150);
        await page.mouse.click(140, 64); // New
        await waitForFrames(page, 10);
        await page.waitForTimeout(350);
        const afterNewPng = await capturePng(page, 'g2_dirty_file_new');
        const newStrings = await getAllTelemetryStrings(page);
        const confirmBackdrop = scanRegion(
            afterNewPng,
            { x: 20, y: 120, w: 120, h: 120 },
            (r, g, b) => r > 210 && g < 130 && b < 130
        ).matches;
        const spriteSurvivedNew = await page.evaluate(() =>
            window.vm.runtime.targets.some(t => !t.isStage && t.getName() === 'DirtyHeroB9')
        );
        const dirtyConfirmShown =
            spriteSurvivedNew &&
            confirmBackdrop >= 2000 &&
            newStrings.some(s => /replace|discard|unsaved|new project|confirm/i.test(s));

        const pass =
            beforeUnloadGuarded &&
            saveStatusVisible &&
            docTitleSynced &&
            dirtyConfirmShown &&
            diag.pageErrors.length === 0;

        const reasons = [];
        if (!beforeUnloadGuarded) {
            reasons.push(
                `beforeunload dirty guard failed (clean=${JSON.stringify(cleanBeforeUnload)}, dirty=${JSON.stringify(dirtyBeforeUnload)})`
            );
        }
        if (!saveStatusVisible) reasons.push('TWSaveStatus "Save to your computer" indicator not rendered on menu bar when dirty');
        if (!docTitleSynced) reasons.push(`document.title expected "MyGame - RustWarp", got ${JSON.stringify(docTitleAfterSet)}`);
        if (!dirtyConfirmShown) {
            reasons.push(`File > New dirty confirm failed (survived=${spriteSurvivedNew}, backdrop=${confirmBackdrop})`);
        }
        if (diag.pageErrors.length) reasons.push(`pageErrors=${diag.pageErrors.length}`);

        return result(
            id,
            2,
            name,
            pass,
            {
                cleanBeforeUnload,
                dirtyBeforeUnload,
                beforeUnloadGuarded,
                saveStatusVisible,
                docTitleAfterSet,
                docTitleSynced,
                spriteSurvivedNew,
                confirmBackdrop,
                dirtyConfirmShown,
                pageErrors: diag.pageErrors,
            },
            reasons.join('; ') || null
        );
    } finally {
        await ctx.close();
    }
}

async function checkG2FileLoadSb2NoMouseMove({ editorUrl }, browser) {
    const id = 'g2_file_load_sb2_no_mouse_move_and_title';
    const name = 'File > Load .sb2 accepts .sb2, loads without moving mouse (no stall) & sets project title';
    const ctx = await createContext(browser);
    try {
        const page = await ctx.newPage();
        const diag = attachDiag(page);
        await page.goto(editorUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
        await waitForEditorReady(page);

        // Open File menu -> click "Load from your computer" (2nd item) and catch filechooser.
        // Re-open File menu on each retry attempt so a missed click never leaves the menu closed.
        let chooser = null;
        let acceptAttr = '';
        for (const [tryX, tryY] of [[140, 99], [126, 99], [140, 108], [140, 90]]) {
            await page.mouse.click(tryX, 24);
            await waitForFrames(page, 6);
            await page.waitForTimeout(150);
            try {
                const [fc] = await Promise.all([
                    page.waitForEvent('filechooser', { timeout: 3000 }),
                    page.mouse.click(tryX, tryY),
                ]);
                chooser = fc;
                break;
            } catch {
                // close any stray menu and retry next coordinate
                await page.keyboard.press('Escape');
                await waitForFrames(page, 4);
            }
        }

        if (!chooser) {
            return result(
                id,
                2,
                name,
                false,
                { fileChooserOpened: false },
                'File > Load from your computer did not open a filechooser'
            );
        }

        acceptAttr = (await chooser.element().getAttribute('accept').catch(() => '')) || '';
        const acceptsSb2 = !acceptAttr || /\.sb2\b/i.test(acceptAttr);

        // Wait for egui to settle into true idle before supplying the file so a missing
        // request_repaint() wake-up genuinely stalls without mouse movement.
        await page.waitForTimeout(600);

        // Pick RetroAdventure.sb2 and DO NOT move the mouse or send any pointer/key input afterward!
        const sb2Buf = buildValidSb2();
        await chooser.setFiles({
            name: 'RetroAdventure.sb2',
            mimeType: 'application/octet-stream',
            buffer: sb2Buf,
        });

        // Wait up to 3.5s WITHOUT moving mouse to detect egui repaint stall
        const loadedWithoutMouseMove = await page
            .waitForFunction(
                () =>
                    window.vm.runtime.targets.some(
                        t => !t.isStage && t.getName() === 'Sb2Cat'
                    ),
                null,
                { timeout: 3500 }
            )
            .then(() => true)
            .catch(() => false);

        // If it loaded, wait briefly for metadata/title propagation (still without mouse move)
        if (loadedWithoutMouseMove) {
            await page.waitForTimeout(350);
        }

        const docTitle = await page.evaluate(() => document.title);
        // Now check if menu bar displays "RetroAdventure"
        await clearTelemetry(page);
        await page.mouse.move(500, 200);
        await waitForFrames(page, 6);
        const stringsAfterMove = await getAllTelemetryStrings(page);
        const loadedAfterMouseMove = await page.evaluate(() =>
            window.vm.runtime.targets.some(t => !t.isStage && t.getName() === 'Sb2Cat')
        );
        const titleSetInUi =
            stringsAfterMove.some(s => s.includes('RetroAdventure')) ||
            docTitle.includes('RetroAdventure');

        const pass =
            acceptsSb2 &&
            loadedWithoutMouseMove &&
            titleSetInUi &&
            diag.pageErrors.length === 0;

        const reasons = [];
        if (!acceptsSb2) reasons.push(`file input accept="${acceptAttr}" omits .sb2`);
        if (!loadedWithoutMouseMove) {
            reasons.push(`loading .sb2 stalled without mouse move (loadedAfterMouseMove=${loadedAfterMouseMove})`);
        }
        if (!titleSetInUi) {
            reasons.push(`project title not updated to "RetroAdventure" (docTitle=${JSON.stringify(docTitle)})`);
        }
        if (diag.pageErrors.length) reasons.push(`pageErrors=${diag.pageErrors.length}`);

        return result(
            id,
            2,
            name,
            pass,
            {
                acceptAttr,
                acceptsSb2,
                loadedWithoutMouseMove,
                loadedAfterMouseMove,
                docTitle,
                titleSetInUi,
                pageErrors: diag.pageErrors,
            },
            reasons.join('; ') || null
        );
    } finally {
        await ctx.close();
    }
}

// ============================================================================
// GROUP 3: Locale + Live prefers-color-scheme + ?size 4096 clamp + ?fullscreen/See Inside warpTimer + 0 FPS
// ============================================================================

async function checkG3LocaleReloadVmHtmlNoPollution({ editorUrl }, browser) {
    const id = 'g3_locale_ja_reload_vm_html_no_pollution';
    const name = 'Locale (?locale=ja, ?locale=ar RTL, reload vm.getLocale(), <html lang dir>, no tw:language pollution)';
    const details = {};

    // 1. ?locale=ja in clean en context: Japanese UI, vm.getLocale()==='ja', <html lang="ja" dir="ltr">, tw:language===null
    const ctxJa = await createContext(browser, { locale: 'en' });
    try {
        const page = await ctxJa.newPage();
        const diag = attachDiag(page);
        await page.goto(`${editorUrl}?locale=ja`, { waitUntil: 'domcontentloaded', timeout: 20000 });
        await waitForEditorReady(page);

        const strings = await getAllTelemetryStrings(page);
        const jaInfo = await page.evaluate(() => ({
            vmLocale: window.vm?.getLocale?.() ?? null,
            htmlLang: document.documentElement.getAttribute('lang'),
            htmlDir: document.documentElement.getAttribute('dir'),
            storedLang: localStorage.getItem('tw:language'),
        }));
        const renderedJa = strings.some(s => s.includes('設定') || s.includes('ファイル') || s.includes('編集'));
        details.queryJa = {
            ...jaInfo,
            renderedJa,
            pageErrors: diag.pageErrors,
            ok:
                renderedJa &&
                jaInfo.vmLocale === 'ja' &&
                jaInfo.htmlLang === 'ja' &&
                (jaInfo.htmlDir === 'ltr' || jaInfo.htmlDir === '') &&
                jaInfo.storedLang === null &&
                diag.pageErrors.length === 0,
        };
    } finally {
        await ctxJa.close();
    }

    // 2. ?locale=ar in clean en context: <html lang="ar" dir="rtl">, vm.getLocale()==='ar', tw:language===null
    const ctxAr = await createContext(browser, { locale: 'en' });
    try {
        const page = await ctxAr.newPage();
        await page.goto(`${editorUrl}?locale=ar`, { waitUntil: 'domcontentloaded', timeout: 20000 });
        await waitForEditorReady(page);
        const arInfo = await page.evaluate(() => ({
            vmLocale: window.vm?.getLocale?.() ?? null,
            htmlLang: document.documentElement.getAttribute('lang'),
            htmlDir: document.documentElement.getAttribute('dir'),
            storedLang: localStorage.getItem('tw:language'),
        }));
        details.queryArRtl = {
            ...arInfo,
            ok:
                arInfo.vmLocale === 'ar' &&
                arInfo.htmlLang === 'ar' &&
                arInfo.htmlDir === 'rtl' &&
                arInfo.storedLang === null,
        };
    } finally {
        await ctxAr.close();
    }

    // 3. Persisted tw:language='ja' across reload(): vm.getLocale()==='ja' and <html lang="ja">
    const ctxReload = await createContext(browser, {
        locale: 'en',
        localStorageInit: { 'tw:language': 'ja' },
    });
    try {
        const page = await ctxReload.newPage();
        await page.goto(editorUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
        await waitForEditorReady(page);
        await page.reload({ waitUntil: 'domcontentloaded', timeout: 20000 });
        await waitForEditorReady(page);
        const reloadStrings = await getAllTelemetryStrings(page);
        const reloadInfo = await page.evaluate(() => ({
            vmLocale: window.vm?.getLocale?.() ?? null,
            htmlLang: document.documentElement.getAttribute('lang'),
            htmlDir: document.documentElement.getAttribute('dir'),
            storedLang: localStorage.getItem('tw:language'),
        }));
        const renderedJaAfterReload = reloadStrings.some(
            s => s.includes('設定') || s.includes('ファイル') || s.includes('編集')
        );
        details.reloadPersistedJa = {
            ...reloadInfo,
            renderedJaAfterReload,
            ok:
                renderedJaAfterReload &&
                reloadInfo.vmLocale === 'ja' &&
                reloadInfo.htmlLang === 'ja' &&
                reloadInfo.storedLang === 'ja',
        };
    } finally {
        await ctxReload.close();
    }

    const pass = details.queryJa.ok && details.queryArRtl.ok && details.reloadPersistedJa.ok;
    const reasons = [];
    if (!details.queryJa.ok) reasons.push(`?locale=ja failed (${JSON.stringify(details.queryJa)})`);
    if (!details.queryArRtl.ok) reasons.push(`?locale=ar RTL failed (${JSON.stringify(details.queryArRtl)})`);
    if (!details.reloadPersistedJa.ok) reasons.push(`persisted ja reload failed (${JSON.stringify(details.reloadPersistedJa)})`);

    return result(id, 3, name, pass, details, reasons.join('; ') || null);
}

async function checkG3LivePrefersColorScheme({ editorUrl }, browser) {
    const id = 'g3_live_prefers_color_scheme';
    const name = 'Live prefers-color-scheme change updates theme without reload';
    const ctx = await createContext(browser, { colorScheme: 'light' });
    try {
        const page = await ctx.newPage();
        const diag = attachDiag(page);
        await page.goto(editorUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
        await waitForEditorReady(page);

        const initialPng = await capturePng(page, 'g3_scheme_light_init');
        // Sample body/workspace area (e.g. stage header bg x=880..1020, y=52..88 — light is ~232, dark is ~17)
        const sampleRect = { x: 880, y: 52, w: 140, h: 36 };
        const initLuma = scanRegion(initialPng, sampleRect, () => true).avgLuma;
        const initScheme = await page.evaluate(() => document.documentElement.style.colorScheme || '');

        // Live-switch OS prefers-color-scheme to dark WITHOUT reload
        await page.emulateMedia({ colorScheme: 'dark' });
        await waitForFrames(page, 12);
        await page.waitForTimeout(450);

        const darkPng = await capturePng(page, 'g3_scheme_dark_live');
        const darkLuma = scanRegion(darkPng, sampleRect, () => true).avgLuma;
        const darkScheme = await page.evaluate(() => document.documentElement.style.colorScheme || '');

        // Live-switch back to light WITHOUT reload
        await page.emulateMedia({ colorScheme: 'light' });
        await waitForFrames(page, 12);
        await page.waitForTimeout(450);

        const lightAgainPng = await capturePng(page, 'g3_scheme_light_again');
        const lightAgainLuma = scanRegion(lightAgainPng, sampleRect, () => true).avgLuma;
        const lightAgainScheme = await page.evaluate(() => document.documentElement.style.colorScheme || '');

        const switchedToDark = initLuma > 180 && darkLuma < 80 && darkScheme === 'dark';
        const switchedBackToLight = lightAgainLuma > 180 && lightAgainScheme === 'light';
        const pass = switchedToDark && switchedBackToLight && diag.pageErrors.length === 0;

        const reasons = [];
        if (!switchedToDark) {
            reasons.push(`live switch to dark failed (initLuma=${initLuma}/${initScheme} -> darkLuma=${darkLuma}/${darkScheme})`);
        }
        if (!switchedBackToLight) {
            reasons.push(`live switch back to light failed (lightAgainLuma=${lightAgainLuma}/${lightAgainScheme})`);
        }
        if (diag.pageErrors.length) reasons.push(`pageErrors=${diag.pageErrors.length}`);

        return result(
            id,
            3,
            name,
            pass,
            {
                initLuma,
                initScheme,
                darkLuma,
                darkScheme,
                lightAgainLuma,
                lightAgainScheme,
                switchedToDark,
                switchedBackToLight,
                pageErrors: diag.pageErrors,
            },
            reasons.join('; ') || null
        );
    } finally {
        await ctx.close();
    }
}

async function checkG3SizeClampFullscreenWarpTimerZeroFps({ baseUrl, editorUrl }, browser) {
    const id = 'g3_size_4096_fullscreen_warptimer_see_inside_zero_fps';
    const name = '?size=99999x99999 clamps to 4096, ?fullscreen warpTimer:false, See Inside warpTimer:true, 0 FPS';
    const details = {};

    // A: ?size=99999x99999 clamped to 4096x4096
    {
        const ctx = await createContext(browser);
        try {
            const page = await ctx.newPage();
            const diag = attachDiag(page);
            await page.goto(`${editorUrl}?size=99999x99999`, { waitUntil: 'domcontentloaded', timeout: 20000 });
            await waitForEditorReady(page);
            const size = await page.evaluate(() => ({
                stageWidth: window.vm.runtime.stageWidth,
                stageHeight: window.vm.runtime.stageHeight,
            }));
            details.sizeClamp = {
                ...size,
                pageErrors: diag.pageErrors,
                ok: size.stageWidth === 4096 && size.stageHeight === 4096 && diag.pageErrors.length === 0,
            };
        } finally {
            await ctx.close();
        }
    }

    // B: ?fullscreen starts with warpTimer: false
    {
        const ctx = await createContext(browser);
        try {
            const page = await ctx.newPage();
            const diag = attachDiag(page);
            await page.goto(`${baseUrl}?fullscreen`, { waitUntil: 'domcontentloaded', timeout: 20000 });
            await waitForEditorReady(page);
            const fsInfo = await page.evaluate(() => ({
                warpTimer: window.vm.runtime.compilerOptions?.warpTimer ?? null,
                inEditor: window.vm.runtime.inEditor ?? null,
            }));
            details.fullscreenWarpTimer = {
                ...fsInfo,
                pageErrors: diag.pageErrors,
                ok: fsInfo.warpTimer === false && diag.pageErrors.length === 0,
            };
        } finally {
            await ctx.close();
        }
    }

    // C: ?player starts with warpTimer: false -> click "See inside" -> warpTimer becomes true
    {
        const ctx = await createContext(browser);
        try {
            const page = await ctx.newPage();
            const diag = attachDiag(page);
            await page.goto(`${baseUrl}?player`, { waitUntil: 'domcontentloaded', timeout: 20000 });
            await waitForEditorReady(page);

            const beforeStageBox = await page.locator('#stage').boundingBox();
            const beforeSeeInside = await page.evaluate(() => ({
                warpTimer: window.vm.runtime.compilerOptions?.warpTimer ?? null,
            }));

            // In player mode at 1280x720, #stage is centered (x ~ 400); clicking "See inside" (x ~ 540, y = 24)
            // switches to editor mode where #stage moves to the right column (x >= 700).
            let enteredEditor = false;
            let afterStageBox = beforeStageBox;
            for (const tryX of [540, 500, 580, 460, 620]) {
                await page.mouse.click(tryX, 24);
                await waitForFrames(page, 10);
                await page.waitForTimeout(250);
                afterStageBox = await page.locator('#stage').boundingBox();
                if (afterStageBox && beforeStageBox && afterStageBox.x >= 700 && afterStageBox.x - beforeStageBox.x > 150) {
                    enteredEditor = true;
                    break;
                }
            }
            const afterSeeInside = await page.evaluate(() => ({
                warpTimer: window.vm.runtime.compilerOptions?.warpTimer ?? null,
            }));

            details.seeInsideWarpTimer = {
                beforeStageBox,
                afterStageBox,
                beforeSeeInside,
                afterSeeInside,
                enteredEditor,
                pageErrors: diag.pageErrors,
                ok:
                    beforeSeeInside.warpTimer === false &&
                    enteredEditor &&
                    afterSeeInside.warpTimer === true &&
                    diag.pageErrors.length === 0,
            };
        } finally {
            await ctx.close();
        }
    }

    // D: 0 FPS via ?fps=0 AND via runtime setFramerate([0])
    {
        const ctx = await createContext(browser);
        try {
            const page = await ctx.newPage();
            const diag = attachDiag(page);
            await page.goto(`${editorUrl}?fps=0`, { waitUntil: 'domcontentloaded', timeout: 20000 });
            await waitForEditorReady(page);
            const urlZeroFps = await page.evaluate(() => window.vm?.runtime?.frameLoop?.framerate ?? null);

            // Switch to 30, then test raw setFramerate([0]) through rustwarpHost
            const rawZeroResult = await page.evaluate(async () => {
                window.vm.setFramerate(30);
                let errorEmitted = null;
                const origErr = console.error;
                console.error = (...args) => {
                    const txt = args.map(String).join(' ');
                    if (txt.includes('setFramerate') || txt.includes('positive framerate')) {
                        errorEmitted = txt;
                    }
                    return origErr.apply(console, args);
                };
                try {
                    await window.rustwarpHost.send(JSON.stringify({
                        type: 'raw',
                        method: 'setFramerate',
                        args_json: '[0]',
                    }));
                } finally {
                    console.error = origErr;
                }
                return {
                    framerateAfterRawZero: window.vm?.runtime?.frameLoop?.framerate ?? null,
                    errorEmitted,
                };
            });

            details.zeroFps = {
                urlZeroFps,
                ...rawZeroResult,
                pageErrors: diag.pageErrors,
                ok:
                    urlZeroFps === 0 &&
                    rawZeroResult.framerateAfterRawZero === 0 &&
                    rawZeroResult.errorEmitted === null &&
                    diag.pageErrors.length === 0,
            };
        } finally {
            await ctx.close();
        }
    }

    const pass =
        details.sizeClamp.ok &&
        details.fullscreenWarpTimer.ok &&
        details.seeInsideWarpTimer.ok &&
        details.zeroFps.ok;

    const reasons = [];
    if (!details.sizeClamp.ok) reasons.push(`?size=99999x99999 not clamped to 4096 (${details.sizeClamp.stageWidth}x${details.sizeClamp.stageHeight})`);
    if (!details.fullscreenWarpTimer.ok) reasons.push(`?fullscreen warpTimer expected false, got ${details.fullscreenWarpTimer.warpTimer}`);
    if (!details.seeInsideWarpTimer.ok) reasons.push(`See Inside warpTimer transition failed (${JSON.stringify(details.seeInsideWarpTimer)})`);
    if (!details.zeroFps.ok) reasons.push(`0 FPS check failed (${JSON.stringify(details.zeroFps)})`);

    return result(id, 3, name, pass, details, reasons.join('; ') || null);
}

// ============================================================================
// GROUP 4: Embed fullscreenchange + allowfullscreen=false + 482x412 modal clamp
//          + Restore Points ?player/?embed guard & Dropdown Escape + videoReady/NotAllowedError
// ============================================================================

async function checkG4EmbedFullscreenAndAllowFullscreen({ baseUrl, editorUrl }, browser) {
    const id = 'g4_embed_fullscreenchange_and_allowfullscreen_false';
    const name = 'Embed fullscreenchange resync & allowfullscreen=false hides fullscreen button';
    const details = {};

    // A: ?embed fullscreenchange external exit resync
    {
        const ctx = await createContext(browser, {
            viewport: { width: 482, height: 412 },
            mockFullscreen: true,
        });
        try {
            const page = await ctx.newPage();
            const diag = attachDiag(page);
            await page.goto(`${baseUrl}?embed`, { waitUntil: 'domcontentloaded', timeout: 20000 });
            await waitForEditorReady(page);

            // Click embed fullscreen button (top-right of menu_rect at 482x412: x=447..481, y=5..39 -> 464, 22)
            await page.mouse.click(464, 22);
            await waitForFrames(page, 10);
            await page.waitForTimeout(250);

            const afterEnter = await page.evaluate(() => ({
                requests: window.__rwB9.fullscreenRequests,
                exits: window.__rwB9.fullscreenExits,
                isFsEl: Boolean(document.fullscreenElement),
            }));
            const fsPng = await capturePng(page, 'g4_embed_fs_entered');

            // Simulate external browser exit (e.g. OS Escape) via fullscreenchange WITHOUT sending Escape to canvas
            await page.evaluate(() => window.__rwSimulateExternalFullscreenExit());
            await waitForFrames(page, 10);
            await page.waitForTimeout(250);
            const afterExternalExitPng = await capturePng(page, 'g4_embed_fs_after_external_exit');

            // Now click fullscreen button AGAIN:
            // If RustWarp resynced state.fullscreen=false on fullscreenchange, clicking it MUST call requestFullscreen() (requests becomes 2)!
            // If state.fullscreen stayed stuck true, clicking it sets state.fullscreen=false and does NOT call requestFullscreen() (requests stays 1)!
            await page.mouse.click(464, 22);
            await waitForFrames(page, 10);
            await page.waitForTimeout(250);

            const afterReclick = await page.evaluate(() => ({
                requests: window.__rwB9.fullscreenRequests,
                exits: window.__rwB9.fullscreenExits,
                isFsEl: Boolean(document.fullscreenElement),
            }));

            // Also verify header background changed on external exit (embed fullscreen paints opaque header bg, non-fs is transparent)
            const headerBgDiff = diffRegion(fsPng, afterExternalExitPng, { x: 120, y: 8, w: 200, h: 28 });

            const resyncedOnFullscreenChange =
                afterEnter.requests === 1 &&
                afterReclick.requests === 2 &&
                afterReclick.isFsEl === true;

            details.fullscreenchangeResync = {
                afterEnter,
                afterReclick,
                headerBgDiffPx: headerBgDiff.changed,
                resyncedOnFullscreenChange,
                pageErrors: diag.pageErrors,
                ok: resyncedOnFullscreenChange && diag.pageErrors.length === 0,
            };
        } finally {
            await ctx.close();
        }
    }

    // B: Real <iframe> without allowfullscreen -> document.fullscreenEnabled === false -> fullscreen button hidden
    {
        const ctx = await createContext(browser, { viewport: { width: 520, height: 460 } });
        try {
            const page = await ctx.newPage();
            const diag = attachDiag(page);

            // Serve same-origin host pages for both allow and deny iframes via page.route
            await page.route(`${baseUrl}__b9_iframe_allow.html`, route =>
                route.fulfill({
                    status: 200,
                    contentType: 'text/html; charset=utf-8',
                    body: `<!doctype html><html><body style="margin:0;background:#e8f0fe"><iframe id="f-embed" src="${baseUrl}?embed" width="482" height="412" frameborder="0" allowfullscreen style="display:block"></iframe></body></html>`,
                })
            );
            await page.route(`${baseUrl}__b9_iframe_deny.html`, route =>
                route.fulfill({
                    status: 200,
                    contentType: 'text/html; charset=utf-8',
                    body: `<!doctype html><html><body style="margin:0;background:#e8f0fe"><iframe id="f-embed" src="${baseUrl}?embed" width="482" height="412" frameborder="0" allow="fullscreen 'none'" style="display:block"></iframe></body></html>`,
                })
            );

            async function loadIframeCase(url, shotName) {
                await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 20000 });
                let child = null;
                const deadline = Date.now() + 20000;
                while (Date.now() < deadline) {
                    child = page.frames().find(f => f !== page.mainFrame());
                    if (child) break;
                    await page.waitForTimeout(50);
                }
                if (!child) throw new Error(`iframe did not attach for ${url}`);
                await child.waitForFunction(() => {
                    const c = document.getElementById('rustwarp-canvas');
                    return Boolean(window.vm?.runtime?.targets?.length >= 2 && c && c.width > 0 && c.height > 0);
                }, null, { timeout: 25000 });
                await waitForFrames(child, 6);
                await page.waitForTimeout(350);
                const fsEnabled = await child.evaluate(() => Boolean(document.fullscreenEnabled));
                const buf = await page.locator('#f-embed').screenshot({ type: 'png' });
                if (cli.screenshots) {
                    await mkdir(cli.screenshots, { recursive: true });
                    await writeFile(join(cli.screenshots, `${shotName}.png`), buf);
                }
                return { fsEnabled, png: PNG.sync.read(buf) };
            }

            const allowRes = await loadIframeCase(`${baseUrl}__b9_iframe_allow.html`, 'g4_iframe_allowfullscreen_true');
            const denyRes = await loadIframeCase(`${baseUrl}__b9_iframe_deny.html`, 'g4_iframe_allowfullscreen_false');

            // Fullscreen button rect inside 482x412 embed is x=447..481, y=5..39.
            // Count pixels differing from host page background #e8f0fe (232, 240, 254).
            const isButtonPixel = (r, g, b) =>
                Math.abs(r - 232) + Math.abs(g - 240) + Math.abs(b - 254) > 25;
            const allowBtnPixels = scanRegion(allowRes.png, { x: 447, y: 5, w: 34, h: 34 }, isButtonPixel).matches;
            const denyBtnPixels = scanRegion(denyRes.png, { x: 447, y: 5, w: 34, h: 34 }, isButtonPixel).matches;

            details.allowFullscreenFalse = {
                allowEnabled: allowRes.fsEnabled,
                denyEnabled: denyRes.fsEnabled,
                allowBtnPixels,
                denyBtnPixels,
                pageErrors: diag.pageErrors,
                ok:
                    allowRes.fsEnabled === true &&
                    denyRes.fsEnabled === false &&
                    allowBtnPixels >= 400 &&
                    denyBtnPixels < 30 &&
                    diag.pageErrors.length === 0,
            };
        } finally {
            await ctx.close();
        }
    }

    const pass = details.fullscreenchangeResync.ok && details.allowFullscreenFalse.ok;
    const reasons = [];
    if (!details.fullscreenchangeResync.ok) {
        reasons.push(`embed fullscreenchange resync failed (${JSON.stringify(details.fullscreenchangeResync)})`);
    }
    if (!details.allowFullscreenFalse.ok) {
        reasons.push(
            `allowfullscreen=false still drew fullscreen button (denyEnabled=${details.allowFullscreenFalse.denyEnabled}, allowPx=${details.allowFullscreenFalse.allowBtnPixels}, denyPx=${details.allowFullscreenFalse.denyBtnPixels})`
        );
    }
    return result(id, 4, name, pass, details, reasons.join('; ') || null);
}

async function checkG4Embed482x412ModalWidthClamp({ baseUrl, editorUrl }, browser) {
    const id = 'g4_embed_482x412_modal_width_clamp';
    const name = '482x412 embed Advanced Settings modal clamps width inside viewport with clickable close button';
    const ctx = await createContext(browser, { viewport: { width: 482, height: 412 } });
    try {
        const page = await ctx.newPage();
        const diag = attachDiag(page);
        await page.goto(`${baseUrl}?embed&settings-button`, { waitUntil: 'domcontentloaded', timeout: 20000 });
        await waitForEditorReady(page);

        const beforePng = await capturePng(page, 'g4_modal482_before');
        await clearTelemetry(page);

        // Settings button in 482x412 embed header:
        // If fullscreen button is present: x=410..444, y=5..39 -> center (427, 22).
        // Click (427, 22) to open Advanced Settings modal.
        await page.mouse.click(427, 22);
        await waitForFrames(page, 10);
        await page.waitForTimeout(300);

        const modalPng = await capturePng(page, 'g4_modal482_open');
        const strings = await getAllTelemetryStrings(page);
        const modalOpened = strings.some(s => s.includes('Advanced Settings'));

        // Find exact top of the white modal body by locating the first row (y=40..250) where >=80%
        // of x=80..400 is pure white (avoids matching white title text inside the red header!).
        let bodyTop = 154;
        for (let y = 40; y < 250; y++) {
            const rowWhite = scanRegion(
                modalPng,
                { x: 80, y, w: 320, h: 1 },
                (r, g, b) => r > 240 && g > 240 && b > 240
            );
            if (rowWhite.ratio >= 0.8) {
                bodyTop = y;
                break;
            }
        }
        // Scan the white modal body horizontal span just below bodyTop (y=bodyTop+4, h=12)
        const bodyRowScan = scanRegion(
            modalPng,
            { x: 0, y: bodyTop + 4, w: 482, h: 12 },
            (r, g, b) => r > 240 && g > 240 && b > 240
        );
        const headerY = Math.max(0, bodyTop - 50);
        const headerCenterY = headerY + 25;

        // Check whether modal fits inside 482px width:
        // If unclamped (758px wide centered on 482px), bodyRowScan spans x=0..481 AND
        // the right-side × close button (at header.right() - 30 = 590) is completely offscreen ->
        // NO white × pixels near right edge of the header AND clicking (bodyRight - 30, headerCenterY) hits empty header!
        // If clamped (<= 482px), the × close button is visible inside x < 482 (at bodyRight - 30) and clicking it closes the modal!
        const bodyLeft = bodyRowScan.bbox?.x ?? 0;
        const bodyRight = bodyRowScan.bbox ? bodyRowScan.bbox.x + bodyRowScan.bbox.w : 482;
        const closeBtnZone = {
            x: Math.max(0, bodyRight - 46),
            y: Math.max(0, headerCenterY - 16),
            w: 42,
            h: 32,
        };
        const closeWhitePx = scanRegion(
            modalPng,
            closeBtnZone,
            (r, g, b) => r > 235 && g > 235 && b > 235
        ).matches;

        // Actually click the close × button position inside the header (bodyRight - 30, headerCenterY)
        const closeClickX = Math.min(476, Math.max(20, bodyRight - 30));
        await clearTelemetry(page);
        await page.mouse.click(closeClickX, headerCenterY);
        await waitForFrames(page, 10);
        await page.waitForTimeout(300);
        const afterClosePng = await capturePng(page, 'g4_modal482_after_close_click');
        const diffBackToBefore = diffRegion(beforePng, afterClosePng, { x: 10, y: 60, w: 460, h: 340 });
        const closedByCloseButton = diffBackToBefore.ratio < 0.05;

        const pass =
            modalOpened &&
            closeWhitePx >= 12 &&
            closedByCloseButton &&
            diag.pageErrors.length === 0;

        const reasons = [];
        if (!modalOpened) reasons.push('Advanced Settings modal did not open in 482x412 embed');
        if (closeWhitePx < 12) {
            reasons.push(`modal close × button not visible inside 482px header (bodyX=${bodyLeft}..${bodyRight}, closeWhitePx=${closeWhitePx})`);
        }
        if (!closedByCloseButton) {
            reasons.push(`clicking close × at (${closeClickX}, ${headerCenterY}) did not close modal (diffRatio=${diffBackToBefore.ratio.toFixed(3)})`);
        }
        if (diag.pageErrors.length) reasons.push(`pageErrors=${diag.pageErrors.length}`);

        return result(
            id,
            4,
            name,
            pass,
            {
                modalOpened,
                bodyTop,
                bodySpanX: [bodyLeft, bodyRight],
                headerY,
                headerCenterY,
                closeClickX,
                closeWhitePx,
                closedByCloseButton,
                diffBackRatio: Number(diffBackToBefore.ratio.toFixed(4)),
                pageErrors: diag.pageErrors,
            },
            reasons.join('; ') || null
        );
    } finally {
        await ctx.close();
    }
}

async function checkG4RestorePointsGuardAndDropdownEscape({ baseUrl, editorUrl }, browser) {
    const id = 'g4_restore_points_player_embed_guard_and_dropdown_escape';
    const name = 'Restore Points disabled in ?player/?embed & interval dropdown Escape closes dropdown first';
    const details = {};

    // A: ?player does NOT schedule automatic restore points even when interval is short & project mutates
    for (const [label, query] of [['player', '?player'], ['embed', '?embed']]) {
        const ctx = await createContext(browser, {
            localStorageInit: { 'tw:restore-point-interval': '100' },
        });
        try {
            const page = await ctx.newPage();
            const diag = attachDiag(page);
            await page.goto(`${baseUrl}${query}`, { waitUntil: 'domcontentloaded', timeout: 20000 });
            await waitForEditorReady(page);

            await page.evaluate(() => {
                window.vm.runtime.emitProjectChanged();
            });
            await page.waitForTimeout(700);
            const idb = await countRestorePointsInIdb(page);
            details[`guard_${label}`] = {
                ...idb,
                pageErrors: diag.pageErrors,
                ok: idb.count === 0 && diag.pageErrors.length === 0,
            };
        } finally {
            await ctx.close();
        }
    }

    // B: Restore Points modal interval dropdown: Escape closes ONLY dropdown, modal stays open; 2nd Escape closes modal
    {
        const ctx = await createContext(browser);
        try {
            const page = await ctx.newPage();
            const diag = attachDiag(page);
            await page.goto(editorUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
            await waitForEditorReady(page);

            // Open File menu (140, 24) -> click its last row, "Restore points".
            // The File menu has six rows when window.showSaveFilePicker exists (New, Load from
            // your computer, Save as..., Save to separate file..., Package project, Restore points,
            // matching TurboWarp's menu-bar.jsx) and five without it, so locate the last row from
            // the menu's red background instead of assuming a fixed y.
            await clearTelemetry(page);
            await page.mouse.click(140, 24);
            await waitForFrames(page, 6);
            await page.waitForTimeout(150);
            const fileMenuPng = await capturePng(page, 'g4_rp_file_menu');
            let fileMenuBottom = 0;
            for (let y = 50; y < 320; y++) {
                const [r, g, b] = getPixel(fileMenuPng, 140, y);
                if (r > 180 && g < 130 && b < 130) fileMenuBottom = y;
            }
            const restoreRowY = Math.max(56, fileMenuBottom - 18);

            let rpModalOpened = false;
            for (const tryY of [restoreRowY, restoreRowY - 6, restoreRowY + 6]) {
                await page.mouse.click(140, tryY);
                await waitForFrames(page, 8);
                await page.waitForTimeout(200);
                const strs = await getAllTelemetryStrings(page);
                if (strs.some(s => s.includes('Restore Points'))) {
                    rpModalOpened = true;
                    break;
                }
                // Re-open File menu if it closed without hitting Restore Points
                await page.mouse.click(140, 24);
                await waitForFrames(page, 4);
            }

            let dropdownOpened = false;
            let dropdownClosedAfterEsc1 = false;
            let modalStillOpenAfterEsc1 = false;
            let modalClosedAfterEsc2 = false;
            let selectClickCoords = null;

            if (rpModalOpened) {
                const modalClosedDropdownPng = await capturePng(page, 'g4_rp_modal_open');

                // Find & click the interval select box ("every 5 minutes") inside Restore Points modal
                // Modal body left = 340, content left = 376, prefix ~ 195px -> select x ~ 570..690, y ~ 200..265
                for (const tryY of [215, 232, 248, 262, 198]) {
                    for (const tryX of [625, 650, 595]) {
                        await clearTelemetry(page);
                        await page.mouse.click(tryX, tryY);
                        await waitForFrames(page, 6);
                        await page.waitForTimeout(120);
                        const strs = await getAllTelemetryStrings(page);
                        if (strs.some(s => s.includes('every 10 minutes')) && strs.some(s => s.includes('never'))) {
                            dropdownOpened = true;
                            selectClickCoords = { x: tryX, y: tryY };
                            break;
                        }
                    }
                    if (dropdownOpened) break;
                }

                if (dropdownOpened) {
                    const dropdownOpenPng = await capturePng(page, 'g4_rp_dropdown_open');
                    // Popup sits below selectClickCoords.y (height ~ 6*28 + 4 = 172px)
                    const popupRegion = {
                        x: selectClickCoords.x - 90,
                        y: selectClickCoords.y + 18,
                        w: 220,
                        h: 170,
                    };
                    const openDiffPx = diffRegion(modalClosedDropdownPng, dropdownOpenPng, popupRegion).changed;

                    // Press Escape ONCE: should close dropdown, keep modal open
                    await clearTelemetry(page);
                    await page.keyboard.press('Escape');
                    await waitForFrames(page, 8);
                    await page.waitForTimeout(180);
                    // Small hover inside modal to ensure fresh text telemetry capture
                    await page.mouse.move(460, 150);
                    await waitForFrames(page, 6);
                    await page.waitForTimeout(120);

                    const afterEsc1Png = await capturePng(page, 'g4_rp_after_esc1');
                    const esc1PopupDiff = diffRegion(modalClosedDropdownPng, afterEsc1Png, popupRegion).changed;
                    const esc1Backdrop = scanRegion(
                        afterEsc1Png,
                        { x: 20, y: 120, w: 120, h: 120 },
                        (r, g, b) => r > 210 && g < 130 && b < 130
                    ).matches;
                    const esc1ModalWhitePx = scanRegion(
                        afterEsc1Png,
                        { x: 360, y: 120, w: 560, h: 160 },
                        (r, g, b) => r > 240 && g > 240 && b > 240
                    ).matches;

                    // Pixel diff against modalClosedDropdownPng in the popup region is immune to text glyph caching!
                    dropdownClosedAfterEsc1 = esc1PopupDiff < Math.max(250, openDiffPx * 0.15);
                    modalStillOpenAfterEsc1 = esc1Backdrop >= 2000 && esc1ModalWhitePx >= 20000;

                    // Press Escape a SECOND time: should close Restore Points modal
                    await page.keyboard.press('Escape');
                    await waitForFrames(page, 8);
                    await page.waitForTimeout(200);
                    const afterEsc2Png = await capturePng(page, 'g4_rp_after_esc2');
                    const esc2Backdrop = scanRegion(
                        afterEsc2Png,
                        { x: 20, y: 120, w: 120, h: 120 },
                        (r, g, b) => r > 210 && g < 130 && b < 130
                    ).matches;
                    modalClosedAfterEsc2 = esc2Backdrop < 500;

                    details.dropdownEscape = {
                        rpModalOpened,
                        dropdownOpened,
                        selectClickCoords,
                        openDiffPx,
                        esc1PopupDiff,
                        esc1Backdrop,
                        esc1ModalWhitePx,
                        dropdownClosedAfterEsc1,
                        modalStillOpenAfterEsc1,
                        modalClosedAfterEsc2,
                        pageErrors: diag.pageErrors,
                        ok:
                            rpModalOpened &&
                            dropdownOpened &&
                            dropdownClosedAfterEsc1 &&
                            modalStillOpenAfterEsc1 &&
                            modalClosedAfterEsc2 &&
                            diag.pageErrors.length === 0,
                    };
                } else {
                    details.dropdownEscape = {
                        rpModalOpened,
                        dropdownOpened: false,
                        pageErrors: diag.pageErrors,
                        ok: false,
                    };
                }
            } else {
                details.dropdownEscape = {
                    rpModalOpened: false,
                    pageErrors: diag.pageErrors,
                    ok: false,
                };
            }
        } finally {
            await ctx.close();
        }
    }

    const pass = details.guard_player.ok && details.guard_embed.ok && details.dropdownEscape.ok;
    const reasons = [];
    if (!details.guard_player.ok) reasons.push(`?player created automatic restore points (count=${details.guard_player.count})`);
    if (!details.guard_embed.ok) reasons.push(`?embed created automatic restore points (count=${details.guard_embed.count})`);
    if (!details.dropdownEscape.ok) {
        reasons.push(`Restore Points dropdown Escape failed (${JSON.stringify({
            opened: details.dropdownEscape.dropdownOpened,
            closedAfterEsc1: details.dropdownEscape.dropdownClosedAfterEsc1,
            modalOpenAfterEsc1: details.dropdownEscape.modalStillOpenAfterEsc1,
            modalClosedAfterEsc2: details.dropdownEscape.modalClosedAfterEsc2,
        })})`);
    }
    return result(id, 4, name, pass, details, reasons.join('; ') || null);
}

async function checkG4VideoProviderReadyAndNotAllowed({ editorUrl }, browser) {
    const id = 'g4_video_provider_videoReady_and_NotAllowedError';
    const name = 'VideoProvider exposes videoReady & NotAllowedError produces 0 unhandled rejections';
    const ctx = await createContext(browser);
    try {
        const page = await ctx.newPage();
        const diag = attachDiag(page);
        await page.goto(editorUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
        await waitForEditorReady(page);

        const videoRes = await page.evaluate(async () => {
            const videoIo = window.vm?.runtime?.ioDevices?.video;
            const vp = videoIo?.provider;
            if (!videoIo || !vp) return { hasProvider: false };

            const hasVideoReadyProp = 'videoReady' in vp;
            const initialVideoReady = vp.videoReady;
            const ioVideoReadyBefore = videoIo.videoReady;

            // Mock getUserMedia to reject with NotAllowedError
            const origMediaDevices = navigator.mediaDevices;
            try {
                Object.defineProperty(navigator, 'mediaDevices', {
                    configurable: true,
                    value: {
                        getUserMedia: () =>
                            Promise.reject(new DOMException('Permission denied by user', 'NotAllowedError')),
                    },
                });
            } catch {
                // fallback if mediaDevices already mutable
                navigator.mediaDevices.getUserMedia = () =>
                    Promise.reject(new DOMException('Permission denied by user', 'NotAllowedError'));
            }

            // Call videoIo.enableVideo() WITHOUT .catch() — exactly how scratch-vm videoSensing calls it!
            let syncThrew = null;
            try {
                videoIo.enableVideo();
            } catch (e) {
                syncThrew = String(e);
            }

            // Wait for microtasks & rejection events to flush
            await new Promise(r => setTimeout(r, 300));

            let frameAfterDeny = 'threw';
            try {
                frameAfterDeny = vp.getFrame();
            } catch (e) {
                frameAfterDeny = `threw: ${e}`;
            }

            const videoReadyAfterDeny = vp.videoReady;
            const unhandledRejections = window.__rwB9?.unhandledRejections?.slice() ?? [];

            // Restore
            try {
                Object.defineProperty(navigator, 'mediaDevices', {
                    configurable: true,
                    value: origMediaDevices,
                });
            } catch {
                // ignore
            }

            return {
                hasProvider: true,
                hasVideoReadyProp,
                initialVideoReady,
                ioVideoReadyBefore,
                syncThrew,
                frameAfterDeny,
                videoReadyAfterDeny,
                unhandledRejections,
            };
        });

        const pass =
            videoRes.hasProvider &&
            videoRes.hasVideoReadyProp &&
            videoRes.initialVideoReady === false &&
            videoRes.videoReadyAfterDeny === false &&
            videoRes.frameAfterDeny === null &&
            videoRes.syncThrew === null &&
            videoRes.unhandledRejections.length === 0 &&
            diag.pageErrors.length === 0;

        const reasons = [];
        if (!videoRes.hasVideoReadyProp) reasons.push('VideoProvider missing videoReady property');
        if (videoRes.initialVideoReady !== false) reasons.push(`initial videoReady expected false, got ${videoRes.initialVideoReady}`);
        if (videoRes.unhandledRejections?.length) {
            reasons.push(`unhandled promise rejections on NotAllowedError (${videoRes.unhandledRejections.length}): ${videoRes.unhandledRejections[0]}`);
        }
        if (diag.pageErrors.length) reasons.push(`pageErrors=${diag.pageErrors.length}`);

        return result(
            id,
            4,
            name,
            pass,
            {
                ...videoRes,
                pageErrors: diag.pageErrors,
            },
            reasons.join('; ') || null
        );
    } finally {
        await ctx.close();
    }
}

// ============================================================================
// Runner
// ============================================================================

const ALL_CHECKS = [
    checkG1ExtensionSecurityPrompt,
    checkG1CorruptSb3InvalidProjectModal,
    checkG1ZeroCostumeSb3FixRecovery,
    checkG2CompileErrorDropdown,
    checkG2DirtyBeforeunloadSaveStatusDocTitle,
    checkG2FileLoadSb2NoMouseMove,
    checkG3LocaleReloadVmHtmlNoPollution,
    checkG3LivePrefersColorScheme,
    checkG3SizeClampFullscreenWarpTimerZeroFps,
    checkG4EmbedFullscreenAndAllowFullscreen,
    checkG4Embed482x412ModalWidthClamp,
    checkG4RestorePointsGuardAndDropdownEscape,
    checkG4VideoProviderReadyAndNotAllowed,
];

async function main() {
    const startedAt = new Date().toISOString();
    const t0 = Date.now();
    const checks = [];

    await withStaticSite(cli.build, async baseUrl => {
        // `web/index.html` (`/`) is the player-only homepage since PR #102
        // (`web/routing.js`). Editor checks load `editor.html`; `?player`, `?embed`,
        // `?fullscreen` and the iframe embed fixtures keep the site root.
        const site = { baseUrl, editorUrl: new URL('editor.html', baseUrl).href };
        const browser = await launchChromium();
        try {
            for (const fn of ALL_CHECKS) {
                if (cli.filter && !fn.name.toLowerCase().includes(cli.filter.toLowerCase())) {
                    continue;
                }
                const ct0 = Date.now();
                try {
                    const res = await fn(site, browser);
                    res.durationMs = Date.now() - ct0;
                    checks.push(res);
                } catch (err) {
                    checks.push(
                        result(
                            fn.name,
                            0,
                            fn.name,
                            false,
                            { stack: String(err?.stack || err) },
                            `SCRIPT_CRASH: ${err?.message || err}`
                        )
                    );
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
        suite: 'batch9-extras',
        build: cli.build,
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
    if (cli.out) {
        await mkdir(dirname(cli.out), { recursive: true });
        await writeFile(cli.out, `${json}\n`, 'utf8');
    }
    console.log(json);
    process.exitCode = failed === 0 ? 0 : 1;
}

main().catch(err => {
    console.error(JSON.stringify({ fatal: String(err?.stack || err) }, null, 2));
    process.exit(2);
});
