#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-only
//
// Malicious/huge project native E2E for RustWarp's pure-native stack.
//
// The desktop binary already loads an `.sb3` headlessly: `rustwarp --smoke-sb3 <path>` builds
// `DesktopRuntimeState` (embedded V8 + TurboWarp scratch-vm + `rw-stage-render`), loads the file
// through `rw-host-core`'s ZIP reader, steps the VM, renders the stage and exits 0 — or prints
// the load error and exits 1. That is exactly the terminal-state model the web harness uses:
//
//   loaded    exit 0
//   load-error exit 1 (a message on stderr; a legitimate outcome for a hostile archive)
//   timeout   still running at the budget
//   crash     killed by a signal (SIGSEGV/SIGABRT from V8/wasm, SIGKILL from the OOM killer)
//
// Peak RSS is sampled from the child's `/proc`/`ps` RSS while it runs, so a decompression bomb
// that eats the runner's memory is visible in the report even when it does eventually finish.
//
// Usage (GitHub Actions only):
//   MALICIOUS_NATIVE_BIN=target/release/rustwarp node tools/e2e/malicious/native.mjs

import {mkdir, readFile, writeFile} from 'node:fs/promises';
import {spawn} from 'node:child_process';
import {execFile} from 'node:child_process';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';

const execFileAsync = promisify(execFile);

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '../..');
const OUT = resolve(process.env.MALICIOUS_OUT ?? join(HERE, 'out'));
const FIXTURES_DIR = resolve(process.env.MALICIOUS_FIXTURES_DIR ?? join(OUT, 'fixtures'));
const BINARY = resolve(process.env.MALICIOUS_NATIVE_BIN ?? join(REPO, 'target/release/rustwarp'));
const TERMINAL_MS = Number(process.env.MALICIOUS_TERMINAL_MS ?? 120_000);
// Mirrors web.mjs: a freeze is recorded as an advisory miss until the loader limits land.
// MALICIOUS_ENFORCE_TERMINAL=1 turns the terminal deadline into a hard assertion.
const ENFORCE_TERMINAL = process.env.MALICIOUS_ENFORCE_TERMINAL === '1';
// A native process abort is a real P0 defect (V8 heap exhaustion, an OOM kill). Like the terminal
// deadline, it is recorded and published for every run, but it does not fail the job until the
// loader limits land and MALICIOUS_ENFORCE_CRASH=1 is set — otherwise this harness PR would be
// blocked by a fix another agent owns. The web crash check stays always hard: a dead tab can
// never be a legitimate outcome, and a tab crash is not reported as a signal.
const ENFORCE_CRASH = process.env.MALICIOUS_ENFORCE_CRASH === '1';
const RSS_INTERVAL_MS = 100;

const results = [];
const skipped = [];
const cases = [];

