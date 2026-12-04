// SPDX-License-Identifier: GPL-3.0-only
import {createHash} from 'node:crypto';
import {mkdir, readFile, writeFile} from 'node:fs/promises';
import {arch, cpus, platform, release} from 'node:os';
import {join, resolve} from 'node:path';
import {parseArgs} from 'node:util';
import {PNG} from 'pngjs';
import {launchBrowser, out, root, scenarios, settle, viewport, writeJson} from './common.mjs';
import {disabledAddons, withReference} from './reference-source.mjs';
import {withStaticSite} from './static-site.mjs';

const {values} = parseArgs({options: {
    samples: {type: 'string', default: '20'},
    out: {type: 'string', default: join(out, 'costume-latency')}
}});
const samples = Number(values.samples);
if (!Number.isInteger(samples) || samples < 1) throw new Error('--samples must be a positive integer');
if (process.env.REFERENCE_URL) throw new Error('This benchmark requires the pinned local TurboWarp build.');

const output = resolve(values.out);
const build = resolve(process.env.RUSTWARP_BUILD ?? join(root, '../../web/dist'));
const fixture = await readFile(join(root, 'fixtures', 'costume-latency.sb3'));
const addons = JSON.parse(await readFile(join(root, '../../web/addons/manifests.json'), 'utf8'));
const storage = {...disabledAddons, ...Object.fromEntries(addons.addons
    .filter(addon => addon.enabledByDefault).map(addon => [addon.id, {enabled: false}]))};

// Both editors receive the same CSS coordinates, derived from the canonical costume scenario.
const canvas = scenarios.find(scenario => scenario.name === 'costumes-vector')
    .regions.find(region => region.id === 'canvas').bounds;
const x = Math.floor((canvas[0] + canvas[2]) / 2);
const y = Math.floor((canvas[1] + canvas[3]) / 2);
const drawing = {x: x + 72, y: y + 125, startX: x - 72};
const clip = {x: x - 120, y: y - 155, width: 240, height: 335, scale: 1};
const strokeClip = {x: x - 20, y: drawing.y - 8, width: 40, height: 16, scale: 1};
const zoomButton = {x: 744, y: 655}; // Zoom In in reference/costumes-vector/layout.json.
const gestures = {
    pan: {type: 'mouseWheel', x, y, deltaX: 0, deltaY: 48},
    zoom: {type: 'mouseReleased', ...zoomButton, button: 'left', clickCount: 1},
    draw: {type: 'mouseMoved', x: drawing.x, y: drawing.y, buttons: 1}
};

async function capture(session, region) {
    const {data} = await session.send('Page.captureScreenshot', {format: 'png', clip: region, fromSurface: true});
    return {receivedAt: performance.now(), png: Buffer.from(data, 'base64')};
}

function marker({data, width}) {
    let count = 0;
    let totalY = 0;
    for (let i = 0; i < data.length; i += 4) {
        // The only green shape in the fixture. Ignore antialiased edge pixels.
        if (data[i] < 30 && Math.abs(data[i + 1] - 184) < 18 && Math.abs(data[i + 2] - 121) < 18) {
            count++;
            totalY += Math.floor(i / 4 / width);
        }
    }
    return {count, y: count ? totalY / count : null};
}

function strokeColumns(before, after) {
    const changed = new Set();
    for (let i = 0; i < before.data.length; i += 4) {
        if ([0, 1, 2].some(channel => Math.abs(before.data[i + channel] - after.data[i + channel]) > 32)) {
            changed.add(i / 4 % before.width);
        }
    }
    return changed.size;
}

function outcome(name, before, after) {
    if (name === 'draw') {
        const columns = strokeColumns(before, after);
        return {changed: columns >= before.width * 0.8, strokeColumns: columns};
    }
    const from = marker(before);
    const to = marker(after);
    const areaRatio = to.count / from.count;
    const shiftY = to.y === null ? null : to.y - from.y;
    const changed = name === 'pan'
        ? Math.abs(shiftY + 48) <= 4 && areaRatio > 0.9 && areaRatio < 1.1
        : areaRatio > 2.05 && areaRatio < 2.45;
    return {changed, from, to, areaRatio, shiftY};
}

async function waitForMarker(session) {
    const deadline = performance.now() + 10000;
    do {
        const frame = await capture(session, clip);
        if (marker(PNG.sync.read(frame.png)).count >= 50) return;
        await new Promise(resolve => setTimeout(resolve, 100));
    } while (performance.now() < deadline);
    throw new Error('Fixture marker never appeared in the costume editor.');
}

