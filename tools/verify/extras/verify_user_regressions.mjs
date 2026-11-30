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
//   (k) costume-editor keyboard handling — arrow-key nudge (1px, Shift 15x), Delete, Ctrl/Cmd+Z
//       and Escape on a selected vector shape must change the VM costume and the painted canvas
//       exactly as they do in Reference TurboWarp (check 16).
//
// Checks that compare pixels take the Reference TurboWarp build as the source of truth
// (the same pinned scratch-gui build the Verify workflow already builds). Checks that do not
// need reference pixels cite exact upstream values with reference/ file:line comments.
//
// Usage:
//   node verify_user_regressions.mjs [--build-dir=<web/dist>] [--ref-build-dir=<ref build>]
//                                    [--out=<report.json>] [--shots] [--check=id1,id2]

import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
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
// CHECK 16: costume editor keyboard handling
// ---------------------------------------------------------------------------

// Paint panel area used to find the seeded shape and the selection overlay (same window as
// tools/verify/extras/verify_paint_tools.mjs:53; it excludes the tool column and the colour swatches,
// so no accent-red UI pixel can be mistaken for the seeded shape). Nothing inside it is clicked at a
// fixed point: the click goes to the shape's own centre.
const PAINT_SCAN = { x: 160, y: 220, w: 620, h: 412 };

// Seeded costume: 480x360 SVG with a 200x120 #ff1744 rectangle centred on the artboard, imported at
// 2x (scratch-paint helper/layer.js:5-10, so project space is 960x720 — verify_paint_tools.mjs:55-63).
const SEED_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="480" height="360" viewBox="0 0 480 360">' +
    '<rect x="140" y="120" width="200" height="120" fill="#ff1744"/></svg>';
// helper/guides.js:5 GUIDE_BLUE = '#009dec' is the selection box / handle colour in both builds
// (crates/rw-paint/src/canvas.rs:21 cites the same constant).
const GUIDE_BLUE = [0, 157, 236];
// Artboard in project space: resizeView(480, 360) (helper/view.js:38-42) makes it 960x720.
const ART_BOARD = { w: 960, h: 720 };

/** Bounding box + pixel count of the seeded #ff1744 artwork (not the #ff4c4c accent, so g is tight). */
function seedRedStats(png, rect) {
    const margin = 2;
    const scan = scanRegion(
        png,
        { x: rect.x - margin, y: rect.y - margin, w: rect.w + margin * 2, h: rect.h + margin * 2 },
        (r, g, b, a) => a > 128 && r >= 200 && g <= 60 && b >= 40 && b <= 120
    );
    return scan;
}

/** Selection box + handle pixels (GUIDE_BLUE) inside the paint panel. */
function guideStats(png, rect = PAINT_SCAN) {
    return scanRegion(png, rect, (r, g, b, a) => a > 100 &&
        Math.abs(r - GUIDE_BLUE[0]) <= 24 &&
        Math.abs(g - GUIDE_BLUE[1]) <= 24 &&
        Math.abs(b - GUIDE_BLUE[2]) <= 24);
}


/**
 * The costume the editor wrote to the VM, normalised to project ("paper") space.
 * Same normalisation as verify_paint_tools.mjs:357-424: the export is cropped to its ink and the VM
 * stores the rotation centre relative to that crop (hocs/update-image-hoc.jsx:123-159), so
 * `cropOrigin = boardCentre - rotationCentre` and each image pixel is `unit` project px
 * (2 for SVG user units, 1 for bitmap pixels).
 */
