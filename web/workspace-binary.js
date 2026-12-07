// SPDX-License-Identifier: GPL-3.0-only
// Compact binary encoder for RustWarp host -> WASM events (workspaces, thumbnails,
// sound PCM buffers, and saved .sb3 archives). Eliminates multi-megabyte XML generation,
// JSON escaping, and double JSON/XML parsing on massive projects.

const encoder = new TextEncoder();

export const TAG_WORKSPACE_BINARY = 1;
export const TAG_COSTUME_THUMBNAIL = 2;
export const TAG_SOUND_SAMPLES = 3;
export const TAG_SOUND_DATA = 4;
export const TAG_PROJECT_SAVED = 5;

const WORKSPACE_MAGIC = 0x52574231; // "RWB1"
const NONE_U32 = 0xffffffff;

class BinWriter {
    constructor(initialCapacity = 4096) {
        this.buf = new Uint8Array(initialCapacity);
        this.view = new DataView(this.buf.buffer);
        this.pos = 0;
    }

    ensure(extra) {
        const needed = this.pos + extra;
        if (needed <= this.buf.byteLength) return;
        let next = this.buf.byteLength * 2;
        while (next < needed) next *= 2;
        const grown = new Uint8Array(next);
        grown.set(this.buf.subarray(0, this.pos));
        this.buf = grown;
        this.view = new DataView(grown.buffer);
    }

    u8(v) {
        this.ensure(1);
        this.buf[this.pos++] = v & 0xff;
    }

    u16(v) {
        this.ensure(2);
        this.view.setUint16(this.pos, v & 0xffff, true);
        this.pos += 2;
    }

    u32(v) {
        this.ensure(4);
        this.view.setUint32(this.pos, v >>> 0, true);
        this.pos += 4;
    }

    f32(v) {
        this.ensure(4);
        this.view.setFloat32(this.pos, Number.isFinite(v) ? v : 0, true);
        this.pos += 4;
    }

    bytes(u8) {
        this.u32(u8.byteLength);
        this.ensure(u8.byteLength);
        this.buf.set(u8, this.pos);
        this.pos += u8.byteLength;
    }

    rawBytes(u8) {
        this.ensure(u8.byteLength);
        this.buf.set(u8, this.pos);
        this.pos += u8.byteLength;
    }

    str(s) {
        const text = s == null ? '' : String(s);
        const len = text.length;
        if (len === 0) {
            this.u32(0);
            return;
        }
        // Fast path for ASCII strings (block IDs, opcodes, numbers, field names):
        // avoids allocating a temporary Uint8Array via TextEncoder per string.
        let ascii = true;
        for (let i = 0; i < len; i++) {
            if (text.charCodeAt(i) > 0x7f) {
                ascii = false;
                break;
            }
        }
        if (ascii) {
            this.u32(len);
            this.ensure(len);
            const buf = this.buf;
            let pos = this.pos;
            for (let i = 0; i < len; i++) {
                buf[pos++] = text.charCodeAt(i);
            }
            this.pos = pos;
            return;
        }
        this.bytes(encoder.encode(text));
    }

    f32Array(arr) {
        const len = arr.length;
        this.u32(len);
        const byteLen = len * 4;
        this.ensure(byteLen);
        const f32 = arr instanceof Float32Array ? arr : Float32Array.from(arr);
        const src = new Uint8Array(f32.buffer, f32.byteOffset, f32.byteLength);
        this.buf.set(src, this.pos);
        this.pos += byteLen;
    }

    finish() {
        return this.buf.subarray(0, this.pos);
    }
}

import {PROJECT_LIMITS, ProjectRejected, traverseBlockGraph} from './project-guard.js';

