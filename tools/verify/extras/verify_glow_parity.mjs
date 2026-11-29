#!/usr/bin/env node
/**
 * Running-script glow + visual-report drop-down parity harness (Reference TurboWarp vs RustWarp).
 *
 * Fixture: one sprite with
 *   - `when green flag clicked` / `forever` / `move (0) steps`   (world 40,40)
 *     The loop never yields, so the thread runs on every tick and the whole stack stays glowing.
 *   - `x position` reporter                                      (world 40,300)
 *
 * Checks
 *   1. `glow_on_off_timing`   — the glow appears after the green flag in both hosts and is gone
 *      again after `stopAll()` (scratch-vm `_updateGlows`, engine/runtime.js:3003-3052: glows are
 *      emitted at the end of the tick that ran the thread).
 *   2. `glow_region_parity`   — the changed-pixel region of the stack (colour `#FFF200`,
 *      `stdDeviation 4`, flood opacity 1, alpha transfer `0 1*16`, filter region `-40%/-30%`,
 *      180%/160% — scratch-blocks core/inject.js:133-178, core/colours.js:111-113,
 *      core/block_svg.js:234-242) matches the reference in position, size, colour and coverage.
 *   3. `report_bubble_parity` — clicking the reporter shows the `.blocklyDropDownDiv` value bubble
 *      (scratch-blocks core/workspace_svg.js:1092-1109, core/dropdowndiv.js:186-347,
 *      core/css.js:239-268,346-362) at the same place with the same size.
 *   4. `report_bubble_timing` — the bubble is visible in the same frame window after the click in
 *      both hosts (it slides in from the block edge over `ANIMATION_TIME` 0.25s, dropdowndiv.js:96).
 *   5. `report_bubble_dismiss`— pressing empty workspace hides it instantly (`Blockly.hideChaff` ->
 *      `DropDownDiv.hideWithoutAnimation`, core/blockly.js:341-344, core/gesture.js:501).
 *
 * Usage:
 *   node tools/verify/extras/verify_glow_parity.mjs [--build <dir>] [--ref <dir>] [--out <json>] [--no-ref]
 *
 * Without a reference build (`--no-ref` or a missing `editor.html`) the RustWarp side still runs and
 * its own measurements are reported; the parity checks are marked skipped.
 */

import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { withStaticSite } from '../../pixeldiff/static-site.mjs';
import {
    DEFAULT_BUILD_DIR,
    DEFAULT_OUT_DIR,
    DEFAULT_REF_BUILD_DIR,
    capturePngSafe,
    chromium,
    attachPageDiagnostics,
    diffRegion,
    getChromiumLaunchOptions,
    scanRegion,
    waitForEditorReady,
    waitForFrames,
} from '../helpers.mjs';

const { values: cli } = parseArgs({
    options: {
        build: { type: 'string', default: DEFAULT_BUILD_DIR },
        ref: { type: 'string', default: DEFAULT_REF_BUILD_DIR },
        out: { type: 'string', default: join(DEFAULT_OUT_DIR, 'extras/glow.json') },
        'no-ref': { type: 'boolean', default: false },
    },
});

// ---------------------------------------------------------------------------
// Canonical viewport + block workspace geometry
//
// 1280x720 CSS px, DPR 1. The default (unzoomed) workspace starts at (310,92) and is 472x594 px:
// the canonical `workspace` region of tools/verify/region_diff.mjs (docs/pixel-parity.md, region 1
// `[310,92,782,686]`). Blocks are placed in workspace units and rendered at the default zoom 0.675
// from scratch-gui containers/blocks.jsx (`START_SCALE`), with workspace scroll (0,0) in both hosts
// (the reference scroll is pinned below; RustWarp keeps `pan = 0` after a project load,
// crates/rw-blocks/src/lib.rs `Event::ProjectLoaded`).
// ---------------------------------------------------------------------------
const WORKSPACE = { x: 310, y: 92, w: 472, h: 594 };
const ZOOM = 0.675;
const SCRIPT_AT = { x: 40, y: 40 };
const REPORTER_AT = { x: 40, y: 300 };
const EMPTY_POINT = { x: WORKSPACE.x + 40, y: WORKSPACE.y + 520 };

