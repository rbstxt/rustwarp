#!/usr/bin/env node
// Canonical scenario pixeldiff runner for `.github/workflows/pixeldiff-scenarios.yml`.
//
// Runs every scenario in `tools/pixeldiff/scenarios.json` (or a comma separated subset) through the
// existing capture-reference / capture-rustwarp / diff pipeline and turns the result into a Markdown
// table (job summary) plus a JSON report and the diff images (artifact).
//
// Both sides are captured on the runner in the same run, so the numbers describe the UI delta and not
// a macOS-vs-Linux font mismatch. `capture-reference.mjs` writes the canonical profile straight into
// `tools/pixeldiff/reference/` (the layout `common.mjs::referenceDir` defines); this runner moves that
// committed folder aside for the duration of the run and puts it back afterwards, so a local worktree
// stays clean and no stale reference can be paired with a fresh RustWarp shot. `diff.mjs` then copies
// `reference.png` next to `rustwarp.png`/`diff.png` in `tools/pixeldiff/out/<profile>/<scenario>/`.
//
// Usage:
//   node tools/pixeldiff/scenarios-ci.mjs [options]
//
// Options:
//   --scenarios=<a,b,...>   Comma separated scenario names; a trailing `*` is a prefix glob.
//                           Default: every scenario in scenarios.json (env: PIXELDIFF_SCENARIOS).
//   --profile=<name>        Capture profile from common.mjs (default: canonical).
//   --out=<dir>             Report + summary (default: tools/pixeldiff/out/scenarios).
//   --report=<json>         Report path (default: <out>/report.json).
//   --md=<path>             Summary path (default: <out>/summary.md).
//   --build=<dir>           RustWarp web/dist dir (env: RUSTWARP_BUILD, default: web/dist).
//   --ref=<dir>             Reference TurboWarp checkout with `build/` and `.pixel-reference-commit`
//                           (env: REFERENCE_BUILD, default: tools/pixeldiff/out/scratch-gui).
//   --ceilings=<json>       Ratchet ceilings (default: tools/pixeldiff/scenario_ceilings.json).
//   --no-ceilings           Measure only; never fail on ceilings (missing captures still fail).
//   --init-ceilings         Rewrite the ceilings JSON from this run (ratchet, never raised) and report
//                           missing captures without failing, so one measurement run can seed the table.
//   --from-report=<json>    With --init-ceilings: rebuild the ceilings offline from a report artifact.
//   --help, -h              Print this help.
//
// Exit status: 0 when every selected scenario was captured, diffed and is within its ceiling (or is
// recorded as unimplemented in the ceilings file).

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

// `pngjs` is only needed to partition a capture into sub-regions, so it is imported lazily: `--help`
// and the offline `--init-ceilings --from-report` rebuild must work before `npm ci` has run.
let PNG = null;
async function loadPng() {
    if (PNG) return PNG;
    const module = await import('pngjs');
    PNG = (module.default ?? module).PNG;
    return PNG;
}

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_OUT = join(HERE, 'out', 'scenarios');
const DEFAULT_CEILINGS = join(HERE, 'scenario_ceilings.json');
const CEILINGS_SCHEMA = 'rustwarp-scenario-pixeldiff-ceilings/v1';
const REPORT_SCHEMA = 'rustwarp-scenario-pixeldiff/v1';
// Mirrors tools/pixeldiff/diff.mjs:47 — a pixel counts when a channel differs by more than 16/255.
const THRESHOLD = 16;
const VIEWPORT = { width: 1280, height: 720 };

// ---------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------

const { values } = parseArgs({
    options: {
        scenarios: { type: 'string', default: process.env.PIXELDIFF_SCENARIOS ?? '' },
        profile: { type: 'string', default: 'canonical' },
        out: { type: 'string', default: DEFAULT_OUT },
        report: { type: 'string', default: '' },
        md: { type: 'string', default: '' },
        build: { type: 'string', default: process.env.RUSTWARP_BUILD ?? join(HERE, '../../web/dist') },
        ref: { type: 'string', default: process.env.REFERENCE_BUILD ?? join(HERE, 'out/scratch-gui') },
        ceilings: { type: 'string', default: DEFAULT_CEILINGS },
        'no-ceilings': { type: 'boolean', default: false },
        'init-ceilings': { type: 'boolean', default: false },
        'from-report': { type: 'string', default: '' },
        help: { type: 'boolean', short: 'h', default: false },
    },
    strict: true,
});

