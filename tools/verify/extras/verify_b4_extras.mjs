#!/usr/bin/env node
// Standalone, deterministic Playwright verification harness for Batch 4 extra fixes
// beyond `verify_batches.mjs --suite=batch4`.
//
// Usage:
//   node verify_b4_extras.mjs [--build-dir=...] [--ref-build-dir=...] [--out=report.json] [--check=id1,id2]

import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { withStaticSite } from '../../pixeldiff/static-site.mjs';
import {
    capturePngSafe,
    DEFAULT_BUILD_DIR,
    DEFAULT_OUT_DIR,
    DEFAULT_REF_BUILD_DIR,
    PNG,
    chromium,
    getChromiumLaunchOptions,
} from '../helpers.mjs';

const VIEWPORT = { width: 1280, height: 720 };
const PAINT_CLIP = { x: 294, y: 238, w: 465, h: 393 };
// Check 3a only inspects the paint canvas and the Advanced Settings header pixel
// (640,125). Capturing that 540x540 crop instead of the full 1280x720 surface keeps the
// SwiftShader readback small enough that the selected-shape stall (Verify 46147554222)
// no longer hits the 15s capture timeout.
const CHECK3_CLIP = { x: 240, y: 92, w: 540, h: 540 };

function parseCliArgs(argv) {
    const args = {
        buildDir: DEFAULT_BUILD_DIR,
        refBuildDir: DEFAULT_REF_BUILD_DIR,
        noRef: false,
        outPath: null,
        artifactsDir: join(DEFAULT_OUT_DIR, 'b4-extras/artifacts'),
        checks: null,
    };
    for (const arg of argv.slice(2)) {
        if (arg.startsWith('--build-dir=')) args.buildDir = resolve(arg.slice('--build-dir='.length));
        else if (arg.startsWith('--ref-build-dir=')) args.refBuildDir = resolve(arg.slice('--ref-build-dir='.length));
        else if (arg === '--no-ref') args.noRef = true;
        else if (arg.startsWith('--out=')) args.outPath = resolve(arg.slice('--out='.length));
        else if (arg.startsWith('--artifacts-dir=')) args.artifactsDir = resolve(arg.slice('--artifacts-dir='.length));
        else if (arg.startsWith('--check=')) args.checks = arg.slice('--check='.length).split(',').filter(Boolean);
    }
    return args;
}

// ---------------------------------------------------------------------------
// Minimal deterministic ZIP (STORE) + PNG + SB3 fixture builders (zero extra deps)
// ---------------------------------------------------------------------------

const CRC32_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
        let c = i;
        for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
        t[i] = c >>> 0;
    }
    return t;
})();

function crc32(buf) {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
}

function buildZipStore(entries) {
    const locals = [];
    const centrals = [];
    let offset = 0;
    for (const { name, data } of entries) {
        const nameBuf = Buffer.from(name, 'utf8');
        const dataBuf = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
        const crc = crc32(dataBuf);

        const local = Buffer.alloc(30 + nameBuf.length);
        local.writeUInt32LE(0x04034b50, 0);
        local.writeUInt16LE(20, 4);
        local.writeUInt16LE(0, 6);
        local.writeUInt16LE(0, 8); // STORE
        local.writeUInt16LE(0, 10);
        local.writeUInt16LE(0, 12);
        local.writeUInt32LE(crc, 14);
        local.writeUInt32LE(dataBuf.length, 18);
        local.writeUInt32LE(dataBuf.length, 22);
        local.writeUInt16LE(nameBuf.length, 26);
        local.writeUInt16LE(0, 28);
        nameBuf.copy(local, 30);

        const central = Buffer.alloc(46 + nameBuf.length);
        central.writeUInt32LE(0x02014b50, 0);
        central.writeUInt16LE(20, 4);
        central.writeUInt16LE(20, 6);
        central.writeUInt16LE(0, 8);
        central.writeUInt16LE(0, 10);
        central.writeUInt16LE(0, 12);
        central.writeUInt16LE(0, 14);
        central.writeUInt32LE(crc, 16);
        central.writeUInt32LE(dataBuf.length, 20);
        central.writeUInt32LE(dataBuf.length, 24);
        central.writeUInt16LE(nameBuf.length, 28);
        central.writeUInt16LE(0, 30);
        central.writeUInt16LE(0, 32);
        central.writeUInt16LE(0, 34);
        central.writeUInt16LE(0, 36);
        central.writeUInt32LE(0, 38);
        central.writeUInt32LE(offset, 42);
        nameBuf.copy(central, 46);

        locals.push(local, dataBuf);
        centrals.push(central);
        offset += local.length + dataBuf.length;
    }
    const centralBuf = Buffer.concat(centrals);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(0, 4);
    eocd.writeUInt16LE(0, 6);
    eocd.writeUInt16LE(entries.length, 8);
    eocd.writeUInt16LE(entries.length, 10);
    eocd.writeUInt32LE(centralBuf.length, 12);
    eocd.writeUInt32LE(offset, 16);
    eocd.writeUInt16LE(0, 20);
    return Buffer.concat([...locals, centralBuf, eocd]);
}

function md5Hex(buf) {
    return createHash('md5').update(buf).digest('hex');
}

function makePngBuffer(width, height, pixelFn) {
    const png = new PNG({ width, height });
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const [r, g, b, a = 255] = pixelFn(x, y, width, height);
            const idx = (y * width + x) * 4;
            png.data[idx] = r;
            png.data[idx + 1] = g;
            png.data[idx + 2] = b;
            png.data[idx + 3] = a;
        }
    }
    return PNG.sync.write(png);
}

function svgCostumeAsset(name, svgText, rotationCenterX, rotationCenterY) {
    const data = Buffer.from(svgText, 'utf8');
    const assetId = md5Hex(data);
    return {
        meta: {
            name,
            dataFormat: 'svg',
            assetId,
            md5ext: `${assetId}.svg`,
            rotationCenterX,
            rotationCenterY,
        },
        entry: { name: `${assetId}.svg`, data },
    };
}

function buildSb3Buffer(projectJson, assetEntries) {
    const dedup = new Map();
    for (const e of assetEntries) dedup.set(e.name, e.data);
    const entries = [
        { name: 'project.json', data: Buffer.from(JSON.stringify(projectJson), 'utf8') },
        ...[...dedup.entries()].map(([name, data]) => ({ name, data })),
    ];
    return buildZipStore(entries);
}

