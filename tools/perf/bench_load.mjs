#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-only
// Playwright load-performance benchmark comparing RustWarp vs Reference TurboWarp on:
// - First Paint (FP) & First Contentful Paint (FCP)
// - Time to Interactive (editor ready)
// - Project Load Complete (for `#<id>` or local `.sb3`)
// across both Cold Cache and Warm Cache runs.
//
// Usage:
//   node tools/perf/bench_load.mjs --project=60917032
//   node tools/perf/bench_load.mjs --url=https://rustwarp.1zworks.com/ --project=60917032
//   node tools/perf/bench_load.mjs --sb3=path/to/project.sb3 --ref-url=https://turbowarp.org/editor
//   node tools/perf/bench_load.mjs --runs=3 --json=out.json

import {existsSync} from 'node:fs';
import {writeFile} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createRequire} from 'node:module';

const dir = fileURLToPath(new URL('.', import.meta.url));
const repoRoot = join(dir, '../..');
const require = createRequire(join(repoRoot, 'tools/pixeldiff/package.json'));
const {withStaticSite} = await import(join(repoRoot, 'tools/pixeldiff/static-site.mjs'));

function loadChromium() {
    const mod = process.env.PLAYWRIGHT_MODULE ?? 'playwright';
    return require(mod).chromium;
}

function parseArgs(argv) {
    const opts = {
        url: null,
        build: process.env.RUSTWARP_BUILD ?? join(repoRoot, 'web/dist'),
        refUrl: process.env.REFERENCE_URL ?? 'https://turbowarp.org/editor',
        refBuild: process.env.REFERENCE_BUILD ?? null,
        project: null,
        sb3: null,
        runs: 1,
        timeoutMs: 90000,
        headed: process.env.HEADED === '1',
        swiftshader: process.env.SWIFTSHADER === '1',
        jsonOut: null,
        skipRef: false,
    };
    for (const arg of argv) {
        if (arg.startsWith('--url=')) opts.url = arg.slice(6);
        else if (arg.startsWith('--build=')) opts.build = resolve(arg.slice(8));
        else if (arg.startsWith('--ref-url=')) opts.refUrl = arg.slice(10);
        else if (arg.startsWith('--ref-build=')) opts.refBuild = resolve(arg.slice(12));
        else if (arg.startsWith('--project=')) opts.project = arg.slice(10).replace(/^#/, '');
        else if (arg.startsWith('--sb3=')) opts.sb3 = resolve(arg.slice(6));
        else if (arg.startsWith('--runs=')) opts.runs = Math.max(1, Number(arg.slice(7)) || 1);
        else if (arg.startsWith('--timeout=')) opts.timeoutMs = Math.max(5000, Number(arg.slice(10)) || 90000);
        else if (arg.startsWith('--json=')) opts.jsonOut = resolve(arg.slice(7));
        else if (arg === '--headed') opts.headed = true;
        else if (arg === '--swiftshader') opts.swiftshader = true;
        else if (arg === '--skip-ref') opts.skipRef = true;
        else if (arg === '--help' || arg === '-h') {
            console.log([
                'Usage: node tools/perf/bench_load.mjs [options]',
                '  --url=<url>         RustWarp URL (default: serve local web/dist)',
                '  --build=<dir>       Local RustWarp dist directory (default: web/dist)',
                '  --ref-url=<url>     Reference TurboWarp URL (default: https://turbowarp.org/editor)',
                '  --ref-build=<dir>   Local Reference TurboWarp build directory',
                '  --project=<id>      Scratch project ID to load via #<id>',
                '  --sb3=<path>        Local .sb3 file to load after editor boot',
                '  --runs=<n>          Number of iterations per cache mode (default: 1)',
                '  --timeout=<ms>      Per-step timeout in ms (default: 90000)',
                '  --json=<path>       Write full JSON results to path',
                '  --skip-ref          Benchmark RustWarp only',
                '  --headed            Launch headed Chromium',
                '  --swiftshader       Force software WebGL/WebGPU',
            ].join('\n'));
            process.exit(0);
        }
    }
    return opts;
}

function buildTargetUrl(baseUrl, projectId) {
    const url = new URL(baseUrl);
    // `web/index.html` (`/`) is the player-only homepage since PR #102
    // (`web/routing.js`); the editor document is `editor.html`, which Cloudflare Pages
    // serves at the pretty URL `/editor` (308 from `/editor.html`). A `--url=` that
    // already names a page (`/editor`, `editor.html`, `https://turbowarp.org/editor`) is
    // left alone; a bare site root gets the editor route.
    if (!/\.html?$/.test(url.pathname) && !/\/editor\/?$/.test(url.pathname)) {
        const loopback = ['localhost', '127.0.0.1', '::1', '[::1]'].includes(url.hostname);
        // The loopback static server only answers the real file; Pages answers `/editor`.
        url.pathname = loopback ? '/editor.html' : '/editor';
    }
    if (projectId) url.hash = `#${projectId}`;
    return url.href;
}

async function installLoadObservers(page) {
    await page.addInitScript(() => {
        window.__rwBench = {
            navStart: performance.timeOrigin,
            projectLoadedMs: null,
            vmReadyMs: null,
        };
        const hookVm = vm => {
            if (!vm || vm.__rwBenchHooked) return;
            vm.__rwBenchHooked = true;
            window.__rwBench.vmReadyMs = performance.now();
            vm.runtime?.on?.('PROJECT_LOADED', () => {
                window.__rwBench.projectLoadedMs = performance.now();
            });
        };
        let currentVm = window.vm;
        if (currentVm) hookVm(currentVm);
        try {
            Object.defineProperty(window, 'vm', {
                configurable: true,
                get: () => currentVm,
                set(v) {
                    currentVm = v;
                    hookVm(v);
                },
            });
        } catch {
            // Some pages define non-configurable globals; polling fallback handles it.
        }
    });
}

async function waitForEditorReady(page, kind, timeoutMs) {
    if (kind === 'rustwarp') {
        await page.waitForFunction(
            () => Boolean(window.vm?.editingTarget && document.querySelector('#stage')?.offsetWidth > 0),
            null,
            {timeout: timeoutMs},
        );
    } else {
        await page.waitForFunction(
            () => {
                const canvas = document.querySelector('canvas');
                const loading = document.querySelector('[class*="loader_background"]');
                return Boolean(canvas && canvas.offsetWidth > 0 && !loading);
            },
            null,
            {timeout: timeoutMs},
        );
    }
    const ttiMs = await page.evaluate(() => new Promise(resolve => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve(performance.now())));
    }));
    return ttiMs;
}

