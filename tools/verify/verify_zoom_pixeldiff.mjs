#!/usr/bin/env node
// Multi-Zoom (min, 0.675, 1, 2, max) x Dark/Light x en/ja Reference TurboWarp
// Pixeldiff Verification Suite for RustWarp.
//
// Usage:
//   node tools/verify/verify_zoom_pixeldiff.mjs [options]
//
// Options:
//   --build=<dir>         RustWarp web/dist dir (env: RUSTWARP_BUILD_DIR, default: web/dist)
//   --ref=<dir>           Reference TurboWarp build dir (env: TURBOWARP_BUILD_DIR,
//                         default: tools/pixeldiff/out/scratch-gui/build)
//   --out=<json>          Output JSON report path
//                         (default: tools/verify/out/zoom-pixeldiff/report.json)
//   --md=<path>           Output Markdown summary path (default: <dirname(out)>/summary.md)
//   --shots=<dir>         Output directory for ref.png, rw.png, diff.png, side-by-side.png
//                         (default: <dirname(out)>/shots)
//   --filter=<substring>  Run only cases whose id or zoom matches <substring>
//   --dpr=<number>        Device pixel ratio (default: 1; e.g. --dpr=2 for HiDPI)
//   --zoom-method=<mode>  auto | api | wheel | buttons (default: auto)
//   --no-shots            Skip saving PNG images
//   --no-ref              Run RustWarp-only checks without Reference TurboWarp
//   --self-test           Run fast offline sanity check of fixture/diff/markdown helpers
//   --help, -h            Print this help message

import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
    REGIONS_CSS as CANONICAL_REGIONS_CSS,
    analyzePair as analyzeCanonicalRegions,
    formatSingleMarkdown as formatRegionSingleMarkdown,
} from './region_diff.mjs';

const VERIFY_DIR = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = resolve(VERIFY_DIR, '../..');
const DEFAULT_BUILD_DIR = process.env.RUSTWARP_BUILD_DIR
    ? resolve(process.env.RUSTWARP_BUILD_DIR)
    : join(PROJECT_ROOT, 'web/dist');
const DEFAULT_REF_BUILD_DIR = process.env.TURBOWARP_BUILD_DIR
    ? resolve(process.env.TURBOWARP_BUILD_DIR)
    : join(PROJECT_ROOT, 'tools/pixeldiff/out/scratch-gui/build');
const DEFAULT_OUT_DIR = process.env.VERIFY_OUT_DIR
    ? resolve(process.env.VERIFY_OUT_DIR)
    : join(VERIFY_DIR, 'out');
const VIEWPORT = { width: 1280, height: 720 };

// Lazy-loaded in runSuite() so `--self-test` and `--help` run cleanly offline
// without requiring Playwright or pngjs to be installed in tools/pixeldiff.
let runtimeHelpers = null;
let PNG = null;
let attachPageDiagnostics = null;
let chromium = null;
let getChromiumLaunchOptions = null;
let waitForEditorReady = null;
let waitForFrames = null;
let withStaticSite = null;

async function loadRuntimeHelpers() {
    if (runtimeHelpers) return runtimeHelpers;
    const [helpers, staticSite] = await Promise.all([
        import('./helpers.mjs'),
        import('../pixeldiff/static-site.mjs'),
    ]);
    ({
        PNG,
        attachPageDiagnostics,
        chromium,
        getChromiumLaunchOptions,
        waitForEditorReady,
        waitForFrames,
    } = helpers);
    ({ withStaticSite } = staticSite);
    runtimeHelpers = { ...helpers, withStaticSite };
    return runtimeHelpers;
}

function createRgbaSurface(width, height) {
    if (PNG) {
        return new PNG({ width, height });
    }
    return { width, height, data: Buffer.alloc(width * height * 4) };
}

// ---------------------------------------------------------------------------
// Matrix & Layout Constants (cited from TurboWarp reference + RustWarp layout)
// ---------------------------------------------------------------------------

// Zoom range from scratch-blocks core/options.js & crates/rw-blocks/src/lib.rs:57-60
// (min_zoom = 0.3, start_zoom = BLOCKS_DEFAULT_SCALE = 0.675, max_zoom = 3.0, zoom_step = 1.2)
const START_ZOOM = 0.675;
const ZOOM_STEP = 1.2;
const ZOOM_LEVELS = [
    { id: 'min', scale: 0.3, label: 'min (0.3)' },
    { id: 'default', scale: 0.675, label: 'default (0.675)' },
    { id: '1.0', scale: 1.0, label: '1.0' },
    { id: '2.0', scale: 2.0, label: '2.0' },
    { id: 'max', scale: 3.0, label: 'max (3.0)' },
];

const THEMES = [
    {
        id: 'light',
        label: 'Light',
        storage: { gui: 'light', blocks: 'three', accent: 'red' },
        colorScheme: 'light',
    },
    {
        id: 'dark',
        label: 'Dark',
        storage: { gui: 'dark', blocks: 'dark', accent: 'red' },
        colorScheme: 'dark',
    },
];

const LOCALES = [
    { id: 'en', label: 'en' },
    { id: 'ja', label: 'ja' },
];

// Default-enabled TurboWarp addons disabled during pixeldiff so addon chrome
// never adds noise (mirrors tools/pixeldiff/capture-reference.mjs:12-19).
const ENABLED_BY_DEFAULT_ADDONS = [
    'bitmap-copy', 'block-cherry-picking', 'block-switching', 'block-duplicate', 'color-picker',
    'drag-drop', 'editor-searchable-dropdowns', 'editor-comment-previews', 'editor-devtools',
    'find-bar', 'folders', 'jump-to-def', 'middle-click-popup', 'move-to-top-bottom', 'pause',
    'mute-project', 'paint-skew', 'onion-skinning', 'pick-colors-from-stage', 'rename-broadcasts',
    'reorder-custom-inputs',
];
const DISABLED_ADDONS = Object.fromEntries(
    ENABLED_BY_DEFAULT_ADDONS.map(id => [id, { enabled: false }])
);

// Canonical 1280x720 CSS-pixel rects verified against:
// - tools/pixeldiff/reference/editor-code/layout.json (blocklySvg=[1,93,781,593], blocklyFlyout=[61,93,250,593])
// - crates/rw-app/src/lib.rs:7-17 (tab_panel=[0,92,782,594])
// - crates/rw-blocks/src/toolbox.rs:18-19 (CATEGORY_WIDTH=60, FLYOUT_WIDTH=250)
// - crates/rw-blocks/src/lib.rs:964-1018 (outer.translate(1,1) -> workspace=[311,93..782,686])
const REGIONS_CSS = {
    full: { x: 0, y: 0, w: VIEWPORT.width, h: VIEWPORT.height },
    flyout: { x: 61, y: 93, w: 250, h: 593 },
    workspace: { x: 311, y: 93, w: 470, h: 593 },
    // Excludes bottom-right zoom controls ([724..760, 540..664]) & scrollbars ([770..781]/[675..686])
    workspaceContent: { x: 311, y: 93, w: 410, h: 576 },
};

// Zoom button centers in RustWarp (crates/rw-blocks/src/input.rs:1208-1217):
// workspace.right_bottom() = (783, 687); min = right_bottom - (59, 147 - 44*i); size = 36x36.
const RW_ZOOM_BUTTONS_CSS = {
    in: { x: 742, y: 558 },
    out: { x: 742, y: 602 },
    reset: { x: 742, y: 646 },
};

// Strictly interior workspace pivot (24px past flyout.max.x = 311 and 20px past workspace.min.y = 93)
// so ctrlKey+wheel pinch zoom stays safely inside `workspace.contains(pointer)` (input.rs:174)
// while keeping Script 1's hat block well inside the viewport even at max zoom (3.0x).
const RW_ZOOM_PIVOT_CSS = { x: 335, y: 113 };

// eframe 0.37 web wheel-to-zoom constant (eframe-0.37.0/src/web/events.rs:843):
// zoom_factor = exp(0.01 * (-event.deltaY)) when ctrlKey === true.
const EFRAME_PINCH_SENSITIVITY = 0.01;

// Wait past RustWarp's 120ms text-atlas zoom debounce window (crates/rw-blocks/src/render.rs:78-90)
// so crisp rasterized text at the target zoom is presented before capture.
const RW_ATLAS_SETTLE_MS = 320;

const PANIC_RE =
    /panicked at|RuntimeError: unreachable|memory access out of bounds|call stack size exceeded|allocation failed|out of memory|RangeError: Maximum call stack/i;

// CSS animation/cursor freeze (mirrors tools/pixeldiff/common.mjs:58-66)
const FREEZE_STYLE = `
    *, *::before, *::after {
        animation-play-state: paused !important;
        transition: none !important;
        caret-color: transparent !important;
        cursor: none !important;
        scroll-behavior: auto !important;
    }
`;

// Regression thresholds (defect sanity guards + ratcheted pixeldiff ceilings)
const DIFF_CHANNEL_THRESHOLD = 16; // > 16/255 per channel (matches tools/pixeldiff/diff.mjs:47)
const MAX_ZOOM_SWEEP_FRAME_MS = 2500; // Software SwiftShader hang guard

// Project goal for every canonical region of every matrix case: `>16/255` diff percentage at or
// below 0.5%, except (case, region) pairs listed as structural in docs/pixel-parity.md.
const PARITY_GOAL_REGION_DIFF_PCT = 0.5;

// Ratchet headroom added to a measured percentage before rounding up to 0.01:
// ceiling = ceil((measured + 0.25) * 100) / 100. Ceilings never rise.
const RATCHET_HEADROOM_PCT = 0.25;

// The 11 canonical regions in docs/pixel-parity.md order, plus the full 1280x720 viewport.
const REGION_IDS = [...CANONICAL_REGIONS_CSS.map(r => r.id), 'full'];

const CEILINGS_PATH = join(VERIFY_DIR, 'zoom_pixeldiff_ceilings.json');
const STRUCTURAL_PATH = join(VERIFY_DIR, 'zoom_pixeldiff_structural.json');

// Legacy workspace-only target, kept for the pre-existing narrow workspace row in the
// "Full Verification Matrix" table. Nothing is labeled "PASS" / "MATCH" / "OK": parity means
// ~0% outside the structural regions listed in docs/pixel-parity.md, not <= 2.0%.
const PARITY_TARGET_WORKSPACE_DIFF_PCT = 2.0;

// Ratchet-down upper-bound ceilings for workspace `>16/255` diff percentage per matrix case.
// Verify run 46186334921 (integration 4e014d5) measured all 20 cases; each value mirrors the
// `workspace` column of tools/verify/zoom_pixeldiff_ceilings.json, which is the same
// ceil(measured + 0.25 pt to 0.01) ratchet and never rises above the previous ceiling.
//
// RATCHET POLICY: Every Pixel Parity PR MUST ratchet these numbers downward after measuring
// its new CI diff. Passing a ratchet cap means "no regression above the current ceiling",
// NOT "UI parity achieved".
const RATCHET_MAX_WORKSPACE_DIFF_PCT = {
    light_en_zmin: 1.97,
    light_ja_zmin: 2.02,
    dark_en_zmin: 1.88,
    dark_ja_zmin: 1.92,

    light_en_zdefault: 2.8,
    dark_en_zdefault: 2.84,
    light_ja_zdefault: 3.12,
    dark_ja_zdefault: 2.93,

    'light_en_z1.0': 0.95,
    'light_ja_z1.0': 0.73,
    'dark_en_z1.0': 1.68,
    'dark_ja_z1.0': 1.65,

    'light_en_z2.0': 0.73,
    'light_ja_z2.0': 0.58,
    'dark_en_z2.0': 0.91,
    'dark_ja_z2.0': 0.89,

    light_en_zmax: 0.81,
    light_ja_zmax: 0.66,
    dark_en_zmax: 1.04,
    dark_ja_zmax: 0.91,
};

function getRatchetCeiling(caseId) {
    return Object.prototype.hasOwnProperty.call(RATCHET_MAX_WORKSPACE_DIFF_PCT, caseId)
        ? RATCHET_MAX_WORKSPACE_DIFF_PCT[caseId]
        : null;
}

function evaluateRatchetCeiling(caseId, workspaceDiffPct) {
    const ceilingPct = getRatchetCeiling(caseId);
    if (ceilingPct == null || workspaceDiffPct == null) {
        return null;
    }
    const withinCeiling = workspaceDiffPct <= ceilingPct;
    const withinParityTarget = workspaceDiffPct <= PARITY_TARGET_WORKSPACE_DIFF_PCT;
    const deltaToCeilingPct = Number((workspaceDiffPct - ceilingPct).toFixed(4));
    let status;
    if (!withinCeiling) {
        status = 'REGRESSED';
    } else if (withinParityTarget) {
        status = 'BELOW_TARGET';
    } else {
        status = 'WITHIN_CAP';
    }
    return {
        ceilingPct,
        parityTargetPct: PARITY_TARGET_WORKSPACE_DIFF_PCT,
        actualPct: workspaceDiffPct,
        deltaToCeilingPct,
        withinCeiling,
        withinParityTarget,
        status,
    };
}

function formatWorkspaceDiffWithCap(workspaceDiffPct, ratchet) {
    if (workspaceDiffPct == null) return 'no-ref';
    const base = `workspace>16=${workspaceDiffPct.toFixed(2)}%`;
    if (!ratchet || ratchet.ceilingPct == null) return base;
    return `${base} (cap<=${ratchet.ceilingPct.toFixed(2)}%)`;
}

// ---------------------------------------------------------------------------
// Per-(case, region) ratchet ceilings & structural allow-list
//
// Ceilings live in tools/verify/zoom_pixeldiff_ceilings.json (see docs/pixel-parity.md
// "Region goal and ratchet ceilings"). Each entry records the measured percentage from the run that
// initialised it plus its ceiling: `ceil(measured + 0.25 pt to 0.01)`, never above the previous
// value. The legacy workspace ceilings in RATCHET_MAX_WORKSPACE_DIFF_PCT remain an upper bound
// for the `workspace` region of every case, so initialising the table can only tighten them.
// ---------------------------------------------------------------------------

function readJsonFile(filePath) {
    return JSON.parse(readFileSync(filePath, 'utf8'));
}

function loadCeilingsFile(filePath = CEILINGS_PATH) {
    if (!existsSync(filePath)) {
        return { path: filePath, found: false, source: null, ceilings: {} };
    }
    const raw = readJsonFile(filePath);
    const ceilings = raw?.ceilings;
    if (!ceilings || typeof ceilings !== 'object' || Array.isArray(ceilings)) {
        throw new Error(`${filePath}: expected a "ceilings" object of { caseId: { region: { measuredPct, ceilingPct } } }`);
    }
    return { path: filePath, found: true, source: raw.source ?? null, ceilings };
}

function loadStructuralFile(filePath = STRUCTURAL_PATH) {
    if (!existsSync(filePath)) {
        return { path: filePath, found: false, entries: [] };
    }
    const raw = readJsonFile(filePath);
    const entries = raw?.entries;
    if (!Array.isArray(entries)) {
        throw new Error(`${filePath}: expected an "entries" array of { region, cases, reason }`);
    }
    for (const entry of entries) {
        if (!entry || typeof entry !== 'object') {
            throw new Error(`${filePath}: every structural entry must be an object`);
        }
        if (typeof entry.region !== 'string' || !REGION_IDS.includes(entry.region)) {
            throw new Error(`${filePath}: structural entry has unknown region "${entry.region}" (expected one of ${REGION_IDS.join(', ')})`);
        }
        if (!Array.isArray(entry.cases) || entry.cases.length === 0) {
            throw new Error(`${filePath}: structural entry for "${entry.region}" needs a non-empty "cases" array ("*" for all cases)`);
        }
        if (typeof entry.reason !== 'string' || entry.reason.trim() === '') {
            throw new Error(`${filePath}: structural entry for "${entry.region}" needs a non-empty "reason"`);
        }
    }
    return { path: filePath, found: true, entries };
}

// Returns the allow-list entry covering (caseId, regionId), or null when the pair is scored.
function isStructuralPair(structural, caseId, regionId) {
    for (const entry of structural?.entries ?? []) {
        if (entry.region !== regionId) continue;
        if (entry.cases.includes('*') || entry.cases.includes(caseId)) return entry;
    }
    return null;
}

function getStoredCeiling(ceilings, caseId, regionId) {
    const row = ceilings?.ceilings?.[caseId];
    if (!row) return null;
    const value = row[regionId];
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (value && typeof value.ceilingPct === 'number' && Number.isFinite(value.ceilingPct)) {
        return value.ceilingPct;
    }
    return null;
}

// A measured percentage becomes a ceiling with 0.25 pt headroom, rounded up to 0.01.
function ratchetCeilingFromMeasurement(measuredPct) {
    if (measuredPct == null || !Number.isFinite(measuredPct)) return null;
    // Subtract a tiny epsilon so an exact x.x5 measurement does not gain a spurious 0.01.
    return Math.ceil((measuredPct + RATCHET_HEADROOM_PCT) * 100 - 1e-9) / 100;
}

// Effective ceiling for a pair: the stored value, clamped by the legacy workspace ceiling.
function getRegionCeiling(ceilings, caseId, regionId) {
    const stored = getStoredCeiling(ceilings, caseId, regionId);
    const legacy = regionId === 'workspace' ? getRatchetCeiling(caseId) : null;
    const candidates = [stored, legacy].filter(v => typeof v === 'number' && Number.isFinite(v));
    return candidates.length ? Math.min(...candidates) : null;
}