// ---------------------------------------------------------------------------
// Fixture 1: DPR 2 raw-svg-blob (viewBox="0 0 100 100", no width/height, <g transform>)
// ---------------------------------------------------------------------------
function buildDpr2RawSvgSb3() {
    const blankStage = svgCostumeAsset(
        'backdrop1',
        '<svg xmlns="http://www.w3.org/2000/svg" width="480" height="360" viewBox="0 0 480 360"><rect width="480" height="360" fill="#ffffff"/></svg>',
        240,
        180
    );

    // 10x10 crisp pixel art PNG: left 5 cols red (#ff0000), right 5 cols blue (#0000ff),
    // plus crisp yellow & green squares so pixelated vs bilinear blur is starkly visible.
    const png10 = makePngBuffer(10, 10, (x, y) => {
        if (x >= 1 && x <= 3 && y >= 1 && y <= 3) return [255, 255, 0, 255];
        if (x >= 6 && x <= 8 && y >= 6 && y <= 8) return [0, 255, 0, 255];
        return x < 5 ? [255, 0, 0, 255] : [0, 0, 255, 255];
    });
    const pngUri = `data:image/png;base64,${png10.toString('base64')}`;

    // Deliberately omit width/height on <svg> and wrap <image> in <g transform="...">
    // so fast-svg-skin takes the `raw-svg-blob` path.
    const rawSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><g transform="translate(0, 0)"><image x="0" y="0" width="100" height="100" href="${pngUri}"/></g></svg>`;
    const targetCostume = svgCostumeAsset('rawImage', rawSvg, 50, 50);

    const probeSvg = '<svg xmlns="http://www.w3.org/2000/svg" width="6" height="6" viewBox="0 0 6 6"><rect x="0" y="0" width="6" height="6" fill="#00aa00"/></svg>';
    const probeCostume = svgCostumeAsset('probeDot', probeSvg, 3, 3);

    const project = {
        targets: [
            {
                isStage: true,
                name: 'Stage',
                variables: {
                    var_blue: ['touchedRightBlue', 'unset'],
                    var_red: ['touchedLeftRed', 'unset'],
                    var_done: ['probeDone', 0],
                },
                lists: {},
                broadcasts: {},
                blocks: {},
                comments: {},
                currentCostume: 0,
                costumes: [blankStage.meta],
                sounds: [],
                volume: 100,
                layerOrder: 0,
                tempo: 60,
                videoTransparency: 50,
                videoState: 'on',
                textToSpeechLanguage: null,
            },
            {
                isStage: false,
                name: 'ArtSprite',
                variables: {},
                lists: {},
                broadcasts: {},
                blocks: {},
                comments: {},
                currentCostume: 0,
                costumes: [targetCostume.meta],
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
            },
            {
                isStage: false,
                name: 'Probe',
                variables: {},
                lists: {},
                broadcasts: {},
                blocks: {
                    hat: {
                        opcode: 'event_whenflagclicked',
                        next: 'show1',
                        parent: null,
                        inputs: {},
                        fields: {},
                        shadow: false,
                        topLevel: true,
                        x: 20,
                        y: 20,
                    },
                    show1: {
                        opcode: 'looks_show',
                        next: 'goto1',
                        parent: 'hat',
                        inputs: {},
                        fields: {},
                        shadow: false,
                        topLevel: false,
                    },
                    goto1: {
                        opcode: 'motion_gotoxy',
                        next: 'setBlue',
                        parent: 'show1',
                        inputs: {
                            X: [1, [4, '25']],
                            Y: [1, [4, '25']], // right-top blue region (away from green square at y=6..8)
                        },
                        fields: {},
                        shadow: false,
                        topLevel: false,
                    },
                    setBlue: {
                        opcode: 'data_setvariableto',
                        next: 'setRed',
                        parent: 'goto1',
                        inputs: { VALUE: [3, 'touchBlue', [10, '0']] },
                        fields: { VARIABLE: ['touchedRightBlue', 'var_blue'] },
                        shadow: false,
                        topLevel: false,
                    },
                    touchBlue: {
                        opcode: 'sensing_touchingcolor',
                        next: null,
                        parent: 'setBlue',
                        inputs: { COLOR: [1, [9, '#0000ff']] },
                        fields: {},
                        shadow: false,
                        topLevel: false,
                    },
                    setRed: {
                        opcode: 'data_setvariableto',
                        next: 'hide1',
                        parent: 'setBlue',
                        inputs: { VALUE: [3, 'touchRed', [10, '0']] },
                        fields: { VARIABLE: ['touchedLeftRed', 'var_red'] },
                        shadow: false,
                        topLevel: false,
                    },
                    touchRed: {
                        opcode: 'sensing_touchingcolor',
                        next: null,
                        parent: 'setRed',
                        inputs: { COLOR: [1, [9, '#ff0000']] },
                        fields: {},
                        shadow: false,
                        topLevel: false,
                    },
                    hide1: {
                        opcode: 'looks_hide',
                        next: 'setDone',
                        parent: 'setRed',
                        inputs: {},
                        fields: {},
                        shadow: false,
                        topLevel: false,
                    },
                    setDone: {
                        opcode: 'data_setvariableto',
                        next: null,
                        parent: 'hide1',
                        inputs: { VALUE: [1, [10, '1']] },
                        fields: { VARIABLE: ['probeDone', 'var_done'] },
                        shadow: false,
                        topLevel: false,
                    },
                },
                comments: {},
                currentCostume: 0,
                costumes: [probeCostume.meta],
                sounds: [],
                volume: 100,
                layerOrder: 2,
                visible: true,
                x: 25,
                y: 25,
                size: 100,
                direction: 90,
                draggable: false,
                rotationStyle: 'all around',
            },
        ],
        monitors: [],
        extensions: [],
        meta: { semver: '3.0.0', vm: '0.2.0', agent: 'rustwarp-verify' },
    };

    return buildSb3Buffer(project, [blankStage.entry, targetCostume.entry, probeCostume.entry]);
}

// ---------------------------------------------------------------------------
// Fixture 2: Frame-0 pen_stamp with 9 scaled embedded-<image> SVG costumes
// (30x30 PNG inside 60x60 viewBox -> direct-data-uri triggers fallbackToOrigSetSVG)
// ---------------------------------------------------------------------------
const STAMP_CELLS = [
    { name: 'c0', sx: -120, sy: 90, rgb: [230, 25, 75] },
    { name: 'c1', sx: 0, sy: 90, rgb: [60, 180, 75] },
    { name: 'c2', sx: 120, sy: 90, rgb: [67, 99, 216] },
    { name: 'c3', sx: -120, sy: 0, rgb: [245, 130, 49] },
    { name: 'c4', sx: 0, sy: 0, rgb: [145, 30, 180] },
    { name: 'c5', sx: 120, sy: 0, rgb: [66, 212, 244] },
    { name: 'c6', sx: -120, sy: -90, rgb: [240, 50, 230] },
    { name: 'c7', sx: 0, sy: -90, rgb: [191, 239, 69] },
    { name: 'c8', sx: 120, sy: -90, rgb: [128, 0, 0] },
];

function buildPenStampRaceSb3() {
    const blankStage = svgCostumeAsset(
        'backdrop1',
        '<svg xmlns="http://www.w3.org/2000/svg" width="480" height="360" viewBox="0 0 480 360"><rect width="480" height="360" fill="#ffffff"/></svg>',
        240,
        180
    );

    const costumeAssets = STAMP_CELLS.map(cell => {
        const png30 = makePngBuffer(30, 30, () => [...cell.rgb, 255]);
        const uri = `data:image/png;base64,${png30.toString('base64')}`;
        // 30x30 natural PNG inside 60x60 viewBox with matching <image x="0" y="0" width="60" height="60">
        // -> fast-svg-skin matches direct-data-uri, then onload detects naturalWidth(30) !== 60 and falls back.
        const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 60 60" width="60" height="60"><image x="0" y="0" width="60" height="60" href="${uri}"/></svg>`;
        return svgCostumeAsset(cell.name, svg, 30, 30);
    });

    // Build flat atomic Frame-0 chain: clear -> for 0..8 (goto, switchCostume, stamp) -> hide -> set stampsDone=1
    const blocks = {
        hat: {
            opcode: 'event_whenflagclicked',
            next: 'clear0',
            parent: null,
            inputs: {},
            fields: {},
            shadow: false,
            topLevel: true,
            x: 20,
            y: 20,
        },
        clear0: {
            opcode: 'pen_clear',
            next: 'goto_0',
            parent: 'hat',
            inputs: {},
            fields: {},
            shadow: false,
            topLevel: false,
        },
    };

    let prev = 'clear0';
    for (let i = 0; i < STAMP_CELLS.length; i++) {
        const cell = STAMP_CELLS[i];
        const gId = `goto_${i}`;
        const swId = `sw_${i}`;
        const swMenuId = `swm_${i}`;
        const stId = `st_${i}`;
        const nextId = i + 1 < STAMP_CELLS.length ? `goto_${i + 1}` : 'hide_end';

        blocks[gId] = {
            opcode: 'motion_gotoxy',
            next: swId,
            parent: prev,
            inputs: {
                X: [1, [4, String(cell.sx)]],
                Y: [1, [4, String(cell.sy)]],
            },
            fields: {},
            shadow: false,
            topLevel: false,
        };
        blocks[swId] = {
            opcode: 'looks_switchcostumeto',
            next: stId,
            parent: gId,
            inputs: { COSTUME: [1, swMenuId] },
            fields: {},
            shadow: false,
            topLevel: false,
        };
        blocks[swMenuId] = {
            opcode: 'looks_costume',
            next: null,
            parent: swId,
            inputs: {},
            fields: { COSTUME: [cell.name, null] },
            shadow: true,
            topLevel: false,
        };
        blocks[stId] = {
            opcode: 'pen_stamp',
            next: nextId,
            parent: swId,
            inputs: {},
            fields: {},
            shadow: false,
            topLevel: false,
        };
        prev = stId;
    }

    blocks.hide_end = {
        opcode: 'looks_hide',
        next: 'done_var',
        parent: prev,
        inputs: {},
        fields: {},
        shadow: false,
        topLevel: false,
    };
    blocks.done_var = {
        opcode: 'data_setvariableto',
        next: null,
        parent: 'hide_end',
        inputs: { VALUE: [1, [10, '1']] },
        fields: { VARIABLE: ['stampsDone', 'var_stamps_done'] },
        shadow: false,
        topLevel: false,
    };

    const project = {
        targets: [
            {
                isStage: true,
                name: 'Stage',
                variables: { var_stamps_done: ['stampsDone', 0] },
                lists: {},
                broadcasts: {},
                blocks: {},
                comments: {},
                currentCostume: 0,
                costumes: [blankStage.meta],
                sounds: [],
                volume: 100,
                layerOrder: 0,
                tempo: 60,
                videoTransparency: 50,
                videoState: 'on',
                textToSpeechLanguage: null,
            },
            {
                isStage: false,
                name: 'Stamper',
                variables: {},
                lists: {},
                broadcasts: {},
                blocks,
                comments: {},
                currentCostume: 0,
                costumes: costumeAssets.map(c => c.meta),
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
            },
        ],
        monitors: [],
        extensions: ['pen'],
        meta: { semver: '3.0.0', vm: '0.2.0', agent: 'rustwarp-verify' },
    };

    return buildSb3Buffer(project, [blankStage.entry, ...costumeAssets.map(c => c.entry)]);
}

// ---------------------------------------------------------------------------
// Fixture 3: Minimal project with blocks + variable (for find-bar modal test)
// ---------------------------------------------------------------------------
function buildFindBarTestSb3() {
    const blankStage = svgCostumeAsset(
        'backdrop1',
        '<svg xmlns="http://www.w3.org/2000/svg" width="480" height="360" viewBox="0 0 480 360"><rect width="480" height="360" fill="#ffffff"/></svg>',
        240,
        180
    );
    const boxCostume = svgCostumeAsset(
        'box',
        '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="80" viewBox="0 0 80 80"><rect x="10" y="10" width="60" height="60" fill="#ff6600" stroke="#000000" stroke-width="2"/></svg>',
        40,
        40
    );
    const project = {
        targets: [
            {
                isStage: true,
                name: 'Stage',
                variables: { v1: ['alphaScore', 0] },
                lists: {},
                broadcasts: { b1: 'helloEvent' },
                blocks: {},
                comments: {},
                currentCostume: 0,
                costumes: [blankStage.meta],
                sounds: [],
                volume: 100,
                layerOrder: 0,
                tempo: 60,
                videoTransparency: 50,
                videoState: 'on',
                textToSpeechLanguage: null,
            },
            {
                isStage: false,
                name: 'Sprite1',
                variables: {},
                lists: {},
                broadcasts: {},
                blocks: {
                    hat1: {
                        opcode: 'event_whenflagclicked',
                        next: 'move1',
                        parent: null,
                        inputs: {},
                        fields: {},
                        shadow: false,
                        topLevel: true,
                        x: 40,
                        y: 40,
                    },
                    move1: {
                        opcode: 'motion_movesteps',
                        next: null,
                        parent: 'hat1',
                        inputs: { STEPS: [1, [4, '10']] },
                        fields: {},
                        shadow: false,
                        topLevel: false,
                    },
                },
                comments: {},
                currentCostume: 0,
                costumes: [boxCostume.meta],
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
            },
        ],
        monitors: [],
        extensions: [],
        meta: { semver: '3.0.0', vm: '0.2.0', agent: 'rustwarp-verify' },
    };
    return buildSb3Buffer(project, [blankStage.entry, boxCostume.entry]);
}

// ---------------------------------------------------------------------------
// Fixture 5: Folders deep test (4 colored sprites in Hero// + 1 unfoldered Solo + 4 costumes)
// ---------------------------------------------------------------------------
function buildFoldersDeepSb3() {
    const blankStage = svgCostumeAsset(
        'backdrop1',
        '<svg xmlns="http://www.w3.org/2000/svg" width="480" height="360" viewBox="0 0 480 360"><rect width="480" height="360" fill="#ffffff"/></svg>',
        240,
        180
    );
    const solidSvg = hex =>
        `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64"><rect x="0" y="0" width="64" height="64" fill="${hex}"/></svg>`;

    const cRed = svgCostumeAsset('Pack//Walk', solidSvg('#ee1111'), 32, 32);
    const cJump = svgCostumeAsset('Pack//Jump', solidSvg('#11bb22'), 32, 32);
    const cIdle = svgCostumeAsset('Idle', solidSvg('#1144ee'), 32, 32);
    const cRun = svgCostumeAsset('Run', solidSvg('#ffaa00'), 32, 32);

    const sRed = svgCostumeAsset('red', solidSvg('#ee1111'), 32, 32);
    const sGreen = svgCostumeAsset('green', solidSvg('#11bb22'), 32, 32);
    const sBlue = svgCostumeAsset('blue', solidSvg('#1144ee'), 32, 32);
    const sYellow = svgCostumeAsset('yellow', solidSvg('#ffaa00'), 32, 32);
    const sSolo = svgCostumeAsset('solo', solidSvg('#8844cc'), 32, 32);

    const makeSprite = (name, layerOrder, costumes, currentCostume = 0) => ({
        isStage: false,
        name,
        variables: {},
        lists: {},
        broadcasts: {},
        blocks: {},
        comments: {},
        currentCostume,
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
    });

    const project = {
        targets: [
            {
                isStage: true,
                name: 'Stage',
                variables: {},
                lists: {},
                broadcasts: {},
                blocks: {},
                comments: {},
                currentCostume: 0,
                costumes: [blankStage.meta],
                sounds: [],
                volume: 100,
                layerOrder: 0,
                tempo: 60,
                videoTransparency: 50,
                videoState: 'on',
                textToSpeechLanguage: null,
            },
            makeSprite('Hero//Red', 1, [sRed.meta]),
            makeSprite('Hero//Green', 2, [sGreen.meta]),
            makeSprite('Hero//Blue', 3, [sBlue.meta]),
            makeSprite('Hero//Yellow', 4, [sYellow.meta]),
            makeSprite('Solo', 5, [cRed.meta, cJump.meta, cIdle.meta, cRun.meta], 2),
        ],
        monitors: [],
        extensions: [],
        meta: { semver: '3.0.0', vm: '0.2.0', agent: 'rustwarp-verify' },
    };

    return buildSb3Buffer(project, [
        blankStage.entry,
        sRed.entry,
        sGreen.entry,
        sBlue.entry,
        sYellow.entry,
        sSolo.entry,
        cRed.entry,
        cJump.entry,
        cIdle.entry,
        cRun.entry,
    ]);
}

