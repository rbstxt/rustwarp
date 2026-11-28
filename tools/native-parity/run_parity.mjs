#!/usr/bin/env node
// Native stage parity harness: TurboWarp's own scratch-render (in headless Chromium, from the
// Reference TurboWarp build) vs RustWarp's native stage path (rw-stage-render on a real wgpu
// adapter, plus the CPU reference rasterizer).
//
// Reports the same `>16/255` pixel metric as tools/verify (tools/verify/region_diff.mjs), writes
// per-fixture reference / rustwarp / diff / side-by-side PNGs and a markdown table, and enforces
// per-fixture ceilings ratcheted from the first measurement (measured + 0.25 percentage points).
//
// Usage:
//   node tools/native-parity/run_parity.mjs \
//     --ref=tools/pixeldiff/out/scratch-gui/build \
//     --binary=target/release/examples/stage_parity \
//     --out=tools/native-parity/out \
//     --ceilings=tools/native-parity/ceilings.json \
//     [--filter=bubble] [--compare-cpu] [--write-ceilings] [--fixtures-only] \
//     [--sizes=480x360,240x180,640x360,960x720] [--locales=en,ja] [--themes=light,dark]

import { existsSync, readFileSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { FIXTURES, buildFixture } from './lib/fixtures.mjs';

const run = promisify(execFile);
const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '../..');

// tools/verify/helpers.mjs pulls in Playwright at import time, so load it only for capture runs
// (`--fixtures-only` must work on a machine without node_modules).
const helpers = () => import('../verify/helpers.mjs');
const staticSite = () => import('../pixeldiff/static-site.mjs');

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function parseArgs(argv) {
    const options = {
        ref: join(ROOT, 'tools/pixeldiff/out/scratch-gui/build'),
        binary: null,
        out: join(HERE, 'out'),
        ceilings: join(HERE, 'ceilings.json'),
        // 480x360 is the canonical stage; 240x180 is a small stage, 640x360 a wide custom
        // framebuffer and 960x720 the 2x/HiDPI framebuffer.
        sizes: [
            { width: 480, height: 360 },
            { width: 240, height: 180 },
            { width: 640, height: 360 },
            { width: 960, height: 720 },
        ],
        locales: ['en', 'ja'],
        themes: ['light', 'dark'],
        filter: null,
        compareCpu: false,
        writeCeilings: false,
        fixturesOnly: false,
        keepGoing: true,
    };
    for (const arg of argv.slice(2)) {
        if (arg.startsWith('--ref=')) options.ref = resolve(arg.slice('--ref='.length));
        else if (arg.startsWith('--binary=')) options.binary = resolve(arg.slice('--binary='.length));
        else if (arg.startsWith('--out=')) options.out = resolve(arg.slice('--out='.length));
        else if (arg.startsWith('--ceilings=')) options.ceilings = resolve(arg.slice('--ceilings='.length));
        else if (arg.startsWith('--filter=')) options.filter = arg.slice('--filter='.length);
        else if (arg.startsWith('--locales=')) {
            options.locales = arg.slice('--locales='.length).split(',').filter(Boolean);
        } else if (arg.startsWith('--themes=')) {
            options.themes = arg.slice('--themes='.length).split(',').filter(Boolean);
        } else if (arg.startsWith('--sizes=')) {
            options.sizes = arg
                .slice('--sizes='.length)
                .split(',')
                .map(pair => {
                    const [width, height] = pair.split('x').map(Number);
                    if (!Number.isFinite(width) || !Number.isFinite(height)) {
                        throw new Error(`Bad --sizes entry: ${pair}`);
                    }
                    return { width, height };
                });
        } else if (arg === '--compare-cpu') options.compareCpu = true;
        else if (arg === '--write-ceilings') options.writeCeilings = true;
        else if (arg === '--fixtures-only') options.fixturesOnly = true;
        else if (arg === '--fail-fast') options.keepGoing = false;
        else if (arg === '--help' || arg === '-h') {
            console.log('See the header of tools/native-parity/run_parity.mjs for usage.');
            process.exit(0);
        } else {
            throw new Error(`Unknown argument: ${arg}`);
        }
    }
    return options;
}

const sizeId = ({ width, height }) => `${width}x${height}`;