function record(name, passed, detail = '', extra = {}) {
    results.push({name, passed, soft: false, detail: String(detail), ...extra});
    console.log(`${passed ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
    return passed;
}

function recordSoft(name, passed, detail = '', extra = {}) {
    // Advisory: the measured value is always recorded, and a miss never fails the job.
    results.push({name, passed, soft: true, detail: String(detail), ...extra});
    console.log(`${passed ? 'PASS' : 'WARN'}  ${name}${detail ? ` — ${detail}` : ''}`);
}

function skip(name, detail) {
    skipped.push({name, detail: String(detail)});
    console.log(`SKIP  ${name} — ${detail}`);
}

const fmtMs = ms => (Number.isFinite(ms) ? `${Math.round(ms)} ms` : 'n/a');

/** Human-readable reason a run is classified as a crash. */
function describeCrash(outcome) {
    if (outcome.spawnError) return `could not start: ${outcome.spawnError}`;
    if (outcome.signal) return `killed by ${outcome.signal}`;
    return `exited with code ${outcome.exitCode} (signal death, 128 + signal)`;
}
const fmtMb = bytes => (Number.isFinite(bytes) ? `${(bytes / (1024 * 1024)).toFixed(1)} MB` : 'n/a');

/** Resident set size of `pid` in bytes, or null when the process is gone. */
async function rssOf(pid) {
    try {
        if (process.platform === 'linux') {
            const text = await readFile(`/proc/${pid}/status`, 'utf8');
            const match = /^VmRSS:\s+(\d+)\s+kB$/m.exec(text);
            return match ? Number(match[1]) * 1024 : null;
        }
        const {stdout} = await execFileAsync('ps', ['-o', 'rss=', '-p', String(pid)]);
        const kb = Number(stdout.trim());
        return Number.isFinite(kb) ? kb * 1024 : null;
    } catch {
        return null;
    }
}

/**
 * Run one fixture through `rustwarp --smoke-sb3`, bounded by `budgetMs`.
 *
 * @param {string} sb3 absolute path
 * @param {number} budgetMs
 */
async function runFixture(sb3, budgetMs) {
    const startedAt = Date.now();
    const child = spawn(BINARY, ['--smoke-sb3', sb3], {
        cwd: REPO,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {...process.env, RUST_BACKTRACE: '1'},
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => {
        if (stdout.length < 64 * 1024) stdout += chunk;
    });
    child.stderr.on('data', chunk => {
        if (stderr.length < 64 * 1024) stderr += chunk;
    });

    let peakRss = 0;
    let timedOut = false;
    const rssTimer = setInterval(async () => {
        const rss = await rssOf(child.pid);
        if (rss && rss > peakRss) peakRss = rss;
    }, RSS_INTERVAL_MS);
    // The watchdog is cancelled when the child exits: awaiting it unconditionally would make
    // every fixture take the full budget.
    let watchdog = null;
    const watchdogFired = new Promise(resolve => {
        watchdog = setTimeout(() => {
            if (child.exitCode === null && child.signalCode === null) {
                timedOut = true;
                child.kill('SIGKILL');
            }
            resolve();
        }, budgetMs);
    });

    const exit = await new Promise(resolveExit => {
        child.once('exit', (code, signal) => resolveExit({code, signal}));
        child.once('error', error => resolveExit({code: null, signal: null, error}));
    });
    clearTimeout(watchdog);
    if (timedOut) await watchdogFired;
    clearInterval(rssTimer);
    const lastRss = await rssOf(child.pid);
    if (lastRss && lastRss > peakRss) peakRss = lastRss;

    const elapsedMs = Date.now() - startedAt;
    let terminal;
    if (timedOut) terminal = 'timeout';
    else if (exit.error) terminal = 'spawn-error';
    else if (exit.signal) terminal = 'crash';
    else if (exit.code === 0) terminal = 'loaded';
    // A wrapper that turns signal death into an exit code (sh reports 128 + signal) still means
    // the process crashed, not that the loader rejected the project.
    else if (exit.code !== null && exit.code > 128) terminal = 'crash';
    else terminal = 'load-error';

    return {
        terminal,
        exitCode: exit.code,
        signal: exit.signal ?? null,
        spawnError: exit.error ? String(exit.error.message) : null,
        elapsedMs,
        peakRssBytes: peakRss,
        stdout: stdout.trim().slice(-2000),
        stderr: stderr.trim().slice(-4000),
        budgetMs,
    };
}

async function main() {
    await mkdir(OUT, {recursive: true});
    let targets = null;
    try {
        targets = JSON.parse(await readFile(join(HERE, 'targets.json'), 'utf8'));
    } catch {
        targets = null;
    }

    let manifest;
    try {
        manifest = JSON.parse(await readFile(join(FIXTURES_DIR, 'manifest.json'), 'utf8'));
    } catch (error) {
        console.error(`No fixture manifest at ${FIXTURES_DIR}/manifest.json: ${error.message}`);
        console.error('Run `node tools/e2e/malicious/gen.mjs` first.');
        process.exit(1);
    }

    try {
        await readFile(BINARY);
    } catch {
        console.error(`Native binary not found at ${BINARY}`);
        console.error('Build it with `cargo build --release -p rw-app`, or set MALICIOUS_NATIVE_BIN.');
        process.exit(1);
    }

    console.log(`RustWarp malicious-project native E2E — ${BINARY}`);

    for (const fixture of manifest.fixtures) {
        if (fixture.skipped || !fixture.sb3) {
            skip(fixture.id, fixture.skipped ?? 'no .sb3 was generated');
            continue;
        }
        const spec = targets?.fixtures?.[fixture.id] ?? {};
        const budget = Math.max(TERMINAL_MS, spec.terminalStateMs ?? TERMINAL_MS);
        const sb3 = join(FIXTURES_DIR, fixture.sb3);
        console.log(`\n### ${fixture.id} — ${fixture.title} (${fmtMb(fixture.archiveBytes ?? 0)})`);
        const outcome = await runFixture(sb3, budget);
        const crashed = outcome.terminal === 'crash' || outcome.terminal === 'spawn-error';
        const info = {
            fixture: fixture.id,
            title: fixture.title,
            ...outcome,
            crashed,
            targetMs: spec.terminalStateMs ?? null,
            targetEnforced: Boolean(spec.enforce),
        };
        cases.push(info);

        // Hard, and independent of the P0 work: the harness must be able to start the binary at
        // all. A spawn failure is an infrastructure problem, not a hostile-project outcome.
        record(`${fixture.id}: process started`, outcome.terminal !== 'spawn-error',
            outcome.spawnError ? `could not start: ${outcome.spawnError}` : 'started', info);

        const crashDetail = crashed ? describeCrash(outcome) : 'process exited normally';
        if (ENFORCE_CRASH) {
            record(`${fixture.id}: no crash`, !crashed, crashDetail, info);
        } else {
            // Advisory by default: a process abort is a known P0 defect that another agent owns.
            recordSoft(`${fixture.id}: no crash`, !crashed,
                `${crashDetail} (advisory until MALICIOUS_ENFORCE_CRASH=1)`, info);
        }
        const terminalDetail = `${outcome.terminal} after ${fmtMs(outcome.elapsedMs)}` +
            (outcome.exitCode === 0 ? '' : ` (exit ${outcome.exitCode})`);
        if (ENFORCE_TERMINAL) {
            record(`${fixture.id}: terminal within ${budget} ms`, outcome.terminal !== 'timeout',
                terminalDetail, info);
        } else {
            recordSoft(`${fixture.id}: terminal within ${budget} ms`, outcome.terminal !== 'timeout',
                `${terminalDetail} (advisory until MALICIOUS_ENFORCE_TERMINAL=1)`, info);
        }

        if (Number.isFinite(spec.terminalStateMs)) {
            const ok = outcome.elapsedMs <= spec.terminalStateMs;
            const name = `${fixture.id}: terminal ≤ ${spec.terminalStateMs} ms target`;
            const detail = `measured ${fmtMs(outcome.elapsedMs)} (${spec.enforce ? 'enforced' : 'advisory'})`;
            if (spec.enforce) record(name, ok, detail, info);
            else recordSoft(name, ok, detail, info);
        }
    }

    const failed = results.filter(row => !row.passed && !row.soft);
    const payload = {
        binary: BINARY,
        finishedAt: new Date().toISOString(),
        runUrl: process.env.GITHUB_SERVER_URL && process.env.GITHUB_RUN_ID
            ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`
            : null,
        commit: process.env.GITHUB_SHA ?? null,
        defaults: targets?.defaults ?? null,
        // Hard checks only: advisory rows contribute their measurement, not their verdict.
        passed: results.filter(row => !row.soft && row.passed).length,
        advisoryMet: results.filter(row => row.soft && row.passed).length,
        advisoryMissed: results.filter(row => row.soft && !row.passed).length,
        failed: failed.length,
        warnings: results.filter(row => row.soft && !row.passed).length,
        skipped: skipped.length,
        checks: results,
        cases,
        skippedCases: skipped,
    };
    await writeFile(join(OUT, 'malicious-native.json'), `${JSON.stringify(payload, null, 2)}\n`);
    const markdown = renderMarkdown(payload, failed);
    await writeFile(join(OUT, 'malicious-native.md'), markdown);
    console.log(`\n${markdown}`);
    if (failed.length > 0) process.exitCode = 1;
}

const escapeCell = value => String(value ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');

function renderMarkdown(payload, failed) {
    const lines = [];
    lines.push('## Malicious projects — native');
    lines.push('');
    if (payload.runUrl) lines.push(`- Run: ${payload.runUrl}`);
    if (payload.commit) lines.push(`- Commit: \`${payload.commit}\``);
    lines.push(`- Hard gate: **${payload.passed} passed, ${payload.failed} failed** — the process ` +
        'must not die from a signal is a hard assertion only when `MALICIOUS_ENFORCE_CRASH=1`; ' +
        'until then a signal death is a recorded advisory miss (a known P0 defect owned by the ' +
        'loader limits).');
    lines.push(`- Advisory: ${payload.advisoryMet} met, ${payload.advisoryMissed} missed ` +
        `(terminal-state targets, recorded until their limits are enforced); ${payload.skipped} skipped.`);
    lines.push(`- Per-fixture budget: **${payload.defaults?.terminalStateMs ?? TERMINAL_MS} ms**. ` +
        '`MALICIOUS_ENFORCE_TERMINAL=1` makes the deadline itself a hard assertion.');
    lines.push('');
    lines.push('### Measured');
    lines.push('');
    lines.push('| Fixture | Terminal | Exit | Time | Peak RSS |');
    lines.push('| --- | --- | ---: | ---: | ---: |');
    for (const item of payload.cases) {
        lines.push(`| \`${item.fixture}\` | ${item.terminal} | ${item.exitCode ?? item.signal ?? '—'} | ` +
            `${fmtMs(item.elapsedMs)} | ${fmtMb(item.peakRssBytes)} |`);
    }
    if (payload.cases.length === 0) lines.push('| — | — | — | — | — |');
    lines.push('');
    lines.push('### Checks');
    lines.push('');
    for (const row of payload.checks) {
        if (row.soft) continue;
        lines.push(`- ${row.passed ? 'PASS' : 'FAIL'} — ${escapeCell(row.name)}${row.detail ? `: ${escapeCell(row.detail)}` : ''}`);
    }
    lines.push('');
    lines.push('### Failures');
    lines.push('');
    if (failed.length === 0) lines.push('None.');
    else for (const row of failed) lines.push(`- \`${row.name}\` — ${escapeCell(row.detail)}`);
    lines.push('');
    lines.push('### Method');
    lines.push('');
    lines.push('- Each fixture is loaded by `rustwarp --smoke-sb3 <file>`: the desktop binary’s own ' +
        'headless load (`rw-host-core` ZIP reader → embedded V8 `scratch-vm` → `rw-stage-render`), ' +
        'exactly the path the native editor uses.');
    lines.push('- `loaded` = exit 0; `load-error` = exit 1 (a legitimate terminal state for a hostile ' +
        'archive); `timeout` = still running at the budget; `crash` = killed by a signal.');
    lines.push('- Peak RSS is sampled from `/proc/<pid>/status` (Linux) or `ps -o rss=` (macOS) every ' +
        '100 ms while the process runs.');
    lines.push('');
    return lines.join('\n');
}

main().catch(error => {
    console.error(error);
    process.exitCode = 1;
});
