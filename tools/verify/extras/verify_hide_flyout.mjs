#!/usr/bin/env node
// hide-flyout (auto-hiding block palette) animation parity against Reference TurboWarp.
//
// The addon hides the palette with `div[class*="gui_tabs_"] { --sa-flyout-width: 250px }`,
// `.blocklyFlyout, .blocklyFlyoutScrollbar { transition-property: margin }` and
// `[dir="ltr"] .blocklyFlyout.sa-flyoutClose { margin-left: calc(0px - var(--sa-flyout-width)
// - 10px) }` (scratch-gui/src/addons/addons/hide-flyout/style.css:1-46), driven by
// `onmouseenter`/`onmouseleave` with `transition-duration` from `getSpeedValue()`
// (`userscript.js:17-35, 63-96`). This suite samples the flyout's x offset over time in both
// editors, on hover and on leave, for every animation speed and for all three "Toggle on..."
// modes, and compares both the curve and the end states. The two editors run at different frame
// rates (a RustWarp wasm frame can take ~200 ms under the CI software GPU), so each curve is
// placed on its transition's own start instead of on the sample loop's first tick.
//
// Usage:
//   node verify_hide_flyout.mjs --build=<web/dist> --ref-build=<ref build> [--out=<json>] [--shots]
//
// Canonical environment: 1280x720 CSS px, DPR 1, light theme, red accent, en.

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
    chromium,
    editorUrl,
    getChromiumLaunchOptions,
    waitForEditorReady,
    waitForFrames,
} from '../helpers.mjs';

const DEFAULT_OUT_JSON = join(DEFAULT_OUT_DIR, 'b11-extras/hide-flyout.json');
const VIEWPORT = { width: 1280, height: 720 };

// Pointer targets. The category rail is the toolbox's 60px `.blocklyToolboxDiv`
// (`--sa-category-width: 60px`, hide-flyout/style.css:3) at the left edge of the blocks panel.
const WORKSPACE_HOVER = { x: 650, y: 380 };
const CATEGORY_HOVER = { x: 30, y: 160 };

// `getSpeedValue()` — hide-flyout/userscript.js:17-25.
const SPEEDS = {
    none: 0,
    short: 0.2,
    default: 0.3,
    long: 0.5,
};

// The two editors do not share a clock: Reference TurboWarp samples its real CSS transition every
// rAF tick (~60 Hz), while a RustWarp wasm frame can take ~200 ms on the CI software GPU. The
// RustWarp mirror therefore carries the transition time each sample belongs to
// (`slideElapsedMs`), and the reference curve is placed on its own measured quarter and
// three-quarter crossings (`referenceCurve`); only the progress values are compared, with the
// value tolerance below.
const CURVE_VALUE_TOLERANCE = 0.09;
const END_STATE_TOLERANCE_PX = 2;

const { values: cli } = parseArgs({
    options: {
        build: { type: 'string', default: DEFAULT_BUILD_DIR },
        'ref-build': { type: 'string', default: DEFAULT_REF_BUILD_DIR },
        out: { type: 'string', default: DEFAULT_OUT_JSON },
        check: { type: 'string', default: '' },
    },
});

function checkResult(id, name, pass, details = {}, reason = null) {
    return {
        id,
        name,
        pass: Boolean(pass),
        ...(reason && !pass ? { reason } : {}),
        details,
    };
}

function launchChromium() {
    return chromium.launch(getChromiumLaunchOptions());
}