async function paintCostumeSignature(page, isRef) {
    return page.evaluate(async isRefBuild => {
        const vm = isRefBuild ? window.__vregGetVm?.() : window.vm;
        const target = vm?.editingTarget;
        if (!target) return null;
        const costume = target.getCostumes()[target.currentCostume];
        if (!costume) return null;
        const unit = costume.dataFormat === 'svg' ? 2 : 1;
        const rcX = costume.rotationCenterX;
        const rcY = costume.rotationCenterY;
        const originX = Number.isFinite(rcX) ? 480 - rcX * unit : 0;
        const originY = Number.isFinite(rcY) ? 360 - rcY * unit : 0;
        const source = costume.dataFormat === 'svg' ? costume.asset.decodeText() : null;
        const url = costume.dataFormat === 'svg'
            ? URL.createObjectURL(new Blob([source], { type: 'image/svg+xml' }))
            : URL.createObjectURL(new Blob([costume.asset.data], { type: 'image/png' }));
        const base = {
            format: costume.dataFormat,
            rotationCenter: [rcX, rcY],
            assetSize: source === null ? costume.asset.data.length : source.length,
        };
        try {
            const image = new Image();
            image.src = url;
            await image.decode();
            const width = image.naturalWidth || 0;
            const height = image.naturalHeight || 0;
            if (!width || !height) return { ...base, imageSize: [width, height], ink: 0, red: 0, bbox: null };
            const canvas = document.createElement('canvas');
            canvas.width = width;
            canvas.height = height;
            const context = canvas.getContext('2d', { willReadFrequently: true });
            context.drawImage(image, 0, 0);
            const { data } = context.getImageData(0, 0, width, height);
            let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity, ink = 0, red = 0;
            for (let y = 0; y < height; y++) {
                for (let x = 0; x < width; x++) {
                    const i = (y * width + x) * 4;
                    if (data[i + 3] <= 24) continue;
                    ink++;
                    if (x < x0) x0 = x;
                    if (x > x1) x1 = x;
                    if (y < y0) y0 = y;
                    if (y > y1) y1 = y;
                    if (data[i] >= 200 && data[i + 1] <= 60) red++;
                }
            }
            const toProject = value => value * unit;
            return {
                ...base,
                imageSize: [width, height],
                ink,
                red,
                bbox: ink === 0 ? null : {
                    x0: originX + toProject(x0),
                    y0: originY + toProject(y0),
                    x1: originX + toProject(x1 + 1),
                    y1: originY + toProject(y1 + 1),
                },
            };
        } catch {
            return { ...base, imageSize: [0, 0], ink: 0, red: 0, bbox: null };
        } finally {
            URL.revokeObjectURL(url);
        }
    }, isRef);
}

/** Reference-only: paper's own state (`window.paper = paper`, paint-editor.jsx:32). */
async function paperState(page) {
    return page.evaluate(() => {
        const paper = window.paper;
        if (!paper?.project) return null;
        const layer = paper.project.activeLayer;
        const items = layer ? layer.children.slice() : [];
        return {
            zoom: paper.view?.zoom ?? null,
            itemCount: items.length,
            selectedCount: (paper.project.selectedItems || []).length,
            bounds: items.map(item => {
                const b = item.bounds;
                return [Math.round(b.left * 100) / 100, Math.round(b.top * 100) / 100,
                    Math.round(b.right * 100) / 100, Math.round(b.bottom * 100) / 100];
            }),
        };
    });
}

/** Load the seed SVG into costume 0 through the Code tab, then open the Costumes tab. */
async function seedPaintCostume(page, isRef) {
    await page.mouse.click(48, 74); // Code tab, canonical layout (verify_paint_tools.mjs:46).
    await page.waitForTimeout(200);
    await waitForFrames(page, 4);
    await page.evaluate(async ({ source, isRefBuild }) => {
        const vm = isRefBuild ? window.__vregGetVm?.() : window.vm;
        const target = vm.editingTarget;
        while (target.getCostumes().length > 1) {
            vm.deleteCostume(target.getCostumes().length - 1);
        }
        if (target.getCostumes().length === 0) throw new Error('The target has no costumes to replace');
        target.setCostume(0);
        await vm.updateSvg(0, source, 240, 180);
        vm.emitTargetsUpdate();
    }, { source: SEED_SVG, isRefBuild: isRef });
    await page.waitForTimeout(300);
    await waitForFrames(page, 5);
    await page.mouse.click(148, 74); // Costumes tab (verify_paint_tools.mjs:45).
    await page.waitForTimeout(400);
    await waitForFrames(page, 6);
}

