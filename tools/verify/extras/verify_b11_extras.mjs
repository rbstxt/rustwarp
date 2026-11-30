#!/usr/bin/env node
/**
 * Deep Playwright Verification Harness for RustWarp Wave 3 — Batch 11 Extras.
 *
 * Complements `verify_batches.mjs --suite=batch11` (which covers:
 *   - editor-colored-context-menus + editor-theme3 colorOnWhite contrast
 *   - editor-number-arrow-keys fast Shift+ArrowUp
 *   - custom-zoom 0.01 minZoom
 *   - hide-stage dynamic disable/re-enable leak)
 *
 * Covers:
 *   1. find-bar cached ScrollArea height bug (fb5d431d): narrow query -> 1st Escape
 *      restores full height (not clipped at ~84px) + Costumes tab does not clip bottom rows.
 *   2. addons.html polish (80245517 + GAP-7):
 *      - idle GPU submits == 0 on addons.html (while typing without click still searches)
 *      - hex color input validation & commit (#RRGGBB) in color picker popup
 *      - Import button opens filechooser on 1st click while search is focused
 *      - toggling Debugger / Gamepad leaves 0 stale popup residue (both button toggle & dynamic disable/re-enable)
 *   3. High-signal functional checks for 12 key Batch 11 addons:
 *      - cat-blocks
 *      - zebra-striping
 *      - editor-theme3 (High Contrast / Dark blocks + comment-color + dark icons)
 *      - hide-flyout (zero 250px workspace jump)
 *      - columns (2-column category menu above flyout)
 *      - block-count (live host.notify update without mouse move + hidden in ?player=1)
 *      - block-switching (custom argument switches + clean labels without %1/raw opcode)
 *      - tw-disable-cloud-variables (host.setCloudEnabled + hides cloud checkbox + Edit menu)
 *      - variable-manager (4th "Variables" tab + live editable table)
 *      - editor-devtools (paste_at_cursor + Ctrl/Cmd+Arrow costume switching)
 *      - custom-zoom (startZoom initial application + autohide hover controls)
 *      - custom-menu-bar (1124px breakpoint parity + hide carets in labels mode)
 *
 * Strictly read-only against the build directory.
 * Usage:
 *   node verify_b11_extras.mjs --build /path/to/web/dist --out /path/to/report.json [--screenshots]
 */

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

const DEFAULT_OUT_JSON = join(DEFAULT_OUT_DIR, 'b11-extras/report.json');

const { values: cli } = parseArgs({
    options: {
        build: { type: 'string', default: DEFAULT_BUILD_DIR },
        out: { type: 'string', default: DEFAULT_OUT_JSON },
        screenshots: { type: 'boolean', default: false },
    },
});

const SAVE_SCREENSHOTS = Boolean(cli.screenshots);
const ARTIFACTS_DIR = join(dirname(resolve(cli.out)), 'artifacts');
const shot = name => (SAVE_SCREENSHOTS ? join(ARTIFACTS_DIR, `${name}.png`) : null);
const MOD_KEY = process.platform === 'darwin' ? 'Meta' : 'Control';

// ============================================================================
// Telemetry & Helpers
// ============================================================================

function checkResult(id, name, pass, details = {}, reason = null) {
    return {
        id,
        name,
        pass: Boolean(pass),
        ...(reason ? { reason } : {}),
        details,
    };
}

async function launchChromium() {
    return chromium.launch(getChromiumLaunchOptions());
}

function telemetryInitScript({ localStorageInit = null } = {}) {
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
        gpuSubmits: 0,
        webglDraws: 0,
        contextTypes: {},
    };
    window.__rwB11 = state;

    if (typeof GPUQueue !== 'undefined' && GPUQueue.prototype && !GPUQueue.prototype.__rwB11Patched) {
        const origSubmit = GPUQueue.prototype.submit;
        GPUQueue.prototype.submit = function (...args) {
            state.gpuSubmits++;
            return origSubmit.apply(this, args);
        };
        GPUQueue.prototype.__rwB11Patched = true;
    }

    const origGetContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (type, ...rest) {
        const ctx = origGetContext.call(this, type, ...rest);
        if (ctx && (this.id === 'rustwarp-canvas' || this.id === 'stage-canvas')) {
            state.contextTypes[this.id] = type;
        }
        return ctx;
    };

    const origFillText = CanvasRenderingContext2D.prototype.fillText;
    CanvasRenderingContext2D.prototype.fillText = function (text, x, y, ...rest) {
        if (typeof text === 'string' && text.length > 0 && state.fillTexts.length < 6000) {
            state.fillTexts.push({ text, font: this.font, t: performance.now() });
        }
        return origFillText.call(this, text, x, y, ...rest);
    };

    const origMeasureText = CanvasRenderingContext2D.prototype.measureText;
    CanvasRenderingContext2D.prototype.measureText = function (text) {
        const m = origMeasureText.call(this, text);
        if (typeof text === 'string' && text.length > 0 && state.measureTexts.length < 6000) {
            state.measureTexts.push({ text, font: this.font, width: m.width, t: performance.now() });
        }
        return m;
    };
}

async function createCtx(browser, { viewport = { width: 1280, height: 720 }, localStorageInit = null } = {}) {
    const context = await browser.newContext({
        viewport,
        deviceScaleFactor: 1,
        locale: 'en',
        timezoneId: 'UTC',
        colorScheme: 'light',
        serviceWorkers: 'block',
        acceptDownloads: true,
    });
    await context.addInitScript(telemetryInitScript, { localStorageInit });
    return context;
}

function attachDiagnostics(page) {
    const diag = { consoleErrors: [], pageErrors: [] };
    page.on('console', msg => {
        if (msg.type() === 'error') diag.consoleErrors.push(msg.text());
    });
    page.on('pageerror', err => {
        diag.pageErrors.push(String(err?.stack || err?.message || err));
    });
    return diag;
}