/**
 * Locale/theme variants.
 *
 * The stage canvas itself is locale- and theme-independent: TurboWarp's theme only styles the
 * editor chrome (`scratch-gui src/lib/themes/gui/*`) and the VM locale only affects editor
 * messages, not `looks_say` text or the renderer. The second and third variants therefore run on
 * the fixtures where a difference *could* show up (bubble typography, CJK font fallback and the
 * monitor overlay) and assert that both `scratch-render` and RustWarp keep producing the same
 * canvas bytes. `en-light` keeps the full fixture set.
 */
const VARIANT_FIXTURE_IDS = new Set([
    'bubble-say-short',
    'bubble-say-long',
    'bubble-say-empty',
    'bubble-say-space',
    'bubble-say-cjk',
    'bubble-think-short',
    'bubble-think-long',
    'bubble-think-cjk',
    'monitor-not-on-stage',
]);

function buildVariants({ locales, themes }, fixtures) {
    const variants = [];
    for (const locale of locales) {
        for (const theme of themes) {
            const isDefault = locale === 'en' && theme === 'light';
            const suffix = isDefault
                ? ''
                : `@${[locale !== 'en' ? locale : null, theme !== 'light' ? theme : null]
                      .filter(Boolean)
                      .join('-')}`;
            const subset = isDefault
                ? fixtures
                : fixtures.filter(fixture => VARIANT_FIXTURE_IDS.has(fixture.id));
            if (subset.length === 0) continue;
            variants.push({
                id: `${locale}-${theme}`,
                locale,
                theme,
                // Canvas palette: the reference page picks `light`/`dark` from
                // `prefers-color-scheme` (`scratch-gui src/lib/themes/themePersistance.js`).
                colorScheme: theme === 'dark' ? 'dark' : 'light',
                suffix,
                fixtures: subset,
            });
        }
    }
    return variants;
}

// ---------------------------------------------------------------------------
// Reference capture (TurboWarp scratch-render via the Reference scratch-gui build)
// ---------------------------------------------------------------------------

/**
 * Capture the stage canvas at each size.
 *
 * Runs inside one page evaluation per fixture: green flag, a fixed number of `runtime._step()`
 * ticks with no animation frames in between, then `resize()` + `draw()` and a synchronous
 * `readPixels`, so the captured frame is exactly the VM state the native runner produces.
 * `readPixels` is bottom-up, so rows are flipped and re-encoded as PNG inside the page.
 *
 * This must stay a real function (Playwright ignores the argument for string page functions)
 * and must not reference anything from module scope.
 */
