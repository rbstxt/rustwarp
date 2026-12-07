// SPDX-License-Identifier: GPL-3.0-only
// Fast .sb3 loader using a zero-copy ZIP Central Directory parser, native Chromium
// DecompressionStream('deflate-raw') with filename deduplication, scratch-parser/sb3fix
// validation, and true MD5 asset caching.
// Falls back to vm.loadProject(data) for SB1/SB2/JSON/Zip64/non-standard inputs.

import validate from 'scratch-parser/lib/validate';
import {
    PROJECT_LIMITS,
    ProjectRejected,
    guardProjectInput,
    guardSpriteJson,
    guardSvgUpload,
    isSpriteJsonName,
    isSvgName,
} from './project-guard.js';

const EOCD_SIG = 0x06054b50;
const CD_SIG = 0x02014b50;
const LOCAL_SIG = 0x04034b50;

const textDecoder = new TextDecoder('utf-8');

function findEocd(view, len) {
    const minPos = Math.max(0, len - 22 - 65535);
    for (let pos = len - 22; pos >= minPos; pos--) {
        if (view.getUint32(pos, true) === EOCD_SIG) {
            const commentLen = view.getUint16(pos + 20, true);
            if (pos + 22 + commentLen === len) return pos;
        }
    }
    return -1;
}

function parseZipEntries(bytes) {
    const len = bytes.byteLength;
    if (len < 22) return null;
    const view = new DataView(bytes.buffer, bytes.byteOffset, len);
    const eocd = findEocd(view, len);
    if (eocd < 0) return null;

    const entryCount = view.getUint16(eocd + 10, true);
    const cdSize = view.getUint32(eocd + 12, true);
    const cdOffset = view.getUint32(eocd + 16, true);
    // Reject Zip64 or truncated central directory -> fall back to JSZip.
    if (entryCount === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) return null;
    if (cdOffset + cdSize > len) return null;

    const entries = new Map();
    let pos = cdOffset;
    for (let i = 0; i < entryCount; i++) {
        if (pos + 46 > len || view.getUint32(pos, true) !== CD_SIG) return null;
        const method = view.getUint16(pos + 10, true);
        const compSize = view.getUint32(pos + 20, true);
        const uncompSize = view.getUint32(pos + 24, true);
        const nameLen = view.getUint16(pos + 28, true);
        const extraLen = view.getUint16(pos + 30, true);
        const commentLen = view.getUint16(pos + 32, true);
        const localOffset = view.getUint32(pos + 42, true);
        if (compSize === 0xffffffff || uncompSize === 0xffffffff || localOffset === 0xffffffff) {
            return null;
        }
        if (method !== 0 && method !== 8) return null;
        const nameStart = pos + 46;
        const name = textDecoder.decode(bytes.subarray(nameStart, nameStart + nameLen));
        // Two entries with the same path are exactly the shadowing bug #37 relies on: `Map.set`
        // would keep the last one while scratch-vm's JSZip picks another. Refuse the archive rather
        // than silently pick a winner.
        if (entries.has(name)) return null;
        entries.set(name, {name, method, compSize, uncompSize, localOffset});
        pos = nameStart + nameLen + extraLen + commentLen;
    }
    return entries;
}

// Limit concurrent native DecompressionStream pipelines so Chromium spreads zlib
// work across worker threads without exhausting stream buffers on 1,000+ entries.
function createLimiter(maxConcurrent) {
    let active = 0;
    const queue = [];
    const next = () => {
        if (active >= maxConcurrent || queue.length === 0) return;
        active++;
        const {fn, resolve, reject} = queue.shift();
        Promise.resolve().then(fn).then(resolve, reject).finally(() => {
            active--;
            next();
        });
    };
    return fn => new Promise((resolve, reject) => {
        queue.push({fn, resolve, reject});
        next();
    });
}

