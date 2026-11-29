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
// `1px solid $ui-pane-border` / `$ui-black-transparent` over the pane fill:
// Light: 15% black over `$ui-white` #FFFFFF -> #D9D9D9 (lib/themes/gui/light.js:16,19).
// Dark: 15% white (#ffffff26) over `$ui-white` #111111 -> #353535 (lib/themes/gui/dark.js:14,16).
const BORDER_BY_THEME = { light: [217, 217, 217], dark: [53, 53, 53] };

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

/**
 * The `tw:addons` / `tw:theme` / `tw:language` init script both editors are booted with. It must
 * take its data as the `addInitScript(fn, arg)` argument: Playwright serializes `fn` with
 * `toString()`, so closed-over variables are gone in the page (and a destructured parameter that
 * is never supplied throws `Cannot destructure property 'addons' of 'undefined'`), which leaves
 * both editors on their defaults — addons off, light theme, browser locale.
 *
 * `tw:addons` is the settings map (`addons/settings-store.js:21,131`: `{addonId: {enabled…}}`),
 * `tw:theme` must be TurboWarp's object form — `{gui, accent, blocks}` — because
 * `lib/themes/themePersistance.js:84-92` only migrates the *raw* strings `'light'`/`'dark'` and
 * otherwise hands `parsed.accent`/`parsed.gui` to `Theme` (a JSON-quoted `"dark"` parses to a
 * string, so `parsed.gui` is undefined and the theme silently stays at the system default), and
 * `tw:language` is the plain locale string (`lib/detect-locale.js:9`).
 */
const INIT_SCRIPT = ({ addons, theme, locale }) => {
    try {
        if (typeof localStorage === 'undefined') return;
        localStorage.setItem('tw:addons', JSON.stringify(addons));
        localStorage.setItem('tw:theme', JSON.stringify({ gui: theme, accent: 'red', blocks: 'three' }));
        localStorage.setItem('tw:language', locale);
    } catch {
        // ignore storage errors
    }
};

const center = rect => ({ x: rect.x + rect.w / 2, y: rect.y + rect.h / 2 });

// RustWarp's editor chrome (tabs, the paint editor row, the addon buttons and their popovers) is
// an egui canvas (`web/index.html` `#rustwarp-canvas`), so none of it is a DOM node. Both editors
// are laid out from the same scratch-gui/scratch-paint CSS, and `tools/verify/region_diff.mjs`
// asserts that layout pixel for pixel, so every RustWarp click uses the geometry the reference DOM
// reports for the same theme/locale. The constants below are the fallback when `--no-ref` removed
// the reference build: at 1280x720 the tab bar sits at y = 72 with Costumes centred at x = 125
// (`tools/verify/extras/verify_b11_extras.mjs:1940`).
const RW_COSTUMES_TAB = { x: 125, y: 72 };
// `crates/rw-addons/src/paint.rs:33-36` and `:480-487` record the live measurements the addon row
// is built from: each `.button-group` is 65.375 x 33.1875 (33.1875 first button + 32.1875 second,
// scratch-paint components/paint-editor/paint-editor.css:51-106), and at 1280x720 the row is
// `paint-snap` x = 475.5, `onion-skinning` x = 548.875, zoom InputGroup x = 614.25 (146.75 wide).
// The wrapper is `flex-direction: row-reverse` (`addons/api.js:378-390`) with `order` 0 for the
// zoom group, 1 for onion-skinning and 2 for paint-snap
// (`addons/onion-skinning/userscript.js:790-794`, `addons/paint-snap/ui.js:299-303`), so the
// visual left-to-right order is paint-snap, onion-skinning, zoom — 475.5 is *not*
// 548.875 + 65.375 + 8 = 622.25, which is the zoom-out button
// (`tools/pixeldiff/reference/costumes-vector-brush/layout.json`, `[622.25, 638.40625, 33.1875]`).
// The row's `.canvas-controls` top is y = 637
// (scratch-paint components/paint-editor/paint-editor.css:168-170); the origins below use the
// 33.1875px group height, so their centre (653.1) is inside every button.
const ADDON_GROUP_W = 65.375;
const ADDON_GROUP_H = 33.1875;
const ADDON_BUTTON_FIRST = 33.1875;
const ADDON_GROUP_ORIGIN = {
    'sa-paint-snap': { x: 549, y: 636.5 },
    'sa-onion': { x: 622.25, y: 636.5 },
};

