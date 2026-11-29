#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-only
// Live Production Verification & Cold/Warm Load Benchmark for RustWarp.
//
// Audits a live RustWarp deployment (default: https://rustwarp.1zworks.com/) across:
//   Part 1A — HTTP headers, HTML titles, slim .wasm.gz streaming, Japanese i18n zero-flash,
//             Service Worker registration & warm cache, and live WASM About/branding checks.
//   Part 1B — URL parameter modes (#104 on the editor, ?project_url=, ?token=,
//             /embed#104, /?player=1#104) and local real .sb3 load + Green Flag execution.
//   Part 2  — Sequential 3-run median Cold & Warm load benchmark vs https://turbowarp.org/
//             on /editor, editor.html#104, and ?player=1#104.
//
// Since PR #102 (`web/routing.js`) `/` is the player-only homepage and `/editor`
// (`editor.html` on a static server) is the editor document, so every editor check
// names `editor.html` explicitly.
//
// Strictly sequential (1 browser page / context at a time, closed after each check)
// to stay within low-RAM (8 GB) host limits.
//
// Usage:
//   node tools/perf/verify_live_prod.mjs
//   node tools/perf/verify_live_prod.mjs --runs=3 --json=/tmp/live-prod-report.json
//   node tools/perf/verify_live_prod.mjs --skip-bench
//   node tools/perf/verify_live_prod.mjs --skip-verify --runs=3

import {createHash} from 'node:crypto';
import {existsSync, readFileSync} from 'node:fs';
import {writeFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {deflateRawSync, gunzipSync} from 'node:zlib';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, '../..');

const DEFAULT_BASE_URL = 'https://rustwarp.1zworks.com';
const DEFAULT_REF_URL = 'https://turbowarp.org';
const DEFAULT_PUBLIC_SB3_URL =
    'https://raw.githubusercontent.com/TurboWarp/scratch-vm/develop/test/fixtures/default.sb3';
const VIEWPORT = {width: 1280, height: 720};

function findMainRepoRootFromWorktree(root) {
    const gitPath = join(root, '.git');
    if (!existsSync(gitPath)) return null;
    try {
        const raw = readFileSync(gitPath, 'utf8').trim();
        const match = /^gitdir:\s*(.+)$/m.exec(raw);
        if (!match) return null;
        const gitDir = resolve(root, match[1].trim());
        // Typical worktree gitdir: <main-repo>/.git/worktrees/<name>
        const marker = `${join('.git', 'worktrees')}`;
        const idx = gitDir.indexOf(marker);
        if (idx > 0) return resolve(gitDir.slice(0, idx));
    } catch {
        // Not a worktree pointer file.
    }
    return null;
}

function loadDeps() {
    const candidates = [];
    if (process.env.PLAYWRIGHT_MODULE) {
        const req = createRequire(import.meta.url);
        candidates.push(() => ({playwright: req(process.env.PLAYWRIGHT_MODULE), pngjs: req('pngjs')}));
    }
    const bases = [REPO_ROOT];
    const mainRoot = findMainRepoRootFromWorktree(REPO_ROOT);
    if (mainRoot && mainRoot !== REPO_ROOT) bases.push(mainRoot);

    for (const base of bases) {
        for (const pkg of [
            join(base, 'tools/pixeldiff/package.json'),
            join(base, 'web/package.json'),
            join(base, 'package.json'),
        ]) {
            if (!existsSync(pkg)) continue;
            candidates.push(() => {
                const req = createRequire(pkg);
                const playwright = req('playwright');
                let pngjs = null;
                try {
                    pngjs = req('pngjs');
                } catch {
                    // Optional; fallback checks bounding box if pngjs is absent.
                }
                return {playwright, pngjs};
            });
        }
    }

    let lastErr = null;
    for (const loader of candidates) {
        try {
            const mods = loader();
            if (mods?.playwright?.chromium) return mods;
        } catch (err) {
            lastErr = err;
        }
    }
    throw new Error(
        `Could not resolve Playwright from tools/pixeldiff or web/node_modules: ${lastErr?.message ?? 'not found'}`,
    );
}

function parseArgs(argv) {
    const opts = {
        baseUrl: DEFAULT_BASE_URL,
        refUrl: DEFAULT_REF_URL,
        publicSb3Url: DEFAULT_PUBLIC_SB3_URL,
        runs: 3,
        timeoutMs: 60000,
        jsonOut: null,
        skipVerify: false,
        skipBench: false,
        swiftshader: process.env.SWIFTSHADER === '1',
    };
    for (const arg of argv) {
        if (arg.startsWith('--base-url=')) opts.baseUrl = arg.slice('--base-url='.length).replace(/\/+$/, '');
        else if (arg.startsWith('--ref-url=')) opts.refUrl = arg.slice('--ref-url='.length).replace(/\/+$/, '');
        else if (arg.startsWith('--public-sb3=')) opts.publicSb3Url = arg.slice('--public-sb3='.length);
        else if (arg.startsWith('--runs=')) opts.runs = Math.max(1, Number(arg.slice('--runs='.length)) || 3);
        else if (arg.startsWith('--timeout=')) opts.timeoutMs = Math.max(10000, Number(arg.slice('--timeout='.length)) || 60000);
        else if (arg.startsWith('--json=')) opts.jsonOut = resolve(arg.slice('--json='.length));
        else if (arg === '--skip-verify') opts.skipVerify = true;
        else if (arg === '--skip-bench') opts.skipBench = true;
        else if (arg === '--swiftshader') opts.swiftshader = true;
        else if (arg === '--help' || arg === '-h') {
            console.log([
                'Usage: node tools/perf/verify_live_prod.mjs [options]',
                `  --base-url=<url>     Live RustWarp origin (default: ${DEFAULT_BASE_URL})`,
                `  --ref-url=<url>      Reference TurboWarp origin (default: ${DEFAULT_REF_URL})`,
                `  --public-sb3=<url>   Public .sb3 URL for ?project_url= test`,
                '  --runs=<n>           Cold+Warm iterations per benchmark scenario (default: 3)',
                '  --timeout=<ms>       Per-step timeout in ms (default: 60000)',
                '  --json=<path>        Write full JSON report to file',
                '  --skip-verify        Run Part 2 benchmarks only',
                '  --skip-bench         Run Part 1 live verification only',
                '  --swiftshader        Force software WebGL/WebGPU',
            ].join('\n'));
            process.exit(0);
        }
    }
    return opts;
}

// ============================================================================
// Minimal deterministic ZIP + WAV + real .sb3 builder (zero external deps)
// ============================================================================

const CRC32_TABLE = (() => {
    const tbl = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
        let c = i;
        for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
        tbl[i] = c >>> 0;
    }
    return tbl;
})();

function crc32(buf) {
    let crc = 0xffffffff;
    for (let i = 0; i < buf.length; i++) crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
    return (crc ^ 0xffffffff) >>> 0;
}

