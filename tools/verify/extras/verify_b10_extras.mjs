#!/usr/bin/env node
// Batch 10 Deep Verification Harness for RustWarp (independent complement to verify_batches.mjs --suite=batch10)
// Usage:
//   node verify_b10_extras.mjs [--build /path/to/web/dist] [--out /path/to/report.json] [--only 1,2,3,4,5] [--shots]

import {createHash} from 'node:crypto';
import {mkdir, writeFile} from 'node:fs/promises';
import {dirname, join, resolve} from 'node:path';
import {withStaticSite} from '../../pixeldiff/static-site.mjs';
import {
    capturePngSafe,
    DEFAULT_BUILD_DIR as DEFAULT_BUILD,
    DEFAULT_OUT_DIR,
    PNG,
    chromium,
    getChromiumLaunchOptions,
    scanSmallSpriteInfoRow,
} from '../helpers.mjs';

const DEFAULT_OUT = join(DEFAULT_OUT_DIR, 'b10-extras/report.json');

function parseArgs(argv) {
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
        else if (a === '--only' && argv[i + 1]) opts.only = new Set(argv[++i].split(',').map(s => s.trim()));
        else if (a.startsWith('--only=')) opts.only = new Set(a.slice('--only='.length).split(',').map(s => s.trim()));
        else if (a === '--no-shots') opts.shots = false;
        else if (a === '--shots') opts.shots = true;
    }
    return opts;
}

const OPTS = parseArgs(process.argv.slice(2));
const SHOTS_DIR = join(dirname(OPTS.out), 'shots');

// ---------------------------------------------------------------------------
// Utility helpers (ZIP/SB3, WAV, PNG pixel math, Playwright lifecycle)
// ---------------------------------------------------------------------------

const crcTable = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[n] = c >>> 0;
}
function crc32(buf) {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
}
function md5Hex(buf) {
    return createHash('md5').update(buf).digest('hex');
}
function buildZipBuffer(files) {
    const localParts = [];
    const centralParts = [];
    let offset = 0;
    for (const file of files) {
        const nameBuf = Buffer.from(file.name, 'utf8');
        const dataBuf = Buffer.isBuffer(file.data) ? file.data : Buffer.from(file.data);
        const crc = crc32(dataBuf);
        const lh = Buffer.alloc(30);
        lh.writeUInt32LE(0x04034b50, 0);
        lh.writeUInt16LE(20, 4);
        lh.writeUInt16LE(0, 6);
        lh.writeUInt16LE(0, 8);
        lh.writeUInt32LE(crc, 14);
        lh.writeUInt32LE(dataBuf.length, 18);
        lh.writeUInt32LE(dataBuf.length, 22);
        lh.writeUInt16LE(nameBuf.length, 26);
        localParts.push(lh, nameBuf, dataBuf);

        const ch = Buffer.alloc(46);
        ch.writeUInt32LE(0x02014b50, 0);
        ch.writeUInt16LE(20, 4);
        ch.writeUInt16LE(20, 6);
        ch.writeUInt16LE(0, 8);
        ch.writeUInt32LE(crc, 16);
        ch.writeUInt32LE(dataBuf.length, 20);
        ch.writeUInt32LE(dataBuf.length, 24);
        ch.writeUInt16LE(nameBuf.length, 28);
        ch.writeUInt32LE(offset, 42);
        centralParts.push(ch, nameBuf);

        offset += lh.length + nameBuf.length + dataBuf.length;
    }
    const centralDir = Buffer.concat(centralParts);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(files.length, 8);
    eocd.writeUInt16LE(files.length, 10);
    eocd.writeUInt32LE(centralDir.length, 12);
    eocd.writeUInt32LE(offset, 16);
    return Buffer.concat([...localParts, centralDir, eocd]);
}

function makeWavBuffer(durationSec = 0.35, sampleRate = 22050, freq = 440) {
    const numSamples = Math.floor(durationSec * sampleRate);
    const dataSize = numSamples * 2;
    const buf = Buffer.alloc(44 + dataSize);
    buf.write('RIFF', 0);
    buf.writeUInt32LE(36 + dataSize, 4);
    buf.write('WAVE', 8);
    buf.write('fmt ', 12);
    buf.writeUInt32LE(16, 16);
    buf.writeUInt16LE(1, 20);
    buf.writeUInt16LE(1, 22);
    buf.writeUInt32LE(sampleRate, 24);
    buf.writeUInt32LE(sampleRate * 2, 28);
    buf.writeUInt16LE(2, 32);
    buf.writeUInt16LE(16, 34);
    buf.write('data', 36);
    buf.writeUInt32LE(dataSize, 40);
    for (let i = 0; i < numSamples; i++) {
        const s = Math.sin((2 * Math.PI * freq * i) / sampleRate) * 0.25;
        buf.writeInt16LE(Math.round(s * 32767), 44 + i * 2);
    }
    return buf;
}

function build100SpritesSb3Buffer() {
    const files = [];
    const targets = [];
    const stageSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="480" height="360" viewBox="0 0 480 360"><rect width="480" height="360" fill="#ffffff"/></svg>`;
    const stageMd5 = md5Hex(Buffer.from(stageSvg));
    files.push({name: `${stageMd5}.svg`, data: stageSvg});
    targets.push({
        isStage: true,
        name: 'Stage',
        variables: {},
        lists: {},
        broadcasts: {},
        blocks: {},
        comments: {},
        currentCostume: 0,
        costumes: [{
            name: 'backdrop1',
            dataFormat: 'svg',
            assetId: stageMd5,
            md5ext: `${stageMd5}.svg`,
            rotationCenterX: 240,
            rotationCenterY: 180,
        }],
        sounds: [],
        volume: 100,
        layerOrder: 0,
        tempo: 60,
        videoTransparency: 50,
        videoState: 'on',
        textToSpeechLanguage: null,
    });

    const added = new Set([`${stageMd5}.svg`]);
    // 100 sprites with distinct, vivid saturated SVGs (high chroma so blank/gray placeholders are unmistakable)
    for (let i = 0; i < 100; i++) {
        const hue = (i * 29) % 360;
        const hue2 = (hue + 150) % 360;
        const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100" viewBox="0 0 100 100">`
            + `<rect x="6" y="6" width="88" height="88" rx="14" fill="hsl(${hue},85%,50%)" stroke="#111" stroke-width="3"/>`
            + `<circle cx="50" cy="50" r="24" fill="hsl(${hue2},90%,52%)"/>`
            + `<rect x="${20 + (i % 4) * 8}" y="${20 + ((i >> 2) % 4) * 8}" width="18" height="18" fill="#ffe600"/>`
            + `</svg>`;
        const md5 = md5Hex(Buffer.from(svg));
        const fn = `${md5}.svg`;
        if (!added.has(fn)) {
            added.add(fn);
            files.push({name: fn, data: svg});
        }
        targets.push({
            isStage: false,
            name: `Sp_${String(i + 1).padStart(3, '0')}`,
            variables: {},
            lists: {},
            broadcasts: {},
            blocks: {},
            comments: {},
            currentCostume: 0,
            costumes: [{
                name: `cost_${i + 1}`,
                dataFormat: 'svg',
                assetId: md5,
                md5ext: fn,
                rotationCenterX: 50,
                rotationCenterY: 50,
            }],
            sounds: [],
            volume: 100,
            layerOrder: i + 1,
            visible: true,
            x: ((i % 10) - 4.5) * 40,
            y: (Math.floor(i / 10) - 4.5) * 28,
            size: 50,
            direction: 90,
            draggable: false,
            rotationStyle: 'all around',
        });
    }

    const projectJson = {
        targets,
        monitors: [],
        extensions: [],
        meta: {semver: '3.0.0', vm: '0.2.0', agent: 'rustwarp-b10-verify'},
    };
    files.push({name: 'project.json', data: JSON.stringify(projectJson)});
    return buildZipBuffer(files);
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
    let sumX = 0, sumY = 0;
    let maxLum = 0;
    for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
            const idx = (y * png.width + x) * 4;
            const r = png.data[idx], g = png.data[idx + 1], b = png.data[idx + 2], a = png.data[idx + 3];
            const lum = luminance(r, g, b);
            if (lum > maxLum) maxLum = lum;
            total++;
            if (predicate(r, g, b, a, x, y)) {
                matches++;
                sumX += x;
                sumY += y;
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
        ratio: total ? +(matches / total).toFixed(4) : 0,
        maxLum: +maxLum.toFixed(1),
        centroid: matches > 0 ? {x: Math.round(sumX / matches), y: Math.round(sumY / matches)} : null,
        bbox: matches > 0 ? {x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1} : null,
    };
}

function diffRegion(pngA, pngB, rect, threshold = 22) {
    const x0 = Math.max(0, Math.floor(rect.x));
    const y0 = Math.max(0, Math.floor(rect.y));
    const x1 = Math.min(pngA.width, pngB.width, Math.ceil(rect.x + rect.w));
    const y1 = Math.min(pngA.height, pngB.height, Math.ceil(rect.y + rect.h));
    let changed = 0;
    let total = 0;
    for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
            const idx = (y * pngA.width + x) * 4;
            const d = Math.abs(pngA.data[idx] - pngB.data[idx])
                + Math.abs(pngA.data[idx + 1] - pngB.data[idx + 1])
                + Math.abs(pngA.data[idx + 2] - pngB.data[idx + 2]);
            total++;
            if (d > threshold) changed++;
        }
    }
    return {changed, total, ratio: total ? +(changed / total).toFixed(4) : 0};
}

function avgColor(png, rect) {
    const x0 = Math.max(0, Math.floor(rect.x));
    const y0 = Math.max(0, Math.floor(rect.y));
    const x1 = Math.min(png.width, Math.ceil(rect.x + rect.w));
    const y1 = Math.min(png.height, Math.ceil(rect.y + rect.h));
    let sr = 0, sg = 0, sb = 0, n = 0;
    for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
            const idx = (y * png.width + x) * 4;
            sr += png.data[idx];
            sg += png.data[idx + 1];
            sb += png.data[idx + 2];
            n++;
        }
    }
    return n ? [Math.round(sr / n), Math.round(sg / n), Math.round(sb / n)] : [0, 0, 0];
}

async function capturePng(page, name = null) {
    const savePath = name && OPTS.shots ? join(SHOTS_DIR, `${name}.png`) : null;
    return capturePngSafe(page, {savePath});
}

