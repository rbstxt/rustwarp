import init, {
    addon_message,
    gui_message,
    gui_message_args,
    has_locale_pack,
    install_locale_pack,
    install_paint_font,
    restart_addons,
    restart_ui,
    start,
    start_addons,
    vm_locale_messages_json,
} from './pkg/rw_app.js';
import wasmGzUrl from './pkg/rw_app_bg.wasm.gz';
import wasmUrl from './pkg/rw_app_bg.wasm';
import {createHost} from './host.js';
import Renderer from 'scratch-render';
import {parseRouteFromLocation} from './projects.js';
import {resolveRoute} from './routing.js';
import {
    checkInvalidEmbed,
    probeEnvironment,
    showBrowserModal,
    showCrashMessage,
    showWebGlModal,
} from './env-support.js';
import * as addons from 'rustwarp-addons';
import css from './style.css?raw';
import {registerServiceWorker, scheduleServiceWorkerWarm} from './service-worker.js';
import {installDragReleaseGuards, installKeyboardGuards} from './ui-input-guards.js';
import {installProjectPageFocus} from './project-page-focus.js';
import './player-chrome.js';
import {hideSplash, loadWasmStreaming, mark, measure, profileStartup, startupParams, wasmMode} from './wasm-startup.js';
import enterIcon from '../assets/gui/components/question/icon--enter.svg?url';

const overlapStartup = profileStartup && startupParams.has('overlap')
    ? startupParams.get('overlap') === '1'
    : wasmMode === null;

// web/index.html paints a static splash so the page has content before these
// deferred bundles finish evaluating. The Wasm reports the end of the first
// egui pass through this callback: the pass has recorded the first editor frame
// but eframe has not submitted it yet, so removing the splash there lands in the
// same browser commit as that frame. RustWarp only installs the first-pass path
// when the hook exists, so it is defined for every load while the marks and
// measures stay `?perf=1`-only.
window.__rustwarpStartupMark = name => {
    mark(name);
    if (name === 'wgpu-ready') measure('wgpu-init', 'wgpu-start', 'wgpu-ready');
    if (name === 'first-egui-begin') {
        measure('first-pass-delay', 'ui-start-return', 'first-egui-begin');
    }
    if (name === 'first-paint-prepared') {
        measure('first-paint-gpu', 'first-egui-pass', 'first-paint-prepared');
    }
    if (name === 'first-egui-pass') {
        // The pass has recorded the first editor frame but eframe has not submitted
        // it yet, so the browser composites the removal and the first frame in the
        // same commit: the splash is never in a frame with the editor, and there is
        // no extra frame that has to rasterize a canvas the splash was covering.
        hideSplash();
        // eframe paints synchronously after the egui pass. The next RAF samples
        // the first frame after that render submission.
        requestAnimationFrame(() => {
            mark('first-egui-frame');
            measure('ui-start-to-first-frame', 'ui-start', 'first-egui-frame');
            measure('first-egui-frame', 'ui-start-return', 'first-egui-frame');
            if (performance.getEntriesByName('rustwarp:first-paint-prepared').length) {
                measure('first-paint-present', 'first-paint-prepared', 'first-egui-frame');
            }
            delete window.__rustwarpStartupMark;
        });
        // Diagnostic: a zero-delay task scheduled from the end of the pass. It runs
        // as soon as the main thread yields again. If it lands next to the RAF
        // above, the paint blocked the main thread (GPU submit/present); if it
        // lands immediately after the pass, the wait is in the browser's frame
        // pipeline instead.
        setTimeout(() => {
            mark('post-pass-task');
            measure('first-paint-main-thread', 'first-egui-pass', 'post-pass-task');
        }, 0);
    }
};
// If the first frame never arrives (failed context, hung startup), the splash
// must not stay over the page forever.
setTimeout(hideSplash, 15000);

function canLoadDefaultProjectEarly() {
    const {playerOnly, fullscreen, projectId} = parseRouteFromLocation();
    return !playerOnly && !fullscreen && !projectId &&
        !startupParams.has('project_url') && startupParams.get('pixeltest') !== '1' &&
        window.rustwarpExternalAssets?.initialLocale === 'en';
}

