// vreg_14 — `File > Save to your computer` down to an `.sb3` file and back through the load path.
//
// Builds one small project in both RustWarp and Reference TurboWarp (a top-level
// `move (10) steps` with its `math_number` shadow, the sprite renamed, and a sprite variable),
// saves it through the File menu while capturing the browser download, reloads the document and
// loads those exact bytes again, then requires the same VM state before and after — and the same
// state in both builds — plus the same rendered block ink and sprite-tile label ink.
//
// Menu items are located from rendered text/rects only: the reference build's DOM for the `File`
// item box and the drop-down `<li>` rects, and in RustWarp the hovered item boxes of the bar (from
// egui's PointingHand canvas cursor) plus the white ink rows measured inside the painted accent
// drop-down rectangle. No screen coordinate is hard-coded.

import { readFile } from 'node:fs/promises';

// `.menu-bar { height: $menu-bar-height }` = 3rem (`css/units.css:8`), so the File drop-down
// starts one bar height below the top edge.
const MENU_BAR_BOTTOM = 3 * 16;

// The File menu without File System Access: New, Load from your computer, Save to your
// computer, Package project, Restore points (`menu-bar.jsx:580-712`,
// `containers/sb3-downloader.jsx:203-215`).
const FILE_MENU_LABELS = [
    'New',
    'Load from your computer',
    'Save to your computer',
    'Package project',
    'Restore points',
];

const SAVE_ITEM = 'Save to your computer';
const LOAD_ITEM = 'Load from your computer';

const SPRITE_NAME = 'RoundTrip';
const VARIABLE_NAME = 'roundTripVar';
const VARIABLE_ID = 'vreg14_var';
const VARIABLE_VALUE = 42;
const BLOCK_ID = 'vreg14_move';
const NUMBER_ID = 'vreg14_num';

// Both builds pick `saveAsNew` (a native picker Playwright cannot drive) over the plain download
// from `typeof window.showSaveFilePicker === 'function'` (`web/host.js:471-473`,
// `scratch-gui src/lib/tw-file-system-access.js`). Hiding it makes the File menu the documented
// five-item one, whose `Save to your computer` item downloads the project
// (`menu-bar.jsx:670-688`). The reference's load path prefers `showOpenFilePicker` over its own
// `<input type=file>` when the FS API exists (`src/lib/sb-file-uploader-hoc.jsx:92-131`), so that
// is hidden as well — a native picker never emits Playwright's `filechooser`.
function hideFilePickers() {
    for (const name of ['showSaveFilePicker', 'showOpenFilePicker']) {
        try {
            Object.defineProperty(window, name, { configurable: true, value: undefined });
        } catch {
            // An unforgeable global cannot be shadowed; the check then reports the missing File
            // menu item instead of hanging on a native dialog.
        }
    }
}

// `$menu-bar-background` / `.menu` background is the accent red (`lib/themes/accent/red.js:6`,
// `components/menu/menu.css:8`), which is what the File drop-down is painted with.
function isMenuBackground(r, g, b, accent) {
    return (
        Math.abs(r - accent[0]) <= 24 &&
        Math.abs(g - accent[1]) <= 24 &&
        Math.abs(b - accent[2]) <= 24
    );
}

// The open drop-down is a solid menu-bar-background rectangle below the bar. Its rows come from
// that painted rectangle, never from a fixed screen coordinate: take the longest accent run per
// row that contains the clicked item and union those rows.
function findMenuPanel(png, anchorX, accent) {
    let left = Infinity;
    let right = -1;
    let top = null;
    let bottom = null;
    const xEnd = Math.min(png.width, 560);
    for (let y = MENU_BAR_BOTTOM + 1; y < Math.min(png.height, MENU_BAR_BOTTOM + 320); y++) {
        let runStart = -1;
        let bestStart = -1;
        let bestLen = 0;
        for (let x = 0; x <= xEnd; x++) {
            const inside = x < xEnd;
            const idx = (y * png.width + x) * 4;
            const fill =
                inside && isMenuBackground(png.data[idx], png.data[idx + 1], png.data[idx + 2], accent);
            if (fill) {
                if (runStart < 0) runStart = x;
                if (x - runStart + 1 > bestLen) {
                    bestLen = x - runStart + 1;
                    bestStart = runStart;
                }
            } else {
                runStart = -1;
            }
        }
        if (bestLen < 120) continue;
        if (anchorX < bestStart || anchorX > bestStart + bestLen - 1) continue;
        left = Math.min(left, bestStart);
        right = Math.max(right, bestStart + bestLen - 1);
        if (top === null) top = y;
        bottom = y;
    }
    if (top === null) return null;
    return { x: left, y: top, w: right - left + 1, h: bottom - top + 1 };
}

