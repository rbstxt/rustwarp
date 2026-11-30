#!/usr/bin/env node
// Regression harness for the bug classes users reported against the editor:
//   (a) text/number inputs — focus, typing, commit on blur / Enter / Tab, IME, ask prompt
//   (b) dropdowns — plain block-field dropdowns (open, anchor, width) and searchable dropdowns
//   (c) card colours — sprite / costume / sound tiles, selected / hover / unselected, light + dark
//   (d) custom block definitions — define hat, argument reporters, make-a-block dialog
//   (e) Ctrl/Cmd+F find bar — green-flag result colour, minimum dropdown height
//   (f) multiple languages — ja chrome/blocks translated, layout matches Reference TurboWarp,
//       live locale switch updates blocks without reloading
//   (g) block-count menu bar label — `N blocks` / `N ブロック` plural form and its slot 8px
//       after the Feedback button vs Reference TurboWarp (check 10);
//   (h) zoom rendering — covered by verify_zoom_pixeldiff.mjs (see docs/verify-coverage.md);
//       this file adds the "selected-shape paint screenshot" reliability probe that failed
//       Verify Extras (b4) on integration dde28c3;
//   (i) undo/redo of a block gesture — drag a block, Ctrl+Z restores the position,
//       Ctrl+Shift+Z re-applies it (check 12), against Reference TurboWarp;
//   (j) renaming a sprite through the sprite-info name field — the new name must reach the VM,
//       the name field itself and the sprite-pane tile label (check 13), against Reference
//       TurboWarp;
//   (k) sharing a script between sprites — dragging a block script from the workspace onto another
//       sprite's tile copies it to that sprite, raises the tile while the script is dragged, and
//       the `of [sprite]` menu lists a renamed sprite (check 15), against Reference TurboWarp.
//
// Checks that compare pixels take the Reference TurboWarp build as the source of truth
// (the same pinned scratch-gui build the Verify workflow already builds). Checks that do not
// need reference pixels cite exact upstream values with reference/ file:line comments.
//
// Usage:
//   node verify_user_regressions.mjs [--build-dir=<web/dist>] [--ref-build-dir=<ref build>]
//                                    [--out=<report.json>] [--shots] [--check=id1,id2]

import { existsSync } from 'node:fs';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import { withStaticSite } from '../../pixeldiff/static-site.mjs';
import {
    DEFAULT_BUILD_DIR,
    DEFAULT_OUT_DIR,
    DEFAULT_REF_BUILD_DIR,
    PNG,
    attachPageDiagnostics,
    capturePngSafe,
    chromium,
    clearTextTelemetry,
    diffRegion,
    getChromiumLaunchOptions,
    getTextTelemetry,
    hasPaintedText,
    installTelemetryScript,
    scanRegion,
    SELECTED_TILE_LABEL_LIGHT,
    waitForEditorReady,
    waitForFrames,
} from '../helpers.mjs';

const VIEWPORT = { width: 1280, height: 720 };

// Default-enabled addons in TurboWarp 3.2.37; disabled for clean chrome comparisons.
const DEFAULT_ENABLED_ADDONS = [
    'bitmap-copy', 'block-cherry-picking', 'block-switching', 'block-duplicate', 'color-picker',
    'drag-drop', 'editor-searchable-dropdowns', 'editor-comment-previews', 'editor-devtools',
    'find-bar', 'folders', 'jump-to-def', 'middle-click-popup', 'move-to-top-bottom', 'pause',
    'mute-project', 'paint-skew', 'onion-skinning', 'pick-colors-from-stage', 'rename-broadcasts',
    'reorder-custom-inputs',
];
const DISABLED_ADDONS = Object.fromEntries(DEFAULT_ENABLED_ADDONS.map(id => [id, { enabled: false }]));

// Colour tokens (reference/scratch-gui/src/lib/themes/gui/light.js:14-17,
// reference/scratch-gui/src/lib/themes/gui/dark.js:5-17, lib/themes/accent/red.js:6).
const ACCENT_RED = [255, 76, 76];
const UI_WHITE = { light: [255, 255, 255], dark: [17, 17, 17] };
const UI_SECONDARY = { light: [233, 241, 252], dark: [30, 30, 30] };
const FIND_FLAG_GREEN = [76, 191, 86]; // addons/find-bar/userstyle.css:108-109 `#4cbf56`

// Canonical region rectangles (tools/verify/region_diff.mjs:45-55).
const SPRITE_LIST_RECT = { x: 782, y: 560, w: 426, h: 160 };
const ASSET_SELECTOR_RECT = { x: 0, y: 92, w: 150, h: 594 };
const WORKSPACE_RECT = { x: 310, y: 92, w: 472, h: 594 };

function parseCliArgs(argv) {
    const { values } = parseArgs({
        options: {
            'build-dir': { type: 'string', default: DEFAULT_BUILD_DIR },
            'ref-build-dir': { type: 'string', default: DEFAULT_REF_BUILD_DIR },
            out: { type: 'string', default: join(DEFAULT_OUT_DIR, 'user-regressions.json') },
            shots: { type: 'boolean', default: false },
            check: { type: 'string', default: '' },
        },
    });
    return {
        buildDir: resolve(values['build-dir']),
        refBuildDir: resolve(values['ref-build-dir']),
        outPath: resolve(values.out),
        shots: values.shots,
        checks: values.check ? values.check.split(',').filter(Boolean) : null,
    };
}

const ARGS = parseCliArgs(process.argv);
const SHOTS_DIR = join(dirname(ARGS.outPath), 'user-regressions-shots');
const shot = name => (ARGS.shots ? join(SHOTS_DIR, `${name}.png`) : null);

function checkResult(id, title, pass, details = {}, reason = null) {
    return { id, title, pass: Boolean(pass), reason: pass ? null : reason || 'failed', details };
}

function rgbClose(rgb, expected, tol = 4) {
    return (
        rgb &&
        Math.abs(rgb[0] - expected[0]) <= tol &&
        Math.abs(rgb[1] - expected[1]) <= tol &&
        Math.abs(rgb[2] - expected[2]) <= tol
    );
}

function countColor(png, rect, expected, tol = 4) {
    return scanRegion(png, rect, (r, g, b) => rgbClose([r, g, b], expected, tol)).matches;
}

function countClose(a, b, { abs = 120, rel = 0.45 } = {}) {
    return Math.abs(a - b) <= Math.max(abs, rel * Math.max(a, b));
}

// ---------------------------------------------------------------------------
// Menu-bar label measurement (used by check 10)
// ---------------------------------------------------------------------------

// `.menu-bar` fill: light `var(--looks-secondary)` = theme `looks_secondary` = `#ff4c4c`
// (lib/themes/gui/light.js:58, lib/themes/accent/red.js:6); dark `#333333` (lib/themes/gui/dark.js:20).
const MENU_BAR_BACKGROUND = { light: ACCENT_RED, dark: [51, 51, 51] };
const MENU_BAR_HEIGHT = 48; // css/units.css:8 `$menu-bar-height: 3rem`
// `.account-info-group` holds the trailing save-status/inline-alert slot and is flush with the
// trailing edge of `.menu-bar` (components/menu-bar/menu-bar.css:8,139-143); its children add
// `padding: 0 0.5rem` (save-status.css:5, alerts/inline-message.css:11) so `1280 - 8` is its
// leftmost possible ink.
const ACCOUNT_INFO_LEFT = 1272;
// `$menu-bar-button-size` is `2.5rem` (css/units.css) and the `.feedback-button` is 34px tall
// (components/menu-bar/menu-bar.css:108-112), so the bar's tallest opaque run is 34 rows.
const FEEDBACK_BUTTON_ROWS = 25; // 34px minus the 4px corner radius on each side
// Measured on integration run `46231262783`: the two builds' ink gap after the button reads 9px
// (RustWarp) vs 9-10px (reference) because each button's rounded corner stops reading as a
// full-height white column at a slightly different x (`border-radius: 4px`,
// components/menu-bar/menu-bar.css:108-112). 2px keeps both, while the P0 misplacement — a label
// pinned to the trailing edge, ~250px right — is orders of magnitude outside it.
const GAP_TOLERANCE = 2;

/**
 * Right edge (last column) of the white Feedback button in a menu-bar capture.
 *
 * `.feedback-button { background-color: white; height: 34px }` with `border-radius: 4px`
 * (reference/scratch-gui/src/components/menu-bar/menu-bar.css:108-112) is the only pure-white run
 * in the bar, in both themes (`ui-white` is `#111111` in dark), so a column holding at least
 * `FEEDBACK_BUTTON_ROWS` near-white rows is inside it.
 */
function feedbackButtonRightEdge(png) {
    const xMax = png.width - 1;
    let edge = null;
    for (let x = 0; x <= xMax; x++) {
        let rows = 0;
        for (let y = 2; y < Math.min(png.height, MENU_BAR_HEIGHT) - 2; y++) {
            const idx = (y * png.width + x) * 4;
            if (png.data[idx] >= 250 && png.data[idx + 1] >= 250 && png.data[idx + 2] >= 250) rows++;
        }
        if (rows >= FEEDBACK_BUTTON_ROWS) edge = x;
    }
    return edge;
}

/**
 * Ink box of the block-count span, i.e. the label text painted on the right of the Feedback
 * button. The span inherits the bar's `color`: `$menu-bar-foreground` `#ffffff` in light
 * (lib/themes/gui/light.js:60) and the same `#ffffff` in dark via `.menu-bar`
 * (components/menu-bar/menu-bar.css:31-33), so a label texel has both a high green and
 * blue channel while the bar fill has at most 76 (light `#ff4c4c`) / 51 (dark `#333333`). `170`
 * is above both fills and below the ~200 a 40% coverage white-on-red edge texel reaches, so it
 * finds the glyph ink and not the `gap: 0.5rem` gutter.
 *
 * The scan stops after `LABEL_EMPTY_RUN` consecutive empty columns, so a separate item further
 * right — `TWSaveStatus` / an inline alert in the `.account-info-group` slot, which the RustWarp
 * host leaves hidden but the reference harness can make visible (docs/pixel-parity.md:63) — is
 * never merged into the label box. The label's own word space measures ≤3 empty columns at this
 * size, and any separate flex child is at least one `gap: 0.5rem` (8px) away.
 */
const LABEL_EMPTY_RUN = 12;

function labelInkBox(png, xFrom, xTo = png.width, yFrom = 2, yTo = MENU_BAR_HEIGHT - 2) {
    let left = Infinity, top = Infinity, right = -1, bottom = -1;
    let emptyRun = 0;
    for (let x = Math.max(0, xFrom); x < xTo; x++) {
        let columnInk = false;
        for (let y = yFrom; y < yTo; y++) {
            const idx = (y * png.width + x) * 4;
            if (png.data[idx + 1] >= 170 && png.data[idx + 2] >= 170) {
                columnInk = true;
                if (x < left) left = x;
                if (y < top) top = y;
                if (x > right) right = x;
                if (y > bottom) bottom = y;
            }
        }
        if (right < 0) continue; // still in the leading `gap: 0.5rem`
        emptyRun = columnInk ? 0 : emptyRun + 1;
        if (emptyRun >= LABEL_EMPTY_RUN) break;
    }
    if (right < 0) return null;
    return { x: left, y: top, w: right - left + 1, h: bottom - top + 1, right, bottom };
}

/**
 * Text coverage of one pixel: how far it moved from the bar fill toward the label's white, as a
 * fraction of the full fill→foreground distance (max channel delta, which is RGB-value order
 * preserving for `#ffffff` over `#ff4c4c`/`#333333`).
 */
function textCoverage(rgb, background) {
    const span = Math.max(1, 255 - background[0], 255 - background[1], 255 - background[2]);
    const delta = Math.max(rgb[0] - background[0], rgb[1] - background[1], rgb[2] - background[2]);
    return Math.max(0, Math.min(1, delta / span));
}

/** Per-column ink coverage of a label box (`box` from {@link labelInkBox}) plus 2px of context. */
function labelColumnProfile(png, box, background, pad = 2) {
    const profile = [];
    const x0 = Math.max(0, box.x - pad);
    const x1 = Math.min(png.width, box.right + 1 + pad);
    for (let x = x0; x < x1; x++) {
        let column = 0;
        for (let y = Math.max(0, box.y - pad); y < Math.min(png.height, box.bottom + 1 + pad); y++) {
            const idx = (y * png.width + x) * 4;
            column += textCoverage([png.data[idx], png.data[idx + 1], png.data[idx + 2]], background);
        }
        profile.push(column);
    }
    return profile;
}

/** Total label ink (sum of {@link textCoverage} over the box), i.e. glyph coverage area. */
function labelInkMass(png, box, background) {
    let mass = 0;
    for (let y = box.y; y <= box.bottom; y++) {
        for (let x = box.x; x <= box.right; x++) {
            const idx = (y * png.width + x) * 4;
            mass += textCoverage([png.data[idx], png.data[idx + 1], png.data[idx + 2]], background);
        }
    }
    return mass;
}

/** Resample a column profile with a fractional horizontal shift (linear interpolation). */
function shiftProfile(profile, shift) {
    const n = profile.length;
    const out = new Array(n);
    for (let i = 0; i < n; i++) {
        const t = i + shift;
        const i0 = Math.floor(t);
        const frac = t - i0;
        const a = i0 >= 0 && i0 < n ? profile[i0] : 0;
        const b = i0 + 1 >= 0 && i0 + 1 < n ? profile[i0 + 1] : 0;
        out[i] = a * (1 - frac) + b * frac;
    }
    return out;
}

/**
 * Best L1 distance between two column profiles over sub-pixel horizontal shifts in ±1px,
 * normalised by the reference ink mass.
 *
 * Chromium shapes and rasterizes both builds' labels from the same 12px bold Helvetica, so the
 * glyph runs agree to within the quarter-pixel horizontal phase each side rounds to
 * (`rw-theme`'s `X_PHASES`, reference/scratch-blocks/core/field.js:243-254); comparing at the best
 * phase keeps a phase difference from reading as a text difference, while a different string,
 * font size, weight or colour still produces a large residual.
 */
function bestProfileDistance(candidate, reference) {
    const n = Math.max(candidate.length, reference.length);
    const pad = p => (p.length === n ? p : [...p, ...new Array(n - p.length).fill(0)]);
    const a = pad(candidate);
    const b = pad(reference);
    const mass = b.reduce((sum, v) => sum + v, 0) || 1;
    let best = Infinity;
    let bestShift = 0;
    for (let step = -20; step <= 20; step++) {
        const shift = step * 0.05;
        const shifted = shiftProfile(a, shift);
        let distance = 0;
        for (let i = 0; i < n; i++) distance += Math.abs(shifted[i] - b[i]);
        distance /= mass;
        if (distance < best) {
            best = distance;
            bestShift = shift;
        }
    }
    return { distance: best, shift: bestShift };
}

/**
 * Poll the canvas-text telemetry until a string matching `re` has been rasterized.
 *
 * `rw-theme` caches each run's tile and only calls `fillText` on the frame that first paints it,
 * so the array must not be cleared before this (a cleared array stays empty until a *different*
 * run is painted). Polling the wall clock rather than counting frames removes the race that made
 * the previous version read an empty telemetry array even though the label was on screen
 * (helpers.mjs `waitForPaintedText` for the same reason).
 */
async function waitForPaintedLabel(page, re, { timeoutMs = 10000, intervalMs = 50 } = {}) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        const hit = await page.evaluate(source => {
            const state = window.__rwVerify;
            if (!state) return false;
            const pattern = new RegExp(source);
            return [...state.fillTexts, ...state.measureTexts]
                .some(entry => pattern.test(String(entry.text || '').trim()));
        }, re.source);
        if (hit) return true;
        if (Date.now() >= deadline) return false;
        await page.waitForTimeout(intervalMs);
    }
}

// ---------------------------------------------------------------------------
// Host helpers
// ---------------------------------------------------------------------------

async function openHost(browser, url, { isRef = false, theme = 'light', locale = 'en', addons = DISABLED_ADDONS } = {}) {
    const context = await browser.newContext({
        viewport: VIEWPORT,
        deviceScaleFactor: 1,
        locale,
        timezoneId: 'UTC',
        colorScheme: theme,
        serviceWorkers: 'block',
    });
    const localStorageInit = {
        'tw:language': locale,
        'tw:addons': addons,
        'tw:theme': JSON.stringify({ gui: theme, blocks: theme === 'dark' ? 'dark' : 'three', accent: 'red' }),
    };
    // Reuse helpers.mjs telemetry (fillText x/y, GPU submits, context loss).
    await context.addInitScript(installTelemetryScript(), { localStorageInit });
    const page = await context.newPage();
    const diag = attachPageDiagnostics(page);
    // `web/index.html` (`/`) is the player-only homepage since PR #102 (`web/routing.js`);
    // `url` is a site root, so the editor checks resolve `editor.html` from it. The
    // reference (`scratch-gui`) build keeps its own `editor.html` entry point.
    await page.goto(isRef ? url : new URL('editor.html', url).href, {
        waitUntil: 'domcontentloaded',
        timeout: 25000,
    });
    if (isRef) {
        await waitForRefReady(page);
        await page.evaluate(() => {
            window.__vregGetVm = () => {
                const el = document.querySelector('[class*="gui_page-wrapper_"]');
                if (!el) return null;
                const fk = Object.keys(el).find(k => k.startsWith('__reactInternalInstance$'));
                if (!fk) return null;
                for (let f = el[fk]; f; f = f.return) {
                    const vm = f.memoizedProps?.store?.getState?.().scratchGui?.vm;
                    if (vm?.runtime?.targets?.length >= 2) return vm;
                }
                return null;
            };
        });
    } else {
        await waitForEditorReady(page);
    }
    return { context, page, diag };
}

async function waitForRefReady(page, timeout = 25000) {
    await page.locator('[class*="stage_stage_"] canvas').waitFor({ timeout });
    await page.locator('[class*="loader_background_"]').first().waitFor({ state: 'hidden', timeout }).catch(() => {});
    await page.waitForFunction(() => {
        const el = document.querySelector('[class*="gui_page-wrapper_"]');
        if (!el) return false;
        const fk = Object.keys(el).find(k => k.startsWith('__reactInternalInstance$'));
        if (!fk) return false;
        for (let f = el[fk]; f; f = f.return) {
            const vm = f.memoizedProps?.store?.getState?.().scratchGui?.vm;
            if (vm?.runtime?.targets?.length >= 2) return true;
        }
        return false;
    }, null, { timeout });
    await waitForFrames(page, 6);
    await page.waitForTimeout(250);
}

// Inject internal-format blocks into the editing target (same call shape scratch-vm uses).
async function injectBlocks(page, isRef, defs) {
    await page.evaluate(({ defs, isRef }) => {
        const vm = isRef ? window.__vregGetVm() : window.vm;
        const target = vm.editingTarget;
        for (const def of defs) target.blocks.createBlock({ parent: null, ...def });
        vm.emitWorkspaceUpdate();
    }, { defs, isRef });
    await waitForFrames(page, 10);
    await page.waitForTimeout(350);
}

function findWhiteField(png, rect) {
    // Block inputs are `#FFFFFF` rounded pills; the three-theme workspace is `#F9F9F9`
    // (reference/scratch-gui/src/lib/themes/blocks/three.js), so require near-pure white.
    const scan = scanRegion(png, rect, (r, g, b) => r >= 250 && g >= 250 && b >= 250);
    if (!scan.bbox || scan.matches < 30) return null;
    return {
        ...scan.bbox,
        centerX: scan.bbox.x + scan.bbox.w / 2,
        centerY: scan.bbox.y + scan.bbox.h / 2,
        matches: scan.matches,
    };
}

const modKey = process.platform === 'darwin' ? 'Meta' : 'Control';

// ---------------------------------------------------------------------------
// CHECK 1: block number field — focus, typing, commit on Enter / blur / Tab
// ---------------------------------------------------------------------------

