#!/usr/bin/env node
// Generates the `custom-blocks` variant cases.
//
// Every case is a Scratch 3 project.json (plus a sibling .meta.json consumed by
// tools/verify/variants/run.mjs). The generator is the source of truth: it keeps the
// procedures_definition / procedures_prototype / procedures_call mutation attributes
// consistent with scratch-vm's serializer (`src/serialization/sb3.js`).
//
//   node tools/verify/variants/cases/custom-blocks/build-cases.mjs
//
// Ceilings start at 100 so the first CI dispatch measures every case; run.mjs prints the
// suggested ratchet value for each case and they are copied back into this file.

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));

// Measured `>16/255` percentages from the first two full CI runs (Verify Variants
// 46199760484 and 46201194205), max(measured) + 0.25 rounded up per run.mjs' suggested
// ceiling rule. Runs vary by up to ~0.2 points from font rasterization, so the ceiling is
// pinned to the worst observation plus headroom. A ceiling is a ratchet: it only ever goes
// down.
const CEILINGS = {
    'args-0': 0.58,
    'args-1char': 0.63,
    'args-empty-name': 0.68,
    'args-name-long': 0.98,
    'args-japanese': 0.57,
    'args-emoji': 0.71,
    'args-many-10': 0.88,
    'args-mixed-types': 0.6,
    'args-alternating-labels': 0.82,
    'args-warp': 0.66,
    'return-reporter': 0.75,
    'zoom-050': 0.55,
    'zoom-100': 0.72,
    'zoom-200': 1.01,
    'ja-zoom-100': 0.64,
    'dark-args-mixed': 0.67,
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

function stageTarget(blocks = {}) {
    return {
        isStage: true,
        name: 'Stage',
        variables: {},
        lists: {},
        broadcasts: {},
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

function spriteTarget(blocks) {
    return {
        isStage: false,
        name: 'Sprite1',
        variables: {},
        lists: {},
        broadcasts: {},
        blocks,
        comments: {},
        currentCostume: 0,
        costumes: [{ ...COSTUME }],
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
    };
}

function projectWith(blocks) {
    return {
        targets: [stageTarget(), spriteTarget(blocks)],
        monitors: [],
        extensions: [],
        meta: { semver: '3.0.0', vm: '0.1.0', agent: 'rustwarp-variants' },
    };
}

const HEADER_INPUT = 'custom_block';

/**
 * Builds a custom-block stack: a `procedures_definition` hat holding a
 * `procedures_prototype` shadow, optionally followed by a `procedures_return` block.
 *
 * @param {object} options
 * @param {string} options.id prefix for generated block ids
 * @param {number} options.x top-level x (workspace units)
 * @param {number} options.y top-level y (workspace units)
 * @param {string} options.proccode e.g. "my block %s %b"
 * @param {Array<{id:string,name:string,default?:string}>} options.args
 * @param {boolean} [options.warp]
 * @param {{value:string}|{boolean:boolean}|null} [options.returns] return block payload
 */
function definition({ id, x, y, proccode, args, warp = false, returns = null }) {
    const defId = `${id}_def`;
    const protoId = `${id}_proto`;
    const blocks = {};

    const ids = args.map(arg => arg.id);
    const names = args.map(arg => arg.name);
    const defaults = args.map(arg => arg.default ?? (arg.type === 'b' ? 'false' : ''));

    blocks[defId] = {
        opcode: 'procedures_definition',
        next: returns ? `${id}_return` : null,
        parent: null,
        inputs: { [HEADER_INPUT]: [1, protoId] },
        fields: {},
        shadow: false,
        topLevel: true,
        x,
        y,
    };

    const protoInputs = {};
    for (const arg of args) {
        const shadowId = `${id}_arg_${arg.id}`;
        protoInputs[arg.id] = [1, shadowId];
        blocks[shadowId] = {
            opcode:
                arg.type === 'b'
                    ? 'argument_reporter_boolean'
                    : 'argument_reporter_string_number',
            next: null,
            parent: protoId,
            inputs: {},
            fields: { VALUE: [arg.name, null] },
            shadow: true,
            topLevel: false,
        };
    }

    blocks[protoId] = {
        opcode: 'procedures_prototype',
        next: null,
        parent: defId,
        inputs: protoInputs,
        fields: {},
        shadow: true,
        topLevel: false,
        mutation: {
            tagName: 'mutation',
            children: [],
            proccode,
            argumentids: JSON.stringify(ids),
            argumentnames: JSON.stringify(names),
            argumentdefaults: JSON.stringify(defaults),
            warp: warp ? 'true' : 'false',
        },
    };

    if (returns) {
        blocks[`${id}_return`] = {
            opcode: 'procedures_return',
            next: null,
            parent: defId,
            inputs: {
                VALUE: 'boolean' in returns ? [2, null] : [1, [10, returns.value]],
            },
            fields: {},
            shadow: false,
            topLevel: false,
        };
    }

    return { blocks, root: defId, prototype: protoId };
}

/**
 * A `procedures_call` stack block. `values` maps argument id -> literal string, or
 * `null` for an empty boolean socket, or `{block: <block json>}` for a plugged-in block.
 */
function call({ id, x, y, proccode, args, values = {}, warp = false, returns = null }) {
    const ids = args.map(arg => arg.id);
    const inputs = {};
    const blocks = {};

    for (const arg of args) {
        const value = values[arg.id];
        if (value === undefined) {
            // Scratch serializes an untouched input as [1, null]; an empty boolean
            // socket is the same shape (block === shadow === null).
            inputs[arg.id] = [1, null];
        } else if (value === null) {
            inputs[arg.id] = [1, null];
        } else if (typeof value === 'object' && 'block' in value) {
            const childId = `${id}_${arg.id}`;
            blocks[childId] = {
                ...value.block,
                next: null,
                parent: id,
                shadow: false,
                topLevel: false,
            };
            inputs[arg.id] = [2, childId];
        } else {
            inputs[arg.id] = [1, [10, String(value)]];
        }
    }

    const mutation = {
        tagName: 'mutation',
        children: [],
        proccode,
        argumentids: JSON.stringify(ids),
        warp: warp ? 'true' : 'false',
    };
    if (returns) mutation.return = returns;

    blocks[id] = {
        opcode: 'procedures_call',
        next: null,
        parent: null,
        inputs,
        fields: {},
        shadow: false,
        topLevel: true,
        x,
        y,
        mutation,
    };
    return blocks;
}

function say({ id, x, y, messageBlock, fallback = 'Hello!' }) {
    return {
        [id]: {
            opcode: 'looks_say',
            next: null,
            parent: null,
            inputs: { MESSAGE: [3, messageBlock, [10, fallback]] },
            fields: {},
            shadow: false,
            topLevel: true,
            x,
            y,
        },
    };
}

function arg(id, name, type = 's') {
    return { id, name, type };
}

const DEF_XY = { x: 60, y: 60 };
const CALL_XY = { x: 60, y: 760 };
const ZOOM_CALL_XY = { x: 60, y: 300 };

function caseMeta({ title, zoom = 0.675, locale = 'en', theme = 'light', region = null, actions = [], ceiling, scrollToBlock = null }) {
    return {
        title,
        zoom,
        target: 'Sprite1',
        scrollToBlock,
        region,
        locale,
        theme,
        actions,
        ceiling,
    };
}

const CASES = [];

function addCase(name, project, meta) {
    CASES.push({ name, project, meta });
}

// --- 0 arguments -------------------------------------------------------------------------
{
    const args = [];
    const def = definition({
        id: 'zero',
        ...DEF_XY,
        proccode: 'no arguments',
        args,
    });
    addCase(
        'args-0',
        projectWith({
            ...def.blocks,
            ...call({ id: 'zero_call', ...CALL_XY, proccode: 'no arguments', args }),
        }),
        caseMeta({
            title: 'Custom block with no arguments',
            ceiling: CEILINGS['args-0'],
        })
    );
}

// --- one single-character argument --------------------------------------------------------
{
    const args = [arg('a', 'a')];
    const def = definition({
        id: 'one',
        ...DEF_XY,
        proccode: 'single %s',
        args,
    });
    addCase(
        'args-1char',
        projectWith({
            ...def.blocks,
            ...call({ id: 'one_call', ...CALL_XY, proccode: 'single %s', args, values: { a: 'x' } }),
        }),
        caseMeta({
            title: 'One one-character argument',
            ceiling: CEILINGS['args-1char'],
        })
    );
}

// --- an empty argument name ---------------------------------------------------------------
{
    const args = [arg('a', '')];
    const def = definition({
        id: 'empty',
        ...DEF_XY,
        proccode: 'blank name %s',
        args,
    });
    addCase(
        'args-empty-name',
        projectWith({
            ...def.blocks,
            ...call({
                id: 'empty_call',
                ...CALL_XY,
                proccode: 'blank name %s',
                args,
                values: { a: 'value' },
            }),
        }),
        caseMeta({
            title: 'Argument with an empty name',
            ceiling: CEILINGS['args-empty-name'],
        })
    );
}

// --- a very long argument name >------------------------------------------------------------
{
    const longName = 'an argument name that is far too long to ever fit on one line';
    const args = [arg('a', longName)];
    const def = definition({
        id: 'long',
        ...DEF_XY,
        proccode: 'long name %s',
        args,
    });
    addCase(
        'args-name-long',
        projectWith({
            ...def.blocks,
            ...call({
                id: 'long_call',
                ...CALL_XY,
                proccode: 'long name %s',
                args,
                values: { a: 'long' },
            }),
        }),
        caseMeta({
            title: 'Argument with a very long name',
            ceiling: CEILINGS['args-name-long'],
        })
    );
}

// --- Japanese argument names --------------------------------------------------------------
{
    const args = [arg('a', 'ねこ'), arg('b', 'いぬ')];
    const def = definition({
        id: 'ja',
        ...DEF_XY,
        proccode: '日本語のブロック %s %s',
        args,
    });
    addCase(
        'args-japanese',
        projectWith({
            ...def.blocks,
            ...call({
                id: 'ja_call',
                ...CALL_XY,
                proccode: '日本語のブロック %s %s',
                args,
                values: { a: 'こんにちは', b: 'さようなら' },
            }),
        }),
        caseMeta({
            title: 'Japanese block and argument names',
            locale: 'ja',
            ceiling: CEILINGS['args-japanese'],
        })
    );
}

// --- emoji argument names -----------------------------------------------------------------
{
    const args = [arg('a', '🍣'), arg('b', '🚀')];
    const def = definition({
        id: 'emoji',
        ...DEF_XY,
        proccode: 'emoji %s %s',
        args,
    });
    addCase(
        'args-emoji',
        projectWith({
            ...def.blocks,
            ...call({
                id: 'emoji_call',
                ...CALL_XY,
                proccode: 'emoji %s %s',
                args,
                values: { a: '🌟', b: '✨' },
            }),
        }),
        caseMeta({
            title: 'Emoji argument names',
            ceiling: CEILINGS['args-emoji'],
        })
    );
}

// --- many (10) arguments ------------------------------------------------------------------
{
    const args = 'abcdefghij'.split('').map(id => arg(id, `arg ${id}`));
    const proccode = `ten args ${args.map(() => '%s').join(' ')}`;
    const def = definition({ id: 'ten', ...DEF_XY, proccode, args });
    const values = Object.fromEntries(args.map((a, i) => [a.id, String(i + 1)]));
    addCase(
        'args-many-10',
        projectWith({
            ...def.blocks,
            ...call({ id: 'ten_call', ...CALL_XY, proccode, args, values }),
        }),
        caseMeta({
            title: 'Custom block with ten arguments',
            ceiling: CEILINGS['args-many-10'],
        })
    );
}

// --- mixed number / string / boolean arguments --------------------------------------------
{
    const args = [arg('a', 'text'), arg('b', 'flag', 'b'), arg('c', 'count'), arg('d', 'other', 'b')];
    const proccode = 'mixed %s %b %s %b';
    const def = definition({ id: 'mixed', ...DEF_XY, proccode, args });
    addCase(
        'args-mixed-types',
        projectWith({
            ...def.blocks,
            ...call({
                id: 'mixed_call',
                ...CALL_XY,
                proccode,
                args,
                values: {
                    a: 'hello',
                    b: null,
                    c: '42',
                    d: {
                        block: {
                            opcode: 'operator_not',
                            // Boolean socket: no text shadow (a string literal in a boolean
                            // input makes scratch-blocks reject the whole workspace XML).
                            inputs: { OPERAND: [1, null] },
                            fields: {},
                        },
                    },
                },
            }),
        }),
        caseMeta({
            title: 'Mixed string, boolean and number arguments',
            ceiling: CEILINGS['args-mixed-types'],
        })
    );
}

// --- alternating labels and arguments ------------------------------------------------------
{
    const args = [arg('a', 'first'), arg('b', 'second'), arg('c', 'third')];
    const proccode = 'step %s then %s finally %s!';
    const def = definition({ id: 'labels', ...DEF_XY, proccode, args });
    addCase(
        'args-alternating-labels',
        projectWith({
            ...def.blocks,
            ...call({
                id: 'labels_call',
                ...CALL_XY,
                proccode,
                args,
                values: { a: 'one', b: 'two', c: 'three' },
            }),
        }),
        caseMeta({
            title: 'Alternating labels and arguments',
            ceiling: CEILINGS['args-alternating-labels'],
        })
    );
}

// --- run without screen refresh -----------------------------------------------------------
{
    const args = [arg('a', 'n')];
    const proccode = 'warped %s';
    const def = definition({ id: 'warp', ...DEF_XY, proccode, args, warp: true });
    addCase(
        'args-warp',
        projectWith({
            ...def.blocks,
            ...call({ id: 'warp_call', ...CALL_XY, proccode, args, values: { a: '10' }, warp: true }),
        }),
        caseMeta({
            title: 'Run without screen refresh (warp)',
            ceiling: CEILINGS['args-warp'],
        })
    );
}

// --- TurboWarp return ---------------------------------------------------------------------
{
    const args = [arg('a', 'n')];
    const proccode = 'double %s';
    const def = definition({
        id: 'ret',
        ...DEF_XY,
        proccode,
        args,
        returns: { value: '42' },
    });
    const callBlocks = call({
        id: 'ret_call',
        ...CALL_XY,
        proccode,
        args,
        values: { a: '21' },
        returns: '1',
    });
    // Use the reporter so both editors shape it as a rounded reporter, not a stack block.
    delete callBlocks.ret_call.x;
    delete callBlocks.ret_call.y;
    callBlocks.ret_call.topLevel = false;
    callBlocks.ret_call.parent = 'ret_say';
    addCase(
        'return-reporter',
        projectWith({
            ...def.blocks,
            ...callBlocks,
            ...say({ id: 'ret_say', ...CALL_XY, messageBlock: 'ret_call' }),
        }),
        caseMeta({
            title: 'Custom block with a TurboWarp return',
            ceiling: CEILINGS['return-reporter'],
        })
    );
}

// --- zoom 0.5, 1, 2 ------------------------------------------------------------------------
{
    const args = [arg('a', 'size'), arg('b', 'flag', 'b')];
    const proccode = 'resize %s %b';
    const project = projectWith({
        ...definition({ id: 'zoom', ...DEF_XY, proccode, args }).blocks,
        ...call({ id: 'zoom_call', ...ZOOM_CALL_XY, proccode, args, values: { a: '150', b: null } }),
    });
    for (const [name, zoom] of [
        ['zoom-050', 0.5],
        ['zoom-100', 1],
        ['zoom-200', 2],
    ]) {
        addCase(
            name,
            project,
            caseMeta({
                title: `Custom block at zoom ${zoom}`,
                zoom,
                ceiling: CEILINGS[name],
            })
        );
    }
}

// --- Japanese at zoom 1 ---------------------------------------------------------------------
{
    const args = [arg('a', 'かず')];
    const proccode = 'にばい %s';
    addCase(
        'ja-zoom-100',
        projectWith({
            ...definition({ id: 'jaz', ...DEF_XY, proccode, args }).blocks,
            ...call({ id: 'jaz_call', ...ZOOM_CALL_XY, proccode, args, values: { a: '2' } }),
        }),
        caseMeta({
            title: 'Japanese custom block at zoom 1',
            zoom: 1,
            locale: 'ja',
            ceiling: CEILINGS['ja-zoom-100'],
        })
    );
}

// --- dark theme ------------------------------------------------------------------------------
{
    const args = [arg('a', 'text'), arg('b', 'flag', 'b')];
    const proccode = 'dark %s %b';
    addCase(
        'dark-args-mixed',
        projectWith({
            ...definition({ id: 'dark', ...DEF_XY, proccode, args }).blocks,
            ...call({ id: 'dark_call', ...CALL_XY, proccode, args, values: { a: 'theme', b: null } }),
        }),
        caseMeta({
            title: 'Mixed arguments in the dark theme',
            theme: 'dark',
            ceiling: CEILINGS['dark-args-mixed'],
        })
    );
}

mkdirSync(HERE, { recursive: true });
for (const { name, project, meta } of CASES) {
    writeFileSync(join(HERE, `${name}.project.json`), `${JSON.stringify(project, null, 2)}\n`);
    writeFileSync(join(HERE, `${name}.meta.json`), `${JSON.stringify(meta, null, 2)}\n`);
}
console.log(`Wrote ${CASES.length} custom-block cases to ${HERE}`);
