#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-only
//
// Paper Minecraft (Scratch #10128407, griffpatch) end-to-end verification for the RustWarp web build.
//
// It loads the real project through the existing hash route (`/#10128407`), so `web/projects.js`
// fetches the trampoline metadata, the project JSON and every costume/sound from
// assets.scratch.mit.edu exactly like production, then:
//
//   1. metadata + project + every asset (SVG/Bitmap costume, WAV sound) is fetched with no
//      404/CORS/decode failure and no console error / pageerror / unhandled rejection;
//   2. the green flag is clicked on the real egui stage header, VM threads start and the splash
//      title screen renders as a non-uniform frame that keeps changing (numeric RGBA analysis,
//      never an eyeballed screenshot);
//   3. the game is played: New Game click -> world options -> Done, then `d`/`a`/`w`/`Space` and
//      a world click (dig) are injected while `_x`/`_y`/`_Level`/`_ticks` prove the VM reacted;
//   4. the run stays alive: no freeze, no timeout, no clone/pen/sound/cloud error, stage pixels
//      change between every interaction phase.
//
// Stage frames are captured through `renderer.requestSnapshot` (scratch-render's own
// `gl.canvas.toDataURL()` inside `draw()`), decoded in-page with `createImageBitmap` and reduced to
// RGBA numbers, so the verdict never depends on a human looking at a PNG. Screenshots are written
// only as failure artifacts.
//
// Usage (GitHub Actions only, see .github/workflows/paper-minecraft-web.yml):
//   PAPER_MINECRAFT_URL=http://127.0.0.1:5173/ node tools/e2e/paper-minecraft-web.mjs

import {mkdir, writeFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';

const require = createRequire(import.meta.url);
const {chromium} = require(process.env.PLAYWRIGHT_MODULE ?? 'playwright');

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(HERE, 'out');
const BASE_URL = (process.env.PAPER_MINECRAFT_URL ?? 'http://127.0.0.1:5173/').replace(/\/+$/, '') + '/';
const PROJECT_ID = process.env.PAPER_MINECRAFT_ID ?? '10128407';
const TIMEOUT = Number(process.env.E2E_TIMEOUT_MS ?? 120_000);
const LOAD_TIMEOUT = Number(process.env.E2E_LOAD_TIMEOUT_MS ?? 420_000);
const PROJECT_HOST = 'https://projects.scratch.mit.edu';
const ASSET_HOST = 'https://assets.scratch.mit.edu';
const METADATA_HOSTS = ['trampoline.turbowarp.org', 'trampoline.turbowarp.xyz'];
// Optional cross-check against the pinned TurboWarp reference build (see docs/pixel-parity.md and
// .github/workflows/verify.yml's `build-reference` job for how that build is produced).
const REFERENCE_URL = process.env.PAPER_MINECRAFT_REFERENCE_URL ?? '';

// Canonical comparison viewport (docs/pixel-parity.md) so the stage rect and the stage-header
// button positions match the TurboWarp layout the pixel tests use.
const VIEWPORT = {width: 1280, height: 720};

// A walk step moves Steve by `_ticks * 0.15` units; a few observed steps is already a real,
// key-driven displacement, so the bar is deliberately low (terrain can block most of the window).
const MIN_WALK_SPAN = 0.15;

// Hosted runners have no GPU; scratch-render needs SwiftShader there (same flags as ci.yml).
const GPU_ARGS = (process.env.E2E_GPU_ARGS ?? [
    '--use-angle=swiftshader',
    '--enable-unsafe-swiftshader',
    '--enable-unsafe-webgpu',
    '--enable-features=Vulkan',
    '--use-vulkan=swiftshader',
    '--use-webgpu-adapter=swiftshader',
    '--ignore-gpu-blocklist',
].join(' ')).split(/\s+/).filter(Boolean);

const results = [];
const notes = [];

function record(name, passed, detail = '') {
    results.push({name, passed, detail: typeof detail === 'string' ? detail : JSON.stringify(detail)});
    console.log(`${passed ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`);
    return passed;
}

/**
 * Records an informational result. A soft failure is shown in the table but does not fail the run:
 * used for the TurboWarp cross-check, where an environment problem (reference build missing, its
 * own CDN hiccup) must not gate RustWarp.
 */
function recordSoft(name, passed, detail = '') {
    results.push({name, passed, soft: true, detail: typeof detail === 'string' ? detail : JSON.stringify(detail)});
    console.log(`${passed ? 'PASS' : 'WARN'}  ${name}${detail ? ` — ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`);
    return passed;
}

function skip(name, detail) {
    results.push({name, passed: true, skipped: true, detail: String(detail ?? '')});
    console.log(`SKIP  ${name} — ${detail ?? ''}`);
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function fetchJson(url) {
    const response = await fetch(url, {headers: {'user-agent': 'rustwarp-e2e'}});
    if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
    return response.json();
}

/** Metadata + project.json as Node sees them, used to build the expected asset set. */
async function readProjectManifest() {
    let meta = null;
    let metaHost = null;
    for (const host of METADATA_HOSTS) {
        try {
            meta = await fetchJson(`https://${host}/api/projects/${PROJECT_ID}`);
            metaHost = host;
            break;
        } catch {
            // try the next mirror
        }
    }
    if (!meta) throw new Error('Could not fetch project metadata from trampoline');
    const projectUrl = new URL(`${PROJECT_HOST}/${PROJECT_ID}`);
    if (meta.project_token) projectUrl.searchParams.set('token', meta.project_token);
    const project = await fetchJson(projectUrl.href);
    const assets = new Set();
    let costumes = 0;
    let sounds = 0;
    for (const target of project.targets) {
        for (const costume of target.costumes ?? []) {
            costumes++;
            if (costume.md5ext) assets.add(costume.md5ext);
        }
        for (const sound of target.sounds ?? []) {
            sounds++;
            if (sound.md5ext) assets.add(sound.md5ext);
        }
    }
    return {
        meta,
        metaHost,
        project,
        assets: [...assets].sort(),
        costumes,
        sounds,
        targets: project.targets.length,
        svg: (project.targets.flatMap(t => t.costumes ?? [])).filter(c => c.dataFormat === 'svg').length,
        bitmap: (project.targets.flatMap(t => t.costumes ?? [])).filter(c => c.dataFormat !== 'svg').length,
    };
}

/** Runs before every document: error capture plus VM lifecycle counters (no event draining). */
function pageInit() {
    const state = {
        errors: [],
        rejections: [],
        runStarts: 0,
        runStops: 0,
        projectStarts: 0,
        vmAssigned: false,
        runtimeErrors: [],
        loadErrors: [],
        steps: 0,
        draws: 0,
        stepTimes: [],
        stepDurations: [],
        stepStart: 0,
    };
    window.__pm = state;
    window.addEventListener('unhandledrejection', event => {
        const reason = event.reason;
        state.rejections.push(String(reason?.stack ?? reason?.message ?? reason));
    });
    window.addEventListener('error', event => {
        if (event.error) state.errors.push(String(event.error.stack ?? event.error.message));
        else if (event.message) state.errors.push(String(event.message));
    });
    let vmValue;
    try {
        Object.defineProperty(window, 'vm', {
            configurable: true,
            get: () => vmValue,
            set: value => {
                vmValue = value;
                state.vmAssigned = true;
                try {
                    value?.runtime?.on?.('PROJECT_RUN_START', () => { state.runStarts += 1; });
                    value?.runtime?.on?.('PROJECT_RUN_STOP', () => { state.runStops += 1; });
                    value?.runtime?.on?.('PROJECT_START', () => { state.projectStarts += 1; });
                    value?.runtime?.on?.('BEFORE_EXECUTE', () => {
                        state.steps += 1;
                        state.stepStart = performance.now();
                        if (state.stepTimes.length < 4096) state.stepTimes.push(state.stepStart);
                    });
                    value?.runtime?.on?.('AFTER_EXECUTE', () => {
                        if (state.stepStart) {
                            const duration = performance.now() - state.stepStart;
                            if (state.stepDurations.length < 4096) state.stepDurations.push(duration);
                        }
                    });
                    // Count real renderer draws so a "not drawing" stall is distinguishable from
                    // a "not running scripts" stall.
                    const draw = value?.renderer?.draw;
                    if (typeof draw === 'function') {
                        value.renderer.draw = function patchedDraw(...args) {
                            state.draws += 1;
                            return draw.apply(this, args);
                        };
                    }
                    for (const name of ['error', 'RUNTIME_ERROR']) {
                        value?.runtime?.on?.(name, error => state.runtimeErrors.push(String(error?.stack ?? error?.message ?? error)));
                    }
                } catch {
                    // The VM is an EventEmitter in every supported build; ignore odd shapes.
                }
            },
        });
    } catch {
        // Non-configurable window.vm: the checks below still work through window.vm directly.
    }
}