async function captureFixturesInPage({ bytes, sizes, steps }) {
    const findVm = () => {
        if (window.vm && window.vm.runtime) return window.vm;
        const el = document.querySelector('[class*="gui_page-wrapper_"]');
        if (!el) return null;
        const key = Object.keys(el).find(k => k.startsWith('__reactInternalInstance$'));
        if (!key) return null;
        for (let fiber = el[key]; fiber; fiber = fiber.return) {
            const candidate = fiber.memoizedProps?.store?.getState?.().scratchGui?.vm;
            if (candidate) return candidate;
        }
        return null;
    };
    const vm = findVm();
    if (!vm) throw new Error('Reference TurboWarp VM not found');
    if (typeof vm.runtime.frameLoop?.stop === 'function') vm.runtime.frameLoop.stop();
    // Interpolation would blend between ticks; TurboWarp defaults it off but be explicit.
    vm.setInterpolation(false);
    await vm.loadProject(Uint8Array.from(bytes));
    await document.fonts.ready;
    const renderer = vm.runtime.renderer;
    if (!renderer) throw new Error('Reference renderer not attached');
    // Vector costumes decode through an <img> load that finishes after loadProject resolves, and
    // SVGSkin.isMetricsReady() cannot be used to wait for it (Skin.js:129-131 returns whatever
    // getTexture() has, including the 1x1 empty fallback). Wait for SVGSkin's own loaded flag.
    const deadline = performance.now() + 20000;
    const allReady = () => vm.runtime.targets.every(target => {
        const skinId = target.currentCostume >= 0 &&
            target.sprite?.costumes?.[target.currentCostume]?.skinId;
        if (skinId === undefined || skinId === null) return true;
        const skin = renderer._allSkins?.[skinId];
        if (!skin) return true;
        if ('_svgImageLoaded' in skin) return skin._svgImageLoaded === true;
        return true;
    });
    while (!allReady() && performance.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 50));
    }
    vm.greenFlag();
    for (let i = 0; i < steps; i++) vm.runtime._step();

    // TextBubbleSkin measures through Canvas2D (TextBubbleSkin.js:141-158), so a bubble rasterized
    // before the text's fallback font resolves keeps those fallback metrics for the life of the
    // skin: the same CJK fixture measured 2.58 % and 1.35 % against RustWarp on different runs.
    //
    // Waiting on document.fonts.ready is not enough -- it only covers fonts already in use, and it
    // says nothing about the bubble's drawable position, which _positionBubble computed from the
    // stale skin size. Force the actual glyph set to load, then re-run the looks extension's
    // _renderBubble, which re-measures, re-rasterizes AND re-positions the bubble.
    const looks = vm.runtime.ext_looks;
    const bubbleTargets = vm.runtime.targets.filter(target => {
        const state = target.getCustomState?.('Scratch.looks');
        return Boolean(state && state.text);
    });
    const texts = [...new Set(bubbleTargets.map(
        target => target.getCustomState('Scratch.looks').text
    ))];
    if (texts.length > 0) {
        await Promise.all(texts.map(text => document.fonts.load('14px Helvetica, sans-serif', text)));
    }
    await document.fonts.ready;
    for (const skin of Object.values(renderer._allSkins ?? {})) {
        if (!skin || !('_textDirty' in skin)) continue;
        skin.measurementProvider?.clearCache?.();
        if (skin.textWrapper) skin.textWrapper._cache = {};
        skin._textDirty = true;
        skin._textureDirty = true;
    }
    if (looks && typeof looks._renderBubble === 'function') {
        for (const target of bubbleTargets) looks._renderBubble(target);
    }
    vm.runtime.requestRedraw?.();
    renderer.dirty = true;
    renderer.draw();

    const results = [];
    for (const { width, height } of sizes) {
        renderer.resize(width, height);
        renderer.dirty = true;
        renderer.draw();
        const gl = renderer.gl;
        const pixels = new Uint8Array(width * height * 4);
        gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        const image = ctx.createImageData(width, height);
        const rowBytes = width * 4;
        for (let row = 0; row < height; row++) {
            const src = (height - 1 - row) * rowBytes;
            image.data.set(pixels.subarray(src, src + rowBytes), row * rowBytes);
        }
        ctx.putImageData(image, 0, 0);
        results.push({
            width,
            height,
            png: canvas.toDataURL('image/png').replace(/^data:image\/png;base64,/, ''),
            renderer: 'turbowarp-scratch-render',
        });
    }
    return results;
}

async function waitForReferenceVm(page, timeout = 45000) {
    const { waitForFrames } = await helpers();
    await page.waitForFunction(
        () => {
            if (window.vm?.runtime) return true;
            const el = document.querySelector('[class*="gui_page-wrapper_"]');
            if (!el) return false;
            const key = Object.keys(el).find(k => k.startsWith('__reactInternalInstance$'));
            if (!key) return false;
            for (let fiber = el[key]; fiber; fiber = fiber.return) {
                if (fiber.memoizedProps?.store?.getState?.().scratchGui?.vm) return true;
            }
            return false;
        },
        null,
        { timeout }
    );
    await page.waitForFunction(() => document.fonts?.status === 'loaded', null, {
        timeout: 15000,
    }).catch(() => {});
    await waitForFrames(page, 2);
}

