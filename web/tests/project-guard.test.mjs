// SPDX-License-Identifier: GPL-3.0-only
//
// Unit tests for web/project-guard.js: the malicious-project ceilings that stop RustWarp from
// hanging on a block bomb, a zip bomb, or an oversized project.json.
//
// Run with: node --test web/tests/project-guard.test.mjs
import assert from 'node:assert/strict';
import {describe, it} from 'node:test';
import {encodeWorkspaceBinary} from '../workspace-binary.js';

import {
    BLOCK_CYCLE_MESSAGE,
    BLOCK_SHARED_MESSAGE,
    PROJECT_LIMITS,
    ProjectRejected,
    assertNoOrphanCycles,
    duplicateEntryNames,
    guardDuplicateEntries,
    guardProjectInput,
    guardProjectJson,
    guardSpriteJson,
    guardSvgUpload,
    scanSvgComplexity,
    scanZipEntries,
    traverseBlockGraph,
} from '../project-guard.js';

describe('workspace root collection', () => {
    it('encodes each script root once and includes top-level records absent from the script list', () => {
        const blocks = {
            _blocks: {
                first: {id: 'first', opcode: 'motion_movesteps', topLevel: true},
                second: {id: 'second', opcode: 'looks_say', topLevel: true},
            },
            _scripts: ['first', 'second'],
        };
        const target = {isStage: true, blocks};
        const vm = {editingTarget: target, runtime: {getTargetForStage: () => target}};

        const expected = encodeWorkspaceBinary(vm);
        blocks._scripts = ['first', 'first'];
        assert.deepEqual(encodeWorkspaceBinary(vm), expected);
    });
});

/** Build a ZIP32 archive in memory with stored (uncompressed) entries. */
function buildZip(entries) {
    const chunks = [];
    const central = [];
    let offset = 0;
    const encoder = new TextEncoder();
    for (const [name, data] of entries) {
        const nameBytes = encoder.encode(name);
        const bytes = typeof data === 'string' ? encoder.encode(data) : data;
        const crc = crc32(bytes);
        const local = new Uint8Array(30 + nameBytes.length + bytes.length);
        const view = new DataView(local.buffer);
        view.setUint32(0, 0x04034b50, true);
        view.setUint16(4, 20, true);
        view.setUint16(8, 0, true); // stored
        view.setUint32(14, crc, true);
        view.setUint32(18, bytes.length, true);
        view.setUint32(22, bytes.length, true);
        view.setUint16(26, nameBytes.length, true);
        local.set(nameBytes, 30);
        local.set(bytes, 30 + nameBytes.length);
        chunks.push(local);

        const header = new Uint8Array(46 + nameBytes.length);
        const hview = new DataView(header.buffer);
        hview.setUint32(0, 0x02014b50, true);
        hview.setUint16(4, 20, true);
        hview.setUint16(6, 20, true);
        hview.setUint16(10, 0, true); // stored
        hview.setUint32(16, crc, true);
        hview.setUint32(20, bytes.length, true);
        hview.setUint32(24, bytes.length, true);
        hview.setUint16(28, nameBytes.length, true);
        hview.setUint32(42, offset, true);
        header.set(nameBytes, 46);
        central.push(header);

        offset += local.length;
    }
    const centralOffset = offset;
    let centralSize = 0;
    for (const header of central) centralSize += header.length;
    const eocd = new Uint8Array(22);
    const eview = new DataView(eocd.buffer);
    eview.setUint32(0, 0x06054b50, true);
    eview.setUint16(8, entries.length, true);
    eview.setUint16(10, entries.length, true);
    eview.setUint32(12, centralSize, true);
    eview.setUint32(16, centralOffset, true);

    const total = offset + centralSize + 22;
    const out = new Uint8Array(total);
    let pos = 0;
    for (const chunk of [...chunks, ...central, eocd]) {
        out.set(chunk, pos);
        pos += chunk.length;
    }
    return out;
}

