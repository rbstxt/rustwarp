import {encodeWorkspaceBinary, frameWorkspaceBinary} from './workspace-binary.js';
import {ProjectRejected} from './project-guard.js';

const finite = (value, fallback) => Number.isFinite(value) ? value : fallback;

function costumeInfo(costume) {
    return {
        name: costume.name,
        asset_id: costume.assetId ?? '',
        data_format: costume.dataFormat ?? '',
        bitmap_resolution: finite(costume.bitmapResolution, 1),
        rotation_center_x: finite(costume.rotationCenterX, 0),
        rotation_center_y: finite(costume.rotationCenterY, 0),
        size: costume.size?.length === 2 && costume.size.every(Number.isFinite) ? Array.from(costume.size) : null,
    };
}

function soundInfo(sound) {
    return {
        name: sound.name,
        asset_id: sound.assetId ?? '',
        sound_id: sound.soundId ?? '',
        data_format: sound.dataFormat ?? '',
        rate: finite(sound.rate, 0),
        sample_count: finite(sound.sampleCount, 0),
    };
}

function targetInfo(target) {
    const vars = target.variables ? Object.values(target.variables) : [];
    return {
        id: target.id,
        name: target.name,
        is_stage: target.isStage,
        x: finite(target.x, 0),
        y: finite(target.y, 0),
        size: finite(target.size, 100),
        direction: finite(target.direction, 90),
        visible: target.visible ?? true,
        draggable: target.draggable ?? false,
        rotation_style: target.rotationStyle ?? 'all around',
        current_costume: target.currentCostume,
        costumes: target.costumes.map(costumeInfo),
        sounds: target.sounds.map(soundInfo),
        variables: vars.map(v => ({
            id: String(v.id ?? ''),
            name: String(v.name ?? ''),
            kind: String(v.type ?? ''),
            is_cloud: Boolean(v.isCloud),
        })),
    };
}

function normalizeMenuOptions(raw) {
    if (!Array.isArray(raw)) return [];
    const out = [];
    for (const item of raw) {
        if (typeof item === 'string' || typeof item === 'number') {
            const s = String(item);
            out.push([s, s]);
        } else if (Array.isArray(item) && item.length >= 2) {
            out.push([String(item[0] ?? ''), item[1] == null ? null : String(item[1])]);
        } else if (item && typeof item === 'object') {
            const text = String(item.text ?? item.value ?? '');
            const value = item.value == null ? text : String(item.value);
            out.push([text, value]);
        }
    }
    return out;
}

function prepareBlockJsonForTransport(blockJson, extensionMenuFns) {
    if (!blockJson || typeof blockJson !== 'object') return blockJson;
    let copy = null;
    for (const key of Object.keys(blockJson)) {
        if (!/^args\d+$/.test(key)) continue;
        const args = blockJson[key];
        if (!Array.isArray(args)) continue;
        let argsCopy = null;
        for (let j = 0; j < args.length; j++) {
            const arg = args[j];
            if (arg && typeof arg.options === 'function') {
                const fn = arg.options;
                const menuKey = `${blockJson.type}\0${arg.name}`;
                extensionMenuFns.set(menuKey, fn);
                let initial = [];
                try {
                    initial = normalizeMenuOptions(fn());
                } catch {
                    initial = [];
                }
                if (!copy) copy = {...blockJson};
                if (!argsCopy) {
                    argsCopy = args.slice();
                    copy[key] = argsCopy;
                }
                argsCopy[j] = {
                    ...arg,
                    options: initial,
                    dynamicMenu: menuKey,
                };
            }
        }
    }
    return copy ?? blockJson;
}