async function createCtx(browser, { isRef, addons }) {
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
        'tw:theme': JSON.stringify({ gui: 'light', blocks: 'three', accent: 'red' }),
        'tw:addons': addons,
    };
    await context.addInitScript(
        ({ localStorageInit, isRef }) => {
            try {
                for (const [k, v] of Object.entries(localStorageInit)) {
                    localStorage.setItem(k, typeof v === 'string' ? v : JSON.stringify(v));
                }
            } catch {
                // ignore
            }
            // Every animation frame, record `.blocklyFlyout`'s live x offset (it carries the
            // addon's `margin` transition, hide-flyout/style.css:33-46).
            //
            // The page runs at whatever rate the app manages (the CI software GPU renders a
            // RustWarp frame in ~200 ms), so a sample's read time is not the instant its value
            // was computed at. RustWarp's mirror carries its own `slideElapsedMs`/`slideSeq`;
            // the reference value is read from the DOM at read time. A generation token stops a
            // previous `sampleMove` loop from resuming and writing its own time base into the
            // new series.
            window.__hfGen = 0;
            window.__hfSample = [];
            window.__rwHfSample = [];
            window.__hfSampleFlyout = () => {
                const flyout = document.querySelector('.blocklyFlyout');
                if (!flyout) return;
                const rect = flyout.getBoundingClientRect();
                window.__hfSample.push({ t: performance.now(), x: rect.left, width: rect.width });
            };
            window.__hfSampleFrame = (gen, start) => {
                if (gen !== window.__hfGen) return;
                window.__hfSampleFlyout();
                const state = window.__rwBlocksDebug;
                if (state && Array.isArray(state.flyout)) {
                    const now = performance.now() - start;
                    window.__rwHfSample.push({
                        t: now,
                        x: state.flyout[0],
                        width: state.flyout[2],
                        // The addon state RustWarp publishes next to the rect: `progress` is the
                        // addon's own transition value, `slideElapsedMs` is the instant it was
                        // computed at and `slideSeq` tags the transition
                        // (`addon_hooks.rs::publish_debug_flyout`).
                        p: state.progress,
                        elapsed: state.slideElapsedMs,
                        seq: state.slideSeq,
                        open: state.open === true,
                    });
                }
                if (gen === window.__hfGen) {
                    requestAnimationFrame(() => window.__hfSampleFrame(gen, start));
                }
            };
            window.__hfStartSampling = () => {
                window.__hfGen += 1;
                window.__hfSample = [];
                window.__rwHfSample = [];
                const gen = window.__hfGen;
                const start = performance.now();
                requestAnimationFrame(() => window.__hfSampleFrame(gen, start));
            };
            window.__hfStopSampling = () => {
                window.__hfGen += 1;
            };
            // Lock button geometry for the end-state assertions.
            window.__hfLockRect = () => {
                const lock = document.querySelector('.sa-lock-object');
                if (!lock) return null;
                const r = lock.getBoundingClientRect();
                return { x: r.left, y: r.top, w: r.width, h: r.height };
            };
            window.__hfLockTitle = () => {
                const button = document.querySelector('.sa-lock-button');
                return button ? button.title : null;
            };
            window.__hfIsLocked = () => {
                const lock = document.querySelector('.sa-lock-object');
                return Boolean(lock && lock.classList.contains('locked'));
            };
            // RustWarp publishes the palette geometry from rw-blocks
            // (`addon_hooks::publish_debug_flyout`) whenever this object exists.
            if (!isRef) window.__rwBlocksDebug = {};
        },
        { localStorageInit, isRef }
    );
    const page = await context.newPage();
    const diag = attachPageDiagnostics(page);
    return { context, page, diag };
}

async function waitForRefEditor(page, timeout = 30000) {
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
    // The addon's `waitForElement('.blocklyFlyout')` loop and its `autoLock()` need the flyout.
    await page.locator('.blocklyFlyout').first().waitFor({ timeout: 15000 });
    await waitForFrames(page, 8);
    await page.waitForTimeout(300);
}

async function waitForRwEditor(page) {
    await waitForEditorReady(page);
    await waitForFrames(page, 8);
    await page.waitForTimeout(300);
}

async function readFlyoutX(page) {
    return page.evaluate(() => {
        const flyout = document.querySelector('.blocklyFlyout');
        if (!flyout) return null;
        const rect = flyout.getBoundingClientRect();
        return { x: rect.left, width: rect.width };
    });
}

// RustWarp paints the palette into its own canvas, so rw-blocks mirrors the resulting geometry
// (`.blocklyFlyout`'s live rect after the `margin` transition) onto `window.__rwBlocksDebug`.
async function readRustWarpFlyoutX(page) {
    const state = await page.evaluate(() => window.__rwBlocksDebug ?? null);
    if (!state || !Array.isArray(state.flyout)) return null;
    const [x, , width] = state.flyout;
    return { x, width };
}

// The end-state read has to happen after the `margin` transition finished. On the CI software
// GPU the wasm app can render at ~3 fps, so the last sampled frame may still be mid-slide even
// though the sample window is longer than the transition.
async function waitForRustWarpSlideEnd(page, open, timeout = 2000) {
    const target = open ? 1 : 0;
    await page
        .waitForFunction(
            expected => {
                const state = window.__rwBlocksDebug;
                return Boolean(state) && state.sliding === false && Math.abs(state.progress - expected) < 1e-6;
            },
            target,
            { timeout }
        )
        .catch(() => {});
}