async function captureReferences({ refBuild, variants, fixturePaths, sizes, outDir }) {
    const { chromium, getChromiumLaunchOptions, VIEWPORT } = await helpers();
    const { withStaticSite } = await staticSite();
    const launch = getChromiumLaunchOptions();
    const browser = await chromium.launch({
        ...launch,
        args: [
            ...(launch.args ?? []),
            // Reference stage needs WebGL; software rasterization is enough and deterministic.
            '--disable-lcd-text',
            '--font-render-hinting=none',
            '--force-color-profile=srgb',
        ],
    });
    const results = new Map();
    try {
        await withStaticSite(refBuild, async baseUrl => {
            for (const variant of variants) {
                const context = await browser.newContext({
                    viewport: VIEWPORT,
                    deviceScaleFactor: 1,
                    locale: variant.locale,
                    timezoneId: 'UTC',
                    colorScheme: variant.colorScheme,
                    serviceWorkers: 'block',
                    reducedMotion: 'reduce',
                });
                const page = await context.newPage();
                await page.goto(baseUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
                await waitForReferenceVm(page);
                for (const fixture of variant.fixtures) {
                    const key = `${variant.id}/${fixture.id}`;
                    const bytes = Array.from(fixturePaths.get(fixture.id).bytes);
                    let shots;
                    try {
                        shots = await page.evaluate(captureFixturesInPage, {
                            bytes,
                            sizes,
                            steps: fixture.steps ?? 6,
                        });
                    } catch (error) {
                        results.set(key, { error: String(error?.message ?? error) });
                        continue;
                    }
                    const dir = join(outDir, 'ref', variant.id, fixture.id);
                    await mkdir(dir, { recursive: true });
                    const wrote = [];
                    for (const shot of shots) {
                        const path = join(dir, `${shot.width}x${shot.height}.png`);
                        await writeFile(path, Buffer.from(shot.png, 'base64'));
                        wrote.push(path);
                    }
                    results.set(key, { paths: wrote });
                    console.log(`reference ${key}: ${wrote.length} frame(s)`);
                }
                await context.close();
            }
        });
    } finally {
        await browser.close();
    }
    return results;
}

// ---------------------------------------------------------------------------
// RustWarp native capture
// ---------------------------------------------------------------------------

async function captureRust({ binary, backend, fixtures, fixturePaths, sizes, outDir }) {
    const results = new Map();
    const sizesArg = sizes.map(sizeId).join(',');
    for (const fixture of fixtures) {
        const fixturePath = fixturePaths.get(fixture.id).path;
        const dir = join(outDir, backend, fixture.id);
        await mkdir(dir, { recursive: true });
        const args = [
            `--sb3=${fixturePath}`,
            `--out=${dir}`,
            `--sizes=${sizesArg}`,
            `--backend=${backend}`,
            `--steps=${fixture.steps ?? 6}`,
        ];
        try {
            const { stdout, stderr } = await run(binary, args, {
                maxBuffer: 32 * 1024 * 1024,
                env: process.env,
            });
            const paths = [];
            const notes = [];
            for (const line of stdout.split('\n')) {
                const match = /^wrote (.+)$/.exec(line.trim());
                if (match) paths.push(match[1]);
                if (/^(backend=|gpu adapter)/.test(line.trim())) notes.push(line.trim());
            }
            if (paths.length !== sizes.length) {
                results.set(fixture.id, {
                    error: `expected ${sizes.length} frame(s), got ${paths.length}`,
                    stderr,
                    stdout,
                });
                continue;
            }
            results.set(fixture.id, { paths, notes });
            console.log(`rustwarp/${backend} ${fixture.id}: ${paths.length} frame(s)`);
        } catch (error) {
            results.set(fixture.id, {
                error: String(error?.message ?? error),
                stderr: error?.stderr,
                stdout: error?.stdout,
            });
        }
    }
    return results;
}

// ---------------------------------------------------------------------------
// Comparison
// ---------------------------------------------------------------------------

function readPng(path) {
    return pngClass().sync.read(readFileSync(path));
}

let cachedPng = null;
function pngClass() {
    if (!cachedPng) throw new Error('PNG class not loaded; call loadPng() first');
    return cachedPng;
}

async function loadPng() {
    if (!cachedPng) cachedPng = (await helpers()).PNG;
    return cachedPng;
}

/** Side-by-side (reference | rustwarp) and heatmap diff. */
function buildDiffImages(refPng, rwPng) {
    const PNG = pngClass();
    const width = Math.min(refPng.width, rwPng.width);
    const height = Math.min(refPng.height, rwPng.height);
    const side = new PNG({ width: width * 2 + 8, height });
    const heat = new PNG({ width, height });
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const src = (y * refPng.width + x) * 4;
            const left = (y * side.width + x) * 4;
            for (let c = 0; c < 4; c++) side.data[left + c] = refPng.data[src + c];
            const right = (y * side.width + (x + width + 8)) * 4;
            const rwSrc = (y * rwPng.width + x) * 4;
            for (let c = 0; c < 4; c++) side.data[right + c] = rwPng.data[rwSrc + c];

            const out = (y * width + x) * 4;
            const dr = Math.abs(refPng.data[src] - rwPng.data[rwSrc]);
            const dg = Math.abs(refPng.data[src + 1] - rwPng.data[rwSrc + 1]);
            const db = Math.abs(refPng.data[src + 2] - rwPng.data[rwSrc + 2]);
            const da = Math.abs(refPng.data[src + 3] - rwPng.data[rwSrc + 3]);
            const maxCh = Math.max(dr, dg, db, da);
            if (maxCh > 16) {
                heat.data[out] = 255;
                heat.data[out + 1] = 30;
                heat.data[out + 2] = 60;
            } else if (maxCh > 0) {
                heat.data[out] = 255;
                heat.data[out + 1] = 190;
                heat.data[out + 2] = 40;
            } else {
                const gray = 48 + Math.round((refPng.data[src] + refPng.data[src + 1] + refPng.data[src + 2]) / 8);
                heat.data[out] = gray;
                heat.data[out + 1] = gray;
                heat.data[out + 2] = gray;
            }
            heat.data[out + 3] = 255;
        }
        for (let x = width; x < width + 8; x++) {
            const idx = (y * side.width + x) * 4;
            side.data[idx] = 24;
            side.data[idx + 1] = 24;
            side.data[idx + 2] = 24;
            side.data[idx + 3] = 255;
        }
    }
    return { side, heat };
}