/**
 * Click point for a group's settings half: a few px inside its *left* edge rather than the centre.
 * The row packs the groups against the zoom `InputGroup` and the settings halves of `onion-skinning`
 * (`sa-onion-group` 622.25..687.6) end up underneath the zoom-out button (663.4..696.6), which both
 * editors render on top in the same place — a centre click lands on the zoom button instead.
 */
function settingsClickPoint(origin) {
    return { x: origin.x + ADDON_BUTTON_FIRST + 4, y: origin.y + ADDON_GROUP_H / 2 };
}

/** The settings half of an addon group (`ui.js:74-78` appends it after the toggle). */
function addonSettingsButton(origin) {
    return {
        x: origin.x + ADDON_BUTTON_FIRST + (ADDON_GROUP_W - ADDON_BUTTON_FIRST) / 2,
        y: origin.y + ADDON_GROUP_H / 2,
    };
}

/**
 * Reference TurboWarp (`scratch-gui`) mounts the menu bar, sprite pane and the paint editor
 * lazily; `[class*="sprite-selector-item_sprite-name_"]` appears once the default project is up
 * (`tools/verify/extras/verify_paint_text.mjs:153` uses the same selector) and the full-screen
 * loader is gone by then.
 */
async function waitForReferenceReady(page, timeout = 30000) {
    await page.locator('[class*="sprite-selector-item_sprite-name_"]').first().waitFor({ timeout });
    await page
        .locator('[class*="loader_background_"]')
        .first()
        .waitFor({ state: 'hidden', timeout })
        .catch(() => {});
}

/**
 * Selects the Costumes tab in the reference build and waits for the paint editor. The costume
 * editor only mounts once its tab is active (`scratch-gui containers/costume-tab.jsx` renders
 * inside the active tab panel), so `[class*="paint-editor_canvas-controls"]` cannot resolve
 * before the click.
 */
async function openReferenceCostumes(page) {
    await page.evaluate(() => {
        const tab = [...document.querySelectorAll('[class*="gui_tab_"]')].find(el =>
            /^(Costumes|コスチューム)$/.test(el.textContent.trim())
        );
        if (!tab) throw new Error('reference Costumes tab not found');
        tab.click();
    });
    await page.locator('[class*="paint-editor_canvas-controls"]').waitFor({ timeout: 30000 });
}

/** Adds a click on RustWarp's canvas at a CSS-px point, then lets the new tab settle. */
async function clickRustWarp(page, point) {
    await page.mouse.click(point.x, point.y);
    await waitForFrames(page, 12);
    await page.waitForTimeout(400);
}

/**
 * The tab bar and the two addon `.button-group`s as the reference DOM lays them out (CSS px at
 * 1280x720, DPR 1). `addonGroups` keeps each group's button rects in DOM order (toggle, then
 * settings — `addons/paint-snap/ui.js:56-78`, `addons/onion-skinning/userscript.js:582-606`).
 *
 * A group that the reference has not injected (addons disabled, or the addon still waiting for
 * the paint editor) is reported in `missing` instead of aborting the run: the caller falls back to
 * `ADDON_GROUP_ORIGIN`, which is the same geometry, so the pixel comparison still happens and one
 * broken element cannot hide the other checks' results.
 */