if (values.help) {
    const source = readFileSync(fileURLToPath(import.meta.url), 'utf8');
    const usage = source.slice(source.indexOf('// Usage:'), source.indexOf('// Exit status:'));
    console.log(usage.replace(/^\/\/ ?/gm, '').trimEnd());
    process.exit(0);
}

const OUT = resolve(values.out);
const REPORT_PATH = resolve(values.report || join(OUT, 'report.json'));
const MD_PATH = resolve(values.md || join(OUT, 'summary.md'));
const CEILINGS_PATH = resolve(values.ceilings);
const BUILD_DIR = resolve(values.build);
const REF_DIR = resolve(values.ref);
const PROFILE = values.profile;
const DPR = PROFILE === 'dpr2' ? 2 : 1;
const INIT = values['init-ceilings'] && !values['from-report'];

// ---------------------------------------------------------------------------
// Scenario selection
// ---------------------------------------------------------------------------

const catalog = JSON.parse(await readFile(join(HERE, 'scenarios.json'), 'utf8'));

function selectScenarios(raw) {
    const wanted = raw.split(',').map(entry => entry.trim()).filter(Boolean);
    if (!wanted.length) return catalog;
    const match = entry => entry.endsWith('*')
        ? catalog.filter(scenario => scenario.name.startsWith(entry.slice(0, -1)))
        : catalog.filter(scenario => scenario.name === entry);
    const selected = new Set();
    const unknown = [];
    for (const entry of wanted) {
        const hits = match(entry);
        if (!hits.length) unknown.push(entry);
        for (const scenario of hits) selected.add(scenario.name);
    }
    if (unknown.length) {
        throw new Error(`Unknown scenario(s): ${unknown.join(', ')}. ` +
            `Known: ${catalog.map(s => s.name).join(', ')}`);
    }
    // Keep the catalog order so the report reads the same as scenarios.json.
    return catalog.filter(scenario => selected.has(scenario.name));
}

const scenarios = selectScenarios(values.scenarios);
if (!scenarios.length) throw new Error('No scenarios selected.');
const names = scenarios.map(scenario => scenario.name);

// ---------------------------------------------------------------------------
// Layout helpers (mirror tools/pixeldiff/common.mjs; that file is not ours to edit)
// ---------------------------------------------------------------------------

// common.mjs::referenceDir(profile, 'local'): canonical references live in the committed folder,
// every other profile under out/reference/<profile>.
function referenceSourceDir() {
    return PROFILE === 'canonical' ? join(HERE, 'reference') : join(HERE, 'out', 'reference', PROFILE);
}

// common.mjs `out`, plus the per-scenario directory diff.mjs fills in.
function resultDir(name) {
    return join(HERE, 'out', PROFILE, name);
}

function capturedReference(name) {
    const dir = join(referenceSourceDir(), name);
    return existsSync(join(dir, 'reference.png')) && existsSync(join(dir, 'layout.json'));
}

function capturedRustwarp(name) {
    return existsSync(join(resultDir(name), 'rustwarp.png'));
}

// ---------------------------------------------------------------------------
// Ceilings
// ---------------------------------------------------------------------------

// `ceil(measured + headroom to 0.01)`, with a 0.01 floor so a scenario that measured byte-identical
// keeps one rounding step of slack. The headroom absorbs capture-to-capture noise (glyph AA, image
// decode timing) between runs; it mirrors the 0.25 pt headroom of
// `tools/verify/zoom_pixeldiff_ceilings.json`, scaled down because these numbers are ~1-18% and both
// sides are captured in the same job. The table is a ratchet: `--init-ceilings` never raises a value.
const CEILING_HEADROOM_PCT = 0.05;

function ceilingFor(measuredPct) {
    return Math.max(0.01, Math.ceil(Number((measuredPct + CEILING_HEADROOM_PCT).toFixed(6)) * 100) / 100);
}

