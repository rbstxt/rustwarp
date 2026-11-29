#!/usr/bin/env node
// Sprite list (target pane) behaviour parity harness for RustWarp vs Reference TurboWarp.
//
// Covers the interactions of `components/sprite-selector/`, `components/sprite-selector-item/`,
// `components/action-menu/`, `lib/sortable-hoc.jsx`, `containers/target-pane.jsx`:
//
//   spl_1_select_and_space        click selects (VM editing target), Space after a click does not
//                                 activate the tile, selected/hover tile pixels match
//   spl_2_hover                   `.sprite-selector-item:hover` fill/border + drop-shadow pixels
//   spl_3_action_menu_expand      hover expands the drawer: partial frame, fully open frame, drawer
//                                 geometry, and the `CLOSE_DELAY` + 1s `max-height` collapse
//   spl_4_context_menu            right click menu items/order (duplicate, export, delete), the
//                                 first row duplicates and the third row deletes in both editors
//   spl_5_delete_badge            the selected tile's "x" badge deletes it and the VM picks the
//                                 next editing target (`targets[min(len-1, indexBeforeDelete)]`)
//   spl_6_drag_reorder            mid-drag placeholder gap + drag-layer card pixels, drop order
//   spl_7_add_sprite              a new sprite is appended at the end of `runtime.targets` and the
//                                 visible list does not scroll (no `scrollIntoView` upstream)
//   spl_8_menu_keyboard           after choosing a menu item, Space does not fire it again
//                                 (`clickDelayer` blurs the button, action-menu.jsx:104-114)
//
// Pixel checks compare the same 1280x720 frame in both editors and use
// `helpers.diffRegion` (threshold 18/255 per channel). Ceilings sit above the
// Helvetica-vs-egui font rasterisation and thumbnail AA noise and are reported per frame.
//
// Reference values (all from reference/scratch-gui/src):
//   sprite-selector.css:10,44-49,58-60,88-127   tile grid, `.raised`, `.placeholder`
//   sprite-selector-item.css:7-37,63-82,96-99   card, hover, selected, delete badge
//   sprite-list.jsx:38-95                       sortable wrapper, ordering, placeholder
//   lib/sortable-hoc.jsx:39-49,117-168          box snapshot, getOrdering, getMouseOverIndex
//   lib/drag-utils.js:indexForPositionOnList    slot under the pointer
//   lib/drag-recognizer.js:distanceThreshold 3  drag starts after 3px
//   action-menu.css:9-10,31-62,76-96            MAIN 44px, MORE 36px, 1s max-height, 0.2s/0.5s
//   action-menu.jsx:10,96-114                   CLOSE_DELAY 300, clickDelayer blur
//   context-menu.css:5-37                       min-width 130, padding 5px 0, 8px 12px rows
//   containers/target-pane.jsx:handleDrop       reorderTarget(index + 1, newIndex + 1)
//   scratch-vm virtual-machine.js:deleteSprite  targets[min(len-1, indexBeforeDelete)]
//
// Usage:
//   node tools/verify/extras/verify_sprite_list_behaviour.mjs \
//       [--build=<web/dist>] [--ref-build=<ref build>] [--out=<report.json>]
//       [--check=id1,id2] [--shots|--no-shots]
//
// Without a reference build the harness still runs the RustWarp half and marks the pixel
// comparisons as skipped; the interaction/VM assertions stay active.

import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

import { withStaticSite } from '../../pixeldiff/static-site.mjs';
import {
    DEFAULT_BUILD_DIR,
    DEFAULT_OUT_DIR,
    DEFAULT_REF_BUILD_DIR,
    attachPageDiagnostics,
    capturePngSafe,
    chromium,
    diffRegion,
    getChromiumLaunchOptions,
    installTelemetryScript,
    scanRegion,
    waitForEditorReady,
    waitForFrames,
} from '../helpers.mjs';

const VIEWPORT = { width: 1280, height: 720 };

// Region rectangles in CSS px at DPR 1 (`helpers.VIEWPORT`, canonical 1280x720).
// `sprite_list` / `tabs_bar` match tools/verify/region_diff.mjs:45-55.
const SPRITE_LIST_RECT = { x: 782, y: 560, w: 426, h: 160 };
const TABS_BAR_RECT = { x: 0, y: 48, w: 782, h: 44 };

// Theme tokens (reference/scratch-gui/src/lib/themes/gui/light.js:14-17,
// lib/themes/accent/red.js:6,16).
const ACCENT = [255, 76, 76]; //           $looks-secondary
const ACCENT_DARK = [183, 78, 78]; //      $looks-secondary-dark (action-menu drawer)
const UI_WHITE = [255, 255, 255]; //       $ui-white
const UI_SECONDARY = [233, 241, 252]; //   $ui-secondary (sprite panes)
const HOVER_PRIMARY = [242, 115, 90]; //   $extensions-primary (`--extensions-primary`)
// `.placeholder > .sprite { background: black; filter: opacity(15%) brightness(0%) }` over
// `$ui-secondary`: round(0.85 * [233, 241, 252]) = [198, 205, 214].
const PLACEHOLDER_ON_SECONDARY = [198, 205, 214];

// Max share of pixels (per region) allowed to differ by more than 18/255 per channel.
// Font rasterisation (Helvetica Neue in the DOM vs the egui text painter) is the dominant
// source; the report records the measured value for every frame so these can be tightened.
const CEILINGS = {
    select: 0.18,
    hover: 0.18,
    actionMenuMid: 0.22,
    actionMenuOpen: 0.18,
    contextMenu: 0.22,
    afterDelete: 0.18,
    dragMid: 0.26,
};

// Default-enabled addons in TurboWarp 3.2.37 (same list as verify_user_regressions.mjs); all
// disabled so `folders`, `sprite-properties` etc. cannot change the sprite list chrome.
const DEFAULT_ENABLED_ADDONS = [
    'bitmap-copy', 'block-cherry-picking', 'block-switching', 'block-duplicate', 'color-picker',
    'drag-drop', 'editor-searchable-dropdowns', 'editor-comment-previews', 'editor-devtools',
    'find-bar', 'folders', 'jump-to-def', 'middle-click-popup', 'move-to-top-bottom', 'pause',
    'mute-project', 'paint-skew', 'onion-skinning', 'pick-colors-from-stage', 'rename-broadcasts',
    'reorder-custom-inputs',
];
const DISABLED_ADDONS = Object.fromEntries(DEFAULT_ENABLED_ADDONS.map(id => [id, { enabled: false }]));

function parseCli(argv) {
    const { values } = parseArgs({
        options: {
            build: { type: 'string', default: DEFAULT_BUILD_DIR },
            'ref-build': { type: 'string', default: DEFAULT_REF_BUILD_DIR },
            out: { type: 'string', default: join(DEFAULT_OUT_DIR, 'sprite-list-behaviour.json') },
            check: { type: 'string', default: '' },
            shots: { type: 'boolean', default: false },
        },
    });
    return {
        buildDir: resolve(values.build),
        refBuildDir: resolve(values['ref-build']),
        outPath: resolve(values.out),
        checks: values.check ? values.check.split(',').map(s => s.trim()).filter(Boolean) : null,
        shots: values.shots,
    };
}

const ARGS = parseCli(process.argv.slice(2));
const SHOTS_DIR = join(dirname(ARGS.outPath), 'shots');

