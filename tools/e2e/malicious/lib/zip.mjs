// SPDX-License-Identifier: GPL-3.0-only
//
// Streaming ZIP writer for the malicious-project fixtures.
//
// Unlike `tools/e2e/fixtures.mjs` (a small in-memory writer for hand-made test projects), the
// adversarial fixtures need:
//   * entries whose expanded size is megabytes to gigabytes while the archive stays tiny (the
//     "zip bomb" case) — the expanded payload is never fully allocated;
//   * entries far larger than a comfortable Node buffer (a 200 MB asset), streamed from disk;
//   * byte-for-byte reproducible output, so a CI run can be compared with a later one.
//
// Every entry uses a fixed DOS timestamp (1980-01-01 00:00), so two generator runs over the same
// inputs produce identical archives.

import {createReadStream, createWriteStream} from 'node:fs';
import {stat, unlink} from 'node:fs/promises';
import {once} from 'node:events';
import zlib from 'node:zlib';

const LOCAL_SIG = 0x04034b50;
const CENTRAL_SIG = 0x02014b50;
const EOCD_SIG = 0x06054b50;
const STORED = 0;
const DEFLATE = 8;
const FLAG_UTF8 = 0x0800;
const VERSION_20 = 20;
const DOS_TIME = 0;
const DOS_DATE = 0x21; // 1980-01-01, the earliest valid DOS date.

const CHUNK = 4 << 20;
const ZERO_CHUNK = Buffer.alloc(CHUNK, 0);

const CRC_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
        table[n] = c >>> 0;
    }
    return table;
})();

/**
 * CRC32 of `buffer`, continuing from `previous` (0 for a fresh checksum).
 * Uses Node's native `zlib.crc32` when present (Node >= 22.2); otherwise the table loop.
 *
 * @param {Buffer|Uint8Array} buffer
 * @param {number} previous
 * @returns {number}
 */
export function crc32(buffer, previous = 0) {
    if (typeof zlib.crc32 === 'function') return zlib.crc32(buffer, previous) >>> 0;
    let c = (previous ^ 0xFFFFFFFF) >>> 0;
    for (const byte of buffer) c = CRC_TABLE[(c ^ byte) & 0xFF] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
}

function zeroChunk(size) {
    return size === ZERO_CHUNK.length ? ZERO_CHUNK : ZERO_CHUNK.subarray(0, size);
}

/** Yield `size` zero bytes in 4 MiB chunks without allocating the whole run. */
async function* zerosSource(size) {
    for (let written = 0; written < size; written += CHUNK) {
        yield zeroChunk(Math.min(CHUNK, size - written));
    }
}

/** Yield the contents of `path` in 4 MiB chunks. */
async function* fileSource(path) {
    for await (const chunk of createReadStream(path, {highWaterMark: CHUNK})) yield chunk;
}

async function writeAll(stream, buffer) {
    if (!stream.write(buffer)) await once(stream, 'drain');
}

/**
 * Expand `source` through a deflater to `target`, returning `{crc, size, compSize}` for the
 * expanded bytes. Single pass: CRC and compression see the same chunks.
 */
async function deflateSourceTo(source, target) {
    const out = createWriteStream(target);
    const deflater = zlib.createDeflateRaw({level: 6, memLevel: 9});
    let compSize = 0;
    let size = 0;
    let crc = 0;
    deflater.on('data', chunk => {
        compSize += chunk.length;
        out.write(chunk);
    });
    const outDone = once(out, 'finish');
    for await (const chunk of source) {
        crc = crc32(chunk, crc);
        size += chunk.length;
        if (!deflater.write(chunk)) await once(deflater, 'drain');
    }
    deflater.end();
    await once(deflater, 'end');
    out.end();
    await outDone;
    return {crc, size, compSize};
}

/** CRC32 and length of a file, read in 4 MiB chunks. */
export async function fingerprintFile(path) {
    const {size} = await stat(path);
    let crc = 0;
    let read = 0;
    for await (const chunk of fileSource(path)) {
        crc = crc32(chunk, crc);
        read += chunk.length;
    }
    if (read !== size) throw new Error(`${path}: read ${read} of ${size} bytes`);
    return {crc, size};
}

function localHeader({name, method, crc, compSize, size}) {
    const header = Buffer.alloc(30);
    header.writeUInt32LE(LOCAL_SIG, 0);
    header.writeUInt16LE(VERSION_20, 4);
    header.writeUInt16LE(FLAG_UTF8, 6);
    header.writeUInt16LE(method, 8);
    header.writeUInt16LE(DOS_TIME, 10);
    header.writeUInt16LE(DOS_DATE, 12);
    header.writeUInt32LE(crc, 14);
    header.writeUInt32LE(compSize, 18);
    header.writeUInt32LE(size, 22);
    header.writeUInt16LE(name.length, 26);
    header.writeUInt16LE(0, 28);
    return Buffer.concat([header, name]);
}