async function collectPaintAndTransferMetrics(page) {
    return page.evaluate(() => {
        const paints = performance.getEntriesByType('paint');
        const fp = paints.find(e => e.name === 'first-paint')?.startTime ?? null;
        const fcp = paints.find(e => e.name === 'first-contentful-paint')?.startTime ?? null;
        const nav = performance.getEntriesByType('navigation')[0];
        const resources = performance.getEntriesByType('resource');
        let transferBytes = nav?.transferSize ?? 0;
        let decodedBytes = nav?.decodedBodySize ?? 0;
        let networkRequests = 1;
        for (const r of resources) {
            transferBytes += r.transferSize || 0;
            decodedBytes += r.decodedBodySize || 0;
            if ((r.transferSize || 0) > 0) networkRequests++;
        }
        return {
            firstPaintMs: fp === null ? null : +fp.toFixed(1),
            fcpMs: fcp === null ? null : +fcp.toFixed(1),
            domContentLoadedMs: nav ? +nav.domContentLoadedEventEnd.toFixed(1) : null,
            transferKB: +(transferBytes / 1024).toFixed(1),
            decodedKB: +(decodedBytes / 1024).toFixed(1),
            totalRequests: resources.length + 1,
            networkRequests,
            preloadStats: window.__rustwarpPreload?.stats ?? null,
        };
    });
}

async function measureSb3Load(page, kind, sb3Path, timeoutMs) {
    const startMs = await page.evaluate(() => {
        window.__rwBench.sb3DoneMs = null;
        const vm = window.vm;
        if (vm?.runtime?.once) {
            vm.runtime.once('PROJECT_LOADED', () => {
                requestAnimationFrame(() => requestAnimationFrame(() => {
                    window.__rwBench.sb3DoneMs = performance.now();
                }));
            });
        }
        return performance.now();
    });

    if (kind === 'rustwarp') {
        await page.locator('#project-file').setInputFiles(sb3Path);
    } else {
        const fileInput = page.locator('input[type="file"][accept*=".sb3"]').first();
        if (await fileInput.count() > 0) {
            await fileInput.setInputFiles(sb3Path);
        } else {
            return null;
        }
    }

    await page.waitForFunction(() => window.__rwBench.sb3DoneMs !== null, null, {timeout: timeoutMs});
    const endMs = await page.evaluate(() => window.__rwBench.sb3DoneMs);
    return +(endMs - startMs).toFixed(1);
}

async function measureSingleVisit(context, targetUrl, kind, opts) {
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', err => errors.push(String(err)));
    await installLoadObservers(page);

    const wallStart = performance.now();
    await page.goto(targetUrl, {waitUntil: 'domcontentloaded', timeout: opts.timeoutMs});
    const ttiMs = await waitForEditorReady(page, kind, opts.timeoutMs);

    let projectLoadMs = null;
    if (opts.project) {
        if (kind === 'rustwarp') {
            await page.waitForFunction(
                () => window.__rwBench.projectLoadedMs !== null || Boolean(window.vm?.runtime?.targets?.length >= 1),
                null,
                {timeout: opts.timeoutMs},
            );
            projectLoadMs = await page.evaluate(() => window.__rwBench.projectLoadedMs ?? performance.now());
        } else {
            projectLoadMs = ttiMs;
        }
    } else if (opts.sb3) {
        projectLoadMs = await measureSb3Load(page, kind, opts.sb3, opts.timeoutMs);
    } else {
        projectLoadMs = await page.evaluate(() => window.__rwBench.projectLoadedMs) ?? ttiMs;
    }

    const wallTotalMs = performance.now() - wallStart;
    const metrics = await collectPaintAndTransferMetrics(page);
    await page.close();

    return {
        ...metrics,
        ttiMs: +ttiMs.toFixed(1),
        projectLoadMs: projectLoadMs === null ? null : +projectLoadMs.toFixed(1),
        wallTotalMs: +wallTotalMs.toFixed(1),
        errors,
    };
}