async function inflateRawNative(compressed, expectedSize, limits = PROJECT_LIMITS) {
    const ds = new DecompressionStream('deflate-raw');
    const writer = ds.writable.getWriter();
    // Do not await write before reading; drain reader concurrently to avoid backpressure deadlock.
    // Attach a no-op rejection handler immediately so corrupt deflate streams never trigger
    // an unhandledrejection before we await writePromise below.
    const writePromise = writer.write(compressed).then(() => writer.close());
    writePromise.catch(() => {});
    const reader = ds.readable.getReader();
    const chunks = [];
    let total = 0;
    let readErr = null;
    try {
        for (;;) {
            const {done, value} = await reader.read();
            if (done) break;
            total += value.byteLength;
            // Zip-bomb guard: stop inflating as soon as the stream passes the per-entry ceiling,
            // instead of allocating the whole output first (project-guard.js:maxEntryBytes).
            if (total > limits.maxEntryBytes) {
                await reader.cancel().catch(() => {});
                throw new ProjectRejected(
                    `The project contains a file larger than the ${limits.maxEntryBytes} byte limit.`);
            }
            chunks.push(value);
        }
    } catch (err) {
        readErr = err;
    } finally {
        try {
            await writePromise;
        } catch (writeErr) {
            if (!readErr) readErr = writeErr;
        }
    }
    if (readErr) throw readErr;
    if (chunks.length === 1) return chunks[0];
    const out = new Uint8Array(total || expectedSize);
    let offset = 0;
    for (const chunk of chunks) {
        out.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return out;
}

function stripBackspaceControlChars(input) {
    // Matches scratch-parser/lib/parse.js:21-35.
    return input.replace(/(\\+)(b|u0008)/g, (match, backslash, code) => {
        if (backslash.length % 2 === 1) {
            return match.replace(`\\${code}`, '');
        }
        return match;
    });
}

/**
 * Enforce the archive-wide inflated-byte ceiling as entries are extracted
 * (`project-guard.js:maxUncompressedTotal`).
 */
function guardInflatedTotal(inflated, limits) {
    if (inflated.total > limits.maxUncompressedTotal) {
        throw new ProjectRejected(
            `The project expands to more than ${limits.maxUncompressedTotal / (1024 * 1024)} MB.`);
    }
}

function createFastZip(bytes, entries, limits = PROJECT_LIMITS) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const limit = createLimiter(24);
    const cache = new Map();
    const fileWrappers = new Map();
    // Running total of inflated bytes. A zip bomb hides its real cost inside the deflate streams,
    // so the central directory's declared sizes are not enough: count as we inflate and stop at
    // the ceiling (project-guard.js:maxUncompressedTotal).
    const inflated = {total: 0};

    const extractEntry = entry => {
        let promise = cache.get(entry.name);
        if (promise) return promise;
        promise = (async () => {
            const off = entry.localOffset;
            if (off + 30 > bytes.byteLength || view.getUint32(off, true) !== LOCAL_SIG) {
                throw new Error(`Invalid ZIP local header for ${entry.name}`);
            }
            const nameLen = view.getUint16(off + 26, true);
            const extraLen = view.getUint16(off + 28, true);
            const dataStart = off + 30 + nameLen + extraLen;
            const dataEnd = dataStart + entry.compSize;
            if (dataEnd > bytes.byteLength) {
                throw new Error(`Truncated ZIP entry ${entry.name}`);
            }
            const slice = bytes.subarray(dataStart, dataEnd);
            if (entry.method === 0) {
                inflated.total += slice.byteLength;
                guardInflatedTotal(inflated, limits);
                return slice.slice();
            }
            const out = await limit(() => inflateRawNative(slice, entry.uncompSize, limits));
            inflated.total += out.byteLength;
            guardInflatedTotal(inflated, limits);
            return out;
        })();
        cache.set(entry.name, promise);
        return promise;
    };

    const wrap = entry => {
        let wrapped = fileWrappers.get(entry.name);
        if (wrapped) return wrapped;
        wrapped = {
            name: entry.name,
            dir: entry.name.endsWith('/'),
            async(type) {
                return extractEntry(entry).then(u8 => {
                    switch (type) {
                    case 'uint8array':
                        return u8;
                    case 'string':
                    case 'text':
                        return textDecoder.decode(u8);
                    case 'arraybuffer':
                        return u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength);
                    default:
                        throw new Error(`Unsupported FastZip output type: ${type}`);
                    }
                });
            },
        };
        fileWrappers.set(entry.name, wrapped);
        return wrapped;
    };

    const files = Object.create(null);
    for (const entry of entries.values()) {
        files[entry.name] = wrap(entry);
    }

    return {
        files,
        file(query) {
            if (query instanceof RegExp) {
                const matched = [];
                for (const entry of entries.values()) {
                    if (query.test(entry.name)) matched.push(wrap(entry));
                }
                return matched;
            }
            const entry = entries.get(query);
            return entry ? wrap(entry) : null;
        },
    };
}

