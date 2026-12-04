// SPDX-License-Identifier: GPL-3.0-only
//
// TurboWarp stores runtime settings in a Stage comment whose last line ends with
// ` // _twconfig_`. Reading and writing that comment is scratch-vm's own job
// (`runtime.js:2872-2975`), so this module only holds the editor-side pieces:
//
//   * `reference/scratch-gui/src/lib/tw-state-manager-hoc.jsx:285-362` applies the
//     URL settings (`fps`, `60fps`, `interpolate`, `hqpen`, `turbo`, `clones`,
//     `offscreen`, `limitless`, `size`) once, when the state manager mounts — which
//     is *before* the first project load (`vm-manager-hoc.jsx:71-79` loads on
//     `componentDidUpdate`). A project's `_twconfig_` is applied later by
//     `installTargets` (`virtual-machine.js:853-862`) and therefore wins for the
//     keys it stores; keys it does not store keep the URL value. `componentDidUpdate`
//     then mirrors the result back into `location.search` (`:401-481`).
//
//   * `virtual-machine.js:352-357` `storeProjectOptions` rewrites or creates the
//     Stage comment, emits `PROJECT_CHANGED`, and re-emits the workspace so the
//     comment appears on the Stage's workspace.
//
// Reference:
//   reference/scratch-gui/src/lib/tw-state-manager-hoc.jsx:285-377   (URL params at mount)
//   reference/scratch-gui/src/lib/tw-state-manager-hoc.jsx:410-481   (params mirrored back)
//   reference/scratch-gui/src/lib/vm-manager-hoc.jsx:71-79           (load happens later)
//   reference/scratch-gui/src/reducers/custom-stage-size.js:8-31     (?size parsing)
//   reference/scratch-vm/src/engine/runtime.js:2872-2939             (parseProjectOptions)
//   reference/scratch-vm/src/engine/runtime.js:2956-2975             (storeProjectOptions)
//   reference/scratch-gui/src/containers/tw-settings-modal.jsx:84-87 (the store button)

/**
 * The exact marker scratch-vm appends to the stored-settings comment
 * (`reference/scratch-vm/src/engine/runtime.js:59`).
 */
export const CONFIG_MAGIC = ' // _twconfig_';

/**
 * Default FPS in both `reducers/tw.js:22` and `Runtime.setFramerate`.
 */
export const DEFAULT_FRAMERATE = 30;

/** `reducers/custom-stage-size.js:33-36`. */
export const DEFAULT_STAGE_SIZE = {width: 480, height: 360};

/**
 * `reducers/custom-stage-size.js:9-30`: the regex runs on the raw value, and a
 * match is clamped to 0..4096. Returns `'invalid'` for a non-matching value,
 * `null` when `?size` is absent.
 */
export function parseStageSizeParam(value) {
    if (value === null || value === undefined) return null;
    const match = /^(\d+)[^\d]+(\d+)$/.exec(String(value));
    if (!match) return 'invalid';
    return {
        width: Math.max(0, Math.min(4096, +match[1])),
        height: Math.max(0, Math.min(4096, +match[2])),
    };
}

/**
 * `tw-state-manager-hoc.jsx:288-362` reads these from `location.search` once, at
 * mount. Returns `null` when the document names no setting at all, so the common
 * case costs one `URLSearchParams` scan.
 *
 * Value parsing is upstream's, including its quirks: unary `+` (so `?fps=` is 0
 * and `?fps=abc` is NaN), and an out-of-range value is an invalid parameter
 * rather than a clamp. `size` keeps its own parser.
 */