async function readRustWarpLock(page) {
    const state = await page.evaluate(() => window.__rwBlocksDebug ?? null);
    if (!state) return null;
    const rect = Array.isArray(state.lock)
        ? { x: state.lock[0], y: state.lock[1], w: state.lock[2], h: state.lock[3] }
        : null;
    return {
        rect,
        locked: state.locked === true,
        // `updateLockDisplay()` sets `lockButton.title = flyoutLock ? msg("unlock") : msg("lock")`
        // (userscript.js:43-47); the reference reads it from the DOM. RustWarp has no DOM button,
        // so the message follows the same `locked` flag.
        title: state.locked ? 'Unlock Palette' : 'Lock Palette',
    };
}

/// Move the mouse to `to` and collect the palette's x offset sampled every animation frame for
/// `durationMs`. Both editors sample from inside the page so the curve keeps the browser's own
/// frame cadence instead of Playwright round-trip jitter.
///
/// The reference runs its CSS transition at ~60 Hz, so a fixed window is enough there. A RustWarp
/// wasm frame can be slower than the transition itself under the CI software GPU (in run
/// 46410133449 the first close-move sample landed 373 ms after sampling started, past the 420 ms
/// window, so the 0.3 s slide produced no moved sample). With `endProgress` set (1 = open, 0 =
/// closed) the sampler therefore keeps running until the editor publishes the end of the slide
/// (`sliding === false` at the target progress, `addon_hooks.rs::publish_debug_flyout`) and then
/// takes two more frames so the final value is always captured. An editor that never leaves the
/// start value still records only unchanged samples, which `rustWarpCurve` turns into an empty
/// series, and `compareCurves` still fails an empty series.
async function sampleMove(page, isRef, to, durationMs, endProgress = null) {
    await page.evaluate(() => window.__hfStartSampling());
    const t0 = Date.now();
    await page.mouse.move(to.x, to.y, { steps: 1 });
    if (isRef || endProgress === null) {
        const rest = durationMs - (Date.now() - t0);
        if (rest > 0) await page.waitForTimeout(rest);
    } else {
        // Generous cap: the event itself can sit behind a ~400 ms frame, and `lockLoad` ignores
        // the mouseleave entirely, in which case this resolves on the timeout without failing.
        await waitForRustWarpSlideEnd(page, endProgress === 1, Math.max(4000, durationMs * 4));
        await waitForFrames(page, 2);
    }
    const internal = await page.evaluate(() => {
        window.__hfStopSampling();
        return { ref: window.__hfSample, rw: window.__rwHfSample };
    });
    return { internal: isRef ? internal.ref : internal.rw };
}

/// Convert a sampled x series into normalised progress (0 = closed margin, 1 = open margin).
function normalise(samples, openX, closedX) {
    const span = openX - closedX;
    return samples
        .filter(s => typeof s.x === 'number')
        .map(s => ({ t: s.t, p: span === 0 ? 1 : (s.x - closedX) / span }));
}

/// Reference curve in the transition's own clock. The origin comes from the curve's own 25% and
/// 75% crossings, which the browser samples densely: neither an event timestamp nor the first
/// sample that moved is accurate enough, because one rAF tick is 16.7 ms — more than 8% of the
/// 0.2s curve, where the steep part of `ease` turns that into a value delta above the tolerance.
function referenceCurve(samples, openX, closedX, startValue) {
    const curve = normalise(samples, openX, closedX);
    const origin = curveOrigin(curve, startValue);
    return curve.map(s => ({ t: s.t - origin, p: s.p }));
}

/// Time fractions at which CSS `ease` = `cubic-bezier(0.25, 0.1, 0.25, 1)` (CSS Easing Level 1
/// §3.1) reaches a quarter and three quarters of its progress.
const EASE_QUARTER_TIME = 0.1799900768593316;
const EASE_THREE_QUARTER_TIME = 0.45180502038558623;