async function measure(browser, editor, address, name, evidence) {
    const context = await browser.newContext({
        viewport, deviceScaleFactor: 1, locale: 'en', timezoneId: 'UTC',
        colorScheme: 'light', serviceWorkers: 'block'
    });
    const page = await context.newPage();
    const session = await context.newCDPSession(page);
    const entry = new URL(address);
    const project = new URL('/costume-latency.sb3', entry);
    entry.searchParams.set('project_url', project.href);
    entry.searchParams.set('lang', 'en');
    const pageErrors = new Set();
    page.on('pageerror', error => pageErrors.add(error.message));
    page.on('console', message => {
        if (message.type() === 'error') pageErrors.add(message.text());
    });

    try {
        await page.route('**/*', route => {
            const url = new URL(route.request().url());
            if (url.href === project.href) return route.fulfill({
                body: fixture, contentType: 'application/octet-stream'
            });
            if (url.origin === entry.origin) return route.continue();
            return route.abort();
        });
        await page.addInitScript(addons => {
            localStorage.setItem('tw:language', 'en');
            localStorage.setItem('tw:addons', JSON.stringify(addons));
        }, storage);
        await Promise.all([
            page.waitForResponse(project.href, {timeout: 20000}),
            page.goto(entry.href, {waitUntil: 'domcontentloaded', timeout: 20000})
        ]);
        if (editor === 'TurboWarp') {
            await page.locator('[class*="loader_background_"]').first().waitFor({state: 'hidden'});
            await page.getByRole('tab', {name: 'Costumes'}).click();
            await page.locator('canvas[class*="paper-canvas_paper-canvas_"]').waitFor();
        } else {
            // RustWarp draws its tabs on the egui canvas. Use the center of Costumes
            // in reference/costumes-vector/layout.json once the project is installed.
            await page.waitForFunction(() =>
                window.vm?.runtime?.targets.some(target => target.getName() === 'Latency fixture'));
            await settle(page);
            await page.mouse.click(161, 74);
        }
        await waitForMarker(session);
        // Reset then zoom in once to 1.0. The button centers come from
        // reference/costumes-vector/layout.json. At reset zoom, pan is clamped.
        await page.mouse.click(713, 655);
        await page.mouse.click(zoomButton.x, zoomButton.y);
        await settle(page);
        const initialMarker = marker(PNG.sync.read((await capture(session, clip)).png));
        // The 31 × 21 SVG marker spans 62 × 42 CSS pixels at editor zoom 1.
        if (Math.abs(initialMarker.count / (62 * 42) - 1) > 0.1) {
            throw new Error(`Unexpected marker at starting zoom: ${JSON.stringify(initialMarker)}`);
        }
        if (name === 'draw') {
            // Center of Brush in reference/costumes-vector/layout.json.
            await page.mouse.click(188, 308);
            await page.mouse.move(drawing.startX, drawing.y);
            await page.mouse.down();
        } else {
            await page.mouse.move(gestures[name].x, gestures[name].y);
            if (name === 'zoom') await page.mouse.down();
        }
        await settle(page);

        const region = name === 'draw' ? strokeClip : clip;
        const baseline = await capture(session, region);
        const before = PNG.sync.read(baseline.png);
        const controlStarted = performance.now();
        const controlFrame = await capture(session, region);
        const control = PNG.sync.read(controlFrame.png);
        if (!before.data.equals(control.data)) throw new Error('Canvas changed during the no-input control.');
        if (evidence) await writeFile(join(output, evidence + '-before.png'), baseline.png);

        const input = gestures[name];
        await page.evaluate(type => {
            window.latencyInput = null;
            window.addEventListener(type, event => {
                window.latencyInput = {
                    trusted: event.isTrusted, x: event.clientX, y: event.clientY, button: event.button,
                    ctrl: event.ctrlKey, buttons: event.buttons,
                    deltaX: event.deltaX, deltaY: event.deltaY, deltaMode: event.deltaMode
                };
            }, {capture: true, passive: true, once: true});
        }, {pan: 'wheel', zoom: 'mouseup', draw: 'mousemove'}[name]);

        const start = performance.now();
        await session.send('Input.dispatchMouseEvent', input);
        const dispatchMs = performance.now() - start;
        const probes = [];
        let result;
        let frame;
        do {
            const requestedMs = performance.now() - start;
            frame = await capture(session, region);
            const observedMs = frame.receivedAt - start;
            result = outcome(name, before, PNG.sync.read(frame.png));
            probes.push({requestedMs, observedMs, ...result});
        } while (!result.changed && performance.now() - start < 2000);

        if (evidence || !result.changed) {
            await writeFile(join(output, (evidence ?? editor + '-' + name) + '-observed.png'), frame.png);
        }
        const delivered = await page.evaluate(() => window.latencyInput);
        const expected = {
            pan: {ctrl: false, deltaMode: 0, deltaX: input.deltaX, deltaY: input.deltaY},
            zoom: {button: 0, buttons: 0},
            draw: {buttons: 1}
        }[name];
        const matches = delivered?.trusted && delivered.x === input.x && delivered.y === input.y &&
            Object.entries(expected).every(([key, value]) => delivered[key] === value);
        if (!matches) throw new Error(`Unexpected input: ${JSON.stringify(delivered)}`);
        if (!result.changed) throw new Error(`No expected canvas change: ${JSON.stringify(result)}`);

        if (name === 'draw') {
            await page.mouse.up();
            await page.mouse.move(1279, 719);
            await settle(page);
            const committed = await capture(session, region);
            if (!outcome(name, before, PNG.sync.read(committed.png)).changed) {
                throw new Error('Stroke disappeared after release.');
            }
            if (evidence) await writeFile(join(output, evidence + '-committed.png'), committed.png);
        }
        return {
            observedMs: frame.receivedAt - start, dispatchMs,
            controlCaptureMs: controlFrame.receivedAt - controlStarted, initialMarker, delivered, probes
        };
    } catch (error) {
        await page.screenshot({path: join(output, editor + '-' + name + '-failed.png'), timeout: 3000})
            .catch(() => {});
        throw new Error([`${editor} ${name}: ${error.message}`, ...pageErrors].join('\n'));
    } finally {
        await context.close();
    }
}

