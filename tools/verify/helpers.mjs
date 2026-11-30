import { mkdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const VERIFY_DIR = dirname(fileURLToPath(import.meta.url));
export const PROJECT_ROOT = resolve(VERIFY_DIR, '../..');
export const REPO_ROOT = PROJECT_ROOT;
export const DEFAULT_BUILD_DIR = process.env.RUSTWARP_BUILD_DIR
    ? resolve(process.env.RUSTWARP_BUILD_DIR)
    : join(PROJECT_ROOT, 'web/dist');
export const DEFAULT_REF_BUILD_DIR = process.env.TURBOWARP_BUILD_DIR
    ? resolve(process.env.TURBOWARP_BUILD_DIR)
    : join(PROJECT_ROOT, 'tools/pixeldiff/out/scratch-gui/build');
export const DEFAULT_OUT_DIR = process.env.VERIFY_OUT_DIR
    ? resolve(process.env.VERIFY_OUT_DIR)
    : join(VERIFY_DIR, 'out');
export const SOMATO_SB3_PATH = process.env.SOMATO_SB3_PATH
    ? resolve(process.env.SOMATO_SB3_PATH)
    : null;

const requireFromPixeldiff = createRequire(new URL('../pixeldiff/package.json', import.meta.url));
export const { chromium } = requireFromPixeldiff('playwright');
export const { PNG } = requireFromPixeldiff('pngjs');

export const VIEWPORT = { width: 1280, height: 720 };

/**
 * The editor document, relative to a site root.
 *
 * `web/index.html` (`/`) is the player-only homepage since PR #102
 * (`web/routing.js` — `/` homepage, `/editor` editor; `web/webpack.config.cjs` emits both
 * `index.html` and `editor.html` from the same shell). Cloudflare Pages serves the editor at
 * `/editor` and 308-canonicalises `/editor.html` to it, while the static servers these harnesses
 * use (`tools/pixeldiff/static-site.mjs` and the CI `serve.py`) only answer the real file. So
 * every harness that wants the editor appends `editor.html` to the site root; `/`, `?player=1`,
 * `?embed`, `?fullscreen` and `addons.html` stay exactly as they were.
 */
export const EDITOR_PAGE = 'editor.html';

/** `editor.html` resolved against a `withStaticSite` root, optionally with a search string. */
export function editorUrl(baseUrl, search = '') {
    const url = new URL(EDITOR_PAGE, baseUrl);
    if (search) {
        for (const [key, value] of new URLSearchParams(search.replace(/^\?/, ''))) {
            url.searchParams.set(key, value);
        }
    }
    return url.href;
}

export function getChromiumLaunchOptions({ webgl2Only = false, extraArgs = [] } = {}) {
    const envGpuArgs = (process.env.VERIFY_GPU_ARGS ?? process.env.SMOKE_GPU_ARGS ?? '')
        .split(/\s+/)
        .filter(Boolean);
    let args;
    if (envGpuArgs.length > 0) {
        args = [...envGpuArgs];
        if (webgl2Only) {
            args = args.filter(flag => !flag.includes('webgpu') && !flag.toLowerCase().includes('vulkan'));
            args.push('--disable-webgpu');
        }
    } else {
        args = ['--enable-unsafe-swiftshader'];
        if (webgl2Only) {
            args.push('--disable-webgpu');
        } else {
            args.push('--enable-unsafe-webgpu');
        }
    }
    for (const flag of extraArgs) {
        if (!args.includes(flag)) args.push(flag);
    }
    const opts = {
        channel: 'chromium',
        args,
    };
    if (process.env.CHROMIUM_PATH) {
        opts.executablePath = process.env.CHROMIUM_PATH;
    }
    return opts;
}

export async function launchChromium(options = {}) {
    return chromium.launch(getChromiumLaunchOptions(options));
}

export function installTelemetryScript({ disableWebGPU = false, localStorageInit = null } = {}) {
    return ({ disableWebGPU: noGpu, localStorageInit: ls }) => {
        if (noGpu) {
            try {
                Object.defineProperty(Navigator.prototype, 'gpu', {
                    configurable: true,
                    get: () => undefined,
                });
            } catch {
                // ignore
            }
        }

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

        const fillTexts = [];
        let fragments = [];
        const flushLine = () => {
            if (fragments.length === 0) return;
            const { font, x, y, t } = fragments[0];
            const text = fragments.sort((a, b) => a.x - b.x).map(entry => entry.text).join(' ');
            fillTexts.push({ text, font, x, y, t });
            fragments = [];
        };
        const state = {
            get fillTexts() {
                flushLine();
                return fillTexts;
            },
            measureTexts: [],
            gpuSubmits: 0,
            webglDraws: 0,
            contextTypes: {},
            contextLost: 0,
            svgBlobCreations: [],
            recordingHydrations: false,
            midPlaybackSvgBlobs: 0,
        };
        window.__rwVerify = state;

        // Track WebGPU submits
        if (typeof GPUQueue !== 'undefined' && GPUQueue.prototype && !GPUQueue.prototype.__rwPatched) {
            const origSubmit = GPUQueue.prototype.submit;
            GPUQueue.prototype.submit = function (...args) {
                state.gpuSubmits++;
                return origSubmit.apply(this, args);
            };
            GPUQueue.prototype.__rwPatched = true;
        }

        // Track canvas context creation & webglcontextlost
        const origGetContext = HTMLCanvasElement.prototype.getContext;
        HTMLCanvasElement.prototype.getContext = function (type, ...rest) {
            const ctx = origGetContext.call(this, type, ...rest);
            if (ctx && (this.id === 'rustwarp-canvas' || this.id === 'stage-canvas')) {
                state.contextTypes[this.id] = type;
                if (!this.__rwLostListener && (type === 'webgl' || type === 'webgl2')) {
                    this.__rwLostListener = true;
                    this.addEventListener('webglcontextlost', () => {
                        state.contextLost++;
                    });
                }
            }
            return ctx;
        };

        // Track 2D text measurement and drawing used by rw_theme::text::web
        const origFillText = CanvasRenderingContext2D.prototype.fillText;
        CanvasRenderingContext2D.prototype.fillText = function (text, x, y, ...rest) {
            if (typeof text === 'string' && text.length > 0) {
                const canvas = this.canvas;
                const font = this.font;
                const previous = fragments.at(-1);
                if (previous && (previous.canvas !== canvas || previous.font !== font ||
                    previous.y !== y || previous.x >= x)) {
                    flushLine();
                }
                if (fillTexts.length < 12000) {
                    fragments.push({ canvas, text, font, x, y, t: performance.now() });
                }
            }
            return origFillText.call(this, text, x, y, ...rest);
        };
        // A readback ends a tile. Later tiles can reuse the same canvas and baseline.
        const origGetImageData = CanvasRenderingContext2D.prototype.getImageData;
        CanvasRenderingContext2D.prototype.getImageData = function (...args) {
            flushLine();
            return origGetImageData.apply(this, args);
        };

        const origMeasureText = CanvasRenderingContext2D.prototype.measureText;
        CanvasRenderingContext2D.prototype.measureText = function (text) {
            const m = origMeasureText.call(this, text);
            if (typeof text === 'string' && text.length > 0 && state.measureTexts.length < 12000) {
                state.measureTexts.push({ text, font: this.font, width: m.width, t: performance.now() });
            }
            return m;
        };

        // Track SVG Blob URL creations (used by fast-svg-skin hydration)
        const origCreateObjectURL = URL.createObjectURL.bind(URL);
        URL.createObjectURL = function (obj) {
            if (obj && typeof obj === 'object' && obj.type === 'image/svg+xml') {
                const t = performance.now();
                if (state.svgBlobCreations.length < 2000) {
                    state.svgBlobCreations.push(t);
                }
                if (state.recordingHydrations) {
                    state.midPlaybackSvgBlobs++;
                }
            }
            return origCreateObjectURL(obj);
        };
    };
}

export async function createConfiguredContext(browser, { disableWebGPU = false, localStorageInit = null, acceptDownloads = true } = {}) {
    const context = await browser.newContext({
        viewport: VIEWPORT,
        deviceScaleFactor: 1,
        locale: 'en',
        timezoneId: 'UTC',
        colorScheme: 'light',
        serviceWorkers: 'block',
        acceptDownloads,
    });
    await context.addInitScript(installTelemetryScript(), { disableWebGPU, localStorageInit });
    return context;
}

export function attachPageDiagnostics(page) {
    const diag = {
        consoleErrors: [],
        pageErrors: [],
        http404s: [],
        favicon404s: [],
    };
    page.on('console', msg => {
        if (msg.type() === 'error') {
            diag.consoleErrors.push(msg.text());
        }
    });
    page.on('pageerror', err => {
        diag.pageErrors.push(String(err?.stack || err?.message || err));
    });
    page.on('response', res => {
        if (res.status() === 404) {
            const url = res.url();
            diag.http404s.push(url);
            if (url.endsWith('/favicon.ico') || url.includes('favicon.ico')) {
                diag.favicon404s.push(url);
            }
        }
    });
    return diag;
}

export async function waitForFrames(page, count = 4) {
    await page.evaluate(n => new Promise(resolve => {
        let left = n;
        const step = () => {
            if (--left <= 0) resolve();
            else requestAnimationFrame(step);
        };
        requestAnimationFrame(step);
    }), count);
}

export async function waitForEditorReady(page, timeout = 20000) {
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

export async function waitForAddonsCanvasReady(page, timeout = 15000) {
    await page.waitForFunction(() => {
        const canvas = document.getElementById('rustwarp-canvas');
        return Boolean(canvas && canvas.width > 0 && canvas.height > 0);
    }, null, { timeout });
    await waitForFrames(page, 6);
    await page.waitForTimeout(350);
}

// ---------------------------------------------------------------------------
// Screenshot capture that survives a stalled compositor.
//
// On integration dde28c3 (Verify 46147554222) `Verify Extras (b4)` died fatally at
// `verify_b4_extras.mjs` check 3a with `page.screenshot: Timeout 30000ms exceeded`
// ("waiting for fonts to load... fonts loaded"): the paint editor had a selected
// vector shape, and Chromium's full-surface copy never completed under SwiftShader.
// The same stall is reproducible across runs (46145461120, 46145697964,
// 46146574926) and batch9 `b9_settings_modal_dark_and_uploads` hit it too.
//
// The capture path here:
//   1. Playwright `page.screenshot` with CSS animations disabled and a short timeout.
//   2. One retry through CDP `Page.captureScreenshot` (same clip / surface).
//   3. On total failure, collect frame/canvas diagnostics and throw a
//      `ScreenshotTimeoutError` so the *check* fails instead of the whole file.
// Callers that only inspect a sub-rect should pass `clip` so the readback stays
// small (the stall scales with the surface area copied).
// ---------------------------------------------------------------------------
export class ScreenshotTimeoutError extends Error {
    constructor(message, { diagnostics = null, attempts = [], clip = null } = {}) {
        super(message);
        this.name = 'ScreenshotTimeoutError';
        this.diagnostics = diagnostics;
        this.attempts = attempts;
        this.clip = clip;
    }
}

function withHardTimeout(promise, ms, label) {
    let timer = null;
    return Promise.race([
        promise,
        new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
        }),
    ]).finally(() => {
        if (timer !== null) clearTimeout(timer);
    });
}

