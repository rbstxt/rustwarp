// SPDX-License-Identifier: GPL-3.0-only
//
// Deterministic Paper Minecraft (Scratch #10128407) session driver.
//
// The same scripted input sequence must run in RustWarp and in TurboWarp before their stage frames
// and VM values can be compared. A frame-by-frame comparison needs the two runs to be at the *same
// point in the project's own timeline*, which a wall-clock test can never guarantee: the world
// generator is driven by `wait` blocks and `sensing_timer`, so a faster build is already several
// world chunks ahead when the other one captures.
//
// So this driver takes the project out of real time:
//
//   * `vm.runtime.frameLoop.stop()` freezes the runtime's own stepping interval (the runtime keeps
//     its threads; `runtime.stop()` would kill them, so it is not used);
//   * `Date.now` is replaced with a virtual clock that only advances one `1000/30` ms tick per
//     `runtime._step()`, so `wait` blocks, project timers, "days since 2000" and TurboWarp's
//     `WARP_TIME` budget all see the same clock in both runs;
//   * `Math.random` is replaced with a seeded mulberry32 PRNG that is reset right before the green
//     flag, so `pick random` (the world generator uses 8 of them) draws the same numbers;
//   * steps are executed by calling `runtime._step()` directly, exactly like the frame loop does,
//     so one step is one Scratch tick in both builds.
//
// `renderer.draw()` is stubbed while stepping (drawing is pure, and skipping it keeps a 2 000-step
// world generation quick); every capture re-enables the real `draw()` and asks scratch-render for a
// snapshot, so the captured frame is a full repaint of the current state.
//
// The result is a list of labelled checkpoints (`title`, `world-options`, `walk-right`, ...), each
// with the stage pixels and a VM state summary. `compareCheckpointState` diffs two runs and
// `window.__pmDet.diff` diffs their frames, so callers only have to decide on tolerances.
//
// The project's terrain *is* random (`pick random` in its `Generator` sprite), which is why the
// native harness cannot take part in seeded world comparisons: it is not owned by this directory.
// The native parity job compares only the deterministic frames before world generation.

export const FPS = 30;
export const STEP_MS = 1000 / FPS;
export const STAGE_WIDTH = 480;
export const STAGE_HEIGHT = 360;
export const STAGE_PIXELS = STAGE_WIDTH * STAGE_HEIGHT;
// Fixed instant (2023-11-14T22:13:20Z) so "days since 2000" and the project timer start from the
// same base in every run.
export const CLOCK_BASE = 1_700_000_000_000;
export const RNG_SEED = 10_128_407;

// One checkpoint per scripted action, in execution order. `static` frames are the screens the
// project draws without a running game clock (title, menus); `dynamic` frames are gameplay, where a
// few pixels of water/mob animation can legitimately differ but the scene must still match.
export const CHECKPOINTS = [
    {label: 'title', kind: 'static'},
    {label: 'title-hover', kind: 'static'},
    {label: 'world-options', kind: 'static'},
    {label: 'world-start', kind: 'static'},
    {label: 'world', kind: 'dynamic'},
    {label: 'walk-right', kind: 'dynamic'},
    {label: 'walk-left', kind: 'dynamic'},
    {label: 'jump-space', kind: 'dynamic'},
    {label: 'jump-w', kind: 'dynamic'},
    {label: 'mouse-move', kind: 'dynamic'},
    {label: 'dig', kind: 'dynamic'},
    {label: 'hotbar-2', kind: 'dynamic'},
    {label: 'inventory', kind: 'dynamic'},
    {label: 'final', kind: 'dynamic'},
];

// Frame tolerances. Both builds run the same scratch-render package against the same SwiftShader
// driver, so a matching scene is close to identical; the slack is for antialiasing and for a
// handful of animated pixels, not for a different scene.
export const FRAME_TOLERANCE = {
    static: {changedFraction: 0.02, meanAbsDelta: 6, gridFraction: 0.06},
    dynamic: {changedFraction: 0.08, meanAbsDelta: 12, gridFraction: 0.20},
};

export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Installed with `page.addInitScript` **before** any page script runs, so the seeded PRNG is in
 * place for the project loader and the virtual clock exists before the VM starts.
 *
 * Everything lives in `window.__pmDet`; the function must stay self-contained because Playwright
 * serializes its source into the page.
 */