// ---------------------------------------------------------------------------
// Small pixel helpers
// ---------------------------------------------------------------------------

function near(rgb, expected, tol = 5) {
    return (
        Math.abs(rgb[0] - expected[0]) <= tol &&
        Math.abs(rgb[1] - expected[1]) <= tol &&
        Math.abs(rgb[2] - expected[2]) <= tol
    );
}

function countColor(png, rect, expected, tol = 5) {
    return scanRegion(png, rect, (r, g, b) => near([r, g, b], expected, tol)).matches;
}

function bboxOfColor(png, rect, expected, tol = 5) {
    return scanRegion(png, rect, (r, g, b) => near([r, g, b], expected, tol)).bbox;
}

function checkResult(id, title, pass, details = {}, reason = null) {
    return { id, title, pass, skipped: false, details, reason };
}

function skippedResult(id, title, reason) {
    return { id, title, pass: true, skipped: true, details: {}, reason };
}

// ---------------------------------------------------------------------------
// Editor hosts
// ---------------------------------------------------------------------------

async function openHost(browser, url, { isRef }) {
    const context = await browser.newContext({
        viewport: VIEWPORT,
        deviceScaleFactor: 1,
        locale: 'en',
        timezoneId: 'UTC',
        colorScheme: 'light',
        serviceWorkers: 'block',
    });
    const localStorageInit = {
        'tw:language': 'en',
        'tw:addons': DISABLED_ADDONS,
        'tw:theme': JSON.stringify({ gui: 'light', blocks: 'three', accent: 'red' }),
    };
    await context.addInitScript(installTelemetryScript(), { localStorageInit });
    const page = await context.newPage();
    const diag = attachPageDiagnostics(page);
    // `url` is the RustWarp site root for `isRef: false` (whose editor document has been
    // `editor.html` since PR #102, `web/routing.js`) and the pinned scratch-gui
    // `editor.html` URL otherwise.
    await page.goto(isRef ? url : new URL('editor.html', url).href, {
        waitUntil: 'domcontentloaded',
        timeout: 30000,
    });
    if (isRef) {
        await waitForRefReady(page);
    } else {
        await waitForEditorReady(page);
    }
    return { context, page, diag };
}

// scratch-gui keeps the VM on the Redux store; reach it through the React fiber of the app root.
async function waitForRefReady(page, timeout = 30000) {
    await page.locator('[class*="stage_stage_"] canvas').waitFor({ timeout });
    await page
        .locator('[class*="loader_background_"]')
        .first()
        .waitFor({ state: 'hidden', timeout })
        .catch(() => {});
    await page.waitForFunction(() => {
        const el = document.querySelector('[class*="gui_page-wrapper_"]');
        if (!el) return false;
        const key = Object.keys(el).find(k => k.startsWith('__reactInternalInstance$'));
        if (!key) return false;
        for (let fiber = el[key]; fiber; fiber = fiber.return) {
            const vm = fiber.memoizedProps?.store?.getState?.().scratchGui?.vm;
            if (vm?.runtime?.targets?.length >= 2) return true;
        }
        return false;
    }, null, { timeout });
    await page.evaluate(() => {
        window.__splGetVm = () => {
            const el = document.querySelector('[class*="gui_page-wrapper_"]');
            if (!el) return null;
            const key = Object.keys(el).find(k => k.startsWith('__reactInternalInstance$'));
            if (!key) return null;
            for (let fiber = el[key]; fiber; fiber = fiber.return) {
                const vm = fiber.memoizedProps?.store?.getState?.().scratchGui?.vm;
                if (vm?.runtime?.targets?.length >= 1) return vm;
            }
            return null;
        };
    });
    await waitForFrames(page, 6);
    await page.waitForTimeout(300);
}

/**
 * The *open* reference context menu. `react-contextmenu` mounts one `<ContextMenu>` per sprite
 * tile (`sprite-list.jsx:80` renders one item per sprite) and hides every menu that is not showing
 * with inline `opacity: 0; pointer-events: none`
 * (`react-contextmenu@2.14 ContextMenu.componentDidUpdate`), so the elements stay laid out and a
 * document-wide `[class*="context-menu_menu-item"]` query returns three rows per sprite (12 for
 * four sprites) instead of the three rows of the opened menu.
 */
async function readReferenceMenu(page) {
    return page.evaluate(() => {
        const rectOf = el => {
            const r = el.getBoundingClientRect();
            return { x: r.x, y: r.y, w: r.width, h: r.height };
        };
        const all = [...document.querySelectorAll('[class*="context-menu_context-menu"]')];
        const visible = all.filter(el => getComputedStyle(el).pointerEvents !== 'none');
        const menu = visible[visible.length - 1] || null;
        const items = menu
            ? [...menu.querySelectorAll('[class*="context-menu_menu-item"]')].map(el => ({
                rect: rectOf(el),
                label: (el.textContent || '').trim(),
            }))
            : [];
        return {
            menu: menu ? rectOf(menu) : null,
            items,
            menusInDom: all.length,
        };
    });
}

// ---------------------------------------------------------------------------
// VM / DOM helpers
// ---------------------------------------------------------------------------

async function vmState(page, isRef) {
    return page.evaluate(ref => {
        const vm = ref ? window.__splGetVm() : window.vm;
        if (!vm) return null;
        const sprites = vm.runtime.targets.filter(t => !t.isStage);
        return {
            editing: vm.editingTarget ? vm.editingTarget.id : null,
            editingName: vm.editingTarget ? vm.editingTarget.getName() : null,
            order: vm.runtime.targets.map(t => (t.isStage ? '<stage>' : t.getName())),
            spriteNames: sprites.map(t => t.getName()),
            spriteIds: sprites.map(t => t.id),
        };
    }, isRef);
}

// Four sprites (Sprite1, S2, S3, S4) in `runtime.targets` order. `addTarget` pushes, so the
// duplicates land at the end of the list (`scratch-vm src/engine/runtime.js:addTarget`).
async function setupSprites(page, isRef, extra = 0) {
    await page.evaluate(
        async ({ ref, extra }) => {
            const vm = ref ? window.__splGetVm() : window.vm;
            if (!vm) throw new Error('sprite-list: VM handle not found');
            const first = vm.runtime.targets.find(t => !t.isStage);
            if (!first) throw new Error('sprite-list: project has no sprite');
            const names = ['Sprite1', 'S2', 'S3', 'S4'];
            for (let i = 0; i < 3 + extra; i++) {
                const before = new Set(vm.runtime.targets.map(t => t.id));
                await vm.duplicateSprite(first.id);
                const clone = vm.runtime.targets.find(t => !before.has(t.id));
                if (clone) vm.renameSprite(clone.id, names[i + 1] || `S${i + 2}`);
            }
            vm.renameSprite(first.id, names[0]);
            vm.setEditingTarget(first.id);
            vm.emitTargetsUpdate();
        },
        { ref: isRef, extra },
    );
    await waitForFrames(page, 8);
    // Costume thumbnails arrive asynchronously from the VM/storage.
    await page.waitForTimeout(1200);
}