function buildZip(entries) {
    const localParts = [];
    const centralParts = [];
    let offset = 0;

    for (const {name, data, compress = true} of entries) {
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

function makeSilentPcmWav(sampleRate = 22050, sampleCount = 2205) {
    const dataBytes = sampleCount * 2;
    const buf = Buffer.alloc(44 + dataBytes);
    buf.write('RIFF', 0);
    buf.writeUInt32LE(36 + dataBytes, 4);
    buf.write('WAVE', 8);
    buf.write('fmt ', 12);
    buf.writeUInt32LE(16, 16);
    buf.writeUInt16LE(1, 20); // PCM
    buf.writeUInt16LE(1, 22); // mono
    buf.writeUInt32LE(sampleRate, 24);
    buf.writeUInt32LE(sampleRate * 2, 28);
    buf.writeUInt16LE(2, 32);
    buf.writeUInt16LE(16, 34);
    buf.write('data', 36);
    buf.writeUInt32LE(dataBytes, 40);
    for (let i = 0; i < sampleCount; i++) {
        const s = Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 4000);
        buf.writeInt16LE(s, 44 + i * 2);
    }
    return buf;
}

function md5Hex(buf) {
    return createHash('md5').update(buf).digest('hex');
}

function buildExecutableSb3() {
    const stageSvg = Buffer.from(
        '<svg xmlns="http://www.w3.org/2000/svg" width="480" height="360" viewBox="0 0 480 360">' +
        '<rect width="480" height="360" fill="#eef6ff"/></svg>',
        'utf8',
    );
    const spriteSvg = Buffer.from(
        '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="80" viewBox="0 0 80 80">' +
        '<rect x="6" y="6" width="68" height="68" rx="14" fill="#ff4c4c"/></svg>',
        'utf8',
    );
    const wavBuf = makeSilentPcmWav(22050, 2205);

    const stageMd5 = md5Hex(stageSvg);
    const spriteMd5 = md5Hex(spriteSvg);
    const wavMd5 = md5Hex(wavBuf);

    const projectJson = {
        targets: [
            {
                isStage: true,
                name: 'Stage',
                variables: {
                    var_score: ['score', 0],
                },
                lists: {},
                broadcasts: {},
                blocks: {},
                comments: {},
                currentCostume: 0,
                costumes: [
                    {
                        name: 'backdrop1',
                        assetId: stageMd5,
                        md5ext: `${stageMd5}.svg`,
                        dataFormat: 'svg',
                        rotationCenterX: 240,
                        rotationCenterY: 180,
                    },
                ],
                sounds: [],
                volume: 100,
                layerOrder: 0,
                tempo: 60,
                videoTransparency: 50,
                videoState: 'on',
                textToSpeechLanguage: null,
            },
            {
                isStage: false,
                name: 'Runner',
                variables: {},
                lists: {},
                broadcasts: {},
                blocks: {
                    b_hat: {
                        opcode: 'event_whenflagclicked',
                        next: 'b_move',
                        parent: null,
                        inputs: {},
                        fields: {},
                        shadow: false,
                        topLevel: true,
                        x: 40,
                        y: 40,
                    },
                    b_move: {
                        opcode: 'motion_movesteps',
                        next: 'b_score',
                        parent: 'b_hat',
                        inputs: {STEPS: [1, [4, '42']]},
                        fields: {},
                        shadow: false,
                        topLevel: false,
                    },
                    b_score: {
                        opcode: 'data_changevariableby',
                        next: 'b_sound',
                        parent: 'b_move',
                        inputs: {VALUE: [1, [4, '7']]},
                        fields: {VARIABLE: ['score', 'var_score']},
                        shadow: false,
                        topLevel: false,
                    },
                    b_sound: {
                        opcode: 'sound_play',
                        next: null,
                        parent: 'b_score',
                        inputs: {SOUND_MENU: [1, 'b_sound_menu']},
                        fields: {},
                        shadow: false,
                        topLevel: false,
                    },
                    b_sound_menu: {
                        opcode: 'sound_sounds_menu',
                        next: null,
                        parent: 'b_sound',
                        inputs: {},
                        fields: {SOUND_MENU: ['beep', null]},
                        shadow: true,
                        topLevel: false,
                    },
                },
                comments: {},
                currentCostume: 0,
                costumes: [
                    {
                        name: 'runner-box',
                        assetId: spriteMd5,
                        md5ext: `${spriteMd5}.svg`,
                        dataFormat: 'svg',
                        rotationCenterX: 40,
                        rotationCenterY: 40,
                    },
                ],
                sounds: [
                    {
                        name: 'beep',
                        assetId: wavMd5,
                        md5ext: `${wavMd5}.wav`,
                        dataFormat: 'wav',
                        rate: 22050,
                        sampleCount: 2205,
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
        meta: {semver: '3.0.0', vm: '0.2.0', agent: 'rustwarp-verify'},
    };

    return buildZip([
        {name: 'project.json', data: JSON.stringify(projectJson)},
        {name: `${stageMd5}.svg`, data: stageSvg},
        {name: `${spriteMd5}.svg`, data: spriteSvg},
        {name: `${wavMd5}.wav`, data: wavBuf},
    ]);
}

// ============================================================================
// Telemetry & Network Capture Helpers
// ============================================================================

function isPanicMessage(text) {
    return /panicked at|RuntimeError:\s*unreachable|wasm-bindgen.*panic|abort\(\)/i.test(String(text));
}

async function attachCdpNetworkAndDiagnostics(context, page) {
    const cdp = await context.newCDPSession(page);
    await cdp.send('Network.enable');

    const byReqId = new Map();
    const responses = [];
    const consoleErrors = [];
    const pageErrors = [];
    const panics = [];

    cdp.on('Network.responseReceived', ev => {
        const headers = {};
        for (const [k, v] of Object.entries(ev.response.headers || {})) {
            headers[k.toLowerCase()] = String(v);
        }
        const rec = {
            requestId: ev.requestId,
            url: ev.response.url,
            status: ev.response.status,
            mimeType: ev.response.mimeType,
            fromDiskCache: Boolean(ev.response.fromDiskCache),
            fromServiceWorker: Boolean(ev.response.fromServiceWorker),
            headers,
            encodedDataLength: ev.response.encodedDataLength || 0,
            finished: false,
        };
        byReqId.set(ev.requestId, rec);
        responses.push(rec);
    });

    cdp.on('Network.loadingFinished', ev => {
        const rec = byReqId.get(ev.requestId);
        if (rec) {
            rec.encodedDataLength = ev.encodedDataLength || rec.encodedDataLength;
            rec.finished = true;
        }
    });

    page.on('console', msg => {
        const text = msg.text();
        if (isPanicMessage(text)) panics.push(text);
        if (msg.type() === 'error') consoleErrors.push(text);
    });
    page.on('pageerror', err => {
        const text = String(err?.stack || err?.message || err);
        pageErrors.push(text);
        if (isPanicMessage(text)) panics.push(text);
    });

    return {
        cdp,
        responses,
        consoleErrors,
        pageErrors,
        panics,
        totalEncodedBytes() {
            return responses.reduce(
                (sum, r) => sum + (/^https?:/i.test(r.url) ? Math.max(0, r.encodedDataLength || 0) : 0),
                0,
            );
        },
        networkTransferBytes() {
            return responses.reduce(
                (sum, r) =>
                    sum +
                    (/^https?:/i.test(r.url) && !r.fromDiskCache && !r.fromServiceWorker
                        ? Math.max(0, r.encodedDataLength || 0)
                        : 0),
                0,
            );
        },
        swServedBytes() {
            return responses.reduce(
                (sum, r) =>
                    sum +
                    (/^https?:/i.test(r.url) && r.fromServiceWorker
                        ? Math.max(0, r.encodedDataLength || 0)
                        : 0),
                0,
            );
        },
        async detach() {
            await cdp.detach().catch(() => {});
        },
    };
}

async function installUiAndVmObservers(page, localStorageInit = null) {
    await page.addInitScript(ls => {
        if (ls && typeof ls === 'object') {
            try {
                for (const [k, v] of Object.entries(ls)) {
                    if (v === null) localStorage.removeItem(k);
                    else localStorage.setItem(k, String(v));
                }
            } catch {
                // Ignore restricted storage.
            }
        }

        const state = {
            fillTexts: [],
            projectLoadedMs: null,
            vmReadyMs: null,
        };
        window.__rwLiveAudit = state;

        const origFillText = CanvasRenderingContext2D.prototype.fillText;
        CanvasRenderingContext2D.prototype.fillText = function (text, x, y, ...rest) {
            if (typeof text === 'string' && text.length > 0 && state.fillTexts.length < 6000) {
                state.fillTexts.push({text, t: performance.now()});
            }
            return origFillText.call(this, text, x, y, ...rest);
        };

        const hookVm = vm => {
            if (!vm || vm.__rwLiveAuditHooked) return;
            vm.__rwLiveAuditHooked = true;
            state.vmReadyMs = performance.now();
            vm.runtime?.on?.('PROJECT_LOADED', () => {
                state.projectLoadedMs = performance.now();
            });
        };
        let currentVm = window.vm;
        if (currentVm) hookVm(currentVm);
        try {
            Object.defineProperty(window, 'vm', {
                configurable: true,
                get: () => currentVm,
                set(v) {
                    currentVm = v;
                    hookVm(v);
                },
            });
        } catch {
            // Non-configurable window.vm on some pages; polling handles it.
        }
    }, localStorageInit);
}

async function waitForFrames(page, count = 4) {
    await page.evaluate(n => new Promise(resolve => {
        let left = n;
        const step = () => (--left <= 0 ? resolve() : requestAnimationFrame(step));
        requestAnimationFrame(step);
    }), count);
}

async function waitForRustWarpReady(page, timeoutMs, {requireStage = false} = {}) {
    await page.waitForFunction(
        needStage => {
            const ui = document.getElementById('rustwarp-canvas');
            const stage = document.getElementById('stage-canvas');
            const uiReady = Boolean(ui && ui.width > 0 && ui.height > 0);
            const vmReady = Boolean(window.vm && window.rustwarpHost && window.vm.runtime?.targets?.length >= 1);
            const stageReady = !needStage || Boolean(stage && stage.width > 0 && stage.height > 0 && stage.offsetWidth > 0);
            return uiReady && vmReady && stageReady;
        },
        requireStage,
        {timeout: timeoutMs},
    );
    return page.evaluate(() => new Promise(resolve => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve(performance.now())));
    }));
}

async function waitForTurboWarpReady(page, timeoutMs) {
    await page.waitForFunction(
        () => {
            const canvas = document.querySelector('canvas');
            const loading = document.querySelector('[class*="loader_background"]');
            return Boolean(canvas && canvas.offsetWidth > 0 && !loading);
        },
        null,
        {timeout: timeoutMs},
    );
    return page.evaluate(() => new Promise(resolve => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve(performance.now())));
    }));
}