/**
 * Poll screenshots until `probe(png)` reports `{done: true}`; returns the last probe value.
 * Every screenshot is a real capture, so a `done` value is by construction a painted state.
 */
async function waitForPixels(page, probe, { timeoutMs = 6000, intervalMs = 160, savePath = null } = {}) {
    const deadline = Date.now() + timeoutMs;
    let result = null;
    let png = null;
    for (;;) {
        png = await capturePngSafe(page, { timeout: 12000, savePath });
        result = probe(png) || { value: null, done: false };
        if (result.done || Date.now() >= deadline) break;
        await page.waitForTimeout(intervalMs);
    }
    return { ...result, png };
}

/** Poll the exported VM costume until `probe(signature)` reports `{done: true}`. */
async function waitForCostume(page, isRef, probe, { timeoutMs = 6000, intervalMs = 120 } = {}) {
    const deadline = Date.now() + timeoutMs;
    let signature = null;
    let result = null;
    for (;;) {
        signature = await paintCostumeSignature(page, isRef);
        result = probe(signature) || { value: null, done: false };
        if (result.done || Date.now() >= deadline) break;
        await page.waitForTimeout(intervalMs);
    }
    return { ...result, signature };
}

const px2 = value => (Number.isFinite(value) ? Math.round(value * 100) / 100 : null);

/**
 * Drive one build through the keyboard contract of
 * reference/scratch-paint/src/hocs/keyboard-shortcuts-hoc.jsx:53-70 plus the nudge tool
 * (helper/selection-tools/nudge-tool.js:6,28-31):
 *   ArrowRight            -> selection moves 1 / paper.view.zoom project px (0.5 default =>
 *                            2 project px = 1 screen px, helper/view.js:157-158)
 *   Shift+ArrowRight      -> NUDGE_MORE_MULTIPLIER = 15 => 15 screen px
 *   Delete                -> deleteSelection() drops the item (helper/selection.js:253-264)
 *   Ctrl/Cmd+Z            -> onUndo() restores it
 *   Escape                -> clearSelection() (helper/selection.js:140-143)
 *
 * The artboard and the shape are located from rendered pixels; the click point is the shape's own
 * centre. Every VM/canvas state is captured after the editor has already painted it.
 */