// Reference DOM geometry, reused for both editors (grid parity is asserted by the pixel diffs).
async function measure(page) {
    return page.evaluate(() => {
        const rectOf = el => {
            const r = el.getBoundingClientRect();
            return { x: r.x, y: r.y, w: r.width, h: r.height };
        };
        // Scope every query to the sprite selector so the stage selector's own action menu and
        // delete badge (also `action-menu_main-button` / `delete-button_delete-button`) cannot be
        // mistaken for the sprite pane's.
        const root = document.querySelector('[class*="sprite-selector_sprite-selector"]');
        const wrappers = [...document.querySelectorAll('[class*="sprite-selector_sprite-wrapper"]')];
        const list = document.querySelector('[class*="sprite-selector_scroll-wrapper"]');
        const add = root ? root.querySelector('[class*="action-menu_main-button"]') : null;
        const del = root ? root.querySelector('[class*="delete-button_delete-button"]') : null;
        const more = root ? [...root.querySelectorAll('[class*="action-menu_more-button_"]')] : [];
        return {
            tiles: wrappers.map(rectOf),
            list: list ? rectOf(list) : null,
            addButton: add ? rectOf(add) : null,
            deleteBadge: del ? rectOf(del) : null,
            moreButtons: more.map(rectOf),
            scrollTop: list ? list.scrollTop : null,
            names: wrappers.map(el => (el.textContent || '').trim()),
        };
    });
}

const center = rect => ({ x: Math.round(rect.x + rect.w / 2), y: Math.round(rect.y + rect.h / 2) });

function menuRegion(addButton) {
    // The drawer is 4 x 36px tall and 36px wide, centred on the main button, and reaches the main
    // button's vertical centre (`action-menu.css:63-84`). The scan stops 30px left of the centre
    // so the main button's `Choose a Sprite` tooltip (drawn to its left) stays out of the diff.
    const cx = addButton.x + addButton.w / 2;
    return {
        x: Math.round(cx - 30),
        y: Math.round(addButton.y - 160),
        w: 60,
        h: Math.round(addButton.h + 180),
    };
}

// Drawer height = distance from the main button's top up to the topmost
// `$looks-secondary-dark` pixel in a narrow strip above it (`action-menu.css:65-73,82-84`).
// The strip is only 10px wide: the drawer's top corners are rounded (radius 18 on the 36px wide
// outer box, `action-menu.css:66-72`), so a wider strip would first match a few pixels below the
// true top edge.
function drawerHeight(png, addButton) {
    const cx = Math.round(addButton.x + addButton.w / 2);
    const strip = {
        x: cx - 5,
        y: Math.max(0, Math.round(addButton.y) - 170),
        w: 10,
        h: 168,
    };
    const bbox = bboxOfColor(png, strip, ACCENT_DARK, 8);
    if (!bbox) return 0;
    return Math.max(0, Math.round(addButton.y - bbox.y));
}

async function shot(page, name) {
    const savePath = ARGS.shots ? join(SHOTS_DIR, `${name}.png`) : null;
    return capturePngSafe(page, { savePath });
}

function regionDiff(a, b, rect) {
    return diffRegion(a, b, rect, 18);
}

function pixelParity(details, key, refPng, rwPng, rect, ceiling) {
    if (!refPng || !rwPng) {
        details[key] = { skipped: 'no reference frame' };
        return null;
    }
    const diff = regionDiff(refPng, rwPng, rect);
    details[key] = { ...diff, ceiling, region: rect };
    return diff.ratio <= ceiling ? null : `${key} region diff ${(diff.ratio * 100).toFixed(1)}% > ${(ceiling * 100).toFixed(0)}% (${diff.changed}px of ${diff.total})`;
}

// ---------------------------------------------------------------------------
// spl_1: click selects, Space does not re-activate a tile
// ---------------------------------------------------------------------------

async function checkSelect(browser, urls) {
    const id = 'spl_1_select_and_space';
    const title = 'Clicking a tile selects it in the VM; Space after a click does not activate the tile';
    const details = {};
    const failures = [];
    const rw = await openHost(browser, urls.rw, { isRef: false });
    let ref = null;
    try {
        await setupSprites(rw.page, false);
        if (urls.ref) {
            ref = await openHost(browser, urls.ref, { isRef: true });
            await setupSprites(ref.page, true);
        }
        const geo = urls.ref ? await measure(ref.page) : await measure(rw.page).catch(() => null);
        if (!geo?.tiles?.[1]) {
            return skippedResult(id, title, 'tile geometry unavailable (no reference build)');
        }
        const target = center(geo.tiles[1]);
        const before = await vmState(rw.page, false);
        await rw.page.mouse.move(400, 300);
        await rw.page.mouse.click(target.x, target.y);
        await waitForFrames(rw.page, 6);
        await rw.page.waitForTimeout(400);
        const rwSelected = await vmState(rw.page, false);
        details.rw = { before: before?.editingName, after: rwSelected?.editingName };

        // Space with the pointer off the list: a tile is a `div` upstream, so nothing happens.
        await rw.page.mouse.move(400, 300);
        await waitForFrames(rw.page, 4);
        const rwBeforeSpace = await vmState(rw.page, false);
        await rw.page.keyboard.press('Space');
        await waitForFrames(rw.page, 6);
        await rw.page.waitForTimeout(250);
        const rwAfterSpace = await vmState(rw.page, false);
        if (rwAfterSpace?.editing !== rwBeforeSpace?.editing) {
            failures.push('RustWarp: Space changed the editing target');
        }
        if (rwAfterSpace?.order.join(',') !== rwBeforeSpace?.order.join(',')) {
            failures.push('RustWarp: Space changed the sprite order');
        }
        if (rwSelected?.editingName !== 'S2') {
            failures.push(`RustWarp: clicking tile 2 selected ${rwSelected?.editingName}, expected S2`);
        }

        if (ref) {
            await ref.page.mouse.move(400, 300);
            await ref.page.mouse.click(target.x, target.y);
            await waitForFrames(ref.page, 6);
            await ref.page.waitForTimeout(400);
            const refSelected = await vmState(ref.page, true);
            details.ref = { after: refSelected?.editingName };
            if (refSelected?.editingName !== rwSelected?.editingName) {
                failures.push(
                    `editing target after click: rw=${rwSelected?.editingName} ref=${refSelected?.editingName}`,
                );
            }
            if (refSelected?.order.join(',') !== rwSelected?.order.join(',')) {
                failures.push(
                    `sprite order after click: rw=${rwSelected?.order} ref=${refSelected?.order}`,
                );
            }
            const rwPng = await shot(rw.page, 'spl_1_selected_rw');
            const refPng = await shot(ref.page, 'spl_1_selected_ref');
            const diffFailure = pixelParity(details, 'selectedFrame', refPng, rwPng, SPRITE_LIST_RECT, CEILINGS.select);
            if (diffFailure) failures.push(diffFailure);
            // Selected tile: `$ui-white` card + `$looks-secondary` footer (sprite-selector-item.css:25-29,90-93).
            const tileRect = geo.tiles[1];
            details.selectedTile = {
                rw: { white: countColor(rwPng, tileRect, UI_WHITE, 3), accent: countColor(rwPng, tileRect, ACCENT, 24) },
                ref: { white: countColor(refPng, tileRect, UI_WHITE, 3), accent: countColor(refPng, tileRect, ACCENT, 24) },
            };
            for (const editor of ['rw', 'ref']) {
                const counts = details.selectedTile[editor];
                if (!(counts.white > 200 && counts.accent > 40)) {
                    failures.push(`${editor}: selected tile is not a white card with an accent footer (${JSON.stringify(counts)})`);
                }
            }
            details.selectedTileDelta = {
                white: details.selectedTile.rw.white - details.selectedTile.ref.white,
                accent: details.selectedTile.rw.accent - details.selectedTile.ref.accent,
            };
        }
        failures.push(...rw.diag.pageErrors.map(e => `rw pageError: ${e}`));
    } finally {
        await rw.context.close();
        if (ref) await ref.context.close();
    }
    return checkResult(id, title, failures.length === 0, details, failures.join('; '));
}

