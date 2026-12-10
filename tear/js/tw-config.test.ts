// SPDX-License-Identifier: GPL-3.0-only
//
// Property tests for `web/tw-config.js`: the editor side of TurboWarp's `_twconfig_`
// Stage comment and of the runtime settings the URL mirrors.
//
// Sources:
//   reference/scratch-vm/src/engine/runtime.js:59              COMMENT_CONFIG_MAGIC
//   reference/scratch-vm/src/engine/runtime.js:2872-2881       findProjectOptionsComment
//   reference/scratch-vm/src/engine/runtime.js:2883-2926       parseProjectOptions
//   reference/scratch-vm/src/engine/runtime.js:2956-2975       storeProjectOptions (the writer)
//   reference/scratch-gui/src/lib/tw-state-manager-hoc.jsx:285-362  URL settings at mount
//   reference/scratch-gui/src/reducers/custom-stage-size.js:8-31    `?size`
//
// `web/tests/tw-config.test.mjs` pins the comment text against the real pinned scratch-vm;
// these properties pin the parts that must hold for *every* value: the `?size` parser, the
// `_twconfig_` reader on arbitrary comment text, and the snapshot/restore round trip that
// `web/host.js` uses to recover from a failed load.
import { expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";

import {
    CONFIG_MAGIC,
    DEFAULT_FRAMERATE,
    DEFAULT_STAGE_SIZE,
    findStoredProjectOptions,
    hasStoredProjectOptions,
    parseStageSizeParam,
    readUrlSettings,
    restoreRuntimeSettings,
    snapshotRuntimeSettings,
} from "../../web/tw-config.js";

/** The two header lines `storeProjectOptions` writes (`runtime.js:2962`). */
const CONFIG_HEADER = [
    "Configuration for https://turbowarp.org/",
    "You can move, resize, and minimize this comment, but don't edit it by hand. " +
        "This comment can be deleted to remove the stored settings.",
].join("\n");

/** A stage whose comments are `texts`, by index — the only member the readers touch. */
const stageWith = texts => ({
    comments: Object.fromEntries(texts.map((text, index) => [`comment-${index}`, {text}])),
});

/** A VM stand-in exposing `runtime.getTargetForStage`, plus optional extra comments. */
const vmWith = (comments, extra = {}) => ({
    ...extra,
    runtime: {getTargetForStage: () => comments},
});

/** Every key `readUrlSettings` inspects (`tw-state-manager-hoc.jsx:285-362` + `?size`). */
const SETTING_KEYS = [
    "fps", "60fps", "interpolate", "hqpen", "turbo", "clones", "offscreen", "limitless", "size",
];

// `reducers/custom-stage-size.js:9-30`: `?size=<digits><non-digits><digits>`, clamped to
// 0..4096. `runtimeSearchParams` writes exactly `${width}x${height}`, so every size the editor
// mirrors into the URL must parse back to the same pair.
propTest(
    "tw-config: a stage size the editor writes into ?size parses back unchanged",
    property(
        gen.int({min: 0, max: 4096}),
        gen.int({min: 0, max: 4096}),
        (width, height) => {
            expect(parseStageSizeParam(`${width}x${height}`)).toEqual({width, height});
        },
    ),
);

// The parser runs on raw user input, so it must be total and must never hand back an
// out-of-range size (values are clamped, like the reducer does).
propTest(
    "tw-config: parseStageSizeParam is total and clamps to 0..4096",
    property(
        gen.oneOf(
            gen.string({maxLength: 16}),
            gen.int({min: -100000, max: 100000}),
            gen.constant(null),
            gen.constant(undefined),
        ),
        value => {
            const parsed = parseStageSizeParam(value);
            if (parsed === null) {
                expect(value === null || value === undefined).toBe(true);
                return;
            }
            if (parsed === "invalid") return;
            for (const side of [parsed.width, parsed.height]) {
                expect(Number.isInteger(side)).toBe(true);
                expect(side >= 0 && side <= 4096).toBe(true);
            }
        },
    ),
);

const paramGen = gen.array(
    gen.tuple(
        gen.constantFrom(...SETTING_KEYS, "token", "username"),
        gen.constantFrom(
            "", "0", "30", "60", "abc", "-1", "1.5", "1e999", "Infinity", "infinity",
            "480x360", "100x200", "x", "600x", "1x", "999999999999999999999",
        ),
    ),
    {maxLength: 4},
).map(pairs => new URLSearchParams(pairs));

// `readUrlSettings` runs once on whatever `location.search` holds, so it must be total, must
// report `null` only when the document names no setting at all, and must never report a value
// it also flags as invalid.
propTest(
    "tw-config: readUrlSettings is total and self-consistent",
    property(paramGen, params => {
        const settings = readUrlSettings(params);
        const names = SETTING_KEYS.filter(key => params.has(key));
        expect(settings === null).toBe(names.length === 0);
        if (settings === null) return;

        // An invalid value is an alert, never a silent clamp (`tw-state-manager-hoc.jsx:290-296`).
        expect(settings.framerateInvalid && settings.framerate !== null).toBe(false);
        expect(settings.clonesInvalid && settings.maxClones !== null).toBe(false);
        expect(settings.stageSizeInvalid && settings.stageSize !== null).toBe(false);

        if (params.has("fps")) {
            const raw = +params.get("fps");
            if (Number.isNaN(raw) || raw < 0) {
                expect(settings.framerateInvalid).toBe(true);
                expect(settings.framerate).toBe(null);
            } else {
                expect(settings.framerateInvalid).toBe(false);
                expect(settings.framerate).toBe(raw);
            }
        } else if (params.has("60fps")) {
            // `if (has('fps')) … else if (has('60fps'))`: a valid `?fps` wins outright.
            expect(settings.framerateInvalid).toBe(false);
            expect(settings.framerate).toBe(60);
        } else {
            expect(settings.framerate).toBe(null);
            expect(settings.framerateInvalid).toBe(false);
        }

        if (params.has("clones")) {
            const raw = +params.get("clones");
            if (Number.isNaN(raw) || raw < 0) {
                expect(settings.clonesInvalid).toBe(true);
                expect(settings.maxClones).toBe(null);
            } else {
                expect(settings.clonesInvalid).toBe(false);
                expect(settings.maxClones).toBe(raw);
            }
        } else {
            expect(settings.maxClones).toBe(null);
        }

        if (params.has("size")) {
            const parsed = parseStageSizeParam(params.get("size"));
            expect(settings.stageSizeInvalid).toBe(parsed === "invalid");
            expect(settings.stageSize).toEqual(parsed === "invalid" ? null : parsed);
        } else {
            expect(settings.stageSize).toBe(null);
            expect(settings.stageSizeInvalid).toBe(false);
        }

        // A feature parameter is on iff the document carries it (empty means "on").
        for (const [key, field] of [
            ["interpolate", "interpolation"],
            ["hqpen", "highQualityPen"],
            ["turbo", "turbo"],
            ["offscreen", "fencing"],
            ["limitless", "miscLimits"],
        ]) {
            expect(settings[field]).toBe(params.has(key));
        }
    }),
);

// `storeProjectOptions` (`runtime.js:2956-2975`) writes `<header>\n<json><magic>`; the reader must
// hand back exactly that JSON line, so a round trip through a comment loses nothing.
propTest(
    "tw-config: a stored-settings comment reads back the JSON that was written",
    property(
        gen.record({
            framerate: gen.int({min: 0, max: 250}),
            turbo: gen.boolean(),
            interpolation: gen.boolean(),
            width: gen.int({min: 0, max: 4096}),
        }),
        options => {
            const json = JSON.stringify(options);
            const vm = vmWith(stageWith([`${CONFIG_HEADER}\n${json}${CONFIG_MAGIC}`]));
            expect(findStoredProjectOptions(vm)).toBe(json);
            expect(hasStoredProjectOptions(vm)).toBe(true);
        },
    ),
);

// The reader runs on comment text a project controls, so it must never throw — a hostile or
// merely odd comment must read as "stores nothing" (`runtime.js:2888-2900` warns and moves on).
propTest(
    "tw-config: reading stored settings never throws on arbitrary comment text",
    property(
        gen.array(
            gen.record({
                text: gen.oneOf(
                    gen.string({maxLength: 48}),
                    gen.constant(CONFIG_MAGIC),
                    gen.constant(`${CONFIG_MAGIC} // _twconfig_`),
                    gen.constant(undefined),
                ),
            }),
            {maxLength: 3},
        ),
        comments => {
            const texts = comments.map(comment => comment.text);
            const vm = vmWith(stageWith(texts));
            const stores = texts.some(text =>
                typeof text === "string" && text.includes(CONFIG_MAGIC));

            const found = findStoredProjectOptions(vm);
            // A comment that names no marker at all can never yield stored settings.
            expect(found !== null && !stores).toBe(false);
            // A line that ends with the marker keeps everything before it.
            if (found !== null) {
                expect(typeof found).toBe("string");
                expect(texts.some(text => typeof text === "string" &&
                    text.split("\n").includes(found + CONFIG_MAGIC))).toBe(true);
            }
            expect(hasStoredProjectOptions(vm)).toBe(stores);
        },
    ),
);

// A stage without comments, a sprite-only project and a missing runtime are all "no settings"
// (`runtime.js:2874-2881` searches `getTargetForStage().comments` only). A snapshot, which only
// needs the runtime, is only `null` when there is no runtime at all.
propTest(
    "tw-config: a VM without a Stage stores no settings",
    property(
        gen.oneOf(
            gen.constant(undefined),
            gen.constant({}),
            gen.constant({runtime: {}}),
            gen.constant({runtime: {getTargetForStage: () => ({})}}),
            gen.constant({runtime: {getTargetForStage: () => null}}),
            gen.constant({runtime: {getTargetForStage: () => ({comments: {}})}}),
        ),
        vm => {
            expect(findStoredProjectOptions(vm)).toBe(null);
            expect(hasStoredProjectOptions(vm)).toBe(false);
        },
    ),
);

propTest(
    "tw-config: a snapshot needs a runtime, not a Stage",
    property(
        gen.oneOf(
            gen.constant(undefined),
            gen.constant({}),
            gen.constant(null),
            gen.constant({runtime: null}),
        ),
        vm => {
            expect(snapshotRuntimeSettings(vm)).toBe(null);
        },
    ),
);

// The comment readers must never throw on a VM-shaped object missing every member they reach for.
propTest(
    "tw-config: the comment readers tolerate incomplete VMs",
    property(
        gen.constantFrom(
            undefined,
            {},
            {runtime: {}},
            {runtime: {getTargetForStage: null}},
            {runtime: {getTargetForStage: () => ({comments: null})}},
            {runtime: {getTargetForStage: () => ({comments: {a: null, b: {}, c: {text: null}})}}},
        ),
        vm => {
            expect(findStoredProjectOptions(vm)).toBe(null);
            expect(hasStoredProjectOptions(vm)).toBe(false);
        },
    ),
);

/**
 * A VM double that stores what the setters write, like scratch-vm's runtime does (merge for
 * `setRuntimeOptions`, `framerate`/`stageWidth` kept as given). It exists so the *decisions*
 * `snapshotRuntimeSettings` / `restoreRuntimeSettings` make can be observed; no logic of the
 * module under test is re-implemented here.
 */
function makeVm(init = {}) {
    const runtime = {
        frameLoop: {framerate: init.framerate ?? DEFAULT_FRAMERATE},
        interpolationEnabled: init.interpolation ?? false,
        turboMode: init.turbo ?? false,
        // scratch-vm always carries all three keys (`runtime.js:465-469`).
        runtimeOptions: {
            maxClones: init.maxClones ?? 300,
            miscLimits: init.miscLimits ?? true,
            fencing: init.fencing ?? true,
        },
        stageWidth: init.stageWidth ?? DEFAULT_STAGE_SIZE.width,
        stageHeight: init.stageHeight ?? DEFAULT_STAGE_SIZE.height,
    };
    const writes = {count: 0};
    const renderer = {
        useHighQualityRender: init.highQualityPen ?? false,
        setUseHighQualityRender(value) {
            writes.count += 1;
            this.useHighQualityRender = Boolean(value);
        },
    };
    const vm = {
        runtime,
        renderer,
        setFramerate(value) {
            writes.count += 1;
            runtime.frameLoop.framerate = value;
        },
        setInterpolation(value) {
            writes.count += 1;
            runtime.interpolationEnabled = Boolean(value);
        },
        setTurboMode(value) {
            writes.count += 1;
            runtime.turboMode = Boolean(value);
        },
        setRuntimeOptions(value) {
            writes.count += 1;
            runtime.runtimeOptions = {...runtime.runtimeOptions, ...value};
        },
        setStageSize(width, height) {
            writes.count += 1;
            runtime.stageWidth = width;
            runtime.stageHeight = height;
        },
    };
    return {vm, renderer, writes};
}

const settingsGen = gen.record({
    framerate: gen.int({min: 0, max: 250}),
    interpolation: gen.boolean(),
    turbo: gen.boolean(),
    highQualityPen: gen.boolean(),
    maxClones: gen.oneOf(gen.int({min: 0, max: 1000}), gen.constant(Infinity)),
    miscLimits: gen.boolean(),
    fencing: gen.boolean(),
    stageWidth: gen.int({min: 1, max: 4096}),
    stageHeight: gen.int({min: 1, max: 4096}),
});

// A snapshot of a VM that never had a size set (`stageWidth` falsy) falls back to 480x360, like
// `tw-config.js:154-155` and `runtime.js:462`.
propTest(
    "tw-config: a snapshot defaults a missing stage size and framerate",
    property(gen.constantFrom(0, undefined, null), gen.constantFrom(0, undefined, null), (width, height) => {
        const vm = {
            runtime: {
                frameLoop: {},
                runtimeOptions: {},
                stageWidth: width,
                stageHeight: height,
            },
        };
        const snapshot = snapshotRuntimeSettings(vm, {});
        expect(snapshot.framerate).toBe(DEFAULT_FRAMERATE);
        expect(snapshot.stageWidth).toBe(DEFAULT_STAGE_SIZE.width);
        expect(snapshot.stageHeight).toBe(DEFAULT_STAGE_SIZE.height);
        expect(snapshot.interpolation).toBe(false);
        expect(snapshot.turbo).toBe(false);
        expect(snapshot.highQualityPen).toBe(false);
        expect(snapshot.runtimeOptions).toEqual({});
    }),
);

// `web/host.js` `restoreProjectSettings` puts a snapshot back after a load failed mid-deserialize.
// Restoring into a default VM must reproduce the snapshot exactly, or the user's settings would
// silently drift after one failed load.
propTest(
    "tw-config: a settings snapshot survives a restore into a fresh VM",
    property(
        settingsGen,
        settings => {
            const source = makeVm(settings);
            const snapshot = snapshotRuntimeSettings(source.vm, source.renderer);
            expect(snapshot).toEqual({
                framerate: settings.framerate,
                interpolation: settings.interpolation,
                turbo: settings.turbo,
                highQualityPen: settings.highQualityPen,
                runtimeOptions: {
                    maxClones: settings.maxClones,
                    miscLimits: settings.miscLimits,
                    fencing: settings.fencing,
                },
                stageWidth: settings.stageWidth,
                stageHeight: settings.stageHeight,
            });

            const target = makeVm();
            restoreRuntimeSettings(target.vm, snapshot, target.renderer);
            expect(snapshotRuntimeSettings(target.vm, target.renderer)).toEqual(snapshot);
        },
    ),
);

// `restoreRuntimeSettings` writes "only differing values … which keeps the emitted events
// meaningful": restoring the VM's own snapshot must be silent.
propTest(
    "tw-config: restoring a VM's own snapshot writes nothing",
    property(settingsGen, settings => {
        const {vm, renderer, writes} = makeVm(settings);
        restoreRuntimeSettings(vm, snapshotRuntimeSettings(vm, renderer), renderer);
        expect(writes.count).toBe(0);
    }),
);

// A failed load may leave a snapshot from a VM that no longer exists; restoring into an object
// with no runtime must be a no-op rather than a throw, because `web/host.js` calls it from a
// `finally` on the failure path.
propTest(
    "tw-config: restoring a snapshot into a VM without a runtime is a no-op",
    property(
        settingsGen,
        gen.oneOf(gen.constant(undefined), gen.constant({}), gen.constant(null), gen.constant({runtime: null})),
        (settings, bare) => {
            const source = makeVm(settings);
            const snapshot = snapshotRuntimeSettings(source.vm, source.renderer);
            restoreRuntimeSettings(bare, snapshot, source.renderer);
            expect(snapshotRuntimeSettings(bare)).toBe(null);
        },
    ),
);

// The renderer is optional in both directions (`tw-config.js:145`, `:164`): a VM without one must
// still snapshot and restore the runtime settings.
propTest(
    "tw-config: settings round-trip without a renderer",
    property(settingsGen, settings => {
        /** A VM like `makeVm` with no renderer at all, as `host.js` has before `attachRenderer`. */
        const bare = () => {
            const {vm} = makeVm(settings);
            delete vm.renderer;
            return vm;
        };
        const source = bare();
        const snapshot = snapshotRuntimeSettings(source);
        expect(snapshot.highQualityPen).toBe(false);

        const {vm: target} = makeVm();
        delete target.renderer;
        restoreRuntimeSettings(target, snapshot);
        expect(snapshotRuntimeSettings(target)).toEqual(snapshot);
    }),
);