// `.menu-item` paints `$menu-bar-foreground` (white) text on the accent drop-down
// (`components/menu/menu.css:1-31`). Each row of label ink is one band, top to bottom, which is
// the order the labels are painted in (`fillTexts`), so band *i* is item *i*.
function menuInkBands(png, panel) {
    const isInk = (r, g, b) => r >= 190 && g >= 190 && b >= 190;
    const bands = [];
    let current = null;
    for (let y = panel.y + 2; y < panel.y + panel.h - 2; y++) {
        let count = 0;
        let minX = Infinity;
        let maxX = -1;
        for (let x = panel.x + 2; x < panel.x + panel.w - 2; x++) {
            const idx = (y * png.width + x) * 4;
            if (isInk(png.data[idx], png.data[idx + 1], png.data[idx + 2])) {
                count++;
                if (x < minX) minX = x;
                if (x > maxX) maxX = x;
            }
        }
        if (count >= 2) {
            if (current) {
                const right = Math.max(maxX, current.x + current.w - 1);
                current.h = y - current.y + 1;
                current.x = Math.min(current.x, minX);
                current.w = right - current.x + 1;
            } else {
                current = { x: minX, y, w: maxX - minX + 1, h: 1 };
            }
        } else if (current) {
            bands.push(current);
            current = null;
        }
    }
    if (current) bands.push(current);
    return bands;
}

// Telemetry records one entry per painted row in paint order, so the labels line up with the
// rendered ink bands. `rw-theme` caches each run's tile, so a menu opened twice in one document
// paints no new `fillText`; the documented File-menu order is then the fallback and the rendered
// band count still has to match it. A painted set that is not exactly the five File labels (a
// stray save-status chip repaint, a cached row) also falls back instead of trusting a shifted
// index.
function fileMenuRows(menu) {
    const unique = new Set(menu.labels);
    const exact =
        menu.labels.length === menu.bands.length &&
        unique.size === menu.labels.length &&
        menu.labels.length === FILE_MENU_LABELS.length;
    return exact ? menu.labels : FILE_MENU_LABELS;
}

function fileMenuRow(menu, label) {
    const rows = fileMenuRows(menu);
    if (rows.length !== menu.bands.length) return null;
    const index = rows.indexOf(label);
    if (index < 0) return null;
    const band = menu.bands[index];
    return { index, y: band.y, h: band.h, x: menu.panel.x, w: menu.panel.w, label };
}

// The reference's own File-menu item (rendered DOM text + rect), for anything located by label.
function referenceMenuRow(menu, label) {
    if (!menu?.menu) return null;
    const item = menu.menu.items.find(entry => entry.text === label);
    if (!item) return null;
    return { y: item.y, h: item.h, w: item.w, x: item.x, label: item.text };
}

function menuRowCenterOffset(row, panel) {
    return row.y + row.h / 2 - panel.y;
}

