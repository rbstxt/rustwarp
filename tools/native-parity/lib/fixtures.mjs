// Fixture projects for the native stage parity job.
//
// Every fixture is a complete `.sb3` whose green-flag script leaves the stage in the frame to
// capture. Fixtures avoid clocks, random numbers and time-based drift so both renderers see
// identical VM state:
//   - sprite transforms, size, direction and layer order are baked into project.json,
//   - graphic effects, pen strokes and say/think bubbles are applied by a fixed script,
//   - the runner steps the VM a fixed number of ticks and then renders.
//
// Coverage (docs/native.md checklist "verify the GPU stage and bubbles against TurboWarp"):
// bitmap and vector costumes, the three rotation styles, scale, rotation, layering, all seven
// graphic effects, ghost, pen lines/stamps/clear, say and think bubbles with short, wrapping,
// empty and CJK text, and a project with a visible monitor (monitors are not on the stage canvas).

import {
    goTo,
    makePngBuffer,
    pngCostume,
    sb3Buffer,
    setPenColor,
    spriteTarget,
    stageTarget,
    svgCostume,
    text,
} from './sb3.mjs';

// ---------------------------------------------------------------------------
// Blocks
// ---------------------------------------------------------------------------

/** Build a flat script: a green-flag hat plus a chain, returning the `blocks` object. */
function script(steps) {
    const blocks = {};
    blocks.hat = {
        opcode: 'event_whenflagclicked',
        next: steps.length ? 'b0' : null,
        parent: null,
        inputs: {},
        fields: {},
        shadow: false,
        topLevel: true,
        x: 0,
        y: 0,
    };
    steps.forEach((step, index) => {
        blocks[`b${index}`] = {
            opcode: step.opcode,
            next: index + 1 < steps.length ? `b${index + 1}` : null,
            parent: index === 0 ? 'hat' : `b${index - 1}`,
            inputs: step.inputs ?? {},
            fields: step.fields ?? {},
            shadow: false,
            topLevel: false,
        };
    });
    return blocks;
}

const show = { opcode: 'looks_show' };
const hide = { opcode: 'looks_hide' };
const penDown = { opcode: 'pen_penDown' };
const penUp = { opcode: 'pen_penUp' };
const penClear = { opcode: 'pen_clear' };
const stamp = { opcode: 'pen_stamp' };

const setSize = size => ({ opcode: 'looks_setsizeto', inputs: { SIZE: text(size) } });
const pointIn = direction => ({
    opcode: 'motion_pointindirection',
    inputs: { DIRECTION: text(direction) },
});
const setEffect = (effect, value) => ({
    opcode: 'looks_seteffectto',
    inputs: { VALUE: text(value) },
    fields: { EFFECT: [effect, null] },
});
const say = message => ({ opcode: 'looks_say', inputs: { MESSAGE: text(message) } });
const think = message => ({ opcode: 'looks_think', inputs: { MESSAGE: text(message) } });

// ---------------------------------------------------------------------------
// Costumes
// ---------------------------------------------------------------------------

/** 32×32 bitmap costume: four colour quadrants with a one-pixel dark border. */
function quadPng() {
    const size = 32;
    return makePngBuffer(size, size, (x, y) => {
        if (x === 0 || y === 0 || x === size - 1 || y === size - 1) return [20, 20, 30];
        if (x < size / 2 && y < size / 2) return [220, 30, 40];
        if (x >= size / 2 && y < size / 2) return [30, 90, 220];
        if (x < size / 2) return [250, 200, 40];
        return [40, 170, 90];
    });
}

/** Circular bitmap costume with transparent corners, so alpha blending is exercised. */
function circlePng(size = 48) {
    const r = size / 2;
    return makePngBuffer(size, size, (x, y) => {
        const dx = x + 0.5 - r;
        const dy = y + 0.5 - r;
        const d = Math.sqrt(dx * dx + dy * dy);
        if (d > r) return [0, 0, 0, 0];
        const shade = Math.round(90 + 120 * (1 - d / r));
        return [30, shade, 200];
    });
}

