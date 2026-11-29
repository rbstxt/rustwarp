// SPDX-License-Identifier: GPL-3.0-only
// RustWarp Service Worker:
// - Cache-First for content-hashed immutable bundles and legacy .wasm.gz assets
// - Browser HTTP cache for .wasm so it can retain compiled code alongside the response
// - Stale-While-Revalidate for the HTML app shell at every router route
// - Shared MD5 asset Cache Storage (`rustwarp-md5-assets-v1`) for assets.scratch.mit.edu
//
// URLs are matched against `location.pathname`, so the content-hashed bundles
// resolve identically whether the document came from `/`, `/10128407/editor`
// or `/10128407/embed` (`output.publicPath: '/'` in webpack.config.cjs).
//
// The app shell is cached by origin + pathname, never by the full URL: the
// router and the profiler append query strings (`?perf=1`, `?player=1`,
// `?lang=ja`, …) to the same `index.html`, and every one of them must get the
// cached shell immediately. The shell cache is filled by the page after Editor
// Ready (`rustwarp-warm` message below) and by every controlled navigation, so
// the first cold visit never pays a second HTML fetch that would compete with
// the Wasm download.

const CACHE_VERSION = 'v3';
const STATIC_CACHE = `rustwarp-static-${CACHE_VERSION}`;
const SHELL_CACHE = `rustwarp-shell-${CACHE_VERSION}`;
const MD5_ASSET_CACHE = 'rustwarp-md5-assets-v1';
const KEEP_CACHES = new Set([STATIC_CACHE, SHELL_CACHE, MD5_ASSET_CACHE]);

// Cloudflare Pages answers every router route with `index.html` and
// `Cache-Control: no-cache`, so a network-first shell costs a full round trip
// on every reload. A cached shell is served immediately while the network copy
// revalidates in the background; after `SHELL_MAX_AGE_MS` the shell is fetched
// first instead, which bounds how long a cached document can point at bundles
// that a deployment has replaced.
const SHELL_MAX_AGE_MS = 60_000;
const SHELL_WARM_LIMIT = 24;

const HASHED_ASSET_RE = /\/(?:(?:main|addons-entry|early-preload|external-assets|rw_app_bg|rw_addons_page_bg)\.[0-9a-f]{8,}\.(?:js|css|wasm\.gz|wasm)|[0-9a-f]{16,}\.(?:wasm|png|svg|gif|mp3|wav|woff2?))$/i;
// `SHELL_PATH_RE` also covers the router's page-type routes. Cloudflare Pages
// answers `/10128407/editor` with `index.html`, so every route is the same app
// shell and must be cached under its own URL.
const SHELL_PATH_RE = /^\/(?:|index\.html|addons(?:\.html)?|embed(?:\.html)?|editor(?:\.html)?|fullscreen(?:\.html)?|player(?:\.html)?|favicon\.ico|og-card\.png|\d+(?:\/(?:embed|editor|fullscreen|player))?)\/?$/i;
const SCRATCH_MD5_ASSET_RE = /^https:\/\/assets\.scratch\.mit\.edu\/internalapi\/asset\/[0-9a-f]{32}\.[a-z0-9]+\/get\/$/i;

self.addEventListener('install', event => {
    // No precache here: `install` runs during the first visit, while the page is
    // still fetching the Wasm, and a second HTML request would only compete for
    // bandwidth. The page asks for the shell once it is usable instead.
    event.waitUntil(self.skipWaiting());
});

self.addEventListener('activate', event => {
    event.waitUntil(
        caches.keys()
            .then(names => Promise.all(
                names.filter(name => !KEEP_CACHES.has(name)).map(name => caches.delete(name)),
            ))
            .then(() => self.clients.claim()),
    );
});

async function cacheFirst(request, cacheName) {
    const cache = await caches.open(cacheName);
    const cached = await cache.match(request);
    if (cached) return cached;
    const response = await fetch(request);
    if (response && response.ok && (response.type === 'basic' || response.type === 'cors')) {
        cache.put(request, response.clone()).catch(() => {});
    }
    return response;
}

/// Cache key for an app shell entry: origin + pathname, without query or hash.
function shellKey(url) {
    return `${url.origin}${url.pathname}`;
}

/// How old a cached shell response is, in ms, or `Infinity` when unknown.
function shellAge(response) {
    const date = response.headers.get('date');
    const stored = date ? Date.parse(date) : NaN;
    if (!Number.isFinite(stored)) return Infinity;
    return Math.max(0, Date.now() - stored);
}

/// Serve the cached shell immediately and refresh it in the background.
/// A shell older than `SHELL_MAX_AGE_MS` is fetched first (cache as fallback).
async function staleWhileRevalidateShell(request, cacheName) {
    const cache = await caches.open(cacheName);
    const key = shellKey(new URL(request.url));
    const cached = await cache.match(key);
    const refresh = fetch(request).then(response => {
        if (response && response.ok && response.type === 'basic') {
            cache.put(key, response.clone()).catch(() => {});
        }
        return response;
    });
    if (cached && shellAge(cached) <= SHELL_MAX_AGE_MS) {
        // Revalidation is deliberately detached: the page must not wait for it.
        refresh.catch(() => {});
        return cached;
    }
    try {
        return await refresh;
    } catch (error) {
        if (cached) return cached;
        throw error;
    }
}

/// Cache the shell and bundles the page reports once it has reached Editor
/// Ready. Running this after the first frame keeps the cold critical path free
/// of work that only benefits the next (warm) load.
self.addEventListener('message', event => {
    const data = event.data;
    if (!data || data.type !== 'rustwarp-warm' || !Array.isArray(data.urls)) return;
    const urls = data.urls
        .filter(url => typeof url === 'string')
        .slice(0, SHELL_WARM_LIMIT);
    event.waitUntil((async () => {
        const staticCache = await caches.open(STATIC_CACHE);
        const shellCache = await caches.open(SHELL_CACHE);
        await Promise.all(urls.map(async value => {
            let url;
            try {
                url = new URL(value, self.location.href);
            } catch {
                return;
            }
            if (url.origin !== self.location.origin) return;
            // Page documents live in the shell cache under origin + pathname; the
            // content-hashed scripts next to them in the static cache under their URL.
            const shell = SHELL_PATH_RE.test(url.pathname);
            const cache = shell ? shellCache : staticCache;
            const key = shell ? shellKey(url) : url.href;
            if (await cache.match(key)) return;
            try {
                const response = await fetch(url.href);
                if (response && response.ok && response.type === 'basic') {
                    await cache.put(key, response);
                }
            } catch {
                // A failed warm request only means the next visit stays cold.
            }
        }));
    })());
});

self.addEventListener('fetch', event => {
    const {request} = event;
    if (request.method !== 'GET') return;

    const url = new URL(request.url);

    // Cache immutable Scratch MD5 assets shared with early-preload.js & scratch-storage.
    if (SCRATCH_MD5_ASSET_RE.test(url.href)) {
        event.respondWith(cacheFirst(request, MD5_ASSET_CACHE));
        return;
    }

    if (url.origin !== self.location.origin) return;

    if (url.pathname === '/sw.js' || url.pathname.endsWith('.wasm')) return;

    if (HASHED_ASSET_RE.test(url.pathname)) {
        event.respondWith(cacheFirst(request, STATIC_CACHE));
        return;
    }

    if (request.mode === 'navigate') {
        event.respondWith(staleWhileRevalidateShell(request, SHELL_CACHE));
        return;
    }

    if (SHELL_PATH_RE.test(url.pathname)) {
        event.respondWith(staleWhileRevalidateShell(request, SHELL_CACHE));
    }
});
