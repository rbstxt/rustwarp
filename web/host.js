import VM from 'scratch-vm';
import {Buffer} from 'buffer';
import Renderer from 'scratch-render';
import AudioEngine from 'scratch-audio';
import {BitmapAdapter} from '@turbowarp/scratch-svg-renderer';

import {assetMethods, emitCostumeAsset, emitCostumeThumbnail, emitSoundData, emitSoundSamples, getTarget} from './assets.js';
import {assetActions} from './asset-actions.js';
import {audioMethods, getEditorAudioContext} from './editor-audio.js';
import {editorActions} from './editor-actions.js';
import {download, withExtension} from './download.js';
import {connectEvents} from './events.js';
import {createLoadGate, planBrowserNavigation, settleLoad} from './load-gate.js';
import {extractProjectJson, tryFastLoadSb3} from './fast-sb3.js';
import {installFastSvgSkin} from './fast-svg-skin.js';
import {
    guardProjectInput,
    guardProjectJson,
    ProjectRejected,
    yieldToBrowser,
} from './project-guard.js';
import {
    createStorage,
    defaultProject,
    extractProjectIdFromLocation,
    fetchFeaturedProjects,
    initialProject,
    loadProjectId,
    loadProjectUrl,
    parseRouteFromLocation,
    ProjectUnavailableLegalReasons,
    ProjectUnsharedError,
} from './projects.js';
import {
    canonicalProjectUrl,
    generateRoutePath,
    hashRouteHistory,
    resolveRoute,
    runtimeSearchParams,
    searchParamsToString,
} from './routing.js';
import {installSecurityManager} from './security-manager.js';
import {connectStage} from './stage.js';
import {VideoProvider} from './video-provider.js';
import {concatBinaryFrames, frameProjectSaved} from './workspace-binary.js';
import {fixOrderOfItemsInFolders, getFolderFromName, setFolderOfName} from './addons/runtime.js';

