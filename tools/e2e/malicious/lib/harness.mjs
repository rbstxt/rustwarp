// SPDX-License-Identifier: GPL-3.0-only
//
// Page instrumentation shared by the malicious-project runners.
//
// Everything here is *passive*: it observes the page the way a user's machine would (main-thread
// tasks, frame cadence, heap, crashes) and never asks the app to do work beyond the load under
// test. Two observations drive the verdict:
//
//   1. **Terminal state.** The load started (`projectLoadStart`, or the initial route load) and
//      then either the project is in the VM (`PROJECT_LOADED` / `targets.length > 0`), or a
//      load-error was raised (`projectLoadError` -> TurboWarp's error UI / sb3fix dialog), or a
//      crash screen appeared, or the page/target crashed, or a watchdog fired.
//   2. **Liveness.** `longtask` durations, `requestAnimationFrame` gaps and repeated
//      `Runtime.getHeapUsage` samples taken from Node (they need no cooperation from a blocked
//      main thread), so a frozen UI shows up as a long gap even if it never yields.

import {setTimeout as sleep} from 'node:timers/promises';

/** Installed before any document script in every page under test. */
export function pageInit() {
    const state = {
        start: performance.now(),
        windowStart: performance.now(),
        loadStarts: 0,
        loadEnds: 0,
        loadErrors: [],
        projectLoaded: 0,
        longTasks: 0,
        longestTaskMs: 0,
        frameCount: 0,
        lastFrame: null,
        longestFrameGapMs: 0,
        uncaught: [],
        rejections: [],
        crashOverlayAt: null,
    };
    window.__mal = state;

    /**
     * Start a fresh measurement window: zero the counters and drop the samples collected while
     * the editor booted, so the default project cannot mask a frozen fixture load.
     */
    state.resetWindow = () => {
        const now = performance.now();
        state.windowStart = now;
        state.loadStarts = 0;
        state.loadEnds = 0;
        state.loadErrors = [];
        state.projectLoaded = 0;
        state.longTasks = 0;
        state.longestTaskMs = 0;
        state.frameCount = 0;
        state.lastFrame = null;
        state.longestFrameGapMs = 0;
        state.uncaught = [];
        state.rejections = [];
        state.crashOverlayAt = null;
        return now;
    };

    try {
        const observer = new PerformanceObserver(list => {
            // Keep a running maximum instead of every entry: a 120 s freeze must not grow the
            // heap the harness is measuring.
            for (const entry of list.getEntries()) {
                state.longTasks += 1;
                if (entry.duration > state.longestTaskMs) state.longestTaskMs = entry.duration;
            }
        });
        observer.observe({type: 'longtask', buffered: true});
    } catch {
        // longtask is Chromium-only; the rAF gap still measures a blocked main thread.
    }

    // Frame cadence: a rAF loop that only records the gap, so a blocked main thread shows up as
    // one enormous gap and the sample count itself stays O(1).
    const frame = now => {
        if (state.lastFrame !== null) {
            const gap = now - state.lastFrame;
            if (gap > state.longestFrameGapMs) state.longestFrameGapMs = gap;
        }
        state.lastFrame = now;
        state.frameCount += 1;
        requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);

    window.addEventListener('error', event => {
        state.uncaught.push(String(event.error?.stack || event.message || 'error'));
    });
    window.addEventListener('unhandledrejection', event => {
        state.rejections.push(String(event.reason?.stack || event.reason?.message || event.reason));
    });

    // Wrap `rustwarpHost.poll` so the host's own event stream (projectLoadStart / projectLoadEnd /
    // projectLoadError) is visible to the harness. The wrapper forwards the untouched JSON, so the
    // app still receives every event exactly once.
    let hostValue;
    try {
        Object.defineProperty(window, 'rustwarpHost', {
            configurable: true,
            get: () => hostValue,
            set(value) {
                hostValue = value;
                if (!value || typeof value.poll !== 'function' || value.__malWrapped) return;
                const originalPoll = value.poll.bind(value);
                value.poll = () => {
                    const json = originalPoll();
                    if (json && json !== '[]') {
                        try {
                            const events = JSON.parse(json);
                            for (const event of events) {
                                if (event.type === 'projectLoadStart') state.loadStarts += 1;
                                else if (event.type === 'projectLoadEnd') state.loadEnds += 1;
                                else if (event.type === 'projectLoadError') {
                                    state.loadErrors.push({kind: event.kind ?? 'invalid',
                                        message: String(event.message ?? '')});
                                }
                            }
                        } catch {
                            // A malformed frame is the app's concern, not the harness's.
                        }
                    }
                    return json;
                };
                value.__malWrapped = true;
            },
        });
    } catch {
        // Non-configurable global (unusual); the events fall back to target counts only.
    }

    // VM lifecycle, the same way `tools/e2e/prod-e2e.mjs` observes it.
    let vmValue;
    try {
        Object.defineProperty(window, 'vm', {
            configurable: true,
            get: () => vmValue,
            set(value) {
                vmValue = value;
                try {
                    value?.runtime?.on?.('PROJECT_LOADED', () => {
                        state.projectLoaded += 1;
                    });
                } catch {
                    // Ignore a non-EventEmitter vm.
                }
            },
        });
    } catch {
        // Non-configurable global; target counts still work.
    }
}