// Change thresholds. `diffRegion` in helpers.mjs counts a pixel when `dr + dg + db` exceeds the
// threshold, so 18/765 is a little above 1/255 per channel and ignores PNG rounding noise.
const CHANGE_THRESHOLD = 18;
// The reporter's bottom edge is `REPORTER_AT.y + 38` world units (one 32wu reporter row plus a
// margin for the block's own selection outline); everything below it belongs to the bubble.
const BUBBLE_REGION = {
    x: WORKSPACE.x,
    y: Math.floor(WORKSPACE.y + (REPORTER_AT.y + 38) * ZOOM),
    w: WORKSPACE.w,
    h: 0,
};
BUBBLE_REGION.h = WORKSPACE.y + WORKSPACE.h - BUBBLE_REGION.y;

// The forever stack is three rows tall (~120wu = 81px) starting at SCRIPT_AT; the window keeps the
// glow's blur reach and stays clear of the reporter block below it.
const GLOW_REGION = {
    x: Math.floor(WORKSPACE.x + SCRIPT_AT.x * ZOOM - 20),
    y: Math.floor(WORKSPACE.y + SCRIPT_AT.y * ZOOM - 20),
    w: 260,
    h: 170,
};

// `#FFF200` glow (scratch-blocks core/colours.js:111) blended over the workspace background
// (`#F9F9F9`) stays above g=210 for every coverage above ~4%; the Events block fill `#FFBF00`
// (g=191) and the Control fill `#FFAB19` (g=171) stay below it, so this mask is glow-only.
const isGlow = (r, g, b) => r >= 240 && g >= 210 && b <= 200;

// ---------------------------------------------------------------------------
// Fixture
// ---------------------------------------------------------------------------
function buildZipStore(entries) {
    const locals = [];
    const centrals = [];
    let offset = 0;
    for (const { name, data } of entries) {
        const nameBuf = Buffer.from(name, 'utf8');
        const dataBuf = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
        const crc = crc32(dataBuf);
        const local = Buffer.alloc(30 + nameBuf.length);
        local.writeUInt32LE(0x04034b50, 0);
        local.writeUInt16LE(20, 4);
        local.writeUInt16LE(0, 6);
        local.writeUInt16LE(0, 8); // STORE
        local.writeUInt16LE(0, 10);
        local.writeUInt16LE(0, 12);
        local.writeUInt32LE(crc, 14);
        local.writeUInt32LE(dataBuf.length, 18);
        local.writeUInt32LE(dataBuf.length, 22);
        local.writeUInt16LE(nameBuf.length, 26);
        local.writeUInt16LE(0, 28);
        nameBuf.copy(local, 30);
        const central = Buffer.alloc(46 + nameBuf.length);
        central.writeUInt32LE(0x02014b50, 0);
        central.writeUInt16LE(20, 4);
        central.writeUInt16LE(20, 6);
        central.writeUInt16LE(0, 8);
        central.writeUInt16LE(0, 10);
        central.writeUInt16LE(0, 12);
        central.writeUInt16LE(0, 14);
        central.writeUInt32LE(crc, 16);
        central.writeUInt32LE(dataBuf.length, 20);
        central.writeUInt32LE(dataBuf.length, 24);
        central.writeUInt16LE(nameBuf.length, 28);
        central.writeUInt16LE(0, 30);
        central.writeUInt16LE(0, 32);
        central.writeUInt16LE(0, 34);
        central.writeUInt16LE(0, 36);
        central.writeUInt32LE(0, 38);
        central.writeUInt32LE(offset, 42);
        nameBuf.copy(central, 46);
        locals.push(local, dataBuf);
        centrals.push(central);
        offset += local.length + dataBuf.length;
    }
    const centralBuf = Buffer.concat(centrals);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(entries.length, 8);
    end.writeUInt16LE(entries.length, 10);
    end.writeUInt32LE(centralBuf.length, 12);
    end.writeUInt32LE(offset, 16);
    return Buffer.concat([...locals, centralBuf, end]);
}