function observeEditorReady() {
    return new Promise(resolve => {
        const check = () => {
            const ui = document.getElementById('rustwarp-canvas');
            const stage = document.getElementById('stage-canvas');
            if (ui?.width > 0 && ui.height > 0 &&
                window.rustwarpHost && window.vm?.runtime?.targets?.length >= 1 &&
                stage?.width > 0 && stage.height > 0 && stage.offsetWidth > 0) {
                mark('editor-condition');
                measure('editor-condition', 0, 'editor-condition');
                if (profileStartup && performance.getEntriesByName('rustwarp:first-egui-frame').length) {
                    measure('first-frame-to-condition', 'first-egui-frame', 'editor-condition');
                }
                requestAnimationFrame(() => requestAnimationFrame(() => {
                    mark('editor-ready');
                    measure('editor-ready', 0, 'editor-ready');
                    measure('editor-condition-to-ready', 'editor-condition', 'editor-ready');
                    resolve();
                }));
            } else if (performance.now() < 60_000) {
                requestAnimationFrame(check);
            } else {
                resolve();
            }
        };
        requestAnimationFrame(check);
    });
}

// `rw-theme` rasterizes GUI text with Canvas2D, so the first label in the menu
// bar pays for creating a 2D context, resolving the CSS font stack through
// fontconfig/FreeType and rasterizing glyphs. That one-time work is ~90 ms on a
// cold browser profile and ~7 ms once the browser process has done it before
// (see `first-pass-menu-bar` in docs/perf.md). Run the same work while the
// editor is blocked on the Wasm fetch instead: the results are identical, the
// cost overlaps network I/O, and the first egui pass starts warm.
function warmCanvasTextStack() {
    try {
        const canvas = document.createElement('canvas');
        canvas.width = 320;
        canvas.height = 64;
        const ctx = canvas.getContext('2d', {willReadFrequently: true});
        if (!ctx) return;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'alphabetic';
        ctx.fillStyle = '#575e75';
        // The GUI and block stacks from `rw-theme` typography.rs, at the sizes
        // the menu bar, tabs and sprite list use on the first frame.
        for (const font of [
            '12px "Helvetica Neue", Helvetica, Arial, sans-serif',
            '600 12px "Helvetica Neue", Helvetica, Arial, sans-serif',
            '700 12px "Helvetica Neue", Helvetica, Arial, sans-serif',
            '12pt "Helvetica Neue", Helvetica, Arial, sans-serif',
            '700 12pt "Helvetica Neue", Helvetica, Arial, sans-serif',
        ]) {
            ctx.font = font;
            ctx.measureText('File Edit Settings Addons Advanced See Project Page');
            ctx.fillText('File Edit Settings', 2, 20);
        }
        // Force the glyph rasterization the measurements rely on.
        ctx.getImageData(0, 0, 24, 24);
    } catch {
        // A missing Canvas2D path only means the first pass stays cold.
    }
}

function installPreloadStorageHelper(vm) {
    const preload = window.__rustwarpPreload;
    const storage = vm?.runtime?.storage;
    if (!preload || !storage || typeof storage.addHelper !== 'function') return;

    const MD5_RE = /^[0-9a-f]{32}$/i;
    const preloadHelper = {
        load(assetType, assetId, dataFormat) {
            if (!assetType || assetType.name === 'Project') return null;
            if (typeof assetId !== 'string' || !MD5_RE.test(assetId)) return null;
            const fmt = (dataFormat || assetType.runtimeFormat || '').toLowerCase();
            if (!fmt) return null;
            const md5ext = `${assetId.toLowerCase()}.${fmt}`;

            return (async () => {
                const preloaded = await preload.getAsset(md5ext);
                if (preloaded && preloaded.byteLength > 0) {
                    return storage.createAsset(assetType, fmt, preloaded, assetId, false);
                }
                const asset = await storage.webHelper.load(assetType, assetId, fmt);
                if (asset?.data?.byteLength > 0) {
                    preload.putAsset(md5ext, asset.data);
                }
                return asset;
            })();
        },
    };
    // Priority 50 sits below builtinHelper (100) and above webHelper (-100).
    storage.addHelper(preloadHelper, 50);
}

