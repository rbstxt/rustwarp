#!/usr/bin/env node
// Batch 12 Deep Verification Harness for RustWarp
// Independent complement to tools/verify/verify_batches.mjs --suite=batch12
//
// Strictly read-only against the build directory.
// Usage:
//   node verify_b12_extras.mjs [--build /path/to/web/dist] [--out /path/to/report.json] [--only 1,2,3,4,5,6] [--shots|--no-shots]

import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { withStaticSite } from '../../pixeldiff/static-site.mjs';
import {
    capturePngSafe,
    DEFAULT_BUILD_DIR as DEFAULT_BUILD,
    DEFAULT_OUT_DIR,
    PNG,
    chromium,
    getChromiumLaunchOptions,
    measureSelectedTileLabel,
} from '../helpers.mjs';

const DEFAULT_OUT = join(DEFAULT_OUT_DIR, 'b12-extras/report.json');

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
// Utility helpers
// ---------------------------------------------------------------------------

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
        const state = { fillTexts: [], measureTexts: [] };
        window.__rwB12 = state;

        const origFillText = CanvasRenderingContext2D.prototype.fillText;
        CanvasRenderingContext2D.prototype.fillText = function (text, x, y, ...rest) {
            if (typeof text === 'string' && text.length > 0 && state.fillTexts.length < 6000) {
                state.fillTexts.push({ text, font: this.font, fillStyle: this.fillStyle, t: performance.now() });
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
    };
}

