#!/usr/bin/env node
/**
 * Batch 8 Deep Verification Harness for RustWarp (Extras beyond verify_batches.mjs --suite=batch8)
 *
 * Independently verifies 6 critical Batch 8 fixes:
 *   1. Dedicated Sound Editor AudioContext (Stage Pause Isolation)
 *   2. Cross-Sprite copy_buffer Persistence
 *   3. Auto-Select Newly Added Sound & Sound Name Escape Cancel
 *   4. Stop playSoundPreview on StopAll & loadProject
 *   5. Echo +128-frame WebAudio Quantum & f64 Trim Right-Edge Precision
 *   6. Multi-Locale Sound Editor (ja, de, ar RTL): Zero Effect-Label Overlap & RTL Duration Order
 *
 * Usage:
 *   node verify_b8_extras.mjs [--build <dir>] [--out <jsonPath>] [--screenshots <dir>]
 */

import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { withStaticSite } from '../../pixeldiff/static-site.mjs';
import {
    capturePngSafe,
    DEFAULT_BUILD_DIR,
    DEFAULT_OUT_DIR,
    PNG,
    chromium,
    getChromiumLaunchOptions,
} from '../helpers.mjs';

const VIEWPORT = { width: 1280, height: 720 };

const ENABLED_BY_DEFAULT_ADDONS = [
    'bitmap-copy', 'block-cherry-picking', 'block-switching', 'block-duplicate', 'color-picker',
    'drag-drop', 'editor-searchable-dropdowns', 'editor-comment-previews', 'editor-devtools',
    'find-bar', 'folders', 'jump-to-def', 'middle-click-popup', 'move-to-top-bottom', 'pause',
    'mute-project', 'paint-skew', 'onion-skinning', 'pick-colors-from-stage', 'rename-broadcasts',
    'reorder-custom-inputs',
];
const DISABLED_ADDONS = Object.fromEntries(ENABLED_BY_DEFAULT_ADDONS.map(id => [id, { enabled: false }]));

const COORDS = {
    tabSoundsLtr: { x: 256.1, y: 73.2 },
    tabSoundsRtl: { x: 1280 - 256.1, y: 73.2 },
    pauseBtn: { x: 838, y: 70 },
    nameInput: { x: 276, y: 132 },
    neutralArea: { x: 740, y: 520 },
    copyBtn: { x: 492, y: 132 },
    pasteBtn: { x: 556, y: 132 },
    playBtn: { x: 192, y: 429.6 },
    waveInnerLtr: { x: 169, y: 192, w: 595, h: 158.65625 },
    waveInnerRtl: { x: 516, y: 192, w: 595, h: 158.65625 },
    addSoundBtn: { x: 76, y: 651 },
    effects: {
        FadeOut: { x: 623, y: 409 },
        Reverse: { x: 683, y: 409 },
        Echo: { x: 323, y: 451 },
    },
    spriteItem: idx => ({ x: 835 + idx * 80, y: 598 }),
    // Sound library grid: 160x160 cards starting below 50px modal header + 72px filter bar = y 122+
    // Card 0 image area sits around x=110..240, y=180..250; card 1 sits +180px to the right.
    libraryCard0Image: { x: 120, y: 205 },
    libraryCard0Select: { x: 120, y: 278 },
    libraryCard1Image: { x: 300, y: 205 },
};

function parseArgs(argv) {
    const opts = {
        build: DEFAULT_BUILD_DIR,
        out: join(DEFAULT_OUT_DIR, 'b8-extras/report.json'),
        screenshots: null,
    };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--build' && argv[i + 1]) {
            opts.build = resolve(argv[++i]);
        } else if (arg === '--out' && argv[i + 1]) {
            opts.out = resolve(argv[++i]);
        } else if (arg === '--screenshots' && argv[i + 1]) {
            opts.screenshots = resolve(argv[++i]);
        }
    }
    return opts;
}

// ============================================================================
// WAV Synthesis Helpers (Deterministic 16-bit Mono PCM)
// ============================================================================

function encodeWavMono16(samples, sampleRate) {
    const numSamples = samples.length;
    const dataBytes = numSamples * 2;
    const buf = Buffer.alloc(44 + dataBytes);
    buf.write('RIFF', 0);
    buf.writeUInt32LE(36 + dataBytes, 4);
    buf.write('WAVE', 8);
    buf.write('fmt ', 12);
    buf.writeUInt32LE(16, 16);
    buf.writeUInt16LE(1, 20);
    buf.writeUInt16LE(1, 22);
    buf.writeUInt32LE(sampleRate, 24);
    buf.writeUInt32LE(sampleRate * 2, 28);
    buf.writeUInt16LE(2, 32);
    buf.writeUInt16LE(16, 34);
    buf.write('data', 36);
    buf.writeUInt32LE(dataBytes, 40);
    for (let i = 0; i < numSamples; i++) {
        const s = Math.max(-1, Math.min(1, samples[i]));
        const pcm = s < 0 ? Math.round(s * 32768) : Math.round(s * 32767);
        buf.writeInt16LE(Math.max(-32768, Math.min(32767, pcm)), 44 + i * 2);
    }
    return buf;
}

function makeToneWav(sampleRate, numSamples, freq = 440, amp = 0.5, phaseZeroIdx = 0) {
    const samples = new Float32Array(numSamples);
    for (let i = 0; i < numSamples; i++) {
        samples[i] = amp * Math.cos(2 * Math.PI * freq * (i - phaseZeroIdx) / sampleRate);
    }
    return encodeWavMono16(samples, sampleRate);
}

// ============================================================================
// Browser / Page Helpers
// ============================================================================

const INIT_PROBE_SCRIPT = ({ locale, addons }) => {
    try {
        localStorage.setItem('tw:language', locale);
        localStorage.setItem('tw:addons', JSON.stringify(addons));
    } catch {
        // ignore
    }

    // AudioContext + AudioBufferSourceNode telemetry
    const audio = {
        contexts: [],
        events: [],
        nextId: 1,
    };
    window.__b8Audio = audio;

    if (typeof AudioBufferSourceNode !== 'undefined' && !AudioBufferSourceNode.prototype.__b8Patched) {
        const origStart = AudioBufferSourceNode.prototype.start;
        const origStop = AudioBufferSourceNode.prototype.stop;
        AudioBufferSourceNode.prototype.start = function (...args) {
            const id = this.__b8Id || (this.__b8Id = audio.nextId++);
            const ctx = this.context;
            let ctxIdx = audio.contexts.indexOf(ctx);
            if (ctxIdx === -1) {
                ctxIdx = audio.contexts.length;
                audio.contexts.push(ctx);
            }
            const vmCtx = window.vm?.runtime?.audioEngine?.audioContext ?? null;
            audio.events.push({
                type: 'start',
                id,
                t: performance.now(),
                ctxIdx,
                ctxState: ctx?.state ?? null,
                ctxTime: ctx?.currentTime ?? null,
                bufDur: this.buffer?.duration ?? null,
                bufLen: this.buffer?.length ?? null,
                isVmCtx: Boolean(vmCtx && ctx === vmCtx),
                args: args.map(Number),
            });
            this.addEventListener('ended', () => {
                audio.events.push({
                    type: 'ended',
                    id,
                    t: performance.now(),
                    ctxIdx,
                    ctxState: ctx?.state ?? null,
                    ctxTime: ctx?.currentTime ?? null,
                });
            });
            return origStart.apply(this, args);
        };
        AudioBufferSourceNode.prototype.stop = function (...args) {
            const id = this.__b8Id || (this.__b8Id = audio.nextId++);
            const ctx = this.context;
            const ctxIdx = audio.contexts.indexOf(ctx);
            const vmCtx = window.vm?.runtime?.audioEngine?.audioContext ?? null;
            audio.events.push({
                type: 'stop',
                id,
                t: performance.now(),
                ctxIdx,
                ctxState: ctx?.state ?? null,
                ctxTime: ctx?.currentTime ?? null,
                isVmCtx: Boolean(vmCtx && ctx === vmCtx),
            });
            return origStop.apply(this, args);
        };
        AudioBufferSourceNode.prototype.__b8Patched = true;
    }

    // 2D text telemetry (for multi-locale effect label width measurement)
    const textState = {
        fillTexts: [],
    };
    window.__b8Text = textState;
    if (typeof CanvasRenderingContext2D !== 'undefined' && !CanvasRenderingContext2D.prototype.__b8Patched) {
        const origFillText = CanvasRenderingContext2D.prototype.fillText;
        CanvasRenderingContext2D.prototype.fillText = function (text, x, y, ...rest) {
            if (typeof text === 'string' && text.length > 0 && textState.fillTexts.length < 5000) {
                const m = this.measureText(text);
                textState.fillTexts.push({
                    text,
                    font: this.font,
                    direction: this.direction,
                    width: m.width,
                });
            }
            return origFillText.call(this, text, x, y, ...rest);
        };
        CanvasRenderingContext2D.prototype.__b8Patched = true;
    }
};