async function checkBlockFieldInput(browser, rwUrl) {
    const id = 'vreg_1_block_field_commit';
    const title = 'Block number field: click focuses, typing edits, Enter/blur/Tab commit to the VM';
    const { context, page, diag } = await openHost(browser, rwUrl);
    try {
        await injectBlocks(page, false, [
            {
                id: 'vreg_move',
                opcode: 'motion_movesteps',
                inputs: { STEPS: { name: 'STEPS', block: 'vreg_num', shadow: 'vreg_num' } },
                fields: {},
                next: null,
                topLevel: true,
                shadow: false,
                x: 40,
                y: 40,
            },
            {
                id: 'vreg_num',
                opcode: 'math_number',
                parent: 'vreg_move',
                inputs: {},
                fields: { NUM: { name: 'NUM', value: '10' } },
                next: null,
                topLevel: false,
                shadow: true,
            },
        ]);

        const readNum = () => page.evaluate(() => window.vm.editingTarget.blocks._blocks.vreg_num.fields.NUM.value);
        const png = await capturePngSafe(page, { savePath: shot('vreg1_base') });
        const field = findWhiteField(png, { x: 320, y: 100, w: 260, h: 90 });
        const state = { field, commits: {}, telemetry: {} };
        if (!field) {
            return checkResult(id, title, false, { ...state, pageErrors: diag.pageErrors }, 'could not locate the white number pill inside the injected motion block');
        }
        const clickField = async () => {
            await page.mouse.click(field.centerX, field.centerY);
            await waitForFrames(page, 4);
        };
        const typeValue = async text => {
            await page.keyboard.press(`${modKey}+a`);
            await page.keyboard.type(text);
            await waitForFrames(page, 3);
        };

        // Enter commit
        await clickField();
        await typeValue('42');
        await page.keyboard.press('Enter');
        await waitForFrames(page, 6);
        await page.waitForTimeout(150);
        const afterEnter = await readNum();
        state.commits.enter = afterEnter;
        // Visual proof: the painted pill must change from the initial "10" to "42". Static UI text
        // is rasterized once into the GPU atlas, so Canvas2D fillText telemetry is not re-emitted
        // on every repaint; compare pixels inside the field instead.
        const afterEnterPng = await capturePngSafe(page, { savePath: shot('vreg1_after_enter') });
        const fieldDiff = diffRegion(png, afterEnterPng, {
            x: Math.max(0, field.x - 3),
            y: Math.max(0, field.y - 3),
            w: field.w + 6,
            h: field.h + 6,
        }, 18);
        state.telemetry.enterShows42 = fieldDiff.changed >= 5;
        state.enterFieldChangedPx = fieldDiff.changed;

        // Blur commit (click outside)
        await clickField();
        await typeValue('7');
        await page.mouse.click(620, 420);
        await waitForFrames(page, 6);
        await page.waitForTimeout(150);
        const afterBlur = await readNum();
        state.commits.blur = afterBlur;

        // Tab commit
        await clickField();
        await typeValue('9');
        await page.keyboard.press('Tab');
        await waitForFrames(page, 6);
        await page.waitForTimeout(150);
        const afterTab = await readNum();
        state.commits.tab = afterTab;

        // Focus check: without clicking again, typing must not change the VM value while unfocused.
        await page.keyboard.type('5');
        await waitForFrames(page, 3);
        const afterStray = await readNum();
        state.commits.afterUnfocusedTyping = afterStray;

        const pass =
            afterEnter === '42' &&
            state.telemetry.enterShows42 &&
            afterBlur === '7' &&
            afterTab === '9' &&
            afterStray === afterTab &&
            diag.pageErrors.length === 0;

        const reasons = [];
        if (afterEnter !== '42') reasons.push(`Enter did not commit 42 (NUM=${JSON.stringify(afterEnter)})`);
        if (!state.telemetry.enterShows42) reasons.push('typed value 42 was not painted after Enter');
        if (afterBlur !== '7') reasons.push(`click-outside blur did not commit 7 (NUM=${JSON.stringify(afterBlur)})`);
        if (afterTab !== '9') reasons.push(`Tab did not commit 9 (NUM=${JSON.stringify(afterTab)})`);
        if (afterStray !== afterTab) reasons.push(`typing without focus mutated the field (${JSON.stringify(afterTab)} -> ${JSON.stringify(afterStray)})`);
        if (diag.pageErrors.length) reasons.push(`pageErrors=${diag.pageErrors.length}`);

        return checkResult(id, title, pass, { ...state, pageErrors: diag.pageErrors }, reasons.join('; ') || null);
    } finally {
        await context.close();
    }
}

// ---------------------------------------------------------------------------
// CHECK 2: ask prompt — autofocus, typing, Enter answers
// ---------------------------------------------------------------------------

async function checkAskPrompt(browser, rwUrl) {
    const id = 'vreg_2_ask_prompt_focus_enter';
    const title = 'Ask prompt (#question): autofocus, typing without a click, Enter resolves ANSWER';
    const { context, page, diag } = await openHost(browser, rwUrl);
    try {
        await page.evaluate(() => {
            window.__vregAnswer = null;
            window.vm.runtime.on('ANSWER', answer => {
                window.__vregAnswer = answer;
            });
        });
        await page.evaluate(() => window.vm.runtime.emit('QUESTION', 'What is your name?'));
        await page.locator('#question').waitFor({ state: 'visible', timeout: 5000 });
        await waitForFrames(page, 5);

        const focus = await page.evaluate(() => ({
            tag: document.activeElement?.tagName ?? null,
            id: document.activeElement?.id ?? null,
        }));
        // Type without clicking: reference autofocuses #answer (scratch-gui containers/stage.jsx).
        await page.keyboard.type('RustWarp');
        await waitForFrames(page, 3);
        const typedValue = await page.locator('#answer').inputValue();
        const png = await capturePngSafe(page, { savePath: shot('vreg2_prompt') });
        await page.keyboard.press('Enter');
        await waitForFrames(page, 8);
        await page.waitForTimeout(200);
        const answer = await page.evaluate(() => window.__vregAnswer);
        const stillVisible = await page.locator('#question').isVisible().catch(() => false);

        const pass =
            focus.id === 'answer' &&
            typedValue === 'RustWarp' &&
            answer === 'RustWarp' &&
            !stillVisible &&
            diag.pageErrors.length === 0;

        const reasons = [];
        if (focus.id !== 'answer') reasons.push(`#answer not focused when the prompt opened (active=${JSON.stringify(focus)})`);
        if (typedValue !== 'RustWarp') reasons.push(`typing without a click did not reach #answer (value=${JSON.stringify(typedValue)})`);
        if (answer !== 'RustWarp') reasons.push(`Enter did not resolve ANSWER (got ${JSON.stringify(answer)})`);
        if (stillVisible) reasons.push('#question stayed visible after Enter');
        if (diag.pageErrors.length) reasons.push(`pageErrors=${diag.pageErrors.length}`);

        return checkResult(
            id,
            title,
            pass,
            { focus, typedValue, answer, stillVisible, pngWidth: png.width, pageErrors: diag.pageErrors },
            reasons.join('; ') || null
        );
    } finally {
        await context.close();
    }
}

// ---------------------------------------------------------------------------
// CHECK 3: plain block-field dropdown geometry + selection
// ---------------------------------------------------------------------------

async function checkPlainDropdown(browser, rwUrl) {
    const id = 'vreg_3_block_dropdown_plain';
    const title = 'Plain block-field dropdown (searchable addon off): anchored under the pill, wide/tall enough, click selects';
    // `editor-searchable-dropdowns` is default-on, so explicitly disable it to exercise the
    // scratch-blocks FieldDropdown path (reference/scratch-blocks/core/field_dropdown.js:186-247).
    const addons = { ...DISABLED_ADDONS, 'editor-searchable-dropdowns': { enabled: false } };
    const { context, page, diag } = await openHost(browser, rwUrl, { addons });
    try {
        await injectBlocks(page, false, [
            {
                id: 'vreg_key',
                opcode: 'event_whenkeypressed',
                inputs: {},
                fields: { KEY_OPTION: { name: 'KEY_OPTION', value: 'space' } },
                next: null,
                topLevel: true,
                shadow: false,
                x: 40,
                y: 40,
            },
        ]);
        const png = await capturePngSafe(page, { savePath: shot('vreg3_base') });
        await clearTextTelemetry(page);
        // Yellow `event_whenkeypressed` hat (#FFBF00) in the three block theme.
        const yellow = scanRegion(png, { x: 320, y: 100, w: 300, h: 100 }, (r, g, b) => r > 235 && g >= 165 && g <= 205 && b < 60);
        if (!yellow.bbox) {
            return checkResult(id, title, false, { pageErrors: diag.pageErrors }, 'could not locate the injected when-key-pressed block');
        }
        // The KEY_OPTION dropdown is a same-colour pill (field_dropdown.js:141-153 draws the box
        // with the block colour on non-shadow blocks), so probe the pill location around the
        // expected layout position (PADDING 8wu + "when" text + 32wu box, geometry.rs:12,40).
        const diffRect = {
            x: Math.max(300, yellow.bbox.x - 60),
            y: yellow.bbox.y + yellow.bbox.h - 2,
            w: 480,
            h: 420,
        };
        let openPng = null;
        let bbox = null;
        let pill = null;
        const attempts = [];
        search: for (const dx of [104, 96, 112, 88, 120]) {
            for (const fy of [0.62, 0.68, 0.74, 0.56]) {
                const cx = Math.round(yellow.bbox.x + dx);
                const cy = Math.round(yellow.bbox.y + yellow.bbox.h * fy);
                await page.mouse.click(cx, cy);
                await waitForFrames(page, 7);
                await page.waitForTimeout(220);
                const candidate = await capturePngSafe(page);
                const dd = diffRegion(png, candidate, diffRect, 18);
                attempts.push({ dx, fy, bbox: dd.bbox });
                if (dd.bbox && dd.bbox.y >= yellow.bbox.y + yellow.bbox.h - 4 && dd.bbox.h >= 50) {
                    openPng = candidate;
                    bbox = dd.bbox;
                    pill = { centerX: cx, centerY: cy, w: Math.max(28, yellow.bbox.w * 0.3) };
                    break search;
                }
                await page.keyboard.press('Escape');
                await waitForFrames(page, 3);
                await page.waitForTimeout(100);
            }
        }
        if (!openPng) {
            return checkResult(id, title, false, { yellowBbox: yellow.bbox, attempts, pageErrors: diag.pageErrors }, 'clicking the KEY_OPTION pill did not open a dropdown at any probed position');
        }
        const anchoredX = bbox.x - 28 <= pill.centerX && pill.centerX <= bbox.x + bbox.w + 28;
        const anchoredY = bbox.y >= yellow.bbox.y + yellow.bbox.h - 4 && bbox.y <= yellow.bbox.y + yellow.bbox.h + 18;
        const wideEnough = bbox.w >= 50;
        const tallEnough = bbox.h >= 60;

        let selected = null;
        if (bbox && anchoredY) {
            // `.blocklyDropDownDiv` has 4px padding + 1px border and `.goog-menuitem` rows are
            // 32px (min-height 24 + 4px top/bottom padding, scratch-blocks core/css.js:1106-1112,
            // 237-247). First row is the checked "space" entry; row 2 starts at ~37px.
            await page.mouse.click(bbox.x + Math.min(40, bbox.w / 2), bbox.y + 53);
            await waitForFrames(page, 6);
            await page.waitForTimeout(150);
            selected = await page.evaluate(() => window.vm.editingTarget.blocks._blocks.vreg_key.fields.KEY_OPTION.value);
        }

        // Do not clear telemetry: static option text is rasterized once when the menu opens.
        const tel = await getTextTelemetry(page);
        const readingText = [...tel.fillTexts, ...tel.measureTexts].some(t => /arrow|space/.test(t.text));

        const pass =
            anchoredX &&
            anchoredY &&
            wideEnough &&
            tallEnough &&
            typeof selected === 'string' &&
            selected !== 'space' &&
            readingText &&
            diag.pageErrors.length === 0;

        const reasons = [];
        if (!anchoredX) reasons.push(`dropdown not horizontally anchored to the pill (pillCenterX=${Math.round(pill.centerX)}, bbox=${JSON.stringify(bbox)})`);
        if (!anchoredY) reasons.push(`dropdown not anchored below the pill (pillBottom=${Math.round(yellow.bbox.y + yellow.bbox.h)}, bbox=${JSON.stringify(bbox)})`);
        if (!wideEnough) reasons.push(`dropdown too narrow (${bbox?.w ?? 0}px for the key-option menu)`);
        if (!tallEnough) reasons.push(`dropdown too short (${bbox?.h ?? 0}px, expected >= 60px for the 40+ key options)`);
        if (selected === null) reasons.push('could not click a dropdown row');
        else if (selected === 'space') reasons.push('clicking the second row did not change KEY_OPTION');
        if (!readingText) reasons.push('no dropdown option text painted after closing');
        if (diag.pageErrors.length) reasons.push(`pageErrors=${diag.pageErrors.length}`);

        return checkResult(
            id,
            title,
            pass,
            { yellowBbox: yellow.bbox, pill, dropdownBbox: bbox, attempts, selected, readingText, pageErrors: diag.pageErrors },
            reasons.join('; ') || null
        );
    } finally {
        await context.close();
    }
}

// ---------------------------------------------------------------------------
// CHECK 4: card colours — reference TurboWarp parity, light + dark
// ---------------------------------------------------------------------------

async function measureCards(page, theme) {
    const white = UI_WHITE[theme];
    const secondary = UI_SECONDARY[theme];
    const accentTol = 30;
    const capture = async label => capturePngSafe(page, { savePath: shot(label) });
    const stats = png => ({
        white: countColor(png, SPRITE_LIST_RECT, white, 3),
        accent: countColor(png, SPRITE_LIST_RECT, ACCENT_RED, accentTol),
        secondary: countColor(png, SPRITE_LIST_RECT, secondary, 4),
    });

    const spriteSelected = stats(await capture(`cards_${theme}_sprite_selected`));

    // Hover the selected Sprite1 tile.
    await page.mouse.move(835, 600);
    await page.waitForTimeout(450);
    const spriteHover = stats(await capture(`cards_${theme}_sprite_hover`));

    // Select the Stage so Sprite1 becomes unselected, then park the cursor away from the tile.
    await page.mouse.click(1230, 560);
    await waitForFrames(page, 6);
    await page.mouse.move(500, 300);
    await page.waitForTimeout(350);
    const spriteUnselected = stats(await capture(`cards_${theme}_sprite_unselected`));

    // Re-select Sprite1 so the costume/sound tabs show its assets (the Stage has one backdrop and
    // no sounds, which would make the tile counts meaningless).
    await page.mouse.click(835, 600);
    await waitForFrames(page, 6);
    await page.mouse.move(500, 300);
    await page.waitForTimeout(300);

    const assetStats = png => ({
        white: countColor(png, ASSET_SELECTOR_RECT, white, 3),
        accent: countColor(png, ASSET_SELECTOR_RECT, ACCENT_RED, accentTol),
    });

    // Costume selector (tab centres: Code 42, Costumes 125, Sounds 208 at 1280px).
    await page.mouse.click(125, 72);
    await waitForFrames(page, 10);
    await page.waitForTimeout(450);
    const costumeSelected = assetStats(await capture(`cards_${theme}_costume_selected`));

    await page.mouse.click(208, 72);
    await waitForFrames(page, 10);
    await page.waitForTimeout(450);
    const soundSelected = assetStats(await capture(`cards_${theme}_sound_selected`));

    return { spriteSelected, spriteHover, spriteUnselected, costumeSelected, soundSelected };
}

async function checkCardColors(browser, rwUrl, refUrl) {
    const id = 'vreg_4_cards_reference_colors';
    const title = 'Sprite/costume/sound cards: selected/hover/unselected fill, accent border and list background match Reference TurboWarp (light + dark)';
    const details = {};
    const failures = [];
    for (const theme of ['light', 'dark']) {
        const rw = await openHost(browser, rwUrl, { theme });
        let rwStats;
        try {
            rwStats = await measureCards(rw.page, theme);
        } finally {
            await rw.context.close();
        }
        const ref = await openHost(browser, refUrl, { isRef: true, theme });
        let refStats;
        try {
            refStats = await measureCards(ref.page, theme);
        } finally {
            await ref.context.close();
        }
        details[theme] = { rw: rwStats, ref: refStats };
        for (const state of ['spriteSelected', 'spriteHover', 'spriteUnselected', 'costumeSelected', 'soundSelected']) {
            const a = rwStats[state];
            const b = refStats[state];
            if (state === 'spriteSelected' || state === 'spriteHover') {
                if (!(a.white > 120 && b.white > 120)) {
                    failures.push(`${theme} ${state}: selected/hover card fill not ${JSON.stringify(UI_WHITE[theme])} (rw=${a.white}px, ref=${b.white}px)`);
                }
                if (!(a.accent > 20 && b.accent > 20)) {
                    failures.push(`${theme} ${state}: accent border/footer missing (rw=${a.accent}px, ref=${b.accent}px)`);
                }
            }
            if (state === 'spriteUnselected') {
                if (!(a.white < b.white * 2 + 80)) {
                    failures.push(`${theme} ${state}: unselected Sprite1 tile still shows the selected white fill (rw=${a.white}px vs ref=${b.white}px)`);
                }
                if (!countClose(a.secondary, b.secondary, { abs: 400, rel: 0.5 })) {
                    failures.push(`${theme} ${state}: list background ${JSON.stringify(UI_SECONDARY[theme])} px rw=${a.secondary} vs ref=${b.secondary}`);
                }
            }
            if (state === 'costumeSelected' || state === 'soundSelected') {
                // The sound tile's waveform covers most of the card body, so exact-fill counts can be
                // 0 in dark mode for both editors; parity with the reference count is the assertion.
                const whiteOk =
                    countClose(a.white, b.white, { abs: 250, rel: 0.8 }) &&
                    (state === 'soundSelected' || (a.white > 60 && b.white > 60));
                const accentOk = a.accent > 12 && b.accent > 12 && countClose(a.accent, b.accent, { abs: 160, rel: 1.0 });
                if (!whiteOk) failures.push(`${theme} ${state}: tile fill rw=${a.white}px vs ref=${b.white}px`);
                if (!accentOk) failures.push(`${theme} ${state}: accent border rw=${a.accent}px vs ref=${b.accent}px`);
            }
        }
        failures.push(...rw.diag.pageErrors.map(e => `${theme} rw pageError: ${e}`));
    }
    return checkResult(id, title, failures.length === 0, details, failures.join('; '));
}

// ---------------------------------------------------------------------------
// CHECK 5: custom block define hat + text/number/boolean arguments vs reference
// ---------------------------------------------------------------------------

function defineArgsBlocks() {
    return [
        {
            id: 'vreg_def',
            opcode: 'procedures_definition',
            inputs: { custom_block: { name: 'custom_block', block: 'vreg_proto', shadow: 'vreg_proto' } },
            fields: {},
            next: null,
            topLevel: true,
            shadow: false,
            x: 40,
            y: 40,
        },
        {
            id: 'vreg_proto',
            opcode: 'procedures_prototype',
            parent: 'vreg_def',
            inputs: {
                a: { name: 'a', block: 'vreg_arg_a', shadow: 'vreg_arg_a' },
                b: { name: 'b', block: 'vreg_arg_b', shadow: 'vreg_arg_b' },
                c: { name: 'c', block: 'vreg_arg_c', shadow: 'vreg_arg_c' },
            },
            fields: {},
            mutation: {
                tagName: 'mutation',
                children: [],
                proccode: 'do %s with %n and %b',
                argumentids: '["a","b","c"]',
                argumentnames: '["textArg","numArg","boolArg"]',
                argumentdefaults: '["","","false"]',
                warp: 'false',
            },
            next: null,
            topLevel: false,
            shadow: true,
        },
        {
            id: 'vreg_arg_a',
            opcode: 'argument_reporter_string_number',
            parent: 'vreg_proto',
            inputs: {},
            fields: { VALUE: { name: 'VALUE', value: 'textArg' } },
            next: null,
            topLevel: false,
            shadow: true,
        },
        {
            id: 'vreg_arg_b',
            opcode: 'argument_reporter_string_number',
            parent: 'vreg_proto',
            inputs: {},
            fields: { VALUE: { name: 'VALUE', value: 'numArg' } },
            next: null,
            topLevel: false,
            shadow: true,
        },
        {
            id: 'vreg_arg_c',
            opcode: 'argument_reporter_boolean',
            parent: 'vreg_proto',
            inputs: {},
            fields: { VALUE: { name: 'VALUE', value: 'boolArg' } },
            next: null,
            topLevel: false,
            shadow: true,
        },
    ];
}

async function measureDefine(page, isRef) {
    await injectBlocks(page, isRef, defineArgsBlocks());
    const png = await capturePngSafe(page, {});
    // My Blocks pink: #FF6680 (reference/scratch-blocks/core/colours.js procedures primary).
    const pink = scanRegion(
        png,
        WORKSPACE_RECT,
        (r, g, b) => r >= 205 && r <= 255 && g >= 75 && g <= 135 && b >= 105 && b <= 165
    );
    return { bbox: pink.bbox, pinkPx: pink.matches, png };
}

async function checkDefineArgs(browser, rwUrl, refUrl) {
    const id = 'vreg_5_define_args_reference';
    const title = 'Custom block define hat with text/number/boolean arguments renders at Reference TurboWarp geometry';
    const rw = await openHost(browser, rwUrl);
    let rwInfo;
    let rwTexts = [];
    try {
        await clearTextTelemetry(rw.page);
        rwInfo = await measureDefine(rw.page, false);
        // The define block is painted once on inject; keep the accumulated runs instead of
        // clearing and waiting for a repaint that will not re-rasterize cached glyphs.
        const tel = await getTextTelemetry(rw.page);
        rwTexts = tel.fillTexts.map(t => t.text);
    } finally {
        await rw.context.close();
    }
    const ref = await openHost(browser, refUrl, { isRef: true });
    let refInfo;
    try {
        refInfo = await measureDefine(ref.page, true);
    } finally {
        await ref.context.close();
    }

    const bboxDelta = (a, b) => (a && b ? Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y)) : 999);
    const sizeDelta = (a, b, key) => (a && b ? Math.abs(a[key] - b[key]) : 999);
    const geometryOk =
        rwInfo.bbox &&
        refInfo.bbox &&
        bboxDelta(rwInfo.bbox, refInfo.bbox) <= 8 &&
        sizeDelta(rwInfo.bbox, refInfo.bbox, 'w') <= 8 &&
        sizeDelta(rwInfo.bbox, refInfo.bbox, 'h') <= 6;
    const labelsOk = ['textArg', 'numArg', 'boolArg'].every(name => rwTexts.some(t => t === name));
    const pinkOk = rwInfo.pinkPx > 400;

    const failures = [];
    if (!rwInfo.bbox) failures.push('no My Blocks pink define block painted in RustWarp');
    if (!refInfo.bbox) failures.push('no My Blocks pink define block painted in Reference TurboWarp');
    if (rwInfo.bbox && refInfo.bbox && !geometryOk) {
        failures.push(
            `define hat geometry differs: rw=${JSON.stringify(rwInfo.bbox)} ref=${JSON.stringify(refInfo.bbox)} (max anchor delta ${bboxDelta(rwInfo.bbox, refInfo.bbox)}px, size delta ${sizeDelta(rwInfo.bbox, refInfo.bbox, 'w')}x${sizeDelta(rwInfo.bbox, refInfo.bbox, 'h')}px)`
        );
    }
    if (!labelsOk) failures.push(`argument labels missing from painted define block (saw ${JSON.stringify(rwTexts.filter(t => /Arg$/.test(t)))})`);
    if (!pinkOk) failures.push(`define block pink coverage too small (${rwInfo.pinkPx}px)`);

    return checkResult(
        id,
        title,
        failures.length === 0,
        {
            rw: { bbox: rwInfo.bbox, pinkPx: rwInfo.pinkPx },
            ref: { bbox: refInfo.bbox, pinkPx: refInfo.pinkPx },
            argumentLabels: rwTexts.filter(t => /Arg$/.test(t)),
        },
        failures.join('; ')
    );
}