async function measure(refPng, rwPng) {
    const { diffBounds } = await import('../verify/region_diff.mjs');
    const width = Math.min(refPng.width, rwPng.width);
    const height = Math.min(refPng.height, rwPng.height);
    const stats = diffBounds(refPng, rwPng, [0, 0, width, height]);
    return { ...stats, width, height, sizeMismatch: refPng.width !== rwPng.width || refPng.height !== rwPng.height };
}

async function compareAll({ fixtures, sizes, variants, outDir, refResults, rustResults }) {
    await loadPng();
    const rows = [];
    for (const fixture of fixtures) {
        for (const size of sizes) {
            for (const variant of variants) {
                if (!variant.fixtures.includes(fixture)) continue;
                const ref = refResults.get(`${variant.id}/${fixture.id}`);
                const row = {
                    fixture: fixture.id,
                    size: sizeId(size),
                    variant: variant.id,
                    suffix: variant.suffix,
                    gpu: null,
                    cpu: null,
                    errors: [],
                };
                if (ref?.error) {
                    row.errors.push(`reference: ${ref.error}`);
                }
                for (const backend of ['gpu', 'cpu']) {
                    const rust = rustResults[backend]?.get(fixture.id);
                    if (!rustResults[backend]) continue;
                    if (rust?.error) row.errors.push(`${backend}: ${rust.error}`);
                    if (!ref?.paths || !rust?.paths) continue;
                    const refPath = ref.paths.find(path => path.endsWith(`${sizeId(size)}.png`));
                    const rwPath = rust.paths.find(path => path.endsWith(`${sizeId(size)}.png`));
                    if (!refPath || !rwPath) continue;
                    const refPng = readPng(refPath);
                    const rwPng = readPng(rwPath);
                    const stats = await measure(refPng, rwPng);
                    const { side, heat } = buildDiffImages(refPng, rwPng);
                    const dir = join(outDir, 'diff', variant.id, fixture.id, sizeId(size));
                    await mkdir(dir, { recursive: true });
                    const sidePath = join(dir, `${backend}-side-by-side.png`);
                    const heatPath = join(dir, `${backend}-diff.png`);
                    await writeFile(sidePath, pngClass().sync.write(side));
                    await writeFile(heatPath, pngClass().sync.write(heat));
                    row[backend] = { ...stats, sidePath, heatPath, rwPath, refPath };
                }
                rows.push(row);
            }
        }
    }
    return rows;
}