async function openEditorPage(browser, baseUrl, {
    locale = 'en',
    addons = DISABLED_ADDONS,
    mockSoundLibraryWav = null,
} = {}) {
    const context = await browser.newContext({
        viewport: VIEWPORT,
        deviceScaleFactor: 1,
        locale,
        timezoneId: 'UTC',
        colorScheme: 'light',
        serviceWorkers: 'block',
    });
    const page = await context.newPage();
    const diag = { consoleErrors: [], pageErrors: [] };
    page.on('console', msg => {
        if (msg.type() === 'error') diag.consoleErrors.push(msg.text());
    });
    page.on('pageerror', err => {
        diag.pageErrors.push(String(err?.stack || err?.message || err));
    });

    await page.addInitScript(INIT_PROBE_SCRIPT, { locale, addons });

    // Offline-safe interception of Scratch asset CDN for Sound Library assets
    if (mockSoundLibraryWav) {
        const wavBuf = Buffer.from(mockSoundLibraryWav);
        await page.route('**/*assets.scratch.mit.edu/internalapi/asset/**', async route => {
            const url = route.request().url();
            if (/\.wav(\/|$|\?)/i.test(url) || /\.mp3(\/|$|\?)/i.test(url)) {
                await route.fulfill({
                    status: 200,
                    contentType: 'audio/wav',
                    headers: {
                        'Access-Control-Allow-Origin': '*',
                        'Cross-Origin-Resource-Policy': 'cross-origin',
                    },
                    body: wavBuf,
                });
            } else {
                // Transparent 1x1 PNG for thumbnails so network never stalls
                const tinyPng = Buffer.from(
                    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
                    'base64'
                );
                await route.fulfill({
                    status: 200,
                    contentType: 'image/png',
                    headers: {
                        'Access-Control-Allow-Origin': '*',
                        'Cross-Origin-Resource-Policy': 'cross-origin',
                    },
                    body: tinyPng,
                });
            }
        });
    }

    // `web/index.html` (`/`) is the player-only homepage since PR #102 (`web/routing.js`);
    // the editor document is `editor.html`. `?lang=` is the editor's locale override
    // (`web/external-assets.js:75-80` accepts both `?locale=` and `?lang=`).
    await page.goto(new URL(`editor.html?lang=${encodeURIComponent(locale)}`, baseUrl).href, {
        waitUntil: 'domcontentloaded',
        timeout: 25000,
    });
    await page.waitForFunction(() => {
        const canvas = document.getElementById('rustwarp-canvas');
        return Boolean(
            window.vm &&
            window.rustwarpHost &&
            window.vm.editingTarget &&
            window.vm.runtime?.targets?.length >= 2 &&
            canvas && canvas.width > 0 && canvas.height > 0
        );
    }, null, { timeout: 25000 });
    await waitForFrames(page, 6);
    await page.waitForTimeout(300);

    return { context, page, diag };
}

async function waitForFrames(page, count = 4) {
    await page.evaluate(n => new Promise(resolve => {
        let left = n;
        const step = () => (--left <= 0 ? resolve() : requestAnimationFrame(step));
        requestAnimationFrame(step);
    }), count);
}

async function addWavToEditingTarget(page, name, wavBuf) {
    return page.evaluate(async ({ soundName, bytesArr }) => {
        const vm = window.vm;
        const storage = vm.runtime.storage;
        const bytes = new Uint8Array(bytesArr);
        const asset = storage.createAsset(storage.AssetType.Sound, storage.DataFormat.WAV, bytes, null, true);
        await vm.addSound({
            name: soundName,
            asset,
            assetId: asset.assetId,
            dataFormat: 'wav',
            md5: `${asset.assetId}.wav`,
            format: '',
        });
        const idx = vm.editingTarget.sprite.sounds.length - 1;
        return {
            index: idx,
            count: vm.editingTarget.sprite.sounds.length,
            sound: {
                name: vm.editingTarget.sprite.sounds[idx].name,
                assetId: vm.editingTarget.sprite.sounds[idx].assetId,
                sampleCount: vm.editingTarget.sprite.sounds[idx].sampleCount,
                rate: vm.editingTarget.sprite.sounds[idx].rate,
            },
        };
    }, { soundName: name, bytesArr: Array.from(wavBuf) });
}

async function readEditingSounds(page, { includeSamples = false, sampleIdx = 0 } = {}) {
    return page.evaluate(({ wantSamples, idx }) => {
        const vm = window.vm;
        const target = vm.editingTarget;
        const sounds = target.sprite.sounds.map((s, i) => {
            const buf = vm.getSoundBuffer(i);
            const ch0 = buf ? buf.getChannelData(0) : null;
            return {
                index: i,
                name: s.name,
                assetId: s.assetId,
                rate: s.rate,
                sampleCount: s.sampleCount,
                bufRate: buf?.sampleRate ?? null,
                bufLen: ch0?.length ?? null,
                samples: wantSamples && i === idx && ch0 ? Array.from(ch0) : undefined,
            };
        });
        return {
            targetId: target.id,
            targetName: target.getName(),
            sounds,
        };
    }, { wantSamples: includeSamples, idx: sampleIdx });
}

async function waitForSoundAssetChange(page, idx, prevAssetId, timeoutMs = 4000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const cur = await page.evaluate(i => window.vm.editingTarget?.sprite?.sounds?.[i]?.assetId ?? null, idx);
        if (cur && cur !== prevAssetId) {
            await waitForFrames(page, 4);
            await page.waitForTimeout(120);
            return cur;
        }
        await page.waitForTimeout(40);
    }
    return null;
}

async function capturePng(page, savePath = null) {
    return capturePngSafe(page, { savePath });
}

function diffRegion(pngA, pngB, rect, threshold = 18) {
    const x0 = Math.max(0, Math.floor(rect.x));
    const y0 = Math.max(0, Math.floor(rect.y));
    const x1 = Math.min(pngA.width, pngB.width, Math.ceil(rect.x + rect.w));
    const y1 = Math.min(pngA.height, pngB.height, Math.ceil(rect.y + rect.h));
    let changed = 0;
    let total = 0;
    for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
            const idx = (y * pngA.width + x) * 4;
            const d = Math.abs(pngA.data[idx] - pngB.data[idx]) +
                Math.abs(pngA.data[idx + 1] - pngB.data[idx + 1]) +
                Math.abs(pngA.data[idx + 2] - pngB.data[idx + 2]);
            total++;
            if (d > threshold) changed++;
        }
    }
    return { changed, total };
}

function makeResult(id, name, pass, details = {}, failureReason = null) {
    return { id, name, pass: Boolean(pass), failureReason: pass ? null : (failureReason || 'Check failed'), details };
}

// ============================================================================
// CHECK 1: Dedicated Sound Editor AudioContext (Stage Pause Isolation)
// ============================================================================