// ---------------------------------------------------------------------------
// CHECK 6: find bar green-flag colour + 128px minimum dropdown height
// ---------------------------------------------------------------------------

async function checkFindBar(browser, rwUrl) {
    const id = 'vreg_6_find_bar_flag_green_min_height';
    const title = 'Find Bar: green-flag result uses #4cbf56 and a one-match list keeps the 128px min-height';
    const addons = { ...DISABLED_ADDONS, 'find-bar': { enabled: true } };
    const { context, page, diag } = await openHost(browser, rwUrl, { addons });
    try {
        await injectBlocks(page, false, [
            {
                id: 'vreg_flag',
                opcode: 'event_whenflagclicked',
                inputs: {},
                fields: {},
                next: null,
                topLevel: true,
                shadow: false,
                x: 40,
                y: 40,
            },
        ]);
        await page.mouse.click(550, 400);
        await waitForFrames(page, 4);
        const base = await capturePngSafe(page, { savePath: shot('vreg6_base') });

        await page.mouse.click(330, 72);
        await waitForFrames(page, 6);
        await page.waitForTimeout(200);
        await clearTextTelemetry(page);
        await page.keyboard.type('flag');
        await waitForFrames(page, 8);
        await page.waitForTimeout(200);
        const openPng = await capturePngSafe(page, { savePath: shot('vreg6_open') });
        const dropdown = diffRegion(base, openPng, { x: 250, y: 86, w: 470, h: 380 }, 18);
        const bbox = dropdown.bbox;
        const green = bbox ? countColor(openPng, bbox, FIND_FLAG_GREEN, 18) : 0;
        const tel = await getTextTelemetry(page);
        const texts = [...tel.fillTexts, ...tel.measureTexts].map(t => t.text);
        // TurboWarp renders the flag as an icon and the row label as "when flag clicked"; the
        // typed query animates in, so the run may be split across frames ("fla" + "g clicked").
        const hasFlagRow = texts.some(t => /clicked/i.test(t));

        // `.sa-find-dropdown { min-height: 128px }` (reference/scratch-gui/src/addons/addons/find-bar/userstyle.css:78).
        // The measured bbox starts below the find-bar input (y=86), so it is the list itself plus
        // its 0.2em vertical padding, not the whole card: 138px measured on the merged fix.
        const heightOk = Boolean(bbox) && bbox.h >= 128;
        const greenOk = green >= 8;
        const pass = heightOk && greenOk && hasFlagRow && diag.pageErrors.length === 0;
        const reasons = [];
        if (!heightOk) reasons.push(`one-match dropdown list height=${bbox?.h ?? 0}px (expected >= 128px per find-bar/userstyle.css:78)`);
        if (!greenOk) reasons.push(`green-flag result is not #4cbf56 (${green}px matched, expected >= 8)`);
        if (!hasFlagRow) reasons.push(`no "green flag" result row painted (texts: ${JSON.stringify(texts.slice(0, 12))})`);
        if (diag.pageErrors.length) reasons.push(`pageErrors=${diag.pageErrors.length}`);

        return checkResult(
            id,
            title,
            pass,
            { dropdownBbox: bbox, dropdownHeight: bbox?.h ?? 0, greenPx: green, hasFlagRow, sampleTexts: texts.slice(0, 16), pageErrors: diag.pageErrors },
            reasons.join('; ') || null
        );
    } finally {
        await context.close();
    }
}

// ---------------------------------------------------------------------------
// CHECK 7: Japanese chrome + layout vs reference
// ---------------------------------------------------------------------------

async function checkJapanese(browser, rwUrl, refUrl) {
    const id = 'vreg_7_ja_chrome_layout';
    const title = 'Japanese locale: menu/tab/sprite-info labels translated and tabs/sprite-info/sprite-list layout matches Reference TurboWarp';
    const rw = await openHost(browser, rwUrl, { locale: 'ja' });
    let rwPng;
    let rwTexts = [];
    let rwErrors = [];
    try {
        await rw.page.mouse.move(640, 360);
        await waitForFrames(rw.page, 8);
        rwPng = await capturePngSafe(rw.page, { savePath: shot('vreg7_ja_rw') });
        const tel = await getTextTelemetry(rw.page);
        rwTexts = [...new Set([...tel.fillTexts, ...tel.measureTexts].map(t => t.text))];
        rwErrors = rw.diag.pageErrors;
    } finally {
        await rw.context.close();
    }
    const ref = await openHost(browser, refUrl, { isRef: true, locale: 'ja' });
    let refPng;
    let refTexts = [];
    try {
        refPng = await capturePngSafe(ref.page, { savePath: shot('vreg7_ja_ref') });
        refTexts = await ref.page.evaluate(() => document.body.innerText.split(/\n+/).map(s => s.trim()).filter(Boolean));
    } finally {
        await ref.context.close();
    }

    const expects = ['ファイル', '編集', 'コード', 'コスチューム', '音', '大きさ', '向き', '動き'];
    // Reference toolbox category labels live in SVG <text> and are not guaranteed to appear in
    // body.innerText; require only the DOM chrome labels to prove the comparison is valid.
    const refExpects = ['ファイル', '編集', 'コード', 'コスチューム', '音', '大きさ', '向き'];
    const rwMissing = expects.filter(t => !rwTexts.some(s => s.includes(t)));
    const refMissing = refExpects.filter(t => !refTexts.some(s => s.includes(t)));

    const tabs = diffRegion(refPng, rwPng, { x: 0, y: 48, w: 782, h: 44 }, 18);
    const spriteInfo = diffRegion(refPng, rwPng, { x: 782, y: 464, w: 498, h: 96 }, 18);
    const spriteList = diffRegion(refPng, rwPng, { x: 782, y: 560, w: 426, h: 160 }, 18);
    // Structural floors after Wave E (docs/pixel-parity.md): tabs_bar ~0.5-1.2%, sprite_info/sprite_list < 1.5%.
    const tabsOk = tabs.ratio <= 0.04;
    const infoOk = spriteInfo.ratio <= 0.05;
    const listOk = spriteList.ratio <= 0.05;

    const failures = [];
    if (rwMissing.length) failures.push(`RustWarp ja labels missing: ${JSON.stringify(rwMissing)}`);
    if (refMissing.length) failures.push(`Reference ja labels missing (comparison invalid): ${JSON.stringify(refMissing)}`);
    if (!tabsOk) failures.push(`ja tabs_bar diff ${(tabs.ratio * 100).toFixed(2)}% > 4% (${tabs.changed}px)`);
    if (!infoOk) failures.push(`ja sprite_info diff ${(spriteInfo.ratio * 100).toFixed(2)}% > 5% (${spriteInfo.changed}px)`);
    if (!listOk) failures.push(`ja sprite_list diff ${(spriteList.ratio * 100).toFixed(2)}% > 5% (${spriteList.changed}px)`);
    failures.push(...rwErrors.map(e => `rw pageError: ${e}`));

    return checkResult(
        id,
        title,
        failures.length === 0,
        {
            rwMissing,
            refMissing,
            diffs: {
                tabs: { pct: Number((tabs.ratio * 100).toFixed(2)), changed: tabs.changed },
                spriteInfo: { pct: Number((spriteInfo.ratio * 100).toFixed(2)), changed: spriteInfo.changed },
                spriteList: { pct: Number((spriteList.ratio * 100).toFixed(2)), changed: spriteList.changed },
            },
            sampleTexts: rwTexts.filter(t => expects.some(e => t.includes(e))).slice(0, 20),
        },
        failures.join('; ')
    );
}

// ---------------------------------------------------------------------------
// CHECK 8: live locale switch (Settings -> Language -> 日本語)
// ---------------------------------------------------------------------------

async function checkLocaleLiveSwitch(browser, rwUrl) {
    const id = 'vreg_8_locale_live_switch';
    const title = 'Settings -> Language -> 日本語 relabels blocks, menu and tabs without reloading';
    const { context, page, diag } = await openHost(browser, rwUrl);
    try {
        await injectBlocks(page, false, [
            {
                id: 'vreg_ja_move',
                opcode: 'motion_movesteps',
                inputs: { STEPS: { name: 'STEPS', block: 'vreg_ja_num', shadow: 'vreg_ja_num' } },
                fields: {},
                next: null,
                topLevel: true,
                shadow: false,
                x: 40,
                y: 40,
            },
            {
                id: 'vreg_ja_num',
                opcode: 'math_number',
                parent: 'vreg_ja_move',
                inputs: {},
                fields: { NUM: { name: 'NUM', value: '10' } },
                next: null,
                topLevel: false,
                shadow: true,
            },
        ]);

        const blockBefore = await page.evaluate(() => Boolean(window.vm.editingTarget.blocks._blocks.vreg_ja_move));
        const beforeSwitchPng = await capturePngSafe(page, { savePath: shot('vreg8_before_switch') });

        // Settings is the first menu-bar item (crates/rw-gui/src/menu_bar.rs:349-390); its menu
        // opens at bar bottom and the first row is "Language" (menu_bar/settings.rs:96-110).
        await page.mouse.click(50, 24);
        await waitForFrames(page, 8);
        await page.waitForTimeout(200);
        const state = { menuOpened: true, submenuOpened: false, scrollbarClicked: false };
        await page.mouse.click(60, 66);
        await waitForFrames(page, 8);
        await page.waitForTimeout(250);

        // The Language submenu is an 80-row, 640px-tall scroller (menu_bar.rs:906-934,
        // LOCALES in menu_bar/settings.rs, ITEM_HEIGHT=34 in menu_bar/dropdown.rs:23).
        // Find its red ($looks-secondary) panel, then use the painted scrollbar to scroll to a
        // position where row 53 (日本語) is visible; scrolling by wheel has no deterministic
        // pixel-per-tick mapping, but clicking the scrollbar sets `ratio * max_scroll` exactly
        // (menu_bar/dropdown.rs:360-390).
        const menuPng = await capturePngSafe(page, { savePath: shot('vreg8_language_menu') });
        const panel = scanRegion(menuPng, { x: 0, y: 48, w: 620, h: 672 }, (r, g, b) => rgbClose([r, g, b], ACCENT_RED, 10));
        if (!panel.bbox) {
            return checkResult(id, title, false, { ...state, pageErrors: diag.pageErrors }, 'Language submenu panel not painted');
        }
        state.submenuOpened = true;
        const innerTop = panel.bbox.y + 1;
        const innerH = panel.bbox.h - 2;
        const rowH = 34;
        const rowCount = 80;
        const japaneseRow = 53;
        const maxScroll = Math.max(0, rowCount * rowH - innerH);
        const targetScroll = Math.min(maxScroll, Math.max(0, japaneseRow * rowH - innerH / 2));
        const thumbH = Math.min(innerH, Math.max(24, innerH * (innerH / (innerH + maxScroll))));
        const travel = Math.max(1, innerH - thumbH);
        const trackX = panel.bbox.x + panel.bbox.w - 7;
        const scrollbarY = innerTop + thumbH / 2 + (targetScroll / Math.max(1, maxScroll)) * travel;
        await page.mouse.click(trackX, scrollbarY);
        await waitForFrames(page, 6);
        await page.waitForTimeout(200);
        state.scrollbarClicked = true;

        // Row 53 centre after the scroll: innerTop + 53*34 - targetScroll + 17.
        const rowCenterY = innerTop + japaneseRow * rowH - targetScroll + rowH / 2;
        const rowClickX = panel.bbox.x + panel.bbox.w - 40;
        state.clickPoint = { x: Math.round(rowClickX), y: Math.round(rowCenterY) };
        state.geometry = { panel: panel.bbox, maxScroll: Math.round(maxScroll), targetScroll: Math.round(targetScroll), thumbH: Math.round(thumbH), scrollbarY: Math.round(scrollbarY) };
        // Free the telemetry buffer right before the switch: the locale change repaints every
        // label as a new string, and the buffer drops new runs once it reaches its 4000 cap.
        await clearTextTelemetry(page);
        await page.mouse.click(rowClickX, rowCenterY);
        await waitForFrames(page, 10);
        await page.waitForTimeout(400);
        await page.mouse.move(640, 360);
        await waitForFrames(page, 8);
        const after = await getTextTelemetry(page);
        const texts = [...after.fillTexts, ...after.measureTexts].map(t => t.text);
        const afterSwitchPng = await capturePngSafe(page, { savePath: shot('vreg8_after_switch') });
        // The injected block sits at workspace x=40/y=40 -> ~337,119 at the 0.675 default zoom.
        const blockRegionDiff = diffRegion(
            beforeSwitchPng,
            afterSwitchPng,
            { x: 330, y: 104, w: 220, h: 60 },
            18
        );
        const locale = await page.evaluate(() => ({
            vm: window.vm.getLocale(),
            stored: localStorage.getItem('tw:language'),
            htmlLang: document.documentElement.lang,
        }));

        const blockLocalized =
            texts.some(t => t.includes('歩動かす')) || blockRegionDiff.changed >= 20;
        const menuLocalized = texts.some(t => t.includes('ファイル'));
        const tabLocalized = texts.some(t => t === 'コード' || t.includes('コスチューム'));

        const pass =
            locale.vm === 'ja' &&
            locale.stored === 'ja' &&
            blockLocalized &&
            menuLocalized &&
            tabLocalized &&
            diag.pageErrors.length === 0;

        const reasons = [];
        if (locale.vm !== 'ja') reasons.push(`vm.getLocale()=${JSON.stringify(locale.vm)} after selecting 日本語`);
        if (locale.stored !== 'ja') reasons.push(`tw:language=${JSON.stringify(locale.stored)} after selecting 日本語`);
        if (!blockLocalized) {
            reasons.push(
                `workspace block label did not become 歩動かす without reload (blockExists=${blockBefore}, blockRegionChangedPx=${blockRegionDiff.changed}, sawBlockText=${texts.some(t => /歩|steps/.test(t))})`
            );
        }
        if (!menuLocalized) reasons.push('menu bar label did not become ファイル without reload');
        if (!tabLocalized) reasons.push('tab labels did not become コード/コスチューム without reload');
        if (diag.pageErrors.length) reasons.push(`pageErrors=${diag.pageErrors.length}`);

        return checkResult(
            id,
            title,
            pass,
            {
                ...state,
                locale,
                blockBefore,
                blockRegionDiff: { changed: blockRegionDiff.changed, bbox: blockRegionDiff.bbox },
                blockLocalized,
                menuLocalized,
                tabLocalized,
                sampleTexts: texts.slice(0, 30),
                pageErrors: diag.pageErrors,
            },
            reasons.join('; ') || null
        );
    } finally {
        await context.close();
    }
}

// ---------------------------------------------------------------------------
// CHECK 9: selected-shape paint screenshot reliability (the Verify Extras (b4) stall)
// ---------------------------------------------------------------------------

async function checkSelectedShapeScreenshot(browser, rwUrl) {
    const id = 'vreg_9_selected_shape_screenshot';
    const title = 'Costume editor with a selected shape: rAF keeps running and a clipped screenshot completes under SwiftShader';
    const { context, page, diag } = await openHost(browser, rwUrl);
    try {
        // Reproduce verify_b4_extras.mjs check 3a: Costumes tab, select the cat, select all.
        await page.mouse.click(125, 72);
        await waitForFrames(page, 10);
        await page.waitForTimeout(350);
        await page.mouse.click(525, 425);
        await waitForFrames(page, 6);
        await page.keyboard.press(`${modKey}+a`);
        await waitForFrames(page, 6);
        await page.waitForTimeout(250);

        const before = await page.evaluate(async () => {
            const times = [];
            const start = performance.now();
            await new Promise(resolve => {
                const step = now => {
                    times.push(now);
                    if (now - start >= 500) resolve();
                    else requestAnimationFrame(step);
                };
                requestAnimationFrame(step);
                setTimeout(resolve, 1500);
            });
            let maxGap = 0;
            for (let i = 1; i < times.length; i++) maxGap = Math.max(maxGap, times[i] - times[i - 1]);
            return {
                frames: Math.max(0, times.length - 1),
                fps: times.length > 1 ? (times.length - 1) / ((times[times.length - 1] - times[0]) / 1000) : 0,
                maxGapMs: Math.round(maxGap),
            };
        });

        // Clipped capture: small readback of the paint canvas (the b4 checks only diff this region).
        const clip = { x: 240, y: 92, w: 540, h: 540 };
        const t0 = Date.now();
        let clippedOk = true;
        let clippedError = null;
        let diagnostics = null;
        try {
            await capturePngSafe(page, { clip, timeout: 8000, savePath: shot('vreg9_selected_clip') });
        } catch (err) {
            clippedOk = false;
            clippedError = String(err?.message || err);
            diagnostics = err?.diagnostics ?? null;
        }
        const clippedMs = Date.now() - t0;

        // Deliberately measure the full-surface capture too (this is what used to hang for 30s).
        const t1 = Date.now();
        let fullOk = true;
        let fullError = null;
        try {
            await capturePngSafe(page, { timeout: 8000, retries: 0 });
        } catch (err) {
            fullOk = false;
            fullError = String(err?.message || err);
            diagnostics = diagnostics ?? err?.diagnostics ?? null;
        }
        const fullMs = Date.now() - t1;

        // Probe the Advanced Settings modal too: b4 check 3a opens it over the paint editor and
        // its post-open capture is the one that timed out on integration dde28c3.
        await page.mouse.click(420, 24);
        await waitForFrames(page, 8);
        await page.waitForTimeout(300);
        const t2 = Date.now();
        let modalOk = true;
        let modalError = null;
        try {
            await capturePngSafe(page, { clip, timeout: 8000, savePath: shot('vreg9_settings_modal_clip') });
        } catch (err) {
            modalOk = false;
            modalError = String(err?.message || err);
            diagnostics = diagnostics ?? err?.diagnostics ?? null;
        }
        const modalMs = Date.now() - t2;

        // The product bug signal is an app that stops responding: < 5fps or a >1s rAF gap.
        const appResponsive = before.fps >= 5 && before.maxGapMs <= 1000;
        const pass = clippedOk && modalOk && appResponsive && diag.pageErrors.length === 0;

        const reasons = [];
        if (!clippedOk) reasons.push(`clipped 540x540 screenshot failed after ${clippedMs}ms: ${clippedError}`);
        if (!modalOk) reasons.push(`Advanced Settings modal screenshot failed after ${modalMs}ms: ${modalError}`);
        if (!appResponsive) reasons.push(`paint editor stopped idling after selecting a shape (rafFps=${before.fps.toFixed(1)}, maxGap=${before.maxGapMs}ms)`);
        if (diag.pageErrors.length) reasons.push(`pageErrors=${diag.pageErrors.length}`);

        return checkResult(
            id,
            title,
            pass,
            {
                idleAfterSelection: before,
                clipped: { ok: clippedOk, ms: clippedMs, error: clippedError },
                fullSurface: { ok: fullOk, ms: fullMs, error: fullError },
                advancedSettingsModal: { ok: modalOk, ms: modalMs, error: modalError },
                diagnostics,
                pageErrors: diag.pageErrors,
            },
            reasons.join('; ') || null
        );
    } finally {
        await context.close();
    }
}

// ---------------------------------------------------------------------------
// CHECK 10: block-count menu bar label position, form and theme/locale
// ---------------------------------------------------------------------------

/**
 * User report (P0): the block-count addon's label was painted flush against the right edge of the
 * bar as `Blocks: 1`, at the wrong slot and with the wrong text.
 *
 * Reference behaviour: the addon appends a bare `<span>` to `.menu-bar_main-menu` with
 * `style.order = 1` and writes `msg("blocks", {num})` into it
 * (reference/scratch-gui/src/addons/addons/block-count/blockcount.js:31-35). That makes it the last
 * flex child of the main menu — one `gap: 0.5rem` (8px) after the Feedback `.menu-bar-item` — and it
 * inherits `.menu-bar`'s `font-size: $menu-bar-standard-font-size` (0.75rem) + `font-weight: bold`
 * (components/menu-bar/menu-bar.css:5-11,31-33). The text is the Scratch Addons ICU plural, so
 * English reads `1 block` / `N blocks` (addons-l10n/en.json:112) and Japanese `N ブロック`
 * (addons-l10n/ja.json:91) — never `Blocks: N`.
 *
 * The label is therefore asserted three ways per (locale, theme):
 *
 * 1. Text (DOM vs DOM): the reference span is `order: 1`, 8px after the feedback link, 12px/700,
 *    and RustWarp paints the exact same string (`measureText`/`fillText` telemetry).
 * 2. Slot (pixels, theme-neutral): the label ink starts one bar gap after the *button's right
 *    edge*, not after its glyph ink, and it is not flush against the account-info group. The
 *    comparison is against the reference's own measured gap, because the two builds' Feedback
 *    labels differ by construction (`RustWarp GitHub` vs the localized `TurboWarp Feedback`,
 *    docs/pixel-parity.md:62), which moves every absolute x in the band.
 * 3. Form (pixels): the label's ink box (height, width, vertical position) and its glyph
 *    coverage profile match the reference. The previous version compared the two captures over a
 *    fixed 320×48 screen rect, which conflated the label with that intentional Feedback-label
 *    difference and with the brand text's own glyph edges, so it could never pass once the slot
 *    moved right of 960px.
 */