/**
 * Rewrite the declared uncompressed size of the named central-directory entries, so a test can
 * claim a zip bomb without inflating one.
 */
function patchUncompressedSizes(zip, sizesByName) {
    const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
    const eocd = zip.byteLength - 22;
    const entryCount = view.getUint16(eocd + 10, true);
    let pos = view.getUint32(eocd + 16, true);
    for (let i = 0; i < entryCount; i++) {
        const nameLen = view.getUint16(pos + 28, true);
        const extraLen = view.getUint16(pos + 30, true);
        const commentLen = view.getUint16(pos + 32, true);
        const name = new TextDecoder().decode(
            new Uint8Array(zip.buffer, zip.byteOffset + pos + 46, nameLen));
        if (Object.hasOwn(sizesByName, name)) {
            view.setUint32(pos + 24, sizesByName[name], true);
        }
        pos += 46 + nameLen + extraLen + commentLen;
    }
    return zip;
}

function crc32(bytes) {
    let crc = 0xffffffff;
    for (const byte of bytes) {
        crc ^= byte;
        for (let bit = 0; bit < 8; bit++) {
            crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
        }
    }
    return (crc ^ 0xffffffff) >>> 0;
}

/** One serialized SB3 block record. */
function record({opcode = 'motion_movesteps', topLevel = false, next = null, inputs = {}, fields = {}} = {}) {
    return {opcode, next, parent: null, inputs, fields, shadow: false, topLevel};
}

/**
 * The `#700594743` topology: a linear run of `chain` blocks whose tail is shared by
 * `branches` earlier blocks, so a recursive walk expands exponentially.
 */
function sharedSuffixBomb({chain = 24, branches = 20} = {}) {
    const blocks = {};
    const ids = [];
    for (let i = 0; i < chain; i++) {
        const id = `d${i}`;
        ids.push(id);
        blocks[id] = record({next: i + 1 < chain ? `d${i + 1}` : null});
    }
    // 20 top-level blocks all pointing into the shared tail.
    for (let i = 0; i < branches; i++) {
        const id = `r${i}`;
        blocks[id] = record({topLevel: true, next: 'd0'});
    }
    return {blocks, roots: Array.from({length: branches}, (_, i) => `r${i}`)};
}

function chainGraph(length) {
    const blocks = {};
    for (let i = 0; i < length; i++) {
        blocks[`c${i}`] = record({
            topLevel: i === 0,
            next: i + 1 < length ? `c${i + 1}` : null,
        });
    }
    return {blocks, roots: ['c0']};
}

