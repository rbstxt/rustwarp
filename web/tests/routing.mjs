#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-only
//
// Routing + asset-resolution verification for the built `web/dist` artifact.
//
// Runs a local HTTP server that reproduces Cloudflare Pages' serving rules
// (developers.cloudflare.com/pages/configuration/serving-pages/):
//
//   - a real file always wins (`/main.<hash>.js`, `/static/**`, `/sw.js`, …)
//   - `_redirects` runs before assets; a `200` rewrite to `/index.html`
//     answers `308 /` because Pages canonicalises that document
//   - `X.html` is 308-redirected to `X`, `/index.html` to `/`
//   - `.html` is attached for an extensionless name that has one
//   - anything else falls back to the root `index.html` (SPA fallback), unless
//     the build ships a top-level `404.html`
//
// against the `_redirects` and `_headers` files emitted into `web/dist`, so the
// production configuration is what gets exercised.
//
// Then, in real Chromium, it checks every route the router claims to support:
// direct access, reload, see-inside / fullscreen transitions, browser back and
// forward, `<title>`, and that no local asset request 404s.
//
// Usage (CI only; this repo does not run Playwright locally):
//   node web/tests/routing.mjs [--build web/dist] [--out web/tests/out/routing.json]

import assert from 'node:assert/strict';
import {createReadStream} from 'node:fs';
import {mkdir, readFile, readdir, stat, writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {createRequire} from 'node:module';
import {dirname, extname, join, resolve, sep} from 'node:path';
import {fileURLToPath} from 'node:url';

import {
    DEFAULT_PROJECT_ID,
    canonicalizeHashRoute,
    generateRoutePath,
    readHashRoute,
    resolveRoute,
    runtimeSearchParams,
    searchParamsToString,
} from '../routing.js';
import {addLoadNavigationTests} from './load-navigation.mjs';

const require = createRequire(import.meta.url);
const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..', '..');
const {chromium} = require(process.env.PLAYWRIGHT_MODULE ?? join(ROOT, 'tools/pixeldiff/node_modules/playwright'));

const args = process.argv.slice(2);
const argValue = (name, fallback) => {
    const index = args.indexOf(name);
    return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};
const BUILD = resolve(ROOT, argValue('--build', 'web/dist'));
const OUT = resolve(ROOT, argValue('--out', 'web/tests/out/routing.json'));
const TIMEOUT = Number(process.env.ROUTING_TIMEOUT_MS ?? 120_000);

// Hosted runners have no GPU; scratch-render needs SwiftShader there.
const GPU_ARGS = (process.env.ROUTING_GPU_ARGS ?? [
    '--use-angle=swiftshader',
    '--enable-unsafe-swiftshader',
    '--enable-unsafe-webgpu',
    '--enable-features=Vulkan',
    '--use-vulkan=swiftshader',
    '--use-webgpu-adapter=swiftshader',
    '--ignore-gpu-blocklist',
].join(' ')).split(/\s+/).filter(Boolean);

const MIME = {
    '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8', '.json': 'application/json',
    '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg',
    '.gif': 'image/gif', '.wav': 'audio/wav', '.mp3': 'audio/mpeg',
    '.ttf': 'font/ttf', '.woff': 'font/woff', '.woff2': 'font/woff2',
    '.wasm': 'application/wasm', '.gz': 'application/octet-stream',
    '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json',
};

/** Parses the Cloudflare `_headers` file into `[{pattern, headers}]` blocks. */
async function parseHeaders(file) {
    let text = '';
    try {
        text = await readFile(file, 'utf8');
    } catch {
        return [];
    }
    const blocks = [];
    let current = null;
    for (const line of text.split('\n')) {
        if (!line.trim() || line.trimStart().startsWith('#')) continue;
        if (!/^\s/.test(line)) {
            current = {pattern: line.trim(), headers: []};
            blocks.push(current);
        } else if (current) {
            const match = /^\s*([^:]+):\s*(.*)$/.exec(line);
            if (match) current.headers.push([match[1].trim(), match[2].trim()]);
        }
    }
    return blocks;
}

/**
 * Cloudflare matches `*` as one greedy splat and `:name` as one path segment.
 * Returns the captured splat, `null` for no segment, or `false` for no match.
 */
function matchRule(pattern, pathname) {
    if (!pattern.includes('*') && !pattern.includes(':')) return pathname === pattern ? null : false;
    const source = pattern
        .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
        .replace(/:([A-Za-z]\w*)/g, '[^/]+')
        .replace('*', '(.*)');
    const match = new RegExp(`^${source}$`).exec(pathname);
    return match === null ? false : (match[1] ?? null);
}

/** Applies `_headers` in file order, honouring `! Name` detaches. */
function headersFor(blocks, pathname) {
    const headers = new Map();
    for (const {pattern, headers: entries} of blocks) {
        if (matchRule(pattern, pathname) === false) continue;
        for (const [name, value] of entries) {
            if (name.startsWith('!')) headers.delete(name.slice(1).trim());
            else headers.set(name, value);
        }
    }
    return Object.fromEntries(headers);
}

/** Parses `_redirects` into `[{source, destination, code}]`. */
async function parseRedirects(file) {
    let text = '';
    try {
        text = await readFile(file, 'utf8');
    } catch {
        return [];
    }
    return text.split('\n')
        .map(line => line.trim())
        .filter(line => line && !line.startsWith('#'))
        .map(line => {
            const [source, destination, code] = line.split(/\s+/);
            return {source, destination, code: Number(code ?? 302)};
        });
}

async function startPagesServer(build) {
    const headers = await parseHeaders(join(build, '_headers'));
    const redirects = await parseRedirects(join(build, '_redirects'));
    const files = new Set();
    const walk = async (directory, prefix = '/') => {
        for (const entry of await readdir(directory, {withFileTypes: true})) {
            if (entry.name.startsWith('_')) continue;
            const path = join(directory, entry.name);
            const url = `${prefix}${entry.name}`;
            if (entry.isDirectory()) await walk(path, `${url}/`);
            else if (entry.isFile()) files.add(url);
        }
    };
    await walk(build);

    const missing = [];

    const server = createServer(async (request, response) => {
        const pathname = decodeURIComponent(new URL(request.url, 'http://pages.local').pathname);
        const base = headersFor(headers, pathname);
        const send = (status, file, extra = {}) => {
            response.writeHead(status, {
                ...base,
                'Content-Type': MIME[extname(file)] ?? 'application/octet-stream',
                'Document-Isolation-Policy': 'isolate-and-credentialless',
                ...extra,
            });
            if (request.method === 'HEAD' || status === 304) {
                response.end();
            } else {
                createReadStream(file).on('error', () => response.destroy()).pipe(response);
            }
        };
        const redirect = (status, location) => {
            response.writeHead(status, {...base, Location: location}).end();
        };
        // Pages canonicalises any real `…/index.html` document to its directory,
        // `/index.html` included (`308 Location: /`). A `200` rewrite whose
        // destination is `/index.html` is served through that same
        // normalisation, so it answers `308 /` rather than the shell.
        const isIndexDocument = target => target === '/index.html' || target.endsWith('/index.html');
        const directoryOf = target => target.slice(0, -'index.html'.length) || '/';

        // 1. `_redirects` runs before static assets on Pages, so a rule for a
        //    path that also has a file (e.g. `/addons` → `/index.html`, with
        //    `addons.html` in the build) is what decides the response.
        for (const rule of redirects) {
            const splat = matchRule(rule.source, pathname);
            if (splat === false) continue;
            const destination = rule.destination.replace(':splat', splat ?? '');
            // `200` is a rewrite: serve the destination at the original URL.
            // Anything else is a redirect; 404/451 are not supported by Pages.
            if (rule.code !== 200) return redirect(rule.code, destination);
            const target = destination.split('?')[0];
            if (isIndexDocument(target)) return redirect(308, directoryOf(target));
            if (files.has(target)) return send(200, join(build, target));
            // A rewrite to a missing asset is not a match; keep looking.
        }

        // 2. Pages strips `.html` with a 308 (`/editor.html` → `/editor`), so the
        //    real `editor.html` file existing does not prevent the redirect. The
        //    production E2E asserts that redirect and the `200` it lands on.
        if (isIndexDocument(pathname) && files.has(pathname)) {
            return redirect(308, directoryOf(pathname));
        }
        if (pathname.endsWith('.html') && files.has(pathname)) {
            return redirect(308, pathname.slice(0, -5));
        }

        // 3. Real files win over the fallback.
        if (pathname.endsWith('/') && files.has(`${pathname}index.html`)) {
            return send(200, join(build, `${pathname}index.html`));
        }
        if (files.has(pathname)) return send(200, join(build, pathname));

        // 4. Extensionless name that has an `.html` file (`/editor` → editor.html).
        if (!extname(pathname) && files.has(`${pathname}.html`)) {
            return send(200, join(build, `${pathname}.html`));
        }

        // 5. SPA fallback: any other path is the app shell — but only while the
        //    build has no top-level `404.html`, which takes over unmatched paths.
        if (files.has('/404.html')) return send(404, join(build, '404.html'));
        if (files.has('/index.html')) return send(200, join(build, 'index.html'));

        missing.push(pathname);
        response.writeHead(404, {...base, 'Content-Type': 'text/plain'}).end();
    });

    await new Promise((done, fail) => {
        server.once('error', fail);
        server.listen(0, '127.0.0.1', done);
    });
    return {
        origin: `http://127.0.0.1:${server.address().port}`,
        missing,
        close: async () => {
            server.closeAllConnections();
            await new Promise(done => server.close(done));
        },
    };
}

/* ------------------------------------------------------------------ */
/* Browser checks                                                      */
/* ------------------------------------------------------------------ */

const results = [];
const records = [];
const add = async (section, id, title, run) => {
    const started = Date.now();
    try {
        const details = await run();
        results.push({section, id, title, pass: true, details, ms: Date.now() - started});
        console.log(`PASS ${section} ${id} — ${title}`);
    } catch (error) {
        results.push({
            section, id, title, pass: false,
            details: {message: error.message.split('\n').slice(0, 20).join('\n')},
            ms: Date.now() - started,
        });
        console.log(`FAIL ${section} ${id} — ${title}\n  ${error.message}`);
    }
};

function expect(label, condition, extra = '') {
    if (!condition) throw new Error(`${label}${extra ? ` (${extra})` : ''}`);
}

const measure = page => page.evaluate(() => {
    const runtime = window.vm?.runtime;
    const maxClones = runtime?.runtimeOptions?.maxClones;
    return {
        pathname: location.pathname,
        search: location.search,
        hash: location.hash,
        title: document.title,
        playerOnly: window.rustwarpHost?.playerOnly ?? null,
        projectId: runtime?.targets ? true : null,
        targeting: window.vm?.editingTarget?.getName?.() ?? null,
        stageVisible: Boolean(document.getElementById('stage')?.offsetWidth),
        canvas: Boolean(document.getElementById('rustwarp-canvas')?.width > 0),
        runtime: runtime ? {
            fps: runtime.frameLoop?.framerate ?? null,
            turbo: Boolean(runtime.turboMode),
            interpolation: Boolean(runtime.interpolationEnabled),
            stageWidth: runtime.stageWidth ?? null,
            stageHeight: runtime.stageHeight ?? null,
            maxClones: maxClones === Infinity ? 'Infinity' : (maxClones ?? null),
            fencing: runtime.runtimeOptions?.fencing ?? null,
            miscLimits: runtime.runtimeOptions?.miscLimits ?? null,
            warpTimer: Boolean(runtime.compilerOptions?.warpTimer),
            username: runtime.ioDevices?.userData?._username ?? null,
        } : null,
    };
});

async function waitForEditor(page) {
    await page.waitForFunction(() => {
        const canvas = document.getElementById('rustwarp-canvas');
        return Boolean(window.vm?.runtime?.targets?.length) &&
            Boolean(canvas && canvas.width > 0 && canvas.height > 0);
    }, null, {timeout: TIMEOUT});
}

/**
 * Watches every local request on the page and returns the ones that did not
 * resolve to a 2xx/304. Asset resolution at nested paths is the whole point of
 * the webpack `publicPath` change, so this is the primary assertion.
 *
 * Aborted requests are ignored: navigating (the deliberate `reload()` below)
 * cancels in-flight font and WASM fetches, which surfaces as
 * `net::ERR_ABORTED` and is not an asset-resolution failure. A genuinely
 * unresolvable URL still appears either as an HTTP status >= 400 or as a
 * non-abort network error.
 */
function trackResponses(page, origin) {
    const bad = [];
    const seen = [];
    page.on('response', response => {
        const url = response.url();
        if (!url.startsWith(origin)) return;
        seen.push({url, status: response.status()});
        const status = response.status();
        if (status >= 400) bad.push({url, status});
    });
    page.on('requestfailed', request => {
        if (!request.url().startsWith(origin)) return;
        const errorText = request.failure()?.errorText ?? '';
        if (/ERR_ABORTED/.test(errorText)) return;
        bad.push({url: request.url(), status: errorText || 'failed'});
    });
    return {bad, seen};
}

/**
 * Sends a `raw` host command and returns the resulting route state, polling in
 * the page so a failure reports the real pathname / mode instead of only a
 * timeout. The Rust UI owns the mode, so the host handler is what a menu click
 * ultimately calls (`tw.setInEditor` from rw-gui/src/menu_bar.rs:1727).
 */
async function driveRoute(page, command, accept, timeout = 20_000) {
    const deadline = Date.now() + timeout;
    let state = null;
    // Sample immediately, after a microtask, and after the command settles: a push
    // that is reverted by the UI (`tw.setInEditor` echo) shows up as an intermediate
    // pathname, while a never-executed `syncHistoryUrl` shows nothing at all.
    const trace = await page.evaluate(async payload => {
        window.__routingErrors = [];
        window.__routingPageErrors = [];
        window.__routingConsole = [];
        // `reportError` (web/host.js) logs every swallowed command failure here, and
        // `enqueue` catches handler exceptions into it, so this is the only place a
        // failed route command shows up.
        if (!window.__routingConsoleHooked) {
            window.__routingConsoleHooked = true;
            const original = console.error;
            console.error = (...args) => {
                window.__routingConsole.push(args.map(arg =>
                    String(arg?.stack || arg?.message || arg)).join(' '));
                original.apply(console, args);
            };
        }
        for (const type of ['error', 'unhandledrejection']) {
            window.addEventListener(type, event => {
                window.__routingPageErrors.push(String(event.reason?.stack || event.message || event.reason));
            }, {once: true});
        }
        const snap = () => ({
            pathname: location.pathname,
            search: location.search,
            hash: location.hash,
            playerOnly: window.rustwarpHost?.playerOnly ?? null,
            canonical: document.querySelector('link[rel=canonical]')?.getAttribute('href') ?? null,
            historyLength: history.length,
            historyState: history.state,
            bodyBg: getComputedStyle(document.body).backgroundColor,
            htmlStyleBg: document.documentElement.style.background,
            errors: [...window.__routingErrors],
            pageErrors: [...window.__routingPageErrors],
            console: [...window.__routingConsole],
        });
        const before = snap();
        window.rustwarpHost.send(JSON.stringify(payload));
        const immediate = snap();
        await Promise.resolve();
        const microtask = snap();
        await new Promise(resolve => setTimeout(resolve, 150));
        return {before, immediate, microtask, settled: snap()};
    }, command);
    state = trace.settled;
    while (Date.now() < deadline) {
        if (accept(state)) {
            const {settled, ...rest} = trace;
            return {...state, trace: rest};
        }
        await page.waitForTimeout(50);
        state = await page.evaluate(() => ({
            pathname: location.pathname,
            search: location.search,
            hash: location.hash,
            playerOnly: window.rustwarpHost?.playerOnly ?? null,
            canonical: document.querySelector('link[rel=canonical]')?.getAttribute('href') ?? null,
            errors: window.__routingErrors ?? [],
        }));
    }
    const {settled: _settled, ...rest} = trace;
    throw new Error(`route did not update: ${JSON.stringify({state, trace: rest})}`);
}

const ROUTES = [
    {path: '/', mode: 'player'},
    {path: '/editor', mode: 'editor'},
    {path: '/fullscreen', mode: 'fullscreen'},
    {path: '/embed', mode: 'embed'},
    {path: '/addons', mode: 'addons'},
    {path: '/addons.html', mode: 'addons', redirect: '/addons'},
    {path: '/editor.html', mode: 'editor', redirect: '/editor'},
    {path: '/fullscreen.html', mode: 'fullscreen', redirect: '/fullscreen'},
    {path: '/embed.html', mode: 'embed', redirect: '/embed'},
    {path: '/10128407', mode: 'player'},
    {path: '/10128407/editor', mode: 'editor'},
    {path: '/10128407/fullscreen', mode: 'fullscreen'},
    {path: '/10128407/embed', mode: 'embed'},
    {path: '/10128407/', mode: 'player'},
];

async function main() {
    const buildInfo = await stat(BUILD).catch(() => null);
    assert.ok(buildInfo?.isDirectory(), `missing build directory ${BUILD}`);

    const site = await startPagesServer(BUILD);
    console.log(`Serving ${BUILD} at ${site.origin} with Cloudflare Pages rules`);

    // The pure router must agree with the expected mode for every route before
    // a browser is involved; a mismatch there is a routing-model bug.
    for (const route of ROUTES) {
        await add('Model', `model_${route.path}`, `${route.path} resolves as ${route.mode}`, () => {
            const resolved = resolveRoute({pathname: route.path.replace(/\.html$/, '')});
            const actual = resolved.addons ? 'addons' : resolved.fullscreen ? 'fullscreen'
                : resolved.embedded ? 'embed' : resolved.playerOnly ? 'player' : 'editor';
            expect('mode', actual === route.mode, `${actual} != ${route.mode}`);
            return {mode: actual, projectId: resolved.projectId};
        });
    }

    await add('Model', 'canonical_hash', '`/#10128407` canonicalises to `/10128407`', async () => {
        const {canonicalizeHashRoute} = await import('../routing.js');
        const next = canonicalizeHashRoute({pathname: '/', search: '', hash: '#10128407'});
        expect('canonical path', next === '/10128407', String(next));
        const withQuery = canonicalizeHashRoute({pathname: '/', search: '?fps=60', hash: '#10128407'});
        expect('search preserved', withQuery === '/10128407?fps=60', String(withQuery));
        return {next, withQuery};
    });

    // `WildcardRouter.onhashchange` replaces the hash away (same entry), then the
    // project-id change pushes the wildcard URL (new entry): `[/, /10128407]`.
    await add('Model', 'hash_two_step_history',
        'a hash URL replaces the hash away, then pushes the wildcard path', async () => {
            const {hashRouteHistory} = await import('../routing.js');
            const home = hashRouteHistory({pathname: '/', search: '', hash: '#10128407'});
            expect('replace step', home.replacedUrl === '/', String(home.replacedUrl));
            expect('push step', home.pushedUrl === '/10128407', String(home.pushedUrl));
            const editor = hashRouteHistory({pathname: '/editor', search: '', hash: '#10128407'});
            expect('editor replace', editor.replacedUrl === '/editor', String(editor.replacedUrl));
            expect('editor push', editor.pushedUrl === '/10128407/editor', String(editor.pushedUrl));
            const player = hashRouteHistory({pathname: '/10128407', search: '', hash: '#999'});
            expect('player replace keeps the path', player.replacedUrl === '/10128407',
                String(player.replacedUrl));
            expect('player push', player.pushedUrl === '/999', String(player.pushedUrl));
            // No id change on `/` (`#0` is the default project): nothing to push.
            const defaultId = hashRouteHistory({pathname: '/', search: '', hash: '#0'});
            expect('default id does not push',
                defaultId.pushedUrl === defaultId.replacedUrl,
                `${defaultId.replacedUrl} != ${defaultId.pushedUrl}`);
            return {home, editor, player};
        });

    await add('Model', 'document_titles',
        'document titles follow `web/index.html` and scratch-gui webpack titles', async () => {
            // scratch-gui webpack.config.js:188-222 and playground/render-interface.jsx:186-197.
            const html = await readFile(join(ROOT, 'web', 'index.html'), 'utf8');
            expect('shell title is the templated default', html.includes('<title><%= title %></title>'),
                html.slice(html.indexOf('<title>'), html.indexOf('<title>') + 40));
            const config = await readFile(join(ROOT, 'web', 'webpack.config.cjs'), 'utf8');
            const expected = {
                'index.html': 'RustWarp - Run Scratch projects faster',
                'editor.html': 'RustWarp - Run Scratch projects faster',
                'fullscreen.html': 'RustWarp - Run Scratch projects faster',
                'embed.html': 'Embedded Project - RustWarp',
                'addons.html': 'Addon Settings - RustWarp',
            };
            const missing = Object.entries(expected)
                .filter(([, title]) => !config.includes(`'${title}'`))
                .map(([page]) => page);
            expect('every page title declared', missing.length === 0, missing.join(', '));
            return {titles: expected};
        });

    await add('Model', 'routing_exports', 'every routing helper host.js imports exists', async () => {
        // A missing named export is `undefined` at runtime in the bundle (webpack
        // only warns), which silently disabled the URL push once already.
        const routing = await import('../routing.js');
        const required = [
            'canonicalProjectUrl', 'canonicalizeHashRoute', 'generateRoutePath',
            'resolveRoute', 'runtimeSearchParams', 'searchParamsToString',
            'readHashRoute', 'splitWildcardPath',
        ];
        const missing = required.filter(name => typeof routing[name] !== 'function');
        expect('all exports present', missing.length === 0, `missing: ${missing.join(', ')}`);
        return {required};
    });

    await add('Model', 'generate_route_path', 'generateRoutePath matches TurboWarp shape', async () => {
        expect('editor id', generateRoutePath({projectId: '104', playerOnly: false}) === '/104/editor');
        expect('player id', generateRoutePath({projectId: '104', playerOnly: true}) === '/104');
        expect('fullscreen id', generateRoutePath({projectId: '104', fullscreen: true}) === '/104/fullscreen');
        expect('editor default', generateRoutePath({projectId: DEFAULT_PROJECT_ID, playerOnly: false}) === '/editor');
        expect('player default', generateRoutePath({projectId: DEFAULT_PROJECT_ID, playerOnly: true}) === '/');
        return {ok: true};
    });

    // `WildcardRouter.parseURL` -> `parsePageType`: every page type that is not
    // `fullscreen` or `editor` is the player page. turbowarp.org answers the
    // unknown paths with a 404 page before the shell runs, but the client-side
    // fallback (used while RustWarp has no 404 document) must not boot the editor.
    await add('Model', 'unknown_paths_are_player',
        '`/foo`, `/104/foo` and `/index.html` resolve to the player page', async () => {
            const resolved = [];
            for (const pathname of ['/foo', '/104/foo', '/index.html']) {
                const route = resolveRoute({pathname});
                expect(`${pathname} player`, route.playerOnly === true, JSON.stringify(route));
                expect(`${pathname} not editor`, route.mode !== 'editor', route.mode);
                resolved.push({pathname, mode: route.mode});
            }
            // The bare `/` entry point is the TurboWarp homepage (player-only).
            const home = resolveRoute({pathname: '/'});
            expect('bare / homepage', home.playerOnly === true, String(home.playerOnly));
            expect('bare / default project', home.projectId === null, String(home.projectId));
            // `/editor` stays the editor.
            const editor = resolveRoute({pathname: '/editor'});
            expect('/editor not player', editor.playerOnly === false, String(editor.playerOnly));
            return {resolved, home: home.mode};
        });

    await add('Model', 'hash_loose_id',
        'a hash id may be followed by trailing text, like `/#(\\d+)/`', async () => {
            // `hash-parser-hoc.jsx:56`: `location.hash.match(/#(\d+)/)`.
            const loose = readHashRoute('#104abc');
            expect('loose hash id', loose?.projectId === '104', JSON.stringify(loose));
            expect('loose hash mode', loose?.mode === '', loose?.mode);
            expect('no leading digits', readHashRoute('#project104') === null);
            const canonical = canonicalizeHashRoute({
                pathname: '/', search: '', hash: '#104abc?token=abc',
            });
            expect('canonical path', canonical === '/104?token=abc', String(canonical));
            return {loose, canonical};
        });

    // A hash never selects a page type upstream: `#embed`, `#fullscreen`, `#embed/104`
    // and `#/104` are inert on turbowarp.org (`hash-parser-hoc.jsx:56` only reads
    // leading digits). `#104/editor` is project 104 on the player document, not the
    // editor, which production rewrites to `/104`.
    await add('Model', 'hash_never_selects_a_page_type',
        'a bare `#mode` hash is inert and `#<id>/editor` is still the player page', async () => {
            for (const hash of ['#embed', '#fullscreen', '#embed/104', '#/104', '#player']) {
                expect('no hash id', readHashRoute(hash) === null, hash);
                expect('not rewritten', canonicalizeHashRoute({pathname: '/', hash}) === null, hash);
                const route = resolveRoute({pathname: '/', hash});
                expect(`${hash} stays the homepage`, route.playerOnly === true &&
                    route.embedded === false && route.fullscreen === false, JSON.stringify(route));
            }
            const idFirst = resolveRoute({pathname: '/', hash: '#104/editor'});
            expect('#104/editor is project 104',
                idFirst.projectId === '104' && idFirst.playerOnly === true, JSON.stringify(idFirst));
            return {ok: true};
        });

    // The `?embed` / `?player` / `?fullscreen` query strings are a RustWarp-only
    // extension for its static host; turbowarp.org ignores them, so they must not
    // switch an editor or project document out of its pathname mode.
    await add('Model', 'mode_query_only_on_root',
        '`?embed` / `?player` / `?fullscreen` only apply to `/`, never to a path', async () => {
            for (const search of ['?embed', '?player=1', '?fullscreen=1']) {
                const home = resolveRoute({pathname: '/', search});
                expect(`${search} switches /`, home.playerOnly === true, JSON.stringify(home));
                const editor = resolveRoute({pathname: '/editor', search});
                expect(`${search} keeps /editor`, editor.playerOnly === false, JSON.stringify(editor));
                const project = resolveRoute({pathname: '/10128407', search});
                expect(`${search} keeps /<id> player`,
                    project.playerOnly === true && project.embedded === false &&
                    project.fullscreen === false, JSON.stringify(project));
            }
            return {ok: true};
        });

    await add('Model', 'addons_hash_is_not_a_project',
        '`/addons#123` keeps Addon Settings (the hash is an addon id)', async () => {
            // `render-interface.jsx` `handleClickAddonSettings` opens `addons#<addon id>`;
            // Addon Settings has `routingStyle="none"` and never rewrites its URL.
            const next = canonicalizeHashRoute({pathname: '/addons', search: '', hash: '#123'});
            expect('not rewritten', next === null, String(next));
            const route = resolveRoute({pathname: '/addons', hash: '#123'});
            expect('still addons', route.addons === true, JSON.stringify(route));
            return {next};
        });

    await add('Model', 'runtime_search_order',
        '`runtimeSearchParams` reproduces the upstream parameter order', async () => {
            const next = runtimeSearchParams({
                params: new URLSearchParams(),
                framerate: 60,
                interpolation: true,
                turbo: true,
                compilerOptions: {enabled: true, warpTimer: true},
                runtimeOptions: {maxClones: 500, miscLimits: false, fencing: false},
                isPlayerOnly: true,
            });
            const search = searchParamsToString(next);
            // tw-state-manager-hoc.jsx:401-481: fps, interpolate, turbo, stuck,
            // clones, offscreen, limitless (empty values lose their `=`).
            expect('order', search === '?fps=60&interpolate&turbo&stuck&clones=500&offscreen&limitless',
                search);
            const defaults = searchParamsToString(runtimeSearchParams({
                params: new URLSearchParams({fps: '60', turbo: ''}),
                framerate: 30,
                runtimeOptions: {maxClones: 300, miscLimits: true, fencing: true},
            }));
            expect('defaults dropped', defaults === '', defaults);
            expect('url readable', searchParamsToString(new URLSearchParams({
                project_url: 'https://projects.scratch.mit.edu/104',
            })) === '?project_url=https://projects.scratch.mit.edu/104',
            searchParamsToString(new URLSearchParams({project_url: 'https://projects.scratch.mit.edu/104'})));
            return {search, defaults};
        });

    // ---- Cloudflare Pages serving rules (HTTP only) --------------------
    // The browser checks below run against the mirror, so these assert the
    // emitted `_redirects` artifact against production's rules: Pages applies
    // `_redirects` before static assets and `308`s a `200` rewrite to
    // `/index.html` back to `/`. That combination silently sent `/editor`,
    // `/fullscreen`, `/embed` and `/addons` to the editor root in production.
    const request = async pathname => {
        const response = await fetch(`${site.origin}${pathname}`, {redirect: 'manual'});
        return {
            status: response.status,
            location: response.headers.get('location'),
            type: response.headers.get('content-type') ?? '',
            body: await response.text(),
        };
    };

    await add('Pages', 'no_index_redirect_targets',
        '`_redirects` never rewrites to `/index.html` (a `308 /` on Pages)', async () => {
            const rules = await parseRedirects(join(BUILD, '_redirects'));
            const bad = rules.filter(rule => {
                const target = rule.destination.split('?')[0];
                return rule.code === 200 && (target === '/index.html' || target.endsWith('/index.html'));
            });
            expect('no `/index.html` 200 rewrites', bad.length === 0,
                bad.map(rule => `${rule.source} ${rule.destination} ${rule.code}`).join(', '));
            return {rules: rules.map(rule => `${rule.source} ${rule.destination} ${rule.code}`)};
        });

    await add('Pages', 'top_level_pages_200',
        '`/editor`, `/fullscreen`, `/embed`, `/addons` answer 200 at their own URL', async () => {
            const answered = [];
            for (const pathname of ['/editor', '/fullscreen', '/embed', '/addons']) {
                const response = await request(pathname);
                expect(`${pathname} status`, response.status === 200,
                    `${response.status} → ${response.location ?? ''}`.trim());
                expect(`${pathname} no redirect`, response.location === null, String(response.location));
                expect(`${pathname} is html`, response.type.includes('text/html'), response.type);
                answered.push({pathname, status: response.status});
            }
            return {answered};
        });

    await add('Pages', 'top_level_pages_own_document',
        'each top-level page serves its own `*.html` document', async () => {
            const documents = [];
            for (const name of ['editor', 'fullscreen', 'embed', 'addons']) {
                const response = await request(`/${name}`);
                const expected = await readFile(join(BUILD, `${name}.html`), 'utf8');
                expect(`${name} document`, response.body === expected,
                    `${response.body.length} bytes served, ${expected.length} in ${name}.html`);
                documents.push(`/${name} → ${name}.html`);
            }
            return {documents};
        });

    await add('Pages', 'html_extension_redirects',
        '`/X.html` 308-redirects to `/X`, which serves 200', async () => {
            const redirects = [];
            for (const name of ['editor', 'fullscreen', 'embed', 'addons']) {
                const response = await request(`/${name}.html`);
                expect(`${name}.html status`, response.status === 308, String(response.status));
                expect(`${name}.html location`, response.location === `/${name}`, String(response.location));
                const final = await request(`/${name}`);
                expect(`${name} final status`, final.status === 200, String(final.status));
                redirects.push(`/${name}.html → ${response.location} → ${final.status}`);
            }
            return {redirects};
        });

    await add('Pages', 'index_html_canonicalises',
        '`/index.html` 308-redirects to `/` (the rule the bug relied on)', async () => {
            const response = await request('/index.html');
            expect('status', response.status === 308, String(response.status));
            expect('location', response.location === '/', String(response.location));
            return {status: response.status, location: response.location};
        });

    await add('Pages', 'spa_fallback_nested',
        'nested `/<id>…` routes fall back to the shell without a redirect', async () => {
            const shell = await readFile(join(BUILD, 'index.html'), 'utf8');
            for (const pathname of ['/', '/104', '/104/editor', '/104/fullscreen', '/104/embed']) {
                const response = await request(pathname);
                expect(`${pathname} status`, response.status === 200,
                    `${response.status} → ${response.location ?? ''}`.trim());
                expect(`${pathname} no redirect`, response.location === null, String(response.location));
                expect(`${pathname} shell`, response.body === shell);
            }
            // A top-level `404.html` would disable the fallback above.
            const notFound = await stat(join(BUILD, '404.html')).catch(() => null);
            expect('no top-level 404.html', notFound === null);
            return {ok: true};
        });

    await add('Head', 'head_matches_turbowarp',
        '`<head>` mirrors turbowarp.org: title, description, icons, manifest, no social tags',
        async () => {
            // reference/scratch-gui/src/playground/index.ejs:4-12 is the whole head
            // of turbowarp.org: charset, viewport, google, description, title,
            // apple-touch-icon and manifest. TurboWarp ships no `og:*` or `twitter:*`
            // tags, so RustWarp must not either.
            const response = await request('/editor');
            const html = response.body;
            const head = html.slice(0, html.indexOf('</head>'));
            // The production build minifies the document (html-minifier-terser), which drops
            // the attribute quotes: `content="a b"` stays quoted but `href=/favicon.ico` and
            // `rel=manifest` do not. Parse the attributes instead of regexing quoted forms.
            const tags = [...head.matchAll(/<(meta|link)\s([^>]*)>/gi)].map(([, name, rest]) => ({
                name: name.toLowerCase(),
                attrs: Object.fromEntries([...rest.matchAll(/([\w:-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g)]
                    .map(([, key, double, single, bare]) => [key.toLowerCase(), double ?? single ?? bare ?? ''])),
            }));
            const meta = name => tags.find(tag => tag.name === 'meta' && tag.attrs.name === name)?.attrs.content ?? null;
            const link = rel => tags.find(tag => tag.name === 'link' && tag.attrs.rel === rel)?.attrs.href ?? null;

            expect('title', /<title>RustWarp - Run Scratch projects faster<\/title>/.test(head),
                /<title>([^<]*)<\/title>/.exec(head)?.[1] ?? null);
            expect('description is TurboWarp\'s text',
                meta('description') === 'RustWarp is a Scratch mod with a compiler to run projects faster, ' +
                    'dark mode for your eyes, a bunch of addons to improve the editor, and more.',
                String(meta('description')));
            expect('apple-touch-icon', link('apple-touch-icon') === '/images/apple-touch-icon.png',
                String(link('apple-touch-icon')));
            expect('manifest', link('manifest') === '/manifest.webmanifest', String(link('manifest')));
            expect('favicon', link('icon') === '/favicon.ico', String(link('icon')));

            const social = tags.filter(tag => Object.keys(tag.attrs).some(key => key === 'property' || key === 'name') &&
                /^(?:og:|twitter:)/.test(tag.attrs.property ?? tag.attrs.name ?? ''));
            expect('no og:/twitter: tags', social.length === 0, JSON.stringify(social.map(tag => tag.attrs)));

            // Every head asset resolves, including the two splash icons the
            // manifest names and the manifest itself.
            const assets = ['/favicon.ico', '/images/apple-touch-icon.png',
                '/images/192.png', '/images/512.png', '/manifest.webmanifest'];
            const statuses = {};
            for (const pathname of assets) {
                const asset = await request(pathname);
                statuses[pathname] = {status: asset.status, type: asset.type};
                expect(`${pathname} 200`, asset.status === 200, String(asset.status));
                expect(`${pathname} not html`, !asset.type.includes('text/html'), asset.type);
            }
            expect('manifest is json',
                statuses['/manifest.webmanifest'].type.includes('application/manifest+json'),
                statuses['/manifest.webmanifest'].type);
            const manifest = JSON.parse((await request('/manifest.webmanifest')).body);
            expect('manifest name', manifest.name === 'RustWarp' && manifest.short_name === 'RustWarp',
                `${manifest.name} / ${manifest.short_name}`);
            expect('manifest icons', manifest.icons?.map(icon => icon.src).join(',') === 'images/192.png,images/512.png',
                JSON.stringify(manifest.icons));
            return {title: 'RustWarp - Run Scratch projects faster', statuses};
        });

    const browser = await chromium.launch({
        channel: 'chromium',
        executablePath: process.env.CHROMIUM_PATH,
        headless: process.env.ROUTING_HEADLESS !== '0',
        args: GPU_ARGS,
    });

    try {
        // Keep the run independent of Scratch's CDN.
        const context = await browser.newContext({
            viewport: {width: 1280, height: 720},
            locale: 'en-US',
        });
        // `?autoplay` (embed only) is observable through the VM call the host makes
        // (`playground/embed.jsx` `onProjectLoaded`: `vm.start(); vm.greenFlag();`).
        await context.addInitScript(() => {
            let vmValue;
            Object.defineProperty(window, 'vm', {
                configurable: true,
                get: () => vmValue,
                set: value => {
                    vmValue = value;
                    if (value && typeof value.greenFlag === 'function' && !value.__routingGreenFlagSpy) {
                        value.__routingGreenFlagSpy = true;
                        const original = value.greenFlag.bind(value);
                        value.greenFlag = (...args) => {
                            window.__routingGreenFlags = (window.__routingGreenFlags || 0) + 1;
                            return original(...args);
                        };
                    }
                },
            });
        });
        const projectBytes = await readFile(join(ROOT, 'web/default-project/project.json'));
        const svg = await readFile(join(ROOT, 'web/default-project/dango-cat.svg'));
        await context.route('https://projects.scratch.mit.edu/**', route => route.fulfill({
            status: 200, contentType: 'application/json', body: projectBytes,
            headers: {'access-control-allow-origin': '*'},
        }));
        await context.route('https://assets.scratch.mit.edu/**', route => route.fulfill({
            status: 200, contentType: 'image/svg+xml', body: svg,
            headers: {'access-control-allow-origin': '*'},
        }));
        await context.route(/^https:\/\/trampoline\.turbowarp\.(?:org|xyz)\//, route => route.fulfill({
            status: 200, contentType: 'application/json', body: '[]',
            headers: {'access-control-allow-origin': '*'},
        }));

        // ---- Direct access + reload at every route ------------------------
        for (const route of ROUTES) {
            await add('Direct', `direct_${route.path}`, `${route.path} boots and reloads without a 404 asset`,
                async () => {
                    const page = await context.newPage();
                    page.setDefaultTimeout(TIMEOUT);
                    const watch = trackResponses(page, site.origin);
                    try {
                        const response = await page.goto(`${site.origin}${route.path}`, {
                            waitUntil: 'domcontentloaded',
                            timeout: TIMEOUT,
                        });
                        expect('HTTP status', response.status() === 200, String(response.status()));
                        if (route.mode === 'addons') {
                            await page.waitForFunction(() => {
                                const canvas = document.getElementById('rustwarp-canvas');
                                return document.title.startsWith('Addon Settings') &&
                                    Boolean(canvas && canvas.width > 100 && canvas.height > 100);
                            }, null, {timeout: TIMEOUT});
                            expect('no VM on /addons', await page.evaluate(() => typeof window.vm === 'undefined'));
                        } else {
                            await waitForEditor(page);
                        }
                        const before = await measure(page);
                        expect('final path', before.pathname === (route.redirect ?? route.path),
                            `${before.pathname} != ${route.redirect ?? route.path}`);

                        // Reload at the same depth: this is the case that used to
                        // request `/<id>/main.<hash>.js` and receive HTML.
                        await page.reload({waitUntil: 'domcontentloaded', timeout: TIMEOUT});
                        if (route.mode === 'addons') {
                            await page.waitForFunction(() => document.title.startsWith('Addon Settings'),
                                null, {timeout: TIMEOUT});
                        } else {
                            await waitForEditor(page);
                        }
                        const after = await measure(page);
                        expect('path after reload', after.pathname === before.pathname);
                        expect('no local 4xx', watch.bad.length === 0, JSON.stringify(watch.bad.slice(0, 5)));
                        expect('loaded the hashed bundle', watch.seen.some(item =>
                            /^\/(?:main|early-preload|external-assets)\.[0-9a-f]+\.js$/.test(new URL(item.url).pathname)));
                        return {pathname: after.pathname, requests: watch.seen.length};
                    } finally {
                        await page.close();
                    }
                });
        }

        // ---- Homepage ------------------------------------------------------
        await add('Homepage', 'root_is_homepage',
            '`/` is the player-only homepage with the default project', async () => {
                const page = await context.newPage();
                page.setDefaultTimeout(TIMEOUT);
                try {
                    await page.goto(`${site.origin}/`, {waitUntil: 'domcontentloaded', timeout: TIMEOUT});
                    await waitForEditor(page);
                    await page.waitForFunction(() => {
                        const probe = window.__rustwarpProjectPage?.();
                        if (!probe) return false;
                        const data = JSON.parse(probe);
                        return Boolean(data.projectInput && data.featured && data.footerTop);
                    }, null, {timeout: TIMEOUT});
                    await page.waitForFunction(
                        () => document.title === 'RustWarp - Run Scratch projects faster',
                        null, {timeout: 30_000});
                    const state = await measure(page);
                    // `render-interface.jsx`: isHomepage = isPlayerOnly && !isFullScreen.
                    expect('homepage (player) mode', state.playerOnly === true, String(state.playerOnly));
                    expect('pathname /', state.pathname === '/', state.pathname);
                    expect('default title', state.title === 'RustWarp - Run Scratch projects faster', state.title);
                    expect('default fps', state.runtime.fps === 30, String(state.runtime.fps));
                    expect('turbo off', state.runtime.turbo === false, String(state.runtime.turbo));
                    const probe = await page.evaluate(() => JSON.parse(window.__rustwarpProjectPage()));
                    expect('project input drawn', Array.isArray(probe.projectInput));
                    expect('featured projects drawn', Array.isArray(probe.featured));
                    return {title: state.title, runtime: state.runtime};
                } finally {
                    await page.close();
                }
            });

        await addLoadNavigationTests({add, context, origin: site.origin, projectBytes, timeout: TIMEOUT});

        // ---- Navigation: homepage <-> editor, pushState/popstate -----------
        await add('Navigation', 'home_editor_roundtrip',
            '`/` → editor pushes `/editor`, back pops `/` and forward returns', async () => {
                const page = await context.newPage();
                page.setDefaultTimeout(TIMEOUT);
                try {
                    await page.goto(`${site.origin}/`, {waitUntil: 'domcontentloaded', timeout: TIMEOUT});
                    await waitForEditor(page);
                    const home = await measure(page);
                    expect('starts on the homepage', home.playerOnly === true, String(home.playerOnly));

                    const editor = await driveRoute(page,
                        {type: 'raw', method: 'tw.setInEditor', args_json: '[true]'},
                        state => state.pathname === '/editor');
                    expect('editor path', editor.playerOnly === false, JSON.stringify(editor));

                    const backToHome = await driveRoute(page,
                        {type: 'raw', method: 'tw.setInEditor', args_json: '[false]'},
                        state => state.pathname === '/');
                    expect('homepage restored', backToHome.playerOnly === true, JSON.stringify(backToHome));

                    await page.goBack({waitUntil: 'domcontentloaded', timeout: TIMEOUT});
                    await page.waitForFunction(() => location.pathname === '/editor', null, {timeout: TIMEOUT});
                    const back = await measure(page);
                    expect('back to editor', back.playerOnly === false, String(back.playerOnly));

                    await page.goForward({waitUntil: 'domcontentloaded', timeout: TIMEOUT});
                    await page.waitForFunction(() => location.pathname === '/', null, {timeout: TIMEOUT});
                    const forward = await measure(page);
                    expect('forward to homepage', forward.playerOnly === true, String(forward.playerOnly));
                    return {home: home.pathname, editor: editor.pathname, back: back.pathname, forward: forward.pathname};
                } finally {
                    await page.close();
                }
            });

        // ---- URL parameters applied at startup -----------------------------
        await add('Params', 'runtime_parameters',
            'fps, turbo, interpolate, clones, offscreen, limitless, size, username, stuck', async () => {
                const page = await context.newPage();
                page.setDefaultTimeout(TIMEOUT);
                try {
                    const search = '?fps=60&turbo&interpolate&clones=5&offscreen&limitless'
                        + '&size=640x480&username=RoutingUser&stuck';
                    await page.goto(`${site.origin}/editor${search}`, {
                        waitUntil: 'domcontentloaded', timeout: TIMEOUT,
                    });
                    await waitForEditor(page);
                    const state = await measure(page);
                    expect('fps 60', state.runtime.fps === 60, String(state.runtime.fps));
                    expect('turbo on', state.runtime.turbo === true);
                    expect('interpolation on', state.runtime.interpolation === true);
                    expect('clones 5', state.runtime.maxClones === 5, String(state.runtime.maxClones));
                    expect('offscreen disables fencing', state.runtime.fencing === false,
                        String(state.runtime.fencing));
                    expect('limitless disables misc limits', state.runtime.miscLimits === false,
                        String(state.runtime.miscLimits));
                    expect('size 640x480',
                        state.runtime.stageWidth === 640 && state.runtime.stageHeight === 480,
                        `${state.runtime.stageWidth}x${state.runtime.stageHeight}`);
                    expect('username from URL', state.runtime.username === 'RoutingUser',
                        String(state.runtime.username));
                    expect('stuck keeps the warp timer', state.runtime.warpTimer === true);
                    return {runtime: state.runtime};
                } finally {
                    await page.close();
                }
            });

        await add('Params', 'project_title_parameter',
            '`?project_title=` replaces the default document title', async () => {
                const page = await context.newPage();
                page.setDefaultTimeout(TIMEOUT);
                try {
                    await page.goto(`${site.origin}/editor?project_title=URL%20Title`, {
                        waitUntil: 'domcontentloaded', timeout: TIMEOUT,
                    });
                    await waitForEditor(page);
                    await page.waitForFunction(() => document.title === 'URL Title - RustWarp',
                        null, {timeout: 30_000});
                    return {title: await page.title()};
                } finally {
                    await page.close();
                }
            });

        await add('Params', 'token_hash_and_search',
            '`#<id>?token=` and `/<id>?token=` reach projects.scratch.mit.edu', async () => {
                const page = await context.newPage();
                page.setDefaultTimeout(TIMEOUT);
                const requested = [];
                await page.route('https://projects.scratch.mit.edu/**', route => {
                    requested.push(route.request().url());
                    return route.fulfill({
                        status: 200, contentType: 'application/json', body: projectBytes,
                        headers: {'access-control-allow-origin': '*'},
                    });
                });
                try {
                    await page.goto(`${site.origin}/#104?token=hash-token`, {
                        waitUntil: 'domcontentloaded', timeout: TIMEOUT,
                    });
                    await waitForEditor(page);
                    await page.waitForFunction(() => location.hash === '' && location.pathname === '/104',
                        null, {timeout: 30_000});
                    const hashState = await measure(page);
                    expect('hash project path', hashState.pathname === '/104', hashState.pathname);
                    expect('hash token fetched', requested.some(url => url.includes('token=hash-token')),
                        JSON.stringify(requested));
                    expect('hash project page mode', hashState.playerOnly === true);

                    await page.goto(`${site.origin}/104?token=search-token`, {
                        waitUntil: 'domcontentloaded', timeout: TIMEOUT,
                    });
                    await waitForEditor(page);
                    expect('search token fetched', requested.some(url => url.includes('token=search-token')),
                        JSON.stringify(requested));
                    return {requested};
                } finally {
                    await page.close();
                }
            });

        await add('Params', 'autoplay_embed',
            '`?autoplay` fires the green flag in the embed; without it it does not', async () => {
                const playing = await context.newPage();
                playing.setDefaultTimeout(TIMEOUT);
                try {
                    await playing.goto(`${site.origin}/104/embed?autoplay`, {
                        waitUntil: 'domcontentloaded', timeout: TIMEOUT,
                    });
                    await waitForEditor(playing);
                    await playing.waitForFunction(() => (window.__routingGreenFlags ?? 0) > 0,
                        null, {timeout: 30_000});
                } finally {
                    await playing.close();
                }
                const idle = await context.newPage();
                idle.setDefaultTimeout(TIMEOUT);
                try {
                    await idle.goto(`${site.origin}/104/embed`, {
                        waitUntil: 'domcontentloaded', timeout: TIMEOUT,
                    });
                    await waitForEditor(idle);
                    await idle.waitForTimeout(750);
                    const flags = await idle.evaluate(() => window.__routingGreenFlags ?? 0);
                    expect('no green flag without ?autoplay', flags === 0, String(flags));
                    return {idleFlags: flags};
                } finally {
                    await idle.close();
                }
            });

        await add('Params', 'embed_display_parameters',
            '`?settings-button=0`, `?fullscreen-background=` and `?addons` boot the embed', async () => {
                const page = await context.newPage();
                page.setDefaultTimeout(TIMEOUT);
                const errors = [];
                page.on('pageerror', error => errors.push(String(error)));
                try {
                    await page.goto(`${site.origin}/104/embed?settings-button=0&fullscreen-background=%23ff0000&addons`, {
                        waitUntil: 'domcontentloaded', timeout: TIMEOUT,
                    });
                    await waitForEditor(page);
                    const state = await measure(page);
                    // `embed.jsx` does not rewrite the URL (routingStyle="none").
                    expect('embed path kept', state.pathname === '/104/embed', state.pathname);
                    expect('embedded route', state.playerOnly === true, String(state.playerOnly));
                    expect('no page errors', errors.length === 0, errors.join('\n'));
                    return {errors};
                } finally {
                    await page.close();
                }
            });

        // ---- Project metadata / title / robots -----------------------------
        await add('Meta', 'project_title_and_indexable',
            'project metadata sets `<title>` and removes `robots=noindex`', async () => {
                const page = await context.newPage();
                page.setDefaultTimeout(TIMEOUT);
                await page.route('https://trampoline.turbowarp.org/api/projects/**', route => route.fulfill({
                    status: 200,
                    contentType: 'application/json',
                    body: JSON.stringify({
                        id: 104,
                        title: 'Routing Meta',
                        project_token: 'meta-token',
                        author: {id: 139, username: 'andresmh'},
                    }),
                    headers: {'access-control-allow-origin': '*'},
                }));
                try {
                    await page.goto(`${site.origin}/104`, {waitUntil: 'domcontentloaded', timeout: TIMEOUT});
                    await waitForEditor(page);
                    await page.waitForFunction(() => document.title === 'Routing Meta - RustWarp',
                        null, {timeout: 30_000});
                    const noindex = await page.evaluate(() =>
                        Boolean(document.querySelector('meta[name="robots"][content="noindex"]')));
                    expect('no noindex after a successful lookup', noindex === false);
                    return {title: await page.title()};
                } finally {
                    await page.close();
                }
            });

        await add('Meta', 'unshared_adds_noindex',
            'a failed project metadata lookup adds `robots=noindex`', async () => {
                const page = await context.newPage();
                page.setDefaultTimeout(TIMEOUT);
                await page.route('https://trampoline.turbowarp.org/api/projects/**', route => route.fulfill({
                    status: 404,
                    contentType: 'application/json',
                    body: '{}',
                    headers: {'access-control-allow-origin': '*'},
                }));
                try {
                    await page.goto(`${site.origin}/104`, {waitUntil: 'domcontentloaded', timeout: TIMEOUT});
                    await page.waitForFunction(() =>
                        Boolean(document.querySelector('meta[name="robots"][content="noindex"]')),
                    null, {timeout: 30_000});
                    return {noindex: true};
                } finally {
                    await page.close();
                }
            });

        // ---- Absolute asset URLs, whatever the depth ----------------------
        await add('Assets', 'asset_urls_rooted', 'nested routes request assets from the origin root', async () => {
            const page = await context.newPage();
            page.setDefaultTimeout(TIMEOUT);
            const watch = trackResponses(page, site.origin);
            try {
                await page.goto(`${site.origin}/10128407/editor`, {
                    waitUntil: 'domcontentloaded', timeout: TIMEOUT,
                });
                await waitForEditor(page);
                const scripts = await page.evaluate(() => Array.from(document.querySelectorAll('script[src]'))
                    .map(script => new URL(script.src).pathname));
                expect('rooted scripts', scripts.every(path => path.startsWith('/') && !path.startsWith('/10128407/')),
                    JSON.stringify(scripts));
                const wasm = watch.seen.filter(item => new URL(item.url).pathname.endsWith('.wasm'));
                expect('wasm loaded', wasm.length > 0, JSON.stringify(watch.seen.map(i => i.url).slice(0, 10)));
                const icon = await page.evaluate(() =>
                    new URL(document.querySelector('link[rel=icon]').getAttribute('href'), location.href).pathname);
                expect('rooted favicon', icon === '/favicon.ico', icon);
                return {scripts, icon};
            } finally {
                await page.close();
            }
        });

        await add('Assets', 'sw_and_fonts', 'service worker and static fonts resolve at a nested route', async () => {
            const page = await context.newPage();
            page.setDefaultTimeout(TIMEOUT);
            const watch = trackResponses(page, site.origin);
            try {
                await page.goto(`${site.origin}/10128407/fullscreen`, {
                    waitUntil: 'domcontentloaded', timeout: TIMEOUT,
                });
                await waitForEditor(page);
                const sw = await page.evaluate(async () => {
                    const response = await fetch('/sw.js');
                    const text = await response.text();
                    return {status: response.status, cacheable: /rustwarp-static-/.test(text)};
                });
                expect('sw.js 200', sw.status === 200, String(sw.status));
                expect('sw.js is the worker', sw.cacheable);
                const fonts = await page.evaluate(async () => {
                    const urls = ['/static/fonts/NotoSans-Medium.ttf'];
                    const statuses = [];
                    for (const url of urls) statuses.push((await fetch(url)).status);
                    return statuses;
                });
                expect('font 200', fonts.every(status => status === 200), JSON.stringify(fonts));
                expect('no local 4xx', watch.bad.length === 0, JSON.stringify(watch.bad.slice(0, 5)));
                return {sw, fonts};
            } finally {
                await page.close();
            }
        });

        // ---- See inside / See project page / fullscreen -------------------
        await add('Transitions', 'player_editor_roundtrip',
            '`/10128407` → editor → player updates the pathname each time', async () => {
                const page = await context.newPage();
                page.setDefaultTimeout(TIMEOUT);
                try {
                    await page.goto(`${site.origin}/10128407`, {
                        waitUntil: 'domcontentloaded', timeout: TIMEOUT,
                    });
                    await waitForEditor(page);
                    const player = await measure(page);
                    expect('starts player-only', player.playerOnly === true);
                    expect('player path', player.pathname === '/10128407', player.pathname);

                    // "See inside" flips mode through `tw.setInEditor`, the same
                    // command the Rust menu bar sends (rw-gui menu_bar.rs:1727).
                    const editor = await driveRoute(page,
                        {type: 'raw', method: 'tw.setInEditor', args_json: '[true]'},
                        state => state.pathname === '/10128407/editor');
                    expect('editor mode', editor.playerOnly === false, JSON.stringify(editor));

                    const back = await driveRoute(page,
                        {type: 'raw', method: 'tw.setInEditor', args_json: '[false]'},
                        state => state.pathname === '/10128407');
                    expect('player mode restored', back.playerOnly === true, JSON.stringify(back));
                    return {player: player.pathname, editor: editor.pathname};
                } finally {
                    await page.close();
                }
            });

        await add('Transitions', 'fullscreen_toggle',
            'fullscreen transition pushes `/<id>/fullscreen` and back', async () => {
                const page = await context.newPage();
                page.setDefaultTimeout(TIMEOUT);
                try {
                    await page.goto(`${site.origin}/10128407/editor`, {
                        waitUntil: 'domcontentloaded', timeout: TIMEOUT,
                    });
                    await waitForEditor(page);
                    // The stage header dispatches `setFullScreen(true)` and the state
                    // manager pushes `/<id>/fullscreen` (scratch-gui
                    // containers/stage-header.jsx:101, tw-state-manager-hoc.jsx:384-399).
                    const full = await driveRoute(page,
                        {type: 'raw', method: 'tw.syncRoute', args_json: '[false,true]'},
                        state => state.pathname === '/10128407/fullscreen');
                    expect('search preserved', full.search === '', full.search);

                    const restored = await driveRoute(page,
                        {type: 'raw', method: 'tw.syncRoute', args_json: '[false,false]'},
                        state => state.pathname === '/10128407/editor');
                    expect('back to the editor', restored.playerOnly === false, JSON.stringify(restored));
                    return {fullscreen: full.pathname, restored: restored.pathname};
                } finally {
                    await page.close();
                }
            });

        await add('Transitions', 'query_preserved',
            '`?fps=60&turbo` survives editor ↔ player transitions', async () => {
                const page = await context.newPage();
                page.setDefaultTimeout(TIMEOUT);
                try {
                    await page.goto(`${site.origin}/10128407/editor?fps=60&turbo`, {
                        waitUntil: 'domcontentloaded', timeout: TIMEOUT,
                    });
                    await waitForEditor(page);
                    const state = await driveRoute(page,
                        {type: 'raw', method: 'tw.setInEditor', args_json: '[false]'},
                        next => next.pathname === '/10128407');
                    const params = new URLSearchParams(state.search);
                    expect('fps kept', params.get('fps') === '60', state.search);
                    expect('turbo kept', params.has('turbo'), state.search);
                    return {search: state.search};
                } finally {
                    await page.close();
                }
            });

        await add('Transitions', 'title_updates',
            '`<title>` follows the project metadata rules', async () => {
                const page = await context.newPage();
                page.setDefaultTimeout(TIMEOUT);
                try {
                    await page.goto(`${site.origin}/editor`, {
                        waitUntil: 'domcontentloaded', timeout: TIMEOUT,
                    });
                    await waitForEditor(page);
                    // The wasm UI owns `document.title`; it sets the default title once
                    // the project metadata event has been applied.
                    await page.waitForFunction(
                        () => document.title === 'RustWarp - Run Scratch projects faster',
                        null, {timeout: 30_000},
                    );
                    await page.evaluate(() => window.rustwarpHost.send(JSON.stringify({
                        type: 'raw', method: 'setProjectTitle', args_json: '["Routing smoke"]',
                    })));
                    await page.evaluate(() => window.rustwarpHost.resyncState());
                    await page.waitForFunction(() => document.title === 'Routing smoke - RustWarp',
                        null, {timeout: 30_000});
                    return {ok: true};
                } finally {
                    await page.close();
                }
            });

        // ---- Browser back / forward --------------------------------------
        await add('History', 'back_forward',
            'browser back/forward restore the mode and the project id', async () => {
                const page = await context.newPage();
                page.setDefaultTimeout(TIMEOUT);
                try {
                    await page.goto(`${site.origin}/10128407/editor`, {
                        waitUntil: 'domcontentloaded', timeout: TIMEOUT,
                    });
                    await waitForEditor(page);
                    // Enter player mode from the editor, so history has two entries:
                    // `/10128407/editor` then `/10128407`.
                    const player = await driveRoute(page,
                        {type: 'raw', method: 'tw.setInEditor', args_json: '[false]'},
                        state => state.pathname === '/10128407');

                    await page.goBack({waitUntil: 'domcontentloaded', timeout: TIMEOUT});
                    await page.waitForFunction(() => location.pathname === '/10128407/editor',
                        null, {timeout: TIMEOUT});
                    await waitForEditor(page);
                    const back = await measure(page);
                    expect('back to editor', back.playerOnly === false, String(back.playerOnly));

                    await page.goForward({waitUntil: 'domcontentloaded', timeout: TIMEOUT});
                    await page.waitForFunction(() => location.pathname === '/10128407',
                        null, {timeout: TIMEOUT});
                    const forward = await measure(page);
                    expect('forward to player', forward.playerOnly === true, String(forward.playerOnly));
                    return {player: player.pathname, back: back.pathname, forward: forward.pathname};
                } finally {
                    await page.close();
                }
            });

        await add('History', 'hash_normalised',
            '`/#10128407` loads the project and rewrites to `/10128407`', async () => {
                const page = await context.newPage();
                page.setDefaultTimeout(TIMEOUT);
                try {
                    await page.goto(`${site.origin}/#10128407`, {
                        waitUntil: 'domcontentloaded', timeout: TIMEOUT,
                    });
                    await waitForEditor(page);
                    await page.waitForFunction(() => location.hash === '',
                        null, {timeout: 30_000});
                    const state = await measure(page);
                    expect('pathname', state.pathname === '/10128407', state.pathname);
                    expect('hash cleared', state.hash === '', state.hash);
                    return state.pathname;
                } finally {
                    await page.close();
                }
            });

        // Two-step history like `WildcardRouter.onhashchange` + the generated URL:
        // replace the hash away (same entry), then push the wildcard URL.
        for (const {hashPath, pushed, replaced} of [
            {hashPath: '/#10128407', pushed: '/10128407', replaced: '/'},
            {hashPath: '/editor#10128407', pushed: '/10128407/editor', replaced: '/editor'},
        ]) {
            await add('History', `hash_two_step_${pushed.replace(/\//g, '_')}`,
                '`' + hashPath + '` replaces to `' + replaced + '` then pushes `' + pushed + '`',
                async () => {
                    const page = await context.newPage();
                    page.setDefaultTimeout(TIMEOUT);
                    try {
                        await page.goto(`${site.origin}${hashPath}`, {
                            waitUntil: 'domcontentloaded', timeout: TIMEOUT,
                        });
                        await waitForEditor(page);
                        await page.waitForFunction(path => location.pathname === path,
                            pushed, {timeout: 30_000});
                        const state = await measure(page);

                        // The earlier entry is the hash-free document URL.
                        await page.goBack({waitUntil: 'domcontentloaded', timeout: TIMEOUT});
                        await page.waitForFunction(path => location.pathname === path,
                            replaced, {timeout: TIMEOUT});
                        const back = await measure(page);
                        expect('back has no hash', back.hash === '', back.hash);

                        await page.goForward({waitUntil: 'domcontentloaded', timeout: TIMEOUT});
                        await page.waitForFunction(path => location.pathname === path,
                            pushed, {timeout: TIMEOUT});
                        return {pathname: state.pathname, back: back.pathname, hash: state.hash};
                    } finally {
                        await page.close();
                    }
                });
        }

        await add('Loading', 'document_splashes',
            'each route shows its upstream spinner before either runtime bundle loads', async () => {
                const splashContext = await browser.newContext({serviceWorkers: 'block'});
                const page = await splashContext.newPage();
                // Keep the document in its pre-GUI phase.
                await page.route('**/*.js', route => route.abort());
                try {
                    // scratch-gui webpack.config.js:45-52,189-223,
                    // playground/index.ejs:31-46,132-142 and playground/embed.ejs:15-35.
                    const palette = {
                        '/': ['rgb(255, 255, 255)', 'rgb(76, 151, 255)'],
                        '/200': ['rgb(255, 255, 255)', 'rgb(76, 151, 255)'],
                        '/editor': ['rgb(76, 151, 255)', 'rgb(255, 255, 255)'],
                        '/200/editor': ['rgb(76, 151, 255)', 'rgb(255, 255, 255)'],
                        '/fullscreen': ['rgb(255, 255, 255)', 'rgb(76, 151, 255)'],
                        '/200/fullscreen': ['rgb(255, 255, 255)', 'rgb(76, 151, 255)'],
                        '/embed': ['rgb(255, 76, 76)', 'rgb(255, 255, 255)'],
                        '/200/embed': ['rgb(255, 76, 76)', 'rgb(255, 255, 255)'],
                    };
                    await page.addInitScript(() => {
                        const gui = new URLSearchParams(location.search).get('splashTheme');
                        if (gui) localStorage.setItem('tw:theme', JSON.stringify({gui, accent: 'blue'}));
                    });
                    for (const gui of ['light', 'dark']) {
                        for (const [path, light] of Object.entries(palette)) {
                            await page.goto(site.origin + path + '?locale=ja&splashTheme=' + gui,
                                {waitUntil: 'domcontentloaded'});
                            const splash = await page.locator('#rustwarp-splash').evaluate(element => {
                                const style = getComputedStyle(element);
                                const spinner = getComputedStyle(element.querySelector('.splash-spinner'), '::after');
                                return {
                                    colors: [style.backgroundColor, spinner.borderTopColor],
                                    display: style.display,
                                    text: element.innerText.trim(),
                                    ring: [spinner.width, spinner.borderTopWidth, spinner.animationDuration],
                                };
                            });
                            const colors = gui === 'dark' && !path.endsWith('/embed')
                                ? ['rgb(51, 51, 51)', 'rgb(255, 255, 255)'] : light;
                            assert.deepEqual(splash, {
                                colors, display: 'flex', text: '', ring: ['64px', '6px', '1.2s'],
                            }, gui + ' ' + path);
                        }
                    }
                    await page.goto(site.origin + '/addons', {waitUntil: 'domcontentloaded'});
                    assert.equal(await page.locator('#rustwarp-splash').count(), 0);
                } finally {
                    await splashContext.close();
                }
            });

        await add('Titles', 'shell_titles',
            'every document starts with the TurboWarp-shaped `<title>`', async () => {
                const expected = {
                    '/': 'RustWarp - Run Scratch projects faster',
                    '/editor': 'RustWarp - Run Scratch projects faster',
                    '/fullscreen': 'RustWarp - Run Scratch projects faster',
                    '/embed': 'Embedded Project - RustWarp',
                    '/addons': 'Addon Settings - RustWarp',
                };
                const titles = {};
                for (const [pathname, title] of Object.entries(expected)) {
                    // The static document title, before any script runs: exactly the
                    // `htmlWebpackPlugin.options.title` scratch-gui passes.
                    const response = await request(pathname);
                    const match = /<title>([^<]*)<\/title>/.exec(response.body);
                    titles[pathname] = match?.[1] ?? null;
                    expect(`${pathname} document title`, titles[pathname] === title,
                        `${titles[pathname]} != ${title}`);
                    if (pathname === '/addons') {
                        // playground/addon-settings.jsx:17-31 renders only Settings.
                        expect('Addon Settings has no project loader markup',
                            !response.body.includes('id="rustwarp-splash"'));
                        expect('Addon Settings has no project stage',
                            !response.body.includes('id="stage-canvas"'));
                        expect('Addon Settings skips the project preloader',
                            !/\/early-preload\.[0-9a-f]+\.js\b/.test(response.body));
                        expect('Addon Settings uses its own bundle',
                            /\/addons-entry\.[0-9a-f]+\.js\b/.test(response.body));
                        expect('Addon Settings preloads its own Wasm',
                            /\brw_addons_page_bg\.[0-9a-f]+\.wasm\b/.test(response.body));
                        expect('Addon Settings skips the editor bundle',
                            !/\/main\.[0-9a-f]+\.js\b/.test(response.body));
                    }
                }
                // `/<id>/embed` reaches the shell through the SPA fallback, so its title
                // comes from `web/main.js`; a project page keeps the default title until
                // its metadata lands.
                const embed = await context.newPage();
                embed.setDefaultTimeout(TIMEOUT);
                try {
                    await embed.goto(`${site.origin}/10128407/embed`, {
                        waitUntil: 'domcontentloaded', timeout: TIMEOUT,
                    });
                    await waitForEditor(embed);
                    const embedTitle = await embed.title();
                    expect('/10128407/embed title', embedTitle === 'Embedded Project - RustWarp',
                        embedTitle);
                    titles['/10128407/embed'] = embedTitle;
                } finally {
                    await embed.close();
                }
                const page = await context.newPage();
                page.setDefaultTimeout(TIMEOUT);
                try {
                    await page.goto(`${site.origin}/10128407`, {
                        waitUntil: 'domcontentloaded', timeout: TIMEOUT,
                    });
                    const initial = await page.title();
                    expect('project page starts on the default title',
                        initial === 'RustWarp - Run Scratch projects faster', initial);
                } finally {
                    await page.close();
                }
                return {titles};
            });

        await add('History', 'project_url_param',
            '`?project_url=` loads without inventing a project id', async () => {
                const page = await context.newPage();
                page.setDefaultTimeout(TIMEOUT);
                const watch = trackResponses(page, site.origin);
                try {
                    const url = encodeURIComponent('https://projects.scratch.mit.edu/10128407');
                    await page.goto(`${site.origin}/editor?project_url=${url}`, {
                        waitUntil: 'domcontentloaded', timeout: TIMEOUT,
                    });
                    await waitForEditor(page);
                    const state = await measure(page);
                    expect('pathname', state.pathname === '/editor', state.pathname);
                    expect('param kept', state.search.includes('project_url='), state.search);
                    expect('no local 4xx', watch.bad.length === 0, JSON.stringify(watch.bad.slice(0, 5)));
                    return {search: state.search};
                } finally {
                    await page.close();
                }
            });

        // ---- Headers ------------------------------------------------------
        await add('Headers', 'cache_control',
            'hashed bundles stay immutable, wildcard routes revalidate', async () => {
                const shell = await fetch(`${site.origin}/10128407/editor`);
                expect('shell 200', shell.status === 200, String(shell.status));
                expect('shell no-cache', /no-cache/.test(shell.headers.get('cache-control') ?? ''),
                    String(shell.headers.get('cache-control')));
                const html = await shell.text();
                const bundle = /src="?([^" ]*main\.[0-9a-f]+\.js)/.exec(html)?.[1];
                expect('hashed bundle in html', Boolean(bundle), html.slice(0, 200));
                const asset = await fetch(`${site.origin}${bundle}`);
                expect('bundle 200', asset.status === 200, String(asset.status));
                const cache = asset.headers.get('cache-control') ?? '';
                expect('bundle immutable', /immutable/.test(cache), cache);
                expect('bundle not no-cache', !/no-cache/.test(cache), cache);
                return {bundle, cache};
            });

        await add('Headers', 'document_isolation',
            'every response keeps Document-Isolation-Policy', async () => {
                const response = await fetch(`${site.origin}/10128407/embed`);
                expect('header', response.headers.get('document-isolation-policy') === 'isolate-and-credentialless',
                    String(response.headers.get('document-isolation-policy')));
                return {ok: true};
            });

        // ---- Server-side integrity ---------------------------------------
        await add('Server', 'html_assets_resolve',
            'every asset the served shell references resolves to a real file', async () => {
                // This is the regression guard for the relative-`publicPath` bug: at
                // `/10128407/editor` the shell used to reference `main.<hash>.js`,
                // which the browser resolved to `/10128407/main.<hash>.js` and
                // received as index.html again (a 200 that is not JavaScript).
                const response = await fetch(`${site.origin}/10128407/editor`);
                const html = await response.text();
                const refs = [...html.matchAll(/(?:src|href)="?(\/?[^" >]+\.(?:js|css|ico|png|wasm|webmanifest))"?/g)]
                    .map(match => match[1]);
                expect('shell references assets', refs.length > 0, html.slice(0, 200));
                const bad = [];
                for (const ref of new Set(refs)) {
                    expect('origin-rooted reference', ref.startsWith('/'), ref);
                    const asset = await fetch(`${site.origin}${ref}`);
                    const type = asset.headers.get('content-type') ?? '';
                    if (asset.status !== 200 || type.includes('text/html')) {
                        bad.push({ref, status: asset.status, type});
                    }
                }
                expect('all shell assets are real', bad.length === 0, JSON.stringify(bad));
                return {refs: [...new Set(refs)]};
            });
    } finally {
        await browser.close();
        await site.close();
    }

    const failed = results.filter(result => !result.pass);
    await mkdir(dirname(OUT), {recursive: true});
    const report = {
        generatedAt: new Date().toISOString(),
        build: BUILD,
        passed: results.length - failed.length,
        failed: failed.length,
        results,
        // The Pages mirror never had to answer a request it could not map.
        unmatchedServerPaths: site.missing,
    };
    await writeFile(OUT, JSON.stringify(report, null, 2));
    await writeFile(OUT.replace(/\.json$/, '.md'), renderMarkdown(report));

    console.log(`\n${report.passed} passed, ${report.failed} failed`);
    console.log(`Report: ${OUT}`);
    if (failed.length > 0) process.exitCode = 1;
}

function renderMarkdown(report) {
    const lines = [
        '# RustWarp routing / asset resolution',
        '',
        `Build: \`${report.build}\`  `,
        `Generated: ${report.generatedAt}`,
        '',
        `**${report.passed} passed, ${report.failed} failed**`,
        '',
        '| Section | Check | Result | Notes |',
        '| --- | --- | --- | --- |',
    ];
    for (const result of report.results) {
        const notes = result.pass ? '' : String(result.details?.message ?? '').replace(/\|/g, '\\|').split('\n')[0];
        lines.push(`| ${result.section} | ${result.title} | ${result.pass ? '✅' : '❌'} | ${notes} |`);
    }
    return `${lines.join('\n')}\n`;
}

await main();