// ---------------------------------------------------------------------------
// Deterministic folder hue math (exact match to upstream folders/userscript.js)
// ---------------------------------------------------------------------------
function folderHashCode(str) {
    let hash = 0;
    for (let i = 0; i < str.length; i++) {
        hash = ((hash * 31) + str.charCodeAt(i)) | 0;
    }
    return hash;
}

function expectedFolderTintOverBg(folderName, baseBg = [233, 241, 252]) {
    let a = folderHashCode(folderName) >>> 0;
    const next = () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    for (let i = 0; i < 4; i++) next();
    const h = next() * 360;
    const s = 1.0;
    const l = 0.85;
    const c = (1 - Math.abs(2 * l - 1)) * s;
    const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
    const m = l - c / 2;
    let r1 = 0, g1 = 0, b1 = 0;
    if (h < 60) [r1, g1, b1] = [c, x, 0];
    else if (h < 120) [r1, g1, b1] = [x, c, 0];
    else if (h < 180) [r1, g1, b1] = [0, c, x];
    else if (h < 240) [r1, g1, b1] = [0, x, c];
    else if (h < 300) [r1, g1, b1] = [x, 0, c];
    else [r1, g1, b1] = [c, 0, x];
    const tr = Math.round((r1 + m) * 255);
    const tg = Math.round((g1 + m) * 255);
    const tb = Math.round((b1 + m) * 255);
    // alpha = 128/255 (~0.5) over baseBg (theme.ui_secondary = #e9f1fc)
    const alpha = 128 / 255;
    return {
        hue: h,
        rgb: [
            Math.round(tr * alpha + baseBg[0] * (1 - alpha)),
            Math.round(tg * alpha + baseBg[1] * (1 - alpha)),
            Math.round(tb * alpha + baseBg[2] * (1 - alpha)),
        ],
    };
}

// ---------------------------------------------------------------------------
// Playwright & image helpers
// ---------------------------------------------------------------------------
function installTelemetryInitScript() {
    return ({ localStorageInit }) => {
        if (localStorageInit && typeof localStorageInit === 'object') {
            try {
                for (const [k, v] of Object.entries(localStorageInit)) {
                    if (v === null) localStorage.removeItem(k);
                    else localStorage.setItem(k, typeof v === 'string' ? v : JSON.stringify(v));
                }
            } catch {
                // ignore
            }
        }
        const state = { fillTexts: [], measureTexts: [] };
        window.__rwExtraVerify = state;
        const origFill = CanvasRenderingContext2D.prototype.fillText;
        CanvasRenderingContext2D.prototype.fillText = function (text, x, y, ...rest) {
            if (typeof text === 'string' && text.length > 0 && state.fillTexts.length < 4000) {
                state.fillTexts.push({ text, font: this.font, t: performance.now() });
            }
            return origFill.call(this, text, x, y, ...rest);
        };
        const origMeasure = CanvasRenderingContext2D.prototype.measureText;
        CanvasRenderingContext2D.prototype.measureText = function (text) {
            const m = origMeasure.call(this, text);
            if (typeof text === 'string' && text.length > 0 && state.measureTexts.length < 4000) {
                state.measureTexts.push({ text, font: this.font, width: m.width, t: performance.now() });
            }
            return m;
        };
    };
}

async function createContext(browser, { dpr = 1, localStorageInit = null } = {}) {
    const context = await browser.newContext({
        viewport: VIEWPORT,
        deviceScaleFactor: dpr,
        locale: 'en',
        timezoneId: 'UTC',
        colorScheme: 'light',
        serviceWorkers: 'block',
    });
    await context.addInitScript(installTelemetryInitScript(), { localStorageInit });
    return context;
}

function attachDiag(page) {
    const diag = { consoleErrors: [], pageErrors: [] };
    page.on('console', msg => {
        if (msg.type() === 'error') diag.consoleErrors.push(msg.text());
    });
    page.on('pageerror', err => diag.pageErrors.push(String(err?.stack || err?.message || err)));
    return diag;
}

async function waitForFrames(page, count = 6) {
    await page.evaluate(n => new Promise(resolve => {
        let left = n;
        const step = () => (--left <= 0 ? resolve() : requestAnimationFrame(step));
        requestAnimationFrame(step);
    }), count);
}

async function waitForRwReady(page, timeout = 25000) {
    await page.waitForFunction(() => {
        const c = document.getElementById('rustwarp-canvas');
        return Boolean(
            window.vm &&
            window.rustwarpHost &&
            window.vm.runtime?.targets?.length >= 2 &&
            c && c.width > 0 && c.height > 0
        );
    }, null, { timeout });
    await waitForFrames(page, 6);
    await page.waitForTimeout(250);
}

async function waitForRefReady(page, timeout = 25000) {
    await page.locator('[class*="stage_stage_"] canvas').waitFor({ timeout });
    await page.locator('[class*="loader_background_"]').first().waitFor({ state: 'hidden', timeout }).catch(() => {});
    await page.waitForFunction(() => {
        const el = document.querySelector('[class*="gui_page-wrapper_"]');
        if (!el) return false;
        const fk = Object.keys(el).find(k => k.startsWith('__reactInternalInstance$'));
        if (!fk) return false;
        for (let f = el[fk]; f; f = f.return) {
            const vm = f.memoizedProps?.store?.getState?.().scratchGui?.vm;
            if (vm?.runtime?.targets?.length >= 2) return true;
        }
        return false;
    }, null, { timeout });
    await waitForFrames(page, 6);
    await page.waitForTimeout(200);
}

async function clearTextTelemetry(page) {
    await page.evaluate(() => {
        if (window.__rwExtraVerify) {
            window.__rwExtraVerify.fillTexts.length = 0;
            window.__rwExtraVerify.measureTexts.length = 0;
        }
    });
}

async function getTextTelemetry(page) {
    return page.evaluate(() => ({
        fillTexts: (window.__rwExtraVerify?.fillTexts || []).map(e => e.text),
        measureTexts: (window.__rwExtraVerify?.measureTexts || []).map(e => e.text),
    }));
}

async function captureCssPng(page, savePath = null, options = {}) {
    return capturePngSafe(page, { savePath, ...options });
}

function scanRegion(png, rect, predicate) {
    const x0 = Math.max(0, Math.floor(rect.x));
    const y0 = Math.max(0, Math.floor(rect.y));
    const x1 = Math.min(png.width, Math.ceil(rect.x + rect.w));
    const y1 = Math.min(png.height, Math.ceil(rect.y + rect.h));
    let matches = 0, total = 0, sumR = 0, sumG = 0, sumB = 0;
    let minX = Infinity, minY = Infinity, maxX = -1, maxY = -1;
    for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
            const idx = (y * png.width + x) * 4;
            const r = png.data[idx], g = png.data[idx + 1], b = png.data[idx + 2], a = png.data[idx + 3];
            total++;
            if (predicate(r, g, b, a, x, y)) {
                matches++;
                sumR += r; sumG += g; sumB += b;
                if (x < minX) minX = x;
                if (y < minY) minY = y;
                if (x > maxX) maxX = x;
                if (y > maxY) maxY = y;
            }
        }
    }
    return {
        matches,
        total,
        ratio: total ? matches / total : 0,
        bbox: matches > 0 ? { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 } : null,
        avgRgb: matches > 0 ? [Math.round(sumR / matches), Math.round(sumG / matches), Math.round(sumB / matches)] : null,
    };
}

function diffRegion(pngA, pngB, rect, threshold = 18) {
    const x0 = Math.max(0, Math.floor(rect.x));
    const y0 = Math.max(0, Math.floor(rect.y));
    const x1 = Math.min(pngA.width, pngB.width, Math.ceil(rect.x + rect.w));
    const y1 = Math.min(pngA.height, pngB.height, Math.ceil(rect.y + rect.h));
    let changed = 0, total = 0;
    let minX = Infinity, minY = Infinity, maxX = -1, maxY = -1;
    for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
            const idxA = (y * pngA.width + x) * 4;
            const idxB = (y * pngB.width + x) * 4;
            const d = Math.abs(pngA.data[idxA] - pngB.data[idxB]) +
                Math.abs(pngA.data[idxA + 1] - pngB.data[idxB + 1]) +
                Math.abs(pngA.data[idxA + 2] - pngB.data[idxB + 2]);
            total++;
            if (d > threshold) {
                changed++;
                if (x < minX) minX = x;
                if (y < minY) minY = y;
                if (x > maxX) maxX = x;
                if (y > maxY) maxY = y;
            }
        }
    }
    return {
        changed,
        total,
        pct: total ? (changed / total) * 100 : 0,
        bbox: changed > 0 ? { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 } : null,
    };
}

function comparePngsExact(pngA, pngB, channelThreshold = 12) {
    const w = Math.min(pngA.width, pngB.width);
    const h = Math.min(pngA.height, pngB.height);
    let diffPx = 0;
    const totalPx = w * h;
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            const idxA = (y * pngA.width + x) * 4;
            const idxB = (y * pngB.width + x) * 4;
            const dr = Math.abs(pngA.data[idxA] - pngB.data[idxB]);
            const dg = Math.abs(pngA.data[idxA + 1] - pngB.data[idxB + 1]);
            const db = Math.abs(pngA.data[idxA + 2] - pngB.data[idxB + 2]);
            if (Math.max(dr, dg, db) > channelThreshold) diffPx++;
        }
    }
    return {
        w,
        h,
        aSize: [pngA.width, pngA.height],
        bSize: [pngB.width, pngB.height],
        diffPx,
        totalPx,
        diffPct: totalPx ? Number(((diffPx / totalPx) * 100).toFixed(4)) : 100,
    };
}