describe('traverseBlockGraph', () => {
    it('rejects the #700594743 shared-suffix DAG in linear time', () => {
        const {blocks, roots} = sharedSuffixBomb();
        const started = performance.now();
        assert.throws(() => traverseBlockGraph(blocks, roots), (error) => {
            assert.ok(error instanceof ProjectRejected);
            assert.equal(error.message, BLOCK_SHARED_MESSAGE);
            return true;
        });
        assert.ok(performance.now() - started < 50, 'rejection must be immediate');
    });

    it('rejects the real #700594743 record count without expanding it', () => {
        // 1,413 records: a 1,411-block next chain plus top-level roots into its tail.
        const {blocks, roots} = sharedSuffixBomb({chain: 1_400, branches: 13});
        assert.equal(Object.keys(blocks).length, 1_413);
        const started = performance.now();
        assert.throws(() => traverseBlockGraph(blocks, roots), ProjectRejected);
        assert.ok(performance.now() - started < 50);
    });

    it('rejects a cyclic next chain', () => {
        const blocks = {
            a: record({topLevel: true, next: 'b'}),
            b: record({next: 'c'}),
            c: record({next: 'a'}),
        };
        assert.throws(() => traverseBlockGraph(blocks, ['a']), (error) => {
            assert.equal(error.message, BLOCK_CYCLE_MESSAGE);
            return true;
        });
    });

    it('walks a 1,411-block linear next chain without recursion', () => {
        const {blocks, roots} = chainGraph(1_411);
        const walk = traverseBlockGraph(blocks, roots);
        assert.equal(walk.blocks, 1_411);
        assert.equal(walk.order.length, 1_411);
        assert.equal(walk.order[0], 'c0');
        assert.equal(walk.order[1_410], 'c1410');
    });

    it('rejects input nesting beyond the depth cap', () => {
        const blocks = {};
        const depth = 40;
        blocks.root = record({topLevel: true, inputs: {NUM1: [3, 'n0', 'n0']}});
        for (let i = 0; i < depth; i++) {
            blocks[`n${i}`] = record({
                opcode: 'operator_add',
                inputs: {NUM1: [3, i + 1 < depth ? `n${i + 1}` : 'n0x', 'shadowMissing']},
            });
        }
        assert.throws(
            () => traverseBlockGraph(blocks, ['root'], {maxDepth: 10}),
            (error) => error.message.includes('nesting'),
        );
    });

    it('accepts nested inputs up to the depth cap', () => {
        const blocks = {};
        const depth = 8;
        blocks.root = record({topLevel: true, inputs: {NUM1: [3, 'n0', 'n0']}});
        for (let i = 0; i < depth; i++) {
            blocks[`n${i}`] = record({
                opcode: 'operator_add',
                inputs: {NUM1: [3, i + 1 < depth ? `n${i + 1}` : 'math_number', 'missing']},
            });
        }
        const walk = traverseBlockGraph(blocks, ['root'], {maxDepth: 10});
        assert.equal(walk.blocks, depth + 1);
    });

    it('does not count primitive literals as blocks', () => {
        const blocks = {
            a: record({
                topLevel: true,
                inputs: {
                    OPERAND1: [1, [4, '10']],
                    OPERAND2: [1, [10, 'hello']],
                },
            }),
        };
        const walk = traverseBlockGraph(blocks, ['a']);
        assert.equal(walk.blocks, 1);
    });

    it('tolerates dangling ids like scratch-vm toXML does', () => {
        const blocks = {a: record({topLevel: true, next: 'missing', inputs: {NUM: [3, 'gone', 'gone']}})};
        assert.equal(traverseBlockGraph(blocks, ['a']).blocks, 1);
    });

    it('rejects a graph above the block cap', () => {
        const {blocks, roots} = chainGraph(200);
        assert.throws(
            () => traverseBlockGraph(blocks, roots, {maxBlocks: 50}),
            error => error.message.includes('maximum block limit'),
        );
    });

    it('walks hydrated scratch-vm blocks the same way as serialized ones', () => {
        const serialized = {
            a: record({topLevel: true, inputs: {NUM: [3, 'b', 'b']}}),
            b: record({opcode: 'math_number'}),
        };
        const hydrated = {
            a: {opcode: 'test', topLevel: true, next: null, inputs: {NUM: {name: 'NUM', block: 'b', shadow: 'b'}}},
            b: {opcode: 'math_number', topLevel: false, next: null, inputs: {}},
        };
        assert.deepEqual(
            traverseBlockGraph(serialized, ['a']).order,
            traverseBlockGraph(hydrated, ['a']).order,
        );
    });
});