async function waitFrames(page, n = 6) {
    await page.evaluate(count => new Promise(resolve => {
        let left = count;
        const step = () => (--left <= 0 ? resolve() : requestAnimationFrame(step));
        requestAnimationFrame(step);
    }), n);
}

async function waitEditorReady(page, timeout = 25000) {
    await page.waitForFunction(() => {
        const c = document.getElementById('rustwarp-canvas');
        return Boolean(
            window.vm &&
            window.rustwarpHost &&
            window.vm.runtime?.targets?.length >= 2 &&
            c && c.width > 0 && c.height > 0
        );
    }, null, {timeout});
    await waitFrames(page, 8);
    await page.waitForTimeout(300);
}

function telemetryInitScript({localStorageInit = null} = {}) {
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

    const log = {
        getImageData: 0,
        fillText: 0,
        hostSends: {},
        thumbRequests: [],
        playSoundPreviewCalls: [],
        stopSoundPreviewCalls: [],
        audioStarts: [],
        audioStops: [],
        pageErrors: [],
    };
    window.__b10 = log;
    window.__b10ResetPerf = () => {
        log.getImageData = 0;
        log.fillText = 0;
    };

    if (typeof CanvasRenderingContext2D !== 'undefined') {
        const origGID = CanvasRenderingContext2D.prototype.getImageData;
        CanvasRenderingContext2D.prototype.getImageData = function (...args) {
            log.getImageData++;
            return origGID.apply(this, args);
        };
        const origFT = CanvasRenderingContext2D.prototype.fillText;
        CanvasRenderingContext2D.prototype.fillText = function (...args) {
            log.fillText++;
            return origFT.apply(this, args);
        };
    }

    if (typeof AudioBufferSourceNode !== 'undefined') {
        const origStart = AudioBufferSourceNode.prototype.start;
        const origStop = AudioBufferSourceNode.prototype.stop;
        AudioBufferSourceNode.prototype.start = function (...args) {
            const dur = this.buffer ? +this.buffer.duration.toFixed(3) : null;
            log.audioStarts.push({t: Math.round(performance.now()), dur});
            return origStart.apply(this, args);
        };
        AudioBufferSourceNode.prototype.stop = function (...args) {
            log.audioStops.push({t: Math.round(performance.now())});
            return origStop.apply(this, args);
        };
    }

    let _host;
    Object.defineProperty(window, 'rustwarpHost', {
        configurable: true,
        enumerable: true,
        get() { return _host; },
        set(val) {
            if (val && !val.__b10Wrapped) {
                const origSend = val.send.bind(val);
                val.send = json => {
                    try {
                        const cmd = JSON.parse(json);
                        const key = cmd.type === 'raw' ? `raw:${cmd.method}` : cmd.type;
                        log.hostSends[key] = (log.hostSends[key] || 0) + 1;
                        if (cmd.type === 'getCostumeThumbnail') {
                            log.thumbRequests.push({t: Math.round(performance.now()), target: cmd.target, index: cmd.index});
                        } else if (cmd.type === 'raw' && cmd.method === 'playSoundPreview') {
                            log.playSoundPreviewCalls.push({t: Math.round(performance.now()), args: cmd.args_json});
                        } else if (cmd.type === 'raw' && cmd.method === 'stopSoundPreview') {
                            log.stopSoundPreviewCalls.push({t: Math.round(performance.now())});
                        }
                    } catch {
                        // ignore
                    }
                    return origSend(json);
                };
                val.__b10Wrapped = true;
            }
            _host = val;
        },
    });
}

async function openEditor(browser, url, {viewport = {width: 1280, height: 720}, locale = 'en', localStorageInit = null, routes = null} = {}) {
    const context = await browser.newContext({
        viewport,
        deviceScaleFactor: 1,
        locale,
        timezoneId: 'UTC',
        colorScheme: 'light',
        serviceWorkers: 'block',
    });
    if (routes) await routes(context);
    await context.addInitScript(telemetryInitScript, {localStorageInit});
    const page = await context.newPage();
    const errors = {consoleErrors: [], pageErrors: []};
    page.on('console', m => { if (m.type() === 'error') errors.consoleErrors.push(m.text()); });
    page.on('pageerror', e => errors.pageErrors.push(String(e?.message || e)));
    await page.goto(url, {waitUntil: 'domcontentloaded', timeout: 25000});
    await waitEditorReady(page);
    return {context, page, errors};
}

function findWhiteCardVerticalBounds(png, probeX, startY, maxScan = 170) {
    let top = null;
    let bottom = null;
    for (let y = startY; y < Math.min(png.height, startY + maxScan); y++) {
        const [r, g, b] = getPixel(png, probeX, y);
        const isWhite = r > 246 && g > 246 && b > 246;
        if (isWhite && top === null) top = y;
        if (isWhite) bottom = y;
        else if (top !== null && y - top > 40) break;
    }
    return {
        top,
        bottom,
        height: top !== null && bottom !== null ? bottom - top + 1 : 0,
    };
}

function makeResult(id, title, pass, details, failureReason = null) {
    return {id, title, pass: Boolean(pass), failureReason: pass ? null : failureReason, details};
}

// ===========================================================================
// CHECK 1: 100-Sprite Visible-Only Thumbnails & Scroll Perf
// ===========================================================================
async function check1_100SpritesThumbsAndScrollPerf({ editorUrl }, browser) {
    const sb3Buffer = build100SpritesSb3Buffer();

    const {context, page, errors} = await openEditor(browser, editorUrl);
    try {
        // Clear counters right before loading 100-sprite project
        await page.evaluate(() => {
            window.__b10.thumbRequests.length = 0;
            window.__rwLoaded = false;
            const onLoad = () => {
                window.__rwLoaded = true;
                window.vm.runtime.off('PROJECT_LOADED', onLoad);
            };
            window.vm.runtime.on('PROJECT_LOADED', onLoad);
        });
        await page.locator('#project-file').setInputFiles({
            name: 'fixture-100-sprites.sb3',
            mimeType: 'application/x.scratch.sb3',
            buffer: sb3Buffer,
        });
        await page.waitForFunction(() => window.__rwLoaded === true, null, {timeout: 45000});
        await waitFrames(page, 12);
        await page.waitForTimeout(1000);

        const initialLoadStats = await page.evaluate(() => ({
            spriteCount: window.vm.runtime.targets.filter(t => !t.isStage).length,
            initialThumbRequests: window.__b10.thumbRequests.length,
            uniqueTargetsRequested: new Set(window.__b10.thumbRequests.map(r => r.target)).size,
        }));

        // Locate sprite list geometry dynamically from #stage
        const stageBox = await page.locator('#stage').boundingBox();
        const selectorLeft = Math.round((stageBox?.x ?? 791) - 1);
        const selectorWidth = Math.round((stageBox?.width ?? 480) + 2 - 72 - 8); // 402
        const innerLeft = selectorLeft + 1;
        const innerWidth = selectorWidth - 2; // 400
        const listTop = Math.round((stageBox?.y ?? 93) + (stageBox?.height ?? 360) + 1 + 8 + 1 + 101); // 564
        const cols = 5;
        const tileStepX = (innerWidth - 8) / cols; // 78.4
        const rowH = 72;

        // Inspect Sprites #2..#36 (indices 1..35) by scrolling down 1 row (72px) at a time and always scanning
        // localRow=0 (top row of Sprite List, completely above the bottom-right Sprite FAB so col=4 is never occluded!).
        // Row 0 = Sprites #1..#5, Row 1 = #6..#10, ..., Row 7 = #36..#40.
        const spriteTileResults = [];
        const listCenterX = innerLeft + innerWidth / 2;
        const listCenterY = listTop + 72;
        await page.mouse.move(listCenterX, listCenterY);

        for (let absRow = 0; absRow <= 7; absRow++) {
            if (absRow > 0) {
                await page.mouse.wheel(0, 72);
                await waitFrames(page, 8);
                await page.waitForTimeout(350);
            }
            const png = await capturePng(page, absRow % 2 === 0 ? `c1_100sprites_row_${absRow}` : null);
            for (let col = 0; col < cols; col++) {
                const spriteNum = absRow * cols + col + 1; // 1-based (#1..#40)
                if (spriteNum < 2 || spriteNum > 36) continue;
                const tx = Math.round(innerLeft + 4 + col * tileStepX + 12);
                const ty = Math.round(listTop + 4 + 6);
                const tw = Math.round(tileStepX - 24);
                const th = 34;
                const vivid = scanRegion(png, {x: tx, y: ty, w: tw, h: th}, (r, g, b) => {
                    const mx = Math.max(r, g, b);
                    const mn = Math.min(r, g, b);
                    return (mx - mn) > 40;
                });
                spriteTileResults.push({
                    spriteNum,
                    vividPx: vivid.matches,
                    nonBlank: vivid.matches >= 120,
                });
            }
        }

        const blankSprites = spriteTileResults.filter(s => !s.nonBlank).map(s => s.spriteNum);
        const nonBlankCount = spriteTileResults.filter(s => s.nonBlank).length;

        // Scroll back to top, reset perf counters, and benchmark 60-step scroll (30 down + 30 up)
        for (let i = 0; i < 8; i++) {
            await page.mouse.wheel(0, -144);
            await waitFrames(page, 1);
        }
        await waitFrames(page, 8);
        await page.waitForTimeout(300);

        await page.evaluate(() => window.__b10ResetPerf());
        await page.mouse.move(listCenterX, listCenterY);
        for (let i = 0; i < 30; i++) {
            await page.mouse.wheel(0, 53); // non-multiples of row height to stress subpixel Y phases!
            await waitFrames(page, 1);
        }
        for (let i = 0; i < 30; i++) {
            await page.mouse.wheel(0, -53);
            await waitFrames(page, 1);
        }
        await waitFrames(page, 4);
        const scrollPerf = await page.evaluate(() => ({
            getImageData: window.__b10.getImageData,
            fillText: window.__b10.fillText,
            totalThumbRequests: window.__b10.thumbRequests.length,
        }));

        const visibleOnlyInitial = initialLoadStats.uniqueTargetsRequested <= 35;
        const all2to36NonBlank = blankSprites.length === 0 && nonBlankCount === 35;
        const scrollGetImageDataBounded = scrollPerf.getImageData <= 800;
        const pass = visibleOnlyInitial && all2to36NonBlank && scrollGetImageDataBounded && errors.pageErrors.length === 0;

        const reasons = [];
        if (!visibleOnlyInitial) reasons.push(`initial thumbnail burst requested ${initialLoadStats.uniqueTargetsRequested} targets (expected <= 35 visible-only)`);
        if (!all2to36NonBlank) reasons.push(`${blankSprites.length}/35 sprites in #2..#36 permanently blank (e.g. #${blankSprites.slice(0, 8).join(', #')})`);
        if (!scrollGetImageDataBounded) reasons.push(`scroll getImageData=${scrollPerf.getImageData} (expected <= 800, text rasterizer cache thrashing!)`);
        if (errors.pageErrors.length) reasons.push(`pageErrors=${errors.pageErrors.length}`);

        return makeResult(
            'b10_extra_1_100_sprites_thumbs_and_scroll_perf',
            '100-Sprite visible-only thumbnails (#2..#36 non-blank) & bounded scroll getImageData',
            pass,
            {
                initialLoadStats,
                visibleOnlyInitial,
                nonBlank2to36: `${nonBlankCount}/35`,
                blankSprites,
                scrollPerf,
                scrollGetImageDataBounded,
                pageErrors: errors.pageErrors,
            },
            reasons.join('; ')
        );
    } finally {
        await context.close();
    }
}