function getPixel(png, x, y) {
    const ix = Math.max(0, Math.min(png.width - 1, Math.round(x)));
    const iy = Math.max(0, Math.min(png.height - 1, Math.round(y)));
    const idx = (iy * png.width + ix) * 4;
    return [png.data[idx], png.data[idx + 1], png.data[idx + 2], png.data[idx + 3]];
}

async function openAdvancedSettingsModal(page) {
    // The top bar at 1280px is Settings (0..104), File, Edit, Addons (~286..370), Advanced
    // (~378..480). 335 is inside Addons and opened the Addons settings modal instead, which made
    // the following screenshot stall; try the Advanced button first.
    for (const x of [420, 400, 440, 335]) {
        await clearTextTelemetry(page);
        await page.mouse.click(x, 24);
        await waitForFrames(page, 8);
        await page.waitForTimeout(200);
        const texts = await getTextTelemetry(page);
        const all = [...texts.fillTexts, ...texts.measureTexts];
        if (all.some(t => t.includes('Advanced Settings'))) {
            return true;
        }
        // A mis-aimed click may have opened another modal; close it before the next attempt.
        await page.keyboard.press('Escape');
        await waitForFrames(page, 4);
    }
    return false;
}

function checkResult(id, title, pass, details, reason = null) {
    return { id, title, pass: Boolean(pass), reason: pass ? null : (reason || 'failed'), details };
}

// ---------------------------------------------------------------------------
// CHECK 1: fast-svg-skin.js DPR 2 raw-svg-blob width/height + pixelated
// ---------------------------------------------------------------------------
async function runCheck1(browser, rwUrl, refUrl, shot) {
    const id = 'b4_extra_1_dpr2_raw_svg_blob';
    const title = 'fast-svg-skin.js DPR 2 raw-svg-blob explicit width/height + pixelated + touching color + stage diff < 1%';
    const sb3 = buildDpr2RawSvgSb3();
    const sb3Bytes = Array.from(sb3);

    const runOnHost = async (url, isRef) => {
        const ctx = await createContext(browser, { dpr: 2 });
        try {
            const page = await ctx.newPage();
            const diag = attachDiag(page);
            await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 25000 });
            if (isRef) await waitForRefReady(page);
            else await waitForRwReady(page);

            // Load project & run Green Flag
            const result = await page.evaluate(async ({ bytes, isRef }) => {
                let vm;
                if (isRef) {
                    const el = document.querySelector('[class*="gui_page-wrapper_"]');
                    const fk = Object.keys(el).find(k => k.startsWith('__reactInternalInstance$'));
                    for (let f = el[fk]; f; f = f.return) {
                        const s = f.memoizedProps?.store;
                        if (s?.getState?.().scratchGui?.vm) {
                            vm = s.getState().scratchGui.vm;
                            break;
                        }
                    }
                    await vm.loadProject(Uint8Array.from(bytes));
                } else {
                    vm = window.vm;
                    await window.rustwarpHost.send(JSON.stringify({ type: 'loadProject', bytes }));
                }

                // Wait for ArtSprite skin to finish decoding
                const deadline = performance.now() + 8000;
                while (performance.now() < deadline) {
                    const art = vm.runtime.targets.find(t => t.getName() === 'ArtSprite');
                    const skin = art && vm.runtime.renderer._allSkins[art.sprite.costumes[0].skinId];
                    if (skin?._rwPendingSvg) skin._rwHydrate?.();
                    if (skin?._svgImageLoaded) break;
                    await new Promise(r => setTimeout(r, 25));
                }
                vm.runtime.renderer.draw();
                await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));

                if (isRef) vm.greenFlag();
                else await window.rustwarpHost.send(JSON.stringify({ type: 'greenFlag' }));

                // Wait until probeDone == 1
                const doneDeadline = performance.now() + 6000;
                const readVars = () => {
                    const stage = vm.runtime.getTargetForStage();
                    const out = {};
                    for (const v of Object.values(stage.variables || {})) {
                        out[v.name] = v.value;
                    }
                    return out;
                };
                while (performance.now() < doneDeadline) {
                    if (Number(readVars().probeDone) === 1) break;
                    await new Promise(r => setTimeout(r, 30));
                }
                vm.stopAll();
                vm.runtime.renderer.draw();
                await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));

                const art = vm.runtime.targets.find(t => t.getName() === 'ArtSprite');
                const skin = art && vm.runtime.renderer._allSkins[art.sprite.costumes[0].skinId];
                return {
                    vars: readVars(),
                    dpr: window.devicePixelRatio,
                    skinSize: skin?.size ? [...skin.size] : null,
                    svgImgNatural: skin?._svgImage ? [skin._svgImage.naturalWidth, skin._svgImage.naturalHeight] : null,
                };
            }, { bytes: sb3Bytes, isRef });

            await waitForFrames(page, 4);
            const canvasLoc = isRef ? page.locator('[class*="stage_stage_"] canvas') : page.locator('#stage-canvas');
            const pngBuf = await canvasLoc.screenshot({ type: 'png' });
            await mkdir(dirname(shot('tmp')), { recursive: true });
            await writeFile(shot(isRef ? 'c1_ref_stage_dpr2' : 'c1_rw_stage_dpr2'), pngBuf);
            return { ...result, png: PNG.sync.read(pngBuf), diag };
        } finally {
            await ctx.close();
        }
    };

    try {
        if (!refUrl) {
            const rw = await runOnHost(rwUrl, false);
            const rwTouchedBlue = rw.vars.touchedRightBlue === true || rw.vars.touchedRightBlue === 'true';
            const rwTouchedRed = rw.vars.touchedLeftRed === true || rw.vars.touchedLeftRed === 'true';
            const pass = rwTouchedBlue && !rwTouchedRed && rw.diag.pageErrors.length === 0;
            const reasons = [];
            if (!rwTouchedBlue) reasons.push(`touching color on right blue half returned ${JSON.stringify(rw.vars.touchedRightBlue)} (expected true)`);
            if (rwTouchedRed) reasons.push(`touching color on right half unexpectedly matched red (${JSON.stringify(rw.vars.touchedLeftRed)})`);
            if (rw.diag.pageErrors.length > 0) reasons.push(`pageErrors=${rw.diag.pageErrors.length}`);
            return checkResult(
                id,
                title,
                pass,
                {
                    refSkipped: true,
                    rwVars: rw.vars,
                    rwDpr: rw.dpr,
                    rwSvgImgNatural: rw.svgImgNatural,
                    pageErrors: rw.diag.pageErrors,
                },
                reasons.join('; ')
            );
        }

        const [rw, ref] = await Promise.all([
            runOnHost(rwUrl, false),
            runOnHost(refUrl, true),
        ]);

        const fullDiff = comparePngsExact(rw.png, ref.png, 12);
        // Also compare the 100x100 stage sprite box at DPR 2 (= 200x200 centered in 960x720)
        const cx = Math.floor(fullDiff.w / 2);
        const cy = Math.floor(fullDiff.h / 2);
        const spriteRect = { x: cx - 110, y: cy - 110, w: 220, h: 220 };
        const spriteDiff = diffRegion(rw.png, ref.png, spriteRect, 24);

        const rwTouchedBlue = rw.vars.touchedRightBlue === true || rw.vars.touchedRightBlue === 'true';
        const rwTouchedRed = rw.vars.touchedLeftRed === true || rw.vars.touchedLeftRed === 'true';
        const refTouchedBlue = ref.vars.touchedRightBlue === true || ref.vars.touchedRightBlue === 'true';

        const pass =
            rwTouchedBlue &&
            !rwTouchedRed &&
            refTouchedBlue &&
            fullDiff.diffPct < 1.0 &&
            spriteDiff.pct < 5.0 &&
            rw.diag.pageErrors.length === 0;

        const reasons = [];
        if (!rwTouchedBlue) reasons.push(`touching color on right blue half returned ${JSON.stringify(rw.vars.touchedRightBlue)} (expected true)`);
        if (rwTouchedRed) reasons.push(`touching color on right half unexpectedly matched red (${JSON.stringify(rw.vars.touchedLeftRed)})`);
        if (!refTouchedBlue) reasons.push(`Reference TurboWarp touching color returned ${JSON.stringify(ref.vars.touchedRightBlue)}`);
        if (fullDiff.diffPct >= 1.0) reasons.push(`DPR2 stage diffPct=${fullDiff.diffPct}% >= 1.0%`);
        if (spriteDiff.pct >= 5.0) reasons.push(`DPR2 sprite-box diffPct=${spriteDiff.pct.toFixed(2)}% >= 5.0% (blurry or clipped)`);
        if (rw.diag.pageErrors.length > 0) reasons.push(`pageErrors=${rw.diag.pageErrors.length}`);

        return checkResult(
            id,
            title,
            pass,
            {
                rwVars: rw.vars,
                refVars: ref.vars,
                rwDpr: rw.dpr,
                rwSvgImgNatural: rw.svgImgNatural,
                refSvgImgNatural: ref.svgImgNatural,
                fullStageDiff: fullDiff,
                spriteBoxDiffPct: Number(spriteDiff.pct.toFixed(4)),
                spriteBoxChangedPx: spriteDiff.changed,
                pageErrors: rw.diag.pageErrors,
            },
            reasons.join('; ')
        );
    } catch (err) {
        return checkResult(id, title, false, {}, err.message);
    }
}