export async function collectFrameDiagnostics(page, { sampleMs = 300 } = {}) {
    const base = { url: page.url() };
    try {
        const frame = await withHardTimeout(
            page.evaluate(async ms => {
                const times = [];
                const start = performance.now();
                await new Promise(resolve => {
                    let done = false;
                    const finish = () => {
                        if (!done) {
                            done = true;
                            resolve();
                        }
                    };
                    const step = now => {
                        times.push(now);
                        if (now - start >= ms) finish();
                        else requestAnimationFrame(step);
                    };
                    requestAnimationFrame(step);
                    // If rAF itself is stalled, resolve late rather than hang the probe.
                    setTimeout(finish, ms + 750);
                });
                let maxGap = 0;
                for (let i = 1; i < times.length; i++) {
                    maxGap = Math.max(maxGap, times[i] - times[i - 1]);
                }
                const elapsed = times.length > 1 ? (times[times.length - 1] - times[0]) / 1000 : 0;
                const canvas = document.getElementById('rustwarp-canvas');
                return {
                    rafFrames: Math.max(0, times.length - 1),
                    rafFps: elapsed > 0 ? (times.length - 1) / elapsed : 0,
                    rafMaxGapMs: maxGap,
                    visibility: document.visibilityState,
                    fontsStatus: document.fonts?.status ?? null,
                    rustwarpCanvas: canvas
                        ? { width: canvas.width, height: canvas.height, cssWidth: canvas.clientWidth, cssHeight: canvas.clientHeight }
                        : null,
                    canvases: [...document.querySelectorAll('canvas')].map(c => ({
                        id: c.id,
                        width: c.width,
                        height: c.height,
                        cssWidth: c.clientWidth,
                        cssHeight: c.clientHeight,
                    })),
                    contextLost: window.__rwVerify?.contextLost ?? null,
                    contextTypes: window.__rwVerify?.contextTypes ?? {},
                };
            }, sampleMs),
            4000,
            'frame diagnostics'
        );
        return { ...base, ...frame };
    } catch (err) {
        return { ...base, error: String(err?.message || err) };
    }
}