function prepareCategoryForTransport(category, extensionMenuFns) {
    if (!category || typeof category !== 'object') return category;
    const mapEntry = item => {
        if (!item || typeof item !== 'object' || !item.json) return item;
        const prepared = prepareBlockJsonForTransport(item.json, extensionMenuFns);
        return prepared === item.json ? item : {...item, json: prepared};
    };
    const next = {...category};
    if (Array.isArray(category.menus)) next.menus = category.menus.map(mapEntry);
    if (Array.isArray(category.blocks)) next.blocks = category.blocks.map(mapEntry);
    next.customFieldTypes = Object.fromEntries(
        Object.entries(category.customFieldTypes ?? {}).map(([name, field]) => [
            name, {...field, scratchBlocksDefinition: mapEntry(field.scratchBlocksDefinition)}
        ])
    );
    return next;
}

export function connectEvents(vm, stage, emit, reportError, emitBinary, mode = null) {
    const runtime = vm.runtime;
    // Workspace trees are only materialized for the editor. In the player / fullscreen / embed,
    // TurboWarp never builds a block workspace, and neither do we: encoding 1,413 records that
    // expand to ~1M blocks is the entire #700594743 freeze (web/project-guard.js).
    const inEditorMode = () => (typeof mode?.inEditor === 'function' ? Boolean(mode.inEditor()) : true);
    const onWorkspaceRejected = message => {
        if (typeof mode?.onWorkspaceRejected === 'function') mode.onWorkspaceRejected(message);
        else reportError(new ProjectRejected(message), 'workspaceUpdate');
    };
    let cachedBlocksJson = null;
    const encodedWorkspaceCache = new Map();
    const extensionMenuFns = new Map();
    const evaluateExtensionMenu = (opcode, fieldName) => {
        const fn = extensionMenuFns.get(`${opcode}\0${fieldName}`);
        if (typeof fn !== 'function') return null;
        try {
            return normalizeMenuOptions(fn()).filter(pair => pair[1] !== null);
        } catch {
            return [];
        }
    };
    const getBlocksJson = () => {
        if (cachedBlocksJson === null) {
            // scratch-vm runtime.js:getBlocksJSON returns only ordinary blocks.
            // scratch-gui containers/blocks.jsx:handleExtensionAdded also defines
            // the reporter menus and custom field shadows for every category.
            const shadowDefinitions = runtime._blockInfo.flatMap(category => [
                ...category.menus.map(menu => menu.json),
                ...Object.values(category.customFieldTypes).map(field => field.scratchBlocksDefinition.json),
            ]);
            const raw = [...runtime.getBlocksJSON(), ...shadowDefinitions].map(entry => {
                if (typeof entry === 'string') return entry;
                return prepareBlockJsonForTransport(entry, extensionMenuFns);
            });
            cachedBlocksJson = JSON.stringify(raw);
        }
        return cachedBlocksJson;
    };
    const updateToolbox = (target = vm.editingTarget) => emit('toolboxUpdate', {
        target: target?.id ?? null,
        xml: runtime.getBlocksXML(target).map(category => category.xml).join(''),
        blocks_json: getBlocksJson(),
    });

    let lastTargetsSignature = null;
    let lastTargetsEmitAt = 0;
    let pendingTargetsPayload = null;
    let targetsFlushTimer = null;

    const structuralSignature = (targetList, editingTarget) => {
        let sig = `${editingTarget ?? ''}|${targetList.length}`;
        for (let i = 0; i < targetList.length; i++) {
            const t = targetList[i];
            const c = t.costumes;
            const s = t.sounds;
            sig += `|${t.id}:${t.name}:${c.length}:${s.length}:`;
            for (let j = 0; j < c.length; j++) {
                sig += `${c[j].assetId ?? ''},${c[j].name};`;
            }
            for (let j = 0; j < s.length; j++) {
                sig += `${s[j].soundId ?? ''},${s[j].assetId ?? ''},${s[j].name};`;
            }
            if (t.variables) {
                for (const id in t.variables) {
                    const v = t.variables[id];
                    sig += `${id}:${v.name}:${v.type ?? ''}:${v.isCloud ? 1 : 0};`;
                }
            }
        }
        return sig;
    };

    const flushPendingTargets = () => {
        if (targetsFlushTimer !== null) {
            clearTimeout(targetsFlushTimer);
            targetsFlushTimer = null;
        }
        if (!pendingTargetsPayload) return;
        const {targetList, editingTarget} = pendingTargetsPayload;
        pendingTargetsPayload = null;
        lastTargetsEmitAt = performance.now();
        emit('targetsUpdate', {
            targets: targetList.map(targetInfo),
            editing_target: editingTarget,
        });
    };

    const dynamicSignature = (targetList, editingTarget) => {
        let sig = `${editingTarget ?? ''}`;
        for (let i = 0; i < targetList.length; i++) {
            const t = targetList[i];
            if (t.id === editingTarget) {
                sig += `|E:${Math.round(t.x || 0)},${Math.round(t.y || 0)},${Math.round(t.size || 100)},${Math.round(t.direction || 90)},${t.visible ? 1 : 0},${t.currentCostume}`;
            } else {
                sig += `|${t.currentCostume}`;
            }
        }
        return sig;
    };

    let lastDynamicSignature = null;

    vm.on('targetsUpdate', ({targetList, editingTarget}) => {
        const sig = structuralSignature(targetList, editingTarget);
        const dyn = dynamicSignature(targetList, editingTarget);
        const running = runtime.threads.length > 0;
        const now = performance.now();
        const structuralChange = sig !== lastTargetsSignature;
        const dynamicChange = dyn !== lastDynamicSignature;
        lastTargetsSignature = sig;
        if (!structuralChange && !dynamicChange) {
            return;
        }
        lastDynamicSignature = dyn;
        const minInterval = running ? 250 : 0;
        if (!running || structuralChange || now - lastTargetsEmitAt >= minInterval) {
            pendingTargetsPayload = {targetList, editingTarget};
            flushPendingTargets();
        } else {
            pendingTargetsPayload = {targetList, editingTarget};
            if (targetsFlushTimer === null) {
                targetsFlushTimer = setTimeout(flushPendingTargets, Math.max(16, minInterval - (now - lastTargetsEmitAt)));
            }
        }
    });

    // Fast binary workspace bridge: bypasses multi-megabyte XML string generation &
    // JSON escaping unless external listeners are explicitly attached to `workspaceUpdate`.
    const origEmitWorkspaceUpdate = vm.emitWorkspaceUpdate.bind(vm);
    // Set once a malicious/invalid graph was reported, so the workspace is not retried on every
    // VM event (the guard would reject it again, and the error dialog must stay a single event).
    // Cleared at the start of a project load, before scratch-vm's first `emitWorkspaceUpdate`
    // (`installTargets`, virtual-machine.js), and on `BLOCKS_NEED_UPDATE` *before* the VM's own
    // listener emits. `PROJECT_CHANGED` also fires for edits inside one project, so it must not
    // clear the latch.
    let workspaceRejected = false;
    const workspaceEmitsAllowed = () =>
        typeof mode?.shouldEmitWorkspace !== 'function' || mode.shouldEmitWorkspace();
    vm.emitWorkspaceUpdate = function fastEmitWorkspaceUpdate() {
        // A superseded load, or Back during `vm.quit()`, must not touch the workspace.
        // The VM may already be between `clear()` and `installTargets`.
        if (!workspaceEmitsAllowed()) return;
        const inEditor = inEditorMode();
        const stageTarget = runtime.getTargetForStage();
        if (inEditor && stageTarget?.variables) {
            const unused = new Set();
            for (const varId in stageTarget.variables) {
                if (stageTarget.variables[varId]?.type === 'broadcast_msg') {
                    unused.add(varId);
                }
            }
            if (unused.size > 0) {
                const targets = runtime.targets;
                for (let i = 0; i < targets.length && unused.size > 0; i++) {
                    const blocks = targets[i].blocks._blocks;
                    for (const blockId in blocks) {
                        const field = blocks[blockId].fields?.BROADCAST_OPTION;
                        if (field) {
                            unused.delete(field.id);
                            if (unused.size === 0) break;
                        }
                    }
                }
                if (unused.size > 0) {
                    encodedWorkspaceCache.clear();
                    for (const id of unused) {
                        delete stageTarget.variables[id];
                    }
                }
            }
        }
        if (vm.editingTarget) {
            // Player / fullscreen / embed: no workspace at all, matching TurboWarp's player, which
            // opens #700594743 in seconds precisely because it never builds one.
            if (inEditor && emitBinary && !workspaceRejected) {
                const targetId = vm.editingTarget.id;
                let frame = encodedWorkspaceCache.get(targetId);
                if (!frame) {
                    try {
                        const blob = encodeWorkspaceBinary(vm);
                        if (blob) {
                            frame = frameWorkspaceBinary(targetId, blob);
                            encodedWorkspaceCache.set(targetId, frame);
                        }
                    } catch (error) {
                        if (!(error instanceof ProjectRejected)) throw error;
                        // Stay latched for later workspace events in this project. A new load
                        // clears it first (`beginProjectLoad`); `BLOCKS_NEED_UPDATE` clears it
                        // before the VM listener emits, so a block edit retries once instead of
                        // skipping and raising the dialog on the edit after that.
                        workspaceRejected = true;
                        onWorkspaceRejected(error.message);
                    }
                }
                if (frame) {
                    emitBinary(frame);
                }
            }
            updateToolbox();
        }
        // External `workspaceUpdate` listeners get scratch-vm's recursive `toXML`, which is the
        // pathological path this guard exists to avoid: only the editor attaches them, and never
        // once the graph was rejected.
        if (inEditor && !workspaceRejected && vm.listenerCount('workspaceUpdate') > 0) {
            origEmitWorkspaceUpdate();
        }
    };
    const resetWorkspaceRejection = () => {
        workspaceRejected = false;
        encodedWorkspaceCache.clear();
    };
    // Host calls this before `vm.quit()`, and `deserializeProject` calls it again as its first
    // act, so the clear is in place before `installTargets` emits the new project's first
    // workspace update. `PROJECT_CHANGED` is not that signal: edits inside one project emit it
    // too, and it does not run before that first update.
    const beginProjectLoad = () => {
        resetWorkspaceRejection();
    };
    if (typeof vm.deserializeProject === 'function') {
        const origDeserializeProject = vm.deserializeProject.bind(vm);
        vm.deserializeProject = function deserializeProject(projectJSON, zip) {
            beginProjectLoad();
            return origDeserializeProject(projectJSON, zip);
        };
    }

    vm.on('PROJECT_CHANGED', () => {
        // In-project edits emit this too. Drop the cached frame only; leave the latch so a
        // rejected graph is not re-checked on every change.
        encodedWorkspaceCache.clear();
        emit('projectChanged');
    });
    // scratch-vm registers its `BLOCKS_NEED_UPDATE` listener first and that listener calls
    // `emitWorkspaceUpdate` synchronously (virtual-machine.js). Clearing from a later listener
    // skips the emit and the dialog comes back on the next edit. Prepend so the latch is down
    // before that call.
    if (typeof runtime.prependListener === 'function') {
        runtime.prependListener('BLOCKS_NEED_UPDATE', resetWorkspaceRejection);
    } else {
        const origRuntimeEmit = runtime.emit.bind(runtime);
        runtime.emit = function emitWithWorkspaceReset(type, ...args) {
            if (type === 'BLOCKS_NEED_UPDATE') resetWorkspaceRejection();
            return origRuntimeEmit(type, ...args);
        };
    }
    let lastAssetProgressAt = 0;
    runtime.on('ASSET_PROGRESS', (finished, total) => {
        const now = performance.now();
        if (finished >= total || now - lastAssetProgressAt >= 66) {
            lastAssetProgressAt = now;
            emit('assetProgress', {loaded: Number(finished) || 0, total: Number(total) || 0});
        }
    });

    let nextPlatformId = 0;
    const platformCallbacks = new Map();
    runtime.on('PLATFORM_MISMATCH', (platform, callback) => {
        const id = ++nextPlatformId;
        if (typeof callback === 'function') {
            platformCallbacks.set(id, callback);
        }
        emit('unknownPlatformPrompt', {
            id,
            name: typeof platform?.name === 'string' ? platform.name : null,
            url: typeof platform?.url === 'string' ? platform.url : null,
        });
    });
    const respondUnknownPlatform = id => {
        const cb = platformCallbacks.get(id);
        platformCallbacks.delete(id);
        if (typeof cb === 'function') cb();
    };

    runtime.on('RUNTIME_DISPOSED', () => {
        cachedBlocksJson = null;
        workspaceRejected = false;
        encodedWorkspaceCache.clear();
        extensionMenuFns.clear();
        lastTargetsSignature = null;
        pendingTargetsPayload = null;
        if (targetsFlushTimer !== null) {
            clearTimeout(targetsFlushTimer);
            targetsFlushTimer = null;
        }
        for (const [id] of platformCallbacks) {
            emit('unknownPlatformClose', {id});
        }
        platformCallbacks.clear();
        emit('hasCloudVariablesChanged', {has_cloud_variables: false});
    });
    runtime.on('HAS_CLOUD_DATA_UPDATE', has => {
        emit('hasCloudVariablesChanged', {has_cloud_variables: Boolean(has)});
    });
    vm.on('PROJECT_RUN_START', () => emit('runningChanged', {running: true}));
    vm.on('PROJECT_RUN_STOP', () => {
        flushPendingTargets();
        emit('runningChanged', {running: false});
    });
    vm.on('TURBO_MODE_ON', () => emit('turboModeChanged', {enabled: true}));
    vm.on('TURBO_MODE_OFF', () => emit('turboModeChanged', {enabled: false}));
    vm.on('FRAMERATE_CHANGED', fps => emit('framerateChanged', {fps}));
    vm.on('INTERPOLATION_CHANGED', enabled => emit('interpolationChanged', {enabled}));
    vm.on('STAGE_SIZE_CHANGED', (width, height) => {
        stage.resizeMonitors();
        emit('stageSizeChanged', {width, height});
    });
    vm.on('RUNTIME_OPTIONS_CHANGED', options => emit('runtimeOptionsChanged', {
        fencing: options.fencing,
        misc_limits: options.miscLimits,
        max_clones: Number.isFinite(options.maxClones) ? options.maxClones : null,
    }));
    vm.on('COMPILER_OPTIONS_CHANGED', options => emit('compilerOptionsChanged', {
        enabled: options.enabled,
        warp_timer: options.warpTimer,
    }));
    vm.renderer.on('UseHighQualityRenderChanged', enabled => emit('highQualityPenChanged', {enabled}));

    const updateExtension = type => category => {
        cachedBlocksJson = null;
        encodedWorkspaceCache.clear();
        const prepared = prepareCategoryForTransport(category, extensionMenuFns);
        emit(type, {id: category.id, category_json: JSON.stringify(prepared)});
        updateToolbox();
    };
    vm.on('EXTENSION_ADDED', updateExtension('extensionAdded'));
    vm.on('BLOCKSINFO_UPDATE', updateExtension('blocksInfoUpdate'));
    runtime.on('TOOLBOX_EXTENSIONS_NEED_UPDATE', () => {
        cachedBlocksJson = null;
        encodedWorkspaceCache.clear();
        updateToolbox();
    });
    let lastVisibleMonitorsKey = null;
    runtime.on('PROJECT_LOADED', () => {
        cachedBlocksJson = null;
        resetWorkspaceRejection();
        lastTargetsSignature = null;
        lastVisibleMonitorsKey = null;
        flushPendingTargets();
        emit('hasCloudVariablesChanged', {has_cloud_variables: Boolean(runtime.hasCloudData?.())});
    });
    vm.on('MONITORS_UPDATE', monitorMap => {
        const monitors = monitorMap.values().map(monitor => ({...monitor}));
        stage.updateMonitors(monitors);
        // Keep runtime.monitorBlocks in sync when monitors are hidden/shown from the Stage.
        for (let i = 0; i < monitors.length; i++) {
            const monitor = monitors[i];
            const block = runtime.monitorBlocks?.getBlock?.(monitor.id);
            if (block) {
                block.isMonitored = Boolean(monitor.visible);
            }
        }
        // Rust (rw-blocks) only reads `id` and `visible` for flyout checkboxes; avoid
        // flooding JSON every VM tick when only monitor values change.
        const visibleKey = monitors.filter(m => m.visible).map(m => m.id).sort().join('\0');
        if (visibleKey !== lastVisibleMonitorsKey) {
            lastVisibleMonitorsKey = visibleKey;
            const minimal = monitors.map(m => ({id: m.id, visible: Boolean(m.visible)}));
            emit('monitorsUpdate', {monitors_json: JSON.stringify(minimal)});
        }
    });

    for (const [name, type, active] of [
        ['SCRIPT_GLOW_ON', 'scriptGlow', true],
        ['SCRIPT_GLOW_OFF', 'scriptGlow', false],
        ['BLOCK_GLOW_ON', 'blockGlow', true],
        ['BLOCK_GLOW_OFF', 'blockGlow', false],
    ]) {
        vm.on(name, ({id}) => emit(type, {id, active}));
    }
    vm.on('VISUAL_REPORT', ({id, value}) => emit('visualReport', {id, value: String(value)}));
    vm.on('COMPILE_ERROR', (target, error) => {
        const msg = String(error);
        if (msg.includes('Script explicitly disables compilation')) return;
        emit('compileError', {sprite: target?.getName?.() ?? 'Stage', error: msg});
    });
    runtime.on('RUNTIME_STARTED', () => emit('clearCompileErrors'));
    for (const name of ['error', 'RUNTIME_ERROR']) {
        runtime.on(name, error => reportError(error, name));
    }
    const HARDWARE_EXTENSIONS = ['microbit', 'ev3', 'boost', 'wedo2', 'gdxfor'];
    const getConnectedHardwareExtensions = () =>
        HARDWARE_EXTENSIONS.filter(id => {
            try {
                return Boolean(vm.getPeripheralIsConnected(id));
            } catch {
                return false;
            }
        });
    vm.on('PERIPHERAL_LIST_UPDATE', list => {
        const peripherals = Object.values(list || {}).map(p => ({
            peripheral_id: String(p.peripheralId ?? ''),
            name: String(p.name ?? ''),
            rssi: Number.isFinite(p.rssi) ? Math.round(p.rssi) : -100,
        }));
        emit('peripheralListUpdate', {peripherals});
    });
    vm.on('PERIPHERAL_CONNECTED', () => {
        emit('peripheralConnected', {
            connected_extensions: getConnectedHardwareExtensions(),
        });
    });
    vm.on('PERIPHERAL_DISCONNECTED', () => {
        emit('peripheralDisconnected', {
            connected_extensions: getConnectedHardwareExtensions(),
        });
    });
    vm.on('PERIPHERAL_SCAN_TIMEOUT', () => emit('peripheralScanTimeout'));
    vm.on('PERIPHERAL_REQUEST_ERROR', err => emit('peripheralRequestError', {
        message: String(err?.message ?? err ?? ''),
    }));
    runtime.on('PERIPHERAL_CONNECTION_LOST_ERROR', data => {
        const extensionId = data?.extensionId ?? '';
        if (extensionId) emit('peripheralConnectionLost', {extension_id: extensionId});
        else reportError(data?.message ?? data, 'PERIPHERAL_CONNECTION_LOST_ERROR');
    });

    return {
        updateToolbox,
        invalidateWorkspaceCache: () => encodedWorkspaceCache.clear(),
        beginProjectLoad,
        respondUnknownPlatform,
        invalidateBlocksJson: () => { cachedBlocksJson = null; },
        evaluateExtensionMenu,
    };
}