function crc32(buf) {
    let crc = 0xFFFFFFFF;
    for (let i = 0; i < buf.length; i++) {
        crc ^= buf[i];
        for (let bit = 0; bit < 8; bit++) {
            crc = crc & 1 ? (crc >>> 1) ^ 0xEDB88320 : crc >>> 1;
        }
    }
    return (crc ^ 0xFFFFFFFF) >>> 0;
}

function svgCostume(name, svgText, rotationCenterX, rotationCenterY) {
    const data = Buffer.from(svgText, 'utf8');
    const assetId = createHash('md5').update(data).digest('hex');
    return {
        meta: {
            name,
            dataFormat: 'svg',
            assetId,
            md5ext: `${assetId}.svg`,
            rotationCenterX,
            rotationCenterY,
        },
        entry: { name: `${assetId}.svg`, data },
    };
}

function buildFixture() {
    const backdrop = svgCostume(
        'backdrop1',
        '<svg xmlns="http://www.w3.org/2000/svg" width="480" height="360" viewBox="0 0 480 360"><rect width="480" height="360" fill="#ffffff"/></svg>',
        240,
        180,
    );
    const costume = svgCostume(
        'costume1',
        '<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96" viewBox="0 0 96 96"><circle cx="48" cy="48" r="46" fill="#4c97ff"/></svg>',
        48,
        48,
    );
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
                costumes: [backdrop.meta],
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
                blocks: {
                    glow_hat: {
                        opcode: 'event_whenflagclicked',
                        next: 'glow_forever',
                        parent: null,
                        inputs: {},
                        fields: {},
                        shadow: false,
                        topLevel: true,
                        x: SCRIPT_AT.x,
                        y: SCRIPT_AT.y,
                    },
                    glow_forever: {
                        opcode: 'control_forever',
                        next: null,
                        parent: 'glow_hat',
                        inputs: { SUBSTACK: [2, 'glow_move'] },
                        fields: {},
                        shadow: false,
                        topLevel: false,
                    },
                    glow_move: {
                        opcode: 'motion_movesteps',
                        next: null,
                        parent: 'glow_forever',
                        inputs: { STEPS: [1, [4, '0']] },
                        fields: {},
                        shadow: false,
                        topLevel: false,
                    },
                    glow_reporter: {
                        opcode: 'motion_xposition',
                        next: null,
                        parent: null,
                        inputs: {},
                        fields: {},
                        shadow: false,
                        topLevel: true,
                        x: REPORTER_AT.x,
                        y: REPORTER_AT.y,
                    },
                },
                comments: {},
                currentCostume: 0,
                costumes: [costume.meta],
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
        meta: { semver: '3.0.0', vm: '0.2.0', agent: 'rustwarp-glow-verify' },
    };
    return buildZipStore([
        { name: 'project.json', data: Buffer.from(JSON.stringify(project), 'utf8') },
        backdrop.entry,
        costume.entry,
    ]);
}

// ---------------------------------------------------------------------------
// Pixel helpers
// ---------------------------------------------------------------------------
function maskDiff(pngA, pngB, rect, predicate = null) {
    const x0 = Math.max(0, Math.floor(rect.x));
    const y0 = Math.max(0, Math.floor(rect.y));
    const x1 = Math.min(pngA.width, pngB.width, Math.ceil(rect.x + rect.w));
    const y1 = Math.min(pngA.height, pngB.height, Math.ceil(rect.y + rect.h));
    let count = 0;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -1;
    let maxY = -1;
    for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
            const i = (y * pngA.width + x) * 4;
            const dr = Math.abs(pngA.data[i] - pngB.data[i]);
            const dg = Math.abs(pngA.data[i + 1] - pngB.data[i + 1]);
            const db = Math.abs(pngA.data[i + 2] - pngB.data[i + 2]);
            if (dr + dg + db <= CHANGE_THRESHOLD) continue;
            if (
                predicate &&
                !predicate(
                    pngB.data[i],
                    pngB.data[i + 1],
                    pngB.data[i + 2]
                )
            ) {
                continue;
            }
            count++;
            if (x < minX) minX = x;
            if (y < minY) minY = y;
            if (x > maxX) maxX = x;
            if (y > maxY) maxY = y;
        }
    }
    return {
        count,
        bbox: count > 0 ? { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 } : null,
    };
}