async function runPaintKeyboardCase(browser, url, { isRef, prefix }) {
    const { context, page, diag } = await openHost(browser, url, { isRef });
    const record = { build: isRef ? 'reference' : 'rustwarp', failures: [], steps: {} };
    try {
        await seedPaintCostume(page, isRef);
        // `s` = select mode (keyboard-shortcuts-hoc.jsx:23 VECTOR_KEYBINDINGS.s = Modes.SELECT).
        await page.keyboard.press('s');
        await page.waitForTimeout(150);
        await waitForFrames(page, 4);

        const located = await waitForPixels(page, png => {
            const shape = seedRedStats(png, PAINT_SCAN);
            return {
                value: { shape },
                done: Boolean(shape.bbox) && shape.bbox.w >= 60 && shape.bbox.h >= 40,
            };
        }, { timeoutMs: 15000, savePath: shot(`${prefix}-1-located`) });
        const shape = located.value.shape;
        if (!shape.bbox) {
            record.failures.push(isRef
                ? 'reference: seeded costume is not on the canvas'
                : 'rustwarp: seeded costume is not on the canvas');
            return record;
        }
        record.steps.located = { shape: shape.bbox, seedPixels: shape.matches };

        // Click the shape's own centre (never a fixed point) to select it.
        await page.mouse.click(shape.bbox.x + shape.bbox.w / 2, shape.bbox.y + shape.bbox.h / 2);
        await page.waitForTimeout(400);
        await waitForFrames(page, 4);

        const selected = await waitForPixels(page, png => {
            const guides = guideStats(png);
            return { value: { guides: guides.matches, guidesBbox: guides.bbox, shape: seedRedStats(png, PAINT_SCAN).bbox },
                done: guides.matches >= 100 };
        }, { timeoutMs: 4000, savePath: shot(`${prefix}-2-selected`) });
        const before = await waitForCostume(page, isRef, signature =>
            ({ value: signature, done: Boolean(signature?.bbox) }));
        const refSelected = isRef ? await paperState(page) : null;

        const guidesBefore = selected.value.guides;
        const paintedBefore = selected.value.shape;
        if (guidesBefore < 100) record.failures.push(`${record.build}: clicking the shape did not draw a selection box (${guidesBefore} guide px)`);
        if (!before.value?.bbox) record.failures.push(`${record.build}: VM costume has no ink after selecting the shape`);
        if (isRef && !(refSelected?.selectedCount >= 1)) {
            record.failures.push(`reference: paper has no selected item after the click (selectedCount=${refSelected?.selectedCount})`);
        }

        // Project -> screen mapping, derived from what the canvas painted: the exported costume's ink
        // box and the painted shape are the same rectangle, so their ratio is the canvas zoom and the
        // two together give the artboard's screen rect. At the canonical viewport both builds render
        // at 0.775 (reference `paper.view.zoom`), so the nudge is 1/0.775 = 1.29 project px.
        const costumeBox = before.value?.bbox;
        const zoom = costumeBox && paintedBefore && costumeBox.x1 > costumeBox.x0
            ? paintedBefore.w / (costumeBox.x1 - costumeBox.x0) : null;
        const zoomY = costumeBox && paintedBefore && costumeBox.y1 > costumeBox.y0
            ? paintedBefore.h / (costumeBox.y1 - costumeBox.y0) : null;
        const artboard = zoom && costumeBox ? {
            x: paintedBefore.x - costumeBox.x0 * zoom,
            y: paintedBefore.y - costumeBox.y0 * zoom,
            w: ART_BOARD.w * zoom,
            h: ART_BOARD.h * zoom,
        } : null;
        record.steps.calibration = { zoom: px2(zoom), zoomY: px2(zoomY), artboard, costumeBounds: costumeBox };
        record.steps.selected = {
            guides: guidesBefore,
            paintedShape: paintedBefore,
            costume: before.value,
            paper: refSelected,
        };
        if (!(zoom > 0.1)) {
            record.failures.push(`${record.build}: could not derive the canvas zoom from the painted shape (${px2(zoom)})`);
        } else {
            if (Math.abs(zoomY - zoom) > zoom * 0.05) {
                record.failures.push(`${record.build}: painted shape is ${paintedBefore.w}x${paintedBefore.h} but the costume ink is ${px2(costumeBox.x1 - costumeBox.x0)}x${px2(costumeBox.y1 - costumeBox.y0)} project px (uneven canvas scale)`);
            }
            if (!(artboard.w > 200 && artboard.w < 1280 && artboard.h > 150 && artboard.h < 720)) {
                record.failures.push(`${record.build}: derived artboard ${JSON.stringify(artboard)} is not a 960x720 project artboard on screen`);
            }
            if (isRef && refSelected?.zoom && Math.abs(refSelected.zoom - zoom) > 0.02) {
                record.failures.push(`reference: derived canvas zoom ${px2(zoom)} does not match paper.view.zoom ${refSelected.zoom}`);
            }
        }

        // --- ArrowRight: 1 screen px ---------------------------------------
        await page.keyboard.press('ArrowRight');
        const nudged = await waitForCostume(page, isRef, signature => {
            const moved = signature?.bbox && before.value?.bbox
                ? signature.bbox.x0 - before.value.bbox.x0 : null;
            return { value: { signature, movedX: moved }, done: Boolean(moved && moved > 0.4) };
        });
        const nudgedPainted = await waitForPixels(page, png => {
            const box = seedRedStats(png, PAINT_SCAN).bbox;
            const dx = box && paintedBefore ? box.x - paintedBefore.x : null;
            return { value: { shape: box, dx }, done: Boolean(dx && dx >= 1) };
        }, { timeoutMs: 4000, savePath: shot(`${prefix}-3-nudged`) });
        const nudgeVmDx = nudged.value?.movedX ?? null;
        const nudgePxDx = nudgedPainted.value?.dx ?? null;
        record.steps.nudge = {
            vmDeltaX: px2(nudgeVmDx),
            screenDeltaX: nudgePxDx,
            paper: isRef ? await paperState(page) : null,
        };
        if (!(nudgeVmDx > 0.4)) record.failures.push(`${record.build}: ArrowRight did not move the VM costume (vmDeltaX=${px2(nudgeVmDx)})`);
        if (!(nudgePxDx >= 1)) record.failures.push(`${record.build}: ArrowRight did not move the painted shape (screenDeltaX=${nudgePxDx})`);
        if (nudgePxDx > 4) record.failures.push(`${record.build}: ArrowRight moved ${nudgePxDx}px, expected 1 screen px`);
        if (zoom && !(Math.abs(nudgeVmDx - 1 / zoom) <= 0.15 / zoom)) {
            record.failures.push(`${record.build}: ArrowRight moved ${px2(nudgeVmDx)} project px, expected 1 / zoom = ${px2(1 / zoom)} (nudge-tool.js:28)`);
        }

        // --- Shift+ArrowRight: 15 screen px --------------------------------
        const afterNudgeBox = nudgedPainted.value.shape;
        await page.keyboard.down('Shift');
        await page.keyboard.press('ArrowRight');
        await page.keyboard.up('Shift');
        const shifted = await waitForCostume(page, isRef, signature => {
            const moved = signature?.bbox && nudged.value?.signature?.bbox
                ? signature.bbox.x0 - nudged.value.signature.bbox.x0 : null;
            return { value: { signature, movedX: moved }, done: Boolean(moved && moved > 6) };
        });
        const shiftedPainted = await waitForPixels(page, png => {
            const stats = seedRedStats(png, PAINT_SCAN);
            const dx = stats.bbox && afterNudgeBox ? stats.bbox.x - afterNudgeBox.x : null;
            return { value: { shape: stats.bbox, dx, red: stats.matches }, done: Boolean(dx && dx >= 10) };
        }, { timeoutMs: 4000, savePath: shot(`${prefix}-4-shifted`) });
        const shiftVmDx = shifted.value?.movedX ?? null;
        const shiftPxDx = shiftedPainted.value?.dx ?? null;
        const shiftRatio = nudgePxDx && shiftPxDx ? shiftPxDx / nudgePxDx : null;
        record.steps.shiftNudge = {
            vmDeltaX: px2(shiftVmDx),
            screenDeltaX: shiftPxDx,
            ratio: px2(shiftRatio),
            paper: isRef ? await paperState(page) : null,
        };
        if (!(shiftPxDx >= 10)) record.failures.push(`${record.build}: Shift+ArrowRight moved ${shiftPxDx}px, expected 15 screen px`);
        if (!(shiftRatio >= 10 && shiftRatio <= 20)) {
            record.failures.push(`${record.build}: Shift+ArrowRight is not NUDGE_MORE_MULTIPLIER=15x the plain nudge (ratio=${px2(shiftRatio)})`);
        }
        if (zoom && !(Math.abs(shiftVmDx - 15 / zoom) <= 0.3 / zoom)) {
            record.failures.push(`${record.build}: Shift+ArrowRight moved ${px2(shiftVmDx)} project px, expected 15 / zoom = ${px2(15 / zoom)} (nudge-tool.js:6)`);
        }
        if (isRef) {
            const paper = record.steps.shiftNudge.paper;
            const beforeBounds = refSelected?.bounds?.[0];
            const afterBounds = paper?.bounds?.[0];
            const paperZoom = paper?.zoom || zoom;
            if (!beforeBounds || !afterBounds) {
                record.failures.push('reference: paper lost the item while nudging');
            } else {
                const movedScreen = (afterBounds[0] - beforeBounds[0]) * paperZoom;
                const expected = nudgePxDx + shiftPxDx;
                if (Math.abs(movedScreen - expected) > 2) {
                    record.failures.push(`reference: paper item moved ${px2(afterBounds[0] - beforeBounds[0])} project px (${px2(movedScreen)} screen px), painted ${expected}px`);
                }
            }
        }

        // --- Delete: the shape disappears from the costume and the canvas ---
        const beforeDelete = shifted.value?.signature;
        await page.keyboard.press('Delete');
        const deleted = await waitForCostume(page, isRef, signature =>
            ({ value: signature, done: Boolean(signature) && signature.ink === 0 }));
        const deletedPainted = await waitForPixels(page, png => {
            const red = seedRedStats(png, PAINT_SCAN);
            return { value: { red: red.matches, bbox: red.bbox }, done: red.matches === 0 };
        }, { timeoutMs: 4000, savePath: shot(`${prefix}-5-deleted`) });
        record.steps.delete = {
            costumeInk: deleted.value?.ink ?? null,
            costumeBbox: deleted.value?.bbox ?? null,
            redPixels: deletedPainted.value.red,
            paper: isRef ? await paperState(page) : null,
        };
        if ((deleted.value?.ink ?? -1) !== 0) record.failures.push(`${record.build}: Delete left ${deleted.value?.ink} ink px in the VM costume`);
        if (deletedPainted.value.red !== 0) record.failures.push(`${record.build}: Delete left ${deletedPainted.value.red} painted shape px on the canvas`);
        // Paper keeps its own guide item in the active layer (bounds -240,-180..1200,900), so the
        // assertion is the shape leaving the layer: exactly one item fewer, in both builds.
        if (isRef) {
            const itemCountBefore = refSelected?.itemCount;
            const itemCountAfter = record.steps.delete.paper?.itemCount;
            if (!(itemCountBefore >= 1) || itemCountAfter !== itemCountBefore - 1) {
                record.failures.push(`reference: paper item count ${itemCountBefore} -> ${itemCountAfter} after Delete (expected one item fewer)`);
            }
        }

        // --- Ctrl/Cmd+Z: the shape comes back where it was ------------------
        await page.keyboard.press(`${modKey}+z`);
        const undone = await waitForCostume(page, isRef, signature =>
            ({ value: signature, done: Boolean(signature) && signature.ink > 0 }));
        const undonePainted = await waitForPixels(page, png => {
            const red = seedRedStats(png, PAINT_SCAN);
            return { value: { red: red.matches, bbox: red.bbox }, done: red.matches > 0 };
        }, { timeoutMs: 4000, savePath: shot(`${prefix}-6-undone`) });
        const restoredDx = beforeDelete?.bbox && undone.value?.bbox
            ? Math.abs(undone.value.bbox.x0 - beforeDelete.bbox.x0) : null;
        const restoredRedRatio = shiftedPainted.value.red
            ? undonePainted.value.red / shiftedPainted.value.red : null;
        record.steps.undo = {
            costumeBbox: undone.value?.bbox ?? null,
            restoredDeltaX: px2(restoredDx),
            redPixels: undonePainted.value.red,
            redRatio: px2(restoredRedRatio),
            paper: isRef ? await paperState(page) : null,
        };
        if (!(undone.value?.ink > 0)) record.failures.push(`${record.build}: Ctrl/Cmd+Z did not restore the deleted shape in the VM costume`);
        if (!(restoredDx !== null && restoredDx <= 2)) {
            record.failures.push(`${record.build}: undo restored the shape at a different position (dx=${px2(restoredDx)} project px, expected the pre-delete position)`);
        }
        if (!(restoredRedRatio > 0.85)) record.failures.push(`${record.build}: undo restored ${px2(restoredRedRatio)}x the painted shape pixel count`);
        if (isRef) {
            const itemCountBefore = refSelected?.itemCount;
            const itemCountAfter = record.steps.undo.paper?.itemCount;
            if (itemCountAfter !== itemCountBefore) {
                record.failures.push(`reference: paper item count ${itemCountBefore} -> ${itemCountAfter} after undo (expected the item back)`);
            }
        }

        // --- Escape: the selection goes away --------------------------------
        const restoredBox = undonePainted.value.bbox;
        await page.mouse.click(restoredBox.x + restoredBox.w / 2, restoredBox.y + restoredBox.h / 2);
        await page.waitForTimeout(400);
        await waitForFrames(page, 4);
        const reselected = await waitForPixels(page, png => {
            const guides = guideStats(png);
            return { value: guides.matches, done: guides.matches >= 100 };
        }, { timeoutMs: 4000, savePath: shot(`${prefix}-7-reselected`) });
        await page.keyboard.press('Escape');
        // Escape has to remove the selection overlay itself (box, handles, rotation arrow), not just
        // the item's highlight. RustWarp also paints a GUIDE-blue outline around a *hovered,
        // unselected* item (crates/rw-paint/src/canvas.rs:1858-1869), which TurboWarp's select tool
        // never draws, so the pointer is recorded over the shape and then moved off it: the hover
        // outline is kept as evidence and the assertion runs on the selection overlay only.
        const escapedHovering = await waitForPixels(page, png => {
            const guides = guideStats(png).matches;
            return { value: guides, done: guides <= reselected.value * 0.9 };
        }, { timeoutMs: 3000, savePath: shot(`${prefix}-8-escaped-hover`) });
        await page.mouse.move(shape.bbox.x - 20, shape.bbox.y - 20);
        const deselected = await waitForPixels(page, png => {
            const guides = guideStats(png).matches;
            return { value: guides, done: guides <= 30 };
        }, { timeoutMs: 3000, savePath: shot(`${prefix}-9-escaped`) });
        record.steps.escape = {
            guidesBefore: reselected.value,
            guidesHoveringShape: escapedHovering.value,
            guidesAfterMovingPointer: deselected.value,
            paper: isRef ? await paperState(page) : null,
        };
        if (!(reselected.value >= 100)) record.failures.push(`${record.build}: the shape could not be re-selected for the Escape step (${reselected.value} guide px)`);
        if (!(escapedHovering.value <= reselected.value * 0.9)) {
            record.failures.push(`${record.build}: Escape did not remove the selection box (${escapedHovering.value} of ${reselected.value} guide px)`);
        }
        if (deselected.value > Math.max(30, reselected.value * 0.1)) {
            record.failures.push(`${record.build}: the selection overlay is still painted after Escape (${deselected.value} of ${reselected.value} guide px)`);
        }
        if (isRef && (record.steps.escape.paper?.selectedCount ?? 1) !== 0) {
            record.failures.push(`reference: paper still has ${record.steps.escape.paper?.selectedCount} selected item(s) after Escape`);
        }

        record.pageErrors = diag.pageErrors;
        record.consoleErrors = diag.consoleErrors.filter(text => /paint|paper|svg|undo/i.test(text));
        record.pass = record.failures.length === 0;
        return record;
    } finally {
        await context.close();
    }
}

