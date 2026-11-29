import {readFile} from 'node:fs/promises';
import {basename, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createRequire} from 'node:module';

const root = fileURLToPath(new URL('.', import.meta.url));
const repoRoot = join(root, '../..');
const require = createRequire(join(repoRoot, 'tools/pixeldiff/package.json'));
const {chromium} = require('playwright');
const {withStaticSite} = await import(join(repoRoot, 'tools/pixeldiff/static-site.mjs'));

const ARCHIVE_DIR = '/Users/dia/Documents/1nfz Archives';
const DEFAULT_FILES = [
    '4th _ Intro _ GalakU w_Koba,YanGoose _ 2D ENTRY (3).sb3',
    'nox.sb3',
    'tis.sb3',
];

const args = process.argv.slice(2);
const files = args.length ? args : DEFAULT_FILES.map(f => join(ARCHIVE_DIR, f));
const buildDir = process.env.RUSTWARP_BUILD ?? join(repoRoot, 'web/dist');

async function measureFrames(page, durationMs, stepSource) {
    return page.evaluate(async ({durationMs, stepSource}) => {
        const step = new Function('t', 'frame', stepSource);
        const times = [];
        let last = performance.now();
        const start = last;
        let frame = 0;
        return new Promise(resolve => {
            function tick(now) {
                const dt = now - last;
                if (frame > 0) times.push(dt);
                last = now;
                frame++;
                step(now - start, frame);
                if (now - start < durationMs) {
                    requestAnimationFrame(tick);
                } else {
                    times.sort((a, b) => a - b);
                    const sum = times.reduce((a, b) => a + b, 0);
                    const pct = p => times[Math.min(times.length - 1, Math.floor(times.length * p))] ?? 0;
                    resolve({
                        frames: times.length,
                        avgMs: +(times.length ? sum / times.length : 0).toFixed(2),
                        fps: +(sum > 0 ? (times.length * 1000) / sum : 0).toFixed(1),
                        p50Ms: +pct(0.5).toFixed(2),
                        p95Ms: +pct(0.95).toFixed(2),
                        p99Ms: +pct(0.99).toFixed(2),
                        maxMs: +(times[times.length - 1] ?? 0).toFixed(2),
                    });
                }
            }
            requestAnimationFrame(tick);
        });
    }, {durationMs, stepSource});
}