function encodeMutation(w, intern, mutation) {
    w.u32(intern(mutation.tagName || 'mutation'));
    const attrs = [];
    for (const prop in mutation) {
        if (!Object.prototype.hasOwnProperty.call(mutation, prop)) continue;
        if (prop === 'children' || prop === 'tagName') continue;
        let val = mutation[prop];
        if (prop === 'blockInfo' || (
            (prop === 'argumentids' || prop === 'argumentnames') && Array.isArray(val)
        )) {
            val = JSON.stringify(val);
        } else if (val == null) {
            val = String(val);
        } else {
            val = String(val);
        }
        attrs.push([prop, val]);
    }
    w.u16(attrs.length);
    for (let i = 0; i < attrs.length; i++) {
        w.u32(intern(attrs[i][0]));
        w.u32(intern(attrs[i][1]));
    }
    w.u32(intern(''));
    const children = Array.isArray(mutation.children) ? mutation.children : [];
    w.u16(children.length);
    for (let i = 0; i < children.length; i++) {
        encodeMutation(w, intern, children[i]);
    }
}

/**
 * Directly encode `vm.editingTarget` workspace (variables, comments, scripts, blocks)
 * into a compact deduplicated binary payload matching `Workspace::parse(xml)`.
 *
 * The block walk is the iterative single-owner traversal in `project-guard.js`, not a recursive
 * `toXML`-style expansion: a shared-suffix DAG such as project #700594743 is rejected before any
 * block is copied twice, and a 1,411-block linear `next` chain still encodes in one pass.
 * Returns `null` when the workspace cannot be encoded (no editing target).
 *
 * @throws {ProjectRejected} for a cyclic or shared block graph, or a graph above the ceilings.
 */
