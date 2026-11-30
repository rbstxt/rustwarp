// SPDX-License-Identifier: GPL-3.0-only
//
// Pre-work ceilings for untrusted project input (`.sb3` archives, `project.json`, block graphs).
//
// Why this exists
// ---------------
// Scratch project #700594743 ("多分1000405ブロックある。") is a 77.8 KB `project.json` with only
// 1,413 block records, but several blocks' `next` pointers share the same tail. Walking that
// graph the way `scratch-vm`'s `blocks.toXML()` does (recursively, without ownership tracking)
// materializes 998,471 block copies and needs 470M+ duplicate-id checks. TurboWarp's web player
// opens it in ~2 s because a player never builds a block workspace; an editor that eagerly
// serializes the workspace hangs instead.
//
// So RustWarp:
//   1. never materializes a workspace outside editor mode (web/events.js, web/host.js, and
//      crates/rw-native-runtime/js/host.js), and
//   2. rejects pathological graphs before any heavy work, here, with an iterative single-owner
//      walk that visits each block record at most once.
//
// Every ceiling below sits far above real projects. Measurements used for the floors:
//   - #700594743 playback floor: 77.8 KB project.json, 1 target, 1,413 block records,
//     1,411-block linear `next` path.
//   - Paper Minecraft (#10128407): ~4.2 MB .sb3, 30 targets, 748 costumes, 90 sounds,
//     ~15k block records.
// No imports, so `web/tests/project-guard.test.mjs` can load it directly in Node.

/** Raised for input that must not be loaded. The caller shows "Could not load project: <message>". */
export class ProjectRejected extends Error {
    constructor(message) {
        super(message);
        this.name = 'ProjectRejected';
    }
}

/**
 * Ceilings for project input. Mirrors `ProjectLimits` in
 * `crates/rw-host-core/src/project_guard.rs`; both sides document the same real-project floors.
 */
export const PROJECT_LIMITS = {
    /** Compressed `.sb3` bytes. Paper Minecraft is ~4.2 MB; Scratch's own upload cap is 50 MB. */
    maxCompressedBytes: 100 * 1024 * 1024,
    /**
     * Total bytes after inflation across every archive entry. Scratch's largest projects run
     * well under 100 MB; 256 MB leaves room for uncompressed audio while stopping a zip bomb.
     */
    maxUncompressedTotal: 256 * 1024 * 1024,
    /** Any single inflated entry (costume, sound, ...). */
    maxEntryBytes: 64 * 1024 * 1024,
    /** `project.json` before `JSON.parse`. */
    maxProjectJsonBytes: 32 * 1024 * 1024,
    /** `*.svg` costume entries; `fast-svg-skin.js` rasterizes them on load. */
    maxSvgBytes: 16 * 1024 * 1024,
    /** Archive entries (costumes + sounds + project.json). Paper Minecraft has ~850. */
    maxZipEntries: 10_000,
    /** Targets (stage included). Paper Minecraft has 30. */
    maxTargets: 1_000,
    /** Block records across every target. */
    maxTotalBlocks: 250_000,
    /**
     * Block records in one target. The runtime may still run a sprite this large.
     * The editor view caps what it lays out (`MAX_INGEST_BLOCKS` in
     * `crates/rw-blocks/src/model.rs`, 50_000) and reports the dropped tail.
     */
    maxTargetBlocks: 250_000,
    /**
     * Nested inputs, reporters and `SUBSTACK` alike. `next` chains are walked iteratively and
     * never count. Same number as `MAX_INPUT_DEPTH` in `crates/rw-blocks/src/model.rs`.
     * scratch-vm has no numeric cap: `walkStack` loops on `next`, and both `descendInput`
     * (`operator_add`) and `descendSubstack` (`control_forever`) recurse. 500 stays under a
     * typical JS call-stack overflow.
     */
    maxInputDepth: 500,
    /**
     * List length. TurboWarp's debugger addon warns at 200,000 items
     * (`reference/scratch-gui/src/addons/addons/debugger/userscript.js:709`), so that is the
     * practical upper bound Scratch projects rely on.
     */
    maxListItems: 200_000,
    /** Costumes per target / across the project. Paper Minecraft: 748 in total. */
    maxCostumesPerTarget: 2_000,
    maxCostumesTotal: 10_000,
    /** Sounds per target / across the project. Paper Minecraft: 90 in total. */
    maxSoundsPerTarget: 1_000,
    maxSoundsTotal: 5_000,
};

