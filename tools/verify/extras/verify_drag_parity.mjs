#!/usr/bin/env node
// Block-drag parity: one deterministic scripted mouse drag in Reference TurboWarp and RustWarp.
//
// Compares:
//   * the mid-drag frame (dragged stack + insertion marker) with a region pixel diff,
//   * the post-drop frame with a region pixel diff,
//   * the VM block tree after the drop (parent / next links),
//   * the drag-to-delete cursor + deletion over the flyout,
//   * click-without-drag forwarding the stack click to the stack root.
//
// Sources for the drag visuals/behaviour:
//   scratch-blocks/core/constants.js:31-63       DRAG_RADIUS, FLYOUT_DRAG_RADIUS, SNAP_RADIUS,
//                                                CONNECTING_SNAP_RADIUS, CURRENT_CONNECTION_PREFERENCE
//   scratch-blocks/core/block_drag_surface.js:106,137-172
//                                                drag shadow: stdDeviation 6, alpha slope 0.3
//   scratch-blocks/core/colours.js:108-116       insertion marker #000 @ 0.2, replacement glow
//   scratch-blocks/core/insertion_marker_manager.js:412-461,474-509
//                                                replace vs insert, delete suppression
//   scratch-blocks/core/workspace_svg.js:1342-1357, core/flyout_vertical.js:718-740
//                                                flyout/toolbox delete area
//   scratch-blocks/core/gesture.js:303-319,739-764
//                                                drag radius, click -> stack click on root
//
// Usage:
//   node tools/verify/extras/verify_drag_parity.mjs [--out report.json] [--shots]
//       [--build-dir=web/dist] [--ref-build-dir=tools/pixeldiff/out/scratch-gui/build]

import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { deflateRawSync } from 'node:zlib';

import { withStaticSite } from '../../pixeldiff/static-site.mjs';
import {
    DEFAULT_BUILD_DIR,
    DEFAULT_OUT_DIR,
    DEFAULT_REF_BUILD_DIR,
    PNG,
    capturePngSafe,
    chromium,
    diffRegion,
    editorUrl,
    getChromiumLaunchOptions,
    waitForFrames,
} from '../helpers.mjs';

const VIEWPORT = { width: 1280, height: 720 };
// scratch-gui/lib/layout-constants.js:39 BLOCKS_DEFAULT_SCALE, and the canonical editor
// workspace rect used by tools/verify/region_diff.mjs.
const SCALE = 0.675;
const WORKSPACE_ORIGIN = { x: 311, y: 93 };

const REGION_MID = { x: 495, y: 130, w: 130, h: 105 };
const REGION_FINAL = { x: 500, y: 130, w: 140, h: 110 };
const REGION_MARKER = { x: 520, y: 184, w: 90, h: 14 };

// Pixel ceilings are generous on purpose: the workspace has a documented cross-engine text
// rasterization floor (docs/pixel-parity.md: structural floor 1.2-1.8% at 0.675 zoom). The hard
// behavioural assertions below (marker coverage, VM tree, delete, click) are what fail a missing
// marker/gesture; these ceilings catch gross geometry/visual regressions.
const MAX_MID_GT16_PCT = 26;
const MAX_MID_GT64_PCT = 16;
const MAX_FINAL_GT16_PCT = 24;
const MAX_FINAL_GT64_PCT = 12;

function parseCli(argv) {
    const opts = {
        build: DEFAULT_BUILD_DIR,
        refBuild: DEFAULT_REF_BUILD_DIR,
        out: join(DEFAULT_OUT_DIR, 'drag-parity/report.json'),
        shots: false,
    };
    for (let i = 2; i < argv.length; i++) {
        const a = argv[i];
        if (a.startsWith('--build-dir=')) opts.build = resolve(a.slice('--build-dir='.length));
        else if (a.startsWith('--ref-build-dir=')) opts.refBuild = resolve(a.slice('--ref-build-dir='.length));
        else if (a === '--out') opts.out = resolve(argv[++i]);
        else if (a.startsWith('--out=')) opts.out = resolve(a.slice('--out='.length));
        else if (a === '--shots') opts.shots = true;
    }
    return opts;
}

