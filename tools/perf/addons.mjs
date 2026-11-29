import {appendFile, mkdir, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {chromium} from '../pixeldiff/node_modules/playwright/index.mjs';
import {serveDist} from './startup-server.mjs';

const iterations = Number(process.env.PERF_ITERATIONS || 5);
const timeout = 60_000;
const wheelSteps = 25;
const wheelDelta = 120;
const wheelInterval = 32;
const query = 'xyzzy-addon-benchmark';
const launch = {
    channel: 'chromium',
    headless: true,
    args: process.platform === 'darwin' ? ['--enable-unsafe-webgpu'] : [
        '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--enable-unsafe-webgpu',
        '--enable-features=Vulkan', '--use-vulkan=swiftshader', '--use-webgpu-adapter=swiftshader',
        '--ignore-gpu-blocklist',
    ],
};

function installProbe(rustwarp) {
    window.addonPerf = {settingsPaint: null, firstToggle: null};
    if (rustwarp) {
        const settingsFrame = () => {
            const splash = document.getElementById('rustwarp-splash');
            if (splash && getComputedStyle(splash).display !== 'none') {
                requestAnimationFrame(settingsFrame);
            } else {
                window.addonPerf.settingsPaint = performance.now();
            }
        };
        const fillText = CanvasRenderingContext2D.prototype.fillText;
        CanvasRenderingContext2D.prototype.fillText = function (label, ...rest) {
            if (label === 'Debugger') {
                CanvasRenderingContext2D.prototype.fillText = fillText;
                // The addon title was rasterized within the egui pass. The next RAF
                // runs after eframe's first submission, including on pre-span builds.
                requestAnimationFrame(settingsFrame);
            }
            return fillText.call(this, label, ...rest);
        };
    } else {
        const observer = new MutationObserver(() => {
            if (!document.querySelector('input[aria-label="Search"]')) return;
            observer.disconnect();
            requestAnimationFrame(() => {
                requestAnimationFrame(() => { window.addonPerf.settingsPaint = performance.now(); });
            });
        });
        observer.observe(document, {childList: true, subtree: true});
    }
    const setItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
        const result = setItem.call(this, key, value);
        if (key === 'tw:addons' && window.addonPerf.firstToggle === null &&
            JSON.parse(value).debugger?.enabled === true) {
            window.addonPerf.firstToggle = performance.now();
        }
        return result;
    };
}

async function verifySearch(page, rustwarp) {
    // The crop excludes the input, so a differing image also checks that the list re-rendered.
    const screen = {clip: {x: 24, y: 66, width: 440, height: 155}, timeout};
    const before = await page.screenshot(screen);
    if (rustwarp) {
        await page.mouse.click(62, 26);
        await page.waitForFunction(() => document.activeElement.style.pointerEvents === 'none' &&
            document.activeElement instanceof HTMLInputElement, undefined, {timeout});
        await page.keyboard.insertText(query);
    } else {
        await page.getByRole('textbox', {name: 'Search', exact: true}).fill(query);
    }
    await page.waitForFunction(value => document.activeElement.value === value, query, {timeout});
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const filtered = await page.screenshot(screen);
    if (before.equals(filtered)) throw new Error('The search box accepted input but did not filter the visible cards');
}

async function idleSubmissions(page, rustwarp) {
    if (!rustwarp) return null;
    await page.mouse.move(700, 27);
    return page.evaluate(async () => {
        for (let frame = 0; frame < 4; frame++) {
            await new Promise(resolve => requestAnimationFrame(resolve));
        }
        // Use a short, separate idle window, with the recording hooks removed before scrolling.
        const queue = globalThis.GPUQueue?.prototype;
        const gl = globalThis.WebGL2RenderingContext?.prototype;
        const hooks = [[queue, 'submit'], [gl, 'drawElements'], [gl, 'drawElementsInstanced']];
        let count = 0;
        const restore = [];
        for (const [target, key] of hooks) {
            if (!target?.[key]) continue;
            const original = target[key];
            target[key] = function (...args) {
                count++;
                return original.apply(this, args);
            };
            restore.push(() => { target[key] = original; });
        }
        try {
            await new Promise(resolve => setTimeout(resolve, 400));
            return count;
        } finally {
            restore.forEach(fn => fn());
        }
    });
}

