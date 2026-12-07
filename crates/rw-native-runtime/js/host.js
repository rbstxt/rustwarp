// Headless RustWarp host bridge inside V8.
// Wires TurboWarp's scratch-vm to rw_core::Command / rw_core::Event JSON messages.
// Licensed under GPL-3.0-only (RustWarp).
(function initNativeHost(g) {
    'use strict';

    const VirtualMachine = g.VirtualMachine;
    const ScratchStorage = g.ScratchStorage;
    if (!VirtualMachine) {
        throw new Error('VirtualMachine global not loaded before host.js');
    }

    const finite = (value, fallback) => (Number.isFinite(value) ? value : fallback);

    function costumeInfo(costume) {
        return {
            name: costume.name,
            asset_id: costume.assetId ?? '',
            data_format: costume.dataFormat ?? '',
            bitmap_resolution: finite(costume.bitmapResolution, 1),
            rotation_center_x: finite(costume.rotationCenterX, 0),
            rotation_center_y: finite(costume.rotationCenterY, 0),
            size: costume.size?.length === 2 && costume.size.every(Number.isFinite)
                ? Array.from(costume.size)
                : null,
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
        const costumes = target.costumes || target.sprite?.costumes || [];
        const sounds = target.sounds || target.sprite?.sounds || [];
        const name = typeof target.getName === 'function' ? target.getName() : (target.name ?? '');
        return {
            id: target.id,
            name,
            is_stage: Boolean(target.isStage),
            x: finite(target.x, 0),
            y: finite(target.y, 0),
            size: finite(target.size, 100),
            direction: finite(target.direction, 90),
            visible: target.visible ?? true,
            draggable: target.draggable ?? false,
            rotation_style: target.rotationStyle ?? 'all around',
            current_costume: target.currentCostume | 0,
            costumes: costumes.map(costumeInfo),
            sounds: sounds.map(soundInfo),
            variables: vars.map(v => ({
                id: String(v.id ?? ''),
                name: String(v.name ?? ''),
                kind: String(v.type ?? ''),
                is_cloud: Boolean(v.isCloud),
            })),
        };
    }

    function emit(type, data) {
        g.__rw_emit(JSON.stringify({type, ...data}));
    }

    // Rust sends already-decoded asset bytes as base64 (a JSON-safe transport that keeps the
    // raw-command API uniform). `atob` returns a Latin-1 string, so copy the code unit values.
    function base64Bytes(b64) {
        const raw = g.atob(String(b64 || ''));
        const out = new Uint8Array(raw.length);
        for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i) & 0xff;
        return out;
    }

    const vm = new VirtualMachine();
    vm.securityManager.canLoadExtensionFromProject = () => false;
    vm.setCompatibilityMode(true);
    vm.setCompilerOptions({enabled: true, warpTimer: false});
    vm.runtime.cloudOptions.limit = Infinity;

    const storage = new ScratchStorage();
    vm.attachStorage(storage);

    const renderer = new g.__rw_RustStageRenderer();
    vm.setStageSize(480, 360);
    vm.attachRenderer(renderer);
    const audio = new g.__rw_NativeAudioEngine();
    vm.attachAudioEngine(audio);
    vm.attachV2BitmapAdapter(new g.__rw_HeadlessBitmapAdapter());

    const runtime = vm.runtime;
    const builtins = new Set(['pen', 'music', 'videoSensing', 'text2speech', 'translate', 'makeymakey']);
    for (const id of Object.keys(vm.extensionManager.builtinExtensions)) {
        if (!builtins.has(id)) delete vm.extensionManager.builtinExtensions[id];
    }
    g.__rw_install_extensions(vm);
    runtime.on('PROJECT_STOP_ALL', () => audio.stopAllSounds());
    runtime.on('AFTER_EXECUTE', () => audio.pollVoices());
    runtime.on('RUNTIME_OPTIONS_CHANGED', options => {
        g.__rw_audio_set_misc_limits(options.miscLimits !== false);
    });
    runtime.on('targetWasRemoved', target => audio.stopTargetSounds(target.id));

    // -------------------------------------------------------------------------
    // Connect scratch-vm events -> rw_core::Event
    // -------------------------------------------------------------------------
    vm.on('targetsUpdate', ({targetList, editingTarget}) => {
        emit('targetsUpdate', {
            targets: targetList.map(targetInfo),
            editing_target: editingTarget ?? null,
        });
    });

    // -------------------------------------------------------------------------
    // Workspace materialization (editor only)
    // -------------------------------------------------------------------------
    // A player never builds a block workspace, which is why TurboWarp's player opens
    // #700594743 in ~2 seconds while an editor that eagerly serializes it hangs: 1,413 block
    // records whose `next` pointers share a tail expand to ~1M copies under a recursive walk.
    //
    // `scratch-vm`'s `emitWorkspaceUpdate` is the recursive encoder (`blocks.toXML`), and it
    // returns early only when nothing listens to `workspaceUpdate`. So the listener is attached
    // lazily, when the UI actually enters the editor, and `emitWorkspaceUpdate` is wrapped to
    // validate the graph first. `rw_core::Event::WorkspaceUpdate` is never emitted in player mode.
    const WORKSPACE_LIMITS = {
        maxBlocks: 250_000,
        maxDepth: 500,
    };
    const BLOCK_SHARED_MESSAGE = 'A block belongs to more than one script.';
    const BLOCK_CYCLE_MESSAGE = 'Project contains a loop in its scripts.';
    const BLOCK_LIMIT_MESSAGE = 'Project exceeds the maximum block limit.';
    const BLOCK_DEPTH_MESSAGE = 'Project exceeds the maximum script nesting limit.';

    let inEditorMode = false;
    let workspaceRejected = false;
    let workspaceListenerAttached = false;

    function isBlockRecord(value) {
        return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
    }

    function inputRefs(block) {
        const refs = [];
        const inputs = block.inputs;
        if (!inputs || typeof inputs !== 'object') return refs;
        for (const key in inputs) {
            if (!Object.prototype.hasOwnProperty.call(inputs, key)) continue;
            const input = inputs[key];
            if (Array.isArray(input)) {
                const kind = input[0];
                if ((kind === 1 || kind === 2) && typeof input[1] === 'string') {
                    refs.push(input[1]);
                } else if (kind === 3) {
                    if (typeof input[1] === 'string') refs.push(input[1]);
                    if (typeof input[2] === 'string' && input[2] !== input[1]) refs.push(input[2]);
                }
            } else if (input && typeof input === 'object') {
                if (typeof input.block === 'string') refs.push(input.block);
                if (typeof input.shadow === 'string' && input.shadow !== input.block) {
                    refs.push(input.shadow);
                }
            }
        }
        return refs;
    }

    /**
     * Iterative single-owner walk over one target's blocks. Throws an `Error` whose message is
     * TurboWarp's invalid-project text when the graph shares a block or contains a cycle.
     *
     * `owned` visits each record at most once, so #700594743 fails after ~1,413 steps instead of
     * expanding to 998,471 copies. Repeats of a block still on the walk path are cycles.
     */
    function walkBlocks(blocksMap, roots) {
        const owned = new Set();
        const onChain = new Set();
        const stack = [];
        for (let i = roots.length - 1; i >= 0; i--) {
            stack.push({id: roots[i], depth: 0, exit: false});
        }
        while (stack.length > 0) {
            const frame = stack.pop();
            if (frame.exit) {
                onChain.delete(frame.id);
                continue;
            }
            const id = frame.id;
            if (typeof id !== 'string') continue;
            if (!isBlockRecord(blocksMap[id])) continue;
            if (owned.has(id)) {
                throw new Error(onChain.has(id) ? BLOCK_CYCLE_MESSAGE : BLOCK_SHARED_MESSAGE);
            }
            owned.add(id);
            if (owned.size > WORKSPACE_LIMITS.maxBlocks) {
                throw new Error(
                    `${BLOCK_LIMIT_MESSAGE.replace(/\.$/, '')} (${WORKSPACE_LIMITS.maxBlocks}).`);
            }
            if (frame.depth > WORKSPACE_LIMITS.maxDepth) {
                throw new Error(
                    `${BLOCK_DEPTH_MESSAGE.replace(/\.$/, '')} (${WORKSPACE_LIMITS.maxDepth}).`);
            }
            onChain.add(id);
            stack.push({id, depth: frame.depth, exit: true});
            const block = blocksMap[id];
            const children = [];
            for (const ref of inputRefs(block)) {
                children.push({id: ref, depth: frame.depth + 1, exit: false});
            }
            if (typeof block.next === 'string') {
                // `next` keeps the same depth: a 1,411-block linear chain is fine.
                children.push({id: block.next, depth: frame.depth, exit: false});
            }
            for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);
        }
        return owned.size;
    }

    /** Validate the editing target's block graph, throwing on a shared block or cycle. */
    function validateEditingTargetBlocks(target) {
        const blocksMap = target.blocks._blocks;
        const roots = [];
        for (const id in blocksMap) {
            if (!Object.prototype.hasOwnProperty.call(blocksMap, id)) continue;
            if (isBlockRecord(blocksMap[id]) && blocksMap[id].topLevel) roots.push(id);
        }
        walkBlocks(blocksMap, roots);
    }

    const origEmitWorkspaceUpdate = vm.emitWorkspaceUpdate.bind(vm);
    const forwardWorkspaceUpdate = ({xml}) => {
        if (!inEditorMode) return;
        if (vm.editingTarget) {
            emit('workspaceUpdate', {
                target: vm.editingTarget.id,
                xml: xml || '',
            });
        }
    };
    vm.emitWorkspaceUpdate = function fastNativeEmitWorkspaceUpdate() {
        // Player / fullscreen / embed: never build or serialize a workspace (2 s vs. a freeze).
        if (!inEditorMode) return;
        if (workspaceRejected) return;
        const target = vm.editingTarget;
        if (!target) return;
        try {
            validateEditingTargetBlocks(target);
        } catch (error) {
            workspaceRejected = true;
            emit('projectLoadError', {kind: 'invalid', message: String(error?.message ?? error)});
            return;
        }
        origEmitWorkspaceUpdate();
    };

    /** Attach the workspace listener on first entry into the editor, then refresh once. */
    function enterEditorWorkspace() {
        if (!inEditorMode) return;
        if (!workspaceListenerAttached) {
            workspaceListenerAttached = true;
            vm.on('workspaceUpdate', forwardWorkspaceUpdate);
        }
        vm.emitWorkspaceUpdate();
    }

    vm.on('PROJECT_CHANGED', () => emit('projectChanged'));
    runtime.on('HAS_CLOUD_DATA_UPDATE', has => emit('hasCloudVariablesChanged', {
        has_cloud_variables: Boolean(has),
    }));
    vm.on('PROJECT_RUN_START', () => emit('runningChanged', {running: true}));
    vm.on('PROJECT_RUN_STOP', () => {
        vm.emitTargetsUpdate(false);
        emit('runningChanged', {running: false});
    });
    vm.on('TURBO_MODE_ON', () => emit('turboModeChanged', {enabled: true}));
    vm.on('TURBO_MODE_OFF', () => emit('turboModeChanged', {enabled: false}));
    vm.on('FRAMERATE_CHANGED', fps => {
        // The native shell owns the tick loop, so `FrameLoop.start()` never runs and cannot
        // refresh the sequencer's work budget. `tw-frame-loop.js:97-108` sets
        // `currentStepTime = 1000 / framerate` on every start, which is what a project's
        // `_twconfig_` framerate (`runtime.js:2904-2906`) must also update here.
        runtime.currentStepTime = 1000 / (Number(fps) || 60);
        emit('framerateChanged', {fps});
    });
    vm.on('INTERPOLATION_CHANGED', enabled => emit('interpolationChanged', {enabled: Boolean(enabled)}));
    vm.on('STAGE_SIZE_CHANGED', (width, height) => emit('stageSizeChanged', {width, height}));
    vm.on('RUNTIME_OPTIONS_CHANGED', options => emit('runtimeOptionsChanged', {
        fencing: options.fencing !== false,
        misc_limits: options.miscLimits !== false,
        max_clones: Number.isFinite(options.maxClones) ? options.maxClones : null,
    }));
    vm.on('COMPILER_OPTIONS_CHANGED', options => emit('compilerOptionsChanged', {
        enabled: options.enabled !== false,
        warp_timer: Boolean(options.warpTimer),
    }));
    renderer.on('UseHighQualityRenderChanged', enabled => emit('highQualityPenChanged', {enabled}));

    vm.on('MONITORS_UPDATE', monitorMap => {
        const monitors = Array.from(monitorMap.values(), m => ({...m}));
        for (const monitor of monitors) {
            const block = runtime.monitorBlocks.getBlock(monitor.id);
            if (block) block.isMonitored = Boolean(monitor.visible);
        }
        emit('monitorsUpdate', {monitors_json: JSON.stringify(monitors)});
    });

    vm.on('SCRIPT_GLOW_ON', ({id}) => emit('scriptGlow', {id, active: true}));
    vm.on('SCRIPT_GLOW_OFF', ({id}) => emit('scriptGlow', {id, active: false}));
    vm.on('BLOCK_GLOW_ON', ({id}) => emit('blockGlow', {id, active: true}));
    vm.on('BLOCK_GLOW_OFF', ({id}) => emit('blockGlow', {id, active: false}));
    vm.on('VISUAL_REPORT', ({id, value}) => emit('visualReport', {id, value: String(value)}));
    vm.on('COMPILE_ERROR', (target, error) => {
        const msg = String(error);
        if (msg.includes('Script explicitly disables compilation')) return;
        emit('compileError', {sprite: target?.getName?.() ?? 'Stage', error: msg});
    });
    runtime.on('RUNTIME_STARTED', () => emit('clearCompileErrors'));

    // -------------------------------------------------------------------------
    // Project load state tracking (for synchronous load_project_sync)
    // -------------------------------------------------------------------------
    let loadPending = false;
    let lastLoadError = null;

    function loadProjectBytes(uint8Array) {
        loadPending = true;
        lastLoadError = null;
        // A new project resets any previous workspace rejection: the graph is different now.
        workspaceRejected = false;
        emit('projectLoadStart', {creating: false});
        return vm.loadProject(uint8Array).then(() => {
            loadPending = false;
            vm.emitTargetsUpdate(false);
            emit('projectLoaded');
            emit('projectLoadEnd');
        }).catch(err => {
            loadPending = false;
            const msg = String(err?.message ?? err);
            lastLoadError = msg;
            emit('projectLoadError', {kind: 'invalid', message: msg, more_url: null});
            emit('projectLoadEnd');
        });
    }

    function getTarget(id) {
        if (id == null) return vm.editingTarget;
        return runtime.getTargetById(id) || runtime.getSpriteTargetByName(id) || null;
    }

    function requireAsset(targetId, index, kind) {
        const owner = getTarget(targetId);
        const asset = kind === 'costume' ? owner?.getCostumes()[index] : owner?.getSounds()[index];
        if (!asset) throw new Error(`Missing ${kind} ${index} for target ${targetId}`);
        return [owner, asset];
    }

    function emitSound(targetId, index, allChannels) {
        const [owner, sound] = requireAsset(targetId, index, 'sound');
        const label = allChannels ? sound.assetId : sound.name;
        if (!g.__rw_emit_sound_data(owner.id, index, sound.soundId, label,
            sound.asset?.data.byteLength ?? 0, allChannels)) {
            throw new Error(`Missing decoded sound ${index} for target ${owner.id}`);
        }
    }

    function monitorVariable(id, opcode) {
        const monitor = runtime.getMonitorState().get(id);
        if (!monitor?.visible || monitor.opcode !== opcode) return null;
        const owner = monitor.targetId == null ? runtime.getTargetForStage() :
            runtime.getTargetById(monitor.targetId);
        return owner?.lookupVariableById(id) ? owner : null;
    }

    // Match the web editor's wav-encoder PCM16 output.
    function encodeSoundEdit(pcm) {
        const {sampleRate, channels} = pcm;
        const count = channels?.length;
        const length = channels?.[0]?.length;
        if (!Number.isInteger(sampleRate) || sampleRate < 1 || sampleRate > 0x3fffffff ||
            (count !== 1 && count !== 2) || !length ||
            length * count * 2 > 0xffffffff - 36 ||
            !channels.every(channel => Array.isArray(channel) && channel.length === length)) {
            throw new Error('Invalid sound editor PCM');
        }
        const samples = new Float32Array(length * count);
        const bytes = new Uint8Array(44 + samples.length * 2);
        const wav = new DataView(bytes.buffer);
        bytes.set([82, 73, 70, 70], 0); // RIFF
        wav.setUint32(4, bytes.length - 8, true);
        bytes.set([87, 65, 86, 69, 102, 109, 116, 32], 8); // WAVEfmt
        wav.setUint32(16, 16, true);
        wav.setUint16(20, 1, true); // PCM
        wav.setUint16(22, count, true);
        wav.setUint32(24, sampleRate, true);
        wav.setUint32(28, sampleRate * count * 2, true);
        wav.setUint16(32, count * 2, true);
        wav.setUint16(34, 16, true);
        bytes.set([100, 97, 116, 97], 36); // data
        wav.setUint32(40, samples.length * 2, true);
        for (let frame = 0; frame < length; ++frame) {
            for (let channel = 0; channel < count; ++channel) {
                const sample = channels[channel][frame];
                if (!Number.isFinite(sample)) throw new Error('Non-finite sound editor sample');
                const offset = frame * count + channel;
                samples[offset] = Math.max(-1, Math.min(1, sample));
                const clamped = samples[offset];
                wav.setInt16(44 + offset * 2, Math.round(clamped * (clamped < 0 ? 32768 : 32767)), true);
            }
        }
        return {bytes, samples, buffer: {sampleRate, numberOfChannels: count, length, duration: length / sampleRate}};
    }

    // scratch-vm/src/engine/adapter.js reads only outerHTML from the event XML.
    function decodeBlockEvent(event) {
        if (typeof event.xml !== 'string') return event;
        const xml = event.xml.trim().replace(/^<xml(?:\s[^>]*)?>\s*([\s\S]*?)\s*<\/xml>$/, '$1');
        return {...event, xml: {outerHTML: xml}};
    }

    // -------------------------------------------------------------------------
    // Command dispatch (matches rw_core::Command serde tags)
    // -------------------------------------------------------------------------
    // The native shell owns the real WebSocket connection (Rust worker thread). The VM only
    // needs the CloudProvider interface; every request becomes a `cloudSend` event handled by
    // rw-app, and server messages arrive back through the `postIOData` raw command.
    class NativeCloudProvider {
        createVariable(name, value) {
            emit('cloudSend', {method: 'create', name, value});
        }
        updateVariable(name, value) {
            emit('cloudSend', {method: 'set', name, value});
        }
        renameVariable(oldName, newName) {
            emit('cloudSend', {method: 'rename', name: oldName, newName});
        }
        deleteVariable(name) {
            emit('cloudSend', {method: 'delete', name});
        }
        requestCloseConnection() { /* Rust closes the socket. */ }
    }

    const rawHandlers = {
        /**
         * `tw.setInEditor` from the native UI. The player / fullscreen / embed never materialize a
         * block workspace (TurboWarp's player opens #700594743 in ~2 s precisely because of that);
         * entering the editor validates and builds it once.
         */
        setInEditor(enabled) {
            const next = Boolean(
                typeof enabled === 'object' && enabled !== null
                    ? (enabled.enabled ?? enabled.inEditor ?? enabled.value)
                    : enabled,
            );
            const changed = next !== inEditorMode;
            inEditorMode = next;
            if (next && changed) {
                workspaceRejected = false;
                enterEditorWorkspace();
            }
        },
        getSoundBuffer(index, target) {
            if (typeof index === 'object' && index !== null) {
                target = index.target ?? index.id;
                index = index.index;
            }
            emitSound(target, index, false);
        },
        updateSoundBuffer(index, pcm, target) {
            if (typeof index === 'object' && index !== null) {
                pcm = index;
                index = pcm.index;
                target = pcm.target ?? pcm.id ?? target;
            }
            const [owner, sound] = requireAsset(target, index, 'sound');
            const player = owner.sprite.soundBank.getSoundPlayer(sound.soundId);
            if (!player) throw new Error(`Missing sound player for ${sound.name}`);
            const {bytes, samples, buffer} = encodeSoundEdit(pcm);
            const format = storage.DataFormat.WAV;
            const asset = storage.createAsset(storage.AssetType.Sound, format, bytes, null, true);
            if (!g.__rw_audio_replace_pcm(player.id, buffer.sampleRate, buffer.numberOfChannels, samples)) {
                throw new Error('Could not register edited sound PCM');
            }
            player.buffer = buffer;
            Object.assign(sound, {
                asset, assetId: asset.assetId, dataFormat: format, format: '', md5: `${asset.assetId}.${format}`,
                sampleCount: buffer.length, rate: buffer.sampleRate,
            });
            delete sound.broken;
            vm.emitTargetsUpdate();
        },
        setCostume(index) {
            vm.editingTarget?.setCostume(index);
            vm.emitTargetsUpdate();
        },
        updateSvg(index, svg, x, y, target) {
            const [, costume] = requireAsset(target, index, 'costume');
            vm._updateSvg(costume, svg, x, y);
        },
        updateBitmap(index, bitmap, x, y, resolution, target) {
            const [, costume] = requireAsset(target, index, 'costume');
            if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isInteger(resolution) || resolution < 1) {
                throw new Error('Invalid bitmap rotation center or resolution');
            }
            // rw-paint already exports PNG. Decode it for the native renderer and
            // keep the same bytes for storage, without a canvas or FileReader.
            const url = typeof bitmap === 'string' ? bitmap :
                g.__rw_encode_png_data_url(Uint8Array.from(bitmap.data), bitmap.width, bitmap.height);
            const bytes = url?.startsWith('data:image/png;base64,') && g.__rw_decode_data_url(url);
            const decoded = bytes && g.__rw_decode_bitmap(bytes);
            if (!decoded) throw new Error('Invalid costume PNG');
            const [width, height, pixels] = decoded;
            const format = storage.DataFormat.PNG;
            const asset = storage.createAsset(storage.AssetType.ImageBitmap, format, bytes, null, true);
            renderer.updateBitmapSkin(costume.skinId, pixels, width, height, resolution, x / resolution, y / resolution);
            Object.assign(costume, {
                asset, assetId: asset.assetId, dataFormat: format, md5: `${asset.assetId}.${format}`,
                size: [width, height], bitmapResolution: resolution, rotationCenterX: x, rotationCenterY: y,
            });
            delete costume.broken;
            vm.emitTargetsUpdate();
        },
        setLocale(locale, messages) {
            vm.setLocale(locale, messages ?? {}).catch(error => emit('error', {message: String(error), operation: 'setLocale'}));
        },
        blockListener(event) {
            vm.blockListener(decodeBlockEvent(event));
        },
        flyoutBlockListener(event) {
            const data = decodeBlockEvent(event);
            vm.flyoutBlockListener(data);
            vm.monitorBlockListener(data);
        },
        monitorBlockListener(event) {
            vm.monitorBlockListener(decodeBlockEvent(event));
        },
        variableListener(event) {
            vm.variableListener(decodeBlockEvent(event));
        },
        clearFlyoutBlocks() {
            vm.clearFlyoutBlocks();
        },
        refreshWorkspace() {
            vm.refreshWorkspace();
        },
        // `virtual-machine.js:352-357`: rewrite (or create) the Stage `_twconfig_` comment
        // and, when the Stage itself is being edited, re-emit the workspace so the comment
        // shows up. `runtime.js:2959-2975` emits `PROJECT_CHANGED` from the VM.
        storeProjectOptions() {
            vm.storeProjectOptions();
        },
        loadBuiltinExtension(id) {
            if (!builtins.has(id)) {
                throw new Error(`Extension is unavailable on desktop: ${id}`);
            }
            vm.extensionManager.loadExtensionIdSync(id);
            vm.extensionManager.refreshBlocks().catch(error =>
                emit('extensionLoadError', {message: String(error)}));
        },
        renameSprite(id, name) {
            vm.renameSprite(id, name);
            vm.emitTargetsUpdate(false);
        },
        postSpriteInfo(data) {
            vm.postSpriteInfo(data);
            vm.emitTargetsUpdate(false);
        },
        setTargetPosition(id, x, y) {
            const target = getTarget(id);
            if (!target) throw new Error(`Target not found: ${id}`);
            target.setXY(Number(x), Number(y));
            vm.emitTargetsUpdate(false);
        },
        // containers/stage.jsx onStartDrag/onStopDrag: VM drag state + z-order.
        goToFront(id) {
            const target = runtime.getTargetById(id);
            if (!target) throw new Error(`Target not found: ${id}`);
            target.goToFront();
        },
        startDrag(id) {
            vm.startDrag(id);
        },
        stopDrag(id) {
            vm.stopDrag(id);
        },
        // web/stage.js clears the VM's stale `_dragTarget` after a project swap or deletion.
        clearDragTarget() {
            vm._dragTarget = null;
        },
        keyDown(key) {
            vm.postIOData('keyboard', {key: String(key), isDown: true});
        },
        keyUp(key) {
            vm.postIOData('keyboard', {key: String(key), isDown: false});
        },
        postIOData(device, data) {
            if (device === 'mouse' && data.canvasWidth > 0 && data.canvasHeight > 0) {
                renderer.canvas.clientWidth = data.canvasWidth;
                renderer.canvas.clientHeight = data.canvasHeight;
            }
            vm.postIOData(device, data);
        },
        setCloudProvider(enabled) {
            vm.setCloudProvider(enabled ? new NativeCloudProvider() : null);
        },
        setCompilerOptions(options) {
            vm.setCompilerOptions(options);
        },
        setRuntimeOptions(options) {
            vm.setRuntimeOptions(options);
        },
        setVariableValue(targetId, variableId, value) {
            vm.setVariableValue(targetId, variableId, value);
        },
        // Native library support: cache asset bytes (disk-cached CDN downloads) so
        // `loadCostume` / `loadSound` / `addSprite` resolve them from builtin storage
        // like the Web build's `ScratchStorage` web store does. `scratch-vm` looks assets
        // up by md5 (`load-costume.js` splits the `md5ext`), so the key drops the extension.
        cacheAsset(md5ext, bytes) {
            const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
            const name = String(md5ext);
            const dot = name.lastIndexOf('.');
            const id = dot >= 0 ? name.slice(0, dot) : name;
            const ext = dot >= 0 ? name.slice(dot + 1).toLowerCase() : 'png';
            const type = ext === 'svg'
                ? storage.AssetType.ImageVector
                : ext === 'wav' || ext === 'mp3'
                    ? storage.AssetType.Sound
                    : storage.AssetType.ImageBitmap;
            const FORMATS = {svg: 'svg', png: 'png', jpg: 'jpg', jpeg: 'jpg', wav: 'wav', mp3: 'mp3'};
            const format = FORMATS[ext] ?? 'png';
            if (!storage.builtinHelper.get(id)) {
                storage.builtinHelper._store(type, format, data, id);
            }
            return true;
        },
        hasCachedAsset(md5ext) {
            const name = String(md5ext);
            const dot = name.lastIndexOf('.');
            return Boolean(storage.builtinHelper.get(dot >= 0 ? name.slice(0, dot) : name));
        },
        // Native upload path (web/assets.js `localAsset` + `vm.addCostume`/`vm.addBackdrop`).
        // The bytes are already decoded, resized and sanitised on the Rust side and arrive base64.
        nativeAddCostume(args) {
            const data = base64Bytes(args.bytes);
            const dataFormat = args.dataFormat || 'png';
            const vector = dataFormat === 'svg';
            const type = vector ? storage.AssetType.ImageVector : storage.AssetType.ImageBitmap;
            const asset = storage.createAsset(type, dataFormat, data, null, true);
            storage.builtinHelper._store(type, dataFormat, data, asset.assetId);
            const costume = {
                name: args.name,
                dataFormat,
                asset,
                assetId: asset.assetId,
                md5: `${asset.assetId}.${dataFormat}`,
                skinId: null,
            };
            if (Number.isFinite(args.rotationCenterX)) costume.rotationCenterX = args.rotationCenterX;
            if (Number.isFinite(args.rotationCenterY)) costume.rotationCenterY = args.rotationCenterY;
            if (Number.isInteger(args.bitmapResolution) && args.bitmapResolution > 0) {
                costume.bitmapResolution = args.bitmapResolution;
            }
            const md5ext = `${asset.assetId}.${dataFormat}`;
            if (args.isStage) {
                return vm.addBackdrop(md5ext, costume).then(() => md5ext);
            }
            const target = args.target == null ? vm.editingTarget : runtime.getTargetById(args.target);
            if (!target) throw new Error(`No target for ${args.name}`);
            return vm.addCostume(md5ext, costume, target.id).then(() => md5ext);
        },
        // Native upload path (web/assets.js `addSound`).
        nativeAddSound(args) {
            const data = base64Bytes(args.bytes);
            const dataFormat = args.dataFormat || 'wav';
            const asset = storage.createAsset(storage.AssetType.Sound, dataFormat, data, null, true);
            storage.builtinHelper._store(storage.AssetType.Sound, dataFormat, data, asset.assetId);
            const sound = {
                name: args.name,
                dataFormat,
                asset,
                assetId: asset.assetId,
                md5: `${asset.assetId}.${dataFormat}`,
            };
            const target = args.target == null ? vm.editingTarget : runtime.getTargetById(args.target);
            if (!target) throw new Error(`No target for ${args.name}`);
            return vm.addSound(sound, target.id).then(() => `${asset.assetId}.${dataFormat}`);
        },
        // Native upload path (web/asset-actions.js `importSpriteFile` for image files):
        // create every costume asset first, then post the sprite JSON to `vm.addSprite`.
        nativeAddSprite(args) {
            const costumes = (args.costumes || []).map(item => {
                const data = base64Bytes(item.bytes);
                const dataFormat = item.dataFormat || 'png';
                const vector = dataFormat === 'svg';
                const type = vector ? storage.AssetType.ImageVector : storage.AssetType.ImageBitmap;
                const asset = storage.createAsset(type, dataFormat, data, null, true);
                storage.builtinHelper._store(type, dataFormat, data, asset.assetId);
                const costume = {
                    name: item.name,
                    assetId: asset.assetId,
                    md5ext: `${asset.assetId}.${dataFormat}`,
                    dataFormat,
                    skinId: null,
                };
                if (Number.isFinite(item.rotationCenterX)) costume.rotationCenterX = item.rotationCenterX;
                if (Number.isFinite(item.rotationCenterY)) costume.rotationCenterY = item.rotationCenterY;
                costume.bitmapResolution = item.bitmapResolution || 1;
                return costume;
            });
            const sprite = {...args.sprite, costumes, sounds: args.sprite.sounds || []};
            return vm.addSprite(JSON.stringify(sprite)).then(() => vm.editingTarget?.id ?? null);
        },
        // Native upload path (web/asset-actions.js `vm.addSprite(buffer)` for .sprite3 archives).
        nativeAddSpriteFile(args) {
            const data = base64Bytes(args.bytes);
            return vm.addSprite(data.buffer).then(() => vm.editingTarget?.id ?? null);
        },
        // Apply a list monitor import (containers/monitor.jsx handleImport).
        setListMonitorValue(targetId, variableId, values) {
            const owner = targetId == null ? runtime.getTargetForStage() : runtime.getTargetById(targetId);
            const list = owner?.lookupVariableById(variableId);
            if (!list || !Array.isArray(values)) return false;
            list.value = values.slice();
            if (list.isCloud) runtime.ioDevices.cloud.requestUpdateVariable(list.name, list.value);
            runtime.requestUpdateMonitor({id: variableId, visible: true});
            runtime.emitProjectChanged();
            vm.emitTargetsUpdate(false);
            return true;
        },
        updateStageMonitor(id, changes, edited = true) {
            if (runtime.requestUpdateMonitor({...changes, id}) && edited) {
                runtime.emitProjectChanged();
            }
        },
        setStageMonitorValue(id, value) {
            const owner = monitorVariable(id, 'data_variable');
            if (owner && Number.isFinite(value)) vm.setVariableValue(owner.id, id, value);
        },
        editStageMonitorList(id, operation, index, value) {
            const owner = monitorVariable(id, 'data_listcontents');
            const list = owner?.lookupVariableById(id);
            if (!list || !Array.isArray(list.value)) return;
            const items = list.value.slice();
            if (!Number.isInteger(index) || index < 0 || index > items.length) return;
            if (operation === 'insert' && typeof value === 'string') {
                items.splice(index, 0, value);
            } else if (operation === 'replace' && index < items.length && typeof value === 'string') {
                items[index] = value;
            } else if (operation === 'remove' && index < items.length) {
                items.splice(index, 1);
            } else {
                return;
            }
            if (vm.setVariableValue(owner.id, id, items)) {
                list._monitorUpToDate = false;
                runtime.emitProjectChanged();
            }
        },
        precompile() {
            if (typeof runtime.precompile === 'function') {
                runtime.precompile();
            }
        },
    };

    function handleCommand(cmd) {
        switch (cmd.type) {
        case 'greenFlag':
            vm.greenFlag();
            break;
        case 'stopAll':
            vm.stopAll();
            break;
        case 'setEditingTarget': {
            const t = getTarget(cmd.id);
            if (!t) throw new Error(`Target not found: ${cmd.id}`);
            vm.setEditingTarget(t.id);
            break;
        }
        case 'loadProject':
            loadProjectBytes(Uint8Array.from(cmd.bytes));
            break;
        case 'saveProject':
            vm.saveProjectSb3('uint8array').then(bytes => {
                g.__rw_emit_project_saved(bytes);
            }).catch(err => {
                emit('error', {message: String(err?.message ?? err), operation: 'saveProject'});
            });
            break;
        case 'setTurboMode':
            vm.setTurboMode(Boolean(cmd.enabled));
            break;
        case 'setFramerate':
            // `FRAMERATE_CHANGED` (listener above) refreshes `runtime.currentStepTime`, so a
            // project's stored framerate and a UI change both keep the tick budget in sync.
            vm.setFramerate(Number(cmd.fps));
            break;
        case 'setInterpolation':
            vm.setInterpolation(Boolean(cmd.enabled));
            break;
        case 'setHighQualityPen':
            renderer.setUseHighQualityRender(Boolean(cmd.enabled));
            break;
        case 'setStageSize':
            vm.setStageSize(Number(cmd.width), Number(cmd.height));
            break;
        case 'getCostumeAsset': {
            const [owner, costume] = requireAsset(cmd.target, cmd.index, 'costume');
            const dataUrl = costume.asset?.encodeDataURI();
            if (!dataUrl) throw new Error('Missing costume asset data');
            emit('costumeAsset', {target: owner.id, index: cmd.index, asset_id: costume.assetId, data_url: dataUrl});
            break;
        }
        case 'getCostumeThumbnail': {
            // Always answer, and never throw: the GUI retries a thumbnail until it gets a reply,
            // and a throw here would raise one editor alert per retry. A missing costume or asset
            // becomes an empty raster, which tells the GUI to stop asking.
            const owner = getTarget(cmd.target);
            const costume = owner?.getCostumes()[cmd.index];
            if (!owner || !costume) break;
            g.__rw_emit_thumbnail(
                owner.id,
                cmd.index,
                costume.asset?.data,
                costume.dataFormat === 'svg',
                cmd.size,
                costume.assetId ?? '',
            );
            break;
        }
        case 'getSoundSamples':
            emitSound(cmd.target, cmd.index, true);
            break;
        case 'blockEvent':
            vm.blockListener(decodeBlockEvent(JSON.parse(cmd.json)));
            break;
        case 'getToolbox': {
            const target = getTarget(cmd.target);
            emit('toolboxUpdate', {
                target: target?.id ?? null,
                xml: runtime.getBlocksXML(target).map(c => c.xml).join(''),
                blocks_json: JSON.stringify(runtime.getBlocksJSON()),
            });
            break;
        }
        case 'raw': {
            const args = JSON.parse(cmd.args_json);
            if (!Object.hasOwn(rawHandlers, cmd.method)) {
                throw new Error(`Unknown native runtime method: ${cmd.method}`);
            }
            if (Array.isArray(args)) {
                rawHandlers[cmd.method](...args);
            } else {
                rawHandlers[cmd.method](args);
            }
            break;
        }
        default:
            emit('error', {
                message: `Unsupported desktop runtime command: ${cmd.type}`,
                operation: cmd.type,
            });
        }
    }

    // -------------------------------------------------------------------------
    // Exported host entry points invoked from Rust (isolate.rs)
    // -------------------------------------------------------------------------
    g.__rw_vm = vm;
    g.__rw_host = {
        sendJson(json) {
            try {
                handleCommand(JSON.parse(json));
            } catch (err) {
                emit('error', {message: String(err?.message ?? err), operation: 'send'});
            }
        },
        loadProjectBytes(bytes) {
            loadProjectBytes(bytes);
        },
        async addRecordedSound(target, name, rate, sampleCount, bytes) {
            try {
                // scratch-gui src/lib/audio/audio-util.js::encodeAndAddSoundToVM
                const dataFormat = storage.DataFormat.WAV;
                const asset = storage.createAsset(storage.AssetType.Sound, dataFormat, bytes, null, true);
                await vm.addSound({name, format: '', dataFormat, rate, sampleCount, asset,
                    assetId: asset.assetId, md5: `${asset.assetId}.${dataFormat}`}, target);
                g.__rw_emit_recorded_sound(name, bytes);
            } catch (error) {
                emit('soundRecorderError', {message: String(error?.message ?? error)});
            }
        },
        isLoadPending() {
            return loadPending;
        },
        lastLoadError() {
            return lastLoadError;
        },
        step() {
            runtime._step();
            renderer.flushBatch();
            return runtime.threads.length;
        },
        stepN(count) {
            const n = count | 0;
            for (let i = 0; i < n; i++) {
                runtime._step();
            }
            renderer.flushBatch();
            vm.emitTargetsUpdate(false);
            return runtime.threads.length;
        },
        flushRendererBatch() {
            return renderer.flushBatch();
        },
        emitTargetsSnapshot() {
            vm.emitTargetsUpdate(false);
        },
        activeThreadCount() {
            return runtime.threads.length;
        },
        compilerEnabled() {
            return Boolean(runtime.compilerOptions?.enabled);
        },
        getVariableJson(targetNameOrId, variableName) {
            const target = targetNameOrId
                ? (runtime.getTargetById(targetNameOrId) || runtime.getSpriteTargetByName(targetNameOrId))
                : runtime.getTargetForStage();
            if (!target) return 'null';
            const variable = target.lookupVariableByNameAndType(variableName, '')
                || target.lookupVariableByNameAndType(variableName, 'list');
            if (!variable) return 'null';
            return JSON.stringify(variable.value);
        },
        getTargetJson(targetNameOrId) {
            const target = getTarget(targetNameOrId);
            return target ? JSON.stringify(targetInfo(target)) : 'null';
        },
        evalJson(expr) {
            const fn = new Function('vm', 'runtime', `return (${expr});`);
            const val = fn(vm, runtime);
            return JSON.stringify(val === undefined ? null : val);
        },
        // containers/stage.jsx: renderer.pick + vm.getTargetIdForDrawableId, in stage CSS px.
        pickTarget(x, y) {
            renderer.flushBatch();
            const drawable = renderer.pick(Number(x), Number(y));
            if (drawable === -1) return 'null';
            return JSON.stringify(vm.getTargetIdForDrawableId(drawable));
        },
    };
})(globalThis);