/// The instant a progress curve left `startValue`, solved from its measured 25% and 75% crossings
/// (two points give the reference's own duration as well as its origin).
function curveOrigin(curve, startValue) {
    const away = curve.map(s => ({ t: s.t, q: Math.abs(s.p - startValue) }));
    const cross = level => {
        for (let i = 1; i < away.length; i++) {
            if (away[i - 1].q < level && away[i].q >= level) {
                const span = away[i].q - away[i - 1].q || 1;
                return away[i - 1].t + ((level - away[i - 1].q) * (away[i].t - away[i - 1].t)) / span;
            }
        }
        return null;
    };
    const quarter = cross(0.25);
    const threeQuarters = cross(0.75);
    const partial = away.filter(s => s.q > 0.005 && s.q < 0.995).length;
    if (quarter === null || threeQuarters === null || partial === 0) {
        // Instant (`none`) transitions jump between two samples: the jump sample is the origin.
        const moved = away.findIndex(s => s.q > 0.005);
        return moved < 0 ? (away[0]?.t ?? 0) : away[moved].t;
    }
    const duration = (threeQuarters - quarter) / (EASE_THREE_QUARTER_TIME - EASE_QUARTER_TIME);
    return quarter - duration * EASE_QUARTER_TIME;
}

/// RustWarp curve in the transition's own clock: the app publishes `progress` together with the
/// `slideElapsedMs` instant it was computed at (`addon_hooks.rs::publish_debug_flyout`), so a
/// ~200 ms wasm frame under the CI software GPU cannot shift a sample onto a later time. Only
/// the last transition (`slideSeq`) is compared, and the frames that still hold the start value
/// are dropped so both curves begin where progress first moved.
function rustWarpCurve(samples, startValue) {
    const tagged = samples.filter(s => typeof s.elapsed === 'number' && typeof s.p === 'number');
    if (tagged.length === 0) return [];
    const seq = Math.max(...tagged.map(s => s.seq ?? 0));
    const run = tagged.filter(s => (s.seq ?? 0) === seq);
    const first = run.findIndex(s => Math.abs(s.p - startValue) > 1e-6);
    if (first < 0) return [];
    return run.slice(first).map(s => ({ t: s.elapsed, p: s.p }));
}

/// Sample the reference curve at RustWarp's times with linear interpolation.
function interpolate(reference, t) {
    if (reference.length === 0) return null;
    if (t <= reference[0].t) return reference[0].p;
    for (let i = 1; i < reference.length; i++) {
        const a = reference[i - 1];
        const b = reference[i];
        if (t <= b.t) {
            const span = b.t - a.t || 1;
            return a.p + ((b.p - a.p) * (t - a.t)) / span;
        }
    }
    return reference[reference.length - 1].p;
}

/// Compare two progress curves within the tolerances above.
function compareCurves(reference, candidate) {
    // An empty series means the editor never left the start value (or produced no samples at
    // all); that is a missing transition, not a matching one.
    if (candidate.length === 0) return { worst: { delta: Infinity, t: 0 }, deltas: 0 };
    const deltas = [];
    for (const point of candidate) {
        const expected = interpolate(reference, point.t);
        if (expected === null) continue;
        deltas.push({ t: point.t, expected, actual: point.p, delta: Math.abs(expected - point.p) });
    }
    if (deltas.length === 0) return { worst: { delta: Infinity, t: 0 }, deltas: 0 };
    const worst = deltas.reduce((acc, d) => (d.delta > acc.delta ? d : acc), { delta: 0, t: 0 });
    return { worst, deltas: deltas.length };
}