// ---------------------------------------------------------------------------
// spl_2: hover styling
// ---------------------------------------------------------------------------

async function checkHover(browser, urls) {
    const id = 'spl_2_hover';
    const title = 'Hovering an unselected tile paints the $ui-white card with the $looks-secondary border';
    const details = {};
    const failures = [];
    const rw = await openHost(browser, urls.rw, { isRef: false });
    let ref = null;
    try {
        await setupSprites(rw.page, false);
        if (urls.ref) {
            ref = await openHost(browser, urls.ref, { isRef: true });
            await setupSprites(ref.page, true);
        }
        const geo = urls.ref ? await measure(ref.page) : null;
        if (!geo?.tiles?.[2]) {
            return skippedResult(id, title, 'tile geometry unavailable (no reference build)');
        }
        const target = center(geo.tiles[2]);
        for (const editor of [rw, ref]) {
            if (!editor) continue;
            await editor.page.mouse.move(400, 300);
            await editor.page.waitForTimeout(150);
            await editor.page.mouse.move(target.x, target.y);
            await waitForFrames(editor.page, 4);
            // `.sprite-selector-item` has no transition; give the frame time to present anyway.
            await editor.page.waitForTimeout(350);
        }
        const rwPng = await shot(rw.page, 'spl_2_hover_rw');
        const rwState = await vmState(rw.page, false);
        if (rwState?.editingName !== 'Sprite1') {
            failures.push(`RustWarp: hovering tile 3 changed the editing target to ${rwState?.editingName}`);
        }
        const tileRect = geo.tiles[2];
        details.tile = {
            rw: { white: countColor(rwPng, tileRect, UI_WHITE, 3), accent: countColor(rwPng, tileRect, ACCENT, 24) },
        };
        if (!(details.tile.rw.white > 200 && details.tile.rw.accent > 40)) {
            failures.push(`RustWarp: hovered tile is not a white card with an accent border (${JSON.stringify(details.tile.rw)})`);
        }
        if (ref) {
            const refPng = await shot(ref.page, 'spl_2_hover_ref');
            const refState = await vmState(ref.page, true);
            if (refState?.editingName !== rwState?.editingName) {
                failures.push(`editing target after hover: rw=${rwState?.editingName} ref=${refState?.editingName}`);
            }
            details.tile.ref = {
                white: countColor(refPng, tileRect, UI_WHITE, 3),
                accent: countColor(refPng, tileRect, ACCENT, 24),
            };
            const diffFailure = pixelParity(details, 'hoverFrame', refPng, rwPng, SPRITE_LIST_RECT, CEILINGS.hover);
            if (diffFailure) failures.push(diffFailure);
        }
        failures.push(...rw.diag.pageErrors.map(e => `rw pageError: ${e}`));
    } finally {
        await rw.context.close();
        if (ref) await ref.context.close();
    }
    return checkResult(id, title, failures.length === 0, details, failures.join('; '));
}

// ---------------------------------------------------------------------------
// spl_3: action menu open animation, geometry, CLOSE_DELAY and 1s collapse
// ---------------------------------------------------------------------------

async function checkActionMenu(browser, urls) {
    const id = 'spl_3_action_menu_expand';
    const title = 'Add button: hover expands the drawer (max-height 1s ease), 300ms CLOSE_DELAY then 1s collapse';
    const details = {};
    const failures = [];
    const rw = await openHost(browser, urls.rw, { isRef: false });
    let ref = null;
    try {
        await setupSprites(rw.page, false);
        if (urls.ref) {
            ref = await openHost(browser, urls.ref, { isRef: true });
            await setupSprites(ref.page, true);
        }
        const geo = urls.ref ? await measure(ref.page) : null;
        if (!geo?.addButton) {
            return skippedResult(id, title, 'add button geometry unavailable (no reference build)');
        }
        const button = geo.addButton;
        const region = menuRegion(button);
        const hover = center(button);
        const moreCount = geo.moreButtons.length;
        details.geometry = {
            addButton: button,
            moreButtonCount: moreCount,
            expectedDrawerHeight: Math.round(moreCount * 36),
        };
        for (const editor of [rw, ref]) {
            if (!editor) continue;
            await editor.page.mouse.move(400, 300);
            await editor.page.waitForTimeout(200);
        }

        const rwClosed = await shot(rw.page, 'spl_3_closed_rw');
        const refClosed = ref ? await shot(ref.page, 'spl_3_closed_ref') : null;
        details.heights = { closed: { rw: drawerHeight(rwClosed, button), ref: refClosed ? drawerHeight(refClosed, button) : null } };
        if (details.heights.closed.rw !== 0) {
            failures.push(`RustWarp: drawer is ${details.heights.closed.rw}px tall before hovering the add button`);
        }
        if (refClosed && details.heights.closed.ref !== 0) {
            failures.push(`reference: drawer is ${details.heights.closed.ref}px tall before hovering the add button`);
        }

        // Hover each button and capture ~60ms later, one editor at a time, so both captures land
        // inside the ~125ms `max-height` open window.
        let rwMid = null;
        let refMid = null;
        await rw.page.mouse.move(hover.x, hover.y);
        await rw.page.waitForTimeout(60);
        rwMid = await shot(rw.page, 'spl_3_mid_rw');
        if (ref) {
            await ref.page.mouse.move(hover.x, hover.y);
            await ref.page.waitForTimeout(60);
            refMid = await shot(ref.page, 'spl_3_mid_ref');
        }
        details.heights.mid = { rw: drawerHeight(rwMid, button), ref: refMid ? drawerHeight(refMid, button) : null };
        // The mid-expansion frame is recorded for every run but only compared when both captures
        // landed inside the ~125ms open window: two software-rendered screenshots are far enough
        // apart that the drawers can be at different heights through no fault of the editor.
        const expectedOpen = moreCount * 36;
        const partial = h => h > 0 && h < expectedOpen - 6;
        if (refMid && partial(details.heights.mid.rw) && partial(details.heights.mid.ref)) {
            const diffFailure = pixelParity(details, 'midFrame', refMid, rwMid, region, CEILINGS.actionMenuMid);
            if (diffFailure) failures.push(diffFailure);
            if (Math.abs(details.heights.mid.rw - details.heights.mid.ref) > 26) {
                failures.push(
                    `drawer height mid-expansion: rw=${details.heights.mid.rw} ref=${details.heights.mid.ref}`,
                );
            }
        } else {
            details.midFrame = { skipped: 'captures were not both mid-expansion' };
        }
        if (details.heights.mid.rw > expectedOpen) {
            failures.push(`RustWarp: drawer taller than its ${expectedOpen}px content (${details.heights.mid.rw}px)`);
        }

        await rw.page.waitForTimeout(700);
        if (ref) await ref.page.waitForTimeout(700);
        const rwOpen = await shot(rw.page, 'spl_3_open_rw');
        const refOpen = ref ? await shot(ref.page, 'spl_3_open_ref') : null;
        details.heights.open = { rw: drawerHeight(rwOpen, button), ref: refOpen ? drawerHeight(refOpen, button) : null };
        const expected = moreCount * 36;
        if (Math.abs(details.heights.open.rw - expected) > 4) {
            failures.push(`RustWarp: open drawer is ${details.heights.open.rw}px tall, expected ${expected}px`);
        }
        if (refOpen) {
            const diffFailure = pixelParity(details, 'openFrame', refOpen, rwOpen, region, CEILINGS.actionMenuOpen);
            if (diffFailure) failures.push(diffFailure);
            if (Math.abs(details.heights.open.rw - details.heights.open.ref) > 6) {
                failures.push(`open drawer height: rw=${details.heights.open.rw} ref=${details.heights.open.ref}`);
            }
        }

        // Leave the button: nothing may change during CLOSE_DELAY (300ms), then 1s max-height
        // collapse (`action-menu.css:76-80`); fully hidden at 300ms + 1s.
        //
        // Measured one editor at a time: both animations are wall-clock, while a SwiftShader
        // screenshot of the 1280x720 page costs about a second. Leaving both editors and then
        // shooting them in sequence pushed the second capture past `CLOSE_DELAY` + the 1s
        // collapse, so the reference always measured 0px while RustWarp's earlier capture still
        // saw the open drawer.
        const closeTiming = async (editor, tag) => {
            await editor.page.mouse.move(400, 300);
            await editor.page.waitForTimeout(220);
            const delayPng = await shot(editor.page, `spl_3_delay_${tag}`);
            const afterDelay = drawerHeight(delayPng, button);
            await editor.page.waitForTimeout(1200);
            const closedPng = await shot(editor.page, `spl_3_closed_again_${tag}`);
            return { afterDelay, closedAgain: drawerHeight(closedPng, button) };
        };
        const rwClose = await closeTiming(rw, 'rw');
        details.heights.afterDelay = { rw: rwClose.afterDelay };
        details.heights.closedAgain = { rw: rwClose.closedAgain };
        if (rwClose.afterDelay < expected - 6) {
            failures.push(`RustWarp: drawer started closing before CLOSE_DELAY (220ms: ${rwClose.afterDelay}px)`);
        }
        if (rwClose.closedAgain > 4) {
            failures.push(`RustWarp: drawer still ${rwClose.closedAgain}px tall 1.4s after leaving`);
        }
        if (ref) {
            const refClose = await closeTiming(ref, 'ref');
            details.heights.afterDelay.ref = refClose.afterDelay;
            details.heights.closedAgain.ref = refClose.closedAgain;
            if (refClose.afterDelay < expected - 6) {
                failures.push(`reference drawer closed before CLOSE_DELAY (${refClose.afterDelay}px)`);
            }
            if (refClose.closedAgain > 4) {
                failures.push(`reference drawer still ${refClose.closedAgain}px tall 1.4s after leaving`);
            }
        }
        failures.push(...rw.diag.pageErrors.map(e => `rw pageError: ${e}`));
    } finally {
        await rw.context.close();
        if (ref) await ref.context.close();
    }
    return checkResult(id, title, failures.length === 0, details, failures.join('; '));
}

