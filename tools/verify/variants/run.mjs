#!/usr/bin/env node
// Variant-case pixel parity suite: RustWarp web/dist vs the pinned Reference TurboWarp build.
//
// A *case group* lives in `tools/verify/variants/cases/<group>/`. Every case is a pair of
// files:
//
//   <case>.project.json   Scratch 3 project.json (no external assets beyond the bundled
//                         default ones in tools/verify/variants/assets)
//   <case>.meta.json      {
//                           "title": string,
//                           "zoom": number,                     // workspace scale, default 0.675
//                           "target": "Sprite1",                // editing target
//                           "scrollToBlock": blockId | null,    // center this block before capture
//                           "region": [x, y, w, h] | null,      // capture rect, null = workspace
//                           "locale": "en" | "ja" | ...,
//                           "theme": "light" | "dark",
//                           "actions": [{type, x, y, key}],     // optional, applied before capture
//                           "ceiling": number                   // max % of >16/255 pixels
//                         }
//
// The runner loads each project into both editors, applies zoom / scroll / locale / theme /
// actions, captures 1280x720 at devicePixelRatio 1, diffs the region and fails when a case
// exceeds its ceiling. JSON, a Markdown table and diff PNGs land in the artifact directory.
//
// Usage:
//   node tools/verify/variants/run.mjs [options]
//
// Options:
//   --group=<name>        Only run cases from cases/<name>/ (default: every group)
//   --case=<substring>    Only run cases whose id contains <substring>
//   --build=<dir>         RustWarp web/dist dir (env: RUSTWARP_BUILD_DIR, default: web/dist)
//   --ref=<dir>           Reference TurboWarp build dir (env: TURBOWARP_BUILD_DIR,
//                         default: tools/pixeldiff/out/scratch-gui/build)
//   --out=<dir>           Artifact directory (default: tools/verify/out/variants)
//   --no-shots            Skip writing ref.png / rw.png / diff.png
//   --list                List discovered cases and exit
//   --self-test           Validate every case offline, exercise the diff helpers and exit
//   --help, -h            Print this help
//
// The zoom is applied identically in both editors: RustWarp gets one exact ctrl+wheel pinch
// event (eframe `zoom_factor = exp(0.01 * -deltaY)`), Reference TurboWarp gets
// `workspace.setScale()` plus the matching `scrollX`/`scrollY`, so both show the same world
// point under the same screen pixel. The pivot is the top-left of the first top-level block
// of the editing target, which keeps that block anchored across every zoom level.

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { diffBounds } from '../region_diff.mjs';
import { capturePalette, preparePalettePage } from './cases/palette/capture.mjs';

const VARIANTS_DIR = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = resolve(VARIANTS_DIR, '../..');
const CASES_DIR = join(VARIANTS_DIR, 'cases');
const ASSETS_DIR = join(VARIANTS_DIR, 'assets');
const DEFAULT_BUILD_DIR = process.env.RUSTWARP_BUILD_DIR
    ? resolve(process.env.RUSTWARP_BUILD_DIR)
    : join(PROJECT_ROOT, 'web/dist');
const DEFAULT_REF_BUILD_DIR = process.env.TURBOWARP_BUILD_DIR
    ? resolve(process.env.TURBOWARP_BUILD_DIR)
    : join(PROJECT_ROOT, 'tools/pixeldiff/out/scratch-gui/build');
const DEFAULT_OUT_DIR = process.env.VERIFY_OUT_DIR
    ? resolve(process.env.VERIFY_OUT_DIR)
    : join(VARIANTS_DIR, 'out');

const VIEWPORT = { width: 1280, height: 720 };
const DPR = 1;
const DIFF_CHANNEL_THRESHOLD = 16;
const PARITY_GOAL_PCT = 0.5;
// Ceiling = ceil((measured + headroom) * 100) / 100. Ceilings never rise.
const CEILING_HEADROOM_PCT = 0.25;

// scratch-blocks/core/options.js:184-194 & crates/rw-blocks/src/lib.rs:38-45
// (minScale 0.3, maxScale 3, startScale BLOCKS_DEFAULT_SCALE = 0.675).
const START_ZOOM = 0.675;
const MIN_ZOOM = 0.3;
const MAX_ZOOM = 3.0;
// eframe-0.37.0/src/web/events.rs:843: `zoom_factor = exp(0.01 * -deltaY)` on ctrl+wheel.
const EFRAME_PINCH_SENSITIVITY = 0.01;
// crates/rw-blocks/src/render.rs:78-90 debounces text-atlas rasterization at a new zoom.
const RW_ATLAS_SETTLE_MS = 320;

// Workspace content rect at 1280x720 (tools/verify/verify_zoom_pixeldiff.mjs:141-147,
// derived from scratch-blocks layout: svg x=1 + toolbox 310, y=93, 470x593).
const WORKSPACE_CSS = { x: 311, y: 93, w: 470, h: 593 };
// Zoom / fast-pan pivot stays strictly inside the workspace.
const PIVOT_INSET = 4;

// Same default-enabled addons verify_zoom_pixeldiff disables, so addon chrome never adds
// noise (tools/pixeldiff/capture-reference.mjs:12-19).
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

// CSS animation/cursor freeze (tools/pixeldiff/common.mjs:58-66).
const FREEZE_STYLE = `
    *, *::before, *::after {
        animation-play-state: paused !important;
        transition: none !important;
        caret-color: transparent !important;
        cursor: none !important;
        scroll-behavior: auto !important;
    }
`;

const PANIC_RE =
    /panicked at|RuntimeError: unreachable|memory access out of bounds|call stack size exceeded|allocation failed|out of memory|RangeError: Maximum call stack/i;

// Lazy runtime imports so `--self-test` / `--list` / `--help` work without npm ci.
let runtime = null;
async function loadRuntime() {
    if (runtime) return runtime;
    const [helpers, staticSite] = await Promise.all([
        import('../helpers.mjs'),
        import('../../pixeldiff/static-site.mjs'),
    ]);
    runtime = {
        ...helpers,
        withStaticSite: staticSite.withStaticSite,
    };
    return runtime;
}

// ---------------------------------------------------------------------------
// Case discovery + validation
// ---------------------------------------------------------------------------

