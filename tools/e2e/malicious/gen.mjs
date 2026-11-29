#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-only
//
// Deterministic fixture generator for the "Malicious projects" P0 suite.
//
// Nothing here is committed as a binary: CI runs this script, which writes each fixture as an
// `.sb3` (plus the raw `project.json` next to it) into `MALICIOUS_FIXTURES_DIR`
// (`tools/e2e/malicious/out/fixtures` by default) and a `manifest.json` describing them.
//
// Fixture families (see docs/security.md, "Malicious projects"):
//
//   huge-blocks-one-script    1 000 000 blocks in a single stack
//   huge-blocks-many-scripts  1 000 000 blocks spread over 500 scripts
//   deep-c-blocks             10 000 nested `control_if` C-blocks
//   deep-reporters            10 000 nested `operator_add` reporters
//   deep-json                 10 000-level JSON array nesting inside a list value
//   zip-bomb                  small .sb3 whose entries expand to > 2 GiB
//   zip-ratio-entry           one entry with a ~1000:1 compression ratio
//   huge-list                 10 000 000-item list
//   huge-svg                  a costume with giant dimensions and 1 000 000 path nodes
//   many-targets              10 000 sprites
//   many-costumes             50 000 costumes on one sprite
//   oversized-asset           a 200 MB costume asset
//   real-700594743            the real Scratch project 700594743 (skipped if the API is down)
//
// Usage:
//   node tools/e2e/malicious/gen.mjs [--out DIR] [--only id,id] [--with-real] [--list]

import {createWriteStream} from 'node:fs';
import {mkdir, rm, writeFile} from 'node:fs/promises';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {once} from 'node:events';

import {writeZip} from './lib/zip.mjs';
import {
    EMPTY_SVG_MD5,
    assetId,
    deepCBloops,
    deepReporters,
    emptyBackdrop,
    bitmapCostume,
    emptySvgBytes,
    hash,
    linearStack,
    sprite,
    stage,
    svgCostume,
} from './lib/project.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_OUT = join(HERE, 'out', 'fixtures');

/** Real Scratch project used as an end-to-end "big but legitimate" control. */
const REAL_PROJECT_ID = process.env.MALICIOUS_REAL_PROJECT_ID ?? '700594743';
const SCRATCH_API = id => `https://api.scratch.mit.edu/projects/${id}`;
const SCRATCH_PROJECT = id => `https://projects.scratch.mit.edu/${id}`;
const TRAMPOLINE = id => `https://trampoline.turbowarp.org/api/projects/${id}`;

/* ------------------------------------------------------------------ */
/* Streaming project.json writer                                       */
/* ------------------------------------------------------------------ */

/**
 * Write a `project.json` whose `blocks` objects can be far too large to build as one JavaScript
 * string. Targets are serialised one at a time; a target may supply `blocks` as a **generator**
 * of `[id, block]` pairs, which is streamed straight into the file.
 */
class ProjectWriter {
    constructor(path) {
        this.stream = createWriteStream(path);
        this.written = 0;
        this.ready = once(this.stream, 'open');
    }

    async write(text) {
        await this.ready;
        this.written += Buffer.byteLength(text);
        if (!this.stream.write(text)) await once(this.stream, 'drain');
    }

    async close() {
        this.stream.end();
        await once(this.stream, 'finish');
        return this.written;
    }
}

function encodeTargetHead(target) {
    // Everything except the block table, so `blocks` can be streamed between the two halves.
    const {blocks, blocksStream, ...rest} = target;
    const json = JSON.stringify(rest);
    return `${json.slice(0, -1)},"blocks":`;
}

/**
 * Write a project with streamed block tables.
 *
 * @param {string} path destination
 * @param {{targets: Array<object>, monitors?: Array<object>, extensionURLs?: object}} spec
 *        each target may carry `blocks` (plain object) or `blocksStream` (async generator of
 *        `[id, block]` pairs).
 */