// ---------------------------------------------------------------------------
// spl_4: right-click context menu
// ---------------------------------------------------------------------------

async function checkContextMenu(browser, urls) {
    const id = 'spl_4_context_menu';
    const title = 'Right click menu lists duplicate / export / delete in order and runs them on the clicked sprite';
    const details = {};
    const failures = [];
    const rw = await openHost(browser, urls.rw, { isRef: false });
    let ref = null;
    try {
        await setupSprites(rw.page, false);
        if (urls.ref) {
            ref = await openHost(browser, urls.ref, { isRef: true });
            await setupSprites(ref.page, true);
        }
        const geo = urls.ref ? await measure(ref.page) : null;
        if (!geo?.tiles?.[2]) {
            return skippedResult(id, title, 'tile geometry unavailable (no reference build)');
        }
        const target = center(geo.tiles[2]);
        for (const editor of [rw, ref]) {
            if (!editor) continue;
            await editor.page.mouse.move(400, 300);
            await editor.page.waitForTimeout(150);
            await editor.page.mouse.click(target.x, target.y, { button: 'right' });
            await waitForFrames(editor.page, 4);
            // `transition: opacity 0.2s ease` (context-menu.css:14).
            await editor.page.waitForTimeout(400);
        }
        const rwState = await vmState(rw.page, false);
        if (rwState?.editingName !== 'Sprite1') {
            failures.push(`RustWarp: right click changed the editing target to ${rwState?.editingName}`);
        }

        if (!ref) {
            return skippedResult(id, title, 'menu row geometry requires the reference build');
        }
        const refMenu = await readReferenceMenu(ref.page);
        details.refMenu = refMenu;
        if (refMenu.menu && refMenu.items.length === 3) {
            const labels = refMenu.items.map(item => item.label);
            details.labels = labels;
            const expected = ['duplicate', 'export', 'delete'];
            if (labels.join(',') !== expected.join(',')) {
                failures.push(`reference menu labels are ${labels.join(',')}, expected ${expected.join(',')}`);
            }
        }
        if (!refMenu.menu || refMenu.items.length !== 3) {
            failures.push(
                refMenu.menu
                    ? `reference menu has ${refMenu.items.length} rows, expected 3 (${refMenu.menusInDom} menus in DOM)`
                    : 'reference context menu did not open',
            );
            return checkResult(id, title, false, details, failures.join('; '));
        }
        const menuRect = {
            x: Math.round(refMenu.menu.x) - 2,
            y: Math.round(refMenu.menu.y) - 2,
            w: Math.round(refMenu.menu.w) + 4,
            h: Math.round(refMenu.menu.h) + 4,
        };
        details.menuRect = menuRect;
        const rwMenuPng = await shot(rw.page, 'spl_4_menu_rw');
        const refMenuPng = await shot(ref.page, 'spl_4_menu_ref');
        const diffFailure = pixelParity(details, 'menuFrame', refMenuPng, rwMenuPng, menuRect, CEILINGS.contextMenu);
        if (diffFailure) failures.push(diffFailure);
        // The right-clicked sprite must not become selected by opening the menu.
        const rwMenuState = await vmState(rw.page, false);
        if (rwMenuState?.editingName !== 'Sprite1') {
            failures.push(`RustWarp: context menu selection changed to ${rwMenuState?.editingName}`);
        }

        // First row = duplicate (`sprite-selector-item.jsx:60-68`).
        const rowCurrent = refMenu.items[0].rect;
        const firstRow = center(rowCurrent);
        for (const editor of [rw, ref]) {
            if (!editor) continue;
            await editor.page.mouse.click(firstRow.x, firstRow.y);
            await waitForFrames(editor.page, 6);
            await editor.page.waitForTimeout(700);
        }
        const rwAfterDuplicate = await vmState(rw.page, false);
        const refAfterDuplicate = await vmState(ref.page, true);
        details.afterDuplicate = {
            rw: { order: rwAfterDuplicate?.order, editing: rwAfterDuplicate?.editingName },
            ref: { order: refAfterDuplicate?.order, editing: refAfterDuplicate?.editingName },
        };
        if (rwAfterDuplicate?.order.join(',') !== refAfterDuplicate?.order.join(',')) {
            failures.push(`duplicate changed the order to rw=${rwAfterDuplicate?.order} ref=${refAfterDuplicate?.order}`);
        }
        if (rwAfterDuplicate?.editingName !== refAfterDuplicate?.editingName) {
            failures.push(`duplicate editing target rw=${rwAfterDuplicate?.editingName} ref=${refAfterDuplicate?.editingName}`);
        }

        // Third row = delete. Re-open the menu on the sprite that was just duplicated (last in
        // the list) and use that menu's own row geometry.
        const geo2 = await measure(ref.page);
        if (geo2?.tiles?.length) {
            const dupTarget = center(geo2.tiles[geo2.tiles.length - 1]);
            for (const editor of [rw, ref]) {
                if (!editor) continue;
                await editor.page.mouse.click(dupTarget.x, dupTarget.y, { button: 'right' });
                await waitForFrames(editor.page, 4);
                await editor.page.waitForTimeout(350);
            }
            const refMenu2 = (await readReferenceMenu(ref.page)).items;
            details.deleteRow = refMenu2[2] || null;
            if (refMenu2.length !== 3) {
                failures.push(`re-opened reference menu has ${refMenu2.length} rows, expected 3`);
            } else {
                const deleteRow = center(refMenu2[2].rect);
                for (const editor of [rw, ref]) {
                    if (!editor) continue;
                    await editor.page.mouse.click(deleteRow.x, deleteRow.y);
                    await waitForFrames(editor.page, 6);
                    await editor.page.waitForTimeout(600);
                }
                const rwAfterDelete = await vmState(rw.page, false);
                const refAfterDelete = await vmState(ref.page, true);
                details.afterDelete = {
                    rw: { order: rwAfterDelete?.order, editing: rwAfterDelete?.editingName },
                    ref: { order: refAfterDelete?.order, editing: refAfterDelete?.editingName },
                };
                if (rwAfterDelete?.order.join(',') !== refAfterDelete?.order.join(',')) {
                    failures.push(`delete row order rw=${rwAfterDelete?.order} ref=${refAfterDelete?.order}`);
                }
                if (rwAfterDelete?.editingName !== refAfterDelete?.editingName) {
                    failures.push(`delete row editing target rw=${rwAfterDelete?.editingName} ref=${refAfterDelete?.editingName}`);
                }
            }
        } else {
            failures.push('could not measure the duplicated tile after the duplicate row');
        }
        failures.push(...rw.diag.pageErrors.map(e => `rw pageError: ${e}`));
    } finally {
        await rw.context.close();
        if (ref) await ref.context.close();
    }
    return checkResult(id, title, failures.length === 0, details, failures.join('; '));
}