async function isStageCanvasNonBlank(page, PNG) {
    const rect = await page.evaluate(() => {
        const canvas = document.getElementById('stage-canvas');
        if (!canvas || canvas.width === 0 || canvas.height === 0) return null;
        const r = canvas.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) return null;
        return {
            x: Math.max(0, Math.floor(r.x)),
            y: Math.max(0, Math.floor(r.y)),
            width: Math.min(Math.floor(r.width), window.innerWidth - Math.max(0, Math.floor(r.x))),
            height: Math.min(Math.floor(r.height), window.innerHeight - Math.max(0, Math.floor(r.y))),
            canvasWidth: canvas.width,
            canvasHeight: canvas.height,
        };
    });
    if (!rect || rect.width < 16 || rect.height < 16) {
        return {ok: false, reason: 'missing or collapsed stage canvas'};
    }
    const buf = await page.screenshot({
        type: 'png',
        clip: {x: rect.x, y: rect.y, width: rect.width, height: rect.height},
    });
    if (!PNG) {
        return {ok: buf.byteLength > 2000, pngBytes: buf.byteLength, width: rect.width, height: rect.height};
    }
    const png = PNG.sync.read(buf);
    const data = png.data;
    const r0 = data[0], g0 = data[1], b0 = data[2];
    let varied = 0;
    let nonWhite = 0;
    const stepX = Math.max(1, Math.floor(png.width / 64));
    const stepY = Math.max(1, Math.floor(png.height / 48));
    for (let y = 0; y < png.height; y += stepY) {
        for (let x = 0; x < png.width; x += stepX) {
            const idx = (y * png.width + x) * 4;
            const r = data[idx], g = data[idx + 1], b = data[idx + 2];
            if (Math.abs(r - r0) + Math.abs(g - g0) + Math.abs(b - b0) > 12) varied++;
            if (r < 250 || g < 250 || b < 250) nonWhite++;
        }
    }
    return {
        ok: varied >= 8 && nonWhite >= 8,
        varied,
        nonWhite,
        width: rect.width,
        height: rect.height,
    };
}

function summarizeResponse(r) {
    return {
        url: r.url,
        status: r.status,
        contentType: r.headers['content-type'] ?? r.mimeType ?? null,
        contentEncoding: r.headers['content-encoding'] ?? null,
        cacheControl: r.headers['cache-control'] ?? null,
        cfCacheStatus: r.headers['cf-cache-status'] ?? null,
        dip: r.headers['document-isolation-policy'] ?? null,
        encodedDataLength: r.encodedDataLength,
        fromDiskCache: r.fromDiskCache,
        fromServiceWorker: r.fromServiceWorker,
    };
}

// ============================================================================
// Part 1A — HTTP / Headers / Assets / Slim WASM / i18n / SW / About Audit
// ============================================================================

// `web/webpack.config.cjs` `PAGE_TITLES` (`<%= title %>` in `web/index.html`).
const EXPECTED_TITLES = {
    '/': 'RustWarp - Run Scratch projects faster',
    '/addons': 'Addon Settings - RustWarp',
    '/embed': 'Embedded Project - RustWarp',
    '/editor': 'RustWarp - Run Scratch projects faster',
    '/fullscreen': 'RustWarp - Run Scratch projects faster',
};

async function auditEntrypointTitles(baseUrl) {
    const routes = Object.keys(EXPECTED_TITLES);
    const results = [];
    for (const route of routes) {
        const res = await fetch(`${baseUrl}${route}`, {redirect: 'follow'});
        const html = await res.text();
        const match = /<title>([^<]*)<\/title>/i.exec(html);
        const title = match ? match[1].trim() : null;
        results.push({
            route,
            finalUrl: res.url,
            status: res.status,
            title,
            cacheControl: res.headers.get('cache-control'),
            dip: res.headers.get('document-isolation-policy'),
            xContentTypeOptions: res.headers.get('x-content-type-options'),
            referrerPolicy: res.headers.get('referrer-policy'),
            // PR #102 replaced the bare `RustWarp` title with scratch-gui's per-document
            // titles (`web/webpack.config.cjs` `PAGE_TITLES`; upstream
            // webpack.config.js:188-222): `${APP_NAME} - ${default title}` for the
            // player, editor and fullscreen documents, `Embedded Project - RustWarp`
            // for the embed and `Addon Settings - RustWarp` for the addons document.
            pass: res.status === 200 && title === EXPECTED_TITLES[route],
        });
    }
    return results;
}