async function check1DedicatedAudioContext(browser, baseUrl, shotDir) {
    const id = 'b8_extra_1_dedicated_audio_context';
    const name = 'Dedicated Sound Editor AudioContext (Stage Pause Isolation)';
    const { context, page, diag } = await openEditorPage(browser, baseUrl, {
        locale: 'en',
        addons: { ...DISABLED_ADDONS, pause: { enabled: true } },
    });
    try {
        const longWav = makeToneWav(22050, 44100, 440, 0.4); // 2.0s
        await addWavToEditingTarget(page, 'LongTone', longWav);
        await waitForFrames(page, 4);

        // Pause the Stage via the Pause addon button on Stage Header
        await page.mouse.click(COORDS.pauseBtn.x, COORDS.pauseBtn.y);
        await page.waitForTimeout(300);

        let pausedState = await page.evaluate(() => {
            const raw = window.rustwarpHost?.addons?.state?.();
            return raw ? JSON.parse(raw).paused : null;
        });
        const pauseBtnHit = pausedState === true;
        if (!pauseBtnHit) {
            // Fallback invoke so AudioContext isolation is still diagnosed cleanly
            await page.evaluate(() => window.rustwarpHost?.addons?.invoke?.('togglePause', '{}'));
            await page.waitForTimeout(300);
            pausedState = await page.evaluate(() => {
                const raw = window.rustwarpHost?.addons?.state?.();
                return raw ? JSON.parse(raw).paused : null;
            });
        }

        // Wait for VM audioContext to become suspended
        await page.waitForFunction(
            () => window.vm?.runtime?.audioEngine?.audioContext?.state === 'suspended',
            null,
            { timeout: 5000 }
        ).catch(() => {});

        const vmBefore = await page.evaluate(() => ({
            state: window.vm?.runtime?.audioEngine?.audioContext?.state ?? null,
            currentTime: window.vm?.runtime?.audioEngine?.audioContext?.currentTime ?? null,
            paused: window.rustwarpHost?.addons?.state ? JSON.parse(window.rustwarpHost.addons.state()).paused : null,
        }));

        // Switch to Sounds tab
        await page.mouse.click(COORDS.tabSoundsLtr.x, COORDS.tabSoundsLtr.y);
        await waitForFrames(page, 6);
        await page.waitForTimeout(450);

        // Clear audio probe events and click Play in Sound Editor
        await page.evaluate(() => { window.__b8Audio.events.length = 0; });
        await page.mouse.click(COORDS.playBtn.x, COORDS.playBtn.y);
        await page.waitForTimeout(550);

        if (shotDir) {
            await capturePng(page, join(shotDir, 'check1-play-while-stage-paused.png'));
        }

        const after = await page.evaluate(() => {
            const events = window.__b8Audio.events;
            const lastStart = [...events].reverse().find(e => e.type === 'start') ?? null;
            const editorCtx = lastStart ? window.__b8Audio.contexts[lastStart.ctxIdx] : null;
            const vmCtx = window.vm?.runtime?.audioEngine?.audioContext ?? null;
            return {
                eventCount: events.length,
                lastStart,
                totalAudioContexts: window.__b8Audio.contexts.length,
                distinctAudioContext: Boolean(editorCtx && vmCtx && editorCtx !== vmCtx),
                editorCtxState: editorCtx?.state ?? null,
                editorCtxTimeStart: lastStart?.ctxTime ?? null,
                editorCtxTimeNow: editorCtx?.currentTime ?? null,
                editorTimeDelta: (lastStart && editorCtx) ? +(editorCtx.currentTime - lastStart.ctxTime).toFixed(4) : null,
                vmCtxStateAfter: vmCtx?.state ?? null,
                vmCtxTimeAfter: vmCtx?.currentTime ?? null,
            };
        });

        // Stop playback cleanly
        await page.mouse.click(COORDS.playBtn.x, COORDS.playBtn.y);

        const playbackStarted = Boolean(after.lastStart);
        const distinctAudioContext = after.distinctAudioContext === true;
        const editorCtxRunning = after.editorCtxState === 'running';
        const editorTimeAdvancing = typeof after.editorTimeDelta === 'number' && after.editorTimeDelta > 0.1;
        const vmRemainedSuspended = after.vmCtxStateAfter === 'suspended';

        const pass =
            pauseBtnHit &&
            vmBefore.state === 'suspended' &&
            playbackStarted &&
            distinctAudioContext &&
            editorCtxRunning &&
            editorTimeAdvancing &&
            vmRemainedSuspended &&
            diag.pageErrors.length === 0;

        const reasons = [];
        if (!pauseBtnHit) reasons.push('Pause addon button click did not toggle paused state');
        if (vmBefore.state !== 'suspended') reasons.push(`VM AudioContext not suspended after Stage pause (state=${vmBefore.state})`);
        if (!playbackStarted) reasons.push('Sound Editor Play did not start an AudioBufferSourceNode');
        if (!distinctAudioContext) reasons.push('Sound Editor shares vm.runtime.audioEngine.audioContext instead of using a dedicated AudioContext');
        if (!editorCtxRunning) reasons.push(`Sound Editor AudioContext state is '${after.editorCtxState}', expected 'running'`);
        if (!editorTimeAdvancing) reasons.push(`Sound Editor AudioContext currentTime did not advance (delta=${after.editorTimeDelta})`);
        if (!vmRemainedSuspended) reasons.push(`VM AudioContext state changed to '${after.vmCtxStateAfter}' (expected 'suspended')`);
        if (diag.pageErrors.length > 0) reasons.push(`pageErrors: ${diag.pageErrors.join(' | ')}`);

        return makeResult(id, name, pass, {
            pauseBtnHit,
            vmBefore,
            after,
            pageErrors: diag.pageErrors,
            consoleErrors: diag.consoleErrors,
        }, reasons.join('; '));
    } finally {
        await context.close();
    }
}

// ============================================================================
// CHECK 2: Cross-Sprite copy_buffer Persistence
// ============================================================================

async function check2CrossSpriteCopyBuffer(browser, baseUrl, shotDir) {
    const id = 'b8_extra_2_cross_sprite_copy_buffer';
    const name = 'Cross-Sprite copy_buffer Persistence';
    const { context, page, diag } = await openEditorPage(browser, baseUrl, { locale: 'en' });
    try {
        // Add a 1.0s sound (22050 samples) to Sprite1, duplicate Sprite1 -> Sprite2 (so Sprite2 also has a 22050-sample sound)
        const toneWav = makeToneWav(22050, 22050, 440, 0.4);
        await addWavToEditingTarget(page, 'Clip1', toneWav);
        await waitForFrames(page, 4);

        const sprites = await page.evaluate(async () => {
            const s1 = window.vm.editingTarget;
            await window.vm.duplicateSprite(s1.id);
            const s2 = window.vm.editingTarget;
            window.vm.setEditingTarget(s1.id);
            return {
                sprite1Id: s1.id,
                sprite1Name: s1.getName(),
                sprite2Id: s2.id,
                sprite2Name: s2.getName(),
                sprite1InitialSamples: s1.sprite.sounds[0]?.sampleCount ?? 0,
                sprite2InitialSamples: s2.sprite.sounds[0]?.sampleCount ?? 0,
            };
        });
        await waitForFrames(page, 6);
        await page.waitForTimeout(300);

        // Open Sounds tab on Sprite1
        await page.mouse.click(COORDS.tabSoundsLtr.x, COORDS.tabSoundsLtr.y);
        await waitForFrames(page, 6);
        await page.waitForTimeout(450);

        // Drag-select [0.25, 0.75] on Sprite1's waveform
        const yWave = COORDS.waveInnerLtr.y + COORDS.waveInnerLtr.h * 0.5;
        await page.mouse.move(318, yWave);
        await page.mouse.down();
        await page.mouse.move(615, yWave, { steps: 10 });
        await page.mouse.up();
        await waitForFrames(page, 4);
        await page.waitForTimeout(150);

        // Click Copy on Sprite1
        await page.mouse.click(COORDS.copyBtn.x, COORDS.copyBtn.y);
        await waitForFrames(page, 4);
        await page.waitForTimeout(200);

        // Switch to Sprite2 via Sprite Pane UI click
        const s2Pos = COORDS.spriteItem(1);
        await page.mouse.click(s2Pos.x, s2Pos.y);
        await waitForFrames(page, 6);
        await page.waitForTimeout(450);

        let activeAfterClick = await page.evaluate(() => ({
            id: window.vm.editingTarget?.id,
            name: window.vm.editingTarget?.getName(),
        }));
        const sprite2UiClickHit = activeAfterClick.id === sprites.sprite2Id;
        if (!sprite2UiClickHit) {
            await page.evaluate(targetId => window.vm.setEditingTarget(targetId), sprites.sprite2Id);
            await waitForFrames(page, 6);
            await page.waitForTimeout(450);
            activeAfterClick = await page.evaluate(() => ({
                id: window.vm.editingTarget?.id,
                name: window.vm.editingTarget?.getName(),
            }));
        }

        const beforePaste = await readEditingSounds(page);
        const sprite2SamplesBefore = beforePaste.sounds[0]?.sampleCount ?? 0;
        const prevAssetId = beforePaste.sounds[0]?.assetId ?? null;

        // Click Paste on Sprite2
        await page.mouse.click(COORDS.pasteBtn.x, COORDS.pasteBtn.y);
        await waitForSoundAssetChange(page, 0, prevAssetId, 1500);
        await waitForFrames(page, 4);
        await page.waitForTimeout(250);

        if (shotDir) {
            await capturePng(page, join(shotDir, 'check2-after-cross-sprite-paste.png'));
        }

        const afterPaste = await readEditingSounds(page);
        const sprite2SamplesAfter = afterPaste.sounds[0]?.sampleCount ?? 0;
        const sampleIncrease = sprite2SamplesAfter - sprite2SamplesBefore;

        const pass =
            sprite2UiClickHit &&
            activeAfterClick.id === sprites.sprite2Id &&
            sprite2SamplesBefore > 0 &&
            sprite2SamplesAfter > sprite2SamplesBefore &&
            sampleIncrease >= 5000 &&
            diag.pageErrors.length === 0;

        const reasons = [];
        if (!sprite2UiClickHit) reasons.push(`Sprite2 UI click missed (active=${activeAfterClick.name})`);
        if (sprite2SamplesAfter <= sprite2SamplesBefore) {
            reasons.push(`Sprite2 sampleCount did not increase after Paste (before=${sprite2SamplesBefore}, after=${sprite2SamplesAfter}; copy_buffer likely cleared on sprite switch)`);
        } else if (sampleIncrease < 5000) {
            reasons.push(`Unexpectedly small paste delta (${sampleIncrease} samples)`);
        }
        if (diag.pageErrors.length > 0) reasons.push(`pageErrors: ${diag.pageErrors.join(' | ')}`);

        return makeResult(id, name, pass, {
            sprites,
            sprite2UiClickHit,
            activeTargetOnPaste: activeAfterClick,
            sprite2SamplesBefore,
            sprite2SamplesAfter,
            sampleIncrease,
            pageErrors: diag.pageErrors,
            consoleErrors: diag.consoleErrors,
        }, reasons.join('; '));
    } finally {
        await context.close();
    }
}

