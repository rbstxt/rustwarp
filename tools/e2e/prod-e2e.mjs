#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-only
//
// Production E2E: exercises the deployed RustWarp site with real Chromium.
//
// The matrix mirrors TurboWarp's behaviour:
// - Routes: `reference/scratch-gui/src/playground/embed.jsx`,
//   `lib/hash-parser-hoc.jsx`, `web/projects.js` and `crates/rw-app/src/url_params.rs`.
// - Parameters: `web/host.js` (lines 409-568) and the TurboWarp docs at
//   https://docs.turbowarp.org/advanced/url-parameters (fps, turbo, interpolate,
//   stuck, clones, limitless, size, username, autoplay, addons, project_url).
//
// Usage:
//   E2E_BASE_URL=https://rustwarp.1zworks.com/ node tools/e2e/prod-e2e.mjs
//
// Writes tools/e2e/out/prod-e2e.json and tools/e2e/out/prod-e2e.md, and exits
// non-zero when any check fails. Run it in GitHub Actions (see
// .github/workflows/e2e-prod.yml); this repo does not allow local Playwright runs.

import {mkdir, readFile, writeFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';

import {PROJECT_A, PROJECT_B, readZip} from './fixtures.mjs';

const require = createRequire(import.meta.url);
const {chromium} = require(process.env.PLAYWRIGHT_MODULE ?? 'playwright');

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(HERE, 'out');
const BASE_URL = (process.env.E2E_BASE_URL ?? 'https://rustwarp.1zworks.com/').replace(/\/+$/, '') + '/';
const TIMEOUT = Number(process.env.E2E_TIMEOUT_MS ?? 120_000);
const PROJECT_104_TITLE = 'Weekend';
// docs/perf.md §3C uses this stable public .sb3 for `?project_url=`.
const PUBLIC_SB3 = 'https://raw.githubusercontent.com/TurboWarp/scratch-vm/develop/test/fixtures/default.sb3';
const ADDON_ID = 'remove-curved-stage-border';
const ADDONS_STORAGE_KEY = 'tw:addons';
const ADDONS_STORAGE_VERSION = 5;

const target = path => path.startsWith('http') ? path : BASE_URL.replace(/\/$/, '') + (path.startsWith('/') ? path : `/${path}`);

// Keep this in sync with .github/workflows/ci.yml: hosted runners have no GPU,
// scratch-render needs SwiftShader there.
const GPU_ARGS = (process.env.E2E_GPU_ARGS ?? [
    '--use-angle=swiftshader',
    '--enable-unsafe-swiftshader',
    '--enable-unsafe-webgpu',
    '--enable-features=Vulkan',
    '--use-vulkan=swiftshader',
    '--use-webgpu-adapter=swiftshader',
    '--ignore-gpu-blocklist',
].join(' ')).split(/\s+/).filter(Boolean);

/** Runs before every document: records VM lifecycle events and unhandled errors. */
function pageInit() {
    window.__e2e = {runStarts: 0, projectStarts: 0, loads: 0, vmAssigned: false, rejections: [], errors: []};
    window.addEventListener('unhandledrejection', event => {
        const reason = event.reason;
        window.__e2e.rejections.push(String(reason?.stack || reason?.message || reason));
    });
    window.addEventListener('error', event => {
        if (event.error) window.__e2e.errors.push(String(event.error.stack || event.error.message));
    });
    let vmValue;
    try {
        Object.defineProperty(window, 'vm', {
            configurable: true,
            get: () => vmValue,
            set: value => {
                vmValue = value;
                window.__e2e.vmAssigned = true;
                try {
                    value?.runtime?.on?.('PROJECT_START', () => {
                        window.__e2e.projectStarts += 1;
                    });
                    value?.runtime?.on?.('PROJECT_RUN_START', () => {
                        window.__e2e.runStarts += 1;
                    });
                    value?.runtime?.on?.('PROJECT_LOADED', () => {
                        window.__e2e.loads += 1;
                    });
                } catch {
                    // The VM object is expected to be an EventEmitter; ignore odd builds.
                }
            },
        });
    } catch {
        // Non-configurable window.vm (unlikely); the rest of the checks still work.
    }
    // Force the "Save to your computer" download path (the one Firefox/Safari use)
    // instead of Chrome's File System Access picker, which Playwright cannot drive.
    for (const name of ['showSaveFilePicker', 'showOpenFilePicker', 'showDirectoryPicker']) {
        try {
            Object.defineProperty(window, name, {configurable: true, value: undefined});
        } catch {
            // Ignore; the check will report a failed download if the picker shows up.
        }
    }
}

function capturePage(page) {
    const state = {pageErrors: [], consoleErrors: [], panics: [], failedRequests: [], badResponses: []};
    page.on('pageerror', error => state.pageErrors.push(error.message));
    page.on('requestfailed', request => state.failedRequests.push({
        url: request.url(),
        error: request.failure()?.errorText ?? '',
    }));
    page.on('response', response => {
        if (response.status() >= 400) {
            state.badResponses.push({url: response.url(), status: response.status()});
        }
    });
    page.on('console', message => {
        if (message.type() !== 'error') return;
        const text = message.text();
        state.consoleErrors.push(text);
        if (/panicked at|RuntimeError|unreachable/i.test(text)) state.panics.push(text);
    });
    return state;
}

const softWait = async (fn, timeout = 20_000) => {
    try {
        await fn();
        return true;
    } catch {
        return false;
    }
};

const isLocalAssetHost = url => {
    try {
        const {hostname} = new URL(url);
        return hostname === new URL(BASE_URL).hostname ||
            hostname === 'assets.scratch.mit.edu' ||
            hostname === 'projects.scratch.mit.edu' ||
            hostname === 'trampoline.turbowarp.org' ||
            hostname === 'trampoline.turbowarp.xyz' ||
            hostname === 'raw.githubusercontent.com';
    } catch {
        return false;
    }
};

/* ------------------------------------------------------------------ */
/* Page measurements                                                   */
/* ------------------------------------------------------------------ */

const measureInPage = () => {
    const vm = window.vm;
    const runtime = vm?.runtime;
    const targets = runtime?.targets ?? [];
    const stage = document.getElementById('stage');
    const canvas = document.getElementById('rustwarp-canvas');
    const rect = stage?.getBoundingClientRect();
    const border = id => {
        const element = document.getElementById(id);
        return element ? getComputedStyle(element).borderTopLeftRadius : null;
    };
    const countBlocks = target => {
        const all = Object.values(target?.blocks?._blocks ?? {});
        const visible = all.filter(block => block && !block.shadow).length;
        return {blocks: visible, shadows: all.length - visible};
    };
    return {
        hasVm: Boolean(vm),
        playerOnly: window.rustwarpHost?.playerOnly ?? null,
        title: document.title,
        pathname: location.pathname,
        hash: location.hash,
        editingTarget: vm?.editingTarget?.getName?.() ?? null,
        targets: targets.map(item => ({
            name: item.getName?.() ?? item.name,
            isStage: Boolean(item.isStage),
            ...countBlocks(item),
        })),
        fps: runtime?.frameLoop?.framerate ?? null,
        turbo: Boolean(runtime?.turboMode),
        interpolation: Boolean(runtime?.interpolationEnabled),
        stageWidth: runtime?.stageWidth ?? null,
        stageHeight: runtime?.stageHeight ?? null,
        maxClones: runtime?.runtimeOptions?.maxClones ?? null,
        miscLimits: runtime?.runtimeOptions?.miscLimits ?? null,
        warpTimer: Boolean(runtime?.compilerOptions?.warpTimer),
        compilerEnabled: Boolean(runtime?.compilerOptions?.enabled),
        username: runtime?.ioDevices?.userData?._username ?? null,
        stageVisible: Boolean(stage && !stage.hidden && stage.offsetWidth > 0),
        stageRect: rect ? {width: Math.round(rect.width), height: Math.round(rect.height)} : null,
        stageRadius: border('stage'),
        overlaysRadius: border('stage-overlays'),
        canvas: canvas ? {width: canvas.width, height: canvas.height} : null,
        crash: Boolean(document.querySelector('.rw-crash-wrapper')),
        crashText: document.querySelector('.rw-crash-error')?.textContent ?? null,
        runStarts: window.__e2e?.runStarts ?? 0,
        projectStarts: window.__e2e?.projectStarts ?? 0,
        loads: window.__e2e?.loads ?? 0,
        rejections: [...(window.__e2e?.rejections ?? [])],
        pageErrors: [...(window.__e2e?.errors ?? [])],
        bodyBackground: getComputedStyle(document.body).backgroundColor,
        htmlBackground: getComputedStyle(document.documentElement).backgroundColor,
        addonsStorage: (() => {
            try {
                return localStorage.getItem('tw:addons');
            } catch {
                return null;
            }
        })(),
        usernameStorage: (() => {
            try {
                return localStorage.getItem('tw:username');
            } catch {
                return null;
            }
        })(),
    };
};

async function measure(page) {
    return page.evaluate(measureInPage);
}

async function waitForEditor(page, timeout = TIMEOUT) {
    await page.waitForFunction(() => {
        const canvas = document.getElementById('rustwarp-canvas');
        return Boolean(window.vm?.runtime?.targets?.length) &&
            Boolean(canvas && canvas.width > 0 && canvas.height > 0);
    }, null, {timeout});
    // The Rust UI lays the stage out on a later frame; don't fail on timing here.
    await softWait(() => page.waitForFunction(() => {
        const stage = document.getElementById('stage');
        return Boolean(stage && !stage.hidden && stage.offsetWidth > 0);
    }, null, {timeout: 20_000}), 21_000);
}

async function waitForTargets(page, names, timeout = TIMEOUT) {
    await page.waitForFunction(expected => {
        const actual = (window.vm?.runtime?.targets ?? []).map(item => item.getName?.() ?? item.name);
        return expected.every(name => actual.includes(name));
    }, names, {timeout});
}

/* ------------------------------------------------------------------ */
/* Checks                                                              */
/* ------------------------------------------------------------------ */

const checks = [];
const add = (section, id, title, expected, run) => checks.push({section, id, title, expected, run});

const measureAddon = async (page, id) => page.evaluate(addon => {
    const stage = document.getElementById('stage');
    return {
        enabled: window.rustwarpHost?.addons?.isEnabled?.(addon) ?? null,
        stageRadius: stage ? getComputedStyle(stage).borderTopLeftRadius : null,
        overlaysRadius: document.getElementById('stage-overlays')
            ? getComputedStyle(document.getElementById('stage-overlays')).borderTopLeftRadius
            : null,
        stored: (() => {
            try {
                return localStorage.getItem('tw:addons');
            } catch {
                return null;
            }
        })(),
    };
}, id);

const writeAddonStore = (page, store) => page.evaluate(({key, value}) => {
    localStorage.setItem(key, value);
}, {key: ADDONS_STORAGE_KEY, value: JSON.stringify(store)});

/* ---- 1. Routes ---- */

add('Routes', 'route_root', '`/` loads the homepage with the default project',
    'playerOnly=true, stage visible, >=2 targets, no crash', async (session, measured, expect) => {
        const page = await session.openRoute('/');
        Object.assign(measured, await measure(page));
        expect('pathname /', measured.pathname === '/', measured.pathname);
        // `render-interface.jsx`: `isPlayerOnly` is the homepage when not fullscreen.
        expect('homepage (player) mode', measured.playerOnly === true, String(measured.playerOnly));
        expect('stage rendered', measured.stageVisible === true);
        expect('targets >= 2', measured.targets.length >= 2);
        expect('egui canvas sized', measured.canvas?.width === 1280 && measured.canvas?.height === 720);
        expect('turbo off by default', measured.turbo === false);
        expect('fps 30 by default', measured.fps === 30);
    });

add('Routes', 'route_editor', '`/editor` loads the editor',
    'playerOnly=false, stage visible, >=2 targets, pathname /editor', async (session, measured, expect) => {
        const page = await session.openRoute('/editor');
        Object.assign(measured, await measure(page));
        // `/editor` must not be redirected: an `_redirects` 200 rewrite to
        // `/index.html` used to answer `308 /` on Pages, and both `/` and
        // `/editor` are the editor, so only the pathname catches it.
        expect('pathname /editor', measured.pathname === '/editor', measured.pathname);
        expect('player mode', measured.playerOnly === false);
        expect('stage rendered', measured.stageVisible === true);
        expect('targets >= 2', measured.targets.length >= 2);
    });

add('Routes', 'route_fullscreen', '`/fullscreen` runs the player full screen',
    'playerOnly=true, stage visible, compiler on, warp timer off, pathname /fullscreen',
    async (session, measured, expect) => {
        const page = await session.openRoute('/fullscreen');
        Object.assign(measured, await measure(page));
        // A redirect to `/` would load the editor instead of the player page.
        expect('pathname /fullscreen', measured.pathname === '/fullscreen', measured.pathname);
        expect('player only', measured.playerOnly === true);
        expect('stage rendered', measured.stageVisible === true);
        expect('compiler enabled', measured.compilerEnabled === true);
        expect('warp timer off outside the editor', measured.warpTimer === false);
    });

add('Routes', 'route_embed', '`/embed` runs the transparent player',
    'playerOnly=true, transparent body, stage visible, pathname /embed',
    async (session, measured, expect) => {
        const page = await session.openRoute('/embed');
        Object.assign(measured, await measure(page));
        // A redirect to `/` would load the opaque editor page instead.
        expect('pathname /embed', measured.pathname === '/embed', measured.pathname);
        expect('player only', measured.playerOnly === true);
        expect('body transparent', measured.bodyBackground === 'rgba(0, 0, 0, 0)');
        expect('stage rendered', measured.stageVisible === true);
        expect('no autoplay without the parameter', measured.projectStarts === 0);
    });

add('Routes', 'route_hash_project', '`/#104` loads Scratch project 104 and rewrites to `/104`',
    'title "Weekend - RustWarp", project page, hash normalised to the wildcard path',
    async (session, measured, expect) => {
        const page = await session.openRoute('/#104');
        await softWait(() => page.waitForFunction(
            title => document.title === title,
            `${PROJECT_104_TITLE} - RustWarp`,
            {timeout: 90_000}
        ), 91_000);
        Object.assign(measured, await measure(page));
        expect('project title', measured.title === `${PROJECT_104_TITLE} - RustWarp`);
        expect('project targets >= 2', measured.targets.length >= 2);
        // `WildcardRouter.onhashchange` (scratch-gui lib/tw-state-manager-hoc.jsx:160-172)
        // replaces the legacy hash with the wildcard path instead of keeping it, and
        // `index.html` is the player document upstream, so `/#104` is the project page.
        expect('hash rewritten to the wildcard path', measured.pathname === '/104', measured.pathname);
        expect('hash cleared', measured.hash === '', measured.hash);
        expect('project page (player) mode', measured.playerOnly === true, String(measured.playerOnly));
        expect('editing target selected', typeof measured.editingTarget === 'string');
    });

add('Routes', 'route_wildcard_player', '`/104` is the project page',
    'player mode, title "Weekend - RustWarp", >=2 targets', async (session, measured, expect) => {
        const page = await session.openRoute('/104');
        await softWait(() => page.waitForFunction(
            title => document.title === title,
            `${PROJECT_104_TITLE} - RustWarp`,
            {timeout: 90_000}
        ), 91_000);
        Object.assign(measured, await measure(page));
        expect('player mode', measured.playerOnly === true, String(measured.playerOnly));
        expect('pathname /104', measured.pathname === '/104', measured.pathname);
        expect('project title', measured.title === `${PROJECT_104_TITLE} - RustWarp`);
        expect('targets >= 2', measured.targets.length >= 2);
    });

add('Routes', 'route_wildcard_editor', '`/104/editor` is the editor for project 104',
    'editor mode, pathname /104/editor, >=2 targets', async (session, measured, expect) => {
        const page = await session.openRoute('/104/editor');
        await softWait(() => page.waitForFunction(
            title => document.title === title,
            `${PROJECT_104_TITLE} - RustWarp`,
            {timeout: 90_000}
        ), 91_000);
        Object.assign(measured, await measure(page));
        expect('editor mode', measured.playerOnly === false, String(measured.playerOnly));
        expect('pathname /104/editor', measured.pathname === '/104/editor', measured.pathname);
        expect('targets >= 2', measured.targets.length >= 2);
    });

add('Routes', 'route_wildcard_fullscreen', '`/104/fullscreen` is the fullscreen player',
    'player mode + fullscreen layout, pathname unchanged', async (session, measured, expect) => {
        const page = await session.openRoute('/104/fullscreen');
        Object.assign(measured, await measure(page));
        expect('player mode', measured.playerOnly === true, String(measured.playerOnly));
        expect('pathname /104/fullscreen', measured.pathname === '/104/fullscreen', measured.pathname);
        expect('stage rendered', measured.stageVisible === true);
    });

add('Routes', 'route_deep_reload', 'Reloading `/104/editor` keeps every asset reachable',
    'pathname unchanged, no local asset 404s, editor still up', async (session, measured, expect) => {
        const page = await session.openRoute('/104/editor');
        const capture = page.__capture;
        const before = (capture?.badResponses ?? []).length;
        await page.reload({waitUntil: 'domcontentloaded', timeout: TIMEOUT});
        await waitForEditor(page);
        Object.assign(measured, await measure(page));
        expect('pathname kept', measured.pathname === '/104/editor', measured.pathname);
        expect('editor still up', measured.hasVm === true && measured.targets.length >= 2);
        expect('no local 404s after reload',
            (capture?.badResponses ?? []).length === before,
            JSON.stringify(capture?.badResponses?.slice(-5) ?? []));
    });

add('Routes', 'route_addons', '`/addons` opens Addon Settings (not the editor)',
    'title "Addon Settings - RustWarp", no VM, stage hidden, egui canvas 1280x720', async (session, measured, expect) => {
        const page = await session.openAddonsRoute('/addons');
        Object.assign(measured, await measure(page));
        expect('pathname /addons', measured.pathname === '/addons', measured.pathname);
        expect('settings title', measured.title === 'Addon Settings - RustWarp');
        expect('no VM booted', measured.hasVm === false);
        expect('stage hidden', measured.stageVisible === false);
        expect('egui canvas sized', measured.canvas?.width === 1280 && measured.canvas?.height === 720);
    });

add('Routes', 'route_addons_html', '`/addons.html` shows Addon Settings',
    'same as /addons, redirected to the pretty URL', async (session, measured, expect) => {
        const page = await session.openAddonsRoute('/addons.html');
        Object.assign(measured, await measure(page));
        expect('settings title', measured.title === 'Addon Settings - RustWarp');
        expect('no VM booted', measured.hasVm === false);
        expect('stage hidden', measured.stageVisible === false);
        expect('egui canvas sized', measured.canvas?.width === 1280 && measured.canvas?.height === 720);
        expect('final path /addons', measured.pathname === '/addons');
    });

/* ---- 2. URL parameters ---- */

add('Parameters', 'param_size', '`?size=640x480` resizes the stage',
    'stageWidth=640, stageHeight=480', async (session, measured, expect) => {
        const page = await session.openRoute('/editor?size=640x480');
        Object.assign(measured, await measure(page));
        expect('stage width', measured.stageWidth === 640);
        expect('stage height', measured.stageHeight === 480);
    });

add('Parameters', 'param_fps', '`?fps=60` sets 60 frames per second',
    'frameLoop.framerate=60', async (session, measured, expect) => {
        const page = await session.openRoute('/editor?fps=60');
        Object.assign(measured, await measure(page));
        expect('framerate', measured.fps === 60);
    });

add('Parameters', 'param_turbo', '`?turbo` enables Turbo Mode',
    'runtime.turboMode=true', async (session, measured, expect) => {
        const page = await session.openRoute('/editor?turbo');
        Object.assign(measured, await measure(page));
        expect('turbo mode', measured.turbo === true);
    });

add('Parameters', 'param_interpolate', '`?interpolate` enables interpolation',
    'runtime.interpolationEnabled=true', async (session, measured, expect) => {
        const page = await session.openRoute('/editor?interpolate');
        Object.assign(measured, await measure(page));
        expect('interpolation', measured.interpolation === true);
    });

add('Parameters', 'param_stuck', '`?stuck` turns the warp timer on in player mode',
    'playerOnly=true, compilerOptions.warpTimer=true', async (session, measured, expect) => {
        const page = await session.openRoute('/fullscreen?stuck');
        Object.assign(measured, await measure(page));
        expect('player only', measured.playerOnly === true);
        expect('warp timer', measured.warpTimer === true);
    });

add('Parameters', 'param_limits', '`?clones=50&limitless` applies runtime options',
    'maxClones=50, miscLimits=false', async (session, measured, expect) => {
        const page = await session.openRoute('/editor?clones=50&limitless');
        Object.assign(measured, await measure(page));
        expect('max clones', measured.maxClones === 50);
        expect('misc limits off', measured.miscLimits === false);
    });

add('Parameters', 'param_username', '`?username=` sets the cloud username without persisting it',
    'userData username=E2E_Player, tw:username keeps the previous value', async (session, measured, expect) => {
        const page = await session.openRoute('/editor?username=E2E_Player');
        Object.assign(measured, await measure(page));
        expect('username', measured.username === 'E2E_Player');
        expect('not persisted', measured.usernameStorage !== 'E2E_Player');
    });

add('Parameters', 'param_autoplay', '`?autoplay` in embed starts the project',
    'green flag fired once, playerOnly=true', async (session, measured, expect) => {
        const page = await session.openRoute('/embed?autoplay');
        await softWait(() => page.waitForFunction(() => (window.__e2e?.projectStarts ?? 0) > 0, null, {timeout: 25_000}), 26_000);
        Object.assign(measured, await measure(page));
        expect('green flag fired', measured.projectStarts > 0);
        expect('player only', measured.playerOnly === true);
    });

add('Parameters', 'param_addons_override', '`?addons=cat-blocks` enables an addon for one load only',
    'isEnabled(cat-blocks)=true, not written to localStorage', async (session, measured, expect) => {
        const page = await session.openRoute('/editor?addons=cat-blocks');
        Object.assign(measured, await measure(page));
        measured.catBlocksEnabled = await page.evaluate(() =>
            window.rustwarpHost?.addons?.isEnabled?.('cat-blocks') ?? null);
        expect('addon enabled', measured.catBlocksEnabled === true);
        expect('not persisted', measured.addonsStorage === null || !measured.addonsStorage.includes('cat-blocks'));
    });

add('Parameters', 'param_project_url', '`?project_url=` loads a public .sb3',
    'targets match the fetched sb3 on the editor and on the homepage', async (session, measured, expect) => {
        const response = await fetch(PUBLIC_SB3);
        expect('fixture reachable', response.ok);
        const archive = readZip(Buffer.from(await response.arrayBuffer()));
        const expected = JSON.parse(archive.get('project.json').toString('utf8'));
        measured.expectedTargets = expected.targets.map(item => item.name);
        measured.fixtureBytes = Number(response.headers.get('content-length')) || null;
        const sorted = [...measured.expectedTargets].sort();
        const routes = [
            // `?project_url=` is route-independent: `web/projects.js` `initialProject()` reads it
            // before the route, so both documents load the project. `/` is the homepage since
            // PR #102 (`web/routing.js`), so the editor needs its own document.
            {route: '/', expectedEditor: false},
            {route: '/editor', expectedEditor: true},
        ];
        for (const {route, expectedEditor} of routes) {
            const page = await session.openRoute(`${route}?project_url=${encodeURIComponent(PUBLIC_SB3)}`);
            await softWait(() => waitForTargets(page, measured.expectedTargets), 90_000);
            const loaded = await measure(page);
            const actual = loaded.targets.map(item => item.name).sort();
            expect(`${route} project targets`,
                JSON.stringify(actual) === JSON.stringify(sorted), JSON.stringify(actual));
            // The route decides the mode, not the parameter that supplied the project.
            expect(`${route} ${expectedEditor ? 'editor' : 'homepage'} mode`,
                loaded.playerOnly === !expectedEditor, String(loaded.playerOnly));
        }
    });

/* ---- 3. Load and save ---- */

add('Load/Save', 'load_file_chooser', 'File > Load opens the picker and loads an .sb3',
    'targets Stage + E2E Sprite, sprite 2 blocks', async (session, measured, expect) => {
        const page = await session.openFilePage();
        Object.assign(measured, await measure(page));
        const chooserPromise = page.waitForEvent('filechooser', {timeout: 10_000}).catch(() => null);
        await page.keyboard.press('Control+o');
        const chooser = await chooserPromise;
        measured.ctrlOOpenedChooser = Boolean(chooser);
        if (chooser) {
            await chooser.setFiles({
                name: 'e2e-a.sb3',
                mimeType: 'application/octet-stream',
                buffer: PROJECT_A.bytes,
            });
        } else {
            // Same immediate-command path the File menu uses; the key gesture was lost
            // before egui processed it. The measured `ctrlOOpenedChooser` records that.
            await session.pickViaGuesture(page, PROJECT_A.bytes, 'e2e-a.sb3');
        }
        const loaded = await softWait(() => waitForTargets(page, PROJECT_A.targetNames), 60_000);
        if (loaded) Object.assign(measured, await measure(page));
        const sprite = measured.targets.find(item => item.name === PROJECT_A.spriteName);
        expect('sprite target loaded', Boolean(sprite));
        expect('sprite blocks', sprite?.blocks === PROJECT_A.spriteBlocks);
        expect('stage kept', measured.targets.some(item => item.isStage));
        expect('no crash', measured.crash === false);
    });

add('Load/Save', 'load_drag_drop', 'Drag and drop loads an .sb3',
    'targets Stage + Dropped Sprite, sprite 2 blocks', async (session, measured, expect) => {
        const page = session.filePage ?? await session.openFilePage();
        const b64 = PROJECT_B.bytes.toString('base64');
        const droppedDom = await page.evaluate(async ({base64, name}) => {
            const bytes = Uint8Array.from(atob(base64), char => char.charCodeAt(0));
            const file = new File([bytes], name, {type: 'application/octet-stream'});
            const data = new DataTransfer();
            data.items.add(file);
            const canvas = document.getElementById('rustwarp-canvas');
            if (!canvas) return false;
            const rect = canvas.getBoundingClientRect();
            const x = rect.left + rect.width * 0.6;
            const y = rect.top + rect.height * 0.6;
            for (const type of ['dragenter', 'dragover', 'drop']) {
                canvas.dispatchEvent(new DragEvent(type, {
                    bubbles: true,
                    cancelable: true,
                    dataTransfer: data,
                    clientX: x,
                    clientY: y,
                }));
            }
            return true;
        }, {base64: b64, name: 'e2e-b.sb3'});
        measured.droppedDomEvent = droppedDom;
        let loaded = await softWait(() => waitForTargets(page, PROJECT_B.targetNames), 25_000);
        if (!loaded) {
            await page.evaluate(async ({base64, name}) => {
                const bytes = Uint8Array.from(atob(base64), char => char.charCodeAt(0));
                const file = new File([bytes], name, {type: 'application/octet-stream'});
                await window.rustwarpHost.dropFiles('project', [file], {});
            }, {base64: b64, name: 'e2e-b.sb3'});
            loaded = await softWait(() => waitForTargets(page, PROJECT_B.targetNames), 30_000);
            measured.usedDropFilesFallback = true;
        }
        if (loaded) Object.assign(measured, await measure(page));
        const sprite = measured.targets.find(item => item.name === PROJECT_B.spriteName);
        expect('sprite target loaded', Boolean(sprite));
        expect('sprite blocks', sprite?.blocks === PROJECT_B.spriteBlocks);
        expect('no crash', measured.crash === false);
    });

add('Load/Save', 'save_to_computer', 'Ctrl+S downloads a valid .sb3 matching the VM',
    'zip with project.json, same targets, asset entries present', async (session, measured, expect) => {
        const page = session.filePage ?? await session.openFilePage();
        const downloadPromise = page.waitForEvent('download', {timeout: 60_000}).catch(() => null);
        await page.keyboard.press('Control+s');
        const download = await downloadPromise;
        expect('download started', Boolean(download));
        if (!download) return;
        measured.filename = download.suggestedFilename();
        measured.downloadFailure = await download.failure();
        expect('download completed', measured.downloadFailure === null);
        const path = await download.path();
        if (!path) return;
        const bytes = await readFile(path);
        measured.downloadBytes = bytes.length;
        const archive = readZip(bytes);
        const entries = [...archive.keys()].sort();
        measured.zipEntries = entries;
        const projectJson = archive.get('project.json');
        expect('project.json present', Boolean(projectJson));
        const project = JSON.parse(projectJson.toString('utf8'));
        measured.savedTargets = project.targets.map(item => item.name);
        const vm = await measure(page);
        expect('same target set', JSON.stringify([...measured.savedTargets].sort()) ===
            JSON.stringify(vm.targets.map(item => item.name).sort()));
        const sprite = project.targets.find(item => item.name === PROJECT_B.spriteName);
        measured.savedSpriteBlocks = sprite ? Object.keys(sprite.blocks ?? {}).length : null;
        expect('sprite blocks saved', measured.savedSpriteBlocks === PROJECT_B.spriteBlocks);
        const costume = sprite?.costumes?.[0];
        expect('costume asset in zip', Boolean(costume && archive.has(costume.md5ext)));
        expect('filename .sb3', measured.filename.endsWith('.sb3'));
    });

add('Load/Save', 'new_project_resets', 'File > New resets to the default project',
    'targets Stage + Sprite1, 0 blocks, stage 480x360', async (session, measured, expect) => {
        const page = session.filePage ?? await session.openFilePage();
        await page.evaluate(() => window.rustwarpHost.send(JSON.stringify({
            type: 'raw',
            method: 'tw.newProject',
            args_json: '[]',
        })));
        const reset = await softWait(() => page.waitForFunction(() => {
            const names = (window.vm?.runtime?.targets ?? []).map(item => item.getName?.() ?? item.name);
            return names.length === 2 && names[0] === 'Stage' && names[1] === 'Sprite1';
        }, null, {timeout: 60_000}), 61_000);
        Object.assign(measured, await measure(page));
        const names = measured.targets.map(item => item.name);
        expect('reset target list', JSON.stringify(names) === JSON.stringify(['Stage', 'Sprite1']));
        expect('no fixture sprites', !names.includes(PROJECT_A.spriteName) && !names.includes(PROJECT_B.spriteName));
        expect('stage size restored', measured.stageWidth === 480 && measured.stageHeight === 360);
        expect('no blocks', measured.targets.every(item => item.blocks === 0));
    });

/* ---- 4. Addons ---- */

add('Addons', 'addons_enable_persist', 'Enable an addon, reload the editor, see the effect',
    `isEnabled(${ADDON_ID})=true, stage border radius 0px, store persisted`, async (session, measured, expect) => {
        const page = await session.openAddonsRoute('/addons');
        const addons = await measure(page);
        expect('settings page', addons.title === 'Addon Settings - RustWarp' && addons.hasVm === false);
        await writeAddonStore(page, {
            _: ADDONS_STORAGE_VERSION,
            [ADDON_ID]: {enabled: true},
        });
        await page.goto(target('/editor'), {waitUntil: 'domcontentloaded', timeout: TIMEOUT});
        await waitForEditor(page);
        Object.assign(measured, await measureAddon(page, ADDON_ID));
        expect('addon enabled', measured.enabled === true);
        expect('stage border radius 0px', measured.stageRadius === '0px');
        expect('overlays border radius 0px', measured.overlaysRadius === '0px');
        expect('store persisted', Boolean(measured.stored?.includes(ADDON_ID)));
    });

add('Addons', 'addons_disable', 'Disable the addon again and see the default radius',
    `isEnabled(${ADDON_ID})=false, stage border radius 8px`, async (session, measured, expect) => {
        const page = session.addonsPage ?? await session.openAddonsRoute('/addons');
        await writeAddonStore(page, {
            _: ADDONS_STORAGE_VERSION,
            [ADDON_ID]: {enabled: false},
        });
        await page.goto(target('/editor'), {waitUntil: 'domcontentloaded', timeout: TIMEOUT});
        await waitForEditor(page);
        Object.assign(measured, await measureAddon(page, ADDON_ID));
        expect('addon disabled', measured.enabled === false);
        expect('stage border radius 8px', measured.stageRadius === '8px');
        expect('store updated', Boolean(measured.stored?.includes(ADDON_ID)));
    });

/* ---- 5. Page errors ---- */

add('Errors', 'no_uncaught_errors', 'No uncaught exceptions, promise rejections or panics',
    'zero pageerror/unhandledrejection/panic records and no crash overlay', async (session, measured) => {
        const collected = await session.collectErrors();
        Object.assign(measured, collected);
    });

/* ------------------------------------------------------------------ */
/* Runner                                                              */
/* ------------------------------------------------------------------ */

const nowIso = () => new Date().toISOString();

const results = [];
const globalErrors = [];

function addGlobalError(checkId, source, message) {
    const key = `${checkId}|${source}|${message}`;
    if (!globalErrors.some(item => item.key === key)) globalErrors.push({key, check: checkId, source, message});
}

async function runCheck(browser, spec) {
    const started = Date.now();
    const measured = {};
    const failures = [];
    const pages = [];
    const opened = [];

    const expect = (label, condition) => {
        if (!condition) failures.push(label);
        return Boolean(condition);
    };

    const session = {
        browser,
        pages,
        expect,
        filePage: browser.__filePage ?? null,
        addonsPage: browser.__addonsPage ?? null,
        usePage(page) {
            if (page && !pages.includes(page)) pages.push(page);
            return page;
        },
        async openRoute(path) {
            const page = await browser.__routeContext.newPage();
            pages.push(page);
            opened.push(page);
            const capture = capturePage(page);
            page.__capture = capture;
            await page.goto(target(path), {waitUntil: 'domcontentloaded', timeout: TIMEOUT});
            await waitForEditor(page);
            return page;
        },
        async openAddonsRoute(path) {
            const page = browser.__addonsPage;
            session.usePage(page);
            await page.goto(target(path), {waitUntil: 'domcontentloaded', timeout: TIMEOUT});
            // eframe sizes the canvas to the viewport when the wasm UI has started;
            // the 300x150 default means the page shell exists but egui has not run yet.
            await page.waitForFunction(() => {
                const canvas = document.getElementById('rustwarp-canvas');
                return document.title.startsWith('Addon Settings') &&
                    Boolean(canvas && canvas.width >= 1000 && canvas.height >= 500);
            }, null, {timeout: TIMEOUT});
            return page;
        },
        async openFilePage() {
            if (browser.__filePage && !browser.__filePage.isClosed()) {
                return session.usePage(browser.__filePage);
            }
            const page = await browser.__fileContext.newPage();
            session.usePage(page);
            opened.push(page);
            page.__capture = capturePage(page);
            await page.goto(target('/editor'), {waitUntil: 'domcontentloaded', timeout: TIMEOUT});
            await waitForEditor(page);
            browser.__filePage = page;
            session.filePage = page;
            return page;
        },
        async pickViaGuesture(page, bytes, name) {
            await page.evaluate(() => {
                const trigger = document.createElement('button');
                trigger.id = 'e2e-file-trigger';
                trigger.style.cssText = 'position:fixed;left:0;top:0;z-index:9999';
                trigger.textContent = 'Load';
                trigger.onclick = () => {
                    trigger.remove();
                    window.rustwarpHost.send(JSON.stringify({type: 'raw', method: 'loadProjectFile', args_json: '[]'}));
                };
                document.body.append(trigger);
            });
            const [chooser] = await Promise.all([
                page.waitForEvent('filechooser', {timeout: 15_000}),
                page.locator('#e2e-file-trigger').click(),
            ]);
            await chooser.setFiles({name, mimeType: 'application/octet-stream', buffer: bytes});
        },
        async collectErrors() {
            const collected = {pageErrors: [], rejections: [], panics: [], crashOverlays: [], consoleErrors: [],
                badResponses: []};
            for (const page of pages) {
                const capture = page.__capture;
                if (capture) {
                    collected.pageErrors.push(...capture.pageErrors);
                    collected.panics.push(...capture.panics);
                    collected.consoleErrors.push(...capture.consoleErrors);
                    collected.badResponses.push(...capture.badResponses
                        .filter(item => isLocalAssetHost(item.url) && item.status !== 404));
                }
                if (!page.isClosed()) {
                    try {
                        const pageState = await page.evaluate(() => ({
                            rejections: window.__e2e?.rejections ?? [],
                            errors: window.__e2e?.errors ?? [],
                            crash: Boolean(document.querySelector('.rw-crash-wrapper')),
                            crashText: document.querySelector('.rw-crash-error')?.textContent ?? null,
                        }));
                        collected.rejections.push(...pageState.rejections);
                        collected.pageErrors.push(...pageState.errors);
                        if (pageState.crash) collected.crashOverlays.push(pageState.crashText ?? '(no text)');
                    } catch {
                        // Page already navigating/closed; Playwright listeners still captured errors.
                    }
                }
            }
            collected.pageErrors = [...new Set(collected.pageErrors)];
            collected.rejections = [...new Set(collected.rejections)];
            collected.panics = [...new Set(collected.panics)];
            collected.consoleErrors = [...new Set(collected.consoleErrors)];
            for (const error of collected.pageErrors) addGlobalError(spec.id, 'pageerror', error);
            for (const error of collected.rejections) addGlobalError(spec.id, 'unhandledrejection', error);
            for (const error of collected.panics) addGlobalError(spec.id, 'panic', error);
            for (const error of collected.crashOverlays) addGlobalError(spec.id, 'crash-overlay', error);
            return collected;
        },
    };

    try {
        await spec.run(session, measured, expect);
    } catch (error) {
        failures.push(`threw: ${error?.message ?? error}`);
        if (error?.stack) measured.stack = String(error.stack).split('\n').slice(0, 6).join('\n');
    }

    // Always gather page errors before teardown, even when the check threw.
    if (spec.id !== 'no_uncaught_errors') {
        try {
            await session.collectErrors();
        } catch {
            // Ignore collection failures.
        }
    }

    if (spec.id === 'no_uncaught_errors') {
        const unique = [...globalErrors];
        measured.pageErrors = unique.filter(item => item.source === 'pageerror').map(item => `${item.check}: ${item.message}`);
        measured.rejections = unique.filter(item => item.source === 'unhandledrejection').map(item => `${item.check}: ${item.message}`);
        measured.panics = unique.filter(item => item.source === 'panic').map(item => `${item.check}: ${item.message}`);
        measured.crashOverlays = unique.filter(item => item.source === 'crash-overlay').map(item => `${item.check}: ${item.message}`);
        expect('no page errors', measured.pageErrors.length === 0);
        expect('no unhandled rejections', measured.rejections.length === 0);
        expect('no panics', measured.panics.length === 0);
        expect('no crash overlays', measured.crashOverlays.length === 0);
    }

    if (failures.length > 0) {
        await mkdir(OUT, {recursive: true});
        for (const [index, page] of pages.entries()) {
            if (page.isClosed()) continue;
            try {
                await page.screenshot({path: join(OUT, `failed-${spec.id}-${index + 1}.png`)});
            } catch {
                // Screenshots are best effort.
            }
        }
    }

    if (!spec.keepPagesOpen) {
        for (const page of opened) {
            if (!page.isClosed()) await page.close().catch(() => {});
        }
    }

    results.push({
        section: spec.section,
        id: spec.id,
        title: spec.title,
        expected: spec.expected,
        status: failures.length === 0 ? 'passed' : 'failed',
        failures,
        measured,
        durationMs: Date.now() - started,
    });
    const badge = failures.length === 0 ? 'PASS' : 'FAIL';
    console.log(`[${badge}] ${spec.id} (${Math.round((Date.now() - started) / 100) / 10}s)` +
        (failures.length ? ` — ${failures.join('; ')}` : ''));
}

/* ------------------------------------------------------------------ */
/* Main                                                                */
/* ------------------------------------------------------------------ */

async function main() {
    console.log(`RustWarp production E2E against ${BASE_URL}`);
    const browser = await chromium.launch({
        channel: 'chromium',
        executablePath: process.env.CHROMIUM_PATH,
        headless: process.env.E2E_HEADED !== '1',
        args: GPU_ARGS,
    });
    try {
        const contextOptions = {viewport: {width: 1280, height: 720}, locale: 'en-US'};
        browser.__routeContext = await browser.newContext(contextOptions);
        browser.__fileContext = await browser.newContext(contextOptions);
        await browser.__routeContext.addInitScript(pageInit);
        await browser.__fileContext.addInitScript(pageInit);

        // Addon persistence needs its own page handles that survive reloads.
        const addonsContext = await browser.newContext(contextOptions);
        await addonsContext.addInitScript(pageInit);
        const addonsPage = await addonsContext.newPage();
        addonsPage.__capture = capturePage(addonsPage);
        browser.__addonsContext = addonsContext;
        browser.__addonsPage = addonsPage;

        // The addon and file checks reuse one page across checks (real reloads, real
        // state), so their pages outlive a single check.
        for (const spec of checks) {
            if (spec.section === 'Addons' || spec.section === 'Load/Save') spec.keepPagesOpen = true;
        }

        for (const spec of checks) await runCheck(browser, spec);
        await addonsContext.close().catch(() => {});
    } finally {
        await browser.close().catch(() => {});
    }

    const failed = results.filter(result => result.status === 'failed');
    const payload = {
        baseUrl: BASE_URL,
        finishedAt: nowIso(),
        runUrl: process.env.GITHUB_SERVER_URL && process.env.GITHUB_RUN_ID
            ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`
            : null,
        commit: process.env.GITHUB_SHA ?? null,
        passed: results.length - failed.length,
        failed: failed.length,
        checks: results,
    };
    await mkdir(OUT, {recursive: true});
    await writeFile(join(OUT, 'prod-e2e.json'), `${JSON.stringify(payload, null, 2)}\n`);
    const markdown = renderMarkdown(payload, failed);
    await writeFile(join(OUT, 'prod-e2e.md'), markdown);
    console.log(markdown);
    if (failed.length > 0) process.exitCode = 1;
}

const escapeCell = value => String(value ?? '')
    .replace(/\|/g, '\\|')
    .replace(/\r?\n/g, ' ')
    .replace(/`/g, "'");

const compact = (value, limit = 700) => {
    let text;
    try {
        text = JSON.stringify(value);
    } catch {
        text = String(value);
    }
    if (text === undefined) text = String(value);
    return text.length > limit ? `${text.slice(0, limit)}…` : text;
};

function renderMarkdown(payload, failed) {
    const lines = [];
    lines.push(`## Production E2E — ${payload.baseUrl}`);
    lines.push('');
    if (payload.runUrl) lines.push(`- Run: ${payload.runUrl}`);
    if (payload.commit) lines.push(`- Commit: \`${payload.commit}\``);
    lines.push(`- Result: **${payload.passed} passed, ${payload.failed} failed** of ${payload.checks.length} checks`);
    lines.push('');
    let section = null;
    for (const check of payload.checks) {
        if (check.section !== section) {
            section = check.section;
            lines.push('');
            lines.push(`### ${section}`);
            lines.push('');
            lines.push('| Check | Result | Expected | Key measured values |');
            lines.push('| --- | --- | --- | --- |');
        }
        const measured = check.measured ?? {};
        lines.push(`| \`${check.id}\` — ${escapeCell(check.title)} | ${check.status} | ${escapeCell(check.expected)} | \`${escapeCell(compact(measured, 320))}\` |`);
    }
    lines.push('');
    lines.push('### Failures');
    lines.push('');
    if (failed.length === 0) {
        lines.push('None.');
    } else {
        for (const check of failed) {
            lines.push(`- \`${check.id}\` — expected: ${check.expected}. Failed: ${check.failures.join('; ')}`);
        }
    }
    lines.push('');
    lines.push('### Measured values');
    lines.push('');
    for (const check of payload.checks) {
        lines.push(`<details><summary><code>${check.id}</code> — ${check.status}, ${check.durationMs} ms</summary>`);
        lines.push('');
        lines.push('```json');
        lines.push(JSON.stringify(check.measured ?? {}, null, 2));
        lines.push('```');
        if (check.failures.length > 0) {
            lines.push('');
            lines.push(`Failures: ${check.failures.join('; ')}`);
        }
        lines.push('');
        lines.push('</details>');
        lines.push('');
    }
    lines.push('');
    lines.push('### Method notes');
    lines.push('');
    lines.push('- `/addons` and `/addons.html` are canvas (egui) pages with no DOM controls, so the addon toggle is driven through the same `tw:addons` localStorage store the Addon Settings page writes; the editor reload then proves the runtime applied it.');
    const load = payload.checks.find(check => check.id === 'load_file_chooser');
    if (load) {
        const opened = load.measured?.ctrlOOpenedChooser;
        lines.push(`- File > Load: Ctrl+O opened the browser file chooser: \`${opened}\`.` +
            (opened === false ? ' The load itself used the host `loadProjectFile` command from a real DOM click (the menu item calls the same command).' : ''));
    }
    const drop = payload.checks.find(check => check.id === 'load_drag_drop');
    if (drop) {
        const native = drop.measured?.droppedDomEvent && !drop.measured?.usedDropFilesFallback;
        lines.push(`- File drag and drop: a real \`drop\` event on the editor canvas loaded the project: \`${Boolean(native)}\`.` +
            (native ? '' : ' It fell back to `window.rustwarpHost.dropFiles`, the function the Rust drop handler calls.'));
    }
    lines.push('- File > Save uses Ctrl+S; `showSaveFilePicker` is hidden so Chromium takes the plain-download path (the Firefox/Safari path).');
    lines.push('- File > New is issued through `tw.newProject`, the runtime command `File > New` sends (`crates/rw-gui/src/menu_bar.rs:1129`); the canvas menu itself is not DOM-addressable.');
    lines.push('');
    return lines.join('\n');
}

main().catch(error => {
    console.error(error);
    process.exitCode = 1;
});