async function auditMainLoadWasmSwAndAbout(browser, baseUrl, timeoutMs) {
    const context = await browser.newContext({
        viewport: VIEWPORT,
        deviceScaleFactor: 1,
        locale: 'en-US',
    });
    const page = await context.newPage();
    await installUiAndVmObservers(page);
    const net = await attachCdpNetworkAndDiagnostics(context, page);

    let wasmAudit = null;
    let swAudit = null;
    let aboutWasmAudit = null;
    let menuBarTexts = [];
    let warmReloadAudit = null;
    let initialTitle = null;

    try {
        await page.goto(`${baseUrl}/`, {waitUntil: 'domcontentloaded', timeout: timeoutMs});
        initialTitle = await page.title();
        await waitForRustWarpReady(page, timeoutMs, {requireStage: true});
        // Give SW registration and background paint font prefetch a moment to settle.
        await page.waitForTimeout(1500);

        const swRes = await fetch(`${baseUrl}/sw.js`);
        const swHeaders = {
            status: swRes.status,
            cacheControl: swRes.headers.get('cache-control'),
            serviceWorkerAllowed: swRes.headers.get('service-worker-allowed'),
            contentType: swRes.headers.get('content-type'),
            contentLength: Number(swRes.headers.get('content-length') || 0),
        };

        const wasmGzResp = net.responses.find(r => /\.wasm\.gz(?:$|\?)/i.test(r.url));
        const rawWasmResp = net.responses.find(r => /\.wasm(?:$|\?)/i.test(r.url));
        const fontResps = net.responses.filter(r => /\/static\/fonts\/[^/]+\.ttf/i.test(r.url));

        let uncompressedWasmBytes = null;
        let fetchedWasmGzBytes = null;
        if (wasmGzResp) {
            const gzRes = await fetch(wasmGzResp.url);
            const gzBuf = Buffer.from(await gzRes.arrayBuffer());
            fetchedWasmGzBytes = gzBuf.byteLength;
            const rawWasmBuf = gunzipSync(gzBuf);
            uncompressedWasmBytes = rawWasmBuf.byteLength;

            // Verify PR #34 About modal strings compiled into the live deployed .wasm binary.
            const wasmLatin1 = rawWasmBuf.toString('utf8');
            const expectedRepo = 'github.com/rbstxt/rustwarp';
            const expectedEnDesc =
                'RustWarp is an independent project rewritten in Rust, compatible with TurboWarp and Scratch projects. RustWarp is not affiliated with, endorsed by, or sponsored by TurboWarp or Scratch.';
            const expectedEnLicense =
                'RustWarp is free software licensed under the GNU General Public License v3.0. This program comes with absolutely no warranty.';
            const expectedJaDesc =
                'RustWarp は Rust で再実装された独立プロジェクトであり、TurboWarp および Scratch のプロジェクトと互換性があります。RustWarp は TurboWarp または Scratch と提携・推奨・後援関係にはありません。';

            const hasRepo = wasmLatin1.includes(expectedRepo);
            const hasEnDesc = wasmLatin1.includes(expectedEnDesc);
            const hasEnLicense = wasmLatin1.includes(expectedEnLicense);
            const hasJaDesc = wasmLatin1.includes(expectedJaDesc);
            const aboutCopyContainsFork = [expectedEnDesc, expectedEnLicense, expectedJaDesc].some(s =>
                s.toLowerCase().includes('fork'),
            );
            const oldForkCopyPresent = /RustWarp is a (?:Rust )?fork of TurboWarp/i.test(wasmLatin1);

            aboutWasmAudit = {
                verifiedInLiveWasm: hasRepo && hasEnDesc && hasEnLicense && hasJaDesc && !aboutCopyContainsFork && !oldForkCopyPresent,
                hasRepo,
                hasEnDesc,
                hasEnLicense,
                hasJaDesc,
                oldForkCopyPresent,
                note: 'ModalKind::About copy verified in live decompressed .wasm binary; web menu bar currently links "RustWarp GitHub" directly without an About modal trigger button.',
            };
        }

        wasmAudit = {
            wasmGzUrl: wasmGzResp?.url ?? null,
            wasmGzStatus: wasmGzResp?.status ?? null,
            wasmGzContentType: wasmGzResp?.headers['content-type'] ?? null,
            wasmGzContentEncoding: wasmGzResp?.headers['content-encoding'] ?? null,
            wasmGzCacheControl: wasmGzResp?.headers['cache-control'] ?? null,
            wasmGzTransferBytes: wasmGzResp?.encodedDataLength ?? null,
            wasmGzBodyBytes: fetchedWasmGzBytes,
            wasmUncompressedBytes: uncompressedWasmBytes,
            rawWasmFallbackFetched: Boolean(rawWasmResp),
            decompressionStreamingSucceeded: Boolean(wasmGzResp && wasmGzResp.status === 200 && !rawWasmResp),
            under25MiBLimit: uncompressedWasmBytes !== null && uncompressedWasmBytes <= 26214400,
            backgroundFontsFetched: fontResps.length,
            backgroundFontHeaders: fontResps.slice(0, 2).map(summarizeResponse),
        };

        const swState = await page.evaluate(async () => {
            if (!('serviceWorker' in navigator)) return {supported: false};
            const reg = await navigator.serviceWorker.getRegistration('/');
            const ready = await Promise.race([
                navigator.serviceWorker.ready.then(r => ({
                    scope: r.scope,
                    activeState: r.active?.state ?? null,
                    scriptURL: r.active?.scriptURL ?? null,
                })),
                new Promise(resolve => setTimeout(() => resolve({timeout: true}), 5000)),
            ]);
            const cacheNames = await caches.keys();
            const cacheCounts = {};
            for (const name of cacheNames) {
                const c = await caches.open(name);
                const keys = await c.keys();
                cacheCounts[name] = keys.map(k => new URL(k.url).pathname);
            }
            return {
                supported: true,
                registrationScope: reg?.scope ?? null,
                ready,
                cacheNames,
                cacheCounts,
            };
        });

        swAudit = {
            headers: swHeaders,
            headerOptimizationNote:
                swHeaders.cacheControl && !/no-cache|max-age=0/i.test(swHeaders.cacheControl)
                    ? `/sw.js served with Cache-Control: ${swHeaders.cacheControl} (Cloudflare default overrides un-prefixed _headers rule; needs "! Cache-Control" detach directive)`
                    : 'Cache-Control already prevents stale SW caching',
            runtime: swState,
        };

        menuBarTexts = await page.evaluate(() =>
            Array.from(new Set((window.__rwLiveAudit?.fillTexts || []).map(x => x.text))),
        );

        const coldResponses = net.responses.map(summarizeResponse);
        const coldTransferBytes = net.totalEncodedBytes();
        const coldConsoleErrors = [...net.consoleErrors];
        const coldPageErrors = [...net.pageErrors];
        const coldPanics = [...net.panics];

        // Warm reload in same context to verify Service Worker intercepts & serves hashed assets from cache.
        const warmPage = await context.newPage();
        await installUiAndVmObservers(warmPage);
        const warmNet = await attachCdpNetworkAndDiagnostics(context, warmPage);
        try {
            await warmPage.goto(`${baseUrl}/`, {waitUntil: 'domcontentloaded', timeout: timeoutMs});
            await waitForRustWarpReady(warmPage, timeoutMs, {requireStage: true});
            await warmPage.waitForTimeout(600);
            const warmSwControlled = await warmPage.evaluate(() => Boolean(navigator.serviceWorker?.controller));
            const warmWasmResp = warmNet.responses.find(r => /\.wasm\.gz(?:$|\?)/i.test(r.url));
            const warmCacheNames = await warmPage.evaluate(async () => {
                const names = await caches.keys();
                const out = {};
                for (const name of names) {
                    const c = await caches.open(name);
                    out[name] = (await c.keys()).length;
                }
                return out;
            });
            warmReloadAudit = {
                swControlled: warmSwControlled,
                wasmGzFromServiceWorker: Boolean(warmWasmResp?.fromServiceWorker),
                wasmGzFromDiskCache: Boolean(warmWasmResp?.fromDiskCache),
                wasmGzSwBodyBytes: warmWasmResp?.fromServiceWorker ? warmWasmResp.encodedDataLength : 0,
                wasmGzNetworkBytes:
                    warmWasmResp && !warmWasmResp.fromServiceWorker && !warmWasmResp.fromDiskCache
                        ? warmWasmResp.encodedDataLength
                        : 0,
                networkTransferBytes: warmNet.networkTransferBytes(),
                swServedBytes: warmNet.swServedBytes(),
                cacheEntryCounts: warmCacheNames,
                consoleErrors: warmNet.consoleErrors,
                pageErrors: warmNet.pageErrors,
                panics: warmNet.panics,
            };
        } finally {
            await warmNet.detach();
            await warmPage.close();
        }

        return {
            initialTitle,
            coldTransferBytes,
            coldResponseCount: coldResponses.length,
            coldResponses,
            wasmAudit,
            swAudit,
            aboutWasmAudit,
            menuBarHasRustWarpGitHub: menuBarTexts.some(t => t.includes('RustWarp GitHub')),
            warmReloadAudit,
            consoleErrors: coldConsoleErrors,
            pageErrors: coldPageErrors,
            panics: coldPanics,
            pass:
                // `/` is the homepage (default project) since PR #102: `sync_document_title`
                // writes `RustWarp - Run Scratch projects faster` for the default title
                // (`project_page::document_title`, webpack.config.cjs `PAGE_TITLES`).
                initialTitle === 'RustWarp - Run Scratch projects faster' &&
                wasmAudit.decompressionStreamingSucceeded &&
                wasmAudit.under25MiBLimit &&
                aboutWasmAudit?.verifiedInLiveWasm &&
                menuBarTexts.some(t => t.includes('RustWarp GitHub')) &&
                swState?.ready?.activeState === 'activated' &&
                coldConsoleErrors.length === 0 &&
                coldPageErrors.length === 0 &&
                coldPanics.length === 0 &&
                warmReloadAudit.consoleErrors.length === 0 &&
                warmReloadAudit.pageErrors.length === 0,
        };
    } finally {
        await net.detach();
        await context.close();
    }
}