function loadCeilings() {
    if (!existsSync(CEILINGS_PATH)) return { found: false, source: null, ceilings: {}, unimplemented: {} };
    const raw = JSON.parse(readFileSync(CEILINGS_PATH, 'utf8'));
    if (raw.schema && raw.schema !== CEILINGS_SCHEMA) {
        throw new Error(`${CEILINGS_PATH}: unexpected schema ${raw.schema}`);
    }
    return {
        found: true,
        source: raw.source ?? null,
        ceilings: raw.ceilings ?? {},
        unimplemented: raw.unimplemented ?? {},
    };
}

let ceilings = loadCeilings();

function storedCeiling(table, name) {
    const entry = table[name];
    if (!entry) return null;
    const value = typeof entry === 'number' ? entry : entry.ceilingPct;
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function runUrl() {
    return process.env.GITHUB_RUN_ID
        ? `${process.env.GITHUB_SERVER_URL ?? 'https://github.com'}/${process.env.GITHUB_REPOSITORY}` +
            `/actions/runs/${process.env.GITHUB_RUN_ID}`
        : null;
}

async function writeCeilings(measured, unimplemented) {
    const previous = ceilings.ceilings;
    const table = { ...previous };
    const added = [];
    const tightened = [];
    const reseeded = [];
    for (const row of measured) {
        const previousCeiling = storedCeiling(previous, row.name);
        // A row seeded from a capture taken while the reference was still animating is replaced
        // outright (up or down) by the first settled measurement, then ratchets like every other row.
        const reseed = previous[row.name]?.seededFromNoisyCapture === true;
        const measuredPct = Number(row.gt16Pct.toFixed(3));
        const ceilingPct = ceilingFor(measuredPct);
        const next = previousCeiling == null || reseed ? ceilingPct : Math.min(previousCeiling, ceilingPct);
        if (previousCeiling == null) added.push({ name: row.name, ceilingPct: next });
        else if (reseed) reseeded.push({ name: row.name, fromPct: previousCeiling, toPct: next });
        else if (next < previousCeiling) tightened.push({ name: row.name, fromPct: previousCeiling, toPct: next });
        table[row.name] = { measuredPct, ceilingPct: next };
    }
    const ordered = Object.fromEntries(Object.keys(table).sort().map(name => [name, table[name]]));
    const unimplementedKeys = Object.keys(unimplemented).sort();
    const payload = {
        schema: CEILINGS_SCHEMA,
        policy:
            'Per-scenario ceilings for the canonical set in tools/pixeldiff/scenarios.json. ' +
            'ceil(measured + 0.05 pt to 0.01), minimum 0.01. The table is a ratchet: `--init-ceilings` never ' +
            'raises a value. `unimplemented` lists scenarios RustWarp cannot capture yet; each entry ' +
            'must name why, and the run fails once such a scenario starts producing a capture. ' +
            'Entries marked `seededFromNoisyCapture` were measured before capture-reference.mjs waited ' +
            'for the flyout scroll to settle and carry a one-time noise band; the first settled ' +
            'measurement replaces them outright, after which they ratchet. ' +
            'Rebuild from a measured run with ' +
            '`node tools/pixeldiff/scenarios-ci.mjs --init-ceilings --from-report=<report.json>`.',
        source: {
            generatedAt: new Date().toISOString(),
            runUrl: runUrl(),
            workflow: 'pixeldiff-scenarios',
            profile: PROFILE,
        },
        ceilings: ordered,
    };
    if (unimplementedKeys.length) {
        payload.unimplemented = Object.fromEntries(unimplementedKeys.map(name => [name, unimplemented[name]]));
    }
    await writeFile(CEILINGS_PATH, JSON.stringify(payload, null, 2) + '\n');
    ceilings = { found: true, source: payload.source, ceilings: ordered, unimplemented: unimplemented ?? {} };
    return { added, tightened, reseeded };
}

// ---------------------------------------------------------------------------
// Measurement
// ---------------------------------------------------------------------------

const GPU_PRELOAD = pathToFileURL(join(HERE, 'scenarios-gpu.mjs')).href;

function runTool(script, args) {
    const result = spawnSync(
        process.execPath,
        ['--import', GPU_PRELOAD, join(HERE, script), ...args],
        {
            cwd: HERE,
            env: { ...process.env, REFERENCE_BUILD: REF_DIR, RUSTWARP_BUILD: BUILD_DIR },
            stdio: 'inherit',
        },
    );
    if (result.error) throw result.error;
    return result.status ?? 1;
}

function stateArgs(list) {
    return [`--profile=${PROFILE}`, ...list.map(name => `--state=${name}`)];
}

function retryMissing({ label, script, remaining, isCaptured }) {
    if (!remaining.length) return [];
    console.log(`\n::warning::${label} missing for ${remaining.length} scenario(s); retrying: ` +
        remaining.join(', '));
    runTool(script, stateArgs(remaining));
    return remaining.filter(name => !isCaptured(name));
}

// The committed canonical references must never leak into a fresh pairing: move the folder aside,
// capture into a clean one, and restore it when the run is over.
let stashedReference = null;

async function isolateReferences() {
    await mkdir(OUT, { recursive: true });
    const fresh = referenceSourceDir();
    if (stashedReference === null && existsSync(fresh)) {
        stashedReference = `${fresh}.scenarios-ci-stash`;
        await rm(stashedReference, { recursive: true, force: true });
        await rename(fresh, stashedReference);
    }
    await rm(fresh, { recursive: true, force: true });
    await mkdir(fresh, { recursive: true });
}

async function restoreReferences() {
    if (stashedReference === null) return;
    const fresh = referenceSourceDir();
    await rm(fresh, { recursive: true, force: true });
    await rename(stashedReference, fresh);
    stashedReference = null;
}

async function measure() {
    for (const name of names) {
        await rm(resultDir(name), { recursive: true, force: true });
    }

    console.log(`Capturing ${names.length} scenario(s) from Reference TurboWarp at ${REF_DIR}`);
    runTool('capture-reference.mjs', stateArgs(names));
    const missingReference = retryMissing({
        label: 'Reference TurboWarp capture',
        script: 'capture-reference.mjs',
        remaining: names.filter(name => !capturedReference(name)),
        isCaptured: capturedReference,
    });

    console.log(`\nCapturing ${names.length} scenario(s) from RustWarp at ${BUILD_DIR}`);
    runTool('capture-rustwarp.mjs', stateArgs(names));
    const missingRustwarp = retryMissing({
        label: 'RustWarp capture',
        script: 'capture-rustwarp.mjs',
        remaining: names.filter(name => !capturedRustwarp(name)),
        isCaptured: capturedRustwarp,
    });

    console.log('\nDiffing captured pairs');
    runTool('diff.mjs', stateArgs(names));

    const resultsPath = join(HERE, 'out', 'results.json');
    const results = existsSync(resultsPath)
        ? JSON.parse(await readFile(resultsPath, 'utf8'))
        : [];
    return { results, missingReference, missingRustwarp };
}

// ---------------------------------------------------------------------------
// Optional per-scenario sub-regions:
//   {"name": "...", "regions": [{"id": "toolbar", "bounds": [x0, y0, x1, y1]}]}
// Bounds are CSS pixels at the canonical 1280x720 viewport and are scaled by the capture DPR.
// ---------------------------------------------------------------------------

function maskBitmap(width, height, masks) {
    const bitmap = new Uint8Array(width * height);
    for (const { rect: [x, y, w, h] } of masks ?? []) {
        const left = Math.max(0, Math.floor(x * DPR));
        const top = Math.max(0, Math.floor(y * DPR));
        const right = Math.min(width, Math.ceil((x + w) * DPR));
        const bottom = Math.min(height, Math.ceil((y + h) * DPR));
        for (let row = top; row < bottom; row++) bitmap.fill(1, row * width + left, row * width + right);
    }
    return bitmap;
}

function regionStats(reference, rustwarp, bounds, masked) {
    const width = reference.width;
    const height = reference.height;
    const clamp = (value, max) => Math.max(0, Math.min(max, Math.round(value * DPR)));
    const [x0, y0, x1, y1] = [
        clamp(bounds[0], width), clamp(bounds[1], height),
        clamp(bounds[2], width), clamp(bounds[3], height),
    ];
    let compared = 0;
    let above16 = 0;
    for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
            const pixel = y * width + x;
            if (masked[pixel]) continue;
            compared++;
            const index = pixel * 4;
            if ([0, 1, 2, 3].some(channel =>
                Math.abs(reference.data[index + channel] - rustwarp.data[index + channel]) > THRESHOLD)) {
                above16++;
            }
        }
    }
    return {
        comparedPx: compared,
        gt16Px: above16,
        gt16Pct: compared ? Number(((above16 * 100) / compared).toFixed(4)) : null,
    };
}