describe('guardProjectJson', () => {
    it('accepts a normal project', () => {
        const project = {
            targets: [{
                isStage: true,
                blocks: {},
                lists: {l1: ['items', ['a', 'b', 'c']]},
                costumes: [{name: 'backdrop1'}],
                sounds: [],
            }],
        };
        assert.deepEqual(guardProjectJson(project), {targets: 1, blocks: 0});
    });

    it('rejects the shared-suffix bomb in a project', () => {
        const {blocks} = sharedSuffixBomb();
        const project = {targets: [{isStage: true, blocks}]};
        assert.throws(() => guardProjectJson(project), ProjectRejected);
    });

    function nestedInputs(opcode, inputName, depth) {
        // `depth` is the nesting of the innermost block. `n0` is a top-level block at depth 0.
        const blocks = {};
        for (let i = 0; i <= depth; i++) {
            blocks[`n${i}`] = record({
                opcode,
                topLevel: i === 0,
                inputs: i < depth ? {[inputName]: [2, `n${i + 1}`]} : {},
            });
        }
        return blocks;
    }

    it('rejects 501 nested control_forever blocks', () => {
        const blocks = nestedInputs('control_forever', 'SUBSTACK', 501);
        assert.throws(
            () => guardProjectJson({targets: [{isStage: true, blocks}]}),
            error => error.message.includes('nesting'),
        );
    });

    it('rejects 501 nested operator_add blocks', () => {
        const blocks = nestedInputs('operator_add', 'NUM1', 501);
        assert.throws(
            () => guardProjectJson({targets: [{isStage: true, blocks}]}),
            error => error.message.includes('nesting'),
        );
    });

    it('accepts 500 nested control_forever and operator_add blocks', () => {
        for (const [opcode, input] of [['control_forever', 'SUBSTACK'], ['operator_add', 'NUM1']]) {
            const blocks = nestedInputs(opcode, input, 500);
            assert.equal(traverseBlockGraph(blocks, ['n0']).blocks, 501, opcode);
            assert.doesNotThrow(() => guardProjectJson({targets: [{isStage: true, blocks}]}));
        }
    });

    it('counts a numeric literal at the leaf as the shadow block it becomes', () => {
        // `[1, [4, '0']]` is an unobscured math_number. scratch-vm's `deserializeInputDesc`
        // installs that shadow one level deeper than the block holding it, and workspace
        // encoding then walks the shadow. The literal is not a JSON record, so `walk.blocks`
        // stays the record count.
        const over = nestedInputs('operator_add', 'NUM1', 500);
        over.n500.inputs = {NUM1: [1, [4, '0']]};
        assert.throws(
            () => guardProjectJson({targets: [{isStage: true, blocks: over}]}),
            error => error.message.includes('nesting'),
        );

        const under = nestedInputs('operator_add', 'NUM1', 499);
        under.n499.inputs = {NUM1: [1, [4, '0']]};
        assert.equal(traverseBlockGraph(under, ['n0']).blocks, 500);
        assert.doesNotThrow(() => guardProjectJson({targets: [{isStage: true, blocks: under}]}));
    });

    it('does not count a next chain of control_forever toward the nesting cap', () => {
        const blocks = {};
        for (let i = 0; i <= 501; i++) {
            blocks[`n${i}`] = record({
                opcode: 'control_forever',
                topLevel: i === 0,
                next: i < 501 ? `n${i + 1}` : null,
            });
        }
        assert.equal(traverseBlockGraph(blocks, ['n0']).blocks, 502);
        assert.doesNotThrow(() => guardProjectJson({targets: [{isStage: true, blocks}]}));
    });

    it('accepts 60000 blocks in one target', () => {
        // The runtime guard stays at 250_000. The editor view caps at 50_000 and reports the
        // tail; this guard must still accept the project.
        assert.equal(PROJECT_LIMITS.maxTargetBlocks, 250_000);
        assert.equal(PROJECT_LIMITS.maxInputDepth, 500);
        const {blocks, roots} = chainGraph(60_000);
        assert.equal(traverseBlockGraph(blocks, roots).blocks, 60_000);
        assert.equal(guardProjectJson({targets: [{isStage: true, blocks}]}).blocks, 60_000);
    });

    it('rejects a hugely nested input tree', () => {
        const blocks = {};
        const depth = 600;
        blocks.root = record({topLevel: true, inputs: {SUBSTACK: [2, 'n0']}});
        for (let i = 0; i < depth; i++) {
            blocks[`n${i}`] = record({inputs: {SUBSTACK: [2, i + 1 < depth ? `n${i + 1}` : 'leaf']}});
        }
        const project = {targets: [{isStage: true, blocks}]};
        assert.throws(() => guardProjectJson(project), error => error.message.includes('nesting'));
    });

    it('rejects a huge list', () => {
        const project = {
            targets: [{
                isStage: true,
                blocks: {},
                lists: {big: ['big', new Array(PROJECT_LIMITS.maxListItems + 1).fill('x')]},
            }],
        };
        assert.throws(() => guardProjectJson(project), error => error.message.includes('items'));
    });

    it('rejects too many targets', () => {
        const project = {
            targets: new Array(PROJECT_LIMITS.maxTargets + 1).fill(null).map(() => ({blocks: {}})),
        };
        assert.throws(() => guardProjectJson(project), error => error.message.includes('sprites'));
    });

    it('skips the block walk in player mode but keeps the other ceilings', () => {
        const {blocks} = sharedSuffixBomb();
        const project = {targets: [{isStage: true, blocks}]};
        assert.doesNotThrow(() => guardProjectJson(project, PROJECT_LIMITS, {validateBlocks: false}));
        assert.throws(
            () => guardProjectJson(
                {targets: [{blocks, lists: {big: ['big', new Array(PROJECT_LIMITS.maxListItems + 1).fill('x')]}}]},
                PROJECT_LIMITS,
                {validateBlocks: false},
            ),
            error => error.message.includes('items'),
        );
    });
});