export const BLOCK_SHARED_MESSAGE = 'A block belongs to more than one script.';
export const BLOCK_CYCLE_MESSAGE = 'Project contains a loop in its scripts.';
export const BLOCK_LIMIT_MESSAGE = 'Project exceeds the maximum block limit.';
export const BLOCK_DEPTH_MESSAGE = 'Project exceeds the maximum script nesting limit.';

const EOCD_SIG = 0x06054b50;
const CD_SIG = 0x02014b50;

/** Serialized SB3 input descriptor kinds that name a block id (`sb3.js:57-99`). */
const INPUT_SAME_BLOCK_SHADOW = 1;
const INPUT_BLOCK_NO_SHADOW = 2;
const INPUT_DIFF_BLOCK_SHADOW = 3;
/** `primitiveOpcodeInfoMap` in `sb3.js`: each of these becomes its own block on load. */
const PRIMITIVE_KIND_MIN = 4;
const PRIMITIVE_KIND_MAX = 13;

const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key);

/** Yield one macrotask so the browser can paint between load stages. */
export function yieldToBrowser() {
    return new Promise(resolve => {
        if (typeof setTimeout === 'function') setTimeout(resolve, 0);
        else resolve();
    });
}

function asBytes(data) {
    if (data instanceof ArrayBuffer) return new Uint8Array(data);
    if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    return null;
}

function formatBytes(bytes) {
    const mb = bytes / (1024 * 1024);
    return `${Number.isInteger(mb) ? mb : mb.toFixed(1)} MB`;
}

export function isSvgName(name) {
    return /\.svg$/i.test(String(name));
}

export function isProjectJsonName(name) {
    return /^([^/]*\/)?project\.json$/.test(String(name));
}