export function discoverCases({ group = '', filter = '' } = {}) {
    if (!existsSync(CASES_DIR)) {
        throw new Error(`No case directory at ${CASES_DIR}`);
    }
    const groupNames = readdirSync(CASES_DIR, { withFileTypes: true })
        .filter(entry => entry.isDirectory() && !entry.name.startsWith('_') && !entry.name.startsWith('.'))
        .map(entry => entry.name)
        .filter(name => !group || name === group)
        .sort();
    if (groupNames.length === 0) {
        throw new Error(group ? `No case group named "${group}"` : `No case groups under ${CASES_DIR}`);
    }

    const cases = [];
    for (const groupName of groupNames) {
        const dir = join(CASES_DIR, groupName);
        const projectFiles = readdirSync(dir, { withFileTypes: true })
            .filter(entry => entry.isFile() && entry.name.endsWith('.project.json'))
            .map(entry => entry.name)
            .sort();
        if (projectFiles.length === 0) {
            throw new Error(`Case group "${groupName}" has no *.project.json files`);
        }
        for (const file of projectFiles) {
            const name = file.slice(0, -'.project.json'.length);
            const variants = groupName === 'palette'
                ? ['en', 'ja'].flatMap(locale => ['light', 'dark'].map(theme => ({locale, theme})))
                : [null];
            for (const variant of variants) {
                const caseName = variant ? `${name}-${variant.locale}-${variant.theme}` : name;
                const id = `${groupName}/${caseName}`;
                if (filter && !id.includes(filter)) continue;
                cases.push({
                    id,
                    group: groupName,
                    name: caseName,
                    projectPath: join(dir, file),
                    metaPath: join(dir, `${name}.meta.json`),
                    title: null,
                    meta: null,
                    project: null,
                    variant,
                });
            }
        }
    }
    if (cases.length === 0) {
        throw new Error(`No cases matched --group="${group}" --case="${filter}"`);
    }
    return cases;
}

const ACTION_TYPES = new Set(['click', 'rightclick', 'hover', 'key']);

export function validateCases(cases) {
    const errors = [];
    const seen = new Set();

    for (const item of cases) {
        const where = item.id;
        const fail = message => errors.push(`${where}: ${message}`);

        if (!existsSync(item.metaPath)) {
            fail(`missing ${item.name}.meta.json`);
            continue;
        }

        let meta;
        try {
            meta = JSON.parse(readFileSync(item.metaPath, 'utf8'));
            if (item.variant) {
                const key = `${item.variant.locale}-${item.variant.theme}`;
                meta = {...meta, ...item.variant, ceiling: meta.ceilings?.[key] ?? meta.ceiling};
            }
        } catch (err) {
            fail(`meta.json is not valid JSON (${err.message})`);
            continue;
        }
        let project;
        try {
            project = JSON.parse(readFileSync(item.projectPath, 'utf8'));
        } catch (err) {
            fail(`project.json is not valid JSON (${err.message})`);
            continue;
        }
        item.meta = meta;
        item.project = project;
        item.title = typeof meta.title === 'string' ? meta.title : item.name;

        if (typeof meta.title !== 'string' || meta.title.length === 0) {
            fail('meta.title must be a non-empty string');
        }
        const zoom = meta.zoom ?? START_ZOOM;
        if (typeof zoom !== 'number' || !Number.isFinite(zoom) || zoom < MIN_ZOOM || zoom > MAX_ZOOM) {
            fail(`meta.zoom must be a number in [${MIN_ZOOM}, ${MAX_ZOOM}], got ${JSON.stringify(meta.zoom)}`);
        }
        if (typeof meta.target !== 'string' || meta.target.length === 0) {
            fail('meta.target must be a non-empty target name');
        }
        if (meta.locale !== undefined && (typeof meta.locale !== 'string' || meta.locale.length === 0)) {
            fail('meta.locale must be a non-empty string');
        }
        if (meta.theme !== undefined && !['light', 'dark'].includes(meta.theme)) {
            fail(`meta.theme must be "light" or "dark", got ${JSON.stringify(meta.theme)}`);
        }
        if (item.variant && (typeof meta.palette !== 'string' || !meta.palette)) {
            fail('meta.palette must name the flyout category id');
        }
        if (item.variant && (!Number.isFinite(meta.ceiling) || meta.ceiling >= 100)) {
            fail('palette variants require a measured ceiling below 100%');
        }
        if (meta.ceiling !== undefined &&
            (typeof meta.ceiling !== 'number' || !Number.isFinite(meta.ceiling) || meta.ceiling < 0 || meta.ceiling > 100)) {
            fail(`meta.ceiling must be a number in [0, 100], got ${JSON.stringify(meta.ceiling)}`);
        }
        if (meta.region !== null && meta.region !== undefined) {
            if (!Array.isArray(meta.region) || meta.region.length !== 4 || meta.region.some(v => typeof v !== 'number' || !Number.isFinite(v))) {
                fail('meta.region must be null or [x, y, w, h]');
            } else {
                const [x, y, w, h] = meta.region;
                if (w <= 0 || h <= 0 || x < 0 || y < 0 || x + w > VIEWPORT.width || y + h > VIEWPORT.height) {
                    fail(`meta.region [${meta.region.join(',')}] must be a positive rect inside ${VIEWPORT.width}x${VIEWPORT.height}`);
                }
            }
        }
        if (meta.actions !== undefined) {
            if (!Array.isArray(meta.actions)) {
                fail('meta.actions must be an array');
            } else {
                for (const [index, action] of meta.actions.entries()) {
                    if (!action || !ACTION_TYPES.has(action.type)) {
                        fail(`meta.actions[${index}] has unknown type ${JSON.stringify(action?.type)}`);
                        continue;
                    }
                    if (action.type === 'key') {
                        if (typeof action.key !== 'string' || action.key.length === 0) {
                            fail(`meta.actions[${index}] is a key action without a key`);
                        }
                    } else if (typeof action.x !== 'number' || typeof action.y !== 'number') {
                        fail(`meta.actions[${index}] needs numeric x and y`);
                    }
                }
            }
        }
        if (meta.scrollToBlock !== null && meta.scrollToBlock !== undefined && typeof meta.scrollToBlock !== 'string') {
            fail('meta.scrollToBlock must be null or a block id');
        }

        // Project structure: targets, block graph, costume assets.
        if (!Array.isArray(project.targets) || project.targets.length === 0) {
            fail('project.json has no targets');
            continue;
        }
        const targetNames = new Set(project.targets.map(target => target.name));
        if (meta.target && !targetNames.has(meta.target)) {
            fail(`meta.target "${meta.target}" is not a target in project.json (${[...targetNames].join(', ')})`);
        }
        const assets = new Set(
            existsSync(ASSETS_DIR) ? readdirSync(ASSETS_DIR).filter(file => !file.startsWith('.')) : []
        );
        for (const target of project.targets) {
            for (const asset of [...(target.costumes ?? []), ...(target.sounds ?? [])]) {
                if (!asset?.md5ext) {
                    fail(`target "${target.name}" has an asset without md5ext`);
                } else if (!assets.has(asset.md5ext)) {
                    fail(`missing default asset tools/verify/variants/assets/${asset.md5ext}`);
                }
            }
        }

        const allBlocks = new Map();
        for (const target of project.targets) {
            for (const [id, block] of Object.entries(target.blocks ?? {})) {
                if (allBlocks.has(id)) fail(`duplicate block id "${id}"`);
                allBlocks.set(id, block);
            }
        }
        if (allBlocks.size === 0) fail('project.json has no blocks to compare');
        for (const [id, block] of allBlocks) {
            if (typeof block.opcode !== 'string' || block.opcode.length === 0) {
                fail(`block "${id}" has no opcode`);
            }
            if (block.parent !== null && block.parent !== undefined && !allBlocks.has(block.parent)) {
                fail(`block "${id}" has unknown parent "${block.parent}"`);
            }
            if (block.next !== null && block.next !== undefined && !allBlocks.has(block.next)) {
                fail(`block "${id}" has unknown next "${block.next}"`);
            }
            for (const [inputName, input] of Object.entries(block.inputs ?? {})) {
                if (!Array.isArray(input) || input.length < 2) {
                    fail(`block "${id}" input "${inputName}" is not an SB3 input tuple`);
                    continue;
                }
                for (const ref of input.slice(1)) {
                    if (typeof ref === 'string' && !allBlocks.has(ref)) {
                        fail(`block "${id}" input "${inputName}" references unknown block "${ref}"`);
                    }
                }
            }
            if (block.mutation) {
                const mutation = block.mutation;
                if (mutation.tagName !== 'mutation') {
                    fail(`block "${id}" mutation tagName must be "mutation"`);
                }
                for (const key of ['argumentids', 'argumentnames', 'argumentdefaults']) {
                    if (mutation[key] === undefined) continue;
                    try {
                        const parsed = JSON.parse(mutation[key]);
                        if (!Array.isArray(parsed)) fail(`block "${id}" mutation.${key} is not a JSON array`);
                    } catch {
                        fail(`block "${id}" mutation.${key} is not valid JSON`);
                    }
                }
                if (typeof mutation.proccode === 'string' && mutation.proccode.length === 0) {
                    fail(`block "${id}" mutation.proccode is empty`);
                }
                if (typeof mutation.argumentids === 'string' && typeof mutation.argumentnames === 'string') {
                    const ids = JSON.parse(mutation.argumentids);
                    const names = JSON.parse(mutation.argumentnames);
                    if (ids.length !== names.length) {
                        fail(`block "${id}" has ${ids.length} argument ids but ${names.length} argument names`);
                    }
                    const placeholders = (mutation.proccode?.match(/%[sbn]/g) ?? []).length;
                    if (placeholders !== ids.length) {
                        fail(`block "${id}" proccode has ${placeholders} placeholders but ${ids.length} argument ids`);
                    }
                }
            }
        }
        if (meta.scrollToBlock && !allBlocks.has(meta.scrollToBlock)) {
            fail(`meta.scrollToBlock "${meta.scrollToBlock}" is not a block in project.json`);
        }
        if (seen.has(item.id)) fail('duplicate case id');
        seen.add(item.id);
    }

    if (errors.length > 0) {
        throw new Error(`Invalid variant cases:\n  ${errors.join('\n  ')}`);
    }
    return cases;
}