// ============================================================================
// CHECK 3: Auto-Select Newly Added Sound & Sound Name Escape Cancel
// ============================================================================

async function check3AutoSelectAndEscapeCancel(browser, baseUrl, shotDir) {
    const id = 'b8_extra_3_autoselect_and_escape_cancel';
    const name = 'Auto-Select Newly Added Sound & Sound Name Escape Cancel';
    const mockLibWav = makeToneWav(22050, 22050, 523.25, 0.45); // 1.0s
    const { context, page, diag } = await openEditorPage(browser, baseUrl, {
        locale: 'en',
        mockSoundLibraryWav: mockLibWav,
    });
    try {
        // Add asymmetric sound 0 ("Meow") so Reverse reliably mutates its assetId
        const s0Samples = new Float32Array(22050);
        for (let i = 0; i < s0Samples.length; i++) {
            const env = i < 11025 ? 0.5 : 0.1;
            s0Samples[i] = env * Math.sin(2 * Math.PI * 330 * i / 22050);
        }
        await addWavToEditingTarget(page, 'Meow', encodeWavMono16(s0Samples, 22050));
        await waitForFrames(page, 4);

        // Open Sounds tab
        await page.mouse.click(COORDS.tabSoundsLtr.x, COORDS.tabSoundsLtr.y);
        await waitForFrames(page, 6);
        await page.waitForTimeout(450);

        // Open Sound Library modal
        await page.mouse.click(COORDS.addSoundBtn.x, COORDS.addSoundBtn.y);
        await waitForFrames(page, 6);
        await page.waitForTimeout(400);

        if (shotDir) {
            await capturePng(page, join(shotDir, 'check3-sound-library-open.png'));
        }

        // Click card 0 name/bottom area (avoids top-right play circle) to add 2nd sound
        await page.mouse.click(COORDS.libraryCard0Select.x, COORDS.libraryCard0Select.y);
        const added = await page.waitForFunction(
            () => (window.vm.editingTarget?.sprite?.sounds?.length ?? 0) >= 2,
            null,
            { timeout: 6000 }
        ).then(() => true).catch(() => false);

        await waitForFrames(page, 6);
        await page.waitForTimeout(500);

        // 3A. Verify auto-selection of index 1 by clicking Reverse and observing which sound's assetId mutates
        const beforeReverse = await readEditingSounds(page);
        const preAssets = beforeReverse.sounds.map(s => s.assetId);

        // Replace sound 1 samples? No — mockLibWav is symmetric cosine! Wait: cos(2*pi*f*i/r) reversed might still differ slightly,
        // OR better: make mockLibWav ASYMMETRIC! Let's check: we can click Fade out (always mutates any nonzero sound!)
        // Using Fade out guarantees the selected sound's assetId ALWAYS changes regardless of waveform symmetry!
        await page.mouse.click(COORDS.effects.FadeOut.x, COORDS.effects.FadeOut.y);
        const deadline = Date.now() + 3000;
        let mutatedIndex = -1;
        while (Date.now() < deadline) {
            const cur = await readEditingSounds(page);
            mutatedIndex = preAssets.findIndex((a, idx) => cur.sounds[idx] && cur.sounds[idx].assetId !== a);
            if (mutatedIndex !== -1) break;
            await page.waitForTimeout(50);
        }
        await waitForFrames(page, 4);
        await page.waitForTimeout(150);
        // Stop playback started by applying Fade out
        await page.mouse.click(COORDS.playBtn.x, COORDS.playBtn.y);
        await page.waitForTimeout(100);

        const autoSelectedIndex1 = added && mutatedIndex === 1;

        // 3B. Sound Name input: type "ShouldCancel" and press Escape -> verify VM sound name is UNCHANGED
        const beforeEsc = await readEditingSounds(page);
        const namesBeforeEsc = beforeEsc.sounds.map(s => s.name);

        await page.mouse.click(COORDS.nameInput.x, COORDS.nameInput.y);
        await waitForFrames(page, 4);
        await page.waitForTimeout(120);
        const modKey = process.platform === 'darwin' ? 'Meta' : 'Control';
        await page.keyboard.press(`${modKey}+a`);
        await page.keyboard.press('Backspace');
        await page.keyboard.insertText('ShouldCancel');
        await waitForFrames(page, 4);
        await page.waitForTimeout(150);

        await page.keyboard.press('Escape');
        await waitForFrames(page, 6);
        await page.waitForTimeout(300);

        // Also click neutral area to ensure subsequent blur doesn't commit "ShouldCancel"
        await page.mouse.click(COORDS.neutralArea.x, COORDS.neutralArea.y);
        await waitForFrames(page, 4);
        await page.waitForTimeout(250);

        if (shotDir) {
            await capturePng(page, join(shotDir, 'check3-after-escape-cancel.png'));
        }

        const afterEsc = await readEditingSounds(page);
        const namesAfterEsc = afterEsc.sounds.map(s => s.name);
        const escapeCanceled =
            namesAfterEsc.length === namesBeforeEsc.length &&
            namesAfterEsc.every((n, i) => n === namesBeforeEsc[i]) &&
            !namesAfterEsc.includes('ShouldCancel');

        const pass = added && autoSelectedIndex1 && escapeCanceled && diag.pageErrors.length === 0;

        const reasons = [];
        if (!added) reasons.push('Failed to add 2nd sound from Sound Library');
        if (!autoSelectedIndex1) reasons.push(`Newly added sound was NOT auto-selected (mutatedIndex=${mutatedIndex}, expected 1)`);
        if (!escapeCanceled) reasons.push(`Escape in Sound Name input did NOT cancel rename (before=${JSON.stringify(namesBeforeEsc)}, after=${JSON.stringify(namesAfterEsc)})`);
        if (diag.pageErrors.length > 0) reasons.push(`pageErrors: ${diag.pageErrors.join(' | ')}`);

        return makeResult(id, name, pass, {
            soundCountAfterAdd: beforeReverse.sounds.length,
            mutatedIndex,
            autoSelectedIndex1,
            namesBeforeEsc,
            namesAfterEsc,
            escapeCanceled,
            pageErrors: diag.pageErrors,
            consoleErrors: diag.consoleErrors,
        }, reasons.join('; '));
    } finally {
        await context.close();
    }
}

// ============================================================================
// CHECK 4: Stop playSoundPreview on StopAll & loadProject
// ============================================================================

