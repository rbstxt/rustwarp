#!/usr/bin/env node
// Costume canvas PointText bounds and artwork diff at 1x, 2x and 4x.
// Use --report-only on an older build to collect the baseline with the same fixture.
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { withStaticSite } from '../../pixeldiff/static-site.mjs';
import {
    capturePngSafe, chromium, DEFAULT_BUILD_DIR, DEFAULT_OUT_DIR, DEFAULT_REF_BUILD_DIR,
    getChromiumLaunchOptions, waitForEditorReady, waitForFrames,
} from '../helpers.mjs';

const args = new Map(process.argv.slice(2).map(arg => {
    const i = arg.indexOf('=');
    return i < 0 ? [arg, true] : [arg.slice(0, i), arg.slice(i + 1)];
}));
const output = resolve(args.get('--out') ?? join(DEFAULT_OUT_DIR, 'extras/paint-text.json'));
const shots = args.get('--shots-dir');
const profiles = [
    { locale: 'en', theme: 'light', dpr: 1, word: 'Warp' },
    { locale: 'ja', theme: 'dark', dpr: 2, word: 'まあな' },
];

function fixture(word) {
    // Imported at 2x in scratch-paint containers/paper-canvas.jsx. The red rectangles
    // determine the canvas-to-project mapping independently of text and crop placement.
    // Two lines encode PointText leading in the same format as Paper exportText.
    return `<svg xmlns="http://www.w3.org/2000/svg" width="480" height="360">
      <rect x="216" y="167" width="5" height="5" fill="#ff173f"/>
      <rect x="259" y="167" width="5" height="5" fill="#ff173f"/>
      <path d="M221 192.25Q238.25 180.5 259 192.25Q238.25 199.5 221 192.25Z" fill="#1cdb53"/>
      <text transform="translate(228 176)" font-family="Sans Serif" font-size="12" fill="#d532c4" xml:space="preserve"><tspan x="0" dy="0">${word}</tspan><tspan x="0" dy="13.845px">g</tspan></text>
    </svg>`;
}

const scanArea = [292, 230, 760, 642];
const marker = (r, g, b) => r > 225 && g < 42 && b > 44 && b < 81 && b - g > 25;
const guide = (r, g, b) => r < 90 && g > 115 && g < 190 && b > 185 && b - r > 100;

function pixel(png, x, y) {
    const i = (y * png.width + x) * 4;
    return png.data.subarray(i, i + 3);
}

function locateMarkers(png, dpr) {
    const [l, t, r, b] = scanArea.map(v => v * dpr);
    let left = r;
    let top = b;
    let right = 0;
    let bottom = 0;
    for (let y = t; y < b; y++) {
        for (let x = l; x < r; x++) {
            if (!marker(...pixel(png, x, y))) continue;
            left = Math.min(x, left);
            right = Math.max(x + 1, right);
            top = Math.min(y, top);
            bottom = Math.max(y + 1, bottom);
        }
    }
    assert(right > left && bottom > top, 'Costume calibration markers are missing');
    return { left, top, right, bottom, zoom: (right - left) / (96 * dpr) };
}

function selectionBounds(png, origin, zoom, dpr) {
    const scale = dpr * zoom;
    const [l, t, r, b] = scanArea.map(v => v * dpr);
    const rows = new Map();
    const cols = new Map();
    for (let y = t; y < b; y++) {
        let count = 0;
        for (let x = l; x < r; x++) {
            if (!guide(...pixel(png, x, y))) continue;
            count++;
            cols.set(x, (cols.get(x) ?? 0) + 1);
        }
        if (count) rows.set(y, count);
    }
    const edges = counts => {
        const threshold = Math.max(...counts.values()) * 0.65;
        return [...counts].filter(([, n]) => n >= threshold).map(([axis]) => axis);
    };
    const horizontals = edges(rows);
    const verticals = edges(cols);
    if (horizontals.length < 2 || verticals.length < 2) return null;
    return [
        (Math.min(...verticals) + 0.5 - origin.left) / scale,
        (Math.min(...horizontals) + 0.5 - origin.top) / scale,
        (Math.max(...verticals) + 0.5 - origin.left) / scale,
        (Math.max(...horizontals) + 0.5 - origin.top) / scale,
    ];
}