async function cdpScreenshot(page, { clip = null, timeout = 15000 } = {}) {
    const client = await page.context().newCDPSession(page);
    try {
        const params = {
            format: 'png',
            fromSurface: true,
            captureBeyondViewport: false,
        };
        if (clip) {
            params.clip = {
                x: clip.x,
                y: clip.y,
                width: clip.w,
                height: clip.h,
                scale: 1,
            };
        }
        const result = await withHardTimeout(
            client.send('Page.captureScreenshot', params),
            timeout,
            'Page.captureScreenshot'
        );
        return Buffer.from(result.data, 'base64');
    } finally {
        await client.detach().catch(() => {});
    }
}

export async function capturePngSafe(
    page,
    { savePath = null, clip = null, timeout = 15000, scale = 'css', animations = 'disabled', retries = 1 } = {}
) {
    const attempts = [];
    let buf = null;
    for (let attempt = 0; attempt <= retries && !buf; attempt++) {
        const t0 = Date.now();
        const method = attempt === 0 ? 'playwright' : 'cdp';
        try {
            if (attempt === 0) {
                buf = await page.screenshot({
                    type: 'png',
                    scale,
                    animations,
                    caret: 'hide',
                    timeout,
                    ...(clip ? { clip } : {}),
                });
            } else {
                buf = await cdpScreenshot(page, { clip, timeout });
            }
            attempts.push({ method, ok: true, ms: Date.now() - t0 });
        } catch (err) {
            attempts.push({ method, ok: false, ms: Date.now() - t0, error: String(err?.message || err) });
            if (attempt === retries) {
                const diagnostics = await collectFrameDiagnostics(page);
                throw new ScreenshotTimeoutError(
                    `screenshot failed after ${attempts.length} attempt(s): ${err?.message || err}`,
                    { diagnostics, attempts, clip }
                );
            }
        }
    }
    if (savePath) {
        await mkdir(join(savePath, '..'), { recursive: true });
        await writeFile(savePath, buf);
    }
    return PNG.sync.read(buf);
}