const OPTS = parseCli(process.argv);
const SHOTS_DIR = OPTS.out.replace(/\.json$/, '') + '-shots';

// ---------------------------------------------------------------------------
// Minimal deterministic ZIP / SB3 fixture (zero external deps)
// ---------------------------------------------------------------------------

const CRC32_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
        let c = i;
        for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        table[i] = c >>> 0;
    }
    return table;
})();

function crc32(buf) {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
}

function buildZip(entries) {
    const locals = [];
    const centrals = [];
    let offset = 0;
    for (const { name, data } of entries) {
        const nameBuf = Buffer.from(name, 'utf8');
        const raw = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
        const comp = deflateRawSync(raw);
        const crc = crc32(raw);
        const local = Buffer.alloc(30 + nameBuf.length);
        local.writeUInt32LE(0x04034b50, 0);
        local.writeUInt16LE(20, 4);
        local.writeUInt16LE(0, 6);
        local.writeUInt16LE(8, 8);
        local.writeUInt16LE(0, 10);
        local.writeUInt16LE(0, 12);
        local.writeUInt32LE(crc, 14);
        local.writeUInt32LE(comp.length, 18);
        local.writeUInt32LE(raw.length, 22);
        local.writeUInt16LE(nameBuf.length, 26);
        local.writeUInt16LE(0, 28);
        nameBuf.copy(local, 30);
        locals.push(local, comp);

        const central = Buffer.alloc(46 + nameBuf.length);
        central.writeUInt32LE(0x02014b50, 0);
        central.writeUInt16LE(20, 4);
        central.writeUInt16LE(20, 6);
        central.writeUInt16LE(0, 8);
        central.writeUInt16LE(8, 10);
        central.writeUInt16LE(0, 12);
        central.writeUInt16LE(0, 14);
        central.writeUInt32LE(crc, 16);
        central.writeUInt32LE(comp.length, 20);
        central.writeUInt32LE(raw.length, 24);
        central.writeUInt16LE(nameBuf.length, 28);
        central.writeUInt16LE(0, 30);
        central.writeUInt16LE(0, 32);
        central.writeUInt16LE(0, 34);
        central.writeUInt16LE(0, 36);
        central.writeUInt32LE(0, 38);
        central.writeUInt32LE(offset, 42);
        nameBuf.copy(central, 46);
        centrals.push(central);
        offset += local.length + comp.length;
    }
    const centralDir = Buffer.concat(centrals);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(0, 4);
    eocd.writeUInt16LE(0, 6);
    eocd.writeUInt16LE(entries.length, 8);
    eocd.writeUInt16LE(entries.length, 10);
    eocd.writeUInt32LE(centralDir.length, 12);
    eocd.writeUInt32LE(offset, 16);
    eocd.writeUInt16LE(0, 20);
    return Buffer.concat([...locals, centralDir, eocd]);
}

const BLANK_SVG =
    '<svg xmlns="http://www.w3.org/2000/svg" version="1.1" width="2" height="2" viewBox="0 0 2 2">' +
    '<rect width="2" height="2" fill="#ffffff"/></svg>';

function costume() {
    const data = Buffer.from(BLANK_SVG, 'utf8');
    const assetId = createHash('md5').update(data).digest('hex');
    return {
        assetId,
        data,
        meta: {
            name: 'blank',
            dataFormat: 'svg',
            assetId,
            md5ext: `${assetId}.svg`,
            rotationCenterX: 1,
            rotationCenterY: 1,
        },
    };
}

function numShadow(id, parent, value = '10') {
    return {
        [id]: {
            opcode: 'math_number',
            next: null,
            parent,
            inputs: {},
            fields: { NUM: [value] },
            shadow: true,
            topLevel: false,
        },
    };
}

function textShadow(id, parent, value) {
    return {
        [id]: {
            opcode: 'text',
            next: null,
            parent,
            inputs: {},
            fields: { TEXT: [value] },
            shadow: true,
            topLevel: false,
        },
    };
}