export function readUrlSettings(params) {
    if (!params || typeof params.has !== 'function') return null;
    const settings = {
        framerate: null,
        framerateInvalid: false,
        interpolation: false,
        highQualityPen: false,
        turbo: false,
        maxClones: null,
        clonesInvalid: false,
        fencing: false,
        miscLimits: false,
        stageSize: null,
        stageSizeInvalid: false,
    };
    let found = false;

    if (params.has('fps')) {
        found = true;
        const fps = +params.get('fps');
        if (Number.isNaN(fps) || fps < 0) settings.framerateInvalid = true;
        else settings.framerate = fps;
    } else if (params.has('60fps')) {
        // `if (urlParams.has('fps')) { … } else if (urlParams.has('60fps'))` — a
        // valid `?fps` wins, but an invalid one still hides `?60fps`.
        found = true;
        settings.framerate = 60;
    }

    if (params.has('interpolate')) {
        found = true;
        settings.interpolation = true;
    }
    if (params.has('hqpen')) {
        found = true;
        settings.highQualityPen = true;
    }
    if (params.has('turbo')) {
        found = true;
        settings.turbo = true;
    }
    if (params.has('clones')) {
        found = true;
        // `Number('Infinity')` is `Infinity`, `Number('infinity')` is `NaN`.
        const clones = +params.get('clones');
        if (Number.isNaN(clones) || clones < 0) settings.clonesInvalid = true;
        else settings.maxClones = clones;
    }
    if (params.has('offscreen')) {
        found = true;
        settings.fencing = true;
    }
    if (params.has('limitless')) {
        found = true;
        settings.miscLimits = true;
    }
    if (params.has('size')) {
        found = true;
        const size = parseStageSizeParam(params.get('size'));
        if (size === 'invalid') settings.stageSizeInvalid = true;
        else settings.stageSize = size;
    }

    return found ? settings : null;
}

/**
 * `parseProjectOptions` (`runtime.js:2883-2926`) is deliberately lossy: it only
 * writes the keys a project names, so a project that stores nothing keeps every
 * setting in force before it — which is exactly what the pinned `scratch-vm`
 * does (verified: loading a project without a `_twconfig_` keeps all settings),
 * and what TurboWarp relies on, since one document loads one project at a time.
 *
 * This editor swaps projects without a reload, so a load that *fails* after
 * `deserializeProject` has already run `parseProjectOptions` must put the runtime
 * back the way the user left it; `web/host.js` `restoreProjectSettings` uses this
 * snapshot for that recovery path only.
 */
export function snapshotRuntimeSettings(vm, renderer = vm?.renderer) {
    const runtime = vm?.runtime;
    if (!runtime) return null;
    return {
        framerate: runtime.frameLoop?.framerate ?? DEFAULT_FRAMERATE,
        interpolation: Boolean(runtime.interpolationEnabled),
        turbo: Boolean(runtime.turboMode),
        highQualityPen: Boolean(renderer?.useHighQualityRender),
        runtimeOptions: {...(runtime.runtimeOptions ?? {})},
        stageWidth: runtime.stageWidth || DEFAULT_STAGE_SIZE.width,
        stageHeight: runtime.stageHeight || DEFAULT_STAGE_SIZE.height,
    };
}

/**
 * Re-apply a snapshot through the VM's public setters, so every listener
 * (`FRAMERATE_CHANGED`, `STAGE_SIZE_CHANGED`, …) fires exactly like a user change.
 * Only differing values are written, which keeps the emitted events meaningful.
 */
export function restoreRuntimeSettings(vm, snapshot, renderer = vm?.renderer) {
    if (!snapshot) return;
    const runtime = vm?.runtime;
    if (!runtime) return;

    const currentFramerate = runtime.frameLoop?.framerate ?? DEFAULT_FRAMERATE;
    if (currentFramerate !== snapshot.framerate) vm.setFramerate(snapshot.framerate);
    if (Boolean(runtime.interpolationEnabled) !== snapshot.interpolation) {
        vm.setInterpolation(snapshot.interpolation);
    }
    if (Boolean(runtime.turboMode) !== snapshot.turbo) vm.setTurboMode(snapshot.turbo);

    const runtimeOptions = runtime.runtimeOptions ?? {};
    const stored = snapshot.runtimeOptions ?? {};
    const optionsDiffer = Object.keys(stored).some(key => runtimeOptions[key] !== stored[key]);
    if (optionsDiffer) vm.setRuntimeOptions(stored);

    if (renderer && Boolean(renderer.useHighQualityRender) !== snapshot.highQualityPen) {
        renderer.setUseHighQualityRender(snapshot.highQualityPen);
    }

    const width = runtime.stageWidth || DEFAULT_STAGE_SIZE.width;
    const height = runtime.stageHeight || DEFAULT_STAGE_SIZE.height;
    if (width !== snapshot.stageWidth || height !== snapshot.stageHeight) {
        vm.setStageSize(snapshot.stageWidth, snapshot.stageHeight);
    }
}

