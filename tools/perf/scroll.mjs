import {createHash} from 'node:crypto';
import {appendFile, mkdir, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {chromium} from '../pixeldiff/node_modules/playwright/index.mjs';
import {makeZip} from '../e2e/fixtures.mjs';
import {serveDist} from './startup-server.mjs';

const viewport = {width: 1280, height: 720};
const frameBudget = 1000 / 60;
const wheelEvents = 18;
const wheelDelta = 48;
const timeout = 45_000;
const assetCount = 80;
const gridSelector = '[class*="library_library-scroll-grid_"]';
const listSelector = '[class*="selector_list-area_"]';
// The slanted Sounds tab overlaps Costumes near x=205. Use the interior.
const tabs = {costume: {index: 1, x: 149}, sound: {index: 2, x: 256}};
const libraryButtons = {
    extension: {selector: '[class*="gui_extension-button_"]', x: 30, y: 658},
    costume: {selector: '[class*="selector_wrapper_"] [class*="action-menu_main-button_"]', x: 75, y: 650},
    sound: {selector: '[class*="selector_wrapper_"] [class*="action-menu_main-button_"]', x: 75, y: 650},
    backdrop: {selector: '[class*="stage-selector_add-button_"] [class*="action-menu_main-button_"]', x: 1236, y: 686},
};
const views = [
    ...['extension', 'costume', 'sound', 'backdrop'].map(kind => ({id: `library:${kind}`, kind, library: true})),
    ...['costume', 'sound'].map(kind => ({id: `asset-list:${kind}`, kind, library: false})),
];

function projectFixture() {
    const files = [];
    const add = (data, format) => {
        const assetId = createHash('md5').update(data).digest('hex');
        const md5ext = `${assetId}.${format}`;
        files.push({name: md5ext, data});
        return {assetId, md5ext, dataFormat: format};
    };
    const costume = (width, height, index) => ({
        ...add(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><rect width="${width}" height="${height}" fill="hsl(${index * 47 % 360},65%,55%)"/><circle cx="${width / 2}" cy="${height / 2}" r="${height / 4}" fill="white"/></svg>`), 'svg'),
        name: `Costume ${index + 1}`,
        bitmapResolution: 1,
        rotationCenterX: width / 2,
        rotationCenterY: height / 2,
    });
    // 0.1 seconds of mono, 16-bit PCM silence.
    const wav = Buffer.alloc(44 + 4_410 * 2);
    wav.write('RIFF', 0);
    wav.writeUInt32LE(wav.length - 8, 4);
    wav.write('WAVEfmt ', 8);
    wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20);
    wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(44_100, 24);
    wav.writeUInt32LE(88_200, 28);
    wav.writeUInt16LE(2, 32);
    wav.writeUInt16LE(16, 34);
    wav.write('data', 36);
    wav.writeUInt32LE(wav.length - 44, 40);
    const audio = add(wav, 'wav');
    const target = {variables: {}, lists: {}, broadcasts: {}, blocks: {}, comments: {}, currentCostume: 0, volume: 100};
    const project = {
        targets: [
            {...target, isStage: true, name: 'Stage', costumes: [costume(480, 360, 0)], sounds: []},
            {...target, isStage: false, name: 'Scroll Fixture', visible: true, x: 0, y: 0, size: 100,
                direction: 90, rotationStyle: 'all around', draggable: false,
                costumes: Array.from({length: assetCount}, (_, i) => costume(48 + i, 48, i)),
                sounds: Array.from({length: assetCount}, (_, i) => ({
                    ...audio, name: `Sound ${i + 1}`, rate: 44_100, sampleCount: 4_410,
                })),
            },
        ],
        extensions: [],
        meta: {semver: '3.0.0', vm: '0.2.0', agent: ''},
    };
    return makeZip([...files, {name: 'project.json', data: Buffer.from(JSON.stringify(project))}]);
}

function installProbe() {
    let sample = null;
    const originalGetContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (type, ...args) {
        const context = originalGetContext.call(this, type, ...args);
        if (this.id === 'rustwarp-canvas' && context && /^(webgpu|webgl2?)$/.test(type)) {
            window.__rustwarpScrollBackend = type;
        }
        return context;
    };
    const seen = new Set();
    const offsets = new Map();
    window.__rustwarpScrollOffsets = offsets;
    window.__rustwarpScrollOffset = (name, offset) => offsets.set(name, offset);
    window.__rustwarpScrollSeen = seen;
    window.__rustwarpScrollPerf = (name, start, end) => {
        seen.add(name);
        sample?.spans.push({name, start, end});
    };
    // Use the regular TurboWarp file uploader so Playwright can supply the fixture.
    Object.defineProperty(window, 'showOpenFilePicker', {value: undefined});
    const tasks = [];
    const observer = new PerformanceObserver(entries => tasks.push(...entries.getEntries()));
    observer.observe({type: 'longtask'});
    window.__startScrollSample = () => new Promise(resolve => {
        sample = {frames: [], spans: []};
        const current = sample;
        function frame(timestamp) {
            if (sample !== current) return;
            current.frames.push(timestamp);
            requestAnimationFrame(frame);
            if (current.frames.length === 1) {
                current.start = performance.now();
                resolve();
            }
        }
        requestAnimationFrame(frame);
    });
    window.__finishScrollSample = () => {
        const result = sample;
        sample = null;
        const end = performance.now();
        result.longTasks = [...tasks, ...observer.takeRecords()]
            .filter(task => task.startTime < end && task.startTime + task.duration >= result.start)
            .map(task => ({start: task.startTime, duration: task.duration}));
        tasks.length = 0;
        return result;
    };
}

async function waitForRustSpan(page, name) {
    try {
        await page.waitForFunction(name => window.__rustwarpScrollSeen.has(name), name, {timeout});
    } catch (error) {
        const state = await page.evaluate(() => ({
            spans: Array.from(window.__rustwarpScrollSeen),
            target: window.vm?.editingTarget?.getName(),
            stage: window.vm?.editingTarget?.isStage,
            backend: window.__rustwarpScrollBackend,
        }));
        throw new Error(`Expected RustWarp phase ${name}. Observed ${JSON.stringify(state)}`, {cause: error});
    }
}

async function openView(page, target, view, fixture) {
    const response = await page.goto(target.url, {waitUntil: 'domcontentloaded', timeout});
    if (!response?.ok()) throw new Error(`Navigation failed with HTTP ${response?.status()}`);
    if (target.rustwarp) {
        await page.waitForFunction(() => window.__rustwarpScrollSeen.has('app-ui') &&
            window.vm?.runtime?.targets?.length > 1 && document.querySelector('#stage-canvas')?.offsetWidth > 0,
        null, {timeout});
    } else {
        await page.locator('[class*="sprite-selector_add-button_"]').waitFor({timeout});
    }
    if (!view.library) {
        const file = {name: 'Scroll fixture.sb3', mimeType: 'application/octet-stream', buffer: fixture};
        if (target.rustwarp) {
            await page.locator('#project-file').setInputFiles(file);
            await page.waitForFunction(count => window.vm?.editingTarget?.sprite?.sounds.length === count,
                assetCount, {timeout});
        } else {
            await page.getByText('File', {exact: true}).first().click();
            const chooser = page.waitForEvent('filechooser');
            await page.getByText('Load from your computer', {exact: true}).click();
            await (await chooser).setFiles(file);
            await page.getByText('Scroll Fixture', {exact: true}).waitFor({timeout});
        }
    }
    const tab = tabs[view.kind];
    if (tab) {
        if (target.rustwarp) {
            // The current costume library button opens Backdrops if the stage is selected.
            if (await page.evaluate(() => window.vm.editingTarget?.isStage)) {
                await page.mouse.click(835, 598);
                await page.waitForFunction(() => window.vm.editingTarget?.isStage === false, null, {timeout});
            }
            await page.mouse.click(tab.x, 73);
            await waitForRustSpan(page, `asset-list:${view.kind}`);
        } else {
            await page.getByRole('tab').nth(tab.index).click();
        }
    }
    if (view.library) {
        const button = libraryButtons[view.kind];
        if (target.rustwarp) await page.mouse.click(button.x, button.y);
        else await page.locator(button.selector).click();
    }
    if (target.rustwarp) {
        const ready = view.kind === 'extension' ? 'library-gallery-ready' : view.id;
        await waitForRustSpan(page, ready);
        await page.waitForTimeout(750); // Allow the initially visible thumbnails to settle.
        return view.library ? {x: 5, y: 330} : {x: 16, y: 330};
    }
    const scroller = page.locator(view.library ? gridSelector : listSelector);
    const cards = view.library ? '[class*="library-item_library-item_"]' : '[class*="selector_list-item_"]';
    await page.waitForFunction(({selector, cards, count}) =>
        document.querySelector(selector)?.querySelectorAll(cards).length >= count,
    {selector: view.library ? gridSelector : listSelector, cards,
        count: view.kind === 'extension' ? 25 : view.library ? 7 : assetCount}, {timeout});
    await page.waitForTimeout(750);
    const rect = await scroller.boundingBox();
    return {x: rect.x + 5, y: rect.y + rect.height / 2, scroller};
}

async function sampleScroll(page, direction) {
    await page.evaluate(() => window.__startScrollSample());
    const start = performance.now();
    for (let i = 0; i < wheelEvents; i++) {
        await page.mouse.wheel(0, direction * wheelDelta);
        const wait = start + (i + 1) * frameBudget - performance.now();
        if (wait > 0) await delay(wait);
    }
    await delay(200);
    return page.evaluate(() => window.__finishScrollSample());
}

async function measure(browser, target, view, fixture, output) {
    const context = await browser.newContext({viewport, deviceScaleFactor: 1, locale: 'en-US', colorScheme: 'light'});
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    try {
        await page.addInitScript(installProbe);
        const {x, y, scroller} = await openView(page, target, view, fixture);
        await page.mouse.move(x, y);
        await delay(100);
        const offset = () => scroller ? scroller.evaluate(element => element.scrollTop)
            : page.evaluate(area => window.__rustwarpScrollOffsets.get(area),
                view.library ? 'library' : 'asset-list');
        const before = await offset();
        const first = await sampleScroll(page, 1);
        const moved = (await offset()) - before;
        if (!(moved >= 100)) throw new Error(`Wheel input did not move the view (change: ${moved}px)`);
        const repeats = [];
        for (const direction of [-1, 1, -1, 1]) repeats.push(await sampleScroll(page, direction));
        const backend = await page.evaluate(() => window.__rustwarpScrollBackend ?? null);
        return {target: target.name, view: view.id, backend, moved, first, repeats};
    } catch (error) {
        const path = join(output, `${target.name}-${view.id.replace(':', '-')}-failure.png`);
        await page.screenshot({path, timeout: 4_000}).catch(() => {});
        throw new Error(`${target.name} ${view.id}: ${error.message}\n${errors.join('\n')}`, {cause: error});
    } finally {
        await context.close();
    }
}

function percentiles(samples) {
    if (!samples.length) return '—';
    const sorted = samples.slice().sort((a, b) => a - b);
    const quantile = p => sorted[Math.ceil(sorted.length * p) - 1].toFixed(2);
    return `${quantile(0.5)} / ${quantile(0.95)}`;
}

function frameStats(samples) {
    const deltas = samples.flatMap(({frames}) => frames.slice(1).map((time, i) => time - frames[i]));
    const missed = deltas.reduce((sum, ms) => sum + Math.max(0, Math.round(ms / frameBudget) - 1), 0);
    const longTasks = samples.flatMap(sample => sample.longTasks);
    return `${percentiles(deltas)} | ${missed}/${deltas.length + missed} | ${longTasks.length}`;
}

function report(results, errors, version) {
    const lines = [
        '## Editor scroll benchmark', '',
        `Chromium ${version}, 1280×720 at DPR 1, English/light, SwiftShader on CI.`,
        `Each sweep sends ${wheelEvents} wheel events of ${wheelDelta} px at a target cadence of 60 Hz.`,
        'The first sweep exposes newly visible thumbnails. Four return sweeps revisit those rows.',
        'Missed 60 Hz slots are estimated by rounding each rAF interval to the nearest 16.67 ms.',
        '', '| View | Editor | First p50 / p95 (ms) | Missed / slots | Long tasks | Repeat p50 / p95 (ms) | Missed / slots | Long tasks |',
        '| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |',
    ];
    for (const row of results) {
        lines.push(`| ${row.view} | ${row.target} | ${frameStats([row.first])} | ${frameStats(row.repeats)} |`);
    }
    lines.push('', '### RustWarp CPU time per UI pass', '',
        'Spans within the same app pass are summed by name. Parent spans include child spans.',
        'The app span ends before eframe tessellation and GPU submission.',
        `RustWarp canvas backend: ${[...new Set(results.map(row => row.backend).filter(Boolean))].join(', ') || 'unavailable'}.`,
        '', '| View | UI phase | First p50 / p95 (ms) | Repeat p50 / p95 (ms) |', '| --- | --- | ---: | ---: |');
    for (const row of results.filter(row => row.target === 'RustWarp')) {
        const aggregate = samples => {
            const phases = new Map();
            for (const {spans} of samples) {
                const inPass = new Map();
                for (const {name, start, end} of spans) {
                    if (name === 'thumbnail-decode-upload') {
                        if (!phases.has(name)) phases.set(name, []);
                        phases.get(name).push(end - start);
                        continue;
                    }
                    inPass.set(name, (inPass.get(name) ?? 0) + end - start);
                    if (name !== 'app-ui') continue;
                    for (const [phase, time] of inPass) {
                        if (!phases.has(phase)) phases.set(phase, []);
                        phases.get(phase).push(time);
                    }
                    inPass.clear();
                }
            }
            return phases;
        };
        const first = aggregate([row.first]);
        const repeats = aggregate(row.repeats);
        for (const phase of first.keys()) {
            lines.push(`| ${row.view} | ${phase} | ${percentiles(first.get(phase))} | ${percentiles(repeats.get(phase) ?? [])} |`);
        }
    }
    if (errors.length) lines.push('', '### Failed scenarios', '', ...errors.map(error => `- ${error.split('\n')[0]}`));
    return lines.join('\n') + '\n';
}

const output = process.env.PERF_OUTPUT ?? 'perf-results/scroll';
await mkdir(output, {recursive: true});
const server = await serveDist(process.env.PERF_DIST ?? 'web/dist');
let browser;
try {
    browser = await chromium.launch({
        channel: 'chromium', headless: true,
        args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--enable-unsafe-webgpu',
            '--enable-features=Vulkan', '--use-vulkan=swiftshader', '--use-webgpu-adapter=swiftshader',
            '--ignore-gpu-blocklist'],
    });
    const targets = [
        {name: 'RustWarp', rustwarp: true, url: `${server.origin}/editor?perf=1`},
        {name: 'TurboWarp', rustwarp: false, url: 'https://turbowarp.org/editor'},
    ];
    const results = [];
    const errors = [];
    const fixture = projectFixture();
    for (const view of views) {
        for (const target of targets) {
            console.log(`Measuring ${target.name} ${view.id}`);
            try {
                results.push(await measure(browser, target, view, fixture, output));
            } catch (error) {
                errors.push(error.message);
                console.error(error.message);
            }
        }
    }
    const markdown = report(results, errors, browser.version());
    await writeFile(join(output, 'results.json'), JSON.stringify({
        revision: process.env.GITHUB_SHA, browser: browser.version(), results, errors,
    }, null, 2));
    await writeFile(join(output, 'summary.md'), markdown);
    if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, markdown);
    console.log(markdown);
    if (errors.length) process.exitCode = 1;
} finally {
    await browser?.close();
    await server.close();
}