/** In-page snapshot: the probe the runner polls. Must stay cheap and allocation-light. */
export const probeState = () => {
    const state = window.__mal ?? {};
    const vm = window.vm;
    const runtime = vm?.runtime;
    const targets = runtime?.targets ?? [];
    const canvas = document.getElementById('rustwarp-canvas');
    const now = performance.now();
    const windowStart = state.windowStart ?? 0;
    // A frozen main thread never runs the rAF callback, so the gap since the last frame (or since
    // the window started) is what makes a block visible even before it yields.
    const pendingGap = state.lastFrame === null ? now - windowStart : now - state.lastFrame;
    const crashOverlay = document.querySelector('.rw-crash-wrapper');
    if (crashOverlay && state.crashOverlayAt === null) state.crashOverlayAt = now;
    return {
        now,
        windowStart,
        targets: targets.length,
        targetNames: targets.slice(0, 3).map(item => item.getName?.() ?? item.name),
        projectLoaded: state.projectLoaded ?? 0,
        loadStarts: state.loadStarts ?? 0,
        loadEnds: state.loadEnds ?? 0,
        loadErrors: (state.loadErrors ?? []).slice(-3),
        hasVm: Boolean(vm),
        canvas: canvas ? {width: canvas.width, height: canvas.height} : null,
        frames: state.frameCount ?? 0,
        currentGapMs: pendingGap,
        longestFrameGapMs: Math.max(state.longestFrameGapMs ?? 0, pendingGap),
        longestTaskMs: state.longestTaskMs ?? 0,
        longTaskCount: state.longTasks ?? 0,
        uncaught: (state.uncaught ?? []).slice(-3),
        rejections: (state.rejections ?? []).slice(-3),
        crashOverlay: Boolean(crashOverlay),
        crashOverlayAt: state.crashOverlayAt,
        crashText: crashOverlay ? (document.querySelector('.rw-crash-error')?.textContent ?? '') : null,
        memory: performance.memory ? {
            used: performance.memory.usedJSHeapSize,
            total: performance.memory.totalJSHeapSize,
        } : null,
    };
};

/**
 * Poll `probeState` from Node while tracking how long the page fails to answer.
 *
 * A blocked main thread cannot answer an evaluate, so each probe is raced against a short
 * deadline; a probe that misses it is a measured stall, and the next probe waits for the
 * outstanding one to settle instead of piling work onto the queue.
 *
 * @param {import('playwright').Page} page
 * @param {{intervalMs: number, deadlineMs: number}} options
 */
export function createProber(page, {intervalMs = 250, deadlineMs = 1500} = {}) {
    let stalls = [];
    let last = null;
    let outstanding = null;
    return {
        page,
        get last() {
            return last;
        },
        get stalls() {
            return stalls;
        },
        async sample() {
            if (outstanding) return {state: last, stalled: true};
            const started = Date.now();
            const probe = page.evaluate(probeState).then(state => ({state, at: Date.now()}));
            probe.catch(() => {});
            outstanding = probe;
            const result = await Promise.race([
                probe.then(value => ({value, stalled: false})),
                sleep(deadlineMs).then(() => ({value: null, stalled: true})),
            ]);
            if (result.stalled) {
                stalls.push({at: started, durationMs: deadlineMs});
                // Let the outstanding probe settle in the background; sample() skips while it is.
                probe.finally(() => {
                    if (outstanding === probe) outstanding = null;
                }).catch(() => {});
                return {state: last, stalled: true};
            }
            outstanding = null;
            last = result.value.state;
            return {state: last, stalled: false};
        },
    };
}