export function encodeWorkspaceBinary(vm) {
    const target = vm.editingTarget;
    if (!target) return null;

    const stage = vm.runtime.getTargetForStage();
    const strings = [];
    const stringMap = new Map();
    const intern = s => {
        const key = s == null ? '' : String(s);
        let id = stringMap.get(key);
        if (id === undefined) {
            id = strings.length;
            strings.push(key);
            stringMap.set(key, id);
        }
        return id;
    };

    const blocksMap = target.blocks._blocks;
    const targetComments = target.comments || {};

    // Collect variables (stage globals + target locals).
    const variables = [];
    if (stage?.variables) {
        for (const k in stage.variables) {
            if (Object.prototype.hasOwnProperty.call(stage.variables, k)) {
                variables.push({v: stage.variables[k], local: false});
            }
        }
    }
    if (!target.isStage && target.variables) {
        for (const k in target.variables) {
            if (Object.prototype.hasOwnProperty.call(target.variables, k)) {
                variables.push({v: target.variables[k], local: true});
            }
        }
    }

    // Standalone workspace comments (blockId === null).
    const comments = [];
    for (const k in targetComments) {
        if (!Object.prototype.hasOwnProperty.call(targetComments, k)) continue;
        const c = targetComments[k];
        if (c && c.blockId === null) {
            comments.push({comment: c, blockId: null});
        }
    }

    // Iterative single-owner walk over the target's blocks. Block ids are unique by construction,
    // so the encoder never needs the `id + '@'` disambiguation loop that made the old recursive
    // walk quadratic on a shared suffix.
    //
    // Roots come from `_scripts` in workspace order like `blocks.toXML()`
    // (`scratch-vm/src/engine/blocks.js:1171`), plus any `topLevel` record the script list has not
    // caught up with yet, so no reachable block is dropped.
    const rootIds = new Set();
    const scripts = target.blocks._scripts;
    if (Array.isArray(scripts)) {
        for (const id of scripts) {
            if (typeof id === 'string' && blocksMap[id]) rootIds.add(id);
        }
    }
    for (const k in blocksMap) {
        if (!Object.prototype.hasOwnProperty.call(blocksMap, k)) continue;
        if (blocksMap[k]?.topLevel) rootIds.add(k);
    }
    const roots = Array.from(rootIds);
    const walk = traverseBlockGraph(blocksMap, roots, {
        maxBlocks: PROJECT_LIMITS.maxTargetBlocks,
        maxDepth: PROJECT_LIMITS.maxInputDepth,
    });

    const orderedBlocks = new Array(walk.order.length);
    const assigned = new Map();
    for (let i = 0; i < walk.order.length; i++) {
        const origId = walk.order[i];
        const block = blocksMap[origId];
        assigned.set(origId, origId);
        if (block.comment && Object.prototype.hasOwnProperty.call(targetComments, block.comment)) {
            comments.push({comment: targetComments[block.comment], blockId: origId});
        }
        const bx = Number(block.x);
        const by = Number(block.y);
        orderedBlocks[i] = {
            id: origId,
            opcode: block.opcode || '',
            x: block.topLevel && Number.isFinite(bx) ? bx : 0,
            y: block.topLevel && Number.isFinite(by) ? by : 0,
            shadow: Boolean(block.shadow),
            fields: block.fields,
            inputs: [],
            next: null,
            mutation: block.mutation || null,
        };
    }

    for (let i = 0; i < walk.order.length; i++) {
        const origId = walk.order[i];
        const block = blocksMap[origId];
        const entry = orderedBlocks[i];
        if (block.inputs) {
            for (const key in block.inputs) {
                if (!Object.prototype.hasOwnProperty.call(block.inputs, key)) continue;
                const inp = block.inputs[key];
                if (!inp || (!inp.block && !inp.shadow)) continue;
                let activeId = null;
                let shadowId = null;
                if (inp.block && assigned.has(inp.block)) {
                    const child = blocksMap[inp.block];
                    const childAssigned = assigned.get(inp.block);
                    if (child.shadow) shadowId = childAssigned;
                    else activeId = childAssigned;
                }
                if (inp.shadow && inp.shadow !== inp.block && assigned.has(inp.shadow)) {
                    const shBlock = blocksMap[inp.shadow];
                    const shAssigned = assigned.get(inp.shadow);
                    if (shBlock.shadow) shadowId = shAssigned;
                    else if (!activeId) activeId = shAssigned;
                }
                entry.inputs.push({name: inp.name || key, active: activeId, shadow: shadowId});
            }
        }
        if (block.next && assigned.has(block.next)) {
            entry.next = assigned.get(block.next);
        }
    }

    // Write body first so the string table is completely populated before writing the header.
    const body = new BinWriter(Math.max(2048, orderedBlocks.length * 48));

    // Variables
    body.u32(variables.length);
    for (let i = 0; i < variables.length; i++) {
        const {v, local} = variables[i];
        body.u32(intern(v.id));
        body.u32(intern(v.name));
        body.u32(intern(v.type || ''));
        body.u8((local ? 1 : 0) | (v.isCloud ? 2 : 0));
    }

    // Comments
    body.u32(comments.length);
    for (let i = 0; i < comments.length; i++) {
        const {comment: c, blockId} = comments[i];
        body.u32(intern(c.id || `comment-${i}`));
        body.u32(blockId == null ? NONE_U32 : intern(blockId));
        body.u32(intern(c.text || ''));
        body.f32(c.x ?? 0);
        body.f32(c.y ?? 0);
        body.f32(c.width ?? 160);
        body.f32(c.height ?? 80);
        body.u8(c.minimized ? 1 : 0);
    }

    // Roots
    body.u32(roots.length);
    for (let i = 0; i < roots.length; i++) {
        body.u32(intern(roots[i]));
    }

    // Blocks
    body.u32(orderedBlocks.length);
    for (let i = 0; i < orderedBlocks.length; i++) {
        const b = orderedBlocks[i];
        body.u32(intern(b.id));
        body.u32(intern(b.opcode));
        body.f32(b.x);
        body.f32(b.y);
        const flags = (b.shadow ? 1 : 0) | (b.next != null ? 2 : 0) | (b.mutation ? 4 : 0);
        body.u8(flags);
        if (b.next != null) body.u32(intern(b.next));

        // Fields
        const fieldList = [];
        if (b.fields) {
            for (const fk in b.fields) {
                if (!Object.prototype.hasOwnProperty.call(b.fields, fk)) continue;
                const f = b.fields[fk];
                if (f) fieldList.push(f);
            }
        }
        body.u16(fieldList.length);
        for (let j = 0; j < fieldList.length; j++) {
            const f = fieldList[j];
            body.u32(intern(f.name));
            body.u32(intern(f.value == null ? '' : String(f.value)));
            body.u32(f.id ? intern(f.id) : NONE_U32);
            body.u32(typeof f.variableType === 'string' ? intern(f.variableType) : NONE_U32);
        }

        // Inputs
        body.u16(b.inputs.length);
        for (let j = 0; j < b.inputs.length; j++) {
            const inp = b.inputs[j];
            body.u32(intern(inp.name));
            body.u32(inp.active != null ? intern(inp.active) : NONE_U32);
            body.u32(inp.shadow != null ? intern(inp.shadow) : NONE_U32);
            const isStatement = inp.name.startsWith('SUBSTACK') || inp.name === 'custom_block';
            body.u8(isStatement ? 1 : 0);
        }

        if (b.mutation) {
            encodeMutation(body, intern, b.mutation);
        }
    }

    const bodyBytes = body.finish();

    // Final workspace blob = magic + string table + body.
    const out = new BinWriter(bodyBytes.byteLength + strings.length * 16 + 64);
    out.u32(WORKSPACE_MAGIC);
    out.u32(strings.length);
    for (let i = 0; i < strings.length; i++) {
        out.str(strings[i]);
    }
    out.rawBytes(bodyBytes);
    return out.finish();
}