async function checkBlockCountLabel(browser, rwUrl, refUrl) {
    const id = 'vreg_10_block_count_label';
    const title = 'block-count label: `N blocks` / `N ブロック` plural form, one 8px bar gap after the Feedback button, same ink box and glyph coverage as Reference TurboWarp (light + dark, en + ja)';
    const addons = { ...DISABLED_ADDONS, 'block-count': { enabled: true } };
    // English `{num, plural, one {1 block} other {# blocks}}` / ja `{num, plural, other {# ブロック}}`.
    const LABEL_RE = /^(\d+) (blocks?|ブロック)$/;

    const failures = [];
    const details = {};

    for (const locale of ['en', 'ja']) {
        for (const theme of ['light', 'dark']) {
            const key = `${locale}/${theme}`;
            const rw = await openHost(browser, rwUrl, { addons, locale, theme });
            let rwPng;
            let rwTexts = [];
            try {
                await rw.page.mouse.move(640, 400);
                await waitForFrames(rw.page, 8);
                await rw.page.waitForTimeout(250);
                // `rw-theme` caches each run's rasterized tile and only calls `fillText` on the
                // frame that first paints it, so a cleared telemetry array is refilled only when
                // the bar repaints with a different run — which is why the previous version
                // reported "painted no block-count label" while the label was on screen. Poll the
                // wall clock for the label instead of assuming a fixed frame window.
                const painted = await waitForPaintedLabel(rw.page, LABEL_RE, { timeoutMs: 10000 });
                await rw.page.mouse.move(640, 401);
                await waitForFrames(rw.page, 6);
                rwPng = await capturePngSafe(rw.page, { savePath: shot(`vreg10_${locale}_${theme}_rw`) });
                const tel = await getTextTelemetry(rw.page);
                rwTexts = [...tel.fillTexts, ...tel.measureTexts].map(t => t.text);
                details[key] = { rwPageErrors: rw.diag.pageErrors, labelPaintedBeforeCapture: painted };
            } finally {
                await rw.context.close();
            }

            const ref = await openHost(browser, refUrl, { isRef: true, addons, locale, theme });
            let refPng;
            let refLabel = null;
            try {
                await ref.page.waitForFunction(
                    () => {
                        const re = /^\d+ (?:blocks?|ブロック)$/;
                        const bar = document.querySelector('[class^="menu-bar_main-menu"]');
                        return Boolean(bar && [...bar.children].some(el =>
                            re.test((el.innerText || '').trim())));
                    },
                    null,
                    { timeout: 5000 }
                ).catch(() => {});
                await ref.page.mouse.move(640, 401);
                await waitForFrames(ref.page, 6);
                refPng = await capturePngSafe(ref.page, { savePath: shot(`vreg10_${locale}_${theme}_ref`) });
                // Ground truth for the exact text and its box in the reference DOM.
                refLabel = await ref.page.evaluate(() => {
                    const re = /^\d+ (?:blocks?|ブロック)$/;
                    const bar = document.querySelector('[class^="menu-bar_main-menu"]');
                    if (!bar) return null;
                    const span = [...bar.children].find(el => re.test((el.innerText || '').trim()));
                    if (!span) return null;
                    const rect = span.getBoundingClientRect();
                    const cs = getComputedStyle(span);
                    const feedback = document.querySelector('[class^="menu-bar_feedback-link"]');
                    const fbRect = feedback ? feedback.getBoundingClientRect() : null;
                    return {
                        text: span.innerText.trim(),
                        rect: { x: rect.x, y: rect.y, w: rect.width, h: rect.height },
                        gapFromFeedback: fbRect ? rect.x - fbRect.right : null,
                        fontSize: cs.fontSize,
                        fontWeight: cs.fontWeight,
                        color: cs.color,
                        order: span.style.order,
                    };
                });
            } finally {
                await ref.context.close();
            }

            const rwLabel = rwTexts.map(t => t.trim()).find(t => LABEL_RE.test(t)) || null;
            details[key] = {
                ...(details[key] || {}),
                rwLabel,
                refLabel,
            };

            // 1. The reference span really is in the main menu, 8px after the feedback link, order:1.
            if (!refLabel) {
                failures.push(`${key}: reference block-count span not found in .main-menu (comparison invalid)`);
            } else {
                if (refLabel.order !== '1') failures.push(`${key}: reference span lost style.order=1 (${refLabel.order})`);
                if (!(Math.abs(refLabel.gapFromFeedback - 8) < 1.5)) {
                    failures.push(`${key}: reference span is ${refLabel.gapFromFeedback}px after the feedback link, expected 8px`);
                }
                // The span inherits the bar's bold 12px Helvetica.
                if (refLabel.fontSize !== '12px' || refLabel.fontWeight !== '700') {
                    failures.push(`${key}: reference span font ${refLabel.fontSize}/${refLabel.fontWeight}, expected 12px/700`);
                }
            }

            // 2. RustWarp paints the same plural string (never `Blocks: N`).
            if (!rwLabel) {
                failures.push(`${key}: RustWarp painted no block-count label match in ${JSON.stringify(rwTexts.slice(-25))}`);
            } else if (refLabel && rwLabel !== refLabel.text) {
                failures.push(`${key}: RustWarp label ${JSON.stringify(rwLabel)} != reference ${JSON.stringify(refLabel.text)}`);
            } else if (locale === 'en' && rwLabel !== '0 blocks') {
                // A fresh default project has no blocks on the sprite: the plural `other` branch.
                failures.push(`${key}: expected the English plural "0 blocks", got ${JSON.stringify(rwLabel)}`);
            } else if (locale === 'ja' && rwLabel !== '0 ブロック') {
                failures.push(`${key}: expected the Japanese plural "0 ブロック", got ${JSON.stringify(rwLabel)}`);
            }

            // 3. Slot and form in pixels, against the reference's own measured slot.
            const background = MENU_BAR_BACKGROUND[theme];
            const rwButtonRight = feedbackButtonRightEdge(rwPng);
            const refButtonRight = feedbackButtonRightEdge(refPng);
            const rwBox = rwButtonRight == null ? null : labelInkBox(rwPng, rwButtonRight + 1, ACCOUNT_INFO_LEFT);
            const refBox = refButtonRight == null ? null : labelInkBox(refPng, refButtonRight + 1, ACCOUNT_INFO_LEFT);
            const measurement = {
                rwButtonRight,
                refButtonRight,
                rwBox,
                refBox,
                rwLabelLeft: rwBox ? rwBox.x : null,
                refLabelLeft: refBox ? refBox.x : null,
                rwGap: rwBox && rwButtonRight != null ? rwBox.x - rwButtonRight : null,
                refGap: refBox && refButtonRight != null ? refBox.x - refButtonRight : null,
            };

            if (rwButtonRight == null || refButtonRight == null) {
                failures.push(`${key}: could not locate the white Feedback button (rw=${rwButtonRight}, ref=${refButtonRight})`);
            } else if (!refBox) {
                failures.push(`${key}: reference block-count ink not found right of the Feedback button (comparison invalid)`);
            } else if (!rwBox) {
                failures.push(`${key}: RustWarp painted no block-count ink right of the Feedback button`);
            } else {
                // 3a. Slot: one `gap: 0.5rem` between the Feedback item box and the span box
                // (components/menu-bar/menu-bar.css:5-11). The reference span's DOM x sits 8px after
                // the feedback *link* box, which is the 34px button box, so the painted ink starts
                // `8px + the glyph's left side bearing` after the button's right edge. Both builds
                // are measured the same way, so the assertion is "same gap as the reference". The
                // 1px measured spread is the sub-pixel phase of the two button edges: the
                // reference's feedback-link box ends on a fractional x (its span starts at
                // x=1000.47 in the DOM, 8px after the link), while RustWarp lays its button rect
                // out on whole device pixels. Any real misplacement (the P0 pinned the label
                // ~250px to the right) is far outside that.
                if (Math.abs(measurement.rwGap - measurement.refGap) > GAP_TOLERANCE) {
                    failures.push(`${key}: label ink starts ${measurement.rwGap}px after the Feedback button, reference ${measurement.refGap}px (one 8px bar gap plus side bearing)`);
                }
                // 3b. Not flush against the account-info group (the original P0: label pinned to
                // the trailing edge of the bar).
                if (rwBox.right >= ACCOUNT_INFO_LEFT - 8) {
                    failures.push(`${key}: label runs to x=${rwBox.right}, flush against the account-info group at ${ACCOUNT_INFO_LEFT}`);
                }
                // 3c. Form: the span inherits the bar's 12px bold Helvetica
                // (`$menu-bar-standard-font-size` 0.75rem, css/units.css:25, menu-bar.css:31-33), so
                // the ink box height and the baseline row must agree with the reference. The en/ja
                // labels differ by one pixel of ink width (rounding), hence the tolerance.
                if (Math.abs(rwBox.h - refBox.h) > 2) {
                    failures.push(`${key}: label ink height ${rwBox.h}px vs reference ${refBox.h}px`);
                }
                if (Math.abs(rwBox.y - refBox.y) > 1) {
                    failures.push(`${key}: label ink top y=${rwBox.y} vs reference y=${refBox.y}`);
                }
                if (Math.abs(rwBox.w - refBox.w) > 2) {
                    failures.push(`${key}: label ink width ${rwBox.w}px vs reference ${refBox.w}px`);
                }
                // 3d. Glyph coverage: same string and font means the column coverage profile
                // matches to within the quarter-pixel phase each side rounds to. A different
                // string, size, weight, colour or a clipped/hidden span does not.
                const rwProfile = labelColumnProfile(rwPng, rwBox, background);
                const refProfile = labelColumnProfile(refPng, refBox, background);
                const rwMass = labelInkMass(rwPng, rwBox, background);
                const refMass = labelInkMass(refPng, refBox, background);
                const { distance, shift } = bestProfileDistance(rwProfile, refProfile);
                const massRatio = refMass > 0 ? rwMass / refMass : 0;
                measurement.rwInkMass = Number(rwMass.toFixed(1));
                measurement.refInkMass = Number(refMass.toFixed(1));
                measurement.massRatio = Number(massRatio.toFixed(3));
                measurement.profileDistance = Number(distance.toFixed(3));
                measurement.profileShift = shift;
                // Measured on integration `46231262783`-era builds: 0.99–1.01 mass ratio and
                // 0.083–0.14 normalised L1 at the best phase (a wrong string is ≥0.45).
                if (!(massRatio > 0.9 && massRatio < 1.11)) {
                    failures.push(`${key}: label ink mass ${rwMass.toFixed(1)} vs reference ${refMass.toFixed(1)} (ratio ${massRatio.toFixed(2)})`);
                }
                if (!(distance < 0.25)) {
                    failures.push(`${key}: label glyph coverage L1 ${distance.toFixed(3)} > 0.25 vs reference at best phase (${shift}px)`);
                }
            }
            details[key] = { ...(details[key] || {}), measurement };
            failures.push(...rw.diag.pageErrors.map(e => `${key} rw pageError: ${e}`));
        }
    }

    return checkResult(id, title, failures.length === 0, details, failures.join('; '));
}

// ---------------------------------------------------------------------------
// CHECK 11: no extra animation — an opened menu is already its final image next frame
// ---------------------------------------------------------------------------

async function checkNoExtraAnimations(browser, rwUrl) {
    const id = 'vreg_11_no_extra_menu_animation';
    const title = 'Menus and context menus paint their final image on the frame after they open (no egui fade)';
    const { context, page, diag } = await openHost(browser, rwUrl);
    // The File drop-down occupies x=100..286, y=48..; the sprite context menu opens at the cursor.
    const FILE_MENU_RECT = { x: 100, y: 48, w: 190, h: 300 };
    const CONTEXT_MENU_RECT = { x: 700, y: 500, w: 400, h: 240 };

    // Capture after exactly `frames` rendered frames. Frame 1 is taken as early as Playwright can,
    // which is well inside the 200 ms window egui's default `animation_time` would fade over, so a
    // fade shows up as a difference between frame 1 and the settled frame.
    const captureAfterFrames = async (frames, savePath) => {
        await waitForFrames(page, frames);
        return capturePngSafe(page, { savePath });
    };

    try {
        // (A) Menu-bar drop-down: `File` at (116, 24) is present in every editor frame
        // (verify_batches.mjs:4340 uses the same point). TurboWarp renders `.menu` fully on the
        // click frame (`components/menu/menu.css:1-16` has no transition); egui would otherwise
        // fade it in via `Style::animation_time` (`egui-0.37 src/style.rs:1550`).
        const closed = await capturePngSafe(page, { savePath: shot('anim_closed') });
        await page.mouse.click(116, 24);
        const menuFrame1 = await captureAfterFrames(1, shot('anim_menu_frame1'));
        const menuSettled = await captureAfterFrames(12, shot('anim_menu_settled'));
        const menuAppeared = diffRegion(closed, menuFrame1, FILE_MENU_RECT, 18);
        const menuShimmer = diffRegion(menuFrame1, menuSettled, FILE_MENU_RECT, 18);

        // Hide the menu again (Escape, matching verify_batches.mjs:1983's dismissal).
        await page.keyboard.press('Escape');
        await waitForFrames(page, 6);
        await page.waitForTimeout(120);

        // (B) Sprite context menu: right-click Sprite1 at (835, 600), the same tile
        // bundle used by `vreg_4_cards_reference_colors`. `components/context-menu/context-menu.css`
        // only transitions `opacity` when closing (`:16`), and the opening frame is opaque.
        const beforeCtx = await capturePngSafe(page, { savePath: shot('anim_ctx_closed') });
        await page.mouse.click(835, 600, { button: 'right' });
        const ctxFrame1 = await captureAfterFrames(1, shot('anim_ctx_frame1'));
        const ctxSettled = await captureAfterFrames(12, shot('anim_ctx_settled'));
        const ctxAppeared = diffRegion(beforeCtx, ctxFrame1, CONTEXT_MENU_RECT, 18);
        const ctxShimmer = diffRegion(ctxFrame1, ctxSettled, CONTEXT_MENU_RECT, 18);

        // The menu must actually be painted (a stale/blank capture would trivially "match"), and
        // the next frame must add no visible change: any run of >16/255 pixels in the region
        // between frame 1 and frame 12 is the egui fade TurboWarp does not have.
        const menuStable = menuAppeared.changed >= 200 && menuShimmer.changed <= 2;
        const ctxStable = ctxAppeared.changed >= 200 && ctxShimmer.changed <= 2;
        const pass = menuStable && ctxStable && diag.pageErrors.length === 0;

        const reasons = [];
        if (menuAppeared.changed < 200) {
            reasons.push(`File menu did not paint on the first frame (changed=${menuAppeared.changed})`);
        } else if (menuShimmer.changed > 2) {
            reasons.push(`File menu still changing after it opened: ${menuShimmer.changed}px differ between frame 1 and frame 12`);
        }
        if (ctxAppeared.changed < 200) {
            reasons.push(`sprite context menu did not paint on the first frame (changed=${ctxAppeared.changed})`);
        } else if (ctxShimmer.changed > 2) {
            reasons.push(`sprite context menu still changing after it opened: ${ctxShimmer.changed}px differ between frame 1 and frame 12`);
        }
        if (diag.pageErrors.length) reasons.push(`pageErrors=${diag.pageErrors.length}`);

        return checkResult(
            id,
            title,
            pass,
            {
                fileMenu: { appearedPx: menuAppeared.changed, shimmerPx: menuShimmer.changed, bbox: menuAppeared.bbox },
                contextMenu: { appearedPx: ctxAppeared.changed, shimmerPx: ctxShimmer.changed, bbox: ctxAppeared.bbox },
                pageErrors: diag.pageErrors,
            },
            reasons.join('; ') || null
        );
    } finally {
        await context.close();
    }
}

// ---------------------------------------------------------------------------
// CHECK 12: undo/redo of a block gesture — Ctrl+Z puts a moved block back
// ---------------------------------------------------------------------------

// The Motion category's primary colour `#4C97FF` (reference/scratch-blocks/core/colours.js:29)
// is the injected `motion_movesteps` block's own ink; no other saturated blue is painted inside
// the workspace region (`tools/verify/region_diff.mjs:45-55`, workspace starts at x = 310).
const MOTION_BLUE = [0x4c, 0x97, 0xff];
// scratch-gui/lib/layout-constants.js:39 BLOCKS_DEFAULT_SCALE — both editors start at this zoom
// with the workspace at its zero pan.
const BLOCKS_SCALE = 0.675;

function motionInkBox(png, rect) {
    const near = (value, expected) => Math.abs(value - expected) <= 8;
    const scan = scanRegion(
        png,
        rect,
        (r, g, b) => near(r, MOTION_BLUE[0]) && near(g, MOTION_BLUE[1]) && near(b, MOTION_BLUE[2])
    );
    if (!scan.bbox || scan.matches < 150) return null;
    const box = { ...scan.bbox, matches: scan.matches };
    // Drag from the block's left edge over the "move" label (inside the body, away from the
    // white number pill) at mid height. The point is derived from the rendered ink, never a
    // fixed screen coordinate.
    box.grab = { x: box.x + 8, y: box.y + Math.round(box.h / 2) };
    return box;
}

function boxNear(a, b, tol) {
    return (
        Boolean(a && b) &&
        Math.abs(a.x - b.x) <= tol &&
        Math.abs(a.y - b.y) <= tol &&
        Math.abs(a.w - b.w) <= tol + 2 &&
        Math.abs(a.h - b.h) <= tol + 2
    );
}