// ===========================================================================
// CHECK 2: Sprite Info Small Stage (240px), Constrained (1024x768) & Sequential Edits
// ===========================================================================
async function check2_SpriteInfoLayoutsAndSequentialEdits({ editorUrl }, browser) {
    const mod = process.platform === 'darwin' ? 'Meta' : 'Control';

    // Part A & B at 1280x720 (Full sequential edits + Small Stage 240px)
    let seqResult = {};
    let smallResult = {};
    let pageErrors = [];
    {
        const {context, page, errors} = await openEditor(browser, editorUrl);
        try {
            const fullPng = await capturePng(page, 'c2_full_stage_initial');
            const stageBox = await page.locator('#stage').boundingBox();
            // x = stageBox.x + 9 is past the 8px top-left corner radius AND strictly inside the 12px left padding (zero text/widgets!)
            const infoScanLeft = Math.round((stageBox?.x ?? 791) + 9);
            const infoScanTop = Math.round((stageBox?.y ?? 93) + (stageBox?.height ?? 360) + 4);
            const cardFull = findWhiteCardVerticalBounds(fullPng, infoScanLeft, infoScanTop);

            // Compute exact pill centers inside Full Stage Sprite Info card
            const contentLeft = Math.round((stageBox?.x ?? 791) + 12); // 803
            const contentRight = Math.round((stageBox?.x ?? 791) + (stageBox?.width ?? 480) - 92); // 1179
            const row1Y = (cardFull.top ?? 463) + 29; // padding 12 + row1/2 (17)
            const row2Y = (cardFull.top ?? 463) + 71; // padding 12 + row1 (34) + gap (8) + row2/2 (17)

            const namePt = {x: contentLeft + 104, y: row1Y}; // 907, 492
            const xPt = {x: contentRight - 124, y: row1Y}; // 1055, 492
            const yPt = {x: contentRight - 20, y: row1Y}; // 1159, 492
            const sizePt = {x: contentLeft + 203, y: row2Y}; // 1006, 534
            const dirPt = {x: contentRight - 24, y: row2Y}; // 1155, 534

            // Edit Name -> x -> y -> Size -> Direction sequentially WITHOUT pressing Enter between fields!
            const editField = async (pt, text) => {
                await page.mouse.click(pt.x, pt.y);
                await waitFrames(page, 4);
                await page.keyboard.press(`${mod}+a`);
                await page.keyboard.type(text);
                await waitFrames(page, 3);
            };
            await editField(namePt, 'HeroCat');
            await editField(xPt, '42');
            await editField(yPt, '-33');
            await editField(sizePt, '125');
            await editField(dirPt, '60');
            // Click outside (editor canvas) to blur Direction without Enter
            await page.mouse.click(450, 300);
            await waitFrames(page, 10);
            await page.waitForTimeout(250);

            const afterSeq = await page.evaluate(() => {
                const s = window.vm.runtime.targets.find(t => !t.isStage);
                return s ? {
                    name: s.getName(),
                    x: Math.round(s.x),
                    y: Math.round(s.y),
                    size: Math.round(s.size),
                    direction: Math.round(s.direction),
                } : null;
            });
            const droppedFields = [];
            if (afterSeq?.name !== 'HeroCat') droppedFields.push(`name=${afterSeq?.name}`);
            if (afterSeq?.x !== 42) droppedFields.push(`x=${afterSeq?.x}`);
            if (afterSeq?.y !== -33) droppedFields.push(`y=${afterSeq?.y}`);
            if (afterSeq?.size !== 125) droppedFields.push(`size=${afterSeq?.size}`);
            if (afterSeq?.direction !== 60) droppedFields.push(`direction=${afterSeq?.direction}`);

            seqResult = {
                cardFull,
                points: {namePt, xPt, yPt, sizePt, dirPt},
                afterSeq,
                droppedFields,
                zeroDropped: droppedFields.length === 0,
            };

            // (2B) Switch to Small Stage (button is in stage header: x = stageRight - 92, y = stageTop - 22 => ~1180, 70)
            const smallBtnX = Math.round((stageBox?.x ?? 791) + (stageBox?.width ?? 480) - 91);
            const smallBtnY = Math.round((stageBox?.y ?? 93) - 23);
            await page.mouse.click(smallBtnX, smallBtnY);
            await waitFrames(page, 10);
            await page.waitForTimeout(300);
            const smallPng = await capturePng(page, 'c2_small_stage_240px');
            const stageBoxSmall = await page.locator('#stage').boundingBox();
            const smallScanTop = Math.round((stageBoxSmall?.y ?? 93) + (stageBoxSmall?.height ?? 180) + 4);
            const cardSmall = findWhiteCardVerticalBounds(smallPng, Math.round((stageBoxSmall?.x ?? 1031) + 9), smallScanTop);

            const {row2AccentPx: smallRow2AccentPx, row2OverlapPx: smallRow2OverlapDarkPx} =
                await scanSmallSpriteInfoRow(page, smallPng, stageBoxSmall, cardSmall.top);

            const isSmallWidth240 = Boolean(stageBoxSmall && Math.abs(stageBoxSmall.width - 240) <= 4);
            // White card interior height (excluding 1px bottom border): 97px card => 96px white (pre-B10 101px => 100px white)
            const smallHeightOk = cardSmall.height >= 90 && cardSmall.height <= 97;
            const smallZeroOverlap = smallRow2AccentPx === 0 && smallRow2OverlapDarkPx < 8;

            smallResult = {
                stageBoxSmall,
                isSmallWidth240,
                cardSmall,
                smallHeightOk,
                smallRow2AccentPx,
                smallRow2OverlapDarkPx,
                smallZeroOverlap,
            };
            pageErrors.push(...errors.pageErrors);
        } finally {
            await context.close();
        }
    }

    // (2C) Constrained Stage at 1024x768 (stage width = 408px, Sprite Info height = 99px, 0 x/y icons, zero Row 1 / Row 2 overlap)
    let constrainedResult = {};
    {
        const {context, page, errors} = await openEditor(browser, editorUrl, {viewport: {width: 1024, height: 768}});
        try {
            const cPng = await capturePng(page, 'c2_constrained_1024x768');
            const stageBoxC = await page.locator('#stage').boundingBox();
            const cScanLeft = Math.round((stageBoxC?.x ?? 607) + 9); // past 8px corner radius, inside 12px left padding
            const cScanTop = Math.round((stageBoxC?.y ?? 93) + (stageBoxC?.height ?? 306) + 4);
            const cardC = findWhiteCardVerticalBounds(cPng, cScanLeft, cScanTop);

            // In Constrained (1024x768), stage width = 408px -> selector width = 328px, content width = 304px.
            // Pre-B10 keeps 34px x/y icons in Row 1 (101px => 100px white) and overflows/overlaps x & y groups by 46px!
            // Post-B10 omits x/y icons in Row 1 (99px => 98px white) and omits "Show" label in Row 2 so all controls fit cleanly!
            const isConstrained408 = Boolean(stageBoxC && Math.abs(stageBoxC.width - 408) <= 4);
            const constrainedHeightOk = cardC.height >= 95 && cardC.height <= 99;

            const contentLeftC = Math.round((stageBoxC?.x ?? 607) + 12);
            const contentRightC = Math.round((stageBoxC?.x ?? 607) + (stageBoxC?.width ?? 408) - 92);
            const row1TopC = (cardC.top ?? 408) + 12;
            // Scan upper band of Row 1 (row1TopC + 6 .. +12, above lowercase 'x'/'y' glyphs & below 1px pill top border)
            // for dark #575e75 icon pixels (the 18x18 y-arrow icon draws right through the x pill in pre-B10!).
            const row1UpperBandDarkPx = scanRegion(
                cPng,
                {x: contentLeftC + 165, y: row1TopC + 6, w: Math.max(10, contentRightC - (contentLeftC + 165) - 42), h: 7},
                (r, g, b) => luminance(r, g, b) < 160
            ).matches;
            // Also verify Row 2 Show toggle (accent red/pink) does not collide with dark text in its left half
            const row2ShowToggle = scanRegion(
                cPng,
                {x: contentLeftC, y: (cardC.top ?? 408) + 48, w: 120, h: 42},
                (r, g, b) => r > 180 && g < 110 && b < 110
            );
            // In Constrained mode, "Show" label is hidden so the Show toggle starts right at contentLeftC (within 10px of contentLeftC)!
            const showLabelOmitted = Boolean(row2ShowToggle.bbox && (row2ShowToggle.bbox.x - contentLeftC) <= 14);

            const constrainedZeroOverlap = constrainedHeightOk && showLabelOmitted && row1UpperBandDarkPx < 10;

            constrainedResult = {
                stageBoxC,
                isConstrained408,
                cardC,
                constrainedHeightOk,
                row1UpperBandDarkPx,
                row2ShowToggleBbox: row2ShowToggle.bbox,
                showToggleOffsetFromContentLeft: row2ShowToggle.bbox ? row2ShowToggle.bbox.x - contentLeftC : null,
                showLabelOmitted,
                constrainedZeroOverlap,
            };
            pageErrors.push(...errors.pageErrors);
        } finally {
            await context.close();
        }
    }

    const pass =
        Boolean(seqResult.zeroDropped) &&
        Boolean(smallResult.isSmallWidth240 && smallResult.smallHeightOk && smallResult.smallZeroOverlap) &&
        Boolean(constrainedResult.isConstrained408 && constrainedResult.constrainedZeroOverlap) &&
        pageErrors.length === 0;

    const reasons = [];
    if (!seqResult.zeroDropped) reasons.push(`sequential buffered_input dropped values: ${seqResult.droppedFields?.join(', ')}`);
    if (!smallResult.smallHeightOk || !smallResult.smallZeroOverlap) {
        reasons.push(`Small Stage (240px) layout issue: h=${smallResult.cardSmall?.height}, row2AccentPx=${smallResult.smallRow2AccentPx}, overlapDarkPx=${smallResult.smallRow2OverlapDarkPx}`);
    }
    if (!constrainedResult.constrainedZeroOverlap) {
        reasons.push(`Constrained (1024x768) layout issue: h=${constrainedResult.cardC?.height} (expected ~99), showLabelOmitted=${constrainedResult.showLabelOmitted}, row1IconOverlapPx=${constrainedResult.row1UpperBandDarkPx}`);
    }
    if (pageErrors.length) reasons.push(`pageErrors=${pageErrors.length}`);

    return makeResult(
        'b10_extra_2_sprite_info_small_constrained_and_sequential_edits',
        'Sprite Info Small Stage (240px), Constrained (1024x768) & sequential Name->x->y->Size->Direction edits',
        pass,
        {sequentialEdits: seqResult, smallStage240: smallResult, constrained1024: constrainedResult, pageErrors},
        reasons.join('; ')
    );
}