function isBlockRecord(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Scan a ZIP central directory without inflating anything.
 * Returns `null` for input that is not a ZIP archive, which lets the caller fall back.
 */
export function scanZipEntries(bytes) {
    const len = bytes.byteLength;
    if (len < 22) return null;
    const view = new DataView(bytes.buffer, bytes.byteOffset, len);
    let eocd = -1;
    const minPos = Math.max(0, len - 22 - 65535);
    for (let pos = len - 22; pos >= minPos; pos--) {
        if (view.getUint32(pos, true) === EOCD_SIG) {
            const commentLen = view.getUint16(pos + 20, true);
            if (pos + 22 + commentLen === len) {
                eocd = pos;
                break;
            }
        }
    }
    if (eocd < 0) return null;
    const entryCount = view.getUint16(eocd + 10, true);
    const cdSize = view.getUint32(eocd + 12, true);
    const cdOffset = view.getUint32(eocd + 16, true);
    if (entryCount === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
        return {zip64: true, entries: [], totalUncompressed: 0};
    }
    if (cdOffset + cdSize > len) return null;
    const entries = [];
    let totalUncompressed = 0;
    let pos = cdOffset;
    for (let i = 0; i < entryCount; i++) {
        if (pos + 46 > len || view.getUint32(pos, true) !== CD_SIG) return null;
        const method = view.getUint16(pos + 10, true);
        const compSize = view.getUint32(pos + 20, true);
        const uncompSize = view.getUint32(pos + 24, true);
        const nameLen = view.getUint16(pos + 28, true);
        const extraLen = view.getUint16(pos + 30, true);
        const commentLen = view.getUint16(pos + 32, true);
        if (compSize === 0xffffffff || uncompSize === 0xffffffff) {
            return {zip64: true, entries: [], totalUncompressed: 0};
        }
        const nameStart = pos + 46;
        const nameEnd = nameStart + nameLen;
        if (nameEnd > len) return null;
        entries.push({
            name: new TextDecoder('utf-8').decode(bytes.subarray(nameStart, nameEnd)),
            method,
            compSize,
            uncompSize,
        });
        totalUncompressed += uncompSize;
        pos = nameEnd + extraLen + commentLen;
    }
    return {zip64: false, entries, totalUncompressed};
}

/**
 * Check raw project input before any parse or inflation.
 *
 * Only the size ceilings apply here, so player mode accepts every project TurboWarp accepts;
 * the block-graph walk happens later, in [`guardProjectJson`], and only in editor mode.
 *
 * @returns {{kind: 'json'|'object'|'bare'|'zip'|'unknown', entries: Array|null}}
 * @throws {ProjectRejected}
 */
export function guardProjectInput(data, limits = PROJECT_LIMITS) {
    if (typeof data === 'string') {
        // Bare serialized `project.json` (some `?project_url=` targets serve this).
        if (data.length > limits.maxProjectJsonBytes) {
            throw new ProjectRejected(
                `project.json is larger than the ${formatBytes(limits.maxProjectJsonBytes)} limit.`);
        }
        return {kind: 'json', entries: null};
    }
    if (data && typeof data === 'object' && !(data instanceof ArrayBuffer) && !ArrayBuffer.isView(data)) {
        // Already-parsed JSON (the bundled default project).
        return {kind: 'object', entries: null};
    }
    const bytes = asBytes(data);
    if (!bytes) return {kind: 'unknown', entries: null};
    if (bytes.byteLength > limits.maxCompressedBytes) {
        throw new ProjectRejected(
            `The project archive is larger than the ${formatBytes(limits.maxCompressedBytes)} limit.`);
    }
    // ZIP magic "PK" (local file header, or an empty archive's EOCD).
    const isZip = bytes.byteLength >= 2 && bytes[0] === 0x50 && bytes[1] === 0x4b;
    if (!isZip) {
        // SB1/SB2 or a bare `project.json` body.
        if (bytes.byteLength > limits.maxProjectJsonBytes) {
            throw new ProjectRejected(
                `project.json is larger than the ${formatBytes(limits.maxProjectJsonBytes)} limit.`);
        }
        return {kind: 'bare', entries: null};
    }
    const scan = scanZipEntries(bytes);
    if (!scan) return {kind: 'zip', entries: null};
    if (scan.zip64) {
        throw new ProjectRejected('The project archive uses ZIP64, which is not supported.');
    }
    if (scan.entries.length > limits.maxZipEntries) {
        throw new ProjectRejected(
            `The project archive has more than ${limits.maxZipEntries} files.`);
    }
    for (const entry of scan.entries) {
        if (entry.uncompSize > limits.maxEntryBytes) {
            throw new ProjectRejected(
                `'${entry.name}' is larger than the ${formatBytes(limits.maxEntryBytes)} file limit.`);
        }
        if (isSvgName(entry.name) && entry.uncompSize > limits.maxSvgBytes) {
            throw new ProjectRejected(
                `'${entry.name}' is larger than the ${formatBytes(limits.maxSvgBytes)} SVG limit.`);
        }
        if (isProjectJsonName(entry.name) && entry.uncompSize > limits.maxProjectJsonBytes) {
            throw new ProjectRejected(
                `project.json is larger than the ${formatBytes(limits.maxProjectJsonBytes)} limit.`);
        }
    }
    if (scan.totalUncompressed > limits.maxUncompressedTotal) {
        throw new ProjectRejected(
            `The project expands to more than ${formatBytes(limits.maxUncompressedTotal)}.`);
    }
    return {kind: 'zip', entries: scan.entries};
}

/**
 * Child block ids of one record, for both the serialized SB3 shape
 * (`{next, inputs: {NAME: [kind, id, shadowId?]}}`) and scratch-vm's hydrated shape
 * (`{next, inputs: {NAME: {name, block, shadow}}}`), which differ only in the nesting.
 */
function inputRefs(block) {
    const refs = [];
    const inputs = block.inputs;
    if (!inputs || typeof inputs !== 'object') return refs;
    for (const key in inputs) {
        if (!hasOwn(inputs, key)) continue;
        const input = inputs[key];
        if (Array.isArray(input)) {
            // Kinds 1..3 name block ids when the slot is a string. A nested primitive
            // (`[1, [4, '0']]`) is not an id; `hasPrimitiveLiteralInput` counts its depth.
            const kind = input[0];
            if (kind === INPUT_SAME_BLOCK_SHADOW || kind === INPUT_BLOCK_NO_SHADOW) {
                if (typeof input[1] === 'string') refs.push(input[1]);
            } else if (kind === INPUT_DIFF_BLOCK_SHADOW) {
                if (typeof input[1] === 'string') refs.push(input[1]);
                if (typeof input[2] === 'string' && input[2] !== input[1]) refs.push(input[2]);
            }
        } else if (input && typeof input === 'object') {
            if (typeof input.block === 'string') refs.push(input.block);
            if (typeof input.shadow === 'string' && input.shadow !== input.block) {
                refs.push(input.shadow);
            }
        }
    }
    return refs;
}

/** A `[kind, value, …]` primitive (`sb3.js` `deserializeInputDesc`), not a block id. */
function isPrimitiveDesc(value) {
    if (!Array.isArray(value) || value.length < 2 || typeof value[0] !== 'number') return false;
    return value[0] >= PRIMITIVE_KIND_MIN && value[0] <= PRIMITIVE_KIND_MAX;
}

/**
 * True when a serialized input will hydrate into a shadow (or primitive) block that is not a
 * record in this map yet.
 *
 * `deserializeInputDesc` (`sb3.js`) turns a kind 4–13 array nested in a kind 1–3 slot into its
 * own block, one level deeper than the parent. A top-level kind >= 4 is not that case:
 * `deserializeInputs` treats anything other than kinds 1 and 2 as kind 3 and reads the next
 * slot as a block id. Hydrated inputs are objects and are walked via [`inputRefs`].
 */
function hasPrimitiveLiteralInput(block) {
    const inputs = block.inputs;
    if (!inputs || typeof inputs !== 'object') return false;
    for (const key in inputs) {
        if (!hasOwn(inputs, key)) continue;
        const input = inputs[key];
        if (!Array.isArray(input)) continue;
        const kind = input[0];
        if (kind === INPUT_SAME_BLOCK_SHADOW || kind === INPUT_BLOCK_NO_SHADOW) {
            if (isPrimitiveDesc(input[1])) return true;
        } else if (kind === INPUT_DIFF_BLOCK_SHADOW) {
            if (isPrimitiveDesc(input[1]) || isPrimitiveDesc(input[2])) return true;
        }
    }
    return false;
}

/**
 * Walk a block graph iteratively, enforcing single ownership and the block/depth ceilings.
 *
 * `owned` visits each record at most once, so a shared-suffix DAG is rejected on the first
 * second reference instead of expanding exponentially: `#700594743` fails after ~1,413 steps
 * (well under a millisecond) rather than materializing 998,471 copies. A block that is still on
 * the current walk path when it is referenced again is a cycle; any other repeat means the block
 * belongs to two parents ("A block belongs to more than one script.").
 *
 * Returns the pre-order list of reachable block ids (roots first, inputs before `next`) matching
 * `scratch-vm/src/engine/blocks.js:1171-1260` (`toXML`) traversal order, so callers can encode in
 * one linear pass.
 *
 * @throws {ProjectRejected}
 */
export function traverseBlockGraph(blocksMap, roots, limits = {}) {
    const maxBlocks = limits.maxBlocks ?? PROJECT_LIMITS.maxTotalBlocks;
    const maxDepth = limits.maxDepth ?? PROJECT_LIMITS.maxInputDepth;
    const owned = new Set();
    const onChain = new Set();
    const order = [];
    const stack = [];
    for (let i = roots.length - 1; i >= 0; i--) {
        stack.push({id: roots[i], depth: 0, exit: false});
    }
    while (stack.length > 0) {
        const frame = stack.pop();
        if (frame.exit) {
            onChain.delete(frame.id);
            continue;
        }
        const id = frame.id;
        if (typeof id !== 'string') continue;
        if (!isBlockRecord(blocksMap[id])) {
            // `scratch-vm` tolerates dangling ids (`blocks.js:1188-1190`); so do we.
            continue;
        }
        if (owned.has(id)) {
            throw new ProjectRejected(
                onChain.has(id) ? BLOCK_CYCLE_MESSAGE : BLOCK_SHARED_MESSAGE);
        }
        owned.add(id);
        if (owned.size > maxBlocks) {
            throw new ProjectRejected(
                `${BLOCK_LIMIT_MESSAGE.replace(/\.$/, '')} (${maxBlocks}).`);
        }
        if (frame.depth > maxDepth) {
            throw new ProjectRejected(
                `${BLOCK_DEPTH_MESSAGE.replace(/\.$/, '')} (${maxDepth}).`);
        }
        onChain.add(id);
        order.push(id);
        // The exit marker pops the id after every child of this frame is finished.
        stack.push({id, depth: frame.depth, exit: true});
        const block = blocksMap[id];
        // A numeric (or other primitive) literal is not a record here, but scratch-vm installs
        // it as a shadow block at `depth + 1`. Counting only real ids lets an `operator_add`
        // at depth 500 pass, then workspace encoding rejects the shadow at depth 501.
        if (hasPrimitiveLiteralInput(block) && frame.depth + 1 > maxDepth) {
            throw new ProjectRejected(
                `${BLOCK_DEPTH_MESSAGE.replace(/\.$/, '')} (${maxDepth}).`);
        }
        const children = [];
        for (const ref of inputRefs(block)) {
            children.push({id: ref, depth: frame.depth + 1, exit: false});
        }
        if (typeof block.next === 'string') {
            // A `next` chain keeps the same nesting depth: 1,411 sequential blocks are fine and
            // never recurse (`scratch-vm`'s own `blockToXML` recursion depth is the real risk).
            children.push({id: block.next, depth: frame.depth, exit: false});
        }
        for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);
    }
    return {order, blocks: owned.size};
}