async function auditJapaneseLocaleZeroFlash(browser, baseUrl, timeoutMs) {
    const results = [];
    for (const variant of [
        {name: '?lang=ja', url: `${baseUrl}/?lang=ja`, localStorageInit: null},
        {name: "localStorage['tw:language']='ja'", url: `${baseUrl}/`, localStorageInit: {'tw:language': 'ja'}},
    ]) {
        const context = await browser.newContext({
            viewport: VIEWPORT,
            deviceScaleFactor: 1,
            locale: 'en-US',
        });
        const page = await context.newPage();
        await installUiAndVmObservers(page, variant.localStorageInit);
        const net = await attachCdpNetworkAndDiagnostics(context, page);
        try {
            await page.goto(variant.url, {waitUntil: 'domcontentloaded', timeout: timeoutMs});
            await waitForRustWarpReady(page, timeoutMs, {requireStage: true});
            await waitForFrames(page, 6);

            const jaResps = net.responses.filter(r => /\/static\/i18n\/ja\.rwi18n/i.test(r.url));
            const otherLocaleResps = net.responses.filter(
                r => /\/static\/i18n\//i.test(r.url) && !/ja\.rwi18n/i.test(r.url),
            );
            const texts = await page.evaluate(() => (window.__rwLiveAudit?.fillTexts || []).map(x => x.text));

            const jaKeywords = ['設定', 'ファイル', '編集', 'アドオン', '高度', 'コード', 'コスチューム', '音'];
            const enFlashLabels = new Set(['Settings', 'File', 'Edit', 'Addons', 'Advanced', 'Code', 'Costumes', 'Sounds']);

            const firstJaIdx = texts.findIndex(t => jaKeywords.some(k => t.includes(k)));
            const enLabelsBeforeJa = texts
                .slice(0, firstJaIdx === -1 ? texts.length : firstJaIdx)
                .filter(t => enFlashLabels.has(t.trim()));
            const enLabelsAnywhere = texts.filter(t => enFlashLabels.has(t.trim()));

            results.push({
                variant: variant.name,
                jaFetchCount: jaResps.length,
                otherLocaleFetchCount: otherLocaleResps.length,
                jaResponse: jaResps[0] ? summarizeResponse(jaResps[0]) : null,
                firstJaIndex: firstJaIdx,
                matchedJaKeywords: jaKeywords.filter(k => texts.some(t => t.includes(k))),
                enLabelsBeforeJa: Array.from(new Set(enLabelsBeforeJa)),
                enLabelsAnywhere: Array.from(new Set(enLabelsAnywhere)),
                zeroEnglishFlash: firstJaIdx >= 0 && enLabelsBeforeJa.length === 0 && enLabelsAnywhere.length === 0,
                consoleErrors: net.consoleErrors,
                pageErrors: net.pageErrors,
                panics: net.panics,
                pass:
                    jaResps.length === 1 &&
                    jaResps[0].status === 200 &&
                    otherLocaleResps.length === 0 &&
                    firstJaIdx >= 0 &&
                    enLabelsBeforeJa.length === 0 &&
                    enLabelsAnywhere.length === 0 &&
                    net.consoleErrors.length === 0 &&
                    net.pageErrors.length === 0 &&
                    net.panics.length === 0,
            });
        } finally {
            await net.detach();
            await context.close();
        }
    }
    return results;
}

// ============================================================================
// Part 1B — URL Parameter Modes & Real .sb3 Load/Execution
// ============================================================================

async function waitForProject104Loaded(page, timeoutMs) {
    await page.waitForFunction(
        () => {
            const targets = window.vm?.runtime?.targets || [];
            // Project 104 ("Weekend") has > 2 targets (Stage + multiple sprites).
            const nonDefault = targets.length > 2 || targets.some(t => !t.isStage && t.getName() !== 'Sprite1');
            return nonDefault;
        },
        null,
        {timeout: timeoutMs},
    );
    await waitForFrames(page, 6);
}