/** In-page helpers installed after load: snapshot capture + numeric frame statistics. */
function installFrameTools() {
    const pm = (window.__pm ??= {errors: [], rejections: [], runtimeErrors: []});
    const canvasToPng = () => new Promise(resolve => {
        const renderer = window.vm?.renderer;
        if (!renderer || typeof renderer.requestSnapshot !== 'function') {
            resolve(null);
            return;
        }
        renderer.requestSnapshot(dataUrl => resolve(dataUrl));
    });

    const decode = async dataUrl => {
        const response = await fetch(dataUrl);
        const blob = await response.blob();
        const bitmap = await createImageBitmap(blob);
        const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
        const context = canvas.getContext('2d', {willReadFrequently: true});
        context.drawImage(bitmap, 0, 0);
        return context.getImageData(0, 0, bitmap.width, bitmap.height);
    };

    const statsOf = image => {
        const {data, width, height} = image;
        const colors = new Set();
        let sum = 0;
        let sumSq = 0;
        let opaque = 0;
        let transparent = 0;
        for (let i = 0; i < data.length; i += 4) {
            const r = data[i];
            const g = data[i + 1];
            const b = data[i + 2];
            const a = data[i + 3];
            if (colors.size < 4096) colors.add((r << 16) | (g << 8) | b);
            const luminance = (r + g + b) / 3;
            sum += luminance;
            sumSq += luminance * luminance;
            if (a === 0) transparent++;
            if (a === 255) opaque++;
        }
        const pixels = width * height;
        const mean = sum / pixels;
        const variance = Math.max(0, sumSq / pixels - mean * mean);
        // Coarse 32x24 grid signature: stable across antialiasing noise, sensitive to layout change.
        const cols = 32;
        const rows = 24;
        const signature = [];
        for (let gy = 0; gy < rows; gy++) {
            for (let gx = 0; gx < cols; gx++) {
                const x0 = Math.floor((gx * width) / cols);
                const x1 = Math.max(x0 + 1, Math.floor(((gx + 1) * width) / cols));
                const y0 = Math.floor((gy * height) / rows);
                const y1 = Math.max(y0 + 1, Math.floor(((gy + 1) * height) / rows));
                let r = 0;
                let g = 0;
                let b = 0;
                let n = 0;
                for (let y = y0; y < y1; y++) {
                    for (let x = x0; x < x1; x++) {
                        const i = (y * width + x) * 4;
                        r += image.data[i];
                        g += image.data[i + 1];
                        b += image.data[i + 2];
                        n++;
                    }
                }
                signature.push(Math.round(r / n), Math.round(g / n), Math.round(b / n));
            }
        }
        return {
            width,
            height,
            colors: colors.size,
            mean: Number(mean.toFixed(3)),
            sd: Number(Math.sqrt(variance).toFixed(3)),
            opaque,
            transparent,
            signature,
        };
    };

    const gridDiff = (a, b) => {
        if (!a?.signature || !b?.signature || a.signature.length !== b.signature.length) return 0;
        let changed = 0;
        for (let i = 0; i < a.signature.length; i += 3) {
            const dr = Math.abs(a.signature[i] - b.signature[i]);
            const dg = Math.abs(a.signature[i + 1] - b.signature[i + 1]);
            const db = Math.abs(a.signature[i + 2] - b.signature[i + 2]);
            if (Math.max(dr, dg, db) > 6) changed++;
        }
        return changed;
    };

    const pixelDiff = (a, b) => {
        if (!a || !b || a.width !== b.width || a.height !== b.height) return {changed: 0, pixels: 0, bbox: null};
        let changed = 0;
        let minX = Infinity;
        let minY = Infinity;
        let maxX = -1;
        let maxY = -1;
        for (let y = 0; y < a.height; y++) {
            for (let x = 0; x < a.width; x++) {
                const i = (y * a.width + x) * 4;
                if (Math.abs(a.data[i] - b.data[i]) > 3 ||
                    Math.abs(a.data[i + 1] - b.data[i + 1]) > 3 ||
                    Math.abs(a.data[i + 2] - b.data[i + 2]) > 3 ||
                    Math.abs(a.data[i + 3] - b.data[i + 3]) > 3) {
                    changed++;
                    if (x < minX) minX = x;
                    if (y < minY) minY = y;
                    if (x > maxX) maxX = x;
                    if (y > maxY) maxY = y;
                }
            }
        }
        return {
            changed,
            pixels: a.width * a.height,
            bbox: maxX >= 0 ? {x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1} : null,
        };
    };

    pm.capture = async (label = '') => {
        const dataUrl = await canvasToPng();
        if (!dataUrl) throw new Error('renderer.requestSnapshot returned no frame');
        const image = await decode(dataUrl);
        const stats = statsOf(image);
        stats.label = label;
        stats.dataUrl = dataUrl;
        pm.last = image;
        pm.lastStats = stats;
        return stats;
    };
    pm.diffGrid = (a, b) => gridDiff(a, b);
    pm.diffPixels = (previousStats) => pixelDiff(pm.last, pm.last);
    pm.save = async () => (pm.last, await canvasToPng());
    pm.compare = async label => {
        // Capture a new frame and diff it against the previously captured one.
        const before = pm.last;
        const beforeStats = pm.lastStats;
        const dataUrl = await canvasToPng();
        if (!dataUrl) throw new Error('renderer.requestSnapshot returned no frame');
        const image = await decode(dataUrl);
        const stats = statsOf(image);
        const pixels = pixelDiff(before, image);
        const grid = gridDiff(beforeStats, stats);
        pm.last = image;
        pm.lastStats = {...stats, label};
        return {...stats, label, changedPx: pixels.changed, totalPx: pixels.pixels, bbox: pixels.bbox, changedGrid: grid};
    };
    pm.vmState = () => {
        const runtime = window.vm?.runtime;
        if (!runtime) return null;
        const stage = runtime.getTargetForStage?.();
        const readVar = name => {
            if (!stage?.variables) return null;
            for (const id in stage.variables) {
                const variable = stage.variables[id];
                if (variable?.name === name) return variable.value;
            }
            return null;
        };
        const readList = name => {
            if (!stage?.lists) return null;
            for (const id in stage.lists) {
                const list = stage.lists[id];
                if (list?.name === name) return list.value;
            }
            return null;
        };
        return {
            targets: runtime.targets.length,
            threads: runtime.threads.length,
            running: Boolean(runtime.threads.length),
            mode: String(readVar('_Mode') ?? ''),
            x: Number(readVar('_x') ?? NaN),
            y: Number(readVar('_y') ?? NaN),
            ticks: Number(readVar('_ticks') ?? NaN),
            time: Number(readVar('_Time') ?? NaN),
            background: String(readVar('_BACKGROUND') ?? ''),
            creative: String(readVar('_Creative?') ?? ''),
            levelLength: readList('_Level')?.length ?? 0,
            levelHead: (readList('_Level') ?? []).slice(0, 12).join(','),
            backdrop: stage?.currentCostume ?? -1,
            backdropName: stage?.getCostumes?.()[stage.currentCostume]?.name ?? '',
            clones: runtime.targets.filter(t => t.isOriginal === false).length,
            skins: runtime.renderer?._allSkins?.length ?? 0,
            steps: window.__pm.steps,
            draws: window.__pm.draws,
            stepRate: (() => {
                const times = window.__pm.stepTimes;
                if (times.length < 2) return 0;
                const recent = times.slice(-30);
                const span = (recent[recent.length - 1] - recent[0]) / 1000;
                return span > 0 ? Number(((recent.length - 1) / span).toFixed(1)) : 0;
            })(),
            threadsByTarget: Object.fromEntries(
                runtime.targets
                    .filter(t => t.isOriginal !== false)
                    .map(t => [t.getName(), runtime.threads.filter(th => th.target === t).length])
                    .filter(([, n]) => n > 0),
            ),
        };
    };
    /** Samples step/draw counters for `ms` to prove the runtime is still ticking. */
    pm.heartbeat = async (ms = 1500) => {
        const start = {
            steps: window.__pm.steps,
            draws: window.__pm.draws,
            durations: window.__pm.stepDurations.length,
            wall: performance.now(),
        };
        await new Promise(resolve => setTimeout(resolve, ms));
        const durations = window.__pm.stepDurations.slice(start.durations);
        const sorted = [...durations].sort((a, b) => a - b);
        return {
            steps: window.__pm.steps - start.steps,
            draws: window.__pm.draws - start.draws,
            ms,
            fps: Number(((window.__pm.steps - start.steps) * 1000 / Math.max(1, performance.now() - start.wall)).toFixed(1)),
            stepMedianMs: sorted.length ? Number(sorted[Math.floor(sorted.length / 2)].toFixed(2)) : 0,
            stepMaxMs: sorted.length ? Number(sorted[sorted.length - 1].toFixed(2)) : 0,
            stepTotalMs: Number(durations.reduce((sum, value) => sum + value, 0).toFixed(1)),
        };
    };
    /** Every live thread with the block it is parked on — localizes a stalled script. */
    pm.threads = () => {
        const runtime = window.vm?.runtime;
        if (!runtime) return [];
        return runtime.threads.map(thread => {
            const top = thread.topBlock;
            const block = runtime.getTargetForStage && thread.target?.blocks?.getBlock?.(thread.peekStack?.());
            return {
                target: thread.target?.getName?.() ?? '?',
                top: thread.target?.blocks?.getBlock?.(top)?.opcode ?? top,
                current: block?.opcode ?? null,
                stack: thread.stack?.length ?? 0,
                status: thread.status,
                warp: Boolean(thread.warpTimer),
            };
        });
    };
    /** Locates a live clone/sprite by costume name and returns its scratch + client geometry. */
    pm.findByCostume = costumeName => {
        const runtime = window.vm?.runtime;
        if (!runtime) return null;
        for (const target of runtime.targets) {
            const costumes = target.getCostumes?.() ?? [];
            const costume = costumes[target.currentCostume];
            if (costume?.name !== costumeName) continue;
            if (!target.visible) continue;
            const bounds = (() => {
                try {
                    return runtime.renderer?.getBounds?.(target.drawableID) ?? null;
                } catch {
                    return null;
                }
            })();
            return {
                name: target.getName(),
                x: target.x,
                y: target.y,
                size: target.size,
                visible: target.visible,
                clone: target.isOriginal === false,
                bounds: bounds ? {left: bounds.left, right: bounds.right, top: bounds.top, bottom: bounds.bottom} : null,
            };
        }
        return null;
    };
    /** All visible clones with their costume names — used to explain a missed click. */
    pm.visibleTargets = () => {
        const runtime = window.vm?.runtime;
        if (!runtime) return [];
        return runtime.targets
            .filter(target => target.visible)
            .map(target => ({
                name: target.getName(),
                costume: target.getCostumes?.()[target.currentCostume]?.name ?? '',
                x: Math.round(target.x),
                y: Math.round(target.y),
                clone: target.isOriginal === false,
            }));
    };
    /** Sprite state: costume, visibility, position and its own variables (e.g. Steve's `lx`). */
    pm.sprite = name => {
        const runtime = window.vm?.runtime;
        if (!runtime) return null;
        const target = runtime.targets.find(t => t.getName?.() === name && t.isOriginal !== false)
            ?? runtime.targets.find(t => t.getName?.() === name);
        if (!target) return null;
        const vars = {};
        for (const id in target.variables ?? {}) {
            const variable = target.variables[id];
            if (variable && !variable.type) vars[variable.name] = variable.value;
        }
        return {
            name: target.getName(),
            costume: target.getCostumes?.()[target.currentCostume]?.name ?? '',
            costumeIndex: target.currentCostume,
            visible: target.visible,
            x: Number(target.x),
            y: Number(target.y),
            size: Number(target.size),
            vars,
        };
    };
    /** Polls `fn` every `interval` ms for `ms`, returning the series (in-page, no IPC jitter). */
    pm.watch = async (fn, ms = 2000, interval = 100) => {
        const series = [];
        const deadline = performance.now() + ms;
        while (performance.now() < deadline) {
            series.push(fn());
            await new Promise(resolve => setTimeout(resolve, interval));
        }
        series.push(fn());
        return series;
    };
    /**
     * Presses/releases a key through the VM's own keyboard device — the same path
     * `web/stage.js` uses in its keydown/keyup listeners (`vm.postIOData('keyboard', ...)`),
     * with the same scratch key names (`a`, `d`, `w`, `space`, `1`..`9`).
     */
    pm.key = (key, down, keyCode) => {
        const vm = window.vm;
        const runtime = vm?.runtime;
        if (!runtime) return false;
        const names = {
            ' ': 'space', space: 'space', arrowup: 'up arrow', arrowdown: 'down arrow',
            arrowleft: 'left arrow', arrowright: 'right arrow', escape: 'escape',
            enter: 'enter', shift: 'shift', control: 'control', backspace: 'backspace',
        };
        const normalized = names[key.toLowerCase()] ?? key.toLowerCase();
        const code = keyCode ?? ({
            ' ': 32, space: 32, arrowup: 38, arrowdown: 40, arrowleft: 37, arrowright: 39,
            enter: 13, escape: 27, shift: 16, control: 17, backspace: 8,
        }[normalized] ?? normalized.toUpperCase().charCodeAt(0));
        vm.postIOData('keyboard', {
            key: normalized === 'space' ? ' ' : (normalized.includes('arrow') ? normalized.replace(' arrow', '') : normalized),
            keyCode: code,
            isDown: Boolean(down),
        });
        return true;
    };
    /** Repeats `pm.key` so scripts that sample `key pressed?` on a tick observe the hold. */
    pm.keyHold = async (key, ms, interval = 50) => {
        pm.key(key, true);
        const deadline = performance.now() + ms;
        while (performance.now() < deadline) {
            await new Promise(resolve => setTimeout(resolve, interval));
        }
        pm.key(key, false);
    };
    /** VM keyboard device introspection — proves a synthesized key reached the VM. */
    pm.keys = () => {
        const keyboard = window.vm?.runtime?.ioDevices?.keyboard;
        return {
            pressed: [...(keyboard?._keysPressed ?? [])],
            last: keyboard?.lastKeyPressed ?? '',
        };
    };
    /** Steve's input/physics variables for one sample. */
    pm.steveProbe = () => {
        const steve = pm.sprite('Steve');
        const vars = steve?.vars ?? {};
        return {
            lx: vars.lx,
            ly: vars.ly,
            sx: vars._sx,
            knock: vars._KnockBack,
            keyDelay: vars.KeyDelay,
            fly: vars.IsFlyMode,
            jumpHeld: vars.jumpHeld,
            tile: vars.t_s,
            stuck: vars.stuck_s,
            mode: pm.globals(['_Mode'])._Mode,
            keys: pm.keys(),
        };
    };
    /**
     * Samples `probe` at the end of every runtime step for `ms`.
     *
     * Paper Minecraft keeps its per-tick movement in scratch-local variables that only hold their
     * value *inside* a step (`Processor`'s `gameTick` and `Steve`'s `CheckKeys` rewrite them every
     * tick). Polling them from a timer therefore races the runtime and reads zero. Hooking
     * `AFTER_EXECUTE` samples exactly once per step, which is deterministic.
     */
    pm.traceSteps = async (probe, ms) => {
        const runtime = window.vm?.runtime;
        if (!runtime) return [];
        const samples = [];
        const onStep = () => {
            try {
                samples.push(probe());
            } catch {
                // A probe touching a disposed target must not kill the listener.
            }
        };
        runtime.on('AFTER_EXECUTE', onStep);
        await new Promise(resolve => setTimeout(resolve, ms));
        try {
            (runtime.removeListener ?? runtime.off).call(runtime, 'AFTER_EXECUTE', onStep);
        } catch {
            // EventEmitter variants without removeListener: the listener dies with the page anyway.
        }
        return samples;
    };
    /** Majority direction of a per-step numeric trace — robust to a single respawn or wall snap. */
    pm.direction = (values, epsilon = 0.01) => {
        let up = 0;
        let down = 0;
        for (let i = 1; i < values.length; i++) {
            const delta = values[i] - values[i - 1];
            if (delta > epsilon) up++;
            else if (delta < -epsilon) down++;
        }
        return {up, down, span: values.length ? Math.max(...values) - Math.min(...values) : 0};
    };
    /** Waits until a numeric probe stops changing, so measurements start from a settled world. */
    pm.settled = async (probe, ms = 8000, interval = 200) => {
        const deadline = performance.now() + ms;
        let previous = JSON.stringify(probe());
        let stable = 0;
        while (performance.now() < deadline) {
            await new Promise(resolve => setTimeout(resolve, interval));
            const current = JSON.stringify(probe());
            stable = current === previous ? stable + 1 : 0;
            previous = current;
            if (stable >= 3) return {settled: true, value: JSON.parse(current)};
        }
        return {settled: false, value: JSON.parse(previous)};
    };
    /** Named stage globals used by Paper Minecraft's world generation. */
    pm.globals = names => {
        const runtime = window.vm?.runtime;
        const stage = runtime?.getTargetForStage?.();
        const out = {};
        for (const name of names) {
            let found;
            for (const id in stage?.variables ?? {}) {
                const variable = stage.variables[id];
                if (variable?.name === name) {
                    found = variable.value;
                    break;
                }
            }
            for (const id in stage?.lists ?? {}) {
                const list = stage.lists[id];
                if (list?.name === name) {
                    found = list.value;
                    break;
                }
            }
            out[name] = Array.isArray(found)
                ? {len: found.length, head: found.slice(0, 8)}
                : found;
        }
        return out;
    };
    /**
     * Decodes every sound asset through the *project's own* audio path and reports how each one
     * resolved. Paper Minecraft stores 65 of its 90 sounds as IMA ADPCM WAVs, which
     * `AudioContext.decodeAudioData` rejects; scratch-audio then falls back to its JS
     * `ADPCMSoundDecoder` (reference/scratch-audio/src/AudioEngine.js:173-181). Asserting on
     * `decodeAudioData` alone would therefore be wrong, and asserting on nothing would miss a
     * genuinely broken asset.
     *
     * `decodeSoundPlayer` never rejects — it resolves to a 1-sample "empty" buffer on failure
     * (AudioEngine.js:194) — so the check is "did the buffer end up with real samples".
     */
    pm.soundAudit = async () => {
        const runtime = window.vm?.runtime;
        if (!runtime) return null;
        const engine = runtime.audioEngine ?? null;
        const sounds = [];
        for (const target of runtime.targets) {
            if (target.isOriginal === false) continue;
            for (const sound of target.getSounds?.() ?? []) sounds.push({target, sound});
        }
        const AudioCtor = window.OfflineAudioContext ?? window.webkitOfflineAudioContext ?? window.AudioContext;
        const context = new AudioCtor(1, 1, 44100);
        const copyOf = data => {
            const bytes = new Uint8Array(data.byteLength ?? data.length ?? 0);
            bytes.set(data);
            return bytes;
        };
        let native = 0;
        let fallback = 0;
        let empty = 0;
        let withoutAsset = 0;
        const failures = [];
        const shapes = new Set();
        for (const {target, sound} of sounds) {
            const label = `${target.getName()}/${sound.name}`;
            const raw = sound.asset?.data;
            if (!sound.asset || !raw) {
                withoutAsset++;
                if (failures.length < 12) failures.push(`${label}: no asset`);
                continue;
            }
            if (!(raw.byteLength ?? raw.length)) {
                empty++;
                if (failures.length < 12) failures.push(`${label}: empty asset`);
                continue;
            }
            // Which decoder can read it?
            let nativeOk = false;
            try {
                const decoded = await context.decodeAudioData(copyOf(raw).buffer);
                nativeOk = decoded.length > 1;
            } catch {
                nativeOk = false;
            }
            // What does the project's own pipeline produce?
            let samples = 0;
            let channels = 0;
            let rate = 0;
            if (engine && typeof engine.decodeSoundPlayer === 'function') {
                try {
                    const player = await engine.decodeSoundPlayer({
                        data: copyOf(raw),
                        soundId: sound.soundId,
                        id: sound.soundId,
                    });
                    samples = player?.buffer?.length ?? 0;
                    channels = player?.buffer?.numberOfChannels ?? 0;
                    rate = player?.buffer?.sampleRate ?? 0;
                    player?.dispose?.();
                } catch (error) {
                    if (failures.length < 12) failures.push(`${label}: ${error?.message ?? error}`);
                }
            }
            if (samples > 1) {
                if (nativeOk) native++;
                else fallback++;
                shapes.add(`${channels}ch@${rate}`);
            } else {
                empty++;
                if (failures.length < 12) failures.push(`${label}: decoded to an empty buffer (native ${nativeOk})`);
            }
        }
        try {
            await context.close?.();
        } catch {
            // OfflineAudioContext has no close().
        }
        return {
            total: sounds.length,
            decoded: native + fallback,
            native,
            adpcmFallback: fallback,
            empty,
            withoutAsset,
            engines: Boolean(engine?.decodeSoundPlayer),
            shapes: [...shapes].sort(),
            failures,
        };
    };
    pm.costumeAudit = () => {
        const runtime = window.vm?.runtime;
        if (!runtime) return null;
        const renderer = runtime.renderer;
        let total = 0;
        let withoutAsset = 0;
        let withoutBytes = 0;
        let zeroSizeSkins = 0;
        let emptyByDesign = 0;
        let checkedSkins = 0;
        const problems = [];
        const note = message => {
            if (problems.length < 12) problems.push(message);
        };
        for (const target of runtime.targets) {
            if (target.isOriginal === false) continue;
            const costumes = target.getCostumes?.() ?? [];
            for (let index = 0; index < costumes.length; index++) {
                const costume = costumes[index];
                total++;
                const label = `${target.getName()}/${costume?.name}`;
                // 1. every costume must carry its decoded asset bytes (no missing/404 asset).
                if (!costume?.asset) {
                    withoutAsset++;
                    note(`${label}: no asset`);
                    continue;
                }
                const data = costume.asset.data;
                const size = data?.byteLength ?? data?.length ?? 0;
                if (!size) {
                    withoutBytes++;
                    note(`${label}: empty asset (${costume.dataFormat})`);
                }
                // 2. the renderer must have built a skin for it. scratch-render's SVGSkin keeps
                // `_size = [0, 0]` for a zero-area viewBox (reference/scratch-render/src/SVGSkin.js:212),
                // which is legitimate; only a 0x0 skin for *visible* content is a bug.
                const skin = costume.skinId === undefined ? null : renderer?._allSkins?.[costume.skinId];
                if (!skin) {
                    zeroSizeSkins++;
                    note(`${label}: no skin for skinId ${costume.skinId}`);
                    continue;
                }
                checkedSkins++;
                const [w, h] = skin.size ?? [0, 0];
                if (!(w > 0 && h > 0)) {
                    const zeroViewBox = costume.dataFormat === 'svg' && /viewBox\s*=\s*["']0 0 0 0["']/i.test(
                        new TextDecoder().decode(data ?? new Uint8Array()),
                    );
                    if (zeroViewBox) {
                        emptyByDesign++;
                    } else {
                        zeroSizeSkins++;
                        note(`${label}: skin ${w}x${h} (${costume.dataFormat})`);
                    }
                }
            }
        }
        return {total, withoutAsset, withoutBytes, zeroSizeSkins, emptyByDesign, checkedSkins, problems};
    };
}