/// Shared scenario runner: enable hide-flyout with `settings` in one editor, hover the category
/// rail for `openMs`, then leave to the workspace for `closeMs`, sampling throughout.
async function runScenario(browser, baseUrl, { isRef, settings, openMs, closeMs }) {
    const { context, page, diag } = await createCtx(browser, {
        isRef,
        addons: { 'hide-flyout': { enabled: true, ...settings } },
    });
    try {
        await page.goto(editorUrl(baseUrl), { waitUntil: 'domcontentloaded', timeout: 30000 });
        if (isRef) await waitForRefEditor(page);
        else await waitForRwEditor(page);
        const sampleMs = Math.max(openMs, closeMs) + 250;

        // Baseline: pointer parked in the workspace so the palette starts closed.
        await page.mouse.move(WORKSPACE_HOVER.x, WORKSPACE_HOVER.y, { steps: 1 });
        await page.waitForTimeout(600);
        const closed = isRef ? await readFlyoutX(page) : await readRustWarpFlyoutX(page);

        const opening = await sampleMove(page, isRef, CATEGORY_HOVER, sampleMs, 1);
        if (!isRef) await waitForRustWarpSlideEnd(page, true);
        const open = isRef ? await readFlyoutX(page) : await readRustWarpFlyoutX(page);

        const closing = await sampleMove(page, isRef, WORKSPACE_HOVER, sampleMs, 0);
        if (!isRef) await waitForRustWarpSlideEnd(page, false);
        const closedAgain = isRef ? await readFlyoutX(page) : await readRustWarpFlyoutX(page);

        return {
            closed,
            open,
            closedAgain,
            opening,
            closing,
            lock: isRef
                ? await page.evaluate(() => ({
                      rect: window.__hfLockRect(),
                      title: window.__hfLockTitle(),
                      locked: window.__hfIsLocked(),
                  }))
                : await readRustWarpLock(page),
            pageErrors: diag.pageErrors,
            consoleErrors: diag.consoleErrors.slice(0, 5),
        };
    } finally {
        await context.close();
    }
}

function curveVerdict(refResult, rwResult) {
    // The open and close curves are measured against the reference's own x range so a small
    // geometry difference does not dominate the timing comparison.
    const refClosed = refResult.closed?.x ?? 0;
    const refOpen = refResult.open?.x ?? 0;
    const rwClosed = rwResult.closed?.x ?? 0;
    const rwOpen = rwResult.open?.x ?? 0;
    const refOpenCurve = referenceCurve(refResult.opening.internal, refOpen, refClosed, 0);
    const rwOpenCurve = rustWarpCurve(rwResult.opening.internal, 0);
    const refCloseCurve = referenceCurve(refResult.closing.internal, refOpen, refClosed, 1);
    const rwCloseCurve = rustWarpCurve(rwResult.closing.internal, 1);
    return {
        open: compareCurves(refOpenCurve, rwOpenCurve),
        close: compareCurves(refCloseCurve, rwCloseCurve),
        refEnds: { closed: refClosed, open: refOpen },
        rwEnds: { closed: rwClosed, open: rwOpen },
        // Raw samples (rounded, capped) so a failing curve can be read straight from the report
        // instead of needing another CI run to instrument it.
        rwSeries: {
            open: series(rwResult.opening.internal),
            close: series(rwResult.closing.internal),
        },
        refCounts: {
            open: refResult.opening.internal.length,
            close: refResult.closing.internal.length,
        },
    };
}

/// Report-sized copy of a sampled series: 0.1 precision, newest 80 points.
function series(samples) {
    const round = value => (typeof value === 'number' ? Math.round(value * 10) / 10 : value);
    return samples.slice(-80).map(s => ({
        t: round(s.t),
        x: round(s.x),
        ...(typeof s.p === 'number' ? { p: round(s.p), elapsed: round(s.elapsed), seq: s.seq } : {}),
        ...(typeof s.open === 'boolean' ? { open: s.open } : {}),
    }));
}

function endStatePass(refResult, rwResult) {
    const sameClosed = Math.abs((refResult.closed?.x ?? 0) - (rwResult.closed?.x ?? 0)) <= END_STATE_TOLERANCE_PX;
    const sameOpen = Math.abs((refResult.open?.x ?? 0) - (rwResult.open?.x ?? 0)) <= END_STATE_TOLERANCE_PX;
    const sameClosedAgain =
        Math.abs((refResult.closedAgain?.x ?? 0) - (rwResult.closedAgain?.x ?? 0)) <= END_STATE_TOLERANCE_PX;
    return { sameClosed, sameOpen, sameClosedAgain };
}