async function verifyUrlModesAndSb3(browser, baseUrl, publicSb3Url, timeoutMs, PNG) {
    const matrix = [];

    // Fetch project 104 metadata once to obtain a valid project_token for ?token= test.
    let project104Meta = null;
    try {
        const metaRes = await fetch('https://trampoline.turbowarp.org/api/projects/104');
        if (metaRes.ok) project104Meta = await metaRes.json();
    } catch {
        // Handled below if unavailable.
    }

    // 1. #104 (Editor + trampoline metadata + dynamic document.title + green flag)
    //    `web/index.html` (`/`) is the player-only homepage since PR #102
    //    (`web/routing.js`: `/#104` is the project page), so the editor form is
    //    `editor.html#104`.
    {
        const context = await browser.newContext({viewport: VIEWPORT, deviceScaleFactor: 1, locale: 'en-US'});
        const page = await context.newPage();
        await installUiAndVmObservers(page);
        const net = await attachCdpNetworkAndDiagnostics(context, page);
        try {
            await page.goto(`${baseUrl}/editor.html#104`, {waitUntil: 'domcontentloaded', timeout: timeoutMs});
            await waitForRustWarpReady(page, timeoutMs, {requireStage: true});
            await waitForProject104Loaded(page, timeoutMs);
            // Wait for title update from trampoline metadata.
            await page.waitForFunction(() => document.title.includes(' - RustWarp'), null, {timeout: 15000}).catch(() => {});
            const observedTitle = await page.title();
            await page.evaluate(() => window.vm?.greenFlag?.());
            await page.waitForTimeout(500);
            const stageCheck = await isStageCanvasNonBlank(page, PNG);
            const targetCount = await page.evaluate(() => window.vm?.runtime?.targets?.length ?? 0);
            const trampolineResp = net.responses.find(r => /trampoline\.turbowarp\.(?:org|xyz)\/api\/projects\/104/i.test(r.url));
            const projectJsonResp = net.responses.find(r => /projects\.scratch\.mit\.edu\/104/i.test(r.url));

            matrix.push({
                mode: '#104',
                url: `${baseUrl}/editor.html#104`,
                observedTitle,
                targetCount,
                trampolineStatus: trampolineResp?.status ?? null,
                projectJsonStatus: projectJsonResp?.status ?? null,
                stageNonBlank: stageCheck.ok,
                networkResponses: net.responses.length,
                consoleErrors: net.consoleErrors,
                pageErrors: net.pageErrors,
                panics: net.panics,
                pass:
                    observedTitle.endsWith(' - RustWarp') &&
                    observedTitle !== 'RustWarp' &&
                    targetCount > 2 &&
                    stageCheck.ok &&
                    trampolineResp?.status === 200 &&
                    projectJsonResp?.status === 200 &&
                    net.consoleErrors.length === 0 &&
                    net.pageErrors.length === 0 &&
                    net.panics.length === 0,
            });
        } finally {
            await net.detach();
            await context.close();
        }
    }

    // 2. ?project_url=<real public .sb3 URL>
    {
        // Same editor document as the `#104` check above (`?project_url=` is an editor
        // load path, not a player-page parameter).
        const targetUrl = `${baseUrl}/editor.html?project_url=${encodeURIComponent(publicSb3Url)}`;
        const context = await browser.newContext({viewport: VIEWPORT, deviceScaleFactor: 1, locale: 'en-US'});
        const page = await context.newPage();
        await installUiAndVmObservers(page);
        const net = await attachCdpNetworkAndDiagnostics(context, page);
        try {
            await page.goto(targetUrl, {waitUntil: 'domcontentloaded', timeout: timeoutMs});
            await waitForRustWarpReady(page, timeoutMs, {requireStage: true});
            await page.waitForFunction(() => window.__rwLiveAudit?.projectLoadedMs !== null, null, {timeout: timeoutMs});
            await waitForFrames(page, 6);
            const observedTitle = await page.title();
            const sb3Resp = net.responses.find(r => r.url === publicSb3Url);
            const targetNames = await page.evaluate(() =>
                (window.vm?.runtime?.targets || []).map(t => ({name: t.getName(), isStage: t.isStage})),
            );
            const stageCheck = await isStageCanvasNonBlank(page, PNG);

            matrix.push({
                mode: '?project_url=',
                url: targetUrl,
                observedTitle,
                sb3Status: sb3Resp?.status ?? null,
                sb3Bytes: sb3Resp?.encodedDataLength ?? null,
                targetNames,
                stageNonBlank: stageCheck.ok,
                networkResponses: net.responses.length,
                consoleErrors: net.consoleErrors,
                pageErrors: net.pageErrors,
                panics: net.panics,
                pass:
                    sb3Resp?.status === 200 &&
                    targetNames.length >= 2 &&
                    stageCheck.ok &&
                    net.consoleErrors.length === 0 &&
                    net.pageErrors.length === 0 &&
                    net.panics.length === 0,
            });
        } finally {
            await net.detach();
            await context.close();
        }
    }

    // 3. ?token=<real token from project 104>#104
    {
        const token = project104Meta?.project_token || 'test-token';
        const hasRealToken = Boolean(project104Meta?.project_token);
        const targetUrl = `${baseUrl}/editor.html?token=${encodeURIComponent(token)}#104`;
        const context = await browser.newContext({viewport: VIEWPORT, deviceScaleFactor: 1, locale: 'en-US'});
        const page = await context.newPage();
        await installUiAndVmObservers(page);
        const net = await attachCdpNetworkAndDiagnostics(context, page);
        try {
            await page.goto(targetUrl, {waitUntil: 'domcontentloaded', timeout: timeoutMs});
            await waitForRustWarpReady(page, timeoutMs, {requireStage: true});
            if (hasRealToken) {
                await waitForProject104Loaded(page, timeoutMs);
                await page.waitForFunction(() => document.title.includes(' - RustWarp'), null, {timeout: 10000}).catch(() => {});
            } else {
                await page.waitForTimeout(2000);
            }
            const observedTitle = await page.title();
            const projectReq = net.responses.find(r => /projects\.scratch\.mit\.edu\/104/i.test(r.url));
            const forwardedToken = projectReq ? new URL(projectReq.url).searchParams.get('token') : null;
            const targetCount = await page.evaluate(() => window.vm?.runtime?.targets?.length ?? 0);

            matrix.push({
                mode: '?token=',
                url: `${baseUrl}/editor.html?token=<redacted>#104`,
                usedRealToken: hasRealToken,
                observedTitle,
                tokenForwardedExact: forwardedToken === token,
                projectJsonStatus: projectReq?.status ?? null,
                targetCount,
                networkResponses: net.responses.length,
                consoleErrors: net.consoleErrors,
                pageErrors: net.pageErrors,
                panics: net.panics,
                pass:
                    forwardedToken === token &&
                    (!hasRealToken || (projectReq?.status === 200 && targetCount > 2)) &&
                    net.consoleErrors.length === 0 &&
                    net.pageErrors.length === 0 &&
                    net.panics.length === 0,
            });
        } finally {
            await net.detach();
            await context.close();
        }
    }

    // 4. /embed#104
    {
        const targetUrl = `${baseUrl}/embed#104`;
        const context = await browser.newContext({viewport: VIEWPORT, deviceScaleFactor: 1, locale: 'en-US'});
        const page = await context.newPage();
        await installUiAndVmObservers(page);
        const net = await attachCdpNetworkAndDiagnostics(context, page);
        try {
            await page.goto(targetUrl, {waitUntil: 'domcontentloaded', timeout: timeoutMs});
            await waitForRustWarpReady(page, timeoutMs, {requireStage: true});
            await waitForProject104Loaded(page, timeoutMs);
            await page.waitForTimeout(500);
            const observedTitle = await page.title();
            const stageBounds = await page.evaluate(() => {
                const s = document.getElementById('stage-canvas');
                const r = s?.getBoundingClientRect();
                return r ? {width: Math.round(r.width), height: Math.round(r.height)} : null;
            });
            const stageCheck = await isStageCanvasNonBlank(page, PNG);
            const targetCount = await page.evaluate(() => window.vm?.runtime?.targets?.length ?? 0);

            matrix.push({
                mode: '/embed#104',
                url: targetUrl,
                observedTitle,
                stageBounds,
                stageNonBlank: stageCheck.ok,
                targetCount,
                networkResponses: net.responses.length,
                consoleErrors: net.consoleErrors,
                pageErrors: net.pageErrors,
                panics: net.panics,
                pass:
                    Boolean(stageBounds && stageBounds.width > 300 && stageBounds.height > 200) &&
                    stageCheck.ok &&
                    targetCount > 2 &&
                    net.consoleErrors.length === 0 &&
                    net.pageErrors.length === 0 &&
                    net.panics.length === 0,
            });
        } finally {
            await net.detach();
            await context.close();
        }
    }

    // 5. /?player=1#104 (Player Mode: tw-project-input, metadata, stage, footer branding)
    {
        const targetUrl = `${baseUrl}/?player=1#104`;
        const context = await browser.newContext({viewport: VIEWPORT, deviceScaleFactor: 1, locale: 'en-US'});
        const page = await context.newPage();
        await installUiAndVmObservers(page);
        const net = await attachCdpNetworkAndDiagnostics(context, page);
        try {
            await page.goto(targetUrl, {waitUntil: 'domcontentloaded', timeout: timeoutMs});
            await waitForRustWarpReady(page, timeoutMs, {requireStage: true});
            await waitForProject104Loaded(page, timeoutMs);
            await page.waitForFunction(() => document.title.includes(' - RustWarp'), null, {timeout: 15000}).catch(() => {});
            await waitForFrames(page, 8);

            // Scroll down so player footer + metadata render into fillTexts telemetry.
            await page.mouse.move(640, 400);
            await page.mouse.wheel(0, 900);
            await waitForFrames(page, 6);

            const observedTitle = await page.title();
            const texts = await page.evaluate(() =>
                Array.from(new Set((window.__rwLiveAudit?.fillTexts || []).map(x => x.text))),
            );
            const stageCheck = await isStageCanvasNonBlank(page, PNG);
            const hasSeeInside = texts.some(t => /See inside/i.test(t));
            const hasMetadata = texts.some(t => /Weekend|andresmh|Toscaninis|Notes and Credits/i.test(t));
            const hasFooterDisclaimer = texts.some(t => /RustWarp is not affiliated/i.test(t));

            matrix.push({
                mode: '/?player=1#104',
                url: targetUrl,
                observedTitle,
                hasSeeInside,
                hasMetadata,
                hasFooterDisclaimer,
                stageNonBlank: stageCheck.ok,
                networkResponses: net.responses.length,
                consoleErrors: net.consoleErrors,
                pageErrors: net.pageErrors,
                panics: net.panics,
                pass:
                    observedTitle.endsWith(' - RustWarp') &&
                    hasSeeInside &&
                    hasMetadata &&
                    stageCheck.ok &&
                    net.consoleErrors.length === 0 &&
                    net.pageErrors.length === 0 &&
                    net.panics.length === 0,
            });
        } finally {
            await net.detach();
            await context.close();
        }
    }

    // 6. Local real .sb3 (blocks + sprite + WAV sound) upload via #project-file + Green Flag execution
    {
        const sb3Buf = buildExecutableSb3();
        const context = await browser.newContext({viewport: VIEWPORT, deviceScaleFactor: 1, locale: 'en-US'});
        const page = await context.newPage();
        await installUiAndVmObservers(page);
        const net = await attachCdpNetworkAndDiagnostics(context, page);
        try {
            // `#project-file` exists in every shell, but the load path under test is the
            // editor's, and `/` is the player homepage since PR #102 (`web/routing.js`).
            await page.goto(`${baseUrl}/editor.html`, {waitUntil: 'domcontentloaded', timeout: timeoutMs});
            await waitForRustWarpReady(page, timeoutMs, {requireStage: true});

            await page.evaluate(() => {
                window.__rwLiveAudit.sb3Loaded = false;
                window.vm.runtime.once('PROJECT_LOADED', () => {
                    window.__rwLiveAudit.sb3Loaded = true;
                });
            });

            await page.locator('#project-file').setInputFiles({
                name: 'live-verify-runner.sb3',
                mimeType: 'application/x.scratch.sb3',
                buffer: sb3Buf,
            });

            await page.waitForFunction(() => window.__rwLiveAudit.sb3Loaded === true, null, {timeout: timeoutMs});
            await waitForFrames(page, 6);

            const beforeExec = await page.evaluate(() => {
                const targets = window.vm.runtime.targets;
                const stage = targets.find(t => t.isStage);
                const runner = targets.find(t => !t.isStage && t.getName() === 'Runner');
                return {
                    hasRunner: Boolean(runner),
                    blockCount: runner ? Object.keys(runner.blocks._blocks || {}).length : 0,
                    soundCount: runner ? runner.sprite.sounds.length : 0,
                    x: runner?.x ?? null,
                    score: stage?.variables?.var_score?.value ?? null,
                };
            });

            // Trigger Green Flag through the real host bridge (`window.rustwarpHost.send` / `vm.greenFlag`).
            await page.evaluate(() => {
                window.vm.greenFlag();
            });
            await page.waitForTimeout(400);

            const afterExec = await page.evaluate(() => {
                const targets = window.vm.runtime.targets;
                const stage = targets.find(t => t.isStage);
                const runner = targets.find(t => !t.isStage && t.getName() === 'Runner');
                return {
                    x: runner?.x ?? null,
                    score: stage?.variables?.var_score?.value ?? null,
                };
            });

            const observedTitle = await page.title();
            const stageCheck = await isStageCanvasNonBlank(page, PNG);

            matrix.push({
                mode: 'Local .sb3 upload + Green Flag',
                url: `${baseUrl}/editor.html (via #project-file)`,
                observedTitle,
                sb3Bytes: sb3Buf.byteLength,
                beforeExec,
                afterExec,
                stageNonBlank: stageCheck.ok,
                networkResponses: net.responses.length,
                consoleErrors: net.consoleErrors,
                pageErrors: net.pageErrors,
                panics: net.panics,
                pass:
                    beforeExec.hasRunner &&
                    beforeExec.blockCount >= 5 &&
                    beforeExec.soundCount === 1 &&
                    beforeExec.x === 0 &&
                    beforeExec.score === 0 &&
                    afterExec.x === 42 &&
                    afterExec.score === 7 &&
                    stageCheck.ok &&
                    net.consoleErrors.length === 0 &&
                    net.pageErrors.length === 0 &&
                    net.panics.length === 0,
            });
        } finally {
            await net.detach();
            await context.close();
        }
    }

    return matrix;
}