async function scroll(page) {
    const screen = {clip: {x: 24, y: 170, width: 400, height: 250}, timeout};
    const before = await page.screenshot(screen);
    await page.mouse.move(650, 420);
    await page.evaluate(() => new Promise(resolve => {
        const state = window.addonPerf.scroll = {active: true, frames: []};
        const frame = time => {
            state.frames.push(time);
            if (state.active) requestAnimationFrame(frame);
        };
        requestAnimationFrame(time => {
            frame(time);
            resolve();
        });
    }));
    for (let step = 0; step < wheelSteps; step++) {
        await page.mouse.wheel(0, wheelDelta);
        await new Promise(resolve => setTimeout(resolve, wheelInterval));
    }
    const frames = await page.evaluate(() => new Promise(resolve => {
        const state = window.addonPerf.scroll;
        state.active = false;
        requestAnimationFrame(() => resolve(state.frames.slice(1).map((time, index) => time - state.frames[index])));
    }));
    const after = await page.screenshot(screen);
    if (before.equals(after) || frames.length < 2) throw new Error('Wheel sequence did not scroll the list');
    return frames;
}

async function measure(target, browser) {
    // Isolate HTTP, storage, and SW caches. Each sample starts with an untouched catalog.
    const context = await browser.newContext({
        viewport: {width: 1280, height: 720}, deviceScaleFactor: 1, locale: 'en-US', colorScheme: 'light',
    });
    try {
        await context.addInitScript(installProbe, target.rustwarp);
        const page = await context.newPage();
        page.on('pageerror', error => console.error(target.name, error.message));
        const response = await page.goto(target.url, {waitUntil: 'commit', timeout});
        if (!response?.ok()) throw new Error(`Navigation returned HTTP ${response?.status() ?? 'no response'}`);
        await page.waitForFunction(() => window.addonPerf?.settingsPaint !== null &&
            Number.isFinite(window.addonPerf?.settingsPaint), undefined, {timeout});
        if (target.rustwarp) {
            // Both the pre-parity and updated desktop layouts place the first switch here.
            await page.mouse.click(46, 116);
        } else {
            await page.getByText('Debugger', {exact: true}).first().click({timeout});
        }
        await page.waitForFunction(() => Number.isFinite(window.addonPerf.firstToggle), undefined, {timeout});
        const timing = await page.evaluate(() => {
            const {settingsPaint, firstToggle} = window.addonPerf;
            const paint = performance.getEntriesByName('first-paint', 'paint')[0];
            const phases = {};
            for (const {name, duration, startTime} of performance.getEntriesByType('measure')) {
                if (name.startsWith('rustwarp:') && startTime < settingsPaint) {
                    const phase = name.slice('rustwarp:'.length);
                    phases[phase] = (phases[phase] ?? 0) + duration;
                }
            }
            return {firstPaint: paint?.startTime ?? null, settingsPaint, firstToggle, phases};
        });
        const idleDraws = await idleSubmissions(page, target.rustwarp);
        const frames = await scroll(page);
        await verifySearch(page, target.rustwarp);
        return {...timing, idleDraws, frames};
    } finally {
        await context.close();
    }
}

function percentile(values, fraction) {
    const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
    if (!sorted.length) return '—';
    const index = (sorted.length - 1) * fraction;
    const left = Math.floor(index);
    return (sorted[left] + (sorted[Math.ceil(index)] - sorted[left]) * (index - left)).toFixed(1);
}

