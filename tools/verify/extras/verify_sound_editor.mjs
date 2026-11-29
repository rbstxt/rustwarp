#!/usr/bin/env node
// Sound editor behaviour harness for RustWarp.
//
// Applies the same user operations to the Reference TurboWarp build and to RustWarp,
// then compares:
//   - the resulting PCM in the VM (sample count, rate, per-chunk RMS, quantised checksum),
//   - the visible waveform, selection and playhead (region pixel diff + colour scans),
//   - the play/stop, undo/redo, paste and delete button states.
//
// Upstream source of truth:
//   reference/scratch-gui/src/containers/sound-editor.jsx          (undo stack, keyboard, effects)
//   reference/scratch-gui/src/containers/audio-selector.jsx        (drag, MIN_LENGTH / MIN_DURATION)
//   reference/scratch-gui/src/components/sound-editor/sound-editor.jsx (button order, labels)
//   reference/scratch-gui/src/components/audio-trimmer/*           (selection + handle colours)
//   reference/scratch-gui/src/lib/audio/audio-buffer-player.js     (playhead = wall time / duration + trimStart)
//   reference/scratch-gui/src/lib/audio/audio-effects.js           (pitchRatio 2^(4/12), 1.25/0.75 gain)
//
// The default Scratch project has no sounds, so the harness adds a deterministic "Meow"
// WAV (the same samples in both builds) before opening the Sounds tab. Everything after
// that is performed through the UI.
//
// Strictly read-only against the build directory.
//
// Usage:
//   node verify_sound_editor.mjs [--build <web/dist>] [--ref <scratch-gui build>]
//                                [--out <report.json>] [--no-ref] [--no-shots] [--shots]

import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

import { withStaticSite } from '../../pixeldiff/static-site.mjs';
import {
    DEFAULT_BUILD_DIR,
    DEFAULT_OUT_DIR,
    DEFAULT_REF_BUILD_DIR,
    PNG,
    capturePngSafe,
    chromium,
    diffRegion,
    getChromiumLaunchOptions,
    getPixel,
    waitForFrames,
} from '../helpers.mjs';

const VIEWPORT = { width: 1280, height: 720 };
const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';
const DEFAULT_OUT = join(DEFAULT_OUT_DIR, 'sound-editor/report.json');
const SOUND_NAME = 'Meow';
const RENAMED_SOUND = 'MeowVerified';

// The canonical 1280x720 window shows the sound editor detail pane at x=155..781,
// y=91..686 (asset-panel split from web/default-project). Coordinates below are
// relative to the detected waveform panel, so a one-pixel pane shift is harmless.
const SOUNDS_TAB = { x: 253, y: 72 };

// From the 1280x720 Reference TurboWarp capture tools/pixeldiff/reference/sounds/reference.png:
//   waveform panel       x=169..763   y=192..352
//   name input centre    (276, 131.5)  -> +107,-60.5 from the panel
//   undo / redo centres  (378,131.5) (410,131.5) -> +209,+241
//   copy/paste/new/delete (491,131.5) (556,131.5) (619,131.5) (700,131.5) -> +322,+387,+450,+531
//   play button centre   (191.5,429.5) -> +22.5,+77.5 from the panel bottom
//   effect row 1 centres (263,401.5) .. (683,401.5), spacing per label -> +94..+514, +49.5
//   effect row 2 centres (262.5,443.5) (322.5,443.5) -> +93.5,+151.5, +91.5
const TOOLBAR_DY = -60;
const TOOL = {
    name: 107,
    undo: 209,
    redo: 241,
    copy: 322,
    paste: 387,
    copyToNew: 450,
    delete: 531,
};
const EFFECTS = {
    faster: { dx: 94, row: 0 },
    slower: { dx: 153, row: 0 },
    louder: { dx: 214, row: 0 },
    softer: { dx: 274, row: 0 },
    mute: { dx: 334, row: 0 },
    fadeIn: { dx: 393, row: 0 },
    fadeOut: { dx: 453, row: 0 },
    reverse: { dx: 514, row: 0 },
    robot: { dx: 93, row: 1 },
    echo: { dx: 153, row: 1 },
};
const EFFECT_ROW_DY = [49, 91];

// scratch-gui components/audio-trimmer/audio-trimmer.css + lib/themes/gui/light.js:28:
// $looks-secondary = hsla(260, 60%, 60%, 1) = #855CD6 (133, 92, 214).
// The 50%-alpha selection background over the waveform is ~ (177,118,218); the
// detection below uses the purple bias `b - r` so antialiased 1px lines still show.

const DEFAULT_ENABLED_ADDONS = [
    'bitmap-copy', 'block-cherry-picking', 'block-switching', 'block-duplicate', 'color-picker',
    'drag-drop', 'editor-searchable-dropdowns', 'editor-comment-previews', 'editor-devtools',
    'find-bar', 'folders', 'jump-to-def', 'middle-click-popup', 'move-to-top-bottom', 'pause',
    'mute-project', 'paint-skew', 'onion-skinning', 'pick-colors-from-stage', 'rename-broadcasts',
    'reorder-custom-inputs',
];
const DISABLED_ADDONS = Object.fromEntries(DEFAULT_ENABLED_ADDONS.map(id => [id, { enabled: false }]));

function parseArgs(argv) {
    const opts = {
        build: DEFAULT_BUILD_DIR,
        ref: DEFAULT_REF_BUILD_DIR,
        out: DEFAULT_OUT,
        refEnabled: true,
        shots: true,
    };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--build' && argv[i + 1]) opts.build = resolve(argv[++i]);
        else if (a.startsWith('--build=')) opts.build = resolve(a.slice('--build='.length));
        else if (a === '--ref' && argv[i + 1]) opts.ref = resolve(argv[++i]);
        else if (a.startsWith('--ref=')) opts.ref = resolve(a.slice('--ref='.length));
        else if (a === '--out' && argv[i + 1]) opts.out = resolve(argv[++i]);
        else if (a.startsWith('--out=')) opts.out = resolve(a.slice('--out='.length));
        else if (a === '--no-ref') opts.refEnabled = false;
        else if (a === '--no-shots') opts.shots = false;
        else if (a === '--shots') opts.shots = true;
    }
    return opts;
}

const OPTS = parseArgs(process.argv.slice(2));
const SHOTS_DIR = join(dirname(OPTS.out), 'shots');

