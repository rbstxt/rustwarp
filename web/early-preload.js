// SPDX-License-Identifier: GPL-3.0-only
// Early project & MD5 asset preloader.
// Runs immediately on page open BEFORE the main bundle and WebAssembly finish loading:
// 1. Parses TurboWarp URL routes (`/123/editor`, `/123`, `#123`, `?project_url=`, `?token=`)
//    through `web/routing.js`, the single source of truth shared with host.js.
// 2. Starts fetching the project token & project.json / .sb3 right away
// 3. Discovers and deduplicates MD5 asset filenames from project.json, prioritizing
//    initial visible costumes first, then remaining costumes, then sounds last
// 4. Fetches assets in parallel (concurrency pool = 12) backed by Cache Storage
//    (`rustwarp-md5-assets-v1`) so repeat visits load with zero network roundtrips
// 5. Exposes `window.__rustwarpPreload` for main.js / scratch-storage / scratch-audio

import wasmUrl from './pkg/rw_app_bg.wasm';
import {resolveRoute} from './routing.js';

(() => {
    if (typeof window === 'undefined' || typeof location === 'undefined') return;
    const resolved = resolveRoute(location);
    // scratch-gui playground/addon-settings.jsx:17-31 has only the settings app.
    if (resolved.addons) return;
    const searchParams = new URLSearchParams(location.search);
    const perf = searchParams.get('perf') === '1';
    const wasmMode = perf ? searchParams.get('wasm') : null;
    if (!window.__rustwarpWasmSource &&
        (wasmMode === null || wasmMode === 'raw-early' || wasmMode === 'compile-early') &&
        typeof WebAssembly !== 'undefined' && typeof WebAssembly.instantiateStreaming === 'function') {
        // Keep the original response so Chromium can associate compiled code with its URL.
        const compile = wasmMode === 'compile-early' && typeof WebAssembly.compileStreaming === 'function';
        // Same priority as the HTML shell's early fetch: the Wasm is the tail of the
        // first-frame critical path and must not queue behind the deferred bundles.
        let source = fetch(wasmUrl, {priority: 'high'});
        if (compile && perf) {
            source = source.then(raw => {
                performance.mark('rustwarp:wasm-headers');
                return raw;
            });
        }
        if (compile) source = WebAssembly.compileStreaming(source);
        if (compile && perf) {
            source = source.then(module => {
                performance.mark('rustwarp:wasm-compile-end');
                return module;
            });
        }
        source.catch(() => {}); // main.js handles a failed fetch when it consumes the promise.
        window.__rustwarpWasmSource = {source, compile};
    }
    const CACHE_NAME = 'rustwarp-md5-assets-v1';
    const PROJECT_HOST = 'https://projects.scratch.mit.edu';
    const ASSET_HOST = 'https://assets.scratch.mit.edu';
    const METADATA_HOSTS = ['trampoline.turbowarp.org', 'trampoline.turbowarp.xyz'];
    const CONCURRENCY = 12;
    const MD5EXT_RE = /^[0-9a-f]{32}\.[a-z0-9]+$/i;

    const nativeFetch = typeof window.fetch === 'function' ? window.fetch.bind(window) : null;
    if (!nativeFetch) return;

    if (searchParams.get('pixeltest') === '1') return;

    function parseRoute() {
        // `web/routing.js` is the single source of truth for the page-type routes
        // (`/<id>/editor`, `/<id>`, `#<id>`, `?project_url=`); see its header for the
        // scratch-gui references. The preloader only needs the project id, the mode
        // (to skip the player-only preload work it does not need) and the token.
        const rawProjectUrl = (searchParams.get('project_url') || '').trim();
        let projectUrl = null;
        if (rawProjectUrl) {
            projectUrl = /^(https?|data):/i.test(rawProjectUrl) ? rawProjectUrl : `https://${rawProjectUrl}`;
        }

        const hashQuery = (location.hash || '').slice(Math.max(0, location.hash.indexOf('?')));
        const hashParams = new URLSearchParams(hashQuery.replace(/^#?\?/, ''));
        const token = hashParams.get('token') ?? searchParams.get('token') ?? null;

        return {
            projectId: resolved.projectId,
            projectUrl,
            token,
            mode: resolved.embedded ? 'embed' : resolved.fullscreen ? 'fullscreen'
                : resolved.playerOnly ? 'player' : 'editor',
        };
    }

    const route = parseRoute();

    let cachePromise = null;
    function openAssetCache() {
        if (cachePromise !== null) return cachePromise;
        if (typeof caches === 'undefined' || typeof caches.open !== 'function') {
            cachePromise = Promise.resolve(null);
            return cachePromise;
        }
        cachePromise = caches.open(CACHE_NAME).catch(() => null);
        return cachePromise;
    }

    function assetUrlFor(md5ext) {
        return `${ASSET_HOST}/internalapi/asset/${md5ext}/get/`;
    }

    function normalizeMd5ext(md5ext) {
        if (typeof md5ext !== 'string') return null;
        const trimmed = md5ext.trim().toLowerCase();
        return MD5EXT_RE.test(trimmed) ? trimmed : null;
    }

    const stats = {
        startedAt: performance.now(),
        cacheHits: 0,
        networkHits: 0,
        failedAssets: 0,
        discoveredAssets: 0,
        projectBytes: 0,
    };

    // Map<md5ext, Promise<Uint8Array | null>>
    const assetPromises = new Map();

    async function fetchOrReadCachedAsset(md5ext, allowNetwork) {
        const url = assetUrlFor(md5ext);
        const cache = await openAssetCache();
        if (cache) {
            try {
                const cached = await cache.match(url);
                if (cached && cached.ok) {
                    const buf = await cached.arrayBuffer();
                    if (buf.byteLength > 0) {
                        stats.cacheHits++;
                        return new Uint8Array(buf);
                    }
                }
            } catch {
                // Ignore Cache Storage read errors and fall through to network.
            }
        }
        if (!allowNetwork) return null;
        try {
            const response = await nativeFetch(url, {mode: 'cors', credentials: 'omit'});
            if (!response.ok) {
                stats.failedAssets++;
                return null;
            }
            if (cache) {
                cache.put(url, response.clone()).catch(() => {});
            }
            const buf = await response.arrayBuffer();
            stats.networkHits++;
            return new Uint8Array(buf);
        } catch {
            stats.failedAssets++;
            return null;
        }
    }

    function enqueueAsset(md5ext) {
        const key = normalizeMd5ext(md5ext);
        if (!key) return null;
        if (assetPromises.has(key)) return assetPromises.get(key);
        const promise = fetchOrReadCachedAsset(key, true);
        assetPromises.set(key, promise);
        return promise;
    }

    function getAsset(md5ext) {
        const key = normalizeMd5ext(md5ext);
        if (!key) return Promise.resolve(null);
        const existing = assetPromises.get(key);
        if (existing) return existing;
        // Not preloaded from project.json: still check Cache Storage (warm cross-project hits).
        return fetchOrReadCachedAsset(key, false);
    }

    async function putAsset(md5ext, bytes) {
        const key = normalizeMd5ext(md5ext);
        if (!key || !bytes || bytes.byteLength === 0) return;
        const cache = await openAssetCache();
        if (!cache) return;
        try {
            const copy = bytes instanceof Uint8Array
                ? bytes.slice()
                : new Uint8Array(bytes);
            await cache.put(assetUrlFor(key), new Response(copy, {
                status: 200,
                headers: {'Content-Type': 'application/octet-stream'},
            }));
        } catch {
            // Ignore quota / opaque storage errors.
        }
    }

    function extractAssetMd5(item) {
        if (!item || typeof item !== 'object') return null;
        if (typeof item.md5ext === 'string') return normalizeMd5ext(item.md5ext);
        if (typeof item.assetId === 'string' && typeof item.dataFormat === 'string') {
            return normalizeMd5ext(`${item.assetId}.${item.dataFormat}`);
        }
        return null;
    }

    function collectPrioritizedMd5s(projectJson) {
        if (!projectJson || !Array.isArray(projectJson.targets)) return [];
        const seen = new Set();
        const ordered = [];
        const push = item => {
            const md5ext = extractAssetMd5(item);
            if (md5ext && !seen.has(md5ext)) {
                seen.add(md5ext);
                ordered.push(md5ext);
            }
        };

        // Tier 0: Initial visible costume of every target (renders stage immediately).
        for (const target of projectJson.targets) {
            if (!Array.isArray(target?.costumes) || target.costumes.length === 0) continue;
            const idx = Number.isInteger(target.currentCostume) && target.currentCostume >= 0 &&
                target.currentCostume < target.costumes.length
                ? target.currentCostume
                : 0;
            push(target.costumes[idx]);
        }

        // Tier 1: Remaining costumes across all targets.
        for (const target of projectJson.targets) {
            if (!Array.isArray(target?.costumes)) continue;
            for (const costume of target.costumes) push(costume);
        }

        // Tier 2: Sounds last (audio decoding is deferred until first play or Sound tab).
        for (const target of projectJson.targets) {
            if (!Array.isArray(target?.sounds)) continue;
            for (const sound of target.sounds) push(sound);
        }

        return ordered;
    }

    async function preloadAssetsWithPool(md5List) {
        stats.discoveredAssets = md5List.length;
        if (md5List.length === 0) return;

        let cursor = 0;
        const workerCount = Math.min(CONCURRENCY, md5List.length);
        const workers = [];
        for (let i = 0; i < workerCount; i++) {
            workers.push((async () => {
                while (cursor < md5List.length) {
                    const md5ext = md5List[cursor++];
                    await enqueueAsset(md5ext);
                }
            })());
        }
        await Promise.all(workers);
    }

    // State for one-shot initial fetch deduplication with web/projects.js.
    let metaPromise = null;
    let metaConsumed = false;
    let projectFetchPromise = null;
    let projectConsumed = false;
    let projectJsonValue = null;
    let projectBufferValue = null;
    let assetsReadyPromise = Promise.resolve();

    async function fetchMeta(id) {
        const query = new URLSearchParams({rudebuster: Math.random()});
        for (const host of METADATA_HOSTS) {
            try {
                const response = await nativeFetch(`https://${host}/api/projects/${id}?${query}`);
                const text = await response.text();
                const contentType = response.headers.get('content-type') || 'application/json';
                let json = null;
                try {
                    json = JSON.parse(text);
                } catch {
                    // Non-JSON error body; keep raw text for projects.js.
                }
                if (response.ok || response.status === 400 || response.status === 404 || response.status === 451) {
                    return {ok: response.ok, status: response.status, contentType, text, json};
                }
            } catch {
                // Try fallback metadata host.
            }
        }
        return null;
    }

    function looksLikeJson(bytes) {
        for (let i = 0; i < Math.min(bytes.byteLength, 64); i++) {
            const b = bytes[i];
            if (b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d || b === 0xef || b === 0xbb || b === 0xbf) {
                continue;
            }
            return b === 0x7b; // '{'
        }
        return false;
    }

    async function startInitialProjectPreload() {
        let fetchUrl = null;
        if (route.projectUrl) {
            fetchUrl = route.projectUrl;
        } else if (route.projectId) {
            let token = route.token;
            if (!token) {
                metaPromise = fetchMeta(route.projectId);
                const meta = await metaPromise;
                if (!meta || !meta.ok) return null;
                token = meta.json?.project_token ?? null;
            }
            const url = new URL(`${PROJECT_HOST}/${route.projectId}`);
            if (token) url.searchParams.set('token', token);
            fetchUrl = url.href;
        } else {
            return null;
        }

        try {
            const response = await nativeFetch(fetchUrl);
            if (!response.ok) return null;
            const contentType = response.headers.get('content-type') || 'application/octet-stream';
            const buffer = await response.arrayBuffer();
            const bytes = new Uint8Array(buffer);
            stats.projectBytes = bytes.byteLength;
            projectBufferValue = buffer;

            if (looksLikeJson(bytes)) {
                try {
                    const parsed = JSON.parse(new TextDecoder('utf-8').decode(bytes));
                    projectJsonValue = parsed;
                    const md5s = collectPrioritizedMd5s(parsed);
                    assetsReadyPromise = preloadAssetsWithPool(md5s);
                } catch {
                    // Invalid JSON or non-Scratch payload; let scratch-vm handle it.
                }
            }
            return {status: response.status, contentType, buffer};
        } catch {
            return null;
        }
    }

    if (route.projectUrl || route.projectId) {
        projectFetchPromise = startInitialProjectPreload();

        // Targeted one-shot fetch deduplication so web/projects.js consumes the exact
        // already-in-flight trampoline metadata and project.json responses without re-fetching.
        window.fetch = function rustwarpPreloadFetch(input, init) {
            try {
                const method = (init?.method || (typeof Request !== 'undefined' && input instanceof Request ? input.method : 'GET')).toUpperCase();
                if (method === 'GET') {
                    const rawUrl = typeof input === 'string'
                        ? input
                        : (input instanceof URL ? input.href : input?.url);
                    if (typeof rawUrl === 'string') {
                        const parsed = new URL(rawUrl, location.href);

                        if (route.projectId && metaPromise && !metaConsumed &&
                            METADATA_HOSTS.includes(parsed.hostname) &&
                            parsed.pathname === `/api/projects/${route.projectId}`) {
                            metaConsumed = true;
                            return metaPromise.then(meta => {
                                if (!meta) return nativeFetch(input, init);
                                return new Response(meta.text, {
                                    status: meta.status,
                                    headers: {'Content-Type': meta.contentType},
                                });
                            });
                        }

                        const matchesProjectId = route.projectId &&
                            parsed.origin === PROJECT_HOST &&
                            parsed.pathname === `/${route.projectId}`;
                        const matchesProjectUrl = route.projectUrl && parsed.href === route.projectUrl;

                        if (projectFetchPromise && !projectConsumed && (matchesProjectId || matchesProjectUrl)) {
                            projectConsumed = true;
                            return projectFetchPromise.then(result => {
                                if (!result) return nativeFetch(input, init);
                                return new Response(result.buffer.slice(0), {
                                    status: result.status,
                                    headers: {'Content-Type': result.contentType},
                                });
                            });
                        }
                    }
                }
            } catch {
                // Fall through to nativeFetch on any URL parsing edge case.
            }
            return nativeFetch(input, init);
        };
    }

    const preloadedAssets = (projectFetchPromise || Promise.resolve(null)).then(() => assetsReadyPromise);
    if (perf && projectFetchPromise) {
        performance.mark('rustwarp:project-preload-start', {startTime: stats.startedAt});
        preloadedAssets.then(() => {
            performance.mark('rustwarp:project-preload-end');
            performance.measure('rustwarp:project-preload', 'rustwarp:project-preload-start', 'rustwarp:project-preload-end');
        });
    }

    window.__rustwarpPreload = {
        cacheName: CACHE_NAME,
        route,
        deferAudioDecode: true,
        stats,
        promise: preloadedAssets,
        getAsset,
        putAsset,
        async getProjectJson() {
            if (projectFetchPromise) await projectFetchPromise;
            return projectJsonValue;
        },
        async getProjectBuffer() {
            if (projectFetchPromise) await projectFetchPromise;
            return projectBufferValue ? projectBufferValue.slice(0) : null;
        },
    };
})();