// Compare device pixels at the same project offset from the calibration shapes.
// Also compare chroma coverage to keep artwork changes visible in the presence of
// unrelated checkerboard and theme differences. Same coordinates, no resampling.
function pixelDiff(reference, rw, zoom, dpr) {
    const scale = zoom * dpr;
    const [left, top, right, bottom] = [-2, -10, 98, 61].map(v => Math.round(v * scale));
    const width = right - left;
    const height = bottom - top;
    let changed = 0;
    let artChanged = 0;
    let artPixels = 0;
    let totalArtDelta = 0;
    const chroma = ([r, g, b]) => Math.max(r, g, b) - Math.min(r, g, b);
    for (let y = top; y < bottom; y++) {
        for (let x = left; x < right; x++) {
            const a = pixel(reference.art, reference.origin.left + x, reference.origin.top + y);
            const b = pixel(rw.art, rw.origin.left + x, rw.origin.top + y);
            const delta = Math.max(...a.map((value, i) => Math.abs(value - b[i])));
            if (delta > 16) changed++;
            const aArt = chroma(a);
            const bArt = chroma(b);
            if (Math.max(aArt, bArt) > 16) {
                artPixels++;
                totalArtDelta += Math.abs(aArt - bArt);
                if (Math.abs(aArt - bArt) > 16) artChanged++;
            }
        }
    }
    assert(artPixels > 0, 'Canvas comparison region is empty');
    return { width, height, changed, changedPercent: 100 * changed / (width * height),
        artPixels, artChanged, artChangedPercent: 100 * artChanged / artPixels,
        meanArtDelta: totalArtDelta / artPixels };
}

async function capture(browser, url, reference, profile) {
    const { locale, theme, dpr, word } = profile;
    const context = await browser.newContext({
        viewport: { width: 1280, height: 720 }, deviceScaleFactor: dpr, locale,
        colorScheme: theme, serviceWorkers: 'block',
    });
    try {
        await context.addInitScript(({ locale, theme, word }) => {
            localStorage.setItem('tw:language', locale);
            localStorage.setItem('tw:theme', JSON.stringify({ gui: theme, blocks: 'three', accent: 'red' }));
            window.__paintTextScales = [];
            const original = CanvasRenderingContext2D.prototype.fillText;
            CanvasRenderingContext2D.prototype.fillText = function (value, ...args) {
                if (value === word) {
                    const m = this.getTransform();
                    window.__paintTextScales.push(Math.hypot(m.a, m.b));
                }
                return original.call(this, value, ...args);
            };
        }, profile);
        const page = await context.newPage();
        const editor = new URL(url);
        editor.searchParams.set('lang', locale);
        if (!reference) editor.searchParams.set('pixeltest', '1');
        await page.goto(editor.href, { waitUntil: 'domcontentloaded' });
        if (reference) {
            await page.locator('[class*="sprite-selector-item_sprite-name_"]').first().waitFor();
            await page.evaluate(() => {
                const el = document.querySelector('[class*="gui_page-wrapper_"]');
                const key = Object.keys(el).find(k => k.startsWith('__reactInternalInstance$') ||
                    k.startsWith('__reactFiber$'));
                for (let fiber = el[key]; fiber; fiber = fiber.return) {
                    const vm = fiber.memoizedProps?.store?.getState?.().scratchGui?.vm;
                    if (vm) {
                        window.vm = vm;
                        return;
                    }
                }
                throw new Error('Reference VM is unavailable');
            });
        } else {
            await waitForEditorReady(page);
        }
        await page.evaluate(async svg => {
            const vm = window.vm;
            const target = vm.editingTarget;
            target.setCostume(0);
            await vm.updateSvg(0, svg, 240, 180);
            vm.emitTargetsUpdate();
        }, fixture(word));
        await page.mouse.click(148, 74);
        if (reference) {
            await page.locator('[class*="paper-canvas_paper-canvas_"] canvas, canvas[class*="paper-canvas_canvas_"]').first()
                .waitFor({ timeout: 3000 }).catch(() => {});
        }
        await page.evaluate(async () => {
            await window.rustwarpPaintVisible?.();
            await document.fonts.ready;
        });
        await waitForFrames(page, 12);
        const clickZoom = async reset => {
            if (reference) {
                await page.getByAltText(reset ? 'Zoom Reset' : 'Zoom In', { exact: true }).last().click();
            } else {
                // The emulated toolbar uses the same controls at the canonical viewport.
                await page.mouse.click(reset ? 713 : 745, 655);
            }
            await waitForFrames(page, 8);
        };
        await clickZoom(true);
        const frames = [];
        let clicks = 0;
        for (const zoom of [1, 2, 4]) {
            await page.evaluate(() => { window.__paintTextScales.length = 0; });
            const target = (zoom - 0.5) * 2;
            for (; clicks < target; clicks++) await clickZoom(false);
            await page.mouse.move(140, 74);
            const label = `${reference ? 'ref' : 'rw'}-${locale}-${zoom}x-dpr${dpr}`;
            const art = await capturePngSafe(page, { scale: "device", savePath: shots && join(shots, `${label}-art.png`) });
            const origin = locateMarkers(art, dpr);
            assert(Math.abs(origin.zoom - zoom) < 0.025,
                `${label}: expected zoom ${zoom}, markers measured ${origin.zoom}`);
            const scale = zoom * dpr;
            await page.mouse.click((origin.left + 36 * scale) / dpr, (origin.top + 13 * scale) / dpr);
            await page.mouse.move(140, 74);
            await waitForFrames(page, 6);
            const selected = await capturePngSafe(page, { scale: "device", savePath: shots && join(shots, `${label}-selected.png`) });
            const bounds = selectionBounds(selected, origin, zoom, dpr);
            const textScales = await page.evaluate(() => [...new Set(window.__paintTextScales)].sort((a, b) => a - b));
            frames.push({ art, origin, bounds, textScales });
            // Clear the selection so the next zoom is centered on the canvas.
            await page.keyboard.press('Escape');
            await waitForFrames(page, 6);
        }
        return frames;
    } finally {
        await context.close();
    }
}