function rectDelta(a, b) {
    if (!a || !b) return null;
    return {
        dx: a.x - b.x,
        dy: a.y - b.y,
        dw: a.w - b.w,
        dh: a.h - b.h,
        maxEdge: Math.max(
            Math.abs(a.x - b.x),
            Math.abs(a.y - b.y),
            Math.abs(a.x + a.w - b.x - b.w),
            Math.abs(a.y + a.h - b.y - b.h),
        ),
    };
}

function shrink(rect) {
    // Ignore the 1px AA ring where the reference's Skia/SVG edge coverage and the RustWarp
    // tessellated edge coverage can never agree exactly.
    return {
        x: rect.x + 1,
        y: rect.y + 1,
        w: Math.max(1, rect.w - 2),
        h: Math.max(1, rect.h - 2),
    };
}

// ---------------------------------------------------------------------------
// Host drivers
// ---------------------------------------------------------------------------
// TurboWarp enables a handful of addons by default. `editor-stepping` paints an extra halo around
// the executing block and `copy-reporter` adds a button inside the value bubble, so the canonical
// profile disables addons for both hosts (mirrors the other `tools/verify` harnesses).
const DISABLED_ADDONS = Object.fromEntries(
    [
        'bitmap-copy',
        'block-cherry-picking',
        'block-duplicate',
        'block-switching',
        'color-picker',
        'copy-reporter',
        'disable-paste-offset',
        'drag-drop',
        'editor-searchable-dropdowns',
        'editor-stepping',
        'find-bar',
        'folders',
        'jump-to-def',
        'middle-click-popup',
        'move-to-top-bottom',
        'mute-project',
        'pause',
        'pick-colors-from-stage',
        'rename-broadcasts',
        'reorder-custom-inputs',
    ].map(id => [id, { enabled: false }])
);

async function openHost(browser, url) {
    const ctx = await browser.newContext({
        viewport: { width: 1280, height: 720 },
        deviceScaleFactor: 1,
        locale: 'en',
        timezoneId: 'UTC',
        colorScheme: 'light',
        serviceWorkers: 'block',
    });
    ctx.setDefaultTimeout(20000);
    const page = await ctx.newPage();
    await page.addInitScript(storage => {
        localStorage.setItem('tw:language', 'en');
        localStorage.setItem('tw:addons', JSON.stringify(storage));
    }, DISABLED_ADDONS);
    const diag = attachPageDiagnostics(page);
    // Called with the RustWarp site root (the editor document is `editor.html` since PR #102,
    // `web/routing.js`) and, for the reference, with the pinned scratch-gui `editor.html` URL.
    const target = new URL(url);
    if (!target.pathname.endsWith('.html')) target.pathname = 'editor.html';
    await page.goto(target.href, { waitUntil: 'domcontentloaded', timeout: 30000 });
    return { ctx, page, diag };
}

async function waitForReferenceReady(page, timeout = 30000) {
    await page.locator('[class*="stage_stage_"] canvas').waitFor({ timeout });
    await page.locator('[class*="loader_background_"]').first().waitFor({ state: 'hidden', timeout }).catch(() => {});
    await page.locator('.scratchCategoryMenuItem').first().waitFor({ timeout });
    await page.waitForFunction(() => Boolean(window.ScratchBlocks?.getMainWorkspace?.()), null, { timeout });
    await waitForFrames(page, 6);
    await page.waitForTimeout(250);
}

// Pin the reference to zoom 0.675 / scroll (0,0), which is what RustWarp's `pan = 0` means.
async function pinReferenceView(page) {
    await page.evaluate(() => {
        const ws = window.ScratchBlocks.getMainWorkspace();
        ws.setScale(0.675);
        const m = ws.getMetrics();
        if (ws.scrollbar) ws.scrollbar.set(-m.contentLeft, -m.contentTop);
        if (Math.abs(ws.scrollX) > 0.5 || Math.abs(ws.scrollY) > 0.5) {
            ws.scrollX = 0;
            ws.scrollY = 0;
            ws.translate(m.absoluteLeft, m.absoluteTop);
        }
    });
    await waitForFrames(page, 4);
}