function summarize(results, browser) {
    const lines = [
        '## Addon Settings benchmark', '',
        `Chromium ${browser}, 1280×720, DPR 1, light, en-US. ${iterations} cold browser contexts per target.`,
        `Startup numbers are medians. Scroll percentiles pool frame intervals from ${wheelSteps} wheel events of ${wheelDelta} px, spaced at least ${wheelInterval} ms apart.`,
        '', '| Target | First paint (ms) | Settings first frame (ms) | First toggle (ms) | Scroll p50 (ms) | Scroll p95 (ms) | Idle submits (median / 400 ms) |',
        '| --- | ---: | ---: | ---: | ---: | ---: | ---: |',
    ];
    for (const [name, samples] of Object.entries(results)) {
        const frames = samples.flatMap(sample => sample.frames);
        const metric = key => percentile(samples.map(sample => sample[key]), 0.5);
        lines.push(`| ${name} | ${metric('firstPaint')} | ${metric('settingsPaint')} | ${metric('firstToggle')} | ${percentile(frames, 0.5)} | ${percentile(frames, 0.95)} | ${metric('idleDraws')} |`);
    }
    for (const [name, samples] of Object.entries(results)) {
        const phases = [...new Set(samples.flatMap(sample => Object.keys(sample.phases)))].sort();
        if (!phases.length) continue;
        lines.push('', `### ${name} phases`, '', '| Phase | Median (ms) | Samples |', '| --- | ---: | ---: |');
        for (const phase of phases) {
            const durations = samples.map(sample => sample.phases[phase]).filter(Number.isFinite);
            lines.push(`| \`${phase}\` | ${percentile(durations, 0.5)} | ${durations.length} |`);
        }
    }
    return lines.join('\n') + '\n';
}

async function main() {
    if (!Number.isInteger(iterations) || iterations < 1) throw new Error('PERF_ITERATIONS must be a positive integer');
    const directory = process.env.PERF_OUTPUT || 'perf-results/addons';
    const samples = join(directory, 'samples.jsonl');
    await mkdir(directory, {recursive: true});
    await writeFile(samples, '');

    const servers = [];
    let browser;
    try {
        const targets = [];
        if (process.env.PERF_RUSTWARP_URL) {
            targets.push({name: 'RustWarp live', rustwarp: true, url: process.env.PERF_RUSTWARP_URL});
        } else {
            const builds = [
                ['RustWarp before', process.env.PERF_BASE_DIST],
                ['RustWarp after', process.env.PERF_DIST || 'web/dist'],
            ];
            for (const [name, dist] of builds) {
                if (!dist) continue;
                const server = await serveDist(dist);
                servers.push(server);
                targets.push({name, rustwarp: true, url: `${server.origin}/addons?perf=1`});
            }
        }
        targets.push({name: 'TurboWarp live', rustwarp: false, url: 'https://turbowarp.org/addons'});
        const results = Object.fromEntries(targets.map(target => [target.name, []]));
        browser = await chromium.launch(launch);
        for (let iteration = 0; iteration < iterations; iteration++) {
            // Rotate the order to balance runtime and CDN drift.
            for (const target of [...targets.slice(iteration % targets.length), ...targets.slice(0, iteration % targets.length)]) {
                let sample;
                try {
                    sample = await measure(target, browser);
                } catch (error) {
                    throw new Error(`${target.name}, sample ${iteration + 1}`, {cause: error});
                }
                results[target.name].push(sample);
                await appendFile(samples, JSON.stringify({target: target.name, iteration: iteration + 1, ...sample}) + '\n');
                console.log(`${target.name} ${iteration + 1}/${iterations}: ${sample.firstToggle.toFixed(1)} ms to first toggle`);
            }
        }
        const summary = summarize(results, browser.version());
        await writeFile(join(directory, 'summary.md'), summary);
        if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, summary);
        console.log(summary);
    } finally {
        await browser?.close();
        await Promise.all(servers.map(server => server.close()));
    }
}

await main();