function fixtureSb3() {
    const blank = costume();
    // SB3 inputs/fields are arrays. Type 1 packs a block and its unobscured shadow as one
    // reference (scratch-vm/src/serialization/sb3.js:41,939-991).
    const blocks = {
        // Dragged block: a normal statement block with a next connection.
        dragA: {
            opcode: 'motion_movesteps',
            next: null,
            parent: null,
            inputs: { STEPS: [1, 'dragA_num'] },
            fields: {},
            shadow: false,
            topLevel: true,
            x: 80,
            y: 60,
        },
        ...numShadow('dragA_num', 'dragA'),
        // Drop target: a hat with two following statements, so the drop is a mid-stack splice.
        hat: {
            opcode: 'event_whenflagclicked',
            next: 'say',
            parent: null,
            inputs: {},
            fields: {},
            shadow: false,
            topLevel: true,
            x: 320,
            y: 60,
        },
        say: {
            opcode: 'looks_sayforsecs',
            next: 'wait',
            parent: 'hat',
            inputs: {
                MESSAGE: [1, 'say_msg'],
                SECS: [1, 'say_secs'],
            },
            fields: {},
            shadow: false,
            topLevel: false,
        },
        ...textShadow('say_msg', 'say', 'Hello!'),
        ...numShadow('say_secs', 'say', '2'),
        wait: {
            opcode: 'control_wait',
            next: null,
            parent: 'say',
            inputs: { DURATION: [1, 'wait_secs'] },
            fields: {},
            shadow: false,
            topLevel: false,
        },
        ...numShadow('wait_secs', 'wait', '1'),
        // Block dragged into the flyout to delete.
        delB: {
            opcode: 'motion_turnright',
            next: null,
            parent: null,
            inputs: { DEGREES: [1, 'delB_deg'] },
            fields: {},
            shadow: false,
            topLevel: true,
            x: 80,
            y: 260,
        },
        ...numShadow('delB_deg', 'delB', '15'),
        // Block dragged onto the category rail (a second delete area).
        railB: {
            opcode: 'motion_turnleft',
            next: null,
            parent: null,
            inputs: { DEGREES: [1, 'railB_deg'] },
            fields: {},
            shadow: false,
            topLevel: true,
            x: 80,
            y: 330,
        },
        ...numShadow('railB_deg', 'railB', '30'),
        // Click-without-drag stack: clicking the second block must toggle the hat stack.
        clickHat: {
            opcode: 'event_whenflagclicked',
            next: 'clickMove',
            parent: null,
            inputs: {},
            fields: {},
            shadow: false,
            topLevel: true,
            x: 80,
            y: 420,
        },
        clickMove: {
            opcode: 'motion_movesteps',
            next: 'clickWait',
            parent: 'clickHat',
            inputs: {
                STEPS: [1, 'clickMove_num'],
            },
            fields: {},
            shadow: false,
            topLevel: false,
        },
        ...numShadow('clickMove_num', 'clickMove'),
        clickWait: {
            opcode: 'control_wait',
            next: null,
            parent: 'clickMove',
            inputs: {
                DURATION: [1, 'clickWait_secs'],
            },
            fields: {},
            shadow: false,
            topLevel: false,
        },
        ...numShadow('clickWait_secs', 'clickWait', '3'),
    };
    const project = {
        targets: [
            {
                isStage: true,
                name: 'Stage',
                variables: {},
                lists: {},
                broadcasts: {},
                blocks: {},
                comments: {},
                currentCostume: 0,
                costumes: [blank.meta],
                sounds: [],
                volume: 100,
                layerOrder: 0,
                tempo: 60,
                videoTransparency: 50,
                videoState: 'on',
                textToSpeechLanguage: null,
            },
            {
                isStage: false,
                name: 'Sprite1',
                variables: {},
                lists: {},
                broadcasts: {},
                blocks,
                comments: {},
                currentCostume: 0,
                costumes: [blank.meta],
                sounds: [],
                volume: 100,
                layerOrder: 1,
                visible: true,
                x: 0,
                y: 0,
                size: 100,
                direction: 90,
                draggable: false,
                rotationStyle: 'all around',
            },
        ],
        monitors: [],
        extensions: [],
        meta: { semver: '3.0.0', vm: '0.2.0', agent: 'RustWarp drag parity' },
    };
    return buildZip([
        { name: 'project.json', data: JSON.stringify(project) },
        { name: `${blank.assetId}.svg`, data: blank.data },
    ]);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const screen = (wx, wy) => ({
    x: Math.round(WORKSPACE_ORIGIN.x + wx * SCALE),
    y: Math.round(WORKSPACE_ORIGIN.y + wy * SCALE),
});

async function waitForEditor(page, kind, timeout = 25000) {
    if (kind === 'reference') {
        await page.waitForFunction(() => Boolean(
            window.ScratchBlocks?.getMainWorkspace?.() &&
            document.querySelector('.scratchCategoryMenuItem') &&
            !document.querySelector('[class*="loader_background_"]')
        ), null, { timeout });
    } else {
        await page.waitForFunction(() => Boolean(
            window.vm &&
            window.rustwarpHost &&
            window.vm.runtime?.targets?.length >= 2 &&
            document.getElementById('rustwarp-canvas')?.width > 0
        ), null, { timeout });
    }
    await waitForFrames(page, 6);
    await page.waitForTimeout(250);
}

async function loadFixture(page, url) {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await waitForEditor(page, page.__dragKind);
    const bytes = Array.from(fixtureSb3());
    await page.evaluate(async ({ bytes, kind }) => {
        const uint8 = Uint8Array.from(bytes);
        let vm = window.vm;
        if (!vm && kind === 'reference') {
            const element = document.querySelector('[class*="gui_page-wrapper_"]');
            const key = element
                ? Object.keys(element).find(name => name.startsWith('__reactInternalInstance$'))
                : null;
            for (let fiber = key ? element[key] : null; fiber; fiber = fiber.return) {
                const candidate = fiber.memoizedProps?.store?.getState?.().scratchGui?.vm;
                if (candidate) {
                    vm = candidate;
                    break;
                }
            }
        }
        if (!vm) throw new Error('VM not available');
        if (kind === 'reference') {
            await vm.loadProject(uint8);
        } else {
            await window.rustwarpHost.send(JSON.stringify({ type: 'loadProject', bytes }));
        }
        window.__dragVm = vm;
        const sprite = vm.runtime.targets.find(target => !target.isStage);
        if (sprite) {
            vm.setEditingTarget(sprite.id);
            vm.emitWorkspaceUpdate?.();
        }
        await document.fonts.ready;
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    }, { bytes, kind: page.__dragKind });
    await page.waitForFunction(kind => {
        const ids = ['dragA', 'hat', 'delB', 'railB', 'clickHat', 'clickMove'];
        const blocks = window.__dragVm?.editingTarget?.blocks;
        if (!ids.every(id => blocks?.getBlock(id))) return false;
        if (kind === 'rustwarp') return true;
        const ws = window.ScratchBlocks.getMainWorkspace();
        return ids.every(id => ws.getBlockById(id)?.getSvgRoot());
    }, page.__dragKind, { timeout: 20000 });
    if (page.__dragKind === 'reference') {
        // Match RustWarp's default scale and zero pan, like verify_glow_parity.mjs.
        await page.evaluate(scale => {
            const ws = window.ScratchBlocks.getMainWorkspace();
            ws.setScale(scale);
            const metrics = ws.getMetrics();
            ws.scrollbar?.set(-metrics.contentLeft, -metrics.contentTop);
            ws.scrollX = 0;
            ws.scrollY = 0;
            ws.translate(metrics.absoluteLeft, metrics.absoluteTop);
            ws.grid_?.moveTo(metrics.absoluteLeft, metrics.absoluteTop);
        }, SCALE);
    }
    // Make sure the code tab/workspace and the motion category flyout are settled.
    await waitForFrames(page, 10);
    await page.waitForTimeout(350);
}

function countGrey(png, rect) {
    let count = 0;
    for (let y = rect.y; y < rect.y + rect.h; y++) {
        for (let x = rect.x; x < rect.x + rect.w; x++) {
            const i = (y * png.width + x) * 4;
            const r = png.data[i];
            const g = png.data[i + 1];
            const b = png.data[i + 2];
            if (
                Math.abs(r - g) <= 6 &&
                Math.abs(g - b) <= 6 &&
                Math.abs(r - b) <= 6 &&
                r >= 180 &&
                r <= 236
            ) {
                count++;
            }
        }
    }
    return count;
}

function vmSnapshot(page) {
    return page.evaluate(() => {
        const blocks = window.__dragVm.editingTarget.blocks;
        const info = id => {
            const block = blocks.getBlock(id);
            return block
                ? {
                    parent: block.parent ?? null,
                    next: block.next ?? null,
                    topLevel: Boolean(block.topLevel),
                    x: block.x ?? null,
                    y: block.y ?? null,
                }
                : null;
        };
        return {
            editingTarget: window.__dragVm.editingTarget.getName(),
            dragA: info('dragA'),
            hat: info('hat'),
            say: info('say'),
            wait: info('wait'),
            delB: info('delB'),
            railB: info('railB'),
            clickHat: info('clickHat'),
        };
    });
}

async function saveFrames(...runs) {
    await mkdir(SHOTS_DIR, { recursive: true });
    for (const { kind, idlePng, midPng, finalPng } of runs) {
        for (const [frame, png] of Object.entries({ idle: idlePng, mid: midPng, final: finalPng })) {
            await writeFile(join(SHOTS_DIR, `${kind}-${frame}.png`), PNG.sync.write(png));
        }
    }
}

async function runScenario(page, kind, url) {
    page.__dragKind = kind;
    await loadFixture(page, url);
    const before = await vmSnapshot(page);
    const idle = await capturePngSafe(page);

    // ---- deterministic drag: motion_movesteps (80,60) -> seam between hat and say ----
    // Click offset 20,20 workspace units; target root position (310,78), i.e. the local previous
    // connection is within SNAP_RADIUS (48) of the hat's next connection for any hat height in
    // ~40..64 wu, while the dragged block stays above the insertion marker.
    const start = screen(80 + 20, 60 + 20);
    const mid = screen(310 + 20, 78 + 20);
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    for (let step = 1; step <= 12; step++) {
        const t = step / 12;
        await page.mouse.move(start.x + (mid.x - start.x) * t, start.y + (mid.y - start.y) * t);
    }
    await waitForFrames(page, 4);
    await page.waitForTimeout(60);
    const midPng = await capturePngSafe(page);
    const markerMid = countGrey(midPng, REGION_MARKER);

    await page.mouse.up();
    await page.waitForFunction(() => {
        const blocks = window.__dragVm?.editingTarget?.blocks;
        return blocks?.getBlock('dragA')?.parent === 'hat' &&
            blocks?.getBlock('say')?.parent === 'dragA';
    }, null, { timeout: 5000 }).catch(() => {});
    await waitForFrames(page, 6);
    await page.waitForTimeout(250);
    const after = await vmSnapshot(page);
    const finalPng = await capturePngSafe(page);

    // ---- drag to delete over the flyout ----
    const delStart = screen(80 + 20, 260 + 20);
    const deleteAt = { x: 180, y: 300 };
    await page.mouse.move(delStart.x, delStart.y);
    await page.mouse.down();
    for (let step = 1; step <= 10; step++) {
        const t = step / 10;
        await page.mouse.move(
            delStart.x + (deleteAt.x - delStart.x) * t,
            delStart.y + (deleteAt.y - delStart.y) * t
        );
    }
    await waitForFrames(page, 3);
    const deleteFeedback = await page.evaluate(() => {
        const canvas = document.getElementById('rustwarp-canvas');
        if (canvas) {
            return { kind: 'rustwarp', cursor: getComputedStyle(canvas).cursor };
        }
        const toolbox = document.querySelector('.blocklyToolboxDiv');
        return {
            kind: 'reference',
            // BlockDragger.startBlockDrag tags the toolbox for deletable blocks
            // (core/block_dragger.js:182-187), and updateCursorDuringBlockDrag_ adds
            // `.blocklyDraggingDelete` to the dragged stack only while it is over a delete area
            // (core/block_dragger.js:364-385, core/block_svg.js:1082-1091).
            toolboxClass: toolbox ? toolbox.className : '',
            toolboxCursor: toolbox ? getComputedStyle(toolbox).cursor : '',
            draggingDeleteCount: document.querySelectorAll('.blocklyDraggingDelete').length,
        };
    });
    const deleteCursor = deleteFeedback.kind === 'rustwarp'
        ? deleteFeedback.cursor
        : `${deleteFeedback.toolboxClass}|${deleteFeedback.toolboxCursor}|draggingDelete=${deleteFeedback.draggingDeleteCount}`;
    await page.mouse.up();
    await page.waitForFunction(
        () => !window.__dragVm?.editingTarget?.blocks?.getBlock('delB'),
        null,
        { timeout: 5000 }
    ).catch(() => {});
    await waitForFrames(page, 4);
    await page.waitForTimeout(120);
    const afterDelete = await vmSnapshot(page);

    // ---- drag onto the category rail (the toolbox delete area) ----
    // `.blocklyToolboxDiv` covers the whole rail (`core/css.js:859-868`), and
    // `WorkspaceSvg.isDeleteArea` returns DELETE_AREA_TOOLBOX for it
    // (`core/workspace_svg.js:1342-1357`), so the block is deleted, not re-inserted.
    const railStart = screen(80 + 20, 330 + 20);
    const railAt = { x: 28, y: 420 };
    await page.mouse.move(railStart.x, railStart.y);
    await page.mouse.down();
    for (let step = 1; step <= 10; step++) {
        const t = step / 10;
        await page.mouse.move(
            railStart.x + (railAt.x - railStart.x) * t,
            railStart.y + (railAt.y - railStart.y) * t
        );
    }
    await waitForFrames(page, 3);
    const railCursor = await page.evaluate(() => {
        const canvas = document.getElementById('rustwarp-canvas');
        if (canvas) return getComputedStyle(canvas).cursor;
        const toolbox = document.querySelector('.blocklyToolboxDiv');
        const draggingDelete = document.querySelectorAll('.blocklyDraggingDelete').length;
        return `${toolbox ? toolbox.className : ''}|draggingDelete=${draggingDelete}`;
    });
    await page.mouse.up();
    await page.waitForFunction(
        () => !window.__dragVm?.editingTarget?.blocks?.getBlock('railB'),
        null,
        { timeout: 5000 }
    ).catch(() => {});
    await waitForFrames(page, 4);
    await page.waitForTimeout(120);
    const afterRailDelete = await vmSnapshot(page);

    // ---- click without drag: the second block toggles its whole stack ----
    const clickAt = screen(80 + 14, 500);
    await page.mouse.click(clickAt.x, clickAt.y);
    await page.waitForFunction(() => {
        const vm = window.__dragVm;
        return (vm.runtime.threads || []).some(thread => thread.topBlock === 'clickHat');
    }, null, { timeout: 2500 }).catch(() => {});
    await page.waitForTimeout(60);
    const clickThreads = await page.evaluate(() => {
        const vm = window.__dragVm;
        const target = vm.editingTarget;
        return (vm.runtime.threads || []).map(thread => ({
            topBlock: thread.topBlock,
            targetId: thread.target?.id ?? null,
            targetMatches: thread.target === target,
        }));
    });
    await page.evaluate(() => window.__dragVm.runtime.stopAll());

    return {
        kind,
        before,
        after,
        afterDelete,
        afterRailDelete,
        midPng,
        finalPng,
        idlePng: idle,
        markerMid,
        deleteCursor,
        railCursor,
        clickThreads,
    };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

function passLine(label, ok, detail) {
    return { label, ok, detail };
}

async function main() {
    const report = {
        generatedAt: new Date().toISOString(),
        build: OPTS.build,
        referenceBuild: OPTS.refBuild,
        viewport: VIEWPORT,
        checks: [],
        frames: {},
    };

    await mkdir(dirname(OPTS.out), { recursive: true });
    const browser = await chromium.launch(getChromiumLaunchOptions());

    const runOne = async (kind, url) => {
        const context = await browser.newContext({
            viewport: VIEWPORT,
            deviceScaleFactor: 1,
            locale: 'en',
            timezoneId: 'UTC',
            colorScheme: 'light',
            serviceWorkers: 'block',
        });
        const page = await context.newPage();
        const errors = [];
        page.on('pageerror', error => errors.push(String(error?.stack || error)));
        try {
            const result = await runScenario(page, kind, url);
            result.pageErrors = errors;
            return result;
        } catch (error) {
            report.checks.push(passLine(`${kind} drag scenario`, false, {
                url, error: String(error), pageErrors: errors,
            }));
            return null;
        } finally {
            await context.close();
        }
    };

    try {
        await withStaticSite(OPTS.build, async rwUrl => {
            await withStaticSite(OPTS.refBuild, async refUrl => {
                const reference = await runOne('reference', editorUrl(refUrl, 'lang=en'));
                const rustwarp = await runOne('rustwarp', editorUrl(rwUrl));
                if (!reference || !rustwarp) return;

                const midDiff = diffRegion(reference.midPng, rustwarp.midPng, REGION_MID, 16);
                const midDiff64 = diffRegion(reference.midPng, rustwarp.midPng, REGION_MID, 64);
                const finalDiff = diffRegion(reference.finalPng, rustwarp.finalPng, REGION_FINAL, 16);
                const finalDiff64 = diffRegion(reference.finalPng, rustwarp.finalPng, REGION_FINAL, 64);
                const pct = diff => Number((diff.ratio * 100).toFixed(2));
                report.frames = {
                    mid: {
                        region: REGION_MID,
                        gt16Pct: pct(midDiff),
                        gt64Pct: pct(midDiff64),
                        gt16Px: midDiff.changed,
                        gt64Px: midDiff64.changed,
                    },
                    final: {
                        region: REGION_FINAL,
                        gt16Pct: pct(finalDiff),
                        gt64Pct: pct(finalDiff64),
                        gt16Px: finalDiff.changed,
                        gt64Px: finalDiff64.changed,
                    },
                };

                const markerBase = Math.max(reference.markerMid, rustwarp.markerMid, 1);
                const markerRatio = rustwarp.markerMid / markerBase;

                const tree = snap => ({
                    dragAParent: snap.dragA?.parent ?? null,
                    dragANext: snap.dragA?.next ?? null,
                    sayParent: snap.say?.parent ?? null,
                    hatNext: snap.hat?.next ?? null,
                });
                const referenceTree = tree(reference.after);
                const rustwarpTree = tree(rustwarp.after);

                report.checks.push(passLine(
                    'insertion marker visible mid-drag',
                    reference.markerMid >= 400 && rustwarp.markerMid >= 400 && markerRatio >= 0.5,
                    `reference=${reference.markerMid}px rustwarp=${rustwarp.markerMid}px ratio=${markerRatio.toFixed(2)}`
                ));
                report.checks.push(passLine(
                    'mid-drag region pixel diff',
                    report.frames.mid.gt16Pct <= MAX_MID_GT16_PCT &&
                        report.frames.mid.gt64Pct <= MAX_MID_GT64_PCT,
                    `>16 ${report.frames.mid.gt16Pct}% (<=${MAX_MID_GT16_PCT}), >64 ${report.frames.mid.gt64Pct}% (<=${MAX_MID_GT64_PCT})`
                ));
                report.checks.push(passLine(
                    'post-drop VM block tree matches',
                    JSON.stringify(referenceTree) === JSON.stringify(rustwarpTree) &&
                        rustwarpTree.dragAParent === 'hat' &&
                        rustwarpTree.dragANext === 'say' &&
                        rustwarpTree.sayParent === 'dragA',
                    `reference=${JSON.stringify(referenceTree)} rustwarp=${JSON.stringify(rustwarpTree)}`
                ));
                report.checks.push(passLine(
                    'post-drop region pixel diff',
                    report.frames.final.gt16Pct <= MAX_FINAL_GT16_PCT &&
                        report.frames.final.gt64Pct <= MAX_FINAL_GT64_PCT,
                    `>16 ${report.frames.final.gt16Pct}% (<=${MAX_FINAL_GT16_PCT}), >64 ${report.frames.final.gt64Pct}% (<=${MAX_FINAL_GT64_PCT})`
                ));

                // Drag-to-delete over the flyout. `updateCursorDuringBlockDrag_` adds
                // `.blocklyDraggingDelete` to the dragged stack only while it is over a delete
                // area (`core/block_dragger.js:364-385`, `core/block_svg.js:1082-1091`); the
                // cursor itself is the handdelete cursor from `css.js:432-442`. RustWarp maps the
                // same state to the no-drop cursor.
                const refCursorOk = /draggingDelete=[1-9]/i.test(reference.deleteCursor || '');
                const rwCursorOk = /no-drop/i.test(rustwarp.deleteCursor || '');
                const deleted = !reference.afterDelete.delB && !rustwarp.afterDelete.delB;
                report.checks.push(passLine(
                    'drag over flyout: delete cursor + deletion',
                    refCursorOk && rwCursorOk && deleted,
                    `referenceCursor=${JSON.stringify(reference.deleteCursor)} rustwarpCursor=${JSON.stringify(rustwarp.deleteCursor)} referenceDeleted=${!reference.afterDelete.delB} rustwarpDeleted=${!rustwarp.afterDelete.delB}`
                ));

                // Same for the category rail (`Toolbox.getClientRect`, core/toolbox.js:295-330).
                const refRailCursorOk = /blocklyToolboxDelete|draggingDelete=[1-9]/i.test(reference.railCursor || '');
                const rwRailCursorOk = /no-drop/i.test(rustwarp.railCursor || '');
                const railDeleted = !reference.afterRailDelete.railB && !rustwarp.afterRailDelete.railB;
                report.checks.push(passLine(
                    'drag over category rail: delete cursor + deletion',
                    refRailCursorOk && rwRailCursorOk && railDeleted,
                    `referenceCursor=${JSON.stringify(reference.railCursor)} rustwarpCursor=${JSON.stringify(rustwarp.railCursor)} referenceDeleted=${!reference.afterRailDelete.railB} rustwarpDeleted=${!rustwarp.afterRailDelete.railB}`
                ));

                // The VM thread target id is not part of the block snapshot; require only the
                // stack root, which is what gesture.js:756-761 forwards.
                const refClick = reference.clickThreads.some(thread => thread.topBlock === 'clickHat');
                const rwClick = rustwarp.clickThreads.some(thread => thread.topBlock === 'clickHat');
                report.checks.push(passLine(
                    'click without drag toggles the stack root',
                    refClick && rwClick,
                    `referenceThreads=${JSON.stringify(reference.clickThreads.slice(0, 3))} rustwarpThreads=${JSON.stringify(rustwarp.clickThreads.slice(0, 3))}`
                ));

                report.checks.push(passLine(
                    'no page errors',
                    reference.pageErrors.length === 0 && rustwarp.pageErrors.length === 0,
                    `reference=${reference.pageErrors.length} rustwarp=${rustwarp.pageErrors.length}`
                ));
                report.snapshots = {
                    reference: { before: reference.before, after: reference.after, afterDelete: reference.afterDelete },
                    rustwarp: { before: rustwarp.before, after: rustwarp.after, afterDelete: rustwarp.afterDelete },
                };
                report.cursors = {
                    reference: reference.deleteCursor,
                    rustwarp: rustwarp.deleteCursor,
                };
                report.markerCounts = {
                    reference: reference.markerMid,
                    rustwarp: rustwarp.markerMid,
                };
                if (OPTS.shots || report.checks.some(check => !check.ok)) {
                    await saveFrames(reference, rustwarp);
                    report.shotsDir = SHOTS_DIR;
                }
            });
        });
    } catch (error) {
        report.checks.push(passLine('drag report setup', false, String(error)));
    } finally {
        await browser.close();
    }

    const failed = report.checks.filter(check => !check.ok);
    report.pass = failed.length === 0;
    await writeFile(OPTS.out, JSON.stringify(report, null, 2));
    console.log(`drag parity: ${report.pass ? 'PASS' : 'FAIL'} (${report.checks.length} checks) -> ${OPTS.out}`);
    for (const check of report.checks) {
        console.log(`  ${check.ok ? 'ok  ' : 'FAIL'} ${check.label}: ${typeof check.detail === 'string' ? check.detail : JSON.stringify(check.detail)}`);
    }
    if (!report.pass) process.exitCode = 1;
}

main().catch(error => {
    console.error(error);
    process.exitCode = 1;
});