async function waitForFrames(page, count = 4) {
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

async function waitForAddonsReady(page, timeout = 20000) {
    await page.waitForFunction(() => {
        const canvas = document.getElementById('rustwarp-canvas');
        return Boolean(canvas && canvas.width > 0 && canvas.height > 0);
    }, null, { timeout });
    await waitForFrames(page, 6);
    await page.waitForTimeout(350);
}

async function clearTextTelemetry(page) {
    await page.evaluate(() => {
        if (window.__rwB11) {
            window.__rwB11.fillTexts.length = 0;
            window.__rwB11.measureTexts.length = 0;
        }
    });
}

async function getTextTelemetry(page) {
    return page.evaluate(() => ({
        fillTexts: window.__rwB11?.fillTexts?.slice() ?? [],
        measureTexts: window.__rwB11?.measureTexts?.slice() ?? [],
    }));
}

function allTexts(tel) {
    return [...tel.fillTexts.map(e => e.text), ...tel.measureTexts.map(e => e.text)];
}

async function capturePng(page, savePath = null) {
    return capturePngSafe(page, { savePath });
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

function diffRegion(pngA, pngB, rect, threshold = 18) {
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

async function injectBlocksViaVm(page, blockDefs, { emitProjectChanged = false } = {}) {
    await page.evaluate(({ defs, emitChanged }) => {
        const target = window.vm.editingTarget;
        for (const def of defs) {
            target.blocks.createBlock({ parent: null, ...def });
        }
        window.vm.emitWorkspaceUpdate();
        if (emitChanged) {
            window.vm.runtime.emitProjectChanged();
        }
    }, { defs: blockDefs, emitChanged: emitProjectChanged });
    await waitForFrames(page, 10);
    await page.waitForTimeout(250);
}

// ============================================================================
// CHECK 1: find-bar cached ScrollArea height bug (fb5d431d)
// ============================================================================

async function checkFindBarScrollHeight({ editorUrl }, browser) {
    const ctx = await createCtx(browser, {
        localStorageInit: {
            'tw:addons': {
                'find-bar': { enabled: true },
            },
        },
    });
    try {
        const page = await ctx.newPage();
        const diag = attachDiagnostics(page);
        await page.goto(editorUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
        await waitForEditorReady(page);

        // Inject event hats + 10 distinct Stage variables (matching upstream find-bar/userscript.js
        // which indexes events, custom block definitions, variables, lists, and broadcasts) so
        // unfiltered Code list has >= 12 items (natural height >= 240px) and "stop all" narrows to 1 item.
        const opcodes = [
            'event_whenflagclicked',
            'event_whenthisspriteclicked',
            'control_start_as_clone',
        ];
        const defs = opcodes.map((opcode, i) => ({
            id: `fbh_${i}`,
            opcode,
            inputs: {},
            fields: {},
            next: null,
            topLevel: true,
            shadow: false,
            x: 40 + (i % 2) * 200,
            y: 40 + Math.floor(i / 2) * 70,
        }));
        await injectBlocksViaVm(page, defs);
        await page.evaluate(() => {
            const stage = window.vm.runtime.getTargetForStage();
            const names = [
                'alpha_counter',
                'beta_speed',
                'gamma_score',
                'delta_timer',
                'epsilon_health',
                'zeta_level',
                'eta_gravity',
                'theta_jump',
                'iota_coins',
                'stop all',
            ];
            names.forEach((name, i) => {
                stage.createVariable(`fbh_var_${i}`, name, '');
            });
            window.vm.emitTargetsUpdate();
            window.vm.emitWorkspaceUpdate();
        });

        // Also duplicate Sprite1's costume 9 times so the Costumes-tab Find Bar lists 10 costumes
        // (10 * 24px rows + padding > 190px); find-bar only indexes the editing target's costumes.
        await page.evaluate(async () => {
            const target = window.vm.editingTarget;
            const base = target.sprite.costumes[0];
            for (let i = 1; i <= 9; i++) {
                await window.vm.addCostume(`${base.assetId}.${base.dataFormat}`, {
                    ...base,
                    name: `extra_costume_${i}`,
                });
            }
            window.vm.emitTargetsUpdate();
        });
        await waitForFrames(page, 8);
        await page.waitForTimeout(200);

        // Baseline screenshot on Code tab (dropdown closed)
        await page.mouse.click(550, 450);
        await waitForFrames(page, 4);
        const pngCodeBase = await capturePng(page, shot('fb_code_base'));

        // Open Find Bar (empty query -> full list)
        await page.mouse.click(330, 72);
        await waitForFrames(page, 6);
        await page.waitForTimeout(150);
        const pngCodeFull = await capturePng(page, shot('fb_code_full'));
        const fullDiff = diffRegion(pngCodeBase, pngCodeFull, { x: 250, y: 88, w: 460, h: 360 });
        const fullHeight = fullDiff.bbox?.h ?? 0;

        // Type a narrow query ("stop all" -> 1 result, height ~30-70px)
        await page.keyboard.type('stop all');
        await waitForFrames(page, 8);
        await page.waitForTimeout(150);
        const pngCodeNarrow = await capturePng(page, shot('fb_code_narrow'));
        const narrowDiff = diffRegion(pngCodeBase, pngCodeNarrow, { x: 250, y: 88, w: 460, h: 360 });
        const narrowHeight = narrowDiff.bbox?.h ?? 0;

        // Press 1st Escape: clears query while keeping dropdown open -> MUST restore full height, NOT stay clipped ~84px!
        await page.keyboard.press('Escape');
        await waitForFrames(page, 8);
        await page.waitForTimeout(200);
        const pngCodeAfterEsc1 = await capturePng(page, shot('fb_code_after_esc1'));
        const restoredDiff = diffRegion(pngCodeBase, pngCodeAfterEsc1, { x: 250, y: 88, w: 460, h: 360 });
        const restoredHeight = restoredDiff.bbox?.h ?? 0;

        // Press 2nd Escape to close dropdown cleanly
        await page.keyboard.press('Escape');
        await waitForFrames(page, 6);

        // Switch to Costumes tab (125, 72) and verify results do not clip bottom rows!
        await page.mouse.click(125, 72);
        await waitForFrames(page, 8);
        await page.waitForTimeout(200);
        const pngCostumesBase = await capturePng(page, shot('fb_costumes_base'));

        // Open Find Bar, type narrow query matching 1 item ("extra_costume_1"), then 1st Escape to show all 10 costumes!
        await page.mouse.click(330, 72);
        await waitForFrames(page, 6);
        await page.keyboard.type('extra_costume_1');
        await waitForFrames(page, 8);
        await page.waitForTimeout(120);
        const pngCostumesNarrow = await capturePng(page, shot('fb_costumes_narrow'));
        const costumesNarrowHeight = diffRegion(pngCostumesBase, pngCostumesNarrow, { x: 250, y: 88, w: 460, h: 360 }).bbox?.h ?? 0;

        await clearTextTelemetry(page);
        await page.keyboard.press('Escape');
        await waitForFrames(page, 8);
        await page.waitForTimeout(200);
        const pngCostumesRestored = await capturePng(page, shot('fb_costumes_restored'));
        const costumesRestoredDiff = diffRegion(pngCostumesBase, pngCostumesRestored, { x: 250, y: 88, w: 460, h: 360 });
        const costumesRestoredHeight = costumesRestoredDiff.bbox?.h ?? 0;

        // Verify Code tab restored list did not stay clipped at ~84px (expect >= 180px and within 24px of fullHeight).
        // A narrow query keeps `.sa-find-dropdown`'s 128px `min-height` (find-bar/userstyle.css:78), so its
        // diff box inside this 360px-tall region is ~130px while the full result list stays taller.
        const narrowKeepsMinPanel = narrowHeight >= 115 && narrowHeight <= fullHeight - 24;
        const codeRestoredFull = fullHeight >= 180 && restoredHeight >= Math.max(180, fullHeight - 24);
        // On Costumes tab with 8 costumes + 2 sprites = 10 rows (10 * 25px = 250px + frame padding ~ 260px),
        // clipped ScrollArea stays around ~40-90px or clips bottom rows (< 190px).
        const costumesNotClipped = costumesRestoredHeight >= 190;

        const pass =
            narrowKeepsMinPanel &&
            codeRestoredFull &&
            costumesNotClipped &&
            diag.pageErrors.length === 0;

        const reasons = [];
        if (!narrowKeepsMinPanel) reasons.push(`narrow query panel height unexpected (${narrowHeight}px vs full ${fullHeight}px)`);
        if (!codeRestoredFull) reasons.push(`1st Escape left Code list clipped (${restoredHeight}px vs full ${fullHeight}px)`);
        if (!costumesNotClipped) reasons.push(`Costumes tab Find Bar list clipped (${costumesRestoredHeight}px < 190px; narrow=${costumesNarrowHeight}px)`);
        if (diag.pageErrors.length) reasons.push(`pageErrors=${diag.pageErrors.length}`);

        return checkResult(
            'b11x_find_bar_scroll_height',
            'find-bar cached ScrollArea height (fb5d431d): 1st Escape restores height & Costumes tab unclipped',
            pass,
            {
                fullHeight,
                narrowHeight,
                restoredHeight,
                costumesNarrowHeight,
                costumesRestoredHeight,
                pageErrors: diag.pageErrors,
            },
            reasons.join('; ') || null
        );
    } finally {
        await ctx.close();
    }
}

// ============================================================================
// CHECK 2: addons.html Polish (80245517 + GAP-7)
//   2a: idle GPU submits == 0 (and typing without click still searches)
//   2b: hex color input validation & commit
//   2c: Import button opens filechooser on 1st click while search is focused
//   2d: toggling Debugger/Gamepad leaves 0 stale popup residue
// ============================================================================

async function checkAddonsHtmlPolish({ baseUrl, editorUrl }, browser) {
    const details = {};
    const reasons = [];

    // --- 2a: Idle GPU submits == 0 on addons.html ---
    let idleOk = false;
    let typingStillSearches = false;
    {
        const ctx = await createCtx(browser);
        try {
            const page = await ctx.newPage();
            const diag = attachDiagnostics(page);
            await page.goto(`${baseUrl}addons.html`, { waitUntil: 'domcontentloaded', timeout: 20000 });
            await waitForAddonsReady(page);

            // Settle 1.2s with zero input, then measure GPU submits over 2.0s
            await page.waitForTimeout(1200);
            const idle = await page.evaluate(async () => {
                const start = window.__rwB11?.gpuSubmits ?? 0;
                const t0 = performance.now();
                await new Promise(r => setTimeout(r, 2000));
                const end = window.__rwB11?.gpuSubmits ?? 0;
                return {
                    submits: end - start,
                    elapsedMs: Math.round(performance.now() - t0),
                    contextType: window.__rwB11?.contextTypes?.['rustwarp-canvas'] ?? null,
                };
            });

            // Verify typing without clicking still focuses search & filters
            const beforeType = await capturePng(page, shot('addons_idle_before_type'));
            await page.keyboard.type('cat');
            await waitForFrames(page, 8);
            await page.waitForTimeout(200);
            const afterType = await capturePng(page, shot('addons_idle_after_type'));
            const typeDiff = diffRegion(beforeType, afterType, { x: 0, y: 54, w: 1280, h: 666 }).changed;

            idleOk = idle.submits === 0 && diag.pageErrors.length === 0;
            typingStillSearches = typeDiff >= 1000;
            details.idleGpu = { ...idle, typeDiff, idleOk, typingStillSearches, pageErrors: diag.pageErrors };
            if (!idleOk) reasons.push(`addons.html idle GPU submits=${idle.submits} over ${idle.elapsedMs}ms (expected 0)`);
            if (!typingStillSearches) reasons.push(`typing without click did not search (diff=${typeDiff})`);
        } finally {
            await ctx.close();
        }
    }

    // --- 2b: Hex color input validation & commit in color picker popup ---
    let hexColorOk = false;
    {
        const ctx = await createCtx(browser, {
            localStorageInit: {
                'tw:addons': {
                    'editor-theme3': { enabled: true, 'motion-color': '#17c783' },
                },
            },
        });
        try {
            const page = await ctx.newPage();
            const diag = attachDiagnostics(page);
            await page.goto(`${baseUrl}addons.html#editor-theme3`, { waitUntil: 'domcontentloaded', timeout: 20000 });
            await waitForAddonsReady(page);

            const beforeSwatch = await capturePng(page, shot('addons_hex_before'));
            // Give Motion a unique fixture color so the scan cannot include the preset buttons or
            // unrelated blue accents in the card. Motion's setting is declared in
            // scratch-gui/src/addons/addons/editor-theme3/_manifest_entry.js:94-99.
            const motionSwatch = scanRegion(
                beforeSwatch,
                { x: 20, y: 64, w: beforeSwatch.width - 40, h: 300 },
                (r, g, b) => Math.abs(r - 23) <= 2 && Math.abs(g - 199) <= 2 && Math.abs(b - 131) <= 2
            ).bbox;
            if (!motionSwatch) throw new Error('Motion color swatch not found');
            const swatchPos = {
                x: Math.round(motionSwatch.x + motionSwatch.w / 2),
                y: Math.round(motionSwatch.y + motionSwatch.h / 2),
            };

            await clearTextTelemetry(page);
            await page.mouse.click(swatchPos.x, swatchPos.y);
            await waitForFrames(page, 8);
            await page.waitForTimeout(250);
            const afterSwatch = await capturePng(page, shot('addons_hex_popup'));
            const belowSwatch = motionSwatch.y + motionSwatch.h;
            const popupDiff = diffRegion(beforeSwatch, afterSwatch, {
                x: Math.max(0, motionSwatch.x - 8),
                y: belowSwatch,
                w: 360,
                h: afterSwatch.height - belowSwatch,
            });
            const popupTexts = allTexts(await getTextTelemetry(page));
            const sawHexUi = popupTexts.some(t => /^hex$/i.test(t.trim()) || /^#[0-9a-f]{6}$/i.test(t.trim()));

            // Click the hex input field near the bottom of the color picker popup if popup opened
            let committedHex = null;
            let invalidKeptValid = false;
            if (popupDiff.bbox && sawHexUi) {
                // Hex row sits at the bottom of the popup: center-right of popup bottom band
                const hexInputPos = {
                    x: popupDiff.bbox.x + 80,
                    y: Math.round(popupDiff.bbox.y + popupDiff.bbox.h - 24),
                };
                await page.mouse.click(hexInputPos.x, hexInputPos.y);
                await waitForFrames(page, 4);
                await page.keyboard.press(`${MOD_KEY}+a`);
                await page.keyboard.type('#12ab34');
                await page.keyboard.press('Enter');
                await waitForFrames(page, 6);
                await page.waitForTimeout(200);
                const ls1 = JSON.parse(await page.evaluate(() => localStorage.getItem('tw:addons') || '{}'));
                committedHex = ls1?.['editor-theme3']?.['motion-color'] ?? null;

                // Test invalid hex input reverts / does not corrupt saved value
                await page.mouse.click(hexInputPos.x, hexInputPos.y);
                await waitForFrames(page, 4);
                await page.keyboard.press(`${MOD_KEY}+a`);
                await page.keyboard.type('zzzzzz');
                await page.keyboard.press('Enter');
                // Click outside popup to trigger lost_focus validation
                await page.mouse.click(950, 27);
                await waitForFrames(page, 6);
                await page.waitForTimeout(200);
                const ls2 = JSON.parse(await page.evaluate(() => localStorage.getItem('tw:addons') || '{}'));
                const afterInvalid = ls2?.['editor-theme3']?.['motion-color'] ?? null;
                invalidKeptValid = String(afterInvalid).toLowerCase() === '#12ab34';
                details.hexColor = {
                    swatchPos,
                    popupBbox: popupDiff.bbox,
                    sawHexUi,
                    hexInputPos,
                    committedHex,
                    afterInvalid,
                    invalidKeptValid,
                    pageErrors: diag.pageErrors,
                };
            } else {
                details.hexColor = {
                    swatchPos,
                    popupBbox: popupDiff.bbox,
                    sawHexUi,
                    committedHex: null,
                    invalidKeptValid: false,
                    pageErrors: diag.pageErrors,
                };
            }

            hexColorOk =
                sawHexUi &&
                String(committedHex).toLowerCase() === '#12ab34' &&
                invalidKeptValid &&
                diag.pageErrors.length === 0;
            if (!hexColorOk) {
                reasons.push(
                    `hex color input failed (sawHexUi=${sawHexUi}, committed=${JSON.stringify(committedHex)}, invalidKeptValid=${invalidKeptValid})`
                );
            }
        } finally {
            await ctx.close();
        }
    }

    // --- 2c: Import button opens filechooser on 1st click while search is focused (GAP-7) ---
    let importFirstClickOk = false;
    {
        const ctx = await createCtx(browser);
        try {
            const page = await ctx.newPage();
            const diag = attachDiagnostics(page);
            await page.goto(`${baseUrl}addons.html`, { waitUntil: 'domcontentloaded', timeout: 20000 });
            await waitForAddonsReady(page);

            // Focus search bar and type a non-matching query so footer ("Reset all", "Export settings", "Import settings") is at top
            await page.mouse.click(100, 27);
            await waitForFrames(page, 4);
            await page.keyboard.type('zzzznoresult');
            await waitForFrames(page, 8);
            await page.waitForTimeout(200);

            const footerPng = await capturePng(page, shot('addons_import_footer'));
            // Read a single row across the three filled buttons. The old column scan included
            // the footer text below the buttons and clipped Import's top edge.
            // scratch-gui/src/addons/settings/settings.css:70-90,534-540 defines a 32px
            // button and a 10px gap. settings.jsx:1131-1149 puts Import third.
            let segments = null;
            for (let y = 64; y < 125 && !segments; y++) {
                const runs = [];
                let start = null;
                for (let x = 15; x < 620; x++) {
                    const [r, g, b] = getPixel(footerPng, x, y);
                    if (r < 245 || g < 245 || b < 245) {
                        start ??= x;
                    } else if (start !== null) {
                        if (x - start >= 45) runs.push({ x: start, w: x - start });
                        start = null;
                    }
                }
                if (runs.length === 3) segments = runs.map(run => ({ ...run, y }));
            }
            if (!segments) throw new Error('Reset, Export and Import button row not found');
            const importButton = segments[2];
            const importBtn = { cx: Math.round(importButton.x + importButton.w / 2), cy: importButton.y + 12 };
            let fileChooserOpened = false;
            let importedSettingsApplied = false;
            let importError = null;
            try {
                const [chooser] = await Promise.all([
                    page.waitForEvent('filechooser', { timeout: 3500 }),
                    page.mouse.click(importBtn.cx, importBtn.cy),
                ]);
                fileChooserOpened = true;
                await chooser.setFiles({
                    name: 'test-addons-import.json',
                    mimeType: 'application/json',
                    buffer: Buffer.from(JSON.stringify({
                        core: { lightTheme: true, version: 'test' },
                        addons: { 'cat-blocks': { enabled: true } },
                    })),
                });
                await waitForFrames(page, 8);
                await page.waitForTimeout(300);
                const ls = JSON.parse(await page.evaluate(() => localStorage.getItem('tw:addons') || '{}'));
                importedSettingsApplied = ls?.['cat-blocks']?.enabled === true;
            } catch (error) {
                importError = error.message;
            }

            importFirstClickOk = fileChooserOpened && importedSettingsApplied && diag.pageErrors.length === 0;
            details.importButton = {
                detectedFooterButtons: segments,
                clickedImportAt: { x: importBtn.cx, y: importBtn.cy },
                fileChooserOpenedFirstClick: fileChooserOpened,
                importedSettingsApplied,
                importError,
                pageErrors: diag.pageErrors,
            };
            if (!importFirstClickOk) {
                reasons.push(
                    `Import button 1st-click failed (fileChooser=${fileChooserOpened}, applied=${importedSettingsApplied}, clicked=${importBtn.cx},${importBtn.cy})`
                );
            }
        } finally {
            await ctx.close();
        }
    }

    // --- 2d: Toggling Debugger & Gamepad leaves 0 stale popup residue (GAP-7 + §27.2) ---
    let popupResidueOk = false;
    {
        const ctx = await createCtx(browser, {
            localStorageInit: {
                'tw:addons': {
                    debugger: { enabled: true },
                    gamepad: { enabled: true, hide: false },
                },
            },
        });
        try {
            const page = await ctx.newPage();
            const diag = attachDiagnostics(page);
            await page.goto(editorUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
            await waitForEditorReady(page);

            // Compute Debugger & Gamepad stage-header button centers dynamically from #stage right edge
            const stageRect = await page.evaluate(() => {
                const r = document.getElementById('stage')?.getBoundingClientRect();
                return r ? { x: r.x, y: r.y, w: r.width, h: r.height, right: r.right } : null;
            });
            const stageRight = stageRect ? Math.round(stageRect.right) : 1272;
            // Fullscreen=34, gap=3.2, sizeGroup=68, gap=3.2, tools=64 (debugger 32 + gamepad 32)
            const dbgBtn = { x: Math.round(stageRight - 34 - 3.2 - 68 - 3.2 - 48), y: 70 };
            const gpBtn = { x: Math.round(stageRight - 34 - 3.2 - 68 - 3.2 - 16), y: 70 };

            await page.mouse.move(500, 350);
            await waitForFrames(page, 6);
            const pngBase = await capturePng(page, shot('gap7_popups_base'));

            // Open Debugger & Gamepad via stage-header buttons
            await page.mouse.click(dbgBtn.x, dbgBtn.y);
            await waitForFrames(page, 6);
            await page.waitForTimeout(150);
            const pngDbgOpen = await capturePng(page, shot('gap7_dbg_open'));
            await page.mouse.click(gpBtn.x, gpBtn.y);
            await waitForFrames(page, 6);
            await page.waitForTimeout(150);
            const pngBothOpen = await capturePng(page, shot('gap7_both_open'));

            // Measure diff over left workspace+header region (x=0..780, y=0..720) where Debugger (top-left y=0..90)
            // and Gamepad settings windows appear, excluding stage header buttons on the right (x > 780).
            const popupRegion = { x: 0, y: 0, w: 780, h: 720 };
            const dbgOpenDiff = diffRegion(pngBase, pngDbgOpen, popupRegion).changed;
            const bothOpenDiff = diffRegion(pngBase, pngBothOpen, popupRegion).changed;

            // Toggle BOTH off via stage-header buttons & move pointer away
            await page.mouse.click(dbgBtn.x, dbgBtn.y);
            await waitForFrames(page, 6);
            await page.mouse.click(gpBtn.x, gpBtn.y);
            await waitForFrames(page, 6);
            await page.mouse.move(500, 350);
            await waitForFrames(page, 8);
            await page.waitForTimeout(200);
            const pngAfterButtonClose = await capturePng(page, shot('gap7_after_btn_close'));
            const afterButtonCloseDiff = diffRegion(pngBase, pngAfterButtonClose, popupRegion).changed;

            // Now re-open BOTH, then dynamically disable & re-enable debugger+gamepad via addons.html!
            await page.mouse.click(dbgBtn.x, dbgBtn.y);
            await waitForFrames(page, 6);
            await page.mouse.click(gpBtn.x, gpBtn.y);
            await waitForFrames(page, 6);
            await page.mouse.move(500, 350);
            await waitForFrames(page, 4);

            const addonsPage = await ctx.newPage();
            for (const addonId of ['debugger', 'gamepad']) {
                await addonsPage.goto(`${baseUrl}addons.html#${addonId}`, { waitUntil: 'domcontentloaded', timeout: 15000 });
                await waitForAddonsReady(addonsPage);
                const apng = await capturePng(addonsPage);
                const redSwitch = scanRegion(apng, { x: 16, y: 68, w: 80, h: 48 }, (r, g, b) => r > 210 && g < 100 && b < 100);
                const swPos = redSwitch.bbox
                    ? { x: Math.round(redSwitch.bbox.x + redSwitch.bbox.w / 2), y: Math.round(redSwitch.bbox.y + redSwitch.bbox.h / 2) }
                    : { x: 50, y: 89 };
                // Toggle OFF
                await addonsPage.mouse.click(swPos.x, swPos.y);
                await waitForFrames(addonsPage, 6);
                await page.bringToFront();
                await waitForFrames(page, 8);
                // Toggle back ON
                await addonsPage.bringToFront();
                await addonsPage.mouse.click(swPos.x, swPos.y);
                await waitForFrames(addonsPage, 6);
            }
            await addonsPage.close();
            await page.bringToFront();
            await page.mouse.move(500, 350);
            await waitForFrames(page, 10);
            await page.waitForTimeout(250);
            const pngAfterDynamicToggle = await capturePng(page, shot('gap7_after_dynamic_toggle'));
            const afterDynamicToggleDiff = diffRegion(pngBase, pngAfterDynamicToggle, popupRegion).changed;

            popupResidueOk =
                dbgOpenDiff >= 500 &&
                bothOpenDiff > dbgOpenDiff &&
                afterButtonCloseDiff <= 20 &&
                afterDynamicToggleDiff <= 20 &&
                diag.pageErrors.length === 0;

            details.debuggerGamepadPopups = {
                dbgBtn,
                gpBtn,
                dbgOpenDiff,
                bothOpenDiff,
                dbgBbox: dbgOpenDiff.bbox,
                bothBbox: bothOpenDiff.bbox,
                afterButtonCloseDiff,
                afterDynamicToggleDiff,
                popupResidueOk,
                pageErrors: diag.pageErrors,
            };
            if (!popupResidueOk) {
                reasons.push(
                    `Debugger/Gamepad popup residue (dbgOpen=${dbgOpenDiff}, bothOpen=${bothOpenDiff}, afterBtnClose=${afterButtonCloseDiff}, afterDynamicToggle=${afterDynamicToggleDiff})`
                );
            }
        } finally {
            await ctx.close();
        }
    }

    const pass = idleOk && typingStillSearches && hexColorOk && importFirstClickOk && popupResidueOk;
    return checkResult(
        'b11x_addons_html_polish',
        'addons.html polish (80245517 + GAP-7): 0 idle GPU, hex color input, Import 1st-click, 0 Debugger/Gamepad residue',
        pass,
        details,
        reasons.join('; ') || null
    );
}

// ============================================================================
// CHECK 3: cat-blocks (ears height, pink inner ears, face, cursor watch)
// ============================================================================

async function checkCatBlocks({ editorUrl }, browser) {
    // Capture baseline hat bbox without cat-blocks
    let baseHatBbox = null;
    {
        const ctx = await createCtx(browser);
        try {
            const page = await ctx.newPage();
            await page.goto(editorUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
            await waitForEditorReady(page);
            await injectBlocksViaVm(page, [
                { id: 'cat_hat', opcode: 'event_whenflagclicked', inputs: {}, fields: {}, next: null, topLevel: true, shadow: false, x: 60, y: 80 },
            ]);
            const png = await capturePng(page, shot('cat_baseline'));
            baseHatBbox = scanRegion(
                png,
                { x: 315, y: 95, w: 260, h: 160 },
                (r, g, b) => r > 220 && g > 165 && g < 215 && b < 40
            ).bbox;
        } finally {
            await ctx.close();
        }
    }

    const ctx = await createCtx(browser, {
        localStorageInit: {
            'tw:addons': {
                'cat-blocks': { enabled: true, watch: true },
            },
        },
    });
    try {
        const page = await ctx.newPage();
        const diag = attachDiagnostics(page);
        await page.goto(editorUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
        await waitForEditorReady(page);
        await injectBlocksViaVm(page, [
            { id: 'cat_hat', opcode: 'event_whenflagclicked', inputs: {}, fields: {}, next: null, topLevel: true, shadow: false, x: 60, y: 80 },
        ]);

        await page.mouse.move(320, 420);
        await waitForFrames(page, 6);
        const pngLeft = await capturePng(page, shot('cat_enabled_left'));
        const catHat = scanRegion(
            pngLeft,
            { x: 315, y: 95, w: 260, h: 160 },
            (r, g, b) => r > 220 && g > 165 && g < 215 && b < 40
        );
        // Inner ears are #FFD5E6 (r≈255, g≈213, b≈230)
        const pinkEars = scanRegion(
            pngLeft,
            { x: 315, y: 95, w: 260, h: 140 },
            (r, g, b) => r > 235 && g > 190 && g < 230 && b > 205 && b < 248 && (b - g) >= 8
        );
        // Move mouse far right to verify cursor tracking (watch: true)
        await page.mouse.move(760, 420);
        await waitForFrames(page, 6);
        const pngRight = await capturePng(page, shot('cat_enabled_right'));
        const faceRegion = catHat.bbox
            ? { x: catHat.bbox.x, y: catHat.bbox.y, w: Math.min(catHat.bbox.w, 120), h: Math.min(catHat.bbox.h, 55) }
            : { x: 330, y: 120, w: 120, h: 55 };
        const watchDiff = diffRegion(pngLeft, pngRight, faceRegion, 15).changed;

        const earsTaller = Boolean(baseHatBbox && catHat.bbox && catHat.bbox.y <= baseHatBbox.y - 5);
        const hasPinkEars = pinkEars.matches >= 15;
        const watchMovedFace = watchDiff >= 8;

        const pass = earsTaller && hasPinkEars && watchMovedFace && diag.pageErrors.length === 0;
        const reasons = [];
        if (!earsTaller) reasons.push(`cat ears did not raise hat top (baseY=${baseHatBbox?.y}, catY=${catHat.bbox?.y})`);
        if (!hasPinkEars) reasons.push(`pink inner ears (#FFD5E6) missing (matches=${pinkEars.matches})`);
        if (!watchMovedFace) reasons.push(`watch cursor tracking did not move cat face (diff=${watchDiff})`);

        return checkResult(
            'b11x_cat_blocks',
            'cat-blocks: cat ears height, pink inner ears, and cursor face tracking',
            pass,
            {
                baseHatBbox,
                catHatBbox: catHat.bbox,
                pinkEarPixels: pinkEars.matches,
                watchFaceDiff: watchDiff,
                pageErrors: diag.pageErrors,
            },
            reasons.join('; ') || null
        );
    } finally {
        await ctx.close();
    }
}

// ============================================================================
// CHECK 4: zebra-striping (do NOT shade Visual::Text + nested striping active)
// ============================================================================

async function checkZebraStriping({ editorUrl }, browser) {
    const ctx = await createCtx(browser, {
        localStorageInit: {
            'tw:addons': {
                'zebra-striping': { enabled: true, shade: 'darker', intensity: 60 },
            },
        },
    });
    try {
        const page = await ctx.newPage();
        const diag = attachDiagnostics(page);
        await page.goto(editorUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
        await waitForEditorReady(page);

        // Nested same-category Control C-blocks: outer forever (depth 0) -> inner forever (depth 1, striped darker!)
        await injectBlocksViaVm(page, [
            {
                id: 'z_outer',
                opcode: 'control_forever',
                inputs: { SUBSTACK: { name: 'SUBSTACK', block: 'z_inner', shadow: null } },
                fields: {},
                next: null,
                topLevel: true,
                shadow: false,
                x: 60,
                y: 40,
            },
            {
                id: 'z_inner',
                opcode: 'control_forever',
                parent: 'z_outer',
                inputs: {},
                fields: {},
                next: null,
                topLevel: false,
                shadow: false,
            },
        ]);

        const png = await capturePng(page, shot('zebra_darker_60'));
        // Find outer control orange (#FFAB19 -> r>220, g∈145..195, b<50)
        const outerOrange = scanRegion(
            png,
            { x: 315, y: 95, w: 280, h: 220 },
            (r, g, b) => r > 220 && g > 145 && g < 195 && b < 55
        );
        // Find darker striped inner control block (brightness 0.4 on #FFAB19 -> ~r∈60..145, g∈40..115, b<55)
        const innerSearchRect = outerOrange.bbox
            ? { x: outerOrange.bbox.x + 8, y: outerOrange.bbox.y + 24, w: Math.max(80, outerOrange.bbox.w - 10), h: 70 }
            : { x: 345, y: 140, w: 160, h: 70 };
        const innerStriped = scanRegion(
            png,
            innerSearchRect,
            (r, g, b) => r >= 55 && r <= 175 && g >= 35 && g <= 135 && b < 60 && (r - b) > 30
        );
        // Inside the inner striped block's top bar (where "forever" text sits), white text MUST remain crisp bright white!
        // Pre-B11 bug: Visual::Text is shaded by *0.4 -> white (255,255,255) becomes gray (102,102,102) => 0 bright white pixels!
        const innerTextRect = innerStriped.bbox
            ? { x: innerStriped.bbox.x + 4, y: innerStriped.bbox.y + 2, w: Math.min(innerStriped.bbox.w - 8, 90), h: 28 }
            : { x: 355, y: 150, w: 90, h: 28 };
        const crispWhiteTextPx = scanRegion(
            png,
            innerTextRect,
            (r, g, b) => r > 215 && g > 215 && b > 215
        ).matches;

        // The pre-B11 bug dims text to ~102 gray, which leaves 0 pixels above 215. The exact count of
        // bright pixels depends on glyph rasterization (PR #51's quarter-pixel atlas yields 13 on
        // "forever" at this zoom), so only require a few to tell crisp text from dimmed text.
        const MIN_CRISP_WHITE_TEXT_PX = 5;
        const stripingActive = outerOrange.matches >= 200 && innerStriped.matches >= 150;
        const textNotShaded = crispWhiteTextPx >= MIN_CRISP_WHITE_TEXT_PX;
        const pass = stripingActive && textNotShaded && diag.pageErrors.length === 0;
        const reasons = [];
        if (!stripingActive) reasons.push(`zebra striping not detected (outer=${outerOrange.matches}, innerDark=${innerStriped.matches})`);
        if (!textNotShaded) reasons.push(`inner striped block text was shaded/dimmed (crispWhiteTextPx=${crispWhiteTextPx} < ${MIN_CRISP_WHITE_TEXT_PX})`);

        return checkResult(
            'b11x_zebra_striping',
            'zebra-striping: nested stripe active without shading block text',
            pass,
            {
                outerOrangeBbox: outerOrange.bbox,
                innerStripedBbox: innerStriped.bbox,
                innerStripedAvgRgb: innerStriped.avgRgb,
                crispWhiteTextPx,
                pageErrors: diag.pageErrors,
            },
            reasons.join('; ') || null
        );
    } finally {
        await ctx.close();
    }
}

// ============================================================================
// CHECK 5: editor-theme3 (High Contrast text=black + comment-color + dark_icons + Dark colorOnBlack)
// ============================================================================

async function checkEditorTheme3({ editorUrl }, browser) {
    // Part A: text="black" (High Contrast style) + custom comment-color (#223344) + dark_icons on rotate-right.svg
    let partA = {};
    {
        const ctx = await createCtx(browser, {
            localStorageInit: {
                'tw:addons': {
                    'editor-theme3': {
                        enabled: true,
                        text: 'black',
                        'motion-color': '#80b5ff',
                        'comment-color': '#223344',
                    },
                },
            },
        });
        try {
            const page = await ctx.newPage();
            const diag = attachDiagnostics(page);
            await page.goto(editorUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
            await waitForEditorReady(page);
            await page.evaluate(() => {
                const target = window.vm.editingTarget;
                target.blocks.createBlock({
                    id: 't3_turn',
                    opcode: 'motion_turnright',
                    inputs: { DEGREES: { name: 'DEGREES', block: 't3_deg', shadow: 't3_deg' } },
                    fields: {},
                    next: null,
                    topLevel: true,
                    shadow: false,
                    x: 40,
                    y: 40,
                });
                target.blocks.createBlock({
                    id: 't3_deg',
                    opcode: 'math_number',
                    parent: 't3_turn',
                    inputs: {},
                    fields: { NUM: { name: 'NUM', value: '15' } },
                    next: null,
                    topLevel: false,
                    shadow: true,
                });
                target.createComment('t3_comment', null, 'Theme3 comment', 60, 140, 180, 100, false);
                window.vm.emitWorkspaceUpdate();
            });
            await waitForFrames(page, 10);
            await page.waitForTimeout(250);

            const png = await capturePng(page, shot('theme3_high_contrast'));
            // Custom comment-color #223344 = rgb(34, 51, 68) vs hardcoded yellow rgb(254, 244, 156)
            const customCommentPx = scanRegion(
                png,
                { x: 320, y: 150, w: 300, h: 200 },
                (r, g, b) => Math.abs(r - 34) < 25 && Math.abs(g - 51) < 25 && Math.abs(b - 68) < 25
            ).matches;
            const hardcodedYellowPx = scanRegion(
                png,
                { x: 320, y: 150, w: 300, h: 200 },
                (r, g, b) => r > 235 && g > 225 && b > 120 && b < 185
            ).matches;

            // Find pastel blue motion_turnright block (#80b5ff -> r≈128, g≈181, b≈255)
            const turnBlk = scanRegion(
                png,
                { x: 315, y: 95, w: 280, h: 100 },
                (r, g, b) => r > 105 && r < 160 && g > 160 && g < 210 && b > 230
            );
            // In "turn [rotate-right.svg] (15) degrees", the icon sits around x = blk.x + 28..52 (between "turn" and number pill)
            // When dark_icons is wired, rotate-right.svg is dark (black) instead of pure white!
            let whitePixelsInIconSlot = 999;
            let darkPixelsInIconSlot = 0;
            if (turnBlk.bbox) {
                const iconBox = {
                    x: turnBlk.bbox.x + 26,
                    y: turnBlk.bbox.y + 4,
                    w: 24,
                    h: Math.max(16, turnBlk.bbox.h - 8),
                };
                // Ignore the white number pill if it slightly overlaps on the right by scanning left 20px
                const tightIconBox = { ...iconBox, w: 20 };
                whitePixelsInIconSlot = scanRegion(png, tightIconBox, (r, g, b) => r > 240 && g > 240 && b > 240).matches;
                darkPixelsInIconSlot = scanRegion(png, tightIconBox, (r, g, b) => r < 60 && g < 60 && b < 60).matches;
            }

            partA = {
                customCommentPx,
                hardcodedYellowPx,
                commentColorApplied: customCommentPx >= 500 && hardcodedYellowPx < 50,
                turnBlockBbox: turnBlk.bbox,
                whitePixelsInIconSlot,
                darkPixelsInIconSlot,
                darkIconApplied: darkPixelsInIconSlot >= 12 && whitePixelsInIconSlot < 10,
                pageErrors: diag.pageErrors,
            };
        } finally {
            await ctx.close();
        }
    }

    // Part B: text="colorOnBlack" (Dark blocks)
    let partB = {};
    {
        const ctx = await createCtx(browser, {
            localStorageInit: {
                'tw:addons': {
                    'editor-theme3': {
                        enabled: true,
                        text: 'colorOnBlack',
                    },
                },
            },
        });
        try {
            const page = await ctx.newPage();
            const diag = attachDiagnostics(page);
            await page.goto(editorUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
            await waitForEditorReady(page);
            await injectBlocksViaVm(page, [
                { id: 't3_dark', opcode: 'motion_movesteps', inputs: {}, fields: {}, next: null, topLevel: true, shadow: false, x: 40, y: 40 },
            ]);
            const png = await capturePng(page, shot('theme3_color_on_black'));
            const darkFill = scanRegion(
                png,
                { x: 315, y: 95, w: 240, h: 100 },
                (r, g, b) => r >= 25 && r <= 60 && g >= 25 && g <= 60 && b >= 25 && b <= 60
            );
            const blueStrokeText = scanRegion(
                png,
                { x: 315, y: 95, w: 240, h: 100 },
                (r, g, b) => b > 200 && r < 140
            );
            partB = {
                darkFillPx: darkFill.matches,
                blueStrokeTextPx: blueStrokeText.matches,
                colorOnBlackOk: darkFill.matches >= 400 && blueStrokeText.matches >= 80,
                pageErrors: diag.pageErrors,
            };
        } finally {
            await ctx.close();
        }
    }

    const pass =
        Boolean(partA.commentColorApplied) &&
        Boolean(partA.darkIconApplied) &&
        Boolean(partB.colorOnBlackOk) &&
        partA.pageErrors.length === 0 &&
        partB.pageErrors.length === 0;
    const reasons = [];
    if (!partA.commentColorApplied) reasons.push(`editor-theme3 comment-color ignored (customPx=${partA.customCommentPx}, yellowPx=${partA.hardcodedYellowPx})`);
    if (!partA.darkIconApplied) reasons.push(`editor-theme3 dark_icons not applied to rotate-right.svg (darkPx=${partA.darkPixelsInIconSlot}, whitePx=${partA.whitePixelsInIconSlot})`);
    if (!partB.colorOnBlackOk) reasons.push(`editor-theme3 colorOnBlack dark block fill/stroke missing (dark=${partB.darkFillPx}, blue=${partB.blueStrokeTextPx})`);

    return checkResult(
        'b11x_editor_theme3',
        'editor-theme3: comment-color, dark_icons in High Contrast (text=black), and colorOnBlack dark blocks',
        pass,
        { highContrast: partA, colorOnBlack: partB },
        reasons.join('; ') || null
    );
}

// ============================================================================
// CHECK 6: hide-flyout (zero 250px workspace jump when flyout opens/closes)
// ============================================================================

async function checkHideFlyout({ editorUrl }, browser) {
    const ctx = await createCtx(browser, {
        localStorageInit: {
            'tw:addons': {
                'hide-flyout': { enabled: true, toggle: 'cathover', speed: 'none', lockLoad: false },
            },
        },
    });
    try {
        const page = await ctx.newPage();
        const diag = attachDiagnostics(page);
        await page.goto(editorUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
        await waitForEditorReady(page);

        // Place a Motion block far enough right (x=280 world units) that it remains visible to the right of the 310px flyout!
        await injectBlocksViaVm(page, [
            { id: 'hf_blk', opcode: 'motion_movesteps', inputs: {}, fields: {}, next: null, topLevel: true, shadow: false, x: 280, y: 80 },
        ]);

        // Pointer in workspace -> flyout closed
        await page.mouse.move(650, 350);
        await waitForFrames(page, 8);
        await page.waitForTimeout(200);
        const pngClosed = await capturePng(page, shot('hide_flyout_closed'));

        // Scan workspace to the right of x=315 for our blue Motion block
        const isMotionBlue = (r, g, b) => r > 50 && r < 110 && g > 125 && g < 180 && b > 225;
        // Wait: in pre-B11, when flyout is closed, workspace starts at x=60, so x=280*0.675 ≈ 189 -> screen x ≈ 249!
        // Scan entire workspace (x=65..770, y=100..300) when closed to find the exact block X!
        const blkClosed = scanRegion(pngClosed, { x: 65, y: 100, w: 700, h: 200 }, isMotionBlue);

        // Now hover over left category rail (30, 160) -> flyout opens!
        await page.mouse.move(30, 160);
        await waitForFrames(page, 8);
        await page.waitForTimeout(250);
        const pngOpen = await capturePng(page, shot('hide_flyout_open'));

        // Verify flyout actually opened (diff inside x=62..308, y=100..500)
        const flyoutDiff = diffRegion(pngClosed, pngOpen, { x: 62, y: 100, w: 246, h: 400 }).changed;
        // Find the workspace block (strictly to the right of flyout x=314..770)
        const blkOpen = scanRegion(pngOpen, { x: 314, y: 100, w: 456, h: 200 }, isMotionBlue);

        // If block was at xClosed (e.g. ~500 in post-B11 because pan.x compensated by +250, or ~249 in pre-B11 jumping to ~499):
        const xClosed = blkClosed.bbox?.x ?? null;
        const xOpen = blkOpen.bbox?.x ?? null;
        const xJump = xClosed !== null && xOpen !== null ? Math.abs(xOpen - xClosed) : null;

        const flyoutOpened = flyoutDiff >= 2000;
        const zeroJump = xJump !== null && xJump <= 4;
        const pass = flyoutOpened && zeroJump && diag.pageErrors.length === 0;
        const reasons = [];
        if (!flyoutOpened) reasons.push(`flyout did not open on category hover (diff=${flyoutDiff})`);
        if (!zeroJump) reasons.push(`workspace block jumped by ${xJump}px on flyout open (closedX=${xClosed}, openX=${xOpen})`);

        return checkResult(
            'b11x_hide_flyout',
            'hide-flyout: flyout opens on category hover with zero 250px workspace jump',
            pass,
            {
                flyoutDiff,
                blkClosedBbox: blkClosed.bbox,
                blkOpenBbox: blkOpen.bbox,
                xJump,
                pageErrors: diag.pageErrors,
            },
            reasons.join('; ') || null
        );
    } finally {
        await ctx.close();
    }
}

// ============================================================================
// CHECK 7: columns (2-column category menu above flyout)
// ============================================================================

async function checkColumns({ editorUrl }, browser) {
    const ctx = await createCtx(browser, {
        localStorageInit: {
            'tw:addons': {
                columns: { enabled: true },
            },
        },
    });
    try {
        const page = await ctx.newPage();
        const diag = attachDiagnostics(page);
        await page.goto(editorUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
        await waitForEditorReady(page);
        const png = await capturePng(page, shot('columns_enabled'));

        // In 2-column mode (top 310px wide, ~200px tall), right-column categories (Sensing cyan, Operators green,
        // Variables orange, My Blocks pink) render colored category bubbles in x=155..200, y=95..250!
        // In vanilla 1-column rail, x=155..200, y=95..250 is the Motion flyout (only Motion blue blocks, no green/pink/orange bubbles).
        const rightColOperatorsGreen = scanRegion(
            png,
            { x: 150, y: 95, w: 60, h: 170 },
            (r, g, b) => g > 165 && r < 120 && b < 120
        );
        const rightColMyBlocksPink = scanRegion(
            png,
            { x: 150, y: 95, w: 60, h: 190 },
            (r, g, b) => r > 220 && g > 70 && g < 140 && b > 100 && b < 165
        );
        // And below the category menu (y=260..600), Motion flyout blocks start near x=8..55 (left of old 60px rail)!
        const flyoutLeftMotionBlue = scanRegion(
            png,
            { x: 8, y: 260, w: 48, h: 320 },
            (r, g, b) => r > 50 && r < 110 && g > 125 && g < 180 && b > 225
        );

        const hasSecondColumn = rightColOperatorsGreen.matches >= 40 && rightColMyBlocksPink.matches >= 40;
        const flyoutStartsAtLeft = flyoutLeftMotionBlue.matches >= 200;
        const pass = hasSecondColumn && flyoutStartsAtLeft && diag.pageErrors.length === 0;
        const reasons = [];
        if (!hasSecondColumn) reasons.push(`2nd category column missing (greenPx=${rightColOperatorsGreen.matches}, pinkPx=${rightColMyBlocksPink.matches})`);
        if (!flyoutStartsAtLeft) reasons.push(`flyout did not expand under 2-col categories to left edge (leftBluePx=${flyoutLeftMotionBlue.matches})`);

        return checkResult(
            'b11x_columns',
            'columns: 2-column category menu above full-width flyout',
            pass,
            {
                rightColOperatorsGreenPx: rightColOperatorsGreen.matches,
                rightColMyBlocksPinkPx: rightColMyBlocksPink.matches,
                flyoutLeftMotionBluePx: flyoutLeftMotionBlue.matches,
                pageErrors: diag.pageErrors,
            },
            reasons.join('; ') || null
        );
    } finally {
        await ctx.close();
    }
}

// ============================================================================
// CHECK 8: block-count (live host.notify() update without mouse move + hidden in ?player=1)
// ============================================================================

async function checkBlockCount({ editorUrl, baseUrl }, browser) {
    // Part A: live update in editor without any mouse movement after debounce
    let partA = {};
    {
        const ctx = await createCtx(browser, {
            localStorageInit: {
                'tw:addons': {
                    'block-count': { enabled: true },
                },
            },
        });
        try {
            const page = await ctx.newPage();
            const diag = attachDiagnostics(page);
            await page.goto(editorUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
            await waitForEditorReady(page);

            // Capture top-right menu bar at 0 blocks, keep pointer completely still
            const png0 = await capturePng(page, shot('block_count_0'));
            await clearTextTelemetry(page);
            // Inject 4 non-shadow blocks & emit PROJECT_CHANGED without moving mouse!
            await page.evaluate(() => {
                const target = window.vm.editingTarget;
                for (let i = 0; i < 4; i++) {
                    target.blocks.createBlock({
                        id: `bc_${i}`,
                        opcode: 'motion_movesteps',
                        inputs: {},
                        fields: {},
                        next: null,
                        topLevel: true,
                        shadow: false,
                        x: 40,
                        y: 40 + i * 60,
                    });
                }
                window.vm.emitWorkspaceUpdate();
                window.vm.runtime.emitProjectChanged();
            });
            // Wait 1600ms (> 1000ms debounce) with ZERO mouse events!
            await page.waitForTimeout(1600);
            const png4 = await capturePng(page, shot('block_count_4_idle'));
            const texts = allTexts(await getTextTelemetry(page));
            // The addon's span is a `.main-menu` flex child right after the Feedback button
            // (addons/block-count/blockcount.js:31-35), i.e. ~992..1130px at 1280x720, not flush right.
            const topRightDiff = diffRegion(png0, png4, { x: 985, y: 0, w: 150, h: 48 }).changed;
            const sawBlocks4 = texts.some(t => /^4 blocks$/.test(t.trim()));

            partA = {
                topRightDiff,
                sawBlocks4,
                liveUpdatedWithoutMouseMove: sawBlocks4 || topRightDiff >= 15,
                pageErrors: diag.pageErrors,
            };
        } finally {
            await ctx.close();
        }
    }

    // Part B: hidden in ?player=1 mode (editorOnly: true)
    let partB = {};
    {
        const ctx = await createCtx(browser, {
            localStorageInit: {
                'tw:addons': {
                    'block-count': { enabled: true },
                },
            },
        });
        try {
            const page = await ctx.newPage();
            const diag = attachDiagnostics(page);
            await page.goto(`${baseUrl}?player=1`, { waitUntil: 'domcontentloaded', timeout: 20000 });
            await waitForEditorReady(page);
            // Do NOT clear text telemetry before reading — rw_theme caches glyphs during boot!
            await page.mouse.move(640, 24);
            await waitForFrames(page, 6);
            await page.waitForTimeout(200);
            const texts = allTexts(await getTextTelemetry(page));
            const sawBlocksInPlayer = texts.some(t => /^\d+ (blocks?|ブロック)$/.test(t.trim()));
            partB = {
                sawBlocksInPlayer,
                hiddenInPlayerMode: !sawBlocksInPlayer,
                pageErrors: diag.pageErrors,
            };
        } finally {
            await ctx.close();
        }
    }

    const pass =
        Boolean(partA.liveUpdatedWithoutMouseMove) &&
        Boolean(partB.hiddenInPlayerMode) &&
        partA.pageErrors.length === 0 &&
        partB.pageErrors.length === 0;
    const reasons = [];
    if (!partA.liveUpdatedWithoutMouseMove) reasons.push(`block-count did not repaint after 1s debounce without mouse move (diff=${partA.topRightDiff}, sawBlocks4=${partA.sawBlocks4})`);
    if (!partB.hiddenInPlayerMode) reasons.push('block-count rendered its "N blocks" label in ?player=1 mode');

    return checkResult(
        'b11x_block_count',
        'block-count: live host.notify() repaint without mouse move & hidden in ?player=1',
        pass,
        { editorLiveUpdate: partA, playerMode: partB },
        reasons.join('; ') || null
    );
}

// ============================================================================
// CHECK 9: block-switching (clean menu labels without %1/raw opcode + custom argument_switches)
// ============================================================================

async function checkBlockSwitching({ editorUrl }, browser) {
    const ctx = await createCtx(browser, {
        localStorageInit: {
            'tw:addons': {
                'block-switching': {
                    enabled: true,
                    motion: true,
                    customargs: true,
                    customargsmode: 'defOnly',
                    noop: true,
                },
            },
        },
    });
    try {
        const page = await ctx.newPage();
        const diag = attachDiagnostics(page);
        await page.goto(editorUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
        await waitForEditorReady(page);

        await injectBlocksViaVm(page, [
            // 1. motion_setx to check clean labels (no "%1", no raw "motion setx")
            {
                id: 'bs_setx',
                opcode: 'motion_setx',
                inputs: { X: { name: 'X', block: 'bs_x_num', shadow: 'bs_x_num' } },
                fields: {},
                next: null,
                topLevel: true,
                shadow: false,
                x: 40,
                y: 40,
            },
            {
                id: 'bs_x_num',
                opcode: 'math_number',
                parent: 'bs_setx',
                inputs: {},
                fields: { NUM: { name: 'NUM', value: '0' } },
                next: null,
                topLevel: false,
                shadow: true,
            },
            // 2. procedures_definition with 2 string/number args ("alpha", "beta") and an argument reporter ("alpha") inside
            {
                id: 'bs_def',
                opcode: 'procedures_definition',
                inputs: { custom_block: { name: 'custom_block', block: 'bs_proto', shadow: 'bs_proto' } },
                fields: {},
                next: 'bs_use',
                topLevel: true,
                shadow: false,
                x: 40,
                y: 160,
            },
            {
                id: 'bs_proto',
                opcode: 'procedures_prototype',
                parent: 'bs_def',
                inputs: {
                    arg_a: { name: 'arg_a', block: 'bs_proto_a', shadow: 'bs_proto_a' },
                    arg_b: { name: 'arg_b', block: 'bs_proto_b', shadow: 'bs_proto_b' },
                },
                fields: {},
                next: null,
                topLevel: false,
                shadow: true,
                mutation: {
                    tagName: 'mutation',
                    children: [],
                    proccode: 'myFn %s %s',
                    argumentids: '["arg_a","arg_b"]',
                    argumentnames: '["alpha","beta"]',
                    argumentdefaults: '["",""]',
                    warp: 'false',
                },
            },
            {
                id: 'bs_proto_a',
                opcode: 'argument_reporter_string_number',
                parent: 'bs_proto',
                inputs: {},
                fields: { VALUE: { name: 'VALUE', value: 'alpha' } },
                next: null,
                topLevel: false,
                shadow: true,
            },
            {
                id: 'bs_proto_b',
                opcode: 'argument_reporter_string_number',
                parent: 'bs_proto',
                inputs: {},
                fields: { VALUE: { name: 'VALUE', value: 'beta' } },
                next: null,
                topLevel: false,
                shadow: true,
            },
            {
                id: 'bs_use',
                opcode: 'looks_say',
                parent: 'bs_def',
                inputs: { MESSAGE: { name: 'MESSAGE', block: 'bs_arg_rep', shadow: 'bs_say_sh' } },
                fields: {},
                next: null,
                topLevel: false,
                shadow: false,
            },
            {
                id: 'bs_say_sh',
                opcode: 'text',
                parent: 'bs_use',
                inputs: {},
                fields: { TEXT: { name: 'TEXT', value: 'hi' } },
                next: null,
                topLevel: false,
                shadow: true,
            },
            {
                id: 'bs_arg_rep',
                opcode: 'argument_reporter_string_number',
                parent: 'bs_use',
                inputs: {},
                fields: { VALUE: { name: 'VALUE', value: 'alpha' } },
                next: null,
                topLevel: false,
                shadow: false,
            },
        ]);

        const pngWs = await capturePng(page, shot('bs_workspace'));
        // Find motion_setx (blue block near top of workspace y=95..170)
        const setxBlk = scanRegion(
            pngWs,
            { x: 315, y: 95, w: 240, h: 85 },
            (r, g, b) => r > 50 && r < 110 && g > 125 && g < 180 && b > 225
        );
        const setxClick = setxBlk.bbox
            ? { x: Math.round(setxBlk.bbox.x + 24), y: Math.round(setxBlk.bbox.y + setxBlk.bbox.h / 2) }
            : { x: 365, y: 125 };

        await clearTextTelemetry(page);
        await page.mouse.click(setxClick.x, setxClick.y, { button: 'right' });
        await waitForFrames(page, 8);
        await page.waitForTimeout(200);
        await capturePng(page, shot('bs_setx_menu'));
        const setxTexts = allTexts(await getTextTelemetry(page));

        const hasSwitchEntry = setxTexts.some(t => /change x by|set y to|change y by/i.test(t));
        const leakedPlaceholder = setxTexts.some(t => /%\d/.test(t));
        const leakedRawOpcode = setxTexts.some(t => /\bmotion setx\b/i.test(t));
        const cleanMenuLabels = hasSwitchEntry && !leakedPlaceholder && !leakedRawOpcode;

        await page.keyboard.press('Escape');
        await waitForFrames(page, 4);

        // Find the purple looks_say block (r∈130..180, g∈80..130, b>220) below the pink define hat,
        // and locate the pink argument reporter pill ("alpha", r>220, g∈70..130, b∈100..165) inside it!
        const sayBlk = scanRegion(
            pngWs,
            { x: 315, y: 200, w: 300, h: 160 },
            (r, g, b) => r > 125 && r < 185 && g > 75 && g < 135 && b > 225
        );
        const argRepSearch = sayBlk.bbox
            ? { x: sayBlk.bbox.x + 20, y: sayBlk.bbox.y, w: sayBlk.bbox.w, h: sayBlk.bbox.h }
            : { x: 360, y: 250, w: 120, h: 50 };
        const argRep = scanRegion(
            pngWs,
            argRepSearch,
            (r, g, b) => r > 220 && g > 70 && g < 135 && b > 95 && b < 165
        );
        const argClick = argRep.bbox
            ? { x: Math.round(argRep.bbox.x + argRep.bbox.w / 2), y: Math.round(argRep.bbox.y + argRep.bbox.h / 2) }
            : { x: 400, y: 270 };

        await clearTextTelemetry(page);
        await page.mouse.click(argClick.x, argClick.y, { button: 'right' });
        await waitForFrames(page, 8);
        await page.waitForTimeout(200);
        await capturePng(page, shot('bs_arg_menu'));
        const argMenuTexts = allTexts(await getTextTelemetry(page));
        const hasBetaArgSwitch = argMenuTexts.some(t => t.trim() === 'beta');

        const pass = cleanMenuLabels && hasBetaArgSwitch && diag.pageErrors.length === 0;
        const reasons = [];
        if (!hasSwitchEntry) reasons.push('motion_setx context menu missing switch options');
        if (leakedPlaceholder) reasons.push('block-switching menu leaked raw %1 placeholder');
        if (leakedRawOpcode) reasons.push('block-switching menu leaked raw opcode "motion setx"');
        if (!hasBetaArgSwitch) reasons.push(`argument_switches missing "beta" on custom block argument reporter (clicked ${argClick.x},${argClick.y})`);

        return checkResult(
            'b11x_block_switching',
            'block-switching: clean menu labels (no %1/raw opcode) & custom argument switches',
            pass,
            {
                setxClick,
                hasSwitchEntry,
                leakedPlaceholder,
                leakedRawOpcode,
                argClick,
                argRepBbox: argRep.bbox,
                hasBetaArgSwitch,
                sampleSetxTexts: [...new Set(setxTexts)].slice(0, 20),
                sampleArgMenuTexts: [...new Set(argMenuTexts)].slice(0, 20),
                pageErrors: diag.pageErrors,
            },
            reasons.join('; ') || null
        );
    } finally {
        await ctx.close();
    }
}

// ============================================================================
// CHECK 10: tw-disable-cloud-variables (host.setCloudEnabled + Make a Variable modal + Edit menu)
// ============================================================================

async function checkDisableCloudVariables({ editorUrl }, browser) {
    const ctx = await createCtx(browser, {
        localStorageInit: {
            'tw:addons': {
                'tw-disable-cloud-variables': { enabled: true },
            },
        },
    });
    try {
        const page = await ctx.newPage();
        const diag = attachDiagnostics(page);
        await page.goto(editorUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
        await waitForEditorReady(page);

        const hasHostApi = await page.evaluate(() => typeof window.rustwarpHost?.setCloudEnabled === 'function');

        // 1. Open Variables category (index 7 in 9 categories -> y = 92 + 7*46 + 23 = 437)
        await page.mouse.click(30, 437);
        await waitForFrames(page, 10);
        await page.waitForTimeout(250);

        // Click "Make a Variable" button in flyout (top of Variables section, x=145, y=145..220)
        await clearTextTelemetry(page);
        let modalOpened = false;
        for (const tryY of [145, 165, 185, 210]) {
            await page.mouse.click(145, tryY);
            await waitForFrames(page, 6);
            await page.waitForTimeout(150);
            const t = allTexts(await getTextTelemetry(page));
            if (t.some(s => s.includes('New Variable') || s.includes('For all sprites'))) {
                modalOpened = true;
                break;
            }
        }
        await capturePng(page, shot('disable_cloud_var_modal'));
        const varModalTexts = allTexts(await getTextTelemetry(page));
        const cloudCheckboxShown = varModalTexts.some(t => /cloud variable/i.test(t));

        // Dismiss modal
        await page.keyboard.press('Escape');
        await waitForFrames(page, 6);

        // 2. Click Edit menu in menu bar to verify the cloud variables row.
        // The reference never hides it: scratch-gui components/menu-bar/menu-bar.jsx:803-841
        // always renders the row, and containers/tw-cloud-toggler.jsx:57 makes
        // `canUseCloudVariables` false in the web editor (reducers/mode.js:8 sets
        // `hasEverEnteredEditor: true`), so it is the disabled "Cloud Variables are not
        // Available" item. The addon only dispatches `tw/SET_CLOUD {cloud:false}`
        // (addons/addons/tw-disable-cloud-variables/userscript.js:1-6) and its manifest says
        // "You can still re-enable them using the Edit > Enable cloud variables menu".
        // Menu bar items: Settings (~50), File (~140), Edit (~205)
        const menuBarPng = await capturePng(page);
        await clearTextTelemetry(page);
        let editOpened = false;
        for (const tryX of [195, 210, 225, 180]) {
            await page.mouse.click(tryX, 24);
            await waitForFrames(page, 6);
            await page.waitForTimeout(120);
            const t = allTexts(await getTextTelemetry(page));
            if (t.some(s => /Turbo Mode|Restore/i.test(s))) {
                editOpened = true;
                break;
            }
        }
        const editTexts = allTexts(await getTextTelemetry(page));
        const cloudMenuRows = editTexts.filter(t => /cloud variables/i.test(t));
        // The row must still be there, disabled, with the reference's unavailable label.
        const cloudMenuUnavailable = cloudMenuRows.some(t => /not available/i.test(t));
        // ...and it must not become an actionable Enable/Disable toggle: in the web editor
        // `canUseCloudVariables` is false regardless of the addon.
        const cloudMenuToggle = cloudMenuRows.some(t => /\b(enable|disable) cloud variables\b/i.test(t));
        void menuBarPng;

        const pass =
            hasHostApi &&
            modalOpened &&
            !cloudCheckboxShown &&
            editOpened &&
            cloudMenuUnavailable &&
            !cloudMenuToggle &&
            diag.pageErrors.length === 0;
        const reasons = [];
        if (!hasHostApi) reasons.push('window.rustwarpHost.setCloudEnabled missing');
        if (!modalOpened) reasons.push('Make a Variable modal did not open');
        if (cloudCheckboxShown) reasons.push('Make a Variable modal still showed Cloud variable option');
        if (!editOpened) reasons.push('Edit menu did not open');
        if (!cloudMenuUnavailable) reasons.push('Edit menu lost the disabled "Cloud Variables are not Available" row');
        if (cloudMenuToggle) reasons.push('Edit menu showed an actionable Enable/Disable Cloud Variables row in the web editor');

        return checkResult(
            'b11x_tw_disable_cloud_variables',
            'tw-disable-cloud-variables: host API + hides cloud checkbox in modal, keeps the disabled Edit-menu row',
            pass,
            {
                hasHostApi,
                modalOpened,
                cloudCheckboxShown,
                editOpened,
                cloudMenuRows,
                cloudMenuUnavailable,
                cloudMenuToggle,
                pageErrors: diag.pageErrors,
            },
            reasons.join('; ') || null
        );
    } finally {
        await ctx.close();
    }
}

// ============================================================================
// CHECK 11: variable-manager (4th "Variables" tab + live searchable table)
// ============================================================================

async function checkVariableManager({ editorUrl }, browser) {
    const ctx = await createCtx(browser, {
        localStorageInit: {
            'tw:addons': {
                'variable-manager': { enabled: true },
            },
        },
    });
    try {
        const page = await ctx.newPage();
        const diag = attachDiagnostics(page);
        await page.goto(editorUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
        await waitForEditorReady(page);

        // With only variable-manager enabled (no find-bar), the 4th tab sits at x=302..418, y=50..92
        // (empty light-blue #e5f0ff background when absent; dark tab label + border when present).
        const pngBeforeClick = await capturePng(page, shot('var_mgr_before_click'));
        const fourthTabDarkPx = scanRegion(
            pngBeforeClick,
            { x: 310, y: 58, w: 98, h: 28 },
            (r, g, b) => r < 150 && g < 150 && b < 165
        ).matches;
        const sawVariablesTab = fourthTabDarkPx >= 35;

        // Click 4th tab (around x=345, y=72 — right of Sounds tab which ends ~302px)
        await clearTextTelemetry(page);
        await page.mouse.click(345, 72);
        await waitForFrames(page, 8);
        await page.waitForTimeout(250);
        const pngAfterClick = await capturePng(page, shot('var_mgr_tab_open'));
        const panelTexts = allTexts(await getTextTelemetry(page));
        const panelDiff = diffRegion(pngBeforeClick, pngAfterClick, { x: 10, y: 95, w: 740, h: 580 }).changed;

        const sawGlobalHeading = panelTexts.some(t => /for all sprites/i.test(t));
        const sawDefaultVar = panelTexts.some(t => t.includes('my variable'));
        const invokeOk = await page.evaluate(() => {
            try {
                const res = window.rustwarpHost?.addons?.invoke?.('getVariables', '{}');
                return Boolean(res && Array.isArray(res.global));
            } catch {
                return false;
            }
        });

        const pass =
            sawVariablesTab &&
            panelDiff >= 5000 &&
            (sawGlobalHeading || sawDefaultVar) &&
            invokeOk &&
            diag.pageErrors.length === 0;
        const reasons = [];
        if (!sawVariablesTab) reasons.push(`4th "Variables" tab not rendered in tab bar (fourthTabDarkPx=${fourthTabDarkPx})`);
        if (panelDiff < 5000) reasons.push(`clicking Variables tab did not switch editor panel (diff=${panelDiff})`);
        if (!sawGlobalHeading && !sawDefaultVar) reasons.push('Variables panel missing "For all sprites" / "my variable"');
        if (!invokeOk) reasons.push('addons.invoke("getVariables") not wired');

        return checkResult(
            'b11x_variable_manager',
            'variable-manager: 4th Variables tab, live table UI, and runtime getVariables bridge',
            pass,
            {
                fourthTabDarkPx,
                sawVariablesTab,
                panelDiff,
                sawGlobalHeading,
                sawDefaultVar,
                invokeOk,
                pageErrors: diag.pageErrors,
            },
            reasons.join('; ') || null
        );
    } finally {
        await ctx.close();
    }
}

// ============================================================================
// CHECK 12: editor-devtools (Ctrl/Cmd+Arrow costume switching + paste_at_cursor)
// ============================================================================

async function checkEditorDevtools({ editorUrl }, browser) {
    const ctx = await createCtx(browser, {
        localStorageInit: {
            'tw:addons': {
                'editor-devtools': {
                    enabled: true,
                    enableCleanUpPlus: true,
                    enablePasteBlocksAtMouse: true,
                },
            },
        },
    });
    try {
        const page = await ctx.newPage();
        const diag = attachDiagnostics(page);
        await page.goto(editorUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
        await waitForEditorReady(page);

        // Part A: Ctrl/Cmd+ArrowRight / ArrowLeft switches costumes on Costumes tab.
        // The default project ships a single costume, so duplicate it first: DevTools.js:615-622
        // only moves to the next/previous costume entry, which is a no-op with one costume.
        await page.evaluate(async () => {
            const target = window.vm.editingTarget;
            const base = target.sprite.costumes[0];
            for (let i = 2; i <= 4; i++) {
                await window.vm.addCostume(`${base.assetId}.${base.dataFormat}`, {
                    ...base,
                    name: `dextra_costume_${i}`,
                });
            }
            // addCostume selects the new costume; start the shortcut check from costume 0.
            window.vm.editingTarget.setCostume(0);
            window.vm.emitTargetsUpdate();
        });
        await waitForFrames(page, 8);
        await page.waitForTimeout(200);
        await page.mouse.click(125, 72); // Costumes tab
        await waitForFrames(page, 8);
        await page.waitForTimeout(200);
        // Click neutral paint canvas area so no text input is focused
        await page.mouse.click(500, 400);
        await waitForFrames(page, 4);
        const costume0 = await page.evaluate(() => window.vm.editingTarget.currentCostume);
        await page.keyboard.press(`${MOD_KEY}+ArrowRight`);
        await waitForFrames(page, 8);
        await page.waitForTimeout(200);
        const costume1 = await page.evaluate(() => window.vm.editingTarget.currentCostume);
        await page.keyboard.press(`${MOD_KEY}+ArrowLeft`);
        await waitForFrames(page, 8);
        await page.waitForTimeout(200);
        const costumeBack = await page.evaluate(() => window.vm.editingTarget.currentCostume);
        const costumeShortcutOk = costume0 === 0 && costume1 === 1 && costumeBack === 0;

        // Part B: paste_at_cursor on Code tab
        await page.mouse.click(45, 72); // Code tab
        await waitForFrames(page, 8);
        await injectBlocksViaVm(page, [
            {
                id: 'dt_src',
                opcode: 'motion_movesteps',
                inputs: { STEPS: { name: 'STEPS', block: 'dt_num', shadow: 'dt_num' } },
                fields: {},
                next: null,
                topLevel: true,
                shadow: false,
                x: 40,
                y: 40,
            },
            {
                id: 'dt_num',
                opcode: 'math_number',
                parent: 'dt_src',
                inputs: {},
                fields: { NUM: { name: 'NUM', value: '10' } },
                next: null,
                topLevel: false,
                shadow: true,
            },
        ]);
        const pngWs = await capturePng(page, shot('devtools_before_paste'));
        const srcBlk = scanRegion(
            pngWs,
            { x: 315, y: 95, w: 240, h: 90 },
            (r, g, b) => r > 50 && r < 110 && g > 125 && g < 180 && b > 225
        );
        const srcClick = srcBlk.bbox
            ? { x: Math.round(srcBlk.bbox.x + 28), y: Math.round(srcBlk.bbox.y + srcBlk.bbox.h / 2) }
            : { x: 365, y: 125 };

        await page.mouse.click(srcClick.x, srcClick.y);
        await waitForFrames(page, 6);
        await page.keyboard.press(`${MOD_KEY}+c`);
        await waitForFrames(page, 4);
        // Move cursor far away to bottom-right of workspace (680, 480) before pasting
        await page.mouse.move(680, 480);
        await waitForFrames(page, 4);
        await page.keyboard.press(`${MOD_KEY}+v`);
        await waitForFrames(page, 10);
        await page.waitForTimeout(250);
        await capturePng(page, shot('devtools_after_paste'));

        const blocksAfterPaste = await page.evaluate(() => {
            const blocks = window.vm.editingTarget.blocks._blocks;
            return Object.values(blocks)
                .filter(b => b.topLevel && !b.shadow)
                .map(b => ({ id: b.id, x: Math.round(b.x), y: Math.round(b.y) }));
        });
        const pasted = blocksAfterPaste.find(b => b.id !== 'dt_src') ?? null;
        // Without paste_at_cursor, paste offsets by (+20, +20) => (60, 60).
        // With paste_at_cursor at screen (680, 480) => world x > 300, y > 300!
        const pasteAtCursorOk = Boolean(pasted && pasted.x > 250 && pasted.y > 250);

        const pass = costumeShortcutOk && pasteAtCursorOk && diag.pageErrors.length === 0;
        const reasons = [];
        if (!costumeShortcutOk) reasons.push(`Ctrl/Cmd+Arrow costume switching failed (${costume0} -> ${costume1} -> ${costumeBack})`);
        if (!pasteAtCursorOk) reasons.push(`paste_at_cursor did not paste near cursor (blocks=${JSON.stringify(blocksAfterPaste)})`);

        return checkResult(
            'b11x_editor_devtools',
            'editor-devtools: Ctrl/Cmd+Arrow costume switching & paste_at_cursor',
            pass,
            {
                costumeSequence: [costume0, costume1, costumeBack],
                costumeShortcutOk,
                blocksAfterPaste,
                pasteAtCursorOk,
                pageErrors: diag.pageErrors,
            },
            reasons.join('; ') || null
        );
    } finally {
        await ctx.close();
    }
}

// ============================================================================
// CHECK 13: custom-zoom (startZoom initial application + autohide + wheel zoomSpeed scaling)
// ============================================================================

async function checkCustomZoom({ editorUrl }, browser) {
    // Helper: load with given zoomSpeed, startZoom=100, zoom out with 4 Ctrl+Wheel ticks, return block height
    async function measureWheelZoomHeight(zoomSpeed) {
        const ctx = await createCtx(browser, {
            localStorageInit: {
                'tw:addons': {
                    'custom-zoom': {
                        enabled: true,
                        minZoom: 10,
                        maxZoom: 300,
                        startZoom: 150,
                        zoomSpeed,
                        autohide: zoomSpeed === 200,
                        speed: 'none',
                    },
                },
            },
        });
        try {
            const page = await ctx.newPage();
            const diag = attachDiagnostics(page);
            await page.goto(editorUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
            await waitForEditorReady(page);
            await injectBlocksViaVm(page, [
                {
                    id: 'cz_blk',
                    opcode: 'motion_movesteps',
                    inputs: { STEPS: { name: 'STEPS', block: 'cz_num', shadow: 'cz_num' } },
                    fields: {},
                    next: null,
                    topLevel: true,
                    shadow: false,
                    x: 40,
                    y: 40,
                },
                {
                    id: 'cz_num',
                    opcode: 'math_number',
                    parent: 'cz_blk',
                    inputs: {},
                    fields: { NUM: { name: 'NUM', value: '10' } },
                    next: null,
                    topLevel: false,
                    shadow: true,
                },
            ]);

            const isMotionBlue = (r, g, b) => r > 50 && r < 110 && g > 125 && g < 180 && b > 225;
            await page.mouse.move(480, 300);
            await waitForFrames(page, 6);
            const pngInit = await capturePng(page, zoomSpeed === 200 ? shot('custom_zoom_away') : null);
            const initHeight = scanRegion(pngInit, { x: 315, y: 95, w: 420, h: 240 }, isMotionBlue).bbox?.h ?? 0;

            let zoomBtnsDiff = null;
            if (zoomSpeed === 200) {
                await page.mouse.move(750, 650);
                await waitForFrames(page, 8);
                await page.waitForTimeout(200);
                const pngHover = await capturePng(page, shot('custom_zoom_hover'));
                zoomBtnsDiff = diffRegion(pngInit, pngHover, { x: 710, y: 520, w: 72, h: 170 }).changed;
            }

            // Zoom out with 1 gentle Ctrl+Wheel tick (deltaY=40) so neither speed50 nor speed200 hits minZoom floor!
            await page.mouse.move(480, 260);
            await page.keyboard.down('Control');
            await page.mouse.wheel(0, 40);
            await waitForFrames(page, 4);
            await page.keyboard.up('Control');
            await waitForFrames(page, 8);
            await page.waitForTimeout(180);
            const pngAfterWheel = await capturePng(page, shot(`custom_zoom_wheel_${zoomSpeed}`));
            const afterWheelHeight = scanRegion(pngAfterWheel, { x: 315, y: 95, w: 440, h: 360 }, isMotionBlue).bbox?.h ?? 0;

            return {
                zoomSpeed,
                initHeight,
                afterWheelHeight,
                zoomBtnsDiff,
                pageErrors: diag.pageErrors,
            };
        } finally {
            await ctx.close();
        }
    }

    const slow = await measureWheelZoomHeight(50);
    const fast = await measureWheelZoomHeight(200);

    const startZoomApplied = fast.initHeight >= 58 && slow.initHeight >= 58;
    const autohideRevealed = (fast.zoomBtnsDiff ?? 0) >= 150;
    // With zoomSpeed=200 vs zoomSpeed=50, 4 identical zoom-out wheel ticks MUST shrink block noticeably more at speed=200!
    const wheelSpeedScaled =
        slow.afterWheelHeight > 0 &&
        fast.afterWheelHeight > 0 &&
        slow.afterWheelHeight - fast.afterWheelHeight >= 6;
    const allErrors = [...slow.pageErrors, ...fast.pageErrors];
    const pass = startZoomApplied && autohideRevealed && wheelSpeedScaled && allErrors.length === 0;

    const reasons = [];
    if (!startZoomApplied) reasons.push(`startZoom=150 not applied initially (initHeight fast=${fast.initHeight}px, slow=${slow.initHeight}px)`);
    if (!autohideRevealed) reasons.push(`autohide zoom controls did not appear on hover (diff=${fast.zoomBtnsDiff})`);
    if (!wheelSpeedScaled) {
        reasons.push(
            `Ctrl+Wheel zoom ignored zoomSpeed setting (height after 4 ticks: speed50=${slow.afterWheelHeight}px vs speed200=${fast.afterWheelHeight}px)`
        );
    }

    return checkResult(
        'b11x_custom_zoom',
        'custom-zoom: startZoom=150, autohide hover controls, and Ctrl+Wheel zoomSpeed scaling',
        pass,
        {
            slow,
            fast,
            startZoomApplied,
            autohideRevealed,
            wheelSpeedScaled,
        },
        reasons.join('; ') || null
    );
}

// ============================================================================
// CHECK 14: custom-menu-bar (1124px breakpoint parity + hide carets in labels mode)
// ============================================================================

async function checkCustomMenuBar1124({ editorUrl }, browser) {
    // Helper: capture menu bar text telemetry FROM INITIAL BOOT (before glyph caching!) + exact Project input left X
    async function probeMenuBar(width, addonsLs = null) {
        const ctx = await createCtx(browser, {
            viewport: { width, height: 720 },
            localStorageInit: addonsLs ? { 'tw:addons': addonsLs } : null,
        });
        try {
            const page = await ctx.newPage();
            const diag = attachDiagnostics(page);
            await page.goto(editorUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
            await waitForEditorReady(page);
            // Read text telemetry accumulated during boot (do NOT clear first!)
            const texts = allTexts(await getTextTelemetry(page));
            const png = await capturePng(page, shot(`menu_bar_${width}_${addonsLs ? addonsLs['custom-menu-bar']?.['menu-labels'] || 'on' : 'default'}`));
            const hasSettingsLabel = texts.some(t => t.trim() === 'Settings');
            const hasFileLabel = texts.some(t => t.trim() === 'File');
            const hasEditLabel = texts.some(t => t.trim() === 'Edit');
            // Locate the Project title input box (solid pink-white fill at y=11, above text baseline, >=30px run)
            // Works for both unhovered rgb(255,121,121) and hovered rgb(255,165,165) without matching menu text AA!
            let projectInputLeft = null;
            let run = 0;
            let runStart = null;
            for (let x = 100; x < Math.min(720, png.width); x++) {
                const [r, g, b] = getPixel(png, x, 11);
                if (r > 240 && g > 105 && g < 185 && b > 105 && b < 185) {
                    if (run === 0) runStart = x;
                    run++;
                    if (run >= 30) {
                        projectInputLeft = runStart;
                        break;
                    }
                } else {
                    run = 0;
                    runStart = null;
                }
            }
            return {
                width,
                hasSettingsLabel,
                hasFileLabel,
                hasEditLabel,
                projectInputLeft,
                pageErrors: diag.pageErrors,
            };
        } finally {
            await ctx.close();
        }
    }

    // 1. At 1140px (> 1124px): labels MUST be visible
    const at1140 = await probeMenuBar(1140, { 'custom-menu-bar': { enabled: true, 'menu-labels': 'both' } });
    // 2. At 1100px (<= 1124px and > 1024px!): labels MUST collapse to icons-only!
    const at1100 = await probeMenuBar(1100, { 'custom-menu-bar': { enabled: true, 'menu-labels': 'both' } });
    // 3. Vanilla (custom-menu-bar disabled) at 1100px (<= 1124px): ALSO collapses to icons-only!
    const at1100Vanilla = await probeMenuBar(1100, null);
    // 4. At 1280px with menu-labels="labels": labels shown AND icons+carets hidden!
    // Pre-B11 renders 3×8px carets -> projectInputLeft ≈ 369; post-B11 hides carets -> projectInputLeft <= 350!
    const at1280Both = await probeMenuBar(1280, { 'custom-menu-bar': { enabled: true, 'menu-labels': 'both' } });
    const at1280Labels = await probeMenuBar(1280, { 'custom-menu-bar': { enabled: true, 'menu-labels': 'labels' } });

    const labelsShownAbove1124 = at1140.hasSettingsLabel && at1140.hasFileLabel && at1140.hasEditLabel;
    const collapsedAt1100Addon =
        !at1100.hasSettingsLabel &&
        !at1100.hasFileLabel &&
        !at1100.hasEditLabel &&
        at1140.projectInputLeft !== null &&
        at1100.projectInputLeft !== null &&
        (at1140.projectInputLeft - at1100.projectInputLeft) >= 150;
    const collapsedAt1100Vanilla =
        !at1100Vanilla.hasSettingsLabel &&
        !at1100Vanilla.hasFileLabel &&
        !at1100Vanilla.hasEditLabel &&
        at1140.projectInputLeft !== null &&
        at1100Vanilla.projectInputLeft !== null &&
        (at1140.projectInputLeft - at1100Vanilla.projectInputLeft) >= 150;
    // In `both` mode: 5×(20px icon + 4px gap) + 3×(8px caret) = 144px wider than `labels` mode without carets!
    // (In pre-B11, only icons are hidden -> delta is only ~120px; hiding 3×8px carets brings delta to ~144px!)
    const labelsDelta =
        at1280Both.projectInputLeft !== null && at1280Labels.projectInputLeft !== null
            ? at1280Both.projectInputLeft - at1280Labels.projectInputLeft
            : 0;
    const labelsModeHidesIconsAndCarets =
        at1280Labels.hasSettingsLabel &&
        at1280Labels.hasFileLabel &&
        labelsDelta >= 136;

    const allErrors = [
        ...at1140.pageErrors,
        ...at1100.pageErrors,
        ...at1100Vanilla.pageErrors,
        ...at1280Both.pageErrors,
        ...at1280Labels.pageErrors,
    ];
    const pass =
        labelsShownAbove1124 &&
        collapsedAt1100Addon &&
        collapsedAt1100Vanilla &&
        labelsModeHidesIconsAndCarets &&
        allErrors.length === 0;

    const reasons = [];
    if (!labelsShownAbove1124) reasons.push('labels missing at 1140px (> 1124px)');
    if (!collapsedAt1100Addon) {
        reasons.push(
            `custom-menu-bar did not collapse to icons at 1100px (<= 1124px; projectInputLeft 1140=${at1140.projectInputLeft}, 1100=${at1100.projectInputLeft})`
        );
    }
    if (!collapsedAt1100Vanilla) {
        reasons.push(
            `vanilla menu bar did not collapse to icons at 1100px (<= 1124px; projectInputLeft 1140=${at1140.projectInputLeft}, 1100=${at1100Vanilla.projectInputLeft})`
        );
    }
    if (!labelsModeHidesIconsAndCarets) {
        reasons.push(
            `labels mode did not hide icons+carets (projectInputLeft both=${at1280Both.projectInputLeft}, labels=${at1280Labels.projectInputLeft}, delta=${labelsDelta}px < 136px)`
        );
    }

    return checkResult(
        'b11x_custom_menu_bar_1124px',
        'custom-menu-bar: 1124px breakpoint parity (1140px labels vs 1100px icons) & hide icons/carets in labels mode',
        pass,
        {
            at1140,
            at1100,
            at1100Vanilla,
            at1280Both,
            at1280Labels,
            labelsDelta,
            labelsShownAbove1124,
            collapsedAt1100Addon,
            collapsedAt1100Vanilla,
            labelsModeHidesIconsAndCarets,
        },
        reasons.join('; ') || null
    );
}

// ============================================================================
// RUNNER
// ============================================================================

async function runCheck(fn, id, fallbackName, site, browser) {
    const t0 = Date.now();
    try {
        const res = await fn(site, browser);
        return { ...res, durationMs: Date.now() - t0 };
    } catch (err) {
        return {
            ...checkResult(id, fallbackName, false, { crashed: true }, `Exception: ${err?.message || String(err)}`),
            durationMs: Date.now() - t0,
        };
    }
}

async function main() {
    const startTime = Date.now();
    const outPath = resolve(cli.out);
    await mkdir(dirname(outPath), { recursive: true });
    if (SAVE_SCREENSHOTS) {
        await mkdir(ARTIFACTS_DIR, { recursive: true });
    }

    const checks = [];
    await withStaticSite(cli.build, async baseUrl => {
        // `web/index.html` (`/`) is the player-only homepage since PR #102
        // (`web/routing.js`). Everything below is an editor check except
        // `checkAddonsHtmlPolish`, which drives the separate `addons.html`
        // document, so the two URLs are passed side by side.
        const editorUrl = new URL('editor.html', baseUrl).href;
        const site = { baseUrl, editorUrl };
        const browser = await launchChromium();
        try {
            const specs = [
                [checkFindBarScrollHeight, 'b11x_find_bar_scroll_height', 'find-bar ScrollArea height'],
                [checkAddonsHtmlPolish, 'b11x_addons_html_polish', 'addons.html polish & GAP-7'],
                [checkCatBlocks, 'b11x_cat_blocks', 'cat-blocks'],
                [checkZebraStriping, 'b11x_zebra_striping', 'zebra-striping'],
                [checkEditorTheme3, 'b11x_editor_theme3', 'editor-theme3'],
                [checkHideFlyout, 'b11x_hide_flyout', 'hide-flyout'],
                [checkColumns, 'b11x_columns', 'columns'],
                [checkBlockCount, 'b11x_block_count', 'block-count'],
                [checkBlockSwitching, 'b11x_block_switching', 'block-switching'],
                [checkDisableCloudVariables, 'b11x_tw_disable_cloud_variables', 'tw-disable-cloud-variables'],
                [checkVariableManager, 'b11x_variable_manager', 'variable-manager'],
                [checkEditorDevtools, 'b11x_editor_devtools', 'editor-devtools'],
                [checkCustomZoom, 'b11x_custom_zoom', 'custom-zoom'],
                [checkCustomMenuBar1124, 'b11x_custom_menu_bar_1124px', 'custom-menu-bar 1124px'],
            ];
            for (const [fn, id, name] of specs) {
                const result = await runCheck(fn, id, name, site, browser);
                checks.push(result);
                console.error(`[${result.pass ? 'PASS' : 'FAIL'}] ${result.id} (${result.durationMs}ms)${result.reason ? ' — ' + result.reason : ''}`);
            }
        } finally {
            await browser.close();
        }
    });

    const passed = checks.filter(c => c.pass).length;
    const failed = checks.length - passed;
    const crashed = checks.filter(c => c.details?.crashed).length;
    const report = {
        suite: 'batch11-extras',
        buildDir: resolve(cli.build),
        timestamp: new Date().toISOString(),
        durationMs: Date.now() - startTime,
        summary: {
            total: checks.length,
            passed,
            failed,
            crashed,
        },
        checks,
    };

    await writeFile(outPath, JSON.stringify(report, null, 2) + '\n');
    console.log(JSON.stringify(report, null, 2));
    if (failed > 0) {
        process.exitCode = 1;
    }
}

main().catch(err => {
    console.error(JSON.stringify({ fatalError: String(err?.stack || err?.message || err) }));
    process.exit(2);
});