// ---------------------------------------------------------------------------
// SB3 packaging (project.json + the bundled default assets)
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

function buildCaseSb3(project) {
    const assetBytes = new Map();
    for (const file of readdirSync(ASSETS_DIR)) {
        if (file.startsWith('.')) continue;
        assetBytes.set(file, readFileSync(join(ASSETS_DIR, file)));
    }
    const entries = [{ name: 'project.json', data: Buffer.from(JSON.stringify(project), 'utf8') }];
    const used = new Set();
    for (const target of project.targets) {
        for (const asset of [...(target.costumes ?? []), ...(target.sounds ?? [])]) {
            const md5ext = asset?.md5ext;
            if (!md5ext) continue;
            const bytes = assetBytes.get(md5ext);
            if (!bytes) throw new Error(`Missing default asset bytes for ${md5ext}`);
            if (!used.has(md5ext)) {
                used.add(md5ext);
                entries.push({ name: md5ext, data: bytes });
            }
        }
    }
    return buildZipStore(entries);
}

// ---------------------------------------------------------------------------
// PNG helpers (region_diff.mjs supplies the >16/255 metric)
// ---------------------------------------------------------------------------

function clampBounds([x0, y0, x1, y1], width, height) {
    const sx0 = Math.max(0, Math.min(width, Math.round(x0)));
    const sy0 = Math.max(0, Math.min(height, Math.round(y0)));
    const sx1 = Math.max(sx0, Math.min(width, Math.round(x1)));
    const sy1 = Math.max(sy0, Math.min(height, Math.round(y1)));
    return [sx0, sy0, sx1, sy1];
}

