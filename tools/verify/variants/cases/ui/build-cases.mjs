#!/usr/bin/env node
// Generates the `ui` variant cases.
//
// Every case is a Scratch 3 project.json (plus a sibling .meta.json consumed by
// tools/verify/variants/run.mjs). The generator is the source of truth: it keeps the
// shared fixtures (default costumes, RTL/dark variants) in sync with the meta files.
//
//   node tools/verify/variants/cases/ui/build-cases.mjs
//
// Ceilings start at 100 so the first CI dispatch measures every case; run.mjs prints the
// suggested ratchet value for each case and they are copied back into this file.

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));

// Measured `>16/255` percentages from the full CI runs with state resets in place
// (Variant pixel parity 46204828617, then 46206951587 after the integration merges), using
// max(measured) + 0.25 rounded up per run.mjs' suggested ceiling rule. A ceiling is a
// ratchet: it only ever goes down.
const CEILINGS = {
    'tooltip-menu-bar': 4.69,
    'tooltip-stage-size': 0.43,
    'tooltip-sprite-info-toggle': 0.58,
    'menu-file': 19.34,
    'menu-file-dark': 2.36,
    'menu-edit': 12.48,
    'context-workspace': 2.23,
    'context-block': 0.94,
    'context-sprite': 0.82,
    'context-costume': 8.81,
    'dropdown-go-to-30-sprites': 59.56,
    'dropdown-broadcast-40-messages': 16.78,
    'modal-make-a-block': 62.69,
    'modal-advanced-settings': 9.31,
    'empty-stage-only': 0.7,
    'single-costume': 2.62,
    'no-sounds': 0.64,
    'long-sprite-name': 0.87,
    'long-costume-name': 2.37,
    'long-variable-name': 49.11,
    'many-sprites-30': 3.04,
    'rtl-ar-editor-light': 3.72,
    'rtl-he-editor-dark': 3.81,
};

// Default Scratch project costumes (web/default-project). The runner ships these bytes in
// every generated .sb3 so no network fetch is needed by either editor.
const BACKDROP = {
    assetId: 'cd21514d0531fdffb22204e0ec5ed84a',
    name: 'backdrop1',
    md5ext: 'cd21514d0531fdffb22204e0ec5ed84a.svg',
    dataFormat: 'svg',
    rotationCenterX: 240,
    rotationCenterY: 180,
};
const COSTUME = {
    assetId: '927d672925e7b99f7813735c484c6922',
    name: 'costume1',
    bitmapResolution: 1,
    md5ext: '927d672925e7b99f7813735c484c6922.svg',
    dataFormat: 'svg',
    rotationCenterX: 30.74937882782359,
    rotationCenterY: 58.864768144346826,
};

function stageTarget({ broadcasts = {}, variables = {}, blocks = {} } = {}) {
    return {
        isStage: true,
        name: 'Stage',
        variables,
        lists: {},
        broadcasts,
        blocks,
        comments: {},
        currentCostume: 0,
        costumes: [{ ...BACKDROP }],
        sounds: [],
        volume: 100,
        layerOrder: 0,
        tempo: 60,
        videoTransparency: 50,
        videoState: 'on',
        textToSpeechLanguage: null,
    };
}

function spriteTarget({ name = 'Sprite1', variables = {}, blocks = {}, costumes = [{ ...COSTUME }], layerOrder = 1 } = {}) {
    return {
        isStage: false,
        name,
        variables,
        lists: {},
        broadcasts: {},
        blocks,
        comments: {},
        currentCostume: 0,
        costumes,
        sounds: [],
        volume: 100,
        layerOrder,
        visible: true,
        x: 0,
        y: 0,
        size: 100,
        direction: 90,
        draggable: false,
        rotationStyle: 'all around',
    };
}

function projectWith(targets) {
    return {
        targets,
        monitors: [],
        extensions: [],
        meta: { semver: '3.0.0', vm: '0.1.0', agent: 'rustwarp-variants' },
    };
}

