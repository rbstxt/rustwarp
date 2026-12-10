// SPDX-License-Identifier: GPL-3.0-only
//
// Property tests for `web/project-guard.js`: the pre-work ceilings on untrusted project input.
//
// Sources:
//   reference/scratch-vm/src/serialization/sb3.js:41-99      input descriptor kinds and primitives
//   reference/scratch-vm/src/engine/blocks.js:1171-1260      `toXML`, the walk this mirrors
//   reference/scratch-vm/src/engine/blocks.js:1188-1190      dangling ids are tolerated
//   reference/scratch-gui/src/addons/addons/debugger/userscript.js:709   the 200k-list warning
//
// The contract these properties pin: on *any* input a project can carry, the guard either accepts
// or raises `ProjectRejected` with a message the invalid-project dialog can show. A `TypeError`
// here is a crash in the load path, not a rejected project, and the whole point of the module is
// to be the safe first stop for hostile input.
//
// Rejections that need a specific size (a zip bomb, a 200k list, a 500-deep script) are exercised
// with scaled-down copies of `PROJECT_LIMITS`, so the generated inputs actually cross the ceiling
// while the code path stays the same. The production numbers are pinned by
// `web/tests/project-guard.test.mjs`.
import { expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";

import {
    BLOCK_CYCLE_MESSAGE,
    BLOCK_DEPTH_MESSAGE,
    BLOCK_LIMIT_MESSAGE,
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
    isProjectJsonName,
    isSpriteJsonName,
    isSvgName,
    scanSvgComplexity,
    scanZipEntries,
    traverseBlockGraph,
} from "../../web/project-guard.js";

/** Run `fn`, turning a non-`ProjectRejected` throw into a readable failure message. */
function rejection(fn) {
    try {
        fn();
        return null;
    } catch (error) {
        if (error instanceof ProjectRejected) return error.message;
        throw new Error(`${error?.name ?? "Error"}: ${error?.message ?? error}`);
    }
}

/**
 * `PROJECT_LIMITS` scaled to single digits, so a generated project crosses every ceiling. Only
 * the numbers differ: `guardProjectJson`, `guardSpriteJson`, `guardProjectInput` and
 * `guardSvgUpload` check against whatever `limits` they are handed.
 */
const TIGHT = {
    ...PROJECT_LIMITS,
    maxCompressedBytes: 8,
    maxUncompressedTotal: 8,
    maxEntryBytes: 4,
    maxProjectJsonBytes: 8,
    maxSvgBytes: 4,
    maxSvgDepth: 1,
    maxSvgElements: 2,
    maxZipEntries: 1,
    maxTargets: 1,
    maxTotalBlocks: 2,
    maxTargetBlocks: 2,
    maxInputDepth: 1,
    maxListItems: 1,
    maxCostumesPerTarget: 1,
    maxCostumesTotal: 1,
    maxSoundsPerTarget: 1,
    maxSoundsTotal: 1,
};

/** JSON-ish leaves a `project.json` may carry, including values a hostile file can send. */
const leafGen = gen.oneOf(
    gen.constant(null),
    gen.bool(),
    gen.int({min: -10, max: 10}),
    gen.string({maxLength: 12}),
    gen.constant(undefined),
);

/** Block ids a graph can name (and fail to name) — few distinct values so collisions happen. */
const blockIdGen = gen.oneOf(
    gen.string({maxLength: 2}),
    gen.constantFrom("a", "b", "c"),
    gen.int({min: 0, max: 3}).map(String),
);

/** A block record with the shapes the guard's two walkers understand. */
const blockGen = gen.record({
    topLevel: gen.bool(),
    next: gen.option(gen.oneOf(blockIdGen, gen.int({min: 0, max: 7}), gen.constant(null))),
    inputs: gen.option(gen.array(
        gen.oneOf(
            // Serialized shape: `[kind, blockId, shadowId?]`.
            gen.tuple(
                gen.int({min: 1, max: 3}),
                gen.oneOf(blockIdGen, gen.int({min: 0, max: 13}), gen.constant(null)),
                gen.option(gen.oneOf(blockIdGen, gen.int({min: 4, max: 13}))),
            ),
            // Hydrated shape: `{name, block, shadow}`.
            gen.record({
                name: gen.string({maxLength: 4}),
                block: gen.option(blockIdGen),
                shadow: gen.option(blockIdGen),
            }),
            leafGen,
        ),
        {maxLength: 3},
    )),
});

/** A `blocks` map: a few records, plus whatever junk a hostile file puts in the same object. */
const blocksMapGen = gen.map(
    gen.oneOf(blockIdGen, gen.int({min: 0, max: 9}).map(String)),
    gen.oneOf(blockGen, leafGen, gen.array(leafGen, {maxLength: 2})),
    {maxLength: 4},
).map(entries => Object.fromEntries(entries));

/** A target / sprite body with the members the guard counts. */
const targetGen = gen.record({
    blocks: gen.oneOf(leafGen, blocksMapGen, gen.array(leafGen, {maxLength: 2})),
    costumes: gen.oneOf(leafGen, gen.array(leafGen, {maxLength: 3})),
    sounds: gen.oneOf(leafGen, gen.array(leafGen, {maxLength: 3})),
    lists: gen.oneOf(leafGen, blocksMapGen),
});

// `guardProjectJson` runs on the `JSON.parse` output of a project the user opened. Whatever the
// file says — wrong types, arrays where objects belong, `null` everywhere — the guard must answer
// "accepted" or `ProjectRejected`, never a `TypeError` out of the load path.
propTest(
    "project-guard: guardProjectJson only ever accepts or rejects",
    property(
        gen.oneOf(
            gen.oneOf(gen.constant(null), gen.constant(undefined), gen.int({min: -5, max: 5}),
                gen.string({maxLength: 8}), gen.array(leafGen, {maxLength: 3})),
            gen.record({
                targets: gen.oneOf(leafGen, gen.array(targetGen, {maxLength: 3})),
            }),
        ),
        projectJson => {
            for (const limits of [PROJECT_LIMITS, TIGHT]) {
                const message = rejection(() =>
                    guardProjectJson(projectJson, limits, {validateBlocks: true}));
                if (message === null) continue;
                expect(message.length > 0).toBe(true);
            }
        },
    ),
);

// The same for `.sprite3` uploads (`vm.addSprite` applied none of these checks, bug #50).
propTest(
    "project-guard: guardSpriteJson only ever accepts or rejects",
    property(
        gen.oneOf(leafGen, gen.array(leafGen, {maxLength: 3}), targetGen),
        spriteJson => {
            for (const limits of [PROJECT_LIMITS, TIGHT]) {
                for (const validateBlocks of [true, false]) {
                    const message = rejection(() =>
                        guardSpriteJson(spriteJson, limits, {validateBlocks}));
                    if (message === null) continue;
                    expect(message.length > 0).toBe(true);
                }
            }
        },
    ),
);

const entryGen = gen.oneOf(
    gen.string({maxLength: 12}),
    gen.constantFrom(
        "project.json", "dir/project.json", "PROJECT.JSON", "sprite.json", "a/sprite.json",
        "costume.svg", "costume.SVG", "sound.wav", "", "/",
    ),
);

// `.swap-assets` / `dir/project.json` shadowing (bug #37) is decided on entry names only, so the
// duplicate scan must be exact for every name an archive can carry: case-insensitive matches are
// duplicates, one report per repeated key, and every report names one of the archive's entries.
propTest(
    "project-guard: duplicateEntryNames reports exactly the repeated keys",
    property(gen.array(entryGen, {maxLength: 5}), names => {
        const entries = names.map(name => ({name, compSize: 0, uncompSize: 0}));
        const duplicates = duplicateEntryNames(entries);

        const counts = new Map();
        for (const name of names) {
            const key = name.toLowerCase();
            counts.set(key, (counts.get(key) ?? 0) + 1);
        }
        const repeatedKeys = [...counts].filter(([, count]) => count > 1).map(([key]) => key);

        // One report per repeated key (not per extra occurrence), and nothing else.
        expect(duplicates.length).toBe(repeatedKeys.length);
        expect(new Set(duplicates.map(name => name.toLowerCase())).size).toBe(duplicates.length);
        for (const name of duplicates) {
            // Every reported name is one of the archive's own entries and repeats a key.
            expect(names.includes(name)).toBe(true);
            expect(counts.get(name.toLowerCase()) > 1).toBe(true);
        }
    }),
);

/**
 * Archive names a real upload carries, distinct case-insensitively, so the property below is about
 * double JSON entries (bug #37) rather than about the duplicate-name rule above.
 */
const archiveNameGen = gen.uniqueArray(
    gen.constantFrom(
        "project.json", "dir/project.json", "sprite.json", "a/sprite.json",
        "costume.svg", "sound.wav", "dir/costume.svg",
    ),
    {maxLength: 4, by: name => name.toLowerCase()},
);

// `guardDuplicateEntries` exists for the subtler bypass: `dir/project.json` and `project.json` have
// distinct names, but scratch-parser's unzip picks the first regex match while `fast-sb3.js` reads
// the root file, so two of either must be refused. Its sprite check is scratch-parser's own
// pattern, which also accepts a directory prefix (`project-guard.js:193`), while
// `isSpriteJsonName` is the root-only predicate `vm.addSprite` uses.
propTest(
    "project-guard: guardDuplicateEntries refuses two project.json or two sprite.json entries",
    property(archiveNameGen, names => {
        const entries = names.map(name => ({name, compSize: 0, uncompSize: 0}));
        const message = rejection(() => guardDuplicateEntries(entries));

        const projectJsons = names.filter(name => isProjectJsonName(name)).length;
        const spriteJsons = names.filter(name => /^([^/]*\/)?sprite\.json$/.test(name)).length;
        const shouldReject = projectJsons > 1 || spriteJsons > 1;

        expect(message !== null).toBe(shouldReject);
        if (message === null) return;
        // The project.json check runs first (`project-guard.js:190-195`).
        expect(message.includes(projectJsons > 1 ? "project.json" : "sprite.json")).toBe(true);
    }),
);

// `scanSvgComplexity` runs on uploaded costume text of any length and shape, so it must be total,
// and the nesting it reports can never exceed the elements it counted.
propTest(
    "project-guard: scanSvgComplexity is total and stays within its own counts",
    property(
        gen.oneOf(
            gen.string({maxLength: 40}),
            gen.stringOf(gen.constantFrom("<", ">", "/", "!", "-", "[", "]", "?", "a", " "), {maxLength: 24}),
            gen.stringOf(
                gen.constantFrom("<g>", "</g>", "<rect/>", "<!-- x -->", "<![CDATA[x]]>", "<?xml?>"),
                {maxLength: 8},
            ),
        ),
        text => {
            const scan = scanSvgComplexity(text);
            expect(Number.isInteger(scan.elements)).toBe(true);
            expect(Number.isInteger(scan.depth)).toBe(true);
            expect(scan.elements >= 0).toBe(true);
            expect(scan.depth >= 0 && scan.depth <= scan.elements).toBe(true);
            // A document with no markup at all counts nothing.
            if (!text.includes("<")) expect(scan).toEqual({elements: 0, depth: 0});
        },
    ),
);

// Nested markup: the depth the scan reports is the nesting the document really has, so
// `maxSvgDepth` refuses exactly the markup the paint importer would. A well-formed chain of `n`
// elements nests `n` deep.
propTest(
    "project-guard: scanSvgComplexity counts a well-formed nest exactly",
    property(gen.int({min: 0, max: 40}), depth => {
        const text = `${"<g>".repeat(depth)}<rect/>${"</g>".repeat(depth)}`;
        const scan = scanSvgComplexity(text);
        expect(scan.elements).toBe(depth + 1);
        expect(scan.depth).toBe(depth + 1);
    }),
);

// `guardSvgUpload` is the upload-path check for one costume (bug #51). It must accept or reject
// every string and every byte string, and a rejection must name a limit the user can understand.
propTest(
    "project-guard: guardSvgUpload only ever accepts or rejects",
    property(
        gen.oneOf(
            gen.string({maxLength: 40}),
            gen.stringOf(gen.constantFrom("<g>", "</g>", "<rect/>"), {maxLength: 10}),
            gen.bytes({maxLength: 20}),
        ),
        input => {
            for (const limits of [PROJECT_LIMITS, TIGHT]) {
                const message = rejection(() => guardSvgUpload(input, limits));
                if (message === null) continue;
                expect(message.includes("SVG")).toBe(true);
            }
        },
    ),
);

// ... and the ceiling it enforces is the one it was given: a document at the ceiling passes, one
// level or one element past it is refused with the matching message.
propTest(
    "project-guard: guardSvgUpload accepts exactly the documents under the ceiling",
    property(gen.int({min: 0, max: 5}), depth => {
        const text = `${"<g>".repeat(depth)}<rect/>${"</g>".repeat(depth)}`;
        const elements = depth + 1;
        expect(scanSvgComplexity(text)).toEqual({elements, depth: elements});

        // `guardSvgUpload` checks bytes, then depth, then the element count.
        expect(rejection(() =>
            guardSvgUpload(text, {...PROJECT_LIMITS, maxSvgDepth: elements, maxSvgElements: elements})))
            .toBe(null);
        const tooDeep = rejection(() =>
            guardSvgUpload(text, {...PROJECT_LIMITS, maxSvgDepth: elements - 1}));
        expect(tooDeep.includes("nesting depth")).toBe(true);
        const tooMany = rejection(() =>
            guardSvgUpload(text, {...PROJECT_LIMITS, maxSvgElements: elements - 1}));
        expect(tooMany.includes("SVG elements")).toBe(true);
        // The byte ceiling is checked before anything is scanned.
        const tooBig = rejection(() =>
            guardSvgUpload(text, {...PROJECT_LIMITS, maxSvgBytes: text.length - 1}));
        expect(tooBig.includes("SVG limit")).toBe(true);
    }),
);

// `guardProjectInput` is the first thing a download meets: strings, ArrayBuffers, views, parsed
// objects and arbitrary junk all reach it, and it must answer with a kind or a rejection.
propTest(
    "project-guard: guardProjectInput only ever accepts or rejects",
    property(
        gen.oneOf(
            gen.string({maxLength: 32}),
            gen.bytes({maxLength: 40}),
            gen.bytes({maxLength: 40}).map(bytes => bytes.buffer),
            gen.array(leafGen, {maxLength: 3}),
            gen.record({targets: gen.array(leafGen, {maxLength: 2})}),
            gen.constant(null),
            gen.constant(undefined),
            gen.int({min: -5, max: 5}),
        ),
        data => {
            const kinds = ["json", "object", "bare", "zip", "unknown"];
            for (const limits of [PROJECT_LIMITS, TIGHT]) {
                let kind = null;
                const message = rejection(() => {
                    kind = guardProjectInput(data, limits).kind;
                });
                if (message === null) expect(kinds.includes(kind)).toBe(true);
                else expect(message.length > 0).toBe(true);
            }
        },
    ),
);

// `scanZipEntries` never inflates: it must return a scan or `null` for any byte string, and the
// entries it reports must add up to the total it reports.
propTest(
    "project-guard: scanZipEntries is total and consistent on arbitrary bytes",
    property(gen.bytes({maxLength: 64}), bytes => {
        const scan = scanZipEntries(bytes);
        if (scan === null) return;
        const total = scan.entries.reduce((sum, entry) => sum + entry.uncompSize, 0);
        expect(scan.totalUncompressed).toBe(total);
        for (const entry of scan.entries) {
            expect(typeof entry.name).toBe("string");
            expect(entry.uncompSize >= 0 && entry.compSize >= 0).toBe(true);
        }
    }),
);

// `traverseBlockGraph` walks a graph a project can shape however it likes (shared tails, cycles,
// dangling ids, non-record values). It must answer with the pre-order list or a rejection, and the
// ids it returns must be unique — that is what keeps the walk linear on the shared-suffix bomb.
propTest(
    "project-guard: traverseBlockGraph walks each record at most once or rejects",
    property(
        blocksMapGen,
        gen.array(blockIdGen, {maxLength: 3}),
        (blocksMap, roots) => {
            let walk = null;
            // Block ids here are at most 2 chars, so the generated maps hold a handful of records;
            // a graph this small never reaches the production ceilings.
            const message = rejection(() => {
                walk = traverseBlockGraph(blocksMap, roots);
            });
            if (walk === null) {
                // A rejection names a cycle or a shared block.
                expect([BLOCK_CYCLE_MESSAGE, BLOCK_SHARED_MESSAGE].some(text => message.includes(text)))
                    .toBe(true);
                return;
            }
            expect(new Set(walk.order).size).toBe(walk.order.length);
            expect(walk.blocks).toBe(walk.order.length);
            for (const id of walk.order) expect(Object.hasOwn(blocksMap, id)).toBe(true);
        },
    ),
);

/**
 * A linear script of `length` records, `b0` -> `b1` -> … , with `b0` the only script root.
 */
function linearScript(length) {
    const blocks = {};
    for (let index = 0; index < length; index++) {
        blocks[`b${index}`] = {
            topLevel: index === 0,
            next: index + 1 < length ? `b${index + 1}` : null,
            inputs: {},
        };
    }
    return blocks;
}

/**
 * A script nested `depth` inputs deep: `b0` has an input naming `b1`, and so on, with the last
 * record a leaf. This is the shape `maxInputDepth` exists for.
 */
function nestedScript(depth) {
    const blocks = {};
    for (let index = 0; index < depth; index++) {
        blocks[`n${index}`] = {
            topLevel: index === 0,
            next: null,
            inputs: {
                NUM: [1, index + 1 < depth ? `n${index + 1}` : [4, "0"]],
            },
        };
    }
    return blocks;
}

// A `next` chain is walked iteratively and never counts toward the nesting depth
// (`project-guard.js:546-550`), so a long linear script passes at `maxDepth: 1`.
propTest(
    "project-guard: a linear next chain is one level deep whatever its length",
    property(gen.int({min: 1, max: 12}), length => {
        const blocks = linearScript(length);
        const walk = traverseBlockGraph(blocks, ["b0"], {maxBlocks: length, maxDepth: 1});
        expect(walk.blocks).toBe(length);
        // One more record than the ceiling refuses the walk.
        const message = rejection(() =>
            traverseBlockGraph(blocks, ["b0"], {maxBlocks: length - 1, maxDepth: 1}));
        expect(message !== null).toBe(true);
        expect(message.includes(BLOCK_LIMIT_MESSAGE.replace(/\.$/, ""))).toBe(true);
    }),
);

// Nesting does count: a chain deeper than `maxDepth` is refused with the depth message, and a
// chain exactly at the ceiling passes.
propTest(
    "project-guard: nested inputs count toward maxInputDepth",
    property(gen.int({min: 1, max: 6}), depth => {
        const blocks = nestedScript(depth);
        const walk = traverseBlockGraph(blocks, ["n0"], {maxBlocks: 100, maxDepth: depth});
        expect(walk.blocks).toBe(depth);
        const message = rejection(() =>
            traverseBlockGraph(blocks, ["n0"], {maxBlocks: 100, maxDepth: depth - 1}));
        expect(message !== null).toBe(true);
        expect(message.includes(BLOCK_DEPTH_MESSAGE.replace(/\.$/, ""))).toBe(true);
    }),
);

// Dangling ids are tolerated, like scratch-vm's own walk (`blocks.js:1188-1190`): a record that
// points at a missing block must not throw and must not be counted.
propTest(
    "project-guard: traversing a dangling next id is not a rejection",
    property(gen.constantFrom("missing", "x", "", "0", "zzz"), missing => {
        const blocks = {root: {topLevel: true, next: missing, inputs: {}}};
        const walk = traverseBlockGraph(blocks, ["root"]);
        expect(walk.order).toEqual(["root"]);
        expect(walk.blocks).toBe(1);
    }),
);

// Sharing one record from two parents is refused before it is expanded: this is the
// #700594743 shape, where a naive walk materializes 998,471 copies of the same tail.
propTest(
    "project-guard: a shared block is refused, not expanded",
    property(gen.int({min: 1, max: 8}), width => {
        const blocks = linearScript(width);
        // Two roots that both lead into the same linear tail.
        blocks.headA = {topLevel: true, next: "b0", inputs: {}};
        blocks.headB = {topLevel: true, next: "b0", inputs: {}};
        const message = rejection(() => traverseBlockGraph(blocks, ["headA", "headB"]));
        expect(message).toBe(BLOCK_SHARED_MESSAGE);
    }),
);

// A cycle any script can reach is refused too, whatever `next`/input shape closes it.
propTest(
    "project-guard: a reachable cycle is refused",
    property(gen.int({min: 1, max: 4}), gen.bool(), (length, throughInput) => {
        const blocks = linearScript(length);
        if (throughInput) {
            blocks[`b${length - 1}`].inputs = {NUM: [1, "b0"]};
        } else {
            blocks[`b${length - 1}`].next = "b0";
        }
        expect(rejection(() => traverseBlockGraph(blocks, ["b0"]))).toBe(BLOCK_CYCLE_MESSAGE);
    }),
);

// Dangling ids are tolerated, like scratch-vm's own walk (`blocks.js:1188-1190`): a record that
// points at a missing block must not throw and must not be counted.
propTest(
    "project-guard: dangling block ids are skipped, not rejected",
    property(gen.array(gen.string({maxLength: 3}), {maxLength: 3}), missing => {
        const blocks = {
            root: {topLevel: true, next: missing[0] ?? null, inputs: {}},
        };
        const walk = traverseBlockGraph(blocks, ["root"]);
        expect(walk.order).toEqual(["root"]);
        expect(walk.blocks).toBe(1);
    }),
);

// An orphan cycle (bug #39: two records pointing at each other with no `topLevel` root) is
// reachable by no script, so the root walk misses it and `assertNoOrphanCycles` must catch it —
// and must agree with the message the dialog shows.
propTest(
    "project-guard: an orphan cycle is refused and an orphan chain is not",
    property(gen.bool(), cycle => {
        const blocks = cycle
            ? {
                a: {topLevel: false, next: "b", inputs: {}},
                b: {topLevel: false, next: "a", inputs: {}},
            }
            : {
                a: {topLevel: false, next: "b", inputs: {}},
                b: {topLevel: false, next: null, inputs: {}},
            };
        const walk = traverseBlockGraph(blocks, []);
        expect(walk.blocks).toBe(0);
        const message = rejection(() => assertNoOrphanCycles(blocks, new Set(walk.order)));
        if (cycle) expect(message).toBe(BLOCK_CYCLE_MESSAGE);
        else expect(message).toBe(null);
    }),
);

// Names decide which entries the size ceilings and the JSON parse apply to; the predicates must
// agree with each other and with the patterns scratch-parser uses.
propTest(
    "project-guard: entry-name predicates agree with each other",
    property(gen.string({maxLength: 20}), name => {
        expect(isProjectJsonName(name)).toBe(/^([^/]*\/)?project\.json$/.test(name));
        expect(isSpriteJsonName(name)).toBe(name === "sprite.json");
        expect(isSvgName(name)).toBe(/\.svg$/i.test(name));
        // `vm.addSprite` only reads a root `sprite.json`; the archive scan also accepts a
        // directory prefix, exactly like scratch-parser's unzip (`project-guard.js:193`).
        if (isSpriteJsonName(name)) {
            expect(isProjectJsonName(name)).toBe(false);
            expect(/^([^/]*\/)?sprite\.json$/.test(name)).toBe(true);
        }
    }),
);