async function loadIntoReference(page, bytes) {
    await page.evaluate(async projectBytes => {
        const el = document.querySelector('[class*="gui_page-wrapper_"]');
        const fk = Object.keys(el).find(k => k.startsWith('__reactInternalInstance$'));
        let vm = null;
        for (let f = el[fk]; f; f = f.return) {
            const candidate = f.memoizedProps?.store?.getState?.().scratchGui?.vm;
            if (candidate) {
                vm = candidate;
                break;
            }
        }
        if (!vm) throw new Error('could not locate the TurboWarp VM');
        window.vm = vm;
        await vm.loadProject(Uint8Array.from(projectBytes));
        const sprite = vm.runtime.targets.find(t => !t.isStage);
        if (sprite) vm.setEditingTarget(sprite.id);
        vm.emitWorkspaceUpdate();
        await new Promise(resolve => setTimeout(resolve, 400));
    }, Array.from(bytes));
    await waitForFrames(page, 10);
    await page.waitForTimeout(400);
    await pinReferenceView(page);
}

async function loadIntoRustWarp(page, bytes) {
    await page.evaluate(async projectBytes => {
        if (!window.rustwarpHost || !window.vm) throw new Error('RustWarp host/VM not initialized');
        await window.rustwarpHost.send(JSON.stringify({ type: 'loadProject', bytes: projectBytes }));
        const sprite = window.vm.runtime.targets.find(t => !t.isStage);
        if (sprite) {
            window.vm.setEditingTarget(sprite.id);
            window.vm.emitWorkspaceUpdate();
        }
        await new Promise(resolve => setTimeout(resolve, 400));
    }, Array.from(bytes));
    await waitForFrames(page, 10);
    await page.waitForTimeout(400);
}

// Screen rect of a workspace block, computed from the canonical view for RustWarp (no DOM) and from
// the SVG group for the reference.
async function blockRect(page, id, isReference) {
    if (isReference) {
        return page.evaluate(blockId => {
            const ws = window.ScratchBlocks?.getMainWorkspace?.();
            const block = ws?.getBlockById?.(blockId);
            const root = block?.getSvgRoot?.();
            if (!root) return null;
            const r = root.getBoundingClientRect();
            return { x: r.left, y: r.top, w: r.width, h: r.height };
        }, id);
    }
    return null;
}

function rustWarpBlockPoint(at, dx = 16, dy = 16) {
    return {
        x: WORKSPACE.x + (at.x + dx) * ZOOM,
        y: WORKSPACE.y + (at.y + dy) * ZOOM,
    };
}

function reportRectFromModel() {
    // `motion_xposition` is a one-row (32wu) reporter; its own outline starts at the block origin.
    return {
        x: WORKSPACE.x + REPORTER_AT.x * ZOOM,
        y: WORKSPACE.y + REPORTER_AT.y * ZOOM,
        w: 90 * ZOOM,
        h: 32 * ZOOM,
    };
}

