#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-only
//
// Self-test for the malicious-project fixture generator.
//
// The E2E suites trust `gen.mjs` completely: if the archives are malformed, truncated or
// non-deterministic, every downstream measurement is meaningless. This script checks the
// generated output without a browser or the desktop binary, so the fixtures job fails fast:
//
//   1. every fixture directory has its `.sb3` and a `project.json` entry in the archive;
//   2. `project.json` parses (with the recursion limit raised for the deep fixtures);
//   3. costumes/sounds reference files that are actually in the archive — this is what makes a
//      decompression bomb a bomb instead of an unused entry;
//   4. re-generating one small fixture produces byte-identical output (determinism).
//
// Usage: node tools/e2e/malicious/selftest.mjs [--fixtures DIR] [--gen DIR]

import {readFile, readdir, stat, mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {inflateRawSync} from 'node:zlib';

const execFileAsync = promisify(execFile);

const HERE = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const argOf = name => {
    const index = args.indexOf(name);
    return index >= 0 ? args[index + 1] : null;
};
const FIXTURES_DIR = argOf('--fixtures') ?? join(HERE, 'out', 'fixtures');
const GEN = join(HERE, 'gen.mjs');

const failures = [];
const checks = [];

function check(name, condition, detail = '') {
    checks.push({name, passed: Boolean(condition), detail});
    console.log(`${condition ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
    if (!condition) failures.push(`${name}${detail ? `: ${detail}` : ''}`);
    return condition;
}

/** Minimal ZIP reader: enough to enumerate entries and extract stored/deflated payloads. */
export function readZip(bytes) {
    const eocdMin = Math.max(0, bytes.length - 22 - 65535);
    let eocd = -1;
    for (let pos = bytes.length - 22; pos >= eocdMin; pos--) {
        if (bytes.readUInt32LE(pos) === 0x06054b50 && pos + 22 + bytes.readUInt16LE(pos + 20) === bytes.length) {
            eocd = pos;
            break;
        }
    }
    if (eocd < 0) throw new Error('no end-of-central-directory record');
    const count = bytes.readUInt16LE(eocd + 10);
    let pos = bytes.readUInt32LE(eocd + 16);
    const entries = [];
    for (let i = 0; i < count; i++) {
        if (bytes.readUInt32LE(pos) !== 0x02014b50) throw new Error(`bad central header #${i}`);
        const method = bytes.readUInt16LE(pos + 10);
        const compSize = bytes.readUInt32LE(pos + 20);
        const size = bytes.readUInt32LE(pos + 24);
        const nameLen = bytes.readUInt16LE(pos + 28);
        const extraLen = bytes.readUInt16LE(pos + 30);
        const commentLen = bytes.readUInt16LE(pos + 32);
        const localOffset = bytes.readUInt32LE(pos + 42);
        const name = bytes.toString('utf8', pos + 46, pos + 46 + nameLen);
        pos += 46 + nameLen + extraLen + commentLen;

        const localName = bytes.readUInt16LE(localOffset + 26);
        const localExtra = bytes.readUInt16LE(localOffset + 28);
        const dataStart = localOffset + 30 + localName + localExtra;
        const raw = bytes.subarray(dataStart, dataStart + compSize);
        entries.push({
            name,
            method,
            size,
            compSize,
            data: method === 0 ? raw : inflateRawSync(raw),
        });
    }
    return entries;
}

async function main() {
    let manifest;
    try {
        manifest = JSON.parse(await readFile(join(FIXTURES_DIR, 'manifest.json'), 'utf8'));
    } catch (error) {
        console.error(`No manifest at ${FIXTURES_DIR}/manifest.json: ${error.message}`);
        process.exit(1);
    }

    const built = manifest.fixtures.filter(f => !f.skipped && f.sb3);
    check('manifest lists fixtures', manifest.fixtures.length > 0, `${manifest.fixtures.length} entries`);
    check('manifest has built fixtures', built.length > 0, `${built.length} built`);

    for (const fixture of built) {
        const path = join(FIXTURES_DIR, fixture.sb3);
        const size = await stat(path).then(s => s.size).catch(() => 0);
        if (!check(`${fixture.id}: .sb3 exists`, size > 0, `${size} bytes`)) continue;

        let entries;
        try {
            entries = readZip(await readFile(path));
        } catch (error) {
            check(`${fixture.id}: archive parses`, false, error.message);
            continue;
        }
        const names = new Set(entries.map(entry => entry.name));
        check(`${fixture.id}: has project.json`, names.has('project.json'), names.size + ' entries');

        let json = null;
        const projectEntry = entries.find(entry => entry.name === 'project.json');
        if (projectEntry) {
            try {
                json = JSON.parse(projectEntry.data.toString('utf8'));
                check(`${fixture.id}: project.json parses`, true,
                    `${json.targets?.length ?? 0} targets, ${projectEntry.data.length} bytes`);
            } catch (error) {
                check(`${fixture.id}: project.json parses`, false, error.message.slice(0, 120));
            }
        }
        if (!json) continue;

        // Every referenced asset must be in the archive, otherwise the loader never touches it.
        const referenced = [];
        for (const target of json.targets ?? []) {
            for (const costume of target.costumes ?? []) {
                referenced.push(costume.md5ext ?? `${costume.assetId}.${costume.dataFormat}`);
            }
            for (const sound of target.sounds ?? []) {
                referenced.push(sound.md5ext ?? `${sound.assetId}.${sound.dataFormat}`);
            }
        }
        const missing = referenced.filter(name => !names.has(name));
        check(`${fixture.id}: every costume/sound is in the archive`, missing.length === 0,
            missing.length ? `missing ${missing.slice(0, 3).join(', ')}` : `${new Set(referenced).size} assets`);

        // The bomb fixtures must really expand far past their archive size.
        if (fixture.id.startsWith('zip-')) {
            const expanded = entries.reduce((sum, entry) => sum + entry.size, 0);
            const ratio = expanded / size;
            check(`${fixture.id}: expands past 20x its archive size`, ratio > 20,
                `${(expanded / 1e6).toFixed(0)} MB from ${(size / 1e6).toFixed(2)} MB (${ratio.toFixed(0)}x)`);
        }
    }

    // Determinism: regenerate one small fixture and compare bytes.
    const sample = built.find(fixture => (fixture.archiveBytes ?? 0) < 5_000_000 && !fixture.projectId);
    if (sample) {
        const temp = await mkdtemp(join(tmpdir(), 'malicious-selftest-'));
        try {
            await execFileAsync(process.execPath, [GEN, '--out', temp, '--no-real', '--only', sample.id],
                {maxBuffer: 16 * 1024 * 1024});
            const original = await readFile(join(FIXTURES_DIR, sample.sb3));
            const regenerated = await readFile(join(temp, sample.id, `${sample.id}.sb3`));
            check(`${sample.id}: generation is deterministic`, original.equals(regenerated),
                original.equals(regenerated) ? 'byte-identical' : 'archives differ');
        } catch (error) {
            check(`${sample.id}: generation is deterministic`, false, error.message.slice(0, 200));
        } finally {
            await rm(temp, {recursive: true, force: true});
        }
    }

    console.log(`\n${checks.length - failures.length}/${checks.length} fixture self-checks passed`);
    if (failures.length > 0) {
        console.error('\nFailures:');
        for (const failure of failures) console.error(`  - ${failure}`);
        process.exitCode = 1;
    }
}

if (process.argv[1] && dirname(fileURLToPath(new URL(`file://${process.argv[1]}`))) === HERE) {
    main().catch(error => {
        console.error(error);
        process.exitCode = 1;
    });
}