describe('guardProjectInput', () => {
    it('accepts the bundled default project object', () => {
        assert.equal(guardProjectInput({targets: []}).kind, 'object');
    });

    it('accepts a real-shaped .sb3 archive', () => {
        const zip = buildZip([
            ['project.json', JSON.stringify({targets: []})],
            ['aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.svg', '<svg xmlns="http://www.w3.org/2000/svg"/>'],
            ['bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.wav', new Uint8Array(4_000)],
        ]);
        const info = guardProjectInput(zip);
        assert.equal(info.kind, 'zip');
        assert.equal(info.entries.length, 3);
    });

    it('rejects an archive above the compressed ceiling', () => {
        const bytes = new Uint8Array(PROJECT_LIMITS.maxCompressedBytes + 1);
        assert.throws(() => guardProjectInput(bytes), error => error.message.includes('archive'));
    });

    it('rejects a zip bomb from its central directory alone', () => {
        // Three assets that each claim to inflate to 100 MB: 300 MB in total, with no inflation.
        const zip = buildZip([
            ['project.json', '{"targets":[]}'],
            ['a.png', new Uint8Array(1)],
            ['b.png', new Uint8Array(1)],
            ['c.png', new Uint8Array(1)],
        ]);
        const bomb = patchUncompressedSizes(zip, {
            'a.png': 100 * 1024 * 1024,
            'b.png': 100 * 1024 * 1024,
            'c.png': 100 * 1024 * 1024,
        });
        const started = performance.now();
        assert.throws(() => guardProjectInput(bomb), error => error.message.includes('larger than'));
        assert.ok(performance.now() - started < 50, 'a zip bomb must be rejected before inflation');
    });

    it('rejects an oversized project.json entry', () => {
        const zip = patchUncompressedSizes(
            buildZip([['project.json', '{"targets":[]}']]),
            {'project.json': PROJECT_LIMITS.maxProjectJsonBytes + 1},
        );
        assert.throws(() => guardProjectInput(zip), error => error.message.includes('project.json'));
    });

    it('rejects a huge SVG costume', () => {
        const zip = patchUncompressedSizes(
            buildZip([['project.json', '{"targets":[]}'], ['c.svg', new Uint8Array(8)]]),
            {'c.svg': PROJECT_LIMITS.maxSvgBytes + 1},
        );
        assert.throws(() => guardProjectInput(zip), error => error.message.includes('SVG'));
    });

    it('rejects too many archive entries', () => {
        const entries = [['project.json', '{"targets":[]}']];
        for (let i = 0; i < PROJECT_LIMITS.maxZipEntries; i++) {
            entries.push([`${String(i).padStart(32, '0')}.png`, new Uint8Array(1)]);
        }
        const zip = buildZip(entries);
        assert.throws(() => guardProjectInput(zip), error => error.message.includes('files'));
    });

    it('rejects a raw project.json above the JSON ceiling', () => {
        const body = `{"targets":[],"pad":"${'x'.repeat(PROJECT_LIMITS.maxProjectJsonBytes)}"}`;
        assert.throws(() => guardProjectInput(body), error => error.message.includes('project.json'));
    });
});