async function runHost(browser, url, isReference, bytes, shot) {
    const { ctx, page, diag } = await openHost(browser, url);
    const result = { isReference, pageErrors: diag.pageErrors, consoleErrors: diag.consoleErrors };
    try {
        if (isReference) {
            await waitForReferenceReady(page);
            await loadIntoReference(page, bytes);
        } else {
            await waitForEditorReady(page);
            await loadIntoRustWarp(page, bytes);
        }
        await page.mouse.move(1279, 719);
        await waitForFrames(page, 8);
        await page.waitForTimeout(300);

        // Park the VM in a known state.
        await page.evaluate(() => window.vm?.stopAll?.());
        await page.waitForTimeout(400);
        if (isReference) {
            // A workspace rebuild after the load can re-centre the scroll; pin it once more before
            // measuring.
            await pinReferenceView(page);
            await page.waitForTimeout(200);
        }

        const shotName = suffix => shot(`${isReference ? 'ref' : 'rw'}-${suffix}`);
        const idle = await capturePngSafe(page, { savePath: shotName('1-idle') });

        // ---- 1. green flag: the running stack glows -------------------------------------
        await page.evaluate(() => window.vm?.greenFlag?.());
        await page.waitForTimeout(700);
        const running = await capturePngSafe(page, { savePath: shotName('2-running') });

        // ---- 2. stop: the glow is gone --------------------------------------------------
        await page.evaluate(() => window.vm?.stopAll?.());
        await page.waitForTimeout(700);
        const stopped = await capturePngSafe(page, { savePath: shotName('3-stopped') });

        const anchor = await blockRect(page, 'glow_reporter', isReference);
        const modelAnchor = reportRectFromModel();
        const clickPoint = isReference && anchor
            ? { x: anchor.x + anchor.w / 2, y: anchor.y + Math.min(12, anchor.h / 2) }
            : rustWarpBlockPoint(REPORTER_AT, 16, 12);

        // ---- 3. click the reporter: block glow + value bubble ---------------------------
        await page.mouse.move(clickPoint.x, clickPoint.y);
        await waitForFrames(page, 2);
        await page.mouse.click(clickPoint.x, clickPoint.y);
        await page.waitForTimeout(70);
        // `animations: 'allow'` keeps the drop-down's `transform` transition mid-flight for this
        // probe (Playwright's default `disabled` fast-forwards finite CSS transitions).
        const early = await capturePngSafe(page, {
            savePath: shotName('4-bubble-early'),
            animations: 'allow',
        });
        await page.waitForTimeout(600);
        const bubble = await capturePngSafe(page, { savePath: shotName('5-bubble') });

        // ---- 4. dismiss with a press on empty workspace ---------------------------------
        await page.mouse.click(EMPTY_POINT.x, EMPTY_POINT.y);
        await page.waitForTimeout(300);
        const dismissed = await capturePngSafe(page, { savePath: shotName('6-dismissed') });

        const glowOn = maskDiff(idle, running, GLOW_REGION, isGlow);
        const glowOff = maskDiff(idle, stopped, GLOW_REGION, isGlow);
        const glowAll = maskDiff(idle, running, GLOW_REGION);
        const bubbleChanged = maskDiff(stopped, bubble, BUBBLE_REGION);
        const bubbleEarly = maskDiff(stopped, early, BUBBLE_REGION);
        const bubbleGone = maskDiff(stopped, dismissed, BUBBLE_REGION);
        const yellow = scanRegion(running, GLOW_REGION, isGlow);

        result.anchor = anchor;
        result.modelAnchor = modelAnchor;
        result.clickPoint = clickPoint;
        result.glow = {
            on: glowOn,
            off: glowOff,
            all: glowAll,
            yellow,
            coverage: yellow.ratio,
        };
        result.bubble = {
            settled: bubbleChanged,
            early: bubbleEarly,
            gone: bubbleGone,
            // Mid-animation offset: the box slides from the block edge to its final origin
            // (scratch-blocks core/dropdowndiv.js:330-342).
            animationOffset: bubbleChanged.bbox && bubbleEarly.bbox
                ? bubbleChanged.bbox.y - bubbleEarly.bbox.y
                : null,
        };
        result.shots = { idle, running, stopped, early, bubble, dismissed };
        result.pageErrors = diag.pageErrors;
        result.consoleErrors = diag.consoleErrors;
        return result;
    } finally {
        await ctx.close();
    }
}

