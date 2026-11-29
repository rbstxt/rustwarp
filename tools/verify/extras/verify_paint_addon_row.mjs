#!/usr/bin/env node
// Paint addon bottom-row parity harness: `paint-snap` and `onion-skinning` toolbar groups.
//
// User report: the two addon groups under the costume editor drew the wrong icons, dividers,
// button shapes and selected state. The reference build's DOM
// (`reference/scratch-gui/src/addons/addons/paint-snap/ui.js:31-78`,
// `addons/onion-skinning/userscript.js:582-606`) copies scratch-paint's zoom-button markup, so
// the groups must be indistinguishable from the zoom group: `padding: .35rem`,
// `border: 1px solid $ui-pane-border`, `border-radius: 0` with 4px only on the outer corners,
// `border-left: none` on later buttons, a 20px `.button-group-button-icon`, and (when enabled)
// a `$looks-secondary` fill with the icon forced to white.
//
// Each check opens the costume editor with both addons enabled and diffs the bottom-row region
// against the pinned Reference TurboWarp build. When `--ref` is missing or fails to build, the
// pixel checks fall back to structural assertions against the values cited above, so they still
// catch a regression in CI without the reference artifact.
//
// Usage:
//   node verify_paint_addon_row.mjs [--build <web/dist>] [--ref <ref build>] [--out <json>]
//                                   [--only id1,id2] [--no-shots] [--no-ref]

import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

import { withStaticSite } from '../../pixeldiff/static-site.mjs';
import {
    DEFAULT_BUILD_DIR as DEFAULT_BUILD,
    DEFAULT_OUT_DIR,
    DEFAULT_REF_BUILD_DIR as DEFAULT_REF,
    capturePngSafe,
    chromium,
    diffRegion,
    getChromiumLaunchOptions,
    scanRegion,
    waitForEditorReady,
    waitForFrames,
} from '../helpers.mjs';

const { values: cli } = parseArgs({
    options: {
        build: { type: 'string', default: DEFAULT_BUILD },
        ref: { type: 'string', default: DEFAULT_REF },
        out: { type: 'string', default: join(DEFAULT_OUT_DIR, 'paint-addon-row/report.json') },
        only: { type: 'string', default: '' },
        shots: { type: 'boolean', default: true },
        'no-shots': { type: 'boolean', default: false },
        'no-ref': { type: 'boolean', default: false },
    },
});

const OPTS = {
    build: resolve(cli.build),
    ref: resolve(cli.ref),
    out: resolve(cli.out),
    only: cli.only ? new Set(cli.only.split(',').map(s => s.trim()).filter(Boolean)) : null,
    shots: cli.shots && !cli['no-shots'],
    useRef: !cli['no-ref'],
};
const SHOTS_DIR = join(dirname(OPTS.out), 'shots');
const VIEWPORT = { width: 1280, height: 720 };

// Canonical TurboWarp defaults, with only the two paint addons enabled.
const DISABLED_ADDONS = Object.fromEntries(
    [
        'bitmap-copy', 'block-cherry-picking', 'block-switching', 'block-duplicate', 'color-picker',
        'drag-drop', 'editor-searchable-dropdowns', 'editor-comment-previews', 'editor-devtools',
        'find-bar', 'folders', 'jump-to-def', 'middle-click-popup', 'move-to-top-bottom', 'pause',
        'mute-project', 'paint-skew', 'pick-colors-from-stage', 'rename-broadcasts',
        'reorder-custom-inputs',
    ].map(id => [id, { enabled: false }])
);
const BOTH_ADDONS = {
    ...DISABLED_ADDONS,
    'paint-snap': { enabled: true, 'enable-default': true },
    'onion-skinning': { enabled: true, default: true },
};

