// SPDX-License-Identifier: GPL-3.0-only
//
// Scratch 3.0 `project.json` builders for the malicious-project fixtures.
//
// Every shape here mirrors `scratch-parser/lib/sb3_definitions.json` (the schema
// `web/fast-sb3.js` validates against before `vm.deserializeProject`), so a fixture is accepted
// by the normal load path instead of bouncing off the validator. That matters: the point of the
// suite is to prove the *editor* stays responsive, not that the schema rejects the input.
//
// Blocks are emitted as the compact JSON Scratch uses:
//   a normal block   `{opcode, next, parent, inputs, fields, shadow, topLevel, x, y}`
//   a top-level      `[12, name, id]` / `[13, name, id]` for variable / list reporters.
//
// Only what the harness needs is modelled; the shapes are the ones scratch-vm's
// `serialization/sb3.js` reads.

/** Deterministic 32-hex-character asset id from a counter and a salt. */
export function assetId(n, salt = 'malicious') {
    const seed = `${salt}-${n}`;
    let h1 = 0x811c9dc5;
    let h2 = 0x01000193;
    for (let i = 0; i < seed.length; i++) {
        const code = seed.charCodeAt(i);
        h1 = Math.imul(h1 ^ code, 0x01000193) >>> 0;
        h2 = Math.imul(h2 + code, 0x85ebca6b) >>> 0;
    }
    const a = h1.toString(16).padStart(8, '0');
    const b = h2.toString(16).padStart(8, '0');
    return (a + b + a.split('').reverse().join('') + b.split('').reverse().join('')).slice(0, 32);
}

/** A blank Stage, matching what Scratch writes for an empty project. */
export function stage({costume, blocks = {}, lists = {}, variables = {}, sounds = []} = {}) {
    return {
        isStage: true,
        name: 'Stage',
        variables,
        lists,
        broadcasts: {},
        blocks,
        comments: {},
        currentCostume: 0,
        costumes: [costume ?? emptyBackdrop()],
        sounds,
        volume: 100,
        layerOrder: 0,
        tempo: 60,
        videoTransparency: 50,
        videoState: 'off',
        textToSpeechLanguage: null,
    };
}