// RustWarp's File drop-down, located without hard-coded coordinates: sweep the bar (the items set
// egui's PointingHand cursor, the same probe the other verify suites use), and click each hovered
// item until one opens a drop-down whose painted rows include `Save to your computer`. The rows
// are the white ink bands inside the painted accent panel.
async function openRustWarpFileMenu(page, lib, prefix) {
    const { ACCENT_RED, capturePngSafe, clearTextTelemetry, getTextTelemetry, shot, waitForFrames } = lib;
    const tried = [];
    const probe = async x => {
        await clearTextTelemetry(page);
        await page.mouse.click(x, 24);
        await waitForFrames(page, 8);
        await page.waitForTimeout(200);
        const texts = await getTextTelemetry(page);
        const labels = texts.fillTexts
            .map(entry => String(entry.text || '').trim())
            .filter(text => FILE_MENU_LABELS.includes(text));
        const png = await capturePngSafe(page, { savePath: shot(`${prefix}_file_menu`) });
        const panel = findMenuPanel(png, x, ACCENT_RED);
        if (labels.includes(SAVE_ITEM) && panel) {
            return { anchorX: x, labels, bands: menuInkBands(png, panel), panel };
        }
        tried.push({ x, labels, panel: Boolean(panel) });
        await page.keyboard.press('Escape');
        await waitForFrames(page, 4);
        await page.waitForTimeout(80);
        return null;
    };

    const hoveredCursor = () =>
        page.evaluate(() => {
            const canvas = document.getElementById('rustwarp-canvas');
            return canvas ? getComputedStyle(canvas).cursor : '';
        });

    // Centre of a run first, then its other samples, so a run whose samples straddle two items
    // still finds the File item.
    const tryRun = async item => {
        const center = Math.round((item.x0 + item.x1) / 2);
        for (const x of [center, ...item.samples.filter(sample => sample !== center)]) {
            const found = await probe(x);
            if (found) return found;
        }
        return null;
    };

    let run = null;
    for (let x = 4; x <= 470; x += 6) {
        await page.mouse.move(x, 24);
        await waitForFrames(page, 4);
        if ((await hoveredCursor()) !== 'pointer') {
            if (run) {
                run.x1 = x;
                const found = await tryRun(run);
                if (found) return found;
                run = null;
            }
            continue;
        }
        if (run) {
            run.x1 = x;
            run.samples.push(x);
        } else {
            run = { x0: x, x1: x, samples: [x] };
        }
    }
    if (run) {
        const found = await tryRun(run);
        if (found) return found;
    }
    return { error: `no File drop-down with ${JSON.stringify(SAVE_ITEM)} (hovered items: ${JSON.stringify(tried)})` };
}

// Reference TurboWarp's menu bar is DOM text: click the `File` span's `.menu-bar-item` box and
// read the open `.menu`'s items (rendered text + rects) instead of guessing rows.
async function openReferenceFileMenu(page) {
    const label = await page.evaluate(() => {
        const span = [...document.querySelectorAll('[class*="collapsible-label"]')].find(
            element => (element.textContent || '').trim() === 'File'
        );
        if (!span) return null;
        const item = span.closest('[class*="menu-bar-item"]') || span;
        const rect = item.getBoundingClientRect();
        return { x: rect.x, y: rect.y, w: rect.width, h: rect.height };
    });
    if (!label) return { error: 'reference "File" menu label not found' };
    await page.mouse.click(label.x + label.w / 2, label.y + label.h / 2);
    await page
        .waitForFunction(() => document.querySelectorAll('[class*="menu_menu-item"]').length > 0, null, {
            timeout: 5000,
        })
        .catch(() => {});
    const menu = await page.evaluate(() => {
        const items = [...document.querySelectorAll('[class*="menu_menu-item"]')];
        if (items.length === 0) return null;
        const ul = items[0].closest('ul');
        const rect = ul.getBoundingClientRect();
        return {
            rect: { x: rect.x, y: rect.y, w: rect.width, h: rect.height },
            items: items.map(element => {
                const r = element.getBoundingClientRect();
                return { text: (element.textContent || '').trim(), x: r.x, y: r.y, w: r.width, h: r.height };
            }),
        };
    });
    if (!menu) return { error: 'reference File drop-down did not open', label };
    return { label, menu, panel: menu.rect };
}

// Opening is separate from clicking so the caller can arm the download / filechooser event right
// before the click: the RustWarp sweep takes seconds and a promise armed before it would expire
// while the menu is still being located.
async function openFileMenu(page, isRef, lib, prefix) {
    return isRef ? openReferenceFileMenu(page) : openRustWarpFileMenu(page, lib, prefix);
}

function rowForMenu(menu, isRef, label) {
    return isRef ? referenceMenuRow(menu, label) : fileMenuRow(menu, label);
}