// Bottom-row band: scratch-paint components/paint-editor/paint-editor.css:168-170
// (`.canvas-controls { height: 36px; margin-top: 4px }`). At the canonical 1280×720 the paint
// editor's detail area starts at y=93 and the row sits at y=636.5..672.5, so the band below
// covers the row plus the 22px popover arrow gap above it.
const ROW_RECT = { x: 400, y: 630, w: 470, h: 44 };
const ADDON_BAND_RECT = { x: 460, y: 630, w: 200, h: 44 };

// Theme tokens that make the structural fallback meaningful without reference pixels.
const ACCENT_RED = [255, 76, 76]; // reference/scratch-gui/src/lib/themes/accent/red.js:6
const LIGHT_BORDER = [217, 217, 217]; // 1px 15% black over white (lib/themes/gui/light.js:19)

const checks = [];

function checkResult(id, name, pass, details, reason = null) {
    return { id, name, pass, details, reason: pass ? null : reason };
}

function wanted(id) {
    return !OPTS.only || OPTS.only.has(id);
}

async function launchBrowser() {
    return chromium.launch(getChromiumLaunchOptions());
}

function contextScript({ addons, theme, locale }) {
    return ({ addons: addonsInit, theme: themeInit, locale: localeInit }) => {
        try {
            if (typeof localStorage === 'undefined') return;
            localStorage.setItem('tw:addons', JSON.stringify(addonsInit));
            localStorage.setItem('tw:theme', JSON.stringify(themeInit));
            localStorage.setItem('tw:language', localeInit);
        } catch {
            // ignore storage errors
        }
    };
}

async function openCostumeTab(page) {
    await page.evaluate(() => {
        const tab = [...document.querySelectorAll('[class*="gui_tab_"]')].find(el =>
            /^(Costumes|コスチューム)$/.test(el.textContent.trim())
        );
        if (tab) tab.click();
    });
    await waitForFrames(page, 12);
    await page.waitForTimeout(400);
}

async function captureRow(page, savePath) {
    return capturePngSafe(page, { savePath, clip: ROW_RECT });
}

function scanAccent(png, rect) {
    return scanRegion(png, rect, (r, g, b) =>
        Math.abs(r - ACCENT_RED[0]) <= 6 &&
        Math.abs(g - ACCENT_RED[1]) <= 6 &&
        Math.abs(b - ACCENT_RED[2]) <= 6
    ).matches;
}

function hasLightBorder(png, rect) {
    return scanRegion(png, rect, (r, g, b) =>
        Math.abs(r - LIGHT_BORDER[0]) <= 3 &&
        Math.abs(g - LIGHT_BORDER[1]) <= 3 &&
        Math.abs(b - LIGHT_BORDER[2]) <= 3
    ).matches;
}

// ---------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------

