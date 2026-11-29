import init, {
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
import enterIcon from '../assets/gui/components/question/icon--enter.svg?url';

const startupParams = new URLSearchParams(location.search);
const profileStartup = startupParams.get('perf') === '1';
const wasmMode = profileStartup ? startupParams.get('wasm') : null;
const splitWasmPhases = profileStartup && startupParams.get('split') === '1';
const overlapStartup = profileStartup && startupParams.has('overlap')
    ? startupParams.get('overlap') === '1'
    : wasmMode === null;
const mark = name => {
    if (profileStartup) performance.mark(`rustwarp:${name}`);
};
const measure = (name, start, end) => {
    if (!profileStartup) return;
    performance.measure(`rustwarp:${name}`, {
        start: typeof start === 'number' ? start : `rustwarp:${start}`,
        end: typeof end === 'number' ? end : `rustwarp:${end}`,
    });
};
mark('bundle-ready');
measure('navigation-to-bundle', 0, 'bundle-ready');
if (profileStartup && performance.getEntriesByName('rustwarp:html').length) {
    measure('html-to-bundle', 'html', 'bundle-ready');
}
if (profileStartup && performance.getEntriesByName('rustwarp:bundle-start').length) {
    measure('bundle-evaluation', 'bundle-start', 'bundle-ready');
}

// web/index.html paints a static splash so the page has content before these
// deferred bundles finish evaluating. The Wasm reports the end of the first
// egui pass through this callback: the pass has recorded the first editor frame
// but eframe has not submitted it yet, so removing the splash there lands in the
// same browser commit as that frame. RustWarp only installs the first-pass path
// when the hook exists, so it is defined for every load while the marks and
// measures stay `?perf=1`-only.
function hideSplash() {
    document.getElementById('rustwarp-splash')?.remove();
}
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

async function gzipWasmResponse() {
    const response = await fetch(wasmGzUrl);
    if (!response.ok || !response.body) throw new Error(`Wasm gzip fetch failed (${response.status})`);
    const encoding = response.headers.get('content-encoding') || '';
    const body = encoding.toLowerCase().includes('gzip')
        ? response.body
        : response.body.pipeThrough(new DecompressionStream('gzip'));
    return new Response(body, {headers: {'Content-Type': 'application/wasm'}});
}

async function initializeWasm(responsePromise, url) {
    // Keep the original Response for wasm-bindgen's instantiateStreaming fast path.
    // Splitting the APIs is useful for diagnosis and changes how the browser schedules the work.
    mark('wasm-pipeline-start');
    if (profileStartup) {
        responsePromise.then(() => mark('wasm-headers'), () => {});
    }
    let source = responsePromise;
    if (splitWasmPhases) {
        const response = await responsePromise;
        mark('wasm-compile-start');
        source = typeof WebAssembly.compileStreaming === 'function' &&
            response.headers.get('content-type') === 'application/wasm'
            ? await WebAssembly.compileStreaming(response)
            : await WebAssembly.compile(await response.arrayBuffer());
        mark('wasm-compile-end');
        measure('wasm-compile-stream', 'wasm-compile-start', 'wasm-compile-end');
        mark('wasm-instantiate-start');
    }
    await init({module_or_path: source});
    mark('wasm-pipeline-end');
    measure('wasm-compile-and-instantiate', 'wasm-headers', 'wasm-pipeline-end');
    if (splitWasmPhases) {
        measure('wasm-instantiate-and-bindgen', 'wasm-instantiate-start', 'wasm-pipeline-end');
    }
    measureWasmFetch(url);
}

function measureWasmFetch(url) {
    if (!profileStartup) return;
    const resource = performance.getEntriesByName(new URL(url, location.href).href, 'resource').at(-1);
    if (resource) measure('wasm-fetch', resource.startTime, resource.responseEnd);
}

async function loadWasmStreaming() {
    if (wasmMode === 'gzip' && typeof DecompressionStream === 'function') {
        try {
            return await initializeWasm(gzipWasmResponse(), wasmGzUrl);
        } catch (error) {
            console.warn('[RustWarp] Streaming .wasm.gz load failed; trying .wasm', error);
        }
    }
    // Early preloading is optional. wasm-bindgen can also fall back to arrayBuffer
    // when the browser lacks instantiateStreaming or the host has the wrong MIME type.
    const early = window.__rustwarpWasmSource;
    delete window.__rustwarpWasmSource;
    if (early?.compile) {
        let module;
        try {
            module = await early.source;
        } catch (error) {
            console.warn('[RustWarp] Early .wasm compile failed; trying standard initialization', error);
        }
        if (!module) return initializeWasm(fetch(wasmUrl), wasmUrl);
        measure('wasm-compile-stream', 'wasm-headers', 'wasm-compile-end');
        mark('wasm-instantiate-start');
        await init({module_or_path: module});
        mark('wasm-pipeline-end');
        measure('wasm-instantiate-and-bindgen', 'wasm-instantiate-start', 'wasm-pipeline-end');
        measure('wasm-compile-and-instantiate', 'wasm-headers', 'wasm-pipeline-end');
        measureWasmFetch(wasmUrl);
        return;
    }
    await initializeWasm(early?.source || fetch(wasmUrl), wasmUrl);
}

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

function serviceWorkerAllowed() {
    if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return false;
    const params = new URLSearchParams(location.search);
    if (params.get('pixeltest') === '1' || params.get('nosw') === '1') return false;
    return location.protocol === 'https:' || location.hostname === 'localhost';
}

function registerServiceWorker() {
    if (!serviceWorkerAllowed()) return;
    const register = () => {
        navigator.serviceWorker.register('/sw.js', {scope: '/'}).catch(error => {
            console.warn('[RustWarp] Service Worker registration failed', error);
        });
    };
    if (document.readyState === 'complete') {
        register();
    } else {
        window.addEventListener('load', register, {once: true});
    }
}

// The first visit is never controlled by the Service Worker, so nothing the
// browser fetched has reached Cache Storage yet: a reload would pay the CDN for
// the HTML shell and every content-hashed bundle again. Once the editor is
// usable, hand the Service Worker the document path and the bundle URLs it has
// already downloaded. It stores them under the same keys the fetch handler
// uses, so the next load is served from Cache Storage instead of the network.
// This never runs before Editor Ready, so the cold critical path is unchanged.
function scheduleServiceWorkerWarm() {
    if (!serviceWorkerAllowed()) return;
    const warm = () => {
        const controller = navigator.serviceWorker?.controller;
        if (!controller) return;
        const urls = new Set([`${location.origin}${location.pathname}`]);
        for (const element of document.querySelectorAll('script[src], link[rel="stylesheet"][href]')) {
            const value = element.src || element.href;
            try {
                const url = new URL(value, location.href);
                if (url.origin === location.origin) urls.add(url.href);
            } catch {
                // Ignore malformed URLs.
            }
        }
        controller.postMessage({type: 'rustwarp-warm', urls: [...urls]});
    };
    const idle = () => {
        if (typeof requestIdleCallback === 'function') {
            requestIdleCallback(warm, {timeout: 1000});
        } else {
            setTimeout(warm, 0);
        }
    };
    // Stay clear of the first frames and of the costume-font idle fallback.
    setTimeout(idle, 500);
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

function installKeyboardGuards(canvas, isAddonsPage) {
    let findBarEnabled = true;
    const syncFindBarFromStorage = () => {
        if (isAddonsPage) {
            findBarEnabled = true;
            return;
        }
        try {
            const raw = localStorage.getItem('tw:addons');
            if (raw) {
                const parsed = JSON.parse(raw);
                if (parsed && typeof parsed['find-bar'] === 'object' && parsed['find-bar'] !== null) {
                    if (typeof parsed['find-bar'].enabled === 'boolean') {
                        findBarEnabled = parsed['find-bar'].enabled;
                        return;
                    }
                }
            }
        } catch {
            // Fall back to TurboWarp default (find-bar is enabledByDefault).
        }
        findBarEnabled = true;
    };
    syncFindBarFromStorage();
    window.addEventListener('rustwarp:addon-settings', event => {
        try {
            const detail = typeof event.detail === 'string' ? JSON.parse(event.detail) : event.detail;
            if (detail && typeof detail['find-bar'] === 'object' && detail['find-bar'] !== null) {
                if (typeof detail['find-bar'].enabled === 'boolean') {
                    findBarEnabled = detail['find-bar'].enabled;
                }
            }
        } catch {
            // ignore
        }
    });
    window.addEventListener('storage', event => {
        if (event.key === 'tw:addons') syncFindBarFromStorage();
    });

    const isEframeTextAgent = el =>
        Boolean(el && el.tagName === 'INPUT' && el.previousElementSibling === canvas && el.style.pointerEvents === 'none');
    const isRealDomInput = el => {
        if (!el || el === document.body || el === document.documentElement || el === canvas) return false;
        if (isEframeTextAgent(el)) return false;
        return el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable;
    };

    let forwardingEscape = false;

    document.addEventListener('keydown', event => {
        const active = document.activeElement;
        if (isRealDomInput(active)) return;

        if (!forwardingEscape && !event.ctrlKey && !event.metaKey && !event.altKey && event.key === 'Escape') {
            const hasOpenDomPopup = Boolean(
                document.querySelector('dialog[open], .monitor-menu:not([hidden])')
            );
            if (!hasOpenDomPopup && active !== canvas) {
                canvas.focus({preventScroll: true});
                if (event.target !== canvas) {
                    forwardingEscape = true;
                    try {
                        canvas.dispatchEvent(new KeyboardEvent('keydown', {
                            key: 'Escape',
                            code: 'Escape',
                            keyCode: 27,
                            which: 27,
                            bubbles: true,
                            cancelable: true,
                        }));
                        window.rustwarpHost?.notify?.();
                    } finally {
                        forwardingEscape = false;
                    }
                }
            }
        }

        const mod = event.ctrlKey || event.metaKey;
        const key = (event.key || '').toLowerCase();
        const bodyOrCanvas = !active
            || active === document.body
            || active === document.documentElement
            || active === canvas;

        const forwardToCanvas = () => {
            if (active === document.body || active === document.documentElement || !active) {
                canvas.focus({preventScroll: true});
                if (event.target !== canvas) {
                    // eframe attaches keydown directly to #rustwarp-canvas, so a keydown
                    // targeting document.body never reaches canvas unless forwarded.
                    canvas.dispatchEvent(new KeyboardEvent('keydown', {
                        key: event.key,
                        code: event.code,
                        keyCode: event.keyCode,
                        which: event.which,
                        ctrlKey: event.ctrlKey,
                        metaKey: event.metaKey,
                        shiftKey: event.shiftKey,
                        altKey: event.altKey,
                        repeat: event.repeat,
                        bubbles: false,
                        cancelable: true,
                    }));
                }
            }
        };

        if (mod && !event.altKey) {
            const isFind = key === 'f' && !event.shiftKey && (isAddonsPage || findBarEnabled);
            const isSaveOrOpen = !isAddonsPage && !event.shiftKey && (key === 's' || key === 'o');
            if (isSaveOrOpen || isFind) {
                event.preventDefault();
                forwardToCanvas();
                return;
            }
            if ((bodyOrCanvas || isEframeTextAgent(active)) && (key === 'z' || key === 'y' || key === 'a' || key === 'g')) {
                event.preventDefault();
                forwardToCanvas();
                return;
            }
            if (bodyOrCanvas && !event.shiftKey && (key === 'c' || key === 'x' || key === 'v')) {
                // Allow Ctrl/Cmd+C/X/V when document.body has focus without blocking
                // native copy/cut/paste clipboard events.
                forwardToCanvas();
                return;
            }
            if (bodyOrCanvas && !isAddonsPage && (key === 'arrowleft' || key === 'arrowright' || key === ' ')) {
                event.preventDefault();
                forwardToCanvas();
                return;
            }
        }

        if (!mod && !event.altKey && (bodyOrCanvas || isEframeTextAgent(active)) && (event.key === 'Delete' || (bodyOrCanvas && event.key === 'Backspace'))) {
            event.preventDefault();
            forwardToCanvas();
        }
    }, {capture: true});

    // eframe 0.37's web dragover/drop listeners do not emit PointerMoved, leaving egui's
    // hover_pos/latest_pos stale during OS file drags. Record live CSS-px canvas coordinates
    // in capture phase so RustWarpApp::raw_input_hook injects PointerMoved before UI layout.
    if (!isAddonsPage) {
        window.__rwDragPointer = {active: false, x: 0, y: 0};
        const updateDragPos = (event, active) => {
            const rect = canvas.getBoundingClientRect();
            window.__rwDragPointer = {
                active,
                x: event.clientX - rect.left,
                y: event.clientY - rect.top,
            };
        };
        canvas.addEventListener('dragover', event => {
            if (event.dataTransfer?.types?.includes('Files')) {
                updateDragPos(event, true);
                event.dataTransfer.dropEffect = 'copy';
            }
        }, {capture: true});
        canvas.addEventListener('dragleave', () => {
            window.__rwDragPointer.active = false;
        }, {capture: true});
        canvas.addEventListener('drop', event => {
            updateDragPos(event, true);
        }, {capture: true});
    }
}

function installDragReleaseGuards(canvas) {
    let downButtons = 0;
    let activeTouch = false;
    let lastX = 0;
    let lastY = 0;
    let lastPointerId = 1;
    let lastTouchId = 0;
    let synthesizing = false;

    const release = (fromTouch = false) => {
        if (synthesizing || (!downButtons && !activeTouch && !fromTouch)) return;
        const prevButtons = downButtons || (activeTouch || fromTouch ? 1 : 0);
        const hadTouch = activeTouch || fromTouch;
        downButtons = 0;
        activeTouch = false;
        synthesizing = true;
        try {
            if (hadTouch && typeof TouchEvent === 'function') {
                try {
                    let init = {bubbles: true, cancelable: true};
                    if (typeof Touch === 'function') {
                        const touch = new Touch({
                            identifier: lastTouchId,
                            target: canvas,
                            clientX: lastX,
                            clientY: lastY,
                            pageX: lastX + window.scrollX,
                            pageY: lastY + window.scrollY,
                        });
                        init = {...init, touches: [], targetTouches: [], changedTouches: [touch]};
                    }
                    canvas.dispatchEvent(new TouchEvent('touchend', init));
                } catch {
                    // Some browsers disallow synthetic TouchEvent construction.
                }
            }
            for (const [mask, button] of [[1, 0], [4, 1], [2, 2]]) {
                if (!(prevButtons & mask)) continue;
                const common = {
                    bubbles: true,
                    cancelable: true,
                    clientX: lastX,
                    clientY: lastY,
                    button,
                    buttons: 0,
                };
                if (typeof PointerEvent === 'function') {
                    canvas.dispatchEvent(new PointerEvent('pointerup', {
                        ...common,
                        pointerId: lastPointerId,
                        isPrimary: true,
                    }));
                }
                canvas.dispatchEvent(new MouseEvent('mouseup', common));
            }
            window.rustwarpHost?.notify?.();
        } finally {
            synthesizing = false;
        }
    };

    canvas.addEventListener('pointerdown', e => {
        if (synthesizing) return;
        downButtons |= e.buttons || (1 << (e.button === 1 ? 2 : e.button === 2 ? 1 : 0));
        lastX = e.clientX;
        lastY = e.clientY;
        lastPointerId = e.pointerId;
    }, true);
    canvas.addEventListener('mousedown', e => {
        if (synthesizing) return;
        downButtons |= e.buttons || (1 << (e.button === 1 ? 2 : e.button === 2 ? 1 : 0));
        lastX = e.clientX;
        lastY = e.clientY;
    }, true);
    canvas.addEventListener('touchstart', e => {
        if (synthesizing) return;
        activeTouch = true;
        downButtons |= 1;
        const t = e.touches?.[0];
        if (t) {
            lastX = t.clientX;
            lastY = t.clientY;
            lastTouchId = t.identifier ?? 0;
        }
    }, {capture: true, passive: true});
    window.addEventListener('touchmove', e => {
        if (synthesizing) return;
        const t = e.touches?.[0];
        if (t) {
            lastX = t.clientX;
            lastY = t.clientY;
            lastTouchId = t.identifier ?? 0;
        }
    }, {capture: true, passive: true});
    window.addEventListener('touchend', e => {
        if (!synthesizing && (!e.touches || e.touches.length === 0)) {
            activeTouch = false;
            downButtons = 0;
        }
    }, {capture: true, passive: true});
    const onTouchCancel = () => {
        if (synthesizing) return;
        release(true);
    };
    canvas.addEventListener('touchcancel', onTouchCancel, true);
    window.addEventListener('touchcancel', onTouchCancel, true);
    window.addEventListener('pointermove', e => {
        if (synthesizing) return;
        lastX = e.clientX;
        lastY = e.clientY;
        if (downButtons && !activeTouch && e.buttons === 0) release();
    }, true);
    window.addEventListener('mousemove', e => {
        if (synthesizing) return;
        lastX = e.clientX;
        lastY = e.clientY;
        if (downButtons && !activeTouch && e.buttons === 0) release();
    }, true);
    window.addEventListener('pointerup', e => {
        if (!synthesizing) downButtons = e.buttons ?? 0;
    }, true);
    window.addEventListener('mouseup', e => {
        if (!synthesizing) downButtons = e.buttons ?? 0;
    }, true);
    window.addEventListener('pointercancel', () => release(), true);
    window.addEventListener('blur', () => release());
    document.addEventListener('visibilitychange', () => {
        if (document.hidden) release();
    });
}

async function main() {
    const stylesheet = document.createElement('style');
    stylesheet.textContent = css;
    document.head.append(stylesheet);

    window.rustwarpShowCrash = showCrashMessage;
    window.rustwarpShowWebGlModal = showWebGlModal;
    const handleRuntimeCrash = (err, fallbackMessage = '') => {
        const msg = String(err?.message || fallbackMessage || err || '');
        if (err instanceof WebAssembly.RuntimeError || /\bpanicked at\b|\bunreachable\b/i.test(msg)) {
            showCrashMessage(err?.stack || msg);
        }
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
    const isEmbedDocument = documentRoute.embedded;
    if (!isAddonsPage && checkInvalidEmbed()) {
        return;
    }
    const envProbe = probeEnvironment({requireRenderer: !overlapStartup && !isAddonsPage});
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
    const wasmReady = loadWasmStreaming();
    registerServiceWorker();

    const canvas = document.getElementById('rustwarp-canvas');
    installKeyboardGuards(canvas, isAddonsPage);
    installDragReleaseGuards(canvas);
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
    if (isAddonsPage) {
        document.title = 'Addon Settings - RustWarp';
        await wasmReady;
        await window.rustwarpExternalAssets?.ensureInitialLocaleLoaded?.(wasmAssetsApi);
        await start_addons(canvas.id);
        // `start_addons` has no `?perf=1` first-pass hook, so let its first two
        // frames present before dropping the static splash.
        requestAnimationFrame(() => requestAnimationFrame(hideSplash));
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
    showCrashMessage(error?.stack || error?.message || String(error));
});
