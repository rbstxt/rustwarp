// SPDX-License-Identifier: GPL-3.0-only
import * as pause from "./upstream/addons/debugger/module.js";
import * as volume from "./upstream/addons/vol-slider/module.js";
import clickSoundUrl from "./media/click.mp3";
import deleteSoundUrl from "./media/delete.mp3";
import { addonText } from "../i18n.js";

const FOLDER_DIVIDER = "//";
const RESERVED_SPRITE_NAMES = ["_mouse_", "_stage_", "_edge_", "_myself_", "_random_"];

export function getFolderFromName(name) {
    if (typeof name !== "string") return null;
    const idx = name.indexOf(FOLDER_DIVIDER);
    if (idx <= 0) return null;
    return name.slice(0, idx);
}

export function getNameWithoutFolder(name) {
    if (typeof name !== "string") return "";
    const idx = name.indexOf(FOLDER_DIVIDER);
    if (idx <= 0) return name;
    return name.slice(idx + FOLDER_DIVIDER.length);
}

export function ensureNotReservedSpriteName(name) {
    if (name === "" || RESERVED_SPRITE_NAMES.includes(name)) return `${name}2`;
    return name;
}

export function setFolderOfName(name, folder, isSprite = false) {
    const base = getNameWithoutFolder(name);
    const next = folder ? `${folder}${FOLDER_DIVIDER}${base}` : base;
    return isSprite ? ensureNotReservedSpriteName(next) : next;
}

// Groups items sharing the same folder contiguously at the first occurrence of each folder,
// preserving relative order (exact port of folders/userscript.js:fixOrderOfItemsInFolders).
export function fixOrderOfItemsInFolders(items, getName) {
    const buckets = new Map();
    const order = [];
    for (const item of items) {
        const folder = getFolderFromName(getName(item));
        if (folder === null) {
            order.push({ folder: null, item });
        } else {
            let bucket = buckets.get(folder);
            if (!bucket) {
                bucket = [];
                buckets.set(folder, bucket);
                order.push({ folder, bucket });
            }
            bucket.push(item);
        }
    }
    const result = [];
    for (const entry of order) {
        if (entry.folder === null) result.push(entry.item);
        else result.push(...entry.bucket);
    }
    return result;
}