function regionStatsByCase(caseEntry) {
    const breakdown = caseEntry?.regionBreakdown;
    if (!breakdown) return null;
    const stats = { full: breakdown.full };
    for (const region of breakdown.regions ?? []) stats[region.id] = region;
    return stats;
}

function evaluateRegionPair({ caseId, regionId, stats, ceilingPct, structuralEntry }) {
    const measuredPct = stats ? stats.gt16Pct : null;
    const measuredPx = stats ? stats.gt16Px : null;
    const withinCeiling = measuredPct == null || ceilingPct == null ? null : measuredPct <= ceilingPct;
    const withinGoal = measuredPct == null ? null : measuredPct <= PARITY_GOAL_REGION_DIFF_PCT;
    const structural = Boolean(structuralEntry);
    let status;
    if (measuredPct == null) status = 'NO_REF';
    else if (withinCeiling === false) status = 'REGRESSED';
    else if (withinGoal) status = 'BELOW_GOAL';
    else if (structural) status = 'STRUCTURAL';
    else status = 'ABOVE_GOAL';
    return {
        caseId,
        regionId,
        measuredPct,
        measuredPx,
        ceilingPct,
        structural,
        structuralReason: structuralEntry?.reason ?? null,
        withinCeiling,
        withinGoal,
        status,
    };
}

// Builds the 20x12 region matrix, per-region maxima, worst offenders and goal counts.
function assessRegions(cases, { ceilings, structural }) {
    const rows = [];
    const regionMax = Object.fromEntries(REGION_IDS.map(regionId => [
        regionId,
        { regionId, measuredPct: null, caseId: null, ceilingPct: null, structural: false },
    ]));
    const violations = [];
    let measuredPairs = 0;
    let structuralPairs = 0;
    let goalMetPairs = 0;
    let unceilingedPairs = 0;

    for (const entry of cases) {
        const stats = regionStatsByCase(entry);
        const row = { caseId: entry.id, regions: {}, worst: null };
        for (const regionId of REGION_IDS) {
            const pair = evaluateRegionPair({
                caseId: entry.id,
                regionId,
                stats: stats ? stats[regionId] : null,
                ceilingPct: getRegionCeiling(ceilings, entry.id, regionId),
                structuralEntry: isStructuralPair(structural, entry.id, regionId),
            });
            row.regions[regionId] = pair;

            if (pair.measuredPct != null) {
                measuredPairs++;
                if (pair.structural) {
                    structuralPairs++;
                } else if (pair.withinGoal) {
                    goalMetPairs++;
                }
                if (pair.ceilingPct == null) unceilingedPairs++;
                else if (!pair.withinCeiling) violations.push(pair);
                if (!row.worst || pair.measuredPct > row.worst.measuredPct) row.worst = pair;
                const max = regionMax[regionId];
                if (max.measuredPct == null || pair.measuredPct > max.measuredPct) {
                    Object.assign(max, {
                        measuredPct: pair.measuredPct,
                        caseId: pair.caseId,
                        ceilingPct: pair.ceilingPct,
                        structural: pair.structural,
                    });
                }
            }
        }
        rows.push(row);
    }

    const worstPairs = rows
        .flatMap(row => Object.values(row.regions))
        .filter(p => p.measuredPct != null)
        .sort((a, b) => b.measuredPct - a.measuredPct)
        .slice(0, 15);

    const scoredPairs = measuredPairs - structuralPairs;
    return {
        rows,
        regionMax,
        violations,
        worstPairs,
        totals: {
            measuredPairs,
            structuralPairs,
            scoredPairs,
            goalMetPairs,
            goalMissPairs: scoredPairs - goalMetPairs,
            unceilingedPairs,
            goalPct: PARITY_GOAL_REGION_DIFF_PCT,
        },
    };
}

// Derives the commit-ready ceiling table from a run: min(previous, ceil(measured + 0.25)).
function buildCeilingTable(cases, ceilings) {
    const table = {};
    const tightened = [];
    for (const entry of cases) {
        const stats = regionStatsByCase(entry);
        if (!stats) continue;
        const row = {};
        for (const regionId of REGION_IDS) {
            const regionStats = stats[regionId];
            if (!regionStats) continue;
            const suggested = ratchetCeilingFromMeasurement(regionStats.gt16Pct);
            if (suggested == null) continue;
            const existing = getRegionCeiling(ceilings, entry.id, regionId);
            const ceilingPct = existing == null ? suggested : Math.min(existing, suggested);
            row[regionId] = { measuredPct: regionStats.gt16Pct, ceilingPct };
            if (existing != null && ceilingPct < existing) {
                tightened.push({ caseId: entry.id, regionId, fromPct: existing, toPct: ceilingPct });
            }
        }
        if (Object.keys(row).length > 0) table[entry.id] = row;
    }
    return { ceilings: table, tightened };
}

function buildCeilingsDocument(cases, previous, source) {
    const { ceilings, tightened } = buildCeilingTable(cases, previous);
    return {
        document: {
            schema: 'rustwarp-zoom-pixeldiff-ceilings/v1',
            policy:
                'Per-(case, region) ceilings for the 11 canonical regions plus `full`. ' +
                'ceil(measured + 0.25 pt to 0.01), never raised; the `workspace` region also stays at ' +
                'or below RATCHET_MAX_WORKSPACE_DIFF_PCT in tools/verify/verify_zoom_pixeldiff.mjs. ' +
                'Regenerate with --init-ceilings --from-report=<report.json> after a measured CI run.',
            source,
            ceilings,
        },
        tightened,
    };
}


// ---------------------------------------------------------------------------
// CLI Argument Parsing
// ---------------------------------------------------------------------------

function printUsage() {
    console.log(`Usage: node tools/verify/verify_zoom_pixeldiff.mjs [options]

Multi-Zoom (min=0.3, 0.675, 1.0, 2.0, max=3.0) x Dark/Light x en/ja Reference TurboWarp
Pixeldiff Verification Suite for RustWarp.

Options:
  --build=<dir>         RustWarp web/dist dir (env: RUSTWARP_BUILD_DIR, default: web/dist)
  --ref=<dir>           Reference TurboWarp build dir (env: TURBOWARP_BUILD_DIR,
                        default: tools/pixeldiff/out/scratch-gui/build)
  --out=<json>          Output JSON report path
                        (default: tools/verify/out/zoom-pixeldiff/report.json)
  --md=<path>           Output Markdown summary path (default: <dirname(out)>/summary.md)
  --shots=<dir>         Directory for ref.png, rw.png, diff.png, side-by-side.png
                        (default: <dirname(out)>/shots)
  --filter=<substring>  Only run cases matching <substring> (e.g. dark_ja, zmax, 0.3)
  --dpr=<number>        Device pixel ratio (default: 1; e.g. --dpr=2 for HiDPI)
  --zoom-method=<mode>  auto | api | wheel | buttons (default: auto)
  --no-shots            Skip saving PNG files (alias: --no-screenshots)
  --no-ref              Run RustWarp-only checks even if Reference build exists
  --ceilings=<json>     Per-(case, region) ratchet ceilings
                        (default: tools/verify/zoom_pixeldiff_ceilings.json)
  --structural=<json>   Structural (case, region) allow-list
                        (default: tools/verify/zoom_pixeldiff_structural.json)
  --from-report=<json>  Rebuild the region tables + ceilings offline from a report.json
  --init-ceilings       With --from-report: rewrite the ceilings JSON from that measurement
  --source-run=<url>    Provenance recorded in the ceilings JSON (default: $GITHUB_SERVER_URL/.../runs/$GITHUB_RUN_ID)
  --self-test           Validate synthetic SB3 fixture, diff math, and report formatting offline
  --help, -h            Show this help message`);
}

function parseCli(argv) {
    const { values } = parseArgs({
        args: argv.slice(2),
        options: {
            build: { type: 'string', default: DEFAULT_BUILD_DIR },
            'build-dir': { type: 'string' },
            ref: { type: 'string', default: DEFAULT_REF_BUILD_DIR },
            'ref-build-dir': { type: 'string' },
            out: { type: 'string', default: '' },
            md: { type: 'string', default: '' },
            shots: { type: 'string', default: '' },
            filter: { type: 'string', default: '' },
            dpr: { type: 'string', default: '1' },
            'zoom-method': { type: 'string', default: 'auto' },
            'no-shots': { type: 'boolean', default: false },
            'no-screenshots': { type: 'boolean', default: false },
            'no-ref': { type: 'boolean', default: false },
            ceilings: { type: 'string', default: CEILINGS_PATH },
            structural: { type: 'string', default: STRUCTURAL_PATH },
            'from-report': { type: 'string', default: '' },
            'init-ceilings': { type: 'boolean', default: false },
            'source-run': { type: 'string', default: '' },
            'self-test': { type: 'boolean', default: false },
            help: { type: 'boolean', short: 'h', default: false },
        },
        strict: true,
    });

    const buildDir = resolve(values['build-dir'] || values.build);
    const refDir = resolve(values['ref-build-dir'] || values.ref);
    const outPath = values.out
        ? resolve(values.out)
        : join(DEFAULT_OUT_DIR, 'zoom-pixeldiff/report.json');
    const mdPath = values.md
        ? resolve(values.md)
        : join(dirname(outPath), 'summary.md');
    const shotsDir = values.shots
        ? resolve(values.shots)
        : join(dirname(outPath), 'shots');
    const dpr = Number(values.dpr);
    if (!Number.isFinite(dpr) || dpr <= 0 || dpr > 4) {
        throw new Error(`Invalid --dpr value: ${values.dpr} (expected number in (0, 4])`);
    }
    const zoomMethod = values['zoom-method'];
    if (!['auto', 'api', 'wheel', 'buttons'].includes(zoomMethod)) {
        throw new Error(`Invalid --zoom-method value: ${zoomMethod} (expected auto|api|wheel|buttons)`);
    }

    return {
        help: values.help,
        selfTest: values['self-test'],
        buildDir,
        refDir,
        outPath,
        mdPath,
        shotsDir,
        saveShots: !(values['no-shots'] || values['no-screenshots']),
        noRef: values['no-ref'],
        filter: values.filter.trim().toLowerCase(),
        dpr,
        zoomMethod,
        ceilingsPath: resolve(values.ceilings),
        structuralPath: resolve(values.structural),
        fromReport: values['from-report'] ? resolve(values['from-report']) : '',
        initCeilings: values['init-ceilings'],
        sourceRun: values['source-run'],
    };
}

// ---------------------------------------------------------------------------
// Deterministic In-Memory ZIP (STORE) + Synthetic Representative .sb3 Fixture
// ---------------------------------------------------------------------------

const CRC32_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
        let c = i;
        for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
        table[i] = c >>> 0;
    }
    return table;
})();

function crc32(buf) {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
}

function buildZipStore(entries) {
    const locals = [];
    const centrals = [];
    let offset = 0;
    for (const { name, data } of entries) {
        const nameBuf = Buffer.from(name, 'utf8');
        const dataBuf = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
        const crc = crc32(dataBuf);

        const local = Buffer.alloc(30 + nameBuf.length);
        local.writeUInt32LE(0x04034b50, 0);
        local.writeUInt16LE(20, 4);
        local.writeUInt16LE(0, 6);
        local.writeUInt16LE(0, 8); // STORE
        local.writeUInt16LE(0, 10);
        local.writeUInt16LE(0, 12);
        local.writeUInt32LE(crc, 14);
        local.writeUInt32LE(dataBuf.length, 18);
        local.writeUInt32LE(dataBuf.length, 22);
        local.writeUInt16LE(nameBuf.length, 26);
        local.writeUInt16LE(0, 28);
        nameBuf.copy(local, 30);

        const central = Buffer.alloc(46 + nameBuf.length);
        central.writeUInt32LE(0x02014b50, 0);
        central.writeUInt16LE(20, 4);
        central.writeUInt16LE(20, 6);
        central.writeUInt16LE(0, 8);
        central.writeUInt16LE(0, 10);
        central.writeUInt16LE(0, 12);
        central.writeUInt16LE(0, 14);
        central.writeUInt32LE(crc, 16);
        central.writeUInt32LE(dataBuf.length, 20);
        central.writeUInt32LE(dataBuf.length, 24);
        central.writeUInt16LE(nameBuf.length, 28);
        central.writeUInt16LE(0, 30);
        central.writeUInt16LE(0, 32);
        central.writeUInt16LE(0, 34);
        central.writeUInt16LE(0, 36);
        central.writeUInt32LE(0, 38);
        central.writeUInt32LE(offset, 42);
        nameBuf.copy(central, 46);

        locals.push(local, dataBuf);
        centrals.push(central);
        offset += local.length + dataBuf.length;
    }
    const centralBuf = Buffer.concat(centrals);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(0, 4);
    eocd.writeUInt16LE(0, 6);
    eocd.writeUInt16LE(entries.length, 8);
    eocd.writeUInt16LE(entries.length, 10);
    eocd.writeUInt32LE(centralBuf.length, 12);
    eocd.writeUInt32LE(offset, 16);
    eocd.writeUInt16LE(0, 20);
    return Buffer.concat([...locals, centralBuf, eocd]);
}

function md5Hex(buf) {
    return createHash('md5').update(buf).digest('hex');
}

function makeSvgCostume(name, svgText, rotationCenterX, rotationCenterY) {
    const data = Buffer.from(svgText, 'utf8');
    const assetId = md5Hex(data);
    return {
        meta: {
            name,
            dataFormat: 'svg',
            assetId,
            md5ext: `${assetId}.svg`,
            rotationCenterX,
            rotationCenterY,
        },
        entry: { name: `${assetId}.svg`, data },
    };
}

// Synthetic workspace fixture covering ALL block/field types from the P0 report:
//   - Hat block: event_whenflagclicked
//   - Number inputs: motion_movesteps (125.5), motion_gotoxy (-120, 48), operator_random (1, 999)
//   - String input with long EN+JA label: looks_say ("Hello TurboWarp こんにちは世界！Zoom Parity 12345")
//   - Dropdown menus: motion_goto (_random_), sensing_touchingobject (_mouse_), sensing_of (backdrop # of _stage_)
//   - Boolean & operator reporters: operator_and, operator_lt, operator_random, sensing_touchingobject, sensing_of
//   - C-block: control_if_else
//   - Custom block definition + prototype + argument reporters + call:
//     procedures_definition, procedures_prototype, argument_reporter_string_number,
//     argument_reporter_boolean, procedures_call
//
// Script 1 is anchored at (60, 60) and Script 2 at (60, 500) so:
//   - zoom = 0.3 / 0.675 / 1.0 show both scripts cleanly in the workspace viewport
//   - zoom = 2.0 / 3.0 frame the hat, number pill, long EN/JA string pill, and dropdown right in view
const SCRIPT1_ORIGIN = { x: 60, y: 60 };
const SCRIPT2_ORIGIN = { x: 60, y: 500 };