function menuInfo(menu, isRef, label) {
    const row = rowForMenu(menu, isRef, label);
    if (!row) {
        return {
            error: isRef
                ? `reference item ${JSON.stringify(label)} missing (${JSON.stringify(menu?.menu?.items?.map(i => i.text))})`
                : `rustwarp item ${JSON.stringify(label)} missing`,
            panel: menu?.panel ?? null,
        };
    }
    return {
        panel: menu.panel,
        rows: isRef ? menu.menu.items.map(item => item.text) : fileMenuRows(menu),
        item: row,
        centerOffset: menuRowCenterOffset(row, menu.panel),
    };
}

async function clickRow(page, row) {
    await page.mouse.click(row.x + row.w / 2, row.y + row.h / 2);
}

// TurboWarp compresses block and comment ids when it saves (`tw-compress-sb3.js`: "We only
// compress block and comment IDs"), so a saved-then-loaded project has the same blocks under
// different ids, and `deserializeInputDesc` re-creates compressed primitives with fresh ids. The
// comparison therefore keeps each block's opcode, top-level flag, workspace position, input wiring
// (by the child's opcode) and field values, but never the ids.
function readSb3State(page, isRef) {
    return page.evaluate(ref => {
        const vm = ref ? window.__vregGetVm?.() : window.vm;
        if (!vm) return null;
        const targets = vm.runtime.targets
            .filter(target => target.isOriginal)
            .map(target => {
                const rawBlocks = Object.values(target.blocks?._blocks ?? {});
                const byId = new Map(rawBlocks.map(block => [block.id, block]));
                const blocks = rawBlocks
                    .map(block => {
                        const inputs = Object.entries(block.inputs ?? {})
                            .map(([name, input]) => {
                                const child =
                                    (input.block && byId.get(input.block)) ||
                                    (input.shadow && byId.get(input.shadow)) ||
                                    null;
                                return [name, child ? child.opcode : null];
                            })
                            .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
                        const fields = Object.entries(block.fields ?? {})
                            .map(([name, field]) => [name, String(field?.value ?? field?.name ?? '')])
                            .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
                        return JSON.stringify([
                            block.opcode,
                            block.topLevel ? 1 : 0,
                            block.x ?? null,
                            block.y ?? null,
                            inputs,
                            fields,
                        ]);
                    })
                    .sort();
                const variables = Object.values(target.variables ?? {})
                    .map(variable => [variable.name, String(variable.value), variable.type])
                    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
                return {
                    name: target.getName(),
                    stage: Boolean(target.isStage),
                    blocks,
                    variables,
                    costumes: (target.sprite?.costumes ?? []).map(costume => costume.name),
                    sounds: (target.sprite?.sounds ?? []).map(sound => sound.name),
                };
            })
            .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
        return { targets, editingTarget: vm.editingTarget?.getName?.() ?? null };
    }, isRef);
}

// A host wrapper with the file pickers hidden, plus the reference's `__vregGetVm` bridge. The
// shared `openHost` cannot take an init script, and `page.reload()` drops `__vregGetVm`.
async function openHostWithPickersHidden(browser, url, isRef, lib) {
    const context = await browser.newContext({
        viewport: lib.VIEWPORT,
        deviceScaleFactor: 1,
        locale: 'en',
        timezoneId: 'UTC',
        colorScheme: 'light',
        serviceWorkers: 'block',
        acceptDownloads: true,
    });
    const localStorageInit = {
        'tw:language': 'en',
        'tw:addons': lib.DISABLED_ADDONS,
        'tw:theme': JSON.stringify({ gui: 'light', blocks: 'three', accent: 'red' }),
    };
    await context.addInitScript(lib.installTelemetryScript(), { localStorageInit });
    await context.addInitScript(hideFilePickers);
    const page = await context.newPage();
    const diag = lib.attachPageDiagnostics(page);
    await page.goto(isRef ? url : new URL('editor.html', url).href, {
        waitUntil: 'domcontentloaded',
        timeout: 25000,
    });
    if (isRef) {
        await lib.waitForRefReady(page);
        await installReferenceVmGetter(page);
    } else {
        await lib.waitForEditorReady(page);
    }
    return { context, page, diag };
}