function checkResult(id, title, pass, details = {}, reason = null) {
    return { id, title, pass: Boolean(pass), reason: pass ? null : reason, details };
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// Browser setup
// ---------------------------------------------------------------------------

async function openRustWarp(browser, baseUrl) {
    const context = await browser.newContext({
        viewport: VIEWPORT,
        deviceScaleFactor: 1,
        locale: 'en',
        timezoneId: 'UTC',
        colorScheme: 'light',
        reducedMotion: 'reduce',
        serviceWorkers: 'block',
    });
    context.setDefaultTimeout(20000);
    const page = await context.newPage();
    const diag = { pageErrors: [], consoleErrors: [] };
    page.on('pageerror', err => diag.pageErrors.push(String(err?.stack || err?.message || err)));
    page.on('console', msg => {
        if (msg.type() === 'error') diag.consoleErrors.push(msg.text());
    });
    await page.addInitScript(storage => {
        localStorage.setItem('tw:language', 'en');
        localStorage.setItem('tw:addons', JSON.stringify(storage));
    }, DISABLED_ADDONS);
    // `web/index.html` (`/`) is the player-only homepage since PR #102 (`web/routing.js`);
    // the RustWarp editor document is `editor.html`.
    await page.goto(new URL('editor.html', baseUrl).href, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForFunction(() => {
        const c = document.getElementById('rustwarp-canvas');
        return Boolean(
            window.vm?.editingTarget &&
            window.vm.runtime?.targets?.length >= 2 &&
            window.rustwarpHost &&
            c && c.width > 0
        );
    }, null, { timeout: 30000 });
    await waitForFrames(page, 6);
    await sleep(700);
    return { context, page, diag };
}

async function openReference(browser, baseUrl) {
    const context = await browser.newContext({
        viewport: VIEWPORT,
        deviceScaleFactor: 1,
        locale: 'en',
        timezoneId: 'UTC',
        colorScheme: 'light',
        reducedMotion: 'reduce',
        serviceWorkers: 'block',
    });
    context.setDefaultTimeout(20000);
    const page = await context.newPage();
    const diag = { pageErrors: [], consoleErrors: [] };
    page.on('pageerror', err => diag.pageErrors.push(String(err?.stack || err?.message || err)));
    page.on('console', msg => {
        if (msg.type() === 'error') diag.consoleErrors.push(msg.text());
    });
    await page.addInitScript(storage => {
        localStorage.setItem('tw:language', 'en');
        localStorage.setItem('tw:addons', JSON.stringify(storage));
    }, DISABLED_ADDONS);
    await page.goto(new URL('editor.html?lang=en', baseUrl).href, {
        waitUntil: 'domcontentloaded',
        timeout: 30000,
    });
    await page.locator('[class*="stage_stage_"] canvas').waitFor({ timeout: 25000 });
    await page.locator('[class*="loader_background_"]').first().waitFor({ state: 'hidden', timeout: 25000 }).catch(() => {});
    await page.locator('[class*="sprite-selector-item_sprite-name_"]').first().waitFor({ timeout: 20000 });
    await page.evaluate(() => {
        const el = document.querySelector('[class*="gui_page-wrapper_"]');
        if (!el) return;
        const fk = Object.keys(el).find(k => k.startsWith('__reactInternalInstance$'));
        for (let f = el[fk]; f; f = f.return) {
            if (f.memoizedProps?.store?.getState?.().scratchGui) {
                window.__refStore = f.memoizedProps.store;
                window.vm = f.memoizedProps.store.getState().scratchGui.vm;
                return;
            }
        }
    });
    await page.waitForFunction(() => Boolean(window.vm?.editingTarget), null, { timeout: 10000 });
    await waitForFrames(page, 6);
    await sleep(400);
    return { context, page, diag };
}

// ---------------------------------------------------------------------------
// Fixture sound
// ---------------------------------------------------------------------------

// Adds a deterministic 2 second "Meow" WAV. The default project ships no sounds
// (reference/scratch-gui/src/lib/default-project/project-data.js: sounds: []), so
// both builds start from exactly these samples.
async function addFixtureSound(page) {
    await page.evaluate(async name => {
        // The default project ships no sounds (reference default-project/project-data.js),
        // but clear any that a future fixture project might add so index 0 is ours.
        while (window.vm.editingTarget.sprite.sounds.length > 0) {
            window.vm.deleteSound(0);
        }
        window.vm.emitTargetsUpdate();
        const sampleRate = 44100;
        const seconds = 2;
        const n = sampleRate * seconds;
        const samples = new Float32Array(n);
        for (let i = 0; i < n; i++) {
            const t = i / sampleRate;
            const env = Math.min(1, t * 25, (seconds - t) * 25);
            samples[i] = 0.34 * env * (
                Math.sin(2 * Math.PI * 440 * t) +
                0.5 * Math.sin(2 * Math.PI * 880 * t) +
                0.25 * Math.sin(2 * Math.PI * 220 * t) +
                0.125 * Math.sin(2 * Math.PI * 1320 * t)
            );
        }
        const bytes = new Uint8Array(44 + n * 2);
        const view = new DataView(bytes.buffer);
        const writeStr = (off, s) => {
            for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i));
        };
        writeStr(0, 'RIFF');
        view.setUint32(4, 36 + n * 2, true);
        writeStr(8, 'WAVE');
        writeStr(12, 'fmt ');
        view.setUint32(16, 16, true);
        view.setUint16(20, 1, true);
        view.setUint16(22, 1, true);
        view.setUint32(24, sampleRate, true);
        view.setUint32(28, sampleRate * 2, true);
        view.setUint16(32, 2, true);
        view.setUint16(34, 16, true);
        writeStr(36, 'data');
        view.setUint32(40, n * 2, true);
        for (let i = 0; i < n; i++) {
            view.setInt16(44 + i * 2, Math.max(-32768, Math.min(32767, Math.round(samples[i] * 32767))), true);
        }
        const storage = window.vm.runtime.storage;
        const asset = storage.createAsset(
            storage.AssetType.Sound,
            storage.DataFormat.WAV,
            bytes,
            null,
            true
        );
        await window.vm.addSound({
            name,
            format: '',
            dataFormat: 'wav',
            rate: sampleRate,
            sampleCount: n,
            assetId: asset.assetId,
            md5: `${asset.assetId}.wav`,
            asset,
        }, window.vm.editingTarget.id);
        window.vm.emitTargetsUpdate();
    }, SOUND_NAME);
    await page.waitForFunction(
        () => window.vm.editingTarget.sprite.sounds.length === 1,
        null,
        { timeout: 15000 }
    );
}

// Moves the editor to the fixture sound, opens the Sounds tab and waits for the
// waveform panel to be painted.
async function openSoundsTab(page) {
    await page.mouse.click(SOUNDS_TAB.x, SOUNDS_TAB.y);
    await page.mouse.move(900, 300);
    await waitForFrames(page, 6);
    await sleep(500);
}

// ---------------------------------------------------------------------------
// Pixel helpers
// ---------------------------------------------------------------------------

// Detects the waveform panel by its 1px `$ui-black-transparent` border over the
// hsla(300, 53%, 60%, 0.15) fill (sound-editor.css:67-68). In the light theme that
// border blends to rgb(210,197,210); the panel is the only such rectangle in the
// asset-detail pane. The waveform itself covers most middle rows, so the border is a
// much more reliable edge than the tint (which the waveform hides away from the edges).
function locateWaveform(png, searchRect) {
    const isBorder = (r, g, b) => Math.abs(r - 210) <= 6 && Math.abs(g - 197) <= 6 &&
        Math.abs(b - 210) <= 6 && Math.abs(r - b) <= 4;
    const x0 = Math.max(0, Math.floor(searchRect.x));
    const y0 = Math.max(0, Math.floor(searchRect.y));
    const x1 = Math.min(png.width, Math.ceil(searchRect.x + searchRect.w));
    const y1 = Math.min(png.height, Math.ceil(searchRect.y + searchRect.h));
    const rows = [];
    for (let y = y0; y < y1; y++) {
        let count = 0;
        for (let x = x0; x < x1; x++) {
            const [r, g, b] = getPixel(png, x, y);
            if (isBorder(r, g, b)) count++;
        }
        if (count > 50) rows.push({ y, count });
    }
    const cols = [];
    for (let x = x0; x < x1; x++) {
        let count = 0;
        for (let y = y0; y < y1; y++) {
            const [r, g, b] = getPixel(png, x, y);
            if (isBorder(r, g, b)) count++;
        }
        if (count > 50) cols.push({ x, count });
    }
    if (rows.length < 2 || cols.length < 2) return null;
    const top = rows[0].y;
    const bottom = rows[rows.length - 1].y;
    const left = cols[0].x;
    const right = cols[cols.length - 1].x;
    return { x: left, y: top, w: right - left + 1, h: bottom - top + 1 };
}