// ---------------------------------------------------------------------------
// CHECK 2: fast-svg-skin.js Frame-0 pen_stamp fallback race (9 scaled SVGs)
// ---------------------------------------------------------------------------
async function runCheck2(browser, rwUrl, shot) {
    const id = 'b4_extra_2_frame0_pen_stamp_race';
    const title = 'fast-svg-skin.js Frame-0 pen_stamp fallback race: 9 scaled embedded-<image> SVGs -> 0/9 blank stamps';
    const sb3 = buildPenStampRaceSb3();
    const sb3Bytes = Array.from(sb3);

    const ctx = await createContext(browser, { dpr: 1 });
    try {
        const page = await ctx.newPage();
        const diag = attachDiag(page);
        await page.goto(rwUrl, { waitUntil: 'domcontentloaded', timeout: 25000 });
        await waitForRwReady(page);

        // Queue loadProject followed IMMEDIATELY by greenFlag so greenFlag executes on the
        // microtask right after loadProject (before idle bg drain can pre-decode c1..c8).
        const runInfo = await page.evaluate(async bytes => {
            const pLoad = window.rustwarpHost.send(JSON.stringify({ type: 'loadProject', bytes }));
            const pFlag = window.rustwarpHost.send(JSON.stringify({ type: 'greenFlag' }));
            await Promise.all([pLoad, pFlag]);

            const vm = window.vm;
            const deadline = performance.now() + 6000;
            const getDone = () => {
                const stage = vm.runtime.getTargetForStage();
                for (const v of Object.values(stage.variables || {})) {
                    if (v.name === 'stampsDone') return Number(v.value);
                }
                return 0;
            };
            while (performance.now() < deadline) {
                if (getDone() === 1) break;
                await new Promise(r => setTimeout(r, 25));
            }
            vm.runtime.renderer.draw();
            await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));

            const stamper = vm.runtime.targets.find(t => t.getName() === 'Stamper');
            const skinStates = (stamper?.sprite?.costumes || []).map(c => {
                const s = vm.runtime.renderer._allSkins[c.skinId];
                return { name: c.name, loaded: Boolean(s?._svgImageLoaded), pending: Boolean(s?._rwPendingSvg) };
            });
            return { stampsDone: getDone(), skinStates };
        }, sb3Bytes);

        await waitForFrames(page, 4);
        const stageBuf = await page.locator('#stage-canvas').screenshot({ type: 'png' });
        await mkdir(dirname(shot('tmp')), { recursive: true });
        await writeFile(shot('c2_pen_stamp_frame0'), stageBuf);
        const stagePng = PNG.sync.read(stageBuf);

        const cellStats = STAMP_CELLS.map(cell => {
            const cx = Math.round(stagePng.width / 2 + cell.sx * (stagePng.width / 480));
            const cy = Math.round(stagePng.height / 2 - cell.sy * (stagePng.height / 360));
            const scan = scanRegion(
                stagePng,
                { x: cx - 22, y: cy - 22, w: 44, h: 44 },
                (r, g, b) => r < 240 || g < 240 || b < 240
            );
            return {
                name: cell.name,
                center: [cx, cy],
                nonWhitePx: scan.matches,
                avgRgb: scan.avgRgb,
                blank: scan.matches === 0,
            };
        });

        const blankCount = cellStats.filter(c => c.blank).length;
        const pass = runInfo.stampsDone === 1 && blankCount === 0 && diag.pageErrors.length === 0;
        const reasons = [];
        if (runInfo.stampsDone !== 1) reasons.push(`stampsDone=${runInfo.stampsDone} (expected 1)`);
        if (blankCount > 0) {
            reasons.push(`${blankCount}/9 Frame-0 pen stamps were blank white (${cellStats.filter(c => c.blank).map(c => c.name).join(',')})`);
        }
        if (diag.pageErrors.length > 0) reasons.push(`pageErrors=${diag.pageErrors.length}`);

        return checkResult(
            id,
            title,
            pass,
            {
                stampsDone: runInfo.stampsDone,
                blankCount,
                totalCells: cellStats.length,
                cellStats,
                skinStates: runInfo.skinStates,
                pageErrors: diag.pageErrors,
            },
            reasons.join('; ')
        );
    } catch (err) {
        return checkResult(id, title, false, {}, err.message);
    } finally {
        await ctx.close();
    }
}

// ---------------------------------------------------------------------------
// CHECK 3: Modal-behind key guards (f09bbeed P0-1 & P1-1)
//   3a: Costumes tab selected vector shape -> Advanced Settings -> Backspace (no delete) -> Escape (closes)
//   3b: Costume Library -> Escape (closes)
//   3c: Code tab + find-bar -> Advanced Settings -> Meta+f / Control+f (no hijack)
// ---------------------------------------------------------------------------
async function runCheck3(browser, rwUrl, shot) {
    const id = 'b4_extra_3_modal_key_guards';
    const title = 'Modal-behind key guards: Paint Backspace behind modal, Escape closes Settings & Costume Library, Find Bar blocked behind modal';

    // Part 3a & 3b: Costumes tab
    let part3a = {};
    let part3b = {};
    let part3c = {};
    const allPageErrors = [];

    // --- 3a & 3b ---
    {
        const ctx = await createContext(browser, { dpr: 1 });
        try {
            const page = await ctx.newPage();
            const diag = attachDiag(page);
            await page.goto(rwUrl, { waitUntil: 'domcontentloaded', timeout: 25000 });
            await waitForRwReady(page);

            // Switch to Costumes tab (x=125, y=72)
            await page.mouse.click(125, 72);
            await waitForFrames(page, 10);
            await page.waitForTimeout(300);

            // Select vector shape(s) on paint canvas: click center of Scratch Cat + Meta+a & Control+a
            await page.mouse.click(525, 425);
            await waitForFrames(page, 6);
            await page.keyboard.press('Meta+a');
            await page.keyboard.press('Control+a');
            await waitForFrames(page, 6);
            await page.waitForTimeout(150);

            const beforeCostume = await page.evaluate(() => {
                const c = window.vm.editingTarget.sprite.costumes[window.vm.editingTarget.currentCostume];
                return {
                    assetId: c.assetId,
                    svg: c.asset?.decodeText?.() ?? '',
                };
            });
            const beforeModalPng = await captureCssPng(page, shot('c3a_costumes_selected_before_modal'), { clip: CHECK3_CLIP });

            // Open Advanced Settings modal
            const settingsOpened = await openAdvancedSettingsModal(page);
            const modalOpenPng = await captureCssPng(page, shot('c3a_settings_over_costumes'), { clip: CHECK3_CLIP });

            // Press Backspace while Advanced Settings is open!
            await page.keyboard.press('Backspace');
            await waitForFrames(page, 10);
            await page.waitForTimeout(250);

            const afterBackspaceCostume = await page.evaluate(() => {
                const c = window.vm.editingTarget.sprite.costumes[window.vm.editingTarget.currentCostume];
                return {
                    assetId: c.assetId,
                    svg: c.asset?.decodeText?.() ?? '',
                };
            });
            const deletedBehindModal =
                afterBackspaceCostume.assetId !== beforeCostume.assetId ||
                afterBackspaceCostume.svg !== beforeCostume.svg;

            // Press Escape -> verify Advanced Settings closes cleanly!
            await page.keyboard.press('Escape');
            await waitForFrames(page, 10);
            await page.waitForTimeout(250);
            // Clear telemetry AFTER Escape closes the modal, then trigger a hover repaint to verify title is gone.
            await clearTextTelemetry(page);
            await page.mouse.move(640, 360);
            await waitForFrames(page, 6);
            const afterEscPng = await captureCssPng(page, shot('c3a_after_settings_escape'), { clip: CHECK3_CLIP });
            const afterEscTexts = await getTextTelemetry(page);

            // Check modal header pixel (640, 125): when Settings is open, header is red #ff4c4c (r>220, g<110, b<110).
            // Captures use CHECK3_CLIP, so translate page coordinates into the crop.
            const hdrX = 640 - CHECK3_CLIP.x;
            const hdrY = 125 - CHECK3_CLIP.y;
            const openHdrPx = getPixel(modalOpenPng, hdrX, hdrY);
            const escHdrPx = getPixel(afterEscPng, hdrX, hdrY);
            const modalOverlayStillRed = escHdrPx[0] > 210 && escHdrPx[1] < 120 && escHdrPx[2] < 120;
            const modalTitleStillPainted = afterEscTexts.fillTexts.some(t => t.includes('Advanced Settings'));
            const paintPixelDiff = diffRegion(
                beforeModalPng,
                afterEscPng,
                {
                    x: PAINT_CLIP.x - CHECK3_CLIP.x,
                    y: PAINT_CLIP.y - CHECK3_CLIP.y,
                    w: PAINT_CLIP.w,
                    h: PAINT_CLIP.h,
                },
                20
            );
            const settingsClosedByEscape = settingsOpened && !modalOverlayStillRed && !modalTitleStillPainted;

            part3a = {
                settingsOpened,
                beforeAssetId: beforeCostume.assetId,
                afterBackspaceAssetId: afterBackspaceCostume.assetId,
                deletedBehindModal,
                openHdrPx,
                escHdrPx,
                modalOverlayStillRed,
                modalTitleStillPainted,
                closedByEscape: settingsClosedByEscape,
                paintPixelChangedAfterEsc: paintPixelDiff.changed,
            };

            // --- 3b: Open Costume Library -> press Escape -> verify closes cleanly ---
            // Dismiss Settings via close button if Escape failed so 3b runs cleanly
            if (!settingsClosedByEscape && settingsOpened) {
                await page.mouse.click(985, 129);
                await waitForFrames(page, 6);
                await page.waitForTimeout(150);
            }
            const beforeLibPng = await captureCssPng(page, shot('c3b_before_costume_library'));
            await clearTextTelemetry(page);
            // Choose a Costume action button is at bottom of costume selector column (~x=75, y=660)
            let libOpened = false;
            for (const [lx, ly] of [[75, 660], [68, 660], [75, 686]]) {
                await page.mouse.click(lx, ly);
                await waitForFrames(page, 10);
                await page.waitForTimeout(250);
                const t = await getTextTelemetry(page);
                if ([...t.fillTexts, ...t.measureTexts].some(s => s.includes('Choose a Costume'))) {
                    libOpened = true;
                    break;
                }
            }
            await captureCssPng(page, shot('c3b_costume_library_open'));

            await page.keyboard.press('Escape');
            await waitForFrames(page, 10);
            await page.waitForTimeout(250);
            await clearTextTelemetry(page);
            await page.mouse.move(640, 360);
            await waitForFrames(page, 6);
            const afterLibEscPng = await captureCssPng(page, shot('c3b_costume_library_after_escape'));
            const afterLibTexts = await getTextTelemetry(page);
            const libDiffVsBefore = diffRegion(beforeLibPng, afterLibEscPng, { x: 0, y: 55, w: 1280, h: 660 }, 20);
            const libStillPainted = afterLibTexts.fillTexts.some(t => t.includes('Choose a Costume'));
            const libClosedByEscape = libOpened && !libStillPainted && libDiffVsBefore.pct < 3.0;

            part3b = {
                libOpened,
                libStillPainted,
                libDiffPctVsBefore: Number(libDiffVsBefore.pct.toFixed(3)),
                closedByEscape: libClosedByEscape,
            };
            allPageErrors.push(...diag.pageErrors);
        } finally {
            await ctx.close();
        }
    }

    // --- 3c: Code tab + find-bar enabled + Advanced Settings open + Meta+f / Control+f ---
    {
        const sb3 = buildFindBarTestSb3();
        const ctx = await createContext(browser, {
            dpr: 1,
            localStorageInit: {
                'tw:addons': { 'find-bar': { enabled: true } },
            },
        });
        try {
            const page = await ctx.newPage();
            const diag = attachDiag(page);
            await page.goto(rwUrl, { waitUntil: 'domcontentloaded', timeout: 25000 });
            await waitForRwReady(page);
            await page.evaluate(async bytes => {
                await window.rustwarpHost.send(JSON.stringify({ type: 'loadProject', bytes }));
            }, Array.from(sb3));
            await waitForFrames(page, 8);
            await page.waitForTimeout(250);

            const settingsOpened = await openAdvancedSettingsModal(page);
            const modalBeforeFindPng = await captureCssPng(page, shot('c3c_settings_before_find'));

            await clearTextTelemetry(page);
            await page.keyboard.press('Meta+f');
            await waitForFrames(page, 8);
            await page.waitForTimeout(200);
            const activeAfterMetaF = await page.evaluate(() => document.activeElement?.tagName || null);
            const afterMetaFPng = await captureCssPng(page, shot('c3c_settings_after_metaf'));
            const metaFTexts = await getTextTelemetry(page);

            await clearTextTelemetry(page);
            await page.keyboard.press('Control+f');
            await waitForFrames(page, 8);
            await page.waitForTimeout(200);
            const activeAfterCtrlF = await page.evaluate(() => document.activeElement?.tagName || null);
            const afterCtrlFPng = await captureCssPng(page, shot('c3c_settings_after_ctrlf'));
            const ctrlFTexts = await getTextTelemetry(page);

            // Check Find Bar dropdown area (top-left of tabs/modal: x=240..540, y=50..320)
            const metaFDiff = diffRegion(modalBeforeFindPng, afterMetaFPng, { x: 240, y: 50, w: 300, h: 270 }, 16);
            const ctrlFDiff = diffRegion(modalBeforeFindPng, afterCtrlFPng, { x: 240, y: 50, w: 300, h: 270 }, 16);
            const allFindTexts = [...metaFTexts.fillTexts, ...ctrlFTexts.fillTexts];
            const sawFindItems = allFindTexts.some(t =>
                t.includes('when green flag clicked') || t.includes('when flag clicked') || t.includes('alphaScore') || t.includes('helloEvent')
            );

            const findBarHijackedModal =
                activeAfterMetaF === 'INPUT' ||
                activeAfterCtrlF === 'INPUT' ||
                metaFDiff.changed > 150 ||
                ctrlFDiff.changed > 150 ||
                sawFindItems;

            part3c = {
                settingsOpened,
                activeAfterMetaF,
                activeAfterCtrlF,
                metaFDiffPx: metaFDiff.changed,
                ctrlFDiffPx: ctrlFDiff.changed,
                sawFindItems,
                findBarHijackedModal,
            };
            allPageErrors.push(...diag.pageErrors);
        } finally {
            await ctx.close();
        }
    }

    const pass =
        part3a.settingsOpened &&
        !part3a.deletedBehindModal &&
        part3a.paintPixelChangedAfterEsc < 250 &&
        part3a.closedByEscape &&
        part3b.libOpened &&
        part3b.closedByEscape &&
        part3c.settingsOpened &&
        !part3c.findBarHijackedModal &&
        allPageErrors.length === 0;

    const reasons = [];
    if (!part3a.settingsOpened) reasons.push('Advanced Settings modal did not open on Costumes tab');
    if (part3a.deletedBehindModal) reasons.push('Backspace deleted vector shape behind Advanced Settings modal');
    if (part3a.paintPixelChangedAfterEsc >= 250) reasons.push(`Paint canvas pixels changed (${part3a.paintPixelChangedAfterEsc}px) after Backspace+Escape`);
    if (!part3a.closedByEscape) reasons.push('Advanced Settings modal did not close on Escape');
    if (!part3b.libOpened) reasons.push('Costume Library did not open');
    if (!part3b.closedByEscape) reasons.push('Costume Library did not close on Escape');
    if (!part3c.settingsOpened) reasons.push('Advanced Settings modal did not open on Code tab');
    if (part3c.findBarHijackedModal) {
        reasons.push(`Meta+f/Control+f hijacked Find Bar over modal (active=${part3c.activeAfterMetaF}/${part3c.activeAfterCtrlF}, diff=${part3c.metaFDiffPx}/${part3c.ctrlFDiffPx}px, items=${part3c.sawFindItems})`);
    }
    if (allPageErrors.length > 0) reasons.push(`pageErrors=${allPageErrors.length}`);

    return checkResult(
        id,
        title,
        pass,
        { part3a, part3b, part3c, pageErrors: allPageErrors },
        reasons.join('; ')
    );
}