function capturePage(page) {
    const state = {pageErrors: [], consoleErrors: [], warningNotes: [], failedRequests: [], badResponses: [], assets: new Map()};
    page.on('pageerror', error => state.pageErrors.push(error.message));
    page.on('requestfailed', request => {
        const url = request.url();
        state.failedRequests.push({url, error: request.failure()?.errorText ?? ''});
    });
    page.on('response', response => {
        const url = response.url();
        const status = response.status();
        if (status >= 400) state.badResponses.push({url, status});
        if (url.startsWith(`${ASSET_HOST}/`)) {
            const match = /\/internalapi\/asset\/([0-9a-f]{32}\.[a-z0-9]+)\//i.exec(url);
            const id = match?.[1];
            if (id && status === 200) state.assets.set(id, (state.assets.get(id) ?? 0) + 1);
        }
    });
    page.on('console', message => {
        const type = message.type();
        const text = message.text();
        if (type === 'error') state.consoleErrors.push(text);
        else if (type === 'warning') state.warningNotes.push(text);
    });
    return state;
}

async function stageRect(page) {
    return page.evaluate(() => {
        const rect = document.querySelector('#stage')?.getBoundingClientRect();
        return rect ? {x: rect.x, y: rect.y, width: rect.width, height: rect.height} : null;
    });
}