await withStaticSite(buildDir, async url => {
    const headless = process.env.HEADED !== '1';
    const browser = await chromium.launch({
        channel: 'chromium',
        headless,
        args: [
            '--enable-unsafe-webgpu',
            ...(process.env.SWIFTSHADER === '1' ? ['--enable-unsafe-swiftshader'] : ['--use-gl=angle', '--use-angle=metal']),
        ],
    });
    try {
        for (const filePath of files) {
            const name = basename(filePath);
            const buf = await readFile(filePath);
            const context = await browser.newContext({
                viewport: {width: 1280, height: 720},
                deviceScaleFactor: 1,
                locale: 'en',
            });
            const page = await context.newPage();
            const errors = [];
            page.on('pageerror', e => errors.push(String(e)));

            const t0 = performance.now();
            // `web/index.html` (`/`) is the player-only homepage since PR #102
            // (`web/routing.js`); this bench drives the editor (workspace zoom/pan,
            // costume list scroll), so it loads `editor.html`.
            await page.goto(new URL('editor.html', url).href, {waitUntil: 'domcontentloaded', timeout: 30000});
            await page.waitForFunction(
                () => Boolean(window.vm && window.rustwarpHost && window.vm.runtime.targets.length >= 2),
                null,
                {timeout: 30000},
            );
            // Let initial default project settle completely
            await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
            const bootMs = performance.now() - t0;

            const gpuInfo = await page.evaluate(async () => {
                const adapter = navigator.gpu ? await navigator.gpu.requestAdapter() : null;
                return {
                    hasWebGPU: Boolean(adapter),
                    adapterInfo: adapter?.info ? {
                        vendor: adapter.info.vendor,
                        architecture: adapter.info.architecture,
                    } : null,
                };
            });

            // Instrument VM + bridge
            await page.evaluate(() => {
                const marks = {start: performance.now(), phases: {}};
                const origPoll = window.rustwarpHost.poll.bind(window.rustwarpHost);
                const origPollBinary = window.rustwarpHost.pollBinary?.bind(window.rustwarpHost);
                let workspaceUpdateEvents = 0;
                let targetsUpdateEvents = 0;
                let maxPollBytes = 0;
                let totalPollBytes = 0;
                let maxBinaryBytes = 0;
                let totalBinaryBytes = 0;
                let thumbnailRequests = 0;
                const origSend = window.rustwarpHost.send.bind(window.rustwarpHost);
                window.rustwarpHost.send = json => {
                    if (typeof json === 'string' && json.includes('getCostumeThumbnail')) thumbnailRequests++;
                    return origSend(json);
                };
                window.rustwarpHost.poll = () => {
                    const out = origPoll();
                    if (out.length > 2) totalPollBytes += out.length;
                    if (out.length > maxPollBytes) maxPollBytes = out.length;
                    if (out.includes('"workspaceUpdate"')) {
                        workspaceUpdateEvents++;
                    }
                    if (out.includes('"targetsUpdate"')) {
                        targetsUpdateEvents++;
                    }
                    return out;
                };
                if (origPollBinary) {
                    window.rustwarpHost.pollBinary = () => {
                        const out = origPollBinary();
                        if (out && out.byteLength > 0) {
                            totalBinaryBytes += out.byteLength;
                            if (out.byteLength > maxBinaryBytes) maxBinaryBytes = out.byteLength;
                        }
                        return out;
                    };
                }
                const origDeserialize = window.vm.deserializeProject.bind(window.vm);
                window.vm.deserializeProject = async (...a) => {
                    const s = performance.now();
                    marks.phases.parseValidateMs = +(s - marks.start).toFixed(1);
                    const res = await origDeserialize(...a);
                    marks.phases.deserializeMs = +(performance.now() - s).toFixed(1);
                    return res;
                };
                const origEmitWs = window.vm.emitWorkspaceUpdate.bind(window.vm);
                window.vm.emitWorkspaceUpdate = (...a) => {
                    const s = performance.now();
                    const res = origEmitWs(...a);
                    marks.phases.lastEmitWorkspaceUpdateMs = +(performance.now() - s).toFixed(1);
                    return res;
                };
                window.__benchMarks = marks;
                window.__benchCounts = () => ({
                    workspaceUpdateEvents,
                    targetsUpdateEvents,
                    maxPollBytes,
                    totalPollBytes,
                    maxBinaryBytes,
                    totalBinaryBytes,
                    thumbnailRequests,
                });
            });

            const loadedPromise = page.evaluate(() => new Promise(resolve => {
                const onLoaded = () => {
                    window.vm.runtime.off('PROJECT_LOADED', onLoaded);
                    const vmDone = performance.now();
                    requestAnimationFrame(() => requestAnimationFrame(() => {
                        resolve({
                            vmDoneMs: +(vmDone - window.__benchMarks.start).toFixed(1),
                            firstPaintMs: +(performance.now() - window.__benchMarks.start).toFixed(1),
                            phases: window.__benchMarks.phases,
                        });
                    }));
                };
                window.vm.runtime.on('PROJECT_LOADED', onLoaded);
            }));

            const tLoadStart = performance.now();
            await page.locator('#project-file').setInputFiles(filePath);
            const loadRes = await loadedPromise;
            const totalLoadMs = performance.now() - tLoadStart;

            // Find heaviest sprite & switch to it
            const spriteInfo = await page.evaluate(async () => {
                const targets = window.vm.runtime.targets.filter(t => t.isOriginal);
                let heaviest = targets[0];
                let maxBlocks = 0;
                for (const t of targets) {
                    const n = Object.keys(t.blocks._blocks).length;
                    if (n > maxBlocks) {
                        maxBlocks = n;
                        heaviest = t;
                    }
                }
                const alreadyEditing = window.vm.editingTarget?.id === heaviest.id;
                const tSwitch = performance.now();
                if (!alreadyEditing) {
                    window.vm.setEditingTarget(heaviest.id);
                    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
                }
                const switchMs = performance.now() - tSwitch;
                // Measure cached switch-back (Stage -> heaviest sprite) to exercise the LRU layout cache.
                const stage = targets.find(t => t.isStage);
                let switchBackMs = 0;
                if (stage && stage.id !== heaviest.id) {
                    window.vm.setEditingTarget(stage.id);
                    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
                    const tBack = performance.now();
                    window.vm.setEditingTarget(heaviest.id);
                    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
                    switchBackMs = performance.now() - tBack;
                }
                return {
                    name: heaviest.getName(),
                    blocks: maxBlocks,
                    costumes: heaviest.getCostumes().length,
                    alreadyEditing,
                    switchMs: +switchMs.toFixed(1),
                    switchBackMs: +switchBackMs.toFixed(1),
                    emitWsMs: window.__benchMarks.phases.lastEmitWorkspaceUpdateMs ?? 0,
                };
            });

            await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(r)))));

            // Click zoom reset button (center workspace) then zoom ALL the way out (14 steps)
            // Workspace rect at 1280x720: left=310, top=92, right=782, bottom=720
            // Zoom reset button is at bottom-right of workspace: x=782-59+18=741, y=720-59+18=679
            await page.mouse.click(741, 679);
            await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));

            await page.mouse.move(550, 380);
            for (let i = 0; i < 14; i++) {
                await page.evaluate(() => {
                    const canvas = document.getElementById('rustwarp-canvas');
                    canvas.dispatchEvent(new WheelEvent('wheel', {
                        clientX: 550, clientY: 380, deltaY: 120, ctrlKey: true, bubbles: true, cancelable: true,
                    }));
                });
                await page.evaluate(() => new Promise(r => requestAnimationFrame(r)));
            }

            // Benchmark 1: Zoomed-out continuous wheel scrolling (panning) for 1500ms
            const panZoomOut = await measureFrames(page, 1500, `
                const canvas = document.getElementById('rustwarp-canvas');
                const dx = Math.cos(t * 0.005) * 45;
                const dy = Math.sin(t * 0.004) * 45;
                canvas.dispatchEvent(new WheelEvent('wheel', {
                    clientX: 550, clientY: 380, deltaX: dx, deltaY: dy, bubbles: true, cancelable: true,
                }));
            `);

            // Benchmark 2: Continuous zoom in/out for 1200ms
            const zoomStress = await measureFrames(page, 1200, `
                const canvas = document.getElementById('rustwarp-canvas');
                const dir = (frame % 40) < 20 ? -80 : 80;
                canvas.dispatchEvent(new WheelEvent('wheel', {
                    clientX: 550, clientY: 380, deltaY: dir, ctrlKey: true, bubbles: true, cancelable: true,
                }));
            `);

            // Benchmark 3: Switch to Costumes tab (x=130, y=70) and scroll costume list (x=75, y=350)
            const tCostumesTab = performance.now();
            await page.mouse.click(130, 70);
            await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
            const costumesTabMs = +(performance.now() - tCostumesTab).toFixed(1);

            await page.mouse.move(75, 350);
            const costumesScroll = await measureFrames(page, 1000, `
                const canvas = document.getElementById('rustwarp-canvas');
                canvas.dispatchEvent(new WheelEvent('wheel', {
                    clientX: 75, clientY: 350, deltaY: 180, bubbles: true, cancelable: true,
                }));
            `);

            const counts = await page.evaluate(() => window.__benchCounts());

            console.log(JSON.stringify({
                file: name,
                sizeMB: +(buf.length / 1024 / 1024).toFixed(2),
                gpu: gpuInfo,
                bootMs: +bootMs.toFixed(1),
                load: {
                    totalWallMs: +totalLoadMs.toFixed(1),
                    ...loadRes,
                },
                heaviestSprite: spriteInfo,
                bridge: counts,
                panZoomOut,
                zoomStress,
                costumesTabMs,
                costumesScroll,
                errors,
            }, null, 2));

            await context.close();
        }
    } finally {
        await browser.close();
    }
});