async function installReferenceVmGetter(page) {
    await page.evaluate(() => {
        window.__vregGetVm = () => {
            const el = document.querySelector('[class*="gui_page-wrapper_"]');
            if (!el) return null;
            const fk = Object.keys(el).find(key => key.startsWith('__reactInternalInstance$'));
            if (!fk) return null;
            for (let fiber = el[fk]; fiber; fiber = fiber.return) {
                const vm = fiber.memoizedProps?.store?.getState?.().scratchGui?.vm;
                if (vm?.runtime?.targets?.length >= 2) return vm;
            }
            return null;
        };
    });
}

// The Motion category's `#4C97FF` block ink (`lib.MOTION_BLUE`) and the selected sprite tile's
// label ink (`lib.spriteTileNameInk`) are the two cheap rendered proofs that the loaded project
// reached the UI, not only the VM.
function renderedState(png, lib) {
    const workspace = lib.motionInkBox(png, lib.WORKSPACE_RECT);
    const tile = lib.spriteTileNameInk(png);
    return {
        workspace: workspace && {
            x: workspace.x,
            y: workspace.y,
            w: workspace.w,
            h: workspace.h,
            px: workspace.matches,
        },
        tileInk: tile?.ink ?? null,
    };
}

function sb3Target(state, name) {
    return state?.targets?.find(target => !target.stage && target.name === name) ?? null;
}