describe('duplicate ZIP entries (#37)', () => {
    it('names every repeated entry case-insensitively', () => {
        const entries = [
            {name: 'project.json'},
            {name: 'dir/project.json'},
            {name: 'PROJECT.JSON'},
            {name: 'a.svg'},
            {name: 'a.svg'},
        ];
        const duplicates = duplicateEntryNames(entries);
        assert.deepEqual(duplicates, ['PROJECT.JSON', 'a.svg']);
    });

    it('rejects an archive that shadows project.json', () => {
        // The attachment: a benign `project.json` plus a malicious `dir/project.json`.
        const zip = buildZip([
            ['dir/project.json', '{"targets":[]}'],
            ['project.json', '{}'],
            ['dir/a.svg', '<svg xmlns="http://www.w3.org/2000/svg"/>'],
            ['a.svg', '<svg xmlns="http://www.w3.org/2000/svg"/>'],
        ]);
        assert.throws(() => guardProjectInput(zip), (error) => {
            assert.ok(error instanceof ProjectRejected);
            assert.match(error.message, /more than one 'project\.json' entry|more than one/);
            return true;
        });
    });

    it('rejects any duplicated asset name, not just project.json', () => {
        const zip = buildZip([
            ['project.json', '{"targets":[]}'],
            ['asset.svg', '<svg xmlns="http://www.w3.org/2000/svg"/>'],
            ['asset.svg', '<svg xmlns="http://www.w3.org/2000/svg"/>'],
        ]);
        assert.throws(() => guardProjectInput(zip), error => /more than one/.test(error.message));
    });

    it('accepts a normal archive with unique entries', () => {
        const zip = buildZip([
            ['project.json', '{"targets":[]}'],
            ['a.svg', '<svg xmlns="http://www.w3.org/2000/svg"/>'],
            ['b.png', new Uint8Array(4)],
        ]);
        assert.doesNotThrow(() => guardProjectInput(zip));
    });

    it('guardDuplicateEntries throws with the offending name', () => {
        assert.throws(
            () => guardDuplicateEntries([{name: 'project.json'}, {name: 'project.json'}]),
            error => error.message.includes('project.json'),
        );
    });
});

describe('orphan block cycles (#39)', () => {
    it('rejects a self-referencing next pointer that no root reaches', () => {
        // `a -> b -> b` with neither block topLevel: the root walk sees nothing, but any stack
        // walk from `b` spins forever.
        const blocks = {
            a: record({next: 'b'}),
            b: record({next: 'b'}),
        };
        assert.throws(
            () => guardProjectJson({targets: [{isStage: true, blocks}]}),
            (error) => {
                assert.equal(error.message, BLOCK_CYCLE_MESSAGE);
                return true;
            },
        );
    });

    it('rejects a two-record orphan cycle', () => {
        const blocks = {x: record({next: 'y'}), y: record({next: 'x'})};
        assert.throws(
            () => guardProjectJson({targets: [{isStage: true, blocks}]}),
            error => error.message === BLOCK_CYCLE_MESSAGE,
        );
    });

    it('accepts an orphan chain that is linear', () => {
        const blocks = {
            root: record({topLevel: true, next: 'o0'}),
            o0: record({next: 'o1'}),
            o1: record({next: null}),
        };
        assert.doesNotThrow(() => guardProjectJson({targets: [{isStage: true, blocks}]}));
    });

    it('assertNoOrphanCycles tolerates a shared orphan tail', () => {
        const blocks = {
            a: record({next: 'tail'}),
            b: record({next: 'tail'}),
            tail: record({next: null}),
        };
        assert.doesNotThrow(() => assertNoOrphanCycles(blocks, new Set()));
    });

    it('rejects the player-next-cycle shape (a -> b -> b)', () => {
        // The attachment's sprite1: `a(next=b, topLevel)` and `b(next=b, parent=a)`.
        const blocks = {
            a: record({topLevel: true, next: 'b'}),
            b: record({next: 'b', inputs: {STEPS: [1, [4, '10']]}}),
        };
        assert.throws(
            () => guardProjectJson({targets: [{isStage: true, blocks}]}),
            error => error.message === BLOCK_CYCLE_MESSAGE,
        );
    });
});