function installDeferredAudioDecode(vm) {
    const preload = window.__rustwarpPreload;
    const audioEngine = vm?.runtime?.audioEngine;
    if (!preload?.deferAudioDecode || !audioEngine || typeof audioEngine.decodeSoundPlayer !== 'function') return;

    const origDecodeSoundPlayer = audioEngine.decodeSoundPlayer.bind(audioEngine);
    const defaultSampleRate = audioEngine.audioContext?.sampleRate || 44100;
    const decodedByKey = new Map();
    const DECODED_CACHE_MAX = 256;
    let SoundPlayerCtor = null;
    let lazySeq = 0;
    let loadingProjectDepth = 0;

    const wrapLoadMethod = name => {
        if (typeof vm[name] !== 'function') return;
        const orig = vm[name].bind(vm);
        vm[name] = async function wrappedProjectLoad(...args) {
            loadingProjectDepth++;
            try {
                return await orig(...args);
            } finally {
                loadingProjectDepth = Math.max(0, loadingProjectDepth - 1);
            }
        };
    };
    wrapLoadMethod('loadProject');
    wrapLoadMethod('deserializeProject');

    function rememberDecodedBuffer(key, audioBuffer) {
        if (!key || !audioBuffer) return;
        if (decodedByKey.size >= DECODED_CACHE_MAX) {
            decodedByKey.delete(decodedByKey.keys().next().value);
        }
        decodedByKey.set(key, audioBuffer);
    }

    class DeferredSoundPlayer {
        constructor(sound) {
            this.id = `rw-lazy-sound-${++lazySeq}`;
            this.audioEngine = audioEngine;
            this.playbackRate = 1;
            this.target = null;
            this.initialized = false;
            this.isPlaying = false;
            this.startingUntil = 0;
            this._sound = sound;
            this._cacheKey = sound.assetId ? `${sound.assetId}:${sound.data.byteLength}` : null;
            this._rawData = sound.data instanceof Uint8Array
                ? sound.data.slice()
                : new Uint8Array(sound.data);
            this._real = null;
            this._decodePromise = null;
            this._disposed = false;
            this._stopRequested = false;
            this._listeners = new Map();

            const rate = Number(sound.rate) > 0 ? Number(sound.rate) : defaultSampleRate;
            const length = Number(sound.sampleCount) > 0 ? Math.round(Number(sound.sampleCount)) : 1;
            this._buffer = {
                sampleRate: rate,
                length,
                numberOfChannels: 1,
                duration: length / rate,
                getChannelData: () => new Float32Array(1),
            };
        }

        get buffer() {
            return this._real ? this._real.buffer : this._buffer;
        }

        set buffer(nextBuffer) {
            this._buffer = nextBuffer;
            if (this._real) {
                this._real.buffer = nextBuffer;
            }
        }

        get isStarting() {
            return this._real ? this._real.isStarting : false;
        }

        on(event, fn) {
            if (!this._listeners.has(event)) this._listeners.set(event, new Set());
            this._listeners.get(event).add(fn);
            return this;
        }

        once(event, fn) {
            const wrapper = (...args) => {
                this.off(event, wrapper);
                fn(...args);
            };
            return this.on(event, wrapper);
        }

        off(event, fn) {
            this._listeners.get(event)?.delete(fn);
            return this;
        }

        removeListener(event, fn) {
            return this.off(event, fn);
        }

        emit(event, ...args) {
            const set = this._listeners.get(event);
            if (!set) return false;
            for (const fn of [...set]) {
                try {
                    fn(...args);
                } catch (error) {
                    console.error('[RustWarp] DeferredSoundPlayer listener error', error);
                }
            }
            return true;
        }

        _attachReal(real) {
            this._real = real;
            this._buffer = real.buffer;
            this._sound.rate = real.buffer.sampleRate;
            this._sound.sampleCount = real.buffer.length;
            this._rawData = null;
            real.setPlaybackRate(this.playbackRate);
            if (this.target) real.connect(this.target);
            real.on('play', () => {
                this.isPlaying = true;
                this.emit('play');
            });
            real.on('stop', () => {
                this.isPlaying = false;
                this.emit('stop');
            });
            return real;
        }

        _rwEnsureDecoded() {
            if (this._real) return Promise.resolve(this._real);
            if (this._decodePromise) return this._decodePromise;
            if (this._cacheKey && SoundPlayerCtor && decodedByKey.has(this._cacheKey)) {
                const cachedBuffer = decodedByKey.get(this._cacheKey);
                const real = new SoundPlayerCtor(audioEngine, {id: this.id, buffer: cachedBuffer});
                this._decodePromise = Promise.resolve(this._attachReal(real));
                return this._decodePromise;
            }
            const rawData = this._rawData;
            this._decodePromise = origDecodeSoundPlayer({...this._sound, data: rawData}).then(real => {
                if (!SoundPlayerCtor && real?.constructor) SoundPlayerCtor = real.constructor;
                if (this._cacheKey) rememberDecodedBuffer(this._cacheKey, real.buffer);
                return this._attachReal(real);
            });
            return this._decodePromise;
        }

        connect(target) {
            this.target = target;
            if (this._real) this._real.connect(target);
            return this;
        }

        setPlaybackRate(value) {
            this.playbackRate = value;
            if (this._real) this._real.setPlaybackRate(value);
        }

        play() {
            if (this._real) {
                this._real.play();
                return;
            }
            this._stopRequested = false;
            this.isPlaying = true;
            this._rwEnsureDecoded().then(real => {
                if (this._disposed || this._stopRequested) {
                    this.isPlaying = false;
                    this.emit('stop');
                    return;
                }
                if (this.target) real.connect(this.target);
                real.setPlaybackRate(this.playbackRate);
                real.play();
            }).catch(() => {
                this.isPlaying = false;
                this.emit('stop');
            });
        }

        stop() {
            this._stopRequested = true;
            if (this._real) {
                this._real.stop();
            } else if (this.isPlaying) {
                this.isPlaying = false;
                this.emit('stop');
            }
        }

        stopImmediately() {
            this._stopRequested = true;
            if (this._real) {
                this._real.stopImmediately();
            } else if (this.isPlaying) {
                this.isPlaying = false;
                this.emit('stop');
            }
        }

        finished() {
            if (this._real) return this._real.finished();
            return new Promise(resolve => this.once('stop', resolve));
        }

        take() {
            if (this._real) return this._real.take();
            this.stopImmediately();
            return this;
        }

        dispose() {
            this._disposed = true;
            this._stopRequested = true;
            this._rawData = null;
            if (this._real) {
                this._real.dispose();
            }
            this._listeners.clear();
        }
    }

    audioEngine.decodeSoundPlayer = function deferredDecodeSoundPlayer(sound) {
        // Defer audio decoding during project load until first play or Sound tab / buffer access.
        // Interactive sound additions and library previews decode immediately.
        if (loadingProjectDepth > 0 && sound && sound.assetId && sound.data && sound.data.byteLength > 0) {
            return Promise.resolve(new DeferredSoundPlayer(sound));
        }
        return origDecodeSoundPlayer(sound);
    };

    const ensureSoundDecoded = async (targetId, index) => {
        const target = targetId == null ? vm.editingTarget : vm.runtime.getTargetById(targetId);
        const sound = target?.getSounds?.()?.[index];
        const player = sound ? target.sprite?.soundBank?.soundPlayers?.[sound.soundId] : null;
        if (player && typeof player._rwEnsureDecoded === 'function') {
            await player._rwEnsureDecoded();
        }
    };

    const ensureTargetSoundsDecoded = targetId => {
        const target = targetId == null ? vm.editingTarget : vm.runtime.getTargetById(targetId);
        if (!target) return;
        const players = target.sprite?.soundBank?.soundPlayers;
        if (!players) return;
        for (const sound of target.getSounds?.() || []) {
            const player = players[sound.soundId];
            if (player && typeof player._rwEnsureDecoded === 'function') {
                player._rwEnsureDecoded().catch(() => {});
            }
        }
    };

    const bridge = window.rustwarpHost;
    if (bridge && typeof bridge.send === 'function') {
        const origSend = bridge.send.bind(bridge);
        bridge.send = json => {
            try {
                const command = JSON.parse(json);
                if (command?.type === 'getSoundSamples') {
                    return ensureSoundDecoded(command.target, command.index).then(() => origSend(json));
                }
                if (command?.type === 'raw' && command.method === 'getSoundBuffer') {
                    const args = JSON.parse(command.args_json || '[]');
                    let index;
                    let targetId;
                    if (Array.isArray(args)) {
                        if (args[0] && typeof args[0] === 'object') {
                            index = args[0].index;
                            targetId = args[0].target ?? args[0].id ?? args[1];
                        } else {
                            [index, targetId] = args;
                        }
                    } else if (args && typeof args === 'object') {
                        index = args.index;
                        targetId = args.target ?? args.id;
                    }
                    return ensureSoundDecoded(targetId, index).then(() => {
                        ensureTargetSoundsDecoded(targetId);
                        return origSend(json);
                    });
                }
            } catch {
                // Fall through to original command dispatch on malformed JSON.
            }
            return origSend(json);
        };
    }
}

