// SPDX-License-Identifier: GPL-3.0-only
//
// Static server for the malicious-project web E2E.
//
// It serves two roots over one origin:
//   `/`              the CI-built `web/dist`
//   `/__fixtures/`   the generated fixtures, with `access-control-allow-origin: *`, because the
//                    `?project_url=` load path fetches them from the page.
//
// The headers mirror the ones the existing harnesses use (`web/tests/host-smoke.mjs`,
// `tools/pixeldiff/static-site.mjs`): `application/wasm` for `.wasm` and
// `Document-Isolation-Policy` so the wasm build's SharedArrayBuffer paths work.
//
// Unmatched paths under `/` fall back to `index.html` like Cloudflare Pages (`web/_redirects`),
// which is how `/editor` and `/#<id>` resolve in production. Paths that look like files
// (`.js`, `.wasm`, `.png`, …) get a real 404 instead, so a missing bundle is visible.

import {createReadStream} from 'node:fs';
import {stat} from 'node:fs/promises';
import {createServer} from 'node:http';
import {extname, join, resolve, sep} from 'node:path';

const FIXTURE_PREFIX = '/__fixtures/';

const MIME = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.json': 'application/json',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.wav': 'audio/wav',
    '.mp3': 'audio/mpeg',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.wasm': 'application/wasm',
    '.sb3': 'application/octet-stream',
    '.sb2': 'application/octet-stream',
    '.bin': 'application/octet-stream',
    '.txt': 'text/plain; charset=utf-8',
};

function resolveWithin(root, pathname) {
    const path = resolve(root, '.' + pathname);
    if (path !== root && !path.startsWith(root + sep)) return null;
    return path;
}

async function isFile(path) {
    try {
        return (await stat(path)).isFile();
    } catch {
        return false;
    }
}

async function sendFile(request, response, path, {cors}) {
    let file;
    try {
        file = await stat(path);
    } catch {
        response.writeHead(404).end();
        return false;
    }
    if (!file.isFile()) {
        response.writeHead(404).end();
        return false;
    }
    const headers = {
        'Content-Type': MIME[extname(path).toLowerCase()] ?? 'application/octet-stream',
        'Content-Length': file.size,
        'Document-Isolation-Policy': 'isolate-and-credentialless',
        'Cache-Control': 'no-store',
    };
    if (cors) {
        headers['Access-Control-Allow-Origin'] = '*';
        headers['Access-Control-Expose-Headers'] = 'content-length';
    }
    response.writeHead(200, headers);
    if (request.method === 'HEAD') {
        response.end();
        return true;
    }
    createReadStream(path).on('error', () => response.destroy()).pipe(response);
    return true;
}

/**
 * Start the server.
 *
 * @param {{build: string, fixtures: string}} roots
 * @returns {Promise<{baseUrl: string, fixtureUrl: (name: string) => string, close: () => Promise<void>}>}
 */
export async function startServer({build, fixtures}) {
    const buildRoot = resolve(build);
    const fixtureRoot = resolve(fixtures);

    const server = createServer(async (request, response) => {
        try {
            const pathname = decodeURIComponent(new URL(request.url, 'http://localhost').pathname);

            if (pathname.startsWith(FIXTURE_PREFIX)) {
                const relative = pathname.slice(FIXTURE_PREFIX.length - 1);
                const path = resolveWithin(fixtureRoot, relative);
                if (!path) {
                    response.writeHead(403).end();
                    return;
                }
                await sendFile(request, response, path, {cors: true});
                return;
            }

            const path = resolveWithin(buildRoot, pathname);
            if (!path) {
                response.writeHead(403).end();
                return;
            }
            if (path !== buildRoot && await isFile(path)) {
                await sendFile(request, response, path, {cors: false});
                return;
            }
            // Cloudflare Pages serves the shell for route paths; asset paths must 404.
            if (path !== buildRoot && extname(pathname) !== '') {
                response.writeHead(404).end();
                return;
            }
            await sendFile(request, response, join(buildRoot, 'index.html'), {cors: false});
        } catch {
            if (!response.headersSent) response.writeHead(500).end();
            else response.destroy();
        }
    });

    await new Promise((resolveListen, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolveListen);
    });
    const port = server.address().port;

    return {
        baseUrl: `http://127.0.0.1:${port}/`,
        /** URL of a fixture, relative to the fixtures root, e.g. `zip-bomb/zip-bomb.sb3`. */
        fixtureUrl(name) {
            const encoded = name.split('/').map(encodeURIComponent).join('/');
            return `http://127.0.0.1:${port}${FIXTURE_PREFIX}${encoded}`;
        },
        async close() {
            server.closeAllConnections();
            await new Promise(done => server.close(done));
        },
    };
}