// ---------------------------------------------------------------------------
// CHECK 4: Focused-canvas Meta+Shift+f / Control+Shift+f non-hijack (55cb03db)
// ---------------------------------------------------------------------------
async function runCheck4(browser, rwUrl, shot) {
    const id = 'b4_extra_4_canvas_mod_shift_f';
    const title = 'Focused-canvas Meta+Shift+f & Control+Shift+f do not hijack activeElement from CANVAS to INPUT';
    const sb3 = buildFindBarTestSb3();

    const ctx = await createContext(browser, {
        dpr: 1,
        localStorageInit: {
            'tw:addons': { 'find-bar': { enabled: true } },
        },
    });
    try {
        const page = await ctx.newPage();
        const diag = attachDiag(page);
        await page.goto(rwUrl, { waitUntil: 'domcontentloaded', timeout: 25000 });
        await waitForRwReady(page);
        await page.evaluate(async bytes => {
            await window.rustwarpHost.send(JSON.stringify({ type: 'loadProject', bytes }));
        }, Array.from(sb3));
        await waitForFrames(page, 8);
        await page.waitForTimeout(200);

        const activeTag = () => page.evaluate(() => ({
            tag: document.activeElement?.tagName || null,
            id: document.activeElement?.id || null,
        }));

        // Click canvas at (600, 400) -> press Meta+Shift+f
        await page.mouse.click(600, 400);
        await waitForFrames(page, 6);
        const beforeMeta = await activeTag();
        await page.keyboard.press('Meta+Shift+f');
        await waitForFrames(page, 8);
        await page.waitForTimeout(150);
        const afterMetaShiftF = await activeTag();
        await captureCssPng(page, shot('c4_after_meta_shift_f'));

        // Re-focus canvas at (600, 400) -> press Control+Shift+f
        await page.mouse.click(600, 400);
        await waitForFrames(page, 6);
        const beforeCtrl = await activeTag();
        await page.keyboard.press('Control+Shift+f');
        await waitForFrames(page, 8);
        await page.waitForTimeout(150);
        const afterCtrlShiftF = await activeTag();
        await captureCssPng(page, shot('c4_after_ctrl_shift_f'));

        const pass =
            beforeMeta.tag === 'CANVAS' &&
            afterMetaShiftF.tag === 'CANVAS' &&
            beforeCtrl.tag === 'CANVAS' &&
            afterCtrlShiftF.tag === 'CANVAS' &&
            diag.pageErrors.length === 0;

        const reasons = [];
        if (beforeMeta.tag !== 'CANVAS') reasons.push(`before Meta+Shift+f activeElement=${beforeMeta.tag}`);
        if (afterMetaShiftF.tag !== 'CANVAS') reasons.push(`after Meta+Shift+f activeElement became ${afterMetaShiftF.tag} (expected CANVAS)`);
        if (afterCtrlShiftF.tag !== 'CANVAS') reasons.push(`after Control+Shift+f activeElement became ${afterCtrlShiftF.tag} (expected CANVAS)`);
        if (diag.pageErrors.length > 0) reasons.push(`pageErrors=${diag.pageErrors.length}`);

        return checkResult(
            id,
            title,
            pass,
            { beforeMeta, afterMetaShiftF, beforeCtrl, afterCtrlShiftF, pageErrors: diag.pageErrors },
            reasons.join('; ')
        );
    } catch (err) {
        return checkResult(id, title, false, {}, err.message);
    } finally {
        await ctx.close();
    }
}