function unionRect(a, b, pad = 6) {
    const x0 = Math.min(a.x, b.x) - pad;
    const y0 = Math.min(a.y, b.y) - pad;
    const x1 = Math.max(a.x + a.w, b.x + b.w) + pad;
    const y1 = Math.max(a.y + a.h, b.y + b.h) + pad;
    return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

// One editor's side of check 12: inject a top-level `move (10) steps`, drag it, undo, redo.
async function undoGestureScenario(browser, url, isRef, prefix) {
    const { context, page, diag } = await openHost(browser, url, { isRef });
    const state = { isRef };
    try {
        const setReferenceView = async () => {
            if (!isRef) return;
            // The reference restores per-target zoom/scroll from Redux; pin the canonical view so
            // both builds start at the same scale and pan (same call as verify_drag_parity.mjs).
            await page.evaluate(scale => {
                const ws = window.ScratchBlocks?.getMainWorkspace?.();
                if (!ws) return;
                ws.setScale(scale);
                const metrics = ws.getMetrics();
                ws.scrollbar?.set(-metrics.contentLeft, -metrics.contentTop);
                ws.scrollX = 0;
                ws.scrollY = 0;
                ws.translate(metrics.absoluteLeft, metrics.absoluteTop);
                ws.grid_?.moveTo(metrics.absoluteLeft, metrics.absoluteTop);
            }, BLOCKS_SCALE);
        };
        await injectBlocks(page, isRef, [
            {
                id: 'vreg_undo_move',
                opcode: 'motion_movesteps',
                inputs: { STEPS: { name: 'STEPS', block: 'vreg_undo_num', shadow: 'vreg_undo_num' } },
                fields: {},
                next: null,
                topLevel: true,
                shadow: false,
                x: 40,
                y: 40,
            },
            {
                id: 'vreg_undo_num',
                opcode: 'math_number',
                parent: 'vreg_undo_move',
                inputs: {},
                fields: { NUM: { name: 'NUM', value: '10' } },
                next: null,
                topLevel: false,
                shadow: true,
            },
        ]);
        await setReferenceView();
        await page.evaluate(isRef => {
            window.__vregVm = isRef ? window.__vregGetVm() : window.vm;
        }, isRef);
        await waitForFrames(page, 8);
        await page.waitForTimeout(300);

        const readPos = () =>
            page.evaluate(() => {
                const block = window.__vregVm?.editingTarget?.blocks?.getBlock('vreg_undo_move');
                return block ? { x: block.x ?? null, y: block.y ?? null } : null;
            });
        const waitFor = async (fn, arg, timeout = 8000) => {
            try {
                await page.waitForFunction(fn, arg, { timeout });
                return true;
            } catch {
                return false;
            }
        };

        const initialPng = await capturePngSafe(page, { savePath: shot(`${prefix}_undo_initial`) });
        const initial = motionInkBox(initialPng, WORKSPACE_RECT);
        if (!initial) throw new Error(`${prefix}: could not find the injected motion block in the workspace`);
        state.initial = initial;
        state.positions = { initial: await readPos() };

        const start = initial.grab;
        const drop = { x: start.x + 150, y: start.y + 150 };
        await page.mouse.move(start.x, start.y);
        await page.mouse.down();
        for (let step = 1; step <= 12; step++) {
            const t = step / 12;
            await page.mouse.move(start.x + (drop.x - start.x) * t, start.y + (drop.y - start.y) * t);
        }
        await page.mouse.up();
        state.flags = {};
        state.flags.moved = await waitFor(() => {
            const block = window.__vregVm?.editingTarget?.blocks?.getBlock('vreg_undo_move');
            return Boolean(block) && Math.abs(block.x - 40) > 20;
        });
        await waitForFrames(page, 6);
        await page.waitForTimeout(200);
        const movedPng = await capturePngSafe(page, { savePath: shot(`${prefix}_undo_moved`) });
        const moved = motionInkBox(movedPng, WORKSPACE_RECT);
        state.moved = moved;
        state.positions.moved = await readPos();

        // scratch-blocks `Blockly.onKeyDown_` (core/blockly.js:212-251) maps Ctrl/Meta+Z to
        // `Blockly.mainWorkspace.undo()` and Ctrl/Meta+Shift+Z (or Ctrl+Y) to redo; RustWarp
        // mirrors it in `crates/rw-blocks/src/input.rs::shortcuts`.
        await page.keyboard.press(`${modKey}+Z`);
        state.flags.undone = await waitFor(() => {
            const block = window.__vregVm?.editingTarget?.blocks?.getBlock('vreg_undo_move');
            return Boolean(block) && Math.abs(block.x - 40) <= 1 && Math.abs(block.y - 40) <= 1;
        });
        await waitForFrames(page, 6);
        await page.waitForTimeout(200);
        const undonePng = await capturePngSafe(page, { savePath: shot(`${prefix}_undo_undone`) });
        const undone = motionInkBox(undonePng, WORKSPACE_RECT);
        state.undone = undone;
        state.positions.undone = await readPos();

        const movedPos = state.positions.moved;
        await page.keyboard.press(`${modKey}+Shift+Z`);
        state.flags.redone = await waitFor(
            expected => {
                const block = window.__vregVm?.editingTarget?.blocks?.getBlock('vreg_undo_move');
                return (
                    Boolean(block) &&
                    Math.abs(block.x - expected.x) <= 1 &&
                    Math.abs(block.y - expected.y) <= 1
                );
            },
            movedPos
        );
        await waitForFrames(page, 6);
        await page.waitForTimeout(200);
        const redonePng = await capturePngSafe(page, { savePath: shot(`${prefix}_undo_redone`) });
        const redone = motionInkBox(redonePng, WORKSPACE_RECT);
        state.redone = redone;
        state.positions.redone = await readPos();

        // Painted proof: the undo frame is the same image as the pre-drag frame, and the redo
        // frame differs from it (the block really went back and forth on screen).
        if (initial && undone) {
            state.pixels = {
                undoneVsInitial: diffRegion(initialPng, undonePng, unionRect(initial, initial, 4), 16).changed,
                undoneVsRedone: diffRegion(undonePng, redonePng, unionRect(undone, redone, 8), 16).changed,
            };
        }
        state.pageErrors = diag.pageErrors;
        return state;
    } finally {
        await context.close();
    }
}

async function checkUndoRedoBlockEdit(browser, rwUrl, refUrl) {
    const id = 'vreg_12_undo_redo_block_edit';
    const title = 'Dragging a block, Ctrl+Z puts it back and Ctrl+Shift+Z moves it again, like Reference TurboWarp';
    const failures = [];
    const rw = await undoGestureScenario(browser, rwUrl, false, 'rw');
    const ref = await undoGestureScenario(browser, refUrl, true, 'ref');

    // Both editors must walk the same four states.
    for (const [name, side] of [['rustwarp', rw], ['reference', ref]]) {
        if (!side.flags.moved) failures.push(`${name}: the dragged block did not move in the VM`);
        if (!side.flags.undone) failures.push(`${name}: Ctrl+Z did not restore the pre-drag position`);
        if (!side.flags.redone) failures.push(`${name}: Ctrl+Shift+Z did not re-apply the drag`);
        if (!side.moved) failures.push(`${name}: no moved block ink after the drag`);
        if (!side.undone) failures.push(`${name}: no block ink after undo (the block was lost)`);
        if (side.undone && !boxNear(side.undone, side.initial, 2)) {
            failures.push(`${name}: undo left the block at ${side.undone.x},${side.undone.y} instead of ${side.initial.x},${side.initial.y}`);
        }
        if (side.moved && side.redone && !boxNear(side.redone, side.moved, 2)) {
            failures.push(`${name}: redo left the block at ${side.redone.x},${side.redone.y} instead of ${side.moved.x},${side.moved.y}`);
        }
        if (side.pixels && !(side.pixels.undoneVsRedone > 300)) {
            failures.push(`${name}: redo changed only ${side.pixels.undoneVsRedone}px of the workspace`);
        }
        if (side.pixels && !(side.pixels.undoneVsInitial <= 150)) {
            failures.push(`${name}: the undo frame differs from the pre-drag frame by ${side.pixels.undoneVsInitial}px`);
        }
        failures.push(...side.pageErrors.map(e => `${name} pageError: ${e}`));
    }

    if (!boxNear(rw.initial, ref.initial, 3)) {
        failures.push(`start position rw=${JSON.stringify(rw.initial && { x: rw.initial.x, y: rw.initial.y })} vs ref=${JSON.stringify(ref.initial && { x: ref.initial.x, y: ref.initial.y })}`);
    }
    if (!boxNear(rw.moved, ref.moved, 8)) {
        failures.push(`dropped position rw=${JSON.stringify(rw.moved && { x: rw.moved.x, y: rw.moved.y })} vs ref=${JSON.stringify(ref.moved && { x: ref.moved.x, y: ref.moved.y })}`);
    }
    if (!boxNear(rw.undone, ref.undone, 3)) {
        failures.push(`undone position rw=${JSON.stringify(rw.undone && { x: rw.undone.x, y: rw.undone.y })} vs ref=${JSON.stringify(ref.undone && { x: ref.undone.x, y: ref.undone.y })}`);
    }
    if (!boxNear(rw.redone, ref.redone, 8)) {
        failures.push(`redone position rw=${JSON.stringify(rw.redone && { x: rw.redone.x, y: rw.redone.y })} vs ref=${JSON.stringify(ref.redone && { x: ref.redone.x, y: ref.redone.y })}`);
    }

    return checkResult(id, title, failures.length === 0, { rustwarp: rw, reference: ref }, failures.join('; '));
}

// ---------------------------------------------------------------------------
// CHECK 13: renaming a sprite through the sprite-info name field
// ---------------------------------------------------------------------------

// `components/forms/input.css:4-17` — an input is a 1px `$ui-black-transparent` border around
// `$input-background` (`#ffffff` in the light theme) with a `2rem` pill radius. The sprite name
// field is `.sprite-input` (`components/sprite-info/sprite-info.css:75-77` `width: 8rem`), i.e.
// 128 CSS px of fill plus the two border columns. It is the only 8rem input in the sprite-info
// panel, so it is located from the rendered pixels instead of hard-coding its position.
const NAME_INPUT_WIDTH = 8 * 16; // 8rem
const NAME_INPUT_HEIGHT = 32; // `components/forms/input.css` height: 2rem
// `sprite_info` / `sprite_list` region bounds (tools/verify/region_diff.mjs:45-55).
const SPRITE_INFO_RECT = { x: 782, y: 464, w: 426, h: 96 };
const FIRST_SPRITE_TILE_RECT = {
    x: SPRITE_LIST_RECT.x,
    y: SPRITE_LIST_RECT.y,
    w: 110,
    h: SPRITE_LIST_RECT.h,
};
// The sprite tile label is `0.625rem` white on the accent footer
// (`sprite-selector-item.css:64-72,90-93`); only the first line is the name, the `0.5rem`
// `.sprite-details` row below it (sprite-selector-item.jsx) must not contribute ink.
const TILE_NAME_ROW_HEIGHT = 16;

function isAccentPixel(r, g, b) {
    return (
        Math.abs(r - ACCENT_RED[0]) <= 30 &&
        Math.abs(g - ACCENT_RED[1]) <= 30 &&
        Math.abs(b - ACCENT_RED[2]) <= 30
    );
}

// Accent footer of the selected tile. `helpers.selectedTileFooterRect` needs 50% of a row to be
// accent, which stops early at the name row as soon as the label covers most of the footer (a long
// or ellipsized name). A quarter is enough: the thumbnail rows above the footer only carry the
// tile's 2px accent side borders (~5% of the width).
function selectedTileAccentFooter(png, tile) {
    const x0 = Math.max(0, Math.floor(tile.x));
    const x1 = Math.min(png.width, Math.floor(tile.x + tile.w));
    const width = x1 - x0;
    if (width < 10) return null;
    const bottom = Math.min(png.height - 1, Math.floor(tile.y + tile.h) - 1);
    let top = null;
    for (let y = bottom; y >= Math.max(0, Math.floor(tile.y)); y--) {
        let accent = 0;
        for (let x = x0; x < x1; x++) {
            const idx = (y * png.width + x) * 4;
            if (isAccentPixel(png.data[idx], png.data[idx + 1], png.data[idx + 2])) accent++;
        }
        if (accent < width * 0.25) break;
        top = y;
    }
    return top === null ? null : { x: x0, y: top, w: width, h: bottom - top + 1 };
}

// Width of the `Sprite1` / `Sprite Bot` ink painted on the selected sprite tile's footer.
function spriteTileNameInk(png) {
    const accent = scanRegion(png, FIRST_SPRITE_TILE_RECT, isAccentPixel);
    if (!accent.bbox) return null;
    const footer = selectedTileAccentFooter(png, accent.bbox);
    if (!footer) return null;
    // The selected tile paints a red delete badge overhanging its top-right corner, so the accent
    // bbox (and with it the tile width) is wider than the footer. Take the footer's own columns
    // from its two top rows, which sit above the glyphs: the badge overhang, the 4px
    // `$looks-transparent` ring and the `$ui-secondary` list background are then outside the
    // measurement window and cannot be mistaken for the white label ink.
    const body = scanRegion(png, { x: footer.x, y: footer.y, w: footer.w, h: 2 }, isAccentPixel).bbox;
    if (!body) return null;
    const labelRect = {
        x: body.x + 2,
        y: footer.y,
        w: Math.max(10, body.w - 4),
        h: Math.min(TILE_NAME_ROW_HEIGHT, footer.h),
    };
    const ink = scanRegion(png, labelRect, SELECTED_TILE_LABEL_LIGHT);
    return { footer, labelRect, ink: ink.bbox, inkPx: ink.matches };
}

function isInputBorderPixel(r, g, b) {
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    return max - min <= 18 && min >= 160 && max <= 248;
}

// Find the 8rem sprite-name input in the sprite-info panel from the rendered pixels: the two
// vertical border columns of the pill are 128±8px apart and share a few rows around its vertical
// centre (the 2rem radius makes the side borders vertical only there). The primary row is the
// first row of the panel, so the topmost such pair is the name field.
function findSpriteNameInput(png) {
    const runs = [];
    const xEnd = SPRITE_INFO_RECT.x + SPRITE_INFO_RECT.w;
    const yEnd = SPRITE_INFO_RECT.y + SPRITE_INFO_RECT.h;
    for (let x = SPRITE_INFO_RECT.x; x < xEnd; x++) {
        let start = null;
        for (let y = SPRITE_INFO_RECT.y; y <= yEnd; y++) {
            const idx = (y * png.width + x) * 4;
            const border = y < yEnd && isInputBorderPixel(png.data[idx], png.data[idx + 1], png.data[idx + 2]);
            if (border) {
                if (start === null) start = y;
            } else if (start !== null) {
                if (y - start >= 4) runs.push({ x, y0: start, y1: y - 1 });
                start = null;
            }
        }
    }
    let best = null;
    for (const left of runs) {
        for (const right of runs) {
            const width = right.x - left.x;
            if (width < NAME_INPUT_WIDTH - 8 || width > NAME_INPUT_WIDTH + 8) continue;
            const overlap = Math.min(left.y1, right.y1) - Math.max(left.y0, right.y0);
            if (overlap < 3) continue;
            const y = Math.round((Math.max(left.y0, right.y0) + Math.min(left.y1, right.y1)) / 2);
            if (!best || y < best.y || (y === best.y && Math.abs(width - NAME_INPUT_WIDTH) < Math.abs(best.width - NAME_INPUT_WIDTH))) {
                best = { left: left.x, right: right.x, y, width };
            }
        }
    }
    if (!best) return null;
    return {
        x: best.left,
        y: best.y - NAME_INPUT_HEIGHT / 2,
        w: best.right - best.left + 1,
        h: NAME_INPUT_HEIGHT,
        click: { x: best.left + 12, y: best.y },
    };
}

const RENAMED_SPRITE = 'Sprite Bot';

async function spriteRenameScenario(browser, url, isRef) {
    const prefix = isRef ? 'ref' : 'rw';
    const { context, page, diag } = await openHost(browser, url, { isRef });
    const state = { pageErrors: diag.pageErrors };
    try {
        const readName = () =>
            page.evaluate(isRef => {
                const vm = isRef ? window.__vregGetVm() : window.vm;
                return vm?.editingTarget?.getName?.() ?? null;
            }, isRef);
        state.nameBefore = await readName();

        const beforePng = await capturePngSafe(page, { savePath: shot(`${prefix}_rename_before`) });
        state.tileBefore = spriteTileNameInk(beforePng);

        let input;
        if (isRef) {
            // The reference is DOM: take the field's real rect and value.
            const dom = await page.evaluate(() => {
                const el = document.querySelector('[class*="sprite-info_sprite-input"]');
                if (!el) return null;
                const r = el.getBoundingClientRect();
                return { x: r.x, y: r.y, w: r.width, h: r.height, value: el.value };
            });
            if (!dom) {
                return { ...state, missingInput: true };
            }
            input = { ...dom, click: { x: dom.x + 12, y: dom.y + dom.h / 2 } };
            state.inputBefore = dom.value;
        } else {
            input = findSpriteNameInput(beforePng);
            if (!input) {
                return { ...state, missingInput: true };
            }
        }
        state.input = { x: Math.round(input.x), y: Math.round(input.y), w: Math.round(input.w), h: Math.round(input.h) };

        await page.mouse.click(input.click.x, input.click.y);
        await waitForFrames(page, 4);
        await page.keyboard.press(`${modKey}+a`);
        await page.keyboard.type(RENAMED_SPRITE);
        await waitForFrames(page, 3);
        await page.keyboard.press('Enter');

        try {
            await page.waitForFunction(
                ({ isRef, expected }) => {
                    const vm = isRef ? window.__vregGetVm() : window.vm;
                    return vm?.editingTarget?.getName?.() === expected;
                },
                { isRef, expected: RENAMED_SPRITE },
                { timeout: 8000 }
            );
            state.committed = true;
        } catch {
            state.committed = false;
        }
        await waitForFrames(page, 8);
        await page.waitForTimeout(250);

        state.nameAfter = await readName();
        const afterPng = await capturePngSafe(page, { savePath: shot(`${prefix}_rename_after`) });
        state.tileAfter = spriteTileNameInk(afterPng);

        const inputRect = {
            x: Math.max(0, input.x - 3),
            y: Math.max(0, input.y - 3),
            w: input.w + 6,
            h: input.h + 6,
        };
        state.inputDiffPx = diffRegion(beforePng, afterPng, inputRect, 18).changed;
        state.spriteListDiffPx = diffRegion(beforePng, afterPng, SPRITE_LIST_RECT, 18).changed;

        if (isRef) {
            state.inputAfter = await page.evaluate(
                () => document.querySelector('[class*="sprite-info_sprite-input"]')?.value ?? null
            );
            state.tileText = await page.evaluate(() =>
                [...document.querySelectorAll('[class*="sprite-selector-item_sprite-name"]')].map(
                    el => el.textContent
                )
            );
        } else {
            // A brand-new string has to be rasterized, so Canvas2D telemetry records it the first
            // time the sprite list / name field paints it (static runs stay cached in the atlas).
            state.paintedNew = await hasPaintedText(page, RENAMED_SPRITE);
        }
        return state;
    } finally {
        await context.close();
    }
}

async function checkSpriteRenamePropagates(browser, rwUrl, refUrl) {
    const id = 'vreg_13_sprite_rename_propagates';
    const title =
        'Renaming a sprite in the name field repaints the name field and the sprite pane tile in both editors';
    const failures = [];
    const rw = await spriteRenameScenario(browser, rwUrl, false);
    const ref = await spriteRenameScenario(browser, refUrl, true);

    for (const [name, side] of [
        ['rustwarp', rw],
        ['reference', ref],
    ]) {
        if (side.missingInput) {
            failures.push(`${name}: could not locate the sprite-info name input`);
        }
        if (!side.committed) failures.push(`${name}: Enter did not commit the new sprite name to the VM`);
        if (side.nameBefore !== 'Sprite1') failures.push(`${name}: editing target started as ${JSON.stringify(side.nameBefore)}, expected Sprite1`);
        if (side.nameAfter !== RENAMED_SPRITE) failures.push(`${name}: VM sprite name is ${JSON.stringify(side.nameAfter)} after the rename`);
        if (!side.tileBefore?.ink) failures.push(`${name}: no sprite tile label ink before the rename`);
        if (!side.tileAfter?.ink) failures.push(`${name}: no sprite tile label ink after the rename`);
        if (side.tileBefore?.ink && side.tileAfter?.ink && !(side.tileAfter.ink.w > side.tileBefore.ink.w + 8)) {
            failures.push(
                `${name}: the tile label did not widen for ${JSON.stringify(RENAMED_SPRITE)} (${side.tileBefore.ink.w}px -> ${side.tileAfter.ink.w}px)`
            );
        }
        if (!(side.inputDiffPx >= 10)) failures.push(`${name}: the name field pixels did not repaint (${side.inputDiffPx}px)`);
        if (!(side.spriteListDiffPx >= 40)) failures.push(`${name}: the sprite pane did not repaint (${side.spriteListDiffPx}px)`);
        if (side.pageErrors.length) failures.push(...side.pageErrors.map(e => `${name} pageError: ${e}`));
    }

    if (ref.inputBefore !== 'Sprite1') failures.push(`reference: name field showed ${JSON.stringify(ref.inputBefore)}, expected Sprite1`);
    if (ref.inputAfter !== RENAMED_SPRITE) failures.push(`reference: name field shows ${JSON.stringify(ref.inputAfter)} after the rename`);
    if (ref.tileText && !ref.tileText.includes(RENAMED_SPRITE)) {
        failures.push(`reference: sprite pane labels are ${JSON.stringify(ref.tileText)}`);
    }
    if (ref.tileText && ref.tileText.includes('Sprite1')) {
        failures.push('reference: the sprite pane still lists Sprite1');
    }
    if (!rw.paintedNew && !rw.missingInput) failures.push('rustwarp: the new name was never rasterized/painted');

    // Cross-build: the same string must measure the same on the accent footer. `Sprite Bot` is
    // longer than `Sprite1` but still fits the tile (an ellipsized label measures differently in
    // the two builds), so the ~same ink width is what makes the pixel match meaningful: a stale
    // tile label would keep the old box and a different string would not measure the same.
    for (const [when, before, after] of [
        ['before', rw.tileBefore?.ink, ref.tileBefore?.ink],
        ['after', rw.tileAfter?.ink, ref.tileAfter?.ink],
    ]) {
        if (before && after && Math.abs(before.w - after.w) > 6) {
            failures.push(`tile label ink width ${when} differs: rustwarp ${before.w}px vs reference ${after.w}px`);
        }
        if (before && after && Math.abs(before.h - after.h) > 4) {
            failures.push(`tile label ink height ${when} differs: rustwarp ${before.h}px vs reference ${after.h}px`);
        }
    }

    return checkResult(id, title, failures.length === 0, { rustwarp: rw, reference: ref }, failures.join('; ') || null);
}

// ---------------------------------------------------------------------------
// CHECK 15: dragging a script from the workspace onto another sprite's tile
// ---------------------------------------------------------------------------

// `$drop-highlight` with the default red accent (`reference/scratch-gui/src/lib/themes/accent/red.js:16`
// `#FF8C8C`) is the tile background `.raised` paints while blocks are dragged
// (`components/sprite-selector/sprite-selector.css:88-95`; the same token in
// `crates/rw-theme/src/theme.rs:553`).
const DROP_HIGHLIGHT = [255, 140, 140];
// `$ui-secondary` (`lib/themes/gui/light.js:5` `#E9F1FC`) is the pane behind the tiles
// (`sprite-selector.css:10`). Both seed values are the theme's own, not measured.
const SPRITE_PANE_BG = [233, 241, 252];
// `sensing_of`'s primary colour `#5CB1D6` (`reference/scratch-blocks/core/colours.js:37`) is the
// injected reporter's own ink; nothing else in the workspace is that teal.
const SENSING_BLUE = [0x5c, 0xb1, 0xd6];
// The second sprite's name. It is never painted anywhere before the rename, so the `of [sprite]`
// menu has to rasterise it for the first time when it opens.
const SECOND_SPRITE_NAME = 'Robot 2';

function isSpritePanePixel(r, g, b) {
    return (
        Math.abs(r - SPRITE_PANE_BG[0]) <= 6 &&
        Math.abs(g - SPRITE_PANE_BG[1]) <= 6 &&
        Math.abs(b - SPRITE_PANE_BG[2]) <= 6
    );
}

function countDropHighlight(png, rect) {
    return scanRegion(
        png,
        rect,
        (r, g, b) =>
            Math.abs(r - DROP_HIGHLIGHT[0]) <= 12 &&
            Math.abs(g - DROP_HIGHLIGHT[1]) <= 24 &&
            Math.abs(b - DROP_HIGHLIGHT[2]) <= 24
    ).matches;
}

function padRect(rect, pad) {
    return { x: rect.x - pad, y: rect.y - pad, w: rect.w + 2 * pad, h: rect.h + 2 * pad };
}

// Both sprite tiles in the `sprite_list` region, located from the rendered pixels:
//
//   1. The editing target's tile is the pane's only `$looks-secondary` (`#FF4C4C`) card: the
//      selected tile is filled `$ui-white` with an accent border and an accent `.sprite-info`
//      footer (`components/sprite-selector-item/sprite-selector-item.css:24-29,63-72`). The
//      bottom-most run of rows whose accent span is wide (the footer / the 2px border rows) is
//      the card's bottom; every row above it is mostly card (white fill, thumbnail, glyphs) until
//      the pane background starts, which gives the card's top. The delete badge overhangs the
//      tile's top-right corner by 10px (`sprite-selector-item.css:96-99`, `top: -.625rem`), but it
//      covers far less than half a row, so it cannot lift the detected top.
//   2. The second tile is the next full-height card column to the right, found by scanning past
//      the 4px `$looks-transparent` selection ring (`sprite-selector-item.css:25-29`) and the 8px
//      `$space` gap between wrappers (`sprite-selector.css:33` `margin: calc($space / 2)`,
//      `css/units.css:4` `$space: 0.5rem`). It shares the first tile's row and size.
function locateSpriteTiles(png) {
    const region = SPRITE_LIST_RECT;
    const x0 = Math.max(0, region.x);
    const x1 = Math.min(png.width, region.x + region.w);
    const y0 = Math.max(0, region.y);
    const y1 = Math.min(png.height, region.y + region.h);
    const accentRow = y => {
        let count = 0;
        let minX = Infinity;
        let maxX = -1;
        for (let x = x0; x < x1; x++) {
            const idx = (y * png.width + x) * 4;
            if (isAccentPixel(png.data[idx], png.data[idx + 1], png.data[idx + 2])) {
                count++;
                if (x < minX) minX = x;
                if (x > maxX) maxX = x;
            }
        }
        const width = maxX - minX + 1;
        if (count === 0 || width < 50 || count < width * 0.5) return null;
        return { minX, maxX };
    };
    let bottom = null;
    for (let y = y1 - 1; y >= y0; y--) {
        if (accentRow(y)) {
            bottom = y;
            break;
        }
    }
    if (bottom === null) return null;
    let top = bottom;
    let minX = Infinity;
    let maxX = -1;
    for (let y = bottom; y >= y0; y--) {
        const row = accentRow(y);
        if (!row) break;
        top = y;
        minX = Math.min(minX, row.minX);
        maxX = Math.max(maxX, row.maxX);
    }
    if (maxX - minX + 1 < 50) return null;
    const cardWidth = maxX - minX + 1;
    const rowCardRatio = y => {
        let n = 0;
        let total = 0;
        for (let x = minX; x <= maxX; x++) {
            const idx = (y * png.width + x) * 4;
            total++;
            if (!isSpritePanePixel(png.data[idx], png.data[idx + 1], png.data[idx + 2])) n++;
        }
        return total ? n / total : 0;
    };
    let cardTop = top;
    while (cardTop - 1 >= y0 && rowCardRatio(cardTop - 1) >= 0.5) cardTop--;
    const first = { x: minX, y: cardTop, w: cardWidth, h: bottom - cardTop + 1 };
    const columnRatio = x => {
        let n = 0;
        let total = 0;
        for (let y = first.y; y < first.y + first.h; y++) {
            const idx = (y * png.width + x) * 4;
            total++;
            if (!isSpritePanePixel(png.data[idx], png.data[idx + 1], png.data[idx + 2])) n++;
        }
        return total ? n / total : 0;
    };
    let second = null;
    for (let x = minX + cardWidth + 7; x + 8 < x1; x++) {
        if (columnRatio(x) >= 0.6) {
            second = { x, y: first.y, w: cardWidth, h: first.h };
            break;
        }
    }
    if (!second) return null;
    return { first, second };
}

function sensingInkBox(png) {
    const near = (value, expected) => Math.abs(value - expected) <= 12;
    const scan = scanRegion(
        png,
        WORKSPACE_RECT,
        (r, g, b) => near(r, SENSING_BLUE[0]) && near(g, SENSING_BLUE[1]) && near(b, SENSING_BLUE[2])
    );
    if (!scan.bbox || scan.matches < 150) return null;
    return { ...scan.bbox, matches: scan.matches };
}

// One editor's side of check 15: add a second sprite, drag the first sprite's script block onto
// that sprite's tile in the sprite pane, then rename the second sprite and open the first
// sprite's `of [sprite]` menu.
async function scriptDragScenario(browser, url, isRef) {
    const prefix = isRef ? 'ref' : 'rw';
    const { context, page, diag } = await openHost(browser, url, { isRef });
    const state = { isRef, flags: {}, pageErrors: diag.pageErrors };
    try {
        const setReferenceView = async () => {
            if (!isRef) return;
            // Same canonical view as check 12 (and verify_drag_parity.mjs): the reference restores
            // per-target zoom/scroll from Redux, so pin the default scale and zero pan
            // (`scratch-gui/src/lib/layout-constants.js:39` BLOCKS_DEFAULT_SCALE 0.675).
            await page.evaluate(scale => {
                const ws = window.ScratchBlocks?.getMainWorkspace?.();
                if (!ws) return;
                ws.setScale(scale);
                const metrics = ws.getMetrics();
                ws.scrollbar?.set(-metrics.contentLeft, -metrics.contentTop);
                ws.scrollX = 0;
                ws.scrollY = 0;
                ws.translate(metrics.absoluteLeft, metrics.absoluteTop);
                ws.grid_?.moveTo(metrics.absoluteLeft, metrics.absoluteTop);
            }, BLOCKS_SCALE);
        };

        // 1. A second sprite, with the same VM call the sprite pane's Duplicate action ends with
        //    (`scratch-vm src/virtual-machine.js:1444 duplicateSprite`); the clone is appended to
        //    `runtime.targets`, which is the sprite pane's tile order
        //    (`src/engine/runtime.js:addTarget`).
        state.setup = await page.evaluate(async isRef => {
            const vm = isRef ? window.__vregGetVm() : window.vm;
            const first = vm.runtime.targets.find(t => !t.isStage);
            if (!first) return null;
            const before = new Set(vm.runtime.targets.map(t => t.id));
            await vm.duplicateSprite(first.id);
            const second = vm.runtime.targets.find(t => !before.has(t.id));
            if (!second) return null;
            vm.setEditingTarget(first.id);
            vm.emitTargetsUpdate();
            window.__vregVm = vm;
            window.__vregFirst = first.id;
            window.__vregSecond = second.id;
            return { first: first.id, second: second.id, secondName: second.getName() };
        }, isRef);
        if (!state.setup) throw new Error(`${prefix}: could not add a second sprite through duplicateSprite`);

        // 2. One top-level `move (10) steps` script in the first (editing) sprite.
        await injectBlocks(page, isRef, [
            {
                id: 'vreg15_move',
                opcode: 'motion_movesteps',
                inputs: { STEPS: { name: 'STEPS', block: 'vreg15_num', shadow: 'vreg15_num' } },
                fields: {},
                next: null,
                topLevel: true,
                shadow: false,
                x: 40,
                y: 40,
            },
            {
                id: 'vreg15_num',
                opcode: 'math_number',
                parent: 'vreg15_move',
                inputs: {},
                fields: { NUM: { name: 'NUM', value: '10' } },
                next: null,
                topLevel: false,
                shadow: true,
            },
        ]);
        await setReferenceView();
        // Costume thumbnails arrive asynchronously from the VM/storage.
        await page.waitForTimeout(1200);
        await waitForFrames(page, 6);

        const idlePng = await capturePngSafe(page, { savePath: shot(`${prefix}_drag_idle`) });
        const tiles = locateSpriteTiles(idlePng);
        if (!tiles) return { ...state, missingTile: true };
        state.tiles = tiles;
        const ink = motionInkBox(idlePng, WORKSPACE_RECT);
        if (!ink) return { ...state, missingBlock: true };
        state.script = { x: ink.x, y: ink.y, w: ink.w, h: ink.h };

        const target = tiles.second;
        const panePoint = {
            x: Math.min(SPRITE_LIST_RECT.x + SPRITE_LIST_RECT.w - 6, target.x + target.w + 26),
            y: Math.round(target.y + target.h / 2),
        };
        const dropPoint = {
            x: Math.round(target.x + target.w / 2),
            y: Math.round(target.y + target.h / 2),
        };
        state.idleHighlightPx = countDropHighlight(idlePng, target);

        // 3. Drag the script out of the workspace. scratch-blocks marks a block drag "outside"
        //    once the pointer leaves the blocks area (`core/block_dragger.js:186-218`), which is
        //    what raises every non-editing tile (`sprite-list.jsx:68-77`); RustWarp mirrors it in
        //    `crates/rw-gui/src/target_pane/sprite_list.rs:283-295`.
        let current = { x: ink.grab.x, y: ink.grab.y };
        const glide = async (to, steps) => {
            for (let step = 1; step <= steps; step++) {
                const t = step / steps;
                await page.mouse.move(
                    Math.round(current.x + (to.x - current.x) * t),
                    Math.round(current.y + (to.y - current.y) * t)
                );
            }
            current = { ...to };
        };
        await page.mouse.move(current.x, current.y);
        await page.mouse.down();
        await glide(panePoint, 10);
        // `.raised { transition: all 0.25s ease }` (`sprite-selector.css:88-91`): let the
        // `$drop-highlight` fill settle before measuring it.
        await page.waitForTimeout(400);
        await waitForFrames(page, 4);
        const raisedPng = await capturePngSafe(page, { savePath: shot(`${prefix}_drag_raised`) });
        state.raisedHighlightPx = countDropHighlight(raisedPng, target);
        state.raisedTileDiffPx = diffRegion(idlePng, raisedPng, padRect(target, 12), 18).changed;

        await glide(dropPoint, 6);
        await page.waitForTimeout(300);
        await waitForFrames(page, 4);
        const hoverPng = await capturePngSafe(page, { savePath: shot(`${prefix}_drag_over_tile`) });
        state.hoverTileDiffPx = diffRegion(idlePng, hoverPng, padRect(target, 16), 18).changed;
        await page.mouse.up();

        // 4. TurboWarp shares the dragged script with the hovered tile on drag end
        //    (`containers/target-pane.jsx:163-171` -> `vm.shareBlocksToTarget`,
        //    `src/virtual-machine.js:1618-1645`); RustWarp does the same from its block drag
        //    (`crates/rw-blocks/src/input.rs:888-906`). The source script is put back by the
        //    editor (scratch-blocks `core/block_dragger.js:265-270` `ws.undo()`).
        try {
            await page.waitForFunction(
                () => {
                    const vm = window.__vregVm;
                    const target = vm?.runtime?.getTargetById(window.__vregSecond);
                    const blocks = target?.blocks?._blocks ?? {};
                    return Object.values(blocks).some(block => block.opcode === 'motion_movesteps' && !block.shadow);
                },
                null,
                { timeout: 8000 }
            );
            state.flags.copied = true;
        } catch {
            state.flags.copied = false;
        }
        await waitForFrames(page, 6);
        await page.waitForTimeout(350);
        state.vm = await page.evaluate(() => {
            const vm = window.__vregVm;
            const read = target => {
                const blocks = target.blocks?._blocks ?? {};
                const ids = Object.keys(blocks);
                return {
                    id: target.id,
                    name: target.getName(),
                    blockCount: ids.length,
                    opcodes: ids.map(id => blocks[id].opcode).sort(),
                    moves: ids
                        .map(id => blocks[id])
                        .filter(block => block.opcode === 'motion_movesteps')
                        .map(block => {
                            const shadowId = block.inputs?.STEPS?.block ?? null;
                            return {
                                id: block.id,
                                topLevel: Boolean(block.topLevel),
                                num: shadowId ? (blocks[shadowId]?.fields?.NUM?.value ?? null) : null,
                            };
                        }),
                };
            };
            return {
                sprites: vm.runtime.targets.filter(t => !t.isStage).map(read),
                first: window.__vregFirst,
                second: window.__vregSecond,
            };
        });

        // 5. The remaining gap from check 13: rename the second sprite and require the
        //    `of [sprite]` menu of the first sprite to list the new name. The reporter is injected
        //    before the rename so the menu is built from the live target list, not from the block's
        //    creation time (scratch-gui `lib/blocks.js:119-133,211-216` spriteMenu; RustWarp
        //    `crates/rw-blocks/src/toolbox.rs:1056-1067`).
        await injectBlocks(page, isRef, [
            {
                id: 'vreg15_of',
                opcode: 'sensing_of',
                inputs: { OBJECT: { name: 'OBJECT', block: 'vreg15_of_obj', shadow: 'vreg15_of_obj' } },
                fields: { PROPERTY: { name: 'PROPERTY', value: 'backdrop #' } },
                next: null,
                topLevel: true,
                shadow: false,
                x: 40,
                y: 220,
            },
            {
                id: 'vreg15_of_obj',
                opcode: 'sensing_of_object_menu',
                parent: 'vreg15_of',
                inputs: {},
                // The stage, so the selection is observable: `renameSprite` rewrites every
                // `sensing_of_object_menu` field that still holds the sprite's old name
                // (`scratch-vm src/engine/blocks.js:1045-1066`), which would hide a stale menu.
                fields: { OBJECT: { name: 'OBJECT', value: '_stage_' } },
                next: null,
                topLevel: false,
                shadow: true,
            },
        ]);
        await page.evaluate(name => {
            window.__vregVm.renameSprite(window.__vregSecond, name);
            window.__vregVm.emitTargetsUpdate();
        }, SECOND_SPRITE_NAME);
        await waitForFrames(page, 8);
        await page.waitForTimeout(350);

        const ofPng = await capturePngSafe(page, { savePath: shot(`${prefix}_of_block`) });
        const box = sensingInkBox(ofPng);
        if (!box) return { ...state, missingSensing: true };
        state.sensingBlock = { x: box.x, y: box.y, w: box.w, h: box.h };
        // The menu opens under the pill; only the region below the reporter can change when it
        // does (`scratch-blocks/core/dropdowndiv.js:249`, RustWarp's field popup).
        const menuX = Math.max(0, WORKSPACE_RECT.x - 40);
        const menuY = box.y + box.h + 1;
        const menuRegion = {
            x: menuX,
            y: menuY,
            w: Math.min(VIEWPORT.width - menuX, 540),
            h: Math.max(40, Math.min(400, VIEWPORT.height - 8 - menuY)),
        };

        // The OBJECT pill is the reporter's right-most dropdown: `[x position] of [Sprite2]`. Probe
        // from the rendered ink's right edge instead of using a fixed coordinate.
        const offsets = [30, 22, 38, 14, 46, 54, 62];
        let opened = null;
        for (const dx of offsets) {
            const point = { x: Math.round(box.x + box.w - dx), y: Math.round(box.y + box.h / 2) };
            if (isRef) {
                await page.mouse.click(point.x, point.y);
                await waitForFrames(page, 4);
                await page.waitForTimeout(150);
                const menu = await page.evaluate(() => {
                    const div = document.querySelector('.blocklyDropDownDiv');
                    if (!div || getComputedStyle(div).display === 'none') return null;
                    const items = [...div.querySelectorAll('.goog-menuitem-content')].map(el => el.textContent.trim());
                    const rows = [...div.querySelectorAll('.goog-menuitem')].map(el => {
                        const rect = el.getBoundingClientRect();
                        return { x: rect.x, y: rect.y, w: rect.width, h: rect.height };
                    });
                    const rect = div.getBoundingClientRect();
                    return { items, rows, rect: { x: rect.x, y: rect.y, w: rect.width, h: rect.height } };
                });
                if (menu && menu.items.length > 0) {
                    opened = { point, menu };
                    break;
                }
            } else {
                await clearTextTelemetry(page);
                await page.mouse.click(point.x, point.y);
                await waitForFrames(page, 6);
                await page.waitForTimeout(250);
                const afterPng = await capturePngSafe(page, { savePath: shot(`${prefix}_of_menu_${dx}`) });
                const diff = diffRegion(ofPng, afterPng, menuRegion, 18);
                if (diff.changed >= 150 && diff.bbox && diff.bbox.h >= 20) {
                    const telemetry = await getTextTelemetry(page);
                    opened = {
                        point,
                        box: diff.bbox,
                        changed: diff.changed,
                        texts: [...new Set(telemetry.fillTexts.map(entry => entry.text))],
                    };
                    break;
                }
            }
        }
        state.menuProbe = opened ? opened.point : null;
        if (!opened) return { ...state, menu: { opened: false, probes: offsets.length } };

        // Menu rows come from `[['Stage', '_stage_'], ...spriteMenu()]` (scratch-gui
        // `lib/blocks.js:119-133,211-216`), so the renamed sprite is the second row in both builds.
        // Clicking it selects the value the row paints: the label and the value are the same string.
        if (isRef) {
            const row = opened.menu.rows[1] ?? opened.menu.rect;
            await page.mouse.click(Math.round(row.x + Math.min(40, row.w / 2)), Math.round(row.y + row.h / 2));
        } else {
            await page.mouse.click(
                Math.round(opened.box.x + 14),
                Math.round(opened.box.y + opened.box.h * 0.72)
            );
        }
        await waitForFrames(page, 6);
        await page.waitForTimeout(250);
        state.menu = {
            opened: true,
            items: opened.menu?.items ?? null,
            rowCount: opened.menu ? opened.menu.items.length : null,
            box: opened.box ? { x: opened.box.x, y: opened.box.y, w: opened.box.w, h: opened.box.h } : null,
            menuDiffPx: opened.changed ?? null,
            paintedTexts: opened.texts ?? null,
        };
        state.menuFieldValue = await page.evaluate(() => {
            const blocks = window.__vregVm?.editingTarget?.blocks?._blocks ?? {};
            return blocks.vreg15_of_obj?.fields?.OBJECT?.value ?? null;
        });
        state.pageErrors = diag.pageErrors;
        return state;
    } finally {
        await context.close();
    }
}

async function checkScriptDragToSprite(browser, rwUrl, refUrl) {
    const id = 'vreg_15_drag_script_to_sprite';
    const title =
        'Dragging a script onto another sprite\'s tile copies it there (and the of [sprite] menu lists a renamed sprite)';
    const failures = [];
    const rw = await scriptDragScenario(browser, rwUrl, false);
    const ref = await scriptDragScenario(browser, refUrl, true);

    for (const [name, side] of [
        ['rustwarp', rw],
        ['reference', ref],
    ]) {
        if (side.missingTile) {
            failures.push(`${name}: could not locate both sprite tiles in the sprite pane`);
            continue;
        }
        if (side.missingBlock) failures.push(`${name}: could not locate the injected motion block in the workspace`);
        if (side.missingSensing) failures.push(`${name}: could not locate the injected of [sprite] reporter`);
        const sprites = side.vm?.sprites ?? [];
        const source = sprites[0];
        const target = sprites[1];
        if (sprites.length < 2) {
            failures.push(`${name}: the VM has ${sprites.length} sprite(s) after adding a second one`);
        } else {
            if (!side.flags.copied) {
                failures.push(
                    `${name}: the drop put no script on the target sprite (target opcodes ${JSON.stringify(target.opcodes)})`
                );
            }
            if (target.moves.length === 0) {
                failures.push(`${name}: the target sprite has no motion_movesteps block`);
            } else {
                if (target.moves[0].num !== '10') {
                    failures.push(`${name}: the copied script lost its number input (NUM=${JSON.stringify(target.moves[0].num)})`);
                }
                if (!target.moves[0].topLevel) failures.push(`${name}: the copied block is not a top-level script`);
            }
            if (source.moves.length === 0) {
                failures.push(`${name}: the source sprite lost its script after the drop (opcodes ${JSON.stringify(source.opcodes)})`);
            } else if (source.moves[0].num !== '10') {
                failures.push(`${name}: the source script lost its number input (NUM=${JSON.stringify(source.moves[0].num)})`);
            }
            if (target.moves.length && source.moves.length && target.moves[0].id === source.moves[0].id) {
                failures.push(`${name}: the target sprite references the source's block id (a move, not a copy)`);
            }
        }
        // Drop feedback while the script is dragged over the pane: `.raised` fills every
        // non-editing tile with `$drop-highlight` (`sprite-selector.css:88-95`).
        if (!(side.idleHighlightPx <= 200)) {
            failures.push(`${name}: the idle target tile already showed ${side.idleHighlightPx} drop-highlight pixels`);
        }
        if (!(side.raisedHighlightPx >= 1200)) {
            failures.push(
                `${name}: the target tile showed no drop-highlight while a script was dragged over the pane (${side.raisedHighlightPx}px)`
            );
        }
        if (!(side.raisedTileDiffPx >= 300)) {
            failures.push(`${name}: the target tile did not repaint when the script left the workspace (${side.raisedTileDiffPx}px)`);
        }
        if (!(side.hoverTileDiffPx >= 200)) {
            failures.push(`${name}: the target tile did not repaint while the script hovered it (${side.hoverTileDiffPx}px)`);
        }
        const menu = side.menu;
        if (!menu || !menu.opened) {
            failures.push(`${name}: the of [sprite] dropdown did not open`);
        } else {
            if (menu.rowCount !== null && menu.rowCount < 2) {
                failures.push(`${name}: the of [sprite] menu lists ${menu.rowCount} row(s)`);
            }
            if (side.menuFieldValue !== SECOND_SPRITE_NAME) {
                failures.push(
                    `${name}: the of [sprite] menu did not provide ${JSON.stringify(SECOND_SPRITE_NAME)} (OBJECT=${JSON.stringify(side.menuFieldValue)})`
                );
            }
            if (menu.items && menu.items[1] !== SECOND_SPRITE_NAME) {
                failures.push(`${name}: of [sprite] menu items are ${JSON.stringify(menu.items)}`);
            }
        }
        failures.push(...side.pageErrors.map(error => `${name} pageError: ${error}`));
    }

    if (rw.tiles && ref.tiles) {
        if (!boxNear(rw.tiles.first, ref.tiles.first, 6) || !boxNear(rw.tiles.second, ref.tiles.second, 6)) {
            failures.push(
                `tile geometry differs: rustwarp ${JSON.stringify(rw.tiles)} vs reference ${JSON.stringify(ref.tiles)}`
            );
        }
    }
    if (rw.raisedHighlightPx != null && ref.raisedHighlightPx != null) {
        const rwRatio = rw.raisedHighlightPx / Math.max(1, rw.tiles.second.w * rw.tiles.second.h);
        const refRatio = ref.raisedHighlightPx / Math.max(1, ref.tiles.second.w * ref.tiles.second.h);
        if (Math.abs(rwRatio - refRatio) > 0.25) {
            failures.push(
                `drop-highlight coverage differs: rustwarp ${(rwRatio * 100).toFixed(1)}% vs reference ${(refRatio * 100).toFixed(1)}% of the tile`
            );
        }
    }

    return checkResult(id, title, failures.length === 0, { rustwarp: rw, reference: ref }, failures.join('; ') || null);
}

// ---------------------------------------------------------------------------
// CHECK 17: renaming the current costume / sound through the editor name fields
// ---------------------------------------------------------------------------
//
// Renaming an asset must reach every surface that names it:
//   1. the VM (`renameCostume` / `renameSound`),
//   2. the name field itself (paint editor `fixed-tools_costume-input`, sound editor
//      `sound-editor_name-input` — `scratch-paint components/forms/input.css:4-25`,
//      `scratch-gui components/sound-editor/sound-editor.css:55-57`),
//   3. the selected tile in the left asset list (`sprite-selector-item.css:64-72,90-93`: white
//      `0.625rem` label on the accent footer),
//   4. the `switch costume to [ ]` / `play sound [ ]` block dropdown option lists
//      (`scratch-blocks/core/field_dropdown.js`, scratch-vm `looks_costume` / `sound_sounds_menu`
//      menus built from the target's costumes / sounds at open time).
//
// The fields are located from rendered pixels in RustWarp (the editors are egui canvases) and from
// the rendered DOM rect in Reference TurboWarp; the tab rects are read from the reference DOM and
// used for both builds because both must place the tabs at the same pixels. No control coordinate
// is hard-coded.
const RENAMED_COSTUME = 'costume two';
const RENAMED_SOUND = 'sound two';
// The default project ships no sounds, so both builds get the same fixture sound first.
const FIXTURE_SOUND = 'snd1';
// First row of the costume / sound editor: the 2rem-high name pill (`components/forms/input.css:13`)
// sits at y≈106 (paint) / y≈116 (sound), left of the undo group.
const ASSET_FIELD_CLIP = { x: 150, y: 96, width: 400, height: 70 };
// First selected asset tile of the left list (`asset-panel` `selector_list`), which ends right
// below the shape/sound thumbnail plus the accent footer holding the name and details lines.
const FIRST_ASSET_TILE = { x: 0, y: 92, w: 150, h: 100 };

// `ui-black-transparent` (`scratch-gui lib/themes/gui/light.js:19`, `hsl(0,0,0,0.15)`) over the
// white input fill (`lib/themes/gui/light.js:64` `#ffffff`) renders as rgb(217,217,217); the rounded
// ends and the 1px egui stroke anti-alias up to ~236.
function isFieldBorderPixel(r, g, b) {
    const max = Math.max(r, g, b);
    return max - Math.min(r, g, b) <= 6 && min3(r, g, b) >= 205 && max <= 238;
}

function min3(r, g, b) {
    return Math.min(r, Math.min(g, b));
}

// Locate a wide (>= 60px straight edge) pill input from the rendered pixels. The 2rem radius makes
// the side borders round, so the two long horizontal border rows (top and bottom, 32px apart,
// `components/forms/input.css:4-17`) are the reliable feature; no other control in the editors'
// top row is that wide.
function findWideInput(png) {
    const rows = [];
    for (let y = 0; y < png.height; y++) {
        let run = 0;
        let start = 0;
        let best = null;
        for (let x = 0; x <= png.width; x++) {
            const idx = (y * png.width + x) * 4;
            const on = x < png.width && isFieldBorderPixel(png.data[idx], png.data[idx + 1], png.data[idx + 2]);
            if (on) {
                if (run === 0) start = x;
                run++;
            } else {
                if (run > 0 && (!best || run > best.w)) best = { x: start, y, w: run };
                run = 0;
            }
        }
        if (best && best.w >= 60) rows.push(best);
    }
    for (let i = 0; i < rows.length; i++) {
        for (let j = i + 1; j < rows.length; j++) {
            const top = rows[i];
            const bottom = rows[j];
            if (bottom.y < top.y + 26) continue;
            if (bottom.y > top.y + 36) break;
            if (Math.abs(bottom.x - top.x) > 4 || Math.abs(bottom.w - top.w) > 6) continue;
            // The straight top edge starts one 16px radius inside the pill; inset to the text area.
            return {
                x: top.x - 12,
                y: top.y,
                w: top.w + 24,
                h: bottom.y - top.y + 1,
                click: { x: top.x + 2, y: Math.round((top.y + bottom.y) / 2) },
            };
        }
    }
    return null;
}

// White label ink on the selected asset tile. Same footer detection as `spriteTileNameInk`
// (`sprite-selector-item.css:64-72` accent footer, `:90-93` white `0.625rem` label) over the
// costume/sound list tile; only the name row is measured, the details row below it must not count.
function assetTileNameInk(png) {
    const accent = scanRegion(png, FIRST_ASSET_TILE, isAccentPixel);
    if (!accent.bbox) return null;
    const footer = selectedTileAccentFooter(png, accent.bbox);
    if (!footer) return null;
    const body = scanRegion(png, { x: footer.x, y: footer.y, w: footer.w, h: 2 }, isAccentPixel).bbox;
    if (!body) return null;
    const labelRect = {
        x: body.x + 2,
        y: footer.y,
        w: Math.max(10, body.w - 4),
        h: Math.min(TILE_NAME_ROW_HEIGHT, footer.h),
    };
    const ink = scanRegion(png, labelRect, SELECTED_TILE_LABEL_LIGHT);
    return { footer, labelRect, ink: ink.bbox, inkPx: ink.matches };
}

// `react-tabs` renders the Code/Costumes/Sounds tabs as `[role="tab"]`
// (`reference/scratch-gui/src/components/gui/gui.jsx:339-387`).
async function readTabRects(page) {
    return page.evaluate(() => {
        const out = {};
        for (const el of document.querySelectorAll('[role="tab"]')) {
            const label = (el.textContent || '').trim();
            const r = el.getBoundingClientRect();
            if (label) out[label] = { x: r.x, y: r.y, w: r.width, h: r.height };
        }
        return out;
    });
}

async function clickRect(page, rect) {
    await page.mouse.click(rect.x + rect.w / 2, rect.y + rect.h / 2);
}

// Poll until the editor's name pill is on screen. RustWarp is a canvas, so it is found from the
// rendered border rows; the reference exposes the real `<input>` rect.
async function waitForNameField(page, isRef, selector, clip) {
    for (let attempt = 0; attempt < 50; attempt++) {
        if (isRef) {
            const dom = await page.evaluate(sel => {
                const el = document.querySelector(sel);
                if (!el) return null;
                const r = el.getBoundingClientRect();
                return {
                    x: r.x,
                    y: r.y,
                    w: r.width,
                    h: r.height,
                    click: { x: r.x + 12, y: r.y + r.height / 2 },
                    value: el.value,
                };
            }, selector);
            if (dom && dom.w > 40) return dom;
        } else {
            const png = await capturePngSafe(page, { clip });
            const field = findWideInput(png);
            if (field) {
                return {
                    x: clip.x + field.x,
                    y: clip.y + field.y,
                    w: field.w,
                    h: field.h,
                    click: { x: clip.x + field.click.x, y: clip.y + field.click.y },
                };
            }
        }
        await page.waitForTimeout(150);
    }
    return null;
}

async function renameThroughField(page, field, name) {
    await page.mouse.click(field.click.x, field.click.y);
    await waitForFrames(page, 4);
    await page.keyboard.press(`${modKey}+a`);
    await page.keyboard.type(name);
    await waitForFrames(page, 3);
    await page.keyboard.press('Enter');
}

function readSpriteAssetName(page, isRef, kind) {
    return page.evaluate(({ isRef, kind }) => {
        const vm = isRef ? window.__vregGetVm() : window.vm;
        const list = vm?.editingTarget?.sprite?.[kind] ?? [];
        return list[0]?.name ?? null;
    }, { isRef, kind });
}

async function waitForSpriteAssetName(page, isRef, kind, expected) {
    try {
        await page.waitForFunction(
            ({ isRef, kind, expected }) => {
                const vm = isRef ? window.__vregGetVm() : window.vm;
                const list = vm?.editingTarget?.sprite?.[kind] ?? [];
                return list[0]?.name === expected;
            },
            { isRef, kind, expected },
            { timeout: 8000 }
        );
        return true;
    } catch {
        return false;
    }
}

// Blocks that show the menus under test, at fixed workspace coordinates (no UI drag involved).
// The shadow field values are deliberately stale: selecting an option must replace them with the
// renamed asset, which proves the menu really listed the new name.
function assetDropdownBlocks() {
    return [
        {
            id: 'vreg_17_costume_block',
            opcode: 'looks_switchcostumeto',
            inputs: { COSTUME: { name: 'COSTUME', block: 'vreg_17_costume_menu', shadow: 'vreg_17_costume_menu' } },
            fields: {},
            next: null,
            topLevel: true,
            shadow: false,
            x: 40,
            y: 40,
        },
        {
            id: 'vreg_17_costume_menu',
            opcode: 'looks_costume',
            parent: 'vreg_17_costume_block',
            inputs: {},
            fields: { COSTUME: { name: 'COSTUME', value: 'stale costume' } },
            next: null,
            topLevel: false,
            shadow: true,
        },
        {
            id: 'vreg_17_sound_block',
            opcode: 'sound_play',
            inputs: { SOUND_MENU: { name: 'SOUND_MENU', block: 'vreg_17_sound_menu', shadow: 'vreg_17_sound_menu' } },
            fields: {},
            next: null,
            topLevel: true,
            shadow: false,
            x: 40,
            y: 200,
        },
        {
            id: 'vreg_17_sound_menu',
            opcode: 'sound_sounds_menu',
            parent: 'vreg_17_sound_block',
            inputs: {},
            fields: { SOUND_MENU: { name: 'SOUND_MENU', value: 'stale sound' } },
            next: null,
            topLevel: false,
            shadow: true,
        },
    ];
}

// `scratch-blocks/core/colours.js:34-45`: block body = primary, dropdown pill = secondary.
const BLOCK_COLOURS = {
    looks: { body: [153, 102, 255], field: [133, 92, 214] },
    sound: { body: [207, 99, 207], field: [201, 79, 201] },
};

function colourBox(png, rect, colour) {
    const scan = scanRegion(png, rect, (r, g, b) =>
        Math.abs(r - colour[0]) <= 8 && Math.abs(g - colour[1]) <= 8 && Math.abs(b - colour[2]) <= 8);
    return scan.matches >= 60 ? scan.bbox : null;
}

// Vertical centre of the first dark text band inside an open menu. The drop-down item label is
// `$colour_text` (`scratch-blocks/core/css.js:1106-1110`), so the first band is the first row's
// label — used to click that row instead of guessing the frame's padding/arrow offsets.
function firstInkBandCenter(png, rect) {
    const x0 = Math.max(0, Math.floor(rect.x + 2));
    const x1 = Math.min(png.width, Math.ceil(rect.x + rect.w - 2));
    const y0 = Math.max(0, Math.floor(rect.y));
    const y1 = Math.min(png.height, Math.ceil(rect.y + rect.h));
    let top = null;
    let bottom = null;
    for (let y = y0; y < y1; y++) {
        let dark = 0;
        for (let x = x0; x < x1; x++) {
            const idx = (y * png.width + x) * 4;
            if (png.data[idx] < 150 && png.data[idx + 1] < 160 && png.data[idx + 2] < 180) dark++;
        }
        if (dark >= 3) {
            if (top === null) top = y;
            bottom = y;
        } else if (top !== null && y > top + 12) {
            break;
        }
    }
    return top === null ? null : Math.round((top + bottom) / 2);
}

// Size of the `.blocklyDropDownDiv` frame, from the fill alone.
//
// The div is filled with the owner block's *primary* colour
// (`Blockly.DropDownDiv.setColour(primaryColour, colourTertiary)`,
// scratch-blocks/core/field_dropdown.js:215-221, core/dropdowndiv.js:162-165) and carries a
// `border: 1px solid` plus `padding: 4px` (core/css.js:239-251), so the painted frame is the fill
// grown by the 1px border. Counting matching pixels per row/column keeps the 16px
// `.blocklyDropDownArrow` (same fill colour, `core/css.js:258-268`) from extending the frame, and
// the drop shadow (`0px 0px 8px 1px`, `core/css.js:247`) never matches the fill.
function menuFrameFromFill(png, rect, fill) {
    const x0 = Math.max(0, Math.floor(rect.x));
    const x1 = Math.min(png.width, Math.ceil(rect.x + rect.w));
    const y0 = Math.max(0, Math.floor(rect.y));
    const y1 = Math.min(png.height, Math.ceil(rect.y + rect.h));
    if (x1 - x0 < 24 || y1 - y0 < 12) return null;
    const isFill = idx =>
        Math.abs(png.data[idx] - fill[0]) <= 8 &&
        Math.abs(png.data[idx + 1] - fill[1]) <= 8 &&
        Math.abs(png.data[idx + 2] - fill[2]) <= 8;
    const rows = [];
    const cols = new Array(x1 - x0).fill(0);
    for (let y = y0; y < y1; y++) {
        let n = 0;
        for (let x = x0; x < x1; x++) {
            const idx = (y * png.width + x) * 4;
            if (isFill(idx)) {
                n++;
                cols[x - x0]++;
            }
        }
        rows.push(n);
    }
    const band = counts => {
        const peak = Math.max(0, ...counts);
        if (peak < 12) return null;
        // Half of the widest/tallest run: interior rows/columns only, never the arrow's 16px.
        const limit = peak * 0.5;
        let first = -1;
        let last = -1;
        counts.forEach((n, i) => {
            if (n >= limit) {
                if (first < 0) first = i;
                last = i;
            }
        });
        return first < 0 ? null : [first, last];
    };
    const vb = band(rows);
    const hb = band(cols);
    if (!vb || !hb) return null;
    // `border: 1px solid` on each side (core/css.js:245).
    return {
        x: x0 + hb[0] - 1,
        y: y0 + vb[0] - 1,
        w: hb[1] - hb[0] + 1 + 2,
        h: vb[1] - vb[0] + 1 + 2,
    };
}

// Open the menu of one injected block, select its first row and read the shadow field back.
// The pill position comes from its rendered secondary colour; the menu is the region that appears
// below the block between the closed and open frames.
async function exerciseDropdown(page, isRef, spec) {
    // Park the pointer first: the previous menu row click may have left it hovering a block, and a
    // hover tint would change the body colour the block is located by.
    await page.mouse.move(760, 640);
    await waitForFrames(page, 3);
    await page.waitForTimeout(80);
    const before = await capturePngSafe(page, {});
    const block = colourBox(before, WORKSPACE_RECT, BLOCK_COLOURS[spec.colour].body);
    if (!block) return { missingBlock: true };
    const pill = colourBox(before, block, BLOCK_COLOURS[spec.colour].field);
    if (!pill) return { block, missingPill: true };

    const click = { x: Math.round(pill.x + pill.w / 2), y: Math.round(pill.y + pill.h / 2) };
    await clearTextTelemetry(page);
    await page.mouse.click(click.x, click.y);
    await waitForFrames(page, 7);
    await page.waitForTimeout(250);
    // Park the pointer away from the block so its hover tint cannot leak into the menu diff, then
    // let the frame settle before capturing.
    await page.mouse.move(760, 640);
    await waitForFrames(page, 3);
    await page.waitForTimeout(120);
    const after = await capturePngSafe(page, {
        savePath: shot(`${isRef ? 'ref' : 'rw'}_${spec.shot ?? 'block'}_menu`),
    });

    const regionX = Math.max(0, block.x - 60);
    // Start 6px below the block: the drop-down opens with `PADDING_Y` 20px
    // (`scratch-blocks/core/dropdowndiv.js:89`) below the field, so a border/glow on the block's
    // own bottom edge can never merge with the menu band.
    const regionY = Math.max(0, block.y + block.h + 6);
    const region = {
        x: regionX,
        y: regionY,
        w: Math.min(VIEWPORT.width, block.x + block.w + 260) - regionX,
        h: Math.min(230, VIEWPORT.height - regionY),
    };
    const diff = diffRegion(before, after, region, 18);
    const menu = diff.bbox && diff.bbox.h >= 28 && diff.bbox.w >= 50 ? diff.bbox : null;

    let itemTexts = null;
    let itemRects = null;
    let refFrame = null;
    if (isRef) {
        const menuDom = await page.evaluate(() => {
            const div = document.querySelector('.blocklyDropDownDiv');
            if (!div || getComputedStyle(div).display === 'none') return null;
            // The div itself, so the frame is `border 1px + padding 4px` around `.goog-menu`
            // (scratch-blocks/core/css.js:239-251).
            const frame = div.getBoundingClientRect();
            return {
                frame: { x: frame.x, y: frame.y, w: frame.width, h: frame.height },
                items: [...div.querySelectorAll('.goog-menuitem')].map(el => {
                    const r = el.getBoundingClientRect();
                    return {
                        text: (el.textContent || '').trim(),
                        x: r.x,
                        y: r.y,
                        w: r.width,
                        h: r.height,
                    };
                }),
            };
        });
        if (menuDom) {
            refFrame = menuDom.frame;
            itemTexts = menuDom.items.map(item => item.text);
            itemRects = menuDom.items.map(({ text, ...rect }) => rect);
        }
    }
    // RustWarp's menu text is painted by Chromium (`rw_theme::text::web`); the telemetry was cleared
    // before the click, so a hit is this menu's option string.
    const optionPainted = !isRef && menu ? await hasPaintedText(page, spec.expected) : null;
    // Same measurement on both builds: the painted fill of the drop-down div grown by its border.
    const frame = menu
        ? menuFrameFromFill(after, menu, BLOCK_COLOURS[spec.colour].body)
        : null;

    if (!menu) {
        await page.keyboard.press('Escape');
        return { block, pill, click, menu: null, frame: null, itemTexts, optionPainted };
    }

    // First row: the reference's `.goog-menuitem` rect, or for RustWarp the first dark label band
    // inside the painted menu (the sound menu also lists "record…", so the middle of the menu is
    // not row 1). Falling back to the frame's 10px insets + 16px row centre.
    const inkY = !isRef && menu ? firstInkBandCenter(after, menu) : null;
    const rowClick = itemRects?.[0]
        ? {
            x: Math.round(itemRects[0].x + Math.min(40, itemRects[0].w / 2)),
            y: Math.round(itemRects[0].y + itemRects[0].h / 2),
        }
        : {
            x: Math.round(menu.x + Math.min(40, menu.w / 2)),
            y: inkY ?? Math.round(menu.y + 26),
        };
    await page.mouse.click(rowClick.x, rowClick.y);
    await waitForFrames(page, 6);
    await page.waitForTimeout(200);

    let fieldAfter = null;
    try {
        await page.waitForFunction(
            ({ isRef, blockId, field, expected }) => {
                const vm = isRef ? window.__vregGetVm() : window.vm;
                return vm?.editingTarget?.blocks?._blocks?.[blockId]?.fields?.[field]?.value === expected;
            },
            { isRef, blockId: spec.menuBlockId, field: spec.field, expected: spec.expected },
            { timeout: 4000 }
        );
        fieldAfter = spec.expected;
    } catch {
        fieldAfter = await page.evaluate(({ isRef, blockId, field }) => {
            const vm = isRef ? window.__vregGetVm() : window.vm;
            return vm?.editingTarget?.blocks?._blocks?.[blockId]?.fields?.[field]?.value ?? null;
        }, { isRef, blockId: spec.menuBlockId, field: spec.field });
    }

    return {
        block,
        pill,
        click,
        menu,
        rowClick,
        itemTexts,
        itemRects,
        optionPainted,
        fieldAfter,
        frame,
        refFrame,
    };
}

async function assetRenameScenario(browser, url, isRef, tabs) {
    const tag = isRef ? 'ref' : 'rw';
    const { context, page, diag } = await openHost(browser, url, {
        isRef,
        addons: { ...DISABLED_ADDONS, 'editor-searchable-dropdowns': { enabled: false } },
    });
    const state = { pageErrors: diag.pageErrors };
    try {
        if (isRef) state.tabs = await readTabRects(page);
        const nav = tabs || state.tabs;
        if (!nav?.Code || !nav?.Costumes || !nav?.Sounds) {
            return { ...state, missingTab: true };
        }

        // Fixture sound: the default project has none (`web/default-project/project.json`), and
        // both builds must start from the same samples/name for the tile ink comparison.
        await page.evaluate(async ({ isRef, name }) => {
            const vm = isRef ? window.__vregGetVm() : window.vm;
            while (vm.editingTarget.sprite.sounds.length > 0) vm.deleteSound(0);
            const sampleRate = 44100;
            const n = Math.round(sampleRate * 0.25);
            const bytes = new Uint8Array(44 + n * 2);
            const view = new DataView(bytes.buffer);
            const writeStr = (off, s) => {
                for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i));
            };
            writeStr(0, 'RIFF');
            view.setUint32(4, 36 + n * 2, true);
            writeStr(8, 'WAVE');
            writeStr(12, 'fmt ');
            view.setUint32(16, 16, true);
            view.setUint16(20, 1, true);
            view.setUint16(22, 1, true);
            view.setUint32(24, sampleRate, true);
            view.setUint32(28, sampleRate * 2, true);
            view.setUint16(32, 2, true);
            view.setUint16(34, 16, true);
            writeStr(36, 'data');
            view.setUint32(40, n * 2, true);
            for (let i = 0; i < n; i++) {
                const sample = 0.3 * Math.sin((2 * Math.PI * 440 * i) / sampleRate);
                view.setInt16(44 + i * 2, Math.round(sample * 32767), true);
            }
            const storage = vm.runtime.storage;
            const asset = storage.createAsset(
                storage.AssetType.Sound, storage.DataFormat.WAV, bytes, null, true
            );
            await vm.addSound({
                name,
                format: '',
                dataFormat: 'wav',
                rate: sampleRate,
                sampleCount: n,
                assetId: asset.assetId,
                md5: `${asset.assetId}.wav`,
                asset,
            }, vm.editingTarget.id);
            vm.emitTargetsUpdate();
        }, { isRef, name: FIXTURE_SOUND });
        await page.waitForFunction(
            () => (window.vm?.editingTarget?.sprite?.sounds?.length ?? 0) === 1 ||
                ((window.__vregGetVm?.()?.editingTarget?.sprite?.sounds?.length ?? 0) === 1),
            null,
            { timeout: 15000 }
        );
        await waitForFrames(page, 4);
        await page.waitForTimeout(200);

        state.costumeBefore = await readSpriteAssetName(page, isRef, 'costumes');
        state.soundBefore = await readSpriteAssetName(page, isRef, 'sounds');

        // --- costume, through the paint editor's name field --------------------------------
        await clickRect(page, nav.Costumes);
        await waitForFrames(page, 6);
        await page.waitForTimeout(350);
        const costumeField = await waitForNameField(
            page, isRef, '[class*="fixed-tools_costume-input"]', ASSET_FIELD_CLIP
        );
        if (!costumeField) return { ...state, missingCostumeField: true };
        state.costumeField = {
            x: Math.round(costumeField.x),
            y: Math.round(costumeField.y),
            w: Math.round(costumeField.w),
            h: Math.round(costumeField.h),
        };
        if (isRef) state.costumeFieldValueBefore = costumeField.value;

        const costumeBeforePng = await capturePngSafe(page, { savePath: shot(`${tag}_costume_rename_before`) });
        state.costumeTileBefore = assetTileNameInk(costumeBeforePng);

        await renameThroughField(page, costumeField, RENAMED_COSTUME);
        state.costumeCommitted = await waitForSpriteAssetName(page, isRef, 'costumes', RENAMED_COSTUME);
        await waitForFrames(page, 8);
        await page.waitForTimeout(250);

        state.costumeAfter = await readSpriteAssetName(page, isRef, 'costumes');
        const costumeAfterPng = await capturePngSafe(page, { savePath: shot(`${tag}_costume_rename_after`) });
        state.costumeTileAfter = assetTileNameInk(costumeAfterPng);
        const costumeFieldRect = {
            x: Math.max(0, costumeField.x - 3),
            y: Math.max(0, costumeField.y - 3),
            w: costumeField.w + 6,
            h: costumeField.h + 6,
        };
        state.costumeFieldDiffPx = diffRegion(costumeBeforePng, costumeAfterPng, costumeFieldRect, 18).changed;
        state.costumeListDiffPx = diffRegion(costumeBeforePng, costumeAfterPng, FIRST_ASSET_TILE, 18).changed;
        if (isRef) {
            state.costumeFieldValueAfter = await page.evaluate(
                () => document.querySelector('[class*="fixed-tools_costume-input"]')?.value ?? null
            );
            state.costumeTileText = await page.evaluate(() =>
                [...document.querySelectorAll('[class*="sprite-selector-item_sprite-name"]')].map(
                    el => el.textContent
                )
            );
        }

        // --- sound, through the sound editor's name field ----------------------------------
        await clickRect(page, nav.Sounds);
        await waitForFrames(page, 6);
        await page.waitForTimeout(350);
        const soundField = await waitForNameField(
            page, isRef, '[class*="sound-editor_name-input"]', ASSET_FIELD_CLIP
        );
        if (!soundField) return { ...state, missingSoundField: true };
        state.soundField = {
            x: Math.round(soundField.x),
            y: Math.round(soundField.y),
            w: Math.round(soundField.w),
            h: Math.round(soundField.h),
        };
        if (isRef) state.soundFieldValueBefore = soundField.value;

        const soundBeforePng = await capturePngSafe(page, { savePath: shot(`${tag}_sound_rename_before`) });
        state.soundTileBefore = assetTileNameInk(soundBeforePng);

        await renameThroughField(page, soundField, RENAMED_SOUND);
        state.soundCommitted = await waitForSpriteAssetName(page, isRef, 'sounds', RENAMED_SOUND);
        await waitForFrames(page, 8);
        await page.waitForTimeout(250);

        state.soundAfter = await readSpriteAssetName(page, isRef, 'sounds');
        const soundAfterPng = await capturePngSafe(page, { savePath: shot(`${tag}_sound_rename_after`) });
        state.soundTileAfter = assetTileNameInk(soundAfterPng);
        const soundFieldRect = {
            x: Math.max(0, soundField.x - 3),
            y: Math.max(0, soundField.y - 3),
            w: soundField.w + 6,
            h: soundField.h + 6,
        };
        state.soundFieldDiffPx = diffRegion(soundBeforePng, soundAfterPng, soundFieldRect, 18).changed;
        state.soundListDiffPx = diffRegion(soundBeforePng, soundAfterPng, FIRST_ASSET_TILE, 18).changed;
        if (isRef) {
            state.soundFieldValueAfter = await page.evaluate(
                () => document.querySelector('[class*="sound-editor_name-input"]')?.value ?? null
            );
            state.soundTileText = await page.evaluate(() =>
                [...document.querySelectorAll('[class*="sprite-selector-item_sprite-name"]')].map(
                    el => el.textContent
                )
            );
        }

        // --- block dropdown option lists ---------------------------------------------------
        await clickRect(page, nav.Code);
        await waitForFrames(page, 8);
        await page.waitForTimeout(400);
        await injectBlocks(page, isRef, assetDropdownBlocks());
        await page.waitForTimeout(300);

        state.costumeMenu = await exerciseDropdown(page, isRef, {
            colour: 'looks',
            menuBlockId: 'vreg_17_costume_menu',
            field: 'COSTUME',
            expected: RENAMED_COSTUME,
            shot: 'costume',
        });
        state.soundMenu = await exerciseDropdown(page, isRef, {
            colour: 'sound',
            menuBlockId: 'vreg_17_sound_menu',
            field: 'SOUND_MENU',
            expected: RENAMED_SOUND,
            shot: 'sound',
        });

        return state;
    } finally {
        await context.close();
    }
}