function centralHeader(entry) {
    const header = Buffer.alloc(46);
    header.writeUInt32LE(CENTRAL_SIG, 0);
    header.writeUInt16LE(VERSION_20, 4);
    header.writeUInt16LE(VERSION_20, 6);
    header.writeUInt16LE(FLAG_UTF8, 8);
    header.writeUInt16LE(entry.method, 10);
    header.writeUInt16LE(DOS_TIME, 12);
    header.writeUInt16LE(DOS_DATE, 14);
    header.writeUInt32LE(entry.crc, 16);
    header.writeUInt32LE(entry.compSize, 20);
    header.writeUInt32LE(entry.size, 24);
    header.writeUInt16LE(entry.name.length, 28);
    header.writeUInt16LE(0, 30); // extra
    header.writeUInt16LE(0, 32); // comment
    header.writeUInt16LE(0, 34); // disk
    header.writeUInt16LE(0, 36); // internal attrs
    header.writeUInt32LE(0, 38); // external attrs
    header.writeUInt32LE(entry.localOffset, 42);
    return Buffer.concat([header, entry.name]);
}

/**
 * Write a ZIP archive to `path`.
 *
 * Each entry is one of:
 *   `{name, data}`                  in-memory payload, deflated,
 *   `{name, file}`                  a file on disk, stored uncompressed,
 *   `{name, file, deflate: true}`   a file on disk, deflated,
 *   `{name, zeros}`                 `zeros` expanded zero bytes, deflated (a bomb entry),
 *   `{name, zeros, store: true}`    `zeros` expanded zero bytes, stored uncompressed.
 *
 * `tmpDir` holds compressed copies of streamed entries and is cleaned up afterwards.
 *
 * @param {string} path archive to write
 * @param {Array<object>} specs entries, written in order
 * @param {{tmpDir: string}} options
 * @returns {Promise<{bytes: number, entries: Array<{name: string, size: number, compSize: number}>}>}
 */
export async function writeZip(path, specs, {tmpDir}) {
    const out = createWriteStream(path);
    const central = [];
    const tmpFiles = [];
    let offset = 0;

    const emit = async buffer => {
        await writeAll(out, buffer);
        offset += buffer.length;
    };

    try {
        for (const spec of specs) {
            const name = Buffer.from(spec.name, 'utf8');
            const base = `zip-${central.length}-${process.pid}`;
            const temp = `${tmpDir}/${base}.tmp`;
            let entry;

            if (spec.data !== undefined) {
                const data = Buffer.isBuffer(spec.data) ? spec.data : Buffer.from(String(spec.data), 'utf8');
                const comp = zlib.deflateRawSync(data, {level: 6});
                entry = {name, method: DEFLATE, file: temp, compSize: comp.length,
                    size: data.length, crc: crc32(data), prefixed: comp};
            } else if (spec.zeros !== undefined) {
                if (spec.store) {
                    /* Stored bombs still need a CRC before the header; a native CRC over zeros is fast. */
                    let crc = 0;
                    for await (const chunk of zerosSource(spec.zeros)) crc = crc32(chunk, crc);
                    entry = {name, method: STORED, source: () => zerosSource(spec.zeros),
                        compSize: spec.zeros, size: spec.zeros, crc};
                } else {
                    tmpFiles.push(temp);
                    const {crc, size, compSize} = await deflateSourceTo(zerosSource(spec.zeros), temp);
                    entry = {name, method: DEFLATE, file: temp, compSize, size, crc};
                }
            } else if (spec.file !== undefined) {
                if (spec.deflate) {
                    tmpFiles.push(temp);
                    const {crc, size, compSize} = await deflateSourceTo(fileSource(spec.file), temp);
                    entry = {name, method: DEFLATE, file: temp, compSize, size, crc};
                } else {
                    const {crc, size} = await fingerprintFile(spec.file);
                    entry = {name, method: STORED, source: () => fileSource(spec.file),
                        compSize: size, size, crc};
                }
            } else {
                throw new Error(`entry ${spec.name} has no data, file or zeros`);
            }

            entry.localOffset = offset;
            await emit(localHeader(entry));

            if (entry.prefixed) {
                await emit(entry.prefixed);
            } else if (entry.file !== undefined) {
                let read = 0;
                for await (const chunk of fileSource(entry.file)) {
                    await emit(chunk);
                    read += chunk.length;
                }
                if (read !== entry.compSize) {
                    throw new Error(`${spec.name}: streamed ${read} of ${entry.compSize} bytes`);
                }
            } else {
                let read = 0;
                for await (const chunk of entry.source()) {
                    await emit(chunk);
                    read += chunk.length;
                }
                if (read !== entry.compSize) {
                    throw new Error(`${spec.name}: streamed ${read} of ${entry.compSize} bytes`);
                }
            }

            central.push(entry);
            console.log(`  + ${spec.name}: ${entry.method === DEFLATE ? 'deflate' : 'stored'}, ` +
                `${entry.size} bytes expanded, ${entry.compSize} bytes in the archive`);
        }

        const centralStart = offset;
        for (const entry of central) await emit(centralHeader(entry));
        const centralSize = offset - centralStart;
        const end = Buffer.alloc(22);
        end.writeUInt32LE(EOCD_SIG, 0);
        end.writeUInt16LE(0, 4);
        end.writeUInt16LE(0, 6);
        end.writeUInt16LE(central.length, 8);
        end.writeUInt16LE(central.length, 10);
        end.writeUInt32LE(centralSize, 12);
        end.writeUInt32LE(centralStart, 16);
        end.writeUInt16LE(0, 20);
        await emit(end);
    } finally {
        out.end();
        await once(out, 'finish');
        await Promise.all(tmpFiles.map(file => unlink(file).catch(() => {})));
    }

    return {
        bytes: offset,
        entries: central.map(entry => ({name: entry.name.toString('utf8'), size: entry.size,
            compSize: entry.compSize})),
    };
}