/**
 * Validate a `.sprite3`/`.sprite2` upload before `vm.addSprite` ever sees it.
 *
 * `vm.addSprite` runs scratch-parser's `unzip.js` and then `sb3.deserialize` with no malicious
 * project guard, so a sprite could carry a 200,000-item list, a cyclic script, a duplicate
 * `sprite.json` entry or a 20 MB SVG into a project that refuses the same content as `.sb3`
 * (bugs #50, #51). This parses the archive with the same central-directory reader as the fast
 * `.sb3` path, applies the byte/entry ceilings and duplicate check, validates `sprite.json`
 * against the per-target limits, and scans every SVG entry's complexity.
 *
 * @param {ArrayBuffer|Uint8Array} data Raw `.sprite3` bytes.
 * @param {{validateBlocks?: boolean}} [options] Block-graph walk (editor) or not (player).
 * @throws {ProjectRejected}
 */
export async function guardSpriteArchive(data, options = {}) {
    const validateBlocks = options.validateBlocks ?? true;
    let bytes;
    if (data instanceof ArrayBuffer) {
        bytes = new Uint8Array(data);
    } else if (ArrayBuffer.isView(data)) {
        bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    } else {
        return;
    }
    // The archive-wide ceilings (compressed, entry count, SVG bytes, project.json bytes) -- and the
    // duplicate-entry check -- are the same as a project's.
    guardProjectInput(bytes);
    if (typeof DecompressionStream !== 'function') return;
    if (bytes.byteLength < 22 || bytes[0] !== 0x50 || bytes[1] !== 0x4b) return;
    const entries = parseZipEntries(bytes);
    if (!entries) return;

    let spriteEntry = entries.get('sprite.json');
    if (!spriteEntry) {
        for (const entry of entries.values()) {
            if (isSpriteJsonName(entry.name) || /^([^/]*\/)?sprite\.json$/.test(entry.name)) {
                spriteEntry = entry;
                break;
            }
        }
    }
    if (!spriteEntry) return;
    if (spriteEntry.uncompSize > PROJECT_LIMITS.maxProjectJsonBytes) {
        throw new ProjectRejected(
            `sprite.json is larger than the ${PROJECT_LIMITS.maxProjectJsonBytes / (1024 * 1024)} MB limit.`);
    }

    const fastZip = createFastZip(bytes, entries);
    let spriteJson;
    try {
        const text = await fastZip.file(spriteEntry.name).async('string');
        spriteJson = JSON.parse(stripBackspaceControlChars(text));
    } catch (error) {
        if (error instanceof ProjectRejected) throw error;
        return;
    }
    guardSpriteJson(spriteJson, undefined, {validateBlocks});

    // Every SVG costume in the archive goes through the same element/nesting scan as an upload.
    for (const entry of entries.values()) {
        if (!isSvgName(entry.name)) continue;
        const svg = await fastZip.file(entry.name).async('uint8array');
        guardSvgUpload(svg, undefined, entry.name);
    }
}

/**
 * Best-effort extraction of `project.json` from raw `.sb3`/JSON input without modifying the VM.
 * Used to pre-check untrusted custom `extensionURLs` before `vm.quit()` / `vm.clear()`.
 *
 * Returns `null` for input that cannot be inspected. Ceiling violations are *not* swallowed by
 * the caller: `loadProject` runs [`guardProjectInput`] first, so a rejected archive never reaches
 * a scratch-vm/JSZip fallback.
 */
export async function extractProjectJson(data) {
    if (typeof data === 'string') {
        try {
            return JSON.parse(stripBackspaceControlChars(data));
        } catch {
            return null;
        }
    }
    if (data && typeof data === 'object' && !(data instanceof ArrayBuffer) && !ArrayBuffer.isView(data)) {
        return data;
    }
    if (typeof DecompressionStream !== 'function') return null;
    let bytes;
    if (data instanceof ArrayBuffer) {
        bytes = new Uint8Array(data);
    } else if (ArrayBuffer.isView(data)) {
        bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    } else {
        return null;
    }
    if (bytes.byteLength < 22 || bytes[0] !== 0x50 || bytes[1] !== 0x4b) return null;
    const entries = parseZipEntries(bytes);
    if (!entries) return null;
    let projectEntry = entries.get('project.json');
    if (!projectEntry) {
        for (const entry of entries.values()) {
            if (/^([^/]*\/)?project\.json$/.test(entry.name)) {
                projectEntry = entry;
                break;
            }
        }
    }
    if (!projectEntry) return null;
    try {
        const fastZip = createFastZip(bytes, entries);
        const text = await fastZip.file(projectEntry.name).async('string');
        return JSON.parse(stripBackspaceControlChars(text));
    } catch (error) {
        // A ceiling refusal (streaming inflate guard) must reach the caller's error dialog, not be
        // swallowed into a "no project.json" fallback that would hand the bytes to JSZip next.
        if (error instanceof ProjectRejected) throw error;
        return null;
    }
}