async function checkCostumeSoundRename(browser, rwUrl, refUrl) {
    const id = 'vreg_17_costume_sound_rename';
    const title =
        'Renaming the current costume/sound through the paint/sound editor name fields updates the VM, the asset tile and the switch costume / play sound dropdowns in both editors';
    const failures = [];
    const ref = await assetRenameScenario(browser, refUrl, true, null);
    const rw = await assetRenameScenario(browser, rwUrl, false, ref.tabs || {});

    const tileChecks = [
        ['costume', 'costumeTileBefore', 'costumeTileAfter'],
        ['sound', 'soundTileBefore', 'soundTileAfter'],
    ];

    for (const [name, side] of [
        ['rustwarp', rw],
        ['reference', ref],
    ]) {
        if (side.missingTab) failures.push(`${name}: could not read the Code/Costumes/Sounds tab rects`);
        if (side.missingCostumeField) failures.push(`${name}: could not locate the costume editor name field`);
        if (side.missingSoundField) failures.push(`${name}: could not locate the sound editor name field`);

        if (side.costumeBefore !== 'costume1') {
            failures.push(`${name}: editing target started with costume ${JSON.stringify(side.costumeBefore)}, expected costume1`);
        }
        if (!side.costumeCommitted || side.costumeAfter !== RENAMED_COSTUME) {
            failures.push(`${name}: VM costume name is ${JSON.stringify(side.costumeAfter)} after the rename`);
        }
        if (side.soundBefore !== FIXTURE_SOUND) {
            failures.push(`${name}: editing target started with sound ${JSON.stringify(side.soundBefore)}, expected ${FIXTURE_SOUND}`);
        }
        if (!side.soundCommitted || side.soundAfter !== RENAMED_SOUND) {
            failures.push(`${name}: VM sound name is ${JSON.stringify(side.soundAfter)} after the rename`);
        }

        for (const [kind, beforeKey, afterKey] of tileChecks) {
            const before = side[beforeKey];
            const after = side[afterKey];
            if (!before?.ink) failures.push(`${name}: no ${kind} tile label ink before the rename`);
            if (!after?.ink) failures.push(`${name}: no ${kind} tile label ink after the rename`);
            if (before?.ink && after?.ink && !(after.ink.w > before.ink.w + 6)) {
                failures.push(
                    `${name}: the ${kind} tile label did not widen for ${JSON.stringify(kind === 'costume' ? RENAMED_COSTUME : RENAMED_SOUND)} (${before.ink.w}px -> ${after.ink.w}px)`
                );
            }
        }

        if (!(side.costumeFieldDiffPx >= 10)) {
            failures.push(`${name}: the costume name field pixels did not repaint (${side.costumeFieldDiffPx}px)`);
        }
        if (!(side.soundFieldDiffPx >= 10)) {
            failures.push(`${name}: the sound name field pixels did not repaint (${side.soundFieldDiffPx}px)`);
        }
        if (!(side.costumeListDiffPx >= 20)) {
            failures.push(`${name}: the costume list did not repaint (${side.costumeListDiffPx}px)`);
        }
        if (!(side.soundListDiffPx >= 20)) {
            failures.push(`${name}: the sound list did not repaint (${side.soundListDiffPx}px)`);
        }

        for (const [kind, menu, expected] of [
            ['costume', side.costumeMenu, RENAMED_COSTUME],
            ['sound', side.soundMenu, RENAMED_SOUND],
        ]) {
            if (menu?.missingBlock) failures.push(`${name}: could not locate the ${kind} dropdown block`);
            if (menu?.missingPill) failures.push(`${name}: could not locate the ${kind} dropdown pill`);
            if (menu && !menu.missingBlock && !menu.missingPill && !menu.menu) {
                failures.push(`${name}: clicking the ${kind} dropdown pill did not open a menu`);
            }
            if (menu?.menu && menu.fieldAfter !== expected) {
                failures.push(`${name}: selecting the first ${kind} menu row set ${JSON.stringify(menu.fieldAfter)}, expected ${JSON.stringify(expected)}`);
            }
            if (name === 'rustwarp' && menu?.menu && !menu.optionPainted) {
                failures.push(`${name}: the ${kind} menu never painted the new option text`);
            }
            if (name === 'reference' && menu?.menu && !(menu.itemTexts || []).some(t => t === expected)) {
                failures.push(`reference: the ${kind} menu items are ${JSON.stringify(menu.itemTexts)}`);
            }
        }

        if (side.pageErrors.length) failures.push(...side.pageErrors.map(e => `${name} pageError: ${e}`));
    }

    // Reference DOM text is direct evidence for the field and the tile label.
    if (ref.costumeFieldValueBefore !== 'costume1') {
        failures.push(`reference: costume name field showed ${JSON.stringify(ref.costumeFieldValueBefore)}, expected costume1`);
    }
    if (ref.costumeFieldValueAfter !== RENAMED_COSTUME) {
        failures.push(`reference: costume name field shows ${JSON.stringify(ref.costumeFieldValueAfter)} after the rename`);
    }
    if (ref.soundFieldValueBefore !== FIXTURE_SOUND) {
        failures.push(`reference: sound name field showed ${JSON.stringify(ref.soundFieldValueBefore)}, expected ${FIXTURE_SOUND}`);
    }
    if (ref.soundFieldValueAfter !== RENAMED_SOUND) {
        failures.push(`reference: sound name field shows ${JSON.stringify(ref.soundFieldValueAfter)} after the rename`);
    }
    if (Array.isArray(ref.costumeTileText) && !ref.costumeTileText.includes(RENAMED_COSTUME)) {
        failures.push(`reference: asset tile labels are ${JSON.stringify(ref.costumeTileText)} after the costume rename`);
    }
    if (Array.isArray(ref.soundTileText) && !ref.soundTileText.includes(RENAMED_SOUND)) {
        failures.push(`reference: asset tile labels are ${JSON.stringify(ref.soundTileText)} after the sound rename`);
    }

    // Cross-build: the same label must measure the same ink box, before and after — a stale label
    // (the old, shorter string) or a different string cannot pass both the growth and the parity.
    for (const [kind, beforeKey, afterKey] of tileChecks) {
        for (const [when, a, b] of [
            ['before', rw[beforeKey]?.ink, ref[beforeKey]?.ink],
            ['after', rw[afterKey]?.ink, ref[afterKey]?.ink],
        ]) {
            if (a && b && Math.abs(a.w - b.w) > 6) {
                failures.push(`${kind} tile label ink width ${when} differs: rustwarp ${a.w}px vs reference ${b.w}px`);
            }
            if (a && b && Math.abs(a.h - b.h) > 4) {
                failures.push(`${kind} tile label ink height ${when} differs: rustwarp ${a.h}px vs reference ${b.h}px`);
            }
        }
    }

    // The drop-down frame itself: `border: 1px solid` + `padding: 4px` around the `.goog-menu`,
    // whose rows are `label + 28px + 7em` wide and `min-height: 24px` + `4px` padding tall
    // (scratch-blocks/core/css.js:239-251,1106-1115). Both builds are measured from the painted
    // fill, so the comparison does not depend on the drop shadow.
    for (const [kind, rwMenu, refMenu] of [
        ['costume', rw.costumeMenu, ref.costumeMenu],
        ['sound', rw.soundMenu, ref.soundMenu],
    ]) {
        const a = rwMenu?.frame;
        const b = refMenu?.frame;
        if (!a) failures.push(`rustwarp: could not measure the ${kind} dropdown frame`);
        if (!b) failures.push(`reference: could not measure the ${kind} dropdown frame`);
        if (a && b) {
            const dw = Math.abs(a.w - b.w);
            const dh = Math.abs(a.h - b.h);
            if (dw > 2 || dh > 2) {
                failures.push(
                    `${kind} dropdown frame is ${a.w}x${a.h}px in rustwarp vs ${b.w}x${b.h}px in reference (${dw}x${dh}px apart, tolerance 2)`
                );
            }
            // `PADDING_Y = 20` below the 32px field row (core/dropdowndiv.js:89,
            // core/field_dropdown.js:232-241): a menu anchored to the painted pill instead of the
            // row opens 5px high.
            if (Math.abs(a.y - b.y) > 2) {
                failures.push(
                    `${kind} dropdown frame opens ${a.y - b.y}px off vertically (rustwarp y=${a.y}, reference y=${b.y}, tolerance 2)`
                );
            }
        }
        // Guard the measurement itself: the reference's painted frame must agree with the real
        // `.blocklyDropDownDiv` rect, otherwise the pixel comparison above proves nothing.
        const dom = refMenu?.refFrame;
        if (b && dom && (Math.abs(b.w - dom.w) > 3 || Math.abs(b.h - dom.h) > 3)) {
            failures.push(
                `reference: painted ${kind} frame ${b.w}x${b.h}px does not match .blocklyDropDownDiv ${Math.round(dom.w)}x${Math.round(dom.h)}px`
            );
        }
    }

    return checkResult(id, title, failures.length === 0, { rustwarp: rw, reference: ref }, failures.join('; ') || null);
}