// The runner pivots zoom at (and waits for) the first top-level block, so every project
// carries one hat even when the tested surface is chrome rather than the workspace.
const HAT_ONLY = {
    ui_hat: {
        opcode: 'event_whenflagclicked',
        next: null,
        parent: null,
        inputs: {},
        fields: {},
        shadow: false,
        topLevel: true,
        x: 420,
        y: 60,
    },
};

const baseProject = () => projectWith([stageTarget(), spriteTarget({ blocks: { ...HAT_ONLY } })]);

const stageOnlyProject = () => projectWith([stageTarget({ blocks: { ui_hat: { ...HAT_ONLY.ui_hat } } })]);

const manySpritesProject = () => {
    const targets = [stageTarget()];
    for (let i = 1; i <= 30; i++) {
        targets.push(spriteTarget({ name: `Sprite${i}`, layerOrder: i, blocks: i === 1 ? { ...HAT_ONLY } : {} }));
    }
    return projectWith(targets);
};

// One top-level hat at workspace (420, 60). At the default scale 0.675 the workspace origin
// is the flyout edge (`crates/rw-blocks/src/lib.rs` workspace_rect = flyout.right), so the hat
// paints at roughly (593, 132) and its first child at (593, 170).
const HAT = {
    opcode: 'event_whenflagclicked',
    next: 'ui_move',
    parent: null,
    inputs: {},
    fields: {},
    shadow: false,
    topLevel: true,
    x: 420,
    y: 60,
};

const blockProject = () => projectWith([
    stageTarget(),
    spriteTarget({
        blocks: {
            ui_hat: { ...HAT },
            ui_move: {
                opcode: 'motion_movesteps',
                next: null,
                parent: 'ui_hat',
                inputs: { STEPS: [1, [4, '10']] },
                fields: {},
                shadow: false,
                topLevel: false,
            },
        },
    }),
]);

const goToProject = () => {
    const targets = [
        stageTarget(),
        spriteTarget({
            blocks: {
                ui_hat: { ...HAT, next: 'ui_goto' },
                ui_goto: {
                    opcode: 'motion_goto',
                    next: null,
                    parent: 'ui_hat',
                    inputs: { TO: [1, 'ui_goto_menu'] },
                    fields: {},
                    shadow: false,
                    topLevel: false,
                },
                ui_goto_menu: {
                    opcode: 'motion_goto_menu',
                    next: null,
                    parent: 'ui_goto',
                    inputs: {},
                    fields: { TO: ['_random_', null] },
                    shadow: true,
                    topLevel: false,
                },
            },
        }),
    ];
    for (let i = 2; i <= 30; i++) {
        targets.push(spriteTarget({ name: `Sprite${i}`, layerOrder: i }));
    }
    return projectWith(targets);
};

const broadcastProject = () => {
    const broadcasts = {};
    for (let i = 1; i <= 40; i++) {
        broadcasts[`msg-${i}`] = `message ${String(i).padStart(2, '0')}`;
    }
    return projectWith([
        stageTarget({ broadcasts }),
        spriteTarget({
            blocks: {
                ui_hat: { ...HAT, next: 'ui_broadcast' },
                ui_broadcast: {
                    opcode: 'event_broadcast',
                    next: null,
                    parent: 'ui_hat',
                    inputs: { BROADCAST_INPUT: [1, 'ui_broadcast_menu'] },
                    fields: {},
                    shadow: false,
                    topLevel: false,
                },
                ui_broadcast_menu: {
                    opcode: 'event_broadcast_menu',
                    next: null,
                    parent: 'ui_broadcast',
                    inputs: {},
                    fields: { BROADCAST_OPTION: ['message 01', 'msg-1'] },
                    shadow: true,
                    topLevel: false,
                },
            },
        }),
    ]);
};