export function frameWorkspaceBinary(targetId, payload) {
    const w = new BinWriter(payload.byteLength + 64);
    w.u8(TAG_WORKSPACE_BINARY);
    w.str(targetId);
    w.bytes(payload);
    return w.finish();
}

export function frameCostumeThumbnail(targetId, index, assetId, raster) {
    // `target`, `index`, the asset id, then the raster: `u32 width`, `u32 height` and
    // `width * height * 4` straight-alpha RGBA bytes. A failure reply is `0 x 0` with no bytes.
    // The receiver reads the same layout (rw-bridge `decode_binary_batch`).
    const rgba = raster ? raster.data : new Uint8ClampedArray(0);
    const w = new BinWriter(rgba.byteLength + 96);
    w.u8(TAG_COSTUME_THUMBNAIL);
    w.str(targetId);
    w.u32(index);
    w.str(assetId ?? '');
    w.u32(raster ? raster.width : 0);
    w.u32(raster ? raster.height : 0);
    w.bytes(rgba);
    return w.finish();
}

export function frameSoundSamples(targetId, index, assetId, sampleRate, channels) {
    const totalSamples = channels.reduce((sum, ch) => sum + ch.length, 0);
    const w = new BinWriter(totalSamples * 4 + 128);
    w.u8(TAG_SOUND_SAMPLES);
    w.str(targetId);
    w.u32(index);
    w.str(assetId);
    w.u32(sampleRate);
    w.u32(channels.length);
    for (let i = 0; i < channels.length; i++) {
        w.f32Array(channels[i]);
    }
    return w.finish();
}

export function frameSoundData(targetId, index, name, samples, rate, channels, size) {
    const w = new BinWriter(samples.length * 4 + 128);
    w.u8(TAG_SOUND_DATA);
    w.str(targetId);
    w.u32(index);
    w.str(name);
    w.u32(rate);
    w.u32(channels);
    w.u32(size);
    w.f32Array(samples);
    return w.finish();
}

export function frameProjectSaved(bytes) {
    const w = new BinWriter(bytes.byteLength + 16);
    w.u8(TAG_PROJECT_SAVED);
    w.bytes(bytes);
    return w.finish();
}

export function concatBinaryFrames(frames) {
    if (frames.length === 0) return null;
    if (frames.length === 1) return frames[0];
    let total = 0;
    for (let i = 0; i < frames.length; i++) total += frames[i].byteLength;
    const out = new Uint8Array(total);
    let pos = 0;
    for (let i = 0; i < frames.length; i++) {
        out.set(frames[i], pos);
        pos += frames[i].byteLength;
    }
    return out;
}