async function check4StopPreviewOnStopAllAndLoadProject(browser, baseUrl, shotDir) {
    const id = 'b8_extra_4_stop_preview_on_stopall_and_loadproject';
    const name = 'Stop playSoundPreview on StopAll & loadProject';
    // 4.0-second mock WAV so preview never finishes naturally before StopAll / loadProject
    const longPreviewWav = makeToneWav(22050, 88200, 392, 0.35);
    const { context, page, diag } = await openEditorPage(browser, baseUrl, {
        locale: 'en',
        mockSoundLibraryWav: longPreviewWav,
    });
    try {
        // Switch to Sounds tab and open Sound Library
        await page.mouse.click(COORDS.tabSoundsLtr.x, COORDS.tabSoundsLtr.y);
        await waitForFrames(page, 4);
        await page.mouse.click(COORDS.addSoundBtn.x, COORDS.addSoundBtn.y);
        await waitForFrames(page, 6);
        await page.waitForTimeout(450);

        // --- 4A: Sound Library hover preview -> StopAll ---
        await page.evaluate(() => { window.__b8Audio.events.length = 0; });
        await page.mouse.move(COORDS.libraryCard0Image.x, COORDS.libraryCard0Image.y);
        const startA = await page.waitForFunction(() => {
            const ev = window.__b8Audio.events.find(e => e.type === 'start' && (e.bufDur ?? 0) >= 3.0);
            return ev || null;
        }, null, { timeout: 6000 }).then(h => h.jsonValue()).catch(() => null);

        if (shotDir) {
            await capturePng(page, join(shotDir, 'check4-library-hover-preview.png'));
        }

        let stoppedOnStopAll = false;
        let eventsAfterStopAll = [];
        if (startA) {
            // Dispatch StopAll while hover preview is actively playing (modal remains open)
            await page.evaluate(() => {
                window.rustwarpHost.send(JSON.stringify({ type: 'stopAll' }));
            });
            await page.waitForTimeout(350);
            eventsAfterStopAll = await page.evaluate(() => window.__b8Audio.events.slice());
            stoppedOnStopAll = eventsAfterStopAll.some(e => e.type === 'stop' && e.id === startA.id);
        }

        // --- 4B: Sound Library hover preview -> loadProject ---
        await page.evaluate(() => { window.__b8Audio.events.length = 0; });
        // Move to card 1 image so a fresh hover preview starts
        await page.mouse.move(COORDS.libraryCard1Image.x, COORDS.libraryCard1Image.y);
        const startB = await page.waitForFunction(() => {
            const ev = window.__b8Audio.events.find(e => e.type === 'start' && (e.bufDur ?? 0) >= 3.0);
            return ev || null;
        }, null, { timeout: 6000 }).then(h => h.jsonValue()).catch(() => null);

        let stoppedOnLoadProject = false;
        let eventsAfterLoadProject = [];
        if (startB) {
            // Trigger loadProject while hover preview is actively playing
            await page.evaluate(() => {
                window.rustwarpHost.send(JSON.stringify({ type: 'raw', method: 'loadDefaultProject', args_json: '[]' }));
            });
            await page.waitForTimeout(600);
            eventsAfterLoadProject = await page.evaluate(() => window.__b8Audio.events.slice());
            stoppedOnLoadProject = eventsAfterLoadProject.some(e => e.type === 'stop' && e.id === startB.id);
        }

        const pass =
            Boolean(startA) &&
            stoppedOnStopAll &&
            Boolean(startB) &&
            stoppedOnLoadProject &&
            diag.pageErrors.length === 0;

        const reasons = [];
        if (!startA) reasons.push('Sound Library hover preview (card 0) did not start AudioBufferSourceNode');
        if (startA && !stoppedOnStopAll) reasons.push(`StopAll did NOT call AudioBufferSourceNode.stop() on active preview id=${startA.id}`);
        if (!startB) reasons.push('Sound Library hover preview (card 1) did not start AudioBufferSourceNode');
        if (startB && !stoppedOnLoadProject) reasons.push(`loadProject did NOT call AudioBufferSourceNode.stop() on active preview id=${startB.id}`);
        if (diag.pageErrors.length > 0) reasons.push(`pageErrors: ${diag.pageErrors.join(' | ')}`);

        return makeResult(id, name, pass, {
            previewA: startA,
            stoppedOnStopAll,
            eventsAfterStopAll,
            previewB: startB,
            stoppedOnLoadProject,
            eventsAfterLoadProject,
            pageErrors: diag.pageErrors,
            consoleErrors: diag.consoleErrors,
        }, reasons.join('; '));
    } finally {
        await context.close();
    }
}

// ============================================================================
// CHECK 5: Echo +128-frame WebAudio Quantum & f64 Trim Right-Edge Precision
// ============================================================================