async function measure(rwUrl, refUrl) {
    const browser = await chromium.launch(getChromiumLaunchOptions());
    try {
        const report = [];
        for (const profile of profiles) {
            const reference = await capture(browser, refUrl, true, profile);
            const rw = await capture(browser, rwUrl, false, profile);
            for (const [i, zoom] of [1, 2, 4].entries()) {
                const a = reference[i];
                const b = rw[i];
                const boundsDelta = a.bounds && b.bounds && b.bounds.map((v, axis) => v - a.bounds[axis]);
                report.push({ ...profile, zoom, bounds: { reference: a.bounds, rustwarp: b.bounds, delta: boundsDelta },
                    textScales: { reference: a.textScales, rustwarp: b.textScales },
                    pixels: pixelDiff(a, b, zoom, profile.dpr),
                });
            }
        }
        await mkdir(dirname(output), { recursive: true });
        await writeFile(output, JSON.stringify(report, null, 2) + '\n');
        console.log(JSON.stringify(report, null, 2));
        if (!args.has('--report-only')) {
            for (const row of report) {
                const expected = row.zoom * row.dpr * 2; // 2x SVG import transform
                assert(row.textScales.rustwarp.some(scale => Math.abs(scale - expected) < 0.001),
                    `Missing device-scale text raster at ${row.locale} ${row.zoom}x DPR ${row.dpr}`);
                assert(row.bounds.delta && row.bounds.delta.every(d => Math.abs(d) <= 2),
                    `PointText selection differs at ${row.locale} ${row.zoom}x DPR ${row.dpr}`);
            }
        }
    } finally {
        await browser.close();
    }
}

async function withEditor(url, dir, entry, callback) {
    if (url) return callback(url);
    return withStaticSite(dir, base => callback(new URL(entry, base).href));
}

await withEditor(args.get('--rw-url'), args.get('--build-dir') ?? DEFAULT_BUILD_DIR, 'editor.html',
    rw => withEditor(args.get('--ref-url'), args.get('--ref-build-dir') ?? DEFAULT_REF_BUILD_DIR, 'editor.html',
        ref => measure(rw, ref)));