/** Vector costume: a notched square with a circle, a rectangle and a triangle cut in. */
const NOTCHED_SVG =
    '<svg xmlns="http://www.w3.org/2000/svg" width="60" height="60" viewBox="0 0 60 60">' +
    '<path d="M4 4 H56 V34 L34 34 L34 56 H4 Z" fill="#2f6fd0"/>' +
    '<circle cx="18" cy="18" r="9" fill="#f2c14e"/>' +
    '<rect x="38" y="6" width="16" height="16" fill="#d0452f"/>' +
    '<path d="M6 44 L18 44 L12 54 Z" fill="#2f9d5b"/>' +
    '</svg>';

/** Vector costume with a hole and a star, to exercise anti-aliased curves and holes. */
const RING_SVG =
    '<svg xmlns="http://www.w3.org/2000/svg" width="72" height="72" viewBox="0 0 72 72">' +
    '<circle cx="36" cy="36" r="34" fill="#8037b5"/>' +
    '<circle cx="36" cy="36" r="20" fill="#ffffff"/>' +
    '<path d="M36 8 L44 32 L68 32 L48 46 L56 68 L36 54 L16 68 L24 46 L4 32 L28 32 Z" ' +
    'fill="#f5b301"/></svg>';

/** Registers each costume lazily, so a fixture only embeds the assets it references. */
function costumes(assets) {
    const factories = {
        quad: () =>
            pngCostume(assets, {
                name: 'quad',
                png: quadPng(),
                resolution: 1,
                centerX: 16,
                centerY: 16,
            }),
        circle: () =>
            pngCostume(assets, {
                name: 'circle',
                png: circlePng(),
                resolution: 1,
                centerX: 24,
                centerY: 24,
            }),
        notched: () =>
            svgCostume(assets, {
                name: 'notched',
                svg: NOTCHED_SVG,
                centerX: 30,
                centerY: 30,
            }),
        ring: () =>
            svgCostume(assets, {
                name: 'ring',
                svg: RING_SVG,
                centerX: 36,
                centerY: 36,
            }),
    };
    const cache = new Map();
    return new Proxy(
        {},
        {
            get(_target, key) {
                const factory = factories[key];
                if (!factory) return undefined;
                if (!cache.has(key)) cache.set(key, factory());
                return cache.get(key);
            },
        }
    );
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/** Bitmap costumes with all three rotation styles, several scales, and overlapping layering. */
function bitmapLayering() {
    const assets = new Map();
    const { quad, circle } = costumes(assets);
    const targets = [
        stageTarget(assets),
        spriteTarget({
            name: 'Tilted',
            costume: quad,
            x: -140,
            y: 60,
            size: 200,
            direction: 120,
            rotationStyle: 'all around',
            layerOrder: 1,
        }),
        spriteTarget({
            name: 'Flipped',
            costume: circle,
            x: 0,
            y: 80,
            size: 150,
            direction: 135,
            rotationStyle: 'left-right',
            layerOrder: 2,
        }),
        spriteTarget({
            name: 'Fixed',
            costume: quad,
            x: 150,
            y: 40,
            size: 175,
            direction: 45,
            rotationStyle: "don't rotate",
            layerOrder: 3,
        }),
        spriteTarget({
            name: 'Half',
            costume: circle,
            x: -30,
            y: -120,
            size: 63,
            direction: 180,
            rotationStyle: 'all around',
            layerOrder: 4,
        }),
        spriteTarget({
            name: 'Under',
            costume: quad,
            x: 40,
            y: -40,
            size: 250,
            layerOrder: 5,
        }),
        spriteTarget({
            name: 'Over',
            costume: circle,
            x: 60,
            y: -20,
            size: 180,
            layerOrder: 6,
        }),
    ];
    return { targets, assets };
}

/** Vector costumes, including a 45° rotation that forces linear sampling. */
function vectorLayering() {
    const assets = new Map();
    const { notched, ring } = costumes(assets);
    const targets = [
        stageTarget(assets),
        spriteTarget({
            name: 'VecTilted',
            costume: notched,
            x: -140,
            y: 60,
            size: 200,
            direction: 110,
            rotationStyle: 'all around',
            layerOrder: 1,
        }),
        spriteTarget({
            name: 'VecFlipped',
            costume: ring,
            x: 10,
            y: 90,
            size: 140,
            direction: 150,
            rotationStyle: 'left-right',
            layerOrder: 2,
        }),
        spriteTarget({
            name: 'VecFixed',
            costume: notched,
            x: 150,
            y: 30,
            size: 160,
            direction: 25,
            rotationStyle: "don't rotate",
            layerOrder: 3,
        }),
        spriteTarget({
            name: 'VecDiagonal',
            costume: ring,
            x: -20,
            y: -110,
            size: 120,
            direction: 45,
            layerOrder: 4,
        }),
        spriteTarget({
            name: 'VecUnder',
            costume: notched,
            x: 60,
            y: -50,
            size: 220,
            layerOrder: 5,
        }),
        spriteTarget({
            name: 'VecOver',
            costume: ring,
            x: 80,
            y: -30,
            size: 150,
            layerOrder: 6,
        }),
    ];
    return { targets, assets };
}

/** Four sprites in a row, each with one value of `effect`; the full set of seven is covered. */
function effectFixture(effect, values) {
    const assets = new Map();
    const { quad } = costumes(assets);
    const columns = [-165, -55, 55, 165];
    const targets = [stageTarget(assets)];
    values.forEach((value, index) => {
        const sprite = spriteTarget({
            name: `Effect${index}`,
            costume: quad,
            x: columns[index],
            y: index % 2 === 0 ? 60 : -60,
            size: 300,
            layerOrder: index + 1,
        });
        sprite.blocks = script([show, setSize(sprite.size), setEffect(effect, value)]);
        targets.push(sprite);
    });
    return { targets, assets };
}

/** A hidden painter that draws with the pen; `target.costume` stays visible for stamping. */
function penFixture({ steps, size, colorHex }) {
    const assets = new Map();
    const { quad } = costumes(assets);
    const painter = spriteTarget({
        name: 'Painter',
        costume: quad,
        x: 0,
        y: 0,
        size: 60,
        layerOrder: 1,
    });
    painter.blocks = script([
        hide,
        penClear,
        setPenColor(colorHex),
        { opcode: 'pen_setPenSizeTo', inputs: { SIZE: text(size) } },
        ...steps,
    ]);
    return { targets: [stageTarget(assets), painter], assets, extensions: ['pen'] };
}

function bubbleFixture({ kind, message, name }) {
    const assets = new Map();
    const { quad } = costumes(assets);
    const talker = spriteTarget({
        name,
        costume: quad,
        x: 0,
        y: 0,
        size: 100,
        layerOrder: 1,
    });
    talker.blocks = script([show, kind === 'think' ? think(message) : say(message)]);
    return { targets: [stageTarget(assets), talker], assets };
}

/** A visible variable monitor over the stage: the stage canvas must not include it. */
function monitorFixture() {
    const assets = new Map();
    const { quad } = costumes(assets);
    const stage = stageTarget(assets, { variables: { 'score-var': ['score', 7] } });
    stage.blocks = script([]);
    const sprite = spriteTarget({
        name: 'Visible',
        costume: quad,
        x: 0,
        y: 0,
        size: 300,
        layerOrder: 1,
    });
    sprite.blocks = script([show]);
    return {
        targets: [stage, sprite],
        assets,
        monitors: [
            {
                id: 'score-var',
                mode: 'default',
                opcode: 'data_variable',
                params: { VARIABLE: 'score' },
                spriteName: null,
                value: 7,
                width: 0,
                height: 0,
                x: 40,
                y: 40,
                visible: true,
                sliderMin: 0,
                sliderMax: 100,
                isDiscrete: true,
            },
        ],
    };
}

const LONG_TEXT =
    'The quick brown fox jumps over the lazy dog, and then it keeps running past the ' +
    'sleeping cat while the stage renders every glyph at the same scale as TurboWarp.';

const CJK_TEXT = 'こんにちは世界。スクラッチのステージで日本語のふきだしを表示します。';

const LINE_STEPS = [
    goTo(-200, 0),
    penDown,
    goTo(200, 0),
    goTo(200, 120),
    goTo(-200, 120),
    penUp,
    goTo(0, -160),
    penDown,
    goTo(0, 160),
    goTo(160, -160),
    penUp,
];

export const FIXTURES = [
    { id: 'bitmap-layering', steps: 3, build: bitmapLayering },
    { id: 'vector-layering', steps: 3, build: vectorLayering },
    { id: 'effect-color', steps: 3, build: () => effectFixture('COLOR', [25, 50, 100, 200]) },
    { id: 'effect-fisheye', steps: 3, build: () => effectFixture('FISHEYE', [40, 100, 200, 400]) },
    { id: 'effect-whirl', steps: 3, build: () => effectFixture('WHIRL', [30, 90, 180, 360]) },
    { id: 'effect-pixelate', steps: 3, build: () => effectFixture('PIXELATE', [20, 50, 100, 200]) },
    { id: 'effect-mosaic', steps: 3, build: () => effectFixture('MOSAIC', [10, 30, 60, 100]) },
    { id: 'effect-brightness', steps: 3, build: () => effectFixture('BRIGHTNESS', [-50, -20, 20, 60]) },
    { id: 'effect-ghost', steps: 3, build: () => effectFixture('GHOST', [20, 40, 70, 95]) },
    {
        id: 'pen-lines',
        steps: 3,
        build: () => penFixture({ steps: LINE_STEPS, size: 8, colorHex: '#1e63c8' }),
    },
    {
        id: 'pen-thin-lines',
        steps: 3,
        build: () => penFixture({ steps: LINE_STEPS, size: 1, colorHex: '#1e63c8' }),
    },
    {
        id: 'pen-stamps',
        steps: 3,
        build: () =>
            penFixture({
                steps: [
                    goTo(-160, 80),
                    stamp,
                    goTo(-60, -60),
                    pointIn(30),
                    stamp,
                    goTo(60, 60),
                    setSize(200),
                    stamp,
                    goTo(160, -80),
                    setSize(50),
                    stamp,
                ],
                size: 4,
                colorHex: '#000000',
            }),
    },
    {
        id: 'pen-clear',
        steps: 3,
        build: () =>
            penFixture({
                steps: [
                    // Draw a large zig-zag, erase it, then leave one visible horizontal stroke.
                    goTo(-200, -150),
                    penDown,
                    goTo(200, 150),
                    goTo(-200, 150),
                    goTo(200, -150),
                    penUp,
                    penClear,
                    setPenColor('#c81e3c'),
                    goTo(-180, 0),
                    penDown,
                    goTo(180, 0),
                    penUp,
                ],
                size: 10,
                colorHex: '#1e63c8',
            }),
    },
    {
        id: 'bubble-say-short',
        steps: 3,
        build: () => bubbleFixture({ kind: 'say', message: 'Hello!', name: 'Talker' }),
    },
    {
        id: 'bubble-say-long',
        steps: 3,
        build: () => bubbleFixture({ kind: 'say', message: LONG_TEXT, name: 'Talker' }),
    },
    {
        id: 'bubble-say-empty',
        steps: 3,
        build: () => bubbleFixture({ kind: 'say', message: '', name: 'Talker' }),
    },
    {
        // A single space is not blank (`src/blocks/scratch3_looks.js:224`), so this is the
        // smallest bubble the reference actually draws: it isolates the body geometry from the
        // glyphs.
        id: 'bubble-say-space',
        steps: 3,
        build: () => bubbleFixture({ kind: 'say', message: ' ', name: 'Talker' }),
    },
    {
        id: 'bubble-say-cjk',
        steps: 3,
        build: () => bubbleFixture({ kind: 'say', message: CJK_TEXT, name: 'Talker' }),
    },
    {
        id: 'bubble-think-short',
        steps: 3,
        build: () => bubbleFixture({ kind: 'think', message: 'Hmm...', name: 'Thinker' }),
    },
    {
        id: 'bubble-think-long',
        steps: 3,
        build: () => bubbleFixture({ kind: 'think', message: LONG_TEXT, name: 'Thinker' }),
    },
    {
        id: 'bubble-think-cjk',
        steps: 3,
        build: () => bubbleFixture({ kind: 'think', message: CJK_TEXT, name: 'Thinker' }),
    },
    { id: 'monitor-not-on-stage', steps: 3, build: monitorFixture },
];

/** Build the `.sb3` archive for a fixture. */
export function buildFixture(fixture) {
    const { targets, assets, extensions = [], monitors = [] } = fixture.build();
    return sb3Buffer(targets, assets, { extensions, monitors });
}