function buildDiffPng(refPng, rwPng, threshold = DIFF_CHANNEL_THRESHOLD) {
    const { PNG } = runtime;
    const width = Math.min(refPng.width, rwPng.width);
    const height = Math.min(refPng.height, rwPng.height);
    const out = new PNG({ width, height });
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const iRef = (y * refPng.width + x) * 4;
            const iRw = (y * rwPng.width + x) * 4;
            const iOut = (y * width + x) * 4;
            const maxCh = Math.max(
                Math.abs(refPng.data[iRef] - rwPng.data[iRw]),
                Math.abs(refPng.data[iRef + 1] - rwPng.data[iRw + 1]),
                Math.abs(refPng.data[iRef + 2] - rwPng.data[iRw + 2]),
                Math.abs(refPng.data[iRef + 3] - rwPng.data[iRw + 3])
            );
            out.data[iOut + 3] = 255;
            if (maxCh > threshold) {
                // >16/255: high-contrast red (tools/pixeldiff/diff.mjs)
                out.data[iOut] = 255;
                out.data[iOut + 1] = 20;
                out.data[iOut + 2] = 50;
            } else if (maxCh > 0) {
                // 1..16: soft amber anti-aliasing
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

function suggestedCeiling(pct) {
    return Math.ceil((pct + CEILING_HEADROOM_PCT) * 100) / 100;
}

// ---------------------------------------------------------------------------
// Browser context / project loading
// ---------------------------------------------------------------------------

function themeStorage(theme) {
    return {
        gui: theme,
        blocks: theme === 'dark' ? 'dark' : 'three',
        accent: 'red',
    };
}

async function createVariantContext(browser, { locale, theme, isRef, palette }) {
    const context = await browser.newContext({
        viewport: VIEWPORT,
        deviceScaleFactor: DPR,
        locale,
        timezoneId: 'UTC',
        colorScheme: theme === 'dark' ? 'dark' : 'light',
        reducedMotion: 'reduce',
        serviceWorkers: 'block',
    });
    await context.addInitScript(({ css, localeCode, themeObj, addonsObj, refMode, paletteProbe }) => {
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
            const observer = new MutationObserver(() => {
                if (document.documentElement) {
                    observer.disconnect();
                    installStyle();
                }
            });
            observer.observe(document, { childList: true });
        }
        if (refMode) window.__rwRefMode = true;
        if (paletteProbe) window.__rwPaletteProbe = {};
    }, {
        css: FREEZE_STYLE,
        localeCode: locale,
        themeObj: themeStorage(theme),
        addonsObj: DISABLED_ADDONS,
        refMode: isRef,
        paletteProbe: palette && !isRef,
    });
    return context;
}


async function waitForReferenceReady(page, timeout = 30000) {
    const { waitForFrames } = runtime;
    await page.locator('[class*="stage_stage_"] canvas').waitFor({ timeout });
    await page.locator('[class*="loader_background_"]').first().waitFor({ state: 'hidden', timeout }).catch(() => {});
    await page.locator('.scratchCategoryMenuItem').first().waitFor({ timeout });
    await page.waitForFunction(() => {
        const el = document.querySelector('[class*="gui_page-wrapper_"]');
        if (!el) return false;
        const key = Object.keys(el).find(k => k.startsWith('__reactInternalInstance$'));
        if (!key) return false;
        let vm = null;
        for (let fiber = el[key]; fiber; fiber = fiber.return) {
            const candidate = fiber.memoizedProps?.store?.getState?.().scratchGui?.vm;
            if (candidate) {
                vm = candidate;
                break;
            }
        }
        return Boolean(vm && vm.runtime?.targets?.length >= 2 && window.ScratchBlocks?.getMainWorkspace?.());
    }, null, { timeout });
    await waitForFrames(page, 6);
    await page.waitForTimeout(200);
}

async function loadProjectIntoReference(page, sb3Bytes, targetName, markerBlockId) {
    const { waitForFrames } = runtime;
    await page.evaluate(async ({ bytes, targetName }) => {
        const vm = (() => {
            const el = document.querySelector('[class*="gui_page-wrapper_"]');
            if (!el) throw new Error('Reference TurboWarp page wrapper not found');
            const key = Object.keys(el).find(k => k.startsWith('__reactInternalInstance$'));
            if (!key) throw new Error('Reference TurboWarp React root not found');
            for (let fiber = el[key]; fiber; fiber = fiber.return) {
                const candidate = fiber.memoizedProps?.store?.getState?.().scratchGui?.vm;
                if (candidate) return candidate;
            }
            throw new Error('Could not locate the TurboWarp VM');
        })();
        await vm.loadProject(Uint8Array.from(bytes));
        const target = vm.runtime.targets.find(t => t.getName() === targetName) ??
            vm.runtime.targets.find(t => !t.isStage);
        if (!target) throw new Error(`Reference project has no target named ${targetName}`);
        vm.setEditingTarget(target.id);
        vm.emitWorkspaceUpdate();
        vm.runtime.renderer?.draw?.();
        await document.fonts.ready;
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    }, { bytes: sb3Bytes, targetName });

    await page.waitForFunction(id => {
        const workspace = window.ScratchBlocks?.getMainWorkspace?.();
        return Boolean(workspace?.getBlockById?.(id));
    }, markerBlockId, { timeout: 20000 });
    await page.evaluate(() => window.ScratchBlocks?.hideChaff?.(true));
    await waitForFrames(page, 4);
    await page.waitForTimeout(300);
}

async function loadProjectIntoRustWarp(page, sb3Bytes, targetName) {
    const { waitForFrames } = runtime;
    await page.evaluate(async ({ bytes, targetName }) => {
        if (!window.rustwarpHost || !window.vm) {
            throw new Error('RustWarp host/VM not initialized');
        }
        await window.rustwarpHost.send(JSON.stringify({ type: 'loadProject', bytes }));
        const target = window.vm.runtime.targets.find(t => t.getName() === targetName) ??
            window.vm.runtime.targets.find(t => !t.isStage);
        if (!target) throw new Error(`RustWarp project has no target named ${targetName}`);
        window.vm.setEditingTarget(target.id);
        window.vm.emitWorkspaceUpdate();
        await document.fonts.ready;
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    }, { bytes: sb3Bytes, targetName });
    await waitForFrames(page, 8);
    await page.waitForTimeout(350);
}

// Reference workspace geometry, in workspace units. Both editors receive the same block
// XML from scratch-vm, so these coordinates are authoritative for the pair.
async function referenceBlockBox(page, blockId) {
    return page.evaluate(id => {
        const workspace = window.ScratchBlocks?.getMainWorkspace?.();
        if (!workspace) throw new Error('ScratchBlocks main workspace not available');
        const block = workspace.getBlockById(id);
        if (!block) throw new Error(`Block ${id} is not in the reference workspace`);
        const xy = block.getRelativeToSurfaceXY();
        const size = block.getHeightWidth();
        return { x: xy.x, y: xy.y, w: size.width, h: size.height };
    }, blockId);
}

async function referenceFirstTopLevelBlock(page) {
    return page.evaluate(() => {
        const workspace = window.ScratchBlocks?.getMainWorkspace?.();
        if (!workspace) throw new Error('ScratchBlocks main workspace not available');
        const blocks = workspace.getTopBlocks(true)
            .filter(block => !block.isInsertionMarker?.())
            .map(block => {
                const xy = block.getRelativeToSurfaceXY();
                const size = block.getHeightWidth();
                return { id: block.id, x: xy.x, y: xy.y, w: size.width, h: size.height };
            });
        if (blocks.length === 0) throw new Error('Reference workspace has no top-level blocks');
        blocks.sort((a, b) => (a.y - b.y) || (a.x - b.x));
        return blocks[0];
    });
}

// ---------------------------------------------------------------------------
// View alignment
// ---------------------------------------------------------------------------

function clamp(value, min, max) {
    return Math.max(min, Math.min(max, value));
}

/**
 * Screen-space pivot used for the zoom: the first top-level block's top-left corner at the
 * default scale, clamped inside the workspace so ctrl+wheel is received.
 */
function zoomPivot(block) {
    const left = WORKSPACE_CSS.x + PIVOT_INSET;
    const top = WORKSPACE_CSS.y + PIVOT_INSET;
    const right = WORKSPACE_CSS.x + WORKSPACE_CSS.w - PIVOT_INSET;
    const bottom = WORKSPACE_CSS.y + WORKSPACE_CSS.h - PIVOT_INSET;
    // Integer pivot: RustWarp rounds the pan (`js_round`) and Blockly rounds the translated
    // origin, so a half-pixel pivot would land the two editors one pixel apart.
    return {
        x: Math.round(clamp(WORKSPACE_CSS.x + block.x * START_ZOOM, left, right)),
        y: Math.round(clamp(WORKSPACE_CSS.y + block.y * START_ZOOM, top, bottom)),
    };
}

/**
 * Pan after zooming around `pivot` from (START_ZOOM, pan 0): the world point under the
 * pivot stays fixed, so pan = (pivot - workspace.min) * (1 - zoom / START_ZOOM).
 * Mirrors crates/rw-blocks/src/lib.rs:1357-1364 (`zoom_to`) and Blockly's zoom().
 */
function zoomPan(pivot, zoom) {
    const factor = 1 - zoom / START_ZOOM;
    return {
        x: (pivot.x - WORKSPACE_CSS.x) * factor,
        y: (pivot.y - WORKSPACE_CSS.y) * factor,
    };
}

// screen = workspace.min + pan + world * zoom, so pan = view/2 - center * zoom centres the
// block inside the workspace rect.
function desiredCenterPan(blockBox, zoom) {
    return {
        x: WORKSPACE_CSS.w / 2 - (blockBox.x + blockBox.w / 2) * zoom,
        y: WORKSPACE_CSS.h / 2 - (blockBox.y + blockBox.h / 2) * zoom,
    };
}

async function applyReferenceView(page, { zoom, pan }) {
    const { waitForFrames } = runtime;
    const state = await page.evaluate(({ scale, panX, panY }) => {
        const workspace = window.ScratchBlocks?.getMainWorkspace?.();
        if (!workspace) throw new Error('ScratchBlocks main workspace not available');
        workspace.setScale(scale);
        const metrics = workspace.getMetrics();
        workspace.scrollX = panX;
        workspace.scrollY = panY;
        const tx = workspace.scrollX + metrics.absoluteLeft;
        const ty = workspace.scrollY + metrics.absoluteTop;
        workspace.translate(tx, ty);
        workspace.grid_?.moveTo?.(tx, ty);
        window.ScratchBlocks?.hideChaff?.(true);
        return {
            scale: workspace.scale,
            scrollX: workspace.scrollX,
            scrollY: workspace.scrollY,
            absoluteLeft: metrics.absoluteLeft,
            absoluteTop: metrics.absoluteTop,
        };
    }, { scale: zoom, panX: pan.x, panY: pan.y });
    await page.mouse.move(VIEWPORT.width - 1, VIEWPORT.height - 1);
    await waitForFrames(page, 4);
    await page.waitForTimeout(150);
    return state;
}

async function applyRustWarpZoom(page, zoom, pivot) {
    const { waitForFrames } = runtime;
    if (Math.abs(zoom - START_ZOOM) < 1e-6) return;
    await page.mouse.move(pivot.x, pivot.y);
    await waitForFrames(page, 2);
    const deltaY = -Math.log(zoom / START_ZOOM) / EFRAME_PINCH_SENSITIVITY;
    await page.evaluate(({ x, y, dy }) => {
        const canvas = document.getElementById('rustwarp-canvas');
        if (!canvas) throw new Error('Missing #rustwarp-canvas');
        canvas.dispatchEvent(new WheelEvent('wheel', {
            bubbles: true,
            cancelable: true,
            clientX: x,
            clientY: y,
            deltaX: 0,
            deltaY: dy,
            deltaMode: WheelEvent.DOM_DELTA_PIXEL,
            ctrlKey: true,
        }));
    }, { x: pivot.x, y: pivot.y, dy: deltaY });
    // eframe queues Event::Zoom for the next rAF; keep the pointer on the pivot until it
    // has been processed (parking earlier drops the event).
    await waitForFrames(page, 3);
}

/**
 * RustWarp has no pan API, but a middle-button drag translates the workspace 1:1 with the
 * pointer (`crates/rw-blocks/src/input.rs:211-227`), exactly like Blockly's workspace drag.
 * Split a large delta into drags that stay inside the workspace.
 */
async function panRustWarp(page, delta) {
    const { waitForFrames } = runtime;
    const start = {
        x: WORKSPACE_CSS.x + WORKSPACE_CSS.w / 2,
        y: WORKSPACE_CSS.y + WORKSPACE_CSS.h / 2,
    };
    const maxX = WORKSPACE_CSS.w / 2 - 24;
    const maxY = WORKSPACE_CSS.h / 2 - 24;
    const chunks = Math.max(
        1,
        Math.ceil(Math.abs(delta.x) / maxX),
        Math.ceil(Math.abs(delta.y) / maxY)
    );
    for (let i = 0; i < chunks; i++) {
        const dx = delta.x / chunks;
        const dy = delta.y / chunks;
        await page.mouse.move(start.x, start.y);
        await waitForFrames(page, 1);
        await page.mouse.down({ button: 'middle' });
        await page.mouse.move(start.x + dx, start.y + dy, { steps: 8 });
        await page.mouse.up({ button: 'middle' });
        await waitForFrames(page, 2);
    }
}

async function applyRustWarpView(page, { zoom, pivot, panTarget }) {
    const { waitForFrames } = runtime;
    await applyRustWarpZoom(page, zoom, pivot);
    const afterZoom = zoomPan(pivot, zoom);
    const delta = {
        x: panTarget.x - afterZoom.x,
        y: panTarget.y - afterZoom.y,
    };
    if (Math.abs(delta.x) > 0.5 || Math.abs(delta.y) > 0.5) {
        await panRustWarp(page, delta);
    }
    await page.mouse.move(VIEWPORT.width - 1, VIEWPORT.height - 1);
    await page.waitForTimeout(RW_ATLAS_SETTLE_MS);
    await waitForFrames(page, 6);
}

async function applyActions(page, actions = []) {
    const { waitForFrames } = runtime;
    for (const action of actions) {
        if (action.type === 'click') await page.mouse.click(action.x, action.y);
        else if (action.type === 'rightclick') await page.mouse.click(action.x, action.y, { button: 'right' });
        else if (action.type === 'hover') await page.mouse.move(action.x, action.y);
        else if (action.type === 'key') await page.keyboard.press(action.key);
        await waitForFrames(page, 1);
    }
    if (actions.length > 0) {
        await waitForFrames(page, 4);
        await page.waitForTimeout(200);
    }
}

// ---------------------------------------------------------------------------
// Markdown
// ---------------------------------------------------------------------------

function formatPct(value) {
    return `${value.toFixed(3)}%`;
}

export function renderMarkdown(report) {
    const lines = [
        `## Variant pixel parity (${report.groups.join(', ') || 'no cases'})`,
        '',
        `${report.summary.total} cases · ${report.summary.passed} within ceiling · ` +
            `${report.summary.failed} over ceiling · viewport ${VIEWPORT.width}×${VIEWPORT.height} @ DPR ${DPR}`,
        '',
        '| Case | Zoom | Locale | Theme | `>16/255` px | `>16/255` % | Ceiling % | Status |',
        '| --- | ---: | --- | --- | ---: | ---: | ---: | --- |',
    ];
    for (const item of report.cases) {
        const status = item.comparedPx === 0 ? '**capture failed**'
            : item.status === 'pass' ? 'within ceiling' : '**failed**';
        lines.push(
            `| \`${item.id}\` | ${item.zoom.toFixed(3)} | \`${item.locale}\` | ${item.theme} | ` +
            `${item.diffPx} | ${formatPct(item.diffPct)} | ${item.ceiling.toFixed(2)} | ${status} |`
        );
    }
    lines.push('');

    const overGoal = report.cases.filter(item => item.diffPct > PARITY_GOAL_PCT);
    if (overGoal.length > 0) {
        lines.push(`### Cases over the ${PARITY_GOAL_PCT}% parity goal (follow-up targets)`, '');
        lines.push('| Case | `>16/255` % | Suggested ceiling |', '| --- | ---: | ---: |');
        for (const item of overGoal) {
            lines.push(`| \`${item.id}\` | ${formatPct(item.diffPct)} | ${suggestedCeiling(item.diffPct).toFixed(2)} |`);
        }
        lines.push('');
    } else {
        lines.push(`Every case is within the ${PARITY_GOAL_PCT}% parity goal.`, '');
    }

    lines.push('### Suggested ceilings', '');
    lines.push('```json');
    lines.push(JSON.stringify(report.suggestedCeilings, null, 2));
    lines.push('```');
    return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Suite
// ---------------------------------------------------------------------------


async function runSuite(cli) {
    const cases = validateCases(discoverCases({ group: cli.group, filter: cli.caseFilter }));
    const helpers = await loadRuntime();

    if (!existsSync(join(cli.buildDir, 'index.html'))) {
        throw new Error(
            `RustWarp build not found at ${cli.buildDir} (missing index.html). ` +
            'Build web/dist or pass --build=<dir>.'
        );
    }
    if (!existsSync(join(cli.refDir, 'editor.html'))) {
        throw new Error(
            `Reference TurboWarp build not found at ${cli.refDir} (missing editor.html). ` +
            'This suite compares against the pinned reference build; pass --ref=<dir>.'
        );
    }

    const browser = await helpers.chromium.launch(helpers.getChromiumLaunchOptions());

    const groups = new Map();
    for (const item of cases) {
        const locale = item.meta.locale ?? 'en';
        const theme = item.meta.theme ?? 'light';
        const palette = Boolean(item.meta.palette);
        const key = `${locale}|${theme}|${palette}`;
        if (!groups.has(key)) groups.set(key, { locale, theme, palette, items: [] });
        groups.get(key).items.push(item);
    }

    const results = [];
    try {
        await helpers.withStaticSite(cli.buildDir, async rwBaseUrl => {
            await helpers.withStaticSite(cli.refDir, async refBaseUrl => {
                for (const group of groups.values()) {
                    const rwContext = await createVariantContext(browser, {
                        locale: group.locale,
                        theme: group.theme,
                        isRef: false,
                        palette: group.palette,
                    });
                    const refContext = await createVariantContext(browser, {
                        locale: group.locale,
                        theme: group.theme,
                        isRef: true,
                    });
                    try {
                        const rwPage = await rwContext.newPage();
                        const refPage = await refContext.newPage();
                        const rwDiag = helpers.attachPageDiagnostics(rwPage);
                        const refDiag = helpers.attachPageDiagnostics(refPage);

                        // `web/index.html` (`/`) is the player-only homepage since PR #102
                        // (`web/routing.js`; `web/webpack.config.cjs` emits `editor.html`
                        // from the same shell). The static server here only answers the
                        // real file, so the RustWarp editor is `editor.html`. Without this
                        // every case compared the homepage against the TurboWarp editor and
                        // jumped to 63-83% `>16`.
                        const rwUrl = new URL('editor.html', rwBaseUrl);
                        rwUrl.searchParams.set('locale', group.locale);
                        await rwPage.goto(rwUrl.href, { waitUntil: 'domcontentloaded', timeout: 30000 });
                        await helpers.waitForEditorReady(rwPage, 30000);

                        const refUrl = new URL('editor.html', refBaseUrl);
                        refUrl.searchParams.set('lang', group.locale);
                        await refPage.goto(refUrl.href, { waitUntil: 'domcontentloaded', timeout: 30000 });
                        await waitForReferenceReady(refPage, 30000);
                        if (group.palette) {
                            await Promise.all([
                                preparePalettePage(refPage, true),
                                preparePalettePage(rwPage, false),
                            ]);
                        }

                        for (const item of group.items) {
                            const meta = item.meta;
                            const zoom = meta.zoom ?? START_ZOOM;
                            const locale = meta.locale ?? 'en';
                            const theme = meta.theme ?? 'light';
                            const caseDiagStart = {
                                rw: rwDiag.pageErrors.length,
                                ref: refDiag.pageErrors.length,
                                refConsole: refDiag.consoleErrors.length,
                                rwConsole: rwDiag.consoleErrors.length,
                            };
                            const shots = { ref: null, rw: null, diff: null };
                            const caseErrors = [];

                            try {
                                const sb3 = buildCaseSb3(item.project);
                                const marker = meta.scrollToBlock ?? firstTopLevelBlockId(item.project);
                                await loadProjectIntoReference(refPage, [...sb3], meta.target, marker);
                                await loadProjectIntoRustWarp(rwPage, [...sb3], meta.target);

                                if (!meta.palette) {
                                    const firstBlock = await referenceFirstTopLevelBlock(refPage);
                                    const pivot = zoomPivot(firstBlock);
                                    let panTarget = zoomPan(pivot, zoom);

                                    if (meta.scrollToBlock) {
                                        const box = await referenceBlockBox(refPage, meta.scrollToBlock);
                                        panTarget = desiredCenterPan(box, zoom);
                                    }

                                    await applyReferenceView(refPage, { zoom, pan: panTarget });
                                    await applyRustWarpView(rwPage, { zoom, pivot, panTarget });
                                    await applyActions(refPage, meta.actions ?? []);
                                    await applyActions(rwPage, meta.actions ?? []);
                                }

                                const shotDir = join(cli.out, 'shots', item.group, item.name);
                                const refPath = cli.shots ? join(shotDir, 'ref.png') : null;
                                const rwPath = cli.shots ? join(shotDir, 'rw.png') : null;

                                let paletteBlocks = null;
                                let refPng, rwPng, region;
                                if (meta.palette) {
                                    const capture = await capturePalette(refPage, rwPage, meta.palette, helpers);
                                    ({refPng, rwPng, paletteBlocks} = capture);
                                    caseErrors.push(...capture.errors);
                                    region = [0, 0, refPng.width, refPng.height];
                                    if (cli.shots) {
                                        await mkdir(shotDir, { recursive: true });
                                        await writeFile(refPath, helpers.PNG.sync.write(refPng));
                                        await writeFile(rwPath, helpers.PNG.sync.write(rwPng));
                                    }
                                } else {
                                    region = meta.region ?? [WORKSPACE_CSS.x, WORKSPACE_CSS.y, WORKSPACE_CSS.w, WORKSPACE_CSS.h];
                                    refPng = await helpers.capturePng(refPage, refPath);
                                    rwPng = await helpers.capturePng(rwPage, rwPath);
                                }

                                if (refPng.width !== rwPng.width || refPng.height !== rwPng.height) {
                                    throw new Error(
                                        `capture size mismatch: reference ${refPng.width}x${refPng.height} vs ` +
                                        `RustWarp ${rwPng.width}x${rwPng.height}`
                                    );
                                }

                                const [rx, ry, rw, rh] = region;
                                const bounds = clampBounds([rx, ry, rx + rw, ry + rh], refPng.width, refPng.height);
                                const stats = diffBounds(refPng, rwPng, bounds);
                                const ceiling = meta.ceiling ?? PARITY_GOAL_PCT;

                                if (cli.shots) {
                                    const diffPng = buildDiffPng(refPng, rwPng);
                                    const diffPath = join(shotDir, 'diff.png');
                                    await mkdir(shotDir, { recursive: true });
                                    await writeFile(diffPath, helpers.PNG.sync.write(diffPng));
                                    shots.ref = refPath;
                                    shots.rw = rwPath;
                                    shots.diff = diffPath;
                                }

                                // Page errors are reported for triage; only wasm panics fail a case
                                // (reference builds log benign GPU/resize noise under SwiftShader).
                                const pageErrors = [
                                    ...rwDiag.pageErrors.slice(caseDiagStart.rw).map(text => `rustwarp: ${text}`),
                                    ...refDiag.pageErrors.slice(caseDiagStart.ref).map(text => `reference: ${text}`),
                                ];
                                const panics = pageErrors.filter(text => PANIC_RE.test(text));
                                if (panics.length > 0) {
                                    caseErrors.push(`panic detected: ${panics[0].split('\n')[0]}`);
                                }
                                // scratch-gui catches "Workspace Update Error" and leaves the
                                // workspace half-loaded, which would silently compare against a
                                // missing block. That is a broken case project, not a parity result.
                                const consoleErrors = [
                                    ...rwDiag.consoleErrors.slice(caseDiagStart.rwConsole ?? rwDiag.consoleErrors.length)
                                        .map(text => `rustwarp: ${text}`),
                                    ...refDiag.consoleErrors.slice(caseDiagStart.refConsole)
                                        .map(text => `reference: ${text}`),
                                ];
                                const workspaceErrors = consoleErrors.filter(text => /Workspace Update Error/i.test(text));
                                if (workspaceErrors.length > 0) {
                                    caseErrors.push(`reference workspace update failed (invalid case project): ${workspaceErrors[0]}`);
                                }

                                const entry = {
                                    id: item.id,
                                    group: item.group,
                                    name: item.name,
                                    title: item.title,
                                    zoom,
                                    locale,
                                    theme,
                                    target: meta.target,
                                    scrollToBlock: meta.scrollToBlock ?? null,
                                    region: [rx, ry, rw, rh],
                                    deviceBounds: bounds,
                                    comparedPx: stats.totalPx,
                                    diffPx: stats.gt16Px,
                                    exactPx: stats.exactPx,
                                    diffPct: stats.gt16Pct,
                                    mae: stats.mae,
                                    rmse: stats.rmse,
                                    ceiling,
                                    status: stats.gt16Pct <= ceiling && caseErrors.length === 0 ? 'pass' : 'fail',
                                    suggestedCeiling: suggestedCeiling(stats.gt16Pct),
                                    errors: caseErrors,
                                    pageErrors,
                                    consoleErrors,
                                    shots: cli.shots ? shots : null,
                                    ...(paletteBlocks && {paletteBlocks}),
                                };
                                results.push(entry);
                                console.log(
                                    `[${item.id}] zoom=${zoom} ${locale}/${theme} ` +
                                    `>16=${formatPct(stats.gt16Pct)} (${stats.gt16Px}px of ${stats.totalPx}) ` +
                                    `ceiling=${ceiling}% ${entry.status === 'pass' ? 'PASS' : 'FAIL'}`
                                );
                            } catch (err) {
                                const entry = {
                                    id: item.id,
                                    group: item.group,
                                    name: item.name,
                                    title: item.title,
                                    zoom,
                                    locale,
                                    theme,
                                    target: meta.target,
                                    scrollToBlock: meta.scrollToBlock ?? null,
                                    region: meta.region ?? [WORKSPACE_CSS.x, WORKSPACE_CSS.y, WORKSPACE_CSS.w, WORKSPACE_CSS.h],
                                    comparedPx: 0,
                                    diffPx: 0,
                                    diffPct: 0,
                                    ceiling: meta.ceiling ?? PARITY_GOAL_PCT,
                                    status: 'fail',
                                    suggestedCeiling: null,
                                    errors: [`case error: ${String(err?.message || err)}`],
                                    shots: null,
                                };
                                results.push(entry);
                                console.log(`[${item.id}] ERROR ${entry.errors[0]}`);
                            }
                        }
                    } finally {
                        await rwContext.close().catch(() => {});
                        await refContext.close().catch(() => {});
                    }
                }
            });
        });
    } finally {
        await browser.close();
    }

    results.sort((a, b) => a.id.localeCompare(b.id));
    const groupsRun = [...new Set(results.map(item => item.group))];
    const passed = results.filter(item => item.status === 'pass').length;
    const failed = results.length - passed;
    const suggestedCeilings = Object.fromEntries(
        results.map(item => [item.id, item.suggestedCeiling])
    );

    const report = {
        generatedAt: new Date().toISOString(),
        commit: process.env.GITHUB_SHA ?? null,
        viewport: VIEWPORT,
        dpr: DPR,
        groups: groupsRun,
        summary: {
            total: results.length,
            passed,
            failed,
            worst: results.reduce((worst, item) => (!worst || item.diffPct > worst.diffPct ? item : worst), null),
        },
        suggestedCeilings,
        cases: results,
    };

    await mkdir(cli.out, { recursive: true });
    await writeFile(join(cli.out, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
    const markdown = renderMarkdown(report);
    await writeFile(join(cli.out, 'summary.md'), `${markdown}\n`);
    process.stdout.write(`\n${markdown}\n`);

    console.log('Suggested ceilings (tools/verify/variants/cases/<group>/build-cases.mjs):');
    console.log(JSON.stringify(suggestedCeilings));

    if (failed > 0) {
        process.exitCode = 1;
    }
    return report;
}

function firstTopLevelBlockId(project) {
    const blocks = [];
    for (const target of project.targets) {
        for (const [id, block] of Object.entries(target.blocks ?? {})) {
            if (block.topLevel) blocks.push({ id, x: block.x ?? 0, y: block.y ?? 0 });
        }
    }
    blocks.sort((a, b) => (a.y - b.y) || (a.x - b.x));
    if (blocks.length > 0) return blocks[0].id;
    const fallback = Object.keys(project.targets[0].blocks ?? {})[0];
    if (!fallback) throw new Error('project.json has no blocks');
    return fallback;
}

// ---------------------------------------------------------------------------
// Self test (offline: no Playwright, no browser)
// ---------------------------------------------------------------------------

function runSelfTest() {
    const cases = validateCases(discoverCases({}));
    // Every case must be a valid SB3 archive with its default assets.
    for (const item of cases) {
        const sb3 = buildCaseSb3(item.project);
        if (sb3.readUInt32LE(0) !== 0x04034b50) throw new Error(`${item.id}: sb3 is not a zip`);
        if (sb3.length < 100) throw new Error(`${item.id}: sb3 is suspiciously small`);
    }

    // Diff metric check: 200 intentionally different pixels inside a 100x100 region.
    const width = 100;
    const height = 100;
    const ref = { width, height, data: Buffer.alloc(width * height * 4, 255) };
    const rw = { width, height, data: Buffer.alloc(width * height * 4, 255) };
    for (let y = 10; y < 30; y++) {
        for (let x = 10; x < 20; x++) {
            const i = (y * width + x) * 4;
            rw.data[i] = 0;
            rw.data[i + 1] = 0;
            rw.data[i + 2] = 0;
        }
    }
    const stats = diffBounds(ref, rw, [0, 0, width, height]);
    if (stats.gt16Px !== 200 || stats.gt16Pct !== 2) {
        throw new Error(`diff metric mismatch: ${JSON.stringify(stats)}`);
    }
    if (suggestedCeiling(2) !== 2.25) {
        throw new Error(`suggestedCeiling(2) = ${suggestedCeiling(2)}, expected 2.25`);
    }

    const markdown = renderMarkdown({
        groups: [...new Set(cases.map(item => item.group))],
        summary: { total: cases.length, passed: cases.length, failed: 0, worst: null },
        suggestedCeilings: Object.fromEntries(cases.map(item => [item.id, item.meta.ceiling])),
        cases: cases.map(item => ({
            id: item.id,
            zoom: item.meta.zoom ?? START_ZOOM,
            locale: item.meta.locale ?? 'en',
            theme: item.meta.theme ?? 'light',
            diffPx: 0,
            diffPct: 0,
            ceiling: item.meta.ceiling,
            status: 'pass',
        })),
    });
    if (!markdown.includes('| Case |') || !markdown.includes(cases[0].id)) {
        throw new Error('markdown rendering check failed');
    }

    console.log(`variants self-test passed: ${cases.length} cases in ${new Set(cases.map(i => i.group)).size} group(s)`);
    for (const item of cases) console.log(`  ${item.id}`);
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function printUsage() {
    console.log(`Usage:
  node tools/verify/variants/run.mjs [options]

Options:
  --group=<name>       Only run cases from cases/<name>/
  --case=<substring>   Only run cases whose id contains <substring>
  --build=<dir>        RustWarp web/dist dir (default: web/dist)
  --ref=<dir>          Reference TurboWarp build dir
                       (default: tools/pixeldiff/out/scratch-gui/build)
  --out=<dir>          Artifact directory (default: tools/verify/out/variants)
  --no-shots           Skip ref.png / rw.png / diff.png
  --list               List discovered cases and exit
  --self-test          Validate cases offline and exit
  --help, -h           Print this help`);
}

async function main() {
    const { values } = parseArgs({
        args: process.argv.slice(2),
        allowPositionals: false,
        options: {
            group: { type: 'string', default: '' },
            case: { type: 'string', default: '' },
            build: { type: 'string', default: DEFAULT_BUILD_DIR },
            ref: { type: 'string', default: DEFAULT_REF_BUILD_DIR },
            out: { type: 'string', default: DEFAULT_OUT_DIR },
            'no-shots': { type: 'boolean', default: false },
            list: { type: 'boolean', default: false },
            'self-test': { type: 'boolean', default: false },
            help: { type: 'boolean', short: 'h', default: false },
        },
        strict: true,
    });

    if (values.help) {
        printUsage();
        return;
    }
    if (values['self-test']) {
        runSelfTest();
        return;
    }
    if (values.list) {
        const cases = validateCases(discoverCases({ group: values.group, filter: values.case }));
        for (const item of cases) {
            console.log(`${item.id}\t${item.meta.zoom ?? START_ZOOM}\t${item.meta.locale ?? 'en'}/${item.meta.theme ?? 'light'}\t${item.title}`);
        }
        return;
    }

    await runSuite({
        group: values.group,
        caseFilter: values.case,
        buildDir: resolve(values.build),
        refDir: resolve(values.ref),
        out: resolve(values.out),
        shots: !values['no-shots'],
    });
}

if (import.meta.url === `file://${process.argv[1]}`) {
    main().catch(err => {
        console.error(err?.stack || String(err));
        process.exitCode = 1;
    });
}

export { buildCaseSb3, suggestedCeiling, zoomPan, zoomPivot, desiredCenterPan };