async function checkPaintKeyboard(browser, rwUrl, refUrl) {
    const id = 'vreg_16_paint_keyboard_actions';
    const title = 'Costume editor keyboard: ArrowRight nudges 1px (Shift 15x), Delete removes the shape, Ctrl/Cmd+Z restores it, Escape deselects — same VM costume and painted canvas as Reference TurboWarp';
    const failures = [];
    const details = {};

    const rw = await runPaintKeyboardCase(browser, rwUrl, { isRef: false, prefix: 'vreg16-rw' });
    const ref = await runPaintKeyboardCase(browser, refUrl, { isRef: true, prefix: 'vreg16-ref' });

    details.rustwarp = rw;
    details.reference = ref;
    failures.push(...rw.failures, ...ref.failures);

    // Cross-build: the painted canvas must move by the same amount in both editors. Only meaningful
    // once both builds reached the shape at all (an early "not on the canvas" return is already a
    // failure on its own).
    const bothLocated = Boolean(rw.steps.located && ref.steps.located);
    // Both canvases must render the 960x720 artboard at the same zoom; the nudge sizes and the
    // painted deltas below are derived from it.
    const zoomRw = rw.steps.calibration?.zoom;
    const zoomRef = ref.steps.calibration?.zoom;
    details.canvasZoom = { rustwarp: zoomRw, reference: zoomRef };
    if (bothLocated && Number.isFinite(zoomRw) && Number.isFinite(zoomRef) && Math.abs(zoomRw - zoomRef) > 0.02) {
        failures.push(`canvas zoom: rustwarp ${zoomRw} vs reference ${zoomRef}`);
    }
    const compareScreen = (step, tolerance, label) => {
        if (!bothLocated) return;
        const a = rw.steps[step]?.screenDeltaX;
        const b = ref.steps[step]?.screenDeltaX;
        if (!Number.isFinite(a) || !Number.isFinite(b)) {
            failures.push(`${label}: no painted delta to compare (rustwarp=${a}, reference=${b})`);
            return;
        }
        if (Math.abs(a - b) > tolerance) {
            failures.push(`${label}: rustwarp moved ${a}px, reference moved ${b}px`);
        }
    };
    compareScreen('nudge', 1, 'ArrowRight painted delta');
    compareScreen('shiftNudge', 2, 'Shift+ArrowRight painted delta');
    const vmCompare = (step, tolerance, label) => {
        if (!bothLocated) return;
        const a = rw.steps[step]?.vmDeltaX;
        const b = ref.steps[step]?.vmDeltaX;
        if (!Number.isFinite(a) || !Number.isFinite(b)) {
            failures.push(`${label}: no VM costume delta to compare (rustwarp=${a}, reference=${b})`);
            return;
        }
        if (Math.abs(a - b) > tolerance) {
            failures.push(`${label}: rustwarp VM moved ${a} project px, reference ${b} project px`);
        }
    };
    vmCompare('nudge', 1, 'ArrowRight VM costume delta');
    vmCompare('shiftNudge', 2, 'Shift+ArrowRight VM costume delta');

    // Restored geometry after undo has to agree between the builds as well.
    const rwRestored = rw.steps.undo?.costumeBbox;
    const refRestored = ref.steps.undo?.costumeBbox;
    if (bothLocated && !rwRestored && !refRestored) {
        failures.push('undo: neither build restored costume ink');
    } else if (bothLocated && (!rwRestored || !refRestored)) {
        failures.push(`undo: one build restored no costume ink (rustwarp=${JSON.stringify(rwRestored)}, reference=${JSON.stringify(refRestored)})`);
    } else if (rwRestored && refRestored) {
        const diff = Math.max(...['x0', 'y0', 'x1', 'y1'].map(k => Math.abs(rwRestored[k] - refRestored[k])));
        details.undoBboxDiff = px2(diff);
        if (diff > 6) failures.push(`undo: restored costume bounds differ by ${px2(diff)} project px (rustwarp=${JSON.stringify(rwRestored)}, reference=${JSON.stringify(refRestored)})`);
    }

    details.pageErrors = { rustwarp: rw.pageErrors || [], reference: ref.pageErrors || [] };
    return checkResult(id, title, failures.length === 0, details, failures.join('; '));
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

    const browser = await chromium.launch(getChromiumLaunchOptions());
    const checks = [];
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
                    await run('vreg_16_paint_keyboard_actions', () => checkPaintKeyboard(browser, rwUrl, refUrl));
                });
            } else {
                await run('vreg_1_block_field_commit', () => checkBlockFieldInput(browser, rwUrl));
                await run('vreg_2_ask_prompt_focus_enter', () => checkAskPrompt(browser, rwUrl));
                await run('vreg_3_block_dropdown_plain', () => checkPlainDropdown(browser, rwUrl));
                await run('vreg_6_find_bar_flag_green_min_height', () => checkFindBar(browser, rwUrl));
                await run('vreg_8_locale_live_switch', () => checkLocaleLiveSwitch(browser, rwUrl));
                await run('vreg_9_selected_shape_screenshot', () => checkSelectedShapeScreenshot(browser, rwUrl));
                await run('vreg_11_no_extra_menu_animation', () => checkNoExtraAnimations(browser, rwUrl));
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
