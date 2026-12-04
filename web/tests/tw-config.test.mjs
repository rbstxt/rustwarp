// SPDX-License-Identifier: GPL-3.0-only
//
// Stage-comment project settings (`_twconfig_`) parity tests.
//
// These run against the *pinned TurboWarp `scratch-vm`* in `web/node_modules`, so
// the comment text, the JSON serializer and `parseProjectOptions` are upstream's
// own code; the tests only pin the editor behaviour around them.
//
// Sources:
//   reference/scratch-vm/src/engine/runtime.js:59             COMMENT_CONFIG_MAGIC
//   reference/scratch-vm/src/engine/runtime.js:2872-2881       findProjectOptionsComment
//   reference/scratch-vm/src/engine/runtime.js:2883-2926       parseProjectOptions
//   reference/scratch-vm/src/engine/runtime.js:2956-2975       generateDifferingProjectOptions / storeProjectOptions
//   reference/scratch-vm/src/virtual-machine.js:352-357        storeProjectOptions + workspaceUpdate
//   reference/scratch-vm/src/virtual-machine.js:853-862        installTargets calls parseProjectOptions
//   reference/scratch-gui/src/lib/tw-state-manager-hoc.jsx:285-362  URL params at mount
//   reference/scratch-gui/src/containers/tw-settings-modal.jsx:84-87  the store button
//
// Run with: npm ci --prefix web && node --test web/tests/tw-config.test.mjs

import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {test} from 'node:test';

import {
    CONFIG_MAGIC,
    applyUrlSettings,
    findStoredProjectOptions,
    hasStoredProjectOptions,
    parseStageSizeParam,
    readUrlSettings,
    restoreRuntimeSettings,
    snapshotRuntimeSettings,
} from '../tw-config.js';
import {
    configComment,
    configCommentText,
    spriteProject,
    stageProject,
} from './fixtures/tw-config/projects.mjs';

const require = createRequire(import.meta.url);
const VirtualMachine = require('scratch-vm');

/**
 * A VM with a headless renderer, like `web/host.js` but without a canvas. Only the
 * members `parseProjectOptions` and `storeProjectOptions` touch are implemented:
 * `useHighQualityRender`, `setUseHighQualityRender` and its change event.
 */
function makeVM() {
    const vm = new VirtualMachine();
    const listeners = new Map();
    let nextDrawable = 1;
    const base = {
        useHighQualityRender: false,
        canvas: {width: 480, height: 360, clientWidth: 480, clientHeight: 360},
        on(name, fn) {
            if (!listeners.has(name)) listeners.set(name, []);
            listeners.get(name).push(fn);
        },
        off() {},
        setUseHighQualityRender(enabled) {
            this.useHighQualityRender = Boolean(enabled);
            for (const fn of listeners.get('UseHighQualityRenderChanged') || []) fn(this.useHighQualityRender);
        },
        // `Runtime.attachRenderer` (`runtime.js:1953-1959`) only needs these three.
        setLayerGroupOrdering() {},
        setStageSize() {},
        draw() {},
        // `RenderedTarget` creation allocates drawables and skins. The tests never
        // draw, so any unique id is fine and every other renderer call is a no-op.
        createDrawable: () => nextDrawable++,
        createBitmapSkin: () => nextDrawable++,
        createSVGSkin: () => nextDrawable++,
        createPenSkin: () => nextDrawable++,
        createTextSkin: () => nextDrawable++,
        getNativeSize: () => [480, 360],
        getSkinSize: () => [0, 0],
        getCurrentSkinSize: () => [0, 0],
        getSkinRotationCenter: () => [0, 0],
        getBounds: () => ({left: 0, right: 0, top: 0, bottom: 0}),
        getFencedPositionOfDrawable: position => position,
        getDrawableOrder: () => 0,
        pick: () => -1,
        isTouchingDrawables: () => false,
        isTouchingColor: () => false,
        drawableTouching: () => false,
        extractDrawableScreenSpace: () => null,
    };
    // Any renderer member the VM reaches for that is not listed above is inert.
    const renderer = new Proxy(base, {
        get(target, prop) {
            if (prop in target) return target[prop];
            if (typeof prop === 'string' && prop.startsWith('_')) return undefined;
            return () => 0;
        },
        set(target, prop, value) {
            target[prop] = value;
            return true;
        },
    });
    vm.attachRenderer(renderer);
    return {vm, renderer};
}