// ---------------------------------------------------------------------------
// Ceilings + report
// ---------------------------------------------------------------------------

function ceilingKey(fixture, size, backend, suffix = '') {
    return `${fixture}/${size}/${backend}${suffix}`;
}

function loadCeilings(source) {
    try {
        return JSON.parse(source);
    } catch {
        return { metric: '>16/255 percent', entries: {} };
    }
}

const RATCHET = 0.25;

function buildCeilings(rows, previous) {
    const entries = { ...(previous.entries ?? {}) };
    for (const row of rows) {
        for (const backend of ['gpu', 'cpu']) {
            const stats = row[backend];
            if (!stats) continue;
            const key = ceilingKey(row.fixture, row.size, backend, row.suffix);
            const measured = stats.gt16Pct;
            const ratchet = Number((measured + RATCHET).toFixed(3));
            const current = entries[key];
            if (typeof current === 'number' && Number.isFinite(current)) {
                // Never loosen a ceiling: a regression must trip the gate.
                entries[key] = Number(Math.min(current, ratchet).toFixed(3));
            } else {
                entries[key] = ratchet;
            }
        }
    }
    return { ...previous, metric: '>16/255 percent', entries };
}

function formatMarkdown(rows, ceilings, { binary, refBuild, sizes, variants }) {
    const lines = [
        '## Native stage parity (`>16/255` pixels)',
        '',
        `Reference: TurboWarp scratch-render (Reference build \`${refBuild}\`) in headless Chromium.`,
        `RustWarp: \`${binary ?? '(not run)'}\` (rw-stage-render), sizes ${sizes.map(sizeId).join(', ')}.`,
        `Variants: ${variants
            .map(variant => `\`${variant.id}\` (${variant.fixtures.length} fixtures)`)
            .join(', ')}.`,
        '',
        'Ceilings are the first measurement plus 0.25 percentage points and only ever tighten.',
        '',
        '| Fixture | Size | Variant | Backend | `>16/255` | `>64/255` | MAE | RMSE | Ceiling | Headroom (pt) |',
        '| --- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |',
    ];
    for (const row of rows) {
        for (const backend of ['gpu', 'cpu']) {
            if (!row[backend]) continue;
            const stats = row[backend];
            const key = ceilingKey(row.fixture, row.size, backend, row.suffix);
            const ceiling = ceilings.entries[key];
            const headroom = typeof ceiling === 'number' ? Number((ceiling - stats.gt16Pct).toFixed(3)) : null;
            lines.push(
                `| \`${row.fixture}\` | ${row.size} | ${row.variant} | ${backend} | ${stats.gt16Pct.toFixed(3)}% | ` +
                    `${stats.gt64Pct.toFixed(3)}% | ${stats.mae.toFixed(3)} | ${stats.rmse.toFixed(3)} | ` +
                    `${typeof ceiling === 'number' ? `${ceiling.toFixed(3)}%` : 'n/a'} | ` +
                    `${headroom === null ? 'n/a' : headroom.toFixed(3)} |`
            );
        }
    }
    const failures = [];
    for (const row of rows) {
        for (const backend of ['gpu', 'cpu']) {
            const stats = row[backend];
            if (!stats) continue;
            const ceiling = ceilings.entries[ceilingKey(row.fixture, row.size, backend, row.suffix)];
            if (typeof ceiling === 'number' && stats.gt16Pct > ceiling) {
                failures.push(
                    `\`${row.fixture}\`/${row.size}/${row.variant}/${backend}: ${stats.gt16Pct.toFixed(3)}% > ceiling ${ceiling.toFixed(3)}%`
                );
            }
        }
    }
    const errors = rows.filter(row => row.errors.length > 0);
    if (errors.length > 0) {
        lines.push('', '### Capture errors', '');
        for (const row of errors) {
            lines.push(`- \`${row.fixture}\`/${row.size}/${row.variant}: ${row.errors.join('; ')}`);
        }
    }
    if (failures.length > 0) {
        lines.push('', '### Over ceiling', '');
        for (const failure of failures) lines.push(`- ${failure}`);
    }
    lines.push('');
    return { markdown: lines.join('\n'), failures, errors };
}