export function installDeterministicEnvironment(config) {
    const stepMs = config.stepMs;
    const clockBase = config.clockBase;
    const seed = config.seed >>> 0;

    const det = {
        stepMs,
        clockBase,
        seed,
        rng: seed,
        steps: 0,
        clockEnabled: false,
        realDraw: null,
        lastStats: null,
    };

    const realNow = Date.now.bind(Date);
    det.realNow = realNow;

    // mulberry32: 32-bit state, identical output in every engine, easy to reset.
    const nextRandom = () => {
        det.rng = (det.rng + 0x6D2B79F5) >>> 0;
        let t = det.rng;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    det.resetRandom = (value = seed) => {
        det.rng = value >>> 0;
        return det.rng;
    };
    Math.random = nextRandom;
    det.mathRandomInstalled = Math.random === nextRandom;

    // `Date` stays real; only `Date.now` moves with the virtual clock (scratch-vm's Timer picks
    // its `now()` source up through `Timer.nowObj`, which is the `Date` object).
    Date.now = () => (det.clockEnabled ? clockBase + det.steps * stepMs : realNow());
    det.dateNowInstalled = true;

    det.enableClock = () => {
        det.steps = 0;
        det.clockEnabled = true;
        return clockBase;
    };
    det.disableClock = () => {
        det.clockEnabled = false;
        return realNow();
    };

    const runtime = () => {
        const vm = window.vm;
        if (!vm) throw new Error('window.vm is not available');
        if (!vm.runtime) throw new Error('window.vm.runtime is not available');
        return vm.runtime;
    };
    det.runtime = runtime;

    /** Costumes/assets/skins actually attached to every target. */
    det.assetState = () => {
        const rt = runtime();
        const renderer = rt.renderer;
        let costumes = 0;
        let withBytes = 0;
        let withSkin = 0;
        for (const target of rt.targets) {
            const list = target.getCostumes ? target.getCostumes() : [];
            for (const costume of list) {
                costumes++;
                const data = costume && costume.asset && costume.asset.data;
                if (data && (data.byteLength || data.length)) withBytes++;
                if (costume && costume.skinId !== undefined && renderer && renderer._allSkins &&
                    renderer._allSkins[costume.skinId]) {
                    withSkin++;
                }
            }
        }
        return {
            targets: rt.targets.length,
            costumes,
            withBytes,
            withSkin,
            skins: (renderer && renderer._allSkins && renderer._allSkins.length) || 0,
        };
    };

    /** Stops the runtime's stepping interval, keeping every thread alive. */
    det.freeze = () => {
        const rt = runtime();
        const loop = rt.frameLoop;
        if (!loop) return {frozen: false, reason: 'runtime.frameLoop is missing'};
        if (loop.running) loop.stop();
        rt.currentStepTime = stepMs;
        if (rt.renderer && typeof rt.renderer.draw === 'function') {
            det.realDraw = rt.renderer.draw.bind(rt.renderer);
        }
        // Nothing may resume stepping while we drive the clock: a late `vm.start()` (host boot-up,
        // an fps/fullscreen change) would interleave real-time ticks with the scripted ones.
        det.blockedStarts = 0;
        if (typeof loop.start === 'function') {
            det.frameLoopStart = loop.start.bind(loop);
            loop.start = () => {
                det.blockedStarts += 1;
            };
        }
        if (window.vm && typeof window.vm.start === 'function') {
            det.vmStart = window.vm.start.bind(window.vm);
            window.vm.start = () => {
                det.blockedStarts += 1;
            };
        }
        return {frozen: !loop.running, fps: loop.framerate, stepMs: rt.currentStepTime};
    };

    det.setDraws = enabled => {
        const rt = runtime();
        const renderer = rt.renderer;
        if (!renderer) return false;
        if (enabled) {
            if (det.realDraw) renderer.draw = det.realDraw;
        } else {
            // Drawing is a pure render of the current draw list, so skipping it while stepping
            // cannot change project state; every capture repaints from scratch.
            renderer.draw = function skippedDraw() {
                return false;
            };
        }
        return true;
    };

    det.stepFrames = count => {
        const rt = runtime();
        for (let index = 0; index < count; index++) {
            det.steps += 1;
            rt._step();
        }
        return det.steps;
    };

    det.decode = async dataUrl => {
        const response = await fetch(dataUrl);
        const blob = await response.blob();
        const bitmap = await createImageBitmap(blob);
        const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
        const context = canvas.getContext('2d', {willReadFrequently: true});
        context.drawImage(bitmap, 0, 0);
        return context.getImageData(0, 0, bitmap.width, bitmap.height);
    };

    det.statsOf = image => {
        const {data, width, height} = image;
        const colors = new Set();
        let sum = 0;
        let sumSq = 0;
        let opaque = 0;
        let nonWhite = 0;
        for (let index = 0; index < data.length; index += 4) {
            const r = data[index];
            const g = data[index + 1];
            const b = data[index + 2];
            const a = data[index + 3];
            if (colors.size < 4096) colors.add((r << 16) | (g << 8) | b);
            const luminance = (r + g + b) / 3;
            sum += luminance;
            sumSq += luminance * luminance;
            if (a === 255) opaque++;
            if (r !== 255 || g !== 255 || b !== 255) nonWhite++;
        }
        const pixels = width * height;
        const mean = sum / pixels;
        const variance = Math.max(0, sumSq / pixels - mean * mean);
        return {
            width,
            height,
            colors: colors.size,
            mean: Number(mean.toFixed(3)),
            sd: Number(Math.sqrt(variance).toFixed(3)),
            opaque,
            nonWhite,
            pixels,
        };
    };

    /** Repaints the stage and returns one snapshot plus its statistics. */
    det.capture = async label => {
        const rt = runtime();
        const renderer = rt.renderer;
        if (!renderer) throw new Error('runtime.renderer is missing');
        det.setDraws(true);
        const dataUrl = await new Promise((resolve, reject) => {
            const timer = setTimeout(
                () => reject(new Error('renderer.requestSnapshot did not produce a frame')),
                30_000,
            );
            renderer.requestSnapshot(snapshot => {
                clearTimeout(timer);
                resolve(snapshot);
            });
            const draw = det.realDraw || renderer.draw;
            draw.call(renderer);
        });
        det.setDraws(false);
        const image = await det.decode(dataUrl);
        const stats = det.statsOf(image);
        det.lastStats = stats;
        return {label, dataUrl, ...stats};
    };

    /**
     * Pixel and 32x24 grid diff of two snapshot data URLs, plus an optional heatmap PNG
     * (`base × 0.25`, differing pixels in red) for the workflow artifacts.
     */
    det.diff = async (aUrl, bUrl, options = {}) => {
        const a = await det.decode(aUrl);
        const b = await det.decode(bUrl);
        if (a.width !== b.width || a.height !== b.height) {
            return {comparable: false, reason: `${a.width}x${a.height} vs ${b.width}x${b.height}`};
        }
        const threshold = options.threshold ?? 16;
        const columns = 32;
        const rows = 24;
        const gridTotal = new Float64Array(columns * rows);
        const gridCount = new Float64Array(columns * rows);
        let changed = 0;
        let total = 0;
        let deltaSum = 0;
        let maxDelta = 0;
        let minX = Infinity;
        let minY = Infinity;
        let maxX = -1;
        let maxY = -1;
        for (let y = 0; y < a.height; y++) {
            const cellRow = Math.min(rows - 1, Math.floor((y * rows) / a.height));
            for (let x = 0; x < a.width; x++) {
                const index = (y * a.width + x) * 4;
                const dr = Math.abs(a.data[index] - b.data[index]);
                const dg = Math.abs(a.data[index + 1] - b.data[index + 1]);
                const db = Math.abs(a.data[index + 2] - b.data[index + 2]);
                const da = Math.abs(a.data[index + 3] - b.data[index + 3]);
                const delta = Math.max(dr, dg, db, da);
                total++;
                deltaSum += dr + dg + db;
                if (delta > maxDelta) maxDelta = delta;
                if (delta > threshold) {
                    changed++;
                    if (x < minX) minX = x;
                    if (y < minY) minY = y;
                    if (x > maxX) maxX = x;
                    if (y > maxY) maxY = y;
                }
                const cellRowIndex = cellRow * columns + Math.min(columns - 1, Math.floor((x * columns) / a.width));
                gridTotal[cellRowIndex] += delta;
                gridCount[cellRowIndex] += 1;
            }
        }
        let gridChanged = 0;
        for (let index = 0; index < gridTotal.length; index++) {
            if (gridTotal[index] / Math.max(1, gridCount[index]) > 6) gridChanged++;
        }

        let heatmap = null;
        if (options.heatmap !== false) {
            const canvas = new OffscreenCanvas(a.width, a.height);
            const context = canvas.getContext('2d', {willReadFrequently: true});
            const image = context.createImageData(a.width, a.height);
            for (let index = 0; index < a.data.length; index += 4) {
                const dr = Math.abs(a.data[index] - b.data[index]);
                const dg = Math.abs(a.data[index + 1] - b.data[index + 1]);
                const db = Math.abs(a.data[index + 2] - b.data[index + 2]);
                const da = Math.abs(a.data[index + 3] - b.data[index + 3]);
                if (Math.max(dr, dg, db, da) > threshold) {
                    image.data[index] = 255;
                    image.data[index + 1] = 0;
                    image.data[index + 2] = 0;
                    image.data[index + 3] = 255;
                } else {
                    image.data[index] = Math.round(a.data[index] * 0.25);
                    image.data[index + 1] = Math.round(a.data[index + 1] * 0.25);
                    image.data[index + 2] = Math.round(a.data[index + 2] * 0.25);
                    image.data[index + 3] = a.data[index + 3];
                }
            }
            context.putImageData(image, 0, 0);
            const blob = await canvas.convertToBlob({type: 'image/png'});
            const buffer = new Uint8Array(await blob.arrayBuffer());
            let binary = '';
            const chunk = 0x8000;
            for (let offset = 0; offset < buffer.length; offset += chunk) {
                binary += String.fromCharCode.apply(null, buffer.subarray(offset, offset + chunk));
            }
            heatmap = `data:image/png;base64,${btoa(binary)}`;
        }

        return {
            comparable: true,
            width: a.width,
            height: a.height,
            total,
            changed,
            fraction: changed / total,
            meanAbsDelta: deltaSum / (total * 3),
            maxDelta,
            bbox: maxX >= 0 ? {x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1} : null,
            gridChanged,
            gridTotal: columns * rows,
            gridFraction: gridChanged / (columns * rows),
            heatmap,
        };
    };

    /**
     * Paper Minecraft's own state: stage globals, the 25 600-entry `_Level` tile grid, the sprites
     * the scripted sequence touches, and clone/thread counts.
     */
    det.readState = () => {
        const rt = runtime();
        const stage = (rt.getTargetForStage ? rt.getTargetForStage() : null) ||
            rt.targets.find(target => target.isStage);
        const findVariable = (target, name) => {
            const pools = [target && target.variables, target && target.lists];
            for (const pool of pools) {
                if (!pool) continue;
                for (const id of Object.keys(pool)) {
                    const variable = pool[id];
                    if (variable && variable.name === name) return variable;
                }
            }
            return null;
        };
        const readVariable = name => {
            const variable = findVariable(stage, name);
            return variable ? variable.value : null;
        };
        const readList = name => {
            const variable = findVariable(stage, name);
            return variable && Array.isArray(variable.value) ? variable.value : [];
        };

        const level = readList('_Level');
        let levelSum = 0;
        let levelNonZero = 0;
        for (let index = 0; index < level.length; index++) {
            const value = Number(level[index]);
            if (Number.isFinite(value)) {
                levelSum += value;
                if (value !== 0) levelNonZero++;
            }
        }

        const sprite = name => {
            const target = rt.targets.find(item => item.getName && item.getName() === name && item.isOriginal !== false) ||
                rt.targets.find(item => item.getName && item.getName() === name);
            if (!target) return null;
            const costumes = (target.getCostumes && target.getCostumes()) || [];
            const watched = ['lx', 'ly', '_sx', '_sy', '_KnockBack', 'IsFlyMode', 'KeyDelay', 'jumpHeld'];
            const vars = {};
            for (const id of Object.keys(target.variables || {})) {
                const variable = target.variables[id];
                if (!variable || !watched.includes(variable.name)) continue;
                vars[variable.name] = typeof variable.value === 'number'
                    ? variable.value
                    : String(variable.value);
            }
            return {
                name: target.getName(),
                costume: (costumes[target.currentCostume] || {}).name || '',
                visible: Boolean(target.visible),
                x: Number(target.x),
                y: Number(target.y),
                size: Number(target.size),
                vars,
            };
        };

        const clones = rt.targets.filter(target => target.isOriginal === false);
        const costumeCounts = {};
        for (const clone of clones) {
            const costumes = (clone.getCostumes && clone.getCostumes()) || [];
            const key = (costumes[clone.currentCostume] || {}).name || '';
            costumeCounts[key] = (costumeCounts[key] || 0) + 1;
        }

        return {
            targets: rt.targets.length,
            threads: rt.threads.length,
            clones: clones.length,
            costumeCounts: Object.fromEntries(Object.entries(costumeCounts).sort().slice(0, 12)),
            stage: {
                mode: String(readVariable('_Mode') ?? ''),
                background: String(readVariable('_BACKGROUND') ?? ''),
                creative: String(readVariable('_Creative?') ?? ''),
                held: String(readVariable('_HeldInvID') ?? ''),
                chunkSeed: String(readVariable('_CHUNK_SEED') ?? ''),
                under: String(readVariable('_UnderCursor') ?? ''),
                x: Number(readVariable('_x')),
                y: Number(readVariable('_y')),
                ticks: Number(readVariable('_ticks')),
                time: Number(readVariable('_Time')),
                randIdx: Number(readVariable('_RandIdx')),
                cursor: Number(readVariable('_Cursor')),
                levelLength: level.length,
                levelHead: level.slice(0, 32).map(value => String(value).trim()).join(','),
                levelSum: Math.round(levelSum * 1000) / 1000,
                levelNonZero,
                refLength: readList('_RefData').length,
            },
            sprites: {
                Steve: sprite('Steve'),
                Menu1: sprite('Menu1'),
                StageSprite: sprite('Stage Sprite'),
                Cursor: sprite('Cursor'),
            },
        };
    };

    det.checkpoint = async label => {
        const frame = await det.capture(label);
        return Object.assign({}, frame, {state: det.readState()});
    };

    det.key = (key, keyCode, down) => {
        window.vm.postIOData('keyboard', {key, keyCode, isDown: Boolean(down)});
        return true;
    };

    /** Stage pixel coordinates (0..480, 0..360, top-left origin) for the VM's mouse device. */
    det.pointer = (x, y, isDown) => {
        const data = {x, y, canvasWidth: 480, canvasHeight: 360};
        if (typeof isDown !== 'undefined') data.isDown = Boolean(isDown);
        window.vm.postIOData('mouse', data);
        return true;
    };

    det.findByCostume = name => {
        const rt = runtime();
        for (const target of rt.targets) {
            if (!target.visible) continue;
            const costumes = (target.getCostumes && target.getCostumes()) || [];
            const costume = costumes[target.currentCostume];
            if (costume && costume.name === name) {
                return {
                    name: target.getName(),
                    x: Number(target.x),
                    y: Number(target.y),
                    size: Number(target.size),
                    clone: target.isOriginal === false,
                };
            }
        }
        return null;
    };

    window.__pmDet = det;
}

/**
 * Waits until the VM has deserialized the project and every costume/sound asset is present and
 * skinned. Comparing a run that started before the assets arrived would compare loaders, not the
 * project.
 */
export async function waitForProject(page, {timeout = 420_000, label = 'project'} = {}) {
    await page.waitForFunction(
        () => (window.vm && window.vm.runtime && window.vm.runtime.targets.length > 1) || false,
        undefined,
        {timeout},
    );
    const deadline = Date.now() + timeout;
    let state = null;
    while (Date.now() < deadline) {
        state = await page.evaluate(() => (window.__pmDet ? window.__pmDet.assetState() : null));
        if (state && state.targets > 1 && state.costumes > 700 &&
            state.withBytes === state.costumes && state.withSkin === state.costumes) {
            return state;
        }
        await sleep(500);
    }
    throw new Error(`${label}: assets/skins never finished loading: ${JSON.stringify(state)}`);
}

/**
 * Freezes the runtime, seeds the PRNG, switches to the virtual clock, fires the green flag and runs
 * the scripted sequence. Returns `{assets, frozen, checkpoints}` where `checkpoints` maps label to
 * `{label, dataUrl, width, height, colors, mean, sd, ..., state}`.
 *
 * `steps` collects the step count at each checkpoint so a mismatch can be reproduced.
 */
export async function runScriptedRun(page, options = {}) {
    const {timeout = 420_000, label = 'run', stopAfter = 'final'} = options;
    const assets = await waitForProject(page, {timeout, label});

    const prepared = await page.evaluate(() => {
        const det = window.__pmDet;
        if (!det) throw new Error('deterministic environment was not installed');
        det.resetRandom();
        const frozen = det.freeze();
        det.enableClock();
        window.vm.greenFlag();
        return {frozen, random: det.mathRandomInstalled, date: det.dateNowInstalled};
    });
    if (!prepared.frozen || prepared.frozen.frozen !== true) {
        throw new Error(`${label}: the runtime could not be frozen: ${JSON.stringify(prepared.frozen)}`);
    }
    if (!prepared.random || !prepared.date) {
        throw new Error(`${label}: the seeded PRNG / virtual clock was not installed: ${JSON.stringify(prepared)}`);
    }

    const state = {
        label,
        assets,
        prepared,
        checkpoints: {},
        steps: {},
        generation: null,
        errors: [],
    };
    const add = (checkpoint, steps) => {
        state.checkpoints[checkpoint.label] = checkpoint;
        state.steps[checkpoint.label] = steps;
    };
    const wanted = new Set(CHECKPOINTS.map(checkpoint => checkpoint.label));
    const stopIndex = CHECKPOINTS.findIndex(checkpoint => checkpoint.label === stopAfter);
    const keep = index => index <= (stopIndex === -1 ? CHECKPOINTS.length - 1 : stopIndex);
    const indexOf = checkpointLabel => CHECKPOINTS.findIndex(checkpoint => checkpoint.label === checkpointLabel);
    const include = checkpointLabel => wanted.has(checkpointLabel) && keep(indexOf(checkpointLabel));

    // ---- title screen, menus ---------------------------------------------------------------
    if (include('title')) {
        for (const checkpoint of await page.evaluate(async () => {
            const det = window.__pmDet;
            const out = [];
            det.stepFrames(60);
            out.push({label: 'title', steps: det.steps, frame: await det.checkpoint('title')});

            const button = det.findByCostume('Spl1b-New Game');
            if (!button) {
                out.push({label: 'missing-new-game', steps: det.steps, frame: null});
                return out;
            }
            const x = 240 + button.x;
            const y = 180 - button.y;
            // Hover, then the real click: `Stage Sprite`'s hover script scales the button while the
            // mouse is inside it, so this frame proves hit-testing and redraw work.
            det.pointer(x, y);
            det.stepFrames(5);
            out.push({label: 'title-hover', steps: det.steps, frame: await det.checkpoint('title-hover')});

            det.pointer(x, y, true);
            det.stepFrames(3);
            det.pointer(x, y, false);
            det.stepFrames(8);
            out.push({label: 'world-options', steps: det.steps, frame: await det.checkpoint('world-options')});

            const done = det.findByCostume('Done');
            const doneX = done ? 240 + done.x : 240;
            const doneY = done ? 180 - done.y : 180 + 135;
            det.pointer(doneX, doneY, true);
            det.stepFrames(4);
            det.pointer(doneX, doneY, false);
            det.stepFrames(10);
            out.push({label: 'world-start', steps: det.steps, frame: await det.checkpoint('world-start')});
            return out;
        })) {
            if (checkpoint.label === 'missing-new-game') {
                state.errors.push('the "New Game" button clone never appeared on the title screen');
                continue;
            }
            add(checkpoint.frame, checkpoint.steps);
        }
    }

    // ---- world generation ------------------------------------------------------------------
    if (include('world')) {
        for (const checkpoint of await page.evaluate(async () => {
            const det = window.__pmDet;
            const progress = [];
            let batches = 0;
            let done = false;
            for (; batches < 40; batches++) {
                det.stepFrames(30);
                const current = det.readState();
                progress.push({
                    frames: (batches + 1) * 30,
                    level: current.stage.levelLength,
                    mode: current.stage.mode,
                    background: current.stage.background,
                    threads: current.threads,
                    sprite: current.sprites.StageSprite,
                });
                if (current.stage.levelLength > 0 &&
                    current.sprites.StageSprite &&
                    current.sprites.StageSprite.visible === false &&
                    current.sprites.StageSprite.costume === 'backdrop1' &&
                    current.threads > 0) {
                    done = true;
                    // The native harness waits for at least four batches so the first frames show
                    // generation in progress; mirror that here.
                    if (batches >= 3) break;
                }
            }
            det.stepFrames(30);
            const frame = await det.checkpoint('world');
            return [{label: 'world', steps: det.steps, frame, progress, batches, done}];
        })) {
            add(checkpoint.frame, checkpoint.steps);
            state.generation = {
                batches: checkpoint.batches,
                done: checkpoint.done,
                progress: checkpoint.progress,
            };
        }
    }

    // ---- keyboard: walk and jump, mouse move ------------------------------------------------
    if (include('walk-right')) {
        for (const checkpoint of await page.evaluate(async () => {
            const det = window.__pmDet;
            const out = [];
            const tap = async (key, keyCode, label, hold) => {
                det.key(key, keyCode, true);
                det.stepFrames(hold);
                det.key(key, keyCode, false);
                det.stepFrames(2);
                out.push({label, steps: det.steps, frame: await det.checkpoint(label)});
            };
            await tap('d', 68, 'walk-right', 12);
            await tap('a', 65, 'walk-left', 12);
            await tap(' ', 32, 'jump-space', 8);
            await tap('w', 87, 'jump-w', 8);
            // The native harness moves the pointer 60 px right of the stage centre without a button.
            det.pointer(300, 180);
            det.stepFrames(8);
            out.push({label: 'mouse-move', steps: det.steps, frame: await det.checkpoint('mouse-move')});
            return out;
        })) {
            add(checkpoint.frame, checkpoint.steps);
        }
    }

    // ---- mouse: dig/place, hotbar, inventory ------------------------------------------------
    if (include('dig')) {
        for (const checkpoint of await page.evaluate(async () => {
            const det = window.__pmDet;
            const out = [];
            det.pointer(300, 180, true);
            det.stepFrames(4);
            det.pointer(300, 180, false);
            det.stepFrames(8);
            out.push({label: 'dig', steps: det.steps, frame: await det.checkpoint('dig')});

            det.key('2', 50, true);
            det.stepFrames(2);
            det.key('2', 50, false);
            det.stepFrames(8);
            out.push({label: 'hotbar-2', steps: det.steps, frame: await det.checkpoint('hotbar-2')});

            // `e` toggles the inventory; `_Mode` becomes "i" while it is open.
            det.key('e', 69, true);
            det.stepFrames(2);
            det.key('e', 69, false);
            det.stepFrames(8);
            out.push({label: 'inventory', steps: det.steps, frame: await det.checkpoint('inventory')});

            det.key('e', 69, true);
            det.stepFrames(2);
            det.key('e', 69, false);
            det.stepFrames(10);
            out.push({label: 'final', steps: det.steps, frame: await det.checkpoint('final')});
            return out;
        })) {
            add(checkpoint.frame, checkpoint.steps);
        }
    }

    return state;
}

const STAGE_EXACT_TEXT = [
    'mode', 'background', 'creative', 'held', 'chunkSeed', 'under',
    'levelLength', 'levelHead', 'levelNonZero', 'refLength',
];
const STAGE_NUMERIC = {
    ticks: 2,
    time: 2,
    x: 0.5,
    y: 0.5,
    randIdx: 4,
    cursor: 0,
    levelSum: 0.001,
};
const SPRITE_EXACT = ['name', 'costume', 'visible'];
const SPRITE_NUMERIC = {x: 0.5, y: 0.5, size: 0.5};
const SPRITE_VARS = {
    lx: 0.5,
    ly: 0.5,
    _sx: 0.01,
    _sy: 0.01,
    _KnockBack: 0.01,
    IsFlyMode: 0.01,
    KeyDelay: 0.01,
    jumpHeld: 0.01,
};

const short = value => {
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    return text === undefined ? 'undefined' : (text.length > 60 ? `${text.slice(0, 57)}...` : text);
};

/**
 * Compares the VM state of two runs at one checkpoint. Text (mode, costume, tile-list length and
 * head) must be identical; positions and clocks are allowed to differ by less than a tile / a
 * couple of ticks, because the two builds are different scratch-vm revisions.
 */
export function compareCheckpointState(a, b) {
    const mismatches = [];
    let compared = 0;
    const check = (name, ok, detail) => {
        compared += 1;
        if (!ok && mismatches.length < 8) mismatches.push(`${name}: ${detail}`);
    };
    const numeric = (name, left, right, tolerance) => {
        if (!Number.isFinite(left) || !Number.isFinite(right)) {
            check(name, left === right, `${short(left)} != ${short(right)}`);
            return;
        }
        check(name, Math.abs(left - right) <= tolerance, `${short(left)} != ${short(right)} (tol ${tolerance})`);
    };

    if (!a || !b) {
        return {compared: 0, ok: false, mismatches: ['a checkpoint is missing on one side']};
    }

    check('stage size',
        a.width === b.width && a.height === b.height,
        `${a.width}x${a.height} vs ${b.width}x${b.height}`);
    numeric('targets', a.state.targets, b.state.targets, 0);
    numeric('threads', a.state.threads, b.state.threads, 8);
    numeric('clones', a.state.clones, b.state.clones, 4);

    for (const field of STAGE_EXACT_TEXT) {
        const left = a.state.stage[field];
        const right = b.state.stage[field];
        check(`stage.${field}`, left === right, `${short(left)} vs ${short(right)}`);
    }
    for (const [field, tolerance] of Object.entries(STAGE_NUMERIC)) {
        numeric(`stage.${field}`, a.state.stage[field], b.state.stage[field], tolerance);
    }

    for (const name of Object.keys(a.state.sprites)) {
        const left = a.state.sprites[name];
        const right = b.state.sprites[name];
        if (!left || !right) {
            check(`sprite.${name}`, left === right, `${short(left)} vs ${short(right)}`);
            continue;
        }
        for (const field of SPRITE_EXACT) {
            check(`sprite.${name}.${field}`, left[field] === right[field], `${short(left[field])} vs ${short(right[field])}`);
        }
        for (const [field, tolerance] of Object.entries(SPRITE_NUMERIC)) {
            numeric(`sprite.${name}.${field}`, left[field], right[field], tolerance);
        }
        for (const field of Object.keys(SPRITE_VARS)) {
            const leftValue = left.vars[field];
            const rightValue = right.vars[field];
            if (typeof leftValue === 'number' || typeof rightValue === 'number') {
                numeric(`sprite.${name}.vars.${field}`, Number(leftValue), Number(rightValue), SPRITE_VARS[field]);
            } else {
                check(`sprite.${name}.vars.${field}`, leftValue === rightValue, `${short(leftValue)} vs ${short(rightValue)}`);
            }
        }
    }

    return {compared, ok: mismatches.length === 0, mismatches};
}

/** Frame comparison verdict for one checkpoint kind (`static` / `dynamic`). */
export function compareCheckpointFrame(diff, kind) {
    const tolerance = FRAME_TOLERANCE[kind] ?? FRAME_TOLERANCE.dynamic;
    if (!diff || !diff.comparable) {
        return {ok: false, detail: diff?.reason ?? 'frames are not comparable'};
    }
    const ok = diff.fraction <= tolerance.changedFraction &&
        diff.meanAbsDelta <= tolerance.meanAbsDelta &&
        diff.gridFraction <= tolerance.gridFraction;
    return {
        ok,
        tolerance,
        diff,
        detail: `${(diff.fraction * 100).toFixed(2)}% pixels differ (tol ` +
            `${(tolerance.changedFraction * 100).toFixed(1)}%), mean |Δ| ${diff.meanAbsDelta.toFixed(2)} ` +
            `(tol ${tolerance.meanAbsDelta}), grid ${(diff.gridFraction * 100).toFixed(1)}% ` +
            `(tol ${(tolerance.gridFraction * 100).toFixed(0)}%)`,
    };
}

/** Strips snapshots from a run so it can be written to disk as JSON. */
export function serializeRun(run) {
    return {
        label: run.label,
        assets: run.assets,
        prepared: run.prepared,
        steps: run.steps,
        generation: run.generation,
        errors: run.errors,
        checkpoints: Object.fromEntries(Object.entries(run.checkpoints).map(([label, checkpoint]) => [
            label,
            {
                label: checkpoint.label,
                width: checkpoint.width,
                height: checkpoint.height,
                colors: checkpoint.colors,
                mean: checkpoint.mean,
                sd: checkpoint.sd,
                nonWhite: checkpoint.nonWhite,
                pixels: checkpoint.pixels,
                state: checkpoint.state,
            },
        ])),
    };
}