function buildRepresentativeSb3() {
    const backdrop = makeSvgCostume(
        'backdrop1',
        '<svg xmlns="http://www.w3.org/2000/svg" width="480" height="360" viewBox="0 0 480 360"><rect width="480" height="360" fill="#ffffff"/></svg>',
        240,
        180
    );
    const spriteCostume = makeSvgCostume(
        'costume1',
        '<svg xmlns="http://www.w3.org/2000/svg" width="60" height="60" viewBox="0 0 60 60"><rect x="4" y="4" width="52" height="52" rx="10" fill="#4c97ff" stroke="#3373cc" stroke-width="4"/></svg>',
        30,
        30
    );

    const proccode = 'calculate distance %s when active %b 日本語テストラベル';
    const argumentIds = JSON.stringify(['arg_num', 'arg_bool']);
    const argumentNames = JSON.stringify(['speed 速度', 'enabled 有効']);
    const argumentDefaults = JSON.stringify(['10', 'false']);

    const blocks = {
        // ---- Script 1: Hat + Number + Long EN/JA String + Dropdown + C-Block + Operators + Custom Call ----
        b_hat: {
            opcode: 'event_whenflagclicked',
            next: 'b_move',
            parent: null,
            inputs: {},
            fields: {},
            shadow: false,
            topLevel: true,
            x: SCRIPT1_ORIGIN.x,
            y: SCRIPT1_ORIGIN.y,
        },
        b_move: {
            opcode: 'motion_movesteps',
            next: 'b_say',
            parent: 'b_hat',
            inputs: {
                STEPS: [1, [4, '125.5']],
            },
            fields: {},
            shadow: false,
            topLevel: false,
        },
        b_say: {
            opcode: 'looks_say',
            next: 'b_goto',
            parent: 'b_move',
            inputs: {
                MESSAGE: [1, [10, 'Hello TurboWarp こんにちは世界！Zoom Parity 12345']],
            },
            fields: {},
            shadow: false,
            topLevel: false,
        },
        b_goto: {
            opcode: 'motion_goto',
            next: 'b_ifelse',
            parent: 'b_say',
            inputs: {
                TO: [1, 'b_goto_menu'],
            },
            fields: {},
            shadow: false,
            topLevel: false,
        },
        b_goto_menu: {
            opcode: 'motion_goto_menu',
            next: null,
            parent: 'b_goto',
            inputs: {},
            fields: {
                TO: ['_random_', null],
            },
            shadow: true,
            topLevel: false,
        },
        b_ifelse: {
            opcode: 'control_if_else',
            next: null,
            parent: 'b_goto',
            inputs: {
                CONDITION: [2, 'b_op_and'],
                SUBSTACK: [2, 'b_gotoxy'],
                SUBSTACK2: [2, 'b_proc_call'],
            },
            fields: {},
            shadow: false,
            topLevel: false,
        },
        b_op_and: {
            opcode: 'operator_and',
            next: null,
            parent: 'b_ifelse',
            inputs: {
                OPERAND1: [2, 'b_op_lt'],
                OPERAND2: [2, 'b_touching'],
            },
            fields: {},
            shadow: false,
            topLevel: false,
        },
        b_op_lt: {
            opcode: 'operator_lt',
            next: null,
            parent: 'b_op_and',
            inputs: {
                OPERAND1: [3, 'b_sensing_of', [10, '']],
                OPERAND2: [3, 'b_op_rand', [10, '50']],
            },
            fields: {},
            shadow: false,
            topLevel: false,
        },
        b_sensing_of: {
            opcode: 'sensing_of',
            next: null,
            parent: 'b_op_lt',
            inputs: {
                OBJECT: [1, 'b_sensing_of_menu'],
            },
            fields: {
                PROPERTY: ['backdrop #', null],
            },
            shadow: false,
            topLevel: false,
        },
        b_sensing_of_menu: {
            opcode: 'sensing_of_object_menu',
            next: null,
            parent: 'b_sensing_of',
            inputs: {},
            fields: {
                OBJECT: ['_stage_', null],
            },
            shadow: true,
            topLevel: false,
        },
        b_op_rand: {
            opcode: 'operator_random',
            next: null,
            parent: 'b_op_lt',
            inputs: {
                FROM: [1, [4, '1']],
                TO: [1, [4, '999']],
            },
            fields: {},
            shadow: false,
            topLevel: false,
        },
        b_touching: {
            opcode: 'sensing_touchingobject',
            next: null,
            parent: 'b_op_and',
            inputs: {
                TOUCHINGOBJECTMENU: [1, 'b_touching_menu'],
            },
            fields: {},
            shadow: false,
            topLevel: false,
        },
        b_touching_menu: {
            opcode: 'sensing_touchingobjectmenu',
            next: null,
            parent: 'b_touching',
            inputs: {},
            fields: {
                TOUCHINGOBJECTMENU: ['_mouse_', null],
            },
            shadow: true,
            topLevel: false,
        },
        b_gotoxy: {
            opcode: 'motion_gotoxy',
            next: null,
            parent: 'b_ifelse',
            inputs: {
                X: [1, [4, '-120']],
                Y: [1, [4, '48']],
            },
            fields: {},
            shadow: false,
            topLevel: false,
        },
        b_proc_call: {
            opcode: 'procedures_call',
            next: null,
            parent: 'b_ifelse',
            inputs: {
                arg_num: [1, [10, '42']],
                arg_bool: [2, 'b_call_touching'],
            },
            fields: {},
            shadow: false,
            topLevel: false,
            mutation: {
                tagName: 'mutation',
                children: [],
                proccode,
                argumentids: argumentIds,
                warp: 'false',
            },
        },
        b_call_touching: {
            opcode: 'sensing_touchingobject',
            next: null,
            parent: 'b_proc_call',
            inputs: {
                TOUCHINGOBJECTMENU: [1, 'b_call_touching_menu'],
            },
            fields: {},
            shadow: false,
            topLevel: false,
        },
        b_call_touching_menu: {
            opcode: 'sensing_touchingobjectmenu',
            next: null,
            parent: 'b_call_touching',
            inputs: {},
            fields: {
                TOUCHINGOBJECTMENU: ['_edge_', null],
            },
            shadow: true,
            topLevel: false,
        },

        // ---- Script 2: Custom Procedure Definition + Prototype + String/Number & Boolean Argument Reporters ----
        b_proc_def: {
            opcode: 'procedures_definition',
            next: 'b_proc_body_move',
            parent: null,
            inputs: {
                custom_block: [1, 'b_proc_proto'],
            },
            fields: {},
            shadow: false,
            topLevel: true,
            x: SCRIPT2_ORIGIN.x,
            y: SCRIPT2_ORIGIN.y,
        },
        b_proc_proto: {
            opcode: 'procedures_prototype',
            next: null,
            parent: 'b_proc_def',
            inputs: {
                arg_num: [1, 'b_proto_arg_num'],
                arg_bool: [1, 'b_proto_arg_bool'],
            },
            fields: {},
            shadow: true,
            topLevel: false,
            mutation: {
                tagName: 'mutation',
                children: [],
                proccode,
                argumentids: argumentIds,
                argumentnames: argumentNames,
                argumentdefaults: argumentDefaults,
                warp: 'false',
            },
        },
        b_proto_arg_num: {
            opcode: 'argument_reporter_string_number',
            next: null,
            parent: 'b_proc_proto',
            inputs: {},
            fields: {
                VALUE: ['speed 速度', null],
            },
            shadow: true,
            topLevel: false,
        },
        b_proto_arg_bool: {
            opcode: 'argument_reporter_boolean',
            next: null,
            parent: 'b_proc_proto',
            inputs: {},
            fields: {
                VALUE: ['enabled 有効', null],
            },
            shadow: true,
            topLevel: false,
        },
        b_proc_body_move: {
            opcode: 'motion_movesteps',
            next: 'b_proc_body_if',
            parent: 'b_proc_def',
            inputs: {
                STEPS: [3, 'b_body_arg_num', [4, '10']],
            },
            fields: {},
            shadow: false,
            topLevel: false,
        },
        b_body_arg_num: {
            opcode: 'argument_reporter_string_number',
            next: null,
            parent: 'b_proc_body_move',
            inputs: {},
            fields: {
                VALUE: ['speed 速度', null],
            },
            shadow: false,
            topLevel: false,
        },
        b_proc_body_if: {
            opcode: 'control_if',
            next: null,
            parent: 'b_proc_body_move',
            inputs: {
                CONDITION: [2, 'b_body_arg_bool'],
            },
            fields: {},
            shadow: false,
            topLevel: false,
        },
        b_body_arg_bool: {
            opcode: 'argument_reporter_boolean',
            next: null,
            parent: 'b_proc_body_if',
            inputs: {},
            fields: {
                VALUE: ['enabled 有効', null],
            },
            shadow: false,
            topLevel: false,
        },
    };

    const projectJson = {
        targets: [
            {
                isStage: true,
                name: 'Stage',
                variables: {
                    var_score: ['score スコア計算カウンター', 0],
                },
                lists: {},
                broadcasts: {},
                blocks: {},
                comments: {},
                currentCostume: 0,
                costumes: [backdrop.meta],
                sounds: [],
                volume: 100,
                layerOrder: 0,
                tempo: 60,
                videoTransparency: 50,
                videoState: 'on',
                textToSpeechLanguage: null,
            },
            {
                isStage: false,
                name: 'Sprite1',
                variables: {},
                lists: {},
                broadcasts: {},
                blocks,
                comments: {},
                currentCostume: 0,
                costumes: [spriteCostume.meta],
                sounds: [],
                volume: 100,
                layerOrder: 1,
                visible: true,
                x: 0,
                y: 0,
                size: 100,
                direction: 90,
                draggable: false,
                rotationStyle: 'all around',
            },
        ],
        monitors: [],
        extensions: [],
        meta: {
            semver: '3.0.0',
            vm: '0.2.0',
            agent: 'rustwarp-zoom-pixeldiff',
        },
    };

    const entries = [
        { name: 'project.json', data: Buffer.from(JSON.stringify(projectJson), 'utf8') },
        backdrop.entry,
        spriteCostume.entry,
    ];
    return {
        projectJson,
        buffer: buildZipStore(entries),
        blockCount: Object.keys(blocks).length,
    };
}

// ---------------------------------------------------------------------------
// PNG Pixeldiff, Cropping, Side-by-Side Composite, and P0 Defect Analyzers
// ---------------------------------------------------------------------------

function scaleRect(rect, dpr) {
    return {
        x: Math.round(rect.x * dpr),
        y: Math.round(rect.y * dpr),
        w: Math.round(rect.w * dpr),
        h: Math.round(rect.h * dpr),
    };
}

function clampRect(rect, width, height) {
    const x0 = Math.max(0, Math.min(width, Math.floor(rect.x)));
    const y0 = Math.max(0, Math.min(height, Math.floor(rect.y)));
    const x1 = Math.max(x0, Math.min(width, Math.ceil(rect.x + rect.w)));
    const y1 = Math.max(y0, Math.min(height, Math.ceil(rect.y + rect.h)));
    return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

function compareRegion(refPng, rwPng, rect, channelThreshold = DIFF_CHANNEL_THRESHOLD) {
    const w = Math.min(refPng.width, rwPng.width);
    const h = Math.min(refPng.height, rwPng.height);
    const r = clampRect(rect, w, h);
    let comparedPx = 0;
    let mismatchedPx = 0;
    let diffAbove16Px = 0;
    let sumAbsDiff = 0;
    let sumSqDiff = 0;

    for (let y = r.y; y < r.y + r.h; y++) {
        for (let x = r.x; x < r.x + r.w; x++) {
            const iRef = (y * refPng.width + x) * 4;
            const iRw = (y * rwPng.width + x) * 4;
            const dr = Math.abs(refPng.data[iRef] - rwPng.data[iRw]);
            const dg = Math.abs(refPng.data[iRef + 1] - rwPng.data[iRw + 1]);
            const db = Math.abs(refPng.data[iRef + 2] - rwPng.data[iRw + 2]);
            const da = Math.abs(refPng.data[iRef + 3] - rwPng.data[iRw + 3]);

            comparedPx++;
            sumAbsDiff += dr + dg + db;
            sumSqDiff += dr * dr + dg * dg + db * db;

            const maxCh = Math.max(dr, dg, db, da);
            if (maxCh > 0) mismatchedPx++;
            if (maxCh > channelThreshold) diffAbove16Px++;
        }
    }

    const totalChannels = comparedPx * 3;
    return {
        rect: r,
        comparedPx,
        mismatchedPx,
        diffAbove16Px,
        mismatchedPct: comparedPx ? Number(((mismatchedPx * 100) / comparedPx).toFixed(4)) : 0,
        diffAbove16Pct: comparedPx ? Number(((diffAbove16Px * 100) / comparedPx).toFixed(4)) : 0,
        mae: totalChannels ? Number((sumAbsDiff / totalChannels).toFixed(4)) : 0,
        rmse: totalChannels ? Number(Math.sqrt(sumSqDiff / totalChannels).toFixed(4)) : 0,
    };
}

function buildDiffHeatmap(refPng, rwPng, channelThreshold = DIFF_CHANNEL_THRESHOLD) {
    const width = Math.min(refPng.width, rwPng.width);
    const height = Math.min(refPng.height, rwPng.height);
    const out = createRgbaSurface(width, height);

    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const iRef = (y * refPng.width + x) * 4;
            const iRw = (y * rwPng.width + x) * 4;
            const iOut = (y * width + x) * 4;

            const dr = Math.abs(refPng.data[iRef] - rwPng.data[iRw]);
            const dg = Math.abs(refPng.data[iRef + 1] - rwPng.data[iRw + 1]);
            const db = Math.abs(refPng.data[iRef + 2] - rwPng.data[iRw + 2]);
            const da = Math.abs(refPng.data[iRef + 3] - rwPng.data[iRw + 3]);
            const maxCh = Math.max(dr, dg, db, da);

            out.data[iOut + 3] = 255;
            if (maxCh > channelThreshold) {
                // High-contrast red for >16/255 diff (matches tools/pixeldiff/diff.mjs)
                out.data[iOut] = 255;
                out.data[iOut + 1] = 20;
                out.data[iOut + 2] = 50;
            } else if (maxCh > 0) {
                // Soft amber for subtle 1..16 anti-aliasing diff
                out.data[iOut] = 235;
                out.data[iOut + 1] = 175;
                out.data[iOut + 2] = 60;
            } else {
                const gray = Math.round(48 + (refPng.data[iRef] + refPng.data[iRef + 1] + refPng.data[iRef + 2]) / 5);
                out.data[iOut] = gray;
                out.data[iOut + 1] = gray;
                out.data[iOut + 2] = gray;
            }
        }
    }
    return out;
}

function cropPng(src, rect) {
    const r = clampRect(rect, src.width, src.height);
    const out = createRgbaSurface(r.w, r.h);
    for (let y = 0; y < r.h; y++) {
        const srcRowStart = ((r.y + y) * src.width + r.x) * 4;
        const dstRowStart = (y * r.w) * 4;
        src.data.copy(out.data, dstRowStart, srcRowStart, srcRowStart + r.w * 4);
    }
    return out;
}

function buildSideBySide(refPng, rwPng, diffPng, cropRect) {
    const refCrop = cropPng(refPng, cropRect);
    const rwCrop = cropPng(rwPng, cropRect);
    const diffCrop = cropPng(diffPng, cropRect);
    const divider = 2;
    const panelW = refCrop.width;
    const panelH = refCrop.height;
    const totalW = panelW * 3 + divider * 2;
    const out = createRgbaSurface(totalW, panelH);

    // Fill dividers with neutral mid-gray
    for (let i = 0; i < out.data.length; i += 4) {
        out.data[i] = 120;
        out.data[i + 1] = 120;
        out.data[i + 2] = 120;
        out.data[i + 3] = 255;
    }

    const blit = (panel, xOffset) => {
        for (let y = 0; y < panelH; y++) {
            const srcStart = y * panelW * 4;
            const dstStart = (y * totalW + xOffset) * 4;
            panel.data.copy(out.data, dstStart, srcStart, srcStart + panelW * 4);
        }
    };
    blit(refCrop, 0);
    blit(rwCrop, panelW + divider);
    blit(diffCrop, (panelW + divider) * 2);
    return out;
}

function rgbSaturation(r, g, b) {
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    return max === 0 ? 0 : (max - min) / max;
}