// ===========================================================================
// CHECK 3: Asset List Reorder/Duplicate emitTargetsUpdate & Paint New Costume Sync
// ===========================================================================
async function check3_AssetListSyncAndTargetsUpdate({ editorUrl }, browser) {
    const {context, page, errors} = await openEditor(browser, editorUrl);
    try {
        // Seed Sprite1 with a single bright-red SVG costume ("costume1") so Paint Canvas is unmistakably red
        await page.evaluate(async () => {
            const vm = window.vm;
            const sprite = vm.runtime.targets.find(t => !t.isStage);
            vm.setEditingTarget(sprite.id);
            while (sprite.getCostumes().length > 1) {
                vm.deleteCostume(sprite.getCostumes().length - 1);
            }
            const redSvg = '<svg xmlns="http://www.w3.org/2000/svg" width="240" height="240" viewBox="0 0 240 240"><rect x="0" y="0" width="240" height="240" fill="#ff1744"/></svg>';
            const bytes = new TextEncoder().encode(redSvg);
            const storage = vm.runtime.storage;
            const asset = storage.createAsset(storage.AssetType.ImageVector, 'svg', bytes, null, true);
            await vm.addCostume(`${asset.assetId}.svg`, {
                name: 'red_costume',
                dataFormat: 'svg',
                asset,
                assetId: asset.assetId,
                md5ext: `${asset.assetId}.svg`,
                bitmapResolution: 1,
                rotationCenterX: 120,
                rotationCenterY: 120,
            }, sprite.id);
            vm.deleteCostume(0);
            vm.renameCostume(0, 'costume1');
            sprite.setCostume(0);
            vm.emitTargetsUpdate();
        });
        await waitFrames(page, 10);
        await page.waitForTimeout(300);

        // Switch to Costumes tab (x=145, y=70)
        await page.mouse.click(145, 70);
        await waitFrames(page, 10);
        await page.waitForTimeout(450);

        const beforePaintPng = await capturePng(page, 'c3_costume1_red_before_paint');
        // Paint canvas center region (editor panel x=150..780, y=220..580 -> center box x=340..600, y=310..500)
        const paintCenterRect = {x: 340, y: 310, w: 260, h: 190};
        const redBefore = scanRegion(beforePaintPng, paintCenterRect, (r, g, b) => r > 210 && g < 60 && b < 90).matches;

        // Locate Costume FAB (bottom-left of asset list: x ~ 75, y ~ 650)
        const costumeFabScan = scanRegion(
            beforePaintPng,
            {x: 20, y: 600, w: 110, h: 95},
            (r, g, b) => r > 200 && g < 110 && b < 110
        );
        const fabPt = costumeFabScan.centroid ?? {x: 75, y: 653};

        // Hover Costume FAB until expanded (allow 1150ms so even pre-B10 1s expand completes before click!)
        await page.mouse.move(fabPt.x, fabPt.y);
        await page.waitForTimeout(1150);
        await waitFrames(page, 6);
        // Click Paint sub-button (more[2], center at fabPt.y - 22 - 54 = fabPt.y - 76)
        await page.mouse.click(fabPt.x, fabPt.y - 76);
        await waitFrames(page, 12);
        await page.waitForTimeout(500);

        const afterPaintPng = await capturePng(page, 'c3_costume2_after_paint_fab');
        const redAfter = scanRegion(afterPaintPng, paintCenterRect, (r, g, b) => r > 210 && g < 60 && b < 90).matches;

        const vmAfterPaint = await page.evaluate(() => {
            const s = window.vm.editingTarget;
            return {
                costumes: s.getCostumes().map(c => c.name),
                currentCostume: s.currentCostume,
            };
        });

        // Paint Editor switched immediately to blank costume2 iff redBefore was clearly visible (>= 500px) and redAfter cleared (< 30px)!
        const paintSwitchedToCostume2 =
            vmAfterPaint.costumes.length === 2 &&
            vmAfterPaint.currentCostume === 1 &&
            redBefore >= 500 &&
            redAfter < 30;

        // (3B) Trigger reorderCostume / duplicateCostume / reorderSound / duplicateSound through window.rustwarpHost.send
        // and verify vm 'targetsUpdate' fires with the final updated order!
        const seedWavA = Array.from(makeWavBuffer(0.15, 22050, 440));
        const seedWavB = Array.from(makeWavBuffer(0.15, 22050, 660));
        const targetsUpdateChecks = await page.evaluate(async ({wavA, wavB}) => {
            const vm = window.vm;
            const host = window.rustwarpHost;
            const target = vm.editingTarget;
            const storage = vm.runtime.storage;
            const sleep = ms => new Promise(r => setTimeout(r, ms));

            // Seed 2 distinct real WAV sounds on editingTarget so reorderSound & duplicateSound run on real assets
            const addSeedSound = async (name, bytesArr) => {
                const bytes = Uint8Array.from(bytesArr);
                const asset = storage.createAsset(storage.AssetType.Sound, 'wav', bytes, null, true);
                await vm.addSound({
                    name,
                    dataFormat: 'wav',
                    asset,
                    assetId: asset.assetId,
                    md5: `${asset.assetId}.wav`,
                }, target.id);
            };
            while (target.getSounds().length > 0) {
                vm.deleteSound(target.getSounds().length - 1);
            }
            await addSeedSound('sndA', wavA);
            await addSeedSound('sndB', wavB);
            await sleep(150);

            let events = [];
            const listener = () => {
                events.push({
                    t: performance.now(),
                    costumes: target.getCostumes().map(c => c.name),
                    currentCostume: target.currentCostume,
                    sounds: target.getSounds().map(s => s.name),
                });
            };
            vm.on('targetsUpdate', listener);
            try {
                // 1. reorderCostume (0 -> 1)
                const cBeforeReorder = target.getCostumes().map(c => c.name);
                events = [];
                await host.send(JSON.stringify({
                    type: 'raw',
                    method: 'reorderCostume',
                    args_json: JSON.stringify([target.id, 0, 1]),
                }));
                await sleep(120);
                const reorderCostumeRes = {
                    before: cBeforeReorder,
                    afterVm: target.getCostumes().map(c => c.name),
                    eventsFired: events.length,
                    lastEventCostumes: events.at(-1)?.costumes ?? null,
                    ok: events.length >= 1 && JSON.stringify(events.at(-1)?.costumes) === JSON.stringify(target.getCostumes().map(c => c.name)),
                };

                // 2. duplicateCostume (index 0 -> should reorder duplicate to index 1 & setCostume(1) AND emit targetsUpdate after!)
                events = [];
                await host.send(JSON.stringify({
                    type: 'raw',
                    method: 'duplicateCostume',
                    args_json: JSON.stringify([0, target.id]),
                }));
                await sleep(200);
                const dupCostumeFinal = target.getCostumes().map(c => c.name);
                const dupCostumeRes = {
                    afterVm: dupCostumeFinal,
                    afterVmCurrent: target.currentCostume,
                    eventsFired: events.length,
                    lastEventCostumes: events.at(-1)?.costumes ?? null,
                    lastEventCurrent: events.at(-1)?.currentCostume ?? null,
                    ok: events.length >= 1
                        && JSON.stringify(events.at(-1)?.costumes) === JSON.stringify(dupCostumeFinal)
                        && events.at(-1)?.currentCostume === 1,
                };

                // 3. reorderSound (0 -> 1)
                const sBeforeReorder = target.getSounds().map(s => s.name);
                events = [];
                await host.send(JSON.stringify({
                    type: 'raw',
                    method: 'reorderSound',
                    args_json: JSON.stringify([target.id, 0, 1]),
                }));
                await sleep(120);
                const reorderSoundRes = {
                    before: sBeforeReorder,
                    afterVm: target.getSounds().map(s => s.name),
                    eventsFired: events.length,
                    lastEventSounds: events.at(-1)?.sounds ?? null,
                    ok: events.length >= 1 && JSON.stringify(events.at(-1)?.sounds) === JSON.stringify(target.getSounds().map(s => s.name)),
                };

                // 4. duplicateSound (index 0 -> should reorder duplicate to index 1 AND emit targetsUpdate after!)
                events = [];
                await host.send(JSON.stringify({
                    type: 'raw',
                    method: 'duplicateSound',
                    args_json: JSON.stringify([0, target.id]),
                }));
                await sleep(200);
                const dupSoundFinal = target.getSounds().map(s => s.name);
                const dupSoundRes = {
                    afterVm: dupSoundFinal,
                    eventsFired: events.length,
                    lastEventSounds: events.at(-1)?.sounds ?? null,
                    ok: events.length >= 1 && JSON.stringify(events.at(-1)?.sounds) === JSON.stringify(dupSoundFinal),
                };

                return {reorderCostumeRes, dupCostumeRes, reorderSoundRes, dupSoundRes};
            } finally {
                vm.off('targetsUpdate', listener);
            }
        }, {wavA: seedWavA, wavB: seedWavB});

        const allTargetsUpdatesOk =
            targetsUpdateChecks.reorderCostumeRes.ok &&
            targetsUpdateChecks.dupCostumeRes.ok &&
            targetsUpdateChecks.reorderSoundRes.ok &&
            targetsUpdateChecks.dupSoundRes.ok;

        const pass = paintSwitchedToCostume2 && allTargetsUpdatesOk && errors.pageErrors.length === 0;
        const reasons = [];
        if (!paintSwitchedToCostume2) {
            reasons.push(`Paint Editor did not switch to blank costume2 (redBefore=${redBefore}, redAfter=${redAfter}, vmCurrent=${vmAfterPaint.currentCostume})`);
        }
        if (!targetsUpdateChecks.reorderCostumeRes.ok) reasons.push(`reorderCostume did not emit targetsUpdate (events=${targetsUpdateChecks.reorderCostumeRes.eventsFired})`);
        if (!targetsUpdateChecks.dupCostumeRes.ok) reasons.push(`duplicateCostume last targetsUpdate stale (last=${JSON.stringify(targetsUpdateChecks.dupCostumeRes.lastEventCostumes)}, vm=${JSON.stringify(targetsUpdateChecks.dupCostumeRes.afterVm)})`);
        if (!targetsUpdateChecks.reorderSoundRes.ok) reasons.push(`reorderSound did not emit targetsUpdate (events=${targetsUpdateChecks.reorderSoundRes.eventsFired})`);
        if (!targetsUpdateChecks.dupSoundRes.ok) reasons.push(`duplicateSound last targetsUpdate stale (last=${JSON.stringify(targetsUpdateChecks.dupSoundRes.lastEventSounds)}, vm=${JSON.stringify(targetsUpdateChecks.dupSoundRes.afterVm)})`);
        if (errors.pageErrors.length) reasons.push(`pageErrors=${errors.pageErrors.length}`);

        return makeResult(
            'b10_extra_3_asset_list_reorder_dup_sync_and_paint_new_costume',
            'Costume FAB -> Paint switches Paint Editor to costume2 & reorder/duplicate emit targetsUpdate',
            pass,
            {
                paintNewCostumeSync: {fabPt, redBefore, redAfter, vmAfterPaint, paintSwitchedToCostume2},
                targetsUpdateChecks,
                pageErrors: errors.pageErrors,
            },
            reasons.join('; ')
        );
    } finally {
        await context.close();
    }
}

