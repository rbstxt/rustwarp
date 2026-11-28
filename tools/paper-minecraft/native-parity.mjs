#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-only
//
// Native vs TurboWarp parity for Paper Minecraft (Scratch #10128407).
//
// `crates/rw-app/examples/paper_minecraft.rs` renders the project through the pure-native stack
// (`rw-native-runtime` + `rw-stage-render`) and writes one PNG per stage frame plus `report.json`.
// This script replays the *same* frame-counted sequence in the pinned TurboWarp build in Chromium
// (deterministic.mjs: frozen frame loop, virtual clock, seeded PRNG), then compares:
//
//   * the deterministic frames that exist before world generation touches `pick random`
//     (`01-title`, `02-world-options`) pixel by pixel, with a tolerance for the different
//     rasterizers (resvg + rw-stage-render vs scratch-svg-renderer + WebGL) — a real renderer
//     divergence changes far more pixels than antialiasing does;
//   * the generated world: native `world_generation.level_tiles` must equal TurboWarp's `_Level`
//     length, and the completion state (mode, `Stage Sprite` costume/visibility) must agree.
//
// World *pixels* cannot be compared across the two runs: the generator draws from `pick random`,
// and the native harness (not owned by tools/) cannot be seeded. The deterministic frames carry the
// renderer comparison instead, exactly as the project's title screen does in TurboWarp itself.
//
// Output: `<out>/parity.json`, `<out>/parity.md`, `<out>/turbo-*.png`, `<out>/diff-*.png`.
// Exit code 1 when a hard check fails.
//
// Usage (GitHub Actions only, see .github/workflows/paper-minecraft-native.yml):
//   node tools/paper-minecraft/native-parity.mjs \
//       --native artifacts --url http://127.0.0.1:5174/editor.html#10128407 --out parity

