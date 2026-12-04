// SPDX-License-Identifier: GPL-3.0-only
// Project fixtures for `web/tests/tw-config.test.mjs`.
//
// These are `project.json` bodies only (the loader is given JSON, no ZIP), so a
// test can exercise the pinned `scratch-vm` without inventing an archive. The
// Stage costume is the blank backdrop every Scratch project carries; without a
// storage module the VM logs "cannot load costume asset" and keeps going, which
// is exactly what these runtime-settings tests need.
//
// `_twconfig_` payloads are written as scratch-vm's `ExtendedJSON` writes them
// (`@turbowarp/json`): `Infinity` for Infinite Clones, only the keys that differ
// from the runtime defaults (`reference/scratch-vm/src/engine/runtime.js:2956-2975`).

const BLANK_SVG_MD5 = 'cd21514d0531fdffb22204e0ec5ed84a';

export const CONFIG_MAGIC = ' // _twconfig_';

/** The two header lines `storeProjectOptions` writes (`runtime.js:2962`). */
export const CONFIG_HEADER = [
    'Configuration for https://turbowarp.org/',
    "You can move, resize, and minimize this comment, but don't edit it by hand. This comment can be deleted to remove the stored settings.",
];

/** Build the exact comment text for a `_twconfig_` payload. */
export function configCommentText(json) {
    return `${CONFIG_HEADER.join('\n')}\n${json}${CONFIG_MAGIC}`;
}

/** A stored-settings Stage comment with the geometry `storeProjectOptions` creates. */
export function configComment(json, overrides = {}) {
    return {
        id: 'stored-settings',
        blockId: null,
        x: 50,
        y: 50,
        width: 350,
        height: 170,
        minimized: false,
        text: configCommentText(json),
        ...overrides,
    };
}

/**
 * `comments` is a map of comment id to comment. Everything else is a valid,
 * assetless Stage so the VM's `installTargets` reaches `parseProjectOptions`.
 */
export function stageProject({comments = {}, sprites = []} = {}) {
    return {
        targets: [
            {
                isStage: true,
                name: 'Stage',
                variables: {},
                lists: {},
                broadcasts: {},
                blocks: {},
                comments,
                currentCostume: 0,
                costumes: [{
                    assetId: BLANK_SVG_MD5,
                    name: 'backdrop1',
                    md5ext: `${BLANK_SVG_MD5}.svg`,
                    dataFormat: 'svg',
                    rotationCenterX: 240,
                    rotationCenterY: 180,
                }],
                sounds: [],
                volume: 100,
                layerOrder: 0,
                tempo: 60,
                videoTransparency: 50,
                videoState: 'on',
                textToSpeechLanguage: null,
            },
            ...sprites,
        ],
        monitors: [],
        extensions: [],
        meta: {semver: '3.0.0', vm: '2.1.46', agent: 'RustWarp tw-config test'},
    };
}

/**
 * A project with one sprite. `storeProjectOptions` only re-emits the workspace
 * when the *Stage* is the editing target (`virtual-machine.js:352-357`), so the
 * tests need a project whose first editable target is a sprite, exactly like
 * scratch-vm's own `tw_stored_settings.js` `sprite.sb3` fixture.
 */
export function spriteProject({comments = {}} = {}) {
    return stageProject({
        comments,
        sprites: [{
            isStage: false,
            name: 'Sprite1',
            variables: {},
            lists: {},
            broadcasts: {},
            blocks: {},
            comments: {},
            currentCostume: 0,
            costumes: [{
                assetId: BLANK_SVG_MD5,
                name: 'costume1',
                md5ext: `${BLANK_SVG_MD5}.svg`,
                dataFormat: 'svg',
                rotationCenterX: 1,
                rotationCenterY: 1,
            }],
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
    });
}