// ===========================================================================
// CHECK 4: ActionMenu FAB Timing, Snap-Close, Stationary Leave, Paint Auto-Switch & paint-by-default
// ===========================================================================
async function check4_ActionMenuFabParity({ editorUrl }, browser) {
    let defaultFabIconPng = null;
    let fabPt = null;
    let expand160Result = {};
    let stationaryLeaveResult = {};
    let paintClickResult = {};
    let pageErrors = [];

    {
        const {context, page, errors} = await openEditor(browser, editorUrl);
        try {
            const baselinePng = await capturePng(page, 'c4_fab_baseline');
            const fabScan = scanRegion(
                baselinePng,
                {x: 1110, y: 640, w: 80, h: 80},
                (r, g, b) => r > 200 && g < 110 && b < 110
            );
            fabPt = fabScan.centroid ?? {x: 1154, y: 686};
            defaultFabIconPng = baselinePng;

            // Upper drawer region covering top 2 sub-buttons (Upload & Surprise: y = fabPt.y - 160 .. fabPt.y - 90)
            const upperDrawerRect = {x: fabPt.x - 16, y: fabPt.y - 160, w: 32, h: 70};
            // Full drawer region covering all 4 sub-buttons above main circle (y = fabPt.y - 164 .. fabPt.y - 30)
            const fullDrawerRect = {x: fabPt.x - 16, y: fabPt.y - 164, w: 32, h: 134};
            const isDrawerRed = (r, g, b) => r > 150 && g < 95 && b < 95;

            // (4A) Hover Sprite FAB for 160ms -> verify expanded!
            await page.mouse.move(fabPt.x, fabPt.y);
            await page.waitForTimeout(160);
            const shot160 = await capturePng(page, 'c4_fab_hover_160ms');
            const upper160Px = scanRegion(shot160, upperDrawerRect, isDrawerRed).matches;
            const full160Px = scanRegion(shot160, fullDrawerRect, isDrawerRed).matches;
            expand160Result = {
                fabPt,
                upper160Px,
                full160Px,
                expandedAt160ms: upper160Px >= 600 && full160Px >= 1800,
            };

            // Wait until fully expanded even on pre-B10 (extra 1000ms) before testing stationary leave
            await page.waitForTimeout(1000);
            const shotExpanded = await capturePng(page, 'c4_fab_fully_expanded');
            const expandedFullPx = scanRegion(shotExpanded, fullDrawerRect, isDrawerRed).matches;

            // (4B) Move away and stay COMPLETELY STATIONARY (no further mouse move!) for 650ms (> 300ms CLOSE_DELAY + 150ms anim)
            await page.mouse.move(900, 500);
            await page.waitForTimeout(650);
            const shotAfterLeave = await capturePng(page, 'c4_fab_stationary_leave_650ms');
            const afterLeavePx = scanRegion(shotAfterLeave, fullDrawerRect, isDrawerRed).matches;
            const afterLeaveDiff = diffRegion(baselinePng, shotAfterLeave, fullDrawerRect).ratio;
            stationaryLeaveResult = {
                expandedFullPx,
                afterLeavePx,
                afterLeaveDiff,
                collapsedStationary: expandedFullPx >= 1800 && afterLeavePx < 60 && afterLeaveDiff < 0.08,
            };

            // Nudge mouse once to ensure clean collapsed state on pre-B10 before (4C)
            await page.mouse.move(901, 500);
            await page.waitForTimeout(1100);

            // Make sure we are on Code tab before clicking Sprite FAB -> Paint
            await page.mouse.click(45, 70);
            await waitFrames(page, 6);
            await page.waitForTimeout(150);
            const codeTabBaseline = await capturePng(page, 'c4_before_sprite_paint');

            // Hover Sprite FAB until expanded (1150ms so click lands on Paint on both pre-B10 and post-B10)
            await page.mouse.move(fabPt.x, fabPt.y);
            await page.waitForTimeout(1150);
            await waitFrames(page, 4);

            // Click Paint sub-button (y = fabPt.y - 76)
            await page.mouse.click(fabPt.x, fabPt.y - 76);
            // Check instant snap-collapse at 80ms (< 100ms!)
            await page.waitForTimeout(80);
            const shot80ms = await capturePng(page, 'c4_after_paint_click_80ms');
            const drawerPxAt80ms = scanRegion(shot80ms, fullDrawerRect, isDrawerRed).matches;
            const snapCollapsedUnder100ms = drawerPxAt80ms < 60;

            // Wait for tab switch & sprite creation to settle
            await waitFrames(page, 10);
            await page.waitForTimeout(350);
            const shotAfterPaint = await capturePng(page, 'c4_after_paint_settled');

            // Detect active tab visually:
            // Code tab pill interior ~ (20..70, 62..82); Costumes tab pill interior ~ (105..175, 62..82).
            // Active tab is pure white (r>245,g>245,b>245); inactive tab is ui_tertiary (~217,227,242).
            const codeWhiteBefore = scanRegion(codeTabBaseline, {x: 20, y: 62, w: 50, h: 18}, (r, g, b) => r > 245 && g > 245 && b > 245).ratio;
            const costumesWhiteBefore = scanRegion(codeTabBaseline, {x: 110, y: 62, w: 60, h: 18}, (r, g, b) => r > 245 && g > 245 && b > 245).ratio;
            const codeWhiteAfter = scanRegion(shotAfterPaint, {x: 20, y: 62, w: 50, h: 18}, (r, g, b) => r > 245 && g > 245 && b > 245).ratio;
            const costumesWhiteAfter = scanRegion(shotAfterPaint, {x: 110, y: 62, w: 60, h: 18}, (r, g, b) => r > 245 && g > 245 && b > 245).ratio;
            const autoSwitchedToCostumes =
                codeWhiteBefore > 0.5 &&
                costumesWhiteBefore < 0.2 &&
                costumesWhiteAfter > 0.5 &&
                codeWhiteAfter < 0.2;

            const newSpriteVm = await page.evaluate(() => {
                const s = window.vm.editingTarget;
                return {
                    spriteCount: window.vm.runtime.targets.filter(t => !t.isStage).length,
                    name: s?.getName() ?? null,
                    sounds: s?.getSounds().map(snd => snd.name) ?? [],
                    costumes: s?.getCostumes().map(c => c.name) ?? [],
                };
            });
            const hasDefaultPopSound = newSpriteVm.sounds.some(n => n.toLowerCase() === 'pop');

            paintClickResult = {
                drawerPxAt80ms,
                snapCollapsedUnder100ms,
                tabWhiteness: {codeWhiteBefore, costumesWhiteBefore, codeWhiteAfter, costumesWhiteAfter},
                autoSwitchedToCostumes,
                newSpriteVm,
                hasDefaultPopSound,
            };
            pageErrors.push(...errors.pageErrors);
        } finally {
            await context.close();
        }
    }

    // (4D) paint-by-default preserves main FAB icon while still painting on main click!
    let pbdResult = {};
    {
        const pbdUrl = new URL(editorUrl);
        pbdUrl.searchParams.set('addons', 'paint-by-default');
        const {context, page, errors} = await openEditor(browser, pbdUrl.href);
        try {
            const pbdPng = await capturePng(page, 'c4_pbd_unhovered');
            const iconCrop = {x: fabPt.x - 14, y: fabPt.y - 14, w: 28, h: 28};
            const iconDiff = diffRegion(defaultFabIconPng, pbdPng, iconCrop, 25);

            // Click main Sprite FAB directly (no sub-menu!) and verify it actually paints a new sprite (proving addon is active)
            const countBefore = await page.evaluate(() => window.vm.runtime.targets.filter(t => !t.isStage).length);
            await page.mouse.click(fabPt.x, fabPt.y);
            await waitFrames(page, 10);
            await page.waitForTimeout(400);
            const countAfter = await page.evaluate(() => window.vm.runtime.targets.filter(t => !t.isStage).length);

            pbdResult = {
                iconDiffRatio: iconDiff.ratio,
                iconDiffPx: iconDiff.changed,
                iconPreserved: iconDiff.ratio < 0.03,
                spriteCountBefore: countBefore,
                spriteCountAfter: countAfter,
                addonActionActive: countAfter === countBefore + 1,
            };
            pageErrors.push(...errors.pageErrors);
        } finally {
            await context.close();
        }
    }

    const pass =
        Boolean(expand160Result.expandedAt160ms) &&
        Boolean(stationaryLeaveResult.collapsedStationary) &&
        Boolean(paintClickResult.snapCollapsedUnder100ms) &&
        Boolean(paintClickResult.autoSwitchedToCostumes) &&
        Boolean(paintClickResult.hasDefaultPopSound) &&
        Boolean(pbdResult.iconPreserved && pbdResult.addonActionActive) &&
        pageErrors.length === 0;

    const reasons = [];
    if (!expand160Result.expandedAt160ms) reasons.push(`FAB not expanded at 160ms (upperPx=${expand160Result.upper160Px}, fullPx=${expand160Result.full160Px})`);
    if (!stationaryLeaveResult.collapsedStationary) reasons.push(`FAB did not auto-collapse on stationary leave after 300ms (afterLeavePx=${stationaryLeaveResult.afterLeavePx})`);
    if (!paintClickResult.snapCollapsedUnder100ms) reasons.push(`FAB did not snap-collapse <100ms after click (drawerPxAt80ms=${paintClickResult.drawerPxAt80ms})`);
    if (!paintClickResult.autoSwitchedToCostumes) reasons.push(`Sprite FAB Paint did not auto-switch to Costumes tab`);
    if (!paintClickResult.hasDefaultPopSound) reasons.push(`Painted sprite missing default "pop" sound (sounds=${JSON.stringify(paintClickResult.newSpriteVm?.sounds)})`);
    if (!pbdResult.iconPreserved) reasons.push(`paint-by-default replaced main FAB icon (diffRatio=${pbdResult.iconDiffRatio})`);
    if (!pbdResult.addonActionActive) reasons.push(`paint-by-default main FAB click did not paint a new sprite`);
    if (pageErrors.length) reasons.push(`pageErrors=${pageErrors.length}`);

    return makeResult(
        'b10_extra_4_actionmenu_fab_timing_snap_leave_paint_and_pbd',
        'ActionMenu FAB 160ms expand, <100ms snap-collapse, 300ms stationary leave, Paint tab/pop sound & paint-by-default icon',
        pass,
        {expand160: expand160Result, stationaryLeave: stationaryLeaveResult, paintClick: paintClickResult, paintByDefault: pbdResult, pageErrors},
        reasons.join('; ')
    );
}

