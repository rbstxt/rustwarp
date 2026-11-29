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
//       Verify Extras (b4) on integration dde28c3.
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
    installTelemetryScript,
    scanRegion,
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
 */
async function checkBlockCountLabel(browser, rwUrl, refUrl) {
    const id = 'vreg_10_block_count_label';
    const title = 'block-count label: `N blocks` / `N ブロック` plural form, 8px after the Feedback button, matching Reference TurboWarp (light + dark, en + ja)';
    const addons = { ...DISABLED_ADDONS, 'block-count': { enabled: true } };
    // The span ends where the Feedback item ends (~992px); the account-info group starts at 1272px.
    // Capture from the tail of the Feedback button to the trailing edge so a misplaced label shows.
    const REGION = { x: 960, y: 0, w: 320, h: 48 };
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
                await clearTextTelemetry(rw.page);
                // Park the pointer off the bar and repaint once so telemetry holds the settled frame.
                await rw.page.mouse.move(640, 401);
                await waitForFrames(rw.page, 6);
                rwPng = await capturePngSafe(rw.page, { savePath: shot(`vreg10_${locale}_${theme}_rw`) });
                const tel = await getTextTelemetry(rw.page);
                rwTexts = [...tel.fillTexts, ...tel.measureTexts].map(t => t.text);
                details[key] = { rwPageErrors: rw.diag.pageErrors };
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

            // 3. Pixels in the menu-bar band where the span lives match the reference.
            const diff = diffRegion(refPng, rwPng, REGION, 18);
            details[key].diff = { pct: Number((diff.ratio * 100).toFixed(2)), changed: diff.changed };
            // The account-info group and the Feedback tail carry independent differences; the band
            // around the span is the assertion. Structural floor as in check 7.
            if (diff.ratio > 0.12) {
                failures.push(`${key}: menu-bar band ${(diff.ratio * 100).toFixed(2)}% > 12% (${diff.changed}px in ${REGION.w}x${REGION.h})`);
            }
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