function enableCanvasAlpha(canvas) {
    const getContext = canvas.getContext.bind(canvas);
    const configured = new WeakSet();
    canvas.getContext = (type, options) => {
        const context = getContext(type, options);
        // eframe 0.37 exposes no web surface alpha option. Its upstream
        // wgpu default is Opaque for WebGPU. Scope the override to this canvas.
        if (type === 'webgpu' && context && !configured.has(context)) {
            const configure = context.configure.bind(context);
            context.configure = settings => configure({...settings, alphaMode: 'premultiplied'});
            configured.add(context);
        }
        return context;
    };
}

async function main() {
    const stylesheet = document.createElement('style');
    stylesheet.textContent = css;
    document.head.append(stylesheet);

    window.rustwarpShowCrash = showCrashMessage;
    window.rustwarpShowWebGlModal = showWebGlModal;
    // `containers/error-boundary.jsx:78-84` catches anything thrown inside the app tree. The Rust
    // side cannot see JS exceptions, so forward them to the Rust crash screen. Only fall back to
    // this DOM copy when the Rust hook is missing (before `start()` returns) or throws; once the
    // Rust screen is up it must not be painted over.
    const captureCrash = (message, strings) => {
        const rustwarpCapture = window.rustwarpCaptureCrash;
        if (typeof rustwarpCapture === 'function') {
            try {
                if (rustwarpCapture(message, strings)) return true;
            } catch {
                // Fall through to the DOM copy.
            }
        }
        showCrashMessage(message, strings);
        return false;
    };
    window.rustwarpCaptureCrash = captureCrash;
    const handleRuntimeCrash = (err, fallbackMessage = '') => {
        const msg = String(err?.message || fallbackMessage || err || '');
        // A wasm trap aborts the instance, so no later frame can paint the Rust screen; the DOM
        // copy is the only one that can appear, and the panic hook has already mounted it.
        if (
            err instanceof WebAssembly.RuntimeError
            || /\bpanicked at\b|\bunreachable\b/i.test(msg)
        ) {
            showCrashMessage(err?.stack || msg);
            return;
        }
        // Any other uncaught script error is what makes TurboWarp's boundary render the crash
        // screen; it must not leave a half-dead editor running behind a console message.
        if (err || fallbackMessage) captureCrash(err?.stack || msg);
    };
    window.addEventListener('error', event => {
        handleRuntimeCrash(event.error, event.message);
    });
    window.addEventListener('unhandledrejection', event => {
        handleRuntimeCrash(event.reason);
    });

    // Cloudflare Pages serves addons.html at the pretty URL /addons (308 from /addons.html).
    // `routing.js` owns both spellings, so the standalone settings page is detected the same
    // way as everywhere else. `/<id>/embed` is served by the shell document, not
    // `embed.html`, so its title has to be set here (the embed document's template title is
    // already `Embedded Project - RustWarp`, from `webpack.config.cjs` `PAGE_TITLES`).
    const documentRoute = resolveRoute({
        pathname: location.pathname,
        search: location.search,
        hash: location.hash,
        protocol: location.protocol,
    });
    const isAddonsPage = documentRoute.addons;
    // The standalone document has no project splash (playground/addon-settings.jsx:17-31).
    // Shell fallback routes also skip it before initializing settings.
    if (isAddonsPage) hideSplash();
    const isEmbedDocument = documentRoute.embedded;
    if (!isAddonsPage && checkInvalidEmbed()) {
        return;
    }
    const envProbe = probeEnvironment({
        checkRenderer: !overlapStartup && !isAddonsPage ? () => Renderer.isSupported() : undefined,
    });
    if (overlapStartup && !isAddonsPage) {
        // Scratch's probe and renderer request the same context attributes.
        envProbe.rendererOk = Renderer.isSupported(document.getElementById('stage-canvas'));
        envProbe.ok &&= envProbe.rendererOk;
    }
    if (!envProbe.ok) {
        showBrowserModal(envProbe);
        return;
    }

    // Consume the early Wasm compilation while JavaScript initializes the VM/host.
    const wasmReady = loadWasmStreaming(init, wasmUrl, wasmGzUrl);
    registerServiceWorker();

    const canvas = document.getElementById('rustwarp-canvas');
    installKeyboardGuards(canvas, isAddonsPage);
    installDragReleaseGuards(canvas);
    if (!isAddonsPage) installProjectPageFocus();
    canvas.addEventListener('webglcontextlost', event => {
        event.preventDefault();
        console.warn('[RustWarp] UI WebGL context lost');
    }, false);
    let restartingUi = false;
    canvas.addEventListener('webglcontextrestored', async () => {
        console.info('[RustWarp] UI WebGL context restored');
        if (restartingUi) return;
        restartingUi = true;
        try {
            await wasmReady;
            if (isAddonsPage) {
                await restart_addons(canvas.id);
            } else {
                await restart_ui(canvas.id);
                window.rustwarpHost?.resyncState?.();
            }
        } catch (error) {
            console.error('[RustWarp] UI WebGL restart failed', error);
            window.rustwarpHost?.notify?.();
        } finally {
            restartingUi = false;
        }
    }, false);
    const wasmAssetsApi = {
        install_locale_pack,
        has_locale_pack,
        install_paint_font,
        vm_locale_messages_json,
    };
    // The DOM parts of the host (stage monitors, list import prompts, the
    // sprite-deletion confirmation addon, painted costume names) read their
    // strings from rw-i18n through `web/i18n.js`. The bindings only work after
    // the wasm module is initialized; the helpers fall back to English before
    // that and the UI never paints those strings that early.
    window.rustwarpTranslate = {
        gui: gui_message,
        guiArgs: gui_message_args,
        addon: addon_message,
    };
    if (isAddonsPage) {
        document.title = 'Addon Settings - RustWarp';
        await wasmReady;
        await window.rustwarpExternalAssets?.ensureInitialLocaleLoaded?.(wasmAssetsApi);
        await start_addons(canvas.id);
        return;
    }
    // `/embed` serves `embed.html`, whose template title already matches the upstream
    // embed document. `/<id>/embed` has no document of its own, so it reaches this
    // shell through Pages' fallback: apply the embed title here. Rust never syncs the
    // document title in embedded mode (`crates/rw-app/src/lib.rs` `sync_document_title`).
    if (isEmbedDocument) document.title = 'Embedded Project - RustWarp';

    let editorReady;
    if (profileStartup) {
        window.__rustwarpPerfSpan = (name, start, end) => {
            if (!(end > start)) return;
            performance.measure(`rustwarp:${name}`, {start, end});
        };
        editorReady = observeEditorReady();
    }

    document.querySelector('#question button img').src = enterIcon;
    enableCanvasAlpha(canvas);
    mark('vm-init-start');
    const host = createHost(canvas);
    window.vm = host.vm;
    installPreloadStorageHelper(host.vm);
    installDeferredAudioDecode(host.vm);

    addons.installAddons?.(host.vm, window.rustwarpHost);
    mark('vm-init-end');
    measure('vm-init', 'vm-init-start', 'vm-init-end');

    // The Wasm fetch/compile is still in flight here on a cold load, and the main
    // thread would otherwise idle until `await wasmReady` below resolves. Use that
    // window to warm the browser's Canvas2D text stack.
    setTimeout(warmCanvasTextStack, 0);

    const loadInitialProject = async () => {
        mark('initial-project-start');
        await host.start();
        mark('initial-project-end');
        measure('initial-project-load', 'initial-project-start', 'initial-project-end');
    };
    // The host queues VM events until egui connects. Keep localized and remote
    // projects behind the initial UI and VM locale setup.
    const projectReady = overlapStartup && canLoadDefaultProjectEarly() ? loadInitialProject() : null;
    await wasmReady;
    mark('locale-install-start');
    await window.rustwarpExternalAssets?.ensureInitialLocaleLoaded?.(wasmAssetsApi);
    mark('locale-install-end');
    measure('locale-install', 'locale-install-start', 'locale-install-end');
    mark('ui-start');
    await start(canvas.id);
    mark('ui-start-return');
    measure('wasm-start', 'ui-start', 'ui-start-return');

    // The seven built-in costume fonts are only used by the Costumes tab. Loading
    // them at startup competes with the first egui frame for the main thread and
    // the network. The tab asks for them through `rustwarpPaintVisible`, and an
    // idle fallback guarantees they arrive even when nobody opens it. Pixel tests
    // select the Costumes tab immediately, so they keep the eager schedule.
    const eagerPaintFonts = startupParams.get('pixeltest') === '1';
    let paintFonts = null;
    const loadPaintFonts = () => {
        if (!paintFonts) {
            mark('paint-fonts-start');
            paintFonts = Promise.resolve(
                window.rustwarpExternalAssets?.preloadPaintFonts?.(wasmAssetsApi),
            ).then(result => {
                mark('paint-fonts-end');
                measure('paint-font-preload', 'paint-fonts-start', 'paint-fonts-end');
                return result;
            });
        }
        return paintFonts;
    };
    window.rustwarpPaintVisible = loadPaintFonts;
    const schedulePaintFonts = () => {
        // Stay off the startup measurement and the first frames even after the
        // editor is usable. Idle work starts once the page has settled.
        const idle = () => {
            if (typeof requestIdleCallback === 'function') {
                requestIdleCallback(() => loadPaintFonts(), {timeout: 2000});
            } else {
                setTimeout(loadPaintFonts, 0);
            }
        };
        setTimeout(idle, 2500);
    };
    if (eagerPaintFonts) loadPaintFonts();

    await (projectReady || loadInitialProject());
    if (profileStartup) {
        await editorReady;
    } else {
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    }
    if (!eagerPaintFonts) schedulePaintFonts();
    scheduleServiceWorkerWarm();
    if (profileStartup) {
        console.table(performance.getEntriesByType('measure')
            .filter(entry => entry.name.startsWith('rustwarp:'))
            .map(({name, startTime, duration}) => ({
                phase: name.slice('rustwarp:'.length),
                startMs: +startTime.toFixed(1),
                durationMs: +duration.toFixed(1),
            })));
    }
}

main().catch(error => {
    console.error('[RustWarp] Startup failed', error);
    hideSplash();
    // Before `start()` resolved there is no Rust screen to raise, so this goes straight to the DOM
    // copy (`window.rustwarpCaptureCrash` would reject for the same reason).
    showCrashMessage(error?.stack || error?.message || String(error));
});