async function waitForWaveform(page) {
    const clip = { x: 120, y: 120, width: 680, height: 300 };
    for (let attempt = 0; attempt < 40; attempt++) {
        const png = await capturePngSafe(page, { clip });
        const local = locateWaveform(png, { x: 0, y: 0, w: clip.width, h: clip.height });
        if (local && local.w > 400 && local.h > 120 && local.h < 220) {
            // The border is painted even before the VM buffer arrives; wait for the
            // hsl(300, 54%, 72%) waveform fill so Play/selection tests act on samples.
            let fill = 0;
            for (let y = local.y + 2; y < local.y + local.h - 2; y++) {
                for (let x = local.x + 2; x < local.x + local.w - 2; x++) {
                    const [r, g, b] = getPixel(png, x, y);
                    if (r > 185 && g < 190 && b > 185 && r - g > 40 && b - g > 40) fill++;
                }
            }
            if (fill > 1000) {
                return {
                    png,
                    wave: { x: local.x + clip.x, y: local.y + clip.y, w: local.w, h: local.h },
                };
            }
        }
        await sleep(150);
    }
    return { png: null, wave: null };
}

// Finds the 1px opaque #855CD6 trim lines / playhead. They can be antialiased across
// two device pixels when the fractional position does not land on the pixel grid
// (both CSS `border-left` and our `rect_filled` do this), so instead of a strict colour
// match we look for a local peak in the purple bias `b - r`. The 50%-alpha selection
// background has a constant bias (~36-40); a line is ~81 and stands out from its
// neighbours by >= 8.
function accentColumns(png, wave) {
    const top = 6;
    const bottom = wave.h - 6;
    const rows = Math.max(1, bottom - top);
    const strengths = new Array(wave.w).fill(0);
    for (let x = 2; x < wave.w - 2; x++) {
        let sum = 0;
        for (let y = top; y < bottom; y++) {
            const [r, , b] = getPixel(png, x, y);
            const bias = b - r;
            if (bias > 0) sum += bias;
        }
        strengths[x] = sum / rows;
    }
    const candidates = [];
    for (let x = 4; x < wave.w - 4; x++) {
        const window = [];
        for (let k = -8; k <= 8; k++) {
            if (k !== 0) window.push(strengths[x + k]);
        }
        window.sort((a, b) => a - b);
        const baseline = window[Math.floor(window.length / 2)];
        if (strengths[x] > 18 && strengths[x] - baseline > 8) candidates.push(x);
    }
    return candidates;
}

function clusterColumns(columns, gap = 2) {
    const clusters = [];
    for (const x of columns) {
        if (clusters.length && x <= clusters[clusters.length - 1].x1 + gap) {
            const c = clusters[clusters.length - 1];
            c.x1 = x;
            c.count++;
        } else {
            clusters.push({ x0: x, x1: x, count: 1 });
        }
    }
    return clusters.map(c => ({ x: (c.x0 + c.x1) / 2, width: c.x1 - c.x0 + 1, count: c.count }));
}

function fractionsFor(clusters, wave) {
    return clusters.map(c => Number(((c.x - wave.x) / wave.w).toFixed(4)));
}

// ---------------------------------------------------------------------------
// VM data helpers
// ---------------------------------------------------------------------------

async function readSound(page, index = 0) {
    return page.evaluate(i => {
        const vm = window.vm;
        const sound = vm?.editingTarget?.sprite?.sounds?.[i];
        const buffer = vm?.getSoundBuffer?.(i);
        if (!sound || !buffer) return null;
        const data = buffer.getChannelData(0);
        const chunks = 24;
        const per = Math.max(1, Math.ceil(data.length / chunks));
        const rms = [];
        for (let c = 0; c < chunks; c++) {
            const start = c * per;
            const end = Math.min(data.length, start + per);
            let sum = 0;
            for (let k = start; k < end; k++) sum += data[k] * data[k];
            rms.push(Number(Math.sqrt(sum / Math.max(1, end - start)).toFixed(5)));
        }
        let hash = 2166136261 >>> 0;
        let peak = 0;
        for (let k = 0; k < data.length; k++) {
            const v = Math.max(-32768, Math.min(32767, Math.round(data[k] * 32767)));
            hash = Math.imul(hash ^ (v & 0xffff), 16777619) >>> 0;
            const a = Math.abs(data[k]);
            if (a > peak) peak = a;
        }
        return {
            name: sound.name,
            assetId: sound.assetId,
            sampleCount: data.length,
            rate: buffer.sampleRate,
            rms,
            qhash: hash,
            peak: Number(peak.toFixed(5)),
        };
    }, index);
}

async function soundCount(page) {
    return page.evaluate(() => window.vm.editingTarget.sprite.sounds.length);
}

async function waitForAssetChange(page, previousAssetId, index = 0, timeout = 8000) {
    await page.waitForFunction(({ i, id }) => {
        const sound = window.vm?.editingTarget?.sprite?.sounds?.[i];
        if (!sound) return false;
        const buffer = window.vm.getSoundBuffer?.(i);
        return Boolean(buffer) && sound.sampleCount === buffer.length && sound.assetId !== id;
    }, { i: index, id: previousAssetId }, { timeout });
    await waitForFrames(page, 3);
}

function compareSoundData(a, b, { hash = false, rmsTolerance = 0.02, countTolerance = 0 } = {}) {
    const reasons = [];
    if (!a || !b) {
        reasons.push('missing sound data');
        return { pass: false, reasons };
    }
    if (Math.abs(a.sampleCount - b.sampleCount) > countTolerance) {
        reasons.push(`sampleCount ${a.sampleCount} != ${b.sampleCount} (tol ${countTolerance})`);
    }
    if (a.rate !== b.rate) reasons.push(`rate ${a.rate} != ${b.rate}`);
    if (a.rms.length !== b.rms.length) reasons.push(`rms buckets ${a.rms.length} != ${b.rms.length}`);
    else {
        for (let i = 0; i < a.rms.length; i++) {
            const tolerance = rmsTolerance + Math.max(a.rms[i], b.rms[i]) * 0.03;
            if (Math.abs(a.rms[i] - b.rms[i]) > tolerance) {
                reasons.push(`rms[${i}] ${a.rms[i]} != ${b.rms[i]} (tol ${tolerance.toFixed(4)})`);
                break;
            }
        }
    }
    if (hash && a.qhash !== b.qhash) {
        reasons.push(`checksum ${a.qhash} != ${b.qhash}`);
    }
    if (Math.abs(a.peak - b.peak) > 0.02) reasons.push(`peak ${a.peak} != ${b.peak}`);
    return { pass: reasons.length === 0, reasons };
}