const load = (vm, project) => vm.loadProject(JSON.stringify(project));

/** Everything `_twconfig_` can affect, read back from the VM. */
function settings(vm, renderer) {
    const runtime = vm.runtime;
    return {
        framerate: runtime.frameLoop.framerate,
        interpolation: runtime.interpolationEnabled,
        turbo: runtime.turboMode,
        highQualityPen: renderer.useHighQualityRender,
        runtimeOptions: {...runtime.runtimeOptions},
        stage: [runtime.stageWidth, runtime.stageHeight],
    };
}

const stageComments = vm => Object.values(vm.runtime.getTargetForStage().comments);

/**
 * Serialize a `_twconfig_` payload the way `@turbowarp/json` does: `Infinity`
 * stays a bare token, which `JSON.stringify` would turn into `null` (`1e999`
 * included). Nested objects are serialized recursively for the same reason.
 */
const configPayload = value => {
    if (typeof value === 'number' && !Number.isFinite(value)) {
        return value > 0 ? 'Infinity' : value < 0 ? '-Infinity' : 'NaN';
    }
    if (Array.isArray(value)) return `[${value.map(configPayload).join(',')}]`;
    if (value && typeof value === 'object') {
        const entries = Object.entries(value)
            .filter(([, item]) => item !== undefined)
            .map(([key, item]) => `${JSON.stringify(key)}:${configPayload(item)}`);
        return `{${entries.join(',')}}`;
    }
    return JSON.stringify(value);
};

// ---------------------------------------------------------------------------
// URL parameters (`tw-state-manager-hoc.jsx:285-362` + `custom-stage-size.js:8-31`)
// ---------------------------------------------------------------------------

test('readUrlSettings returns null when the URL names no setting', () => {
    assert.equal(readUrlSettings(new URLSearchParams('')), null);
    assert.equal(readUrlSettings(new URLSearchParams('project_title=hi&token=x')), null);
    assert.equal(readUrlSettings(null), null);
});

test('readUrlSettings parses every stored setting the URL can carry', () => {
    const settings = readUrlSettings(new URLSearchParams(
        'fps=45&interpolate&hqpen&turbo&clones=500&offscreen&limitless&size=640x360'));
    assert.deepEqual(settings, {
        framerate: 45,
        framerateInvalid: false,
        interpolation: true,
        highQualityPen: true,
        turbo: true,
        maxClones: 500,
        clonesInvalid: false,
        fencing: true,
        miscLimits: true,
        stageSize: {width: 640, height: 360},
        stageSizeInvalid: false,
    });
});

test('readUrlSettings keeps upstream quirks for fps and clones', () => {
    // `+urlParams.get('fps')`: an empty value is 0 (matching the device refresh
    // rate), a non-number alerts, and a negative value alerts.
    assert.equal(readUrlSettings(new URLSearchParams('fps=')).framerate, 0);
    assert.equal(readUrlSettings(new URLSearchParams('fps=abc')).framerateInvalid, true);
    assert.equal(readUrlSettings(new URLSearchParams('fps=abc')).framerate, null);
    assert.equal(readUrlSettings(new URLSearchParams('fps=-1')).framerateInvalid, true);
    // `?60fps` is the legacy spelling and only applies when `?fps` is absent.
    assert.equal(readUrlSettings(new URLSearchParams('60fps')).framerate, 60);
    assert.equal(readUrlSettings(new URLSearchParams('fps=45&60fps')).framerate, 45);
    // Only the exact spelling `Infinity` parses (`Number('infinity')` is NaN).
    assert.equal(readUrlSettings(new URLSearchParams('clones=Infinity')).maxClones, Infinity);
    assert.equal(readUrlSettings(new URLSearchParams('clones=infinity')).clonesInvalid, true);
});

test('parseStageSizeParam matches custom-stage-size.js getDimensions', () => {
    assert.equal(parseStageSizeParam(null), null);
    assert.deepEqual(parseStageSizeParam('640x360'), {width: 640, height: 360});
    // The regex runs on the raw value, so surrounding spaces make it invalid.
    assert.equal(parseStageSizeParam(' 640x360'), 'invalid');
    assert.equal(parseStageSizeParam('640x360 '), 'invalid');
    // A match is clamped to 0..4096, not rejected.
    assert.deepEqual(parseStageSizeParam('99999x1'), {width: 4096, height: 1});
});