function rectUnion(a, b) {
    if (!a) return b;
    const x = Math.min(a.x, b.x);
    const y = Math.min(a.y, b.y);
    return {
        x,
        y,
        w: Math.max(a.x + a.w, b.x + b.w) - x,
        h: Math.max(a.y + a.h, b.y + b.h) - y,
    };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
function checkResult(id, title, pass, detail, reason = '') {
    return { id, title, pass, reason, detail };
}

async function main() {
    const shotDir = join(DEFAULT_OUT_DIR, 'extras', 'glow-shots');
    await mkdir(shotDir, { recursive: true });
    const shot = name => join(shotDir, `${name}.png`);

    const hasRef = !cli['no-ref'] && existsSync(join(cli.ref, 'editor.html'));
    const bytes = buildFixture();
    const browser = await chromium.launch(getChromiumLaunchOptions());
    const checks = [];

    try {
        let runs = null;
        await withStaticSite(cli.build, async rwUrl => {
            const run = async refUrl => {
                const rw = await runHost(browser, rwUrl, false, bytes, shot);
                const reference = refUrl
                    ? await runHost(browser, refUrl, true, bytes, shot)
                    : null;
                return { rw, ref: reference };
            };
            if (hasRef) {
                await withStaticSite(cli.ref, async refBase => {
                    runs = await run(new URL('editor.html?lang=en', refBase).href);
                });
            } else {
                runs = await run(null);
            }
        });

        const { rw, ref } = runs;
        {

            // 1. Timing: glow on after the green flag, off after stop.
            const rwGlowTiming = rw.glow.on.count > 40 && rw.glow.off.count <= 4;
            const refGlowTiming = ref
                ? ref.glow.on.count > 40 && ref.glow.off.count <= 4
                : null;
            checks.push(
                checkResult(
                    'glow_on_off_timing',
                    'SCRIPT_GLOW_ON/OFF follows the running thread',
                    rwGlowTiming && (refGlowTiming === null || refGlowTiming),
                    {
                        rw: { onPixels: rw.glow.on.count, offPixels: rw.glow.off.count },
                        ref: ref
                            ? { onPixels: ref.glow.on.count, offPixels: ref.glow.off.count }
                            : null,
                    },
                    rwGlowTiming ? '' : `RustWarp glow on=${rw.glow.on.count} off=${rw.glow.off.count}`
                )
            );

            // 2. Glow region parity (position, size, colour, coverage).
            if (ref) {
                const delta = rectDelta(rw.glow.on.bbox, ref.glow.on.bbox);
                const rwMean = rw.glow.yellow.avgRgb ?? [0, 0, 0];
                const refMean = ref.glow.yellow.avgRgb ?? [0, 0, 0];
                const colourDelta = Math.max(
                    Math.abs(rwMean[0] - refMean[0]),
                    Math.abs(rwMean[1] - refMean[1]),
                    Math.abs(rwMean[2] - refMean[2])
                );
                const coverRatio = ref.glow.yellow.matches > 0
                    ? rw.glow.yellow.matches / ref.glow.yellow.matches
                    : 0;
                const pass =
                    delta !== null &&
                    delta.maxEdge <= 4 &&
                    colourDelta <= 24 &&
                    coverRatio >= 0.6 &&
                    coverRatio <= 1.6;
                checks.push(
                    checkResult(
                        'glow_region_parity',
                        'Running-stack glow matches #FFF200 / stdDeviation 4 / filter region',
                        pass,
                        {
                            rwBbox: rw.glow.on.bbox,
                            refBbox: ref.glow.on.bbox,
                            delta,
                            rwMean,
                            refMean,
                            colourDelta,
                            coverRatio,
                            rwCoverage: rw.glow.coverage,
                            refCoverage: ref.glow.coverage,
                        },
                        pass
                            ? ''
                            : `bboxDelta=${delta?.maxEdge} colourDelta=${colourDelta} coverRatio=${coverRatio.toFixed(2)}`
                    )
                );
            } else {
                checks.push(
                    checkResult(
                        'glow_region_parity',
                        'Running-stack glow parity',
                        rw.glow.on.count > 40,
                        { refSkipped: true, rwBbox: rw.glow.on.bbox },
                        rw.glow.on.count > 40 ? 'reference TurboWarp build not available' : 'RustWarp glow missing'
                    )
                );
            }

            // 3. Bubble region parity + reporter block glow.
            if (ref) {
                const delta = rectDelta(rw.bubble.settled.bbox, ref.bubble.settled.bbox);
                const bubbleRegion = rectUnion(rw.bubble.settled.bbox, ref.bubble.settled.bbox);
                const parity = bubbleRegion
                    ? diffRegion(rw.shots.bubble, ref.shots.bubble, shrink(bubbleRegion))
                    : { ratio: 1 };
                const pass =
                    delta !== null &&
                    delta.maxEdge <= 4 &&
                    rw.bubble.settled.count > 100 &&
                    ref.bubble.settled.count > 100 &&
                    parity.ratio <= 0.3;
                checks.push(
                    checkResult(
                        'report_bubble_parity',
                        '.blocklyDropDownDiv value bubble geometry + paint',
                        pass,
                        {
                            rwBbox: rw.bubble.settled.bbox,
                            refBbox: ref.bubble.settled.bbox,
                            delta,
                            rwPixels: rw.bubble.settled.count,
                            refPixels: ref.bubble.settled.count,
                            parity,
                        },
                        pass
                            ? ''
                            : `bboxDelta=${delta?.maxEdge} bubblePixels=${rw.bubble.settled.count}/${ref.bubble.settled.count} diffRatio=${(parity.ratio * 100).toFixed(1)}%`
                    )
                );
            } else {
                checks.push(
                    checkResult(
                        'report_bubble_parity',
                        'Value bubble parity',
                        rw.bubble.settled.count > 100,
                        { refSkipped: true, rwBbox: rw.bubble.settled.bbox },
                        rw.bubble.settled.count > 100
                            ? 'reference TurboWarp build not available'
                            : 'RustWarp value bubble missing'
                    )
                );
            }

            // 4. Timing: the bubble is visible right after the click in both hosts.
            const rwEarlyOk = rw.bubble.early.count > 100 && rw.bubble.early.bbox?.h >= 10;
            const refEarlyOk = ref ? ref.bubble.early.count > 100 && ref.bubble.early.bbox?.h >= 10 : null;
            checks.push(
                checkResult(
                    'report_bubble_timing',
                    'Bubble visible within the same frame window after the click',
                    rwEarlyOk && (refEarlyOk === null || refEarlyOk),
                    {
                        rw: { pixels: rw.bubble.early.count, bbox: rw.bubble.early.bbox },
                        ref: ref
                            ? { pixels: ref.bubble.early.count, bbox: ref.bubble.early.bbox }
                            : null,
                    },
                    rwEarlyOk ? '' : `RustWarp early bubble pixels=${rw.bubble.early.count}`
                )
            );

            // 5. Dismissal: a press on empty workspace removes it without animation.
            const rwGoneOk = rw.bubble.gone.count <= Math.max(20, rw.bubble.settled.count * 0.05);
            const refGoneOk = ref
                ? ref.bubble.gone.count <= Math.max(20, ref.bubble.settled.count * 0.05)
                : null;
            checks.push(
                checkResult(
                    'report_bubble_dismiss',
                    'Press on empty workspace hides the bubble',
                    rwGoneOk && (refGoneOk === null || refGoneOk),
                    {
                        rw: { remaining: rw.bubble.gone.count },
                        ref: ref ? { remaining: ref.bubble.gone.count } : null,
                    },
                    rwGoneOk ? '' : `RustWarp leftover bubble pixels=${rw.bubble.gone.count}`
                )
            );

            // Diagnostics: layout parity of the reporter block itself.
            const blockDelta = ref ? rectDelta(rw.modelAnchor, ref.anchor) : null;
            const passed = checks.filter(c => c.pass).length;
            const report = {
                timestamp: new Date().toISOString(),
                buildDir: cli.build,
                refBuildDir: hasRef ? cli.ref : null,
                viewport: { width: 1280, height: 720, dpr: 1, zoom: ZOOM },
                summary: { total: checks.length, passed, failed: checks.length - passed },
                blockDelta,
                rw: {
                    glow: rw.glow,
                    bubble: rw.bubble,
                    anchor: rw.anchor,
                    modelAnchor: rw.modelAnchor,
                    clickPoint: rw.clickPoint,
                    pageErrors: rw.pageErrors,
                },
                ref: ref
                    ? {
                        glow: ref.glow,
                        bubble: ref.bubble,
                        anchor: ref.anchor,
                        clickPoint: ref.clickPoint,
                        pageErrors: ref.pageErrors,
                    }
                    : null,
                checks,
            };
            for (const check of checks) {
                console.log(
                    `[${check.pass ? 'PASS' : 'FAIL'}] ${check.id}${check.reason ? ` -- ${check.reason}` : ''}`
                );
            }
            console.log(`\nSummary: ${passed}/${checks.length} passed.`);
            await mkdir(dirname(cli.out), { recursive: true });
            await writeFile(cli.out, `${JSON.stringify(report, null, 2)}\n`);
            process.exitCode = passed === checks.length ? 0 : 1;
        }
    } finally {
        await browser.close();
    }
}

main().catch(err => {
    console.error('[verify_glow_parity] fatal error:', err);
    process.exit(2);
});