// ===========================================================================
// CHECK 5: Libraries & Backpack Parity
// ===========================================================================
const MOCK_WAV = makeWavBuffer(0.35);
const ABBY_FRAMES = {
    '809d9b47347a6af2860e7a3a35bce057.svg': {hex: '#E53935', name: 'RED', rgb: [229, 57, 53]},
    '920f14335615fff9b8c55fccb8971984.svg': {hex: '#1E88E5', name: 'BLUE', rgb: [30, 136, 229]},
    '34a175600dc009a521eb46fdbbbeeb67.svg': {hex: '#43A047', name: 'GREEN', rgb: [67, 160, 71]},
    '45de34b47a2ce22f6f5d28bb35a44ff5.svg': {hex: '#FDD835', name: 'YELLOW', rgb: [253, 216, 53]},
};

function classifyAbbyColor(rgb) {
    const [r, g, b] = rgb;
    if (r > 238 && g > 238 && b > 238) return 'WHITE';
    for (const info of Object.values(ABBY_FRAMES)) {
        if (Math.abs(r - info.rgb[0]) + Math.abs(g - info.rgb[1]) + Math.abs(b - info.rgb[2]) < 55) {
            return info.name;
        }
    }
    return `RGB(${r},${g},${b})`;
}

const MOCK_GALLERY_JSON = {
    extensions: [
        {
            slug: 'mock-fetch',
            id: 'mockFetch',
            name: 'Mock Fetch Pro',
            description: 'Make HTTP requests with custom headers and JSON parsing.',
            image: 'images/mock-a.svg',
            by: [{name: 'GarboMuffin', link: 'https://example.com/garbo'}],
            docs: true,
            samples: ['Demo Sample'],
            scratchCompatible: false,
        },
        {
            slug: 'mock-short',
            id: 'mockShort',
            name: 'Mock Short Ext',
            description: 'Short.',
            image: 'images/mock-b.svg',
            by: [{name: 'PlainCredit'}],
            docs: false,
            scratchCompatible: true,
        },
        {
            slug: 'mock-tall',
            id: 'mockTall',
            name: 'Mock Tall Card',
            description: 'This extension has a deliberately long multi-line description so we can verify whether sibling extension cards in the same flex row stretch to equal height as in TurboWarp CSS align-self: stretch.',
            image: 'images/mock-c.svg',
            by: [{name: 'Alice', link: 'https://example.com/alice'}, {name: 'Bob', link: 'https://example.com/bob'}],
            docs: true,
            samples: ['Tall Sample'],
            scratchCompatible: false,
        },
    ],
};