async function openEditor(browser, baseUrl, {
    theme = null,
    locale = 'en',
    dpr = 1,
    colorScheme = 'light',
    disableDefaultAddons = true,
    extraLocalStorage = null,
    grantClipboard = false,
} = {}) {
    const localStorageInit = {
        'tw:language': locale,
        ...(disableDefaultAddons ? { 'tw:addons': DISABLED_ADDONS } : {}),
        ...(theme ? { 'tw:theme': typeof theme === 'string' ? theme : JSON.stringify(theme) } : {}),
        ...(extraLocalStorage || {}),
    };
    const context = await browser.newContext({
        viewport: VIEWPORT,
        deviceScaleFactor: dpr,
        locale,
        timezoneId: 'UTC',
        colorScheme,
        serviceWorkers: 'block',
        permissions: grantClipboard ? ['clipboard-read', 'clipboard-write'] : [],
    });
    await context.addInitScript(installTelemetryScript(), { localStorageInit });
    const page = await context.newPage();
    const pageErrors = [];
    const consoleErrors = [];
    page.on('pageerror', err => pageErrors.push(String(err?.stack || err?.message || err)));
    page.on('console', msg => {
        if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    // `web/index.html` (`/`) is the player-only homepage since PR #102 (`web/routing.js`);
    // every check in this file drives the editor, so it loads `editor.html`.
    await page.goto(new URL('editor.html', baseUrl).href, { waitUntil: 'domcontentloaded', timeout: 20000 });
    await page.waitForFunction(() => {
        const c = document.getElementById('rustwarp-canvas');
        return Boolean(
            window.vm?.initialized &&
            window.rustwarpHost &&
            window.vm.runtime?.targets?.length >= 2 &&
            c && c.width > 0 && c.height > 0
        );
    }, null, { timeout: 25000 });
    await waitForFrames(page, 8);
    await page.waitForTimeout(250);
    return { context, page, pageErrors, consoleErrors };
}

async function waitForFrames(page, n = 4) {
    await page.evaluate(count => new Promise(resolve => {
        let left = count;
        const step = () => {
            if (--left <= 0) resolve();
            else requestAnimationFrame(step);
        };
        requestAnimationFrame(step);
    }), n);
}

async function clearTextTelemetry(page) {
    await page.evaluate(() => {
        if (window.__rwB12) {
            window.__rwB12.fillTexts.length = 0;
            window.__rwB12.measureTexts.length = 0;
        }
    });
}

async function getTextTelemetry(page) {
    return page.evaluate(() => ({
        fillTexts: window.__rwB12?.fillTexts?.slice() ?? [],
        measureTexts: window.__rwB12?.measureTexts?.slice() ?? [],
    }));
}

async function capturePng(page, shotName = null, { scale = 'css' } = {}) {
    const savePath = OPTS.shots && shotName ? join(SHOTS_DIR, `${shotName}.png`) : null;
    return capturePngSafe(page, { savePath, scale });
}

function getPixel(png, x, y) {
    const ix = Math.max(0, Math.min(png.width - 1, Math.round(x)));
    const iy = Math.max(0, Math.min(png.height - 1, Math.round(y)));
    const idx = (iy * png.width + ix) * 4;
    return [png.data[idx], png.data[idx + 1], png.data[idx + 2], png.data[idx + 3]];
}

function toHex(r, g, b) {
    return '#' + [r, g, b].map(v => v.toString(16).padStart(2, '0')).join('');
}

function lum(r, g, b) {
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function rgbDist(a, b) {
    return Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]) + Math.abs(a[2] - b[2]);
}

function parseCssRgb(str) {
    if (typeof str !== 'string') return null;
    const hex = /^#([0-9a-f]{6})$/i.exec(str.trim());
    if (hex) {
        const v = parseInt(hex[1], 16);
        return [(v >> 16) & 255, (v >> 8) & 255, v & 255];
    }
    const m = /rgba?\(\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)/.exec(str);
    if (m) return [Math.round(Number(m[1])), Math.round(Number(m[2])), Math.round(Number(m[3]))];
    return null;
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
            const r = png.data[idx], g = png.data[idx + 1], b = png.data[idx + 2], a = png.data[idx + 3];
            total++;
            if (predicate(r, g, b, a, x, y)) {
                matches++;
                if (x < minX) minX = x;
                if (y < minY) minY = y;
                if (x > maxX) maxX = x;
                if (y > maxY) maxY = y;
                sumR += r; sumG += g; sumB += b;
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

async function readCanvasCursor(page, x, y, settleFrames = 5) {
    await page.mouse.move(x, y);
    await waitForFrames(page, settleFrames);
    return page.evaluate(() => {
        const c = document.getElementById('rustwarp-canvas');
        return c ? getComputedStyle(c).cursor : null;
    });
}

async function readRootCssVars(page) {
    return page.evaluate(() => {
        const cs = getComputedStyle(document.documentElement);
        const names = [
            '--ui-primary', '--ui-secondary', '--ui-tertiary', '--ui-white',
            '--ui-modal-background', '--ui-modal-foreground',
            '--ui-modal-header-background', '--ui-modal-header-foreground',
            '--ui-black-transparent', '--text-primary', '--input-background',
            '--popover-background', '--shadow',
            '--looks-secondary', '--looks-transparent', '--looks-light-transparent',
            '--stage-block-text', '--stage-block-motion', '--stage-block-looks',
            '--stage-block-data', '--stage-block-data-lists', '--stage-block-pen',
        ];
        const out = {};
        for (const n of names) out[n] = cs.getPropertyValue(n).trim();
        out.dir = document.documentElement.dir || '';
        out.dataThemeMode = document.documentElement.getAttribute('data-theme-mode');
        out.colorScheme = cs.colorScheme;
        return out;
    });
}

// ---------------------------------------------------------------------------
// CHECK 1: light-blue exact (76,151,255) on menu bar & controls vs Light/Red,
//          Light/Purple, Dark/Red, Dark/Purple + CSS var export + Backpack
//          border-box + High-Contrast block icons
// ---------------------------------------------------------------------------
async function check1_LightBlueAndThemeTokens(baseUrl, browser) {
    const details = {};
    const failures = [];

    // 1A: light-blue exact #4C97FF (76, 151, 255) on menu bar, controls, CSS vars & backpack border-box
    {
        const { context, page, pageErrors } = await openEditor(browser, baseUrl, {
            theme: { gui: 'light', accent: 'blue' },
        });
        try {
            const png = await capturePng(page, 'c1_light_blue');
            const menuBarPx = getPixel(png, 1250, 24);
            const exactMenuBlue = menuBarPx[0] === 76 && menuBarPx[1] === 151 && menuBarPx[2] === 255;

            // Add Extension button at bottom-left rail (x=4..56, y=620..718)
            const extExact = scanRegion(png, { x: 4, y: 620, w: 52, h: 98 }, (r, g, b) => r === 76 && g === 151 && b === 255);
            const extOffByOne = scanRegion(png, { x: 4, y: 620, w: 52, h: 98 }, (r, g, b) => r === 77 && g === 151 && b === 255);

            // Selected Sprite1 tile footer bar (x=792..884, y=606..644)
            const spriteExact = scanRegion(png, { x: 792, y: 606, w: 92, h: 38 }, (r, g, b) => r === 76 && g === 151 && b === 255);
            const spriteOffByOne = scanRegion(png, { x: 792, y: 606, w: 92, h: 38 }, (r, g, b) => r === 77 && g === 151 && b === 255);

            // Active Code tab label accent color (x=45..95, y=62..86)
            const tabExact = scanRegion(png, { x: 10, y: 58, w: 95, h: 30 }, (r, g, b) => r === 76 && g === 151 && b === 255);

            // scratch-gui components/backpack/backpack.css:9-16 sizes the header around
            // the font's normal line box, which varies with the browser's installed fonts.
            // At x=200, scan from the 8px margin into the header to find its first painted row.
            const whiteHeaderRow = Array.from({ length: 40 }, (_, i) => png.height - 1 - i)
                .findLast(y => getPixel(png, 200, y).slice(0, 3).every(channel => channel >= 250));
            const bpBorderY = (whiteHeaderRow ?? png.height) - 1;
            const bpBorderPx = getPixel(png, 200, bpBorderY);
            const bpBorderOverWhite = Math.abs(bpBorderPx[0] - 217) <= 5 && Math.abs(bpBorderPx[1] - 217) <= 5 && Math.abs(bpBorderPx[2] - 217) <= 5;

            const cssVars = await readRootCssVars(page);
            const cssLooksRgb = parseCssRgb(cssVars['--looks-secondary']);
            const cssLooksExactBlue = Boolean(cssLooksRgb && cssLooksRgb[0] === 76 && cssLooksRgb[1] === 151 && cssLooksRgb[2] === 255);

            details.lightBlue = {
                menuBarRgb: menuBarPx.slice(0, 3),
                menuBarHex: toHex(...menuBarPx),
                exactMenuBlue,
                extBtnExactBluePx: extExact.matches,
                extBtnOffByOnePx: extOffByOne.matches,
                spriteFooterExactBluePx: spriteExact.matches,
                spriteFooterOffByOnePx: spriteOffByOne.matches,
                codeTabExactBluePx: tabExact.matches,
                controlsExactBlue: extExact.matches >= 400 && spriteExact.matches >= 400,
                backpackTopBorderRgb: bpBorderPx.slice(0, 3),
                backpackTopBorderHex: toHex(...bpBorderPx),
                backpackTopBorderY: bpBorderY,
                bpBorderOverWhite,
                cssLooksSecondary: cssVars['--looks-secondary'],
                cssUiPrimary: cssVars['--ui-primary'],
                cssLooksExactBlue,
                pageErrors,
            };
            if (!exactMenuBlue) failures.push(`light-blue menu bar rgb=${menuBarPx.slice(0, 3)} (${toHex(...menuBarPx)}), expected (76,151,255) #4c97ff`);
            if (!(extExact.matches >= 400 && spriteExact.matches >= 400)) {
                failures.push(`light-blue controls not exact #4c97ff (extBtn=${extExact.matches} exact vs ${extOffByOne.matches} #4d97ff; spriteFooter=${spriteExact.matches} exact vs ${spriteOffByOne.matches} #4d97ff)`);
            }
            if (!cssLooksExactBlue) failures.push(`light-blue --looks-secondary CSS var missing/wrong (${JSON.stringify(cssVars['--looks-secondary'])})`);
            if (!bpBorderOverWhite) failures.push(`light backpack top border y=${bpBorderY} is ${toHex(...bpBorderPx)}, expected #d9d9d9 (border-box over #ffffff)`);
        } finally {
            await context.close();
        }
    }

    // 1B: light-red & light-purple baselines
    for (const [label, accent, expected] of [
        ['lightRed', 'red', [255, 76, 76]],
        ['lightPurple', 'purple', [133, 92, 214]],
    ]) {
        const { context, page, pageErrors } = await openEditor(browser, baseUrl, {
            theme: { gui: 'light', accent },
        });
        try {
            const png = await capturePng(page, `c1_${label}`);
            const px = getPixel(png, 1250, 24);
            const exact = px[0] === expected[0] && px[1] === expected[1] && px[2] === expected[2];
            const cssVars = await readRootCssVars(page);
            details[label] = {
                menuBarRgb: px.slice(0, 3),
                menuBarHex: toHex(...px),
                expectedRgb: expected,
                exact,
                cssLooksSecondary: cssVars['--looks-secondary'],
                cssUiPrimary: cssVars['--ui-primary'],
                pageErrors,
            };
            if (!exact) failures.push(`${label} menu bar rgb=${px.slice(0, 3)}, expected ${expected}`);
        } finally {
            await context.close();
        }
    }

    // 1C: dark-red & dark-purple (dark menu bar #333333, light dashed divider via ui_black_transparent,
    //     dark selected Stage Selector white header text P0-09, dark purple Sprite1 white text P0-08, CSS vars)
    for (const [label, accent, accentRgb] of [
        ['darkRed', 'red', [255, 76, 76]],
        ['darkPurple', 'purple', [133, 92, 214]],
    ]) {
        const { context, page, pageErrors } = await openEditor(browser, baseUrl, {
            theme: { gui: 'dark', accent },
        });
        try {
            const png = await capturePng(page, `c1_${label}`);
            const menuBarPx = getPixel(png, 1250, 24);
            const menuBarDark = menuBarPx[0] === 51 && menuBarPx[1] === 51 && menuBarPx[2] === 51;

            // Scan vertical dashed menu-bar divider (between Advanced and Project Title, roughly x=315..495, y=8..40)
            // Look for vertical column with >= 14 dashed pixels of uniform non-#333333 gray.
            let dividerCol = null;
            for (let x = 300; x <= 515; x++) {
                let lightGray = 0;
                let darkGray = 0;
                let bg = 0;
                let sumL = 0;
                let nNonBg = 0;
                for (let y = 8; y <= 40; y++) {
                    const [r, g, b] = getPixel(png, x, y);
                    if (r === 51 && g === 51 && b === 51) {
                        bg++;
                    } else if (Math.abs(r - g) <= 4 && Math.abs(g - b) <= 4) {
                        nNonBg++;
                        sumL += r;
                        if (r >= 68 && r <= 115) lightGray++;
                        else if (r >= 30 && r <= 48) darkGray++;
                    }
                }
                // Dashed line: alternating dashes (~18-22 pixels) and gaps (~11-15 bg pixels), no white text
                if ((lightGray >= 12 || darkGray >= 12) && bg >= 8 && nNonBg <= 25) {
                    dividerCol = {
                        x,
                        lightGrayPx: lightGray,
                        darkGrayPx: darkGray,
                        avgGray: Math.round(sumL / nNonBg),
                    };
                    break;
                }
            }
            const dividerUsesUiBlackTransparent = Boolean(dividerCol && dividerCol.lightGrayPx >= 12 && dividerCol.avgGray >= 68);

            // Check selected Sprite1 accent bar & white text in Dark Mode (P0-08)
            //
            // `.is-selected .sprite-info { background: $looks-secondary; color: #ffffff }`
            // (reference/scratch-gui/src/components/sprite-selector-item/sprite-selector-item.css:90-93):
            // the `Sprite1` label must be white on the accent footer. `measureSelectedTileLabel`
            // locates that footer band from the accent bbox bottom instead of guessing a fixed
            // offset, so the 2px border and the `#111111` card fill above it never count.
            const isAccent = (r, g, b) => rgbDist([r, g, b], accentRgb) <= 30;
            const selectedBar = scanRegion(png, { x: 792, y: 606, w: 92, h: 38 }, isAccent);
            const spriteLabel = measureSelectedTileLabel(png, selectedBar.bbox, isAccent);
            const spriteWhiteTextPx = spriteLabel.lightPx;
            const spriteDarkTextPx = spriteLabel.darkPx;
            const spriteTextWhiteOk = spriteWhiteTextPx >= 40 && spriteDarkTextPx < 15;

            // Click Stage Selector pane on the right (x=1230, y=560) to select Stage and verify P0-09 white header text!
            await page.mouse.click(1230, 560);
            await waitForFrames(page, 6);
            const pngStageSel = await capturePng(page, `c1_${label}_stage_selected`);
            // Stage Selector header sits at x=1195..1272, y=462..498
            const stageHeaderAccent = scanRegion(
                pngStageSel,
                { x: 1192, y: 460, w: 82, h: 42 },
                (r, g, b) => rgbDist([r, g, b], accentRgb) <= 35
            );
            let stageHeaderWhitePx = 0;
            let stageHeaderDarkPx = 0;
            if (stageHeaderAccent.bbox) {
                const hRect = {
                    x: stageHeaderAccent.bbox.x + 4,
                    y: stageHeaderAccent.bbox.y + 3,
                    w: Math.max(10, stageHeaderAccent.bbox.w - 8),
                    h: Math.max(10, stageHeaderAccent.bbox.h - 6),
                };
                stageHeaderWhitePx = scanRegion(pngStageSel, hRect, (r, g, b) => r > 210 && g > 210 && b > 210).matches;
                stageHeaderDarkPx = scanRegion(pngStageSel, hRect, (r, g, b) => r < 60 && g < 60 && b < 60).matches;
            }
            const stageHeaderWhiteOk = stageHeaderWhitePx >= 20 && stageHeaderDarkPx < 12;

            const cssVars = await readRootCssVars(page);
            const modalBgRgb = parseCssRgb(cssVars['--ui-modal-background']);
            const looksRgb = parseCssRgb(cssVars['--looks-secondary']);
            const darkCssExported = Boolean(
                modalBgRgb && modalBgRgb[0] < 40 && modalBgRgb[1] < 40 && modalBgRgb[2] < 40 &&
                looksRgb && rgbDist(looksRgb, accentRgb) <= 6 &&
                cssVars['--stage-block-motion'].length > 0 &&
                cssVars['--stage-block-data-lists'].length > 0 &&
                cssVars['--stage-block-pen'].length > 0
            );

            details[label] = {
                menuBarRgb: menuBarPx.slice(0, 3),
                menuBarDark,
                dividerCol,
                dividerUsesUiBlackTransparent,
                spriteWhiteTextPx,
                spriteDarkTextPx,
                spriteTextWhiteOk,
                spriteFooterRect: spriteLabel.footer,
                stageHeaderAccentBbox: stageHeaderAccent.bbox,
                stageHeaderWhitePx,
                stageHeaderDarkPx,
                stageHeaderWhiteOk,
                darkCssExported,
                cssSample: {
                    uiModalBg: cssVars['--ui-modal-background'],
                    looksSecondary: cssVars['--looks-secondary'],
                    stageBlockMotion: cssVars['--stage-block-motion'],
                    stageBlockLists: cssVars['--stage-block-data-lists'],
                    stageBlockPen: cssVars['--stage-block-pen'],
                },
                pageErrors,
            };

            if (!menuBarDark) failures.push(`${label} menu bar not #333333 (${toHex(...menuBarPx)})`);
            if (!dividerUsesUiBlackTransparent) failures.push(`${label} menu bar dashed divider still dark BLACK_15 (${JSON.stringify(dividerCol)})`);
            if (!spriteTextWhiteOk) failures.push(`${label} selected Sprite1 text not white (white=${spriteWhiteTextPx}, dark=${spriteDarkTextPx})`);
            if (!stageHeaderWhiteOk) failures.push(`${label} selected Stage header text not white P0-09 (white=${stageHeaderWhitePx}, dark=${stageHeaderDarkPx})`);
            if (!darkCssExported) failures.push(`${label} missing DOM CSS custom properties (modalBg=${JSON.stringify(cssVars['--ui-modal-background'])}, stageMotion=${JSON.stringify(cssVars['--stage-block-motion'])})`);
        } finally {
            await context.close();
        }
    }

    // 1D: High-Contrast blocks (17 HC SVGs + HC black dropdown chevron + --stage-block-text #000000)
    {
        const { context, page, pageErrors } = await openEditor(browser, baseUrl, {
            theme: { gui: 'light', blocks: 'high-contrast' },
        });
        try {
            const png = await capturePng(page, 'c1_light_hc');
            const cssVars = await readRootCssVars(page);
            const textRgb = parseCssRgb(cssVars['--stage-block-text']);
            const motionRgb = parseCssRgb(cssVars['--stage-block-motion']);
            const hcVarsOk = Boolean(
                textRgb && textRgb[0] === 0 && textRgb[1] === 0 && textRgb[2] === 0 &&
                motionRgb && rgbDist(motionRgb, [128, 181, 255]) <= 8
            );
            // scratch-blocks blocks_vertical/motion.js:51-95 gives each arrow a 24px image
            // before the degrees input. At default zoom these crops cover the two glyphs
            // visible in the reference screenshot, excluding the white inputs and the row gap.
            const arrowZones = [{ x: 98, y: 192, w: 20, h: 17 }, { x: 98, y: 239, w: 20, h: 15 }];
            const arrows = arrowZones.map(zone => ({
                white: scanRegion(png, zone, (r, g, b) => r > 245 && g > 245 && b > 245).matches,
                dark: scanRegion(png, zone, (r, g, b) => r < 45 && g < 45 && b < 45).matches,
            }));
            const turnWhitePx = arrows.reduce((sum, arrow) => sum + arrow.white, 0);
            const turnDarkPx = arrows.reduce((sum, arrow) => sum + arrow.dark, 0);
            const hcTurnArrowsDark = arrows.every(arrow => arrow.dark >= 20) && turnWhitePx < 20;

            details.lightHighContrast = {
                cssStageBlockText: cssVars['--stage-block-text'],
                cssStageBlockMotion: cssVars['--stage-block-motion'],
                hcVarsOk,
                turnArrowDarkPx: turnDarkPx,
                turnArrowWhitePx: turnWhitePx,
                arrows,
                hcTurnArrowsDark,
                pageErrors,
            };
            if (!hcVarsOk) failures.push(`light-hc CSS vars missing/wrong (text=${JSON.stringify(cssVars['--stage-block-text'])}, motion=${JSON.stringify(cssVars['--stage-block-motion'])})`);
            if (!hcTurnArrowsDark) failures.push(`light-hc flyout turn arrows lack black glyphs (darkPx=${turnDarkPx}, whitePx=${turnWhitePx})`);
        } finally {
            await context.close();
        }
    }

    return {
        id: 'b12_extra_1_light_blue_and_theme_tokens',
        title: 'light-blue exact #4C97FF (menu bar + controls), Light/Dark/Purple/HC tokens, CSS vars & Backpack border-box',
        pass: failures.length === 0,
        failureReason: failures.join('; ') || null,
        details,
    };
}

// ---------------------------------------------------------------------------
// CHECK 2: Tab Bar inactive text opacity/contrast, Stage Header dark/accent
//          grayscale, single 1px toggle divider, :active, :focus & Stop All 7.5%
// ---------------------------------------------------------------------------
async function check2_TabBarAndStageHeaderPolish(baseUrl, browser) {
    const details = {};
    const failures = [];

    // 2A: Light/Red — Tab Bar inactive opacity, Stage Header single divider, :active, :focus, Stop All 7.5% hover
    {
        const { context, page, pageErrors } = await openEditor(browser, baseUrl, {
            theme: { gui: 'light', accent: 'red' },
        });
        try {
            const idlePng = await capturePng(page, 'c2_light_red_idle');

            // (i) Inactive Costumes tab text opacity/contrast (bg = #d9e3f2 [217, 227, 242])
            // Costumes tab text ("Costumes") sits to the right of its 22px icon inside x=135..206, y=64..86
            const lightTabBg = getPixel(idlePng, 198, 63);
            let lightMinR = 255, lightMaxDist = 0, lightPeakRgb = null;
            for (let y = 64; y <= 86; y++) {
                for (let x = 136; x <= 204; x++) {
                    const p = getPixel(idlePng, x, y);
                    const d = rgbDist(p, lightTabBg);
                    if (d > lightMaxDist) {
                        lightMaxDist = d;
                        lightPeakRgb = p.slice(0, 3);
                    }
                    if (p[0] < lightMinR) lightMinR = p[0];
                }
            }
            // TW 100% opaque #575e75 -> dist from #d9e3f2 = 388, peak R = 87.
            // Pre-B12 75% opaque #777f94 -> dist = 292, peak R = 119.
            const lightTabOpaque = lightMaxDist >= 355 && lightMinR <= 102;

            // (ii) Stage Size Toggle single 1px internal divider between Small (x=1167..1200) and Full (x=1201..1234)
            // Scan y=70 across x=1196..1206: count border columns (neither pure white nor #ffe4e4 selected pink)
            const dividerSlice = [];
            let dividerCols = 0;
            for (let x = 1196; x <= 1206; x++) {
                const p = getPixel(idlePng, x, 70);
                const hex = toHex(...p);
                const isWhite = rgbDist(p, [255, 255, 255]) <= 8;
                const isSelectedPink = rgbDist(p, [255, 228, 228]) <= 12;
                const isBorder = !isWhite && !isSelectedPink;
                if (isBorder) dividerCols++;
                dividerSlice.push({ x, hex, isBorder });
            }
            const single1pxDivider = dividerCols === 1;

            // (iii) Disabled Stop All hover tint (7.5% red over #e5f0ff -> #e7e4f2 [231, 228, 242], NOT 15% #e8d7e4 [232, 215, 228])
            const stopIdlePx = getPixel(idlePng, 824, 56);
            await page.mouse.move(838, 70);
            await waitForFrames(page, 6);
            const stopHoverPng = await capturePng(page, 'c2_stop_disabled_hover');
            const stopHoverPx = getPixel(stopHoverPng, 824, 56);
            // Must be visibly tinted vs idle #e5f0ff (g drops from 240 -> ~228) AND lighter than 15% (g >= 222, b >= 235)
            const stopDisabledHover75Pct =
                stopHoverPx[1] < stopIdlePx[1] - 4 &&
                stopHoverPx[1] >= 222 &&
                stopHoverPx[2] >= 235;

            // (iv) Stage Size Toggle :active press fill ($looks-transparent #ffc1c1)
            await page.mouse.move(1184, 70);
            await waitForFrames(page, 3);
            await page.mouse.down();
            await waitForFrames(page, 5);
            const activePng = await capturePng(page, 'c2_toggle_active_press');
            const activeBgPx = getPixel(activePng, 1170, 56);
            await page.mouse.up();
            await waitForFrames(page, 5);
            // Switch back to Full stage (click 1218, 70)
            await page.mouse.click(1218, 70);
            await waitForFrames(page, 5);
            // #ffc1c1 = (255, 193, 193) vs unselected white (255, 255, 255)
            const toggleActiveFillOk = activeBgPx[0] >= 245 && activeBgPx[1] <= 212 && activeBgPx[2] <= 212;

            // (v) Stage Size Toggle :focus ring (accent #ff4c4c border when focused via keyboard Tab)
            // Focus canvas, then check if clicking or Tabbing gives focus ring; probe via Tab sweep up to 35 presses
            // checking if any border pixel of toggle group (x=1167..1234, y=53 or y=86) turns accent red (#ff4c4c)!
            const checkToggleFocusBorder = png => {
                const topRow = scanRegion(png, { x: 1166, y: 52, w: 70, h: 3 }, (r, g, b) => r > 220 && g < 115 && b < 115);
                const botRow = scanRegion(png, { x: 1166, y: 85, w: 70, h: 3 }, (r, g, b) => r > 220 && g < 115 && b < 115);
                return topRow.matches + botRow.matches;
            };
            // First click Small Stage toggle directly, then also try keyboard Tab from Green Flag area
            await page.mouse.click(1184, 70);
            await waitForFrames(page, 4);
            let focusAccentPx = checkToggleFocusBorder(await capturePng(page, 'c2_toggle_after_click'));
            let focusFoundViaTab = false;
            if (focusAccentPx < 30) {
                for (let step = 0; step < 30; step++) {
                    await page.keyboard.press('Tab');
                    await waitForFrames(page, 2);
                    const p = await capturePng(page, null);
                    const n = checkToggleFocusBorder(p);
                    if (n >= 30) {
                        focusAccentPx = n;
                        focusFoundViaTab = true;
                        await capturePng(page, 'c2_toggle_focus_ring');
                        break;
                    }
                }
            }
            const toggleFocusRingOk = focusAccentPx >= 30;

            details.lightRed = {
                tabBgHex: toHex(...lightTabBg),
                tabPeakHex: lightPeakRgb ? toHex(...lightPeakRgb) : null,
                tabMaxDist: lightMaxDist,
                tabMinR: lightMinR,
                lightTabOpaque,
                dividerSlice,
                dividerCols,
                single1pxDivider,
                stopIdleHex: toHex(...stopIdlePx),
                stopHoverHex: toHex(...stopHoverPx),
                stopDisabledHover75Pct,
                toggleActiveBgHex: toHex(...activeBgPx),
                toggleActiveFillOk,
                focusAccentPx,
                focusFoundViaTab,
                toggleFocusRingOk,
                pageErrors,
            };
            if (!lightTabOpaque) failures.push(`Light inactive tab text washed out (peak=${details.lightRed.tabPeakHex}, dist=${lightMaxDist}, expected #575e75 / dist>=355)`);
            if (!single1pxDivider) failures.push(`Stage size toggle internal divider is ${dividerCols}px wide (expected 1px; slice=${dividerSlice.filter(s => s.isBorder).map(s => `${s.x}:${s.hex}`).join(',')})`);
            if (!stopDisabledHover75Pct) failures.push(`Disabled Stop All hover tint is ${toHex(...stopHoverPx)} (expected ~#e7e4f2 7.5%, not #e8d7e4 15%)`);
            if (!toggleActiveFillOk) failures.push(`Stage size toggle :active fill is ${toHex(...activeBgPx)} (expected ~$looks-transparent #ffc1c1)`);
            if (!toggleFocusRingOk) failures.push(`Stage size toggle :focus ring did not draw accent border (accentBorderPx=${focusAccentPx})`);
        } finally {
            await context.close();
        }
    }

    // 2B: Light/Blue — Stage Header unselected Small Stage icon applies tw-recolor(#4c97ff) BEFORE grayscale(100%)
    //     (#4c97ff -> luma 143 #8f8f8f, NOT raw #855cd6 -> luma 110 #6e6e6e!)
    {
        const { context, page, pageErrors } = await openEditor(browser, baseUrl, {
            theme: { gui: 'light', accent: 'blue' },
        });
        try {
            const png = await capturePng(page, 'c2_light_blue_stage_header');
            // Unselected Small Stage icon sits inside x=1171..1197, y=57..83 on white (#ffffff)
            // Find the darkest neutral gray icon pixels (the SVG fill of the active-stage half inside the icon)
            const grayLumas = [];
            for (let y = 57; y <= 83; y++) {
                for (let x = 1171; x <= 1197; x++) {
                    const [r, g, b] = getPixel(png, x, y);
                    if (Math.abs(r - g) <= 6 && Math.abs(g - b) <= 6 && r < 230) {
                        grayLumas.push(Math.round(lum(r, g, b)));
                    }
                }
            }
            grayLumas.sort((a, b) => a - b);
            // Take 15th percentile (darkest solid icon fill, avoiding any single AA outlier)
            const p15 = grayLumas.length ? grayLumas[Math.floor(grayLumas.length * 0.15)] : null;
            // In light-blue: #4c97ff grayscaled = 143 (#8f8f8f). Raw #855cd6 grayscaled = 110 (#6e6e6e).
            const lightBlueIconRecoloredBeforeGray = p15 !== null && p15 >= 132 && p15 <= 162;

            details.lightBlueStageHeader = {
                grayPixelCount: grayLumas.length,
                p15Luma: p15,
                minLuma: grayLumas[0] ?? null,
                lightBlueIconRecoloredBeforeGray,
                pageErrors,
            };
            if (!lightBlueIconRecoloredBeforeGray) {
                failures.push(`light-blue Stage Header unselected icon p15 luma=${p15} (expected 132..162 ~#8f8f8f after tw-recolor, not ~110 #6e6e6e)`);
            }
        } finally {
            await context.close();
        }
    }

    // 2C: Dark/Red — Tab Bar inactive text 100% opaque (#eeeeee) & Stage Header Filter::IconGray brightness(1.7)
    {
        const { context, page, pageErrors } = await openEditor(browser, baseUrl, {
            theme: { gui: 'dark', accent: 'red' },
        });
        try {
            const png = await capturePng(page, 'c2_dark_red_stage_header_and_tabs');

            // Inactive Costumes tab text in Dark Mode (bg = #2e2e2e [46, 46, 46])
            const darkTabBg = getPixel(png, 198, 63);
            let darkMaxLum = 0, darkMaxDist = 0, darkPeakRgb = null;
            for (let y = 64; y <= 86; y++) {
                for (let x = 136; x <= 204; x++) {
                    const p = getPixel(png, x, y);
                    const d = rgbDist(p, darkTabBg);
                    const l = lum(p[0], p[1], p[2]);
                    if (d > darkMaxDist) {
                        darkMaxDist = d;
                        darkPeakRgb = p.slice(0, 3);
                    }
                    if (l > darkMaxLum) darkMaxLum = l;
                }
            }
            // TW 100% opaque #eeeeee -> maxLum ~ 238, dist from #2e2e2e = 576.
            // Pre-B12 75% opaque #bebebe -> maxLum ~ 190, dist = 432.
            const darkTabOpaque = darkMaxLum >= 225 && darkMaxDist >= 540;

            // Dark Mode Stage Header unselected Small Stage icon (x=1171..1197, y=57..83 on #111111)
            // Pre-B12: #6e6e6e (luma ~110). Post-B12 brightness(1.7) on red-gray: #c2c2c2 (luma ~194).
            const smallIconLumas = [];
            for (let y = 57; y <= 83; y++) {
                for (let x = 1171; x <= 1197; x++) {
                    const [r, g, b] = getPixel(png, x, y);
                    if (r > 40 && Math.abs(r - g) <= 8 && Math.abs(g - b) <= 8) {
                        smallIconLumas.push(Math.round(lum(r, g, b)));
                    }
                }
            }
            smallIconLumas.sort((a, b) => b - a);
            const smallIconPeakLuma = smallIconLumas.length ? smallIconLumas[Math.min(5, smallIconLumas.length - 1)] : 0;

            // Dark Mode Fullscreen icon (x=1242..1268, y=57..83 on #111111)
            // Pre-B12: #5e5e5e (luma ~94). Post-B12 brightness(1.7): #a0a0a0 (luma ~160).
            const fsIconLumas = [];
            for (let y = 57; y <= 83; y++) {
                for (let x = 1242; x <= 1268; x++) {
                    const [r, g, b] = getPixel(png, x, y);
                    if (r > 40 && Math.abs(r - g) <= 8 && Math.abs(g - b) <= 8) {
                        fsIconLumas.push(Math.round(lum(r, g, b)));
                    }
                }
            }
            fsIconLumas.sort((a, b) => b - a);
            const fsIconPeakLuma = fsIconLumas.length ? fsIconLumas[Math.min(5, fsIconLumas.length - 1)] : 0;

            const darkStageHeaderBrightnessOk = smallIconPeakLuma >= 165 && fsIconPeakLuma >= 145;

            details.darkRed = {
                tabBgHex: toHex(...darkTabBg),
                tabPeakHex: darkPeakRgb ? toHex(...darkPeakRgb) : null,
                tabMaxLum: Math.round(darkMaxLum),
                tabMaxDist: darkMaxDist,
                darkTabOpaque,
                smallIconPeakLuma,
                fsIconPeakLuma,
                darkStageHeaderBrightnessOk,
                pageErrors,
            };
            if (!darkTabOpaque) failures.push(`Dark inactive tab text washed out (peak=${details.darkRed.tabPeakHex}, lum=${Math.round(darkMaxLum)}, expected #eeeeee >=225)`);
            if (!darkStageHeaderBrightnessOk) {
                failures.push(`Dark Stage Header icons too dim without brightness(1.7) (smallStagePeak=${smallIconPeakLuma} < 165, fullscreenPeak=${fsIconPeakLuma} < 145)`);
            }
        } finally {
            await context.close();
        }
    }

    return {
        id: 'b12_extra_2_tabbar_opacity_and_stage_header_polish',
        title: 'Tab Bar 100% opaque inactive text (Light & Dark), Stage Header IconGray brightness(1.7)/recolor, 1px toggle divider, :active, :focus & Stop All 7.5%',
        pass: failures.length === 0,
        failureReason: failures.join('; ') || null,
        details,
    };
}

// ---------------------------------------------------------------------------
// CHECK 3: Cursor & Global Tooltip Parity Across All 5 Surfaces
//          (Menu Bar, Stage Header, Target Pane, Paint, Sound)
// ---------------------------------------------------------------------------
async function check3_CursorsAndGlobalTooltips(baseUrl, browser) {
    const details = {};
    const failures = [];

    // Helper: hover a point for 650ms (exceeds tooltip_delay 0.4s) and measure pixel diff
    // STRICTLY OUTSIDE the hovered button (egui .on_hover_text draws via egui's font atlas, not Canvas2D fillText).
    async function probeTooltipOutsideButton(page, x, y, outsideDiffRect, shotName = null) {
        await page.mouse.move(500, 300);
        await waitForFrames(page, 4);
        const beforePng = await capturePng(page, null);
        await page.mouse.move(x, y);
        await waitForFrames(page, 4);
        const cursor = await page.evaluate(() => {
            const c = document.getElementById('rustwarp-canvas');
            return c ? getComputedStyle(c).cursor : null;
        });
        await page.waitForTimeout(650);
        await waitForFrames(page, 4);
        const afterPng = await capturePng(page, shotName);
        const diff = diffRegion(beforePng, afterPng, outsideDiffRect, 14);
        return {
            cursor,
            diffChangedPx: diff.changed,
            diffBbox: diff.bbox,
            tooltipShown: diff.changed >= 80 && Boolean(diff.bbox && diff.bbox.w >= 16 && diff.bbox.h >= 10),
            beforePng,
            afterPng,
        };
    }

    // 3A: Light Mode pass — Menu Bar dropdown cursor, Stage Header tooltips/cursors,
    //     Target Pane tooltips/cursors, Sound editor label color (P1-16) & button cursor
    {
        const { context, page, pageErrors } = await openEditor(browser, baseUrl, {
            theme: { gui: 'light', accent: 'red' },
        });
        try {
            // 1. Menu Bar: open File dropdown and check dropdown row cursor (P1-19)
            const beforeMenuPng = await capturePng(page, null);
            let menuOpened = false;
            let menuDropdownCursor = null;
            for (const fx of [140, 120, 160]) {
                await page.mouse.click(fx, 24);
                await waitForFrames(page, 5);
                const afterClickPng = await capturePng(page, null);
                const menuDiff = diffRegion(beforeMenuPng, afterClickPng, { x: 80, y: 48, w: 260, h: 180 }, 20);
                if (menuDiff.changed > 800) {
                    menuOpened = true;
                    const itemX = menuDiff.bbox ? menuDiff.bbox.x + 50 : fx + 20;
                    const itemY = menuDiff.bbox ? menuDiff.bbox.y + 18 : 66;
                    menuDropdownCursor = await readCanvasCursor(page, itemX, itemY);
                    await capturePng(page, 'c3_menubar_file_dropdown');
                    break;
                }
            }
            await page.mouse.click(500, 300);
            await waitForFrames(page, 4);

            // 2. Stage Header: cursors + tooltips strictly below buttons (y=88..150, excluding button y=53..87)
            const gf = await probeTooltipOutsideButton(page, 806, 70, { x: 740, y: 88, w: 200, h: 68 }, 'c3_tooltip_greenflag');
            const stop = await probeTooltipOutsideButton(page, 838, 70, { x: 770, y: 88, w: 200, h: 68 }, 'c3_tooltip_stop');
            const smallStage = await probeTooltipOutsideButton(page, 1184, 70, { x: 1020, y: 88, w: 255, h: 68 }, 'c3_tooltip_smallstage');
            const fullBtn = await probeTooltipOutsideButton(page, 1255, 70, { x: 1060, y: 88, w: 220, h: 68 }, 'c3_tooltip_fullscreen');

            // 3. Target Pane & Blocks Rail: tab cursors (P1-18), Add Extension tooltip (P1-32), Show/Hide toggle tooltip (P1-31)
            const tabCursor = await readCanvasCursor(page, 125, 72);
            const soundsTabCursor = await readCanvasCursor(page, 235, 72);
            const addExt = await probeTooltipOutsideButton(page, 30, 680, { x: 64, y: 610, w: 220, h: 110 }, 'c3_tooltip_add_ext');
            const showToggle = await probeTooltipOutsideButton(page, 855, 534, { x: 785, y: 554, w: 220, h: 70 }, 'c3_tooltip_show_toggle');

            // 4. Sound tab: add a tiny deterministic WAV sound so the full Sound Editor renders.
            // scratch-gui components/sound-editor/sound-editor.jsx:179-195 uses Label, whose
            // forms/label.css:20-38 inherits CanvasText from lib/themes/global-styles.css:6-8.
            await page.evaluate(async () => {
                const sampleRate = 22050;
                const numSamples = 4410;
                const buf = new ArrayBuffer(44 + numSamples * 2);
                const view = new DataView(buf);
                const writeStr = (off, s) => { for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i)); };
                writeStr(0, 'RIFF'); view.setUint32(4, 36 + numSamples * 2, true);
                writeStr(8, 'WAVE'); writeStr(12, 'fmt '); view.setUint32(16, 16, true);
                view.setUint16(20, 1, true); view.setUint16(22, 1, true);
                view.setUint32(24, sampleRate, true); view.setUint32(28, sampleRate * 2, true);
                view.setUint16(32, 2, true); view.setUint16(34, 16, true);
                writeStr(36, 'data'); view.setUint32(40, numSamples * 2, true);
                for (let i = 0; i < numSamples; i++) {
                    view.setInt16(44 + i * 2, Math.round(Math.sin(2 * Math.PI * 440 * i / sampleRate) * 8000), true);
                }
                const bytes = new Uint8Array(buf);
                const storage = window.vm.runtime.storage;
                const asset = storage.createAsset(storage.AssetType.Sound, storage.DataFormat.WAV, bytes, null, true);
                await window.vm.addSound({
                    name: 'TestTone',
                    dataFormat: 'wav',
                    asset,
                    assetId: asset.assetId,
                    md5: `${asset.assetId}.wav`,
                    rate: sampleRate,
                    sampleCount: numSamples,
                }, window.vm.editingTarget.id);
                window.vm.emitTargetsUpdate();
            });
            await waitForFrames(page, 6);
            await page.mouse.click(235, 72); // Sounds tab
            await waitForFrames(page, 10);
            await page.waitForTimeout(350);
            const soundLightPng = await capturePng(page, 'c3_sound_light');
            // "Sound" label sits at left of row 1 in the sound editor (x=130..205, y=108..156)
            const soundLabelRect = { x: 130, y: 108, w: 75, h: 48 };
            // CanvasText glyphs are black. Test the darkest channel: subpixel antialiasing
            // (Chrome's and rw-theme's LCD rasterizer) drives a single channel to ~0 on a
            // covered pixel, so requiring all three channels <= 24 undercounts a correctly
            // black label.
            const pureBlackPx = scanRegion(soundLightPng, soundLabelRect, (r, g, b) => Math.min(r, g, b) <= 40);
            // $text-primary is #575e75 (lib/themes/gui/light.js:21): a desaturated blue-gray.
            // Match only near-neutral pixels so the saturated blue/orange LCD fringes around
            // black stems do not read as slate text.
            const slatePrimaryPx = scanRegion(soundLightPng, soundLabelRect, (r, g, b) =>
                r >= 68 && r <= 130 && Math.abs(g - r) <= 16 && b - g >= 6 && b - r >= 16);
            const soundLabelUsesCanvasTextLight = pureBlackPx.matches >= 12 && slatePrimaryPx.matches < 8;
            // Locate Sound Play button (accent circle at bottom-left of sound editor, x=140..250, y=340..490)
            const playBtnScan = scanRegion(soundLightPng, { x: 130, y: 330, w: 120, h: 160 }, (r, g, b) => r > 210 && g < 110 && b < 110);
            const soundPlayCursor = playBtnScan.bbox
                ? await readCanvasCursor(page, Math.round(playBtnScan.bbox.x + playBtnScan.bbox.w / 2), Math.round(playBtnScan.bbox.y + playBtnScan.bbox.h / 2))
                : null;

            details.lightPass = {
                menuBar: { menuOpened, menuDropdownCursor, pointerOk: menuOpened && menuDropdownCursor === 'pointer' },
                stageHeader: {
                    greenFlag: { cursor: gf.cursor, diffPx: gf.diffChangedPx, diffBbox: gf.diffBbox, tooltipShown: gf.tooltipShown },
                    stopAll: { cursor: stop.cursor, diffPx: stop.diffChangedPx, diffBbox: stop.diffBbox, tooltipShown: stop.tooltipShown },
                    smallStage: { cursor: smallStage.cursor, diffPx: smallStage.diffChangedPx, diffBbox: smallStage.diffBbox, tooltipShown: smallStage.tooltipShown },
                    fullscreen: { cursor: fullBtn.cursor, diffPx: fullBtn.diffChangedPx, diffBbox: fullBtn.diffBbox, tooltipShown: fullBtn.tooltipShown },
                },
                targetPane: {
                    tabCursor,
                    soundsTabCursor,
                    addExt: { cursor: addExt.cursor, diffPx: addExt.diffChangedPx, diffBbox: addExt.diffBbox, tooltipShown: addExt.tooltipShown },
                    showToggle: { cursor: showToggle.cursor, diffPx: showToggle.diffChangedPx, diffBbox: showToggle.diffBbox, tooltipShown: showToggle.tooltipShown },
                },
                soundLight: {
                    pureBlackPx: pureBlackPx.matches,
                    slatePrimaryPx: slatePrimaryPx.matches,
                    soundLabelUsesCanvasTextLight,
                    playBtnBbox: playBtnScan.bbox,
                    soundPlayCursor,
                },
                pageErrors,
            };

            if (!(menuOpened && menuDropdownCursor === 'pointer')) {
                failures.push(`Menu Bar dropdown item cursor=${menuDropdownCursor} (opened=${menuOpened}, expected pointer P1-19)`);
            }
            if (!gf.tooltipShown || !stop.tooltipShown) {
                failures.push(`Stage Header GreenFlag/StopAll tooltips missing (Go=${gf.tooltipShown}/${gf.diffChangedPx}px, Stop=${stop.tooltipShown}/${stop.diffChangedPx}px P1-29)`);
            }
            if (!smallStage.tooltipShown || !fullBtn.tooltipShown) {
                failures.push(`Stage Header Size/Fullscreen tooltips missing (smallStage=${smallStage.tooltipShown}, fullscreen=${fullBtn.tooltipShown} P1-30)`);
            }
            if (tabCursor !== 'pointer' || soundsTabCursor !== 'pointer') {
                failures.push(`Tab cursors wrong (costumes=${tabCursor}, sounds=${soundsTabCursor}, expected pointer P1-18)`);
            }
            if (!addExt.tooltipShown) failures.push(`Add Extension tooltip missing (diffPx=${addExt.diffChangedPx} P1-32)`);
            if (!showToggle.tooltipShown) failures.push(`Target Pane Show/Hide tooltip missing (diffPx=${showToggle.diffChangedPx} P1-31)`);
            if (!soundLabelUsesCanvasTextLight) {
                failures.push(`Sound editor "Sound" label should inherit black CanvasText in light mode (blackPx=${pureBlackPx.matches}, slatePx=${slatePrimaryPx.matches})`);
            }
            if (soundPlayCursor !== 'pointer') {
                failures.push(`Sound editor Play button cursor=${soundPlayCursor} (expected pointer)`);
            }
        } finally {
            await context.close();
        }
    }

    // 3B: Dark Mode pass — Global Tooltip Frame Styling (style.rs: popover #1e1e1e + menu_margin + 1px perimeter border),
    //     Direction Popover background (#1e1e1e P1-11) & dial handle cursor and rotation,
    //     Paint dark icon brightness (P1-01), Fill color picker popover (#1e1e1e P1-13) & swap cursor (P2-15)
    {
        const { context, page, pageErrors } = await openEditor(browser, baseUrl, {
            theme: { gui: 'dark', accent: 'red' },
        });
        try {
            // 1. Target Pane Direction Popover: click Direction input (x=1155, y=534)
            const beforeDirPng = await capturePng(page, null);
            await page.mouse.click(1155, 534);
            await waitForFrames(page, 6);
            const dirPng = await capturePng(page, 'c3_dark_direction_popover');
            const dirDiff = diffRegion(beforeDirPng, dirPng, { x: 1050, y: 310, w: 220, h: 215 }, 16);
            let dirPopoverBgRgb = null;
            let dirHandleHoverCursor = null;
            let dirHandleDragCursor = null;
            const directionBefore = await page.evaluate(() => window.vm.editingTarget.direction);
            let directionAfter = directionBefore;
            if (dirDiff.bbox) {
                dirPopoverBgRgb = getPixel(dirPng, dirDiff.bbox.x + 8, dirDiff.bbox.y + 8).slice(0, 3);
                const cx = Math.round(dirDiff.bbox.x + dirDiff.bbox.w / 2);
                const cy = Math.round(dirDiff.bbox.y + 72);
                // Handle sits at 90deg -> right edge of dial circle (+56px from center)
                const hx = cx + 52;
                dirHandleHoverCursor = await readCanvasCursor(page, hx, cy, 4);
                // scratch-gui components/direction-picker/dial.css:28-34 uses cursor:pointer.
                // dial.jsx:69-90 tracks the mouse on window while the handle is held.
                await page.mouse.down();
                await page.mouse.move(cx + 35, cy + 35, { steps: 4 });
                await waitForFrames(page, 4);
                dirHandleDragCursor = await page.evaluate(() => {
                    const c = document.getElementById('rustwarp-canvas');
                    return c ? getComputedStyle(c).cursor : null;
                });
                await page.mouse.up();
                await waitForFrames(page, 4);
                directionAfter = await page.evaluate(() => window.vm.editingTarget.direction);
            }
            const dirPopoverIsSurface1E = Boolean(
                dirPopoverBgRgb && dirPopoverBgRgb[0] >= 25 && dirPopoverBgRgb[0] <= 38 &&
                dirPopoverBgRgb[1] >= 25 && dirPopoverBgRgb[1] <= 38
            );
            const dirHandleDragOk = dirHandleHoverCursor === 'pointer' && Math.abs(directionAfter - directionBefore) >= 10;
            await page.mouse.click(500, 300);
            await waitForFrames(page, 4);

            // 2. Paint tab: Dark icon brightness (P1-01), Global Tooltip Frame (style.rs), Fill Color Picker (P1-13, P2-15)
            await page.mouse.click(125, 72); // Costumes tab
            await waitForFrames(page, 8);
            await page.waitForTimeout(250);
            const paintBasePng = await capturePng(page, 'c3_dark_paint_base');

            // Check Dark Mode Paint tool icon brightness (P1-01: Brush/Eraser/Fill/Text icons at x=165..275, y=280..440 on #111111)
            // Pre-B12: #575e75 (lum ~96). Post-B12 brightness(1.7): #94a0c7 (lum ~161).
            const paintIconLumas = [];
            for (let y = 285; y <= 440; y++) {
                for (let x = 165; x <= 275; x++) {
                    const [r, g, b] = getPixel(paintBasePng, x, y);
                    // Exclude selected red Select tool & canvas border: look for slate/blue-gray icon pixels (b > r + 5)
                    if (b > r + 5 && r > 45 && b < 230) {
                        paintIconLumas.push(Math.round(lum(r, g, b)));
                    }
                }
            }
            paintIconLumas.sort((a, b) => b - a);
            const paintIconPeakLuma = paintIconLumas.length ? paintIconLumas[Math.min(10, paintIconLumas.length - 1)] : 0;
            const paintDarkIconsBright = paintIconPeakLuma >= 140;

            // Global Tooltip Frame styling in Dark Mode on Paint Zoom In button (x=742, y=657; tooltip appears below at y=674..715)
            const zoomProbe = await probeTooltipOutsideButton(page, 742, 657, { x: 650, y: 673, w: 140, h: 42 }, 'c3_dark_paint_zoom_tooltip');
            let tooltipBgRgb = null;
            let tooltipHasPerimeterBorder = false;
            let tooltipHeight = zoomProbe.diffBbox?.h ?? 0;
            if (zoomProbe.diffBbox && zoomProbe.diffChangedPx >= 60) {
                const bx = zoomProbe.diffBbox.x;
                const by = zoomProbe.diffBbox.y;
                const bw = zoomProbe.diffBbox.w;
                const bh = zoomProbe.diffBbox.h;
                const interiorSamples = [];
                for (let sy = by + 2; sy < by + bh - 2; sy++) {
                    for (let sx = bx + 2; sx < bx + bw - 2; sx++) {
                        const p = getPixel(zoomProbe.afterPng, sx, sy);
                        if (Math.abs(p[0] - p[1]) <= 3 && Math.abs(p[1] - p[2]) <= 3 && p[0] <= 48) {
                            interiorSamples.push(p[0]);
                        }
                    }
                }
                interiorSamples.sort((a, b) => a - b);
                const med = interiorSamples.length ? interiorSamples[Math.floor(interiorSamples.length / 2)] : null;
                if (med !== null) tooltipBgRgb = [med, med, med];
                // Check EXACT 1px outer perimeter for border (`ui_black_transparent` #ffffff26 over #1e1e1e -> ~#404040)
                const perimPixels = scanRegion(
                    zoomProbe.afterPng,
                    { x: bx, y: by, w: bw, h: bh },
                    (r, g, b, _a, px, py) => {
                        const onOuter = px === bx || px === bx + bw - 1 || py === by || py === by + bh - 1;
                        return onOuter && Math.abs(r - g) <= 5 && Math.abs(g - b) <= 5 && med !== null && r >= med + 10 && r <= 120;
                    }
                );
                tooltipHasPerimeterBorder = perimPixels.matches >= 20;
            }
            const globalTooltipStyledDark = Boolean(
                zoomProbe.tooltipShown &&
                tooltipBgRgb && tooltipBgRgb[0] >= 25 && tooltipBgRgb[0] <= 42 &&
                tooltipHeight >= 18 &&
                tooltipHasPerimeterBorder
            );

            // Open Paint Fill color picker swatch (located at x=182..225, y=166..202 in c3_dark_paint_base.png!)
            const fillSwatchScan = scanRegion(paintBasePng, { x: 175, y: 165, w: 60, h: 40 }, (r, g, b) => (r > 120 || b > 150) && Math.abs(r - g) + Math.abs(g - b) > 50);
            let paintPopoverBgRgb = null;
            let paintPopoverSurface1E = false;
            let paintSwapCursor = null;
            if (fillSwatchScan.bbox) {
                const fx = Math.round(fillSwatchScan.bbox.x + fillSwatchScan.bbox.w / 2);
                const fy = Math.round(fillSwatchScan.bbox.y + fillSwatchScan.bbox.h / 2);
                await page.mouse.click(fx, fy);
                await waitForFrames(page, 6);
                const popPng = await capturePng(page, 'c3_dark_paint_color_popover');
                const popDiff = diffRegion(paintBasePng, popPng, { x: 120, y: 202, w: 260, h: 360 }, 14);
                if (popDiff.bbox && popDiff.changed > 500) {
                    // Sample popover interior background near bottom-left corner away from sliders
                    paintPopoverBgRgb = getPixel(popPng, popDiff.bbox.x + 12, popDiff.bbox.y + 18).slice(0, 3);
                    paintPopoverSurface1E =
                        paintPopoverBgRgb[0] >= 25 && paintPopoverBgRgb[0] <= 38 &&
                        paintPopoverBgRgb[1] >= 25 && paintPopoverBgRgb[1] <= 38;
                    // Click 2nd gradient icon (horizontal gradient) at top of popover to reveal Swap colors button
                    await page.mouse.click(popDiff.bbox.x + 62, popDiff.bbox.y + 30);
                    await waitForFrames(page, 5);
                    await capturePng(page, 'c3_dark_paint_gradient_popover');
                    // Swap button sits between the two 32px gradient swatches
                    for (const dy of [68, 74, 62, 80]) {
                        const c = await readCanvasCursor(page, popDiff.bbox.x + 86, popDiff.bbox.y + dy, 4);
                        if (c === 'pointer') {
                            paintSwapCursor = c;
                            break;
                        }
                        if (dy === 68) paintSwapCursor = c;
                    }
                }
            }

            details.darkPass = {
                directionPopover: {
                    diffBbox: dirDiff.bbox,
                    bgRgb: dirPopoverBgRgb,
                    bgHex: dirPopoverBgRgb ? toHex(...dirPopoverBgRgb) : null,
                    isSurface1E: dirPopoverIsSurface1E,
                    handleHoverCursor: dirHandleHoverCursor,
                    handleDragCursor: dirHandleDragCursor,
                    directionBefore,
                    directionAfter,
                    handleDragOk: dirHandleDragOk,
                },
                paintDarkIcons: {
                    peakLuma: paintIconPeakLuma,
                    sampleCount: paintIconLumas.length,
                    paintDarkIconsBright,
                },
                globalTooltipDark: {
                    cursor: zoomProbe.cursor,
                    diffBbox: zoomProbe.diffBbox,
                    tooltipHeight,
                    bgRgb: tooltipBgRgb,
                    hasPerimeterBorder: tooltipHasPerimeterBorder,
                    globalTooltipStyledDark,
                },
                paintColorPopover: {
                    fillSwatchBbox: fillSwatchScan.bbox,
                    bgRgb: paintPopoverBgRgb,
                    bgHex: paintPopoverBgRgb ? toHex(...paintPopoverBgRgb) : null,
                    isSurface1E: paintPopoverSurface1E,
                    swapCursor: paintSwapCursor,
                },
                pageErrors,
            };

            if (!dirPopoverIsSurface1E) failures.push(`Dark Direction popover bg=${details.darkPass.directionPopover.bgHex} (expected #1e1e1e popover_background P1-11)`);
            if (!dirHandleDragOk) failures.push(`Direction dial expected a pointer cursor and rotation (hover=${dirHandleHoverCursor}, drag=${dirHandleDragCursor}, direction=${directionBefore} to ${directionAfter})`);
            if (!paintDarkIconsBright) failures.push(`Dark Paint tool icons too dim (peakLuma=${paintIconPeakLuma} < 140, missing brightness(1.7) P1-01)`);
            if (!globalTooltipStyledDark) {
                failures.push(`Global dark tooltip missing popover #1e1e1e + padding + 1px border (shown=${zoomProbe.tooltipShown}, bg=${JSON.stringify(tooltipBgRgb)}, h=${tooltipHeight}, border=${tooltipHasPerimeterBorder})`);
            }
            if (!paintPopoverSurface1E) failures.push(`Dark Paint color picker popover bg=${details.darkPass.paintColorPopover.bgHex} (expected #1e1e1e P1-13)`);
        } finally {
            await context.close();
        }
    }

    return {
        id: 'b12_extra_3_cursors_and_global_tooltips_5_surfaces',
        title: 'Cursor & global tooltip parity across Menu Bar, Stage Header, Target Pane, Paint & Sound',
        pass: failures.length === 0,
        failureReason: failures.join('; ') || null,
        details,
    };
}

// ---------------------------------------------------------------------------
// CHECK 4: TextInput Grapheme-Cluster Cursor Navigation (ZWJ Emoji / Combining
//          Mark / Japanese) + GAP-4 IME Escape Cancel Preserving "base" Prefix
// ---------------------------------------------------------------------------
async function check4_TextInputGraphemeAndImeEscape(baseUrl, browser) {
    const details = {};
    const failures = [];

    const { context, page, pageErrors } = await openEditor(browser, baseUrl, {
        theme: { gui: 'light', accent: 'red' },
        grantClipboard: true,
    });

    try {
        const spriteId = await page.evaluate(() => window.vm.editingTarget.id);
        const setSpriteName = async name => {
            await page.evaluate(({ id, n }) => {
                window.vm.renameSprite(id, n);
                window.vm.emitTargetsUpdate();
            }, { id: spriteId, n: name });
            await waitForFrames(page, 6);
        };
        const getSpriteName = () => page.evaluate(id => window.vm.runtime.getTargetById(id)?.getName() ?? null, spriteId);
        const focusSpriteName = async () => {
            await page.mouse.click(903, 492);
            await waitForFrames(page, 4);
        };

        // ---- 4A: ZWJ Emoji (👨‍👩‍👧‍👦 = 7 Unicode scalars, 1 extended grapheme cluster) ----
        const ZWJ = '👨\u200d👩\u200d👧\u200d👦';

        // Right arrow across ZWJ
        await setSpriteName(`A${ZWJ}B`);
        await focusSpriteName();
        await page.keyboard.press('Home');
        await waitForFrames(page, 2);
        await page.keyboard.press('ArrowRight'); // after A
        await waitForFrames(page, 2);
        await page.keyboard.press('ArrowRight'); // must step over entire 👨‍👩‍👧‍👦 in 1 press!
        await waitForFrames(page, 2);
        await page.keyboard.insertText('|');
        await waitForFrames(page, 2);
        await page.keyboard.press('Enter');
        await waitForFrames(page, 6);
        const zwjRight = await getSpriteName();
        const zwjRightOk = zwjRight === `A${ZWJ}|B`;

        // Left arrow across ZWJ
        await setSpriteName(`A${ZWJ}B`);
        await focusSpriteName();
        await page.keyboard.press('End');
        await waitForFrames(page, 2);
        await page.keyboard.press('ArrowLeft'); // before B
        await waitForFrames(page, 2);
        await page.keyboard.press('ArrowLeft'); // must step over entire 👨‍👩‍👧‍👦 in 1 press!
        await waitForFrames(page, 2);
        await page.keyboard.insertText('|');
        await waitForFrames(page, 2);
        await page.keyboard.press('Enter');
        await waitForFrames(page, 6);
        const zwjLeft = await getSpriteName();
        const zwjLeftOk = zwjLeft === `A|${ZWJ}B`;

        // Single Backspace on ZWJ: must delete entire cluster with NO dangling ZWJ (\u200d)
        await setSpriteName(`A${ZWJ}`);
        await focusSpriteName();
        await page.keyboard.press('End');
        await waitForFrames(page, 2);
        await page.keyboard.press('Backspace');
        await waitForFrames(page, 2);
        await page.keyboard.press('Enter');
        await waitForFrames(page, 6);
        const zwjBackspace = await getSpriteName();
        const zwjBackspaceOk = zwjBackspace === 'A' && !zwjBackspace.includes('\u200d');

        // ---- 4B: Combining mark (e + U+0301 = 2 Unicode scalars, 1 grapheme cluster) ----
        const COMB = 'e\u0301';
        await setSpriteName(`A${COMB}B`);
        await focusSpriteName();
        await page.keyboard.press('Home');
        await waitForFrames(page, 2);
        await page.keyboard.press('ArrowRight');
        await waitForFrames(page, 2);
        await page.keyboard.press('ArrowRight');
        await waitForFrames(page, 2);
        await page.keyboard.insertText('|');
        await waitForFrames(page, 2);
        await page.keyboard.press('Enter');
        await waitForFrames(page, 6);
        const combRight = await getSpriteName();
        const combRightOk = combRight === `A${COMB}|B`;

        await setSpriteName(`A${COMB}`);
        await focusSpriteName();
        await page.keyboard.press('End');
        await waitForFrames(page, 2);
        await page.keyboard.press('Backspace');
        await waitForFrames(page, 2);
        await page.keyboard.press('Enter');
        await waitForFrames(page, 6);
        const combBackspace = await getSpriteName();
        const combBackspaceOk = combBackspace === 'A';

        // ---- 4C: Japanese multibyte UTF-8 cursor navigation ----
        await setSpriteName('あいう');
        await focusSpriteName();
        await page.keyboard.press('Home');
        await waitForFrames(page, 2);
        await page.keyboard.press('ArrowRight');
        await waitForFrames(page, 2);
        await page.keyboard.insertText('|');
        await waitForFrames(page, 2);
        await page.keyboard.press('End');
        await waitForFrames(page, 2);
        await page.keyboard.press('Backspace');
        await waitForFrames(page, 2);
        await page.keyboard.press('Enter');
        await waitForFrames(page, 6);
        const jpResult = await getSpriteName();
        const jpOk = jpResult === 'あ|い';

        // ---- 4D: GAP-4 IME Escape Cancel preserving existing "base" prefix ----
        async function testImeEscapePreserveBase(clickX, clickY, label) {
            const client = await page.context().newCDPSession(page);
            try {
                await page.mouse.click(clickX, clickY);
                await waitForFrames(page, 4);
                await page.keyboard.press(`${MOD}+a`);
                await waitForFrames(page, 2);
                await page.keyboard.press('Backspace');
                await waitForFrames(page, 2);
                await page.keyboard.type('base', { delay: 12 });
                await waitForFrames(page, 4);

                // Phase 1: Real Escape while IME composition "てすと" is active (reproduces GAP-4!)
                await client.send('Input.imeSetComposition', {
                    text: 'てすと',
                    selectionStart: 3,
                    selectionEnd: 3,
                });
                await waitForFrames(page, 5);
                await page.keyboard.press('Escape');
                await waitForFrames(page, 5);

                const activeInfo = await page.evaluate(() => ({
                    tag: document.activeElement?.tagName ?? null,
                    val: document.activeElement?.value ?? null,
                }));

                // Re-focus if Escape blurred, then read back text via SelectAll+Copy
                if (activeInfo.tag !== 'INPUT' && activeInfo.tag !== 'TEXTAREA') {
                    await page.mouse.click(clickX, clickY);
                    await waitForFrames(page, 4);
                }
                await page.keyboard.press(`${MOD}+a`);
                await waitForFrames(page, 2);
                await page.keyboard.press(`${MOD}+c`);
                await waitForFrames(page, 3);
                const readBack = await page.evaluate(async () => {
                    try { return await navigator.clipboard.readText(); } catch { return null; }
                });
                // Clear composition state cleanly before detaching
                await client.send('Input.imeSetComposition', { text: '', selectionStart: 0, selectionEnd: 0 }).catch(() => {});

                const preservedBase = typeof readBack === 'string' && readBack.startsWith('base');
                return {
                    label,
                    activeInfo,
                    readBack,
                    preservedBase,
                };
            } finally {
                await client.detach();
            }
        }

        const imeProjectTitle = await testImeEscapePreserveBase(583, 24, 'Project Title');
        await setSpriteName('Sprite1');
        const imeSpriteName = await testImeEscapePreserveBase(903, 492, 'Sprite Name');

        details.grapheme = {
            zwjRight, zwjRightOk,
            zwjLeft, zwjLeftOk,
            zwjBackspace, zwjBackspaceOk,
            combRight, combRightOk,
            combBackspace, combBackspaceOk,
            jpResult, jpOk,
        };
        details.imeEscapeCancel = {
            projectTitle: imeProjectTitle,
            spriteName: imeSpriteName,
        };
        details.pageErrors = pageErrors;

        if (!zwjRightOk) failures.push(`ZWJ ArrowRight split cluster (got ${JSON.stringify(zwjRight)}, expected ${JSON.stringify(`A${ZWJ}|B`)})`);
        if (!zwjLeftOk) failures.push(`ZWJ ArrowLeft split cluster (got ${JSON.stringify(zwjLeft)}, expected ${JSON.stringify(`A|${ZWJ}B`)})`);
        if (!zwjBackspaceOk) failures.push(`ZWJ single Backspace left dangling scalars/ZWJ (got ${JSON.stringify(zwjBackspace)}, expected "A")`);
        if (!combRightOk) failures.push(`Combining mark ArrowRight split cluster (got ${JSON.stringify(combRight)}, expected ${JSON.stringify(`A${COMB}|B`)})`);
        if (!combBackspaceOk) failures.push(`Combining mark single Backspace left base char (got ${JSON.stringify(combBackspace)}, expected "A")`);
        if (!jpOk) failures.push(`Japanese cursor navigation failed (got ${JSON.stringify(jpResult)}, expected "あ|い")`);
        if (!imeProjectTitle.preservedBase) {
            failures.push(`GAP-4 Project Title IME Escape wiped "base" prefix (got ${JSON.stringify(imeProjectTitle.readBack)})`);
        }
        if (!imeSpriteName.preservedBase) {
            failures.push(`GAP-4 Sprite Name IME Escape wiped "base" prefix (got ${JSON.stringify(imeSpriteName.readBack)})`);
        }
    } finally {
        await context.close();
    }

    return {
        id: 'b12_extra_4_textinput_grapheme_cursor_and_ime_escape',
        title: 'TextInput grapheme-cluster cursor (ZWJ/combining/Japanese) + GAP-4 IME Escape cancel preserving "base"',
        pass: failures.length === 0,
        failureReason: failures.join('; ') || null,
        details,
    };
}

// ---------------------------------------------------------------------------
// CHECK 5: Regression Guard — Batch 5 .question-input RTL Alignment (C3) &
//          Custom Extension color1 Monitor Color + resolveOpcode + HC Palette (C4/GAP-2)
// ---------------------------------------------------------------------------
async function check5_RegressionGuardRtlQuestionAndExtColor1(baseUrl, browser) {
    const details = {};
    const failures = [];

    // 5A: Batch 5 .question-input RTL alignment + accent button color in Arabic RTL + light-blue
    {
        const { context, page, pageErrors } = await openEditor(browser, baseUrl, {
            locale: 'ar',
            theme: { gui: 'light', accent: 'blue' },
        });
        try {
            // Trigger stage ask question prompt
            await page.evaluate(() => {
                window.vm.runtime.emit('QUESTION', 'ما هو اسمك؟');
            });
            await waitForFrames(page, 6);
            await page.locator('#question').waitFor({ state: 'visible', timeout: 5000 });
            await capturePng(page, 'c5_rtl_question_light_blue');

            const qInfo = await page.evaluate(() => {
                const q = document.getElementById('question');
                const wrap = q?.querySelector('.question-input');
                const ans = document.getElementById('answer');
                const btn = q?.querySelector('button');
                const ansRect = ans?.getBoundingClientRect();
                const btnRect = btn?.getBoundingClientRect();
                const ansCs = ans ? getComputedStyle(ans) : null;
                const btnCs = btn ? getComputedStyle(btn) : null;
                return {
                    htmlDir: document.documentElement.dir || '',
                    hasQuestionInputWrapper: Boolean(wrap && wrap.contains(ans) && wrap.contains(btn)),
                    ansRect: ansRect ? { x: ansRect.x, y: ansRect.y, w: ansRect.width, h: ansRect.height, right: ansRect.right } : null,
                    btnRect: btnRect ? { x: btnRect.x, y: btnRect.y, w: btnRect.width, h: btnRect.height, right: btnRect.right } : null,
                    btnOffsetFromAnswerLeft: (btnRect && ansRect) ? Number((btnRect.x - ansRect.x).toFixed(1)) : null,
                    btnOffsetFromAnswerRight: (btnRect && ansRect) ? Number((ansRect.right - btnRect.right).toFixed(1)) : null,
                    answerPaddingLeft: ansCs ? parseFloat(ansCs.paddingLeft) : null,
                    answerPaddingRight: ansCs ? parseFloat(ansCs.paddingRight) : null,
                    btnBg: btnCs ? btnCs.backgroundColor : null,
                };
            });

            const rtlDirOk = qInfo.htmlDir === 'rtl';
            // Batch 5 E5 puts submit button at left: 0.25rem (= 4px) inside .question-input;
            // C3 bug in B12 §3.1 would put left: 1.25rem (= 20px), shifting it 16px into the text!
            const btnOnLeftNearEdge =
                qInfo.btnOffsetFromAnswerLeft !== null &&
                qInfo.btnOffsetFromAnswerLeft >= 0 &&
                qInfo.btnOffsetFromAnswerLeft <= 10;
            const rtlPaddingOk =
                qInfo.answerPaddingLeft !== null && qInfo.answerPaddingLeft >= 28 &&
                qInfo.answerPaddingRight !== null && qInfo.answerPaddingRight <= 16;
            const btnRgb = parseCssRgb(qInfo.btnBg);
            const btnMatchesBlueAccent = Boolean(btnRgb && btnRgb[0] === 76 && btnRgb[1] === 151 && btnRgb[2] === 255);

            details.rtlQuestion = {
                ...qInfo,
                rtlDirOk,
                btnOnLeftNearEdge,
                rtlPaddingOk,
                btnMatchesBlueAccent,
                pageErrors,
            };
            if (!rtlDirOk) failures.push(`Arabic RTL did not set document.documentElement.dir="rtl" (got ${JSON.stringify(qInfo.htmlDir)})`);
            if (!qInfo.hasQuestionInputWrapper) failures.push('Missing Batch 5 .question-input wrapper around #answer and submit button');
            if (!btnOnLeftNearEdge) {
                failures.push(`RTL #question button misaligned (offsetFromAnswerLeft=${qInfo.btnOffsetFromAnswerLeft}px, expected 0..10px near 0.25rem=4px; offsetFromRight=${qInfo.btnOffsetFromAnswerRight}px)`);
            }
            if (!rtlPaddingOk) {
                failures.push(`RTL #answer padding wrong (left=${qInfo.answerPaddingLeft}px, right=${qInfo.answerPaddingRight}px, expected left>=28, right<=16)`);
            }
            if (!btnMatchesBlueAccent) {
                failures.push(`#question button bg=${JSON.stringify(qInfo.btnBg)}, expected light-blue accent rgb(76, 151, 255)`);
            }
        } finally {
            await context.close();
        }
    }

    // 5B: Custom extension color1 monitor color (GAP-2) + Batch 5 resolveOpcode (C4) + B12 HC block palette
    {
        const { context, page, pageErrors } = await openEditor(browser, baseUrl, {
            theme: { gui: 'light', blocks: 'high-contrast' },
        });
        try {
            // Load custom unsandboxed extension with color1: '#ff6680' (pink) and a reporter monitor
            await page.evaluate(async () => {
                const extCode = `
                    class B12ColorExt {
                        getInfo() {
                            return {
                                id: 'b12colortest',
                                name: 'ColorTest',
                                color1: '#ff6680',
                                blocks: [
                                    {
                                        opcode: 'repVal',
                                        blockType: Scratch.BlockType.REPORTER,
                                        text: 'pink counter'
                                    }
                                ]
                            };
                        }
                        repVal() { return 42; }
                    }
                    Scratch.extensions.register(new B12ColorExt());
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
            });
            await page.waitForFunction(
                () => window.vm.runtime._blockInfo.some(b => b.id === 'b12colortest'),
                null,
                { timeout: 10000 }
            );
            await waitForFrames(page, 6);

            // Show 3 monitors: custom extension reporter, sensing_current(YEAR), and motion_xposition
            await page.evaluate(() => {
                const rt = window.vm.runtime;
                const sprite = window.vm.editingTarget;
                rt.requestAddMonitor({
                    id: 'b12colortest_repVal',
                    opcode: 'b12colortest_repVal',
                    params: {},
                    mode: 'default',
                    visible: true,
                    x: 10,
                    y: 10,
                    value: 42,
                });
                rt.requestAddMonitor({
                    id: 'sensing_current_YEAR',
                    opcode: 'sensing_current',
                    params: { CURRENTMENU: 'YEAR' },
                    mode: 'default',
                    visible: true,
                    x: 10,
                    y: 50,
                    value: 2026,
                });
                rt.requestAddMonitor({
                    id: `${sprite.id}_xposition`,
                    opcode: 'motion_xposition',
                    targetId: sprite.id,
                    spriteName: sprite.getName(),
                    params: {},
                    mode: 'default',
                    visible: true,
                    x: 10,
                    y: 90,
                    value: 0,
                });
            });
            await waitForFrames(page, 8);
            await page.locator('.monitor[data-id="b12colortest_repVal"]').waitFor({ timeout: 5000 });
            await capturePng(page, 'c5_monitors_ext_color1_and_hc');

            const monInfo = await page.evaluate(() => {
                const readMon = id => {
                    const el = document.querySelector(`.monitor[data-id="${id}"]`);
                    if (!el) return null;
                    const labelEl = el.querySelector('.monitor-label');
                    const valEl = el.querySelector('.monitor-value');
                    const cs = valEl ? getComputedStyle(valEl) : null;
                    return {
                        label: labelEl?.textContent?.trim() ?? null,
                        value: valEl?.textContent?.trim() ?? null,
                        bg: cs?.backgroundColor ?? null,
                        color: cs?.color ?? null,
                        cssVar: el.style.getPropertyValue('--monitor-color').trim(),
                    };
                };
                const spriteId = window.vm.editingTarget.id;
                return {
                    extMon: readMon('b12colortest_repVal'),
                    yearMon: readMon('sensing_current_YEAR'),
                    motionMon: readMon(`${spriteId}_xposition`),
                };
            });

            const extBgRgb = parseCssRgb(monInfo.extMon?.bg);
            const extColor1PinkOk = Boolean(extBgRgb && extBgRgb[0] === 255 && extBgRgb[1] === 102 && extBgRgb[2] === 128);
            const extLabelResolved = Boolean(monInfo.extMon?.label && !monInfo.extMon.label.includes('b12colortest_repVal'));
            const yearLabelOk = monInfo.yearMon?.label?.toLowerCase() === 'year';

            const motionBgRgb = parseCssRgb(monInfo.motionMon?.bg);
            const motionTextRgb = parseCssRgb(monInfo.motionMon?.color);
            const hcMotionPaletteOk = Boolean(
                motionBgRgb && rgbDist(motionBgRgb, [128, 181, 255]) <= 8 &&
                motionTextRgb && motionTextRgb[0] === 0 && motionTextRgb[1] === 0 && motionTextRgb[2] === 0
            );

            details.monitors = {
                ...monInfo,
                extColor1PinkOk,
                extLabelResolved,
                yearLabelOk,
                hcMotionPaletteOk,
                pageErrors,
            };
            if (!extColor1PinkOk) {
                failures.push(`Custom extension monitor did not use color1 #ff6680 (got bg=${JSON.stringify(monInfo.extMon?.bg)} GAP-2)`);
            }
            if (!yearLabelOk) {
                failures.push(`sensing_current(YEAR) monitor label=${JSON.stringify(monInfo.yearMon?.label)}, expected "year" (C4 resolveOpcode guard)`);
            }
            if (!hcMotionPaletteOk) {
                failures.push(`High-Contrast motion monitor palette wrong (bg=${JSON.stringify(monInfo.motionMon?.bg)}, color=${JSON.stringify(monInfo.motionMon?.color)}, expected #80b5ff / #000000)`);
            }
        } finally {
            await context.close();
        }
    }

    return {
        id: 'b12_extra_5_regression_guard_rtl_question_and_ext_color1',
        title: 'Regression guard: Batch 5 .question-input RTL alignment (C3) & custom extension color1 + resolveOpcode + HC monitor palette (C4/GAP-2)',
        pass: failures.length === 0,
        failureReason: failures.join('; ') || null,
        details,
    };
}

// ---------------------------------------------------------------------------
// CHECK 6: DPR=2 Crispness, Layout Non-Clipping & -0.5 CSS px Baseline Parity
// ---------------------------------------------------------------------------
async function check6_Dpr2CrispnessAndBaselineParity(baseUrl, browser) {
    const details = {};
    const failures = [];

    const { context, page, pageErrors } = await openEditor(browser, baseUrl, {
        theme: { gui: 'light', accent: 'red' },
        dpr: 2,
    });
    try {
        const geom = await page.evaluate(() => {
            const rw = document.getElementById('rustwarp-canvas');
            const st = document.getElementById('stage-canvas');
            const rwRect = rw?.getBoundingClientRect();
            const stRect = st?.getBoundingClientRect();
            return {
                dpr: window.devicePixelRatio,
                rwWidth: rw?.width ?? 0,
                rwHeight: rw?.height ?? 0,
                rwCssW: rwRect?.width ?? 0,
                rwCssH: rwRect?.height ?? 0,
                stageWidth: st?.width ?? 0,
                stageHeight: st?.height ?? 0,
                stageCssW: stRect?.width ?? 0,
                stageCssH: stRect?.height ?? 0,
            };
        });

        const backingStore2x =
            geom.dpr === 2 &&
            geom.rwWidth === 2560 && geom.rwHeight === 1440 &&
            geom.rwCssW === 1280 && geom.rwCssH === 720 &&
            geom.stageWidth >= 960 && geom.stageHeight >= 720;

        // Capture native 2x device-pixel screenshot (2560x1440)
        const png2x = await capturePng(page, 'c6_dpr2_full_2x', { scale: 'device' });

        // 1. Verify no clipped chrome:
        //    - Fullscreen button right edge sits around CSS x=1272 -> device x=2544 (must be inside 2560 with clean background to right)
        //    - Backpack bar at bottom CSS y=694..720 -> device y=1388..1439 (white interior visible)
        const fsBtnWhite = scanRegion(png2x, { x: 2478, y: 108, w: 64, h: 64 }, (r, g, b) => r > 245 && g > 245 && b > 245);
        const rightMarginBg = getPixel(png2x, 2556, 140); // CSS (1278, 70) should be #e5f0ff (Blink: rgb(230, 240, 255))
        const rightEdgeUnclipped = fsBtnWhite.matches >= 1200 && rgbDist(rightMarginBg, [230, 240, 255]) <= 10;

        const backpackWhite = scanRegion(png2x, { x: 100, y: 1394, w: 800, h: 40 }, (r, g, b) => r > 245 && g > 245 && b > 245);
        const bottomEdgeUnclipped = backpackWhite.matches >= 20000;

        // 2. Verify true 2x sub-CSS-pixel crispness (not blurry/nearest 1x upscaling):
        //    Count 2x2 device-pixel blocks along Menu Bar text ("File", "Edit", "Settings" at device x=220..760, y=34..68)
        //    that are NOT uniform (i.e. real 2x rasterization produces sub-CSS-pixel AA variation).
        let textBlocks = 0;
        let subpixelVariedBlocks = 0;
        for (let y = 34; y < 68; y += 2) {
            for (let x = 220; x < 760; x += 2) {
                const p00 = getPixel(png2x, x, y);
                const p10 = getPixel(png2x, x + 1, y);
                const p01 = getPixel(png2x, x, y + 1);
                const p11 = getPixel(png2x, x + 1, y + 1);
                const isAllMenuRed = [p00, p10, p01, p11].every(p => rgbDist(p, [255, 76, 76]) <= 4);
                if (isAllMenuRed) continue;
                textBlocks++;
                const maxDiff = Math.max(rgbDist(p00, p10), rgbDist(p00, p01), rgbDist(p00, p11));
                if (maxDiff >= 12) subpixelVariedBlocks++;
            }
        }
        const subpixelCrispRatio = textBlocks > 0 ? subpixelVariedBlocks / textBlocks : 0;
        const crisp2xOk = textBlocks >= 150 && subpixelCrispRatio >= 0.45;

        // 3. DPR=2 -0.5 CSS px (-1 device px) Menu Bar vertical text baseline parity (blueprint.md §2.4):
        //    Calibrated directly against Reference TurboWarp default-light-red-dpr2/turbowarp.png:
        //    Pure text glyph bands (zero icons/carets):
        //      "File"   at device x = 282..332 -> TW white ink rows 41..57 (CSS 20.5..28.5), Pre-B12 RW 40..56 (-1 dev px!)
        //      "Addons" at device x = 610..710 -> TW white ink rows 41..57 (CSS 20.5..28.5), Pre-B12 RW 40..56 (-1 dev px!)
        function measureMenuTextBand(x0, x1) {
            const rows = {};
            for (let y = 32; y <= 66; y++) {
                let c = 0;
                for (let x = x0; x <= x1; x++) {
                    const [r, g, b] = getPixel(png2x, x, y);
                    if (r > 235 && g > 235 && b > 235) c++;
                }
                if (c >= 4) rows[y] = c;
            }
            const ys = Object.keys(rows).map(Number).sort((a, b) => a - b);
            return {
                minY: ys.length ? ys[0] : null,
                maxY: ys.length ? ys[ys.length - 1] : null,
                rows,
            };
        }
        const fileBand = measureMenuTextBand(282, 332);
        const addonsBand = measureMenuTextBand(610, 710);
        // Reference TW: minY = 41, maxY = 57 on both "File" and "Addons"
        const baselineAlignedDpr2 =
            fileBand.minY === 41 && fileBand.maxY === 57 &&
            addonsBand.minY === 41 && addonsBand.maxY === 57;

        details.dpr2 = {
            geom,
            backingStore2x,
            screenshotDims: { w: png2x.width, h: png2x.height },
            rightEdgeUnclipped,
            bottomEdgeUnclipped,
            textBlocks,
            subpixelVariedBlocks,
            subpixelCrispRatio: Number(subpixelCrispRatio.toFixed(3)),
            crisp2xOk,
            fileBand: { minY: fileBand.minY, maxY: fileBand.maxY },
            addonsBand: { minY: addonsBand.minY, maxY: addonsBand.maxY },
            expectedTwBand: { minY: 41, maxY: 57 },
            baselineAlignedDpr2,
            pageErrors,
        };

        if (!backingStore2x) failures.push(`DPR=2 backing store wrong (${JSON.stringify(geom)})`);
        if (!rightEdgeUnclipped) failures.push(`DPR=2 right chrome clipped (fsBtnWhite=${fsBtnWhite.matches}, marginBg=${toHex(...rightMarginBg)})`);
        if (!bottomEdgeUnclipped) failures.push(`DPR=2 bottom backpack clipped (backpackWhite=${backpackWhite.matches})`);
        if (!crisp2xOk) failures.push(`DPR=2 text looks 1x upscaled (subpixelCrispRatio=${subpixelCrispRatio.toFixed(3)}, textBlocks=${textBlocks})`);
        if (!baselineAlignedDpr2) {
            failures.push(`DPR=2 Menu Bar text shifted -0.5 CSS px (-1 device px) too high (File=${fileBand.minY}..${fileBand.maxY}, Addons=${addonsBand.minY}..${addonsBand.maxY}, expected TW 41..57)`);
        }
    } finally {
        await context.close();
    }

    return {
        id: 'b12_extra_6_dpr2_crispness_and_baseline_parity',
        title: 'DPR=2 crispness (2560x1440 backing store, 2x subpixel edges), zero clipped chrome & -0.5px Menu Bar baseline parity',
        pass: failures.length === 0,
        failureReason: failures.join('; ') || null,
        details,
    };
}

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

const ALL_CHECKS = [
    ['1', check1_LightBlueAndThemeTokens],
    ['2', check2_TabBarAndStageHeaderPolish],
    ['3', check3_CursorsAndGlobalTooltips],
    ['4', check4_TextInputGraphemeAndImeEscape],
    ['5', check5_RegressionGuardRtlQuestionAndExtColor1],
    ['6', check6_Dpr2CrispnessAndBaselineParity],
];

async function main() {
    const t0 = Date.now();
    await mkdir(dirname(OPTS.out), { recursive: true });
    const checks = [];
    let crashed = 0;

    await withStaticSite(OPTS.build, async baseUrl => {
        const browser = await launchBrowser();
        try {
            for (const [num, fn] of ALL_CHECKS) {
                if (OPTS.only && !OPTS.only.has(num)) continue;
                try {
                    const res = await fn(baseUrl, browser);
                    checks.push(res);
                } catch (err) {
                    crashed++;
                    checks.push({
                        id: `b12_extra_${num}_crashed`,
                        title: fn.name,
                        pass: false,
                        crashed: true,
                        failureReason: String(err?.stack || err?.message || err),
                        details: {},
                    });
                }
            }
        } finally {
            await browser.close();
        }
    });

    const passed = checks.filter(c => c.pass).length;
    const failed = checks.length - passed;
    const report = {
        suite: 'batch12_extras',
        timestamp: new Date().toISOString(),
        build: OPTS.build,
        elapsedSec: Number(((Date.now() - t0) / 1000).toFixed(2)),
        summary: {
            total: checks.length,
            passed,
            failed,
            crashed,
        },
        checks,
    };

    await mkdir(dirname(OPTS.out), { recursive: true });
    await writeFile(OPTS.out, JSON.stringify(report, null, 2) + '\n');
    console.log(JSON.stringify(report, null, 2));
    if (crashed > 0) process.exitCode = 2;
    else if (failed > 0) process.exitCode = 1;
}

main().catch(err => {
    console.error(JSON.stringify({ fatalError: String(err?.stack || err?.message || err) }));
    process.exit(2);
});