function escapeAttr(s) {
    return String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function escapeText(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// scratch-vm's adapter.js feeds `block.outerHTML` into htmlparser2 in HTML mode, which
// does not recognize XML self-closing tags like `<mutation .../>` and swallows following
// `<value>` / `<field>` / `<next>` siblings into `mutation.children`. Always emit explicit
// closing tags so HTML-mode parsing matches the browser HTML DOM.
function serializeHtmlCompatible(node) {
    if (node.nodeType === 3) return escapeText(node.nodeValue || '');
    if (node.nodeType !== 1) return '';
    const tag = node.tagName;
    let out = `<${tag}`;
    for (let i = 0; i < node.attributes.length; i++) {
        const attr = node.attributes[i];
        out += ` ${attr.name}="${escapeAttr(attr.value)}"`;
    }
    out += '>';
    for (let child = node.firstChild; child; child = child.nextSibling) {
        out += serializeHtmlCompatible(child);
    }
    out += `</${tag}>`;
    return out;
}

function decodeBlockEvent(event) {
    const data = {...event};
    if (typeof data.xml === 'string') {
        const xml = new DOMParser().parseFromString(data.xml, 'application/xml');
        if (xml.querySelector('parsererror')) throw new Error('Invalid Blockly event XML');
        let root = xml.documentElement;
        // VM's adapter reads a block's outerHTML. Accept the standard Blockly
        // workspace wrapper when it contains the single created root block.
        if (root.localName === 'xml' && root.childElementCount === 1) {
            root = root.firstElementChild;
        }
        const html = serializeHtmlCompatible(root);
        Object.defineProperty(root, 'outerHTML', {
            value: html,
            configurable: true,
        });
        data.xml = root;
    } else if (data.type === 'create' || (data.type === 'endDrag' && data.isOutside)) {
        throw new Error(`Blockly ${data.type} events require an XML string`);
    }
    // Blockly's toJson serializes coordinates as "x, y". The live move event
    // object received by scratch-vm has a coordinate object.
    for (const field of ['oldCoordinate', 'newCoordinate', 'newCoordinate_']) {
        if (typeof data[field] === 'string') {
            const [x, y] = data[field].split(',').map(Number);
            if (Number.isFinite(x) && Number.isFinite(y)) data[field] = {x, y};
            else delete data[field];
        }
    }
    return data;
}

export function createHost(editorCanvas) {
    let events = [];
    let binaryEvents = [];
    let deferredBinary = [];
    let holdingBinary = false;
    let onEvents;
    let operations = Promise.resolve();
    let title = 'Project';
    let projectId = null;
    let projectMeta = null;
    let projectGen = 0;
    // Bumped by every popstate/hashchange, including Back to `/`. An in-flight load
    // captured under the previous generation must not pushState, emit a workspace,
    // or publish `projectId`. See web/load-gate.js.
    const loadGate = createLoadGate();

    function normalizeProjectMeta(rawMeta) {
        if (!rawMeta || typeof rawMeta !== 'object') return null;
        const authorUsername = typeof rawMeta.author?.username === 'string' && rawMeta.author.username
            ? rawMeta.author.username
            : null;
        const authorId = rawMeta.author?.id != null ? String(rawMeta.author.id) : null;
        const authorThumbnail = authorId ? `https://trampoline.turbowarp.org/avatars/${authorId}` : null;
        return {
            title: typeof rawMeta.title === 'string' && rawMeta.title ? rawMeta.title : null,
            authorUsername,
            authorId,
            authorThumbnail,
            instructions: typeof rawMeta.instructions === 'string' ? rawMeta.instructions : '',
            credits: typeof rawMeta.description === 'string' ? rawMeta.description : '',
        };
    }

    function emitProjectMetadata(isDefault) {
        const hasScratchId = Boolean(projectId && projectId !== '0');
        const payload = {
            title,
            project_id: projectId,
            author_username: hasScratchId ? (projectMeta?.authorUsername ?? null) : null,
            author_id: hasScratchId ? (projectMeta?.authorId ?? null) : null,
            author_thumbnail: hasScratchId ? (projectMeta?.authorThumbnail ?? null) : null,
            instructions: hasScratchId ? (projectMeta?.instructions ?? '') : '',
            credits: hasScratchId ? (projectMeta?.credits ?? '') : '',
        };
        if (typeof isDefault === 'boolean') payload.is_default = isDefault;
        emit('projectMetadata', payload);
    }

    function emit(type, data) {
        const wasEmpty = events.length === 0 && binaryEvents.length === 0;
        events.push({type, ...data});
        if (wasEmpty) onEvents?.();
    }

    function emitBinary(frame) {
        if (!frame) return;
        if (holdingBinary) {
            deferredBinary.push(frame);
            return;
        }
        const wasEmpty = events.length === 0 && binaryEvents.length === 0;
        binaryEvents.push(frame);
        if (wasEmpty) onEvents?.();
    }

    // Dedicated serialized priority lane for costume thumbnails:
    // deduplicates by (target, index), promotes newest visible requests (LIFO),
    // drops stale animation frames, and emits compact binary TAG_COSTUME_THUMBNAIL frames.
    // Keeping concurrency at 1 guarantees that awaiting a `getCostumeThumbnail` command
    // finishes without an overlapping background thumbnail overtaking its binary frame.
    const thumbQueue = [];
    const thumbByKey = new Map();
    let activeThumbs = 0;
    const resolveThumbJob = job => {
        const resolvers = job.resolvers;
        job.resolvers = [];
        for (let i = 0; i < resolvers.length; i++) resolvers[i]();
    };
    const drainThumbs = () => {
        while (activeThumbs < 1 && thumbQueue.length > 0) {
            const job = thumbQueue.pop(); // LIFO: newest visible UI request first
            thumbByKey.delete(job.key);
            if (job.gen !== projectGen) {
                resolveThumbJob(job);
                continue;
            }
            activeThumbs++;
            Promise.resolve()
                .then(() => {
                    if (job.gen !== projectGen) return;
                    return emitCostumeThumbnail(
                        vm,
                        frame => {
                            if (job.gen === projectGen) emitBinary(frame);
                        },
                        job.command,
                    );
                })
                .catch(error => {
                    if (job.gen === projectGen) reportError(error, 'getCostumeThumbnail');
                })
                .finally(() => {
                    activeThumbs--;
                    resolveThumbJob(job);
                    // Decode/encode already yields to the browser. A frame per thumbnail
                    // starves visible tiles when the editor paints slowly.
                    drainThumbs();
                });
        }
    };
    function enqueueThumbnail(command) {
        return new Promise(resolve => {
            const key = `${command.target ?? ''}:${command.index}`;
            const existing = thumbByKey.get(key);
            if (existing) {
                const idx = thumbQueue.indexOf(existing);
                if (idx !== -1) thumbQueue.splice(idx, 1);
                existing.command = command;
                existing.gen = projectGen;
                existing.resolvers.push(resolve);
                thumbQueue.push(existing);
            } else {
                const job = {key, command, gen: projectGen, resolvers: [resolve]};
                thumbByKey.set(key, job);
                thumbQueue.push(job);
            }
            // Cap queued stale thumbnails (e.g. rapid costume switches during playback)
            // by dropping the oldest queued entry when the backlog grows large.
            while (thumbQueue.length > 64) {
                const dropped = thumbQueue.shift();
                thumbByKey.delete(dropped.key);
                resolveThumbJob(dropped);
            }
            drainThumbs();
        });
    }

    function reportError(error, operation) {
        const message = error?.message ?? String(error ?? 'Operation failed');
        emit('error', {
            message: operation ? `${operation}: ${message}` : message,
            operation: operation || null,
        });
        console.error('[RustWarp]', operation, error);
    }

    /**
     * Surface a rejected block graph through TurboWarp's invalid-project dialog
     * (`tw.invalidProject.error` → `rw-gui/src/modals/dialogs.rs`), the same surface a failed
     * `vm.loadProject` uses, instead of a generic toast.
     */
    function reportProjectRejected(message) {
        emit('projectLoadError', {kind: 'invalid', message: String(message)});
    }

    function enqueue(operation, name) {
        operations = operations.then(operation).catch(error => reportError(error, name));
        return operations;
    }

    const vm = new VM();
    vm.setCompatibilityMode(true);
    vm.runtime.cloudOptions.limit = Infinity;
    vm.attachStorage(createStorage());
    // WP-11: Expose Scratch.gui stub for unsandboxed extensions (scratch-gui lib/tw-extension-gui-api.js:8-39).
    vm.on('CREATE_UNSANDBOXED_EXTENSION_API', Scratch => {
        Scratch.gui = {
            getBlockly: () => Promise.reject(new Error('RustWarp does not use DOM ScratchBlocks')),
            getBlocklyEagerly: () => Promise.reject(new Error('RustWarp does not use DOM ScratchBlocks')),
        };
    });

    const canvas = document.getElementById('stage-canvas');
    let renderer = new Renderer(canvas, -240, 240, -180, 180);
    installFastSvgSkin(renderer);
    renderer._rwAttachVm?.(vm);
    vm.setStageSize(480, 360);
    vm.attachRenderer(renderer);

    canvas.addEventListener('webglcontextlost', event => {
        event.preventDefault();
        console.warn('[RustWarp] Stage WebGL context lost');
    }, false);
    canvas.addEventListener('webglcontextrestored', () => {
        console.info('[RustWarp] Stage WebGL context restored');
        try {
            const w = vm.runtime.stageWidth || 480;
            const h = vm.runtime.stageHeight || 360;
            const hq = Boolean(renderer.useHighQualityRender);
            const oldOverlay = renderer.overlayContainer;
            const nextRenderer = new Renderer(canvas, -w / 2, w / 2, -h / 2, h / 2);
            installFastSvgSkin(nextRenderer);
            nextRenderer._rwAttachVm?.(vm);
            nextRenderer.setUseHighQualityRender(hq);
            const overlays = document.getElementById('stage-overlays');
            if (overlays) {
                if (oldOverlay && oldOverlay.parentNode === overlays) {
                    overlays.removeChild(oldOverlay);
                }
                overlays.prepend(nextRenderer.overlayContainer);
            }
            vm.attachRenderer(nextRenderer);
            renderer = nextRenderer;
            if (vm.runtime.ext_pen && vm.runtime.ext_pen._penSkinId >= 0) {
                vm.runtime.ext_pen._penSkinId = nextRenderer.createPenSkin();
                vm.runtime.ext_pen._penDrawableId = nextRenderer.createDrawable('pen');
                nextRenderer.updateDrawableSkinId(vm.runtime.ext_pen._penDrawableId, vm.runtime.ext_pen._penSkinId);
            }
            for (const target of vm.runtime.targets) {
                target.drawableID = nextRenderer.createDrawable(target.isStage ? 'background' : 'sprite');
                for (const costume of target.sprite.costumes) {
                    costume.skinId = null;
                }
                if (target.sprite.costumes.length > 0) {
                    target.setCostume(target.currentCostume);
                }
                target.updateAllDrawableProperties?.();
            }
            const cw = canvas.clientWidth || w;
            const ch = canvas.clientHeight || h;
            nextRenderer.resize(cw, ch);
            nextRenderer.draw();
        } catch (error) {
            reportError(error, 'Stage WebGL restore');
        }
    }, false);
    vm.attachV2BitmapAdapter(new BitmapAdapter());
    vm.setVideoProvider(new VideoProvider());
    try {
        const audioEngine = new AudioEngine();
        vm.attachAudioEngine(audioEngine);
    } catch (error) {
        console.warn('[RustWarp] Audio initialization failed:', error);
    }
    const editorAudio = getEditorAudioContext();
    const audioSupported = Boolean(vm.runtime.audioEngine && editorAudio);
    emit('audioSupportChanged', {supported: audioSupported});
    if (vm.runtime.audioEngine?.audioContext || editorAudio) {
        // Unlock WebAudio on capture-phase user gestures even when eframe calls stopPropagation.
        const contextsToUnlock = () => [vm.runtime.audioEngine?.audioContext, getEditorAudioContext()].filter(Boolean);
        const detachAudioUnlock = () => {
            window.removeEventListener('pointerdown', unlockAudio, true);
            window.removeEventListener('mousedown', unlockAudio, true);
            window.removeEventListener('keydown', unlockAudio, true);
            window.removeEventListener('touchstart', unlockAudio, true);
        };
        const unlockAudio = () => {
            const list = contextsToUnlock();
            if (list.length === 0) return;
            if (list.every(ctx => ctx.state === 'running')) {
                detachAudioUnlock();
                return;
            }
            for (const ctx of list) {
                if (ctx.state === 'suspended') {
                    Promise.resolve(ctx.resume()).then(() => {
                        if (contextsToUnlock().every(c => c.state === 'running')) detachAudioUnlock();
                    }).catch(() => {});
                }
            }
        };
        window.addEventListener('pointerdown', unlockAudio, {capture: true, passive: true});
        window.addEventListener('mousedown', unlockAudio, {capture: true, passive: true});
        window.addEventListener('keydown', unlockAudio, {capture: true, passive: true});
        window.addEventListener('touchstart', unlockAudio, {capture: true, passive: true});
    }
    for (const font of ['Helvetica Neue', 'Helvetica', 'Arial']) vm.runtime.fontManager.restrictFont(font);
    vm.runtime.fontManager.on('change', () => {
        const fonts = vm.runtime.fontManager.getFonts().map(({name, family, system, fallback, data}) => ({
            name,
            family,
            system: Boolean(system),
            fallback: fallback ?? '',
            data: data ? Buffer.from(data).toString('base64') : null
        }));
        emit('costumeFontsChanged', {fonts});
    });
    vm.setLocale('en', {});
    vm.setInEditor(true);
    vm.initialized = true;
    renderer.draw();

    const urlParams = new URLSearchParams(location.search);
    const isPixelTest = urlParams.get('pixeltest') === '1';
    // The route comes from `web/routing.js` (port of scratch-gui's `WildcardRouter`),
    // so the pathname/query/hash rules live in one place for the preloader, the host
    // and the tests. `/addons` is a separate document upstream (`playground/addons`),
    // and `main.js` never boots the VM there.
    const route = isPixelTest
        ? {embedded: false, fullscreen: false, playerOnly: false, projectId: null, addons: false}
        : resolveRoute({
            pathname: location.pathname,
            search: location.search,
            hash: location.hash,
            protocol: location.protocol,
        });
    const truthyParam = name => urlParams.has(name) && !['0', 'false', 'no', 'off'].includes((urlParams.get(name) || '').toLowerCase());
    const isEmbedded = route.embedded;
    const isFullscreenRoute = route.fullscreen;
    const isPlayerOnly = route.playerOnly;
    const isFullscreenInit = isFullscreenRoute;
    const urlProjectTitle = !isPixelTest && urlParams.get('project_title') ? urlParams.get('project_title') : null;
    const forcedWarpTimer = !isPixelTest && (urlParams.has('stuck') || urlParams.has('warp_timer'));
    let awaitingFullscreenExit = isFullscreenInit;
    let playerOnly = isPlayerOnly;
    let inEditor = !isPlayerOnly;
    let isFullscreenState = isFullscreenInit;

    const stage = connectStage(vm, editorCanvas, emit, reportError);
    // The editor is the only mode that materializes a block workspace; the player / fullscreen /
    // embed modes skip it, exactly like TurboWarp's player (web/project-guard.js).
    const workspaceMode = {
        inEditor: () => inEditor,
        onWorkspaceRejected: message => reportProjectRejected(message),
        shouldEmitWorkspace: () => loadGate.shouldEmitWorkspace(),
    };
    const {
        updateToolbox,
        invalidateWorkspaceCache,
        beginProjectLoad,
        respondUnknownPlatform,
        invalidateBlocksJson,
        evaluateExtensionMenu,
    } = connectEvents(vm, stage, emit, reportError, emitBinary, workspaceMode);
    vm.on('PROJECT_RUN_START', () => {
        renderer._rwPrioritizeRunSkins?.(vm, 0);
    });
    // `tw-state-manager-hoc.jsx:401-481` mirrors runtime settings into `location.search`.
    // `syncUrlParams` is hoisted below; the listeners fire after startup, so the ordering
    // is safe even though `host` is still being built here.
    for (const event of [
        'FRAMERATE_CHANGED',
        'INTERPOLATION_CHANGED',
        'STAGE_SIZE_CHANGED',
        'RUNTIME_OPTIONS_CHANGED',
        'COMPILER_OPTIONS_CHANGED',
        'TURBO_MODE_ON',
        'TURBO_MODE_OFF',
    ]) {
        vm.on(event, () => window.rustwarpHost?.syncUrlParams?.());
    }
    vm.renderer.on('UseHighQualityRenderChanged', () => window.rustwarpHost?.syncUrlParams?.());
    let fileHandle = null;
    const isFileSystemAccessSupported = () =>
        typeof window.showSaveFilePicker === 'function' && window.self === window.top;
    const emitFsAccess = () => emit('fileSystemAccessChanged', {
        available: isFileSystemAccessSupported(),
        handle_name: fileHandle?.name ?? null,
    });
    const clearFileHandle = () => {
        if (fileHandle !== null) {
            fileHandle = null;
            emitFsAccess();
        }
    };

    const file = document.getElementById('project-file');
    file.addEventListener('change', event => {
        const selected = event.target.files[0];
        file.value = '';
        if (selected) {
            clearFileHandle();
            enqueue(async () => {
                const loadToken = loadGate.capture();
                const bytes = await selected.arrayBuffer();
                if (!loadGate.isCurrent(loadToken)) return;
                return loadProject(
                    bytes,
                    selected.name.replace(/\.sb[23]?$/i, ''),
                    null,
                    {explicitTitle: true, loadToken},
                );
            }, 'Load project file');
        }
    });


    /**
     * `WildcardRouter.generateURL` + the `history.pushState` in
     * `tw-state-manager-hoc.jsx:384-399`, which fires whenever the project id,
     * player-only or fullscreen state changes: the pathname carries the project id
     * and mode, and `location.search` / `location.hash` are preserved verbatim.
     * The router also refreshes `link[rel=canonical]` to `<origin>/<id>`, exactly
     * like `WildcardRouter.generateURL` (tw-state-manager-hoc.jsx:227-228).
     */
    const buildRouteUrl = ({pid, isPlayer, isFullscreen}) => {
        const path = generateRoutePath({
            projectId: pid && pid !== '0' ? pid : null,
            playerOnly: isPlayer,
            fullscreen: isFullscreen,
        });
        const canonical = canonicalProjectUrl({projectId: pid, origin: location.origin});
        let link = document.querySelector('link[rel=canonical]');
        if (!link) {
            link = document.createElement('link');
            link.rel = 'canonical';
            document.head.append(link);
        }
        link.href = canonical;
        return `${path}${location.search}${location.hash}`;
    };

    /**
     * Pushes the current mode into `history` like upstream, which runs on every
     * project-id / player-only / fullscreen change. Embedded documents have
     * `routingStyle="none"` and never rewrite their URL
     * (scratch-gui `playground/embed.jsx:66`).
     *
     * No popstate flag: `buildRouteUrl` is a pure function of the live mode and
     * `location`, and `applyBrowserRoute` derives the mode *from* the URL, so a
     * popstate produces a URL identical to the current one and nothing is pushed.
     * Keeping a flag out of the way means a mode change can never leave the address
     * bar and the UI out of sync.
     */
    const syncHistoryUrl = () => {
        if (isEmbedded || isPixelTest || typeof history?.pushState !== 'function') return;
        const nextUrl = buildRouteUrl({
            pid: projectId,
            isPlayer: playerOnly,
            isFullscreen: isFullscreenState,
        });
        const currentUrl = `${location.pathname}${location.search}${location.hash}`;
        if (nextUrl !== currentUrl) {
            try {
                history.pushState(
                    {playerOnly, fullscreen: isFullscreenState, projectId},
                    '',
                    nextUrl,
                );
            } catch {
                // Ignore history restrictions in opaque/sandboxed origins.
            }
        }
    };
    /**
     * Publishes the current mode to Rust. `applyBrowserRoute` (popstate/hashchange)
     * and the JS-initiated commands below both use it, so the wasm UI's `player_only`
     * and `fullscreen` always agree with `location.pathname`.
     */
    const emitRouteChanged = () => emit('routeChanged', {
        player_only: playerOnly,
        fullscreen: isFullscreenState,
        project_id: projectId,
    });

    const RTL_LOCALES = new Set(['ar', 'ckb', 'fa', 'he', 'ug', 'ur']);
    const syncDocumentDir = locale => {
        const base = String(locale || 'en').split('-')[0].toLowerCase();
        document.documentElement.setAttribute('dir', RTL_LOCALES.has(base) ? 'rtl' : 'ltr');
    };
    let projectChanged = false;
    vm.on('PROJECT_CHANGED', () => {
        projectChanged = true;
    });
    window.addEventListener('beforeunload', event => {
        if (projectChanged && !isEmbedded) {
            event.preventDefault();
            event.returnValue = '';
        }
    });
    const emitFullscreenChange = () => emit('windowFullscreenChanged', {
        fullscreen: Boolean(document.fullscreenElement || document.webkitFullscreenElement),
    });
    document.addEventListener('fullscreenchange', emitFullscreenChange);
    document.addEventListener('webkitfullscreenchange', emitFullscreenChange);

    if (isEmbedded) {
        document.documentElement.style.background = 'transparent';
        document.body.style.background = 'transparent';
    }

    vm.setFramerate(30);
    vm.setInterpolation(false);
    vm.setCompilerOptions({enabled: true, warpTimer: !isPlayerOnly});
    vm.setRuntimeOptions({maxClones: 300, miscLimits: true, fencing: true});
    renderer.setUseHighQualityRender(false);
    vm.setInEditor(!isPlayerOnly);
    stage.setEditorDragStyle(!isPlayerOnly && !isFullscreenInit);

    if (!isPixelTest) {
        if (urlParams.has('size')) {
            const match = /^(\d+)[^\d]+(\d+)$/.exec((urlParams.get('size') || '').trim());
            if (match) {
                const w = Math.max(1, Math.min(4096, Number(match[1])));
                const h = Math.max(1, Math.min(4096, Number(match[2])));
                if (Number.isFinite(w) && Number.isFinite(h)) vm.setStageSize(w, h);
            }
        }
        if (urlParams.has('fps')) {
            const rawFps = urlParams.get('fps');
            const fps = Number(rawFps);
            if (rawFps !== null && rawFps.trim() !== '' && Number.isFinite(fps) && fps >= 0) {
                vm.setFramerate(fps);
            }
        } else if (urlParams.has('60fps')) {
            vm.setFramerate(60);
        }
        if (urlParams.has('interpolate')) vm.setInterpolation(true);
        if (urlParams.has('hqpen')) renderer.setUseHighQualityRender(true);
        if (urlParams.has('turbo')) vm.setTurboMode(true);
        if (urlParams.has('stuck') || urlParams.has('warp_timer')) vm.setCompilerOptions({warpTimer: true});
        if (urlParams.has('nocompile')) vm.setCompilerOptions({enabled: false});
        if (urlParams.has('clones')) {
            const rawClones = (urlParams.get('clones') || '').trim();
            if (rawClones.toLowerCase() === 'infinity') {
                vm.setRuntimeOptions({maxClones: Infinity});
            } else if (rawClones !== '') {
                const clones = Number(rawClones);
                if (Number.isFinite(clones) && clones >= 0) vm.setRuntimeOptions({maxClones: clones});
            }
        }
        if (urlParams.has('offscreen')) vm.setRuntimeOptions({fencing: false});
        if (urlParams.has('limitless')) vm.setRuntimeOptions({miscLimits: false});
    }

    const security = installSecurityManager(vm, emit, isEmbedded);
    const cloudHost = !isPixelTest && urlParams.has('cloud_host')
        ? (urlParams.get('cloud_host') ?? '')
        : null;
    const editor = editorActions(vm, stage, emit, enqueue, {
        loadProject, captureLoad: () => loadGate.capture(), title: () => title, projectId: () => projectId,
        isEmbedded,
        isPlayerOnly,
        urlUsername: !isPixelTest && urlParams.has('username') ? urlParams.get('username') : null,
        cloudHost,
        security,
    });
    emitFsAccess();

    if (!isPixelTest) {
        for (const extUrl of urlParams.getAll('extension')) {
            enqueue(async () => {
                try {
                    await vm.extensionManager.loadExtensionURL(extUrl);
                } catch (error) {
                    emit('extensionLoadError', {message: String(error?.message || error)});
                }
            }, 'Load URL extension');
        }
    }

    let precompileTimer = null;
    let startingGreenFlag = false;
    let audio = null;
    let projectLoading = false;
    let pendingLoadEndConfirm = false;
    let lastModalBlocked = false;
    let loadEndRetryHandle = null;
    const cancelLoadEndRetry = () => {
        if (loadEndRetryHandle !== null) {
            if (typeof cancelAnimationFrame === 'function') {
                cancelAnimationFrame(loadEndRetryHandle);
            } else {
                clearTimeout(loadEndRetryHandle);
            }
            loadEndRetryHandle = null;
        }
    };
    const scheduleLoadEndRetry = finishedGen => {
        cancelLoadEndRetry();
        let remaining = 60;
        let unblockedTicks = 0;
        const scheduleNext = fn => (typeof requestAnimationFrame === 'function'
            ? requestAnimationFrame(fn)
            : setTimeout(fn, 16));
        const tick = () => {
            loadEndRetryHandle = null;
            if (!pendingLoadEndConfirm || projectLoading || finishedGen !== projectGen) {
                return;
            }
            if (lastModalBlocked) {
                unblockedTicks = 0;
                if (!events.some(ev => ev.type === 'projectLoadEnd' || ev.type === 'projectLoaded')) {
                    emit('projectLoadEnd');
                }
                onEvents?.();
            } else {
                unblockedTicks++;
                if (unblockedTicks >= 5) {
                    pendingLoadEndConfirm = false;
                    return;
                }
            }
            remaining--;
            if (remaining > 0) {
                loadEndRetryHandle = scheduleNext(tick);
            }
        };
        loadEndRetryHandle = scheduleNext(tick);
    };

    /**
     * Build and send the workspace once, when entering the editor.
     *
     * In the player / fullscreen / embed the workspace is never materialized
     * (web/project-guard.js documents #700594743); "See inside" and a direct editor URL are the
     * only paths that do it. `invalidateWorkspaceCache` drops any frame cached for another mode.
     */
    function emitWorkspaceForEditor() {
        // Back during an in-flight `vm.quit()` / `vm.loadProject` must not serialize
        // the workspace of a runtime that load is tearing down.
        if (!loadGate.shouldEmitWorkspace()) return;
        invalidateWorkspaceCache();
        try {
            vm.emitWorkspaceUpdate();
        } catch (error) {
            if (error instanceof ProjectRejected) {
                reportProjectRejected(error.message);
                return;
            }
            reportError(error, 'workspaceUpdate');
        }
    }

    async function loadProject(data, nextTitle = 'Project', nextId = null, opts = {}) {
        // Callers that await before invoking this pass the token they captured
        // before that await. Capturing here is already too late for them.
        const token = opts.loadToken ?? loadGate.capture();
        if (!loadGate.isCurrent(token)) return;
        // Pending from here, including the extension prompt, so Back to `/` can
        // queue the default project before `vm.quit`.
        loadGate.noteLoadStarted(token);
        try {
        const creating = data === defaultProject;
        // Pre-work ceilings (web/project-guard.js): cheap header-only checks that must run before
        // `extractProjectJson`, `tryFastLoadSb3` or `vm.loadProject` touch the bytes. A rejected
        // archive never reaches JSZip, whose inflation of a bomb is exactly the stall to avoid.
        try {
            if (!creating) guardProjectInput(data);
        } catch (error) {
            if (!loadGate.isCurrent(token)) return;
            if (!(error instanceof ProjectRejected)) throw error;
            reportProjectRejected(error.message);
            return;
        }
        if (!loadGate.isCurrent(token)) return;
        const preJson = creating ? null : await extractProjectJson(data).catch(error => {
            if (!loadGate.isCurrent(token)) return undefined;
            if (error instanceof ProjectRejected) {
                reportProjectRejected(error.message);
                return undefined;
            }
            throw error;
        });
        // `undefined` means the streaming inflate guard refused the archive, or a newer
        // navigation superseded this load while the bytes were inflating.
        if (preJson === undefined || !loadGate.isCurrent(token)) return;
        // Editor mode only: the block-graph walk rejects a shared-suffix DAG such as #700594743
        // before the workspace is built. The player never builds a workspace, so it keeps loading
        // every project TurboWarp's player loads.
        if (preJson && !creating) {
            try {
                guardProjectJson(preJson, undefined, {validateBlocks: inEditor});
            } catch (error) {
                if (!(error instanceof ProjectRejected)) throw error;
                reportProjectRejected(error.message);
                return;
            }
            // Let the loading overlay paint before the (potentially multi-second) asset work.
            await yieldToBrowser();
            if (!loadGate.isCurrent(token)) return;
        }
        if (preJson) {
            // Approval writes happen inside this try. Returning on a stale token
            // still runs the finally, so the shared set cannot outlive the load.
            let accepted = false;
            try {
                const allowed = await security.precheckProjectJson(preJson, () => loadGate.isCurrent(token));
                accepted = Boolean(allowed) && loadGate.isCurrent(token);
                if (!loadGate.isCurrent(token)) return;
                if (!allowed) {
                    emit('projectLoadEnd');
                    return;
                }
            } finally {
                if (!accepted) security.clearProjectApprovedExtensions();
            }
        }
        // A navigation that arrived during the awaits above owns the page now.
        // Do not `quit()` the VM or let scratch-vm emit the new workspace.
        if (!loadGate.beginVmMutation(token)) return;
        // Before scratch-vm's first `emitWorkspaceUpdate` of this project. A latch set
        // by "See inside" on a rejected graph must not swallow the new sprite's binary.
        beginProjectLoad();
        let emittedLoadStart = false;
        let loadHadError = false;
        if (!isPixelTest && !creating) {
            emittedLoadStart = true;
            projectLoading = true;
            pendingLoadEndConfirm = false;
            cancelLoadEndRetry();
            emit('projectLoadStart', {creating});
        }
        projectGen++;
        if (precompileTimer !== null) {
            clearTimeout(precompileTimer);
            precompileTimer = null;
        }
        while (thumbQueue.length > 0) resolveThumbJob(thumbQueue.pop());
        thumbByKey.clear();
        binaryEvents.length = 0;
        deferredBinary.length = 0;
        holdingBinary = true;
        renderer._rwResetPrehydrate?.();
        stage.finishPress();
        audio?.stopSoundPreview();
        audio?.['soundRecorder.cancel']?.();
        vm.quit();
        try {
            const fastStatus = await tryFastLoadSb3(vm, data, json => security.precheckProjectJson(
                json,
                () => loadGate.isCurrent(token),
            ));
            if (!loadGate.isCurrent(token)) return;
            if (fastStatus === 'aborted') {
                emit('projectLoadEnd');
                return;
            }
            if (fastStatus !== 'loaded') {
                await vm.loadProject(data);
            }
            // scratch-vm emits the workspace inside the await above. A navigation in
            // that window already suppressed it (`shouldEmitWorkspace`). Publishing
            // state or history after that is the other half: do it only if this
            // token is still the latest, and only after the awaits below so Back
            // during skin hydration cannot observe a half-written `projectId`.
            if (!loadGate.isCurrent(token)) return;
            renderer.draw();
            await renderer._rwWaitHydratingSkins?.();
            if (!loadGate.isCurrent(token)) return;
            renderer.draw();
            renderer._rwStartBackgroundPrehydrate?.(vm);
            const normalizedMeta = nextId && nextId !== '0' ? normalizeProjectMeta(opts.meta) : null;
            projectMeta = normalizedMeta;
            const resolvedTitle = (!opts.explicitTitle && !urlProjectTitle && normalizedMeta?.title)
                ? normalizedMeta.title
                : (urlProjectTitle && !opts.explicitTitle && nextTitle === 'Project' ? urlProjectTitle : nextTitle);
            title = resolvedTitle;
            projectId = nextId;
            projectChanged = false;
            editor.projectLoaded();
            emitProjectMetadata(!opts.explicitTitle && resolvedTitle === 'Project' && !normalizedMeta?.title);
            const loadedGen = projectGen;
            if (vm.runtime.compilerOptions?.enabled && typeof vm.runtime.precompile === 'function') {
                precompileTimer = setTimeout(() => {
                    precompileTimer = null;
                    if (loadedGen === projectGen && !startingGreenFlag && vm.runtime.threads.length === 0) {
                        try {
                            vm.runtime.precompile();
                        } catch {
                            // Ignore compiler errors on malformed projects; runtime will fall back.
                        }
                    }
                }, 50);
            }
            emit('projectLoaded');
            // Extension events may arrive while loading, before Rust resets its
            // project state. Re-send the complete definitions after that reset.
            updateToolbox();
            holdingBinary = false;
            if (deferredBinary.length > 0) {
                const pending = deferredBinary;
                deferredBinary = [];
                for (let i = 0; i < pending.length; i++) emitBinary(pending[i]);
                onEvents?.();
            }
        } catch (error) {
            if (!loadGate.isCurrent(token)) return;
            loadHadError = true;
            if (vm.runtime.targets.length === 0) {
                try {
                    if (vm.runtime._monitorState?.clear) {
                        vm.runtime._monitorState = vm.runtime._monitorState.clear();
                    }
                    stage.updateMonitors([]);
                    renderer.draw();
                } catch {}
                title = 'Project';
                projectId = null;
                projectMeta = null;
                projectChanged = false;
                emitProjectMetadata(true);
            }
            // `containers/gui.jsx:79-91` only renders the friendly page for the two known load
            // errors and rethrows everything else into `containers/error-boundary.jsx`, which shows
            // the crash screen. A rejected *file upload* has its own dialog instead
            // (`lib/sb-file-uploader-hoc.jsx:335-344` → `tw-invalid-project-modal`), so the two
            // paths must not merge; callers that load a document pass `origin: 'document'`.
            if (opts.origin === 'document') {
                emit('error', {
                    message: String(error?.message || error),
                    operation: 'Load project document',
                });
            } else {
                emit('projectLoadError', {message: String(error?.message || error)});
            }
        } finally {
            const {restartVm} = settleLoad(loadGate, token);
            if (emittedLoadStart) {
                projectLoading = false;
                if (restartVm) {
                    pendingLoadEndConfirm = !loadHadError;
                    if (pendingLoadEndConfirm) {
                        scheduleLoadEndRetry(projectGen);
                    }
                } else {
                    // The overlay belongs to this load. The replacement (or `/`)
                    // must not inherit a spinner for a project that will not run.
                    pendingLoadEndConfirm = false;
                    cancelLoadEndRetry();
                    emit('projectLoadEnd');
                }
            }
            security.clearProjectApprovedExtensions();
            holdingBinary = false;
            if (deferredBinary.length > 0) deferredBinary.length = 0;
            if (restartVm) {
                // Warm the stage renderer before the editor asks for a stage rect:
                // this overlaps its first shader compile and draw with the Wasm load.
                stage.warmup(
                    Number(vm.runtime.stageWidth) || 480,
                    Number(vm.runtime.stageHeight) || 360,
                );
                vm.start();
            } else {
                // `installTargets` already put the superseded project in the runtime.
                // Leave it stopped; the route's replacement load owns `vm.start()`.
                vm.quit();
            }
        }
        } finally {
            loadGate.noteLoadFinished(token);
        }
    }

    async function saveProject(filename = title) {
        emit('showAlert', {alert_id: 'saving'});
        try {
            const blob = await vm.saveProjectSb3();
            download(blob, withExtension(filename || 'Project', '.sb3'));
            projectChanged = false;
            emitBinary(frameProjectSaved(new Uint8Array(await blob.arrayBuffer())));
        } catch (error) {
            emit('showAlert', {alert_id: 'savingError'});
            throw error;
        }
    }

    async function writeProjectToHandle(handle) {
        emit('showAlert', {alert_id: 'saving'});
        try {
            const blob = await vm.saveProjectSb3();
            const writable = await handle.createWritable();
            await writable.write(blob);
            await writable.close();
            projectChanged = false;
            emit('projectSaved', {bytes: []});
        } catch (error) {
            emit('showAlert', {alert_id: 'savingError'});
            throw error;
        }
    }

    async function saveAsNew() {
        if (!isFileSystemAccessSupported()) {
            return saveProject();
        }
        let handle;
        try {
            handle = await window.showSaveFilePicker({
                suggestedName: withExtension(title || 'Project', '.sb3'),
                types: [{
                    description: 'Scratch 3 Project',
                    accept: {'application/x.scratch.sb3': ['.sb3']},
                }],
                excludeAcceptAllOption: true,
            });
        } catch (error) {
            if (error?.name === 'AbortError') {
                emit('closeAlert', {alert_id: 'saving'});
                return;
            }
            emit('showAlert', {alert_id: 'savingError'});
            throw error;
        }
        await writeProjectToHandle(handle);
        fileHandle = handle;
        const nextTitle = handle.name?.replace(/\.sb3$/i, '') || title;
        if (nextTitle && nextTitle !== title) {
            title = nextTitle;
            emitProjectMetadata(false);
        }
        emitFsAccess();
    }

    async function saveToHandle() {
        if (fileHandle) {
            return writeProjectToHandle(fileHandle);
        }
        return saveAsNew();
    }

    async function smartSave() {
        if (isFileSystemAccessSupported()) {
            return fileHandle ? saveToHandle() : saveAsNew();
        }
        return saveProject();
    }

    function dispatchBlock(event, listener = event.listener ?? 'workspace') {
        invalidateWorkspaceCache();
        const data = decodeBlockEvent(event);
        switch (listener) {
        case 'workspace':
            vm.blockListener(data);
            break;
        case 'flyout':
            vm.flyoutBlockListener(data);
            vm.monitorBlockListener(data);
            break;
        case 'variable':
            vm.variableListener(data);
            break;
        case 'monitor':
            vm.monitorBlockListener(data);
            break;
        default:
            throw new Error(`Unknown Blockly listener: ${listener}`);
        }
    }

    const assets = assetMethods(vm);
    const actions = assetActions(vm, assets, enqueue, editor.rememberDeletion);
    audio = audioMethods(vm, emit, assets.addSound);
    const loadExtension = async (value, unsandboxed) => {
        if (typeof unsandboxed === 'boolean') {
            security.trustCustomExtension(value, unsandboxed);
        }
        try {
            return await vm.extensionManager.loadExtensionURL(value);
        } catch (error) {
            emit('extensionLoadError', {message: String(error?.message || error)});
        }
    };

    const raw = {
        ...assets,
        ...actions,
        ...audio,
        ...editor.raw,
        loadProjectFile: () => file.click(),
        loadDefaultProject: () => {
            clearFileHandle();
            return loadProject(defaultProject);
        },
        'tw.newProject': () => {
            clearFileHandle();
            return loadProject(defaultProject);
        },
        'tw.setProjectTitle': next => raw.setProjectTitle(next),
        'tw.setLocale': async (locale, messages) => {
            if (typeof locale === 'string' && locale) {
                document.documentElement.lang = locale;
                syncDocumentDir(locale);
                const msgMap = messages && typeof messages === 'object' ? messages : {};
                await vm.setLocale(locale, msgMap);
                invalidateBlocksJson();
                updateToolbox();
            }
        },
        'tw.reload': () => window.location.reload(),
        // `ProjectInput` の Enter は TurboWarp では `setProjectId` → `location.href = '/<id>'`
        // （`lib/tw-navigation-utils.js:5-11`、wildcard ルーティング）。新しい文書として
        // 読み込むので、履歴は `[/, /<id>]` になる。RustWarp のプレイヤー画面も同じ
        // 遷移にして、ホスト内ロード（`loadProjectId`）で URL だけ書き換えるのではなく
        // 実際にその URL を開く。
        'tw.openProjectRoute': id => {
            const raw = String(id ?? '').trim();
            const numeric = /^#?(\d+)$/.exec(raw)?.[1];
            if (!numeric) throw new Error(`Invalid Scratch project ID: ${raw}`);
            window.location.href = `/${numeric}`;
        },
        'tw.setInEditor': next => {
            const ed = Boolean(next);
            if (ed && awaitingFullscreenExit) {
                // `?fullscreen` starts outside the editor; Rust's initial frame sends
                // `tw.setInEditor(true)` while fullscreen is still active, so keep
                // `warpTimer` disabled until fullscreen is exited into the editor.
                return;
            }
            const changedMode = inEditor !== ed;
            inEditor = ed;
            playerOnly = !ed;
            // Push the URL before touching the runtime: the address bar must never
            // depend on a VM/editor call succeeding.
            if (changedMode) syncHistoryUrl();
            vm.setInEditor(ed);
            vm.setCompilerOptions({warpTimer: ed || forcedWarpTimer});
            window.rustwarpHost?.addons?.setEditorMode?.(ed);
            if (ed) {
                editor.markEnteredEditor();
                if (changedMode) emitWorkspaceForEditor();
            }
            if (changedMode) {
                // Rust owns the mode; `routeChanged` keeps its `player_only` /
                // `fullscreen` in step with the URL pushed above (scratch-gui routes
                // the same transitions through Redux). It is idempotent when Rust
                // initiated the change itself.
                emitRouteChanged();
            }
        },
        'tw.syncRoute': (nextPlayerOnly, nextFullscreen) => {
            const nextPlayer = Boolean(nextPlayerOnly);
            const nextFs = Boolean(nextFullscreen);
            const changed = nextPlayer !== playerOnly || nextFs !== isFullscreenState;
            playerOnly = nextPlayer;
            inEditor = !nextPlayer;
            isFullscreenState = nextFs;
            if (changed && inEditor) {
                // Entering the editor from the player: build the workspace now, once. A rejected
                // graph fails here (`reportProjectRejected`) instead of on an endless VM tick.
                emitWorkspaceForEditor();
            }
            if (changed) {
                syncHistoryUrl();
                emitRouteChanged();
            }
        },
        'tw.fetchFeaturedProjects': async (studioId = '27205657', offset = 0) => {
            const safeOffset = Math.max(0, Math.floor(Number(offset) || 0));
            try {
                const projects = await fetchFeaturedProjects(studioId, safeOffset);
                emit('featuredProjectsLoaded', {
                    projects,
                    offset: safeOffset,
                    done: projects.length < 40,
                });
            } catch {
                emit('featuredProjectsLoaded', {
                    projects: [],
                    offset: safeOffset,
                    done: true,
                });
            }
        },
        'tw.securityManagerResponse': (id, allowed, unsandboxed) =>
            security.respond(id, Boolean(allowed), Boolean(unsandboxed)),
        'tw.unknownPlatformResponse': id => respondUnknownPlatform(id),
        'tw.saveToHandle': saveToHandle,
        'tw.saveAsNew': saveAsNew,
        'tw.smartSave': smartSave,
        'tw.setWindowFullscreen': enabled => {
            if (enabled) {
                if (!document.fullscreenElement) {
                    document.documentElement.requestFullscreen?.().catch?.(() => {});
                }
            } else if (document.fullscreenElement) {
                document.exitFullscreen?.().catch?.(() => {});
            }
        },
        setFramerate: fps => {
            if (!Number.isFinite(fps) || fps < 0) throw new Error('Expected a non-negative framerate');
            return vm.setFramerate(fps);
        },
        saveProject,
        setProjectTitle: next => { title = next; },
        setCompilerOptions: options => vm.setCompilerOptions(options),
        setRuntimeOptions: options => vm.setRuntimeOptions(options.maxClones === null ?
            {...options, maxClones: Infinity} : options),
        setStageSize: (width, height) => vm.setStageSize(width, height),
        'renderer.setUseHighQualityRender': enabled => renderer.setUseHighQualityRender(enabled),
        setEditorDragStyle: enabled => {
            const dragStyle = Boolean(enabled);
            stage.setEditorDragStyle(dragStyle);
            if (dragStyle && awaitingFullscreenExit) {
                awaitingFullscreenExit = false;
                inEditor = true;
                playerOnly = false;
                vm.setInEditor(true);
                vm.setCompilerOptions({warpTimer: true});
                window.rustwarpHost?.addons?.setEditorMode?.(true);
                editor.markEnteredEditor();
                emitWorkspaceForEditor();
            }
        },
        highlightTarget: id => stage.highlightTarget(id),
        'peripheral.scan': extId => vm.scanForPeripheral(extId),
        'peripheral.connect': (extId, peripheralId) => vm.connectPeripheral(extId, peripheralId),
        'peripheral.disconnect': extId => vm.disconnectPeripheral(extId),
        getBlocksXML: id => updateToolbox(id == null ? vm.editingTarget : getTarget(vm, id)),
        getBlocksJSON: id => updateToolbox(id == null ? vm.editingTarget : getTarget(vm, id)),
        getCostumeThumbnail: request => emitCostumeThumbnail(vm, emitBinary, request),
        getSoundBuffer: (index, id) => emitSoundData(vm, emitBinary, index, id),
        blockListener: event => dispatchBlock(event, 'workspace'),
        flyoutBlockListener: event => dispatchBlock(event, 'flyout'),
        variableListener: event => dispatchBlock(event, 'variable'),
        monitorBlockListener: event => dispatchBlock(event, 'monitor'),
        clearFlyoutBlocks: () => vm.clearFlyoutBlocks(),
        refreshWorkspace: () => vm.refreshWorkspace(),
        storeProjectOptions: () => vm.storeProjectOptions(),
        loadExtensionURL: loadExtension,
        'extensionManager.loadExtensionURL': loadExtension,
        handleExtensionButtonPress: value => vm.handleExtensionButtonPress(value),
        shareBlocksToTarget: async (blocks, target, source) => {
            const sourceTarget = (source && vm.runtime.getTargetById(source)) || vm.editingTarget;
            let resolved = blocks;
            if (Array.isArray(blocks) && blocks.length > 0 && typeof blocks[0] === 'string' && sourceTarget) {
                resolved = blocks
                    .map(id => sourceTarget.blocks.getBlock(id))
                    .filter(Boolean);
            }
            await vm.shareBlocksToTarget(resolved, target, sourceTarget?.id ?? source);
            vm.emitWorkspaceUpdate();
        },
        addSprite: input => vm.addSprite(Array.isArray(input) ? Uint8Array.from(input) : input),
        duplicateSprite: id => vm.duplicateSprite(id),
        renameSprite: (id, name) => {
            vm.renameSprite(id, name);
            vm.emitWorkspaceUpdate();
        },
        reorderTarget: (from, to) => vm.reorderTarget(from, to),
        postSpriteInfo: data => vm.postSpriteInfo(data),
        setCostume: (value, id) => {
            const target = getTarget(vm, id);
            const index = typeof value === 'object' ? value.index : value;
            target.setCostume(index);
            vm.emitTargetsUpdate();
        },
        reorderCostume: (...args) => {
            const ok = vm.reorderCostume(...args);
            if (ok) vm.emitTargetsUpdate();
            return ok;
        },
        reorderSound: (...args) => {
            const ok = vm.reorderSound(...args);
            if (ok) vm.emitTargetsUpdate();
            return ok;
        },
        shareCostumeToTarget: async (costumeIndex, targetId) => {
            await vm.shareCostumeToTarget(costumeIndex, targetId);
            vm.emitTargetsUpdate();
        },
        shareSoundToTarget: async (soundIndex, targetId) => {
            await vm.shareSoundToTarget(soundIndex, targetId);
            vm.emitTargetsUpdate();
        },
        setVariableValue: (...args) => vm.setVariableValue(...args),
        applyFolderReorder: spec => {
            if (!spec || typeof spec !== 'object') return;
            const {kind, targetId, movingIndices, insertIndex, newFolder, updateFolder} = spec;
            if (!Array.isArray(movingIndices) || movingIndices.length === 0) return;
            const movingSet = new Set(movingIndices);
            if (kind === 'sprite') {
                const stages = vm.runtime.targets.filter(t => t.isStage);
                const sprites = vm.runtime.targets.filter(t => !t.isStage);
                const moving = [];
                const remaining = [];
                for (let i = 0; i < sprites.length; i++) {
                    if (movingSet.has(i)) moving.push(sprites[i]);
                    else remaining.push(sprites[i]);
                }
                const at = Math.max(0, Math.min(insertIndex | 0, remaining.length));
                remaining.splice(at, 0, ...moving);
                vm.runtime.targets = [...stages, ...remaining];
                if (updateFolder) {
                    for (const t of moving) {
                        const nextName = setFolderOfName(t.getName(), newFolder || null, true);
                        vm.renameSprite(t.id, nextName);
                    }
                }
                vm.emitTargetsUpdate();
                vm.emitWorkspaceUpdate();
                vm.runtime.emitProjectChanged();
            } else if (kind === 'costume' || kind === 'sound') {
                const target = getTarget(vm, targetId);
                const list = kind === 'costume' ? target.sprite.costumes : target.sprite.sounds;
                const currentCostume = kind === 'costume' ? list[target.currentCostume] : null;
                const moving = [];
                const remaining = [];
                for (let i = 0; i < list.length; i++) {
                    if (movingSet.has(i)) moving.push(list[i]);
                    else remaining.push(list[i]);
                }
                const at = Math.max(0, Math.min(insertIndex | 0, remaining.length));
                remaining.splice(at, 0, ...moving);
                if (kind === 'costume') {
                    target.sprite.costumes = remaining;
                } else {
                    target.sprite.sounds = remaining;
                }
                if (updateFolder) {
                    for (const item of moving) {
                        item.name = setFolderOfName(item.name, newFolder || null, false);
                    }
                }
                if (kind === 'costume' && currentCostume) {
                    const nextIdx = target.sprite.costumes.indexOf(currentCostume);
                    if (nextIdx !== -1) target.currentCostume = nextIdx;
                }
                vm.emitTargetsUpdate();
                vm.runtime.emitProjectChanged();
            }
        },
        renameFolder: (kind, targetId, oldFolder, newFolder) => {
            if (!oldFolder) return;
            const nextFolder = newFolder ? String(newFolder) : null;
            if (kind === 'sprite') {
                const stages = vm.runtime.targets.filter(t => t.isStage);
                const sprites = vm.runtime.targets.filter(t => !t.isStage);
                for (const t of sprites) {
                    if (getFolderFromName(t.getName()) === oldFolder) {
                        vm.renameSprite(t.id, setFolderOfName(t.getName(), nextFolder, true));
                    }
                }
                vm.runtime.targets = [
                    ...stages,
                    ...fixOrderOfItemsInFolders(vm.runtime.targets.filter(t => !t.isStage), t => t.getName()),
                ];
                vm.emitTargetsUpdate();
                vm.emitWorkspaceUpdate();
                vm.runtime.emitProjectChanged();
            } else if (kind === 'costume' || kind === 'sound') {
                const target = getTarget(vm, targetId);
                const list = kind === 'costume' ? target.sprite.costumes : target.sprite.sounds;
                const currentCostume = kind === 'costume' ? list[target.currentCostume] : null;
                for (const item of list) {
                    if (getFolderFromName(item.name) === oldFolder) {
                        item.name = setFolderOfName(item.name, nextFolder, false);
                    }
                }
                const fixed = fixOrderOfItemsInFolders(list, item => item.name);
                if (kind === 'costume') {
                    target.sprite.costumes = fixed;
                    if (currentCostume) {
                        const nextIdx = target.sprite.costumes.indexOf(currentCostume);
                        if (nextIdx !== -1) target.currentCostume = nextIdx;
                    }
                } else {
                    target.sprite.sounds = fixed;
                }
                vm.emitTargetsUpdate();
                vm.runtime.emitProjectChanged();
            }
        },
        setItemFolder: (kind, targetId, itemKey, newFolder) => {
            const nextFolder = newFolder ? String(newFolder) : null;
            if (kind === 'sprite') {
                const target = vm.runtime.getTargetById(String(itemKey));
                if (!target || target.isStage) return;
                vm.renameSprite(target.id, setFolderOfName(target.getName(), nextFolder, true));
                const stages = vm.runtime.targets.filter(t => t.isStage);
                const sprites = vm.runtime.targets.filter(t => !t.isStage);
                vm.runtime.targets = [...stages, ...fixOrderOfItemsInFolders(sprites, t => t.getName())];
                vm.emitTargetsUpdate();
                vm.emitWorkspaceUpdate();
                vm.runtime.emitProjectChanged();
            } else if (kind === 'costume' || kind === 'sound') {
                const target = getTarget(vm, targetId);
                const list = kind === 'costume' ? target.sprite.costumes : target.sprite.sounds;
                const idx = Number(itemKey);
                if (!Number.isInteger(idx) || idx < 0 || idx >= list.length) return;
                const currentCostume = kind === 'costume' ? list[target.currentCostume] : null;
                list[idx].name = setFolderOfName(list[idx].name, nextFolder, false);
                const fixed = fixOrderOfItemsInFolders(list, item => item.name);
                if (kind === 'costume') {
                    target.sprite.costumes = fixed;
                    if (currentCostume) {
                        const nextIdx = target.sprite.costumes.indexOf(currentCostume);
                        if (nextIdx !== -1) target.currentCostume = nextIdx;
                    }
                } else {
                    target.sprite.sounds = fixed;
                }
                vm.emitTargetsUpdate();
                vm.runtime.emitProjectChanged();
            }
        },
        setPaintEyedropper: enabled => stage.setPaintEyedropper(Boolean(enabled)),
        addSystemFont: (name, fallback) => vm.runtime.fontManager.addSystemFont(name, fallback || 'sans-serif'),
        addCustomFont: (name, fallback, format, bytes) => {
            const storage = vm.runtime.storage;
            const asset = storage.createAsset(
                storage.AssetType.Font,
                format || 'ttf',
                Uint8Array.from(bytes),
                null,
                true,
            );
            return vm.runtime.fontManager.addCustomFont(name, fallback || 'sans-serif', asset);
        },
        deleteFont: index => vm.runtime.fontManager.deleteFont(index),
        pickCustomFontFile: () => {
            const input = document.createElement('input');
            input.type = 'file';
            input.accept = '.ttf,.otf,.woff,.woff2';
            input.addEventListener('change', async () => {
                const selected = input.files?.[0];
                if (!selected) return;
                try {
                    const data = new Uint8Array(await selected.arrayBuffer());
                    const ext = (selected.name.split('.').pop() || 'ttf').toLowerCase();
                    const format = ['ttf', 'otf', 'woff', 'woff2'].includes(ext) ? ext : 'ttf';
                    const name = selected.name.replace(/\.[^.]+$/, '') || 'Custom Font';
                    const storage = vm.runtime.storage;
                    const asset = storage.createAsset(storage.AssetType.Font, format, data, null, true);
                    vm.runtime.fontManager.addCustomFont(name, 'sans-serif', asset);
                } catch (error) {
                    reportError(error, 'pickCustomFontFile');
                }
            });
            input.click();
        },
    };

    const rawObjects = {
        addSound: raw.addSound,
        updateSoundBuffer: raw.updateSoundBuffer,
        'tw.newProject': raw.loadDefaultProject,
        'tw.setProjectTitle': ({title}) => raw.setProjectTitle(title),
        'tw.setLocale': ({locale, messages}) => raw['tw.setLocale'](locale, messages),
    };

    const immediate = new Set([
        'loadProjectFile', 'openURL', 'tw.openPackager', 'tw.openProjectPage',
        'tw.setWindowFullscreen', 'tw.saveToHandle', 'tw.saveAsNew', 'tw.smartSave', 'saveProject',
        'tw.securityManagerResponse', 'tw.unknownPlatformResponse',
        'uploadSprite', 'uploadCostume', 'uploadBackdrop', 'uploadSound', 'playSoundPreview', 'stopSoundPreview',
        'pickCustomFontFile', 'setPaintEyedropper', 'highlightTarget',
    ]);

    const commands = {
        greenFlag: async () => {
            if (precompileTimer !== null) {
                clearTimeout(precompileTimer);
                precompileTimer = null;
            }
            startingGreenFlag = true;
            try {
                await renderer._rwPrioritizeRunSkins?.(vm, 400);
                vm.greenFlag();
            } finally {
                startingGreenFlag = false;
            }
        },
        stopAll: () => {
            stage.finishPress();
            audio.stopSoundPreview();
            vm.stopAll();
        },
        setEditingTarget: ({id}) => vm.setEditingTarget(getTarget(vm, id).id),
        loadProject: ({bytes}) => {
            clearFileHandle();
            return loadProject(Uint8Array.from(bytes));
        },
        loadProjectUrl: async ({url}) => {
            clearFileHandle();
            const loadToken = loadGate.capture();
            try {
                const data = await loadProjectUrl(url);
                if (!loadGate.isCurrent(loadToken)) return;
                return await loadProject(data, 'Project', null, {origin: 'document', loadToken});
            } catch (error) {
                if (!loadGate.isCurrent(loadToken)) return;
                if (handleStructuredProjectError(error)) return;
                throw error;
            }
        },
        loadProjectId: async ({id}) => {
            clearFileHandle();
            const loadToken = loadGate.capture();
            const normalizedId = scratchId(id);
            let fetchedMeta = null;
            let loadFinished = false;
            const onMeta = rawMeta => {
                fetchedMeta = rawMeta;
                if (!loadGate.isCurrent(loadToken)) return;
                if (loadFinished && normalizedId && projectId === normalizedId) {
                    const nextMeta = normalizeProjectMeta(rawMeta);
                    projectMeta = nextMeta;
                    if (!urlProjectTitle && nextMeta?.title) {
                        title = nextMeta.title;
                    }
                    emitProjectMetadata(false);
                }
            };
            try {
                const data = await loadProjectId(id, onMeta);
                if (!loadGate.isCurrent(loadToken)) return;
                await loadProject(data, 'Project', normalizedId, {meta: fetchedMeta, origin: 'document', loadToken});
                if (!loadGate.isCurrent(loadToken)) return;
                loadFinished = true;
                syncHistoryUrl();
            } catch (error) {
                if (!loadGate.isCurrent(loadToken)) return;
                if (handleStructuredProjectError(error)) return;
                throw error;
            }
        },
        saveProject: () => saveProject(),
        setTurboMode: ({enabled}) => vm.setTurboMode(enabled),
        setFramerate: ({fps}) => vm.setFramerate(fps),
        setInterpolation: ({enabled}) => vm.setInterpolation(enabled),
        setHighQualityPen: ({enabled}) => renderer.setUseHighQualityRender(enabled),
        setStageSize: ({width, height}) => vm.setStageSize(width, height),
        blockEvent: ({json}) => dispatchBlock(JSON.parse(json)),
        getToolbox: ({target}) => raw.getBlocksXML(target),
        getCostumeAsset: command => emitCostumeAsset(vm, emit, command),
        getCostumeThumbnail: command => emitCostumeThumbnail(vm, emitBinary, command),
        getSoundSamples: command => emitSoundSamples(vm, emitBinary, command),
        raw: ({method, args_json}) => {
            const args = JSON.parse(args_json);
            if (args && typeof args === 'object' && !Array.isArray(args) &&
                Object.hasOwn(rawObjects, method)) {
                return rawObjects[method](args);
            }
            if (!Object.hasOwn(raw, method)) throw new Error(`Unknown runtime method: ${method}`);
            if (!Array.isArray(args)) throw new Error('Raw command arguments must be an array');
            return raw[method](...args);
        },
    };

    window.rustwarpHost = {
        send(json) {
            try {
                const command = JSON.parse(json);
                if (!Object.hasOwn(commands, command.type)) throw new Error(`Unknown command: ${command.type}`);
                if (command.type === 'raw' && immediate.has(command.method)) {
                    // Keep browser pickers and popups within the current user gesture.
                    const result = commands.raw(command);
                    return result?.catch?.(error => reportError(error, command.method));
                } else if (command.type === 'getCostumeThumbnail') {
                    return enqueueThumbnail(command);
                } else {
                    const name = command.type === 'raw' ? command.method : command.type;
                    return enqueue(() => commands[command.type](command), name);
                }
            } catch (error) {
                reportError(error, 'Invalid command');
            }
        },
        poll() {
            if (events.length === 0) return '[]';
            const pending = events;
            events = [];
            return JSON.stringify(pending);
        },
        pollBinary() {
            if (binaryEvents.length === 0) return null;
            const pending = binaryEvents;
            binaryEvents = [];
            return concatBinaryFrames(pending);
        },
        setStageRect(json) {
            try {
                const rect = JSON.parse(json);
                if (rect === null || (Array.isArray(rect) && rect.length === 4 && rect.every(Number.isFinite))) {
                    stage.setRect(rect);
                }
            } catch (error) {
                reportError(error, 'setStageRect');
            }
        },
        setStageInputBlocked(modalOpen, popupOpen, popupRectsJson = '[]') {
            const blocked = Boolean(modalOpen);
            lastModalBlocked = blocked;
            if (!blocked) {
                pendingLoadEndConfirm = false;
                cancelLoadEndRetry();
            } else if (pendingLoadEndConfirm && !projectLoading) {
                // If an external poll() consumer drained projectLoaded before Rust polled it,
                // re-emit projectLoadEnd so the loading overlay cannot stay stuck blocking stage input.
                if (!events.some(ev => ev.type === 'projectLoadEnd' || ev.type === 'projectLoaded')) {
                    emit('projectLoadEnd');
                }
                onEvents?.();
            }
            let rects = [];
            if (Array.isArray(popupRectsJson)) {
                rects = popupRectsJson;
            } else if (typeof popupRectsJson === 'string' && popupRectsJson.length > 0) {
                try {
                    const parsed = JSON.parse(popupRectsJson);
                    if (Array.isArray(parsed)) rects = parsed;
                } catch {
                    rects = [];
                }
            }
            stage.setInputBlocked(blocked, Boolean(popupOpen), rects);
        },
        get playerOnly() {
            return playerOnly;
        },
        /**
         * `tw-state-manager-hoc.jsx:401-481`: whenever a runtime setting changes,
         * mirror it into `location.search` with `history.replaceState` so the URL
         * stays shareable. Shared by every mode, like upstream.
         */
        syncUrlParams() {
            if (isPixelTest || typeof history?.replaceState !== 'function') return;
            const runtime = vm.runtime;
            const ro = runtime.runtimeOptions || {};
            const co = runtime.compilerOptions || {};
            const width = runtime.stageWidth || 480;
            const height = runtime.stageHeight || 360;
            const next = runtimeSearchParams({
                params: new URLSearchParams(location.search),
                customStageSize: width === 480 && height === 360 ? null : {width, height},
                framerate: runtime.frameLoop?.framerate ?? 30,
                interpolation: Boolean(runtime.interpolationEnabled),
                turbo: Boolean(runtime.turboMode),
                highQualityPen: Boolean(renderer.useHighQualityRender),
                compilerOptions: co,
                runtimeOptions: ro,
                isPlayerOnly: playerOnly,
            });
            const search = searchParamsToString(next);
            if (location.search === search) return;
            try {
                history.replaceState(history.state, '', `${location.pathname}${search}${location.hash}`);
            } catch {
                // Ignore restricted history APIs (e.g. sandboxed iframes).
            }
        },
        setCloudEnabled(enabled, opts) {
            editor.setCloudEnabled(enabled, opts);
        },
        setEventCallback(callback) {
            onEvents = callback;
            if (events.length || binaryEvents.length) onEvents();
        },
        notify() {
            onEvents?.();
        },
        resyncState() {
            emitProjectMetadata();
            emit('hasCloudVariablesChanged', {has_cloud_variables: Boolean(vm.runtime.hasCloudData?.())});
            vm.emitTargetsUpdate?.(false);
            vm.emitWorkspaceUpdate?.();
            emit('framerateChanged', {fps: vm.runtime.frameLoop?.framerate ?? 30});
            emit('interpolationChanged', {enabled: Boolean(vm.runtime.interpolationEnabled)});
            emit('stageSizeChanged', {width: vm.runtime.stageWidth || 480, height: vm.runtime.stageHeight || 360});
            const ro = vm.runtime.runtimeOptions || {};
            emit('runtimeOptionsChanged', {
                fencing: ro.fencing !== false,
                misc_limits: ro.miscLimits !== false,
                max_clones: Number.isFinite(ro.maxClones) ? ro.maxClones : null,
            });
            const co = vm.runtime.compilerOptions || {};
            emit('compilerOptionsChanged', {
                enabled: co.enabled !== false,
                warp_timer: Boolean(co.warpTimer),
            });
            emitFsAccess();
            editor.emitCloudState();
        },
        dropFiles(zone, files, options) {
            return actions.dropFiles(zone, files, options, async selected => {
                clearFileHandle();
                const loadToken = loadGate.capture();
                const bytes = await selected.arrayBuffer();
                if (!loadGate.isCurrent(loadToken)) return;
                return loadProject(
                    bytes,
                    selected.name.replace(/\.sb[23]?$/i, ''),
                    null,
                    {explicitTitle: true, loadToken},
                );
            });
        },
        getExtensionMenu(opcode, fieldName) {
            const options = evaluateExtensionMenu(opcode, fieldName);
            return options === null ? null : JSON.stringify(options);
        },
        getEditorAudioContext,
    };

    function handleStructuredProjectError(error) {
        if (error instanceof ProjectUnsharedError) {
            emit('projectLoadError', {kind: 'unshared', message: error.message, more_url: null});
            return true;
        }
        if (error instanceof ProjectUnavailableLegalReasons) {
            emit('projectLoadError', {kind: 'legal', message: error.message, more_url: error.moreUrl ?? null});
            return true;
        }
        return false;
    }

    function scratchId(value) {
        return /^#?(\d+)(?:\?|$)/.exec(value)?.[1] ?? null;
    }

    return {
        vm,
        start() {
            // `WildcardRouter.onhashchange` (tw-state-manager-hoc.jsx:160-172) is a
            // *two*-step history change: `replaceState` drops the hash from the current
            // entry, then the project-id change runs `generateURL` + `pushState`, which
            // adds `/<id>` as a new entry. `/#104` therefore ends as `[/, /104]` and
            // `back` returns to the hash-free `/`; `#104` on `/editor` pushes
            // `/104/editor`. Run it before the initial project is read so the id, the
            // hash `?token=` and the mode all come from the rewritten URL.
            if (!isEmbedded && !isPixelTest) {
                const history_ = hashRouteHistory({
                    pathname: location.pathname,
                    search: location.search,
                    hash: location.hash,
                    protocol: location.protocol,
                });
                if (history_ !== null) {
                    try {
                        history.replaceState(history.state, '', history_.replacedUrl);
                        // Step 2 only happens when the id actually changed, like
                        // `onSetProjectId` returning early for the current id.
                        if (history_.pushedUrl !== history_.replacedUrl) {
                            history.pushState(history.state, '', history_.pushedUrl);
                        }
                    } catch {
                        // Ignore restricted history APIs (e.g. sandboxed iframes).
                    }
                }
            }
            const loadByIdWithMeta = async (rawInput, nextId, {updateHistory = false, loadToken = loadGate.capture()} = {}) => {
                let fetchedMeta = null;
                let loadFinished = false;
                const onMeta = rawMeta => {
                    fetchedMeta = rawMeta;
                    if (!loadGate.isCurrent(loadToken)) return;
                    if (loadFinished && nextId && projectId === nextId) {
                        const nextMeta = normalizeProjectMeta(rawMeta);
                        projectMeta = nextMeta;
                        if (!urlProjectTitle && nextMeta?.title) {
                            title = nextMeta.title;
                        }
                        emitProjectMetadata(false);
                    }
                };
                const data = await loadProjectId(rawInput, onMeta);
                if (!loadGate.isCurrent(loadToken)) return;
                await loadProject(data, 'Project', nextId, {meta: fetchedMeta, origin: 'document', loadToken});
                if (!loadGate.isCurrent(loadToken)) return;
                loadFinished = true;
                if (updateHistory) syncHistoryUrl();
            };

            const initialToken = loadGate.capture();
            const initial = enqueue(async () => {
                if (!loadGate.isCurrent(initialToken)) return;
                const initialId = urlParams.has('project_url') ? null : extractProjectIdFromLocation();
                let fetchedMeta = null;
                let loadFinished = false;
                const onMeta = rawMeta => {
                    fetchedMeta = rawMeta;
                    if (!loadGate.isCurrent(initialToken)) return;
                    if (loadFinished && initialId && projectId === initialId) {
                        const nextMeta = normalizeProjectMeta(rawMeta);
                        projectMeta = nextMeta;
                        if (!urlProjectTitle && nextMeta?.title) {
                            title = nextMeta.title;
                        }
                        emitProjectMetadata(false);
                    }
                };
                try {
                    const data = await initialProject(onMeta);
                    if (!loadGate.isCurrent(initialToken)) return;
                    await loadProject(data, 'Project', initialId, {meta: fetchedMeta, origin: 'document', loadToken: initialToken});
                    if (!loadGate.isCurrent(initialToken)) return;
                    loadFinished = true;
                    if (isEmbedded && truthyParam('autoplay')) {
                        vm.greenFlag();
                    }
                } catch (error) {
                    if (!loadGate.isCurrent(initialToken)) return;
                    if (handleStructuredProjectError(error)) {
                        vm.start();
                        return;
                    }
                    throw error;
                }
            }, 'Load initial project');

            const applyBrowserRoute = () => {
                if (isEmbedded || isPixelTest) return;
                const route = parseRouteFromLocation();
                const wasEditor = inEditor;
                // Bump the load generation before any VM work, including when Back
                // lands on `/` (no project id). Otherwise the in-flight load of the
                // id we just left `pushState`s that id over the Back destination.
                const plan = planBrowserNavigation(loadGate, route.projectId, projectId);
                // The extension prompt shares this queue with the replacement load.
                // Dismiss it now so a late Allow cannot write the shared approval set,
                // and so the replacement is not stuck behind the stale modal.
                if (plan.supersededLoad) security.dismissActivePrompt();
                playerOnly = route.playerOnly;
                inEditor = !route.playerOnly;
                isFullscreenState = route.fullscreen;
                vm.setInEditor(inEditor);
                vm.setCompilerOptions({warpTimer: inEditor || forcedWarpTimer});
                window.rustwarpHost?.addons?.setEditorMode?.(inEditor);
                if (inEditor) {
                    editor.markEnteredEditor();
                    // Back/forward from the player into the editor: materialize the workspace once,
                    // the same way "See inside" does. Skip it when a load has already quit the VM.
                    if (!wasEditor && plan.allowWorkspace) emitWorkspaceForEditor();
                }
                emitRouteChanged();
                if (plan.queueProjectId) {
                    const loadToken = plan.loadToken;
                    const requestedId = plan.queueProjectId;
                    const hashQuery = location.hash.includes('?') ? location.hash.slice(location.hash.indexOf('?')) : '';
                    enqueue(async () => {
                        if (!loadGate.isCurrent(loadToken)) return;
                        try {
                            await loadByIdWithMeta(`${requestedId}${hashQuery}`, requestedId, {loadToken});
                        } catch (error) {
                            if (!loadGate.isCurrent(loadToken)) return;
                            if (handleStructuredProjectError(error)) return;
                            throw error;
                        }
                    }, 'Load project ID');
                } else if (plan.loadDefault) {
                    const loadToken = plan.loadToken;
                    enqueue(async () => {
                        if (!loadGate.isCurrent(loadToken)) return;
                        clearFileHandle();
                        return loadProject(defaultProject, 'Project', null, {loadToken});
                    }, 'Load default project');
                }
            };

            window.addEventListener('popstate', applyBrowserRoute);
            window.addEventListener('hashchange', applyBrowserRoute);
            return initial;
        },
    };
}