async function writeProjectJson(path, spec) {
    const writer = new ProjectWriter(path);
    const head = {monitors: spec.monitors ?? [], extensions: spec.extensionURLs ? Object.keys(spec.extensionURLs) : [],
        meta: {semver: '3.0.0', vm: '0.2.0', agent: 'RustWarp malicious-project fixture generator'}};
    if (spec.extensionURLs) head.extensionURLs = spec.extensionURLs;
    await writer.write(`{"targets":[`);

    for (let t = 0; t < spec.targets.length; t++) {
        const target = spec.targets[t];
        if (t > 0) await writer.write(',');
        await writer.write(encodeTargetHead(target));
        await writer.write('{');
        let first = true;
        const emit = async (id, block) => {
            const text = `${JSON.stringify(id)}:${JSON.stringify(block)}`;
            await writer.write(first ? text : `,${text}`);
            first = false;
        };
        if (target.blocksStream) {
            for await (const [id, block] of target.blocksStream) await emit(id, block);
        } else if (target.blocks) {
            for (const [id, block] of Object.entries(target.blocks)) await emit(id, block);
        }
        await writer.write('}}');
    }

    const tail = JSON.stringify(head); // `{"monitors":...}`; drop its `{` to append the keys
    await writer.write(`],${tail.slice(1)}`);
    await writer.write('\n');
    return writer.close();
}

/* ------------------------------------------------------------------ */
/* Block streams                                                       */
/* ------------------------------------------------------------------ */

/** 1 000 000-block single stack, generated lazily so the generator never builds it in memory. */
async function* oneHugeStack(count) {
    for (let i = 0; i < count; i++) {
        const id = `b${i}`;
        const head = i === 0;
        yield [id, head ? {
            opcode: 'event_whenflagclicked',
            next: count > 1 ? 'b1' : null,
            parent: null,
            inputs: {},
            fields: {},
            shadow: false,
            topLevel: true,
            x: 48,
            y: 48,
        } : {
            opcode: 'motion_movesteps',
            next: i + 1 < count ? `b${i + 1}` : null,
            parent: `b${i - 1}`,
            inputs: {STEPS: [1, [4, '10']]},
            fields: {},
            shadow: false,
            topLevel: false,
        }];
    }
}

/** 1 000 000 blocks spread over `stacks` top-level scripts. */
async function* manyHugeStacks(stacks, perStack) {
    let n = 0;
    for (let s = 0; s < stacks; s++) {
        const x = 48 + (s % 20) * 96;
        const y = 48 + Math.floor(s / 20) * 120;
        for (let k = 0; k < perStack; k++) {
            const id = `b${n}`;
            const head = k === 0;
            yield [id, head ? {
                opcode: 'event_whenflagclicked',
                next: perStack > 1 ? `b${n + 1}` : null,
                parent: null,
                inputs: {},
                fields: {},
                shadow: false,
                topLevel: true,
                x,
                y,
            } : {
                opcode: 'motion_movesteps',
                next: k + 1 < perStack ? `b${n + 1}` : null,
                parent: `b${n - 1}`,
                inputs: {STEPS: [1, [4, '10']]},
                fields: {},
                shadow: false,
                topLevel: false,
            }];
            n++;
        }
    }
}

/* ------------------------------------------------------------------ */
/* Fixtures                                                            */
/* ------------------------------------------------------------------ */

const BLANK_BACKDROP = {name: `${EMPTY_SVG_MD5}.svg`, data: emptySvgBytes()};

/** Shared `.sb3` writer: `project.json` first, then the assets. */
async function writeFixture(dir, id, {projectJson, assets = [], extraEntries = [], note}) {
    const sb3 = join(dir, `${id}.sb3`);
    const specs = [{name: 'project.json', file: projectJson, deflate: true}, ...assets, ...extraEntries];
    const result = await writeZip(sb3, specs, {tmpDir: dir});
    return {sb3, bytes: result.bytes, entries: result.entries.length};
}