async function scenario({ browser, url, isRef, lib, shot }) {
    const prefix = isRef ? 'ref' : 'rw';
    const { context, page, diag } = await openHostWithPickersHidden(browser, url, isRef, lib);
    const state = { pageErrors: diag.pageErrors };
    try {
        await page.evaluate(
            ({ ref, name, variableId, variableName, value }) => {
                const vm = ref ? window.__vregGetVm() : window.vm;
                const target = vm.editingTarget;
                // `vm.renameSprite` is TurboWarp's own rename entry point
                // (`virtual-machine.js:1359-1390`); targets have no `setName`.
                vm.renameSprite(target.id, name);
                target.createVariable(variableId, variableName, '', false);
                target.variables[variableId].value = value;
            },
            {
                ref: isRef,
                name: SPRITE_NAME,
                variableId: VARIABLE_ID,
                variableName: VARIABLE_NAME,
                value: VARIABLE_VALUE,
            }
        );
        await lib.injectBlocks(page, isRef, [
            {
                id: BLOCK_ID,
                opcode: 'motion_movesteps',
                inputs: { STEPS: { name: 'STEPS', block: NUMBER_ID, shadow: NUMBER_ID } },
                fields: {},
                next: null,
                topLevel: true,
                shadow: false,
                x: 40,
                y: 40,
            },
            {
                id: NUMBER_ID,
                opcode: 'math_number',
                parent: BLOCK_ID,
                inputs: {},
                fields: { NUM: { name: 'NUM', value: '10' } },
                next: null,
                topLevel: false,
                shadow: true,
            },
        ]);
        await page.mouse.move(640, 400);
        await lib.waitForFrames(page, 8);
        await page.waitForTimeout(300);

        state.before = await readSb3State(page, isRef);
        const beforePng = await lib.capturePngSafe(page, { savePath: shot(`${prefix}_sb3_before_save`) });
        state.beforeRendered = renderedState(beforePng, lib);

        // --- File -> Save to your computer, capture the download ---
        const saveMenu = await openFileMenu(page, isRef, lib, prefix);
        state.saveMenu = menuInfo(saveMenu, isRef, SAVE_ITEM);
        if (!state.saveMenu.item) return state;
        const downloadPromise = page.waitForEvent('download', { timeout: 30000 }).catch(() => null);
        await clickRow(page, state.saveMenu.item);
        const download = await downloadPromise;
        if (!download) {
            state.saveError = `no download after clicking ${JSON.stringify(SAVE_ITEM)}`;
            return state;
        }
        state.downloadName = download.suggestedFilename();
        const downloadPath = await download.path();
        if (!downloadPath) {
            state.saveError = 'download has no file';
            return state;
        }
        const sb3 = await readFile(downloadPath);
        state.sb3Bytes = sb3.byteLength;
        state.sb3Magic = sb3.subarray(0, 2).toString('latin1');

        // --- reload the document, then load those bytes again ---
        // Saving clears both builds' "project changed" flag (`Event::ProjectSaved`,
        // `containers/sb3-downloader.jsx::finishedSaving`), so the reload has no `beforeunload`
        // guard to fight; accept any dialog that still appears instead of hanging the reload.
        await page.waitForTimeout(500);
        page.on('dialog', dialog => {
            dialog.accept().catch(() => {});
        });
        await page.reload({ waitUntil: 'domcontentloaded', timeout: 25000 });
        if (isRef) {
            await lib.waitForRefReady(page);
            await installReferenceVmGetter(page);
        } else {
            await lib.waitForEditorReady(page);
        }
        await page.waitForTimeout(300);

        // Load it back. The row always comes from the File menu; the file goes in through the
        // chooser Playwright catches for that click, and, when the programmatic click of the
        // menu's own hidden `<input type=file>` did not surface a chooser in time, through that
        // same element (reference: the input `sb-file-uploader-hoc.jsx:112-131` appends to
        // `<body>`; RustWarp: the host's `#project-file` the menu row clicks in `web/host.js`).
        // Re-opening the menu per attempt keeps a missed click from leaving it closed.
        state.loadAttempts = [];
        let loaded = false;
        for (let attempt = 0; attempt < 3 && !loaded; attempt++) {
            const loadMenu = await openFileMenu(page, isRef, lib, prefix);
            const info = menuInfo(loadMenu, isRef, LOAD_ITEM);
            if (!state.loadMenu || !state.loadMenu.item) state.loadMenu = info;
            if (!info.item) {
                state.loadAttempts.push({ attempt, error: info.error || 'load menu item missing' });
                break;
            }
            const chooserPromise = page
                .waitForEvent('filechooser', { timeout: isRef ? 10000 : 6000 })
                .catch(() => null);
            await clickRow(page, info.item);
            const chooser = await chooserPromise;
            if (chooser) {
                await chooser.setFiles({
                    name: state.downloadName,
                    mimeType: 'application/octet-stream',
                    buffer: sb3,
                });
                state.menuFileChooser = true;
                state.loadAttempts.push({ attempt, path: 'menu-filechooser' });
                loaded = true;
                break;
            }
            await page.keyboard.press('Escape').catch(() => {});
            await lib.waitForFrames(page, 4);
            const element = isRef
                ? await page.$('body > input[type=file]')
                : await page.$('#project-file');
            if (!element) {
                state.loadAttempts.push({ attempt, error: 'no file chooser and no project input element' });
                await page.waitForTimeout(400);
                continue;
            }
            await element.setInputFiles({
                name: state.downloadName,
                mimeType: 'application/octet-stream',
                buffer: sb3,
            });
            state.usedLoadHook = true;
            state.loadAttempts.push({ attempt, path: isRef ? 'menu-input-element' : 'host-project-file' });
            loaded = true;
        }
        if (!loaded) {
            state.loadError = `could not load the saved .sb3 (${JSON.stringify(state.loadAttempts)})`;
            return state;
        }
        try {
            await page.waitForFunction(
                ({ ref, name, opcode }) => {
                    const vm = ref ? window.__vregGetVm?.() : window.vm;
                    return Boolean(
                        vm?.runtime?.targets?.some(
                            target =>
                                target.isOriginal &&
                                !target.isStage &&
                                target.getName() === name &&
                                Object.values(target.blocks?._blocks ?? {}).some(block => block.opcode === opcode)
                        )
                    );
                },
                { ref: isRef, name: SPRITE_NAME, opcode: 'motion_movesteps' },
                { timeout: 30000 }
            );
            state.loaded = true;
        } catch {
            state.loaded = false;
        }
        await page.mouse.move(640, 400);
        await lib.waitForFrames(page, 8);
        await page.waitForTimeout(350);

        state.after = await readSb3State(page, isRef);
        const afterPng = await lib.capturePngSafe(page, { savePath: shot(`${prefix}_sb3_after_load`) });
        state.afterRendered = renderedState(afterPng, lib);
        state.roundTripDiff = {
            workspace: lib.diffRegion(beforePng, afterPng, lib.WORKSPACE_RECT, 18).changed,
            spriteList: lib.diffRegion(beforePng, afterPng, lib.SPRITE_LIST_RECT, 18).changed,
        };
        state.pageErrors = diag.pageErrors;
        return state;
    } finally {
        await context.close();
    }
}