async function check5EchoQuantumAndTrimEdge(browser, baseUrl, shotDir) {
    const id = 'b8_extra_5_echo_quantum_and_f64_trim_edge';
    const name = 'Echo +128-frame WebAudio Quantum & f64 Trim Right-Edge Precision';
    const { context, page, diag } = await openEditorPage(browser, baseUrl, { locale: 'en' });
    try {
        // 47600 = 80 * 595 samples @ 44100Hz (~1.0794s), cosine centered so sample 35680 == +0.50!
        // Dragging integer CSS pixels x=318 -> x=615 on waveInner(x=169, w=595) yields
        // trimStart = 149/595 (~0.25042), trimEnd = 446/595 (~0.74958).
        // In f64: adjustedEnd = 35680/44100 exactly; in f32: adjustedEnd = 35680.000708/44100 -> 0.50 spike at sample 35680!
        const RATE = 44100;
        const LEN = 47600;
        const EDGE_IDX = 35680;
        const testWav = makeToneWav(RATE, LEN, 220, 0.5, EDGE_IDX);

        // --- 5A: Echo (+128-frame WebAudio feedback cycle quantum) ---
        await addWavToEditingTarget(page, 'EchoTest', testWav);
        await waitForFrames(page, 4);
        await page.mouse.click(COORDS.tabSoundsLtr.x, COORDS.tabSoundsLtr.y);
        await waitForFrames(page, 6);
        await page.waitForTimeout(450);

        const echoBefore = await readEditingSounds(page, { includeSamples: true, sampleIdx: 0 });
        await page.mouse.click(COORDS.effects.Echo.x, COORDS.effects.Echo.y);
        const echoChanged = await waitForSoundAssetChange(page, 0, echoBefore.sounds[0].assetId, 4000);
        await page.mouse.click(COORDS.playBtn.x, COORDS.playBtn.y); // stop preview playback
        const echoAfter = await readEditingSounds(page, { includeSamples: true, sampleIdx: 0 });

        // Compute exact reference via Chromium's OfflineAudioContext (matching scratch-gui EchoEffect)
        const echoParity = await page.evaluate(async ({ inputSamples, rwSamples, sampleRate }) => {
            const len = inputSamples.length;
            const totalSamples = Math.max(len, Math.floor((len / sampleRate + 0.75) * sampleRate));
            const ctx = new OfflineAudioContext(1, totalSamples, sampleRate);
            const buf = ctx.createBuffer(1, len, sampleRate);
            buf.getChannelData(0).set(inputSamples);

            const src = ctx.createBufferSource();
            src.buffer = buf;

            const input = ctx.createGain();
            const output = ctx.createGain();
            const effectInput = ctx.createGain();
            effectInput.gain.value = 0;
            effectInput.gain.setValueAtTime(0.75, 0);
            effectInput.gain.setValueAtTime(0, len / sampleRate);

            const delay = ctx.createDelay(1);
            delay.delayTime.value = 0.25;
            const decay = ctx.createGain();
            decay.gain.value = 0.3;

            const compressor = ctx.createDynamicsCompressor();
            compressor.threshold.value = -5;
            compressor.knee.value = 15;
            compressor.ratio.value = 12;
            compressor.attack.value = 0;
            compressor.release.value = 0.25;

            src.connect(input);
            input.connect(effectInput);
            effectInput.connect(delay);
            delay.connect(compressor);
            input.connect(compressor);
            delay.connect(decay);
            decay.connect(delay);
            compressor.connect(output);
            output.connect(ctx.destination);
            src.start();

            const rendered = await ctx.startRendering();
            const ref = rendered.getChannelData(0);
            const n = Math.min(ref.length, rwSamples.length);
            let maxAbsDiff = 0;
            let maxDiffIdx = -1;
            let sumSq = 0;
            let countGt1e2 = 0;
            for (let i = 0; i < n; i++) {
                const d = Math.abs(rwSamples[i] - ref[i]);
                if (d > maxAbsDiff) {
                    maxAbsDiff = d;
                    maxDiffIdx = i;
                }
                if (d > 0.01) countGt1e2++;
                sumSq += d * d;
            }
            return {
                refLen: ref.length,
                rwLen: rwSamples.length,
                lengthMatch: ref.length === rwSamples.length,
                maxAbsDiff: +maxAbsDiff.toFixed(6),
                maxDiffIdx,
                rmse: +(n > 0 ? Math.sqrt(sumSq / n) : 0).toFixed(6),
                samplesDiffGt1e2: countGt1e2,
            };
        }, {
            inputSamples: echoBefore.sounds[0].samples,
            rwSamples: echoAfter.sounds[0].samples,
            sampleRate: echoBefore.sounds[0].bufRate,
        });

        // --- 5B: Partial Fade out [0.25, 0.75] (f64 trim right-edge precision, zero 0.50 spike) ---
        await addWavToEditingTarget(page, 'FadeEdgeTest', testWav);
        await waitForFrames(page, 4);
        // Explicitly select sound index 1 in the sound list (so test doesn't depend on Check 3's auto-select!)
        await page.mouse.click(76, 141 + 96);
        await waitForFrames(page, 6);
        await page.waitForTimeout(450);

        const fadeBefore = await readEditingSounds(page, { includeSamples: true, sampleIdx: 1 });
        const yWave = COORDS.waveInnerLtr.y + COORDS.waveInnerLtr.h * 0.5;
        // Exact integer pixel drag on waveInner(x=169, w=595): x0=318 (149/595), x1=615 (446/595)
        await page.mouse.move(318, yWave);
        await page.mouse.down();
        await page.mouse.move(615, yWave, { steps: 10 });
        await page.mouse.up();
        await waitForFrames(page, 4);
        await page.waitForTimeout(150);

        if (shotDir) {
            await capturePng(page, join(shotDir, 'check5-partial-selection.png'));
        }

        await page.mouse.click(COORDS.effects.FadeOut.x, COORDS.effects.FadeOut.y);
        const fadeChanged = await waitForSoundAssetChange(page, 1, fadeBefore.sounds[1].assetId, 4000);
        await page.mouse.click(COORDS.playBtn.x, COORDS.playBtn.y); // stop preview playback
        const fadeAfter = await readEditingSounds(page, { includeSamples: true, sampleIdx: 1 });

        const fadeParity = await page.evaluate(async ({ inputSamples, rwSamples, sampleRate, edgeIdx }) => {
            const len = inputSamples.length;
            const trimStart = 149 / 595;
            const trimEnd = 446 / 595;
            const trimStartSec = (trimStart * len) / sampleRate;
            const trimEndSec = (trimEnd * len) / sampleRate;
            const affected = Math.floor((trimEndSec - trimStartSec) * sampleRate);
            const adjStartSec = trimStartSec;
            const adjEndSec = trimStartSec + affected / sampleRate;

            const ctx = new OfflineAudioContext(1, len, sampleRate);
            const buf = ctx.createBuffer(1, len, sampleRate);
            buf.getChannelData(0).set(inputSamples);
            const src = ctx.createBufferSource();
            src.buffer = buf;

            const gain = ctx.createGain();
            gain.gain.setValueAtTime(1, 0);
            gain.gain.setValueAtTime(1, adjStartSec);
            gain.gain.linearRampToValueAtTime(0, adjEndSec);
            gain.gain.setValueAtTime(1, adjEndSec);

            src.connect(gain);
            gain.connect(ctx.destination);
            src.start();

            const rendered = await ctx.startRendering();
            const ref = rendered.getChannelData(0);
            const n = Math.min(ref.length, rwSamples.length);
            let maxAbsDiff = 0;
            let maxDiffIdx = -1;
            let sumSq = 0;
            const edgeWindow = [];
            for (let i = 0; i < n; i++) {
                const d = Math.abs(rwSamples[i] - ref[i]);
                if (d > maxAbsDiff) {
                    maxAbsDiff = d;
                    maxDiffIdx = i;
                }
                sumSq += d * d;
                if (Math.abs(i - edgeIdx) <= 2) {
                    edgeWindow.push({
                        i,
                        rw: +rwSamples[i].toFixed(6),
                        ref: +ref[i].toFixed(6),
                        diff: +d.toFixed(6),
                    });
                }
            }
            const rightEdgeDiff = Math.abs(rwSamples[edgeIdx] - ref[edgeIdx]);
            return {
                refLen: ref.length,
                rwLen: rwSamples.length,
                lengthMatch: ref.length === rwSamples.length,
                maxAbsDiff: +maxAbsDiff.toFixed(6),
                maxDiffIdx,
                rmse: +(n > 0 ? Math.sqrt(sumSq / n) : 0).toFixed(6),
                rightEdgeIdx: edgeIdx,
                rightEdgeDiff: +rightEdgeDiff.toFixed(6),
                edgeWindow,
            };
        }, {
            inputSamples: fadeBefore.sounds[1].samples,
            rwSamples: fadeAfter.sounds[1].samples,
            sampleRate: fadeBefore.sounds[1].bufRate,
            edgeIdx: Math.round((446 / 595) * fadeBefore.sounds[1].bufLen),
        });

        const echoPass = Boolean(echoChanged) && echoParity.lengthMatch && echoParity.maxAbsDiff < 0.005 && echoParity.rmse < 0.001;
        const fadePass = Boolean(fadeChanged) && fadeParity.lengthMatch && fadeParity.maxAbsDiff < 0.002 && fadeParity.rightEdgeDiff < 0.002;
        const pass = echoPass && fadePass && diag.pageErrors.length === 0;

        const reasons = [];
        if (!echoPass) {
            reasons.push(`Echo parity failed vs OfflineAudioContext (maxAbsDiff=${echoParity.maxAbsDiff}, rmse=${echoParity.rmse}, lenMatch=${echoParity.lengthMatch})`);
        }
        if (!fadePass) {
            reasons.push(`Partial Fade out [0.25, 0.75] parity failed (maxAbsDiff=${fadeParity.maxAbsDiff} at idx=${fadeParity.maxDiffIdx}, rightEdgeDiff=${fadeParity.rightEdgeDiff})`);
        }
        if (diag.pageErrors.length > 0) reasons.push(`pageErrors: ${diag.pageErrors.join(' | ')}`);

        return makeResult(id, name, pass, {
            echoChanged: Boolean(echoChanged),
            echoParity,
            echoPass,
            fadeChanged: Boolean(fadeChanged),
            fadeParity,
            fadePass,
            pageErrors: diag.pageErrors,
            consoleErrors: diag.consoleErrors,
        }, reasons.join('; '));
    } finally {
        await context.close();
    }
}

// ============================================================================
// CHECK 6: Multi-Locale Sound Editor (ja, de, ar RTL)
// ============================================================================

const EXPECTED_EFFECT_LABELS = {
    ja: ['速く', '遅く', '大きく', '小さく', 'ミュート', 'フェードイン', 'フェードアウト', '逆向き', 'ロボット', 'エコー'],
    de: ['Schneller', 'Langsamer', 'Lauter', 'Leiser', 'Stummschalten', 'Einblenden', 'Ausblenden', 'Umkehren', 'Roboter', 'Echo'],
    ar: ['تسريع', 'إبطاء', 'أعلى', 'أخفض', 'كتم', 'تصاعد', 'تلاشي', 'عكس', 'روبوت', 'صدى'],
};