export async function capturePng(page, savePath = null, options = {}) {
    return capturePngSafe(page, { savePath, ...options });
}

export function getPixel(png, x, y) {
    const ix = Math.max(0, Math.min(png.width - 1, Math.round(x)));
    const iy = Math.max(0, Math.min(png.height - 1, Math.round(y)));
    const idx = (iy * png.width + ix) * 4;
    return [png.data[idx], png.data[idx + 1], png.data[idx + 2], png.data[idx + 3]];
}

export async function scanSmallSpriteInfoRow(page, png, stage, cardTop) {
    // scratch-gui components/sprite-info/sprite-info.jsx:161-173 renders only X and Y on row 2.
    // sprite-info.css:6,15-21, forms/label.css:20-37 and forms/input.css:5,44-49.
    const labelWidths = await page.evaluate(() => {
        const context = document.createElement('canvas').getContext('2d');
        context.font = 'bold 10px "Helvetica Neue", Helvetica, Arial, sans-serif';
        return ['x', 'y'].map(label => Math.ceil(context.measureText(label).width));
    });
    // scratch-gui components/target-pane/target-pane.css:10-18 and css/units.css:4,15.
    const cardWidth = stage.width - 72 - 8;
    const groupWidths = labelWidths.map(width => width + 8 + 48);
    const xEnd = Math.ceil(stage.x + 12 + groupWidths[0]);
    const yStart = Math.floor(stage.x + cardWidth - 12 - groupWidths[1]);
    const rowTop = cardTop + 12 + 32 + 8;
    const gap = { x: xEnd + 1, y: rowTop, w: Math.max(1, yStart - xEnd - 2), h: 32 };
    const dark = (r, g, b) => r < 165 && g < 155 && b < 165 && Math.abs(r - b) < 40;
    const row2OverlapPx = scanRegion(png, gap, dark).matches;
    const row2AccentPx = scanRegion(
        png,
        { x: stage.x + 4, y: rowTop, w: cardWidth - 8, h: 32 },
        (r, g, b) => r > 180 && g < 110 && b < 110,
    ).matches;
    return { row2OverlapPx, row2AccentPx };
}