// ---------------------------------------------------------------------------
// Modular checks: tools/verify/extras/vreg/*.mjs
// ---------------------------------------------------------------------------
//
// New checks live one per file in `vreg/` so parallel PRs never edit the same lines. Each file
// default-exports `{ id, needsRef, run(ctx) }`; files run in name order after the built-in
// checks. `ctx` is `{ browser, rwUrl, refUrl, lib }`, where `lib` holds this file's shared
// helpers and constants (checks must not import this file: importing it would run `main()`).
const MODULAR_CHECK_DIR = join(dirname(fileURLToPath(import.meta.url)), 'vreg');

function sharedLib() {
    return {
        rgbClose,
        countColor,
        countClose,
        feedbackButtonRightEdge,
        labelInkBox,
        textCoverage,
        labelColumnProfile,
        labelInkMass,
        shiftProfile,
        bestProfileDistance,
        waitForPaintedLabel,
        openHost,
        waitForRefReady,
        injectBlocks,
        findWhiteField,
        measureCards,
        defineArgsBlocks,
        measureDefine,
        motionInkBox,
        boxNear,
        unionRect,
        undoGestureScenario,
        isAccentPixel,
        selectedTileAccentFooter,
        spriteTileNameInk,
        isInputBorderPixel,
        findSpriteNameInput,
        spriteRenameScenario,
        isFieldBorderPixel,
        min3,
        findWideInput,
        assetTileNameInk,
        readTabRects,
        clickRect,
        waitForNameField,
        renameThroughField,
        readSpriteAssetName,
        waitForSpriteAssetName,
        assetDropdownBlocks,
        colourBox,
        firstInkBandCenter,
        exerciseDropdown,
        assetRenameScenario,
        VIEWPORT,
        DEFAULT_ENABLED_ADDONS,
        DISABLED_ADDONS,
        ACCENT_RED,
        UI_WHITE,
        UI_SECONDARY,
        FIND_FLAG_GREEN,
        SPRITE_LIST_RECT,
        ASSET_SELECTOR_RECT,
        WORKSPACE_RECT,
        ARGS,
        SHOTS_DIR,
        MENU_BAR_BACKGROUND,
        MENU_BAR_HEIGHT,
        ACCOUNT_INFO_LEFT,
        FEEDBACK_BUTTON_ROWS,
        GAP_TOLERANCE,
        LABEL_EMPTY_RUN,
        MOTION_BLUE,
        BLOCKS_SCALE,
        NAME_INPUT_WIDTH,
        NAME_INPUT_HEIGHT,
        SPRITE_INFO_RECT,
        FIRST_SPRITE_TILE_RECT,
        TILE_NAME_ROW_HEIGHT,
        RENAMED_SPRITE,
        RENAMED_COSTUME,
        RENAMED_SOUND,
        FIXTURE_SOUND,
        ASSET_FIELD_CLIP,
        FIRST_ASSET_TILE,
        BLOCK_COLOURS,
        DEFAULT_BUILD_DIR,
        DEFAULT_OUT_DIR,
        DEFAULT_REF_BUILD_DIR,
        PNG,
        attachPageDiagnostics,
        capturePngSafe,
        chromium,
        clearTextTelemetry,
        diffRegion,
        getChromiumLaunchOptions,
        getTextTelemetry,
        hasPaintedText,
        installTelemetryScript,
        scanRegion,
        SELECTED_TILE_LABEL_LIGHT,
        waitForEditorReady,
        waitForFrames,
        shot,
        checkResult,
    };
}