function analyzeEffectRowLabels(png, rtl, paintedLabelWidths) {
    const x0 = rtl ? 575 : 228;
    const x1 = rtl ? 1118 : 770;
    const yScanTop = 384;
    const yScanBot = 480;

    // 1. Detect icon rows via purple/accent pixels (theme.looks_secondary = #CF63CF)
    const rowHasIcon = [];
    for (let y = yScanTop; y < yScanBot; y++) {
        let count = 0;
        for (let x = x0; x < x1; x++) {
            const idx = (y * png.width + x) * 4;
            const r = png.data[idx], g = png.data[idx + 1], b = png.data[idx + 2];
            if (r > 150 && b > 150 && g < 165) count++;
        }
        rowHasIcon.push(count >= 6);
    }

    const iconBands = [];
    let inBand = false;
    let bandStart = 0;
    for (let i = 0; i < rowHasIcon.length; i++) {
        if (rowHasIcon[i] && !inBand) {
            inBand = true;
            bandStart = yScanTop + i;
        } else if (!rowHasIcon[i] && inBand) {
            inBand = false;
            const bandEnd = yScanTop + i - 1;
            if (bandEnd - bandStart >= 8) {
                iconBands.push({ y0: bandStart, y1: bandEnd });
            }
        }
    }
    if (inBand) {
        const bandEnd = yScanBot - 1;
        if (bandEnd - bandStart >= 8) iconBands.push({ y0: bandStart, y1: bandEnd });
    }

    const rows = [];
    let globalEffectIdx = 0;
    const totalIconsFound = [];

    for (let rIdx = 0; rIdx < iconBands.length; rIdx++) {
        const band = iconBands[rIdx];
        const colHasAccent = new Uint8Array(png.width);
        for (let x = x0; x < x1; x++) {
            for (let y = band.y0; y <= band.y1; y++) {
                const idx = (y * png.width + x) * 4;
                const r = png.data[idx], g = png.data[idx + 1], b = png.data[idx + 2];
                if (r > 150 && b > 150 && g < 165) {
                    colHasAccent[x] = 1;
                    break;
                }
            }
        }
        const centers = [];
        // Bridge narrow internal gaps (<= 8px) inside a single 20px icon (e.g. Louder speaker + sound arcs)
        const bridged = new Uint8Array(colHasAccent);
        for (let x = x0; x < x1; x++) {
            if (!bridged[x]) {
                let left = x - 1;
                while (left >= x0 && !colHasAccent[left] && x - left <= 8) left--;
                let right = x + 1;
                while (right < x1 && !colHasAccent[right] && right - x <= 8) right++;
                if (left >= x0 && right < x1 && colHasAccent[left] && colHasAccent[right] && (right - left) <= 9) {
                    bridged[x] = 1;
                }
            }
        }
        let inRun = false;
        let runStart = 0;
        for (let x = x0; x <= x1; x++) {
            if (bridged[x] && !inRun) {
                inRun = true;
                runStart = x;
            } else if (!bridged[x] && inRun) {
                inRun = false;
                if (x - runStart >= 5) {
                    centers.push((runStart + x - 1) / 2);
                }
            }
        }
        totalIconsFound.push(centers.length);

        // Scan text label band right beneath this icon band
        const textY0 = band.y1 + 2;
        const textY1 = Math.min(png.height - 1, band.y1 + 17);
        const textCol = new Uint8Array(png.width);
        for (let x = x0; x < x1; x++) {
            for (let y = textY0; y <= textY1; y++) {
                const idx = (y * png.width + x) * 4;
                const r = png.data[idx], g = png.data[idx + 1], b = png.data[idx + 2];
                // Dark neutral text on pure white background
                if (r < 235 && g < 235 && b < 235 && Math.abs(r - g) < 35 && Math.abs(g - b) < 35) {
                    textCol[x] = 1;
                    break;
                }
            }
        }

        // Order of labels in this row: LTR goes left->right, RTL goes right->left
        const rowCount = centers.length;
        const rowLabels = [];
        for (let i = 0; i < rowCount; i++) {
            const logicalIdx = rtl ? (globalEffectIdx + (rowCount - 1 - i)) : (globalEffectIdx + i);
            const info = paintedLabelWidths[logicalIdx] || { text: `#${logicalIdx}`, maxLineWidth: 0, wrapped: false };
            rowLabels.push({ cx: +centers[i].toFixed(1), ...info });
        }
        globalEffectIdx += rowCount;

        const pairs = [];
        for (let i = 0; i + 1 < rowLabels.length; i++) {
            const a = rowLabels[i];
            const b = rowLabels[i + 1];
            const rightEdgeA = a.cx + a.maxLineWidth / 2;
            const leftEdgeB = b.cx - b.maxLineWidth / 2;
            const geometricGapPx = +(leftEdgeB - rightEdgeA).toFixed(2);

            // Pixel white gap right around the geometric midpoint boundary
            const boundaryX = Math.round((rightEdgeA + leftEdgeB) / 2);
            const winLo = Math.max(Math.round(a.cx), boundaryX - 7);
            const winHi = Math.min(Math.round(b.cx), boundaryX + 7);
            let maxWhiteGapInBoundary = 0;
            let curWhite = 0;
            for (let x = winLo; x <= winHi; x++) {
                if (!textCol[x]) {
                    curWhite++;
                    if (curWhite > maxWhiteGapInBoundary) maxWhiteGapInBoundary = curWhite;
                } else {
                    curWhite = 0;
                }
            }

            // Detect merged solid-ink collision spanning the exact boundary column
            let mergedInkSpan = 0;
            if (textCol[boundaryX]) {
                let l = boundaryX, r = boundaryX;
                while (l > x0 && textCol[l - 1]) l--;
                while (r < x1 && textCol[r + 1]) r++;
                mergedInkSpan = r - l + 1;
            }

            const overlaps = geometricGapPx < 1.0 || maxWhiteGapInBoundary < 2;
            pairs.push({
                left: a.text,
                right: b.text,
                cxA: a.cx,
                cxB: b.cx,
                widthA: +a.maxLineWidth.toFixed(1),
                widthB: +b.maxLineWidth.toFixed(1),
                geometricGapPx,
                boundaryX,
                maxWhiteGapInBoundary,
                mergedInkSpan,
                overlaps,
            });
        }

        rows.push({ rowIndex: rIdx, iconBand: band, textBand: { y0: textY0, y1: textY1 }, labels: rowLabels, pairs });
    }

    const allPairs = rows.flatMap(r => r.pairs);
    const overlappingPairs = allPairs.filter(p => p.overlaps);
    const totalIcons = totalIconsFound.reduce((a, b) => a + b, 0);

    return {
        totalIcons,
        rowCounts: totalIconsFound,
        rows,
        overlappingPairs,
        zeroOverlap: totalIcons === 10 && overlappingPairs.length === 0,
    };
}

function findDarkInkBbox(png, rect) {
    const x0 = Math.max(0, Math.floor(rect.x));
    const y0 = Math.max(0, Math.floor(rect.y));
    const x1 = Math.min(png.width, Math.ceil(rect.x + rect.w));
    const y1 = Math.min(png.height, Math.ceil(rect.y + rect.h));
    let minX = Infinity, minY = Infinity, maxX = -1, maxY = -1, count = 0;
    for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
            const idx = (y * png.width + x) * 4;
            const r = png.data[idx], g = png.data[idx + 1], b = png.data[idx + 2];
            if (r < 180 && g < 180 && b < 180) {
                count++;
                if (x < minX) minX = x;
                if (y < minY) minY = y;
                if (x > maxX) maxX = x;
                if (y > maxY) maxY = y;
            }
        }
    }
    return count > 0 ? { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1, count } : null;
}