/** Scratch stage coords -> CSS px inside the page (stage is centered on (0, 0)). */
function scratchToClient(rect, x, y) {
    return {x: rect.x + rect.width / 2 + x, y: rect.y + rect.height / 2 - y};
}

async function clickScratch(page, rect, x, y) {
    const point = scratchToClient(rect, x, y);
    await page.mouse.move(point.x, point.y);
    await page.mouse.down();
    await sleep(120);
    await page.mouse.up();
    await sleep(400);
}

/**
 * Optional TurboWarp cross-check. When `PAPER_MINECRAFT_REFERENCE_URL` points at the pinned
 * reference build (`tools/pixeldiff/out/scratch-gui/build/editor.html#<id>`), the same project is
 * loaded there and its splash frame statistics and error counts are compared with RustWarp's.
 *
 * The reference editor draws the stage with the same `scratch-render`, so `renderer.requestSnapshot`
 * returns a frame of exactly the same native size (480x360) and the same RGBA statistics apply.
 * Only gross divergences fail: the two builds sample the splash at slightly different animation
 * phases, so `mean`/`sd` are compared with a wide tolerance and the colour count only has to be in
 * the same order of magnitude.
 */
async function runReferenceComparison(browser, referenceUrl, rustwarpSplash) {
    const info = {url: referenceUrl, ok: false};
    const state = {pageErrors: [], consoleErrors: [], consoleWarnings: [], failedRequests: [], badResponses: [], assets: new Map()};
    let page = null;
    try {
        const context = await browser.newContext({
            viewport: VIEWPORT,
            locale: 'en-US',
            deviceScaleFactor: 1,
            timezoneId: 'UTC',
            colorScheme: 'light',
            serviceWorkers: 'block',
        });
        page = await context.newPage();
        page.setDefaultTimeout(TIMEOUT);
        page.on('pageerror', error => state.pageErrors.push(error.message));
        page.on('requestfailed', request => state.failedRequests.push({
            url: request.url(), error: request.failure()?.errorText ?? '',
        }));
        page.on('response', response => {
            const url = response.url();
            if (response.status() >= 400) state.badResponses.push({url, status: response.status()});
            if (url.startsWith(`${ASSET_HOST}/`)) {
                const match = /\/internalapi\/asset\/([0-9a-f]{32}\.[a-z0-9]+)\//i.exec(url);
                if (match && response.status() === 200) state.assets.set(match[1], true);
            }
        });
        page.on('console', message => {
            if (message.type() === 'error') state.consoleErrors.push(message.text());
            else if (message.type() === 'warning') state.consoleWarnings.push(message.text());
        });
        await page.addInitScript(pageInit);
        await page.addInitScript(installFrameTools);

        await page.goto(referenceUrl, {waitUntil: 'domcontentloaded', timeout: TIMEOUT});
        const booted = await page
            .waitForFunction(() => (window.vm?.runtime?.targets?.length ?? 0) > 1, undefined, {timeout: LOAD_TIMEOUT})
            .then(() => true)
            .catch(() => false);
        info.booted = booted;
        if (!booted) {
            recordSoft('reference: TurboWarp loaded the project', false, `${referenceUrl} did not finish booting`);
            return info;
        }
        // Wait for the same asset set the RustWarp pass enumerated.
        const deadline = Date.now() + LOAD_TIMEOUT;
        while (Date.now() < deadline) {
            if (state.assets.size >= 700) break;
            await sleep(1000);
        }
        info.assets = state.assets.size;
        const info1 = await page.evaluate(() => window.__pm.vmState());
        info.targets = info1?.targets;

        const before = await page.evaluate(() => window.__pm.capture('reference-before-flag'));
        // TurboWarp renders the green flag as an <img class="green-flag_green-flag_*"> in the stage header.
        const flag = page.locator('img[class*="green-flag_"]').first();
        let clicked = false;
        try {
            await flag.waitFor({state: 'visible', timeout: 30_000});
            await flag.click();
            clicked = true;
        } catch {
            // Fall back to the VM directly so the frame comparison still runs.
            await page.evaluate(() => window.vm?.greenFlag?.());
        }
        info.clickedGreenFlag = clicked;
        const started = await page
            .waitForFunction(() => window.__pm.runStarts > 0 || (window.vm?.runtime?.threads?.length ?? 0) > 0, undefined, {timeout: 30_000})
            .then(() => true)
            .catch(() => false);
        info.started = started;
        await sleep(2500);
        const splash = await page.evaluate(() => window.__pm.compare('reference-splash'));
        info.splash = {
            colors: splash.colors,
            sd: splash.sd,
            mean: splash.mean,
            changedPx: splash.changedPx,
        };
        info.beforeFlag = {colors: before.colors, sd: before.sd};
        info.errors = {page: state.pageErrors.length, console: state.consoleErrors.length};
        info.consoleWarnings = state.consoleWarnings.length;
        info.badResponses = state.badResponses.length;
        info.failedRequests = state.failedRequests.length;
        info.ok = true;

        // Gross-divergence gate: the same static splash must produce a comparable frame.
        const colorRatio = rustwarpSplash?.colors ? splash.colors / rustwarpSplash.colors : 0;
        const sdRatio = rustwarpSplash?.sd ? splash.sd / rustwarpSplash.sd : 0;
        const meanDelta = rustwarpSplash?.mean ? Math.abs(splash.mean - rustwarpSplash.mean) : 99;
        record(
            'reference: splash frame matches TurboWarp (colours/sd/mean)',
            colorRatio > 0.5 && sdRatio > 0.7 && sdRatio < 1.4 && meanDelta < 20,
            JSON.stringify({
                rustwarp: rustwarpSplash && {colors: rustwarpSplash.colors, sd: rustwarpSplash.sd, mean: rustwarpSplash.mean},
                reference: info.splash,
                colorRatio: Number(colorRatio.toFixed(2)),
                sdRatio: Number(sdRatio.toFixed(2)),
                meanDelta: Number(meanDelta.toFixed(1)),
            }),
        );
        // Same sound audit in TurboWarp: proves RustWarp's native/ADPCM split matches upstream.
        try {
            info.soundAudit = await page.evaluate(() => window.__pm.soundAudit());
        } catch (error) {
            info.soundAudit = {error: String(error?.message ?? error)};
        }
        recordSoft('reference: TurboWarp decodes the same sound set',
            Boolean(info.soundAudit) && info.soundAudit.decoded === 90,
            JSON.stringify(info.soundAudit));
        recordSoft('reference: TurboWarp renders the title screen without errors',
            state.pageErrors.length === 0 && state.consoleErrors.length === 0,
            JSON.stringify({page: state.pageErrors.slice(0, 4), console: state.consoleErrors.slice(0, 4)}));
        await writeFile(join(OUT, 'reference.json'), JSON.stringify(info, null, 2) + '\n');
        if (page) {
            const saved = await page.evaluate(() => window.__pm?.last?.dataUrl ?? null).catch(() => null);
            if (saved) {
                await writeFile(join(OUT, 'reference-frame.png'), Buffer.from(saved.slice(saved.indexOf(',') + 1), 'base64')).catch(() => {});
            }
        }
    } catch (error) {
        info.error = String(error?.message ?? error);
        recordSoft('reference: TurboWarp cross-check completed', false, info.error);
    } finally {
        await page?.context?.().close().catch(() => {});
    }
    return info;
}