function median(values) {
    const valid = values.filter(v => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b);
    if (valid.length === 0) return null;
    const mid = Math.floor(valid.length / 2);
    return valid.length % 2 === 1 ? valid[mid] : +((valid[mid - 1] + valid[mid]) / 2).toFixed(1);
}

function summarizeRuns(runs) {
    const fields = ['firstPaintMs', 'fcpMs', 'ttiMs', 'projectLoadMs', 'transferKB', 'networkRequests'];
    const summary = {};
    for (const field of fields) {
        summary[field] = median(runs.map(r => r[field]));
    }
    summary.errors = runs.flatMap(r => r.errors);
    return summary;
}

async function benchmarkTarget(browser, label, kind, baseUrl, opts) {
    const targetUrl = buildTargetUrl(baseUrl, opts.project);
    const coldRuns = [];
    const warmRuns = [];

    for (let i = 0; i < opts.runs; i++) {
        // Fresh BrowserContext = empty HTTP cache, empty Cache Storage, no Service Worker.
        const context = await browser.newContext({
            viewport: {width: 1280, height: 720},
            deviceScaleFactor: 1,
            locale: 'en-US',
        });
        try {
            const cold = await measureSingleVisit(context, targetUrl, kind, opts);
            coldRuns.push(cold);

            // Give Service Worker / Cache Storage a brief moment to settle before warm reload.
            await new Promise(r => setTimeout(r, 400));

            const warm = await measureSingleVisit(context, targetUrl, kind, opts);
            warmRuns.push(warm);
        } finally {
            await context.close();
        }
    }

    return {
        label,
        url: targetUrl,
        cold: {median: summarizeRuns(coldRuns), runs: coldRuns},
        warm: {median: summarizeRuns(warmRuns), runs: warmRuns},
    };
}

function fmt(val, unit = 'ms') {
    if (val === null || val === undefined) return 'n/a';
    return unit ? `${val} ${unit}` : String(val);
}

function renderMarkdownTable(results) {
    const rows = [
        '| Target | Cache | First Paint | FCP | Time to Interactive | Project Load | Transfer | Net Reqs |',
        '| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |',
    ];
    for (const target of results) {
        for (const [modeName, bucket] of [['Cold', target.cold.median], ['Warm', target.warm.median]]) {
            rows.push(
                `| ${target.label} | ${modeName} | ${fmt(bucket.firstPaintMs)} | ${fmt(bucket.fcpMs)} | ${fmt(bucket.ttiMs)} | ${fmt(bucket.projectLoadMs)} | ${fmt(bucket.transferKB, 'KB')} | ${fmt(bucket.networkRequests, '')} |`,
            );
        }
    }
    return rows.join('\n');
}

async function runWithOptionalStaticSite(url, buildDir, fn) {
    if (url) return fn(url);
    if (!existsSync(buildDir)) {
        throw new Error(`Build directory not found: ${buildDir}. Pass --url=<url> or build web/dist first.`);
    }
    return withStaticSite(buildDir, fn);
}

async function main() {
    const opts = parseArgs(process.argv.slice(2));
    const chromium = loadChromium();
    const gpuArgs = opts.swiftshader
        ? ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--enable-unsafe-webgpu']
        : ['--enable-unsafe-webgpu'];

    const browser = await chromium.launch({
        channel: 'chromium',
        executablePath: process.env.CHROMIUM_PATH,
        headless: !opts.headed,
        args: gpuArgs,
    });

    const results = [];
    try {
        await runWithOptionalStaticSite(opts.url, opts.build, async rwUrl => {
            results.push(await benchmarkTarget(browser, 'RustWarp', 'rustwarp', rwUrl, opts));
        });

        if (!opts.skipRef) {
            const refUrl = opts.refBuild ? null : opts.refUrl;
            await runWithOptionalStaticSite(refUrl, opts.refBuild, async targetRefUrl => {
                results.push(await benchmarkTarget(browser, 'TurboWarp (Ref)', 'turbowarp', targetRefUrl, opts));
            });
        }
    } finally {
        await browser.close();
    }

    const payload = {
        timestamp: new Date().toISOString(),
        project: opts.project,
        sb3: opts.sb3,
        runsPerMode: opts.runs,
        results,
    };

    if (opts.jsonOut) {
        await writeFile(opts.jsonOut, JSON.stringify(payload, null, 2) + '\n', 'utf8');
    }

    console.log(renderMarkdownTable(results));
    console.log('\n--- JSON ---');
    console.log(JSON.stringify(payload, null, 2));
}

main().catch(error => {
    console.error('[bench_load]', error);
    process.exit(1);
});