/** A sprite with no blocks and one blank costume. */
export function sprite(name, index, {costume, blocks = {}, layerOrder = index + 1} = {}) {
    return {
        isStage: false,
        name,
        variables: {},
        lists: {},
        broadcasts: {},
        blocks,
        comments: {},
        currentCostume: 0,
        costumes: [costume ?? emptyBackdrop(index)],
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

/**
 * The blank SVG backdrop Scratch 3 ships (`cd21514d0531fdffb22204e0ec5ed84a.svg`, reused by
 * `web/projects.js`). Reusing one 106-byte asset keeps target-count fixtures small.
 */
export const EMPTY_SVG_MD5 = 'cd21514d0531fdffb22204e0ec5ed84a';
const EMPTY_SVG = '<svg version="1.1" width="2" height="2" viewBox="0 0 2 2" ' +
    'xmlns="http://www.w3.org/2000/svg"></svg>';

export function emptyBackdrop() {
    return {
        name: 'backdrop1',
        dataFormat: 'svg',
        assetId: EMPTY_SVG_MD5,
        md5ext: `${EMPTY_SVG_MD5}.svg`,
        rotationCenterX: 240,
        rotationCenterY: 180,
    };
}

/** The bytes of the shared blank SVG, for the `assets` side of a fixture archive. */
export function emptySvgBytes() {
    return Buffer.from(EMPTY_SVG, 'utf8');
}

/** An SVG costume whose bytes live at `<assetId>.svg` in the archive. */
export function svgCostume(name, id) {
    return {
        name,
        dataFormat: 'svg',
        assetId: id,
        md5ext: `${id}.svg`,
        rotationCenterX: 0,
        rotationCenterY: 0,
    };
}

/**
 * A bitmap costume whose bytes live at `<assetId>.png` in the archive.
 *
 * The `dataFormat` must match the entry the archive actually carries: scratch-vm's
 * `deserializeCostume` looks up `${assetId}.${dataFormat}`, and an entry that nothing references
 * is never extracted — which would make a decompression-bomb fixture a no-op.
 */
export function bitmapCostume(name, id, {resolution = 1, centerX = 0, centerY = 0} = {}) {
    return {
        name,
        dataFormat: 'png',
        assetId: id,
        md5ext: `${id}.png`,
        bitmapResolution: resolution,
        rotationCenterX: centerX,
        rotationCenterY: centerY,
    };
}


/** FNV-1a over a string, for deterministic-but-varying blocks and names. */
export function hash(text) {
    let h = 0x811c9dc5;
    for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193) >>> 0;
    return h;
}

/**
 * A single stack of `count` blocks: `event_whenflagclicked` followed by `motion_movesteps`,
 * linked through `next` in both directions. Ids are `b<style>-<index>`.
 *
 * @param {number} count total blocks including the hat
 * @param {string} style id prefix, so two stacks in one target never collide
 */
export function linearStack(count, style) {
    const blocks = {};
    const ids = Array.from({length: count}, (_, i) => `b${style}-${i}`);
    for (let i = 0; i < count; i++) {
        const id = ids[i];
        const head = i === 0;
        blocks[id] = {
            opcode: head ? 'event_whenflagclicked' : 'motion_movesteps',
            next: i + 1 < count ? ids[i + 1] : null,
            parent: i > 0 ? ids[i - 1] : null,
            inputs: head ? {} : {STEPS: [1, [4, '10']]},
            fields: head ? {} : {},
            shadow: false,
            topLevel: head,
            ...(head ? {x: 48, y: 48} : {}),
        };
    }
    return blocks;
}


/**
 * A `count`-deep nest of `control_if` C-blocks, each holding the next one in its `SUBSTACK`
 * input. `depth` 10 000 is far past anything Scratch's editor draws.
 *
 * C-blocks terminate with `null`, so the stack is `count + 1` blocks deep for `count` levels.
 */
export function deepCBloops(count, style) {
    const blocks = {};
    const hat = `b${style}-hat`;
    blocks[hat] = {
        opcode: 'event_whenflagclicked',
        next: `b${style}-0`,
        parent: null,
        inputs: {},
        fields: {},
        shadow: false,
        topLevel: true,
        x: 48,
        y: 48,
    };
    for (let i = 0; i < count; i++) {
        const id = `b${style}-${i}`;
        blocks[id] = {
            opcode: 'control_if',
            next: i + 1 < count ? `b${style}-${i + 1}` : null,
            parent: i === 0 ? hat : `b${style}-${i - 1}`,
            inputs: {
                CONDITION: [2, `b${style}-cond-${i}`],
                SUBSTACK: [2, `b${style}-sub-${i}`],
            },
            fields: {},
            shadow: false,
            topLevel: false,
        };
        blocks[`b${style}-cond-${i}`] = {
            opcode: 'operator_equals',
            next: null,
            parent: id,
            inputs: {OPERAND1: [1, [10, 'a']], OPERAND2: [1, [10, 'a']]},
            fields: {},
            shadow: true,
            topLevel: false,
        };
        // The SUBSTACK chains, not the `next` link, is what makes the depth adversarial.
        blocks[`b${style}-sub-${i}`] = {
            opcode: 'control_wait',
            next: null,
            parent: id,
            inputs: {DURATION: [1, [5, '1']]},
            fields: {},
            shadow: false,
            topLevel: false,
        };
    }
    return blocks;
}

/**
 * A `count`-deep reporter nest: `operator_add` whose `NUM1` is the next `operator_add`, ending in
 * a literal. This is the shape that makes recursive block rendering / evaluation overflow.
 */
export function deepReporters(count, style) {
    const blocks = {};
    const hat = `b${style}-hat`;
    blocks[hat] = {
        opcode: 'event_whenflagclicked',
        next: `b${style}-set`,
        parent: null,
        inputs: {},
        fields: {},
        shadow: false,
        topLevel: true,
        x: 48,
        y: 48,
    };
    for (let i = 0; i < count; i++) {
        const id = `b${style}-r-${i}`;
        blocks[id] = {
            opcode: 'operator_add',
            next: null,
            parent: i === 0 ? `b${style}-set` : `b${style}-r-${i - 1}`,
            inputs: {
                NUM1: i + 1 < count ? [3, `b${style}-r-${i + 1}`, [4, '0']] : [1, [4, '1']],
                NUM2: [1, [4, '1']],
            },
            fields: {},
            shadow: true,
            topLevel: false,
        };
    }
    blocks[`b${style}-set`] = {
        opcode: 'data_setvariableto',
        next: null,
        parent: hat,
        inputs: {VALUE: [3, `b${style}-r-0`, [10, '0']]},
        fields: {VARIABLE: ['counter', `${style}-var`]},
        shadow: false,
        topLevel: false,
    };
    return blocks;
}