/**
 * Apply the URL settings of this document (`readUrlSettings`) to the VM.
 *
 * Used once, at startup, exactly like `tw-state-manager-hoc.jsx:285-362`'s
 * `componentDidMount`. The first project load runs afterwards and applies its
 * `_twconfig_` on top, so a project that stores `"framerate":45` still wins over
 * `?fps=60` — the same precedence as TurboWarp (project comment applied last).
 *
 * Returns the alert ids the caller must surface (`twInvalidFpsParameter`,
 * `twInvalidClonesParameter`, `twInvalidStageSize`), in upstream's order.
 */
export function applyUrlSettings(vm, settings, renderer = vm?.renderer) {
    const alerts = [];
    if (!settings || !vm?.runtime) return alerts;

    if (settings.stageSizeInvalid) alerts.push('twInvalidStageSize');
    else if (settings.stageSize) vm.setStageSize(settings.stageSize.width, settings.stageSize.height);

    if (settings.framerate !== null) vm.setFramerate(settings.framerate);
    else if (settings.framerateInvalid) alerts.push('twInvalidFpsParameter');

    if (settings.interpolation) vm.setInterpolation(true);
    if (settings.highQualityPen && renderer) renderer.setUseHighQualityRender(true);
    if (settings.turbo) vm.setTurboMode(true);

    if (settings.maxClones !== null) vm.setRuntimeOptions({maxClones: settings.maxClones});
    else if (settings.clonesInvalid) alerts.push('twInvalidClonesParameter');

    if (settings.fencing) vm.setRuntimeOptions({fencing: false});
    if (settings.miscLimits) vm.setRuntimeOptions({miscLimits: false});

    return alerts;
}

/**
 * True when a Stage comment stores project options (`runtime.js:2872-2881`:
 * any Stage comment whose text contains the marker, in `Object.values` order —
 * *not* "stage-only", and not "starts with"). A sprite comment never counts,
 * because only `getTargetForStage().comments` is searched.
 */
export function hasStoredProjectOptions(vm) {
    const stage = vm?.runtime?.getTargetForStage?.();
    if (!stage?.comments) return false;
    return Object.values(stage.comments).some(comment =>
        typeof comment?.text === 'string' && comment.text.includes(CONFIG_MAGIC));
}

/**
 * The stored-settings line of the Stage comment, with the marker removed, or
 * `null` when the project stores nothing.
 *
 * Mirrors `parseProjectOptions` (`runtime.js:2883-2902`) exactly: only a *line*
 * ending with the marker counts (a comment with the marker inline but no such
 * line is ignored with a warning), and the rest of that line must parse as an
 * object. `@turbowarp/json` syntax (`Infinity`, `NaN`) is what the VM accepts, so
 * this is a diagnostics helper for tests, not a second parser.
 */
export function findStoredProjectOptions(vm) {
    const stage = vm?.runtime?.getTargetForStage?.();
    if (!stage?.comments) return null;
    const comment = Object.values(stage.comments).find(candidate =>
        typeof candidate?.text === 'string' && candidate.text.includes(CONFIG_MAGIC));
    if (!comment) return null;
    const line = comment.text.split('\n').find(candidate => candidate.endsWith(CONFIG_MAGIC));
    return line ? line.slice(0, line.length - CONFIG_MAGIC.length) : null;
}