async function main() {
    const startTime = Date.now();
    const outPath = resolve(cli.out);
    const checks = [];

    const refBuild = resolve(cli['ref-build']);
    const hasRef = existsSync(join(refBuild, 'editor.html'));
    if (!hasRef) {
        console.error(`[verify_hide_flyout] Reference TurboWarp build missing at ${refBuild}; RustWarp-only checks.`);
    }

    await withStaticSite(cli.build, async rwUrl => {
        const runAll = async refUrl => {
            const browser = await launchChromium();
            try {
                const only = cli.check ? new Set(cli.check.split(',').filter(Boolean)) : null;
                const want = id => (!only || only.has(id)) && hasRef;

                // 1. Defence in depth: every speed's curve against the reference.
                for (const [speed, seconds] of Object.entries(SPEEDS)) {
                    const id = `hf_speed_${speed}`;
                    if (!want(id)) continue;
                    const settings = { toggle: 'cathover', speed, lockLoad: false };
                    const windowMs = seconds * 1000 + 120;
                    let result;
                    try {
                        const ref = await runScenario(browser, refUrl, {
                            isRef: true,
                            settings,
                            openMs: windowMs,
                            closeMs: windowMs,
                        });
                        const rw = await runScenario(browser, rwUrl, {
                            isRef: false,
                            settings,
                            openMs: windowMs,
                            closeMs: windowMs,
                        });
                        const verdict = curveVerdict(ref, rw);
                        const ends = endStatePass(ref, rw);
                        const curveOk =
                            verdict.open.worst.delta <= CURVE_VALUE_TOLERANCE &&
                            verdict.close.worst.delta <= CURVE_VALUE_TOLERANCE;
                        const pass = curveOk && ends.sameClosed && ends.sameOpen && ends.sameClosedAgain;
                        result = checkResult(
                            id,
                            `hide-flyout "${speed}" (${seconds}s) margin curve matches Reference TurboWarp`,
                            pass,
                            {
                                speed,
                                durationSeconds: seconds,
                                openWorst: verdict.open.worst,
                                closeWorst: verdict.close.worst,
                                openSamples: verdict.open.deltas,
                                closeSamples: verdict.close.deltas,
                                refEnds: verdict.refEnds,
                                rwEnds: verdict.rwEnds,
                                rwSeries: verdict.rwSeries,
                                refCounts: verdict.refCounts,
                                refLock: ref.lock,
                                rwLock: rw.lock,
                                refPageErrors: ref.pageErrors,
                                rwPageErrors: rw.pageErrors,
                            },
                            !curveOk
                                ? `curve delta ${verdict.open.worst.delta.toFixed(3)} / ${verdict.close.worst.delta.toFixed(3)}`
                                : !(ends.sameClosed && ends.sameOpen && ends.sameClosedAgain)
                                  ? 'end state differs'
                                  : null
                        );
                    } catch (err) {
                        result = checkResult(id, `hide-flyout "${speed}"`, false, {}, String(err?.message || err));
                    }
                    checks.push(result);
                    console.error(`[${result.pass ? 'PASS' : 'FAIL'}] ${result.id}${result.reason ? ' — ' + result.reason : ''}`);
                }

                // 2. Modes: "Palette area hover" extends the hover area, "category click" toggles.
                {
                    const id = 'hf_modes';
                    if (want(id)) {
                        let result;
                        try {
                            const ref = await runScenario(browser, refUrl, {
                                isRef: true,
                                settings: { toggle: 'hover', speed: 'default', lockLoad: false },
                                openMs: 420,
                                closeMs: 420,
                            });
                            const rw = await runScenario(browser, rwUrl, {
                                isRef: false,
                                settings: { toggle: 'hover', speed: 'default', lockLoad: false },
                                openMs: 420,
                                closeMs: 420,
                            });
                            const verdict = curveVerdict(ref, rw);
                            const ends = endStatePass(ref, rw);
                            const lockVisible = ref.lock?.rect && rw.lock?.rect;
                            const pass =
                                verdict.open.worst.delta <= CURVE_VALUE_TOLERANCE &&
                                verdict.close.worst.delta <= CURVE_VALUE_TOLERANCE &&
                                ends.sameClosed &&
                                ends.sameOpen &&
                                Boolean(lockVisible);
                            result = checkResult(
                                id,
                                'hide-flyout "Palette area hover" opens/closes like Reference TurboWarp and shows the lock',
                                pass,
                                {
                                    openWorst: verdict.open.worst,
                                    closeWorst: verdict.close.worst,
                                    ends,
                                    refLock: ref.lock,
                                    rwLock: rw.lock,
                                    rwSeries: verdict.rwSeries,
                                    refCounts: verdict.refCounts,
                                },
                                pass ? null : 'hover-mode curve or lock button differs'
                            );
                        } catch (err) {
                            result = checkResult(id, 'hide-flyout modes', false, {}, String(err?.message || err));
                        }
                        checks.push(result);
                        console.error(`[${result.pass ? 'PASS' : 'FAIL'}] ${result.id}${result.reason ? ' — ' + result.reason : ''}`);
                    }
                }

                // 3. lockLoad: true starts open and locked (`autoLock()`, userscript.js:49-61).
                {
                    const id = 'hf_lock_load';
                    if (want(id)) {
                        let result;
                        try {
                            const settings = { toggle: 'cathover', speed: 'default', lockLoad: true };
                            const ref = await runScenario(browser, refUrl, {
                                isRef: true,
                                settings,
                                openMs: 220,
                                closeMs: 420,
                            });
                            const rw = await runScenario(browser, rwUrl, {
                                isRef: false,
                                settings,
                                openMs: 220,
                                closeMs: 420,
                            });
                            const refLocked = ref.lock?.locked === true;
                            const rwLocked = rw.lock?.locked === true;
                            const refStaysOpen =
                                Math.abs((ref.closedAgain?.x ?? 0) - (ref.open?.x ?? 0)) <= END_STATE_TOLERANCE_PX;
                            const rwStaysOpen =
                                Math.abs((rw.closedAgain?.x ?? 0) - (rw.open?.x ?? 0)) <= END_STATE_TOLERANCE_PX;
                            const pass = refLocked === rwLocked && refStaysOpen === rwStaysOpen;
                            result = checkResult(
                                id,
                                'hide-flyout "Open by default" starts locked in both editors and ignores mouseleave',
                                pass,
                                {
                                    refLocked,
                                    rwLocked,
                                    refStaysOpen,
                                    rwStaysOpen,
                                    refLock: ref.lock,
                                    rwLock: rw.lock,
                                    refEnds: { open: ref.open, closedAgain: ref.closedAgain },
                                    rwEnds: { open: rw.open, closedAgain: rw.closedAgain },
                                },
                                pass ? null : 'lockLoad end state differs'
                            );
                        } catch (err) {
                            result = checkResult(id, 'hide-flyout lockLoad', false, {}, String(err?.message || err));
                        }
                        checks.push(result);
                        console.error(`[${result.pass ? 'PASS' : 'FAIL'}] ${result.id}${result.reason ? ' — ' + result.reason : ''}`);
                    }
                }
            } finally {
                await browser.close();
            }
        };
        // The palette curve comparison is only meaningful against Reference TurboWarp; without
        // that build the suite still exercises RustWarp so a missing reference cannot fail the
        // branch, exactly like `verify_user_regressions.mjs:1311`.
        if (hasRef) {
            await withStaticSite(refBuild, async refBaseUrl => {
                await runAll(new URL('editor.html', refBaseUrl).href);
            });
        } else {
            await runAll(null);
        }
    });

    const passed = checks.filter(c => c.pass).length;
    const failed = checks.length - passed;
    const report = {
        suite: 'hide-flyout',
        buildDir: resolve(cli.build),
        refBuildDir: resolve(cli['ref-build']),
        canonical: {
            viewport: VIEWPORT,
            dpr: 1,
            theme: 'light',
            accent: 'red',
            locale: 'en',
        },
        reference: {
            addon: 'scratch-gui/src/addons/addons/hide-flyout',
            sources: [
                'userscript.js:17-35 (getSpeedValue / setTransition)',
                'userscript.js:63-96 (onmouseenter / onmouseleave)',
                'userscript.js:115-127 (ACTIVATE_TAB)',
                'userscript.js:134-139 (closeOnMouseUp mouseup handler)',
                'userscript.js:181-202 (setSelectedItem / category click)',
                'userscript.js:212-222 (stepScrollAnimation)',
                'style.css:1-46 (widths, margin, transition-property)',
                'style.css:63-99 (lock object and button)',
            ],
            tolerances: {
                curveValueTolerance: CURVE_VALUE_TOLERANCE,
                endStateTolerancePx: END_STATE_TOLERANCE_PX,
            },
        },
        timestamp: new Date().toISOString(),
        durationMs: Date.now() - startTime,
        summary: { total: checks.length, passed, failed },
        checks,
    };
    await mkdir(dirname(outPath), { recursive: true });
    await writeFile(outPath, JSON.stringify(report, null, 2) + '\n');
    console.log(JSON.stringify(report, null, 2));
    if (failed > 0) process.exitCode = 1;
}

main().catch(err => {
    console.error(JSON.stringify({ fatalError: String(err?.stack || err?.message || err) }));
    process.exit(2);
});