/**
 * Wait for a fixture load to reach a terminal state, bounded by `timeoutMs`.
 *
 * `requireLoadStart` is true for the `file` path: the editor is already showing the default
 * project, so "targets exist" proves nothing until the host has emitted `projectLoadStart`.
 *
 * @param {import('playwright').Page} page
 * @param {{timeoutMs: number, startedAt: number, prober: ReturnType<typeof createProber>,
 *          crash: () => string|null, intervalMs?: number, requireLoadStart?: boolean}} options
 */
export async function waitForTerminal(page, {
    timeoutMs, startedAt, prober, crash, intervalMs = 250, requireLoadStart = false,
}) {
    const deadline = Date.now() + timeoutMs;
    const stalls = [];
    let sawLoadStart = false;
    let samples = 0;
    let longestTaskMs = 0;
    let longestFrameGapMs = 0;

    const result = (terminal, reason, state) => ({
        terminal, reason, state, samples, longestTaskMs, longestFrameGapMs, stalls, sawLoadStart,
        elapsedMs: Date.now() - startedAt,
    });

    while (Date.now() < deadline) {
        const crashInfo = crash();
        if (crashInfo) return result('crash', crashInfo, prober.last);

        const {state, stalled} = await prober.sample();
        samples += 1;
        if (stalled && prober.stalls.length > stalls.length) {
            stalls.push(prober.stalls[prober.stalls.length - 1]);
        }
        if (state) {
            longestTaskMs = Math.max(longestTaskMs, state.longestTaskMs);
            longestFrameGapMs = Math.max(longestFrameGapMs, state.longestFrameGapMs);
            if (state.loadStarts > 0) sawLoadStart = true;

            if (state.crashOverlay) {
                return result('crash-screen', state.crashText || 'crash overlay', state);
            }
            if (state.loadErrors.length > 0) {
                return result('load-error', JSON.stringify(state.loadErrors.at(-1)), state);
            }
            const started = !requireLoadStart || sawLoadStart;
            if (started && state.projectLoaded > 0 && state.targets > 0) {
                return result('loaded', null, state);
            }
            // A load that ended without loading anything or raising an error (for example the
            // security precheck declining a custom extension) is a terminal "aborted" state too.
            // Gated on `started` as well: a stale `projectLoadEnd` from the previous project can
            // arrive a few frames after the measurement window resets, and must not be mistaken
            // for this fixture's outcome.
            if (started && state.loadEnds > 0 && state.projectLoaded === 0) {
                return result('load-aborted', 'load ended without loading a project', state);
            }
        }
        await sleep(intervalMs);
    }

    return result('timeout', `no terminal state within ${timeoutMs} ms`, prober.last);
}

/** Peak `usedJSHeapSize` sampler driven over CDP, which needs no cooperation from the page. */
export async function createHeapSampler(page, intervalMs = 150) {
    /** Shape every caller can rely on, whether or not CDP is available. */
    const unavailable = {
        available: false,
        peak: 0,
        samples: 0,
        start() {},
        stop() {
            return {peak: 0, samples: 0};
        },
        async close() {},
    };
    let session;
    try {
        session = await page.context().newCDPSession(page);
    } catch {
        return unavailable;
    }
    if (!session || typeof session.send !== 'function') return unavailable;

    let peak = 0;
    let samples = 0;
    let timer = null;
    let running = false;
    const tick = async () => {
        if (!running) return;
        try {
            const {usedSize} = await session.send('Runtime.getHeapUsage');
            samples += 1;
            if (usedSize > peak) peak = usedSize;
        } catch {
            // Navigating or closing; the next tick retries.
        }
        if (running) timer = setTimeout(tick, intervalMs);
    };
    return {
        available: true,
        peak: () => peak,
        samples: () => samples,
        start() {
            running = true;
            tick();
        },
        stop() {
            running = false;
            if (timer) clearTimeout(timer);
            timer = null;
            return {peak, samples};
        },
        async close() {
            running = false;
            if (timer) clearTimeout(timer);
            timer = null;
            try {
                await session.detach?.();
            } catch {
                // The session goes away with its page anyway.
            }
        },
    };
}

/** True when an error text is RustWarp's own crash overlay condition (main.js). */
export function isCrashText(text) {
    return /\bpanicked at\b|\bunreachable\b|RuntimeError:|Aborted\(|memory access out of bounds/i.test(text);
}