function meanRms(summary, from, to) {
    if (!summary) return null;
    const slice = summary.rms.slice(from, to);
    if (!slice.length) return null;
    return slice.reduce((a, b) => a + b, 0) / slice.length;
}

// ---------------------------------------------------------------------------
// UI actions
// ---------------------------------------------------------------------------

function uiPoint(wave, dx, dy) {
    return { x: Math.round(wave.x + dx), y: Math.round(wave.y + dy) };
}

async function clickAt(page, point, pause = 90) {
    await page.mouse.move(point.x, point.y);
    await sleep(25);
    await page.mouse.down();
    await sleep(35);
    await page.mouse.up();
    // Park the pointer away from the editor so hover highlights and egui tooltips
    // (which are painted into the canvas) never leak into the comparison crops.
    await page.mouse.move(900, 300);
    await sleep(pause);
    await waitForFrames(page, 2);
}

async function dragSelection(page, wave, fromFrac, toFrac) {
    const y = Math.round(wave.y + wave.h / 2);
    const x0 = Math.round(wave.x + wave.w * fromFrac);
    const x1 = Math.round(wave.x + wave.w * toFrac);
    await page.mouse.move(x0, y);
    await sleep(60);
    await page.mouse.down();
    await sleep(60);
    await page.mouse.move(x0 + Math.sign(x1 - x0) * 3, y);
    await sleep(40);
    await page.mouse.move(x1, y, { steps: 10 });
    await sleep(60);
    await page.mouse.up();
    await page.mouse.move(900, 300);
    await sleep(120);
    await waitForFrames(page, 3);
}

async function clickTool(page, wave, name, pause = 120) {
    await clickAt(page, uiPoint(wave, TOOL[name], TOOLBAR_DY), pause);
}

async function clickEffect(page, wave, name, pause = 120) {
    const effect = EFFECTS[name];
    const point = uiPoint(wave, effect.dx, wave.h + EFFECT_ROW_DY[effect.row]);
    await clickAt(page, point, pause);
}

async function clickPlay(page, wave, pause = 60) {
    await clickAt(page, uiPoint(wave, 22, wave.h + 77), pause);
}

async function selectAll(page) {
    await page.keyboard.press(`${MOD}+A`);
    await sleep(120);
    await waitForFrames(page, 2);
}

async function keyboardUndo(page) {
    await page.keyboard.press(`${MOD}+Z`);
    await sleep(120);
}

// ---------------------------------------------------------------------------
// Suite
// ---------------------------------------------------------------------------