export function luminance(r, g, b) {
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function scanRegion(png, rect, predicate) {
    const x0 = Math.max(0, Math.floor(rect.x));
    const y0 = Math.max(0, Math.floor(rect.y));
    const x1 = Math.min(png.width, Math.ceil(rect.x + rect.w));
    const y1 = Math.min(png.height, Math.ceil(rect.y + rect.h));
    let matches = 0;
    let total = 0;
    let minX = Infinity, minY = Infinity, maxX = -1, maxY = -1;
    let sumR = 0, sumG = 0, sumB = 0;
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
                sumR += r;
                sumG += g;
                sumB += b;
            }
        }
    }
    return {
        matches,
        total,
        ratio: total ? matches / total : 0,
        bbox: matches > 0 ? { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 } : null,
        avgRgb: matches > 0 ? [Math.round(sumR / matches), Math.round(sumG / matches), Math.round(sumB / matches)] : null,
    };
}

// `.sprite-selector-item` footer (`.sprite-info`) of the selected sprite tile.
//
// `scanRegion` over the tile returns a bbox that still carries the tile's 2px accent border
// (`sprite-selector-item.css:14-16,25-29` `border: 2px solid $looks-secondary`), so its height is
// the footer plus whatever part of the tall accent side borders the scan window covers. The
// footer itself is the run of rows at the bbox bottom that is *mostly* accent: `.sprite-info`
// fills the card width (`padding: 0.25rem`, `font-size: 0.625rem`
// reference/scratch-gui/src/components/sprite-selector-item/sprite-selector-item.css:64-72), while
// the rows above it only carry the two 2px border columns (< 10% accent).
//
// Returns null when no accent band can be found (e.g. the scan window missed the tile).
export function selectedTileFooterRect(png, bbox, isAccent) {
    if (!bbox) return null;
    const x0 = Math.max(0, Math.floor(bbox.x));
    const x1 = Math.min(png.width, Math.floor(bbox.x + bbox.w));
    const width = x1 - x0;
    if (width < 10) return null;
    const yLimit = Math.max(0, Math.floor(bbox.y));
    const bottom = Math.min(png.height - 1, Math.floor(bbox.y + bbox.h) - 1);
    const rowAccent = y => {
        let n = 0;
        for (let x = x0; x < x1; x++) {
            const idx = (y * png.width + x) * 4;
            if (isAccent(png.data[idx], png.data[idx + 1], png.data[idx + 2])) n++;
        }
        return n;
    };
    let top = null;
    for (let y = bottom; y >= yLimit; y--) {
        // The label glyphs punch holes in the accent fill, so only ~60% of a text row stays
        // accent; the border-only rows stay under 10%.
        if (rowAccent(y) < width * 0.5) break;
        top = y;
    }
    if (top === null) return null;
    return { x: x0, y: top, w: width, h: bottom - top + 1 };
}