export function installEditorRuntime(vm, host) {
    const runtime = vm.runtime;
    let generation = 0;
    let editorTab = 0;
    let currentSpriteFolder = null;
    let currentAssetFolder = null;
    let foldersAddon = null;
    let gamepad = null;
    let gamepadComment;
    let storeGamepad;
    let cursor = null;
    let connected = false;
    let blockCount = 0;
    let pauseReady = false;
    let audioReady = false;
    let executingBlocks = [];
    let ownedFullscreen = false;
    let fullscreenExit = 0;
    const logs = [];
    const broadcastUndo = new Map();
    let nextBroadcastUndo = 0;
    let debuggerAddon = null;
    let timers = Object.create(null);
    let lastTimerLabel = null;
    // Monotonic counter of breakpoint hits, so the editor can open the debugger window on a new
    // hit the way `userscript.js:31-41` calls `setInterfaceVisible(true)`.
    let breakpointCount = 0;
    // `threads.js:99-103`: the Threads list is only built while its tab is visible.
    let debuggerThreadsVisible = false;
    // Debugger Timing profilers (`addons/debugger/timing/InterpreterProfiler.js:1-137`,
    // `timing/SamplingProfiler.js:1-95`, `timing/createTimingTab.js:277-345`).
    const profiler = {
        // Center of the interpreter hook or the sampling worker's sampler, null while off.
        active: null,
        // `createTimingTab.js:330-345`: the interpreter profiler must pause while single-stepping a
        // paused interpreted thread and resume when that step ends.
        restoreOnResume: false,
        lastTableUpdate: 0,
    };
    // Set by `enableDebugger`; the invoke cases below drive the profilers from the Rust toolbar.
    const profilerAPI = { setTimingProfiling: () => {}, profilingAvailable: () => false };
    const renderTimes = [];
    const perfFps = [];
    const perfClones = [];
    let lastPerfUpdate = performance.now();
    let pauseStartTime = null;
    const blockSounds = new Map();
    const mediaRecorderState = { recording: false, stopping: false, mimeType: "" };
    let activeRecorder = null;
    let recorderCleanup = null;

    function playBlockSound(kind) {
        const url = kind === "delete" ? deleteSoundUrl : clickSoundUrl;
        if (!url || typeof Audio === "undefined") return false;
        try {
            let base = blockSounds.get(kind);
            if (!base) {
                base = new Audio(url);
                base.preload = "auto";
                blockSounds.set(kind, base);
            }
            const audio = base.cloneNode();
            audio.volume = 0.5;
            audio.play().catch(() => {});
            return true;
        } catch {
            return false;
        }
    }

    function downloadBlob(blob, filename) {
        if (typeof URL === "undefined" || !globalThis.document) return false;
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 5000);
        return true;
    }

    // blocks2image/userscript.js:208-211 (SVG) and :244-247 (PNG).
    // `toLocaleDateString` / `toLocaleTimeString` leave month, day, and clock
    // parts unpadded (`2026/12/2-19:54:29`). Browsers rewrite `/` and `:` to `_`
    // when saving, which is the `block_2026_12_2-19_54_29.png` name.
    function blocksImageFilename(extension) {
        const date = new Date();
        const timestamp = `${date.toLocaleDateString()}-${date.toLocaleTimeString()}`
            .replace(/[\\/:]/g, "_");
        return `block_${timestamp}.${extension}`;
    }

    function exportBlocksImage(svg, png) {
        if (typeof svg !== "string" || !svg) return false;
        if (!png) {
            return downloadBlob(
                new Blob([svg], { type: "image/svg+xml;charset=utf-8" }),
                blocksImageFilename("svg"),
            );
        }
        if (typeof Image === "undefined" || !globalThis.document) return false;
        const blob = new Blob([svg], { type: "image/svg+xml;charset=utf-8" });
        const url = URL.createObjectURL(blob);
        const img = new Image();
        img.onload = () => {
            try {
                const width = Math.max(1, Math.round(img.naturalWidth || img.width || 1));
                const height = Math.max(1, Math.round(img.naturalHeight || img.height || 1));
                const canvas = document.createElement("canvas");
                canvas.width = width * 2;
                canvas.height = height * 2;
                const ctx = canvas.getContext("2d");
                ctx.scale(2, 2);
                ctx.drawImage(img, 0, 0, width, height);
                canvas.toBlob(pngBlob => {
                    if (pngBlob) downloadBlob(pngBlob, blocksImageFilename("png"));
                }, "image/png");
            } finally {
                URL.revokeObjectURL(url);
            }
        };
        img.onerror = () => URL.revokeObjectURL(url);
        img.src = url;
        return true;
    }

    function pickRecorderMimeType() {
        if (typeof MediaRecorder === "undefined" || typeof MediaRecorder.isTypeSupported !== "function") {
            return "";
        }
        const candidates = [
            "video/webm;codecs=vp9,opus",
            "video/webm;codecs=vp8,opus",
            "video/webm;codecs=vp9",
            "video/webm;codecs=vp8",
            "video/webm",
        ];
        return candidates.find(type => MediaRecorder.isTypeSupported(type)) || "";
    }

    function stopMediaRecorder() {
        if (recorderCleanup) {
            const cleanup = recorderCleanup;
            recorderCleanup = null;
            cleanup();
        }
        if (activeRecorder && activeRecorder.state !== "inactive") {
            mediaRecorderState.stopping = true;
            lastPollSig = null;
            host?.notify?.();
            try {
                activeRecorder.stop();
            } catch {
                mediaRecorderState.recording = false;
                mediaRecorderState.stopping = false;
                activeRecorder = null;
                lastPollSig = null;
                host?.notify?.();
            }
            return true;
        }
        if (mediaRecorderState.recording || mediaRecorderState.stopping) {
            mediaRecorderState.recording = false;
            mediaRecorderState.stopping = false;
            lastPollSig = null;
            host?.notify?.();
        }
        return false;
    }

    function startMediaRecorder(opts) {
        if (typeof MediaRecorder === "undefined" || mediaRecorderState.recording) return false;
        const canvas = globalThis.document?.getElementById("stage") || runtime.renderer?.canvas;
        if (!canvas || typeof canvas.captureStream !== "function") return false;

        const secs = Math.max(1, Math.min(600, Number(opts.secs) || 30));
        const delay = Math.max(0, Math.min(600, Number(opts.delay) || 0));
        const audioEnabled = Boolean(opts.audioEnabled);
        const micEnabled = Boolean(opts.micEnabled);
        const waitUntilFlag = Boolean(opts.waitUntilFlag);
        const useStopSign = Boolean(opts.useStopSign);
        const mimeType = pickRecorderMimeType();

        let cancelled = false;
        let delayTimer = null;
        let maxDurationTimer = null;
        let extraStreams = [];
        let mixContext = null;
        let onFlag = null;
        let onStopAll = null;

        const detachListeners = () => {
            if (delayTimer !== null) {
                clearTimeout(delayTimer);
                delayTimer = null;
            }
            if (maxDurationTimer !== null) {
                clearTimeout(maxDurationTimer);
                maxDurationTimer = null;
            }
            if (onFlag) {
                vm.off("PROJECT_RUN_START", onFlag);
                onFlag = null;
            }
            if (onStopAll) {
                vm.off("PROJECT_RUN_STOP", onStopAll);
                onStopAll = null;
            }
        };

        const releaseStreams = () => {
            for (const stream of extraStreams) {
                for (const track of stream.getTracks()) track.stop();
            }
            extraStreams = [];
            if (mixContext) {
                mixContext.close().catch(() => {});
                mixContext = null;
            }
        };

        mediaRecorderState.recording = true;
        mediaRecorderState.stopping = false;
        mediaRecorderState.mimeType = mimeType;
        lastPollSig = null;
        host?.notify?.();

        recorderCleanup = () => {
            cancelled = true;
            detachListeners();
            if (!activeRecorder) {
                releaseStreams();
            }
        };

        const beginCapture = async () => {
            if (cancelled) return;
            try {
                const videoStream = canvas.captureStream(30);
                const tracks = [...videoStream.getVideoTracks()];
                extraStreams.push(videoStream);

                if (audioEnabled || micEnabled) {
                    const AudioCtx = globalThis.AudioContext || globalThis.webkitAudioContext;
                    const vmAudioCtx = runtime.audioEngine?.audioContext;
                    const audioTracks = [];
                    if (audioEnabled && vmAudioCtx && typeof vmAudioCtx.createMediaStreamDestination === "function") {
                        try {
                            const dest = vmAudioCtx.createMediaStreamDestination();
                            const sourceNode = runtime.audioEngine.inputNode || runtime.audioEngine.effectsChain;
                            if (sourceNode && typeof sourceNode.connect === "function") {
                                sourceNode.connect(dest);
                            }
                            audioTracks.push(...dest.stream.getAudioTracks());
                        } catch {
                            // Continue without project audio if audio engine is not ready.
                        }
                    }
                    if (micEnabled && globalThis.navigator?.mediaDevices?.getUserMedia) {
                        try {
                            const micStream = await globalThis.navigator.mediaDevices.getUserMedia({ audio: true });
                            extraStreams.push(micStream);
                            audioTracks.push(...micStream.getAudioTracks());
                        } catch {
                            // Continue if microphone access is denied.
                        }
                    }
                    if (audioTracks.length === 1) {
                        tracks.push(audioTracks[0]);
                    } else if (audioTracks.length > 1 && AudioCtx) {
                        mixContext = new AudioCtx();
                        const mixedDest = mixContext.createMediaStreamDestination();
                        for (const track of audioTracks) {
                            const src = mixContext.createMediaStreamSource(new MediaStream([track]));
                            src.connect(mixedDest);
                        }
                        tracks.push(...mixedDest.stream.getAudioTracks());
                    }
                }

                if (cancelled) {
                    releaseStreams();
                    return;
                }

                const combined = new MediaStream(tracks);
                const chunks = [];
                const recorder = mimeType
                    ? new MediaRecorder(combined, { mimeType })
                    : new MediaRecorder(combined);
                activeRecorder = recorder;

                recorder.ondataavailable = event => {
                    if (event.data && event.data.size > 0) chunks.push(event.data);
                };
                recorder.onstop = () => {
                    detachListeners();
                    releaseStreams();
                    activeRecorder = null;
                    recorderCleanup = null;
                    mediaRecorderState.recording = false;
                    mediaRecorderState.stopping = false;
                    lastPollSig = null;
                    host?.notify?.();
                    if (chunks.length > 0) {
                        const outType = recorder.mimeType || mimeType || "video/webm";
                        const ext = outType.includes("mp4") ? "mp4" : "webm";
                        downloadBlob(new Blob(chunks, { type: outType }), `recording.${ext}`);
                    }
                };
                recorder.onerror = () => {
                    stopMediaRecorder();
                };

                if (useStopSign) {
                    onStopAll = () => stopMediaRecorder();
                    vm.on("PROJECT_RUN_STOP", onStopAll);
                }
                maxDurationTimer = setTimeout(() => stopMediaRecorder(), secs * 1000);
                recorder.start(1000);
            } catch (error) {
                console.error("[RustWarp] MediaRecorder failed:", error);
                detachListeners();
                releaseStreams();
                activeRecorder = null;
                recorderCleanup = null;
                mediaRecorderState.recording = false;
                mediaRecorderState.stopping = false;
                lastPollSig = null;
                host?.notify?.();
            }
        };

        const scheduleCapture = () => {
            if (cancelled) return;
            if (delay > 0) {
                delayTimer = setTimeout(() => {
                    delayTimer = null;
                    beginCapture();
                }, delay * 1000);
            } else {
                beginCapture();
            }
        };

        if (waitUntilFlag) {
            onFlag = () => {
                vm.off("PROJECT_RUN_START", onFlag);
                onFlag = null;
                scheduleCapture();
            };
            vm.on("PROJECT_RUN_START", onFlag);
        } else {
            scheduleCapture();
        }
        return true;
    }

    function getVariablesPayload() {
        const local = [];
        const global = [];
        const pushTarget = (target, isLocal, dest) => {
            if (!target?.variables) return;
            for (const variable of Object.values(target.variables)) {
                if (!variable || variable.type === "broadcast_msg") continue;
                dest.push({
                    id: variable.id,
                    name: variable.name,
                    type: variable.type || "",
                    isCloud: Boolean(variable.isCloud),
                    isLocal,
                    targetId: target.id,
                    value: variable.type === "list"
                        ? (Array.isArray(variable.value) ? variable.value.map(v => String(v ?? "")) : [])
                        : (variable.value ?? ""),
                });
            }
        };
        const editing = vm.editingTarget;
        const stage = runtime.getTargetForStage();
        if (editing && !editing.isStage) {
            pushTarget(editing, true, local);
        }
        if (stage) {
            pushTarget(stage, false, global);
        }
        return { local, global };
    }

    function renameVariableInVm(targetId, id, nextName) {
        const trimmed = String(nextName ?? "").trim();
        if (!trimmed) return false;
        const target = runtime.getTargetById(targetId) || runtime.getTargetForStage();
        const variable = target?.variables?.[id];
        if (!variable || variable.name === trimmed) return false;
        const targetsToUpdate = target.isStage ? runtime.targets : [target];
        for (const t of targetsToUpdate) {
            for (const block of Object.values(t.blocks?._blocks || {})) {
                for (const field of Object.values(block.fields || {})) {
                    if (field?.id === id) {
                        field.value = trimmed;
                    }
                }
            }
        }
        variable.name = trimmed;
        vm.emitTargetsUpdate();
        refreshProject();
        return true;
    }

    function setVariableValueInVm(targetId, id, value) {
        const target = runtime.getTargetById(targetId) || runtime.getTargetForStage();
        const variable = target?.variables?.[id];
        if (!variable) return false;
        if (variable.type === "list") {
            variable.value = Array.isArray(value) ? value.map(item => String(item ?? "")) : [];
        } else {
            variable.value = value ?? "";
            if (variable.isCloud) {
                runtime.ioDevices?.cloud?.requestUpdateVariable?.(variable.name, variable.value);
            }
        }
        runtime.emitProjectChanged();
        return true;
    }

    function convertVariableInVm({ targetId, id, name, type, isLocal, isCloud }) {
        const stage = runtime.getTargetForStage();
        const sprite = (targetId ? runtime.getTargetById(targetId) : null) || vm.editingTarget;
        if (!stage || !id) return "error";
        const fromStage = Boolean(stage.variables?.[id]);
        const sourceTarget = fromStage ? stage : (sprite?.variables?.[id] ? sprite : runtime.targets.find(t => t.variables?.[id]));
        if (!sourceTarget) return "error";
        const variable = sourceTarget.variables[id];
        const destTarget = isLocal ? (sprite && !sprite.isStage ? sprite : sourceTarget) : stage;
        const trimmed = String(name ?? variable.name ?? "").trim() || variable.name;
        const wantCloud = !isLocal && (type || variable.type) !== "list" && Boolean(isCloud);
        const finalName = wantCloud && !trimmed.startsWith("\u2601 ") ? `\u2601 ${trimmed}` : trimmed;

        // scratch-gui addons/swap-local-global/userscript.js:127-191 gates before converting.
        const oldLocal = Boolean(variable.isLocal);
        const oldCloud = Boolean(variable.isCloud);
        if (oldLocal === isLocal && oldCloud === wantCloud) return "noop";
        // Cloud variables must always be global (`cant-convert-cloud`).
        if (wantCloud && isLocal) return "cant-convert-cloud";
        const varType = type || variable.type || "";
        const usesVar = (target) => {
            if (!target?.blocks?._blocks) return false;
            return Object.values(target.blocks._blocks).some((block) =>
                Object.values(block.fields || {}).some((field) => field?.id === id),
            );
        };
        const targetName = (target) => target?.getName?.() || target?.sprite?.name || "?";
        if (oldLocal !== isLocal) {
            if (isLocal) {
                // Stage cannot have local variables (`cant-convert-stage`).
                if (sprite?.isStage) return "cant-convert-stage";
                // Variables used by unfocused sprites cannot be made local.
                const users = runtime.targets.filter(usesVar);
                if (!users.every((t) => t === sprite)) {
                    return users.length > 1 ? "cant-convert-to-local" : "cant-convert-used-elsewhere";
                }
            } else {
                // Global variables must not conflict with another sprite's local variable of the
                // same name and type (`cant-convert-conflict`).
                const conflict = runtime.targets.some((t) =>
                    t !== stage && t !== sprite && !t.isStage
                        && Object.values(t.variables || {}).some((v) =>
                            v !== variable && v.name === trimmed && (v.type || "") === varType
                                && v.isLocal,
                        ),
                );
                if (conflict) return "cant-convert-conflict";
            }
        }
        const _ = targetName;

        if (sourceTarget !== destTarget) {
            delete sourceTarget.variables[id];
            destTarget.variables[id] = variable;
            // Remove clones' stale local copies when converting local -> global
            if (destTarget.isStage && sourceTarget.sprite?.clones) {
                for (const clone of sourceTarget.sprite.clones) {
                    if (clone !== sourceTarget && clone.variables?.[id]) {
                        delete clone.variables[id];
                    }
                }
            } else if (!destTarget.isStage && destTarget.sprite?.clones) {
                for (const clone of destTarget.sprite.clones) {
                    if (clone !== destTarget && !clone.variables?.[id]) {
                        clone.variables[id] = {
                            ...variable,
                            value: Array.isArray(variable.value) ? [...variable.value] : variable.value,
                        };
                    }
                }
            }
        }

        const prevCloud = Boolean(variable.isCloud);
        variable.name = finalName;
        variable.isCloud = wantCloud;
        for (const t of runtime.targets) {
            for (const block of Object.values(t.blocks?._blocks || {})) {
                for (const field of Object.values(block.fields || {})) {
                    if (field?.id === id) {
                        field.value = finalName;
                    }
                }
            }
        }
        if (prevCloud !== wantCloud) {
            if (wantCloud) runtime.addCloudVariable?.();
            else runtime.removeCloudVariable?.();
        }
        vm.emitTargetsUpdate();
        refreshProject();
        return "ok";
    }

    function resetPerf() {
        renderTimes.length = 0;
        perfFps.length = 0;
        perfClones.length = 0;
        lastPerfUpdate = performance.now();
        pauseStartTime = null;
    }

    function clearTimers() {
        timers = Object.create(null);
        lastTimerLabel = null;
    }

    function startTimer(label, targetId, targetName, blockId) {
        const raw = Object.is(label, -0) ? "-0" : String(label ?? "");
        const isEmpty = raw === "";
        const key = isEmpty ? "__empty_timer__" : raw;
        const now = performance.now();
        if (lastTimerLabel !== null && debuggerAddon?.settings.get("auto_stop_timing")) {
            stopTimer(lastTimerLabel, now);
            lastTimerLabel = null;
        }
        if (timers[key]) {
            timers[key].startTime = now;
            timers[key].callCount += 1;
            timers[key].isActive = true;
        } else {
            timers[key] = {
                startTime: now,
                totalTime: 0,
                callCount: 1,
                target: targetId || "",
                targetName: targetName || "",
                block: blockId || "",
                idx: Object.keys(timers).length,
                isActive: true,
                displayLabel: isEmpty ? "" : raw,
            };
        }
        lastTimerLabel = key;
    }

    function stopTimer(label, now = performance.now()) {
        const raw = Object.is(label, -0) ? "-0" : String(label ?? "");
        const key = raw === "" ? "__empty_timer__" : raw;
        const entry = timers[key];
        if (entry && entry.isActive) {
            entry.totalTime += now - entry.startTime;
            entry.isActive = false;
        }
        if (key === lastTimerLabel) lastTimerLabel = null;
    }

    runtime.on("PROJECT_LOADED", () => {
        if (pauseReady && pause.isPaused()) pause.setPaused(false);
        generation++;
        broadcastUndo.clear();
        logs.length = 0;
        breakpointCount = 0;
        clearTimers();
        resetPerf();
        executingBlocks = [];
        lastPollSig = null;
        host?.notify?.();
    });
    // `fullscreen/userscript.js:164-169`: `document.fullscreenElement === null` while Scratch
    // fullscreen is on exits Scratch fullscreen too, including browser-initiated exits such as
    // F11. `fullscreenExit` is consumed by `App` to clear `state.fullscreen`.
    globalThis.document?.addEventListener("fullscreenchange", () => {
        if (!document.fullscreenElement) {
            ownedFullscreen = false;
            fullscreenExit++;
            host?.notify?.();
        }
    });

    function refreshProject() {
        for (const blocks of new Set(runtime.targets.map(target => target.blocks))) {
            blocks.resetCache();
        }
        runtime.emitProjectChanged();
        vm.emitWorkspaceUpdate();
    }

    function renameBroadcast(id, name) {
        const stage = runtime.getTargetForStage();
        const source = stage?.variables[id];
        const trimmed = name.trim();
        if (!trimmed || source?.type !== "broadcast_msg" || trimmed === source.name) return false;
        const existing = Object.values(stage.variables).find(
            variable => variable.id !== id && variable.type === "broadcast_msg" &&
                variable.name.toLowerCase() === trimmed.toLowerCase()
        );
        const fields = [];
        for (const blocks of new Set(runtime.targets.map(target => target.blocks))) {
            for (const block of Object.values(blocks._blocks)) {
                const field = block.fields?.BROADCAST_OPTION;
                if (field?.id === id) fields.push([field, field.value]);
            }
        }
        const oldName = source.name;
        const oldValue = source.value;
        const token = ++nextBroadcastUndo;
        const apply = redo => {
            if (existing) {
                if (redo) delete stage.variables[id];
                else stage.variables[id] = source;
            } else {
                source.name = redo ? trimmed : oldName;
                source.value = redo ? trimmed : oldValue;
            }
            for (const [field, oldFieldValue] of fields) {
                field.id = redo && existing ? existing.id : id;
                field.value = redo ? existing?.name ?? trimmed : oldFieldValue;
            }
            refreshProject();
        };
        broadcastUndo.set(token, apply);
        apply(true);
        return token;
    }

    function invoke(method, json) {
        let args = {};
        if (typeof json === "string" && json.length > 0) {
            try {
                args = JSON.parse(json) ?? {};
            } catch (error) {
                console.error(`[RustWarp] Invalid addon invoke payload for ${method}:`, error);
                return false;
            }
        }
        switch (method) {
        case "togglePause":
            if (pauseReady) {
                pause.setPaused(!pause.isPaused());
                host?.notify?.();
            }
            break;
        case "singleStep":
            if (pauseReady && pause.isPaused()) {
                pause.singleStep();
                host?.notify?.();
            }
            break;
        case "toggleMute":
            if (audioReady) {
                volume.setMuted(!volume.isMuted());
                host?.notify?.();
            }
            break;
        case "setVolume":
            if (audioReady) {
                const next = Math.max(0, Math.min(1, Number(args.value) || 0));
                volume.setVolume(next);
                if (args.commit && next > 0) volume.setUnmutedVolume(next);
                host?.notify?.();
            }
            break;
        case "stageColor":
            return runtime.renderer?.extractColor(args.x, args.y, 20)?.color;
        case "stageColorPatch": {
            const radius = Math.max(1, Math.min(40, Number(args.radius) || 20));
            const res = runtime.renderer?.extractColor(args.x, args.y, radius);
            if (!res) return null;
            const c = res.color || {r: 0, g: 0, b: 0, a: 0};
            return {
                width: res.width,
                height: res.height,
                rgba: [c.r, c.g, c.b, c.a],
                pixels: Array.from(res.data),
            };
        }
        case "moveSpriteToFront": {
            const target = runtime.getTargetById(args.target);
            if (!target || target.isStage) return false;
            target.goToFront();
            runtime.emitProjectChanged();
            return true;
        }
        case "browserFullscreen":
            if (args.enabled && !document.fullscreenElement && document.documentElement.requestFullscreen) {
                document.documentElement.requestFullscreen().then(() => { ownedFullscreen = true; }).catch(() => {});
            } else if (!args.enabled && ownedFullscreen && document.fullscreenElement) {
                ownedFullscreen = false;
                document.exitFullscreen().catch(() => {});
            }
            return true;
        case "renameBroadcast":
            return renameBroadcast(args.id, args.name);
        case "setBroadcastRedo": {
            const undo = broadcastUndo.get(args.token);
            if (undo) undo(args.redo);
            return Boolean(undo);
        }
        case "moveAsset": {
            const target = runtime.getTargetById(args.target);
            if (!target) return false;
            if (args.sound) target.reorderSound(args.index, args.end ? Infinity : 0);
            else target.reorderCostume(args.index, args.end ? Infinity : 0);
            vm.emitTargetsUpdate();
            runtime.emitProjectChanged();
            return true;
        }
        case "clearDebugger":
            logs.length = 0;
            lastPollSig = null;
            host?.notify?.();
            break;
        case "clearDebuggerTimers":
            clearTimers();
            lastPollSig = null;
            host?.notify?.();
            break;
        case "setTimingProfiling":
            profilerAPI.setTimingProfiling(Boolean(args.enabled));
            lastPollSig = null;
            host?.notify?.();
            break;
        case "exportDebuggerLogs": {
            const text = logs.map(entry => {
                const prefix = `[${entry.kind}]${entry.targetName ? ` (${entry.targetName})` : ""}`;
                const repeat = entry.count > 1 ? ` (x${entry.count})` : "";
                return `${prefix} ${entry.message}${repeat}`;
            }).join("\n");
            if (typeof Blob !== "undefined" && typeof URL !== "undefined" && globalThis.document) {
                const url = URL.createObjectURL(new Blob([text], { type: "text/plain" }));
                const a = document.createElement("a");
                a.href = url;
                a.download = "logs.txt";
                a.click();
                setTimeout(() => URL.revokeObjectURL(url), 1000);
            }
            return true;
        }
        case "resetGamepad":
            gamepad?.resetControls();
            if (gamepadComment?.()) storeGamepad(gamepad.gamepads.get(args.id), true);
            lastPollSig = null;
            host?.notify?.();
            break;
        case "clearGamepad":
            gamepad?.clearControls();
            if (gamepadComment?.()) storeGamepad(gamepad.gamepads.get(args.id), true);
            lastPollSig = null;
            host?.notify?.();
            break;
        case "setGamepadMapping": {
            const controller = gamepad?.gamepads.get(args.id);
            if (!controller) return false;
            const mappings = args.axis ? controller.axesMappings : controller.buttonMappings;
            if (!mappings[args.index]) return false;
            mappings[args.index] = args.mapping;
            if (gamepadComment?.()) storeGamepad(controller, true);
            lastPollSig = null;
            host?.notify?.();
            return true;
        }
        case "storeGamepad":
            storeGamepad?.(gamepad?.gamepads.get(args.id), args.enabled);
            lastPollSig = null;
            host?.notify?.();
            break;
        case "setCurrentFolder":
            if (args.kind === "sprite") {
                currentSpriteFolder = args.folder || null;
            } else {
                currentAssetFolder = args.folder || null;
            }
            break;
        case "playBlockSound":
            return playBlockSound(args.kind);
        case "exportBlocksImage":
            return exportBlocksImage(args.svg, Boolean(args.png));
        case "startMediaRecorder":
            return startMediaRecorder(args);
        case "stopMediaRecorder":
            return stopMediaRecorder();
        case "getVariables":
            return getVariablesPayload();
        case "renameVariable":
            return renameVariableInVm(args.targetId, args.id, args.name);
        case "setVariableValue":
            return setVariableValueInVm(args.targetId, args.id, args.value);
        case "convertVariable":
            return convertVariableInVm(args);
        case "setEditorTab":
            editorTab = Number.isInteger(args.tab) ? args.tab : 0;
            return true;
        case "setDebuggerThreadsVisible":
            // `threads.js:99-103` builds/updates the Threads list only while the tab is shown.
            debuggerThreadsVisible = Boolean(args.visible);
            lastPollSig = null;
            return true;
        case "switchCostume": {
            const target = vm.editingTarget;
            const costumes = target?.sprite?.costumes;
            if (!target || !Array.isArray(costumes) || costumes.length <= 1) return false;
            const delta = Number(args.delta) || 0;
            if (!delta) return false;
            const len = costumes.length;
            const cur = Number.isInteger(target.currentCostume) ? target.currentCostume : 0;
            // DevTools.js:615-622 clicks the previous/next costume item; there is no wrap-around.
            const next = cur + delta;
            if (next < 0 || next >= len) return false;
            target.setCostume(next);
            vm.emitTargetsUpdate();
            host?.notify?.();
            return true;
        }
        }
    }

    let lastPollSig = null;

    // `debug.createBlockPreview` (`addons/debugger/userscript.js:452-578`): a short coloured pill
    // with the block's translated text. The categories map to scratch-gui's block palettes
    // (`userscript.js:556-575`, `editor-theme3/compatibility.css`).
    const BLOCK_PREVIEW_COLORS = {
        motion: ["#4c97ff", "#3373cc"],
        looks: ["#9966ff", "#774dcb"],
        sounds: ["#cf63cf", "#bd42bd"],
        event: ["#ffbf00", "#cc9900"],
        control: ["#ffab19", "#cf8b17"],
        sensing: ["#5cb1d6", "#2e8eb8"],
        operators: ["#59c059", "#389438"],
        data: ["#ff8c1a", "#db6e00"],
        data_lists: ["#ff661a", "#e64d00"],
        more: ["#ff6680", "#ff3355"],
        pen: ["#0fbd8c", "#0b8e69"],
        addons: ["#29beb8", "#3aa8a4"],
    };
    const BLOCK_PREVIEW_TEXT = "#ffffff";
    // Cached `_blockInfo` flattened by block id, rebuilt when the category list changes.
    let blockInfoCache = null;
    let blockInfoCacheSize = -1;
    const blockInfoById = () => {
        const info = vm.runtime._blockInfo || [];
        if (blockInfoCache && blockInfoCacheSize === info.length) return blockInfoCache;
        const map = new Map();
        for (const category of info) {
            for (const entry of category.blocks || []) {
                if (entry?.info?.id) map.set(entry.info.id, entry);
            }
        }
        blockInfoCache = map;
        blockInfoCacheSize = info.length;
        return map;
    };

    // `userscript.js:389-396` (`formatProcedureCode`): `%n`/`%b`/`%s` become `()`.
    const formatProcedureCode = code => code.replace(/%[nbs]/g, "()");
    // `userscript.js:399-450` (`formatBlocklyBlockData`): split on `%1`, `%2`, … and draw every
    // argument as `()`; scratch-blocks field images (green flag, rotate) become their translated
    // label.
    const formatBlocklyBlockData = jsonData => {
        const parts = [];
        for (let i = 0; ; i++) {
            const message = jsonData[`message${i}`];
            if (!message) break;
            const args = jsonData[`args${i}`] || [];
            const segments = message.split(/%\d+/g);
            let formatted = "";
            for (let j = 0; j < segments.length; j++) {
                formatted += segments[j];
                const arg = args[j];
                if (!arg) continue;
                if (arg.type === "field_vertical_separator") continue;
                if (arg.type === "field_image") {
                    const src = String(arg.src || "");
                    if (src.endsWith("rotate-left.svg")) formatted += addonText("/_general/blocks/anticlockwise", "counterclockwise");
                    else if (src.endsWith("rotate-right.svg")) formatted += addonText("/_general/blocks/clockwise", "clockwise");
                    else if (src.endsWith("green-flag.svg")) formatted += addonText("/_general/blocks/green-flag", "green flag");
                    continue;
                }
                formatted += "()";
            }
            const trimmed = formatted.trim();
            if (trimmed) parts.push(trimmed);
        }
        return parts.join(" ");
    };

    function blockPreview(blk, target) {
        if (!blk || blk.opcode === "text") return null;
        let text = null;
        let category = null;
        let shape = "stacked";
        if (
            blk.opcode === "data_variable" ||
            blk.opcode === "data_listcontents" ||
            blk.opcode === "argument_reporter_string_number" ||
            blk.opcode === "argument_reporter_boolean"
        ) {
            // `userscript.js:468-482`: the first field's value, a data/list colour and a round
            // reporter shape; argument reporters use the `more` colour.
            text = Object.values(blk.fields ?? {})[0]?.value ?? "";
            category = blk.opcode === "data_variable"
                ? "data"
                : blk.opcode === "data_listcontents"
                    ? "data_lists"
                    : "more";
            shape = "round";
        } else if (blk.opcode === "procedures_call") {
            // `userscript.js:483-491`.
            const code = blk.mutation?.proccode ?? "";
            const addonBlock = vm.runtime.getAddonBlock?.(code);
            text = formatProcedureCode(addonBlock?.displayName ?? code);
            category = addonBlock ? "addons" : "more";
        } else if (blk.opcode === "procedures_definition") {
            // `userscript.js:492-500`: `define <proccode>` translated.
            const code = blk.mutation?.proccode ?? "";
            const addonBlock = vm.runtime.getAddonBlock?.(code);
            text = formatProcedureCode(addonBlock?.displayName ?? code) || "define";
            category = "more";
        } else if (blk.opcode === "control_stop") {
            // `userscript.js:501-505`.
            text = addonText("/_general/blocks/stop", "stop");
            category = "control";
        } else {
            // `userscript.js:506-543`: build the block's message from its JSON definition, then
            // take the category from its `colours_*` extension or its opcode prefix.
            const info = blockInfoById().get(blk.opcode);
            if (info?.json) {
                text = formatBlocklyBlockData(info.json);
                const extensions = info.json.extensions || [];
                const colourExt = extensions.find(name => name.startsWith("colours_"));
                category = colourExt ? colourExt.slice("colours_".length) : (info.json.category || null);
                const statement = extensions.includes("shape_statement")
                    || extensions.includes("shape_hat")
                    || extensions.includes("shape_end")
                    || "previousStatement" in info.json
                    || "nextStatement" in info.json;
                if (!statement) shape = "round";
            }
            if (!text) {
                // The opcode prefix maps to a palette; `operator_*` is the `operators` category.
                const prefix = blk.opcode.split("_")[0];
                const key = prefix === "operator" ? "operators" : prefix;
                category = BLOCK_PREVIEW_COLORS[key] ? key : "more";
                text = blk.opcode.replace(/_/g, " ");
            }
            if (!BLOCK_PREVIEW_COLORS[category]) category = "more";
        }
        if (!text) return null;
        const [color, border] = BLOCK_PREVIEW_COLORS[category] || BLOCK_PREVIEW_COLORS.more;
        return { text, shape, color, border, textColor: BLOCK_PREVIEW_TEXT };
    }

    function buildDebuggerThreads() {
        if (!debuggerAddon || debuggerAddon.self.disabled) return [];
        const runningThread = pauseReady ? pause.getRunningThread() : null;
        const out = [];
        for (let i = 0; i < runtime.threads.length; i++) {
            const thread = runtime.threads[i];
            if (!thread || thread.updateMonitor) continue;
            const target = thread.target;
            const original = target && !target.isOriginal ? target.sprite?.clones?.[0] : target;
            const targetId = original?.id || target?.id || "";
            const targetName = target
                ? (target.isOriginal ? target.getName() : `Clone of ${target.getName()}`)
                : "";
            const stack = [];
            if (!thread.isCompiled && Array.isArray(thread.stack)) {
                const blocks = target?.blocks?._blocks;
                for (let j = thread.stack.length - 1; j >= 0; j--) {
                    const blockId = thread.stack[j];
                    if (!blockId) continue;
                    const blk = blocks?.[blockId];
                    // `debug.createBlockPreview` (`threads.js:58-63`, `userscript.js:452-578`)
                    // builds a coloured pill from the block's translated text and category; the
                    // payload carries both so the Rust window can paint the same thing.
                    const preview = blockPreview(blk, target);
                    stack.push({
                        block: blockId,
                        label: preview?.text || blk?.opcode || blockId,
                        shape: preview?.shape || "stacked",
                        color: preview?.color ?? null,
                        textColor: preview?.textColor ?? null,
                    });
                }
            }
            out.push({
                id: i + 1,
                target: targetId,
                targetName,
                isCompiled: Boolean(thread.isCompiled),
                running: thread === runningThread,
                stack,
            });
        }
        return out;
    }

    function buildDebuggerTimers() {
        const now = performance.now();
        return Object.values(timers)
            .sort((a, b) => a.idx - b.idx)
            .map(entry => ({
                label: entry.displayLabel,
                totalTime: entry.isActive ? entry.totalTime + (now - entry.startTime) : entry.totalTime,
                callCount: entry.callCount,
                isActive: entry.isActive,
                target: entry.target,
                targetName: entry.targetName,
                block: entry.block,
            }));
    }

    function buildStatePayload() {
        const mouse = runtime.ioDevices.mouse;
        const maxFps = runtime.frameLoop?.framerate || (runtime.currentStepTime ? Math.round(1000 / runtime.currentStepTime) : 30);
        return JSON.stringify({
            generation,
            paused: pauseReady && pause.isPaused(),
            volume: audioReady ? volume.getVolume() : 1,
            clones: runtime._cloneCounter || 0,
            blockCount,
            executingBlocks,
            fullscreenExit,
            maxClones: Number.isFinite(runtime.runtimeOptions.maxClones) ? runtime.runtimeOptions.maxClones : null,
            mouse: [mouse.getScratchX() || 0, mouse.getScratchY() || 0],
            debugger: logs,
            debuggerState: {
                compilerEnabled: Boolean(runtime.compilerOptions?.enabled),
                threads: debuggerThreadsVisible ? buildDebuggerThreads() : [],
                perfFps,
                perfClones,
                maxFps: maxFps || 30,
                timers: buildDebuggerTimers(),
                breakpointCount,
            },
            gamepad: {
                connected, cursor, stored: Boolean(gamepadComment?.()),
                controllers: [...(gamepad?.gamepads || [])].map(([id, controller]) => ({
                    id, buttons: controller.buttonMappings, axes: controller.axesMappings,
                })),
            },
            mediaRecorder: {
                recording: mediaRecorderState.recording,
                stopping: mediaRecorderState.stopping,
                mimeType: mediaRecorderState.mimeType,
            },
        });
    }

    function state() {
        return buildStatePayload();
    }

    function pollState() {
        const mouse = runtime.ioDevices.mouse;
        const paused = pauseReady && pause.isPaused();
        const vol = audioReady ? volume.getVolume() : 1;
        const clones = runtime._cloneCounter || 0;
        const maxClones = Number.isFinite(runtime.runtimeOptions.maxClones) ? runtime.runtimeOptions.maxClones : -1;
        const mx = mouse.getScratchX() || 0;
        const my = mouse.getScratchY() || 0;
        const stored = Boolean(gamepadComment?.());
        const gpCount = gamepad?.gamepads?.size || 0;
        const execLen = executingBlocks.length;
        const execSig = execLen > 0 ? executingBlocks.join(',') : '';
        const debuggerActive = Boolean(debuggerAddon && !debuggerAddon.self.disabled);
        const timerCount = Object.keys(timers).length;
        const compilerEnabled = Boolean(runtime.compilerOptions?.enabled);
        const recSig = `${mediaRecorderState.recording}:${mediaRecorderState.stopping}`;
        const sig = `${generation}|${paused}|${vol}|${clones}|${blockCount}|${execLen}:${execSig}|${fullscreenExit}|${maxClones}|${mx},${my}|${logs.length}|${timerCount}|${perfFps.length}|${compilerEnabled}|${connected}|${cursor}|${stored}|${gpCount}|${recSig}`;
        if (sig === lastPollSig && gpCount === 0 && logs.length === 0 && execLen === 0 && !debuggerActive) {
            return null;
        }
        lastPollSig = sig;
        return buildStatePayload();
    }

    function preparePause(addon) {
        pause.setup(addon);
        pauseReady = true;
    }

    function prepareAudio() {
        volume.setup(vm);
        audioReady = true;
    }

    return {
        invoke,
        state,
        pollState,
        getEditorTab: () => editorTab,
        setGamepad(controller, getComment, storeMappings) {
            gamepad = controller;
            gamepadComment = getComment;
            storeGamepad = storeMappings;
        },
        setGamepadConnected(value) { connected = value; lastPollSig = null; host?.notify?.(); },
        setCursor(value) { cursor = value; host?.notify?.(); },
        enableBlockCount(addon) {
            let updateTimer;
            const update = () => {
                if (addon.self.disabled) return;
                const sprites = new Set(runtime.targets.map(target => target.sprite.blocks));
                blockCount = [...sprites].reduce((total, container) => total +
                    Object.values(container._blocks).filter(block => !block.shadow).length, 0);
                lastPollSig = null;
                host?.notify?.();
            };
            const schedule = () => {
                clearTimeout(updateTimer);
                updateTimer = setTimeout(update, 1000);
            };
            update();
            vm.on("PROJECT_CHANGED", schedule);
            runtime.on("PROJECT_LOADED", schedule);
            addon.self.addEventListener("reenabled", update);
            addon.self.addEventListener("disabled", () => clearTimeout(updateTimer));
        },
        enablePause(addon) {
            preparePause(addon);
            addon.self.addEventListener("disabled", () => pause.setPaused(false));
        },
        enableMute(addon) {
            prepareAudio();
            addon.self.addEventListener("disabled", () => {
                if (volume.isMuted()) volume.setMuted(false);
            });
        },
        enableVolume(addon) {
            prepareAudio();
            const reset = () => volume.setVolume(addon.settings.get("defVol") / 100);
            reset();
            addon.self.addEventListener("disabled", () => volume.setVolume(1));
            addon.self.addEventListener("reenabled", reset);
        },
        enableStepping(addon) {
            const original = runtime._step;
            runtime._step = function (...args) {
                original.apply(this, args);
                if (!addon.self.disabled) {
                    const runningThread = pause.getRunningThread();
                    const active = new Set();
                    for (const thread of this.threads) {
                        if (thread === runningThread || thread.isCompiled || thread.target?.blocks?.forceNoGlow) {
                            continue;
                        }
                        const stack = thread.stack || [];
                        const blocks = thread.target?.blocks?._blocks;
                        for (let i = 0; i < stack.length; i++) {
                            const blockId = stack[i];
                            if (!blockId) continue;
                            // Match upstream editor-stepping/highlighter.js: skip an outer block
                            // only if a block later in its `next` chain is also in `thread.stack`.
                            let hasNextInStack = false;
                            if (blocks) {
                                let cur = blocks[blockId];
                                let hops = 0;
                                while (cur && cur.next && hops++ < 1024) {
                                    if (stack.includes(cur.next)) {
                                        hasNextInStack = true;
                                        break;
                                    }
                                    cur = blocks[cur.next];
                                }
                            }
                            if (!hasNextInStack) active.add(blockId);
                        }
                    }
                    executingBlocks = [...active];
                }
            };
            addon.self.addEventListener("disabled", () => { executingBlocks = []; });
        },
        enableDebugger(addon) {
            debuggerAddon = addon;
            preparePause(addon);

            const resolveThreadMeta = thread => {
                const target = thread?.target;
                const original = target && !target.isOriginal ? target.sprite?.clones?.[0] : target;
                const targetId = original?.id || target?.id || "";
                const targetName = target
                    ? (target.isOriginal ? target.getName() : `Clone of ${target.getName()}`)
                    : "";
                const block = thread?.peekStack?.() || "";
                return { targetId, targetName, block };
            };

            const pushLog = (kind, message, thread, internal = false) => {
                const { targetId, targetName, block } = resolveThreadMeta(thread);
                const msg = Object.is(message, -0) ? "-0" : String(message ?? "");
                const prev = logs.length > 0 ? logs[logs.length - 1] : null;
                if (prev &&
                    prev.kind === kind &&
                    prev.message === msg &&
                    prev.target === targetId &&
                    prev.block === block &&
                    prev.internal === internal) {
                    prev.count = (prev.count || 1) + 1;
                } else {
                    if (logs.length >= 1000) logs.shift();
                    logs.push({
                        kind,
                        message: msg,
                        target: targetId,
                        targetName,
                        block,
                        internal,
                        count: 1,
                    });
                }
                lastPollSig = null;
                host?.notify?.();
            };

            const register = (procedureCode, kind, displayName) => {
                const args = kind === "breakpoint" ? [] : ["content"];
                vm.addAddonBlock({
                    procedureCode,
                    arguments: args,
                    argumentDefaults: args.map(() => ""),
                    // `api.js:479-501`: the display name is ignored by the VM but used by
                    // scratch-blocks' `createAllInputs_` to label the call block.
                    displayName,
                    callback(values, util) {
                        if (addon.self.disabled) return;
                        if (kind === "breakpoint") {
                            // `userscript.js:31-41`: the breakpoint callback only pauses and shows
                            // the window; it does not append a log row. The counter drives the
                            // editor's auto-open.
                            breakpointCount++;
                            pause.setPaused(true);
                            lastPollSig = null;
                            host?.notify?.();
                            return;
                        }
                        pushLog(kind, values.content, util.thread, false);
                    },
                });
            };
            vm.addAddonBlock({
                procedureCode: "sa-pause",
                hidden: true,
                callback(_args, util) {
                    // `sa-pause` is the hidden alias of the breakpoint block (`userscript.js:43-47`).
                    if (!addon.self.disabled && !host.playerOnly) {
                        breakpointCount++;
                        pause.setPaused(true);
                        lastPollSig = null;
                        host?.notify?.();
                    }
                },
            });
            const blockName = (id, fallback) => addonText(id, fallback);
            register("\u200B\u200Bbreakpoint\u200B\u200B", "breakpoint",
                blockName("debugger/block-breakpoint", "breakpoint"));
            register("\u200B\u200Blog\u200B\u200B %s", "log",
                blockName("debugger/block-log", "log %s"));
            register("\u200B\u200Bwarn\u200B\u200B %s", "warn",
                blockName("debugger/block-warn", "warn %s"));
            register("\u200B\u200Berror\u200B\u200B %s", "error",
                blockName("debugger/block-error", "error %s"));
            const defaultTimerLabel = blockName("debugger/default-timer-label", "timer1");
            vm.addAddonBlock({
                procedureCode: "\u200B\u200Bstart timer\u200B\u200B %s",
                arguments: ["timer"],
                argumentDefaults: [defaultTimerLabel],
                displayName: blockName("debugger/block-start-timer", "start timer %s"),
                callback(values, util) {
                    if (addon.self.disabled) return;
                    // `userscript.js:79-82`: an empty label becomes `msg("default-timer-label")`.
                    const label = values.timer === "" || values.timer === undefined
                        ? defaultTimerLabel
                        : values.timer;
                    const { targetId, targetName, block } = resolveThreadMeta(util.thread);
                    startTimer(label, targetId, targetName, block);
                    lastPollSig = null;
                    host?.notify?.();
                },
            });
            vm.addAddonBlock({
                procedureCode: "\u200B\u200Bstop timer\u200B\u200B %s",
                arguments: ["timer"],
                argumentDefaults: [defaultTimerLabel],
                displayName: blockName("debugger/block-stop-timer", "stop timer %s"),
                callback(values) {
                    if (addon.self.disabled) return;
                    // `userscript.js:88-90`: same empty-label normalisation as start timer.
                    const label = values.timer === "" || values.timer === undefined
                        ? defaultTimerLabel
                        : values.timer;
                    stopTimer(label);
                    lastPollSig = null;
                    host?.notify?.();
                },
            });

            // 1. log_clear_greenflag, 2. log_greenflag, & timer reset on green flag
            const origGreenFlag = runtime.greenFlag;
            runtime.greenFlag = function (...args) {
                if (!addon.self.disabled) {
                    if (addon.settings.get("log_clear_greenflag")) {
                        logs.length = 0;
                    }
                    clearTimers();
                    if (addon.settings.get("log_greenflag")) {
                        pushLog("log", "Green flag clicked", null, true);
                    } else {
                        lastPollSig = null;
                        host?.notify?.();
                    }
                }
                return origGreenFlag.apply(this, args);
            };

            // 3. log_clone_create & 4. log_failed_clone_creation
            const sampleTarget = runtime.targets[0];
            const TargetProto = sampleTarget ? sampleTarget.constructor?.prototype : null;
            if (TargetProto && typeof TargetProto.makeClone === "function" && !TargetProto._rwDebuggerClonePatched) {
                TargetProto._rwDebuggerClonePatched = true;
                const origMakeClone = TargetProto.makeClone;
                TargetProto.makeClone = function (...args) {
                    const clone = origMakeClone.apply(this, args);
                    if (!addon.self.disabled) {
                        const thread = runtime.sequencer?.activeThread || null;
                        if (clone) {
                            if (addon.settings.get("log_clone_create")) {
                                pushLog("log", `Created clone of ${this.getName()}`, thread, true);
                            }
                        } else if (addon.settings.get("log_failed_clone_creation")) {
                            pushLog("warn", `Failed to create clone of ${this.getName()} (clone limit reached)`, thread, true);
                        }
                    }
                    return clone;
                };
            }

            // 5. log_broadcasts
            const origStartHats = runtime.startHats;
            runtime.startHats = function (hat, optMatchFields, ...rest) {
                if (!addon.self.disabled &&
                    hat === "event_whenbroadcastreceived" &&
                    addon.settings.get("log_broadcasts")) {
                    const broadcast = optMatchFields?.BROADCAST_OPTION ?? "";
                    const thread = runtime.sequencer?.activeThread || null;
                    pushLog("log", `Broadcast "${broadcast}"`, thread, true);
                }
                return origStartHats.call(this, hat, optMatchFields, ...rest);
            };

            // 6. log_max_list_length
            const wrapListAdd = primName => {
                const orig = runtime._primitives?.[primName];
                if (typeof orig !== "function") return;
                runtime._primitives[primName] = function (args, util) {
                    if (!addon.self.disabled && addon.settings.get("log_max_list_length")) {
                        const list = util?.target?.lookupOrCreateList?.(args.LIST.id, args.LIST.name);
                        if (list && Array.isArray(list.value) && list.value.length >= 200000) {
                            pushLog("warn", `List "${list.name}" reached maximum length (200000)`, util.thread, true);
                        }
                    }
                    return orig.call(this, args, util);
                };
            };
            wrapListAdd("data_addtolist");
            wrapListAdd("data_insertatlist");

            // 7. log_invalid_cloud_data
            const origSetVar = runtime._primitives?.data_setvariableto;
            if (typeof origSetVar === "function") {
                runtime._primitives.data_setvariableto = function (args, util) {
                    if (!addon.self.disabled && addon.settings.get("log_invalid_cloud_data")) {
                        const variable = util?.target?.lookupOrCreateVariable?.(args.VARIABLE.id, args.VARIABLE.name);
                        if (variable && variable.isCloud) {
                            const raw = String(args.VALUE ?? "");
                            if (Number.isNaN(Number(raw)) || raw.length > 256) {
                                pushLog("warn", `Invalid cloud variable value for "${variable.name}"`, util.thread, true);
                            }
                        }
                    }
                    return origSetVar.call(this, args, util);
                };
            }

            // Performance sampling with pause-duration compensation
            pause.onPauseChanged(isPaused => {
                if (isPaused) {
                    pauseStartTime = performance.now();
                } else if (pauseStartTime !== null) {
                    const pausedFor = performance.now() - pauseStartTime;
                    pauseStartTime = null;
                    lastPerfUpdate += pausedFor;
                    for (let i = 0; i < renderTimes.length; i++) renderTimes[i] += pausedFor;
                }
                lastPollSig = null;
                host?.notify?.();
            });

            const origStep = runtime._step;
            runtime._step = function (...args) {
                const result = origStep.apply(this, args);
                if (!addon.self.disabled && !pause.isPaused()) {
                    const now = performance.now();
                    renderTimes.push(now);
                    while (renderTimes.length > 0 && renderTimes[0] <= now - 1000) {
                        renderTimes.shift();
                    }
                    if (now - lastPerfUpdate >= 1000) {
                        lastPerfUpdate = now;
                        perfFps.push(renderTimes.length);
                        if (perfFps.length > 20) perfFps.shift();
                        perfClones.push(runtime._cloneCounter || 0);
                        if (perfClones.length > 20) perfClones.shift();
                    }
                }
                // `createTimingTab.js:301-303`: after a VM step, refresh the table at most once
                // every 100 ms so a running project never repaints faster than the addon does.
                const after = performance.now();
                if (after - profiler.lastTableUpdate >= 100) {
                    profiler.lastTableUpdate = after;
                    lastPollSig = null;
                    host?.notify?.();
                }
                return result;
            };

            // ---------------------------------------------------------------
            // Timing profilers (`addons/debugger/timing/*`)
            // ---------------------------------------------------------------
            const Sampler = vm.exports?.Sampler;
            // `InterpreterProfiler`: attribute each block's execution time by hooking the
            // sequencer (`timing/InterpreterProfiler.js:51-90`). `addProfileTime` mirrors
            // `TimingManager.addProfileTime` (`timing/TimingManager.js:70-93`).
            const addProfileTime = (key, time, targetId, blockId, displayLabel, calls = 0) => {
                if (timers[key]) {
                    timers[key].totalTime += time;
                    timers[key].callCount += calls;
                } else {
                    timers[key] = {
                        startTime: 0,
                        totalTime: time,
                        callCount: calls,
                        target: targetId || "",
                        targetName: "",
                        block: blockId || "",
                        idx: Object.keys(timers).length,
                        isActive: false,
                        isProfile: true,
                        displayLabel,
                    };
                }
                lastPollSig = null;
            };
            const interpreter = {
                originalStepThread: null,
                originalProfilerDescriptor: null,
                thread: null,
                currentBlock: null,
                currentTarget: null,
                startTime: 0,
                running: false,
                start() {
                    if (this.running) return;
                    this.running = true;
                    const sequencer = runtime.sequencer;
                    this.originalStepThread = sequencer.stepThread;
                    this.originalProfilerDescriptor = Object.getOwnPropertyDescriptor(runtime, "profiler");
                    let active = true;
                    const self = this;
                    Object.defineProperty(runtime, "profiler", {
                        get() {
                            if (active) self.profile();
                            return null;
                        },
                        configurable: true,
                    });
                    sequencer.stepThread = function (...a) {
                        self.thread = this.activeThread;
                        active = true;
                        const r = self.originalStepThread.apply(this, a);
                        active = false;
                        self.finish();
                        return r;
                    };
                },
                stop() {
                    if (!this.running) return;
                    this.running = false;
                    this.finish();
                    if (this.originalStepThread) runtime.sequencer.stepThread = this.originalStepThread;
                    if (this.originalProfilerDescriptor) {
                        Object.defineProperty(runtime, "profiler", this.originalProfilerDescriptor);
                    } else {
                        delete runtime.profiler;
                    }
                },
                profile() {
                    const thread = this.thread;
                    if (!thread) return;
                    const blockId = thread.peekStack?.() ?? null;
                    if (blockId === null) return;
                    if (thread.blockContainer?._blocks?.[blockId]?.isMonitored === true) return;
                    const now = performance.now();
                    this.finish(now);
                    this.currentBlock = blockId;
                    this.currentTarget = thread.target?.sprite?.clones?.[0]?.id ?? thread.target?.id ?? "";
                    this.startTime = now;
                },
                finish(now = performance.now()) {
                    if (this.currentBlock === null) return;
                    addProfileTime(
                        `interpreter:${this.currentBlock}`,
                        now - this.startTime,
                        this.currentTarget,
                        this.currentBlock,
                        undefined,
                        1
                    );
                    this.currentBlock = null;
                },
            };
            // `SamplingProfiler`: compiled threads can only be sampled, and only when the VM was
            // built with SharedArrayBuffer support (`timing/SamplingProfiler.js:10-37,60-62`).
            const sampling = {
                worker: null,
                url: null,
                running: false,
                reserved() {
                    return Sampler
                        ? new Map([
                              [Sampler.RUNTIME, "runtime"],
                              [Sampler.RENDERER, "renderer"],
                              [Sampler.WARP_TIMER, "warp timer"],
                          ])
                        : new Map();
                },
                isAvailable() {
                    return Boolean(Sampler && runtime.sampler?.isAvailable?.());
                },
                start() {
                    if (this.running || !this.isAvailable()) return;
                    this.running = true;
                    runtime.sampler.setEnabled(Sampler.LEVEL_COMMANDS);
                    if (!this.url) {
                        const SAMPLE_INTERVAL = 0.1;
                        const REPORT_INTERVAL = 100;
                        const source = `
const SAMPLE_INTERVAL = ${SAMPLE_INTERVAL};
const REPORT_INTERVAL = ${REPORT_INTERVAL};
onmessage = (e) => {
  const pc = e.data.pc;
  const sleep = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  let times = new Map();
  let last = performance.now();
  let lastReport = last;
  while (true) {
    Atomics.wait(sleep, 0, 0, SAMPLE_INTERVAL);
    const location = Atomics.load(pc, 0);
    const now = performance.now();
    times.set(location, (times.get(location) || 0) + now - last);
    last = now;
    if (now - lastReport >= REPORT_INTERVAL) {
      postMessage(times);
      times = new Map();
      lastReport = now;
    }
  }
};`;
                        this.url = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
                    }
                    this.worker = new Worker(this.url);
                    this.worker.onmessage = e => this.handleSamples(e.data);
                    this.worker.postMessage({ pc: runtime.sampler.pc });
                },
                stop() {
                    if (!this.running) return;
                    this.running = false;
                    this.worker?.terminate();
                    this.worker = null;
                    runtime.sampler?.setEnabled?.(0);
                },
                handleSamples(times) {
                    if (!this.running) return;
                    const reserved = this.reserved();
                    for (const [location, time] of times) {
                        if (location >= 0) {
                            const { spriteId, blockId } = runtime.sampler.locationToBlock(location);
                            addProfileTime(`profile:${location}`, time, spriteId, blockId);
                        } else if (reserved.has(location)) {
                            addProfileTime(`profile:${location}`, time, null, null, reserved.get(location));
                        }
                    }
                },
            };
            // `getProfiler` (`createTimingTab.js:307-310`): interpreted scripts use the sequencer
            // hook; compiled scripts use the sampler if it is available.
            const interpreterProfiler = () => interpreter;
            const samplingProfiler = () => (sampling.isAvailable() ? sampling : null);
            const getProfiler = () =>
                !runtime.compilerOptions?.enabled
                    ? interpreterProfiler()
                    : samplingProfiler();
            const stopActiveProfiler = () => {
                if (profiler.active === "interpreter") interpreter.stop();
                else if (profiler.active === "sampling") sampling.stop();
                profiler.active = null;
            };
            const startActiveProfiler = () => {
                const chosen = getProfiler();
                if (chosen === interpreter) {
                    interpreter.start();
                    profiler.active = "interpreter";
                } else if (chosen === sampling) {
                    sampling.start();
                    profiler.active = "sampling";
                } else {
                    profiler.active = null;
                }
            };
            // `createTimingTab.js:330-345`: pause interpreter profiling while single-stepping, and
            // restore it when the step completes.
            const syncProfilerWithStepping = (paused) => {
                const stepping = Boolean(
                    paused &&
                    runtime.threads?.some(t => t.status === 0 || t.status === 2 || t.status === 3)
                );
                if (stepping && profiler.active === "interpreter") {
                    profiler.restoreOnResume = true;
                    stopActiveProfiler();
                } else if (!stepping && profiler.restoreOnResume) {
                    profiler.restoreOnResume = false;
                    startActiveProfiler();
                }
            };
            pause.onPauseChanged(syncProfilerWithStepping);
            runtime.on?.("COMPILER_OPTIONS_CHANGED", () => {
                // `createTimingTab.js:349-356`: switch profilers when the compiler toggles.
                if (profiler.active) {
                    stopActiveProfiler();
                    startActiveProfiler();
                }
            });
            runtime.on?.("PROJECT_LOADED", () => {
                stopActiveProfiler();
                profiler.restoreOnResume = false;
            });
            addon.self?.addEventListener?.("disabled", () => {
                stopActiveProfiler();
            });
            // Host entry points from the Rust Timing toolbar.
            profilerAPI.setTimingProfiling = enabled => {
                if (enabled) startActiveProfiler();
                else stopActiveProfiler();
            };
            profilerAPI.profilingAvailable = () => Boolean(getProfiler());
        },
        enableFolders(addon) {
            foldersAddon = addon;
            const isEnabled = () => Boolean(foldersAddon && !foldersAddon.self.disabled);
            const fixSprites = () => {
                const stage = runtime.targets.filter(t => t.isStage);
                const sprites = runtime.targets.filter(t => !t.isStage);
                const fixed = fixOrderOfItemsInFolders(sprites, t => t.getName());
                runtime.targets = [...stage, ...fixed];
            };
            const fixCostumes = target => {
                const current = target.sprite.costumes[target.currentCostume];
                target.sprite.costumes = fixOrderOfItemsInFolders(target.sprite.costumes, c => c.name);
                if (current) {
                    const nextIdx = target.sprite.costumes.indexOf(current);
                    if (nextIdx !== -1) target.currentCostume = nextIdx;
                }
            };
            const fixSounds = target => {
                target.sprite.sounds = fixOrderOfItemsInFolders(target.sprite.sounds, s => s.name);
            };

            const origInstallTargets = vm.installTargets.bind(vm);
            vm.installTargets = function (targets, wholeProject, ...rest) {
                if (isEnabled() && !wholeProject && currentSpriteFolder && Array.isArray(targets)) {
                    for (const t of targets) {
                        if (t && !t.isStage && t.sprite && getFolderFromName(t.sprite.name) === null) {
                            t.sprite.name = setFolderOfName(t.sprite.name, currentSpriteFolder, true);
                        }
                    }
                }
                const res = origInstallTargets(targets, wholeProject, ...rest);
                return Promise.resolve(res).then(val => {
                    if (isEnabled() && !wholeProject) {
                        fixSprites();
                        vm.emitTargetsUpdate();
                    }
                    return val;
                });
            };

            const origDuplicateSprite = vm.duplicateSprite.bind(vm);
            vm.duplicateSprite = function (...args) {
                return Promise.resolve(origDuplicateSprite(...args)).then(val => {
                    if (isEnabled()) {
                        fixSprites();
                        vm.emitTargetsUpdate();
                    }
                    return val;
                });
            };

            const sampleTarget = runtime.targets[0];
            const TargetProto = sampleTarget ? Object.getPrototypeOf(sampleTarget) : null;
            if (TargetProto && !TargetProto._rwFoldersPatched) {
                TargetProto._rwFoldersPatched = true;
                const origAddCostume = TargetProto.addCostume;
                if (typeof origAddCostume === "function") {
                    TargetProto.addCostume = function (costumeObject, optIndex) {
                        if (isEnabled() && currentAssetFolder && costumeObject
                            && getFolderFromName(costumeObject.name) === null) {
                            costumeObject.name = setFolderOfName(costumeObject.name, currentAssetFolder, false);
                        }
                        const res = origAddCostume.call(this, costumeObject, optIndex);
                        if (isEnabled()) fixCostumes(this);
                        return res;
                    };
                }
                const origAddSound = TargetProto.addSound;
                if (typeof origAddSound === "function") {
                    TargetProto.addSound = function (soundObject, optIndex) {
                        if (isEnabled() && currentAssetFolder && soundObject
                            && getFolderFromName(soundObject.name) === null) {
                            soundObject.name = setFolderOfName(soundObject.name, currentAssetFolder, false);
                        }
                        const res = origAddSound.call(this, soundObject, optIndex);
                        if (isEnabled()) fixSounds(this);
                        return res;
                    };
                }
            }
        },
    };
}