async function regionBreakdown(name, regions) {
    const PNG = await loadPng();
    const source = join(referenceSourceDir(), name);
    const [referenceBytes, rustwarpBytes, layoutRaw] = await Promise.all([
        readFile(join(source, 'reference.png')),
        readFile(join(resultDir(name), 'rustwarp.png')),
        readFile(join(source, 'layout.json'), 'utf8'),
    ]);
    const reference = PNG.sync.read(referenceBytes);
    const rustwarp = PNG.sync.read(rustwarpBytes);
    const layout = JSON.parse(layoutRaw);
    if (reference.width !== rustwarp.width || reference.height !== rustwarp.height) {
        throw new Error(`size mismatch ${reference.width}×${reference.height} vs ` +
            `${rustwarp.width}×${rustwarp.height}`);
    }
    const masked = maskBitmap(reference.width, reference.height, layout.masks);
    return regions.map(region => ({
        id: region.id,
        bounds: region.bounds,
        ...regionStats(reference, rustwarp, region.bounds, masked),
    }));
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

function captureMetadata() {
    const file = join(referenceSourceDir(), 'capture.json');
    if (!existsSync(file)) return null;
    try {
        const metadata = JSON.parse(readFileSync(file, 'utf8'));
        return {
            commit: metadata.commit ?? null,
            packageVersion: metadata.packageVersion ?? null,
            browser: metadata.browser ?? null,
            os: metadata.os ?? null,
            arch: metadata.arch ?? null,
        };
    } catch {
        return null;
    }
}

async function buildReport(results, { missingReference, missingRustwarp }) {
    const byName = new Map(results.map(result => [result.state, result]));
    const rows = [];
    const regionErrors = [];
    for (const scenario of scenarios) {
        const result = byName.get(scenario.name) ?? { state: scenario.name, status: 'missing' };
        const missing = [
            missingReference.includes(scenario.name) || !result.reference ? 'reference' : null,
            missingRustwarp.includes(scenario.name) || !result.rustwarp ? 'RustWarp' : null,
        ].filter(Boolean);
        const row = {
            name: scenario.name,
            status: missing.length ? 'missing' : result.status,
            missingCapture: missing.length ? missing : null,
            reference: !!result.reference,
            rustwarp: !!result.rustwarp,
            comparedPx: result.compared ?? null,
            maskedPx: result.masked ?? null,
            mismatchedPx: result.mismatched ?? null,
            mismatchedPct: result.percentage ?? null,
            gt16Px: result.above16 ?? null,
            gt16Pct: result.percentageAbove16 ?? null,
            error: result.error ?? null,
            errorMessage: result.error ?? null,
            unimplemented: null,
            regions: [],
            ceilingPct: null,
            deltaVsCeilingPct: null,
            withinCeiling: null,
        };
        if (!missing.length && result.status === 'error') row.status = 'error';
        if (Array.isArray(scenario.regions) && scenario.regions.length && !missing.length) {
            try {
                row.regions = await regionBreakdown(scenario.name, scenario.regions);
            } catch (error) {
                row.errorMessage = `region breakdown: ${error.message}`;
                regionErrors.push({ name: scenario.name, error: error.message });
            }
        }
        rows.push(row);
    }
    const report = {
        schema: REPORT_SCHEMA,
        generatedAt: new Date().toISOString(),
        environment: {
            runner: (process.env.RUNNER_OS
                ? `${process.env.RUNNER_OS} ${process.env.RUNNER_ARCH ?? ''}`
                : process.platform).trim(),
            workflow: 'pixeldiff-scenarios',
            runUrl: runUrl(),
            ref: process.env.GITHUB_REF ?? null,
            sha: process.env.GITHUB_SHA ?? null,
        },
        profile: PROFILE,
        viewport: VIEWPORT,
        devicePixelRatio: DPR,
        threshold: THRESHOLD,
        reference: captureMetadata(),
        scenarioCount: rows.length,
        measuredCount: 0,
        withinCeilingCount: 0,
        unceilingedCount: 0,
        overCeiling: [],
        unimplemented: [],
        regionErrors,
        notMeasured: [],
        worst: null,
        scenarios: rows,
    };
    return refreshCeilings(report);
}

// Applies the current ceiling table to an already-built report. Pure in-memory so the seed path can
// re-apply ceilings after writing them without reading the captures again (the reference folder is
// restored, and the committed references are not the ones this run measured).
function refreshCeilings(report) {
    const measured = [];
    for (const row of report.scenarios) {
        row.unimplemented = ceilings.unimplemented[row.name] ?? null;
        row.ceilingPct = storedCeiling(ceilings.ceilings, row.name);
        row.deltaVsCeilingPct = null;
        row.withinCeiling = null;
        if (row.gt16Pct == null) continue;
        measured.push(row);
        if (row.ceilingPct != null) {
            row.deltaVsCeilingPct = Number((row.gt16Pct - row.ceilingPct).toFixed(4));
            row.withinCeiling = row.gt16Pct <= row.ceilingPct;
        }
    }
    const worst = [...measured].sort((a, b) => b.gt16Pct - a.gt16Pct)[0] ?? null;
    report.measuredCount = measured.length;
    report.withinCeilingCount = measured.filter(row => row.withinCeiling).length;
    report.unceilingedCount = measured.filter(row => row.ceilingPct == null).length;
    report.overCeiling = measured.filter(row => row.withinCeiling === false).map(row => row.name);
    report.unimplemented = report.scenarios
        .filter(row => row.gt16Pct == null && row.unimplemented)
        .map(row => row.name);
    report.notMeasured = report.scenarios
        .filter(row => row.gt16Pct == null && !row.unimplemented)
        .map(row => ({
            name: row.name,
            status: row.status,
            missingCapture: row.missingCapture,
            error: row.errorMessage,
        }));
    report.worst = worst ? { name: worst.name, gt16Pct: worst.gt16Pct } : null;
    return report;
}

function escapeCell(value) {
    return String(value).replace(/\|/g, '\\|');
}

function statusLabel(row) {
    if (row.status === 'missing' && row.unimplemented) return 'unimplemented (recorded)';
    if (row.status === 'missing') {
        return row.missingCapture?.length
            ? `missing ${row.missingCapture.join(' + ')} capture`
            : 'missing capture';
    }
    if (row.status === 'error') return `error: ${escapeCell(row.errorMessage ?? 'unknown')}`;
    if (row.ceilingPct == null) return 'no ceiling';
    return row.withinCeiling ? 'ok' : 'over ceiling';
}

function renderMarkdown(report, { initCeilings }) {
    const lines = [
        '## Canonical scenario pixeldiff',
        '',
        `- Scenarios: **${report.measuredCount} of ${report.scenarioCount}** measured ` +
            `(\`${report.profile}\`, 1280×720 @ DPR ${report.devicePixelRatio})` +
            (report.unimplemented.length ? `, ${report.unimplemented.length} recorded as unimplemented` : ''),
        `- Within ceiling: **${report.withinCeilingCount} of ${report.measuredCount}** measured` +
            (report.unceilingedCount ? `, ${report.unceilingedCount} without a ceiling entry` : ''),
        `- Metric: \`>16/255\` — share of compared pixels where any channel differs by more than ` +
            `${report.threshold}; masks excluded`,
    ];
    if (report.reference?.commit) {
        lines.push(`- Reference: TurboWarp \`${report.reference.commit}\` ` +
            `(${report.reference.packageVersion ?? 'n/a'}), ${report.reference.browser ?? 'unknown browser'}, ` +
            'captured in this run');
    }
    if (report.worst) {
        lines.push(`- Worst: \`${report.worst.name}\` at **${report.worst.gt16Pct.toFixed(3)}%**`);
    }
    lines.push('');

    const sorted = [...report.scenarios].sort((a, b) => {
        // Measured scenarios worst first; unmeasured ones at the bottom.
        if (a.gt16Pct == null && b.gt16Pct == null) return a.name.localeCompare(b.name);
        if (a.gt16Pct == null) return 1;
        if (b.gt16Pct == null) return -1;
        return b.gt16Pct - a.gt16Pct;
    });

    lines.push('| Scenario | `>16/255` % | `>16` px | Compared px | Ceiling % | Δ vs ceiling | Status |');
    lines.push('| --- | ---: | ---: | ---: | ---: | ---: | --- |');
    for (const row of sorted) {
        const cells = [
            `\`${row.name}\``,
            row.gt16Pct == null ? '—' : `${row.gt16Pct.toFixed(3)}%`,
            row.gt16Px == null ? '—' : row.gt16Px.toLocaleString('en'),
            row.comparedPx == null ? '—' : row.comparedPx.toLocaleString('en'),
            row.ceilingPct == null ? '—' : row.ceilingPct.toFixed(2),
            row.deltaVsCeilingPct == null
                ? '—'
                : `${row.deltaVsCeilingPct > 0 ? '+' : ''}${row.deltaVsCeilingPct.toFixed(2)}`,
            statusLabel(row),
        ];
        if (row.withinCeiling === false) cells[1] = `**${cells[1]}**`;
        lines.push(`| ${cells.join(' | ')} |`);
    }
    lines.push('');

    const withRegions = report.scenarios.filter(row => row.regions.length);
    if (withRegions.length) {
        lines.push('### Per-region breakdown', '');
        lines.push('| Scenario | Region | Rect `[x0,y0,x1,y1]` | `>16/255` % | `>16` px | Compared px |');
        lines.push('| --- | --- | --- | ---: | ---: | ---: |');
        for (const row of withRegions) {
            for (const region of row.regions) {
                lines.push(`| \`${row.name}\` | \`${region.id}\` | \`[${region.bounds.join(',')}]\` | ` +
                    `${region.gt16Pct == null ? '—' : `${region.gt16Pct.toFixed(3)}%`} | ` +
                    `${region.gt16Px.toLocaleString('en')} | ${region.comparedPx.toLocaleString('en')} |`);
            }
        }
        lines.push('');
    }

    if (report.overCeiling.length) {
        lines.push('### Over ceiling', '');
        for (const name of report.overCeiling) {
            const row = report.scenarios.find(entry => entry.name === name);
            lines.push(`- \`${name}\`: ${row.gt16Pct.toFixed(3)}% > ceiling ${row.ceilingPct.toFixed(2)}%`);
        }
        lines.push('');
    }

    if (report.notMeasured.length) {
        lines.push('### Not measured', '');
        for (const entry of report.notMeasured) {
            const detail = entry.missingCapture?.length
                ? `missing ${entry.missingCapture.join(' + ')} capture`
                : entry.error ?? entry.status;
            lines.push(`- \`${entry.name}\`: ${escapeCell(detail)}`);
        }
        lines.push('');
    }

    if (report.unimplemented.length) {
        lines.push('### Recorded as unimplemented', '');
        for (const name of report.unimplemented) {
            const row = report.scenarios.find(entry => entry.name === name);
            const reason = typeof row.unimplemented === 'object' ? row.unimplemented.reason : row.unimplemented;
            lines.push(`- \`${name}\`: ${escapeCell(reason ?? 'no reason recorded')}`);
        }
        lines.push('');
    }

    if (report.unceilingedCount) {
        lines.push('Some measured scenarios have no ceiling entry. Record them with ' +
            '`node tools/pixeldiff/scenarios-ci.mjs --init-ceilings --from-report=<report.json>`.', '');
    }
    if (initCeilings) {
        lines.push('_This run rewrote `tools/pixeldiff/scenario_ceilings.json` (ratchet); ' +
            'commit the uploaded file._', '');
    }
    return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function initCeilingsFromReport(file) {
    const report = JSON.parse(await readFile(resolve(file), 'utf8'));
    if (report.schema !== REPORT_SCHEMA) throw new Error(`${file}: unexpected schema ${report.schema}`);
    const measured = report.scenarios.filter(row => typeof row.gt16Pct === 'number');
    if (!measured.length) throw new Error(`${file}: no measured scenarios`);
    const unimplemented = Object.fromEntries(report.scenarios
        .filter(row => typeof row.gt16Pct !== 'number' && row.unimplemented)
        .map(row => [row.name, row.unimplemented]));
    const { added, tightened } = await writeCeilings(measured, unimplemented);
    console.log(`${CEILINGS_PATH}: ${measured.length} scenario(s) recorded ` +
        `(${added.length} new, ${tightened.length} tightened)`);
    for (const entry of added) console.log(`  added ${entry.name}: ${entry.ceilingPct}`);
    for (const entry of tightened) console.log(`  tightened ${entry.name}: ${entry.fromPct} → ${entry.toPct}`);
}

if (values['init-ceilings'] && values['from-report']) {
    await initCeilingsFromReport(values['from-report']);
    process.exit(0);
}

if (!existsSync(join(BUILD_DIR, 'index.html'))) {
    throw new Error(`No RustWarp build at ${BUILD_DIR} (expected index.html).`);
}
if (!existsSync(join(REF_DIR, 'build', 'editor.html'))) {
    throw new Error(`No Reference TurboWarp build at ${REF_DIR}/build (expected editor.html).`);
}
if (!existsSync(join(REF_DIR, '.pixel-reference-commit'))) {
    throw new Error(`Missing ${REF_DIR}/.pixel-reference-commit; ` +
        'restore the pinned reference build (see docs/pixel-parity.md).');
}

let report = null;
let measuredResults = null;
try {
    await isolateReferences();
    const { results, missingReference, missingRustwarp } = await measure();
    measuredResults = { results, missingReference, missingRustwarp };
    report = await buildReport(results, measuredResults);
} finally {
    await restoreReferences();
}

await mkdir(dirname(REPORT_PATH), { recursive: true });
await writeFile(REPORT_PATH, JSON.stringify(report, null, 2) + '\n');

let ceilingResult = null;
if (INIT) {
    const unimplemented = Object.fromEntries(report.scenarios
        .filter(row => typeof row.gt16Pct !== 'number' && row.missingCapture)
        .map(row => [row.name, {
            reason: `RustWarp capture missing on ${new Date().toISOString().slice(0, 10)} ` +
                `(${row.missingCapture.join(' + ')}); record the gap, then re-initialise once the scenario captures.`,
        }]));
    ceilingResult = await writeCeilings(
        report.scenarios.filter(row => typeof row.gt16Pct === 'number'),
        { ...ceilings.unimplemented, ...unimplemented },
    );
    // Re-apply in memory: the reference folder is restored, so re-running the region diff here would
    // pair this run's RustWarp shots with the committed macOS references.
    report = refreshCeilings(report);
}
const markdown = renderMarkdown(report, { initCeilings: INIT });
await writeFile(MD_PATH, markdown + '\n');
process.stdout.write(`\n${markdown}\n`);

const failures = [];
for (const entry of report.notMeasured) {
    const detail = entry.missingCapture?.join(' + ') ?? entry.error ?? entry.status;
    if (INIT) {
        console.log(`::warning::\`${entry.name}\` was not measured (${detail}); recorded as unimplemented`);
        continue;
    }
    failures.push(`\`${entry.name}\` was not measured (${detail})`);
}
if (!values['no-ceilings'] && !INIT) {
    for (const row of report.scenarios) {
        if (row.gt16Pct == null) continue;
        if (row.ceilingPct == null) {
            failures.push(`\`${row.name}\` has no ceiling entry in ${CEILINGS_PATH}`);
        } else if (row.withinCeiling === false) {
            failures.push(`\`${row.name}\` is ${row.gt16Pct.toFixed(3)}%, ` +
                `above its ${row.ceilingPct.toFixed(2)}% ceiling`);
        }
    }
    // A scenario that starts capturing must leave the allow-list, so gaps cannot go stale.
    for (const [name, entry] of Object.entries(ceilings.unimplemented)) {
        const row = report.scenarios.find(candidate => candidate.name === name);
        if (row && row.gt16Pct != null) {
            failures.push(`\`${name}\` now captures (${row.gt16Pct.toFixed(3)}%); ` +
                'remove it from the `unimplemented` list in ' + CEILINGS_PATH);
        } else if (row && row.unimplemented && !row.missingCapture) {
            failures.push(`\`${name}\` is recorded as unimplemented but produced a capture`);
        }
    }
}

if (ceilingResult) {
    console.log(`${CEILINGS_PATH}: ${ceilingResult.added.length} new ceiling(s), ` +
        `${ceilingResult.tightened.length} tightened, ${ceilingResult.reseeded.length} re-seeded`);
}

console.log(`Report: ${REPORT_PATH}`);
console.log(`Summary: ${MD_PATH}`);
if (failures.length) {
    for (const failure of failures) console.error(`::error::${failure}`);
    process.exitCode = 1;
}