test('applyUrlSettings writes through the VM setters and reports invalid values', () => {
    const {vm, renderer} = makeVM();
    const alerts = applyUrlSettings(vm, readUrlSettings(new URLSearchParams(
        'size=640x360&fps=45&interpolate&hqpen&turbo&clones=Infinity&offscreen&limitless')),
    renderer);
    assert.deepEqual(alerts, []);
    assert.deepEqual(settings(vm, renderer), {
        framerate: 45,
        interpolation: true,
        turbo: true,
        highQualityPen: true,
        runtimeOptions: {maxClones: Infinity, miscLimits: false, fencing: false},
        stage: [640, 360],
    });

    const invalid = makeVM();
    assert.deepEqual(
        applyUrlSettings(invalid.vm, readUrlSettings(new URLSearchParams('fps=abc&clones=abc&size=nope')), invalid.renderer),
        // `getDimensions` alerts before `tw-state-manager-hoc`'s fps/clones checks run.
        ['twInvalidStageSize', 'twInvalidFpsParameter', 'twInvalidClonesParameter'],
    );
});

// ---------------------------------------------------------------------------
// Reading: `parseProjectOptions` (`runtime.js:2883-2926`)
// ---------------------------------------------------------------------------

test('a Stage _twconfig_ comment is applied when the project loads', async () => {
    const {vm, renderer} = makeVM();
    await load(vm, stageProject({
        comments: {
            'stored-settings': configComment(configPayload({
                framerate: 45,
                interpolation: true,
                turbo: true,
                hq: true,
                width: 640,
                height: 360,
                runtimeOptions: {maxClones: 1e999, miscLimits: false, fencing: false},
            })),
        },
    }));
    assert.deepEqual(settings(vm, renderer), {
        framerate: 45,
        interpolation: true,
        turbo: true,
        highQualityPen: true,
        runtimeOptions: {maxClones: Infinity, miscLimits: false, fencing: false},
        stage: [640, 360],
    });
    // The VM leaves the comment itself in place, so a later save round-trips it.
    assert.equal(stageComments(vm).length, 1);
    assert.equal(findStoredProjectOptions(vm), configPayload({
        framerate: 45,
        interpolation: true,
        turbo: true,
        hq: true,
        width: 640,
        height: 360,
        runtimeOptions: {maxClones: 1e999, miscLimits: false, fencing: false},
    }));
});

test('only a Stage comment counts, and only a line ending with the marker', async () => {
    // A sprite comment is never searched (`getTargetForStage().comments` only).
    const spriteOnly = makeVM();
    await load(spriteOnly.vm, stageProject({
        sprites: [{
            isStage: false,
            name: 'Sprite1',
            variables: {},
            lists: {},
            broadcasts: {},
            blocks: {},
            comments: {'sprite-settings': configComment(JSON.stringify({framerate: 45}))},
            currentCostume: 0,
            costumes: [],
            sounds: [],
            volume: 100,
            layerOrder: 1,
            visible: true,
            x: 0,
            y: 0,
            size: 100,
            direction: 90,
            draggable: false,
            rotationStyle: 'all around',
        }],
    }));
    assert.equal(spriteOnly.vm.runtime.frameLoop.framerate, 30);
    assert.equal(hasStoredProjectOptions(spriteOnly.vm), false);

    // The marker must end a line: `split('\n').find(i => i.endsWith(MAGIC))`.
    const inline = makeVM();
    await load(inline.vm, stageProject({
        comments: {'stored-settings': configComment('{}', {text: `prefix ${CONFIG_MAGIC} suffix`})},
    }));
    assert.equal(inline.vm.runtime.frameLoop.framerate, 30);
    assert.equal(findStoredProjectOptions(inline.vm), null);
});

test('a malformed _twconfig_ payload is ignored instead of failing the load', async () => {
    for (const json of ['{not json', 'null', '[]', '42']) {
        const {vm, renderer} = makeVM();
        await load(vm, stageProject({comments: {'stored-settings': configComment(json)}}));
        assert.deepEqual(settings(vm, renderer), {
            framerate: 30,
            interpolation: false,
            turbo: false,
            highQualityPen: false,
            runtimeOptions: {maxClones: 300, miscLimits: true, fencing: true},
            stage: [480, 360],
        }, `payload ${json}`);
    }
});