async function runSuite(page, wave, canonical, tag, shots) {
    const trace = { steps: {}, frames: {}, measurements: {} };
    const saveShot = async (name, png) => {
        if (!shots) return;
        const path = join(SHOTS_DIR, `${tag}-${name}.png`);
        await mkdir(dirname(path), { recursive: true });
        const buf = PNG.sync.write(png);
        await writeFile(path, buf);
    };
    const captureWave = async name => {
        const png = await capturePngSafe(page, {
            clip: { x: canonical.x, y: canonical.y, width: canonical.w, height: canonical.h },
        });
        await saveShot(`wave-${name}`, png);
        return png;
    };
    const captureToolbar = async name => {
        // x covers the name field through the Delete button (+107 .. +531 from the panel).
        const png = await capturePngSafe(page, {
            clip: { x: canonical.x - 5, y: canonical.y + TOOLBAR_DY - 25, width: 620, height: 50 },
        });
        await saveShot(`toolbar-${name}`, png);
        return png;
    };
    const capturePlayButton = async name => {
        // 48px accent circle at +22 / (panel bottom + 77); 52px crop centred on it.
        const png = await capturePngSafe(page, {
            clip: { x: canonical.x - 4, y: canonical.y + canonical.h + 52, width: 52, height: 52 },
        });
        await saveShot(`play-${name}`, png);
        return png;
    };

    const baseline = await readSound(page);
    if (!baseline) throw new Error('fixture sound buffer is unavailable');
    trace.steps.baseline = baseline;

    const toolbarIdle = await captureToolbar('idle');
    const waveIdle = await captureWave('idle');
    const playIdle = await capturePlayButton('idle');

    // --- Disabled Copy/Paste/Delete (sound-editor.jsx:214-238, 313-322) ---
    await clickTool(page, wave, 'delete');
    await sleep(250);
    const afterDisabledDelete = await readSound(page);
    await clickTool(page, wave, 'paste');
    await sleep(250);
    const afterDisabledPaste = await readSound(page);
    trace.measurements.disabledButtons = {
        deleteAssetUnchanged: afterDisabledDelete?.assetId === baseline.assetId,
        deleteCountUnchanged: afterDisabledDelete?.sampleCount === baseline.sampleCount,
        pasteAssetUnchanged: afterDisabledPaste?.assetId === baseline.assetId,
        pasteCountUnchanged: afterDisabledPaste?.sampleCount === baseline.sampleCount,
    };

    // --- Click-drag selection (containers/audio-selector.jsx) ---
    await dragSelection(page, wave, 0.2, 0.9);
    const selectionWave = await captureWave('selection');
    const selectionClusters = clusterColumns(accentColumns(selectionWave, canonical));
    trace.measurements.selection = {
        fractions: fractionsFor(selectionClusters, canonical),
        clusters: selectionClusters.length,
    };
    const toolbarSelected = await captureToolbar('selected');
    trace.measurements.deleteEnabledDiff = Number(
        diffRegion(toolbarIdle, toolbarSelected, { x: 505, y: 0, w: 70, h: 50 }, 18).ratio.toFixed(4)
    );

    // --- Playhead animation (lib/audio/audio-buffer-player.js) ---
    const playTrace = {};
    const t0 = Date.now();
    await clickPlay(page, wave, 40);
    await sleep(180);
    const playMid1 = await capturePlayButton('playing');
    const playWave1 = await captureWave('playing-1');
    const t1 = Date.now();
    await sleep(320);
    const playWave2 = await captureWave('playing-2');
    const t2 = Date.now();
    // Selection ends at 0.9 of a 2 s sound: playback ends at ~1.4 s after Play.
    await sleep(Math.max(300, 2000 - (Date.now() - t0)));
    const playWaveEnd = await captureWave('ended');
    const playEnd = await capturePlayButton('ended');

    const clusters1 = clusterColumns(accentColumns(playWave1, canonical));
    const clusters2 = clusterColumns(accentColumns(playWave2, canonical));
    const selectLeft = canonical.w * 0.2;
    const selectRight = canonical.w * 0.9;
    const playheadOf = clusters => {
        const candidates = clusters.filter(c => c.x > selectLeft + 4 && c.x < selectRight - 2);
        if (!candidates.length) return null;
        return candidates.reduce((best, c) => (c.count > best.count ? c : best), candidates[0]);
    };
    const head1 = playheadOf(clusters1);
    const head2 = playheadOf(clusters2);
    const endClusters = clusterColumns(accentColumns(playWaveEnd, canonical));
    const endPlayhead = endClusters.some(c => c.x > selectLeft + 4 && c.x < selectRight - 2);
    playTrace.playhead1 = head1 ? Number(((head1.x / canonical.w)).toFixed(4)) : null;
    playTrace.playhead2 = head2 ? Number(((head2.x / canonical.w)).toFixed(4)) : null;
    playTrace.elapsed1 = t1 - t0;
    playTrace.elapsed2 = t2 - t0;
    playTrace.speed = head1 && head2 ? Number((((head2.x - head1.x) / canonical.w) / ((t2 - t1) / 1000)).toFixed(3)) : null;
    playTrace.expectSpeed = Number((1 / 2).toFixed(3)); // fraction of the whole sound per second
    playTrace.endStopped = !endPlayhead;
    playTrace.buttonChanged = Number(diffRegion(playIdle, playMid1, { x: 0, y: 0, w: 52, h: 52 }, 18).ratio.toFixed(3));
    playTrace.buttonRestored = Number(diffRegion(playIdle, playEnd, { x: 0, y: 0, w: 52, h: 52 }, 18).ratio.toFixed(3));
    trace.measurements.playhead = playTrace;
    trace.frames.playIdle = playIdle;
    trace.frames.playPlaying = playMid1;
    trace.frames.playEnd = playEnd;
    trace.frames.waveIdle = waveIdle;
    trace.frames.waveSelection = selectionWave;
    trace.frames.wavePlaying = playWave1;
    trace.frames.waveEnd = playWaveEnd;

    // --- Keyboard: Space toggles play/stop, Escape clears the selection -----------
    // scratch-gui containers/sound-editor.jsx:91-130 listens on `document`; the
    // RustWarp window routes the same keys into the editor. Run it only for RustWarp:
    // in the Reference the focused Play <button> would also fire its default click.
    if (tag === 'rw') {
        const keyboard = {};
        await page.mouse.move(900, 300);
        await page.keyboard.press('Space');
        await sleep(180);
        const spacePlaying = await capturePlayButton('space-playing');
        keyboard.spaceStarted = Number(
            diffRegion(playIdle, spacePlaying, { x: 0, y: 0, w: 52, h: 52 }, 18).ratio.toFixed(3)
        );
        await page.keyboard.press('Space');
        await sleep(220);
        const spaceStopped = await capturePlayButton('space-stopped');
        keyboard.spaceStopped = Number(
            diffRegion(playIdle, spaceStopped, { x: 0, y: 0, w: 52, h: 52 }, 18).ratio.toFixed(3)
        );
        await page.keyboard.press('Escape');
        await sleep(150);
        const escapedWave = await captureWave('escape');
        keyboard.escapeCleared = clusterColumns(accentColumns(escapedWave, canonical)).length === 0;
        trace.measurements.keyboard = keyboard;
    }

    // --- Reverse + undo/redo (containers/sound-editor.jsx:287-315) ---
    await dragSelection(page, wave, 0.3, 0.6);
    const beforeReverse = await readSound(page);
    await clickEffect(page, wave, 'reverse', 200);
    await waitForAssetChange(page, beforeReverse.assetId);
    const reversed = await readSound(page);
    const toolbarAfterReverse = await captureToolbar('after-reverse');
    await clickTool(page, wave, 'undo', 200);
    await waitForAssetChange(page, reversed.assetId);
    const undone = await readSound(page);
    const toolbarAfterUndo = await captureToolbar('after-undo');
    await clickTool(page, wave, 'redo', 200);
    await waitForAssetChange(page, undone.assetId);
    const redone = await readSound(page);
    await clickTool(page, wave, 'undo', 200);
    await waitForAssetChange(page, redone.assetId);
    const afterSecondUndo = await readSound(page);
    trace.steps.reverse = reversed;
    trace.steps.reverseUndone = undone;
    trace.steps.reverseRedone = redone;
    trace.steps.reverseUndoneAgain = afterSecondUndo;
    trace.measurements.undoRedo = {
        undoEnabledDiff: Number(diffRegion(toolbarIdle, toolbarAfterReverse, { x: 195, y: 0, w: 75, h: 50 }, 18).ratio.toFixed(4)),
        redoEnabledDiff: Number(diffRegion(toolbarAfterReverse, toolbarAfterUndo, { x: 195, y: 0, w: 75, h: 50 }, 18).ratio.toFixed(4)),
        undoRestoredChecksum: undone?.qhash === baseline.qhash,
        undoRestoredCount: undone?.sampleCount === baseline.sampleCount,
        redoMatchesEffect: redone?.qhash === reversed.qhash,
        redoCount: redone?.sampleCount === reversed.sampleCount,
    };

    // --- Select all + Faster (sound-editor.jsx:252-260, audio-effects.js:37-49) ---
    await selectAll(page);
    const beforeFaster = await readSound(page);
    await clickEffect(page, wave, 'faster', 200);
    await waitForAssetChange(page, beforeFaster.assetId);
    const faster = await readSound(page);
    await keyboardUndo(page);
    await waitForAssetChange(page, faster.assetId);
    const afterFasterUndo = await readSound(page);
    trace.steps.faster = faster;
    trace.steps.fasterUndone = afterFasterUndo;

    // --- Louder (VolumeEffect gain 1.25, audio-effects.js:110-113) ---
    await dragSelection(page, wave, 0.3, 0.6);
    const beforeLouder = await readSound(page);
    await clickEffect(page, wave, 'louder', 200);
    await waitForAssetChange(page, beforeLouder.assetId);
    const louder = await readSound(page);
    await clickTool(page, wave, 'undo', 200);
    await waitForAssetChange(page, louder.assetId);
    trace.steps.louder = louder;
    trace.steps.louderUndone = await readSound(page);

    // --- Mute + waveform redraw (MuteEffect, audio-effects.js:126-134) ---
    await dragSelection(page, wave, 0.3, 0.6);
    const beforeMute = await readSound(page);
    await clickEffect(page, wave, 'mute', 200);
    await waitForAssetChange(page, beforeMute.assetId);
    const muted = await readSound(page);
    const waveMuted = await captureWave('muted');
    await clickTool(page, wave, 'undo', 200);
    await waitForAssetChange(page, muted.assetId);
    const mutedUndone = await readSound(page);
    trace.steps.mute = muted;
    trace.steps.muteUndone = mutedUndone;
    trace.frames.waveMuted = waveMuted;
    trace.measurements.waveformRedraw = {
        diffFromIdle: Number(diffRegion(waveIdle, waveMuted, { x: 0, y: 0, w: canonical.w, h: canonical.h }, 24).ratio.toFixed(4)),
    };

    // --- Fade in (FadeEffect, audio-effects.js:116-121) ---
    await dragSelection(page, wave, 0.3, 0.6);
    const beforeFade = await readSound(page);
    await clickEffect(page, wave, 'fadeIn', 200);
    await waitForAssetChange(page, beforeFade.assetId);
    const faded = await readSound(page);
    await clickTool(page, wave, 'undo', 200);
    await waitForAssetChange(page, faded.assetId);
    trace.steps.fadeIn = faded;

    // --- Copy + Paste (replace a selection) ---
    await dragSelection(page, wave, 0.1, 0.3);
    await clickTool(page, wave, 'copy', 150);
    const toolbarCopied = await captureToolbar('copied');
    trace.measurements.pasteEnabledDiff = Number(
        diffRegion(toolbarSelected, toolbarCopied, { x: 370, y: 0, w: 60, h: 50 }, 18).ratio.toFixed(4)
    );
    await dragSelection(page, wave, 0.5, 0.7);
    const beforePaste = await readSound(page);
    await clickTool(page, wave, 'paste', 200);
    await waitForAssetChange(page, beforePaste.assetId);
    const pasted = await readSound(page);
    await clickTool(page, wave, 'undo', 200);
    await waitForAssetChange(page, pasted.assetId);
    trace.steps.pasted = pasted;
    trace.steps.pasteUndone = await readSound(page);

    // --- Delete (containers/sound-editor.jsx:158-178) ---
    await dragSelection(page, wave, 0.1, 0.3);
    const beforeDelete = await readSound(page);
    await clickTool(page, wave, 'delete', 200);
    await waitForAssetChange(page, beforeDelete.assetId);
    const deleted = await readSound(page);
    await clickTool(page, wave, 'undo', 200);
    await waitForAssetChange(page, deleted.assetId);
    trace.steps.deleted = deleted;

    // --- Copy to New (containers/sound-editor.jsx:317-322) ---
    await dragSelection(page, wave, 0.1, 0.3);
    await clickTool(page, wave, 'copyToNew', 400);
    await page.waitForFunction(() => window.vm.editingTarget.sprite.sounds.length === 2, null, { timeout: 8000 });
    await sleep(250);
    const copyToNew = await readSound(page, 1);
    trace.steps.copyToNew = copyToNew;
    await page.evaluate(() => {
        window.vm.deleteSound(1);
        window.vm.emitTargetsUpdate();
    });
    await sleep(300);

    // --- Rename field (components/forms/buffered-input-hoc.jsx) ---
    await clickAt(page, uiPoint(wave, TOOL.name, TOOLBAR_DY), 150);
    await page.keyboard.press(`${MOD}+A`);
    await sleep(40);
    await page.keyboard.type(RENAMED_SOUND, { delay: 15 });
    await sleep(40);
    await page.keyboard.press('Enter');
    await page.waitForFunction(
        name => window.vm.editingTarget.sprite.sounds[0]?.name === name,
        RENAMED_SOUND,
        { timeout: 8000 }
    );
    await sleep(150);
    trace.steps.renamed = await readSound(page);

    return trace;
}