async function main() {
    const options = parseArgs(process.argv);
    const allFixtures = options.filter
        ? FIXTURES.filter(fixture => fixture.id.includes(options.filter))
        : FIXTURES;
    if (allFixtures.length === 0) throw new Error(`No fixture matches ${options.filter}`);

    await mkdir(options.out, { recursive: true });
    const fixturePaths = new Map();
    const fixtureDir = join(options.out, 'fixtures');
    await mkdir(fixtureDir, { recursive: true });
    for (const fixture of allFixtures) {
        const path = join(fixtureDir, `${fixture.id}.sb3`);
        const bytes = buildFixture(fixture);
        await writeFile(path, bytes);
        fixturePaths.set(fixture.id, { path, bytes });
    }
    if (options.fixturesOnly) {
        console.log(`wrote ${allFixtures.length} fixture(s) to ${fixtureDir}`);
        return;
    }

    if (!existsSync(options.ref)) {
        throw new Error(
            `Reference TurboWarp build not found at ${options.ref}; the Verify workflow downloads it as ` +
                `artifact "turbowarp-reference-build".`
        );
    }

    const variants = buildVariants(options, allFixtures);

    const refResults = await captureReferences({
        refBuild: options.ref,
        variants,
        fixturePaths,
        sizes: options.sizes,
        outDir: options.out,
    });

    const rustResults = {};
    if (options.binary) {
        if (!existsSync(options.binary)) throw new Error(`Rust binary not found: ${options.binary}`);
        rustResults.gpu = await captureRust({
            binary: options.binary,
            backend: 'gpu',
            fixtures: allFixtures,
            fixturePaths,
            sizes: options.sizes,
            outDir: options.out,
        });
        if (options.compareCpu) {
            rustResults.cpu = await captureRust({
                binary: options.binary,
                backend: 'cpu',
                fixtures: allFixtures,
                fixturePaths,
                sizes: options.sizes,
                outDir: options.out,
            });
        }
    } else {
        console.log('No --binary given: only reference frames were captured.');
    }

    const rows = await compareAll({
        fixtures: allFixtures,
        sizes: options.sizes,
        variants,
        outDir: options.out,
        refResults,
        rustResults,
    });

    const previous = loadCeilings(
        existsSync(options.ceilings) ? await readFile(options.ceilings, 'utf8') : '{}'
    );
    const ceilings = buildCeilings(rows, previous);
    const { markdown, failures, errors } = formatMarkdown(rows, ceilings, {
        binary: options.binary,
        refBuild: options.ref,
        sizes: options.sizes,
        variants,
    });

    await writeFile(join(options.out, 'summary.md'), markdown);
    const report = {
        generatedAt: new Date().toISOString(),
        refBuild: options.ref,
        binary: options.binary,
        sizes: options.sizes.map(sizeId),
        locales: options.locales,
        themes: options.themes,
        ceilings,
        rows: rows.map(row => ({
            fixture: row.fixture,
            size: row.size,
            variant: row.variant,
            errors: row.errors,
            gpu: row.gpu
                ? {
                    gt16Pct: row.gpu.gt16Pct,
                    gt64Pct: row.gpu.gt64Pct,
                    mae: row.gpu.mae,
                    rmse: row.gpu.rmse,
                    exactPct: row.gpu.exactPct,
                }
                : null,
            cpu: row.cpu
                ? {
                    gt16Pct: row.cpu.gt16Pct,
                    gt64Pct: row.cpu.gt64Pct,
                    mae: row.cpu.mae,
                    rmse: row.cpu.rmse,
                    exactPct: row.cpu.exactPct,
                }
                : null,
        })),
    };
    await writeFile(join(options.out, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);

    if (options.writeCeilings) {
        await writeFile(options.ceilings, `${JSON.stringify(ceilings, null, 2)}\n`);
        console.log(`wrote ceilings to ${options.ceilings}`);
    }

    process.stdout.write(`${markdown}\n`);
    if (failures.length > 0) {
        console.error(`\n${failures.length} measurement(s) above their ceiling`);
        process.exitCode = 1;
    }
    if (errors.length > 0) {
        console.error(`\n${errors.length} capture error(s)`);
        process.exitCode = 1;
    }
}

await main();