async function checkRowParity(baseUrl, refUrl, browser, { theme, locale }) {
    const label = `${theme}_${locale}`;
    const id = `paint_addon_row_parity_${label}`;
    if (!wanted(id)) return null;
    const context = await browser.newContext({
        viewport: VIEWPORT,
        deviceScaleFactor: 1,
        locale: locale === 'ja' ? 'ja-JP' : 'en-US',
    });
    try {
        await context.addInitScript(contextScript({ addons: BOTH_ADDONS, theme, locale }));
        const page = await context.newPage();
        // `web/index.html` (`/`) is the player-only homepage since PR #102 (`web/routing.js`);
        // every check here drives the RustWarp editor document.
        await page.goto(new URL('editor.html', baseUrl).href, { waitUntil: 'domcontentloaded', timeout: 30000 });
        await waitForEditorReady(page);
        await openCostumeTab(page);
        const rwPng = await captureRow(
            page,
            OPTS.shots ? join(SHOTS_DIR, `${label}-rw.png`) : null
        );

        const details = {
            theme,
            locale,
            region: ROW_RECT,
            // Structural fallbacks: the enabled `paint-snap` and `onion-skinning` toggles both
            // fill with `$looks-secondary` (accent red), and every button keeps a 1px
            // `$ui-pane-border` outline.
            rwAccentPx: scanAccent(rwPng, ADDON_BAND_RECT),
            rwBorderPx: hasLightBorder(rwPng, ADDON_BAND_RECT),
        };
        const structuralPass = details.rwAccentPx >= 300 && details.rwBorderPx >= 40;

        if (!refUrl) {
            return checkResult(
                id,
                `Paint addon bottom row (${label}) matches Reference TurboWarp`,
                structuralPass,
                details,
                `structural fallback failed: accentPx=${details.rwAccentPx} borderPx=${details.rwBorderPx}`
            );
        }

        const refContext = await browser.newContext({
            viewport: VIEWPORT,
            deviceScaleFactor: 1,
            locale: locale === 'ja' ? 'ja-JP' : 'en-US',
        });
        let refPng;
        try {
            await refContext.addInitScript(contextScript({ addons: BOTH_ADDONS, theme, locale }));
            const refPage = await refContext.newPage();
            await refPage.goto(refUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
            await refPage.waitForSelector('[class*="paint-editor_canvas-controls"]', { timeout: 30000 });
            await openCostumeTab(refPage);
            refPng = await captureRow(
                refPage,
                OPTS.shots ? join(SHOTS_DIR, `${label}-ref.png`) : null
            );
        } finally {
            await refContext.close();
        }

        const diff = diffRegion(rwPng, refPng, { x: 0, y: 0, w: ROW_RECT.w, h: ROW_RECT.h }, 18);
        details.diff = diff;
        // The whole 470×44 band, the 200×44 addon band specifically, and the count of pixels that
        // differ by more than 64/255 (geometry/shape shifts, not antialiasing).
        const addonLocal = {
            x: ADDON_BAND_RECT.x - ROW_RECT.x,
            y: ADDON_BAND_RECT.y - ROW_RECT.y,
            w: ADDON_BAND_RECT.w,
            h: ADDON_BAND_RECT.h,
        };
        details.addonDiff = diffRegion(rwPng, refPng, addonLocal, 18);
        details.addonDiff64 = diffRegion(rwPng, refPng, addonLocal, 64);

        const pass =
            structuralPass && details.addonDiff.ratio <= 0.06 && details.addonDiff64.ratio <= 0.02;
        const reasons = [];
        if (!structuralPass) {
            reasons.push(
                `structural fallback failed: accentPx=${details.rwAccentPx} borderPx=${details.rwBorderPx}`
            );
        }
        if (details.addonDiff.ratio > 0.06) {
            reasons.push(`addon band >16/255 diff ${(details.addonDiff.ratio * 100).toFixed(2)}% > 6%`);
        }
        if (details.addonDiff64.ratio > 0.02) {
            reasons.push(
                `addon band >64/255 diff ${(details.addonDiff64.ratio * 100).toFixed(2)}% > 2%`
            );
        }
        return checkResult(
            id,
            `Paint addon bottom row (${label}) matches Reference TurboWarp`,
            pass,
            details,
            reasons.join('; ')
        );
    } finally {
        await context.close();
    }
}

async function checkSettingsPopover(baseUrl, refUrl, browser, { theme, locale, addon }) {
    const label = `${addon}_${theme}_${locale}`;
    const id = `paint_addon_popover_${label}`;
    if (!wanted(id)) return null;
    const rect = { x: 340, y: 160, w: 420, h: 460 };
    const open = async page => {
        await page.evaluate(name => {
            const group = document.querySelector(`.sa-${name}-group`);
            if (!group) return;
            const buttons = [...group.children].filter(el =>
                el.classList.contains(`sa-${name}-button`)
            );
            const settings = buttons[1];
            if (settings && settings.dataset.enabled !== 'true') settings.click();
        }, addon === 'paint-snap' ? 'paint-snap' : 'onion');
    };

    const context = await browser.newContext({
        viewport: VIEWPORT,
        deviceScaleFactor: 1,
        locale: locale === 'ja' ? 'ja-JP' : 'en-US',
    });
    try {
        await context.addInitScript(contextScript({ addons: BOTH_ADDONS, theme, locale }));
        const page = await context.newPage();
        // `web/index.html` (`/`) is the player-only homepage since PR #102 (`web/routing.js`);
        // every check here drives the RustWarp editor document.
        await page.goto(new URL('editor.html', baseUrl).href, { waitUntil: 'domcontentloaded', timeout: 30000 });
        await waitForEditorReady(page);
        await openCostumeTab(page);
        await open(page);
        await waitForFrames(page, 10);
        await page.waitForTimeout(600);
        const rwPng = await capturePngSafe(page, {
            savePath: OPTS.shots ? join(SHOTS_DIR, `popover-${label}-rw.png`) : null,
            clip: rect,
        });

        const details = {
            theme,
            locale,
            addon,
            // Every popover row is one button group tall and the popover keeps its 1px
            // `$ui-black-transparent` border plus `$ui-modal-background` fill.
            rwBorderPx: hasLightBorder(rwPng, { x: 0, y: 0, w: rect.w, h: rect.h }),
        };
        const modal = theme === 'dark' ? [17, 17, 17] : [255, 255, 255];
        details.rwBackgroundPx = scanRegion(rwPng, { x: 0, y: 0, w: rect.w, h: rect.h }, (r, g, b) =>
            Math.abs(r - modal[0]) <= 2 && Math.abs(g - modal[1]) <= 2 && Math.abs(b - modal[2]) <= 2
        ).matches;
        const structuralPass = details.rwBorderPx >= 60 && details.rwBackgroundPx >= 4000;

        if (!refUrl) {
            return checkResult(
                id,
                `${addon} settings popover (${label}) matches Reference TurboWarp`,
                structuralPass,
                details,
                `structural fallback failed: borderPx=${details.rwBorderPx} bgPx=${details.rwBackgroundPx}`
            );
        }
        const refContext = await browser.newContext({
            viewport: VIEWPORT,
            deviceScaleFactor: 1,
            locale: locale === 'ja' ? 'ja-JP' : 'en-US',
        });
        let refPng;
        try {
            await refContext.addInitScript(contextScript({ addons: BOTH_ADDONS, theme, locale }));
            const refPage = await refContext.newPage();
            await refPage.goto(refUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
            await refPage.waitForSelector('[class*="paint-editor_canvas-controls"]', { timeout: 30000 });
            await openCostumeTab(refPage);
            await open(refPage);
            await refPage.waitForTimeout(900);
            refPng = await capturePngSafe(refPage, {
                savePath: OPTS.shots ? join(SHOTS_DIR, `popover-${label}-ref.png`) : null,
                clip: rect,
            });
        } finally {
            await refContext.close();
        }

        const diff = diffRegion(rwPng, refPng, { x: 0, y: 0, w: rect.w, h: rect.h }, 18);
        details.diff = diff;
        const pass = structuralPass && diff.ratio <= 0.28;
        const reasons = [];
        if (!structuralPass) {
            reasons.push(
                `structural fallback failed: borderPx=${details.rwBorderPx} bgPx=${details.rwBackgroundPx}`
            );
        }
        if (diff.ratio > 0.28) {
            reasons.push(`popover diff ${(diff.ratio * 100).toFixed(2)}% > 28% (text rasterization floor)`);
        }
        return checkResult(
            id,
            `${addon} settings popover (${label}) matches Reference TurboWarp`,
            pass,
            details,
            reasons.join('; ')
        );
    } finally {
        await context.close();
    }
}

async function checkPopoverOpensFromSettingsButton(baseUrl, browser) {
    const id = 'paint_addon_settings_button_opens_popover';
    if (!wanted(id)) return null;
    const context = await browser.newContext({ viewport: VIEWPORT, deviceScaleFactor: 1, locale: 'en-US' });
    try {
        await context.addInitScript(contextScript({ addons: BOTH_ADDONS, theme: 'light', locale: 'en' }));
        const page = await context.newPage();
        // `web/index.html` (`/`) is the player-only homepage since PR #102 (`web/routing.js`);
        // every check here drives the RustWarp editor document.
        await page.goto(new URL('editor.html', baseUrl).href, { waitUntil: 'domcontentloaded', timeout: 30000 });
        await waitForEditorReady(page);
        await openCostumeTab(page);
        // Click the settings half of each addon group and confirm a popover paints above the row.
        const results = {};
        for (const name of ['sa-paint-snap', 'sa-onion']) {
            const box = await page.evaluate(n => {
                const group = document.querySelector(`.${n}-group`);
                if (!group) return null;
                const buttons = [...group.children].filter(el =>
                    el.classList.contains(`${n}-button`)
                );
                if (buttons.length < 2) return null;
                const r = buttons[1].getBoundingClientRect();
                return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
            }, name);
            if (!box) {
                results[name] = { found: false };
                continue;
            }
            await page.mouse.click(box.x, box.y);
            await waitForFrames(page, 8);
            await page.waitForTimeout(700);
            const before = await capturePngSafe(page, { clip: { x: ROW_RECT.x, y: 200, w: 470, h: 420 } });
            const lightPx = scanRegion(before, { x: 0, y: 0, w: 470, h: 420 }, (r, g, b) =>
                r >= 250 && g >= 250 && b >= 250
            ).matches;
            results[name] = { found: true, lightPx };
        }
        const pass =
            (results['sa-paint-snap']?.lightPx ?? 0) > 8000 &&
            (results['sa-onion']?.lightPx ?? 0) > 4000;
        return checkResult(
            id,
            'Paint addon settings buttons open their popovers above the row',
            pass,
            results,
            pass ? null : `popover white area too small: ${JSON.stringify(results)}`
        );
    } finally {
        await context.close();
    }
}

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

async function main() {
    const startedAt = new Date().toISOString();
    const t0 = Date.now();
    await mkdir(dirname(OPTS.out), { recursive: true });
    if (OPTS.shots) await mkdir(SHOTS_DIR, { recursive: true });

    const refAvailable = OPTS.useRef && existsSync(join(OPTS.ref, 'index.html'));
    const browser = await launchBrowser();
    try {
        // Nest the two servers so the reference page can be opened while the RustWarp site is live.
        const serve = refAvailable
            ? async run => withStaticSite(OPTS.ref, refUrl => withStaticSite(OPTS.build, rwUrl => run(rwUrl, refUrl)))
            : async run => withStaticSite(OPTS.build, rwUrl => run(rwUrl, null));
        await serve(async (baseUrl, refUrl) => {
            for (const theme of ['light', 'dark']) {
                for (const locale of ['en', 'ja']) {
                    for (const fn of [
                        (b, r) => checkRowParity(baseUrl, r, b, { theme, locale }),
                        (b, r) => checkSettingsPopover(baseUrl, r, b, { theme, locale, addon: 'paint-snap' }),
                        (b, r) => checkSettingsPopover(baseUrl, r, b, { theme, locale, addon: 'onion' }),
                    ]) {
                        const result = await fn(browser, refUrl);
                        if (result) checks.push(result);
                    }
                }
            }
            const button = await checkPopoverOpensFromSettingsButton(baseUrl, browser);
            if (button) checks.push(button);
        });
    } finally {
        await browser.close();
    }

    const failed = checks.filter(c => !c.pass);
    const report = {
        suite: 'paint-addon-row',
        build: OPTS.build,
        reference: refAvailable ? OPTS.ref : null,
        startedAt,
        durationMs: Date.now() - t0,
        summary: { total: checks.length, passed: checks.length - failed.length, failed: failed.length },
        checks,
    };
    const json = JSON.stringify(report, null, 2);
    await writeFile(OPTS.out, `${json}\n`, 'utf8');
    console.log(json);
    if (failed.length > 0) process.exitCode = 1;
}

main().catch(err => {
    console.error(JSON.stringify({ fatal: String(err?.stack || err) }, null, 2));
    process.exit(2);
});