function targetBlockRoots(blocksMap) {
    const roots = [];
    for (const id in blocksMap) {
        if (!hasOwn(blocksMap, id)) continue;
        const block = blocksMap[id];
        if (isBlockRecord(block) && block.topLevel) roots.push(id);
    }
    return roots;
}

function checkListItems(name, value, limits) {
    if (!Array.isArray(value)) return;
    if (value.length > limits.maxListItems) {
        throw new ProjectRejected(
            `List '${name}' has more than ${limits.maxListItems} items.`);
    }
}

/**
 * Enforce the target/asset/list ceilings on a parsed `project.json`, and, when `validateBlocks`
 * is set (editor mode), the single-owner block-graph walk.
 *
 * @throws {ProjectRejected} with a message for the invalid-project dialog.
 */
export function guardProjectJson(projectJson, limits = PROJECT_LIMITS, options = {}) {
    const validateBlocks = options.validateBlocks ?? true;
    if (!projectJson || typeof projectJson !== 'object') return {targets: 0, blocks: 0};
    const targets = projectJson.targets;
    if (!Array.isArray(targets)) return {targets: 0, blocks: 0};
    if (targets.length > limits.maxTargets) {
        throw new ProjectRejected(`The project has more than ${limits.maxTargets} sprites.`);
    }
    let totalBlocks = 0;
    let totalCostumes = 0;
    let totalSounds = 0;
    for (const target of targets) {
        if (!target || typeof target !== 'object') continue;
        const costumes = Array.isArray(target.costumes) ? target.costumes : [];
        const sounds = Array.isArray(target.sounds) ? target.sounds : [];
        totalCostumes += costumes.length;
        totalSounds += sounds.length;
        if (costumes.length > limits.maxCostumesPerTarget) {
            throw new ProjectRejected(
                `A sprite has more than ${limits.maxCostumesPerTarget} costumes.`);
        }
        if (sounds.length > limits.maxSoundsPerTarget) {
            throw new ProjectRejected(
                `A sprite has more than ${limits.maxSoundsPerTarget} sounds.`);
        }
        const lists = target.lists;
        if (lists && typeof lists === 'object') {
            for (const key in lists) {
                if (!hasOwn(lists, key)) continue;
                const list = lists[key];
                if (!Array.isArray(list)) continue;
                checkListItems(typeof list[0] === 'string' ? list[0] : key, list[1], limits);
            }
        }
        const blocks = target.blocks;
        if (!isBlockRecord(blocks)) continue;
        const blockCount = Object.keys(blocks).length;
        if (blockCount > limits.maxTargetBlocks) {
            throw new ProjectRejected(
                `${BLOCK_LIMIT_MESSAGE.replace(/\.$/, '')} (${limits.maxTargetBlocks}).`);
        }
        if (validateBlocks) {
            const walk = traverseBlockGraph(blocks, targetBlockRoots(blocks), {
                maxBlocks: limits.maxTargetBlocks,
                maxDepth: limits.maxInputDepth,
            });
            totalBlocks += walk.blocks;
        } else {
            totalBlocks += blockCount;
        }
        if (totalBlocks > limits.maxTotalBlocks) {
            throw new ProjectRejected(
                `${BLOCK_LIMIT_MESSAGE.replace(/\.$/, '')} (${limits.maxTotalBlocks}).`);
        }
    }
    if (totalCostumes > limits.maxCostumesTotal) {
        throw new ProjectRejected(`The project has more than ${limits.maxCostumesTotal} costumes.`);
    }
    if (totalSounds > limits.maxSoundsTotal) {
        throw new ProjectRejected(`The project has more than ${limits.maxSoundsTotal} sounds.`);
    }
    return {targets: targets.length, blocks: totalBlocks};
}