function luminance(r, g, b) {
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function sampleMedianBackgroundRgb(png, rect) {
    const r = clampRect(rect, png.width, png.height);
    const samplesR = [];
    const samplesG = [];
    const samplesB = [];
    const stepX = Math.max(1, Math.floor(r.w / 24));
    const stepY = Math.max(1, Math.floor(r.h / 24));
    for (let y = r.y; y < r.y + r.h; y += stepY) {
        for (let x = r.x; x < r.x + r.w; x += stepX) {
            const i = (y * png.width + x) * 4;
            samplesR.push(png.data[i]);
            samplesG.push(png.data[i + 1]);
            samplesB.push(png.data[i + 2]);
        }
    }
    const med = arr => {
        if (!arr.length) return 249;
        const s = arr.slice().sort((a, b) => a - b);
        return s[Math.floor(s.length / 2)];
    };
    return [med(samplesR), med(samplesG), med(samplesB)];
}

// Analyze P0 Defects 1 & 2: Text Atlas Bleed / Clipping at High Zoom (2.0, 3.0)
// Measures:
//   (a) Pill interior text ink density vs Reference (detects missing/clipped text or black-box bleed)
//   (b) Empty background margin contamination above the script (y < SCRIPT1_ORIGIN.y) vs Reference
//       (detects atlas UV bleed spilling outside block bounds onto the workspace canvas)
function analyzeHighZoomTextAtlas(refPng, rwPng, { scale, dpr, themeId, pan }) {
    const wsRect = scaleRect(REGIONS_CSS.workspaceContent, dpr);
    const isDark = themeId === 'dark';

    // Expected top-left of Script 1 in device pixels:
    const scriptX = Math.round((REGIONS_CSS.workspace.x + pan.x + SCRIPT1_ORIGIN.x * scale) * dpr);
    const scriptY = Math.round((REGIONS_CSS.workspace.y + pan.y + SCRIPT1_ORIGIN.y * scale) * dpr);

    // 1. Inspect the upper workspace margin above Script 1 (should only be background + faint grid dots).
    const marginRect = clampRect(
        {
            x: wsRect.x + Math.round(8 * dpr),
            y: wsRect.y + Math.round(4 * dpr),
            w: Math.max(10, wsRect.w - Math.round(16 * dpr)),
            h: Math.max(8, scriptY - wsRect.y - Math.round(12 * dpr)),
        },
        Math.min(refPng.width, rwPng.width),
        Math.min(refPng.height, rwPng.height)
    );
    const refBg = sampleMedianBackgroundRgb(refPng, marginRect);
    const rwBg = sampleMedianBackgroundRgb(rwPng, marginRect);

    const countForeignPx = (png, rect, bg) => {
        let foreign = 0;
        let total = 0;
        for (let y = rect.y; y < rect.y + rect.h; y++) {
            for (let x = rect.x; x < rect.x + rect.w; x++) {
                const i = (y * png.width + x) * 4;
                const d =
                    Math.abs(png.data[i] - bg[0]) +
                    Math.abs(png.data[i + 1] - bg[1]) +
                    Math.abs(png.data[i + 2] - bg[2]);
                total++;
                // Grid dots are very subtle (~20-45 total RGB delta); real text/atlas bleed is much stronger.
                if (d > 85) foreign++;
            }
        }
        return { foreign, total, ratio: total ? foreign / total : 0 };
    };

    const refMargin = countForeignPx(refPng, marginRect, refBg);
    const rwMargin = countForeignPx(rwPng, marginRect, rwBg);
    const marginBleedDelta = Number(((rwMargin.ratio - refMargin.ratio) * 100).toFixed(4));

    // 2. Inspect block & input-pill region covering hat + move-steps pill + long EN/JA say pill.
    const scriptRegion = clampRect(
        {
            x: scriptX,
            y: scriptY,
            w: Math.max(20, wsRect.x + wsRect.w - scriptX),
            h: Math.max(20, wsRect.y + wsRect.h - scriptY),
        },
        Math.min(refPng.width, rwPng.width),
        Math.min(refPng.height, rwPng.height)
    );

    // Count high-contrast text-ink pixels inside light pills (in light theme) or dark pills (in dark theme)
    // and white/bright label text pixels on colored block bodies.
    const measureInk = png => {
        let pillBgPx = 0;
        let pillInkPx = 0;
        let brightLabelPx = 0;
        let totalPx = 0;
        for (let y = scriptRegion.y; y < scriptRegion.y + scriptRegion.h; y++) {
            for (let x = scriptRegion.x; x < scriptRegion.x + scriptRegion.w; x++) {
                const i = (y * png.width + x) * 4;
                const r = png.data[i];
                const g = png.data[i + 1];
                const b = png.data[i + 2];
                const lum = luminance(r, g, b);
                const sat = rgbSaturation(r, g, b);
                totalPx++;

                if (!isDark) {
                    // Light theme: white input pills have lum > 235 & low sat; pill text (#575E75) has low sat & mid-dark lum
                    if (lum > 235 && sat < 0.08) pillBgPx++;
                    else if (sat < 0.25 && lum >= 40 && lum <= 145) pillInkPx++;
                    // White block labels on saturated blocks
                    if (lum > 220 && sat < 0.15) brightLabelPx++;
                } else {
                    // Dark blocks theme: dark input pills (~#1e1e1e..#333) & bright light text (>180 lum)
                    if (lum < 55 && sat < 0.18) pillBgPx++;
                    if (lum > 180 && sat < 0.22) {
                        pillInkPx++;
                        brightLabelPx++;
                    }
                }
            }
        }
        return {
            totalPx,
            pillBgRatio: totalPx ? Number(((pillBgPx * 100) / totalPx).toFixed(4)) : 0,
            pillInkRatio: totalPx ? Number(((pillInkPx * 100) / totalPx).toFixed(4)) : 0,
            brightLabelRatio: totalPx ? Number(((brightLabelPx * 100) / totalPx).toFixed(4)) : 0,
        };
    };

    const refInk = measureInk(refPng);
    const rwInk = measureInk(rwPng);
    const inkParityRatio = refInk.pillInkRatio > 0.05
        ? Number((rwInk.pillInkRatio / refInk.pillInkRatio).toFixed(3))
        : 1.0;

    // Pass criteria:
    //   - No severe bleed onto empty margin above Script 1 (< 0.5% extra foreign pixels vs Reference)
    //   - Text ink inside visible blocks/pills is neither missing/clipped (< 0.35x ref) nor solid-block flooded (> 2.5x ref)
    const noMarginBleed = marginBleedDelta < 0.5;
    const inkHealthy = inkParityRatio >= 0.35 && inkParityRatio <= 2.5 && rwInk.pillInkRatio > 0.05;
    const pass = noMarginBleed && inkHealthy;

    return {
        check: 'high_zoom_text_atlas',
        scale,
        pass,
        noMarginBleed,
        inkHealthy,
        marginBleedDeltaPct: marginBleedDelta,
        inkParityRatio,
        ref: { marginForeignPct: Number((refMargin.ratio * 100).toFixed(4)), ...refInk },
        rw: { marginForeignPct: Number((rwMargin.ratio * 100).toFixed(4)), ...rwInk },
    };
}

// Analyze P0 Defect 3: Stroke Scaling at Min Zoom (0.3)
// At zoom = 0.3, SVG block outlines scale proportionally (0.3px) rather than inflating
// into fat constant-screen-px dark lines that swallow the saturated block interior.
function analyzeMinZoomStrokeScaling(refPng, rwPng, { scale, dpr, themeId, pan }) {
    const wsRect = scaleRect(REGIONS_CSS.workspaceContent, dpr);
    const isDark = themeId === 'dark';

    // Tight bounding box around the two scripts at zoom = 0.3
    const scriptBox = clampRect(
        {
            x: Math.round((REGIONS_CSS.workspace.x + pan.x + (SCRIPT1_ORIGIN.x - 10) * scale) * dpr),
            y: Math.round((REGIONS_CSS.workspace.y + pan.y + (SCRIPT1_ORIGIN.y - 10) * scale) * dpr),
            w: Math.round(700 * scale * dpr),
            h: Math.round(760 * scale * dpr),
        },
        Math.min(refPng.width, rwPng.width),
        Math.min(refPng.height, rwPng.height)
    );

    const bgRef = sampleMedianBackgroundRgb(refPng, wsRect);
    const bgRw = sampleMedianBackgroundRgb(rwPng, wsRect);

    const measureStrokeToFill = (png, bg) => {
        let blockFillPx = 0;
        let darkBorderPx = 0;
        let nonBgPx = 0;
        for (let y = scriptBox.y; y < scriptBox.y + scriptBox.h; y++) {
            for (let x = scriptBox.x; x < scriptBox.x + scriptBox.w; x++) {
                const i = (y * png.width + x) * 4;
                const r = png.data[i];
                const g = png.data[i + 1];
                const b = png.data[i + 2];
                const dBg = Math.abs(r - bg[0]) + Math.abs(g - bg[1]) + Math.abs(b - bg[2]);
                if (dBg < 24) continue;
                nonBgPx++;
                const sat = rgbSaturation(r, g, b);
                const lum = luminance(r, g, b);
                if (!isDark) {
                    // Light theme: saturated mid-to-bright fill vs darkened tertiary border
                    if (sat >= 0.35 && lum >= 90) blockFillPx++;
                    else if (lum < 90) darkBorderPx++;
                } else {
                    // Dark blocks theme: dark desaturated interior vs bright colored outline
                    if (sat >= 0.35 && lum >= 70) darkBorderPx++; // colored outline in dark blocks
                    else if (lum < 75 && sat < 0.35) blockFillPx++; // dark fill in dark blocks
                }
            }
        }
        return {
            nonBgPx,
            blockFillPx,
            darkBorderPx,
            borderToFillRatio: blockFillPx > 0 ? Number((darkBorderPx / blockFillPx).toFixed(4)) : null,
        };
    };

    const refStats = measureStrokeToFill(refPng, bgRef);
    const rwStats = measureStrokeToFill(rwPng, bgRw);
    const nonBgRatio = refStats.nonBgPx > 0
        ? Number((rwStats.nonBgPx / refStats.nonBgPx).toFixed(3))
        : 1.0;

    // For light mode, fat unscaled strokes dramatically increase darkBorderPx / blockFillPx.
    // For dark blocks mode, fat unscaled colored outlines increase colored-stroke / dark-fill ratio.
    const ratioDelta =
        refStats.borderToFillRatio != null && rwStats.borderToFillRatio != null
            ? Number((rwStats.borderToFillRatio - refStats.borderToFillRatio).toFixed(4))
            : 0;
    const relativeBorderRatio =
        refStats.borderToFillRatio != null && refStats.borderToFillRatio > 0.02 && rwStats.borderToFillRatio != null
            ? Number((rwStats.borderToFillRatio / refStats.borderToFillRatio).toFixed(3))
            : 1.0;

    const hasBlocksVisible = rwStats.nonBgPx > 50 && nonBgRatio >= 0.5 && nonBgRatio <= 1.8;
    const strokeNotInflated = relativeBorderRatio <= 1.85 && ratioDelta <= 0.35;
    const pass = hasBlocksVisible && strokeNotInflated;

    return {
        check: 'min_zoom_stroke_scaling',
        scale,
        pass,
        hasBlocksVisible,
        strokeNotInflated,
        nonBgRatio,
        relativeBorderRatio,
        borderToFillDelta: ratioDelta,
        ref: refStats,
        rw: rwStats,
    };
}

// ---------------------------------------------------------------------------
// Browser Helpers (Reference TurboWarp & RustWarp)
// ---------------------------------------------------------------------------

async function createIsolatedContext(browser, { locale, theme, dpr, isRef }) {
    const context = await browser.newContext({
        viewport: VIEWPORT,
        deviceScaleFactor: dpr,
        locale,
        timezoneId: 'UTC',
        colorScheme: theme.colorScheme,
        reducedMotion: 'reduce',
        serviceWorkers: 'block',
    });

    await context.addInitScript(({ css, localeCode, themeObj, addonsObj, refMode }) => {
        try {
            localStorage.clear();
            localStorage.setItem('tw:language', localeCode);
            localStorage.setItem('tw:theme', JSON.stringify(themeObj));
            localStorage.setItem('tw:addons', JSON.stringify(addonsObj));
        } catch {
            // ignore storage errors
        }
        const installStyle = () => {
            const style = document.createElement('style');
            style.textContent = css;
            document.documentElement.append(style);
        };
        if (document.documentElement) installStyle();
        else {
            const obs = new MutationObserver(() => {
                if (document.documentElement) {
                    obs.disconnect();
                    installStyle();
                }
            });
            obs.observe(document, { childList: true });
        }
        if (refMode) {
            window.__rwRefMode = true;
        }
    }, {
        css: FREEZE_STYLE,
        localeCode: locale,
        themeObj: theme.storage,
        addonsObj: DISABLED_ADDONS,
        refMode: isRef,
    });

    return context;
}

async function waitForReferenceReady(page, timeout = 30000) {
    await page.locator('[class*="stage_stage_"] canvas').waitFor({ timeout });
    await page.locator('[class*="loader_background_"]').first().waitFor({ state: 'hidden', timeout }).catch(() => {});
    await page.locator('.scratchCategoryMenuItem').first().waitFor({ timeout });
    await page.waitForFunction(() => {
        const el = document.querySelector('[class*="gui_page-wrapper_"]');
        if (!el) return false;
        const fk = Object.keys(el).find(k => k.startsWith('__reactInternalInstance$'));
        if (!fk) return false;
        let vm = null;
        for (let f = el[fk]; f; f = f.return) {
            const candidate = f.memoizedProps?.store?.getState?.().scratchGui?.vm;
            if (candidate) {
                vm = candidate;
                break;
            }
        }
        const ws = window.ScratchBlocks?.getMainWorkspace?.();
        return Boolean(vm && vm.runtime?.targets?.length >= 2 && ws);
    }, null, { timeout });
    await waitForFrames(page, 6);
    await page.waitForTimeout(250);
}

// scratch-gui components/menu-bar/tw-save-status.jsx:19,58-62 paints `Save to your computer` only while
// `state.scratchGui.projectChanged` is true. A real `File > Load from your computer` ends with that flag
// cleared: lib/sb-file-uploader-hoc.jsx:186-241 finishes the upload with `onLoadedProject(...)`, which flips
// `isShowingProject` back to true, and lib/project-fetcher-hoc.jsx:90-92 then dispatches `onProjectUnchanged()`
// -> `setProjectUnchanged()` (reducers/project-changed.js:18-21). RustWarp clears the same flag on every load
// (`Event::ProjectLoaded` -> `AppState::apply` sets `project_changed = false`, crates/rw-core/src/lib.rs:592-594;
// `web/host.js` `loadProject` sets `projectChanged = false`).
// This harness loads the fixture with a direct `vm.loadProject(...)`, which never runs that Redux path (the VM
// only emits `PROJECT_CHANGED` for edits, never for `loadProject`/`installTargets`,
// reference/scratch-vm/src/virtual-machine.js:820-868), so the reference can end the capture in a state no real
// editor shows: a stale dirty flag that paints the save-status label while RustWarp's clean state does not.
const SET_PROJECT_UNCHANGED_ACTION = {
    type: 'scratch-gui/project-changed/SET_PROJECT_CHANGED',
    changed: false,
};

// Read `scratchGui.projectChanged` (the flag TWSaveStatus keys off) from the reference Redux store.
async function referenceProjectChanged(page) {
    return page.evaluate(() => {
        const el = document.querySelector('[class*="gui_page-wrapper_"]');
        const fiberKey = el && Object.keys(el).find(k => k.startsWith('__reactInternalInstance$'));
        for (let f = fiberKey ? el[fiberKey] : null; f; f = f.return) {
            const state = f.memoizedProps?.store?.getState?.();
            if (state?.scratchGui) return Boolean(state.scratchGui.projectChanged);
        }
        return null;
    });
}

// Pin the reference to the state a real "Load from your computer" leaves behind (see the comment above):
// dispatch `setProjectUnchanged`, then re-apply it if async skin/asset work emits a late PROJECT_CHANGED,
// exactly like the real load path clears the flag once the project is showing again.
async function pinReferenceProjectUnchanged(page) {
    return page.evaluate(async action => {
        const el = document.querySelector('[class*="gui_page-wrapper_"]');
        if (!el) throw new Error('Could not locate the TurboWarp page wrapper');
        const fiberKey = Object.keys(el).find(k => k.startsWith('__reactInternalInstance$'));
        let store = null;
        for (let f = fiberKey ? el[fiberKey] : null; f; f = f.return) {
            const state = f.memoizedProps?.store?.getState?.();
            if (state?.scratchGui) {
                store = f.memoizedProps.store;
                break;
            }
        }
        if (!store) throw new Error('Could not locate the TurboWarp Redux store');
        const dirty = () => Boolean(store.getState().scratchGui.projectChanged);
        const initial = dirty();
        if (initial) store.dispatch(action);
        let reapplied = 0;
        for (let i = 0; i < 10; i++) {
            await new Promise(resolve => setTimeout(resolve, 50));
            if (dirty()) {
                store.dispatch(action);
                reapplied++;
            }
        }
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        return { initial, final: dirty(), reapplied };
    }, SET_PROJECT_UNCHANGED_ACTION);
}

async function loadFixtureIntoReference(page, sb3Bytes) {
    // containers/watermark.jsx:68 throttles costume updates for 500ms.
    // components/watermark/watermark.jsx:9 loads the resulting image lazily.
    const watermarkSettleMs = 650;
    const watermarkSelector = 'img[class*="watermark_sprite-image"]';
    const src = await page.evaluate(async ({ bytes, watermarkSettleMs, watermarkSelector }) => {
        const el = document.querySelector('[class*="gui_page-wrapper_"]');
        const fk = Object.keys(el).find(k => k.startsWith('__reactInternalInstance$'));
        let vm = null;
        for (let f = el[fk]; f; f = f.return) {
            const candidate = f.memoizedProps?.store?.getState?.().scratchGui?.vm;
            if (candidate) {
                vm = candidate;
                break;
            }
        }
        if (!vm) throw new Error('Could not locate TurboWarp Redux VM');
        await vm.loadProject(Uint8Array.from(bytes));
        const sprite = vm.runtime.targets.find(t => !t.isStage);
        if (!sprite) throw new Error('Reference fixture has no sprite for its watermark');
        vm.setEditingTarget(sprite.id);
        vm.emitWorkspaceUpdate();
        vm.runtime.renderer?.draw?.();
        await document.fonts.ready;
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        const expectedSrc = sprite.getCostumes()[sprite.currentCostume].asset.encodeDataURI();
        await new Promise(r => setTimeout(r, watermarkSettleMs));
        if (document.querySelector(watermarkSelector)?.getAttribute('src') !== expectedSrc) {
            // lib/throttled-property-hoc.jsx:26-34 drops an update during the
            // throttle window. Selecting the sprite again delivers a new asset update.
            vm.setEditingTarget(vm.runtime.getTargetForStage().id);
            await new Promise(r => setTimeout(r, watermarkSettleMs));
            vm.setEditingTarget(sprite.id);
        }
        return expectedSrc;
    }, { bytes: sb3Bytes, watermarkSettleMs, watermarkSelector });
    await page.waitForFunction(({ selector, src }) => {
        const imgs = document.querySelectorAll(selector);
        return imgs.length > 0 && Array.from(imgs).every(img =>
            img.getAttribute('src') === src && img.complete && img.naturalWidth > 0
        );
    }, { selector: watermarkSelector, src }, { timeout: 5000 });
    await waitForFrames(page, 2);
    const projectState = await pinReferenceProjectUnchanged(page);
    if (projectState.final) {
        console.warn(
            'Reference TurboWarp still reports projectChanged=true after the fixture load; ' +
            'its menu bar will paint TWSaveStatus and differ from RustWarp for a capture-state reason.'
        );
    } else if (projectState.initial) {
        console.log(
            `Reference projectChanged pinned to false (was true; re-applied ${projectState.reapplied}x) ` +
            'to match the state a real "Load from your computer" leaves behind.'
        );
    }
    return projectState;
}

async function loadFixtureIntoRustWarp(page, sb3Bytes) {
    await page.evaluate(async bytes => {
        if (!window.rustwarpHost || !window.vm) {
            throw new Error('RustWarp host/VM not initialized');
        }
        await window.rustwarpHost.send(JSON.stringify({ type: 'loadProject', bytes }));
        const sprite = window.vm.runtime.targets.find(t => !t.isStage);
        if (sprite) {
            window.vm.setEditingTarget(sprite.id);
            window.vm.emitWorkspaceUpdate();
        }
        await document.fonts.ready;
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    }, sb3Bytes);
    await waitForFrames(page, 8);
    await page.waitForTimeout(350);
}

// Apply exact zoom + pan to Reference TurboWarp via Blockly WorkspaceSvg API.
async function setReferenceZoom(page, targetScale, pan = { x: 0, y: 0 }, { buttonSteps = null } = {}) {
    const result = await page.evaluate(({ scale, panX, panY, steps }) => {
        const ws = window.ScratchBlocks?.getMainWorkspace?.();
        if (!ws) throw new Error('ScratchBlocks main workspace not available');

        if (steps != null) {
            // Mirror button-click fallback mode exactly
            ws.setScale(0.675);
            ws.scrollCenter();
            const dir = steps >= 0 ? 1 : -1;
            for (let i = 0; i < Math.abs(steps); i++) {
                ws.zoomCenter(dir);
            }
        } else {
            ws.setScale(scale);
            const m = ws.getMetrics();
            if (ws.scrollbar) {
                ws.scrollbar.set(-m.contentLeft - panX, -m.contentTop - panY);
            }
            // Enforce exact alignment if scrollbar clamping shifted scrollX/scrollY
            if (Math.abs(ws.scrollX - panX) > 0.5 || Math.abs(ws.scrollY - panY) > 0.5) {
                ws.scrollX = panX;
                ws.scrollY = panY;
                const tx = ws.scrollX + m.absoluteLeft;
                const ty = ws.scrollY + m.absoluteTop;
                ws.translate(tx, ty);
                ws.grid_?.moveTo?.(tx, ty);
            }
        }
        window.ScratchBlocks?.hideChaff?.(false);
        return { scale: ws.scale, scrollX: ws.scrollX, scrollY: ws.scrollY };
    }, { scale: targetScale, panX: pan.x, panY: pan.y, steps: buttonSteps });

    await page.mouse.move(1279, 719);
    await waitForFrames(page, 6);
    await page.waitForTimeout(120);
    return result;
}

// Compute exact zoom-button click count from START_ZOOM using ZOOM_STEP = 1.2
function zoomButtonStepsFor(targetScale) {
    if (Math.abs(targetScale - START_ZOOM) < 1e-4) return 0;
    return Math.round(Math.log(targetScale / START_ZOOM) / Math.log(ZOOM_STEP));
}

// Compute exact workspace pan after zooming from (START_ZOOM, pan=(0,0)) around `pivot`.
// Math invariant (crates/rw-blocks/src/lib.rs:1283-1313 & eframe-0.37.0/src/web/events.rs:843-845):
//   dx = pivot.x - workspace.min.x, dy = pivot.y - workspace.min.y
//   world(pivot) = (dx / START_ZOOM, dy / START_ZOOM) stays fixed under any sequence of zooms
//   around `pivot`, so pan = (dx * (1 - z / START_ZOOM), dy * (1 - z / START_ZOOM)).
function wheelPanForScale(targetScale, pivot = RW_ZOOM_PIVOT_CSS) {
    const dx = pivot.x - REGIONS_CSS.workspace.x;
    const dy = pivot.y - REGIONS_CSS.workspace.y;
    const factor = 1.0 - targetScale / START_ZOOM;
    const x = dx * factor;
    const y = dy * factor;
    return {
        x: Math.abs(x) < 1e-9 ? 0 : x,
        y: Math.abs(y) < 1e-9 ? 0 : y,
    };
}

async function captureWorkspaceContentSample(page) {
    const r = REGIONS_CSS.workspaceContent;
    const buf = await page.screenshot({
        type: 'png',
        scale: 'css',
        clip: { x: r.x, y: r.y, width: r.w, height: r.h },
    });
    return PNG.sync.read(buf);
}

async function applyRustWarpButtonZoom(page, targetScale, { settleMs = RW_ATLAS_SETTLE_MS, parkCursor = true } = {}) {
    await page.mouse.click(RW_ZOOM_BUTTONS_CSS.reset.x, RW_ZOOM_BUTTONS_CSS.reset.y);
    await waitForFrames(page, 3);
    const steps = zoomButtonStepsFor(targetScale);
    const btn = steps >= 0 ? RW_ZOOM_BUTTONS_CSS.in : RW_ZOOM_BUTTONS_CSS.out;
    for (let i = 0; i < Math.abs(steps); i++) {
        await page.mouse.click(btn.x, btn.y);
        await waitForFrames(page, 2);
    }
    const effectiveScale = Math.max(0.3, Math.min(3.0, START_ZOOM * Math.pow(ZOOM_STEP, steps)));
    if (parkCursor) await page.mouse.move(1279, 719);
    if (settleMs > 0) await page.waitForTimeout(settleMs);
    await waitForFrames(page, settleMs > 0 ? 6 : 2);
    return {
        method: 'buttons',
        scale: effectiveScale,
        pan: { x: 0, y: 0 },
        buttonSteps: steps,
    };
}

// Apply zoom to RustWarp using:
//   1. `window.rustwarpPixelTest?.setZoom` or `window.rustwarpTest?.setZoom` if available
//   2. Exact eframe ctrlKey WheelEvent pinch-zoom at RW_ZOOM_PIVOT_CSS (hits exact float zoom in 1 event!)
//      Note: eframe's wheel listener queues Event::Zoom for the next rAF without running logic()
//      synchronously, so we MUST waitForFrames BEFORE parking the cursor outside the workspace.
//   3. Fallback zoom control buttons (`--zoom-method=buttons`, or auto-fallback if wheel shows no pixel delta)
async function setRustWarpZoom(
    page,
    targetScale,
    currentZoom,
    zoomMethod = 'auto',
    { settleMs = RW_ATLAS_SETTLE_MS, parkCursor = true, verifyChange = zoomMethod === 'auto' } = {}
) {
    // Strategy 1: Programmatic API hook if present
    if (zoomMethod === 'auto' || zoomMethod === 'api') {
        const apiApplied = await page.evaluate(async scale => {
            const fn =
                (typeof window.rustwarpPixelTest?.setZoom === 'function' && window.rustwarpPixelTest.setZoom) ||
                (typeof window.rustwarpTest?.setZoom === 'function' && window.rustwarpTest.setZoom) ||
                null;
            if (!fn) return false;
            await fn(scale, 0, 0);
            return true;
        }, targetScale);

        if (apiApplied) {
            if (parkCursor) await page.mouse.move(1279, 719);
            if (settleMs > 0) await page.waitForTimeout(settleMs);
            await waitForFrames(page, settleMs > 0 ? 6 : 2);
            return {
                method: 'api',
                scale: targetScale,
                pan: { x: 0, y: 0 },
                buttonSteps: null,
            };
        }
        if (zoomMethod === 'api') {
            throw new Error('--zoom-method=api requested, but neither window.rustwarpPixelTest.setZoom nor window.rustwarpTest.setZoom exists');
        }
    }

    // Strategy 2: Zoom button clicks fallback
    if (zoomMethod === 'buttons') {
        return applyRustWarpButtonZoom(page, targetScale, { settleMs, parkCursor });
    }

    // Strategy 3 (default in auto when no JS setZoom hook exists):
    // Exact eframe ctrlKey WheelEvent pinch zoom at RW_ZOOM_PIVOT_CSS (335, 113).
    const ratio = targetScale / currentZoom;
    const shouldCheckDelta =
        zoomMethod === 'auto' && verifyChange && Math.abs(targetScale - currentZoom) > 0.1;
    let beforeSample = null;
    if (shouldCheckDelta) {
        beforeSample = await captureWorkspaceContentSample(page);
    }

    if (Math.abs(ratio - 1.0) > 1e-6) {
        await page.mouse.move(RW_ZOOM_PIVOT_CSS.x, RW_ZOOM_PIVOT_CSS.y);
        await waitForFrames(page, 2);
        const deltaY = -Math.log(ratio) / EFRAME_PINCH_SENSITIVITY;
        await page.evaluate(({ x, y, dy }) => {
            const canvas = document.getElementById('rustwarp-canvas');
            if (!canvas) throw new Error('Missing #rustwarp-canvas');
            const ev = new WheelEvent('wheel', {
                bubbles: true,
                cancelable: true,
                clientX: x,
                clientY: y,
                deltaX: 0,
                deltaY: dy,
                deltaMode: WheelEvent.DOM_DELTA_PIXEL,
                ctrlKey: true,
            });
            canvas.dispatchEvent(ev);
        }, { x: RW_ZOOM_PIVOT_CSS.x, y: RW_ZOOM_PIVOT_CSS.y, dy: deltaY });
        // CRITICAL: Let eframe process Event::Zoom on rAF while the pointer is still at
        // RW_ZOOM_PIVOT_CSS inside the workspace; parking the cursor before this rAF
        // overwrites egui's pointer interact_pos in the same frame and drops the zoom event.
        await waitForFrames(page, 3);
    }

    if (parkCursor) await page.mouse.move(1279, 719);
    if (settleMs > 0) await page.waitForTimeout(settleMs);
    await waitForFrames(page, settleMs > 0 ? 6 : 2);

    if (beforeSample) {
        const afterSample = await captureWorkspaceContentSample(page);
        const delta = compareRegion(beforeSample, afterSample, {
            x: 0,
            y: 0,
            w: beforeSample.width,
            h: beforeSample.height,
        });
        if (delta.diffAbove16Pct < 0.05) {
            console.warn(
                `[warn] wheel zoom (${currentZoom.toFixed(3)} -> ${targetScale.toFixed(3)}) ` +
                `did not change workspace pixels (diff>16=${delta.diffAbove16Pct}%); falling back to buttons`
            );
            return applyRustWarpButtonZoom(page, targetScale, { settleMs, parkCursor });
        }
    }

    return {
        method: 'wheel',
        scale: targetScale,
        pan: wheelPanForScale(targetScale),
        buttonSteps: null,
    };
}

// Dedicated P0 Defect 4 Check: Zoom transition performance sweep (0.675 -> 3.0 -> 0.3 -> 0.675)
async function measureRustWarpZoomPerfSweep(page, currentZoom, zoomMethod) {
    const waypoints = [0.675, 1.0, 1.5, 2.0, 3.0, 2.0, 1.0, 0.675, 0.45, 0.3, 0.675];
    let z = currentZoom;

    // Start rAF sampler inside the page while executing rapid interactive zoom transitions
    const perfHandle = await page.evaluateHandle(() => {
        const state = { active: true, times: [], start: performance.now() };
        function tick(now) {
            state.times.push(now);
            if (state.active) requestAnimationFrame(tick);
        }
        requestAnimationFrame(tick);
        return state;
    });

    const t0 = performance.now();
    for (const next of waypoints) {
        const applied = await setRustWarpZoom(page, next, z, zoomMethod, {
            settleMs: 0,
            parkCursor: false,
            verifyChange: false,
        });
        z = applied.scale;
    }
    await waitForFrames(page, 4);
    const totalMs = Math.round(performance.now() - t0);
    await page.mouse.move(1279, 719);

    const metrics = await page.evaluate(state => {
        state.active = false;
        const times = state.times;
        const deltas = [];
        for (let i = 1; i < times.length; i++) deltas.push(times[i] - times[i - 1]);
        deltas.sort((a, b) => a - b);
        const avg = deltas.length ? deltas.reduce((s, v) => s + v, 0) / deltas.length : 0;
        const p95 = deltas.length ? deltas[Math.min(deltas.length - 1, Math.floor(deltas.length * 0.95))] : 0;
        const max = deltas.length ? deltas[deltas.length - 1] : 0;
        const elapsedSec = times.length >= 2 ? (times[times.length - 1] - times[0]) / 1000 : 0;
        return {
            frames: deltas.length,
            elapsedSec: Number(elapsedSec.toFixed(3)),
            fps: elapsedSec > 0 ? Number((deltas.length / elapsedSec).toFixed(2)) : 0,
            avgFrameMs: Number(avg.toFixed(2)),
            p95FrameMs: Number(p95.toFixed(2)),
            maxFrameMs: Number(max.toFixed(2)),
        };
    }, perfHandle);
    await perfHandle.dispose();

    const pass =
        metrics.frames >= 5 &&
        metrics.maxFrameMs < MAX_ZOOM_SWEEP_FRAME_MS &&
        metrics.fps > 0;

    return {
        check: 'zoom_perf_sweep',
        waypoints,
        totalMs,
        ...metrics,
        finalZoom: z,
        pass,
    };
}

async function captureDevicePng(page, savePath = null) {
    const buf = await page.screenshot({ type: 'png', scale: 'device', caret: 'hide' });
    if (savePath) {
        await mkdir(dirname(savePath), { recursive: true });
        await writeFile(savePath, buf);
    }
    return PNG.sync.read(buf);
}

function attachStrictDiagnostics(page) {
    const diag = attachPageDiagnostics(page);
    diag.panics = [];
    diag.crashed = false;
    page.on('console', msg => {
        if (msg.type() === 'error' && PANIC_RE.test(msg.text())) {
            diag.panics.push({ kind: 'console.error', text: msg.text() });
        }
    });
    page.on('pageerror', err => {
        const text = String(err?.stack || err?.message || err);
        if (PANIC_RE.test(text)) {
            diag.panics.push({ kind: 'pageerror', text });
        }
    });
    page.on('crash', () => {
        diag.crashed = true;
        diag.panics.push({ kind: 'crash', text: 'Page crashed' });
    });
    return diag;
}

// ---------------------------------------------------------------------------
// Matrix Builder & Markdown Report Renderer
// ---------------------------------------------------------------------------

function buildMatrix(filter = '') {
    const cases = [];
    for (const theme of THEMES) {
        for (const locale of LOCALES) {
            for (const zoom of ZOOM_LEVELS) {
                const id = `${theme.id}_${locale.id}_z${zoom.id}`;
                const searchKey = `${id} ${zoom.scale}`.toLowerCase();
                if (!filter || searchKey.includes(filter)) {
                    cases.push({ id, theme, locale, zoom });
                }
            }
        }
    }
    return cases;
}

function formatRegionCell(pair) {
    if (!pair || pair.measuredPct == null) return '—';
    let text = pair.measuredPct.toFixed(2);
    if (pair.withinCeiling === false) text = `**${text}**`;
    if (pair.structural) text += '‡';
    return text;
}

function pushRegionSections(lines, report) {
    const summary = report.regionSummary;
    const rows = summary.rows ?? [];
    const regionIds = report.regionIds ?? REGION_IDS;
    const goalPct = summary.totals.goalPct;

    lines.push(
        '',
        `## Region Matrix (\`>16/255\` %, ${rows.length} cases × ${regionIds.length} regions)`,
        '',
        '| Case | ' + regionIds.map(id => `\`${id}\``).join(' | ') + ' | max (region) |',
        '| --- | ' + regionIds.map(() => '---:').join(' | ') + ' | --- |'
    );
    for (const row of rows) {
        const cells = regionIds.map(id => formatRegionCell(row.regions[id]));
        const worst = row.worst;
        const maxCell = worst
            ? `${worst.measuredPct.toFixed(2)} (\`${worst.regionId}\`)` +
              (worst.withinCeiling === false ? ' **!**' : '')
            : '—';
        lines.push(`| \`${row.caseId}\` | ${cells.join(' | ')} | ${maxCell} |`);
    }
    lines.push(
        '',
        'Cells are `>16/255` % within the region rect from `tools/verify/region_diff.mjs`. ' +
        '**Bold** exceeds the ratchet ceiling. ‡ is a structural pair: excluded from the ' +
        `${goalPct}% goal count, still ratcheted (see allow-list below).`
    );

    lines.push(
        '',
        '## Per-Region Maximum (`>16/255` %, worst case per region)',
        '',
        '| Region | Max % | Case | Ceiling % | Structural |',
        '| --- | ---: | --- | ---: | --- |'
    );
    for (const regionId of regionIds) {
        const max = summary.regionMax[regionId];
        lines.push(
            `| \`${regionId}\` | ${max.measuredPct == null ? '—' : max.measuredPct.toFixed(2)}% | ` +
            `${max.caseId ? `\`${max.caseId}\`` : '—'} | ${max.ceilingPct == null ? '—' : max.ceilingPct.toFixed(2)}% | ` +
            `${max.structural ? 'yes' : 'no'} |`
        );
    }

    lines.push(
        '',
        '## Worst 15 (case, region)',
        '',
        '| # | Case | Region | `>16/255` % | Ceiling % | Status |',
        '| ---: | --- | --- | ---: | ---: | --- |'
    );
    summary.worstPairs.forEach((pair, index) => {
        lines.push(
            `| ${index + 1} | \`${pair.caseId}\` | \`${pair.regionId}\` | ${pair.measuredPct.toFixed(2)}% | ` +
            `${pair.ceilingPct == null ? '—' : pair.ceilingPct.toFixed(2) + '%'} | \`${pair.status}\` |`
        );
    });

    const structuralEntries = report.structural?.entries ?? [];
    if (structuralEntries.length > 0) {
        lines.push(
            '',
            '## Structural Allow-List (excluded from the goal count, still ratcheted)',
            '',
            '| Region | Cases | Reason |',
            '| --- | --- | --- |'
        );
        for (const entry of structuralEntries) {
            lines.push(`| \`${entry.region}\` | ${entry.cases.map(c => `\`${c}\``).join(', ')} | ${entry.reason} |`);
        }
        const docLines = structuralEntries.flatMap(entry => entry.docLines ?? []);
        if (docLines.length > 0) {
            lines.push('', 'Quoted from `docs/pixel-parity.md`:', '');
            for (const docLine of docLines) lines.push(`> ${docLine}`, '>');
            lines.pop();
        }
    }

    const violations = summary.violations ?? [];
    lines.push('', '## Ratchet Ceiling Regressions', '');
    if (violations.length === 0) {
        lines.push(`No (case, region) pair exceeds its ceiling (${summary.totals.goalMissPairs} above the ${goalPct}% goal).`);
    } else {
        for (const pair of violations) {
            lines.push(
                `- **\`${pair.caseId}\` / \`${pair.regionId}\`:** ${pair.measuredPct.toFixed(2)}% ` +
                `> ceiling ${pair.ceilingPct.toFixed(2)}% (+${(pair.measuredPct - pair.ceilingPct).toFixed(2)} pt)`
            );
        }
    }

    if (summary.totals.unceilingedPairs > 0) {
        const missing = rows
            .flatMap(row => Object.values(row.regions))
            .filter(pair => pair.measuredPct != null && pair.ceilingPct == null);
        lines.push(
            '',
            '## Pairs Without A Ratchet Ceiling',
            '',
            `${missing.length} measured (case, region) pairs have no ceiling yet (uninitialised ratchet). ` +
            'Run `--init-ceilings --from-report=<report.json>` on a measured run and commit the result.',
            ''
        );
        for (const pair of missing.slice(0, 12)) {
            lines.push(`- \`${pair.caseId}\` / \`${pair.regionId}\`: ${pair.measuredPct.toFixed(2)}%`);
        }
        if (missing.length > 12) lines.push(`- … and ${missing.length - 12} more`);
    }
}