// ---------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------

function soundShapeSummary(s) {
    if (!s) return null;
    return { sampleCount: s.sampleCount, rate: s.rate, name: s.name, peak: s.peak, qhash: s.qhash };
}

async function main() {
    const buildDir = resolve(OPTS.build);
    if (!existsSync(buildDir)) throw new Error(`RustWarp build directory not found: ${buildDir}`);
    const refDir = resolve(OPTS.ref);
    const useRef = OPTS.refEnabled && existsSync(join(refDir, 'editor.html'));

    const checks = [];
    const startedAt = new Date().toISOString();
    const browser = await chromium.launch(getChromiumLaunchOptions());
    let rw = null;
    let ref = null;

    try {
        await withStaticSite(buildDir, async rwUrl => {
            rw = await openRustWarp(browser, rwUrl);
            await addFixtureSound(rw.page);
            await openSoundsTab(rw.page);
            const located = await waitForWaveform(rw.page);
            rw.wave = located.wave;
            rw.png = located.png;
            if (!rw.wave) throw new Error('RustWarp waveform panel was not found');

            if (useRef) {
                await withStaticSite(refDir, async refUrl => {
                    ref = await openReference(browser, refUrl);
                    await addFixtureSound(ref.page);
                    await openSoundsTab(ref.page);
                    const refLocated = await waitForWaveform(ref.page);
                    ref.wave = refLocated.wave;
                    ref.png = refLocated.png;
                    if (!ref.wave) throw new Error('Reference waveform panel was not found');

                    const canonical = rw.wave;
                    rw.trace = await runSuite(rw.page, rw.wave, canonical, 'rw', OPTS.shots);
                    ref.trace = await runSuite(ref.page, ref.wave, canonical, 'ref', OPTS.shots);
                });
            } else {
                rw.trace = await runSuite(rw.page, rw.wave, rw.wave, 'rw', OPTS.shots);
            }
        });

        const rt = rw.trace;
        const ft = ref?.trace ?? null;

        checks.push(checkResult(
            'se_1_editor_and_fixture',
            'Sound editor opens with the fixture sound and detects the waveform panel',
            Boolean(rt && rt.steps.baseline),
            {
                wave: rw.wave,
                baseline: soundShapeSummary(rt.steps.baseline),
                referenceWave: ref?.wave ?? null,
                pageErrors: rw.diag.pageErrors.slice(0, 3),
            },
            'waveform panel or fixture sound missing'
        ));

        const disabled = rt.measurements.disabledButtons ?? {};
        checks.push(checkResult(
            'se_2_disabled_buttons',
            'Delete/Paste are inert with no selection and no clipboard',
            disabled.deleteAssetUnchanged && disabled.deleteCountUnchanged &&
                disabled.pasteAssetUnchanged && disabled.pasteCountUnchanged,
            disabled,
            `disabled button changed the sound: ${JSON.stringify(disabled)}`
        ));

        const selection = rt.measurements.selection ?? {};
        const selFractions = selection.fractions ?? [];
        const left = Math.min(...(selFractions.length ? selFractions : [NaN]));
        const right = Math.max(...(selFractions.length ? selFractions : [NaN]));
        const selectionEdgesOk =
            selFractions.length >= 2 &&
            Math.abs(left - 0.2) <= 0.03 &&
            Math.abs(right - 0.9) <= 0.03 &&
            rt.measurements.deleteEnabledDiff > 0.002;
        checks.push(checkResult(
            'se_3_click_drag_selection',
            'Click-drag creates a visible selection with trim handles at the drag bounds',
            selectionEdgesOk,
            { ...selection, deleteEnabledDiff: rt.measurements.deleteEnabledDiff },
            `expected accent trim lines at 0.2/0.9, got ${JSON.stringify(selFractions)}`
        ));

        const play = rt.measurements.playhead ?? {};
        const speedOk =
            Number.isFinite(play.speed) &&
            play.speed > 0.3 && play.speed < 0.75; // expected 1 / 2s = 0.5 fraction/s
        const positionOk =
            Number.isFinite(play.playhead1) && Number.isFinite(play.playhead2) &&
            play.playhead1 > 0.2 && play.playhead1 < 0.9 &&
            play.playhead2 > play.playhead1 && play.playhead2 < 0.9;
        checks.push(checkResult(
            'se_4_playhead_animation',
            'Playhead moves across the selection at the sound rate, stops at the end, and swaps Play/Stop',
            speedOk && positionOk && play.endStopped && play.buttonChanged > 0.05 && play.buttonRestored < 0.02,
            play,
            `speed/position/end/button mismatch: ${JSON.stringify(play)}`
        ));

        const keyboard = rt.measurements.keyboard ?? null;
        checks.push(checkResult(
            'se_4b_keyboard_space_escape',
            'Space starts/stops playback and Escape clears the selection',
            Boolean(keyboard) && keyboard.spaceStarted > 0.05 && keyboard.spaceStopped < 0.02 && keyboard.escapeCleared,
            keyboard ?? { skipped: 'keyboard probe is RustWarp-only' },
            `keyboard shortcuts: ${JSON.stringify(keyboard)}`
        ));

        const undoRedo = rt.measurements.undoRedo ?? {};
        const reverseOk =
            rt.steps.reverse?.sampleCount === rt.steps.baseline.sampleCount &&
            undoRedo.undoRestoredChecksum &&
            undoRedo.undoRestoredCount &&
            undoRedo.redoMatchesEffect &&
            undoRedo.redoCount &&
            undoRedo.undoEnabledDiff > 0.002 &&
            undoRedo.redoEnabledDiff > 0.002;
        checks.push(checkResult(
            'se_5_reverse_undo_redo',
            'Reverse applies only to the selection; Undo/Redo restore buffers and enable states',
            reverseOk,
            { reverse: soundShapeSummary(rt.steps.reverse), undone: soundShapeSummary(rt.steps.reverseUndone), redone: soundShapeSummary(rt.steps.reverseRedone), ...undoRedo },
            `reverse/undo/redo mismatch: ${JSON.stringify({ reverse: soundShapeSummary(rt.steps.reverse), ...undoRedo })}`
        ));

        const faster = rt.steps.faster;
        const fasterUndone = rt.steps.fasterUndone;
        const fasterRatio = faster ? faster.sampleCount / rt.steps.baseline.sampleCount : null;
        const fasterOk =
            faster && faster.sampleCount < rt.steps.baseline.sampleCount &&
            fasterRatio > 0.7 && fasterRatio < 0.95 &&
            fasterUndone?.sampleCount === rt.steps.baseline.sampleCount;
        checks.push(checkResult(
            'se_6_faster_select_all',
            'Ctrl+A selects the whole sound and Faster shortens it (pitchRatio 2^(4/12))',
            fasterOk,
            { selectAll: soundShapeSummary(faster), undone: soundShapeSummary(fasterUndone), ratio: fasterRatio },
            `faster length ${faster?.sampleCount} (baseline ${rt.steps.baseline.sampleCount})`
        ));

        const baselineRms = meanRms(rt.steps.baseline, 8, 12);
        const louderRms = meanRms(rt.steps.louder, 8, 12);
        const louderRatio = baselineRms && louderRms ? louderRms / baselineRms : null;
        const louderOk = louderRatio !== null && louderRatio > 1.15 && louderRatio < 1.35;
        checks.push(checkResult(
            'se_7_louder_gain',
            'Louder boosts only the selected chunks by 1.25x',
            louderOk,
            { baselineRms, louderRms, ratio: louderRatio, peak: rt.steps.louder?.peak },
            `Louder RMS ratio ${louderRatio} (expected ~1.25)`
        ));

        const muteRms = meanRms(rt.steps.mute, 8, 12);
        const muteOutside = meanRms(rt.steps.mute, 0, 4);
        const redraw = rt.measurements.waveformRedraw?.diffFromIdle ?? 0;
        const muteOk =
            muteRms !== null && muteRms < 0.005 &&
            muteOutside !== null && muteOutside > 0.02 &&
            rt.steps.muteUndone?.qhash === rt.steps.baseline.qhash &&
            redraw > 0.02;
        checks.push(checkResult(
            'se_8_mute_and_waveform_redraw',
            'Mute silences the selection, Undo restores it and the waveform repaints',
            muteOk,
            { muteRms, muteOutside, waveDiff: redraw, undoneChecksum: rt.steps.muteUndone?.qhash === rt.steps.baseline.qhash },
            `mute RMS ${muteRms}, outside ${muteOutside}, wave diff ${redraw}`
        ));

        const fadeFirst = meanRms(rt.steps.fadeIn, 8, 9);
        const fadeLast = meanRms(rt.steps.fadeIn, 11, 12);
        const fadeOk = fadeFirst !== null && fadeLast !== null && fadeFirst < fadeLast * 0.6;
        checks.push(checkResult(
            'se_9_fade_in',
            'Fade in ramps the selection from silence to full gain',
            fadeOk,
            { firstSelectionChunk: fadeFirst, lastSelectionChunk: fadeLast },
            `fade chunks ${fadeFirst} -> ${fadeLast}`
        ));

        const pasteOk =
            rt.steps.pasted &&
            rt.steps.pasted.sampleCount === rt.steps.baseline.sampleCount &&
            rt.steps.pasted.qhash !== rt.steps.baseline.qhash &&
            rt.measurements.pasteEnabledDiff > 0.002;
        checks.push(checkResult(
            'se_10_copy_paste',
            'Copy enables Paste and Paste replaces the selected range',
            pasteOk,
            {
                pasted: soundShapeSummary(rt.steps.pasted),
                changed: rt.steps.pasted?.qhash !== rt.steps.baseline.qhash,
                pasteEnabledDiff: rt.measurements.pasteEnabledDiff,
            },
            `paste did not replace the selection or Paste stayed disabled`
        ));

        const deleteOk =
            rt.steps.deleted &&
            rt.steps.deleted.sampleCount < rt.steps.baseline.sampleCount &&
            Math.abs(rt.steps.deleted.sampleCount / rt.steps.baseline.sampleCount - 0.8) < 0.02;
        checks.push(checkResult(
            'se_11_delete_selection',
            'Delete removes the selected 20% of samples',
            deleteOk,
            { deleted: soundShapeSummary(rt.steps.deleted), ratio: rt.steps.deleted?.sampleCount / rt.steps.baseline.sampleCount },
            `delete count ${rt.steps.deleted?.sampleCount}`
        ));

        const copyToNew = rt.steps.copyToNew;
        const copyToNewOk =
            copyToNew &&
            copyToNew.name?.startsWith(SOUND_NAME) &&
            Math.abs(copyToNew.sampleCount / rt.steps.baseline.sampleCount - 0.2) < 0.02;
        checks.push(checkResult(
            'se_12_copy_to_new',
            'Copy to New adds a second sound containing the selected samples',
            copyToNewOk,
            { added: soundShapeSummary(copyToNew) },
            `copy-to-new sound ${JSON.stringify(soundShapeSummary(copyToNew))}`
        ));

        checks.push(checkResult(
            'se_13_rename_field',
            'The buffered name field commits on Enter',
            rt.steps.renamed?.name === RENAMED_SOUND &&
                (!ft || ft.steps.renamed?.name === RENAMED_SOUND),
            {
                name: rt.steps.renamed?.name,
                referenceName: ft?.steps.renamed?.name ?? null,
            },
            `name is ${rt.steps.renamed?.name} (reference ${ft?.steps.renamed?.name})`
        ));

        checks.push(checkResult(
            'se_14_no_page_errors',
            'No uncaught page errors while exercising the editor',
            rw.diag.pageErrors.length === 0 && (ref?.diag?.pageErrors.length ?? 0) === 0,
            { rustwarp: rw.diag.pageErrors.slice(0, 3), reference: ref?.diag?.pageErrors.slice(0, 3) ?? [], rustwarpConsoleErrors: rw.diag.consoleErrors.length },
            `page errors: ${JSON.stringify([...rw.diag.pageErrors, ...(ref?.diag?.pageErrors ?? [])].slice(0, 2))}`
        ));

        // --- Reference comparisons -------------------------------------------
        if (ft) {
            const alignment = {
                dx: ref.wave.x - rw.wave.x,
                dy: ref.wave.y - rw.wave.y,
                dw: ref.wave.w - rw.wave.w,
                dh: ref.wave.h - rw.wave.h,
            };
            checks.push(checkResult(
                'se_15_layout_alignment',
                'Reference and RustWarp place the waveform panel at the same rect',
                Math.abs(alignment.dx) <= 2 && Math.abs(alignment.dy) <= 2 &&
                    Math.abs(alignment.dw) <= 2 && Math.abs(alignment.dh) <= 2,
                alignment,
                `waveform panel misaligned: ${JSON.stringify(alignment)}`
            ));

            const baselineCmp = compareSoundData(rt.steps.baseline, ft.steps.baseline, { hash: true });
            checks.push(checkResult(
                'se_15b_baseline_data',
                'Both builds start from identical PCM for the fixture sound',
                baselineCmp.pass,
                { rustwarp: soundShapeSummary(rt.steps.baseline), reference: soundShapeSummary(ft.steps.baseline), reasons: baselineCmp.reasons },
                baselineCmp.reasons.join('; ')
            ));

            const dataChecks = [
                ['se_16_reverse_data', 'Reverse', rt.steps.reverse, ft.steps.reverse, { rmsTolerance: 0.01 }],
                ['se_17_faster_data', 'Faster', rt.steps.faster, ft.steps.faster, { rmsTolerance: 0.02 }],
                ['se_18_louder_data', 'Louder', rt.steps.louder, ft.steps.louder, { rmsTolerance: 0.01 }],
                ['se_19_mute_data', 'Mute', rt.steps.mute, ft.steps.mute, { rmsTolerance: 0.005 }],
                ['se_20_fade_data', 'Fade in', rt.steps.fadeIn, ft.steps.fadeIn, { rmsTolerance: 0.01 }],
                ['se_21_paste_data', 'Paste', rt.steps.pasted, ft.steps.pasted, { rmsTolerance: 0.01 }],
                ['se_22_delete_data', 'Delete', rt.steps.deleted, ft.steps.deleted, { rmsTolerance: 0.01, countTolerance: 300 }],
                ['se_23_copy_to_new_data', 'Copy to New', rt.steps.copyToNew, ft.steps.copyToNew, { rmsTolerance: 0.01, countTolerance: 300 }],
            ];
            for (const [id, title, a, b, opts] of dataChecks) {
                const cmp = compareSoundData(a, b, opts);
                checks.push(checkResult(
                    id,
                    `${title} produces the same PCM in both builds`,
                    cmp.pass,
                    { rustwarp: soundShapeSummary(a), reference: soundShapeSummary(b), reasons: cmp.reasons },
                    cmp.reasons.join('; ')
                ));
            }

            const frameChecks = [
                ['se_24_waveform_idle_pixels', 'Baseline waveform matches Reference', rt.frames.waveIdle, ft.frames.waveIdle, 0.25],
                ['se_25_selection_pixels', 'Selection overlay/handles match Reference', rt.frames.waveSelection, ft.frames.waveSelection, 0.30],
                ['se_26_playhead_pixels', 'Mid-playback frame matches Reference', rt.frames.wavePlaying, ft.frames.wavePlaying, 0.35],
                ['se_27_mute_waveform_pixels', 'Muted waveform matches Reference', rt.frames.waveMuted, ft.frames.waveMuted, 0.30],
            ];
            for (const [id, title, a, b, limit] of frameChecks) {
                const rect = { x: 0, y: 0, w: Math.min(a?.width ?? 0, b?.width ?? 0), h: Math.min(a?.height ?? 0, b?.height ?? 0) };
                const diff = a && b && rect.w > 0 && rect.h > 0 ? diffRegion(a, b, rect, 24).ratio : 1;
                checks.push(checkResult(
                    id,
                    title,
                    diff <= limit,
                    { diff: Number(diff.toFixed(4)), limit },
                    `region diff ${(diff * 100).toFixed(1)}% > ${limit * 100}%`
                ));
            }

            const rp = rt.measurements.playhead;
            const fp = ft.measurements.playhead;
            const playheadDelta = rp?.playhead1 !== null && fp?.playhead1 !== null
                ? Math.abs(rp.playhead1 - fp.playhead1)
                : null;
            checks.push(checkResult(
                'se_28_playhead_position_reference',
                'Playhead position at the same elapsed time matches Reference',
                playheadDelta !== null && playheadDelta <= 0.2,
                { rustwarp: rp, reference: fp, delta: playheadDelta },
                `playhead delta ${playheadDelta}`
            ));

            const selectionDelta = (() => {
                const a = rt.measurements.selection?.fractions ?? [];
                const b = ft.measurements.selection?.fractions ?? [];
                if (a.length < 2 || b.length < 2) return null;
                return Math.max(Math.abs(a[0] - b[0]), Math.abs(a[a.length - 1] - b[b.length - 1]));
            })();
            checks.push(checkResult(
                'se_29_selection_reference',
                'Selection bounds match Reference',
                selectionDelta !== null && selectionDelta <= 0.03,
                { rustwarp: rt.measurements.selection, reference: ft.measurements.selection, delta: selectionDelta },
                `selection delta ${selectionDelta}`
            ));

            const playButtonDiff = (() => {
                const a = rt.frames.playPlaying;
                const b = ft.frames.playPlaying;
                if (!a || !b) return 1;
                return diffRegion(a, b, { x: 0, y: 0, w: Math.min(a.width, b.width), h: Math.min(a.height, b.height) }, 24).ratio;
            })();
            checks.push(checkResult(
                'se_30_play_button_reference',
                'Playing (Stop) button matches Reference',
                playButtonDiff <= 0.25,
                { diff: Number(playButtonDiff.toFixed(4)) },
                `play button diff ${(playButtonDiff * 100).toFixed(1)}%`
            ));
        }
    } finally {
        await ref?.context.close().catch(() => {});
        await rw?.context.close().catch(() => {});
        await browser.close().catch(() => {});
    }

    const passed = checks.filter(c => c.pass).length;
    const failed = checks.length - passed;
    const report = {
        suite: 'sound_editor_behaviour',
        startedAt,
        finishedAt: new Date().toISOString(),
        buildDir,
        refUsed: useRef && Boolean(ref?.wave),
        summary: { total: checks.length, passed, failed },
        checks,
    };
    const outPath = resolve(OPTS.out);
    await mkdir(dirname(outPath), { recursive: true });
    await writeFile(outPath, JSON.stringify(report, null, 2) + '\n', 'utf8');

    console.log(`\n=== Sound editor behaviour (${passed}/${checks.length} passed, ${failed} failed) ===`);
    for (const c of checks) {
        console.log(`  [${c.pass ? 'PASS' : 'FAIL'}] ${c.id}${c.reason ? ` -- ${c.reason}` : ''}`);
    }
    console.log(`Report saved to: ${outPath}`);
    if (!report.refUsed) console.log('Reference build not available: pixel/data cross-checks were skipped.');
    process.exitCode = failed === 0 ? 0 : 1;
}

main().catch(err => {
    console.error(err);
    process.exit(2);
});