async function loadModularChecks() {
    if (!existsSync(MODULAR_CHECK_DIR)) return [];
    const files = (await readdir(MODULAR_CHECK_DIR)).filter(f => f.endsWith('.mjs')).sort();
    const checks = [];
    for (const file of files) {
        const mod = await import(pathToFileURL(join(MODULAR_CHECK_DIR, file)).href);
        const check = mod.default;
        if (!check || typeof check.id !== 'string' || typeof check.run !== 'function') {
            throw new Error(`vreg/${file}: default export must be { id, needsRef, run(ctx) }`);
        }
        checks.push(check);
    }
    return checks;
}

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

async function main() {
    await mkdir(dirname(ARGS.outPath), { recursive: true });
    if (ARGS.shots) await mkdir(SHOTS_DIR, { recursive: true });
    const hasRef = existsSync(join(ARGS.refBuildDir, 'editor.html'));
    if (!hasRef) {
        console.error(`[verify_user_regressions] Reference TurboWarp build missing at ${ARGS.refBuildDir}`);
    }

    const modular = await loadModularChecks();
    const browser = await chromium.launch(getChromiumLaunchOptions());
    const checks = [];
    const lib = sharedLib();
    const runModular = async (rwUrl, refUrl) => {
        for (const check of modular) {
            if (check.needsRef && !refUrl) continue;
            await run(check.id, () => check.run({ browser, rwUrl, refUrl, lib }));
        }
    };
    const shouldRun = id => !ARGS.checks || ARGS.checks.includes(id);

    const run = async (id, fn) => {
        if (!shouldRun(id)) return;
        const t0 = Date.now();
        let res;
        try {
            res = await fn();
        } catch (err) {
            res = checkResult(id, id, false, {
                error: String(err?.message || err),
                screenshotDiagnostics: err?.diagnostics ?? null,
                screenshotAttempts: err?.attempts ?? null,
            }, String(err?.message || err));
        }
        res.durationMs = Date.now() - t0;
        checks.push(res);
        console.log(`[${res.pass ? 'PASS' : 'FAIL'}] ${res.id} (${res.durationMs}ms)${res.reason ? ` -- ${res.reason}` : ''}`);
        if (res.details?.idleAfterSelection) {
            console.log(`       idle after selection: ${JSON.stringify(res.details.idleAfterSelection)}`);
        }
    };

    try {
        await withStaticSite(ARGS.buildDir, async rwUrl => {
            if (hasRef) {
                await withStaticSite(ARGS.refBuildDir, async refBaseUrl => {
                    const refUrl = new URL('editor.html', refBaseUrl).href;
                    await run('vreg_1_block_field_commit', () => checkBlockFieldInput(browser, rwUrl));
                    await run('vreg_2_ask_prompt_focus_enter', () => checkAskPrompt(browser, rwUrl));
                    await run('vreg_3_block_dropdown_plain', () => checkPlainDropdown(browser, rwUrl));
                    await run('vreg_4_cards_reference_colors', () => checkCardColors(browser, rwUrl, refUrl));
                    await run('vreg_5_define_args_reference', () => checkDefineArgs(browser, rwUrl, refUrl));
                    await run('vreg_6_find_bar_flag_green_min_height', () => checkFindBar(browser, rwUrl));
                    await run('vreg_7_ja_chrome_layout', () => checkJapanese(browser, rwUrl, refUrl));
                    await run('vreg_8_locale_live_switch', () => checkLocaleLiveSwitch(browser, rwUrl));
                    await run('vreg_9_selected_shape_screenshot', () => checkSelectedShapeScreenshot(browser, rwUrl));
                    await run('vreg_10_block_count_label', () => checkBlockCountLabel(browser, rwUrl, refUrl));
                    await run('vreg_11_no_extra_menu_animation', () => checkNoExtraAnimations(browser, rwUrl));
                    await run('vreg_12_undo_redo_block_edit', () => checkUndoRedoBlockEdit(browser, rwUrl, refUrl));
                    await run('vreg_13_sprite_rename_propagates', () => checkSpriteRenamePropagates(browser, rwUrl, refUrl));
                    await run('vreg_15_drag_script_to_sprite', () => checkScriptDragToSprite(browser, rwUrl, refUrl));
                    await run('vreg_17_costume_sound_rename', () => checkCostumeSoundRename(browser, rwUrl, refUrl));
                    await runModular(rwUrl, refUrl);
                });
            } else {
                await run('vreg_1_block_field_commit', () => checkBlockFieldInput(browser, rwUrl));
                await run('vreg_2_ask_prompt_focus_enter', () => checkAskPrompt(browser, rwUrl));
                await run('vreg_3_block_dropdown_plain', () => checkPlainDropdown(browser, rwUrl));
                await run('vreg_6_find_bar_flag_green_min_height', () => checkFindBar(browser, rwUrl));
                await run('vreg_8_locale_live_switch', () => checkLocaleLiveSwitch(browser, rwUrl));
                await run('vreg_9_selected_shape_screenshot', () => checkSelectedShapeScreenshot(browser, rwUrl));
                await run('vreg_11_no_extra_menu_animation', () => checkNoExtraAnimations(browser, rwUrl));
                await runModular(rwUrl, null);
            }
        });
    } finally {
        await browser.close();
    }

    const passed = checks.filter(c => c.pass).length;
    const report = {
        timestamp: new Date().toISOString(),
        buildDir: ARGS.buildDir,
        refBuildDir: hasRef ? ARGS.refBuildDir : null,
        summary: { total: checks.length, passed, failed: checks.length - passed },
        checks,
    };
    await writeFile(ARGS.outPath, JSON.stringify(report, null, 2) + '\n');
    console.log(`\nSummary: ${passed}/${checks.length} passed, ${checks.length - passed} failed. Report: ${ARGS.outPath}`);
    process.exit(checks.length - passed === 0 ? 0 : 1);
}

main().catch(err => {
    console.error('[verify_user_regressions] fatal error:', err);
    process.exit(2);
});