// ---------------------------------------------------------------------------
// CHECK 5: folders deep check (tint, 2x2 collage, rename/remove/create folder,
//          drag into/out of folder, move-to-top-bottom)
// ---------------------------------------------------------------------------
async function runCheck5(browser, rwUrl, shot) {
    const id = 'b4_extra_5_folders_deep';
    const title = 'folders deep: deterministic tint, 2x2 collage, rename/remove/create folder, drag in/out, move-to-top-bottom';
    const sb3 = buildFoldersDeepSb3();

    const ctx = await createContext(browser, {
        dpr: 1,
        localStorageInit: {
            'tw:addons': {
                folders: { enabled: true },
                'move-to-top-bottom': { enabled: true },
            },
        },
    });
    try {
        const page = await ctx.newPage();
        const diag = attachDiag(page);
        await page.goto(rwUrl, { waitUntil: 'domcontentloaded', timeout: 25000 });
        await waitForRwReady(page);

        // Load fixture and select "Solo" so folder "Hero" is COLLAPSED initially.
        await page.evaluate(async bytes => {
            await window.rustwarpHost.send(JSON.stringify({ type: 'loadProject', bytes }));
            const solo = window.vm.runtime.targets.find(t => !t.isStage && t.getName() === 'Solo');
            if (solo) {
                window.vm.setEditingTarget(solo.id);
                window.vm.emitTargetsUpdate();
            }
        }, Array.from(sb3));
        await waitForFrames(page, 12);
        await page.waitForTimeout(400);

        // Sprite list tile centers (5 cols):
        // list_rect starts at x=792, y=568; MARGIN=4, tile_w=70, step_x=78, TILE_HEIGHT=64
        // col c: x = 800 + c*78 (center 835 + c*78), y = 576..640 (center 608)
        const spriteTileCenter = col => [835 + col * 78, 608];
        const spriteNames = () => page.evaluate(() =>
            window.vm.runtime.targets.filter(t => !t.isStage).map(t => t.getName())
        );

        // 5a: Deterministic tint color + 2x2 collage on collapsed Hero folder tile (col 0)
        // Tile 0 occupies x=799..869, y=573..637; inner=801..867, 575..635.
        // With details="Folder" (info_h=32), image_area is y=575..603 (height=28), center=(834, 589).
        // Collage 28x28 grid is x=820..848, y=575..603 (four 14x14 quads).
        // Left tile background strip x=803..815, y=578..602 is 100% pure tile background (no thumbnail/text).
        const collapsedPng = await captureCssPng(page, shot('c5_collapsed_hero'));
        const uiSecondaryBg = [233, 241, 252];
        const expectedHeroTint = expectedFolderTintOverBg('Hero', uiSecondaryBg);
        const tintScan = scanRegion(
            collapsedPng,
            { x: 803, y: 578, w: 12, h: 24 },
            () => true
        );
        const tintDist = tintScan.avgRgb
            ? Math.hypot(
                tintScan.avgRgb[0] - expectedHeroTint.rgb[0],
                tintScan.avgRgb[1] - expectedHeroTint.rgb[1],
                tintScan.avgRgb[2] - expectedHeroTint.rgb[2]
            )
            : 999;
        const distFromNeutralBg = tintScan.avgRgb
            ? Math.hypot(
                tintScan.avgRgb[0] - uiSecondaryBg[0],
                tintScan.avgRgb[1] - uiSecondaryBg[1],
                tintScan.avgRgb[2] - uiSecondaryBg[2]
            )
            : 0;
        const distFromWhite = tintScan.avgRgb
            ? Math.hypot(255 - tintScan.avgRgb[0], 255 - tintScan.avgRgb[1], 255 - tintScan.avgRgb[2])
            : 0;
        const tintOk = tintDist <= 22 && distFromNeutralBg >= 18 && distFromWhite >= 15;

        // 2x2 collage check in image_area of col 0 tile (28x28 grid: x=820..848, y=575..603; four 14x14 quads):
        const qTL = scanRegion(collapsedPng, { x: 820, y: 575, w: 14, h: 14 }, (r, g, b) => r - g > 60 && r - b > 60);
        const qTR = scanRegion(collapsedPng, { x: 834, y: 575, w: 14, h: 14 }, (r, g, b) => g - r > 50 && g - b > 50);
        const qBL = scanRegion(collapsedPng, { x: 820, y: 589, w: 14, h: 14 }, (r, g, b) => b - r > 60 && b - g > 60);
        const qBR = scanRegion(collapsedPng, { x: 834, y: 589, w: 14, h: 14 }, (r, g, b) => r > 180 && g > 110 && b < 110);
        const collageOk = qTL.matches >= 30 && qTR.matches >= 30 && qBL.matches >= 30 && qBR.matches >= 30;

        // Helper: hover target first (so hover highlight is already in beforePng), then right-click
        // and locate the exact white context-menu popup frame inside the diff bbox.
        const openContextMenuAt = async (x, y, scanRect) => {
            await page.mouse.move(x, y);
            await waitForFrames(page, 5);
            await page.waitForTimeout(60);
            const beforePng = await captureCssPng(page);
            await clearTextTelemetry(page);
            await page.mouse.click(x, y, { button: 'right' });
            await waitForFrames(page, 8);
            await page.waitForTimeout(180);
            const afterPng = await captureCssPng(page);
            const diff = diffRegion(beforePng, afterPng, scanRect, 14);
            let menuBox = diff.bbox;
            if (diff.bbox) {
                const whiteScan = scanRegion(
                    afterPng,
                    diff.bbox,
                    (r, g, b) => r >= 250 && g >= 250 && b >= 250
                );
                if (whiteScan.bbox && whiteScan.bbox.w >= 100 && whiteScan.bbox.h >= 40) {
                    menuBox = whiteScan.bbox;
                }
            }
            const texts = await getTextTelemetry(page);
            return { bbox: menuBox, changed: diff.changed, texts: [...texts.fillTexts, ...texts.measureTexts] };
        };

        // 5b: Right-click Hero folder -> rename folder to "Squad"
        const heroMenu = await openContextMenuAt(835, 586, { x: 780, y: 420, w: 320, h: 300 });
        await captureCssPng(page, shot('c5_hero_context_menu'));
        const hasRenameFolderMenu = heroMenu.texts.some(t => /rename folder/i.test(t));
        const hasRemoveFolderMenu = heroMenu.texts.some(t => /remove folder/i.test(t));

        let renameFolderOk = false;
        let namesAfterRename = [];
        if (hasRenameFolderMenu && heroMenu.bbox) {
            // Item 0 ("rename folder") is at bbox.y + 5 + 16
            await page.mouse.click(heroMenu.bbox.x + 55, heroMenu.bbox.y + 21);
            await waitForFrames(page, 8);
            await page.waitForTimeout(200);
            await page.keyboard.type('Squad');
            await page.keyboard.press('Enter');
            await waitForFrames(page, 10);
            await page.waitForTimeout(250);
            namesAfterRename = await spriteNames();
            renameFolderOk =
                namesAfterRename.filter(n => n.startsWith('Squad//')).length === 4 &&
                namesAfterRename.every(n => !n.startsWith('Hero//'));
        } else {
            await page.keyboard.press('Escape');
            await waitForFrames(page, 4);
            namesAfterRename = await spriteNames();
        }

        // 5c: Right-click Squad (or Hero) folder -> remove folder
        const removeMenu = await openContextMenuAt(835, 586, { x: 780, y: 420, w: 320, h: 300 });
        await captureCssPng(page, shot('c5_remove_folder_menu'));
        let removeFolderOk = false;
        let namesAfterRemove = [];
        // The same two menu labels can reuse their text textures after reopening. Check the
        // labels on first open and require a fresh popup in the second screenshot.
        if (hasRemoveFolderMenu && removeMenu.bbox) {
            // Second row: 5px menu padding and 8px row padding around 0.85rem text
            // (scratch-gui components/context-menu/context-menu.css:5-12,20-24).
            await page.mouse.click(removeMenu.bbox.x + 55, removeMenu.bbox.y + 53);
            await waitForFrames(page, 10);
            await page.waitForTimeout(250);
            namesAfterRemove = await spriteNames();
            removeFolderOk = namesAfterRemove.join(',') === 'Red,Green,Blue,Yellow,Solo';
        } else {
            await page.keyboard.press('Escape');
            await waitForFrames(page, 4);
            namesAfterRemove = await spriteNames();
        }

        // 5d: Right-click unfoldered sprite (col 0: Red) -> create folder "Alpha"
        // If removeFolder failed on pre-B4, pick col 1 (Solo) which is guaranteed unfoldered.
        const unfolderedCol = removeFolderOk ? 0 : 1;
        const [ufx, ufy] = spriteTileCenter(unfolderedCol);
        const createMenu = await openContextMenuAt(ufx, ufy - 18, { x: 780, y: 400, w: 360, h: 320 });
        await captureCssPng(page, shot('c5_unfoldered_context_menu'));
        const hasCreateFolderMenu = createMenu.texts.some(t => /create folder/i.test(t));

        let createFolderOk = false;
        let namesAfterCreate = [];
        if (hasCreateFolderMenu && createMenu.bbox) {
            // Unfoldered sprite menu when 0 folders exist: [duplicate, export, delete, create folder] -> item 3 (y + 5 + 3*32 + 16 = y + 117)
            await page.mouse.click(createMenu.bbox.x + 65, createMenu.bbox.y + 117);
            await waitForFrames(page, 8);
            await page.waitForTimeout(200);
            await page.keyboard.type('Alpha');
            await page.keyboard.press('Enter');
            await waitForFrames(page, 10);
            await page.waitForTimeout(250);
            namesAfterCreate = await spriteNames();
            createFolderOk = namesAfterCreate.some(n => n.startsWith('Alpha//'));
        } else {
            await page.keyboard.press('Escape');
            await waitForFrames(page, 4);
            namesAfterCreate = await spriteNames();
        }

        // 5e: Drag reorder INTO folder and OUT OF folder
        // Setup clean known state via VM: [Alpha//Red, Green, Blue, Yellow, Solo] with Alpha OPEN (select Alpha//Red)
        let dragIntoFolderOk = false;
        let dragOutOfFolderOk = false;
        let namesAfterDragIn = [];
        let namesAfterDragOut = [];
        {
            await page.evaluate(() => {
                const vm = window.vm;
                const sprites = vm.runtime.targets.filter(t => !t.isStage);
                if (sprites.length >= 5) {
                    vm.renameSprite(sprites[0].id, 'Alpha//Red');
                    vm.renameSprite(sprites[1].id, 'Green');
                    vm.renameSprite(sprites[2].id, 'Blue');
                    vm.renameSprite(sprites[3].id, 'Yellow');
                    vm.renameSprite(sprites[4].id, 'Solo');
                    vm.setEditingTarget(sprites[0].id); // auto-opens Alpha folder!
                    vm.emitTargetsUpdate();
                }
            });
            await waitForFrames(page, 10);
            await page.waitForTimeout(250);
            await captureCssPng(page, shot('c5_before_drag_into_folder'));

            // Display items: 0=Folder(Alpha, open), 1=Red(in Alpha), 2=Green(root), 3=Blue(root), 4=Yellow(root)
            // Drag Green (col 2) onto Red (col 1) -> Green moves INTO Alpha!
            const [sx1, sy1] = spriteTileCenter(2);
            const [tx1, ty1] = spriteTileCenter(1);
            await page.mouse.move(sx1, sy1);
            await page.mouse.down();
            await page.mouse.move(tx1, ty1, { steps: 14 });
            await waitForFrames(page, 4);
            await page.mouse.up();
            await waitForFrames(page, 10);
            await page.waitForTimeout(250);
            namesAfterDragIn = await spriteNames();
            dragIntoFolderOk =
                namesAfterDragIn.includes('Alpha//Green') &&
                namesAfterDragIn.includes('Alpha//Red');
            await captureCssPng(page, shot('c5_after_drag_into_folder'));

            // Now drag col 1 (first member inside Alpha) onto col 0 (Folder Alpha tile, disp 0) -> unwraps OUT to root!
            const [sx2, sy2] = spriteTileCenter(1);
            const [tx2, ty2] = spriteTileCenter(0);
            await page.mouse.move(sx2, sy2);
            await page.mouse.down();
            await page.mouse.move(tx2, ty2, { steps: 14 });
            await waitForFrames(page, 4);
            await page.mouse.up();
            await waitForFrames(page, 10);
            await page.waitForTimeout(250);
            namesAfterDragOut = await spriteNames();
            // First sprite in VM order should now be unfoldered (no "Alpha//"), while the other remains in "Alpha//"
            dragOutOfFolderOk =
                dragIntoFolderOk &&
                !namesAfterDragOut[0].startsWith('Alpha//') &&
                namesAfterDragOut.filter(n => n.startsWith('Alpha//')).length === 1;
            await captureCssPng(page, shot('c5_after_drag_out_of_folder'));
        }

        // 5f: move-to-top-bottom on Costumes tab with folders enabled
        let moveTopOk = false;
        let moveBottomOk = false;
        let hasMoveToTopMenu = false;
        let costumesAfterTop = [];
        let costumesAfterBottom = [];
        {
            // Select Solo (which has costumes: [Pack//Walk, Pack//Jump, Idle, Run], current=2 Idle so Pack is collapsed)
            await page.evaluate(() => {
                const vm = window.vm;
                const solo = vm.runtime.targets.find(t => !t.isStage && t.getName() === 'Solo');
                if (solo) {
                    vm.setEditingTarget(solo.id);
                    solo.setCostume(2); // Idle (unfoldered) -> Pack stays collapsed
                    vm.emitTargetsUpdate();
                }
            });
            await waitForFrames(page, 6);
            // Switch to Costumes tab
            await page.mouse.click(125, 72);
            await waitForFrames(page, 10);
            await page.waitForTimeout(300);
            await captureCssPng(page, shot('c5_costumes_before_move_top'));

            const costumeNames = () => page.evaluate(() =>
                window.vm.editingTarget.sprite.costumes.map(c => c.name)
            );
            // Display items in costume selector (width=150, center.x=75, top=92, margin=8, height=80, stride=96):
            // 0 = Folder(Pack) at y=140, 1 = Idle at y=236, 2 = Run at y=332
            // Scratch Addons addons/move-to-top-bottom/userscript.js:22,44 labels the two items
            // with `msg("top")`/`msg("bottom")` (en: "move to top"/"move to bottom"), so match the
            // localized text instead of a hard-coded English label, and find the rows by their
            // text rather than assuming fixed 32px item pitch.
            const moveTopRe = /move to top|一番上に移動/i;
            const moveBottomRe = /move to bottom|一番下に移動/i;
            const menuItemCenter = (texts, re, bbox, menuTopPad = 5) => {
                const index = texts.findIndex(t => re.test(t));
                if (index < 0 || !bbox || texts.length === 0) return null;
                // Rows sit inside the menu's 5px top/bottom padding
                // (scratch-gui components/context-menu/context-menu.css:5-14); derive the pitch
                // from the measured menu height so a taller CJK line box does not break the aim.
                const inner = Math.max(0, bbox.h - menuTopPad * 2 - 2);
                const pitch = inner / texts.length;
                return { index, y: bbox.y + menuTopPad + index * pitch + pitch / 2 };
            };
            const runMenu = await openContextMenuAt(75, 332, { x: 0, y: 200, w: 340, h: 360 });
            await captureCssPng(page, shot('c5_costume_run_menu'));
            hasMoveToTopMenu = runMenu.texts.some(t => moveTopRe.test(t));

            if (hasMoveToTopMenu && runMenu.bbox) {
                // Menu items for last costume Run: [duplicate, export, move to top, delete, create folder, add to folder: Pack]
                const topItem = menuItemCenter(runMenu.texts, moveTopRe, runMenu.bbox);
                await page.mouse.click(runMenu.bbox.x + 65, topItem.y);
                await waitForFrames(page, 10);
                await page.waitForTimeout(250);
                costumesAfterTop = await costumeNames();
                moveTopOk = costumesAfterTop[0] === 'Run' && costumesAfterTop[1] === 'Pack//Walk';
            } else {
                await page.keyboard.press('Escape');
                await waitForFrames(page, 4);
                costumesAfterTop = await costumeNames();
            }

            if (moveTopOk) {
                // Now Run is display item 0 at y=140 -> right-click and click "move to bottom".
                const topMenu = await openContextMenuAt(75, 140, { x: 0, y: 100, w: 340, h: 360 });
                const bottomItem = menuItemCenter(topMenu.texts, moveBottomRe, topMenu.bbox);
                if (bottomItem && topMenu.bbox) {
                    await page.mouse.click(topMenu.bbox.x + 65, bottomItem.y);
                    await waitForFrames(page, 10);
                    await page.waitForTimeout(250);
                    costumesAfterBottom = await costumeNames();
                    moveBottomOk = costumesAfterBottom[costumesAfterBottom.length - 1] === 'Run';
                } else {
                    await page.keyboard.press('Escape');
                    costumesAfterBottom = await costumeNames();
                }
            }
        }

        const pass =
            tintOk &&
            collageOk &&
            hasRenameFolderMenu &&
            hasRemoveFolderMenu &&
            renameFolderOk &&
            removeFolderOk &&
            hasCreateFolderMenu &&
            createFolderOk &&
            dragIntoFolderOk &&
            dragOutOfFolderOk &&
            hasMoveToTopMenu &&
            moveTopOk &&
            moveBottomOk &&
            diag.pageErrors.length === 0;

        const reasons = [];
        if (!tintOk) reasons.push(`folder tint mismatch (ratio=${tintScan.ratio.toFixed(2)}, avgRgb=${JSON.stringify(tintScan.avgRgb)}, expected=${JSON.stringify(expectedHeroTint.rgb)}, dist=${tintDist.toFixed(1)})`);
        if (!collageOk) reasons.push(`2x2 collage missing quadrants (TL=${qTL.matches}, TR=${qTR.matches}, BL=${qBL.matches}, BR=${qBR.matches})`);
        if (!hasRenameFolderMenu || !renameFolderOk) reasons.push(`rename folder failed (menu=${hasRenameFolderMenu}, names=${JSON.stringify(namesAfterRename)})`);
        if (!hasRemoveFolderMenu || !removeFolderOk) reasons.push(`remove folder failed (menu=${hasRemoveFolderMenu}, names=${JSON.stringify(namesAfterRemove)})`);
        if (!hasCreateFolderMenu || !createFolderOk) reasons.push(`create folder failed (menu=${hasCreateFolderMenu}, names=${JSON.stringify(namesAfterCreate)})`);
        if (!dragIntoFolderOk) reasons.push(`drag into folder failed (names=${JSON.stringify(namesAfterDragIn)})`);
        if (!dragOutOfFolderOk) reasons.push(`drag out of folder failed (names=${JSON.stringify(namesAfterDragOut)})`);
        if (!hasMoveToTopMenu || !moveTopOk || !moveBottomOk) {
            reasons.push(`move-to-top-bottom failed (menu=${hasMoveToTopMenu}, top=${moveTopOk} ${JSON.stringify(costumesAfterTop)}, bottom=${moveBottomOk} ${JSON.stringify(costumesAfterBottom)})`);
        }
        if (diag.pageErrors.length > 0) reasons.push(`pageErrors=${diag.pageErrors.length}`);

        return checkResult(
            id,
            title,
            pass,
            {
                tint: {
                    ok: tintOk,
                    expectedRgb: expectedHeroTint.rgb,
                    observedAvgRgb: tintScan.avgRgb,
                    tintedRatio: Number(tintScan.ratio.toFixed(3)),
                    rgbDist: Number(tintDist.toFixed(2)),
                },
                collage: {
                    ok: collageOk,
                    quadrants: { TL_red: qTL.matches, TR_green: qTR.matches, BL_blue: qBL.matches, BR_yellow: qBR.matches },
                },
                renameFolder: { menu: hasRenameFolderMenu, ok: renameFolderOk, names: namesAfterRename },
                removeFolder: { menu: hasRemoveFolderMenu, ok: removeFolderOk, names: namesAfterRemove },
                createFolder: { menu: hasCreateFolderMenu, ok: createFolderOk, names: namesAfterCreate },
                dragReorder: {
                    intoFolderOk: dragIntoFolderOk,
                    outOfFolderOk: dragOutOfFolderOk,
                    afterDragIn: namesAfterDragIn,
                    afterDragOut: namesAfterDragOut,
                },
                moveToTopBottom: {
                    menu: hasMoveToTopMenu,
                    topOk: moveTopOk,
                    bottomOk: moveBottomOk,
                    afterTop: costumesAfterTop,
                    afterBottom: costumesAfterBottom,
                },
                pageErrors: diag.pageErrors,
            },
            reasons.join('; ')
        );
    } catch (err) {
        return checkResult(id, title, false, {}, err.message);
    } finally {
        await ctx.close();
    }
}