async function check6MultiLocaleAndRtlDuration(browser, baseUrl, shotDir) {
    const id = 'b8_extra_6_multilocale_labels_and_rtl_duration';
    const name = 'Multi-Locale Sound Editor (ja, de, ar RTL): Zero Label Overlap & RTL Duration Order';
    const wav2s = makeToneWav(22050, 44100, 440, 0.4); // exact 2.00s -> "00:00.00 / 00:02.00"

    const localeResults = {};
    const allErrors = [];

    for (const locale of ['ja', 'de', 'ar']) {
        const rtl = locale === 'ar';
        const { context, page, diag } = await openEditorPage(browser, baseUrl, { locale });
        try {
            await addWavToEditingTarget(page, 'Meow', wav2s);
            await waitForFrames(page, 4);

            // Clear text telemetry right before opening Sounds tab so we capture Sound Editor's exact fillText calls
            await page.evaluate(() => { window.__b8Text.fillTexts.length = 0; });

            const tabPos = rtl ? COORDS.tabSoundsRtl : COORDS.tabSoundsLtr;
            await page.mouse.click(tabPos.x, tabPos.y);
            await waitForFrames(page, 8);
            await page.waitForTimeout(550);

            const pngInitial = await capturePng(page, shotDir ? join(shotDir, `check6-${locale}-initial.png`) : null);

            // Match each expected effect label against actual 10px fillText calls (handles wrapped multi-line labels too!)
            const expectedLabels = EXPECTED_EFFECT_LABELS[locale];
            const paintedLabelWidths = await page.evaluate(labels => {
                const fills = window.__b8Text.fillTexts.filter(f => /\b10px\b/.test(f.font));
                const canvas = document.createElement('canvas');
                const ctx = canvas.getContext('2d');
                ctx.font = '10px "Helvetica Neue", Helvetica, Arial, sans-serif';
                return labels.map(label => {
                    // Check exact single-line draw first
                    const exact = fills.find(f => f.text === label);
                    if (exact) {
                        return { text: label, maxLineWidth: exact.width, wrapped: false, lines: [exact.text] };
                    }
                    // Otherwise check if label was wrapped into multiple fillText lines (prefix + suffix)
                    const pieces = fills.filter(f => f.text.length > 0 && label.includes(f.text));
                    if (pieces.length >= 2) {
                        const uniqueLines = [];
                        const seen = new Set();
                        for (const p of pieces) {
                            if (!seen.has(p.text)) {
                                seen.add(p.text);
                                uniqueLines.push(p);
                            }
                        }
                        const maxW = Math.max(...uniqueLines.map(p => p.width));
                        return {
                            text: label,
                            maxLineWidth: maxW,
                            wrapped: true,
                            lines: uniqueLines.map(p => p.text),
                        };
                    }
                    // Fallback: direct Canvas2D measurement
                    return { text: label, maxLineWidth: ctx.measureText(label).width, wrapped: false, lines: [label] };
                });
            }, expectedLabels);

            const labelAnalysis = analyzeEffectRowLabels(pngInitial, rtl, paintedLabelWidths);

            let rtlDurationCheck = null;
            if (rtl) {
                // Verify RTL duration order via pixel-diff ground truth:
                // Initially: current = 00:00.00, total = 00:02.00.
                // Drag-select [0.0, 0.5] -> current stays 00:00.00, total changes to 00:01.00!
                // In correct RTL ("00:02.00 / 00:00.00" -> "00:01.00 / 00:00.00"), ONLY the LEFT half changes!
                // In broken LTR ("00:00.00 / 00:02.00" -> "00:00.00 / 00:01.00"), ONLY the RIGHT half changes!
                const durBbox = findDarkInkBbox(pngInitial, { x: 920, y: 478, w: 205, h: 42 });

                const yWave = COORDS.waveInnerRtl.y + COORDS.waveInnerRtl.h * 0.5;
                await page.mouse.move(COORDS.waveInnerRtl.x + 2, yWave);
                await page.mouse.down();
                await page.mouse.move(COORDS.waveInnerRtl.x + Math.round(COORDS.waveInnerRtl.w * 0.5), yWave, { steps: 10 });
                await page.mouse.up();
                await waitForFrames(page, 6);
                await page.waitForTimeout(250);

                const pngTrimmed = await capturePng(page, shotDir ? join(shotDir, 'check6-ar-trimmed-duration.png') : null);

                const durationTexts = await page.evaluate(() =>
                    window.__b8Text.fillTexts
                        .filter(f => /\d{2}:\d{2}\.\d{2}/.test(f.text))
                        .slice(-6)
                );

                let leftHalfChanged = 0;
                let rightHalfChanged = 0;
                if (durBbox) {
                    const halfW = Math.floor(durBbox.w / 2);
                    // Exclude a 4px margin around center slash
                    leftHalfChanged = diffRegion(pngInitial, pngTrimmed, {
                        x: durBbox.x,
                        y: durBbox.y - 2,
                        w: Math.max(1, halfW - 4),
                        h: durBbox.h + 4,
                    }).changed;
                    rightHalfChanged = diffRegion(pngInitial, pngTrimmed, {
                        x: durBbox.x + halfW + 4,
                        y: durBbox.y - 2,
                        w: Math.max(1, durBbox.w - halfW - 4),
                        h: durBbox.h + 4,
                    }).changed;
                }

                const rtlOrderCorrect = Boolean(durBbox) && leftHalfChanged >= 8 && rightHalfChanged === 0;
                rtlDurationCheck = {
                    durBbox,
                    leftHalfChanged,
                    rightHalfChanged,
                    durationTexts,
                    rtlOrderCorrect,
                };
            }

            if (diag.pageErrors.length > 0) allErrors.push(`${locale}: ${diag.pageErrors.join(' | ')}`);

            localeResults[locale] = {
                totalIcons: labelAnalysis.totalIcons,
                rowCounts: labelAnalysis.rowCounts,
                zeroOverlap: labelAnalysis.zeroOverlap,
                overlappingPairs: labelAnalysis.overlappingPairs,
                rtlDurationCheck,
                pageErrors: diag.pageErrors,
                consoleErrors: diag.consoleErrors,
            };
        } finally {
            await context.close();
        }
    }

    const jaOk = localeResults.ja?.zeroOverlap === true;
    const deOk = localeResults.de?.zeroOverlap === true;
    const arLabelsOk = localeResults.ar?.zeroOverlap === true;
    const arDurationOk = localeResults.ar?.rtlDurationCheck?.rtlOrderCorrect === true;

    const pass = jaOk && deOk && arLabelsOk && arDurationOk && allErrors.length === 0;

    const reasons = [];
    if (!jaOk) reasons.push(`ja effect label overlap: ${JSON.stringify(localeResults.ja?.overlappingPairs)}`);
    if (!deOk) reasons.push(`de effect label overlap: ${JSON.stringify(localeResults.de?.overlappingPairs)}`);
    if (!arLabelsOk) reasons.push(`ar effect label overlap: ${JSON.stringify(localeResults.ar?.overlappingPairs)}`);
    if (!arDurationOk) {
        const d = localeResults.ar?.rtlDurationCheck;
        reasons.push(`ar RTL duration order is backwards (leftHalfChanged=${d?.leftHalfChanged}, rightHalfChanged=${d?.rightHalfChanged}; expected total duration on LEFT so left changes & right stays 0)`);
    }
    if (allErrors.length > 0) reasons.push(`pageErrors: ${allErrors.join('; ')}`);

    return makeResult(id, name, pass, { localeResults }, reasons.join('; '));
}

// ============================================================================
// Main Runner
// ============================================================================

async function main() {
    const opts = parseArgs(process.argv.slice(2));
    const startedAt = new Date().toISOString();

    const browser = await chromium.launch(getChromiumLaunchOptions({
        extraArgs: ['--autoplay-policy=no-user-gesture-required'],
    }));

    const checks = [];
    try {
        await withStaticSite(opts.build, async baseUrl => {
            const runners = [
                check1DedicatedAudioContext,
                check2CrossSpriteCopyBuffer,
                check3AutoSelectAndEscapeCancel,
                check4StopPreviewOnStopAllAndLoadProject,
                check5EchoQuantumAndTrimEdge,
                check6MultiLocaleAndRtlDuration,
            ];
            for (const fn of runners) {
                const t0 = Date.now();
                let res;
                try {
                    res = await fn(browser, baseUrl, opts.screenshots);
                } catch (err) {
                    res = makeResult(fn.name, fn.name, false, { crashed: true }, `Unhandled error: ${err?.stack || err?.message || err}`);
                }
                res.durationMs = Date.now() - t0;
                checks.push(res);
                const icon = res.pass ? 'PASS' : 'FAIL';
                console.log(`[${icon}] ${res.id} (${res.durationMs}ms)${res.failureReason ? ` — ${res.failureReason}` : ''}`);
            }
        });
    } finally {
        await browser.close();
    }

    const passed = checks.filter(c => c.pass).length;
    const failed = checks.length - passed;
    const crashed = checks.filter(c => c.details?.crashed).length;

    const report = {
        suite: 'batch8-extras',
        startedAt,
        finishedAt: new Date().toISOString(),
        buildDir: opts.build,
        summary: {
            total: checks.length,
            passed,
            failed,
            crashed,
        },
        checks,
    };

    await mkdir(dirname(opts.out), { recursive: true });
    await writeFile(opts.out, JSON.stringify(report, null, 2) + '\n', 'utf8');
    console.log(`\nSummary: ${passed}/${checks.length} passed, ${failed} failed, ${crashed} crashed -> ${opts.out}`);

    if (failed > 0) {
        process.exitCode = 1;
    }
}

main().catch(err => {
    console.error('[FATAL]', err);
    process.exit(2);
});