async function referenceChrome(page, addons = []) {
    const missing = [];
    for (const name of addons) {
        try {
            await page.locator(`.sa-${name}-group`).first().waitFor({ timeout: 10000 });
        } catch {
            missing.push(name);
        }
    }
    const chrome = await page.evaluate(names => {
        const rectOf = el => {
            const r = el.getBoundingClientRect();
            return { x: r.x, y: r.y, w: r.width, h: r.height };
        };
        const tab = [...document.querySelectorAll('[class*="gui_tab_"]')].find(el =>
            /^(Costumes|コスチューム)$/.test(el.textContent.trim())
        );
        const addonGroups = {};
        const addonDiag = {};
        for (const name of names) {
            const groups = [...document.querySelectorAll(`.sa-${name}-group`)];
            addonDiag[name] = groups.map(el => ({
                display: getComputedStyle(el).display,
                cls: el.className,
                w: el.getBoundingClientRect().width,
                parent: el.parentElement ? el.parentElement.className : null,
            }));
            const group = groups[0];
            if (!group) continue;
            addonGroups[name] = [...group.children]
                .filter(el => el.classList.contains(`sa-${name}-button`))
                .map(rectOf);
        }
        const zoom = document.querySelector("[class^='paint-editor_zoom-controls']");
        return {
            costumesTab: tab ? rectOf(tab) : null,
            addonGroups,
            addonDiag,
            wrapper: Boolean(document.querySelector('.sa-paintEditorZoomControls-wrapper')),
            zoomPresent: Boolean(zoom || document.querySelector('.sa-paintEditorZoomControls-wrapper')),
        };
    }, addons);
    return { ...chrome, missing };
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

function borderPixels(png, rect, theme) {
    const border = BORDER_BY_THEME[theme] ?? BORDER_BY_THEME.light;
    return scanRegion(png, rect, (r, g, b) =>
        Math.abs(r - border[0]) <= 3 &&
        Math.abs(g - border[1]) <= 3 &&
        Math.abs(b - border[2]) <= 3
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
        await context.addInitScript(INIT_SCRIPT, { addons: BOTH_ADDONS, theme, locale });
        const page = await context.newPage();
        // `web/index.html` (`/`) is the player-only homepage since PR #102 (`web/routing.js`);
        // every check here drives the RustWarp editor document.
        await page.goto(new URL('editor.html', baseUrl).href, { waitUntil: 'domcontentloaded', timeout: 30000 });
        await waitForEditorReady(page);

        // The reference page is opened first so its DOM supplies the Costumes-tab centre for the
        // RustWarp canvas click (see `referenceChrome`). `refContext` stays open for the capture.
        let refContext = null;
        let refPage = null;
        let chrome = null;
        if (refUrl) {
            refContext = await browser.newContext({
                viewport: VIEWPORT,
                deviceScaleFactor: 1,
                locale: locale === 'ja' ? 'ja-JP' : 'en-US',
            });
            await refContext.addInitScript(INIT_SCRIPT, { addons: BOTH_ADDONS, theme, locale });
            refPage = await refContext.newPage();
            // The pinned TurboWarp build's root is the project page; the editor (and therefore
            // the menu bar, sprite pane and costume editor) is `editor.html`, same entry
            // `verify_paint_text.mjs:266-268` and `verify_sprite_list_behaviour.mjs:184` use.
            await refPage.goto(new URL('editor.html', refUrl).href, {
                waitUntil: 'domcontentloaded',
                timeout: 30000,
            });
            await waitForReferenceReady(refPage);
            await openReferenceCostumes(refPage);
            chrome = await referenceChrome(refPage, []);
        }

        await clickRustWarp(page, chrome?.costumesTab ? center(chrome.costumesTab) : RW_COSTUMES_TAB);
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
            rwBorderPx: borderPixels(rwPng, ADDON_BAND_RECT, theme),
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

        let refPng;
        try {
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
    const addonId = addon === 'paint-snap' ? 'sa-paint-snap' : 'sa-onion';
    // Reference-side opener: the addon userscript's settings half is a real DOM button. When the
    // reference did not inject the group (see `referenceChrome`), click the documented geometry
    // instead — the reference lays the row out at the same CSS px, and the pixel diff below is
    // what decides the check.
    const openReference = async (refPage, chrome) => {
        const settings = (chrome?.addonGroups?.[addon] ?? [])[1];
        const point = settings ? center(settings) : addonSettingsButton(ADDON_GROUP_ORIGIN[addonId]);
        await refPage.mouse.click(point.x, point.y);
        return settings ? 'dom' : 'fallback';
    };

    const context = await browser.newContext({
        viewport: VIEWPORT,
        deviceScaleFactor: 1,
        locale: locale === 'ja' ? 'ja-JP' : 'en-US',
    });
    try {
        await context.addInitScript(INIT_SCRIPT, { addons: BOTH_ADDONS, theme, locale });
        const page = await context.newPage();
        // `web/index.html` (`/`) is the player-only homepage since PR #102 (`web/routing.js`);
        // every check here drives the RustWarp editor document.
        await page.goto(new URL('editor.html', baseUrl).href, { waitUntil: 'domcontentloaded', timeout: 30000 });
        await waitForEditorReady(page);

        // Reference first: its DOM gives the addon settings button, which RustWarp draws in the
        // egui canvas and therefore has to be clicked by coordinate.
        let refContext = null;
        let refPage = null;
        let chrome = null;
        const refConsole = [];
        if (refUrl) {
            refContext = await browser.newContext({
                viewport: VIEWPORT,
                deviceScaleFactor: 1,
                locale: locale === 'ja' ? 'ja-JP' : 'en-US',
            });
            await refContext.addInitScript(INIT_SCRIPT, { addons: BOTH_ADDONS, theme, locale });
            refPage = await refContext.newPage();
            refPage.on('pageerror', err => {
                if (refConsole.length < 10) refConsole.push(`pageerror: ${String(err)}`);
            });
            refPage.on('console', msg => {
                if (msg.type() === 'error' && refConsole.length < 10) {
                    refConsole.push(`console: ${msg.text()}`);
                }
            });
            // The pinned TurboWarp build's root is the project page; the editor (and therefore
            // the menu bar, sprite pane and costume editor) is `editor.html`, same entry
            // `verify_paint_text.mjs:266-268` and `verify_sprite_list_behaviour.mjs:184` use.
            await refPage.goto(new URL('editor.html', refUrl).href, {
                waitUntil: 'domcontentloaded',
                timeout: 30000,
            });
            await waitForReferenceReady(refPage);
            await openReferenceCostumes(refPage);
            chrome = await referenceChrome(refPage, [addon]);
        }

        await clickRustWarp(page, chrome?.costumesTab ? center(chrome.costumesTab) : RW_COSTUMES_TAB);
        // Region before the settings click: the popover must visibly appear in it, otherwise the
        // pixel diff below can pass on two bare paint canvases (which is what run 46313233730
        // caught: a 1.2% "match" with no popover on either side).
        const rwBefore = await capturePngSafe(page, { clip: rect });
        const rwSettings = (chrome?.addonGroups?.[addon] ?? [])[1];
        await clickRustWarp(
            page,
            rwSettings
                ? { x: rwSettings.x + 4, y: center(rwSettings).y }
                : settingsClickPoint(ADDON_GROUP_ORIGIN[addonId])
        );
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
            // `dom` when the reference's own addon button supplied the click point, `fallback`
            // when the documented geometry had to; `refAddon` records what the reference page
            // actually mounted so a missing group is diagnosable from the report.
            refAddon: chrome
                ? {
                    missing: chrome.missing,
                    buttons: chrome.addonGroups?.[addon] ?? [],
                    groups: chrome.addonDiag?.[addon] ?? [],
                    wrapper: chrome.wrapper,
                    zoom: chrome.zoomPresent,
                    console: refConsole,
                }
                : null,
            // Every popover row is one button group tall and the popover keeps its 1px
            // `$ui-black-transparent` border plus `$ui-modal-background` fill
            // (`addons/paint-snap/userstyle.css:34,41`, `addons/onion-skinning/style.css:41,48`).
            rwBorderPx: borderPixels(rwPng, { x: 0, y: 0, w: rect.w, h: rect.h }, theme),
            // Clicking the settings half has to paint the popover: at least 5% of the 420x460
            // region changes (`closed` -> `open`).
            rwPopoverDiff: diffRegion(rwBefore, rwPng, { x: 0, y: 0, w: rect.w, h: rect.h }, 18),
        };
        const modal = theme === 'dark' ? [17, 17, 17] : [255, 255, 255];
        details.rwBackgroundPx = scanRegion(rwPng, { x: 0, y: 0, w: rect.w, h: rect.h }, (r, g, b) =>
            Math.abs(r - modal[0]) <= 2 && Math.abs(g - modal[1]) <= 2 && Math.abs(b - modal[2]) <= 2
        ).matches;
        const structuralPass =
            details.rwBorderPx >= 60 &&
            details.rwBackgroundPx >= 4000 &&
            details.rwPopoverDiff.ratio >= 0.05;

        if (!refUrl) {
            return checkResult(
                id,
                `${addon} settings popover (${label}) matches Reference TurboWarp`,
                structuralPass,
                details,
                `structural fallback failed: borderPx=${details.rwBorderPx} bgPx=${details.rwBackgroundPx} ` +
                    `popoverDiff=${(details.rwPopoverDiff.ratio * 100).toFixed(2)}%`
            );
        }
        let refPng;
        try {
            details.refSettingsSource = await openReference(refPage, chrome);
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
                `structural fallback failed: borderPx=${details.rwBorderPx} bgPx=${details.rwBackgroundPx} ` +
                    `popoverDiff=${(details.rwPopoverDiff.ratio * 100).toFixed(2)}%`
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
        await context.addInitScript(INIT_SCRIPT, { addons: BOTH_ADDONS, theme: 'light', locale: 'en' });
        const page = await context.newPage();
        // `web/index.html` (`/`) is the player-only homepage since PR #102 (`web/routing.js`);
        // every check here drives the RustWarp editor document.
        await page.goto(new URL('editor.html', baseUrl).href, { waitUntil: 'domcontentloaded', timeout: 30000 });
        await waitForEditorReady(page);
        await clickRustWarp(page, RW_COSTUMES_TAB);
        // Click the settings half of each addon group and require the region above the row to
        // change: RustWarp draws both the row and the popover in the egui canvas, so the button is
        // hit by coordinate (`ADDON_GROUP_ORIGIN`, `crates/rw-addons/src/paint.rs:33-40`). Counting
        // near-white pixels alone passed on the bare paint canvas (run 46313233730), so the
        // assertion is the closed -> open change instead.
        const clip = { x: ROW_RECT.x, y: 200, w: 470, h: 420 };
        const results = {};
        for (const name of ['sa-paint-snap', 'sa-onion']) {
            const at = settingsClickPoint(ADDON_GROUP_ORIGIN[name]);
            const closed = await capturePngSafe(page, { clip });
            await page.mouse.click(at.x, at.y);
            await waitForFrames(page, 8);
            await page.waitForTimeout(700);
            const open = await capturePngSafe(page, {
                savePath: OPTS.shots ? join(SHOTS_DIR, `settings-open-${name}.png`) : null,
                clip,
            });
            const openDiff = diffRegion(closed, open, { x: 0, y: 0, w: clip.w, h: clip.h }, 18);
            const lightPx = scanRegion(open, { x: 0, y: 0, w: clip.w, h: clip.h }, (r, g, b) =>
                r >= 250 && g >= 250 && b >= 250
            ).matches;
            results[name] = { at, openDiff, lightPx };
        }
        const pass = ['sa-paint-snap', 'sa-onion'].every(
            name => (results[name]?.openDiff?.ratio ?? 0) >= 0.05
        );
        return checkResult(
            id,
            'Paint addon settings buttons open their popovers above the row',
            pass,
            results,
            pass
                ? null
                : `settings click did not paint a popover: ${JSON.stringify(
                    Object.fromEntries(
                        Object.entries(results).map(([name, r]) => [name, r.openDiff])
                    )
                )}`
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

    const refAvailable = OPTS.useRef && existsSync(join(OPTS.ref, 'editor.html'));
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