describe('guardSpriteJson (#50)', () => {
    it('rejects a sprite with an oversized list', () => {
        const sprite = {
            isStage: false,
            lists: {big: ['big', new Array(PROJECT_LIMITS.maxListItems + 1).fill('x')]},
            blocks: {},
        };
        assert.throws(() => guardSpriteJson(sprite), error => error.message.includes('items'));
    });

    it('rejects a sprite with a cyclic script', () => {
        const blocks = {
            a: record({topLevel: true, next: 'b'}),
            b: record({next: 'b'}),
        };
        assert.throws(
            () => guardSpriteJson({blocks}),
            error => error.message === BLOCK_CYCLE_MESSAGE,
        );
    });

    it('rejects a sprite with too many costumes', () => {
        const sprite = {costumes: new Array(PROJECT_LIMITS.maxCostumesPerTarget + 1).fill({}), blocks: {}};
        assert.throws(() => guardSpriteJson(sprite), error => error.message.includes('costumes'));
    });

    it('accepts a normal sprite', () => {
        const sprite = {costumes: [{name: 'c'}], sounds: [], lists: {}, blocks: {}, variables: {}};
        assert.deepEqual(guardSpriteJson(sprite), {blocks: 0, costumes: 1, sounds: 0});
    });
});

describe('SVG upload ceilings (#51)', () => {
    it('counts elements and nesting depth', () => {
        const flat = '<svg><g><rect/></g><rect/></svg>';
        assert.deepEqual(scanSvgComplexity(flat), {elements: 4, depth: 3});
        // Self-closing and close tags are balanced.
        assert.deepEqual(scanSvgComplexity('<svg/>'), {elements: 1, depth: 1});
        // Comments and CDATA do not count as elements.
        assert.deepEqual(scanSvgComplexity('<svg><!-- <rect> --><![CDATA[<x>]]></svg>'), {elements: 1, depth: 1});
    });

    it('rejects an oversized SVG byte stream', () => {
        const bytes = new Uint8Array(PROJECT_LIMITS.maxSvgBytes + 1);
        assert.throws(() => guardSvgUpload(bytes), error => error.message.includes('SVG'));
    });

    it('rejects an SVG nested deeper than the editor cap', () => {
        const depth = PROJECT_LIMITS.maxSvgDepth + 1;
        const svg = `<svg>${'<g>'.repeat(depth)}</g>`.replace(/<\/g>$/g, '') + '</g>'.repeat(depth) + '</svg>';
        assert.throws(() => guardSvgUpload(svg), error => error.message.includes('nesting'));
    });

    it('rejects an SVG with too many elements', () => {
        const count = PROJECT_LIMITS.maxSvgElements + 1;
        const svg = `<svg xmlns="http://www.w3.org/2000/svg">${'<rect/>'.repeat(count)}</svg>`;
        assert.throws(() => guardSvgUpload(svg), error => error.message.includes('elements'));
    });

    it('accepts a normal costume SVG', () => {
        const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>';
        assert.doesNotThrow(() => guardSvgUpload(svg));
        assert.doesNotThrow(() => guardSvgUpload(new TextEncoder().encode(svg)));
    });
});