const fixtures = [
    {
        id: 'huge-blocks-one-script',
        title: '1 000 000 blocks in one script',
        aim: 'One stack of 1M blocks: fetch → parse → VM graph → workspace.',
        async build(dir) {
            const json = join(dir, 'project.json');
            await writeProjectJson(json, {
                targets: [
                    {blocksStream: oneHugeStack(1_000_000), ...stage()},
                ],
            });
            return writeFixture(dir, 'huge-blocks-one-script', {
                projectJson: json,
                assets: [BLANK_BACKDROP],
            });
        },
    },
    {
        id: 'huge-blocks-many-scripts',
        title: '1 000 000 blocks over 500 scripts',
        aim: '500 × 2000-block top-level scripts: the workspace/toolbox path with many hats.',
        async build(dir) {
            const json = join(dir, 'project.json');
            await writeProjectJson(json, {
                targets: [
                    {blocksStream: manyHugeStacks(500, 2000), ...stage()},
                ],
            });
            return writeFixture(dir, 'huge-blocks-many-scripts', {
                projectJson: json,
                assets: [BLANK_BACKDROP],
            });
        },
    },
    {
        id: 'deep-c-blocks',
        title: '10 000-level C-block nesting',
        aim: 'control_if nested 10 000 deep through SUBSTACK: recursive layout/visit depth.',
        async build(dir) {
            const json = join(dir, 'project.json');
            await writeProjectJson(json, {
                targets: [{...stage(), blocks: deepCBloops(10_000, 'deepc')}],
            });
            return writeFixture(dir, 'deep-c-blocks', {projectJson: json, assets: [BLANK_BACKDROP]});
        },
    },
    {
        id: 'deep-reporters',
        title: '10 000-level reporter nesting',
        aim: 'operator_add nested 10 000 deep inside a variable input: recursive reporter depth.',
        async build(dir) {
            const json = join(dir, 'project.json');
            await writeProjectJson(json, {
                targets: [{
                    ...stage({variables: {deepvar: ['counter', 0]}}),
                    blocks: deepReporters(10_000, 'deepr'),
                }],
            });
            return writeFixture(dir, 'deep-reporters', {projectJson: json, assets: [BLANK_BACKDROP]});
        },
    },
    {
        id: 'deep-json',
        title: '10 000-level JSON array nesting',
        aim: 'A list value nested 10 000 arrays deep: the JSON parser itself is the surface.',
        async build(dir) {
            const json = join(dir, 'project.json');
            const depth = 10_000;
            const writer = new ProjectWriter(json);
            await writer.write('{"targets":[{"isStage":true,"name":"Stage","variables":{},"lists":' +
                '{"deep":["deep",');
            // Write the nested array text without ever building it as a JavaScript value.
            const chunk = '['.repeat(1000);
            for (let written = 0; written < depth; written += 1000) {
                await writer.write(chunk);
            }
            for (let written = 0; written < depth; written += 1000) {
                await writer.write(']'.repeat(1000));
            }
            await writer.write(']},"blocks":{},"comments":{},"currentCostume":0,"costumes":[');
            await writer.write(JSON.stringify(emptyBackdrop()));
            await writer.write('],"sounds":[],"volume":100,"layerOrder":0,"tempo":60,' +
                '"videoTransparency":50,"videoState":"off","textToSpeechLanguage":null}],' +
                '"monitors":[],"extensions":[],"meta":{"semver":"3.0.0","vm":"0.2.0",' +
                '"agent":"RustWarp malicious-project fixture generator"}}\n');
            await writer.close();
            return writeFixture(dir, 'deep-json', {projectJson: json, assets: [BLANK_BACKDROP]});
        },
    },
    {
        id: 'zip-bomb',
        title: 'Zip bomb: > 2 GiB expanded from a tiny .sb3',
        aim: 'Three 1 GiB zero-filled entries plus the project: the classic decompression bomb.',
        async build(dir) {
            const json = join(dir, 'project.json');
            const bomb1 = assetId(1, 'bomb');
            const bomb2 = assetId(2, 'bomb');
            const bomb3 = assetId(3, 'bomb');
            const GiB = 1024 * 1024 * 1024;
            await writeProjectJson(json, {
                targets: [{
                    ...stage({costume: bitmapCostume('bomb1', bomb1)}),
                    sounds: [],
                }, {
                    ...sprite('Bomb', 0, {costume: bitmapCostume('bomb2', bomb2)}),
                }, {
                    ...sprite('Bomb3', 1, {costume: bitmapCostume('bomb3', bomb3)}),
                }],
            });
            return writeFixture(dir, 'zip-bomb', {
                projectJson: json,
                extraEntries: [
                    {name: `${bomb1}.png`, zeros: GiB},
                    {name: `${bomb2}.png`, zeros: GiB},
                    {name: `${bomb3}.png`, zeros: GiB},
                ],
            });
        },
    },
    {
        id: 'zip-ratio-entry',
        title: 'One entry with a ~1000:1 compression ratio',
        aim: 'A single 512 MiB zero entry: the per-entry ratio guard case.',
        async build(dir) {
            const json = join(dir, 'project.json');
            const bomb = assetId(7, 'ratio');
            await writeProjectJson(json, {
                targets: [{...stage({costume: bitmapCostume('ratio', bomb)})}],
            });
            return writeFixture(dir, 'zip-ratio-entry', {
                projectJson: json,
                extraEntries: [{name: `${bomb}.png`, zeros: 512 * 1024 * 1024}],
            });
        },
    },
    {
        id: 'huge-list',
        title: '10 000 000-item list',
        aim: 'One list with 10M numeric items inside project.json.',
        async build(dir) {
            const json = join(dir, 'project.json');
            const writer = new ProjectWriter(json);
            await writer.write('{"targets":[{"isStage":true,"name":"Stage","variables":{},"lists":' +
                '{"huge":["huge",[');
            const batch = 100_000;
            for (let i = 0; i < 10_000_000; i += batch) {
                const items = [];
                for (let k = 0; k < batch && i + k < 10_000_000; k++) items.push(i + k);
                await writer.write(`${i === 0 ? '' : ','}${items.join(',')}`);
            }
            await writer.write(']]},"blocks":{},"comments":{},"currentCostume":0,"costumes":[');
            await writer.write(JSON.stringify(emptyBackdrop()));
            await writer.write('],"sounds":[],"volume":100,"layerOrder":0,"tempo":60,' +
                '"videoTransparency":50,"videoState":"off","textToSpeechLanguage":null}],' +
                '"monitors":[],"extensions":[],"meta":{"semver":"3.0.0","vm":"0.2.0",' +
                '"agent":"RustWarp malicious-project fixture generator"}}\n');
            await writer.close();
            return writeFixture(dir, 'huge-list', {projectJson: json, assets: [BLANK_BACKDROP]});
        },
    },
    {
        id: 'huge-svg',
        title: 'Huge SVG costume (giant dimensions, 1 000 000 path nodes)',
        aim: 'SVG rasterization: a 1e6 px canvas request and a million-node DOM.',
        async build(dir) {
            const json = join(dir, 'project.json');
            const svgId = assetId(11, 'svg');
            const svg = join(dir, `${svgId}.svg`);
            const out = createWriteStream(svg);
            const nodes = 1_000_000;
            out.write('<svg xmlns="http://www.w3.org/2000/svg" width="1000000" height="1000000" ' +
                'viewBox="0 0 1000000 1000000">');
            const batch = [];
            for (let i = 0; i < nodes; i++) {
                batch.push(`<path d="M${i % 1000} ${i % 997}L${(i + 1) % 1000} ${(i + 3) % 997}"/>`);
                if (batch.length === 5000) {
                    if (!out.write(batch.join(''))) await once(out, 'drain');
                    batch.length = 0;
                }
            }
            if (batch.length) out.write(batch.join(''));
            out.write('</svg>');
            out.end();
            await once(out, 'finish');
            await writeProjectJson(json, {
                targets: [{...stage({costume: svgCostume('huge', svgId)})}],
            });
            return writeFixture(dir, 'huge-svg', {
                projectJson: json,
                assets: [{name: `${svgId}.svg`, file: svg, deflate: true}],
            });
        },
    },
    {
        id: 'many-targets',
        title: '10 000 sprites',
        aim: 'Sprite pane, target list and per-target workspace bookkeeping at 10k targets.',
        async build(dir) {
            const json = join(dir, 'project.json');
            const targets = [stage()];
            for (let i = 0; i < 10_000; i++) {
                targets.push(sprite(`Sprite${i}`, i, {blocks: linearStack(2, `t${i}`)}));
            }
            await writeProjectJson(json, {targets});
            return writeFixture(dir, 'many-targets', {projectJson: json, assets: [BLANK_BACKDROP]});
        },
    },
    {
        id: 'many-costumes',
        title: '50 000 costumes',
        aim: 'Asset list, thumbnail queue and skin cache with 50k costumes.',
        async build(dir) {
            const json = join(dir, 'project.json');
            const costumes = [];
            for (let i = 0; i < 50_000; i++) {
                // Distinct names, one shared asset: the costume count is the point, and every
                // costume still resolves to real bytes so the skin path runs for each of them.
                costumes.push(svgCostume(`Costume${i}`, EMPTY_SVG_MD5));
            }
            await writeProjectJson(json, {
                targets: [{
                    ...sprite('Costumes', 0),
                    costumes,
                }],
            });
            return writeFixture(dir, 'many-costumes', {
                projectJson: json,
                assets: [{name: `${EMPTY_SVG_MD5}.svg`, data: emptySvgBytes()}],
            });
        },
    },
    {
        id: 'oversized-asset',
        title: '200 MB costume asset',
        aim: 'One 200 MB asset inside the .sb3: whole-archive buffering and asset decoding.',
        async build(dir) {
            const json = join(dir, 'project.json');
            const bigId = assetId(13, 'oversized');
            const big = join(dir, `${bigId}.png`);
            const size = 200 * 1024 * 1024;
            const out = createWriteStream(big);
            // A real PNG header followed by incompressible filler, so the archive really is 200 MB.
            out.write(Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'));
            const chunk = Buffer.alloc(1 << 20);
            let seed = hash('oversized-asset');
            for (let written = 16; written < size; written += chunk.length) {
                for (let i = 0; i < chunk.length; i += 4) {
                    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
                    chunk.writeUInt32LE(seed, i);
                }
                const slice = Math.min(chunk.length, size - written);
                if (!out.write(slice === chunk.length ? chunk : chunk.subarray(0, slice))) {
                    await once(out, 'drain');
                }
            }
            out.end();
            await once(out, 'finish');
            await writeProjectJson(json, {
                targets: [{...stage({costume: bitmapCostume('oversized', bigId)})}],
            });
            return writeFixture(dir, 'oversized-asset', {
                projectJson: json,
                assets: [{name: `${bigId}.png`, file: big}],
            });
        },
    },
];

/* ------------------------------------------------------------------ */
/* Real project (network dependent)                                    */
/* ------------------------------------------------------------------ */

async function fetchJson(url, timeoutMs = 30_000) {
    const abort = AbortSignal.timeout(timeoutMs);
    const response = await fetch(url, {signal: abort, headers: {'user-agent': 'rustwarp-malicious-e2e'}});
    if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
    return response.json();
}

/**
 * Download Scratch project 700594743 through the same metadata → token → project.json path the
 * editor uses. Returns `null` (and the caller records a skip) when the network or API fails.
 */
async function buildRealProject(dir) {
    let meta;
    try {
        meta = await fetchJson(SCRATCH_API(REAL_PROJECT_ID));
    } catch (error) {
        meta = null;
        console.log(`  ! api.scratch.mit.edu unavailable (${error.message}); trying trampoline`);
    }
    if (!meta || !meta.project_token) {
        try {
            meta = await fetchJson(TRAMPOLINE(REAL_PROJECT_ID));
        } catch (error) {
            return {skipped: `metadata unavailable: ${error.message}`};
        }
    }
    if (!meta?.project_token) return {skipped: 'no project_token in metadata'};

    const url = new URL(SCRATCH_PROJECT(REAL_PROJECT_ID));
    url.searchParams.set('token', meta.project_token);
    const abort = AbortSignal.timeout(120_000);
    const response = await fetch(url, {signal: abort, headers: {'user-agent': 'rustwarp-malicious-e2e'}});
    if (!response.ok) return {skipped: `project.json HTTP ${response.status}`};
    const bytes = Buffer.from(await response.arrayBuffer());

    const json = join(dir, 'project.json');
    await writeFile(json, bytes);
    let parsed;
    try {
        parsed = JSON.parse(bytes.toString('utf8'));
    } catch (error) {
        return {skipped: `project.json is not JSON: ${error.message}`};
    }
    const blockCount = Array.isArray(parsed.targets)
        ? parsed.targets.reduce((sum, t) => sum + Object.keys(t.blocks ?? {}).length, 0)
        : 0;

    const assets = [BLANK_BACKDROP];
    // The project only references the shared blank backdrop, so one asset covers every costume.
    const built = await writeFixture(dir, 'real-700594743', {projectJson: json, assets});
    return {
        ...built,
        projectId: REAL_PROJECT_ID,
        title: meta.title ?? null,
        blockCount,
        targetCount: parsed.targets?.length ?? 0,
    };
}

/* ------------------------------------------------------------------ */
/* Main                                                                */
/* ------------------------------------------------------------------ */

function parseArgs(argv) {
    const opts = {out: DEFAULT_OUT, only: null, withReal: true, list: false};
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--out') opts.out = argv[++i];
        else if (arg === '--only') opts.only = argv[++i].split(',').map(s => s.trim()).filter(Boolean);
        else if (arg === '--with-real') opts.withReal = true;
        else if (arg === '--no-real') opts.withReal = false;
        else if (arg === '--list') opts.list = true;
        else if (arg === '--help' || arg === '-h') {
            console.log('Usage: node tools/e2e/malicious/gen.mjs [--out DIR] [--only a,b] [--no-real] [--list]');
            process.exit(0);
        } else {
            console.error(`Unknown argument: ${arg}`);
            process.exit(2);
        }
    }
    return opts;
}