export default {
    id: 'vreg_14_sb3_save_load_roundtrip',
    needsRef: true,
    async run({ browser, rwUrl, refUrl, lib }) {
        const title =
            'File > Save to your computer downloads an .sb3 whose load restores the same blocks, sprite name, variables and costume/sound counts as Reference TurboWarp';
        const failures = [];
        const rw = await scenario({ browser, url: rwUrl, isRef: false, lib, shot: lib.shot });
        const ref = await scenario({ browser, url: refUrl, isRef: true, lib, shot: lib.shot });

        for (const [name, side] of [
            ['rustwarp', rw],
            ['reference', ref],
        ]) {
            if (side.saveError) failures.push(`${name}: ${side.saveError}`);
            if (side.loadError) failures.push(`${name}: ${side.loadError}`);
            if (side.downloadName && !/\.sb3$/i.test(side.downloadName)) {
                failures.push(`${name}: downloaded ${JSON.stringify(side.downloadName)}, expected an .sb3`);
            }
            if (side.sb3Bytes !== undefined && side.sb3Magic !== 'PK') {
                failures.push(`${name}: downloaded file is not a ZIP/.sb3 (magic ${JSON.stringify(side.sb3Magic)})`);
            }
            if (!side.before || !side.after) {
                failures.push(`${name}: could not read the VM state before and after the round-trip`);
                continue;
            }
            const beforeSprite = sb3Target(side.before, SPRITE_NAME);
            const afterSprite = sb3Target(side.after, SPRITE_NAME);
            if (!beforeSprite) failures.push(`${name}: ${SPRITE_NAME} missing before the save`);
            if (!afterSprite) failures.push(`${name}: ${SPRITE_NAME} missing after the load`);
            if (!side.loaded) failures.push(`${name}: the reloaded project has no motion_movesteps block`);
            // 1. One build must reproduce its own saved project exactly (block ids aside).
            const beforeJson = JSON.stringify(side.before.targets);
            const afterJson = JSON.stringify(side.after.targets);
            if (beforeJson !== afterJson) {
                failures.push(
                    `${name}: VM state changed across save/load; before=${beforeJson.slice(0, 320)} after=${afterJson.slice(0, 320)}`
                );
            }
            if (side.after.editingTarget !== SPRITE_NAME) {
                failures.push(
                    `${name}: editing target after load is ${JSON.stringify(side.after.editingTarget)}, expected ${JSON.stringify(SPRITE_NAME)}`
                );
            }
            // 2. The rendered surfaces must come back too.
            const workspaceBefore = side.beforeRendered?.workspace;
            const workspaceAfter = side.afterRendered?.workspace;
            if (!workspaceBefore) failures.push(`${name}: no motion-block ink before the save`);
            if (!workspaceAfter) failures.push(`${name}: no motion-block ink after the load`);
            if (workspaceBefore && workspaceAfter && !lib.boxNear(workspaceBefore, workspaceAfter, 4)) {
                failures.push(
                    `${name}: block ink moved across the round-trip (${workspaceBefore.x},${workspaceBefore.y} -> ${workspaceAfter.x},${workspaceAfter.y})`
                );
            }
            const tileBefore = side.beforeRendered?.tileInk;
            const tileAfter = side.afterRendered?.tileInk;
            if (!tileBefore) failures.push(`${name}: no sprite-tile label ink before the save`);
            if (!tileAfter) failures.push(`${name}: no sprite-tile label ink after the load`);
            if (tileBefore && tileAfter && Math.abs(tileBefore.w - tileAfter.w) > 6) {
                failures.push(`${name}: sprite-tile label ink changed across the round-trip (${tileBefore.w}px -> ${tileAfter.w}px)`);
            }
            if (side.roundTripDiff && side.roundTripDiff.workspace > 900) {
                failures.push(
                    `${name}: workspace differs by ${side.roundTripDiff.workspace}px between the saved and reloaded frames`
                );
            }
            if (side.pageErrors?.length) {
                failures.push(...side.pageErrors.map(entry => `${name} pageError: ${entry}`));
            }
            // 3. The File menu has to offer both items in both builds.
            for (const [what, info] of [
                ['save', side.saveMenu],
                ['load', side.loadMenu],
            ]) {
                if (!info?.item) failures.push(`${name}: File menu ${what} row missing (${info?.error || 'no row'})`);
            }
        }

        // 4. Both builds must agree on what the .sb3 contains.
        const rwSprite = sb3Target(rw.after, SPRITE_NAME);
        const refSprite = sb3Target(ref.after, SPRITE_NAME);
        for (const [when, a, b] of [
            ['before the save', sb3Target(rw.before, SPRITE_NAME), sb3Target(ref.before, SPRITE_NAME)],
            ['after the load', rwSprite, refSprite],
        ]) {
            if (!a || !b) {
                failures.push(
                    `cross-build: ${when} one build has no ${SPRITE_NAME} (rw=${Boolean(a)}, ref=${Boolean(b)})`
                );
                continue;
            }
            if (JSON.stringify(a.blocks) !== JSON.stringify(b.blocks)) {
                failures.push(
                    `cross-build ${when}: blocks rustwarp=${JSON.stringify(a.blocks)} reference=${JSON.stringify(b.blocks)}`
                );
            }
            if (JSON.stringify(a.variables) !== JSON.stringify(b.variables)) {
                failures.push(
                    `cross-build ${when}: variables rustwarp=${JSON.stringify(a.variables)} reference=${JSON.stringify(b.variables)}`
                );
            }
            if (a.costumes.length !== b.costumes.length) {
                failures.push(`cross-build ${when}: ${a.costumes.length} costumes vs reference ${b.costumes.length}`);
            }
            if (a.sounds.length !== b.sounds.length) {
                failures.push(`cross-build ${when}: ${a.sounds.length} sounds vs reference ${b.sounds.length}`);
            }
        }
        const rwStage = rw.after?.targets?.find(target => target.stage);
        const refStage = ref.after?.targets?.find(target => target.stage);
        if (rwStage && refStage) {
            if (rwStage.costumes.length !== refStage.costumes.length) {
                failures.push(
                    `cross-build after the load: ${rwStage.costumes.length} backdrops vs reference ${refStage.costumes.length}`
                );
            }
            if (rwStage.sounds.length !== refStage.sounds.length) {
                failures.push(
                    `cross-build after the load: ${rwStage.sounds.length} stage sounds vs reference ${refStage.sounds.length}`
                );
            }
        }
        const rwWorkspace = rw.afterRendered?.workspace;
        const refWorkspace = ref.afterRendered?.workspace;
        if (rwWorkspace && refWorkspace && !lib.boxNear(rwWorkspace, refWorkspace, 8)) {
            failures.push(
                `cross-build: loaded block ink rustwarp=${rwWorkspace.x},${rwWorkspace.y} ${rwWorkspace.w}x${rwWorkspace.h} reference=${refWorkspace.x},${refWorkspace.y} ${refWorkspace.w}x${refWorkspace.h}`
            );
        }
        const rwTile = rw.afterRendered?.tileInk;
        const refTile = ref.afterRendered?.tileInk;
        if (rwTile && refTile && Math.abs(rwTile.w - refTile.w) > 6) {
            failures.push(`cross-build: loaded sprite-tile label ink ${rwTile.w}px vs reference ${refTile.w}px`);
        }
        // The same row must sit at the same offset inside the drop-down.
        for (const [what, rwMenu, refMenu] of [
            ['save', rw.saveMenu, ref.saveMenu],
            ['load', rw.loadMenu, ref.loadMenu],
        ]) {
            if (!rwMenu?.item || !refMenu?.item) continue;
            const delta = Math.abs(rwMenu.centerOffset - refMenu.centerOffset);
            if (delta > 2) {
                failures.push(
                    `${what} row centre offset rustwarp=${rwMenu.centerOffset}px vs reference=${refMenu.centerOffset}px`
                );
            }
        }

        const details = {
            rustwarp: rw,
            reference: ref,
        };
        return lib.checkResult(this.id, title, failures.length === 0, details, failures.join('; ') || null);
    },
};