function installLibraryMockRoutes({abbyDelayMs = 0} = {}) {
    return async context => {
        await context.route('https://extensions.turbowarp.org/**', async route => {
            const url = route.request().url();
            if (url.includes('extensions-v0.json')) {
                return route.fulfill({
                    status: 200,
                    contentType: 'application/json',
                    headers: {'Access-Control-Allow-Origin': '*'},
                    body: JSON.stringify(MOCK_GALLERY_JSON),
                });
            }
            if (url.endsWith('.svg')) {
                const color = url.includes('mock-a') ? '#7E57C2' : url.includes('mock-b') ? '#26A69A' : '#EF5350';
                return route.fulfill({
                    status: 200,
                    contentType: 'image/svg+xml',
                    headers: {'Access-Control-Allow-Origin': '*'},
                    body: `<svg xmlns="http://www.w3.org/2000/svg" width="300" height="150" viewBox="0 0 300 150"><rect width="300" height="150" fill="${color}"/></svg>`,
                });
            }
            return route.abort();
        });

        const handleScratchAsset = async route => {
            const url = route.request().url();
            const m = /\/asset\/([^/?#]+)/.exec(url);
            const md5ext = m ? m[1] : '';
            if (Object.hasOwn(ABBY_FRAMES, md5ext)) {
                const info = ABBY_FRAMES[md5ext];
                if (abbyDelayMs > 0 && md5ext !== '809d9b47347a6af2860e7a3a35bce057.svg') {
                    await new Promise(r => setTimeout(r, abbyDelayMs));
                }
                return route.fulfill({
                    status: 200,
                    contentType: 'image/svg+xml',
                    headers: {'Access-Control-Allow-Origin': '*'},
                    body: `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100" viewBox="0 0 100 100"><rect width="100" height="100" fill="${info.hex}"/></svg>`,
                });
            }
            if (/\.(wav|mp3)(\?|$|\/)/i.test(url)) {
                return route.fulfill({
                    status: 200,
                    contentType: 'audio/wav',
                    headers: {'Access-Control-Allow-Origin': '*'},
                    body: MOCK_WAV,
                });
            }
            if (/\.svg(\?|$|\/)/i.test(url)) {
                return route.fulfill({
                    status: 200,
                    contentType: 'image/svg+xml',
                    headers: {'Access-Control-Allow-Origin': '*'},
                    body: '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><rect width="100" height="100" fill="#8E9AAF"/></svg>',
                });
            }
            const png1x1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
            return route.fulfill({
                status: 200,
                contentType: 'image/png',
                headers: {'Access-Control-Allow-Origin': '*'},
                body: png1x1,
            });
        };
        await context.route('https://cdn.assets.scratch.mit.edu/**', handleScratchAsset);
        await context.route('https://assets.scratch.mit.edu/**', handleScratchAsset);
    };
}

async function check5_LibrariesAndBackpackParity({ editorUrl }, browser) {
    let soundLibResult = {};
    let spriteLibResult = {};
    let extLibDarkResult = {};
    let backpackRtlResult = {};
    const pageErrors = [];

    // (5A) Sound Library: stationary hover plays ONCE + typing in search stops preview
    {
        const {context, page, errors} = await openEditor(browser, editorUrl, {
            routes: installLibraryMockRoutes(),
        });
        try {
            // Switch to Sounds tab & click Sound FAB
            await page.mouse.click(215, 70);
            await waitFrames(page, 8);
            await page.waitForTimeout(250);
            const tabPng = await capturePng(page);
            const soundFab = scanRegion(tabPng, {x: 10, y: 600, w: 140, h: 120}, (r, g, b) => r > 200 && g < 110 && b < 110).centroid ?? {x: 75, y: 653};
            await page.mouse.click(soundFab.x, soundFab.y);
            await waitFrames(page, 10);
            await page.waitForTimeout(450);

            // Reset counters and hover card 0 image area (96, 210) completely stationary for 1800ms (> 5x 0.35s WAV!)
            await page.evaluate(() => {
                window.__b10.playSoundPreviewCalls.length = 0;
                window.__b10.stopSoundPreviewCalls.length = 0;
                window.__b10.audioStarts.length = 0;
                window.__b10.audioStops.length = 0;
            });
            await page.mouse.move(96, 210);
            await page.waitForTimeout(1800);
            const holdStats = await page.evaluate(() => ({
                playCalls: window.__b10.playSoundPreviewCalls.length,
                audioStarts: window.__b10.audioStarts.length,
            }));

            // Move away, focus search input (100, 86), hover card 0 to trigger preview, then type 'a' (keeps card 0 visible!)
            await page.mouse.move(640, 25);
            await page.waitForTimeout(150);
            await page.mouse.click(100, 86);
            await waitFrames(page, 4);
            await page.evaluate(() => {
                window.__b10.playSoundPreviewCalls.length = 0;
                window.__b10.stopSoundPreviewCalls.length = 0;
                window.__b10.audioStarts.length = 0;
                window.__b10.audioStops.length = 0;
            });
            await page.mouse.move(96, 210);
            await page.waitForTimeout(120);
            await page.keyboard.type('a');
            await waitFrames(page, 6);
            await page.waitForTimeout(120);
            const searchStopStats = await page.evaluate(() => ({
                playCalls: window.__b10.playSoundPreviewCalls.length,
                stopCalls: window.__b10.stopSoundPreviewCalls.length,
                audioStarts: window.__b10.audioStarts.length,
                audioStops: window.__b10.audioStops.length,
            }));

            soundLibResult = {
                hold1800ms: holdStats,
                playsOnce: holdStats.playCalls === 1 && holdStats.audioStarts === 1,
                searchStop: searchStopStats,
                typingStopsPreview: searchStopStats.playCalls >= 1 && searchStopStats.stopCalls >= 1,
            };
            pageErrors.push(...errors.pageErrors);
        } finally {
            await context.close();
        }
    }

    // (5B) Sprite Library: stationary hover cycles frames with 0 blank white flashes (200ms delay on frames 1..3)
    {
        const {context, page, errors} = await openEditor(browser, editorUrl, {
            routes: installLibraryMockRoutes({abbyDelayMs: 200}),
        });
        try {
            const homePng = await capturePng(page);
            const spriteFab = scanRegion(homePng, {x: 1110, y: 640, w: 80, h: 80}, (r, g, b) => r > 200 && g < 110 && b < 110).centroid ?? {x: 1154, y: 686};
            await page.mouse.click(spriteFab.x, spriteFab.y);
            await waitFrames(page, 10);
            await page.waitForTimeout(550);

            const thumbRect = {x: 76, y: 180, w: 40, h: 40};
            const basePng = await capturePng(page, 'c5_sprite_lib_abby_base');
            const baselineColor = classifyAbbyColor(avgColor(basePng, thumbRect));

            // Move onto Abby (96, 200) and stay COMPLETELY STATIONARY (NO mouse jiggle!) for 1800ms, sampling every 100ms
            await page.mouse.move(96, 200);
            const samples = [];
            for (let i = 0; i < 18; i++) {
                await page.waitForTimeout(100);
                const sPng = await capturePng(page);
                const rgb = avgColor(sPng, thumbRect);
                samples.push({ms: (i + 1) * 100, color: classifyAbbyColor(rgb), rgb});
            }
            const uniqueNonWhite = [...new Set(samples.map(s => s.color).filter(c => c !== 'WHITE' && !c.startsWith('RGB(')))];
            const whiteFlashes = samples.filter(s => s.color === 'WHITE').length;

            spriteLibResult = {
                baselineColor,
                uniqueNonWhite,
                whiteFlashes,
                sampleTimeline: samples.map(s => `${s.ms}:${s.color}`),
                cyclesStationary: uniqueNonWhite.length >= 2,
                zeroWhiteFlashes: whiteFlashes === 0,
            };
            pageErrors.push(...errors.pageErrors);
        } finally {
            await context.close();
        }
    }

    // (5C) Extension Library Dark Mode: metadata readable & row heights stretched
    {
        const {context, page, errors} = await openEditor(browser, editorUrl, {
            localStorageInit: {'tw:theme': JSON.stringify({gui: 'dark', accent: 'red', blocks: 'three'})},
            routes: installLibraryMockRoutes(),
        });
        try {
            const homeDarkPng = await capturePng(page);
            const extBtn = scanRegion(homeDarkPng, {x: 0, y: 620, w: 64, h: 96}, (r, g, b) => r > 180 && g < 110 && b < 110).centroid ?? {x: 30, y: 665};
            await page.mouse.click(extBtn.x, extBtn.y);
            await waitFrames(page, 10);
            await page.waitForTimeout(700);

            // 1. Search "micro:bit" so card 0 has "Requires" & "Collaboration with" metadata!
            await page.mouse.click(100, 86);
            await waitFrames(page, 4);
            await page.keyboard.type('micro:bit');
            await waitFrames(page, 8);
            await page.waitForTimeout(300);
            const darkMetaPng = await capturePng(page, 'c5_ext_dark_microbit_metadata');

            // Card 0 sits at x=16..316, y=130..500; metadata "Requires" / "Collaboration with" header sits in the lower metadata band (y ~ 380..445).
            // Scan card 0's metadata header line ("Requires" at x=36..120, "Collaboration with" at x=166..295, y=385..430).
            // Wait: let's locate the "Requires" text dynamically right above the bluetooth/internet icons or below the description!
            // Specifically: card 0 background is dark (#111111, lum ~17). Main title/description/collaborator are bright (#eeeeee, lum ~238).
            // In pre-B10, "Requires" and "Collaboration with" use hardcoded rgba(87,94,117,191) -> blended over #111 -> RGB ~(68,73,90), lum ~73!
            // In post-B10, they use pal.text_primary @ 75% (#eeeeee @ 0.75 over #111) -> RGB ~(183,183,183), lum ~183!
            // Find the exact Y band of "Requires" / "Collaboration with": scan card 0 left column (x=36..115) from y=340..440
            // for rows that have non-background pixels BEFORE the 20x20 bluetooth/internet icons!
            // Better: micro:bit card layout: image 150px (y=130..280) + title/desc (~90px -> y=280..375) + metadata (y=375..430).
            // In the metadata top-half row ("Requires" at x=36..100, "Collaboration with" at x=166..290, y=378..410):
            // Check pixels in x=166..290 (right column, above bold "micro:bit" collaborator name at y+20):
            // Let's find the first non-dark row in right column x=166..290 scanning down from y=365..435!
            let collabHeaderY = null;
            for (let y = 365; y <= 435; y++) {
                let rowNonBg = 0;
                for (let x = 166; x <= 290; x++) {
                    const [r, g, b] = getPixel(darkMetaPng, x, y);
                    if (luminance(r, g, b) > 35) rowNonBg++;
                }
                if (rowNonBg >= 5) {
                    collabHeaderY = y;
                    break;
                }
            }
            const metaBandRect = {x: 166, y: (collabHeaderY ?? 388), w: 124, h: 14};
            const metaBrightPx = scanRegion(darkMetaPng, metaBandRect, (r, g, b) => luminance(r, g, b) >= 135);
            const metadataReadable = collabHeaderY !== null && metaBrightPx.maxLum >= 135 && metaBrightPx.matches >= 12;

            // 2. Clear search and search "Mock" so all 3 mocked gallery cards (Mock Fetch Pro, Mock Short Ext, Mock Tall Card) are side-by-side on Row 0!
            await page.mouse.click(296, 86); // clear ×
            await waitFrames(page, 4);
            await page.mouse.click(100, 86);
            await waitFrames(page, 4);
            await page.keyboard.type('Mock');
            await waitFrames(page, 10);
            await page.waitForTimeout(350);
            const darkStretchPng = await capturePng(page, 'c5_ext_dark_row_stretch');

            // Measure card outer bottom Y for each of the 3 cards in Row 0!
            // In 1280px width, 3 featured cards (width=300, gap=16, left margin=8) sit at centers:
            // card 0: x ~ 166, card 1: x ~ 482, card 2: x ~ 798.
            // Modal dark body background is #1e1e1e (rgb 30,30,30) while card body is #111111 (rgb 17,17,17) with a subtle border!
            const measureCardHeight = (png, probeX) => {
                // Find card top (where image starts around y=130..160) and bottom (last row where card bg rgb ~17 or border differs from body #1e1e1e)
                const bodyBg = getPixel(png, 1250, 680); // sample modal background at bottom-right
                const isBodyBg = (r, g, b) => Math.abs(r - bodyBg[0]) + Math.abs(g - bodyBg[1]) + Math.abs(b - bodyBg[2]) <= 6;
                let top = null;
                let bottom = null;
                for (let y = 122; y < 700; y++) {
                    // Check a small 16px horizontal slice near card left interior (probeX - 120 .. probeX - 104, avoiding text)
                    let nonBody = 0;
                    for (let dx = -135; dx <= -115; dx += 4) {
                        const [r, g, b] = getPixel(png, probeX + dx, y);
                        if (!isBodyBg(r, g, b)) nonBody++;
                    }
                    if (nonBody >= 3) {
                        if (top === null) top = y;
                        bottom = y;
                    } else if (top !== null && y - bottom > 12) {
                        break;
                    }
                }
                return {top, bottom, height: top !== null && bottom !== null ? bottom - top + 1 : 0};
            };

            const card0H = measureCardHeight(darkStretchPng, 166);
            const card1H = measureCardHeight(darkStretchPng, 482);
            const card2H = measureCardHeight(darkStretchPng, 798);
            const heights = [card0H.height, card1H.height, card2H.height];
            const minH = Math.min(...heights);
            const maxH = Math.max(...heights);
            const rowHeightsStretched = minH >= 200 && (maxH - minH) <= 3;

            extLibDarkResult = {
                collabHeaderY,
                metaBandRect,
                metaMaxLum: metaBrightPx.maxLum,
                metaBrightPxCount: metaBrightPx.matches,
                metadataReadable,
                cardBounds: {card0H, card1H, card2H},
                heightSpreadPx: maxH - minH,
                rowHeightsStretched,
            };
            pageErrors.push(...errors.pageErrors);
        } finally {
            await context.close();
        }
    }

    // (5D) Backpack Arabic RTL card flow right-to-left & TurboWarp styled context menu
    {
        const {context, page, errors} = await openEditor(browser, `${editorUrl}?locale=ar`, {
            locale: 'ar',
            localStorageInit: {'tw:language': 'ar'},
        });
        try {
            // Seed 2 distinct costume items into Backpack via window.rustwarpHost.backpack.invoke('save', ...)
            await page.evaluate(async () => {
                const vm = window.vm;
                const sprite = vm.runtime.targets.find(t => !t.isStage);
                await window.rustwarpHost.backpack.invoke('save', JSON.stringify({
                    kind: 'costume',
                    target: sprite.id,
                    index: 0,
                }));
                await window.rustwarpHost.backpack.invoke('save', JSON.stringify({
                    kind: 'costume',
                    target: sprite.id,
                    index: Math.min(1, sprite.getCostumes().length - 1),
                }));
            });

            const stageBoxRtl = await page.locator('#stage').boundingBox();
            const stageOnLeft = Boolean(stageBoxRtl && stageBoxRtl.x < 100);
            const bpLeft = stageOnLeft ? Math.round(stageBoxRtl.x + stageBoxRtl.width + 8) : 0; // ~498
            const bpWidth = 1280 - bpLeft; // ~782

            // Click Backpack closed header bar (y=706, x = bpLeft + bpWidth/2) to expand
            await page.mouse.click(Math.round(bpLeft + bpWidth / 2), 706);
            await waitFrames(page, 12);
            await page.waitForTimeout(600);
            const bpOpenPng = await capturePng(page, 'c5_backpack_ar_rtl_open');

            // Expanded Backpack list sits at y = 632..719, x = bpLeft..1280.
            // List background is ui_secondary (~#e5f0ff or #f9f9f9); cards have distinct border/content (colored scratch cat thumbnail + white/ui_primary card).
            // Locate card thumbnails by scanning for vivid orange/cat/dark-text pixels inside the card strip (y=642..710)!
            const cardPixels = scanRegion(
                bpOpenPng,
                {x: bpLeft + 2, y: 642, w: bpWidth - 4, h: 66},
                (r, g, b) => {
                    // Cat orange or dark text/outline (distinct from uniform pale blue-white list bg)
                    const chroma = Math.max(r, g, b) - Math.min(r, g, b);
                    return chroma > 45 || luminance(r, g, b) < 160;
                }
            );
            const cardsCenterX = cardPixels.centroid?.x ?? null;
            const cardsFlowRightToLeft = Boolean(
                stageOnLeft &&
                cardsCenterX !== null &&
                cardsCenterX > bpLeft + bpWidth * 0.72
            );

            // Right-click on the first card (use cardPixels.bbox center so it hits the card on both pre-B10 left & post-B10 right!)
            const clickCardX = cardPixels.bbox
                ? (cardsFlowRightToLeft ? Math.max(bpLeft + 20, cardPixels.bbox.x + cardPixels.bbox.w - 30) : cardPixels.bbox.x + 30)
                : (bpLeft + bpWidth - 40);
            const clickCardY = 676;

            // The trigger is a SpriteSelectorItem (scratch-gui components/backpack/backpack.jsx:114-130).
            // Capture its hovered state so the diff isolates the menu from the tile hover treatment.
            await page.mouse.move(clickCardX, clickCardY);
            await waitFrames(page, 6);
            const hoveredCardPng = await capturePng(page);
            await page.mouse.click(clickCardX, clickCardY, {button: 'right'});
            await waitFrames(page, 8);
            await page.waitForTimeout(250);
            const ctxMenuOpenPng = await capturePng(page, 'c5_backpack_ctx_menu_open');

            // Detect the popup in the difference from the hovered card.
            const menuDiff = scanRegion(
                ctxMenuOpenPng,
                {x: Math.max(0, clickCardX - 260), y: Math.max(0, clickCardY - 160), w: Math.min(1280, 420), h: 200},
                (r, g, b, _a, x, y) => {
                    const [r0, g0, b0] = getPixel(hoveredCardPng, x, y);
                    return Math.abs(r - r0) + Math.abs(g - g0) + Math.abs(b - b0) > 15;
                }
            );

            // Hover the bottom item ("delete") inside the detected context menu bbox to check TurboWarp orange dangerous hover (#ff8c1a)!
            let orangeHoverPx = 0;
            let menuWidth = menuDiff.bbox?.w ?? 0;
            let menuHeight = menuDiff.bbox?.h ?? 0;
            if (menuDiff.bbox && menuDiff.bbox.w >= 40 && menuDiff.bbox.h >= 30) {
                const hoverX = Math.round(menuDiff.bbox.x + menuDiff.bbox.w / 2);
                // context-menu.css:5-14,20-22. Anchor to the second item below the top
                // shadow and padding, since the diff can also include the trigger's hover outline.
                const rowHeight = await page.evaluate(() => {
                    const span = document.createElement('span');
                    span.style.cssText = 'position:absolute;visibility:hidden;font:13.6px "Helvetica Neue", Helvetica, Arial, sans-serif';
                    span.textContent = 'delete';
                    document.body.append(span);
                    const height = span.getBoundingClientRect().height;
                    span.remove();
                    return height + 16;
                });
                const hoverY = Math.round(menuDiff.bbox.y + 6 + 1 + 5 + rowHeight * 1.5);
                await page.mouse.move(hoverX, hoverY);
                await waitFrames(page, 6);
                await page.waitForTimeout(150);
                const ctxMenuHoverPng = await capturePng(page, 'c5_backpack_ctx_menu_delete_hover');
                // TurboWarp dangerous delete hover fill is data_primary (#FF8C1A -> r>230, g 115..165, b<55)
                orangeHoverPx = scanRegion(
                    ctxMenuHoverPng,
                    menuDiff.bbox,
                    (r, g, b) => r > 225 && g >= 110 && g <= 170 && b < 60
                ).matches;
            }

            const turboWarpStyledContextMenu = menuWidth >= 126 && menuHeight >= 60 && orangeHoverPx >= 1200;

            backpackRtlResult = {
                stageOnLeft,
                bpLeft,
                bpWidth,
                cardPixelsBbox: cardPixels.bbox,
                cardsCenterX,
                cardsFlowRightToLeft,
                clickCard: {x: clickCardX, y: clickCardY},
                menuBbox: menuDiff.bbox,
                menuWidth,
                menuHeight,
                orangeHoverPx,
                turboWarpStyledContextMenu,
            };
            pageErrors.push(...errors.pageErrors);
        } finally {
            await context.close();
        }
    }

    const pass =
        Boolean(soundLibResult.playsOnce && soundLibResult.typingStopsPreview) &&
        Boolean(spriteLibResult.cyclesStationary && spriteLibResult.zeroWhiteFlashes) &&
        Boolean(extLibDarkResult.metadataReadable && extLibDarkResult.rowHeightsStretched) &&
        Boolean(backpackRtlResult.cardsFlowRightToLeft && backpackRtlResult.turboWarpStyledContextMenu) &&
        pageErrors.length === 0;

    const reasons = [];
    if (!soundLibResult.playsOnce) reasons.push(`Sound Library stationary hover replayed ${soundLibResult.hold1800ms?.playCalls}x (expected 1)`);
    if (!soundLibResult.typingStopsPreview) reasons.push(`Sound Library typing in search did not stop preview (stopCalls=${soundLibResult.searchStop?.stopCalls})`);
    if (!spriteLibResult.cyclesStationary) reasons.push(`Sprite Library stationary hover did not cycle frames (colors=${JSON.stringify(spriteLibResult.uniqueNonWhite)})`);
    if (!spriteLibResult.zeroWhiteFlashes) reasons.push(`Sprite Library hover had ${spriteLibResult.whiteFlashes} blank white flashes`);
    if (!extLibDarkResult.metadataReadable) reasons.push(`Extension Library Dark Mode metadata unreadable (maxLum=${extLibDarkResult.metaMaxLum}, brightPx=${extLibDarkResult.metaBrightPxCount})`);
    if (!extLibDarkResult.rowHeightsStretched) reasons.push(`Extension Library row heights not stretched (spread=${extLibDarkResult.heightSpreadPx}px)`);
    if (!backpackRtlResult.cardsFlowRightToLeft) reasons.push(`Backpack Arabic RTL cards did not flow right-to-left (cardsCenterX=${backpackRtlResult.cardsCenterX})`);
    if (!backpackRtlResult.turboWarpStyledContextMenu) reasons.push(`Backpack context menu not TurboWarp styled (w=${backpackRtlResult.menuWidth}, h=${backpackRtlResult.menuHeight}, orangeDeleteHoverPx=${backpackRtlResult.orangeHoverPx})`);
    if (pageErrors.length) reasons.push(`pageErrors=${pageErrors.length}`);

    return makeResult(
        'b10_extra_5_libraries_and_backpack_parity',
        'Sound hover/search-stop, Sprite hover/0-flash, Ext Dark metadata/stretch & Backpack RTL/styled menu',
        pass,
        {
            soundLibrary: soundLibResult,
            spriteLibrary: spriteLibResult,
            extensionLibraryDark: extLibDarkResult,
            backpackRtlAndMenu: backpackRtlResult,
            pageErrors,
        },
        reasons.join('; ')
    );
}

// ===========================================================================
// Runner
// ===========================================================================
async function main() {
    const startTs = Date.now();
    const browser = await chromium.launch(getChromiumLaunchOptions({
        extraArgs: ['--autoplay-policy=no-user-gesture-required'],
    }));

    const checks = [];
    const runList = [
        ['1', check1_100SpritesThumbsAndScrollPerf],
        ['2', check2_SpriteInfoLayoutsAndSequentialEdits],
        ['3', check3_AssetListSyncAndTargetsUpdate],
        ['4', check4_ActionMenuFabParity],
        ['5', check5_LibrariesAndBackpackParity],
    ];

    try {
        await withStaticSite(OPTS.build, async baseUrl => {
            // `web/index.html` (`/`) is the player-only homepage since PR #102
            // (`web/routing.js`). Every check here drives the editor.
            const site = { baseUrl, editorUrl: new URL('editor.html', baseUrl).href };
            for (const [num, fn] of runList) {
                if (OPTS.only && !OPTS.only.has(num)) continue;
                console.log(`[b10-extras] Running check ${num}...`);
                try {
                    const res = await fn(site, browser);
                    checks.push(res);
                    console.log(`[b10-extras] Check ${num} (${res.id}): ${res.pass ? 'PASS' : 'FAIL'}${res.failureReason ? ' — ' + res.failureReason : ''}`);
                } catch (err) {
                    const res = makeResult(`b10_extra_${num}_crash`, `Check ${num}`, false, {stack: String(err?.stack || err)}, String(err?.message || err));
                    checks.push(res);
                    console.error(`[b10-extras] Check ${num} CRASHED:`, err);
                }
            }
        });
    } finally {
        await browser.close();
    }

    const passed = checks.filter(c => c.pass).length;
    const failed = checks.length - passed;
    const crashed = checks.filter(c => c.id.endsWith('_crash')).length;
    const report = {
        timestamp: new Date().toISOString(),
        build: OPTS.build,
        elapsedSec: +((Date.now() - startTs) / 1000).toFixed(2),
        summary: {total: checks.length, passed, failed, crashed},
        checks,
    };

    await mkdir(dirname(OPTS.out), {recursive: true});
    await writeFile(OPTS.out, JSON.stringify(report, null, 2) + '\n');
    console.log(`\n[b10-extras] Wrote report to ${OPTS.out} (${passed}/${checks.length} passed, ${crashed} crashed, ${report.elapsedSec}s)`);
}

await main();