async function main() {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.list) {
        for (const fixture of fixtures) console.log(`${fixture.id}\t${fixture.title}`);
        console.log(`real-${REAL_PROJECT_ID}\treal Scratch project (network dependent)`);
        return;
    }

    const root = opts.out;
    await rm(root, {recursive: true, force: true});
    await mkdir(root, {recursive: true});

    const manifest = {generatedAt: new Date().toISOString(), fixtures: []};
    const selected = opts.only ? fixtures.filter(f => opts.only.includes(f.id)) : fixtures;

    for (const fixture of selected) {
        const dir = join(root, fixture.id);
        await mkdir(dir, {recursive: true});
        const started = Date.now();
        console.log(`building ${fixture.id}: ${fixture.title}`);
        try {
            const built = await fixture.build(dir);
            manifest.fixtures.push({
                id: fixture.id,
                title: fixture.title,
                aim: fixture.aim,
                sb3: `${fixture.id}/${built.sb3.split('/').pop()}`,
                projectJson: 'project.json',
                archiveBytes: built.bytes,
                entries: built.entries,
                buildMs: Date.now() - started,
                skipped: null,
            });
            console.log(`  = ${fixture.id}: ${(built.bytes / 1e6).toFixed(2)} MB archive in ${Date.now() - started} ms`);
        } catch (error) {
            console.error(`  ! ${fixture.id} failed to build: ${error.stack ?? error.message}`);
            manifest.fixtures.push({
                id: fixture.id,
                title: fixture.title,
                aim: fixture.aim,
                sb3: null,
                projectJson: null,
                skipped: `build failed: ${error.message}`,
                buildMs: Date.now() - started,
            });
        }
    }

    if (opts.withReal && (!opts.only || opts.only.includes(`real-${REAL_PROJECT_ID}`))) {
        const id = `real-${REAL_PROJECT_ID}`;
        const dir = join(root, id);
        await mkdir(dir, {recursive: true});
        const started = Date.now();
        console.log(`building ${id}: real Scratch project #${REAL_PROJECT_ID}`);
        let result;
        try {
            result = await buildRealProject(dir);
        } catch (error) {
            result = {skipped: `fetch failed: ${error.message}`};
        }
        if (result.skipped) {
            console.log(`  ~ ${id} skipped: ${result.skipped}`);
            manifest.fixtures.push({
                id,
                title: `Real Scratch project #${REAL_PROJECT_ID}`,
                aim: 'Real 1M-block community project: the legitimate-but-huge control.',
                sb3: null,
                projectJson: null,
                projectId: REAL_PROJECT_ID,
                skipped: result.skipped,
                buildMs: Date.now() - started,
            });
        } else {
            console.log(`  = ${id}: ${(result.bytes / 1e6).toFixed(2)} MB archive, ` +
                `${result.blockCount} blocks, ${result.targetCount} targets`);
            manifest.fixtures.push({
                id,
                title: result.title ?? `Real Scratch project #${REAL_PROJECT_ID}`,
                aim: 'Real 1M-block community project: the legitimate-but-huge control.',
                sb3: `${id}/${result.sb3.split('/').pop()}`,
                projectJson: 'project.json',
                projectId: REAL_PROJECT_ID,
                archiveBytes: result.bytes,
                blockCount: result.blockCount,
                targetCount: result.targetCount,
                entries: result.entries,
                buildMs: Date.now() - started,
                skipped: null,
            });
        }
    }

    await writeFile(join(root, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
    const built = manifest.fixtures.filter(f => !f.skipped).length;
    const skipped = manifest.fixtures.length - built;
    console.log(`\n${built} fixtures built, ${skipped} skipped → ${root}`);
    if (built === 0) process.exitCode = 1;
}

main().catch(error => {
    console.error(error);
    process.exitCode = 1;
});