async function main() {
    await mkdir(OUT, {recursive: true});
    const manifest = await readProjectManifest();
    notes.push(`metadata host: ${manifest.metaHost}`);
    record('metadata: project title fetched', manifest.meta?.title === 'Paper Minecraft v11.7 (Minecraft 2D)', manifest.meta?.title ?? 'missing');
    record('project.json: targets parsed', manifest.targets === 30, `${manifest.targets} targets, ${manifest.costumes} costumes (${manifest.svg} svg / ${manifest.bitmap} bitmap), ${manifest.sounds} sounds`);
    record('project.json: assets enumerated', manifest.assets.length > 700, `${manifest.assets.length} distinct assets`);
    await writeFile(join(OUT, 'manifest.json'), JSON.stringify({
        id: PROJECT_ID,
        title: manifest.meta?.title,
        targets: manifest.targets,
        costumes: manifest.costumes,
        svg: manifest.svg,
        bitmap: manifest.bitmap,
        sounds: manifest.sounds,
        assets: manifest.assets.length,
    }, null, 2) + '\n');

    const browser = await chromium.launch({
        channel: 'chromium',
        executablePath: process.env.CHROMIUM_PATH,
        headless: process.env.E2E_HEADED !== '1',
        args: [...GPU_ARGS, '--autoplay-policy=no-user-gesture-required'],
    });
    let state = null;
    let page = null;
    let splashStats = null;
    try {
        const context = await browser.newContext({
            viewport: VIEWPORT,
            locale: 'en-US',
            deviceScaleFactor: 1,
            timezoneId: 'UTC',
            colorScheme: 'light',
            serviceWorkers: 'block',
        });
        page = await context.newPage();
        page.setDefaultTimeout(TIMEOUT);
        state = capturePage(page);
        await page.addInitScript(pageInit);
        await page.addInitScript(installFrameTools);

        // `web/index.html` (`/`) is the player-only homepage since PR #102
        // (`web/routing.js`: `/<id>` alone is the project page, `/<id>/editor` is the
        // editor). This harness plays the project through the editor (`#project-file`
        // upload path, keyboard on the editor canvas, `editor.html` reference build),
        // so it keeps the legacy `#<id>` hash on the editor document.
        const url = `${BASE_URL}editor.html#${PROJECT_ID}`;
        notes.push(`load url: ${url}`);
        await page.goto(url, {waitUntil: 'domcontentloaded', timeout: TIMEOUT});

        // ---- 1. load -------------------------------------------------------
        const loaded = await page
            .waitForFunction(id => {
                const runtime = window.vm?.runtime;
                return Boolean(runtime) && runtime.targets.length > 1 && id;
            }, PROJECT_ID, {timeout: LOAD_TIMEOUT})
            .then(() => true)
            .catch(() => false);
        record('load: editor booted and project deserialized', loaded, loaded ? '' : 'vm.runtime.targets stayed empty');

        const assetsDeadline = Date.now() + LOAD_TIMEOUT;
        let resolved = 0;
        while (Date.now() < assetsDeadline) {
            resolved = state.assets.size;
            if (resolved >= manifest.assets.length) break;
            await sleep(1000);
        }
        const missingAssets = manifest.assets.filter(id => !state.assets.has(id));
        record(
            'load: every costume/sound asset fetched (200)',
            missingAssets.length === 0,
            missingAssets.length === 0
                ? `${resolved}/${manifest.assets.length} distinct assets`
                : `${missingAssets.length} missing, first: ${missingAssets.slice(0, 5).join(', ')}`,
        );

        await page.evaluate(() => window.__pm && (window.__pm.startupTimeMs = performance.now()));
        const vmInfo = await page.evaluate(() => window.__pm.vmState());
        record('load: VM target count matches project', vmInfo?.targets === 30, `${vmInfo?.targets} runtime targets`);
        const audit = await page.evaluate(() => window.__pm.costumeAudit());
        record('load: every costume has asset bytes and a skin (0x0 only for empty viewBoxes)', Boolean(audit) && audit.total > 700 && audit.withoutAsset === 0 && audit.withoutBytes === 0 && audit.zeroSizeSkins === 0, JSON.stringify(audit));
        record('load: renderer created skins', (vmInfo?.skins ?? 0) > 1, `${vmInfo?.skins} skins`);

        const rect = await stageRect(page);
        record('layout: stage canvas visible at canonical viewport', Boolean(rect) && rect.width === 480 && rect.height === 360, JSON.stringify(rect));

        // ---- 2. green flag + title screen ---------------------------------
        const before = await page.evaluate(() => window.__pm.capture('pre-flag'));
        // Green flag sits 16px inside the stage column, vertically centered in the 44px
        // `.stage-menu-wrapper` above the stage (`controls.rs`: BUTTON_SIZE 32, pad 1px border).
        const greenFlag = {x: rect.x - 1 + 16, y: rect.y - 22};
        notes.push(`green flag click at ${greenFlag.x},${greenFlag.y}`);
        await page.mouse.move(greenFlag.x, greenFlag.y);
        await page.mouse.down();
        await sleep(80);
        await page.mouse.up();
        const started = await page
            .waitForFunction(() => window.__pm.runStarts > 0 || window.vm?.runtime?.threads?.length > 0, undefined, {timeout: 30_000})
            .then(() => true)
            .catch(() => false);
        record('green flag: VM threads start', started, JSON.stringify(await page.evaluate(() => window.__pm.vmState())));

        await sleep(2500);
        const splash = await page.evaluate(() => window.__pm.compare('splash'));
        splashStats = splash;
        record('title screen: frame is not a single flat colour', splash.colors >= 32 && splash.sd > 4, `${splash.colors} colours, sd ${splash.sd}, mean ${splash.mean}`);
        record('title screen: frame changed after green flag', splash.changedPx > 500, `${splash.changedPx} px changed (${splash.changedGrid} grid cells)`);
        const beat = await page.evaluate(() => window.__pm.heartbeat(1600));
        // The title screen only runs a handful of scripts (one splash loop + button clones), so the
        // absolute step count is small; what matters is that steps keep happening and that a step is
        // not blocking the frame. A wedged runtime shows 0 steps or a step duration near the whole
        // sample window.
        record('title screen: runtime keeps stepping', beat.steps > 0 && beat.stepMaxMs < beat.ms * 0.8, JSON.stringify(beat));
        const threads = await page.evaluate(() => window.__pm.threads());
        const globals = await page.evaluate(() => window.__pm.globals([
            '_Mode', '_Time', '_ticks', '_x', '_y', '_BACKGROUND', '_CHUNK_SEED', '_Level', '_RefData', '_Menu', 'throttle',
        ]));
        notes.push(`threads after green flag: ${JSON.stringify(threads)}`);
        notes.push(`globals after green flag: ${JSON.stringify(globals)}`);
        // The splash screen is a still image by design (no clock runs before the world starts), so a
        // static frame is correct. What must still work is the renderer picking up input: each
        // `Stage Sprite` button clone runs `if touching mouse? then change size by (105 - size) * 0.2`,
        // which is exactly the hover "pop" TurboWarp draws. Hovering it proves hit-testing + redraw.
        const newGameHover = await page.evaluate(() => window.__pm.findByCostume('Spl1b-New Game'));
        let hoverPop = {changedPx: 0, colors: 0};
        if (newGameHover) {
            const point = scratchToClient(rect, newGameHover.x, newGameHover.y);
            await page.mouse.move(point.x, point.y);
            await sleep(900);
            hoverPop = await page.evaluate(() => window.__pm.compare('hover-new-game'));
        }
        record('title screen: hovering "New Game" redraws the stage (hover pop)', hoverPop.changedPx > 40, JSON.stringify({button: newGameHover, changedPx: hoverPop.changedPx, colors: hoverPop.colors}));

        // ---- 3. play the game ---------------------------------------------
        // The splash screen is drawn by `Stage Sprite` clones (one per menu button, see the
        // `splash1` script). Buttons are positioned from `_Menu` and the button index, so the
        // harness locates the live clone by costume name instead of hardcoding a coordinate.
        const newGameButton = await page.evaluate(() => window.__pm.findByCostume('Spl1b-New Game'));
        record('splash: "New Game" button clone is visible', Boolean(newGameButton), JSON.stringify(newGameButton ?? await page.evaluate(() => window.__pm.visibleTargets())));
        if (newGameButton) {
            await clickScratch(page, rect, newGameButton.x, newGameButton.y);
        }
        // Clicking "New Game" broadcasts "world options": `Stage Sprite` switches to `Splash-2b` and
        // `Menu1` shows its `World-Options` costume with a `Done` button clone. That transition is the
        // real proof the click reached the project (the backdrop stays `backdrop1` throughout).
        const worldOptions = await page
            .waitForFunction(() => {
                const runtime = window.vm?.runtime;
                if (!runtime) return false;
                const menu = runtime.targets.find(t => t.getName?.() === 'Menu1' && t.isOriginal !== false);
                const costume = menu?.getCostumes?.()[menu.currentCostume]?.name ?? '';
                const hasDone = runtime.targets.some(t => {
                    if (!t.visible) return false;
                    return (t.getCostumes?.() ?? [])[t.currentCostume]?.name === 'Done';
                });
                return costume === 'World-Options' || hasDone;
            }, undefined, {timeout: 60_000})
            .then(() => true)
            .catch(() => false);
        const afterNewGame = await page.evaluate(() => ({
            state: window.__pm.vmState(),
            menu: window.__pm.sprite('Menu1'),
            stageSprite: window.__pm.sprite('Stage Sprite'),
        }));
        const splashFrame = await page.evaluate(() => window.__pm.compare('after-new-game'));
        record('input: "New Game" click opens the world options screen', worldOptions, JSON.stringify({
            menuCostume: afterNewGame.menu?.costume,
            stageSpriteCostume: afterNewGame.stageSprite?.costume,
            threads: afterNewGame.state.threads,
            changedPx: splashFrame.changedPx,
        }));

        // World options screen: `Menu1` runs a forever loop that fires "Do Done" when the pointer
        // is inside `|mousex| < 85` and `|mousey + 135| < 29`, i.e. the Done button at (0, -135).
        const doneButton = await page.evaluate(() => window.__pm.findByCostume('Done'));
        notes.push(`done button: ${JSON.stringify(doneButton ?? await page.evaluate(() => window.__pm.visibleTargets()))}`);
        // The Done handler is edge-triggered inside `forever`: `Menu1`'s
        // `event_whenbroadcastreceived(world options)` script runs `wait until <mouse down?>` and
        // only then tests the pointer and calls `Do Done`. The click's 120 ms hold spans a few
        // 30 fps frames, so a click that lands before the script reaches that `wait until` (it has
        // a couple of `create clone` / `switch costume` frames to go first) is swallowed and the
        // world never generates — the same build then passes or fails depending on that phase.
        // Retry until the world reacts instead of trusting a single click; the loop stops as soon
        // as `_Level`/`_Mode` answer, so it never clicks into a started world.
        let world = null;
        const worldStarted = () => world &&
            ((world._Level?.len ?? 0) > 0 || (world._RefData?.len ?? 0) > 0 ||
                world._Mode === 'S' || world._Mode === 'C');
        for (let attempt = 1; attempt <= 5 && !worldStarted(); attempt++) {
            await clickScratch(page, rect, doneButton?.x ?? 0, doneButton?.y ?? -135);
            const deadline = Date.now() + 30_000;
            while (Date.now() < deadline && !worldStarted()) {
                world = await page.evaluate(() => window.__pm.globals([
                    '_Mode', '_Time', '_ticks', '_x', '_y', '_Level', '_RefData', '_RefPool', '_Light', '_Grow',
                ]));
                if (worldStarted()) break;
                await sleep(500);
            }
            if (!worldStarted()) {
                const menu = await page.evaluate(() => ({
                    costume: window.__pm.sprite('Menu1')?.costume ?? null,
                    threads: window.__pm.vmState().threads,
                }));
                notes.push(`"Done" click attempt ${attempt} did not start the world; retrying ` +
                    `(menu costume ${JSON.stringify(menu.costume)}, ${menu.threads} threads)`);
            }
        }
        record(
            'world: generation completed (tile lists + gameplay mode)',
            Boolean(world) && ((world._Level?.len ?? 0) > 0 || (world._RefData?.len ?? 0) > 0 || world._Mode === 'S' || world._Mode === 'C'),
            JSON.stringify({mode: world?._Mode, level: world?._Level?.len, refData: world?._RefData?.len, ticks: world?._ticks, time: world?._Time}),
        );
        const worldFrame = await page.evaluate(() => window.__pm.compare('world'));
        record('world: stage renders a non-uniform world frame', worldFrame.colors >= 32 && worldFrame.sd > 4, `${worldFrame.colors} colours, sd ${worldFrame.sd}`);
        record('world: frames keep changing while running', worldFrame.changedPx > 0, `${worldFrame.changedPx} px changed`);

        const player = () => page.evaluate(() => window.__pm.sprite('Steve'));
        // Let the world settle (falling sand, water, mobs) before measuring input.
        const settle = await page.evaluate(() => window.__pm.settled(() => {
            const steve = window.__pm.sprite('Steve');
            return [Math.round(steve.vars.lx * 1000), Math.round(steve.vars.ly * 1000)];
        }, 8000));
        notes.push(`world settled before input: ${JSON.stringify(settle)}`);
        // Focus the editor canvas so the stage's own keyboard listeners own the events; the
        // synthesized keys below then go through `vm.postIOData`, the same device `web/stage.js` uses.
        await page.locator('#rustwarp-canvas').click({position: {x: 5, y: VIEWPORT.height - 5}}).catch(() => {});

        // Movement is measured per runtime step (see `pm.traceSteps`): the game's `CheckKeys`
        // writes Steve's `_sx` from `key pressed?` and `SteveTick` consumes it in the same tick, so a
        // timer-based sample races the runtime and reads 0. Direction is decided by which way most
        // steps moved, which survives wall snapping and a single respawn jump.
        // Measurement helper: hold a key and trace per step. If the player is respawned or wedged
        // against terrain on the first attempt, try once more — the assertion itself stays strict.
        const measureWalk = async (key, expect, ms = 2800, attempts = 3) => {
            let best = null;
            for (let attempt = 1; attempt <= attempts; attempt++) {
                const result = await page.evaluate(async ({key, ms}) => {
                    const probe = () => ({
                        lx: Number(window.__pm.sprite('Steve')?.vars.lx),
                        sx: Number(window.__pm.sprite('Steve')?.vars._sx),
                        key: window.__pm.keys().pressed.join('+'),
                    });
                    window.__pm.key(key, true);
                    const samples = await window.__pm.traceSteps(probe, ms);
                    window.__pm.key(key, false);
                    const lx = samples.map(sample => sample.lx).filter(Number.isFinite);
                    const sx = samples.map(sample => sample.sx).filter(Number.isFinite);
                    return {
                        lx,
                        sx,
                        keysSeen: [...new Set(samples.map(sample => sample.key))],
                        direction: window.__pm.direction(lx),
                    };
                }, {key, ms});
                const {up, down, span} = result.direction;
                // `CheckKeys` writes `_sx` from `key pressed?` every tick, so a steady signed
                // `_sx` proves the key reached the project's own movement code even when a wall
                // blocks the sprite and `lx` barely moves.
                const sxMean = result.sx.length
                    ? result.sx.reduce((total, value) => total + value, 0) / result.sx.length
                    : 0;
                const sxSign = expect === 'up' ? 1 : -1;
                result.sxMean = sxMean;
                result.sxDriven = sxMean * sxSign >= MIN_WALK_SPAN;
                // Correct direction dominates; among correct attempts prefer the largest movement.
                const clear = expect === 'up' ? up > down : down > up;
                result.clear = clear;
                result.attempt = attempt;
                result.score = (clear ? 1000 : 0) + span + Math.abs(sxMean);
                if (!best || result.score > best.score) best = result;
                if (clear && (span >= MIN_WALK_SPAN || result.sxDriven)) break;
                await sleep(400);
            }
            return best;
        };

        // Movement is measured per runtime step (see `pm.traceSteps`): the game's `CheckKeys` writes
        // Steve's `_sx` from `key pressed?` and `SteveTick` consumes it in the same tick, so a
        // timer-based sample races the runtime and reads 0. Direction is decided by which way most
        // steps moved, which survives wall snapping and a single respawn jump.
        const right = await measureWalk('d', 'up');
        const afterD = await player();
        notes.push(`"d" trace: attempt=${right.attempt} keys=${JSON.stringify(right.keysSeen)} sx=${JSON.stringify(right.sx.slice(0, 10))} direction=${JSON.stringify(right.direction)}`);
        record('input: holding "d" reaches the VM keyboard device',
            right.keysSeen.some(entry => entry.split('+').includes('D')),
            `pressed sets: ${JSON.stringify(right.keysSeen.slice(0, 4))}`);
        record('input: holding "d" walks the player right',
            (right.clear && right.direction.span >= MIN_WALK_SPAN) || right.sxDriven,
            JSON.stringify({...right.direction, _sx: right.sxMean, attempt: right.attempt, lxNow: afterD?.vars.lx}));

        const left = await measureWalk('a', 'down');
        const afterA = await player();
        notes.push(`"a" trace: attempt=${left.attempt} sx=${JSON.stringify(left.sx.slice(0, 10))} direction=${JSON.stringify(left.direction)}`);
        record('input: holding "a" walks the player left',
            (left.clear && left.direction.span >= MIN_WALK_SPAN) || left.sxDriven,
            JSON.stringify({...left.direction, _sx: left.sxMean, attempt: left.attempt, lxNow: afterA?.vars.lx}));

        // Jump: `CheckKeys` sets `_sy = 0.15` while `w`/`space`/`up arrow` is held and `doJump` is
        // fresh, so `ly` rises above the standing height. Sample the arc, not one post-key frame.
        const beforeJump = await player();
        const jump = await page.evaluate(async () => {
            const ly = () => window.__pm.sprite('Steve').vars.ly;
            window.__pm.key('w', true);
            const rise = await window.__pm.watch(ly, 2000, 80);
            window.__pm.key('w', false);
            const fall = await window.__pm.watch(ly, 2000, 80);
            return {rise, fall};
        });
        const peak = Math.max(...jump.rise);
        const afterJump = await player();
        record('input: "w" jumps (ly rises above the standing height)', peak > beforeJump.vars.ly + 0.1,
            `ly ${beforeJump.vars.ly} -> peak ${peak} (now ${afterJump?.vars.ly})`);
        const moveFrameA = await page.evaluate(() => window.__pm.compare('move-a'));
        const spaceArc = await page.evaluate(async () => {
            const ly = () => window.__pm.sprite('Steve').vars.ly;
            window.__pm.key(' ', true);
            const rise = await window.__pm.watch(ly, 900, 60);
            window.__pm.key(' ', false);
            return rise;
        });
        await sleep(600);
        const afterSpace = await page.evaluate(() => window.__pm.vmState());
        record('input: Space handled without stalling the VM', afterSpace.threads > 0,
            `${afterSpace.threads} threads alive, ly series ${JSON.stringify(spaceArc.slice(0, 4))}`);

        // The world is only animated by the project's own tick counter (`Processor` draws only on
        // `_ticks` groups), so a single frame-to-frame diff can legitimately be 0. Assert on the
        // frame produced by an explicit interaction instead (the dig below), and only report this
        // passive diff as information.
        const moveFrameB = await page.evaluate(() => window.__pm.compare('move-b'));
        notes.push(`passive frame diff after movement: ${moveFrameB.changedPx} px`);

        // Clicking the world digs/places: the tile table is `_Level` (Generator/Processor), and the
        // Cursor tracks the target tile in its own variables, so both are compared.
        const beforeDig = await page.evaluate(() => ({globals: window.__pm.globals(['_Level', '_RefData', '_LevelRef', '_Harvest', '_Cursor', '_UnderCursor']), cursor: window.__pm.sprite('Cursor')}));
        const stageCenter = scratchToClient(rect, 0, 0);
        await page.mouse.move(stageCenter.x, stageCenter.y);
        await page.mouse.down();
        await sleep(900);
        await page.mouse.up();
        await sleep(1200);
        const afterDig = await page.evaluate(() => ({globals: window.__pm.globals(['_Level', '_RefData', '_LevelRef', '_Harvest', '_Cursor', '_UnderCursor']), cursor: window.__pm.sprite('Cursor')}));
        const levelChanged = JSON.stringify(beforeDig.globals) !== JSON.stringify(afterDig.globals) ||
            JSON.stringify(beforeDig.cursor?.vars) !== JSON.stringify(afterDig.cursor?.vars);
        const digFrame = await page.evaluate(() => window.__pm.compare('dig'));
        record('input: world click changes tile/cursor state (dig/place)', levelChanged, JSON.stringify({
            before: {level: beforeDig.globals._Level, harvest: beforeDig.globals._Harvest, cursor: beforeDig.globals._Cursor, under: beforeDig.globals._UnderCursor},
            after: {level: afterDig.globals._Level, harvest: afterDig.globals._Harvest, cursor: afterDig.globals._Cursor, under: afterDig.globals._UnderCursor},
        }));
        // The frame produced by that click is the render assertion for input-driven redraw.
        record('render: stage redraws after a world click', digFrame.changedPx > 200,
            `${digFrame.changedPx} px changed, ${digFrame.colors} colours`);

        // Hotbar slot 2: `gui_invsel`'s `when 2 key pressed` hat sets `_NextSelID = -2`, and the
        // Tiles `animate` script consumes it (then clears it to 0). Seeing -2 proves the hat fired.
        const toolSwitch = await page.evaluate(async () => {
            const before = window.__pm.lastStats?.colors ?? 0;
            const held = () => window.__pm.globals(['_HeldInvID'])._HeldInvID;
            const start = held();
            window.__pm.key('2', true);
            // `gui_invsel` writes `_NextSelID = -2` on the key hat; `Tiles`' `Change Selection` then
            // consumes it and updates the durable hotbar slot `_HeldInvID`. The consumer clears
            // `_NextSelID` back to 0 within the same frame, so sampling only that value can miss it —
            // `_HeldInvID` changing is the observable effect that proves the hat ran.
            const series = await window.__pm.watch(held, 1500, 60);
            window.__pm.key('2', false);
            await new Promise(resolve => setTimeout(resolve, 300));
            return {before, start, series, end: held()};
        });
        await sleep(500);
        const toolFrame = await page.evaluate(() => window.__pm.compare('tool-2'));
        const selectionMoved = String(toolSwitch.end) !== String(toolSwitch.start);
        record('input: hotbar "2" fires the slot hat and moves the selection',
            selectionMoved,
            JSON.stringify({start: toolSwitch.start, end: toolSwitch.end, colours: toolFrame.colors, changedPx: toolFrame.changedPx}));        // Inventory: `when e key pressed` in `gui_invrow` toggles `_Mode` to "i" and back.
        const inventory = await page.evaluate(async () => {
            const modes = [];
            window.__pm.key('e', true);
            await window.__pm.watch(() => { modes.push(window.__pm.globals(['_Mode'])._Mode); return 0; }, 1200, 80);
            window.__pm.key('e', false);
            await window.__pm.watch(() => { modes.push(window.__pm.globals(['_Mode'])._Mode); return 0; }, 600, 80);
            return {modes, frame: await window.__pm.compare('inventory')};
        });
        record('input: inventory "e" switches mode and renders',
            inventory.modes.includes('i') && inventory.frame.changedPx > 100,
            JSON.stringify({modes: Array.from(new Set(inventory.modes)), changedPx: inventory.frame.changedPx, colours: inventory.frame.colors}));
        // Close it again so the following checks run on the world view.
        await page.evaluate(async () => {
            window.__pm.key('e', true);
            await window.__pm.watch(() => window.__pm.globals(['_Mode'])._Mode, 900, 80);
            window.__pm.key('e', false);
            await new Promise(resolve => setTimeout(resolve, 300));
        });
        // Pause/unpause goes through `Processor`'s `go` loop and the `paused` broadcast.
        const pause = await page.evaluate(async () => {
            const seen = [];
            window.__pm.key('p', true);
            await window.__pm.watch(() => { seen.push(window.__pm.globals(['_Mode'])._Mode); return 0; }, 900, 80);
            window.__pm.key('p', false);
            const hung = await window.__pm.heartbeat(700);
            return {seen, hung};
        });
        record('input: "p" pause round-trip keeps the runtime alive', pause.hung.steps > 0,
            JSON.stringify({stepsAfter: pause.hung.steps, draws: pause.hung.draws}));

        // ---- 4. health -----------------------------------------------------
        await sleep(1500);
        const finalState = await page.evaluate(() => window.__pm.vmState());
        record('health: VM still running after gameplay', finalState.threads > 0, JSON.stringify({threads: finalState.threads, clones: finalState.clones, running: finalState.running}));
        record('health: clones created and managed', finalState.clones > 0, `${finalState.clones} clones`);
        const soundAudit = await page.evaluate(() => window.__pm.soundAudit());
        // Every one of the project's 90 sounds must produce real samples through the same path the
        // game plays them with (native decoder first, scratch-audio's ADPCM fallback second).
        record('health: all 90 sound assets decode through the project audio path',
            Boolean(soundAudit) && soundAudit.engines && soundAudit.total === 90 &&
                soundAudit.decoded === 90 && soundAudit.empty === 0 && soundAudit.withoutAsset === 0,
            JSON.stringify(soundAudit));
        const finalFrame = await page.evaluate(() => window.__pm.compare('final'));
        record('health: stage still updates at the end of the run', finalFrame.changedPx > 0, `${finalFrame.changedPx} px changed`);

        const pageState = await page.evaluate(() => ({
            errors: window.__pm.errors,
            rejections: window.__pm.rejections,
            runtimeErrors: window.__pm.runtimeErrors,
            runStarts: window.__pm.runStarts,
            runStops: window.__pm.runStops,
            crash: Boolean(document.querySelector('#startup-error:not([hidden])')),
            startupError: document.querySelector('#startup-error')?.textContent ?? '',
        }));
        record('errors: uncaught exception count is 0', pageState.errors.length === 0 && pageState.rejections.length === 0, JSON.stringify({errors: pageState.errors, rejections: pageState.rejections}));
        record('errors: VM runtime error count is 0', pageState.runtimeErrors.length === 0, JSON.stringify(pageState.runtimeErrors));
        record('errors: no crash overlay', !pageState.crash, pageState.startupError);
        record('errors: console.error count is 0', state.consoleErrors.length === 0, JSON.stringify(state.consoleErrors.slice(0, 8)));
        record('errors: pageerror count is 0', state.pageErrors.length === 0, JSON.stringify(state.pageErrors.slice(0, 8)));
        const badAssetResponses = state.badResponses.filter(entry => entry.url.startsWith(`${ASSET_HOST}/`) || entry.url.startsWith(`${PROJECT_HOST}/`));
        record('errors: no 4xx/5xx from Scratch asset or project hosts', badAssetResponses.length === 0, JSON.stringify(badAssetResponses.slice(0, 8)));
        const assetFailures = state.failedRequests.filter(entry => entry.url.startsWith(`${ASSET_HOST}/`) || entry.url.startsWith(`${PROJECT_HOST}/`));
        record('errors: no failed asset/project requests (CORS/network)', assetFailures.length === 0, JSON.stringify(assetFailures.slice(0, 8)));
        notes.push(`console warnings: ${state.warningNotes.length}`);
        if (state.warningNotes.length > 0) notes.push(`first warnings: ${JSON.stringify(state.warningNotes.slice(0, 6))}`);

        await writeFile(join(OUT, 'report.json'), JSON.stringify({
            project: PROJECT_ID,
            results,
            notes,
            state: {finalState, pageState, manifest: {assets: manifest.assets.length, costumes: manifest.costumes, sounds: manifest.sounds}},
        }, null, 2) + '\n');
    } catch (error) {
        record('harness: completed without throwing', false, String(error?.stack ?? error));
        if (page) {
            await page.screenshot({path: join(OUT, 'failure-page.png'), fullPage: false}).catch(() => {});
            const stage = await stageRect(page).catch(() => null);
            if (stage) {
                await page.screenshot({
                    path: join(OUT, 'failure-stage.png'),
                    clip: {x: stage.x, y: stage.y, width: stage.width, height: stage.height},
                }).catch(() => {});
            }
            const saved = await page.evaluate(() => window.__pm?.last?.dataUrl ?? null).catch(() => null);
            if (saved) {
                const base64 = saved.slice(saved.indexOf(',') + 1);
                await writeFile(join(OUT, 'failure-frame.png'), Buffer.from(base64, 'base64')).catch(() => {});
            }
        }
    } finally {
        if (page && !results.every(result => result.passed)) {
            await page.screenshot({path: join(OUT, 'final-page.png')}).catch(() => {});
            const saved = await page.evaluate(() => window.__pm?.last?.dataUrl ?? null).catch(() => null);
            if (saved) {
                const base64 = saved.slice(saved.indexOf(',') + 1);
                await writeFile(join(OUT, 'final-frame.png'), Buffer.from(base64, 'base64')).catch(() => {});
            }
        }
    }
    // Optional TurboWarp cross-check: same project, same capture path, compared numerically.
    if (REFERENCE_URL && splashStats) {
        await runReferenceComparison(browser, REFERENCE_URL, splashStats);
    }
    await browser.close();

    const failed = results.filter(result => !result.passed && !result.soft);
    const warned = results.filter(result => !result.passed && result.soft);
    const summary = [
        `# Paper Minecraft (#${PROJECT_ID}) web E2E`,
        '',
        `- checks: ${results.length}`,
        `- passed: ${results.filter(result => result.passed).length}`,
        `- failed: ${failed.length}`,
        `- informational warnings: ${warned.length}`,
        '',
        '| check | result | detail |',
        '| --- | --- | --- |',
        ...results.map(result => `| ${result.name} | ${result.passed ? 'PASS' : (result.soft ? 'WARN' : 'FAIL')} | ${(result.detail ?? '').replace(/\|/g, '\\|').slice(0, 300)} |`),
        '',
        ...notes.map(note => `- ${note}`),
        '',
    ].join('\n');
    await writeFile(join(OUT, 'paper-minecraft.md'), summary);
    await writeFile(join(OUT, 'paper-minecraft.json'), JSON.stringify({results, notes}, null, 2) + '\n');
    if (process.env.GITHUB_STEP_SUMMARY) {
        await writeFile(process.env.GITHUB_STEP_SUMMARY, summary + '\n', {flag: 'a'}).catch(() => {});
    }
    console.log(summary);
    if (failed.length > 0) {
        console.error(`${failed.length} check(s) failed`);
        process.exitCode = 1;
    }
}

await main();