const LONG_SPRITE = 'ThisIsAnExtremelyLongSpriteNameThatKeepsGoingAndGoingUntilItOverflows';
const LONG_COSTUME = 'costume-with-a-really-long-name-that-overflows-the-selector-tile';
const LONG_VARIABLE = 'this_is_a_very_long_variable_name_that_should_be_truncated_in_the_flyout';

const longNamesProject = () => projectWith([
    stageTarget(),
    spriteTarget({
        name: LONG_SPRITE,
        variables: { 'var-long': [LONG_VARIABLE, 0] },
        costumes: [{ ...COSTUME, name: LONG_COSTUME }],
        blocks: { ...HAT_ONLY },
    }),
]);

// The runner reuses one page per (locale, theme) group and applies `actions` identically to
// both editors, so a case that leaves a tab, dropdown or modal open would change the next
// case's baseline. Every case therefore starts from a known state:
//
//   Escape        closes an open menu / dropdown / modal (scratch-gui key guards, and
//                 crates/rw-gui/src/menu_bar.rs GAP-3 for the menu bar).
//   Code tab      scratch-gui components/tabs/tabs.jsx tab order; (45, 72) is the Code tab
//                 centre used by the existing suites (verify_b11_extras.mjs:1956).
//
// RTL groups hold a single case each and share the page with nobody, so they only need the
// Escape (a fixed x would hit the mirrored layout).
const RESET_LTR = [
    { type: 'key', key: 'Escape' },
    { type: 'click', x: 45, y: 72 },
];
const RESET_RTL = [{ type: 'key', key: 'Escape' }];

// Tabs are at y = 72; Code 45, Costumes 125, Sounds 235 (verify_b11_extras.mjs:1938-1956).
const CODE_TAB = { type: 'click', x: 45, y: 72 };
const COSTUMES_TAB = { type: 'click', x: 125, y: 72 };
const SOUNDS_TAB = { type: 'click', x: 235, y: 72 };

function caseMeta({ title, target = 'Sprite1', zoom = 0.675, scrollToBlock = null, region, locale = 'en', theme = 'light', actions = [], ceiling }) {
    const reset = locale === 'en' ? RESET_LTR : RESET_RTL;
    return {
        title,
        zoom,
        target,
        scrollToBlock,
        region,
        locale,
        theme,
        actions: [...reset, ...actions],
        ceiling,
    };
}