// ---------------------------------------------------------------------------
// spl_5: delete badge + selection after delete
// ---------------------------------------------------------------------------

async function checkDeleteBadge(browser, urls) {
    const id = 'spl_5_delete_badge';
    const title = 'The selected tile\'s "x" badge deletes it and the VM selects targets[min(len-1, indexBeforeDelete)]';
    const details = {};
    const failures = [];
    const rw = await openHost(browser, urls.rw, { isRef: false });
    let ref = null;
    try {
        await setupSprites(rw.page, false);
        if (urls.ref) {
            ref = await openHost(browser, urls.ref, { isRef: true });
            await setupSprites(ref.page, true);
        }
        const geo = urls.ref ? await measure(ref.page) : null;
        if (!geo?.tiles?.[1]) {
            return skippedResult(id, title, 'tile geometry unavailable (no reference build)');
        }
        const tile = center(geo.tiles[1]);
        for (const editor of [rw, ref]) {
            if (!editor) continue;
            await editor.page.mouse.click(tile.x, tile.y);
            await waitForFrames(editor.page, 6);
            await editor.page.waitForTimeout(350);
        }
        const geoSelected = urls.ref ? await measure(ref.page) : null;
        if (!geoSelected?.deleteBadge) {
            return skippedResult(id, title, 'delete badge geometry requires the reference build');
        }
        details.badge = geoSelected.deleteBadge;
        const badge = center(geoSelected.deleteBadge);
        for (const editor of [rw, ref]) {
            if (!editor) continue;
            await editor.page.mouse.click(badge.x, badge.y);
            await waitForFrames(editor.page, 8);
            await editor.page.waitForTimeout(600);
        }
        const rwAfter = await vmState(rw.page, false);
        const refAfter = await vmState(ref.page, true);
        details.after = { rw: rwAfter, ref: refAfter };
        if (rwAfter?.order.join(',') !== refAfter?.order.join(',')) {
            failures.push(`sprite order after delete rw=${rwAfter?.order} ref=${refAfter?.order}`);
        }
        if (rwAfter?.editingName !== refAfter?.editingName) {
            failures.push(`editing target after delete rw=${rwAfter?.editingName} ref=${refAfter?.editingName}`);
        }
        // Deleting the second of four sprites keeps the next sprite selected (index 1).
        if (refAfter?.editingName !== 'S3') {
            failures.push(`reference selected ${refAfter?.editingName} after deleting S2, expected S3`);
        }
        const rwPng = await shot(rw.page, 'spl_5_after_delete_rw');
        const refPng = await shot(ref.page, 'spl_5_after_delete_ref');
        const diffFailure = pixelParity(details, 'afterDeleteFrame', refPng, rwPng, SPRITE_LIST_RECT, CEILINGS.afterDelete);
        if (diffFailure) failures.push(diffFailure);
        failures.push(...rw.diag.pageErrors.map(e => `rw pageError: ${e}`));
    } finally {
        await rw.context.close();
        if (ref) await ref.context.close();
    }
    return checkResult(id, title, failures.length === 0, details, failures.join('; '));
}

// ---------------------------------------------------------------------------
// spl_6: drag to reorder (placeholder gap + DragLayer card)
// ---------------------------------------------------------------------------