function renderMarkdownSummary(report, mdPath) {
    const mdDir = dirname(mdPath);
    const relLink = p => (p ? relative(mdDir, p).split('\\').join('/') : null);
    const fmt = (v, suffix = '') => (v == null ? 'n/a' : `${v}${suffix}`);

    const ratchetChecked = report.summary.ratchetCheckedCases ?? 0;
    const ratchetWithinCap = report.summary.ratchetWithinCapCases ?? 0;
    const regionTotals = report.regionSummary?.totals ?? null;
    const regionViolations = report.regionSummary?.violations ?? [];
    const regionChecked = regionTotals ? regionTotals.measuredPairs - regionTotals.unceilingedPairs : 0;
    const regionWithinCap = Math.max(0, regionChecked - regionViolations.length);
    const goalLine = regionTotals && regionTotals.scoredPairs > 0
        ? `${regionTotals.goalMetPairs} of ${regionTotals.scoredPairs} (case, region) pairs at or below ` +
          `${regionTotals.goalPct}% (excluding ${regionTotals.structuralPairs} structural)`
        : `n/a (no reference captures)`;

    const lines = [
        '# Multi-Zoom × Theme × Locale Reference TurboWarp Pixeldiff Report',
        '',
        `- **Generated:** ${report.generatedAt}`,
        `- **Viewport:** ${report.viewport.width}×${report.viewport.height} @ DPR ${report.dpr}`,
        `- **Zoom Method:** \`${report.zoomMethod}\``,
        `- **Cases Run:** ${report.summary.totalCases} (Reference compared: ${report.summary.comparedCases})`,
        `- **Average Workspace Diff (>16/255):** ${fmt(report.summary.avgWorkspaceDiffAbove16Pct, '%')}`,
        `- **Max Workspace Diff (>16/255):** ${fmt(report.summary.maxWorkspaceDiffAbove16Pct, '%')} (${report.summary.worstCaseId ?? 'n/a'})`,
        `- **Region Goal:** ${goalLine}`,
        `- **Ratchet Ceilings (per case × region, regression gate only, not parity):** ${ratchetWithinCap}/${ratchetChecked} legacy workspace rows within cap; ${regionWithinCap}/${regionChecked} region pairs within cap (${regionViolations.length} regressed)`,
        `- **Ceiling Source:** ${report.ceilingsSource?.runUrl ?? report.ceilingsSource?.report ?? 'uninitialised'}`,
        `- **Defect Sanity Guards (non-parity):** ${report.summary.p0ChecksPassed}/${report.summary.p0ChecksTotal} clear`,
        `- **Runtime Errors / Panics:** consoleErrors=${report.summary.totalConsoleErrors}, pageErrors=${report.summary.totalPageErrors}, panics=${report.summary.totalPanics}`,
        '',
        '## Full Verification Matrix',
        '',
        '| Case | Theme | Locale | Zoom | Workspace >16% (Cap) | Parity / Cap Status | Workspace MAE | Workspace RMSE | Flyout >16% | Full >16% | Defect Guard | Diff Images |',
        '| --- | --- | --- | --- | --- | --- | ---: | ---: | ---: | ---: | --- | --- |',
    ];

    for (const c of report.cases) {
        const ws = c.diff?.workspace;
        const fl = c.diff?.flyout;
        const full = c.diff?.full;
        const wsWithCap = ws
            ? `\`${formatWorkspaceDiffWithCap(ws.diffAbove16Pct, c.ratchet)}\``
            : 'n/a';
        const statusCell = c.ratchet ? `\`${c.ratchet.status}\`` : '—';
        const p0Badge = c.p0Check
            ? (c.p0Check.pass ? `NO_DEFECT (${c.p0Check.check})` : `DEFECT (${c.p0Check.check})`)
            : '—';
        const links = [];
        if (c.shots?.sideBySide) links.push(`[side-by-side](${relLink(c.shots.sideBySide)})`);
        if (c.shots?.diff) links.push(`[diff](${relLink(c.shots.diff)})`);
        if (c.shots?.ref) links.push(`[ref](${relLink(c.shots.ref)})`);
        if (c.shots?.rw) links.push(`[rw](${relLink(c.shots.rw)})`);
        const artifactsCell = links.length ? links.join(' · ') : '—';

        lines.push(
            `| \`${c.id}\` | ${c.theme} | \`${c.locale}\` | ${c.zoomLabel} | ` +
            `${wsWithCap} | ${statusCell} | ${fmt(ws?.mae)} | ${fmt(ws?.rmse)} | ` +
            `${fmt(fl?.diffAbove16Pct, '%')} | ${fmt(full?.diffAbove16Pct, '%')} | ` +
            `${p0Badge} | ${artifactsCell} |`
        );
    }

    if (report.regionSummary) {
        pushRegionSections(lines, report);
    }

    const defaultZoomCases = report.cases
        .filter(c => c.regionBreakdown && c.zoomId === 'default')
        .map(c => ({ caseId: c.id, report: c.regionBreakdown }));
    if (defaultZoomCases.length > 0) {
        lines.push('', '## Default-Zoom Region Detail (`>16/255`, `>64/255`, exact, share, MAE)');
        for (const item of defaultZoomCases) {
            lines.push('', formatRegionSingleMarkdown(item.caseId, item.report).trimEnd());
        }
    }

    if (report.perfSweeps.length > 0) {
        lines.push(
            '',
            '## Zoom Performance Sweep (`0.675 → 3.0 → 0.3 → 0.675`)',
            '',
            '| Profile | Status | Frames | FPS | Avg Frame (ms) | P95 Frame (ms) | Max Frame (ms) | Total (ms) |',
            '| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |'
        );
        for (const p of report.perfSweeps) {
            lines.push(
                `| \`${p.profile}\` | ${p.pass ? 'WITHIN_BUDGET' : 'EXCEEDED_BUDGET'} | ${p.frames} | ${p.fps} | ` +
                `${p.avgFrameMs} | ${p.p95FrameMs} | ${p.maxFrameMs} | ${p.totalMs} |`
            );
        }
    }

    const failedP0 = report.cases.filter(c => c.p0Check && !c.p0Check.pass);
    if (failedP0.length > 0) {
        lines.push('', '## Failed Defect Sanity Guards', '');
        for (const c of failedP0) {
            lines.push(`- **\`${c.id}\` (${c.p0Check.check}):** \`${JSON.stringify(c.p0Check)}\``);
        }
    }

    lines.push('');
    return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Fast Offline Self-Test (`--self-test`)
// ---------------------------------------------------------------------------

function runSelfTest() {
    const fixture = buildRepresentativeSb3();
    if (!Buffer.isBuffer(fixture.buffer) || fixture.buffer.length < 512) {
        throw new Error('Synthetic SB3 buffer is unexpectedly small');
    }
    if (fixture.buffer.readUInt32LE(0) !== 0x04034b50) {
        throw new Error('Synthetic SB3 ZIP signature mismatch');
    }
    const matrix = buildMatrix('');
    if (matrix.length !== 20) {
        throw new Error(`Expected 20 matrix cases, got ${matrix.length}`);
    }

    // Verify ratchet ceiling table covers every case in the 20-case matrix
    for (const c of matrix) {
        const cap = getRatchetCeiling(c.id);
        if (typeof cap !== 'number' || !Number.isFinite(cap) || cap <= 0) {
            throw new Error(`Missing or invalid ratchet ceiling for matrix case "${c.id}": ${cap}`);
        }
    }
    const lightCase = 'light_en_zdefault';
    const darkCase = 'dark_en_zdefault';
    const lightCap = getRatchetCeiling(lightCase);
    const darkCap = getRatchetCeiling(darkCase);
    const withinCapPct = (PARITY_TARGET_WORKSPACE_DIFF_PCT + lightCap) / 2;
    const regressedPct = Math.max(PARITY_TARGET_WORKSPACE_DIFF_PCT, darkCap) + 0.5;
    const withinCapText = `workspace>16=${withinCapPct.toFixed(2)}% (cap<=${lightCap.toFixed(2)}%)`;
    const regressedText = `workspace>16=${regressedPct.toFixed(2)}% (cap<=${darkCap.toFixed(2)}%)`;
    const rMatch = evaluateRatchetCeiling(lightCase, 1.25);
    if (!rMatch || !rMatch.withinCeiling || !rMatch.withinParityTarget || rMatch.status !== 'BELOW_TARGET') {
        throw new Error(`Expected BELOW_TARGET below parity target, got ${JSON.stringify(rMatch)}`);
    }
    const rWithinCap = evaluateRatchetCeiling(lightCase, withinCapPct);
    if (!rWithinCap || !rWithinCap.withinCeiling || rWithinCap.withinParityTarget || rWithinCap.status !== 'WITHIN_CAP') {
        throw new Error(`Expected WITHIN_CAP at ${withinCapPct}%, got ${JSON.stringify(rWithinCap)}`);
    }
    const rRegressed = evaluateRatchetCeiling(darkCase, regressedPct);
    if (!rRegressed || rRegressed.withinCeiling || rRegressed.withinParityTarget || rRegressed.status !== 'REGRESSED') {
        throw new Error(`Expected REGRESSED above ${darkCap}% ceiling, got ${JSON.stringify(rRegressed)}`);
    }
    const formattedCap = formatWorkspaceDiffWithCap(withinCapPct, rWithinCap);
    if (formattedCap !== withinCapText) {
        throw new Error(`Unexpected formatWorkspaceDiffWithCap output: ${formattedCap}`);
    }

    // Verify wheel pan math invariant for RW_ZOOM_PIVOT_CSS
    const panDefault = wheelPanForScale(START_ZOOM);
    if (panDefault.x !== 0 || panDefault.y !== 0) {
        throw new Error(`Expected zero pan at START_ZOOM, got ${JSON.stringify(panDefault)}`);
    }
    const panMax = wheelPanForScale(3.0);
    const expectedFactor = 1.0 - 3.0 / START_ZOOM;
    const expectedDx = RW_ZOOM_PIVOT_CSS.x - REGIONS_CSS.workspace.x;
    const expectedDy = RW_ZOOM_PIVOT_CSS.y - REGIONS_CSS.workspace.y;
    if (
        Math.abs(panMax.x - expectedDx * expectedFactor) > 1e-6 ||
        Math.abs(panMax.y - expectedDy * expectedFactor) > 1e-6
    ) {
        throw new Error(`Unexpected wheelPanForScale(3.0): ${JSON.stringify(panMax)}`);
    }
    if (zoomButtonStepsFor(START_ZOOM) !== 0 || zoomButtonStepsFor(0.3) >= 0 || zoomButtonStepsFor(3.0) <= 0) {
        throw new Error('zoomButtonStepsFor returned unexpected step counts');
    }

    // Synthetic 64x64 PNG diff check
    const makeSolid = (w, h, [r, g, b]) => {
        const p = createRgbaSurface(w, h);
        for (let i = 0; i < p.data.length; i += 4) {
            p.data[i] = r; p.data[i + 1] = g; p.data[i + 2] = b; p.data[i + 3] = 255;
        }
        return p;
    };
    const a = makeSolid(64, 64, [100, 150, 200]);
    const b = makeSolid(64, 64, [100, 150, 200]);
    const identical = compareRegion(a, b, { x: 0, y: 0, w: 64, h: 64 });
    if (identical.diffAbove16Px !== 0 || identical.mae !== 0 || identical.rmse !== 0) {
        throw new Error(`Identical compareRegion failed: ${JSON.stringify(identical)}`);
    }
    const c = makeSolid(64, 64, [130, 150, 200]);
    const shifted = compareRegion(a, c, { x: 0, y: 0, w: 64, h: 64 });
    if (shifted.diffAbove16Pct !== 100 || shifted.mae !== 10) {
        throw new Error(`Shifted compareRegion failed: ${JSON.stringify(shifted)}`);
    }
    const heat = buildDiffHeatmap(a, c);
    const sbs = buildSideBySide(a, c, heat, { x: 0, y: 0, w: 32, h: 32 });
    if (sbs.width !== 32 * 3 + 4 || sbs.height !== 32) {
        throw new Error(`Side-by-side dimensions mismatch: ${sbs.width}x${sbs.height}`);
    }

    // Verify 11-region canonical breakdown integration (region_diff.mjs)
    const refFull = { width: 1280, height: 720, data: Buffer.alloc(1280 * 720 * 4, 255) };
    const rwFull = { width: 1280, height: 720, data: Buffer.alloc(1280 * 720 * 4, 255) };
    // Paint a 10x10 red block inside backpack_bar [0, 686, 782, 720] and 20x10 inside workspace [310, 92, 782, 686]
    for (let y = 696; y < 706; y++) {
        for (let x = 20; x < 30; x++) {
            const idx = (y * 1280 + x) * 4;
            rwFull.data[idx] = 255; rwFull.data[idx + 1] = 0; rwFull.data[idx + 2] = 0; rwFull.data[idx + 3] = 255;
        }
    }
    for (let y = 120; y < 130; y++) {
        for (let x = 350; x < 370; x++) {
            const idx = (y * 1280 + x) * 4;
            rwFull.data[idx] = 255; rwFull.data[idx + 1] = 0; rwFull.data[idx + 2] = 0; rwFull.data[idx + 3] = 255;
        }
    }
    const regionBreakdown = analyzeCanonicalRegions(refFull, rwFull, 1);
    if (regionBreakdown.regions.length !== 11 || CANONICAL_REGIONS_CSS.length !== 11) {
        throw new Error(`Expected 11 canonical regions, got ${regionBreakdown.regions.length}`);
    }
    const bpRegion = regionBreakdown.regions.find(r => r.id === 'backpack_bar');
    const wsRegion = regionBreakdown.regions.find(r => r.id === 'workspace');
    if (!bpRegion || bpRegion.gt16Px !== 100 || !wsRegion || wsRegion.gt16Px !== 200 || regionBreakdown.full.gt16Px !== 300) {
        throw new Error(`Canonical region attribution mismatch: ${JSON.stringify({ full: regionBreakdown.full, bpRegion, wsRegion })}`);
    }

    // --- Region goal: ceiling headroom, structural allow-list, 20x12 tables ---------------
    const ceilingCases = [
        [1.73, 1.98],
        [1.731, 1.99],
        [0, 0.25],
        [12.34, 12.59],
        [9.05, 9.3],
    ];
    for (const [measured, expected] of ceilingCases) {
        const actual = ratchetCeilingFromMeasurement(measured);
        if (actual !== expected) {
            throw new Error(`ratchetCeilingFromMeasurement(${measured}) = ${actual}, expected ${expected}`);
        }
    }

    // Deterministic synthetic breakdowns for the full 20-case matrix.
    const fakeStructural = {
        entries: [
            {
                region: 'workspace',
                cases: ['*'],
                reason: 'synthetic cross-engine font floor',
                docLines: ['Font / Text Rasterization (Structural — Irreducible Cross-Engine Floor)'],
            },
            {
                region: 'flyout',
                cases: [darkCase],
                reason: 'synthetic flyout vector floor',
            },
        ],
    };
    const makeFakeBreakdown = index => {
        const regions = CANONICAL_REGIONS_CSS.map((region, regionIndex) => {
            const pct = region.id === 'workspace'
                ? 0.4
                : region.id === 'flyout' && matrix[index].id === darkCase
                    ? 0.62
                    : Number((0.15 + ((index * 3 + regionIndex * 5) % 17) * 0.05).toFixed(2));
            const totalPx = (region.bounds[2] - region.bounds[0]) * (region.bounds[3] - region.bounds[1]);
            const gt16Px = Math.round((totalPx * pct) / 100);
            return {
                id: region.id,
                cssBounds: region.bounds,
                totalPx,
                exactPx: gt16Px + 10,
                exactPct: Number((((gt16Px + 10) * 100) / totalPx).toFixed(3)),
                gt16Px,
                gt16Pct: pct,
                gt64Px: Math.round(gt16Px / 2),
                gt64Pct: Number((pct / 2).toFixed(3)),
                share16Pct: 1,
                mae: 1.5,
                rmse: 6.25,
            };
        });
        const fullPct = Number((2.0 + (index % 5) * 0.1).toFixed(2));
        const fullPx = Math.round((1280 * 720 * fullPct) / 100);
        return {
            width: 1280,
            height: 720,
            dpr: 1,
            full: {
                totalPx: 1280 * 720,
                exactPx: fullPx + 100,
                exactPct: Number((((fullPx + 100) * 100) / (1280 * 720)).toFixed(3)),
                gt16Px: fullPx,
                gt16Pct: fullPct,
                gt64Px: Math.round(fullPx / 2),
                gt64Pct: Number((fullPct / 2).toFixed(3)),
                mae: 2.5,
                rmse: 9.5,
            },
            regions,
        };
    };
    const fakeCases = matrix.map((matrixCase, index) => ({
        id: matrixCase.id,
        theme: matrixCase.theme.id,
        locale: matrixCase.locale.id,
        zoomId: matrixCase.zoom.id,
        zoomLabel: matrixCase.zoom.label,
        diff: {
            workspace: {
                diffAbove16Pct: matrixCase.id === lightCase ? withinCapPct : matrixCase.id === darkCase ? regressedPct : 1.0,
                mae: 3.1,
                rmse: 12.4,
            },
            flyout: { diffAbove16Pct: 4.8 },
            full: { diffAbove16Pct: 4.0 },
        },
        ratchet: matrixCase.id === lightCase ? rWithinCap : matrixCase.id === darkCase ? rRegressed : null,
        regionBreakdown: makeFakeBreakdown(index),
        p0Check: null,
        shots: null,
    }));

    // Ceilings derived from the same run: every pair gets exactly measured + 0.25 headroom.
    const noCeilings = loadCeilingsFile('/nonexistent/ceilings.json');
    const { ceilings: fakeCeilingTable } = buildCeilingTable(fakeCases, noCeilings);
    const fakeCeilings = { ceilings: fakeCeilingTable };
    const regionSummary = assessRegions(fakeCases, { ceilings: fakeCeilings, structural: fakeStructural });

    const expect = (condition, message) => {
        if (!condition) throw new Error(message);
    };
    expect(regionSummary.rows.length === 20, `Expected 20 region rows, got ${regionSummary.rows.length}`);
    for (const row of regionSummary.rows) {
        expect(Object.keys(row.regions).length === REGION_IDS.length,
            `Expected ${REGION_IDS.length} regions for ${row.caseId}, got ${Object.keys(row.regions).length}`);
    }
    expect(regionSummary.totals.measuredPairs === 20 * REGION_IDS.length,
        `Expected ${20 * REGION_IDS.length} measured pairs, got ${regionSummary.totals.measuredPairs}`);
    // workspace is structural for all 20 cases, flyout for one more case
    expect(regionSummary.totals.structuralPairs === 21,
        `Expected 21 structural pairs, got ${regionSummary.totals.structuralPairs}`);
    expect(regionSummary.totals.scoredPairs === 20 * REGION_IDS.length - 21,
        `Unexpected scored pair count ${regionSummary.totals.scoredPairs}`);
    expect(regionSummary.totals.goalMetPairs + regionSummary.totals.goalMissPairs === regionSummary.totals.scoredPairs,
        'Goal pairs must partition the scored pairs');
    expect(regionSummary.totals.goalMissPairs > 0, 'Synthetic matrix should contain pairs above the 0.5% goal');
    expect(regionSummary.totals.unceilingedPairs === 0,
        `Expected every synthetic pair to have a ceiling, ${regionSummary.totals.unceilingedPairs} missing`);
    expect(regionSummary.violations.length === 0,
        `Ceilings derived from the same measurement must not regress: ${JSON.stringify(regionSummary.violations.slice(0, 2))}`);
    expect(regionSummary.worstPairs.length === 15, `Expected 15 worst pairs, got ${regionSummary.worstPairs.length}`);
    for (let i = 1; i < regionSummary.worstPairs.length; i++) {
        expect(regionSummary.worstPairs[i - 1].measuredPct >= regionSummary.worstPairs[i].measuredPct,
            'Worst pairs must be sorted descending');
    }
    expect(regionSummary.regionMax.workspace.caseId != null, 'Per-region max must record a case id');
    expect(regionSummary.regionMax.full.measuredPct != null, 'Per-region max must cover `full`');

    // Structural pairs are excluded from the goal count but still ratcheted.
    const structuralPair = regionSummary.rows
        .flatMap(row => Object.values(row.regions))
        .find(pair => pair.structural && pair.measuredPct > PARITY_GOAL_REGION_DIFF_PCT);
    expect(Boolean(structuralPair), 'Expected a structural pair above the goal');
    expect(structuralPair.status === 'STRUCTURAL', `Structural pair status should be STRUCTURAL, got ${structuralPair.status}`);
    expect(structuralPair.ceilingPct != null && structuralPair.withinCeiling === true,
        'Structural pairs must still be ratcheted');

    // Ceilings never rise, and above-ceiling pairs are flagged REGRESSED.
    const tighter = buildCeilingTable([fakeCases[0]], {
        ceilings: { [fakeCases[0].id]: { workspace: { ceilingPct: 0.1 } } },
    }).ceilings[fakeCases[0].id].workspace;
    expect(tighter.ceilingPct === 0.1, `Existing lower ceiling must win, got ${tighter.ceilingPct}`);
    const regressedPair = evaluateRegionPair({
        caseId: fakeCases[0].id,
        regionId: 'menu_bar',
        stats: { gt16Pct: 9.5, gt16Px: 10 },
        ceilingPct: 9.0,
        structuralEntry: null,
    });
    expect(regressedPair.status === 'REGRESSED' && regressedPair.withinCeiling === false,
        `Expected REGRESSED above ceiling, got ${JSON.stringify(regressedPair)}`);

    const ceilingDocument = buildCeilingsDocument(fakeCases, noCeilings, { report: 'self-test' }).document;
    const ceilingEntries = Object.values(ceilingDocument.ceilings)
        .reduce((count, row) => count + Object.keys(row).length, 0);
    expect(Object.keys(ceilingDocument.ceilings).length === 20,
        `Ceiling document should cover 20 cases, got ${Object.keys(ceilingDocument.ceilings).length}`);
    expect(ceilingEntries === 20 * REGION_IDS.length,
        `Ceiling document should have ${20 * REGION_IDS.length} entries, got ${ceilingEntries}`);

    // The committed structural allow-list must quote lines that exist in docs/pixel-parity.md.
    const structuralOnDisk = loadStructuralFile(STRUCTURAL_PATH);
    if (structuralOnDisk.found) {
        const parityDoc = readFileSync(join(PROJECT_ROOT, 'docs/pixel-parity.md'), 'utf8');
        for (const entry of structuralOnDisk.entries) {
            for (const docLine of entry.docLines ?? []) {
                expect(parityDoc.includes(docLine),
                    `Structural allow-list quotes a line missing from docs/pixel-parity.md: ${docLine}`);
            }
        }
    }

    // A partially initialised ceilings file is a bug: it must cover all cases or none.
    const ceilingsOnDisk = loadCeilingsFile(CEILINGS_PATH);
    const ceilingCaseCount = Object.keys(ceilingsOnDisk.ceilings).length;
    if (ceilingCaseCount > 0) {
        for (const matrixCase of matrix) {
            for (const regionId of REGION_IDS) {
                const ceilingPct = getStoredCeiling(ceilingsOnDisk, matrixCase.id, regionId);
                expect(typeof ceilingPct === 'number' && Number.isFinite(ceilingPct),
                    `Ceilings file is missing ${matrixCase.id}/${regionId} (must cover all 20 × 12 pairs)`);
            }
        }
    }

    const md = renderMarkdownSummary({
        generatedAt: '2026-01-01T00:00:00.000Z',
        viewport: VIEWPORT,
        dpr: 1,
        zoomMethod: 'auto',
        regionIds: REGION_IDS,
        regionGoalPct: PARITY_GOAL_REGION_DIFF_PCT,
        structural: { path: 'self-test', found: true, entries: fakeStructural.entries },
        ceilingsSource: { report: 'self-test' },
        regionSummary,
        summary: {
            totalCases: 20,
            comparedCases: 20,
            avgWorkspaceDiffAbove16Pct: (withinCapPct + regressedPct) / 2,
            maxWorkspaceDiffAbove16Pct: regressedPct,
            worstCaseId: darkCase,
            ratchetCheckedCases: 2,
            ratchetWithinCapCases: 1,
            ratchetViolations: 1,
            parityTargetPct: PARITY_TARGET_WORKSPACE_DIFF_PCT,
            parityMatchedCases: 0,
            p0ChecksPassed: 1,
            p0ChecksTotal: 1,
            totalConsoleErrors: 0,
            totalPageErrors: 0,
            totalPanics: 0,
        },
        cases: fakeCases,
        perfSweeps: [],
    }, '/tmp/zoom-pixeldiff/summary.md');

    const requiredSnippets = [
        'Full Verification Matrix',
        withinCapText,
        regressedText,
        '`WITHIN_CAP`',
        '`REGRESSED`',
        '## Region Matrix',
        '## Per-Region Maximum',
        '## Worst 15 (case, region)',
        '## Structural Allow-List',
        '## Ratchet Ceiling Regressions',
        'synthetic cross-engine font floor',
        'synthetic flyout vector floor',
        ...CANONICAL_REGIONS_CSS.map(r => `\`${r.id}\``),
        ...REGION_IDS.map(id => `| \`${id}\` |`),
        ...matrix.map(matrixCase => `| \`${matrixCase.id}\` |`),
    ];
    for (const snippet of requiredSnippets) {
        if (!md.includes(snippet)) {
            throw new Error(`Markdown summary missing expected snippet: ${snippet}`);
        }
    }
    const goalLineRe = new RegExp(
        `- \\*\\*Region Goal:\\*\\* ${regionSummary.totals.goalMetPairs} of ${regionSummary.totals.scoredPairs} ` +
        `\\(case, region\\) pairs at or below 0\\.5% \\(excluding 21 structural\\)`
    );
    if (!goalLineRe.test(md)) {
        throw new Error('Markdown summary is missing the region goal line');
    }
    const matrixRows = md.split('\n').filter(line =>
        line.startsWith('| `') && matrix.some(matrixCase => line.startsWith(`| \`${matrixCase.id}\` |`))
    );
    if (matrixRows.length !== 20 * 2) {
        // 20 rows appear twice: once in the Full Verification Matrix, once in the Region Matrix.
        throw new Error(`Expected 20 cases in both tables, found ${matrixRows.length} case rows`);
    }

    // Verify multi-percent diff rows are never labeled parity PASS/MATCH/OK
    const lightRow = md.split('\n').find(line => line.startsWith('| `light_en_zdefault` |'));
    if (!lightRow || /\b(PASS|MATCH|OK)\b/.test(lightRow)) {
        throw new Error(`${withinCapPct}% diff row must not be labeled PASS/MATCH/OK: ${lightRow}`);
    }
    if (/\b(PASS|MATCH|OK)\b/.test(md)) {
        throw new Error('Region tables must never use PASS/MATCH/OK wording');
    }

    console.log(
        `Self-test OK: fixture=${fixture.buffer.length} bytes (${fixture.blockCount} blocks), ` +
        `matrix=${matrix.length} cases, 11 regions + full (${REGION_IDS.length} columns), ` +
        `region goal ${regionSummary.totals.goalMetPairs}/${regionSummary.totals.scoredPairs} ` +
        `(excluding ${regionSummary.totals.structuralPairs} structural), ` +
        `ratchet ceilings, diff/heatmap/side-by-side/markdown verified.`
    );
}

// ---------------------------------------------------------------------------
// Main Runner
// ---------------------------------------------------------------------------

async function runSuite(cli) {
    await loadRuntimeHelpers();
    if (!existsSync(join(cli.buildDir, 'index.html'))) {
        throw new Error(
            `RustWarp build not found at ${cli.buildDir} (missing index.html). ` +
            'Build web/dist or pass --build=<dir>.'
        );
    }

    const hasRef = !cli.noRef && existsSync(join(cli.refDir, 'editor.html'));
    if (!cli.noRef && !hasRef) {
        console.warn(
            `[warn] Reference TurboWarp build not found at ${cli.refDir} (missing editor.html). ` +
            'Running RustWarp-only mode (diff metrics will be null).'
        );
    }

    const cases = buildMatrix(cli.filter);
    if (cases.length === 0) {
        throw new Error(`No cases matched --filter="${cli.filter}"`);
    }

    const ceilings = loadCeilingsFile(cli.ceilingsPath);
    const structural = loadStructuralFile(cli.structuralPath);
    if (!ceilings.found) {
        console.warn(
            `[warn] No region ratchet ceilings at ${cli.ceilingsPath}. ` +
            'Region pairs will be reported without a ceiling; initialise with ' +
            '`--init-ceilings --from-report=<report.json>` from a measured run.'
        );
    }
    if (!structural.found) {
        console.warn(`[warn] No structural allow-list at ${cli.structuralPath}; every pair counts toward the goal.`);
    }

    const fixture = buildRepresentativeSb3();
    const sb3Bytes = Array.from(fixture.buffer);

    // Group cases by (theme, locale) so each pair only loads the editor once!
    const groups = new Map();
    for (const c of cases) {
        const key = `${c.theme.id}_${c.locale.id}`;
        if (!groups.has(key)) {
            groups.set(key, { key, theme: c.theme, locale: c.locale, items: [] });
        }
        groups.get(key).items.push(c);
    }

    const browser = await chromium.launch(getChromiumLaunchOptions());
    const results = [];
    const perfSweeps = [];
    const diagnostics = {};
    let totalConsoleErrors = 0;
    let totalPageErrors = 0;
    let totalPanics = 0;

    const runWithServers = async (rwBaseUrl, refBaseUrl) => {
        for (const group of groups.values()) {
            const { theme, locale, items } = group;
            // `web/index.html` (`/`) is the player-only homepage since PR #102
            // (`web/routing.js`); the RustWarp editor document is `editor.html`, which
            // is the file the static server answers (Cloudflare Pages uses `/editor`).
            const rwUrl = new URL('editor.html', rwBaseUrl);
            rwUrl.searchParams.set('locale', locale.id);

            const rwCtx = await createIsolatedContext(browser, {
                locale: locale.id,
                theme,
                dpr: cli.dpr,
                isRef: false,
            });
            let refCtx = null;

            try {
                const rwPage = await rwCtx.newPage();
                const rwDiag = attachStrictDiagnostics(rwPage);
                await rwPage.goto(rwUrl.href, { waitUntil: 'domcontentloaded', timeout: 30000 });
                await waitForEditorReady(rwPage, 30000);
                await loadFixtureIntoRustWarp(rwPage, sb3Bytes);

                let refPage = null;
                let refDiag = null;
                let refProjectState = null;
                if (refBaseUrl) {
                    const refUrl = new URL('editor.html', refBaseUrl);
                    refUrl.searchParams.set('lang', locale.id);
                    refCtx = await createIsolatedContext(browser, {
                        locale: locale.id,
                        theme,
                        dpr: cli.dpr,
                        isRef: true,
                    });
                    refPage = await refCtx.newPage();
                    refDiag = attachStrictDiagnostics(refPage);
                    await refPage.goto(refUrl.href, { waitUntil: 'domcontentloaded', timeout: 30000 });
                    await waitForReferenceReady(refPage, 30000);
                    refProjectState = await loadFixtureIntoReference(refPage, sb3Bytes);
                }

                let currentRwZoom = START_ZOOM;
                let activeZoomMethod = cli.zoomMethod;

                for (const item of items) {
                    const caseDir = join(cli.shotsDir, item.id);
                    const appliedRw = await setRustWarpZoom(
                        rwPage,
                        item.zoom.scale,
                        currentRwZoom,
                        activeZoomMethod
                    );
                    currentRwZoom = appliedRw.scale;
                    if (activeZoomMethod === 'auto' && appliedRw.method === 'buttons') {
                        activeZoomMethod = 'buttons';
                    }

                    const rwShotPath = cli.saveShots ? join(caseDir, 'rw.png') : null;
                    const rwPng = await captureDevicePng(rwPage, rwShotPath);

                    let refPng = null;
                    let refState = null;
                    let refProjectChangedAtCapture = null;
                    let diff = null;
                    let ratchet = null;
                    let regionBreakdown = null;
                    let p0Check = null;
                    const shots = {
                        rw: rwShotPath,
                        ref: null,
                        diff: null,
                        sideBySide: null,
                    };

                    if (refPage) {
                        refState = await setReferenceZoom(refPage, appliedRw.scale, appliedRw.pan, {
                            buttonSteps: appliedRw.buttonSteps,
                        });
                        // Record the dirty flag that drives TWSaveStatus: both editors must be captured in the
                        // same freshly-loaded state (see SET_PROJECT_UNCHANGED_ACTION above). If anything
                        // re-dirties the reference after the load, re-pin before the shot instead of capturing
                        // a state no real editor shows.
                        refProjectChangedAtCapture = await referenceProjectChanged(refPage);
                        if (refProjectChangedAtCapture === true) {
                            console.warn(
                                `[${item.id}] Reference projectChanged=true before capture; re-pinning the ` +
                                'freshly-loaded state so the menu bar is compared like-for-like.'
                            );
                            await pinReferenceProjectUnchanged(refPage);
                            refProjectChangedAtCapture = await referenceProjectChanged(refPage);
                            if (refProjectChangedAtCapture === true) {
                                console.warn(
                                    `[${item.id}] Reference projectChanged is still true; the menu_bar region ` +
                                    'includes a capture-state artifact.'
                                );
                            }
                        }
                        const refShotPath = cli.saveShots ? join(caseDir, 'ref.png') : null;
                        refPng = await captureDevicePng(refPage, refShotPath);
                        shots.ref = refShotPath;

                        const wsRect = scaleRect(REGIONS_CSS.workspace, cli.dpr);
                        const flRect = scaleRect(REGIONS_CSS.flyout, cli.dpr);
                        const fullRect = scaleRect(REGIONS_CSS.full, cli.dpr);

                        diff = {
                            workspace: compareRegion(refPng, rwPng, wsRect),
                            flyout: compareRegion(refPng, rwPng, flRect),
                            full: compareRegion(refPng, rwPng, fullRect),
                        };
                        ratchet = evaluateRatchetCeiling(item.id, diff.workspace.diffAbove16Pct);

                        // All 20 cases: 11 canonical regions + full viewport (region_diff.mjs rects)
                        regionBreakdown = analyzeCanonicalRegions(refPng, rwPng, cli.dpr);

                        if (cli.saveShots) {
                            const heatPng = buildDiffHeatmap(refPng, rwPng);
                            const diffShotPath = join(caseDir, 'diff.png');
                            await mkdir(caseDir, { recursive: true });
                            await writeFile(diffShotPath, PNG.sync.write(heatPng));
                            shots.diff = diffShotPath;

                            const sbsPng = buildSideBySide(refPng, rwPng, heatPng, wsRect);
                            const sbsShotPath = join(caseDir, 'side-by-side.png');
                            await writeFile(sbsShotPath, PNG.sync.write(sbsPng));
                            shots.sideBySide = sbsShotPath;
                        }

                        const effectivePan =
                            appliedRw.buttonSteps != null && refState
                                ? { x: refState.scrollX, y: refState.scrollY }
                                : appliedRw.pan;

                        // Dedicated P0 Sanity Checks:
                        if (item.zoom.scale >= 2.0) {
                            p0Check = analyzeHighZoomTextAtlas(refPng, rwPng, {
                                scale: appliedRw.scale,
                                dpr: cli.dpr,
                                themeId: theme.id,
                                pan: effectivePan,
                            });
                        } else if (item.zoom.scale <= 0.35) {
                            p0Check = analyzeMinZoomStrokeScaling(refPng, rwPng, {
                                scale: appliedRw.scale,
                                dpr: cli.dpr,
                                themeId: theme.id,
                                pan: effectivePan,
                            });
                        }
                    }

                    const entry = {
                        id: item.id,
                        theme: theme.id,
                        locale: locale.id,
                        zoomId: item.zoom.id,
                        zoomLabel: item.zoom.label,
                        targetScale: item.zoom.scale,
                        appliedRwScale: Number(appliedRw.scale.toFixed(4)),
                        appliedRwMethod: appliedRw.method,
                        appliedRefScale: refState ? Number(refState.scale.toFixed(4)) : null,
                        refProjectChanged: refProjectChangedAtCapture,
                        diff,
                        ratchet,
                        regionBreakdown,
                        p0Check,
                        shots: cli.saveShots ? shots : null,
                    };
                    results.push(entry);

                    const wsCapStr = diff
                        ? `${formatWorkspaceDiffWithCap(diff.workspace.diffAbove16Pct, ratchet)}` +
                          `${ratchet ? ` [${ratchet.status}]` : ''}`
                        : 'workspace>16=no-ref';
                    const p0Str = p0Check
                        ? ` | guard:${p0Check.check}=${p0Check.pass ? 'NO_DEFECT' : 'DEFECT'}`
                        : '';
                    const worstRegion = regionBreakdown
                        ? [...regionBreakdown.regions, { id: 'full', ...regionBreakdown.full }]
                            .reduce((a, b) => (b.gt16Pct > a.gt16Pct ? b : a))
                        : null;
                    const regionStr = worstRegion
                        ? ` | worst:${worstRegion.id}=${worstRegion.gt16Pct.toFixed(2)}%`
                        : '';
                    console.log(
                        `[${item.id}] zoom=${appliedRw.scale.toFixed(3)} (${appliedRw.method}) ` +
                        `${wsCapStr}${regionStr}${p0Str}`
                    );
                }

                // P0 Defect 4: Zoom Transition Performance Sweep (run on light_en & dark_ja, or first group when filtered)
                const runPerfHere =
                    group.key === 'light_en' ||
                    group.key === 'dark_ja' ||
                    (cli.filter && perfSweeps.length === 0);
                if (runPerfHere) {
                    const sweep = await measureRustWarpZoomPerfSweep(rwPage, currentRwZoom, activeZoomMethod);
                    const sweepPass = sweep.pass && rwDiag.panics.length === 0 && !rwDiag.crashed;
                    perfSweeps.push({
                        profile: group.key,
                        ...sweep,
                        pass: sweepPass,
                    });
                    console.log(
                        `[perf:${group.key}] ${sweepPass ? 'WITHIN_BUDGET' : 'EXCEEDED_BUDGET'} ` +
                        `frames=${sweep.frames} fps=${sweep.fps} avg=${sweep.avgFrameMs}ms ` +
                        `p95=${sweep.p95FrameMs}ms max=${sweep.maxFrameMs}ms total=${sweep.totalMs}ms`
                    );
                }

                diagnostics[group.key] = {
                    rustwarp: {
                        consoleErrors: rwDiag.consoleErrors,
                        pageErrors: rwDiag.pageErrors,
                        panics: rwDiag.panics,
                        crashed: rwDiag.crashed,
                    },
                    reference: refDiag
                        ? {
                            consoleErrors: refDiag.consoleErrors,
                            pageErrors: refDiag.pageErrors,
                            panics: refDiag.panics,
                            crashed: refDiag.crashed,
                            projectChanged: refProjectState,
                        }
                        : null,
                };
                totalConsoleErrors += rwDiag.consoleErrors.length + (refDiag?.consoleErrors.length ?? 0);
                totalPageErrors += rwDiag.pageErrors.length + (refDiag?.pageErrors.length ?? 0);
                totalPanics += rwDiag.panics.length + (refDiag?.panics.length ?? 0);
            } finally {
                await rwCtx.close().catch(() => {});
                if (refCtx) await refCtx.close().catch(() => {});
            }
        }
    };

    try {
        await withStaticSite(cli.buildDir, async rwBaseUrl => {
            if (hasRef) {
                await withStaticSite(cli.refDir, async refBaseUrl => {
                    await runWithServers(rwBaseUrl, refBaseUrl);
                });
            } else {
                await runWithServers(rwBaseUrl, null);
            }
        });
    } finally {
        await browser.close();
    }

    const compared = results.filter(r => r.diff?.workspace);
    const avgWs = compared.length
        ? Number((compared.reduce((s, r) => s + r.diff.workspace.diffAbove16Pct, 0) / compared.length).toFixed(4))
        : null;
    let worst = null;
    for (const r of compared) {
        if (!worst || r.diff.workspace.diffAbove16Pct > worst.diff.workspace.diffAbove16Pct) {
            worst = r;
        }
    }

    const ratchetChecked = results.filter(r => r.ratchet);
    const ratchetWithinCap = ratchetChecked.filter(r => r.ratchet.withinCeiling);
    const ratchetViolations = ratchetChecked.filter(r => !r.ratchet.withinCeiling);
    const parityMatched = ratchetChecked.filter(r => r.ratchet.withinParityTarget);
    const regionBreakdowns = results
        .filter(r => r.regionBreakdown)
        .map(r => ({ caseId: r.id, ...r.regionBreakdown }));

    const regionSummary = assessRegions(results, { ceilings, structural });
    const { ceilings: suggestedCeilings, tightened: tightenedCeilings } = buildCeilingTable(results, ceilings);
    const ceilingsSource = ceilings.source ?? null;

    const allP0Checks = [
        ...results.filter(r => r.p0Check).map(r => r.p0Check),
        ...perfSweeps,
    ];
    const p0ChecksPassed = allP0Checks.filter(c => c.pass).length;

    const report = {
        schema: 'rustwarp-zoom-pixeldiff/v3',
        generatedAt: new Date().toISOString(),
        viewport: VIEWPORT,
        dpr: cli.dpr,
        zoomMethod: cli.zoomMethod,
        buildDir: cli.buildDir,
        refDir: hasRef ? cli.refDir : null,
        fixture: {
            blockCount: fixture.blockCount,
            sb3Bytes: fixture.buffer.length,
            scripts: [SCRIPT1_ORIGIN, SCRIPT2_ORIGIN],
        },
        regionsCss: REGIONS_CSS,
        canonicalRegionsCss: CANONICAL_REGIONS_CSS,
        regionIds: REGION_IDS,
        regionGoalPct: PARITY_GOAL_REGION_DIFF_PCT,
        parityTargetWorkspaceDiffPct: PARITY_TARGET_WORKSPACE_DIFF_PCT,
        ratchetCeilings: RATCHET_MAX_WORKSPACE_DIFF_PCT,
        ceilingsPath: ceilings.path,
        ceilingsFound: ceilings.found,
        ceilingsSource,
        structural: {
            path: structural.path,
            found: structural.found,
            entries: structural.entries,
        },
        suggestedCeilings,
        tightenedCeilings,
        regionSummary,
        summary: {
            totalCases: results.length,
            comparedCases: compared.length,
            avgWorkspaceDiffAbove16Pct: avgWs,
            maxWorkspaceDiffAbove16Pct: worst ? worst.diff.workspace.diffAbove16Pct : null,
            worstCaseId: worst ? worst.id : null,
            ratchetCheckedCases: ratchetChecked.length,
            ratchetWithinCapCases: ratchetWithinCap.length,
            ratchetViolations: ratchetViolations.length,
            parityTargetPct: PARITY_TARGET_WORKSPACE_DIFF_PCT,
            parityMatchedCases: parityMatched.length,
            p0ChecksPassed,
            p0ChecksTotal: allP0Checks.length,
            totalConsoleErrors,
            totalPageErrors,
            totalPanics,
        },
        regionBreakdowns,
        cases: results,
        perfSweeps,
        diagnostics,
    };

    await mkdir(dirname(cli.outPath), { recursive: true });
    await writeFile(cli.outPath, JSON.stringify(report, null, 2) + '\n', 'utf8');

    // Commit-ready ceiling table for the next ratchet initialisation step.
    const suggestedCeilingsPath = join(dirname(cli.outPath), 'ceilings.suggested.json');
    const { document: suggestedDocument } = buildCeilingsDocument(results, ceilings, {
        report: cli.outPath,
        generatedAt: report.generatedAt,
        runUrl: describeRunUrl(cli.sourceRun),
    });
    await writeFile(suggestedCeilingsPath, JSON.stringify(suggestedDocument, null, 2) + '\n', 'utf8');

    const markdown = renderMarkdownSummary(report, cli.mdPath);
    await mkdir(dirname(cli.mdPath), { recursive: true });
    await writeFile(cli.mdPath, markdown, 'utf8');

    console.log(`\nReport JSON: ${cli.outPath}`);
    console.log(`Summary MD:  ${cli.mdPath}`);
    console.log(`Ceiling suggestions: ${suggestedCeilingsPath}`);
    if (cli.saveShots) console.log(`Screenshots: ${cli.shotsDir}`);

    const totals = regionSummary.totals;
    console.log(
        `[region-goal] ${totals.goalMetPairs} of ${totals.scoredPairs} (case, region) pairs at or below ` +
        `${totals.goalPct}% (excluding ${totals.structuralPairs} structural)`
    );

    if (ratchetViolations.length > 0) {
        console.error(
            `[ratchet] ${ratchetViolations.length} case(s) exceeded workspace diff ceiling: ` +
            ratchetViolations
                .map(r => `${r.id} (${formatWorkspaceDiffWithCap(r.diff.workspace.diffAbove16Pct, r.ratchet)})`)
                .join(', ')
        );
    }
    if (regionSummary.violations.length > 0) {
        console.error(
            `[ratchet] ${regionSummary.violations.length} (case, region) pair(s) exceeded their ceiling: ` +
            regionSummary.violations
                .slice(0, 20)
                .map(p => `${p.caseId}/${p.regionId} (${p.measuredPct.toFixed(2)}% > ${p.ceilingPct.toFixed(2)}%)`)
                .join(', ') +
            (regionSummary.violations.length > 20 ? ` … +${regionSummary.violations.length - 20} more` : '')
        );
    }

    const hardFailure =
        totalPanics > 0 ||
        totalPageErrors > 0 ||
        perfSweeps.some(p => !p.pass) ||
        results.some(r => r.p0Check && !r.p0Check.pass) ||
        ratchetViolations.length > 0 ||
        regionSummary.violations.length > 0;

    if (hardFailure) {
        process.exitCode = 1;
    }
}

function describeRunUrl(explicit = '') {
    if (explicit) return explicit;
    const env = process.env;
    if (env.GITHUB_RUN_ID && env.GITHUB_SERVER_URL && env.GITHUB_REPOSITORY) {
        return `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`;
    }
    return null;
}

// Offline mode: rebuild the region tables and (optionally) the ceilings JSON from a report.json
// produced by an earlier run, without launching a browser.
async function runFromReport(cli) {
    const report = JSON.parse(readFileSync(cli.fromReport, 'utf8'));
    if (!Array.isArray(report.cases)) {
        throw new Error(`${cli.fromReport}: expected a report.json with a "cases" array`);
    }
    const ceilings = loadCeilingsFile(cli.ceilingsPath);
    const structural = loadStructuralFile(cli.structuralPath);

    report.regionIds = REGION_IDS;
    report.regionGoalPct = PARITY_GOAL_REGION_DIFF_PCT;
    report.structural = { path: structural.path, found: structural.found, entries: structural.entries };
    report.ceilingsPath = ceilings.path;
    report.ceilingsFound = ceilings.found;
    report.ceilingsSource = ceilings.source ?? null;
    report.regionSummary = assessRegions(report.cases, { ceilings, structural });

    const markdown = renderMarkdownSummary(report, cli.mdPath);
    await mkdir(dirname(cli.mdPath), { recursive: true });
    await writeFile(cli.mdPath, markdown, 'utf8');
    await mkdir(dirname(cli.outPath), { recursive: true });
    await writeFile(cli.outPath, JSON.stringify(report, null, 2) + '\n', 'utf8');

    const totals = report.regionSummary.totals;
    console.log(`Summary MD: ${cli.mdPath}`);
    console.log(`Report JSON: ${cli.outPath}`);
    console.log(
        `[region-goal] ${totals.goalMetPairs} of ${totals.scoredPairs} (case, region) pairs at or below ` +
        `${totals.goalPct}% (excluding ${totals.structuralPairs} structural)`
    );
    console.log(
        `[ratchet] ${report.regionSummary.violations.length} (case, region) pair(s) above their ceiling; ` +
        `${totals.unceilingedPairs} pair(s) without a ceiling`
    );

    if (cli.initCeilings) {
        const relativeReport = relative(PROJECT_ROOT, cli.fromReport);
        const reportLabel = relativeReport.startsWith('..') ? null : relativeReport;
        const source = {
            generatedAt: new Date().toISOString(),
            runUrl: describeRunUrl(cli.sourceRun),
        };
        if (reportLabel) source.report = reportLabel;
        const { document, tightened } = buildCeilingsDocument(report.cases, ceilings, source);
        const entries = Object.values(document.ceilings).reduce((n, row) => n + Object.keys(row).length, 0);
        const expected = report.cases.length * REGION_IDS.length;
        if (entries !== expected) {
            throw new Error(
                `Refusing to write ${entries} ceiling entries: expected ${expected} ` +
                `(${report.cases.length} cases × ${REGION_IDS.length} regions). ` +
                'Collect the full matrix before initialising ceilings.'
            );
        }
        await writeFile(cli.ceilingsPath, JSON.stringify(document, null, 2) + '\n', 'utf8');
        console.log(`Wrote ${entries} ceiling entries to ${cli.ceilingsPath} (${tightened.length} tightened)`);
    }
}

async function main() {
    const cli = parseCli(process.argv);
    if (cli.help) {
        printUsage();
        return;
    }
    if (cli.selfTest) {
        runSelfTest();
        return;
    }
    if (cli.fromReport) {
        await runFromReport(cli);
        return;
    }
    if (cli.initCeilings) {
        throw new Error('--init-ceilings requires --from-report=<report.json>');
    }
    await runSuite(cli);
}

main().catch(err => {
    console.error('[verify_zoom_pixeldiff] Fatal error:', err?.stack || err);
    process.exitCode = 1;
});