// ============================================================================
// Part 2 — Sequential Cold & Warm Load Benchmark (RustWarp vs TurboWarp)
// ============================================================================

async function measureBenchmarkVisit(context, url, kind, {expectProject104, timeoutMs}) {
    const page = await context.newPage();
    await installUiAndVmObservers(page);
    const net = await attachCdpNetworkAndDiagnostics(context, page);

    try {
        await page.goto(url, {waitUntil: 'domcontentloaded', timeout: timeoutMs});
        const editorReadyMs = kind === 'rustwarp'
            ? await waitForRustWarpReady(page, timeoutMs, {requireStage: true})
            : await waitForTurboWarpReady(page, timeoutMs);

        let projectLoadedMs = null;
        if (expectProject104) {
            if (kind === 'rustwarp') {
                await waitForProject104Loaded(page, timeoutMs);
                projectLoadedMs = await page.evaluate(() =>
                    Math.max(window.__rwLiveAudit?.projectLoadedMs ?? 0, performance.now()),
                );
            } else {
                // TurboWarp hides its loader overlay once #104 is loaded and rendered.
                projectLoadedMs = editorReadyMs;
            }
        }

        const perf = await page.evaluate(() => {
            const paints = performance.getEntriesByType('paint');
            const fp = paints.find(e => e.name === 'first-paint')?.startTime ?? null;
            const fcp = paints.find(e => e.name === 'first-contentful-paint')?.startTime ?? null;
            const nav = performance.getEntriesByType('navigation')[0];
            return {
                domContentLoadedMs: nav ? +nav.domContentLoadedEventEnd.toFixed(1) : null,
                firstPaintMs: fp === null ? null : +fp.toFixed(1),
                fcpMs: fcp === null ? null : +fcp.toFixed(1),
            };
        });

        const wasmGzResp = net.responses.find(r => /\.wasm\.gz(?:$|\?)/i.test(r.url));
        const networkTransferBytes = net.networkTransferBytes();
        const swServedBytes = net.swServedBytes();
        const wasmGzNetworkBytes = wasmGzResp
            ? (wasmGzResp.fromServiceWorker || wasmGzResp.fromDiskCache ? 0 : Math.max(0, wasmGzResp.encodedDataLength || 0))
            : null;

        return {
            domContentLoadedMs: perf.domContentLoadedMs,
            firstPaintMs: perf.firstPaintMs,
            fcpMs: perf.fcpMs,
            editorReadyMs: +editorReadyMs.toFixed(1),
            projectLoadedMs: projectLoadedMs === null ? null : +projectLoadedMs.toFixed(1),
            networkTransferBytes,
            networkTransferKB: +(networkTransferBytes / 1024).toFixed(1),
            swServedBytes,
            swServedKB: +(swServedBytes / 1024).toFixed(1),
            wasmGzTransferBytes: wasmGzNetworkBytes,
            wasmGzFromSw: wasmGzResp ? Boolean(wasmGzResp.fromServiceWorker) : null,
            responseCount: net.responses.length,
            errors: [...net.consoleErrors, ...net.pageErrors],
        };
    } finally {
        await net.detach();
        await page.close();
    }
}