// ---------------------------------------------------------------------------
// Main runner
// ---------------------------------------------------------------------------
async function main() {
    const args = parseCliArgs(process.argv);
    await mkdir(args.artifactsDir, { recursive: true });
    const shot = name => join(args.artifactsDir, `${name}.png`);

    const browser = await chromium.launch(getChromiumLaunchOptions());

    const checks = [];
    const shouldRun = id => !args.checks || args.checks.includes(id);
    const hasRef = !args.noRef && existsSync(join(args.refBuildDir, 'editor.html'));

    const runPlan = async (siteUrl, refUrl) => {
        // `web/index.html` (`/`) is the player-only homepage since PR #102
        // (`web/routing.js`); the RustWarp editor document is `editor.html`. The
        // reference build keeps its own `editor.html` entry point (`refUrl`).
        const rwUrl = new URL('editor.html', siteUrl).href;
        const plan = [
            ['b4_extra_1_dpr2_raw_svg_blob', () => runCheck1(browser, rwUrl, refUrl, shot)],
            ['b4_extra_2_frame0_pen_stamp_race', () => runCheck2(browser, rwUrl, shot)],
            ['b4_extra_3_modal_key_guards', () => runCheck3(browser, rwUrl, shot)],
            ['b4_extra_4_canvas_mod_shift_f', () => runCheck4(browser, rwUrl, shot)],
            ['b4_extra_5_folders_deep', () => runCheck5(browser, rwUrl, shot)],
        ];

        for (const [id, fn] of plan) {
            if (!shouldRun(id)) continue;
            const t0 = Date.now();
            let res;
            try {
                res = await fn();
            } catch (err) {
                // A stalled screenshot (or any single-check throw) must fail only this check,
                // never abort the remaining plan (on integration dde28c3 the whole file died here).
                res = checkResult(
                    id,
                    id,
                    false,
                    {
                        error: String(err?.message || err),
                        screenshotDiagnostics: err?.diagnostics ?? null,
                        screenshotAttempts: err?.attempts ?? null,
                        screenshotClip: err?.clip ?? null,
                    },
                    String(err?.message || err)
                );
            }
            res.durationMs = Date.now() - t0;
            checks.push(res);
            const badge = res.pass ? 'PASS' : 'FAIL';
            console.log(`[${badge}] ${res.id} (${res.durationMs}ms)${res.reason ? ` -- ${res.reason}` : ''}`);
        }
    };

    try {
        await withStaticSite(args.buildDir, async rwUrl => {
            if (hasRef) {
                await withStaticSite(args.refBuildDir, async refBaseUrl => {
                    const refUrl = new URL('editor.html', refBaseUrl).href;
                    await runPlan(rwUrl, refUrl);
                });
            } else {
                await runPlan(rwUrl, null);
            }
        });
    } finally {
        await browser.close();
    }

    const passed = checks.filter(c => c.pass).length;
    const failed = checks.length - passed;
    const report = {
        timestamp: new Date().toISOString(),
        buildDir: args.buildDir,
        refBuildDir: hasRef ? args.refBuildDir : null,
        summary: { total: checks.length, passed, failed },
        checks,
    };

    if (args.outPath) {
        await mkdir(dirname(args.outPath), { recursive: true });
        await writeFile(args.outPath, JSON.stringify(report, null, 2) + '\n');
    }

    console.log(`\nSummary: ${passed}/${checks.length} passed, ${failed} failed.`);
    process.exit(failed === 0 ? 0 : 1);
}

main().catch(err => {
    console.error('[verify_b4_extras] fatal error:', err);
    process.exit(2);
});