test('the first Stage comment containing the marker wins', async () => {
    const {vm} = makeVM();
    await load(vm, stageProject({
        comments: {
            note: {id: 'note', blockId: null, text: 'plain note', x: 0, y: 0, width: 100, height: 100, minimized: false},
            first: configComment(JSON.stringify({framerate: 45}), {id: 'first'}),
            second: configComment(JSON.stringify({framerate: 12}), {id: 'second'}),
        },
    }));
    assert.equal(vm.runtime.frameLoop.framerate, 45);
});

// ---------------------------------------------------------------------------
// Writing: `storeProjectOptions` (`runtime.js:2956-2975`)
// ---------------------------------------------------------------------------

test('storeProjectOptions writes the exact comment text and geometry', async () => {
    const {vm} = makeVM();
    await load(vm, stageProject());
    vm.storeProjectOptions();

    const comments = stageComments(vm);
    assert.equal(comments.length, 1);
    assert.equal(comments[0].text, configCommentText('{}'));
    assert.equal(comments[0].text, [
        'Configuration for https://turbowarp.org/',
        "You can move, resize, and minimize this comment, but don't edit it by hand. This comment can be deleted to remove the stored settings.",
        `{}${CONFIG_MAGIC}`,
    ].join('\n'));
    // `createComment(uid(), null, text, 50, 50, 350, 170, false)`.
    assert.deepEqual(
        [comments[0].blockId, comments[0].x, comments[0].y, comments[0].width, comments[0].height, comments[0].minimized],
        [null, 50, 50, 350, 170, false],
    );
});

test('storeProjectOptions writes only the settings that differ from the defaults', async () => {
    const {vm, renderer} = makeVM();
    await load(vm, stageProject());
    vm.setFramerate(60);
    vm.setInterpolation(true);
    vm.setTurboMode(true);
    renderer.setUseHighQualityRender(true);
    vm.setRuntimeOptions({maxClones: Infinity});
    vm.setStageSize(640, 360);
    // Compiler options are never stored, which is what the modal's help text promises.
    vm.setCompilerOptions({enabled: false, warpTimer: true});
    vm.storeProjectOptions();

    const line = findStoredProjectOptions(vm);
    assert.equal(line, configPayload({
        framerate: 60,
        runtimeOptions: {maxClones: Infinity},
        interpolation: true,
        turbo: true,
        hq: true,
        width: 640,
    }));
    // `Infinity` survives `@turbowarp/json`, which `JSON.stringify` cannot do.
    assert.ok(line.includes('"maxClones":Infinity'), line);
    assert.ok(!line.includes('compilerOptions'), line);
});

test('storeProjectOptions rewrites the existing comment and keeps its geometry', async () => {
    const {vm} = makeVM();
    await load(vm, stageProject());
    vm.storeProjectOptions();
    const [original] = stageComments(vm);
    // The user moved and resized the comment; storing settings must not touch it.
    original.x = 400;
    original.y = 260;
    original.width = 500;
    original.minimized = true;

    vm.setFramerate(45);
    vm.storeProjectOptions();

    const comments = stageComments(vm);
    assert.equal(comments.length, 1, 'the existing comment is reused, not duplicated');
    assert.equal(comments[0].id, original.id);
    assert.deepEqual([comments[0].x, comments[0].y, comments[0].width, comments[0].minimized], [400, 260, 500, true]);
    assert.equal(findStoredProjectOptions(vm), JSON.stringify({framerate: 45}));
});

test('storeProjectOptions emits project changed, and a workspace update only for the Stage', async () => {
    // `sprite.sb3`: the editing target is a sprite, so `virtual-machine.js:352-357`
    // must not emit a workspace update …
    const sprite = makeVM();
    await load(sprite.vm, spriteProject());
    let workspaceUpdates = 0;
    let projectChanged = 0;
    sprite.vm.on('workspaceUpdate', () => { workspaceUpdates++; });
    sprite.vm.on('PROJECT_CHANGED', () => { projectChanged++; });
    sprite.vm.storeProjectOptions();
    assert.equal(workspaceUpdates, 0);
    assert.ok(projectChanged >= 1);

    // … and only once the Stage itself is being edited.
    sprite.vm.setEditingTarget(sprite.vm.runtime.getTargetForStage().id);
    sprite.vm.storeProjectOptions();
    assert.ok(workspaceUpdates >= 1);
});