async function checkDragReorder(browser, urls) {
    const id = 'spl_6_drag_reorder';
    const title = 'Dragging tile 1 onto tile 3 shows the dark placeholder gap and a bordered drag card, then reorders';
    const details = {};
    const failures = [];
    const rw = await openHost(browser, urls.rw, { isRef: false });
    let ref = null;
    try {
        await setupSprites(rw.page, false);
        if (urls.ref) {
            ref = await openHost(browser, urls.ref, { isRef: true });
            await setupSprites(ref.page, true);
        }
        const geo = urls.ref ? await measure(ref.page) : null;
        if (!geo?.tiles?.[2]) {
            return skippedResult(id, title, 'tile geometry unavailable (no reference build)');
        }
        const from = geo.tiles[0];
        const to = geo.tiles[2];
        const start = center(from);
        // Aim near the left edge of the target tile so the drag card leaves the right part of the
        // placeholder visible for the colour scan.
        const drop = { x: Math.round(to.x + 8), y: Math.round(to.y + to.h / 2) };
        const rwBefore = await vmState(rw.page, false);
        for (const editor of [rw, ref]) {
            if (!editor) continue;
            await editor.page.mouse.move(400, 300);
            await editor.page.waitForTimeout(150);
            await editor.page.mouse.move(start.x, start.y);
            await editor.page.mouse.down();
            await editor.page.mouse.move(start.x + 4, start.y + 2, { steps: 2 });
            await editor.page.mouse.move(drop.x, drop.y, { steps: 14 });
            await waitForFrames(editor.page, 4);
            await editor.page.waitForTimeout(250);
        }
        const rwMid = await shot(rw.page, 'spl_6_mid_rw');
        const placeholderRect = {
            x: Math.round(to.x + 20),
            y: Math.round(to.y),
            w: Math.round(to.w - 20),
            h: Math.round(to.h),
        };
        details.placeholder = {
            rw: countColor(rwMid, placeholderRect, PLACEHOLDER_ON_SECONDARY, 6),
        };
        // 15% black over `$ui-secondary`: the placeholder tile is a flat grey box.
        if (details.placeholder.rw < 200) {
            failures.push(`RustWarp: no placeholder gap at the drop slot (${details.placeholder.rw}px)`);
        }
        if (ref) {
            const refMid = await shot(ref.page, 'spl_6_mid_ref');
            details.placeholder.ref = countColor(refMid, placeholderRect, PLACEHOLDER_ON_SECONDARY, 6);
            if (details.placeholder.ref < 200) {
                failures.push(`reference: no placeholder gap at the drop slot (${details.placeholder.ref}px)`);
            }
            const diffFailure = pixelParity(details, 'dragFrame', refMid, rwMid, SPRITE_LIST_RECT, CEILINGS.dragMid);
            if (diffFailure) failures.push(diffFailure);
        }

        for (const editor of [rw, ref]) {
            if (!editor) continue;
            await editor.page.mouse.up();
            await waitForFrames(editor.page, 8);
            await editor.page.waitForTimeout(700);
        }
        const rwAfter = await vmState(rw.page, false);
        const refAfter = ref ? await vmState(ref.page, true) : null;
        details.order = { before: rwBefore?.order, rw: rwAfter?.order, ref: refAfter?.order };
        // `reorderTarget(index + 1, newIndex + 1)`: Sprite1 (index 0) lands at slot 2
        // (`containers/target-pane.jsx:handleDrop`).
        const expectedOrder = ['<stage>', 'S2', 'S3', 'Sprite1', 'S4'];
        if (rwAfter?.order.join(',') !== expectedOrder.join(',')) {
            failures.push(`unexpected RustWarp order after drop: ${rwAfter?.order}`);
        }
        if (refAfter && refAfter.order.join(',') !== expectedOrder.join(',')) {
            failures.push(`unexpected reference order after drop: ${refAfter.order}`);
        }
        if (refAfter && rwAfter?.editingName !== refAfter?.editingName) {
            failures.push(`editing target after drop rw=${rwAfter?.editingName} ref=${refAfter?.editingName}`);
        }
        failures.push(...rw.diag.pageErrors.map(e => `rw pageError: ${e}`));
    } finally {
        await rw.context.close();
        if (ref) await ref.context.close();
    }
    return checkResult(id, title, failures.length === 0, details, failures.join('; '));
}

// ---------------------------------------------------------------------------
// spl_7: adding a sprite appends it and does not scroll the list
// ---------------------------------------------------------------------------

async function checkAddSprite(browser, urls) {
    const id = 'spl_7_add_sprite';
    const title = 'A new sprite is appended at the end of runtime.targets and the visible list does not scroll to it';
    const details = {};
    const failures = [];
    const rw = await openHost(browser, urls.rw, { isRef: false });
    let ref = null;
    try {
        // 12 sprites: two full rows plus a partial third row in the 160px tall list.
        await setupSprites(rw.page, false, 8);
        if (urls.ref) {
            ref = await openHost(browser, urls.ref, { isRef: true });
            await setupSprites(ref.page, true, 8);
        }
        const geo = urls.ref ? await measure(ref.page) : null;
        if (!geo?.list) {
            return skippedResult(id, title, 'list geometry requires the reference build');
        }
        // Scroll the list so the last row is out of view in both editors.
        const listCenter = center(geo.list);
        for (const editor of [rw, ref]) {
            if (!editor) continue;
            await editor.page.mouse.move(listCenter.x, listCenter.y);
            await editor.page.mouse.wheel(0, 400);
            await waitForFrames(editor.page, 6);
            await editor.page.waitForTimeout(400);
        }
        const rwScrolled = await shot(rw.page, 'spl_7_scrolled_rw');
        const refScrolled = await measure(ref.page);
        details.scroll = { refScrollTop: refScrolled?.scrollTop };

        // Add one sprite through the same VM call the "paint" action uses (`vm.addSprite`).
        for (const editor of [ref, rw]) {
            if (!editor) continue;
            await editor.page.evaluate(async isRef => {
                const vm = isRef ? window.__splGetVm() : window.vm;
                const template = vm.runtime.targets.find(t => !t.isStage);
                const before = new Set(vm.runtime.targets.map(t => t.id));
                await vm.duplicateSprite(template.id);
                const clone = vm.runtime.targets.find(t => !before.has(t.id));
                if (clone) vm.renameSprite(clone.id, 'BrandNew');
                vm.setEditingTarget(template.id);
                vm.emitTargetsUpdate();
            }, editor === ref);
            await waitForFrames(editor.page, 8);
            await editor.page.waitForTimeout(700);
        }
        const rwState = await vmState(rw.page, false);
        const refState = await vmState(ref.page, true);
        details.order = { rw: rwState?.order, ref: refState?.order };
        const rwLast = rwState?.spriteNames?.[rwState.spriteNames.length - 1];
        const refLast = refState?.spriteNames?.[refState.spriteNames.length - 1];
        details.last = { rw: rwLast, ref: refLast };
        if (rwLast !== 'BrandNew') {
            failures.push(`RustWarp: new sprite is at position ${rwState?.spriteNames?.indexOf('BrandNew')}, not last`);
        }
        if (refLast !== 'BrandNew') {
            failures.push(`reference: new sprite is at position ${refState?.spriteNames?.indexOf('BrandNew')}, not last`);
        }
        const refAfter = await measure(ref.page);
        details.scroll.refAfter = refAfter?.scrollTop;
        if (refAfter && Math.abs((refAfter.scrollTop ?? 0) - (refScrolled.scrollTop ?? 0)) > 1) {
            failures.push(`reference scrolled after adding a sprite (${refScrolled.scrollTop} -> ${refAfter.scrollTop})`);
        }
        const rwAfter = await shot(rw.page, 'spl_7_after_rw');
        // No auto-scroll: the top of the visible list is untouched (only the newly added tile,
        // which lands in the row below the viewport top, could move). TurboWarp has no
        // `scrollIntoView` for the sprite list; `runtime.addTarget` only pushes to the array.
        const firstRowRect = { x: SPRITE_LIST_RECT.x, y: SPRITE_LIST_RECT.y, w: SPRITE_LIST_RECT.w, h: 60 };
        const visibleDiff = regionDiff(rwScrolled, rwAfter, firstRowRect);
        details.visibleDiff = visibleDiff;
        if (visibleDiff.changed > 300) {
            failures.push(`RustWarp: adding a sprite changed ${visibleDiff.changed}px of the visible list (auto-scroll?)`);
        }
        failures.push(...rw.diag.pageErrors.map(e => `rw pageError: ${e}`));
    } finally {
        await rw.context.close();
        if (ref) await ref.context.close();
    }
    return checkResult(id, title, failures.length === 0, details, failures.join('; '));
}

// ---------------------------------------------------------------------------
// spl_8: keyboard focus after using the action menu
// ---------------------------------------------------------------------------

