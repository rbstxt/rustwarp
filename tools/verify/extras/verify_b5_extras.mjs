#!/usr/bin/env node
/**
 * Batch 5 Deep Verification Harness for RustWarp (beyond verify_batches.mjs --suite=batch5).
 *
 * Verifies 6 areas:
 *  1. Modal & Green-Flag Overlay Z-Index + Stage Click Blocking (when stage clicked + ?player overlay)
 *  2. editorDragStyle: false in Fullscreen & ?player (non-draggable sprite + monitor drag/dblclick/right-click)
 *  3. Off-Stage mouse x/y clamping (-80px left, -50px top => -240, 180) + simultaneous Left+Right buttons (0 & 2)
 *  4. Universal window.blur & touchcancel stuck-drag release on workspace block drag
 *  5. Fullscreen Escape after interacting with .monitor and #question
 *  6. Slider Range Modal (Enter confirms, 0.01 step, Dark Mode readability, Tab trap, backdrop/x close)
 *     + Built-in/Extension Monitor Labels & 6-Decimal Rounding (sensing_current, music_getTempo, 1/3, -0)
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { parseArgs } from 'node:util';

import { withStaticSite } from '../../pixeldiff/static-site.mjs';
import { DEFAULT_BUILD_DIR, PNG, capturePngSafe, chromium, getChromiumLaunchOptions } from '../helpers.mjs';

const VIEWPORT = { width: 1280, height: 720 };

const { values: cli } = parseArgs({
    options: {
        build: { type: 'string', default: DEFAULT_BUILD_DIR },
        out: { type: 'string', default: '' },
        'allow-failures': { type: 'boolean', default: false },
    },
});

function checkResult(id, name, pass, details = {}, reason = null) {
    return {
        id,
        name,
        pass: Boolean(pass),
        ...(reason ? { reason } : {}),
        details,
    };
}

function parseRgb(css) {
    if (!css || typeof css !== 'string') return null;
    const m = /rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)/.exec(css);
    if (!m) return null;
    return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] !== undefined ? Number(m[4]) : 1];
}

function relativeLuminance(rgb) {
    const [r, g, b] = rgb.slice(0, 3).map(v => {
        const s = v / 255;
        return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(rgbA, rgbB) {
    if (!rgbA || !rgbB) return 0;
    const l1 = relativeLuminance(rgbA);
    const l2 = relativeLuminance(rgbB);
    const lighter = Math.max(l1, l2);
    const darker = Math.min(l1, l2);
    return (lighter + 0.05) / (darker + 0.05);
}

function scanRegion(png, rect, predicate) {
    const x0 = Math.max(0, Math.floor(rect.x));
    const y0 = Math.max(0, Math.floor(rect.y));
    const x1 = Math.min(png.width, Math.ceil(rect.x + rect.w));
    const y1 = Math.min(png.height, Math.ceil(rect.y + rect.h));
    let matches = 0;
    let total = 0;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -1;
    let maxY = -1;
    for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
            const idx = (y * png.width + x) * 4;
            const r = png.data[idx];
            const g = png.data[idx + 1];
            const b = png.data[idx + 2];
            const a = png.data[idx + 3];
            total++;
            if (predicate(r, g, b, a, x, y)) {
                matches++;
                if (x < minX) minX = x;
                if (y < minY) minY = y;
                if (x > maxX) maxX = x;
                if (y > maxY) maxY = y;
            }
        }
    }
    return {
        matches,
        total,
        bbox: matches > 0 ? { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 } : null,
    };
}

async function capturePng(page) {
    return capturePngSafe(page);
}

async function waitForFrames(page, count = 4) {
    await page.evaluate(
        n =>
            new Promise(resolve => {
                let left = n;
                const step = () => {
                    if (--left <= 0) resolve();
                    else requestAnimationFrame(step);
                };
                requestAnimationFrame(step);
            }),
        count
    );
}

async function waitForEditorReady(page, timeout = 20000) {
    await page.waitForFunction(
        () => {
            const canvas = document.getElementById('rustwarp-canvas');
            const stage = document.getElementById('stage');
            return Boolean(
                window.vm &&
                    window.rustwarpHost &&
                    window.vm.runtime?.targets?.length >= 2 &&
                    canvas &&
                    canvas.width > 0 &&
                    canvas.height > 0 &&
                    stage &&
                    stage.offsetWidth > 0
            );
        },
        null,
        { timeout }
    );
    await waitForFrames(page, 6);
    await page.waitForTimeout(250);
}

function attachPageDiagnostics(page) {
    const diag = { consoleErrors: [], pageErrors: [] };
    page.on('console', msg => {
        if (msg.type() === 'error') diag.consoleErrors.push(msg.text());
    });
    page.on('pageerror', err => {
        diag.pageErrors.push(String(err?.stack || err?.message || err));
    });
    return diag;
}

async function createContext(browser, { localStorageInit = null, colorScheme = 'light' } = {}) {
    const context = await browser.newContext({
        viewport: VIEWPORT,
        deviceScaleFactor: 1,
        locale: 'en',
        timezoneId: 'UTC',
        colorScheme,
        serviceWorkers: 'block',
    });
    await context.addInitScript(
        ({ ls }) => {
            if (ls && typeof ls === 'object') {
                for (const [k, v] of Object.entries(ls)) {
                    try {
                        if (v === null) localStorage.removeItem(k);
                        else localStorage.setItem(k, typeof v === 'string' ? v : JSON.stringify(v));
                    } catch {
                        // ignore
                    }
                }
            }
            const state = { fillTexts: [], measureTexts: [] };
            window.__rwExtraVerify = state;
            const origFillText = CanvasRenderingContext2D.prototype.fillText;
            CanvasRenderingContext2D.prototype.fillText = function (text, ...rest) {
                if (typeof text === 'string' && text.length > 0 && state.fillTexts.length < 4000) {
                    state.fillTexts.push(text);
                }
                return origFillText.call(this, text, ...rest);
            };
            const origMeasureText = CanvasRenderingContext2D.prototype.measureText;
            CanvasRenderingContext2D.prototype.measureText = function (text) {
                const m = origMeasureText.call(this, text);
                if (typeof text === 'string' && text.length > 0 && state.measureTexts.length < 4000) {
                    state.measureTexts.push(text);
                }
                return m;
            };
        },
        { ls: localStorageInit }
    );
    return context;
}

async function clearTextTelemetry(page) {
    await page.evaluate(() => {
        if (window.__rwExtraVerify) {
            window.__rwExtraVerify.fillTexts.length = 0;
            window.__rwExtraVerify.measureTexts.length = 0;
        }
    });
}

async function hasRenderedText(page, needle) {
    return page.evaluate(
        text =>
            Boolean(
                window.__rwExtraVerify &&
                    (window.__rwExtraVerify.fillTexts.some(t => t.includes(text)) ||
                        window.__rwExtraVerify.measureTexts.some(t => t.includes(text)))
            ),
        needle
    );
}

// ============================================================================
// CHECK 1: Modal & Green-Flag Overlay Z-Index + Stage Click Blocking
// ============================================================================
async function runCheck1({ baseUrl, editorUrl }, browser) {
    // Part 1A: Editor + Advanced Settings modal over Stage & visible monitor + when stage clicked
    let partA = {};
    const ctxA = await createContext(browser);
    try {
        const page = await ctxA.newPage();
        const diag = attachPageDiagnostics(page);
        await page.goto(editorUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
        await waitForEditorReady(page);

        await page.evaluate(() => {
            const vm = window.vm;
            const stage = vm.runtime.getTargetForStage();
            const sprite = vm.runtime.targets.find(t => !t.isStage);
            // Hide sprite so clicks inside stage hit the Stage target itself.
            if (sprite) sprite.setVisible(false);

            stage.createVariable('v_stage_clicks', 'stage_clicks', '', false);
            stage.variables['v_stage_clicks'].value = 0;

            const firstVarId = Object.keys(stage.variables)[0];
            vm.runtime.requestAddMonitor({
                id: firstVarId,
                opcode: 'data_variable',
                params: { VARIABLE: stage.variables[firstVarId].name },
                mode: 'default',
                visible: true,
                x: 15,
                y: 20,
                value: 42,
            });

            // Attach `when stage clicked -> change stage_clicks by 1` directly on Stage.
            stage.blocks.createBlock({
                id: 'ex1_stage_hat',
                opcode: 'event_whenstageclicked',
                inputs: {},
                fields: {},
                next: 'ex1_stage_inc',
                topLevel: true,
                shadow: false,
                x: 20,
                y: 20,
            });
            stage.blocks.createBlock({
                id: 'ex1_stage_inc',
                opcode: 'data_changevariableby',
                parent: 'ex1_stage_hat',
                inputs: { VALUE: { name: 'VALUE', block: 'ex1_stage_1', shadow: 'ex1_stage_1' } },
                fields: { VARIABLE: { name: 'VARIABLE', value: 'stage_clicks', id: 'v_stage_clicks' } },
                next: null,
                topLevel: false,
                shadow: false,
            });
            stage.blocks.createBlock({
                id: 'ex1_stage_1',
                opcode: 'math_number',
                parent: 'ex1_stage_inc',
                inputs: {},
                fields: { NUM: { name: 'NUM', value: '1' } },
                next: null,
                topLevel: false,
                shadow: true,
            });
            vm.emitWorkspaceUpdate();
            vm.renderer.draw();
        });
        await waitForFrames(page, 8);
        await page.locator('.monitor').first().waitFor({ timeout: 5000 });

        const stageBox = await page.locator('#stage').boundingBox();
        const monBox = await page.locator('.monitor').first().boundingBox();
        const emptyStageX = Math.round(stageBox.x + 120); // ~911 (inside modal body, away from monitor)
        const emptyStageY = Math.round(stageBox.y + 180); // ~273

        // Baseline sanity: confirm `when stage clicked` actually fires before modal opens.
        await page.mouse.click(emptyStageX, emptyStageY);
        await waitForFrames(page, 8);
        await page.waitForTimeout(150);
        const baselineStageClicks = await page.evaluate(() => {
            const stage = window.vm.runtime.getTargetForStage();
            const v = Number(stage.variables['v_stage_clicks']?.value ?? 0);
            stage.variables['v_stage_clicks'].value = 0;
            return v;
        });

        // Open Advanced Settings modal from menu bar (x=420, y=24)
        await clearTextTelemetry(page);
        await page.mouse.click(420, 24);
        await waitForFrames(page, 8);
        await page.waitForTimeout(250);
        const settingsModalOpened = await hasRenderedText(page, 'Advanced Settings');

        const monCx = Math.round(monBox.x + monBox.width / 2);
        const monCy = Math.round(monBox.y + monBox.height / 2);
        const modalMonitorProbe = await page.evaluate(
            ({ x, y }) => {
                const hit = document.elementFromPoint(x, y);
                const overlays = document.getElementById('stage-overlays');
                const canvas = document.getElementById('rustwarp-canvas');
                const mon = document.querySelector('.monitor');
                const ovStyle = overlays ? getComputedStyle(overlays) : null;
                const canvasStyle = canvas ? getComputedStyle(canvas) : null;
                const monStyle = mon ? getComputedStyle(mon) : null;
                return {
                    hitId: hit?.id || null,
                    hitClass: hit?.className || null,
                    hitMonitor: Boolean(hit?.closest?.('.monitor')),
                    overlaysZIndex: ovStyle?.zIndex ?? null,
                    canvasZIndex: canvasStyle?.zIndex ?? null,
                    overlaysPointerEvents: ovStyle?.pointerEvents ?? null,
                    monitorPointerEvents: monStyle?.pointerEvents ?? null,
                    overlaysClasses: overlays ? Array.from(overlays.classList) : [],
                };
            },
            { x: monCx, y: monCy }
        );

        // Click over the exact same empty Stage coordinate while Advanced Settings modal is open.
        await page.mouse.click(emptyStageX, emptyStageY);
        await waitForFrames(page, 8);
        await page.waitForTimeout(200);
        const clicksDuringModal = await page.evaluate(() =>
            Number(window.vm.runtime.getTargetForStage().variables['v_stage_clicks']?.value ?? 0)
        );

        const ovZ = Number(modalMonitorProbe.overlaysZIndex);
        const canvasZ = Number(modalMonitorProbe.canvasZIndex);
        const monitorBehindOrDisabled =
            !modalMonitorProbe.hitMonitor &&
            modalMonitorProbe.hitId === 'rustwarp-canvas' &&
            (modalMonitorProbe.monitorPointerEvents === 'none' ||
                (Number.isFinite(ovZ) && Number.isFinite(canvasZ) && ovZ < canvasZ));

        partA = {
            baselineStageClicks,
            settingsModalOpened,
            modalMonitorProbe,
            monitorBehindOrDisabled,
            clicksDuringModal,
            stageClickBlocked: baselineStageClicks >= 1 && clicksDuringModal === 0,
            pageErrors: diag.pageErrors,
        };
    } finally {
        await ctxA.close();
    }

    // Part 1B: ?player=1 before starting -> monitors sit behind Green Flag play overlay
    let partB = {};
    const ctxB = await createContext(browser);
    try {
        const page = await ctxB.newPage();
        const diag = attachPageDiagnostics(page);
        await page.goto(`${baseUrl}?player=1`, { waitUntil: 'domcontentloaded', timeout: 20000 });
        await waitForEditorReady(page);

        await page.evaluate(() => {
            const vm = window.vm;
            const stage = vm.runtime.getTargetForStage();
            const firstVarId = Object.keys(stage.variables)[0];
            vm.runtime.requestAddMonitor({
                id: firstVarId,
                opcode: 'data_variable',
                params: { VARIABLE: stage.variables[firstVarId].name },
                mode: 'default',
                visible: true,
                x: 160,
                y: 140,
                value: 99,
            });
        });
        await waitForFrames(page, 8);
        await page.waitForTimeout(200);
        await page.locator('.monitor').first().waitFor({ timeout: 5000 });

        const monBox = await page.locator('.monitor').first().boundingBox();
        const monCx = Math.round(monBox.x + monBox.width / 2);
        const monCy = Math.round(monBox.y + monBox.height / 2);

        const beforeStartProbe = await page.evaluate(
            ({ x, y }) => {
                const hit = document.elementFromPoint(x, y);
                const overlays = document.getElementById('stage-overlays');
                const canvas = document.getElementById('rustwarp-canvas');
                const mon = document.querySelector('.monitor');
                return {
                    hitId: hit?.id || null,
                    hitMonitor: Boolean(hit?.closest?.('.monitor')),
                    overlaysZIndex: overlays ? getComputedStyle(overlays).zIndex : null,
                    canvasZIndex: canvas ? getComputedStyle(canvas).zIndex : null,
                    monitorPointerEvents: mon ? getComputedStyle(mon).pointerEvents : null,
                    overlaysClasses: overlays ? Array.from(overlays.classList) : [],
                };
            },
            { x: monCx, y: monCy }
        );

        // Clicking over the monitor position while Green Flag overlay is up should hit the canvas overlay
        // and start the project, after which the monitor should become hit-testable again.
        await page.mouse.click(monCx, monCy);
        await waitForFrames(page, 8);
        await page.waitForTimeout(200);

        const afterStartProbe = await page.evaluate(
            ({ x, y }) => {
                const hit = document.elementFromPoint(x, y);
                const overlays = document.getElementById('stage-overlays');
                return {
                    hitId: hit?.id || null,
                    hitMonitor: Boolean(hit?.closest?.('.monitor')),
                    overlaysZIndex: overlays ? getComputedStyle(overlays).zIndex : null,
                };
            },
            { x: monCx, y: monCy }
        );

        const ovZ = Number(beforeStartProbe.overlaysZIndex);
        const canvasZ = Number(beforeStartProbe.canvasZIndex);
        const monitorBehindGreenFlagOverlay =
            !beforeStartProbe.hitMonitor &&
            beforeStartProbe.hitId === 'rustwarp-canvas' &&
            (beforeStartProbe.monitorPointerEvents === 'none' ||
                (Number.isFinite(ovZ) && Number.isFinite(canvasZ) && ovZ < canvasZ));

        partB = {
            beforeStartProbe,
            afterStartProbe,
            monitorBehindGreenFlagOverlay,
            monitorRestoredAfterStart: afterStartProbe.hitMonitor,
            pageErrors: diag.pageErrors,
        };
    } finally {
        await ctxB.close();
    }

    const pass =
        partA.settingsModalOpened &&
        partA.monitorBehindOrDisabled &&
        partA.stageClickBlocked &&
        partB.monitorBehindGreenFlagOverlay &&
        partB.monitorRestoredAfterStart &&
        partA.pageErrors.length === 0 &&
        partB.pageErrors.length === 0;

    const reasons = [];
    if (!partA.settingsModalOpened) reasons.push('Advanced Settings modal did not open');
    if (!partA.monitorBehindOrDisabled) {
        reasons.push(
            `monitor still hit-testable/above modal (hitId=${partA.modalMonitorProbe?.hitId}, hitMonitor=${partA.modalMonitorProbe?.hitMonitor}, ovZ=${partA.modalMonitorProbe?.overlaysZIndex}, pe=${partA.modalMonitorProbe?.monitorPointerEvents})`
        );
    }
    if (!partA.stageClickBlocked) {
        reasons.push(
            `when stage clicked not blocked during modal (baseline=${partA.baselineStageClicks}, duringModal=${partA.clicksDuringModal})`
        );
    }
    if (!partB.monitorBehindGreenFlagOverlay) {
        reasons.push(
            `?player monitor not behind Green Flag overlay before start (hitId=${partB.beforeStartProbe?.hitId}, hitMonitor=${partB.beforeStartProbe?.hitMonitor}, ovZ=${partB.beforeStartProbe?.overlaysZIndex})`
        );
    }
    if (!partB.monitorRestoredAfterStart) {
        reasons.push(`?player monitor did not become hit-testable after clicking Green Flag overlay`);
    }

    return checkResult(
        'b5_extra_1_modal_and_gf_overlay_zindex_stage_blocking',
        'Modal & ?player Green-Flag overlay z-index + when-stage-clicked blocking',
        pass,
        { modalOverStage: partA, playerGreenFlagOverlay: partB },
        reasons.join('; ') || null
    );
}

// ============================================================================
// CHECK 2: editorDragStyle: false in Fullscreen & ?player
// ============================================================================
async function testNoEditorDragOrMonitorEdit(page, label) {
    const stageBox = await page.locator('#stage').boundingBox();
    if (!stageBox || stageBox.width < 100) {
        return { ok: false, error: `#stage missing in ${label}` };
    }
    const cx = Math.round(stageBox.x + stageBox.width / 2);
    const cy = Math.round(stageBox.y + stageBox.height / 2);

    const varId = await page.evaluate(() => {
        const vm = window.vm;
        const stage = vm.runtime.getTargetForStage();
        const sprite = vm.runtime.targets.find(t => !t.isStage);
        sprite.setVisible(true);
        sprite.setDraggable(false);
        sprite.setXY(0, 0);

        const firstVarId = Object.keys(stage.variables)[0];
        stage.variables[firstVarId].value = 7;
        vm.runtime.requestAddMonitor({
            id: firstVarId,
            opcode: 'data_variable',
            params: { VARIABLE: stage.variables[firstVarId].name },
            mode: 'default',
            visible: true,
            x: 24,
            y: 24,
            value: 7,
        });
        vm.renderer.draw();
        return firstVarId;
    });
    await waitForFrames(page, 8);

    const monitor = page.locator(`.monitor[data-id="${varId}"]`);
    await monitor.waitFor({ timeout: 5000 });

    // (a) Try dragging non-draggable sprite
    await page.mouse.move(cx, cy);
    await page.mouse.down();
    await page.mouse.move(cx + 80, cy - 50, { steps: 10 });
    await waitForFrames(page, 4);
    const spriteMid = await page.evaluate(() => {
        const s = window.vm.runtime.targets.find(t => !t.isStage);
        return { x: s.x, y: s.y, previewHidden: document.getElementById('drag-preview')?.hidden ?? true };
    });
    await page.mouse.up();
    await waitForFrames(page, 4);
    const spriteAfter = await page.evaluate(() => {
        const s = window.vm.runtime.targets.find(t => !t.isStage);
        return { x: s.x, y: s.y };
    });
    const spriteZeroMove =
        Math.hypot(spriteMid.x, spriteMid.y) < 0.5 &&
        Math.hypot(spriteAfter.x, spriteAfter.y) < 0.5 &&
        spriteMid.previewHidden === true;

    // (b) Try dragging variable monitor
    const monBefore = await monitor.boundingBox();
    const vmMonBefore = await page.evaluate(id => {
        const m = window.vm.runtime.getMonitorState().get(id);
        return m ? { x: m.x, y: m.y, mode: m.mode } : null;
    }, varId);

    const monClickX = Math.round(monBefore.x + Math.min(18, monBefore.width / 2));
    const monClickY = Math.round(monBefore.y + monBefore.height / 2);
    await page.mouse.move(monClickX, monClickY);
    await page.mouse.down();
    await page.mouse.move(monClickX + 90, monClickY + 60, { steps: 8 });
    await page.mouse.up();
    await waitForFrames(page, 6);

    const monAfterDrag = await monitor.boundingBox();
    const vmMonAfterDrag = await page.evaluate(id => {
        const m = window.vm.runtime.getMonitorState().get(id);
        return m ? { x: m.x, y: m.y, mode: m.mode } : null;
    }, varId);
    const monitorZeroMove =
        Math.hypot(monAfterDrag.x - monBefore.x, monAfterDrag.y - monBefore.y) < 1 &&
        vmMonBefore &&
        vmMonAfterDrag &&
        Math.hypot(vmMonAfterDrag.x - vmMonBefore.x, vmMonAfterDrag.y - vmMonBefore.y) < 1;

    // (c) Try double-clicking variable monitor (use live bounding box in case drag moved it!) -> mode must stay "default"
    const liveBoxForDbl = await monitor.boundingBox();
    const dblX = Math.round(liveBoxForDbl.x + Math.min(18, liveBoxForDbl.width / 2));
    const dblY = Math.round(liveBoxForDbl.y + liveBoxForDbl.height / 2);
    await page.mouse.dblclick(dblX, dblY);
    await waitForFrames(page, 6);
    const modeAfterDblClick = await page.evaluate(id => {
        const el = document.querySelector(`.monitor[data-id="${id}"]`);
        const vmRec = window.vm.runtime.getMonitorState().get(id);
        return { domMode: el?.dataset?.mode ?? null, vmMode: vmRec?.mode ?? null };
    }, varId);
    const modeStayedDefault =
        modeAfterDblClick.domMode === 'default' && modeAfterDblClick.vmMode === 'default';

    // (d) Try right-clicking variable monitor (use live bounding box) -> no editor context menu should open
    const liveBoxForCtx = await monitor.boundingBox();
    const ctxX = Math.round(liveBoxForCtx.x + Math.min(18, liveBoxForCtx.width / 2));
    const ctxY = Math.round(liveBoxForCtx.y + liveBoxForCtx.height / 2);
    await page.mouse.click(ctxX, ctxY, { button: 'right' });
    await waitForFrames(page, 6);
    const contextMenuState = await page.evaluate(() => {
        const menus = [...document.querySelectorAll('.monitor-menu')];
        const visibleMenus = menus.filter(m => !m.hidden && getComputedStyle(m).display !== 'none');
        return {
            visibleCount: visibleMenus.length,
            items: visibleMenus.flatMap(m => [...m.querySelectorAll('button')].map(b => b.textContent)),
            playerOnlyProp: window.rustwarpHost?.playerOnly ?? null,
        };
    });
    const noContextMenuOpened = contextMenuState.visibleCount === 0;

    return {
        ok: spriteZeroMove && monitorZeroMove && modeStayedDefault && noContextMenuOpened,
        stageBox,
        spriteMid,
        spriteAfter,
        spriteZeroMove,
        monBefore,
        monAfterDrag,
        vmMonBefore,
        vmMonAfterDrag,
        monitorZeroMove,
        modeAfterDblClick,
        modeStayedDefault,
        contextMenuState,
        noContextMenuOpened,
    };
}

async function runCheck2({ baseUrl, editorUrl }, browser) {
    let playerRes = {};
    let fullscreenRes = {};

    // Mode A: ?player=1
    const ctxPlayer = await createContext(browser);
    try {
        const page = await ctxPlayer.newPage();
        const diag = attachPageDiagnostics(page);
        await page.goto(`${baseUrl}?player=1`, { waitUntil: 'domcontentloaded', timeout: 20000 });
        await waitForEditorReady(page);
        // Click stage center once to dismiss the Green Flag play overlay so stage & monitors are active.
        const box = await page.locator('#stage').boundingBox();
        if (box) {
            await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
            await waitForFrames(page, 6);
        }
        playerRes = await testNoEditorDragOrMonitorEdit(page, 'player');
        playerRes.pageErrors = diag.pageErrors;
    } finally {
        await ctxPlayer.close();
    }

    // Mode B: Fullscreen entered from Editor
    const ctxFs = await createContext(browser);
    try {
        const page = await ctxFs.newPage();
        const diag = attachPageDiagnostics(page);
        await page.goto(editorUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
        await waitForEditorReady(page);
        // Enter Fullscreen via top-right stage-header button (1255, 70)
        await page.mouse.click(1255, 70);
        await waitForFrames(page, 8);
        await page.waitForTimeout(250);
        fullscreenRes = await testNoEditorDragOrMonitorEdit(page, 'fullscreen');
        fullscreenRes.pageErrors = diag.pageErrors;
    } finally {
        await ctxFs.close();
    }

    const pass =
        Boolean(playerRes.ok) &&
        Boolean(fullscreenRes.ok) &&
        (playerRes.pageErrors?.length ?? 0) === 0 &&
        (fullscreenRes.pageErrors?.length ?? 0) === 0;

    const reasons = [];
    for (const [label, res] of [
        ['?player', playerRes],
        ['Fullscreen', fullscreenRes],
    ]) {
        if (!res.ok) {
            const sub = [];
            if (!res.spriteZeroMove) sub.push(`sprite moved (${JSON.stringify(res.spriteAfter)})`);
            if (!res.monitorZeroMove) sub.push(`monitor moved`);
            if (!res.modeStayedDefault) sub.push(`monitor mode changed (${JSON.stringify(res.modeAfterDblClick)})`);
            if (!res.noContextMenuOpened) sub.push(`context menu opened (${JSON.stringify(res.contextMenuState?.items)})`);
            reasons.push(`${label}: ${sub.join(', ') || res.error || 'failed'}`);
        }
    }

    return checkResult(
        'b5_extra_2_editor_drag_style_false_player_and_fullscreen',
        'editorDragStyle=false in ?player & Fullscreen: sprite & monitor drag/dblclick/contextmenu blocked',
        pass,
        { player: playerRes, fullscreen: fullscreenRes },
        reasons.join('; ') || null
    );
}

// ============================================================================
// CHECK 3: Off-Stage mouse x/y Clamping + Simultaneous Left+Right Buttons
// ============================================================================
async function runCheck3({ editorUrl }, browser) {
    const ctx = await createContext(browser);
    try {
        const page = await ctx.newPage();
        const diag = attachPageDiagnostics(page);
        await page.goto(editorUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
        await waitForEditorReady(page);

        const stageBox = await page.locator('#stage').boundingBox();
        const cx = Math.round(stageBox.x + stageBox.width / 2);
        const cy = Math.round(stageBox.y + stageBox.height / 2);

        // 3A: Hover center, then hover outside stage (-80px left, -50px top) WITHOUT button pressed
        await page.mouse.move(cx, cy);
        await waitForFrames(page, 4);
        const atCenter = await page.evaluate(() => ({
            x: window.vm.runtime.ioDevices.mouse.getScratchX(),
            y: window.vm.runtime.ioDevices.mouse.getScratchY(),
        }));

        const targetX = Math.max(1, Math.round(stageBox.x - 80));
        const targetY = Math.max(1, Math.round(stageBox.y - 50));
        await page.mouse.move(targetX, targetY, { steps: 8 });
        await waitForFrames(page, 4);
        const offStageTopLeft = await page.evaluate(() => ({
            x: window.vm.runtime.ioDevices.mouse.getScratchX(),
            y: window.vm.runtime.ioDevices.mouse.getScratchY(),
        }));
        const offstageClampedOk = offStageTopLeft.x === -240 && offStageTopLeft.y === 180;

        // 3B: Simultaneous Left (button 0) + Right (button 2) mouse buttons inside Stage
        // Load built-in TurboWarp (`tw`) extension so `tw_getButtonIsDown` primitive is exercised directly.
        await page.evaluate(async () => {
            if (!window.vm.extensionManager.isExtensionLoaded('tw')) {
                await window.rustwarpHost.send(
                    JSON.stringify({ type: 'raw', method: 'loadExtensionURL', args_json: '["tw"]' })
                );
            }
        });
        await page
            .waitForFunction(() => Boolean(window.vm?.runtime?._primitives?.tw_getButtonIsDown), null, {
                timeout: 5000,
            })
            .catch(() => {});

        await page.mouse.move(cx, cy);
        await waitForFrames(page, 3);

        const queryButtons = () =>
            page.evaluate(() => {
                const mouse = window.vm.runtime.ioDevices.mouse;
                const prim = window.vm.runtime._primitives?.tw_getButtonIsDown;
                const fakeUtil = {
                    ioQuery: (dev, fn, args) => window.vm.runtime.ioDevices[dev][fn](...args),
                };
                const io0 = Boolean(mouse.getButtonIsDown(0));
                const io2 = Boolean(mouse.getButtonIsDown(2));
                const prim0 = prim ? Boolean(prim({ MOUSE_BUTTON: 0 }, fakeUtil)) : io0;
                const prim2 = prim ? Boolean(prim({ MOUSE_BUTTON: 2 }, fakeUtil)) : io2;
                return { io0, io2, prim0, prim2, hasPrimitive: Boolean(prim) };
            });

        // Prime `usesRightClickDown` (same as a project executing `mouse button 2 down?`) and verify initial false.
        const initialButtons = await queryButtons();

        await page.mouse.down({ button: 'left' });
        await waitForFrames(page, 3);
        const afterLeftDown = await queryButtons();

        await page.mouse.down({ button: 'right' });
        await waitForFrames(page, 3);
        const whileBothDown = await queryButtons();

        await page.mouse.up({ button: 'right' });
        await waitForFrames(page, 3);
        const afterRightUp = await queryButtons();

        await page.mouse.up({ button: 'left' });
        await waitForFrames(page, 3);
        const afterAllUp = await queryButtons();

        const bothDownOk =
            afterLeftDown.prim0 === true &&
            afterLeftDown.prim2 === false &&
            whileBothDown.prim0 === true &&
            whileBothDown.prim2 === true &&
            whileBothDown.io0 === true &&
            whileBothDown.io2 === true &&
            afterRightUp.prim0 === true &&
            afterRightUp.prim2 === false &&
            afterAllUp.prim0 === false &&
            afterAllUp.prim2 === false;

        const pass = offstageClampedOk && bothDownOk && diag.pageErrors.length === 0;
        const reasons = [];
        if (!offstageClampedOk) {
            reasons.push(
                `off-stage (-80,-50) did not clamp to (-240, 180) (got x=${offStageTopLeft.x}, y=${offStageTopLeft.y})`
            );
        }
        if (!bothDownOk) {
            reasons.push(
                `simultaneous buttons 0+2 failed (whileBoth=${JSON.stringify(whileBothDown)}, afterRightUp=${JSON.stringify(afterRightUp)}, afterAllUp=${JSON.stringify(afterAllUp)})`
            );
        }

        return checkResult(
            'b5_extra_3_offstage_mouse_clamp_and_simultaneous_buttons',
            'Off-stage mouse clamp (-80,-50 => -240,180) & simultaneous left+right buttons (0 & 2)',
            pass,
            {
                stageBox,
                atCenter,
                offstageTarget: { x: targetX, y: targetY },
                offStageTopLeft,
                offstageClampedOk,
                initialButtons,
                afterLeftDown,
                whileBothDown,
                afterRightUp,
                afterAllUp,
                bothDownOk,
                pageErrors: diag.pageErrors,
            },
            reasons.join('; ') || null
        );
    } finally {
        await ctx.close();
    }
}

// ============================================================================
// CHECK 4: Universal window.blur & touchcancel Stuck-Drag Release
// ============================================================================
async function setupSingleWorkspaceBlock(page, blockId) {
    await page.evaluate(id => {
        const vm = window.vm;
        const sprite = vm.runtime.targets.find(t => !t.isStage);
        vm.setEditingTarget(sprite.id);
        // Clear any existing blocks on Sprite1 so our single Motion blue block is unambiguous.
        for (const existingId of Object.keys(sprite.blocks._blocks)) {
            sprite.blocks.deleteBlock(existingId);
        }
        sprite.blocks.createBlock({
            id,
            opcode: 'motion_movesteps',
            inputs: { STEPS: { name: 'STEPS', block: `${id}_num`, shadow: `${id}_num` } },
            fields: {},
            next: null,
            topLevel: true,
            shadow: false,
            x: 80,
            y: 80,
        });
        sprite.blocks.createBlock({
            id: `${id}_num`,
            opcode: 'math_number',
            parent: id,
            inputs: {},
            fields: { NUM: { name: 'NUM', value: '10' } },
            next: null,
            topLevel: false,
            shadow: true,
        });
        vm.emitWorkspaceUpdate();
    }, blockId);
    await waitForFrames(page, 8);
    await page.waitForTimeout(200);
}

// Motion blue (#4c97ff) scanner restricted strictly to workspace canvas (right of flyout x>=320, left of stage x<=770)
const WORKSPACE_SCAN_RECT = { x: 320, y: 100, w: 450, h: 560 };
const isMotionBlue = (r, g, b) => r >= 55 && r <= 100 && g >= 130 && g <= 175 && b >= 225;

async function findWorkspaceBlockCenter(page) {
    const png = await capturePng(page);
    const scan = scanRegion(png, WORKSPACE_SCAN_RECT, isMotionBlue);
    if (!scan.bbox || scan.matches < 100) return null;
    return {
        cx: Math.round(scan.bbox.x + scan.bbox.w / 2),
        cy: Math.round(scan.bbox.y + scan.bbox.h / 2),
        bbox: scan.bbox,
        matches: scan.matches,
    };
}

async function getBlockVmPos(page, blockId) {
    return page.evaluate(id => {
        const sprite = window.vm.runtime.targets.find(t => !t.isStage);
        const b = sprite?.blocks?.getBlock(id);
        return b ? { x: b.x, y: b.y } : null;
    }, blockId);
}

async function runCheck4({ editorUrl }, browser) {
    // 4A: window.blur mid-drag -> move mouse with buttons: 0 -> verify block NOT stuck under pointer
    let blurRes = {};
    const ctxBlur = await createContext(browser);
    try {
        const page = await ctxBlur.newPage();
        const diag = attachPageDiagnostics(page);
        await page.goto(editorUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
        await waitForEditorReady(page);
        await setupSingleWorkspaceBlock(page, 'ex4_blur_block');

        const startLoc = await findWorkspaceBlockCenter(page);
        const vmStart = await getBlockVmPos(page, 'ex4_blur_block');
        if (!startLoc) {
            blurRes = { ok: false, error: 'Could not locate workspace Motion block pixels' };
        } else {
            const cdp = await ctxBlur.newCDPSession(page);
            const midX = startLoc.cx + 90;
            const midY = startLoc.cy + 60;
            const farX = midX + 160;
            const farY = midY + 150;

            // Start drag via real CDP mousePressed + mouseMoved (buttons: 1)
            await cdp.send('Input.dispatchMouseEvent', {
                type: 'mouseMoved',
                x: startLoc.cx,
                y: startLoc.cy,
                buttons: 0,
            });
            await cdp.send('Input.dispatchMouseEvent', {
                type: 'mousePressed',
                x: startLoc.cx,
                y: startLoc.cy,
                button: 'left',
                buttons: 1,
                clickCount: 1,
            });
            for (let i = 1; i <= 6; i++) {
                await cdp.send('Input.dispatchMouseEvent', {
                    type: 'mouseMoved',
                    x: Math.round(startLoc.cx + ((midX - startLoc.cx) * i) / 6),
                    y: Math.round(startLoc.cy + ((midY - startLoc.cy) * i) / 6),
                    buttons: 1,
                });
                await waitForFrames(page, 1);
            }
            await waitForFrames(page, 4);
            const midLoc = await findWorkspaceBlockCenter(page);

            // Dispatch window.blur WITHOUT releasing mouse button (simulates Alt-Tab / focus loss mid-drag)
            await page.evaluate(() => window.dispatchEvent(new Event('blur')));
            await waitForFrames(page, 6);
            const vmAfterBlur = await getBlockVmPos(page, 'ex4_blur_block');

            // Move pointer far away with buttons: 0
            for (let i = 1; i <= 6; i++) {
                await cdp.send('Input.dispatchMouseEvent', {
                    type: 'mouseMoved',
                    x: Math.round(midX + ((farX - midX) * i) / 6),
                    y: Math.round(midY + ((farY - midY) * i) / 6),
                    buttons: 0,
                });
                await waitForFrames(page, 1);
            }
            await waitForFrames(page, 6);
            const afterMoveLoc = await findWorkspaceBlockCenter(page);
            const vmAfterMove = await getBlockVmPos(page, 'ex4_blur_block');

            const dragStarted = Boolean(midLoc) && Math.hypot(midLoc.cx - startLoc.cx, midLoc.cy - startLoc.cy) > 35;
            const driftedAfterBlur =
                afterMoveLoc && midLoc ? Math.hypot(afterMoveLoc.cx - midLoc.cx, afterMoveLoc.cy - midLoc.cy) : Infinity;
            const vmMovedOnBlur =
                Boolean(vmStart && vmAfterBlur) && Math.hypot(vmAfterBlur.x - vmStart.x, vmAfterBlur.y - vmStart.y) > 20;
            const notStuckUnderPointer = dragStarted && driftedAfterBlur < 25 && vmMovedOnBlur;

            blurRes = {
                ok: notStuckUnderPointer && diag.pageErrors.length === 0,
                startLoc,
                midLoc,
                afterMoveLoc,
                vmStart,
                vmAfterBlur,
                vmAfterMove,
                dragStarted,
                driftedAfterBlur: Number(driftedAfterBlur.toFixed(1)),
                vmMovedOnBlur,
                notStuckUnderPointer,
                pageErrors: diag.pageErrors,
            };
        }
    } finally {
        await ctxBlur.close();
    }

    // 4B: touchcancel mid-drag -> move pointer with buttons: 0 -> verify block NOT stuck under pointer
    let touchRes = {};
    const ctxTouch = await createContext(browser);
    try {
        const page = await ctxTouch.newPage();
        const diag = attachPageDiagnostics(page);
        await page.goto(editorUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
        await waitForEditorReady(page);
        await setupSingleWorkspaceBlock(page, 'ex4_touch_block');

        const startLoc = await findWorkspaceBlockCenter(page);
        const vmStart = await getBlockVmPos(page, 'ex4_touch_block');
        if (!startLoc) {
            touchRes = { ok: false, error: 'Could not locate workspace Motion block pixels' };
        } else {
            const cdp = await ctxTouch.newCDPSession(page);
            const midX = startLoc.cx + 90;
            const midY = startLoc.cy + 60;
            const farX = midX + 160;
            const farY = midY + 150;

            await cdp.send('Input.dispatchTouchEvent', {
                type: 'touchStart',
                touchPoints: [{ x: startLoc.cx, y: startLoc.cy, id: 1 }],
            });
            for (let i = 1; i <= 6; i++) {
                await cdp.send('Input.dispatchTouchEvent', {
                    type: 'touchMove',
                    touchPoints: [
                        {
                            x: Math.round(startLoc.cx + ((midX - startLoc.cx) * i) / 6),
                            y: Math.round(startLoc.cy + ((midY - startLoc.cy) * i) / 6),
                            id: 1,
                        },
                    ],
                });
                await waitForFrames(page, 1);
            }
            await waitForFrames(page, 4);
            const midLoc = await findWorkspaceBlockCenter(page);

            // Cancel touch mid-drag
            await cdp.send('Input.dispatchTouchEvent', {
                type: 'touchCancel',
                touchPoints: [],
            });
            await waitForFrames(page, 6);
            const vmAfterCancel = await getBlockVmPos(page, 'ex4_touch_block');

            // Move pointer far away with buttons: 0 (if drag stayed stuck, block jumps/follows pointer!)
            for (let i = 1; i <= 6; i++) {
                await cdp.send('Input.dispatchMouseEvent', {
                    type: 'mouseMoved',
                    x: Math.round(midX + ((farX - midX) * i) / 6),
                    y: Math.round(midY + ((farY - midY) * i) / 6),
                    buttons: 0,
                });
                await waitForFrames(page, 1);
            }
            await waitForFrames(page, 6);
            const afterMoveLoc = await findWorkspaceBlockCenter(page);
            const vmAfterMove = await getBlockVmPos(page, 'ex4_touch_block');

            const dragStarted = Boolean(midLoc) && Math.hypot(midLoc.cx - startLoc.cx, midLoc.cy - startLoc.cy) > 35;
            const driftedAfterCancel =
                afterMoveLoc && midLoc ? Math.hypot(afterMoveLoc.cx - midLoc.cx, afterMoveLoc.cy - midLoc.cy) : Infinity;
            const vmMovedOnCancel =
                Boolean(vmStart && vmAfterCancel) &&
                Math.hypot(vmAfterCancel.x - vmStart.x, vmAfterCancel.y - vmStart.y) > 20;
            const notStuckUnderPointer = dragStarted && driftedAfterCancel < 25 && vmMovedOnCancel;

            touchRes = {
                ok: notStuckUnderPointer && diag.pageErrors.length === 0,
                startLoc,
                midLoc,
                afterMoveLoc,
                vmStart,
                vmAfterCancel,
                vmAfterMove,
                dragStarted,
                driftedAfterCancel: Number(driftedAfterCancel.toFixed(1)),
                vmMovedOnCancel,
                notStuckUnderPointer,
                pageErrors: diag.pageErrors,
            };
        }
    } finally {
        await ctxTouch.close();
    }

    const pass = Boolean(blurRes.ok) && Boolean(touchRes.ok);
    const reasons = [];
    if (!blurRes.ok) {
        reasons.push(
            `window.blur left block stuck (dragStarted=${blurRes.dragStarted}, drifted=${blurRes.driftedAfterBlur}px, vmMovedOnBlur=${blurRes.vmMovedOnBlur})`
        );
    }
    if (!touchRes.ok) {
        reasons.push(
            `touchcancel left block stuck (dragStarted=${touchRes.dragStarted}, drifted=${touchRes.driftedAfterCancel}px, vmMovedOnCancel=${touchRes.vmMovedOnCancel})`
        );
    }

    return checkResult(
        'b5_extra_4_blur_and_touchcancel_stuck_drag_release',
        'Universal window.blur & touchcancel release active workspace block drag',
        pass,
        { windowBlur: blurRes, touchCancel: touchRes },
        reasons.join('; ') || null
    );
}

// ============================================================================
// CHECK 5: Fullscreen Escape After Interacting with .monitor / #question
// ============================================================================
async function runCheck5({ editorUrl }, browser) {
    const ctx = await createContext(browser);
    try {
        const page = await ctx.newPage();
        const diag = attachPageDiagnostics(page);
        await page.goto(editorUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
        await waitForEditorReady(page);

        const normalStageBox = await page.locator('#stage').boundingBox();

        // Add a visible variable monitor on Stage
        await page.evaluate(() => {
            const vm = window.vm;
            const stage = vm.runtime.getTargetForStage();
            const firstVarId = Object.keys(stage.variables)[0];
            vm.runtime.requestAddMonitor({
                id: firstVarId,
                opcode: 'data_variable',
                params: { VARIABLE: stage.variables[firstVarId].name },
                mode: 'default',
                visible: true,
                x: 20,
                y: 20,
                value: 123,
            });
        });
        await waitForFrames(page, 6);
        await page.locator('.monitor').first().waitFor({ timeout: 5000 });

        // 5A: Enter Fullscreen -> click .monitor (blurring canvas) -> press Escape -> exits Fullscreen
        await page.mouse.click(1255, 70);
        await waitForFrames(page, 8);
        await page.waitForTimeout(250);
        const fsStageBoxA = await page.locator('#stage').boundingBox();
        const enteredFsA = Boolean(fsStageBoxA && fsStageBoxA.width > normalStageBox.width + 150);

        const monBox = await page.locator('.monitor').first().boundingBox();
        await page.mouse.click(Math.round(monBox.x + monBox.width / 2), Math.round(monBox.y + monBox.height / 2));
        await waitForFrames(page, 4);
        const activeAfterMonClick = await page.evaluate(() => ({
            tag: document.activeElement?.tagName ?? null,
            id: document.activeElement?.id ?? null,
            canvasFocused: document.activeElement === document.getElementById('rustwarp-canvas'),
        }));

        await page.keyboard.press('Escape');
        await waitForFrames(page, 8);
        await page.waitForTimeout(250);
        const afterEscBoxA = await page.locator('#stage').boundingBox();
        const exitedFsAfterMonitor = Boolean(
            enteredFsA && afterEscBoxA && Math.abs(afterEscBoxA.width - normalStageBox.width) <= 20
        );

        // 5B: Ensure back in normal mode, re-enter Fullscreen -> interact with #question -> cancel -> Escape
        if (!exitedFsAfterMonitor) {
            // Force focus canvas and press Escape to reset for 5B
            await page.evaluate(() => document.getElementById('rustwarp-canvas')?.focus());
            await page.keyboard.press('Escape');
            await waitForFrames(page, 8);
            await page.waitForTimeout(200);
        }

        await page.mouse.click(1255, 70);
        await waitForFrames(page, 8);
        await page.waitForTimeout(250);
        const fsStageBoxB = await page.locator('#stage').boundingBox();
        const enteredFsB = Boolean(fsStageBoxB && fsStageBoxB.width > normalStageBox.width + 150);

        // Show #question, type into #answer, then cancel question (QUESTION(null))
        await page.evaluate(() => window.vm.runtime.emit('QUESTION', 'Escape test question?'));
        await page.locator('#question').waitFor({ state: 'visible', timeout: 3000 });
        await page.locator('#answer').fill('stale text');
        await waitForFrames(page, 3);
        await page.evaluate(() => window.vm.runtime.emit('QUESTION', null));
        await waitForFrames(page, 4);

        const questionAfterCancel = await page.evaluate(() => ({
            questionHidden: document.getElementById('question')?.hidden ?? null,
            answerValue: document.getElementById('answer')?.value ?? null,
            activeId: document.activeElement?.id ?? null,
            activeTag: document.activeElement?.tagName ?? null,
        }));

        await page.keyboard.press('Escape');
        await waitForFrames(page, 8);
        await page.waitForTimeout(250);
        const afterEscBoxB = await page.locator('#stage').boundingBox();
        const exitedFsAfterQuestion = Boolean(
            enteredFsB && afterEscBoxB && Math.abs(afterEscBoxB.width - normalStageBox.width) <= 20
        );

        const pass =
            exitedFsAfterMonitor &&
            exitedFsAfterQuestion &&
            questionAfterCancel.answerValue === '' &&
            diag.pageErrors.length === 0;

        const reasons = [];
        if (!exitedFsAfterMonitor) {
            reasons.push(
                `Escape did not exit Fullscreen after clicking .monitor (enteredFs=${enteredFsA}, activeEl=${JSON.stringify(activeAfterMonClick)}, stageW=${afterEscBoxA?.width})`
            );
        }
        if (!exitedFsAfterQuestion) {
            reasons.push(
                `Escape did not exit Fullscreen after #question cancel (enteredFs=${enteredFsB}, stageW=${afterEscBoxB?.width})`
            );
        }
        if (questionAfterCancel.answerValue !== '') {
            reasons.push(`stale #answer text remained after #question hide (${JSON.stringify(questionAfterCancel.answerValue)})`);
        }

        return checkResult(
            'b5_extra_5_fullscreen_escape_after_monitor_and_question',
            'Fullscreen Escape exits cleanly after .monitor click & #question interaction',
            pass,
            {
                normalStageBox,
                partA: { fsStageBoxA, enteredFsA, activeAfterMonClick, afterEscBoxA, exitedFsAfterMonitor },
                partB: { fsStageBoxB, enteredFsB, questionAfterCancel, afterEscBoxB, exitedFsAfterQuestion },
                pageErrors: diag.pageErrors,
            },
            reasons.join('; ') || null
        );
    } finally {
        await ctx.close();
    }
}

// ============================================================================
// CHECK 6: Slider Range Modal + Built-in/Extension Monitor Labels & Rounding
// ============================================================================
async function runCheck6({ editorUrl }, browser) {
    // Part 6A: Slider Range Modal in Dark Mode (readability, Tab trap, x close, backdrop close, Enter confirms, 0.01 step)
    let sliderRes = {};
    const ctxDark = await createContext(browser, {
        localStorageInit: { 'tw:theme': { gui: 'dark' } },
        colorScheme: 'dark',
    });
    try {
        const page = await ctxDark.newPage();
        const diag = attachPageDiagnostics(page);
        await page.goto(editorUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
        await waitForEditorReady(page);

        const varId = await page.evaluate(() => {
            const vm = window.vm;
            const stage = vm.runtime.getTargetForStage();
            const id = Object.keys(stage.variables)[0];
            stage.variables[id].value = 50;
            vm.runtime.requestAddMonitor({
                id,
                opcode: 'data_variable',
                params: { VARIABLE: stage.variables[id].name },
                mode: 'slider',
                sliderMin: 0,
                sliderMax: 100,
                isDiscrete: true,
                visible: true,
                x: 20,
                y: 20,
                value: 50,
            });
            return id;
        });
        await waitForFrames(page, 6);
        const sliderMon = page.locator(`.monitor[data-id="${varId}"][data-mode="slider"]`);
        await sliderMon.waitFor({ timeout: 5000 });

        const openSliderModal = async () => {
            await sliderMon.locator('.monitor-label').click({ button: 'right' });
            await page.getByRole('menuitem', { name: 'change slider range', exact: true }).click();
            await page.locator('dialog.monitor-range[open]').waitFor({ timeout: 3000 });
            await waitForFrames(page, 3);
        };

        await openSliderModal();

        // 1) Dark Mode readability
        const darkStyle = await page.evaluate(() => {
            const d = document.querySelector('dialog.monitor-range[open]');
            const inp = d?.querySelector('input[name="min"]');
            const rootModalBg = getComputedStyle(document.documentElement).getPropertyValue('--ui-modal-background').trim();
            return {
                dialogBg: d ? getComputedStyle(d).backgroundColor : null,
                dialogColor: d ? getComputedStyle(d).color : null,
                inputBg: inp ? getComputedStyle(inp).backgroundColor : null,
                inputColor: inp ? getComputedStyle(inp).color : null,
                rootModalBg,
            };
        });
        const dialogBgRgb = parseRgb(darkStyle.dialogBg);
        const dialogFgRgb = parseRgb(darkStyle.dialogColor);
        const inputBgRgb = parseRgb(darkStyle.inputBg);
        const inputFgRgb = parseRgb(darkStyle.inputColor);
        const dialogLum = dialogBgRgb ? relativeLuminance(dialogBgRgb) : 1;
        const inputLum = inputBgRgb ? relativeLuminance(inputBgRgb) : 1;
        const dialogContrast = contrastRatio(dialogFgRgb, dialogBgRgb);
        const inputContrast = contrastRatio(inputFgRgb, inputBgRgb);
        const darkModeReadable =
            dialogLum < 0.25 && inputLum < 0.25 && dialogContrast >= 4.5 && inputContrast >= 4.5;

        // 2) Tab focus-trap (forward wrap last->first and backward wrap first->last)
        const tabTrap = await page.evaluate(() => {
            const d = document.querySelector('dialog.monitor-range[open]');
            const focusables = [
                ...d.querySelectorAll('button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])'),
            ];
            if (focusables.length < 2) return { count: focusables.length, ready: false };
            focusables[focusables.length - 1].focus();
            return {
                count: focusables.length,
                ready: true,
                firstDesc: `${focusables[0].tagName}:${focusables[0].className || focusables[0].name || focusables[0].textContent?.trim()}`,
                lastDesc: `${focusables[focusables.length - 1].tagName}:${focusables[focusables.length - 1].value || focusables[focusables.length - 1].textContent?.trim()}`,
            };
        });
        await page.keyboard.press('Tab');
        await waitForFrames(page, 2);
        const afterForwardTab = await page.evaluate(() => {
            const d = document.querySelector('dialog.monitor-range[open]');
            const focusables = [
                ...d.querySelectorAll('button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])'),
            ];
            const el = document.activeElement;
            const id = el?.id ? `#${el.id}` : '';
            const name = el?.getAttribute?.('name') ? `[name=${el.getAttribute('name')}]` : '';
            const val = el?.tagName === 'BUTTON' && el?.value ? `[value=${el.value}]` : '';
            const cls = typeof el?.className === 'string' && el.className.trim() ? `.${el.className.trim().replace(/\s+/g, '.')}` : '';
            return {
                insideDialog: Boolean(d && d.contains(el)),
                isFirst: el === focusables[0],
                activeDesc: el ? `${el.tagName}${id}${cls}${name}${val}` : 'null',
            };
        });
        await page.keyboard.press('Shift+Tab');
        await waitForFrames(page, 2);
        const afterBackwardTab = await page.evaluate(() => {
            const d = document.querySelector('dialog.monitor-range[open]');
            const focusables = [
                ...d.querySelectorAll('button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])'),
            ];
            const el = document.activeElement;
            const id = el?.id ? `#${el.id}` : '';
            const name = el?.getAttribute?.('name') ? `[name=${el.getAttribute('name')}]` : '';
            const val = el?.tagName === 'BUTTON' && el?.value ? `[value=${el.value}]` : '';
            const cls = typeof el?.className === 'string' && el.className.trim() ? `.${el.className.trim().replace(/\s+/g, '.')}` : '';
            return {
                insideDialog: Boolean(d && d.contains(el)),
                isLast: el === focusables[focusables.length - 1],
                activeDesc: el ? `${el.tagName}${id}${cls}${name}${val}` : 'null',
            };
        });
        const tabTrapOk =
            tabTrap.ready &&
            afterForwardTab.insideDialog &&
            afterForwardTab.isFirst &&
            afterBackwardTab.insideDialog &&
            afterBackwardTab.isLast;

        // 3) Header close '×' button
        const closeBtn = page.locator(
            'dialog.monitor-range[open] header button, dialog.monitor-range[open] .monitor-range-close'
        );
        const hasCloseBtn = (await closeBtn.count()) > 0;
        let closeBtnClosed = false;
        if (hasCloseBtn) {
            await closeBtn.first().click();
            await waitForFrames(page, 4);
            closeBtnClosed = (await page.locator('dialog.monitor-range[open]').count()) === 0;
        } else {
            await page.keyboard.press('Escape');
            await waitForFrames(page, 3);
        }

        // 4) Backdrop click closes dialog
        await openSliderModal();
        await page.mouse.click(10, 10);
        await waitForFrames(page, 4);
        const backdropClosed = (await page.locator('dialog.monitor-range[open]').count()) === 0;
        if (!backdropClosed) {
            await page.keyboard.press('Escape');
            await waitForFrames(page, 3);
        }

        // 5) Enter confirms + 0.01 step for non-discrete range (0.5 .. 1.5)
        await openSliderModal();
        await page.locator('dialog.monitor-range input[name="min"]').fill('0.5');
        await page.locator('dialog.monitor-range input[name="max"]').fill('1.5');
        await page.locator('dialog.monitor-range input[name="max"]').focus();
        await page.keyboard.press('Enter');
        await waitForFrames(page, 6);
        const afterEnter = await page.evaluate(id => {
            const openCount = document.querySelectorAll('dialog.monitor-range[open]').length;
            const input = document.querySelector(`.monitor[data-id="${id}"] input[type="range"]`);
            const rec = window.vm.runtime.getMonitorState().get(id);
            return {
                dialogClosed: openCount === 0,
                min: input?.min ?? null,
                max: input?.max ?? null,
                step: input?.step ?? null,
                vmSliderMin: rec?.sliderMin ?? null,
                vmSliderMax: rec?.sliderMax ?? null,
                vmIsDiscrete: rec?.isDiscrete ?? null,
            };
        }, varId);
        const enterConfirmedOk =
            afterEnter.dialogClosed &&
            afterEnter.min === '0.5' &&
            afterEnter.max === '1.5' &&
            afterEnter.vmSliderMin === 0.5 &&
            afterEnter.vmSliderMax === 1.5 &&
            afterEnter.vmIsDiscrete === false;
        const step001Ok = afterEnter.step === '0.01';

        sliderRes = {
            ok:
                darkModeReadable &&
                tabTrapOk &&
                closeBtnClosed &&
                backdropClosed &&
                enterConfirmedOk &&
                step001Ok &&
                diag.pageErrors.length === 0,
            darkStyle,
            darkMetrics: {
                dialogLum: Number(dialogLum.toFixed(3)),
                inputLum: Number(inputLum.toFixed(3)),
                dialogContrast: Number(dialogContrast.toFixed(2)),
                inputContrast: Number(inputContrast.toFixed(2)),
            },
            darkModeReadable,
            tabTrap,
            afterForwardTab,
            afterBackwardTab,
            tabTrapOk,
            hasCloseBtn,
            closeBtnClosed,
            backdropClosed,
            afterEnter,
            enterConfirmedOk,
            step001Ok,
            pageErrors: diag.pageErrors,
        };
    } finally {
        await ctxDark.close();
    }

    // Part 6B: Built-in & Extension Monitor Labels + 6-Decimal Rounding (1/3 -> 0.333333, -0 -> "-0")
    let labelsRes = {};
    const ctxLabels = await createContext(browser);
    try {
        const page = await ctxLabels.newPage();
        const diag = attachPageDiagnostics(page);
        await page.goto(editorUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
        await waitForEditorReady(page);

        // Load built-in Music extension so `music_getTempo` is registered in VM
        await page.evaluate(async () => {
            await window.rustwarpHost.send(
                JSON.stringify({ type: 'raw', method: 'loadExtensionURL', args_json: '["music"]' })
            );
        });
        await page.waitForFunction(() => window.vm?.extensionManager?.isExtensionLoaded?.('music'), null, {
            timeout: 10000,
        });

        await page.evaluate(() => {
            const vm = window.vm;
            const stage = vm.runtime.getTargetForStage();

            stage.createVariable('v_third', 'third', '', false);
            stage.variables['v_third'].value = 1 / 3;

            stage.createVariable('v_negzero', 'negzero', '', false);
            stage.variables['v_negzero'].value = -0;

            vm.runtime.requestAddMonitor({
                id: 'ex6_current_year',
                opcode: 'sensing_current',
                params: { CURRENTMENU: 'YEAR' },
                mode: 'default',
                visible: true,
                x: 10,
                y: 10,
            });
            vm.runtime.requestAddMonitor({
                id: 'ex6_current_dow',
                opcode: 'sensing_current',
                params: { CURRENTMENU: 'DAYOFWEEK' },
                mode: 'default',
                visible: true,
                x: 10,
                y: 45,
            });
            vm.runtime.requestAddMonitor({
                id: 'music_getTempo',
                opcode: 'music_getTempo',
                params: {},
                mode: 'default',
                visible: true,
                x: 10,
                y: 80,
            });
            vm.runtime.requestAddMonitor({
                id: 'v_third',
                opcode: 'data_variable',
                params: { VARIABLE: 'third' },
                mode: 'default',
                visible: true,
                x: 10,
                y: 115,
                value: 1 / 3,
            });
            vm.runtime.requestAddMonitor({
                id: 'v_negzero',
                opcode: 'data_variable',
                params: { VARIABLE: 'negzero' },
                mode: 'default',
                visible: true,
                x: 10,
                y: 150,
                value: -0,
            });
        });

        await waitForFrames(page, 10);
        await page.locator('.monitor[data-id="v_negzero"]').waitFor({ timeout: 5000 });

        const domMonitors = await page.evaluate(() => {
            const read = id => {
                const el = document.querySelector(`.monitor[data-id="${id}"]`);
                const valEl = el?.querySelector('.monitor-value');
                return el
                    ? {
                          label: el.querySelector('.monitor-label')?.textContent?.trim() ?? null,
                          value: valEl?.textContent?.trim() ?? null,
                          pillBg: valEl ? getComputedStyle(valEl).backgroundColor : null,
                      }
                    : null;
            };
            return {
                currentYear: read('ex6_current_year'),
                currentDow: read('ex6_current_dow'),
                musicTempo: read('music_getTempo'),
                third: read('v_third'),
                negZero: read('v_negzero'),
            };
        });

        const yearLabelOk = domMonitors.currentYear?.label === 'year';
        const dowLabelOk = domMonitors.currentDow?.label === 'day of week';
        const musicBg = parseRgb(domMonitors.musicTempo?.pillBg);
        // Extension green #0FBD8C = rgb(15, 189, 140)
        const musicGreenOk =
            Boolean(musicBg) &&
            Math.abs(musicBg[0] - 15) <= 15 &&
            Math.abs(musicBg[1] - 189) <= 15 &&
            Math.abs(musicBg[2] - 140) <= 15;
        const musicLabelOk =
            Boolean(domMonitors.musicTempo?.label) &&
            domMonitors.musicTempo.label !== 'music_getTempo' &&
            /tempo/i.test(domMonitors.musicTempo.label);
        const thirdRoundedOk = domMonitors.third?.value === '0.333333';
        const negZeroOk = domMonitors.negZero?.value === '-0';

        labelsRes = {
            ok:
                yearLabelOk &&
                dowLabelOk &&
                musicLabelOk &&
                musicGreenOk &&
                thirdRoundedOk &&
                negZeroOk &&
                diag.pageErrors.length === 0,
            domMonitors,
            yearLabelOk,
            dowLabelOk,
            musicLabelOk,
            musicGreenOk,
            thirdRoundedOk,
            negZeroOk,
            pageErrors: diag.pageErrors,
        };
    } finally {
        await ctxLabels.close();
    }

    const pass = Boolean(sliderRes.ok) && Boolean(labelsRes.ok);
    const reasons = [];
    if (!sliderRes.darkModeReadable) {
        reasons.push(`slider modal dark mode unreadable (${JSON.stringify(sliderRes.darkMetrics)}, bg=${sliderRes.darkStyle?.dialogBg})`);
    }
    if (!sliderRes.tabTrapOk) reasons.push(`slider modal Tab focus-trap failed`);
    if (!sliderRes.closeBtnClosed) reasons.push(`slider modal header × close button missing/failed`);
    if (!sliderRes.backdropClosed) reasons.push(`slider modal backdrop click did not close dialog`);
    if (!sliderRes.enterConfirmedOk) {
        reasons.push(`slider modal Enter did not confirm range (${JSON.stringify(sliderRes.afterEnter)})`);
    }
    if (!sliderRes.step001Ok) reasons.push(`non-discrete slider step != "0.01" (got ${JSON.stringify(sliderRes.afterEnter?.step)})`);
    if (!labelsRes.yearLabelOk) reasons.push(`sensing_current(YEAR) label != "year" (got ${JSON.stringify(labelsRes.domMonitors?.currentYear?.label)})`);
    if (!labelsRes.dowLabelOk) reasons.push(`sensing_current(DAYOFWEEK) label != "day of week" (got ${JSON.stringify(labelsRes.domMonitors?.currentDow?.label)})`);
    if (!labelsRes.musicLabelOk || !labelsRes.musicGreenOk) {
        reasons.push(`music_getTempo monitor label/color wrong (${JSON.stringify(labelsRes.domMonitors?.musicTempo)})`);
    }
    if (!labelsRes.thirdRoundedOk) reasons.push(`1/3 did not round to "0.333333" (got ${JSON.stringify(labelsRes.domMonitors?.third?.value)})`);
    if (!labelsRes.negZeroOk) reasons.push(`-0 did not display as "-0" (got ${JSON.stringify(labelsRes.domMonitors?.negZero?.value)})`);

    return checkResult(
        'b5_extra_6_slider_range_modal_and_monitor_labels_rounding',
        'Slider range modal (Enter, 0.01 step, Dark Mode, Tab trap, ×/backdrop) & monitor labels/rounding',
        pass,
        { sliderModal: sliderRes, labelsAndRounding: labelsRes },
        reasons.join('; ') || null
    );
}

// ============================================================================
// MAIN
// ============================================================================
async function main() {
    const startedAt = new Date().toISOString();
    const checks = [];

    await withStaticSite(cli.build, async baseUrl => {
        // `web/index.html` (`/`) is the player-only homepage since PR #102
        // (`web/routing.js`). Every check here drives the editor except the
        // explicit `?player=1` cases, which stay on the site root.
        const site = { baseUrl, editorUrl: new URL('editor.html', baseUrl).href };
        const browser = await chromium.launch(getChromiumLaunchOptions());
        try {
            const runners = [
                ['b5_extra_1_modal_and_gf_overlay_zindex_stage_blocking', runCheck1],
                ['b5_extra_2_editor_drag_style_false_player_and_fullscreen', runCheck2],
                ['b5_extra_3_offstage_mouse_clamp_and_simultaneous_buttons', runCheck3],
                ['b5_extra_4_blur_and_touchcancel_stuck_drag_release', runCheck4],
                ['b5_extra_5_fullscreen_escape_after_monitor_and_question', runCheck5],
                ['b5_extra_6_slider_range_modal_and_monitor_labels_rounding', runCheck6],
            ];
            for (const [id, fn] of runners) {
                try {
                    checks.push(await fn(site, browser));
                } catch (err) {
                    checks.push(checkResult(id, id, false, { stack: err?.stack || String(err) }, `Script error: ${err?.message || err}`));
                }
            }
        } finally {
            await browser.close();
        }
    });

    const passed = checks.filter(c => c.pass).length;
    const failed = checks.length - passed;
    const report = {
        suite: 'batch5_extras',
        buildDir: cli.build,
        startedAt,
        finishedAt: new Date().toISOString(),
        summary: { total: checks.length, passed, failed },
        checks,
    };

    const json = JSON.stringify(report, null, 2);
    if (cli.out) {
        await mkdir(dirname(cli.out), { recursive: true });
        await writeFile(cli.out, json + '\n', 'utf8');
    }
    console.log(json);

    if (failed > 0 && !cli['allow-failures']) {
        process.exitCode = 1;
    }
}

await main();
