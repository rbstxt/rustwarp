import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createRequire} from 'node:module';

const require = createRequire(import.meta.url);
const {chromium} = require(process.env.PLAYWRIGHT_MODULE ?? '../../tools/pixeldiff/node_modules/playwright');
const site = process.env.RUSTWARP_URL ?? 'http://127.0.0.1:5173/';
const fixture = path => readFile(new URL(path, import.meta.url));
const [svg, wav, project] = await Promise.all([
    fixture('../default-project/dango-cat.svg'),
    fixture('../../tools/pixeldiff/fixtures/Pixel tone.wav'),
    fixture('../default-project/project.json'),
]);
const Costume = {
    name: 'Smoke costume', dataFormat: 'svg', bitmapResolution: 1, rotationCenterX: 30, rotationCenterY: 58,
};
const sound = {name: 'Smoke sound', md5: 'c04ebf21e5e19342fa1535e4efcdb43b.wav'};
const sprite = JSON.parse(await fixture('../../crates/rw-gui/src/modals/data/sprites.json'))[0];
const svgText = svg.toString();
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jMioAAAAASUVORK5CYII=', 'base64');

const browser = await chromium.launch({
    channel: 'chromium',
    executablePath: process.env.CHROMIUM_PATH,
    headless: process.env.SMOKE_HEADLESS !== '0',
    // CI overrides the GPU flags (no hardware GPU on hosted runners); media flags always apply.
    args: [
        ...(process.env.SMOKE_GPU_ARGS?.split(/\s+/).filter(Boolean) ?? ['--enable-unsafe-swiftshader', '--enable-unsafe-webgpu']),
        '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream',
    ],
});
try {
    const page = await browser.newPage({
        viewport: {width: 1280, height: 720},
        locale: 'en-US',
        permissions: ['microphone'],
    });
    // CI runners compile the 18 MB wasm on software WebGL, so they need a longer boot window.
    page.setDefaultTimeout(Number(process.env.SMOKE_TIMEOUT_MS ?? 10000));
    const exceptions = [];
    page.on('pageerror', error => exceptions.push(error.message));
    if (process.env.SMOKE_LOG_CONSOLE) {
        page.on('console', message => console.log(`[page:${message.type()}] ${message.text()}`));
        page.on('pageerror', error => console.log(`[pageerror] ${error.stack ?? error.message}`));
    }

    // Keep the smoke test independent of Scratch's asset CDN.
    await page.route('https://assets.scratch.mit.edu/**', async route => {
        const url = route.request().url();
        const options = [
            ['.svg/', 'image/svg+xml', svg],
            ['.wav/', 'audio/wav', wav],
            ['.mp3/', 'audio/wav', wav],
        ].find(([extension]) => url.includes(extension)) ?? ['', 'image/png', png];
        await route.fulfill({contentType: options[1], body: options[2],
            headers: {'access-control-allow-origin': '*'}});
    });
    await page.route('https://projects.scratch.mit.edu/**', route => route.fulfill({
        contentType: 'application/json', body: project, headers: {'access-control-allow-origin': '*'},
    }));

    await page.addInitScript(() => {
        window.testEvents = [];
        window.testOpenUrls = [];
        const open = window.open;
        window.open = (url, ...args) => {
            window.testOpenUrls.push(String(url));
            if (new URL(url, location.href).origin === location.origin) return open(url, ...args);
            return null;
        };
        Object.defineProperty(window, 'rustwarpHost', {configurable: true, set(host) {
            const poll = host.poll;
            const pollBinary = host.pollBinary;
            const dec = new TextDecoder();
            host.poll = () => {
                const result = poll();
                window.testEvents.push(...JSON.parse(result));
                return result;
            };
            host.pollBinary = () => {
                const bytes = pollBinary();
                if (bytes && bytes.byteLength > 0) {
                    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
                    let pos = 0;
                    const readU32 = () => { const v = view.getUint32(pos, true); pos += 4; return v; };
                    const readBytes = () => { const n = readU32(); const s = bytes.subarray(pos, pos + n); pos += n; return s; };
                    const readStr = () => dec.decode(readBytes());
                    const readF32Vec = () => {
                        const n = readU32();
                        const arr = new Array(n);
                        for (let i = 0; i < n; i++) { arr[i] = view.getFloat32(pos, true); pos += 4; }
                        return arr;
                    };
                    while (pos < bytes.byteLength) {
                        const tag = bytes[pos++];
                        if (tag === 1) { readStr(); readBytes(); }
                        else if (tag === 2) {
                            const target = readStr();
                            const index = readU32();
                            const assetId = readStr();
                            const width = readU32();
                            const height = readU32();
                            const rgba = Array.from(readBytes());
                            window.testEvents.push({type: 'costumeThumbnail', target, index, assetId, width, height, rgba});
                        } else if (tag === 3) {
                            readStr(); readU32(); readStr(); readU32();
                            const ch = readU32();
                            for (let i = 0; i < ch; i++) readF32Vec();
                        } else if (tag === 4) {
                            const target = readStr();
                            const index = readU32();
                            const name = readStr();
                            const rate = readU32();
                            const channels = readU32();
                            const size = readU32();
                            const samples = readF32Vec();
                            window.testEvents.push({type: 'soundData', target, index, name, rate, channels, size, samples});
                        } else if (tag === 5) {
                            readBytes();
                        } else {
                            break;
                        }
                    }
                }
                return bytes;
            };
            Object.defineProperty(window, 'rustwarpHost', {value: host});
        }});
    });
    // The bare `/` document is the homepage (player-only); the host smoke drives
    // the editor UI, so it opens the editor document. `editor.html` is the real file
    // `webpack.config.cjs` emits: a plain static server (CI's `serve.py`) answers it
    // directly, while Cloudflare Pages 308-redirects it to `/editor`.
    await page.goto(`${site.replace(/\/$/, '')}/editor.html`);
    await page.waitForFunction(() => window.vm?.editingTarget && window.testEvents.some(e => e.type === 'projectLoaded'));
    await page.waitForFunction(() => document.querySelector('#stage').offsetWidth > 0);
    await page.mouse.click(765, 62);

    const tested = new Set();
    async function command(type, fields = {}) {
        const errors = await page.evaluate(async ({type, fields}) => {
            const start = window.testEvents.length;
            await window.rustwarpHost.send(JSON.stringify({type, ...fields}));
            window.rustwarpHost.poll();
            window.rustwarpHost.pollBinary();
            return window.testEvents.slice(start).filter(event => event.type === 'error').map(event => event.message);
        }, {type, fields});
        assert.deepEqual(errors, [], fields.method ?? type);
    }
    async function raw(method, ...args) {
        await command('raw', {method, args_json: JSON.stringify(args)});
        tested.add(method);
        if (process.env.VERBOSE) console.log(method);
    }
    async function surprise(kind) {
        const count = () => page.evaluate(kind => {
            const vm = window.vm;
            switch (kind) {
            case 'Sprite': return vm.runtime.targets.length;
            case 'Costume': return vm.editingTarget.getCostumes().length;
            case 'Backdrop': return vm.runtime.getTargetForStage().getCostumes().length;
            case 'Sound': return vm.editingTarget.getSounds().length;
            }
        }, kind);
        const before = await count();
        await raw(`surprise${kind}`);
        assert.equal(await count(), before + 1, `Surprise ${kind} should add a library asset`);
    }
    async function download(method, extension, ...args) {
        const [result] = await Promise.all([page.waitForEvent('download'), raw(method, ...args)]);
        assert.ok(result.suggestedFilename().endsWith(extension), result.suggestedFilename());
        assert.equal(await result.failure(), null);
        return result;
    }
    async function pickFile(method, file) {
        await page.evaluate(method => {
            const trigger = document.createElement('button');
            trigger.id = 'smoke-file-trigger';
            trigger.style.cssText = 'position:fixed;left:0;top:0;z-index:99';
            trigger.textContent = 'Browse';
            trigger.onclick = () => {
                window.rustwarpHost.send(JSON.stringify({type: 'raw', method, args_json: '[]'}));
                trigger.remove();
            };
            document.body.append(trigger);
        }, method);
        const [picker] = await Promise.all([page.waitForEvent('filechooser'), page.locator('#smoke-file-trigger').click()]);
        tested.add(method);
        await picker.setFiles(file);
        await raw('refreshWorkspace');
    }
    const targetId = () => page.evaluate(() => window.vm.editingTarget.id);
    const event = type => page.evaluate(type => window.testEvents.findLast(event => event.type === type), type);
    const tp = (opcode, value) => ({type: 'ui', element: opcode, newValue: value});

    // Inspect the unsolicited thumbnails before an explicit retry can mask a startup race.
    await page.waitForFunction(() => window.testEvents.filter(event => event.type === 'costumeThumbnail').length >= 2);
    assert.ok(await page.evaluate(() => {
        const thumbnails = window.testEvents.filter(event => event.type === 'costumeThumbnail').slice(0, 2);
        const checks = thumbnails.map(({rgba, width, height, target, assetId}) => {
            // Every reply names the asset it rendered, so a stale frame cannot paint the wrong one.
            if (typeof assetId !== 'string' || assetId.length === 0) return false;
            if (!(width > 0 && height > 0)) return false;
            if (rgba.length !== width * height * 4) return false;
            if (window.vm.runtime.getTargetById(target)?.isStage) {
                // TurboWarp's bundled backdrop is an empty SVG.
                return true;
            }
            // The frame is straight-alpha RGBA, so look for any opaque texel.
            return rgba.some((value, index) => index % 4 === 3 && value > 0);
        });
        return checks.every(Boolean);
    }), 'first sprite thumbnail must have visible RGBA pixels and the stage thumbnail must be non-empty');

    await raw('tw.setProjectTitle', 'Smoke project');
    await raw('setProjectTitle', 'Smoke project');
    await raw('tw.setLocale', 'en');
    await raw('tw.changeUsername', 'SmokePlayer');
    assert.equal((await event('usernameChanged')).username, 'SmokePlayer');
    const cloud = (await event('cloudVariablesChanged')).enabled;
    await raw('tw.toggleCloudVariables');
    assert.equal((await event('cloudVariablesChanged')).enabled, !cloud);
    await raw('tw.openPackager');
    await raw('openURL', 'https://turbowarp.org/');
    await command('loadProjectId', {id: '123?token=smoke'});
    await raw('tw.openProjectPage');
    const urls = await page.evaluate(() => window.testOpenUrls);
    assert.ok(urls.some(url => url.startsWith('https://packager.turbowarp.org/?import_from=')));
    assert.ok(urls.includes('https://scratch.mit.edu/projects/123/'));

    await raw('loadDefaultProject');
    await raw('tw.newProject');
    const sb3 = await download('saveProject', '.sb3', 'Smoke project');
    await pickFile('loadProjectFile', await sb3.path());
    await raw('setCompilerOptions', {warpTimer: true});
    await raw('setRuntimeOptions', {maxClones: null, fencing: true, miscLimits: true});
    await raw('renderer.setUseHighQualityRender', true);
    await raw('setFramerate', 45.5);
    await raw('setStageSize', 480, 360);
    await raw('setEditorDragStyle', true);
    await raw('storeProjectOptions');

    let id = await targetId();
    await raw('getBlocksXML', id);
    await raw('getBlocksJSON', id);
    await raw('getCostumeThumbnail', {target: id, index: 0});
    await raw('blockListener', tp('selected', ''));
    await raw('flyoutBlockListener', tp('selected', ''));
    await raw('monitorBlockListener', tp('selected', ''));
    await raw('variableListener', {type: 'var_create', varId: 'smoke-variable', varName: 'smoke', varType: ''});
    await raw('clearFlyoutBlocks');
    await raw('procedures.enableReturn');
    assert.ok(await event('procedureReturnsEnabled'));

    await raw('loadExtensionURL', 'pen');
    await raw('tw.setLocale', 'pt', {});
    await raw('tw.setLocale', 'pt', {'pen.categoryName': 'Caneta'});
    assert.match((await event('toolboxUpdate')).xml, /<category\b[^>]*name="Caneta"[^>]*id="pen"/);
    await raw('tw.setLocale', 'en');

    await raw('loadExtensionURL', 'music');
    await page.evaluate(() => {
        window.vm.runtime.once('PLAY_NOTE', (note, category) => { window.testNote = [note, category]; });
    });
    await raw('playNote', 60, 'music');
    assert.deepEqual(await page.evaluate(() => window.testNote), [60, 'Music']);
    const extension = `data:application/javascript,${encodeURIComponent(
        "Scratch.extensions.register({getInfo(){return {id:'smoketest',name:'Smoke test',blocks:[]}}})"
    )}`;
    await raw('setExtensionUnsandboxed', extension);
    await raw('extensionManager.loadExtensionURL', extension);
    assert.equal(await page.evaluate(url => window.vm.securityManager.getSandboxMode(url), extension), 'unsandboxed');
    await page.evaluate(() => window.vm.runtime.extensionButtons.set('smoke-button', () => { window.pressedSmoke = true; }));
    await raw('handleExtensionButtonPress', 'smoke-button');
    assert.ok(await page.evaluate(() => window.pressedSmoke));
    await raw('stageEyedropper.start');
    const {x, y, width, height} = await page.locator('#stage').boundingBox();
    await raw('stageEyedropper.sample', x + width / 2, y + height / 2);
    assert.equal((await event('stageColorSampled')).pixels.length, 40 * 40 * 4);
    await page.mouse.click(x + width / 2, y + height / 2);
    assert.equal((await event('stageColorSampled')).selected, true);
    await raw('stageEyedropper.cancel');

    await raw('postSpriteInfo', {x: 35, y: 15, size: 80, visible: true});
    assert.equal(await page.evaluate(() => window.vm.editingTarget.x), 35);
    await raw('renameSprite', id, 'Renamed smoke sprite');
    const spriteFile = await download('exportSprite', '.sprite3', id);
    await raw('duplicateSprite', id);
    const duplicate = await targetId();
    assert.notEqual(duplicate, id);
    await raw('reorderTarget', 2, 1);
    await raw('shareBlocksToTarget', [], duplicate, id);
    await raw('deleteSprite', duplicate);
    assert.equal((await event('deletionChanged')).kind, 'sprite');
    await raw('tw.restoreDeleted');
    await raw('addSprite', JSON.stringify(sprite));
    await pickFile('uploadSprite', await spriteFile.path());
    await surprise('Sprite');
    await raw('paintNewSprite');

    await command('setEditingTarget', {id});
    await raw('addCostumeFromLibrary', '809d9b47347a6af2860e7a3a35bce057.svg', Costume);
    assert.ok(await page.evaluate(() => window.vm.editingTarget.getCostumes().some(costume => costume.name === 'Smoke costume')));
    await raw('addCostume', 'smoke.svg', {...Costume, bytes: Array.from(svg)}, id);
    await raw('addBackdrop', 'backdrop.svg', {...Costume, name: 'Smoke backdrop', bytes: Array.from(svg)});
    const stageThumbnail = await page.evaluate(() => {
        const stage = window.vm.runtime.getTargetForStage();
        return {target: stage.id, index: stage.currentCostume};
    });
    await command('getCostumeThumbnail', stageThumbnail);
    {
        const thumbnail = await event('costumeThumbnail');
        assert.ok(thumbnail.width > 0 && thumbnail.height > 0);
        assert.equal(thumbnail.rgba.length, thumbnail.width * thumbnail.height * 4);
    }
    await raw('paintNewCostume');
    await raw('paintNewBackdrop');
    await surprise('Costume');
    await surprise('Backdrop');
    await pickFile('uploadCostume', {name: 'upload.svg', mimeType: 'image/svg+xml', buffer: svg});
    await pickFile('uploadBackdrop', {name: 'upload.svg', mimeType: 'image/svg+xml', buffer: svg});
    await command('setEditingTarget', {id});
    await raw('setCostume', 0, id);
    await raw('renameCostume', 0, 'Renamed costume', id);
    await raw('setItemFolder', 'costume', id, 0, 'Poses');
    assert.equal(await page.evaluate(() => window.vm.editingTarget.getCostumes()[0].name), 'Poses//Renamed costume');
    await raw('setItemFolder', 'costume', id, 0, null);
    assert.equal(await page.evaluate(() => window.vm.editingTarget.getCostumes()[0].name), 'Renamed costume');
    await raw('duplicateCostume', 0, id);
    await raw('reorderCostume', id, 1, 0);
    await raw('updateSvg', 0, svgText, 30, 58, id);
    await download('exportCostume', '.svg', 0, id);
    await raw('updateBitmap', 0, {width: 2, height: 1, data: [255, 0, 0, 255, 0, 0, 0, 0]}, 1, 0, 1, id);
    await raw('deleteCostume', 0, id);
    await raw('tw.restoreDeleted');

    await raw('addSound', sound, id);
    await command('raw', {method: 'addSound', args_json: JSON.stringify({
        name: 'Sound PCM', samples: [0, .1, -.1, 0], sampleRate: 44100,
    })});
    await pickFile('uploadSound', {name: 'upload.wav', mimeType: 'audio/wav', buffer: wav});
    await surprise('Sound');
    await raw('getSoundBuffer', 0, id);
    assert.ok((await event('soundData')).samples.length > 0);
    await raw('renameSound', 0, 'Renamed sound', id);
    await raw('duplicateSound', 0, id);
    await raw('reorderSound', id, 1, 0);
    await raw('updateSoundBuffer', 0, {sampleRate: 44100, channels: [[.2, 0, -.2, 0]]}, id);
    await command('raw', {method: 'updateSoundBuffer', args_json: JSON.stringify({
        index: 0, samples: [.1, 0, -.1, 0], sampleRate: 44100,
    })});
    await download('exportSound', '.wav', 0, id);
    await raw('deleteSound', 0, id);
    await raw('tw.restoreDeleted');
    await raw('playSoundPreview', sound.md5);
    await page.waitForFunction(() => window.testEvents.some(event => event.type === 'soundPreviewEnded'));
    await raw('stopSoundPreview');

    await raw('recordSound');
    await page.waitForFunction(() => window.testEvents.some(event => event.type === 'soundRecorderReady'));
    const readyBefore = await page.evaluate(() => window.testEvents.filter(event => event.type === 'soundRecorderReady').length);
    await raw('soundRecorder.listen');
    await page.waitForFunction(count => window.testEvents.filter(event => event.type === 'soundRecorderReady').length > count, readyBefore);
    await raw('soundRecorder.start');
    await page.waitForTimeout(600);
    await raw('soundRecorder.stop');
    assert.ok((await event('soundRecorderStopped')).samples.length > 0);
    await raw('soundRecorder.play', {trimStart: 0, trimEnd: 1});
    await raw('soundRecorder.encode', {name: 'Microphone smoke', add: true});
    assert.deepEqual((await event('soundRecorderEncoded')).wav.slice(0, 4), [82, 73, 70, 70]);
    await raw('soundRecorder.cancel');

    await raw('restorePoints.setInterval', 0);
    await raw('restorePoints.list');
    await raw('restorePoints.create');
    const created = await event('restorePointsUpdated');
    assert.equal(created.points.length, 1);
    assert.ok(created.total_size > 0);
    const database = await page.evaluate(() => new Promise((resolve, reject) => {
        const request = indexedDB.open('TW_RestorePoints');
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
            const db = request.result;
            resolve({version: db.version, stores: Array.from(db.objectStoreNames)});
            db.close();
        };
    }));
    assert.deepEqual(database, {version: 2, stores: ['assets', 'meta', 'projects', 'thumbnails']});
    const [point] = created.points;
    await download('restorePoints.export', '.sb3', point.id);
    await raw('restorePoints.load', point.id);
    await raw('restorePoints.delete', point.id);
    assert.equal((await event('restorePointsUpdated')).points.length, 0);
    await raw('restorePoints.create');
    await raw('restorePoints.deleteAll');
    assert.equal((await event('restorePointsUpdated')).points.length, 0);

    const {stageId, variableId} = await page.evaluate(() => {
        const stage = window.vm.runtime.getTargetForStage();
        const variableId = Object.keys(stage.variables)[0];
        stage.createVariable('smoke-list', 'Smoke list', 'list', false);
        stage.variables['smoke-list'].value = ['a', 'b'];
        window.vm.runtime.requestAddMonitor({id: variableId, opcode: 'data_variable',
            params: {VARIABLE: stage.variables[variableId].name}, x: 30, y: 20, value: 1});
        window.vm.runtime.requestAddMonitor({id: 'smoke-list', opcode: 'data_listcontents',
            params: {LIST: 'Smoke list'}, mode: 'list', x: 180, y: 30, value: ['a', 'b']});
        return {stageId: stage.id, variableId};
    });
    await raw('setVariableValue', stageId, variableId, 5);
    const monitorSelector = '.monitor[data-mode=default]';
    const monitor = page.locator(monitorSelector);
    let movedX;
    let expectedX;
    for (let attempt = 0; attempt < 2; attempt++) {
        // The monitor can be visible while a Rust popup blocks stage input.
        // Wait for the drag point to hit the same monitor with stable bounds.
        // Playwright treats a returned Promise as truthy, so keep the predicate synchronous and
        // compare against the bounds seen on the previous poll (one rAF apart with polling: 'raf').
        const ready = await page.waitForFunction(selector => {
            const element = document.querySelector(selector);
            if (!element) return false;
            const {x, y, width, height} = element.getBoundingClientRect();
            if (!element.contains(document.elementFromPoint(x + 12, y + 8))) return false;
            const key = `${x},${y},${width},${height}`;
            const previous = element.dataset.smokeBounds;
            element.dataset.smokeBounds = key;
            return previous === key ? {x, y} : false;
        }, monitorSelector, {timeout: 5000, polling: 'raf'});
        const {x, y} = await ready.jsonValue();
        await ready.dispose();
        expectedX = x + 39;

        await page.mouse.move(x + 12, y + 8);
        await page.mouse.down();
        try {
            await page.mouse.move(x + 52, y + 38, {steps: 8});
        } finally {
            await page.mouse.up();
        }

        // The VM applies the final position on a later frame.
        for (let i = 0; i < 40; i++) {
            movedX = (await monitor.boundingBox()).x;
            if (movedX >= expectedX) break;
            await page.waitForTimeout(50);
        }
        if (movedX !== x) break;
    }
    assert.ok(movedX >= expectedX, `monitor drag: x ${movedX} < ${expectedX}`);
    const item = label => page.getByRole('menuitem', {name: label, exact: true});
    await monitor.click({button: 'right'});
    await item('large readout').click();
    const large = page.locator('.monitor[data-mode=large]');
    await large.click({button: 'right'});
    await item('slider').click();
    const slider = page.locator('.monitor[data-mode=slider]');
    await slider.locator('.monitor-label').click({button: 'right'});
    await item('change slider range').click();
    await page.locator('.monitor-range input[name=min]').fill('-6');
    await page.locator('.monitor-range input[name=max]').fill('9');
    await page.locator('.monitor-range button[value=ok]').click();
    await page.waitForFunction(() => document.querySelector('.monitor input')?.min === '-6');

    const list = page.locator('.monitor[data-mode=list]');
    await list.locator('.monitor-label').click({button: 'right'});
    const listExport = page.waitForEvent('download');
    await item('export').click();
    assert.equal(await readFile(await (await listExport).path(), 'utf8'), 'a\r\nb');
    await list.locator('.monitor-label').click({button: 'right'});
    const listImport = page.waitForEvent('filechooser');
    await item('import').click();
    await (await listImport).setFiles({name: 'list.txt', mimeType: 'text/plain', buffer: Buffer.from('one\ntwo')});
    await page.waitForFunction(() => window.vm.runtime.getTargetForStage().variables['smoke-list'].value[0] === 'one');

    const errors = await page.evaluate(() => window.testEvents.filter(event => event.type === 'error'));
    assert.deepEqual(errors, []);
    assert.deepEqual(exceptions, []);
    console.log(`Passed ${tested.size} raw methods, startup thumbnails, and monitor interactions`);
} finally {
    await browser.close();
}