// ---------------------------------------------------------------------------
// Loading another project: URL params win, unstored settings do not leak
//   (`parseProjectOptions` only writes the keys a project names)
// ---------------------------------------------------------------------------

test('a failed load restores the settings the user had before it', async () => {
    const {vm, renderer} = makeVM();
    vm.setFramerate(45);
    renderer.setUseHighQualityRender(true);
    vm.setStageSize(640, 360);
    const before = snapshotRuntimeSettings(vm, renderer);

    // `deserializeProject` runs `parseProjectOptions` before `installTargets`, so a load
    // that fails afterwards can leave settings half-applied. `web/host.js`
    // `restoreProjectSettings` puts this snapshot back on exactly that path.
    vm.setFramerate(20);
    vm.setStageSize(480, 360);
    renderer.setUseHighQualityRender(false);
    restoreRuntimeSettings(vm, before, renderer);

    assert.deepEqual(settings(vm, renderer), {
        framerate: 45,
        interpolation: false,
        turbo: false,
        highQualityPen: true,
        runtimeOptions: {maxClones: 300, miscLimits: true, fencing: true},
        stage: [640, 360],
    });
});

test('a project without _twconfig_ keeps whatever settings were already in force', async () => {
    const {vm, renderer} = makeVM();
    vm.setFramerate(45);
    await load(vm, stageProject());
    // The pinned scratch-vm's own behaviour: `parseProjectOptions` returns early when the
    // project stores nothing, so upstream (one project per document) keeps the value.
    assert.equal(settings(vm, renderer).framerate, 45);
});

test('a project _twconfig_ is applied after the URL settings, so it wins for its keys', async () => {
    const {vm, renderer} = makeVM();
    // `tw-state-manager-hoc.jsx:285-362` runs at mount, before `loadProject`; upstream then
    // applies `_twconfig_` in `installTargets` (`virtual-machine.js:853-862`).
    applyUrlSettings(vm, readUrlSettings(new URLSearchParams('fps=60&interpolate&size=800x600')), renderer);
    assert.deepEqual(settings(vm, renderer), {
        framerate: 60,
        interpolation: true,
        turbo: false,
        highQualityPen: false,
        runtimeOptions: {maxClones: 300, miscLimits: true, fencing: true},
        stage: [800, 600],
    });

    // The project stores framerate and stage size, but not interpolation: the comment
    // overwrites the two keys it names and leaves `interpolate` from the URL in place.
    await load(vm, stageProject({
        comments: {
            'stored-settings': configComment(JSON.stringify({
                framerate: 45, width: 640, height: 360,
            })),
        },
    }));
    assert.deepEqual(settings(vm, renderer), {
        framerate: 45,
        interpolation: true,
        turbo: false,
        highQualityPen: false,
        runtimeOptions: {maxClones: 300, miscLimits: true, fencing: true},
        stage: [640, 360],
    });
});

test('a project without _twconfig_ keeps the URL settings', async () => {
    const {vm, renderer} = makeVM();
    const urlSettings = readUrlSettings(new URLSearchParams('fps=60&hqpen&clones=Infinity&offscreen'));
    applyUrlSettings(vm, urlSettings, renderer);
    await load(vm, stageProject());
    assert.deepEqual(settings(vm, renderer), {
        framerate: 60,
        interpolation: false,
        turbo: false,
        highQualityPen: true,
        runtimeOptions: {maxClones: Infinity, miscLimits: true, fencing: false},
        stage: [480, 360],
    });
});

test('a sprite project stores settings on the Stage, never on the sprite', async () => {
    const {vm} = makeVM();
    await load(vm, spriteProject());
    vm.setFramerate(60);
    vm.storeProjectOptions();
    assert.equal(Object.keys(vm.runtime.getTargetForStage().comments).length, 1);
    const sprite = vm.runtime.targets.find(target => !target.isStage);
    assert.equal(Object.keys(sprite.comments).length, 0);
});