function percentiles(values) {
    const sorted = [...values].sort((a, b) => a - b);
    const rank = p => sorted[Math.ceil(p * sorted.length) - 1];
    return {p50: rank(0.5), p95: rank(0.95)};
}

await mkdir(output, {recursive: true});
const report = {
    status: 'incomplete', samplesPerGesture: samples, warmupsPerEditorPerGesture: 2,
    viewport, dpr: 1, locale: 'en', clip, strokeClip, gestures,
    fixture: {name: 'costume-latency.sb3', sha256: createHash('sha256').update(fixture).digest('hex')},
    host: {platform: platform(), release: release(), arch: arch(), cpu: cpus()[0]?.model, node: process.version},
    trials: []
};
const lines = ['## Costume editor browser latency', '',
    'Milliseconds from CDP input dispatch to receipt of the first screenshot showing the expected change.',
    'Values include browser automation, capture and transfer time. Lower is better for this measurement.', ''];
try {
    report.rustwarpSha = (await readFile(join(build, 'build-sha.txt'), 'utf8')).trim();
    if (!/^[0-9a-f]{40}$/.test(report.rustwarpSha)) throw new Error('Missing RustWarp build SHA.');
    await withReference(async (reference, provenance) => {
        report.reference = provenance;
        await withStaticSite(build, async address => {
            const browser = await launchBrowser();
            try {
                const cdp = await browser.newBrowserCDPSession();
                report.browser = await cdp.send('Browser.getVersion');
                report.gpu = (await cdp.send('SystemInfo.getInfo')).gpu;
                const editors = [['RustWarp', new URL('editor.html', address).href], ['TurboWarp', reference]];
                for (let round = -2; round < samples; round++) {
                    for (const gesture of Object.keys(gestures)) {
                        const order = round % 2 === 0 ? editors : editors.toReversed();
                        for (const [editor, url] of order) {
                            const evidence = round === 0 ? editor + '-' + gesture : null;
                            const result = await measure(browser, editor, url, gesture, evidence);
                            report.trials.push({round, warmup: round < 0, editor, gesture, ...result});
                            console.log(`${round} ${editor} ${gesture} ${result.observedMs.toFixed(1)} ms`);
                        }
                    }
                }
            } finally {
                await browser.close();
            }
        });
    });
    report.status = 'complete';
    report.summary = {};
    lines.push(`RustWarp \`${report.rustwarpSha}\` · TurboWarp \`${report.reference.commit}\` · ${samples} pairs per gesture.`, '',
        '| Gesture | RustWarp p50 / p95 | TurboWarp p50 / p95 | Paired p50 difference (RustWarp minus TurboWarp) |',
        '| --- | ---: | ---: | ---: |');
    for (const gesture of Object.keys(gestures)) {
        const times = editor => report.trials.filter(trial => !trial.warmup && trial.gesture === gesture &&
            trial.editor === editor).map(trial => trial.observedMs);
        const rw = times('RustWarp');
        const tw = times('TurboWarp');
        const rustwarp = percentiles(rw);
        const turbowarp = percentiles(tw);
        const pairedDifference = percentiles(rw.map((ms, i) => ms - tw[i]));
        report.summary[gesture] = {rustwarp, turbowarp, pairedDifference};
        const format = ({p50, p95}) => `${p50.toFixed(1)} / ${p95.toFixed(1)}`;
        lines.push(`| ${gesture} | ${format(rustwarp)} | ${format(turbowarp)} | ${pairedDifference.p50.toFixed(1)} |`);
    }
} catch (error) {
    report.error = error.message;
    lines.push('Comparison incomplete. See report.json and failure screenshots for details.');
    console.error(error);
    process.exitCode = 1;
} finally {
    await writeJson(join(output, 'report.json'), report);
    await writeFile(join(output, 'summary.md'), lines.join('\n') + '\n');
}