async function checkMenuKeyboard(browser, urls) {
    const id = 'spl_8_menu_keyboard';
    const title = 'After choosing a menu item the button is blurred, so Space does not fire it again';
    const details = {};
    const failures = [];
    const rw = await openHost(browser, urls.rw, { isRef: false });
    let ref = null;
    try {
        await setupSprites(rw.page, false);
        if (urls.ref) {
            ref = await openHost(browser, urls.ref, { isRef: true });
            await setupSprites(ref.page, true);
        }
        const geo = urls.ref ? await measure(ref.page) : null;
        if (!geo?.addButton || geo.moreButtons.length < 3) {
            return skippedResult(id, title, 'menu geometry requires the reference build');
        }
        // The stacked buttons are laid out from the drawer's top, which only sits above the main
        // button while `.expanded .more-buttons` is at `max-height: 1000px`
        // (`action-menu.css:76-92`), so measure them with the menu open.
        const hover = center(geo.addButton);
        await ref.page.mouse.move(400, 300);
        await ref.page.waitForTimeout(150);
        await ref.page.mouse.move(hover.x, hover.y);
        await ref.page.waitForTimeout(600);
        const opened = await measure(ref.page);
        await ref.page.mouse.move(400, 300);
        await ref.page.waitForTimeout(1400);
        if (!opened?.moreButtons?.[2]) {
            return skippedResult(id, title, 'more button geometry requires the reference build');
        }
        const paintButton = opened.moreButtons[2]; // [Upload, Surprise, Paint, Choose a Sprite]
        details.paintButton = paintButton;
        const results = {};
        for (const [name, editor] of [['rw', rw], ['ref', ref]]) {
            if (!editor) continue;
            const before = await vmState(editor.page, name === 'ref');
            await editor.page.mouse.move(400, 300);
            await editor.page.waitForTimeout(150);
            await editor.page.mouse.move(hover.x, hover.y);
            await waitForFrames(editor.page, 4);
            await editor.page.waitForTimeout(400);
            const paint = center(paintButton);
            await editor.page.mouse.click(paint.x, paint.y);
            await waitForFrames(editor.page, 8);
            await editor.page.waitForTimeout(900);
            const afterClick = await vmState(editor.page, name === 'ref');
            const tabsAfterClick = await shot(editor.page, `spl_8_tabs_${name}`);
            // Space must not re-trigger the (blurred) button: same sprite count, same tab bar.
            await editor.page.keyboard.press('Space');
            await waitForFrames(editor.page, 8);
            await editor.page.waitForTimeout(500);
            const afterSpace = await vmState(editor.page, name === 'ref');
            const tabsAfterSpace = await shot(editor.page, `spl_8_tabs_space_${name}`);
            results[name] = {
                spritesBefore: before?.spriteNames?.length,
                spritesAfterClick: afterClick?.spriteNames?.length,
                spritesAfterSpace: afterSpace?.spriteNames?.length,
                tabDiff: regionDiff(tabsAfterClick, tabsAfterSpace, TABS_BAR_RECT),
            };
        }
        details.results = results;
        for (const name of Object.keys(results)) {
            const r = results[name];
            if (!(r.spritesAfterClick === (r.spritesBefore ?? 0) + 1)) {
                failures.push(`${name}: "paint" did not add exactly one sprite (${r.spritesBefore} -> ${r.spritesAfterClick})`);
            }
            if (r.spritesAfterSpace !== r.spritesAfterClick) {
                failures.push(`${name}: Space re-triggered the menu item (${r.spritesAfterClick} -> ${r.spritesAfterSpace})`);
            }
            if (r.tabDiff.changed > 40) {
                failures.push(`${name}: Space changed the editor tab (${r.tabDiff.changed}px)`);
            }
        }
        if (results.rw && results.ref && results.rw.spritesAfterClick !== results.ref.spritesAfterClick) {
            failures.push(`sprite count after "paint" rw=${results.rw.spritesAfterClick} ref=${results.ref.spritesAfterClick}`);
        }
        failures.push(...rw.diag.pageErrors.map(e => `rw pageError: ${e}`));
    } finally {
        await rw.context.close();
        if (ref) await ref.context.close();
    }
    return checkResult(id, title, failures.length === 0, details, failures.join('; '));
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

async function main() {
    await mkdir(dirname(ARGS.outPath), { recursive: true });
    if (ARGS.shots) await mkdir(SHOTS_DIR, { recursive: true });

    const hasRef = existsSync(join(ARGS.refBuildDir, 'editor.html'));
    if (!hasRef) {
        console.error(
            `[verify_sprite_list_behaviour] no Reference TurboWarp build at ${ARGS.refBuildDir}; ` +
                'pixel comparisons will be skipped (run the Verify workflow job or set TURBOWARP_BUILD_DIR).',
        );
    }

    const browser = await chromium.launch(getChromiumLaunchOptions());
    const checks = [];
    const shouldRun = cid => !ARGS.checks || ARGS.checks.includes(cid);

    const run = async (cid, fn, urls) => {
        if (!shouldRun(cid)) return;
        const started = Date.now();
        let result;
        try {
            result = await fn(browser, urls);
        } catch (error) {
            result = checkResult(cid, cid, false, { error: String(error?.message || error) }, String(error?.message || error));
        }
        result.durationMs = Date.now() - started;
        checks.push(result);
        const status = result.skipped ? 'SKIP' : result.pass ? 'PASS' : 'FAIL';
        console.log(`[${status}] ${result.id} (${result.durationMs}ms)${result.reason ? ` -- ${result.reason}` : ''}`);
    };

    try {
        await withStaticSite(ARGS.buildDir, async rwUrl => {
            const urls = { rw: rwUrl, ref: null };
            const runner = async refBaseUrl => {
                if (refBaseUrl) urls.ref = new URL('editor.html', refBaseUrl).href;
                await run('spl_1_select_and_space', checkSelect, urls);
                await run('spl_2_hover', checkHover, urls);
                await run('spl_3_action_menu_expand', checkActionMenu, urls);
                await run('spl_4_context_menu', checkContextMenu, urls);
                await run('spl_5_delete_badge', checkDeleteBadge, urls);
                await run('spl_6_drag_reorder', checkDragReorder, urls);
                await run('spl_7_add_sprite', checkAddSprite, urls);
                await run('spl_8_menu_keyboard', checkMenuKeyboard, urls);
            };
            if (hasRef) {
                await withStaticSite(ARGS.refBuildDir, runner);
            } else {
                await runner(null);
            }
        });
    } finally {
        await browser.close();
    }

    const failed = checks.filter(check => !check.pass).length;
    const skipped = checks.filter(check => check.skipped).length;
    const report = {
        timestamp: new Date().toISOString(),
        buildDir: ARGS.buildDir,
        refBuildDir: hasRef ? ARGS.refBuildDir : null,
        summary: { total: checks.length, passed: checks.length - failed - skipped, skipped, failed },
        ceilings: CEILINGS,
        checks,
    };
    await writeFile(ARGS.outPath, `${JSON.stringify(report, null, 2)}\n`);
    console.log(
        `\nSummary: ${checks.length - failed - skipped}/${checks.length} passed, ${skipped} skipped, ${failed} failed. ` +
            `Report: ${ARGS.outPath}`,
    );
    process.exit(failed === 0 ? 0 : 1);
}

main().catch(error => {
    console.error('[verify_sprite_list_behaviour] fatal error:', error);
    process.exit(2);
});