import {mkdir, readFile, writeFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {join} from 'node:path';
import {parseArgs} from 'node:util';

import {
    CLOCK_BASE,
    RNG_SEED,
    STEP_MS,
    installDeterministicEnvironment,
    runScriptedRun,
} from './deterministic.mjs';

const require = createRequire(import.meta.url);
const {chromium} = require(process.env.PLAYWRIGHT_MODULE ?? 'playwright');

// Native rasterization (resvg for SVG costumes, a CPU rasterizer for the stage) is a different
// implementation from TurboWarp's scratch-svg-renderer + WebGL, so this tolerance is deliberately
// wider than the RustWarp-web ↔ TurboWarp one: it must still catch a missing costume, a wrong
// position or a wrong colour, while allowing edge antialiasing to differ.
const NATIVE_FRAME_TOLERANCE = {
    changedFraction: 0.25,
    meanAbsDelta: 20,
    gridFraction: 0.5,
    threshold: 24,
};

const GPU_ARGS = (process.env.E2E_GPU_ARGS ?? [
    '--use-angle=swiftshader',
    '--enable-unsafe-swiftshader',
    '--enable-unsafe-webgpu',
    '--enable-features=Vulkan',
    '--use-vulkan=swiftshader',
    '--use-webgpu-adapter=swiftshader',
    '--ignore-gpu-blocklist',
].join(' ')).split(/\s+/).filter(Boolean);

const VIEWPORT = {width: 1280, height: 720};
const TIMEOUT = Number(process.env.E2E_TIMEOUT_MS ?? 120_000);
const LOAD_TIMEOUT = Number(process.env.E2E_LOAD_TIMEOUT_MS ?? 420_000);

const checks = [];
function check(name, passed, detail = '') {
    checks.push({name, passed, detail: String(detail)});
    console.log(`${passed ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
}

async function frameFromFile(nativeDir, name) {
    const bytes = await readFile(join(nativeDir, name));
    return `data:image/png;base64,${bytes.toString('base64')}`;
}

async function dataUrlBuffer(dataUrl) {
    return Buffer.from(dataUrl.slice(dataUrl.indexOf(',') + 1), 'base64');
}

async function main() {
    const {values} = parseArgs({
        options: {
            native: {type: 'string', default: 'artifacts'},
            url: {type: 'string'},
            out: {type: 'string', default: 'parity'},
        },
    });
    const nativeDir = values.native;
    const outDir = values.out;
    await mkdir(outDir, {recursive: true});

    const report = JSON.parse(await readFile(join(nativeDir, 'report.json'), 'utf8'));
    const nativeFrames = new Map((report.frames ?? []).map(frame => [frame.frame, frame]));

    if (!values.url) {
        check('reference URL provided', false, 'pass --url <turboWarp editor url>');
        return finish(outDir, report, null, {});
    }

    const browser = await chromium.launch({
        channel: 'chromium',
        executablePath: process.env.CHROMIUM_PATH,
        headless: process.env.E2E_HEADED !== '1',
        args: [...GPU_ARGS, '--autoplay-policy=no-user-gesture-required'],
    });
    const reference = {url: values.url};
    let referenceRun = null;
    const diffs = {};
    try {
        const context = await browser.newContext({
            viewport: VIEWPORT,
            locale: 'en-US',
            deviceScaleFactor: 1,
            timezoneId: 'UTC',
            colorScheme: 'light',
            serviceWorkers: 'block',
        });
        const page = await context.newPage();
        page.setDefaultTimeout(TIMEOUT);
        const pageErrors = [];
        const consoleErrors = [];
        page.on('pageerror', error => pageErrors.push(error.message));
        page.on('console', message => {
            if (message.type() === 'error') consoleErrors.push(message.text());
        });
        await page.addInitScript(installDeterministicEnvironment, {
            seed: RNG_SEED,
            stepMs: STEP_MS,
            clockBase: CLOCK_BASE,
        });
        await page.goto(values.url, {waitUntil: 'domcontentloaded', timeout: TIMEOUT});

        referenceRun = await runScriptedRun(page, {
            timeout: LOAD_TIMEOUT,
            label: 'turbowarp',
            stopAfter: 'world',
        });
        reference.pageErrors = pageErrors.slice(0, 8);
        reference.consoleErrors = consoleErrors.slice(0, 8);
        reference.steps = referenceRun.steps;
        reference.generation = referenceRun.generation;
        reference.state = referenceRun.checkpoints.world?.state ?? null;

        const title = referenceRun.checkpoints.title;
        const options = referenceRun.checkpoints['world-options'];
        check('reference: TurboWarp completed the scripted sequence',
            Boolean(title) && Boolean(options) && Boolean(referenceRun.checkpoints.world),
            `${Object.keys(referenceRun.checkpoints).length} checkpoints, ` +
            `${referenceRun.assets.costumes} costumes, ${referenceRun.assets.withSkin} skinned`);

        if (title && options) {
            for (const [name, checkpoint] of [['title', title], ['world-options', options]]) {
                await writeFile(join(outDir, `turbo-${name}.png`), await dataUrlBuffer(checkpoint.dataUrl));
            }

            // Pixel comparison, done in the page that already has the deterministic helpers.
            const pairs = [
                {name: 'title', native: '01-title.png', checkpoint: title},
                {name: 'world-options', native: '02-world-options.png', checkpoint: options},
            ];
            for (const pair of pairs) {
                const nativeUrl = await frameFromFile(nativeDir, pair.native).catch(error => {
                    check(`frame ${pair.native} exists`, false, String(error?.message ?? error));
                    return null;
                });
                if (!nativeUrl) continue;
                const diff = await page.evaluate(
                    ({a, b, threshold}) => window.__pmDet.diff(a, b, {threshold}),
                    {a: nativeUrl, b: pair.checkpoint.dataUrl, threshold: NATIVE_FRAME_TOLERANCE.threshold},
                );
                if (diff.heatmap) {
                    await writeFile(join(outDir, `diff-${pair.name}.png`), await dataUrlBuffer(diff.heatmap));
                    delete diff.heatmap;
                }
                diffs[pair.name] = diff;
                const nativeRecord = nativeFrames.get(pair.name === 'title' ? '01-title' : '02-world-options');
                const tolerance = NATIVE_FRAME_TOLERANCE;
                if (!diff.comparable) {
                    check(`${pair.name}: native and TurboWarp frames are the same size`, false, diff.reason ?? 'not comparable');
                    continue;
                }
                check(`${pair.name}: native and TurboWarp frames are 480x360`,
                    diff.width === 480 && diff.height === 360,
                    `${diff.width}x${diff.height}`);
                check(`${pair.name}: native frame matches TurboWarp`,
                    diff.fraction <= tolerance.changedFraction &&
                    diff.meanAbsDelta <= tolerance.meanAbsDelta &&
                    diff.gridFraction <= tolerance.gridFraction,
                    `${(diff.fraction * 100).toFixed(2)}% pixels differ (tol ${tolerance.changedFraction * 100}%), ` +
                    `mean |Δ| ${diff.meanAbsDelta.toFixed(2)} (tol ${tolerance.meanAbsDelta}), ` +
                    `grid ${(diff.gridFraction * 100).toFixed(1)}% (tol ${tolerance.gridFraction * 100}%), ` +
                    `native ${nativeRecord?.non_white_pixels ?? '?'} non-white px / ${nativeRecord?.distinct_colors ?? '?'} colours`);
            }
        }

        const worldCheckpoint = referenceRun.checkpoints.world;
        const nativeWorld = report.world_generation ?? {};
        const nativeLevel = Number(nativeWorld.level_tiles);
        const referenceLevel = worldCheckpoint?.state?.stage?.levelLength ?? -1;
        check('world: native tile count matches TurboWarp `_Level` length',
            nativeLevel > 0 && nativeLevel === referenceLevel,
            `native ${nativeLevel}, TurboWarp ${referenceLevel}`);
        const referenceSprite = worldCheckpoint?.state?.sprites?.StageSprite;
        const nativeProgress = (nativeWorld.progress ?? []).slice(-1)[0] ?? null;
        check('world: both builds finish with `Stage Sprite` hidden on `backdrop1`',
            referenceSprite?.visible === false && referenceSprite?.costume === 'backdrop1' &&
            nativeProgress?.stage_sprite?.visible === false &&
            nativeProgress?.stage_sprite?.costume === 'backdrop1',
            JSON.stringify({turbo: referenceSprite, native: nativeProgress?.stage_sprite ?? null}));
        check('world: both builds report the same gameplay mode',
            Boolean(nativeProgress) && nativeProgress.mode === worldCheckpoint?.state?.stage?.mode,
            JSON.stringify({native: nativeProgress?.mode ?? null, turbo: worldCheckpoint?.state?.stage?.mode ?? null}));
    } catch (error) {
        check('native parity harness completed without throwing', false, String(error?.stack ?? error));
    } finally {
        await browser.close().catch(() => {});
    }

    return finish(outDir, report, referenceRun, {reference, diffs});
}

async function finish(outDir, report, referenceRun, extra) {
    const {reference = {}, diffs = {}} = extra;
    const failed = checks.filter(item => !item.passed);
    const parity = {
        generated_at: new Date().toISOString(),
        project: report?.metadata?.project_id ?? '10128407',
        seed: RNG_SEED,
        tolerances: NATIVE_FRAME_TOLERANCE,
        checks,
        diffs,
        reference: {
            url: reference.url ?? null,
            steps: reference.steps ?? null,
            generation: reference.generation ?? null,
            pageErrors: reference.pageErrors ?? [],
            consoleErrors: reference.consoleErrors ?? [],
            state: reference.state ?? null,
        },
        native: {
            load: report?.load ?? null,
            world_generation: report?.world_generation ?? null,
            new_game_click: report?.new_game_click ?? null,
        },
    };
    await writeFile(join(outDir, 'parity.json'), JSON.stringify(parity, null, 2) + '\n');
    const markdown = [
        '# Paper Minecraft native ↔ TurboWarp parity',
        '',
        `- seed: \`${RNG_SEED}\`, steps: ${reference.steps ? Object.values(reference.steps).pop() : 'n/a'}`,
        `- reference: ${reference.url ?? 'n/a'}`,
        '',
        '| check | result | detail |',
        '| --- | --- | --- |',
        ...checks.map(item => `| ${item.name} | ${item.passed ? 'PASS' : 'FAIL'} | ${(item.detail ?? '').replace(/\|/g, '\\|').slice(0, 300)} |`),
        '',
    ].join('\n');
    await writeFile(join(outDir, 'parity.md'), markdown + '\n');
    if (process.env.GITHUB_STEP_SUMMARY) {
        await writeFile(process.env.GITHUB_STEP_SUMMARY, markdown + '\n', {flag: 'a'}).catch(() => {});
    }
    console.log(markdown);
    if (failed.length > 0) {
        console.error(`${failed.length} parity check(s) failed`);
        process.exitCode = 1;
    }
    return parity;
}

await main();