// Region bounds are [x, y, w, h] in canonical 1280x720 CSS px. The 11 editor-region
// rectangles come from tools/verify/region_diff.mjs REGIONS_CSS; element coordinates inside
// them come from the reference layout (scratch-gui CSS/JSX) and the existing verification
// suites' calibrated points (e.g. tabs at 125/235, y=72; File/Edit at 140/240, y=24).
const CASES = [
    {
        name: 'tooltip-menu-bar',
        project: baseProject(),
        meta: caseMeta({
            title: 'Hover a menu-bar item (File) shows its tooltip after the reference delay',
            region: [0, 0, 1280, 160],
            actions: [{ type: 'hover', x: 140, y: 24 }],
            ceiling: CEILINGS['tooltip-menu-bar'],
        }),
    },
    {
        name: 'tooltip-stage-size',
        project: baseProject(),
        meta: caseMeta({
            title: 'Hover the small-stage size button shows its tooltip after the reference delay',
            // stage-size toggle group: right of the full-screen button (menu.max.x 1272 - 34),
            // three 34px buttons, so the small-stage button centre is ~1150 (stage_header.rs).
            region: [1000, 48, 280, 140],
            actions: [{ type: 'hover', x: 1150, y: 70 }],
            ceiling: CEILINGS['tooltip-stage-size'],
        }),
    },
    {
        name: 'tooltip-sprite-info-toggle',
        project: baseProject(),
        meta: caseMeta({
            title: 'Hover the sprite-info show toggle shows its tooltip after the reference delay',
            // sprite-info padding 12 (sprite-info.css:6) + show/hide toggle row (2 x 34px).
            region: [782, 440, 498, 200],
            actions: [{ type: 'hover', x: 811, y: 535 }],
            ceiling: CEILINGS['tooltip-sprite-info-toggle'],
        }),
    },
    {
        name: 'menu-file',
        project: baseProject(),
        meta: caseMeta({
            title: 'File menu open',
            region: [90, 0, 330, 620],
            actions: [{ type: 'click', x: 140, y: 24 }],
            ceiling: CEILINGS['menu-file'],
        }),
    },
    {
        name: 'menu-file-dark',
        project: baseProject(),
        meta: caseMeta({
            title: 'File menu open in the dark theme',
            theme: 'dark',
            region: [90, 0, 330, 620],
            actions: [{ type: 'click', x: 140, y: 24 }],
            ceiling: CEILINGS['menu-file-dark'],
        }),
    },
    {
        name: 'menu-edit',
        project: baseProject(),
        meta: caseMeta({
            title: 'Edit menu open',
            region: [190, 0, 330, 620],
            actions: [{ type: 'click', x: 240, y: 24 }],
            ceiling: CEILINGS['menu-edit'],
        }),
    },
    {
        name: 'context-workspace',
        project: baseProject(),
        meta: caseMeta({
            title: 'Workspace right-click context menu',
            region: [420, 380, 362, 340],
            actions: [{ type: 'rightclick', x: 600, y: 620 }],
            ceiling: CEILINGS['context-workspace'],
        }),
    },
    {
        name: 'context-block',
        project: blockProject(),
        meta: caseMeta({
            title: 'Block right-click context menu on a script',
            region: [310, 92, 472, 288],
            actions: [{ type: 'rightclick', x: 640, y: 184 }],
            ceiling: CEILINGS['context-block'],
        }),
    },
    {
        name: 'context-sprite',
        project: baseProject(),
        meta: caseMeta({
            title: 'Sprite right-click context menu',
            // first sprite tile in the sprite list (82px tile + 8px margins, vreg/batch tests).
            region: [700, 440, 420, 280],
            actions: [{ type: 'rightclick', x: 826, y: 616 }],
            ceiling: CEILINGS['context-sprite'],
        }),
    },
    {
        name: 'context-costume',
        project: baseProject(),
        meta: caseMeta({
            title: 'Costume right-click context menu',
            region: [0, 92, 420, 328],
            actions: [
                COSTUMES_TAB,
                { type: 'rightclick', x: 75, y: 140 },
            ],
            ceiling: CEILINGS['context-costume'],
        }),
    },
    {
        name: 'dropdown-go-to-30-sprites',
        project: goToProject(),
        meta: caseMeta({
            title: 'Open "go to" dropdown with 30 sprites (scrolling list)',
            // first child of the hat: motion_goto at workspace y=116 (screen y ~170), field
            // pill after the "go to" label.
            region: [560, 92, 222, 468],
            actions: [{ type: 'click', x: 660, y: 184 }],
            ceiling: CEILINGS['dropdown-go-to-30-sprites'],
        }),
    },
    {
        name: 'dropdown-broadcast-40-messages',
        project: broadcastProject(),
        meta: caseMeta({
            title: 'Open broadcast dropdown with 40 messages (scrolling list)',
            region: [560, 92, 222, 468],
            actions: [{ type: 'click', x: 690, y: 184 }],
            ceiling: CEILINGS['dropdown-broadcast-40-messages'],
        }),
    },
    {
        name: 'modal-make-a-block',
        project: baseProject(),
        meta: caseMeta({
            title: 'Make a Block modal open',
            // My Blocks category (30, 483) then the flyout button at (145, 150), as in
            // verify_batches.mjs b2_custom_block_inputs.
            region: [280, 90, 720, 610],
            actions: [
                { type: 'click', x: 30, y: 483 },
                { type: 'click', x: 145, y: 150 },
            ],
            ceiling: CEILINGS['modal-make-a-block'],
        }),
    },
    {
        name: 'modal-advanced-settings',
        project: baseProject(),
        meta: caseMeta({
            title: 'Advanced Settings modal open',
            // Advanced is the last menu-bar item (420, 24, verify_b4_extras.mjs).
            region: [255, 48, 770, 672],
            actions: [{ type: 'click', x: 420, y: 24 }],
            ceiling: CEILINGS['modal-advanced-settings'],
        }),
    },
    {
        name: 'empty-stage-only',
        project: stageOnlyProject(),
        meta: caseMeta({
            title: 'Empty sprite pane: only the Stage exists',
            target: 'Stage',
            region: [782, 464, 498, 256],
            ceiling: CEILINGS['empty-stage-only'],
        }),
    },
    {
        name: 'single-costume',
        project: baseProject(),
        meta: caseMeta({
            title: 'Costume list with a single costume',
            region: [0, 92, 160, 208],
            actions: [COSTUMES_TAB],
            ceiling: CEILINGS['single-costume'],
        }),
    },
    {
        name: 'no-sounds',
        project: baseProject(),
        meta: caseMeta({
            title: 'Sound editor with no sounds',
            region: [0, 92, 780, 628],
            actions: [SOUNDS_TAB],
            ceiling: CEILINGS['no-sounds'],
        }),
    },
    {
        name: 'long-sprite-name',
        project: longNamesProject(),
        meta: caseMeta({
            title: 'Very long sprite name in the sprite info and sprite list',
            target: LONG_SPRITE,
            region: [782, 464, 426, 256],
            ceiling: CEILINGS['long-sprite-name'],
        }),
    },
    {
        name: 'long-costume-name',
        project: longNamesProject(),
        meta: caseMeta({
            title: 'Very long costume name in the costume selector',
            target: LONG_SPRITE,
            region: [0, 92, 160, 308],
            actions: [COSTUMES_TAB],
            ceiling: CEILINGS['long-costume-name'],
        }),
    },
    {
        name: 'long-variable-name',
        project: longNamesProject(),
        meta: caseMeta({
            title: 'Very long variable name in the Variables flyout',
            target: LONG_SPRITE,
            region: [60, 92, 250, 508],
            actions: [{ type: 'click', x: 30, y: 437 }],
            ceiling: CEILINGS['long-variable-name'],
        }),
    },
    {
        name: 'many-sprites-30',
        project: manySpritesProject(),
        meta: caseMeta({
            title: 'Sprite list with 30 sprites',
            region: [782, 560, 426, 160],
            ceiling: CEILINGS['many-sprites-30'],
        }),
    },
    {
        name: 'rtl-ar-editor-light',
        project: baseProject(),
        meta: caseMeta({
            title: 'Whole editor in Arabic RTL, light theme',
            locale: 'ar',
            theme: 'light',
            region: [0, 0, 1280, 720],
            ceiling: CEILINGS['rtl-ar-editor-light'],
        }),
    },
    {
        name: 'rtl-he-editor-dark',
        project: baseProject(),
        meta: caseMeta({
            title: 'Whole editor in Hebrew RTL, dark theme',
            locale: 'he',
            theme: 'dark',
            region: [0, 0, 1280, 720],
            ceiling: CEILINGS['rtl-he-editor-dark'],
        }),
    },
];

mkdirSync(HERE, { recursive: true });
for (const { name, project, meta } of CASES) {
    writeFileSync(join(HERE, `${name}.project.json`), `${JSON.stringify(project, null, 2)}\n`);
    writeFileSync(join(HERE, `${name}.meta.json`), `${JSON.stringify(meta, null, 2)}\n`);
}
console.log(`wrote ${CASES.length} ui cases to ${HERE}`);