/**
 * Fast-path loader for binary .sb3 archives.
 *
 * Returns `'loaded'` if loaded via the fast path, `'aborted'` if cancelled by `precheck`,
 * `'fallback'` if the caller should fall back to `vm.loadProject(data)`, and `'rejected'` when a
 * ceiling in [`PROJECT_LIMITS`] refused the input. A rejected archive must never reach
 * `vm.loadProject`, because scratch-vm's JSZip path would inflate and deserialize the whole
 * payload — exactly the work the ceilings exist to avoid.
 */
export async function tryFastLoadSb3(vm, data, precheck = null) {
    if (typeof DecompressionStream !== 'function') return 'fallback';
    let bytes;
    if (data instanceof ArrayBuffer) {
        bytes = new Uint8Array(data);
    } else if (ArrayBuffer.isView(data)) {
        bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    } else {
        return 'fallback';
    }
    // Check ZIP magic ("PK\x03\x04" or "PK\x05\x06").
    if (bytes.byteLength < 22 || bytes[0] !== 0x50 || bytes[1] !== 0x4b) return 'fallback';

    const entries = parseZipEntries(bytes);
    if (!entries) return 'fallback';
    if (entries.size > PROJECT_LIMITS.maxZipEntries) {
        throw new ProjectRejected(
            `The project archive has more than ${PROJECT_LIMITS.maxZipEntries} files.`);
    }

    let projectEntry = entries.get('project.json');
    if (!projectEntry) {
        for (const entry of entries.values()) {
            if (/^([^/]*\/)?project\.json$/.test(entry.name)) {
                projectEntry = entry;
                break;
            }
        }
    }
    if (!projectEntry) return 'fallback';
    if (projectEntry.uncompSize > PROJECT_LIMITS.maxProjectJsonBytes) {
        throw new ProjectRejected(
            `project.json is larger than the ${PROJECT_LIMITS.maxProjectJsonBytes / (1024 * 1024)} MB limit.`);
    }

    const fastZip = createFastZip(bytes, entries);
    let projectJson;
    try {
        const text = await fastZip.file(projectEntry.name).async('string');
        projectJson = JSON.parse(stripBackspaceControlChars(text));
    } catch (error) {
        if (error instanceof ProjectRejected) throw error;
        return 'fallback';
    }

    // Only handle Scratch 3 projects on the fast path; let scratch-vm handle SB1/SB2.
    if (!projectJson || !Array.isArray(projectJson.targets)) return 'fallback';

    // Validate (and automatically repair via @turbowarp/sb3fix when possible).
    let validated;
    try {
        validated = await new Promise((resolve, reject) => {
            validate(false, projectJson, (err, res) => (err ? reject(err) : resolve(res)));
        });
    } catch {
        return 'fallback';
    }
    if (!validated || validated.projectVersion !== 3) return 'fallback';

    if (typeof precheck === 'function') {
        const ok = await precheck(validated);
        if (!ok) return 'aborted';
    }

    // During fast SB3 deserialization, reuse exact Asset instances for duplicate costumes by
    // computing true content MD5 (memoized per Uint8Array) rather than trusting ZIP filenames.
    const storage = vm.runtime.storage;
    const origCreateAsset = storage?.createAsset;
    const assetCache = new Map();
    const md5ByBuffer = new WeakMap();
    if (storage && origCreateAsset && typeof storage.md5 === 'function') {
        storage.createAsset = function fastCreateAsset(assetType, dataFormat, assetData, assetId, generateId) {
            if (generateId && !assetId && assetData instanceof Uint8Array) {
                let realMd5 = md5ByBuffer.get(assetData);
                if (!realMd5) {
                    realMd5 = storage.md5(assetData);
                    md5ByBuffer.set(assetData, realMd5);
                }
                const key = `${assetType?.name ?? ''}:${dataFormat}:${realMd5}`;
                let cached = assetCache.get(key);
                if (!cached) {
                    cached = origCreateAsset.call(this, assetType, dataFormat, assetData, realMd5, false);
                    assetCache.set(key, cached);
                }
                return cached;
            }
            return origCreateAsset.call(this, assetType, dataFormat, assetData, assetId, generateId);
        };
    }

    try {
        await vm.deserializeProject(validated, fastZip);
        vm.runtime.handleProjectLoaded();
        return 'loaded';
    } finally {
        if (storage && origCreateAsset) {
            storage.createAsset = origCreateAsset;
        }
    }
}