function median(values) {
    const valid = values.filter(v => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b);
    if (valid.length === 0) return null;
    const mid = Math.floor(valid.length / 2);
    return valid.length % 2 === 1 ? valid[mid] : +((valid[mid - 1] + valid[mid]) / 2).toFixed(1);
}

function summarizeBenchmarkRuns(runs) {
    const fields = [
        'domContentLoadedMs',
        'firstPaintMs',
        'fcpMs',
        'editorReadyMs',
        'projectLoadedMs',
        'networkTransferBytes',
        'networkTransferKB',
        'swServedBytes',
        'swServedKB',
        'wasmGzTransferBytes',
        'responseCount',
    ];
    const out = {};
    for (const f of fields) out[f] = median(runs.map(r => r[f]));
    out.errorCount = runs.reduce((acc, r) => acc + r.errors.length, 0);
    return out;
}

async function runBenchmarkScenario(browser, label, kind, url, {expectProject104, runs, timeoutMs}) {
    const coldRuns = [];
    const warmRuns = [];

    for (let i = 0; i < runs; i++) {
        // Strictly sequential: fresh BrowserContext for Cold -> brief settle -> Warm in same context -> close.
        const context = await browser.newContext({
            viewport: VIEWPORT,
            deviceScaleFactor: 1,
            locale: 'en-US',
        });
        try {
            const cold = await measureBenchmarkVisit(context, url, kind, {expectProject104, timeoutMs});
            coldRuns.push(cold);

            // Allow Service Worker activation & Cache Storage writes to settle before warm reload.
            await new Promise(r => setTimeout(r, 800));

            const warm = await measureBenchmarkVisit(context, url, kind, {expectProject104, timeoutMs});
            warmRuns.push(warm);
        } finally {
            await context.close();
        }
    }

    const coldMedian = summarizeBenchmarkRuns(coldRuns);
    const warmMedian = summarizeBenchmarkRuns(warmRuns);
    const readySpeedup =
        coldMedian.editorReadyMs && warmMedian.editorReadyMs
            ? +(coldMedian.editorReadyMs / warmMedian.editorReadyMs).toFixed(2)
            : null;
    const projectSpeedup =
        coldMedian.projectLoadedMs && warmMedian.projectLoadedMs
            ? +(coldMedian.projectLoadedMs / warmMedian.projectLoadedMs).toFixed(2)
            : null;

    return {
        label,
        kind,
        url,
        runs,
        cold: {median: coldMedian, runs: coldRuns},
        warm: {median: warmMedian, runs: warmRuns},
        warmSpeedup: {editorReady: readySpeedup, projectLoaded: projectSpeedup},
    };
}

// ============================================================================
// Main Runner
// ============================================================================

async function main() {
    const opts = parseArgs(process.argv.slice(2));
    const {playwright, pngjs} = loadDeps();
    const {chromium} = playwright;
    const PNG = pngjs?.PNG ?? null;

    const gpuArgs = opts.swiftshader
        ? ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--enable-unsafe-webgpu']
        : ['--enable-unsafe-swiftshader', '--enable-unsafe-webgpu'];

    const browser = await chromium.launch({
        channel: 'chromium',
        executablePath: process.env.CHROMIUM_PATH,
        headless: true,
        args: gpuArgs,
    });

    const report = {
        timestamp: new Date().toISOString(),
        baseUrl: opts.baseUrl,
        refUrl: opts.refUrl,
        runsPerBenchmark: opts.runs,
        part1: null,
        part2: null,
    };

    try {
        if (!opts.skipVerify) {
            console.error('[1/4] Auditing HTML entrypoint titles & headers...');
            const entrypointTitles = await auditEntrypointTitles(opts.baseUrl);

            console.error('[2/4] Auditing live /, slim .wasm.gz, Service Worker, warm reload, and About copy...');
            const mainLoad = await auditMainLoadWasmSwAndAbout(browser, opts.baseUrl, opts.timeoutMs);

            console.error('[3/4] Auditing Japanese locale (ja.rwi18n single fetch + zero English flash)...');
            const japaneseLocale = await auditJapaneseLocaleZeroFlash(browser, opts.baseUrl, opts.timeoutMs);

            console.error('[4/4] Verifying URL parameter modes & real .sb3 load/execution...');
            const urlModesAndSb3 = await verifyUrlModesAndSb3(
                browser,
                opts.baseUrl,
                opts.publicSb3Url,
                opts.timeoutMs,
                PNG,
            );

            report.part1 = {
                entrypointTitles,
                mainLoad,
                japaneseLocale,
                urlModesAndSb3,
            };
        }

        if (!opts.skipBench) {
            const scenarios = [
                {
                    label: 'RustWarp /editor',
                    kind: 'rustwarp',
                    url: `${opts.baseUrl}/editor`,
                    expectProject104: false,
                },
                {
                    label: 'TurboWarp /editor',
                    kind: 'turbowarp',
                    url: `${opts.refUrl}/editor`,
                    expectProject104: false,
                },
                {
                    // `/#104` is the project page since PR #102 (`web/routing.js`); the
                    // editor form is `/editor.html#104` (Pages canonicalises the path).
                    label: 'RustWarp #104 (editor)',
                    kind: 'rustwarp',
                    url: `${opts.baseUrl}/editor.html#104`,
                    expectProject104: true,
                },
                {
                    label: 'TurboWarp /editor#104',
                    kind: 'turbowarp',
                    url: `${opts.refUrl}/editor#104`,
                    expectProject104: true,
                },
                {
                    label: 'RustWarp /?player=1#104',
                    kind: 'rustwarp',
                    url: `${opts.baseUrl}/?player=1#104`,
                    expectProject104: true,
                },
                {
                    label: 'TurboWarp /#104 (player)',
                    kind: 'turbowarp',
                    url: `${opts.refUrl}/#104`,
                    expectProject104: true,
                },
            ];

            const benchResults = [];
            for (const s of scenarios) {
                console.error(`[bench] Running ${opts.runs}x Cold+Warm for ${s.label} (${s.url})...`);
                benchResults.push(
                    await runBenchmarkScenario(browser, s.label, s.kind, s.url, {
                        expectProject104: s.expectProject104,
                        runs: opts.runs,
                        timeoutMs: opts.timeoutMs,
                    }),
                );
            }
            report.part2 = {scenarios: benchResults};
        }
    } finally {
        await browser.close();
    }

    if (opts.jsonOut) {
        await writeFile(opts.jsonOut, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    }

    console.log(JSON.stringify(report, null, 2));

    // Exit non-zero if any Part 1 verification failed.
    if (report.part1) {
        const allOk =
            report.part1.entrypointTitles.every(r => r.pass) &&
            report.part1.mainLoad.pass &&
            report.part1.japaneseLocale.every(r => r.pass) &&
            report.part1.urlModesAndSb3.every(r => r.pass);
        if (!allOk) process.exitCode = 1;
    }
}

main().catch(err => {
    console.error('[verify_live_prod] FATAL:', err);
    process.exit(1);
});