// Label pixels inside the selected tile footer: white text (`#ffffff`,
// `sprite-selector-item.css:90-93`) versus a dark label, which is what a regression to the footer's
// inherited `$text-primary` / `$ui-white` card fill (`#111111` in dark mode) would look like.
//
// "light" needs all three channels well above the accent fill's own channel (`#FF4C4C` -> `g = b =
// 76`), which covers white glyph cores and their LCD fringes on every accent (red, blue, purple);
// "dark" is everything at or below the dark theme card fill `#111111` + AA, which the accent fill
// never produces. Measured on real TurboWarp (dark, 1280x720): 90 light / 0 dark pixels.
export const SELECTED_TILE_LABEL_LIGHT = (r, g, b) => r >= 150 && g >= 150 && b >= 150;
export const SELECTED_TILE_LABEL_DARK = (r, g, b) => r <= 80 && g <= 80 && b <= 80;

export function measureSelectedTileLabel(png, accentBbox, isAccent) {
    const footer = selectedTileFooterRect(png, accentBbox, isAccent);
    if (!footer) return { footer: null, labelRect: null, lightPx: 0, darkPx: 0 };
    // Inset 6px so the rounded footer corners and the 2px border never count as glyph pixels.
    const labelRect = {
        x: footer.x + 6,
        y: footer.y,
        w: Math.max(10, footer.w - 12),
        h: footer.h,
    };
    return {
        footer,
        labelRect,
        lightPx: scanRegion(png, labelRect, SELECTED_TILE_LABEL_LIGHT).matches,
        darkPx: scanRegion(png, labelRect, SELECTED_TILE_LABEL_DARK).matches,
    };
}

export function diffRegion(pngA, pngB, rect, threshold = 18) {
    const x0 = Math.max(0, Math.floor(rect.x));
    const y0 = Math.max(0, Math.floor(rect.y));
    const x1 = Math.min(pngA.width, pngB.width, Math.ceil(rect.x + rect.w));
    const y1 = Math.min(pngA.height, pngB.height, Math.ceil(rect.y + rect.h));
    let changed = 0;
    let total = 0;
    let minX = Infinity, minY = Infinity, maxX = -1, maxY = -1;
    for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
            const idx = (y * pngA.width + x) * 4;
            const dr = Math.abs(pngA.data[idx] - pngB.data[idx]);
            const dg = Math.abs(pngA.data[idx + 1] - pngB.data[idx + 1]);
            const db = Math.abs(pngA.data[idx + 2] - pngB.data[idx + 2]);
            total++;
            if (dr + dg + db > threshold) {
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

export async function measureActiveFps(page, durationMs = 800) {
    // Move mouse periodically in the background while measuring rAF cadence so egui renders active frames.
    const measurePromise = page.evaluate(ms => new Promise(resolve => {
        const times = [];
        const start = performance.now();
        function tick(now) {
            times.push(now);
            if (now - start >= ms) {
                const elapsed = (times[times.length - 1] - times[0]) / 1000;
                const deltas = [];
                for (let i = 1; i < times.length; i++) deltas.push(times[i] - times[i - 1]);
                const maxDelta = deltas.length ? Math.max(...deltas) : 0;
                resolve({
                    frames: times.length - 1,
                    elapsedSec: elapsed,
                    fps: elapsed > 0 ? (times.length - 1) / elapsed : 0,
                    maxDeltaMs: maxDelta,
                });
            } else {
                requestAnimationFrame(tick);
            }
        }
        requestAnimationFrame(tick);
    }), durationMs);

    const steps = Math.max(4, Math.floor(durationMs / 60));
    for (let i = 0; i < steps; i++) {
        await page.mouse.move(400 + (i % 2) * 80, 300 + (i % 3) * 20);
        await page.waitForTimeout(45);
    }
    return measurePromise;
}

export function isNonBlankCanvas(png) {
    // Check that canvas has pixel variance (not solid uniform fill).
    const first = getPixel(png, 10, 10);
    let diffCount = 0;
    for (let y = 20; y < png.height; y += 24) {
        for (let x = 20; x < png.width; x += 32) {
            const p = getPixel(png, x, y);
            if (Math.abs(p[0] - first[0]) + Math.abs(p[1] - first[1]) + Math.abs(p[2] - first[2]) > 20) {
                diffCount++;
            }
        }
    }
    return diffCount >= 10;
}

export async function clearTextTelemetry(page) {
    await page.evaluate(() => {
        if (window.__rwVerify) {
            window.__rwVerify.fillTexts.length = 0;
            window.__rwVerify.measureTexts.length = 0;
        }
    });
}

export async function getTextTelemetry(page) {
    return page.evaluate(() => ({
        fillTexts: window.__rwVerify?.fillTexts?.slice() ?? [],
        measureTexts: window.__rwVerify?.measureTexts?.slice() ?? [],
    }));
}

// Cheap in-page probe for one painted string (no telemetry array is transferred).
export async function hasPaintedText(page, needle) {
    return page.evaluate(text => {
        const state = window.__rwVerify;
        if (!state) return false;
        const has = value => typeof value === 'string' && value.includes(text);
        return state.fillTexts.some(e => has(e.text)) || state.measureTexts.some(e => has(e.text));
    }, needle);
}

// Unique painted strings, for failure diagnostics only.
export async function samplePaintedTexts(page, limit = 24) {
    return page.evaluate(max => {
        const state = window.__rwVerify;
        if (!state) return [];
        const texts = [...new Set([...state.fillTexts, ...state.measureTexts].map(e => e.text))];
        return texts.slice(-max);
    }, limit);
}

// Poll the painted-text telemetry on the wall clock until `needle` is painted.
//
// rw-theme rasterizes each (text, style, pixel phase) run once and then reuses the texture
// (crates/rw-theme/src/text/web.rs `TextureCache`), so a control's label only enters the
// telemetry during the egui frame that first paints it. `waitForFrames` counts browser rAF
// ticks (~16ms) while one SwiftShader egui frame in CI has measured 153ms average / 417ms p95
// (zoom sweep in tools/verify/out/zoom-pixeldiff/summary.md), so a fixed "N frames + 200ms"
// window can end before that frame is ever drawn. Polling wall clock time removes that race.
export async function waitForPaintedText(page, needle, { timeoutMs = 10000, intervalMs = 50 } = {}) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        if (await hasPaintedText(page, needle)) return true;
        if (Date.now() >= deadline) return false;
        await page.waitForTimeout(intervalMs);
    }
}
