// SPDX-License-Identifier: GPL-3.0-only
// External i18n locale pack & costume font loader.
// Runs before main.js so non-English locale packs fetch in parallel with .wasm,
// and loads the 7 built-in costume .ttf fonts in the background right after startup.

(() => {
    if (typeof window === 'undefined' || typeof location === 'undefined') return;

    const CACHE_NAME = 'rustwarp-external-assets-v1';
    const LANGUAGE_KEY = 'tw:language';
    const INITIAL_LOCALE_TIMEOUT_MS = 5000;

    // Exact mapping from lowercase slug -> canonical scratch-l10n code (matches rw-i18n/src/data.rs).
    const SUPPORTED_LOCALES = {
        ab: 'ab', af: 'af', ar: 'ar', am: 'am', an: 'an', ast: 'ast', az: 'az', id: 'id',
        bn: 'bn', be: 'be', bg: 'bg', ca: 'ca', cs: 'cs', cy: 'cy', da: 'da', de: 'de',
        et: 'et', el: 'el', en: 'en', es: 'es', 'es-419': 'es-419', eo: 'eo', eu: 'eu',
        fa: 'fa', fil: 'fil', fr: 'fr', fy: 'fy', ga: 'ga', gd: 'gd', gl: 'gl', ko: 'ko',
        ha: 'ha', hy: 'hy', he: 'he', hi: 'hi', hr: 'hr', xh: 'xh', zu: 'zu', is: 'is',
        it: 'it', ka: 'ka', kk: 'kk', qu: 'qu', sw: 'sw', ht: 'ht', ku: 'ku', ckb: 'ckb',
        lv: 'lv', lt: 'lt', hu: 'hu', mi: 'mi', mn: 'mn', nl: 'nl', ja: 'ja',
        'ja-hira': 'ja-Hira', nb: 'nb', nn: 'nn', oc: 'oc', or: 'or', uz: 'uz', th: 'th',
        km: 'km', pl: 'pl', pt: 'pt', 'pt-br': 'pt-br', rap: 'rap', ro: 'ro', ru: 'ru',
        nso: 'nso', tn: 'tn', sk: 'sk', sl: 'sl', sr: 'sr', fi: 'fi', sv: 'sv', vi: 'vi',
        tr: 'tr', uk: 'uk', 'zh-cn': 'zh-cn', 'zh-tw': 'zh-tw',
    };

    // Mirrors rw-i18n/src/lib.rs `regional_fallback_index`.
    const REGIONAL_PARENTS = {
        'zh-tw': 'zh-cn',
        'ja-hira': 'ja',
        nn: 'nb',
        'pt-br': 'pt',
        'es-419': 'es',
    };

    const PAINT_FONTS = [
        {name: 'Sans Serif', file: 'NotoSans-Medium.ttf'},
        {name: 'Serif', file: 'SourceSerifPro-Regular.ttf'},
        {name: 'Handwriting', file: 'handlee-regular.ttf'},
        {name: 'Marker', file: 'Knewave.ttf'},
        {name: 'Curly', file: 'Griffy-Regular.ttf'},
        {name: 'Pixel', file: 'Grand9K-Pixel.ttf'},
        {name: 'Scratch', file: 'ScratchSavers_b2.ttf'},
    ];

    const assetBaseUrl = (() => {
        try {
            const scriptSrc = typeof document !== 'undefined' ? document.currentScript?.src : null;
            if (scriptSrc) return new URL('./', scriptSrc).href;
        } catch {
            // Fall through to origin root.
        }
        return `${location.origin}/`;
    })();

    const nativeFetch = typeof window.fetch === 'function' ? window.fetch.bind(window) : null;

    function normalizeExactLocale(raw) {
        if (typeof raw !== 'string') return null;
        const slug = raw.trim().replace(/_/g, '-').toLowerCase();
        const code = SUPPORTED_LOCALES[slug];
        return code ? {code, slug} : null;
    }

    function matchBrowserLocale(raw) {
        const exact = normalizeExactLocale(raw);
        if (exact) return exact;
        if (typeof raw !== 'string') return null;
        const base = raw.trim().replace(/_/g, '-').split('-')[0].toLowerCase();
        const code = SUPPORTED_LOCALES[base];
        return code ? {code, slug: base} : null;
    }

    // Matches rw-i18n/src/detect.rs priority: ?locale= / ?lang= -> localStorage['tw:language'] -> navigator.languages.
    function detectInitialLocale() {
        try {
            const params = new URLSearchParams(location.search);
            for (const key of ['locale', 'lang']) {
                const value = params.get(key);
                if (value) {
                    const matched = matchBrowserLocale(value);
                    if (matched) return matched;
                }
            }
        } catch {
            // Ignore malformed query string.
        }

        try {
            const stored = localStorage.getItem(LANGUAGE_KEY);
            if (stored) {
                const matched = normalizeExactLocale(stored);
                if (matched) return matched;
            }
        } catch {
            // Ignore restricted storage access.
        }

        try {
            const candidates = Array.isArray(navigator.languages) && navigator.languages.length > 0
                ? navigator.languages
                : (navigator.language ? [navigator.language] : []);
            for (const candidate of candidates) {
                const matched = matchBrowserLocale(candidate);
                if (matched) return matched;
            }
        } catch {
            // Ignore navigator errors.
        }

        return {code: 'en', slug: 'en'};
    }

    let cachePromise = null;
    function openCache() {
        if (cachePromise !== null) return cachePromise;
        if (typeof caches === 'undefined' || typeof caches.open !== 'function') {
            cachePromise = Promise.resolve(null);
            return cachePromise;
        }
        cachePromise = caches.open(CACHE_NAME).catch(() => null);
        return cachePromise;
    }

    async function fetchBytesCached(url) {
        if (!nativeFetch) return null;
        const cache = await openCache();
        if (cache) {
            try {
                const cached = await cache.match(url);
                if (cached && cached.ok) {
                    const buf = await cached.arrayBuffer();
                    if (buf.byteLength > 0) return buf;
                }
            } catch {
                // Fall through to network fetch.
            }
        }
        try {
            const response = await nativeFetch(url, {credentials: 'same-origin'});
            if (!response.ok) return null;
            if (cache) {
                cache.put(url, response.clone()).catch(() => {});
            }
            return await response.arrayBuffer();
        } catch {
            return null;
        }
    }

    function unpackLocaleBundle(buffer) {
        if (!buffer || buffer.byteLength < 12) return null;
        const view = new DataView(buffer);
        const guiLen = view.getUint32(0, true);
        const blocksLen = view.getUint32(4, true);
        const addonsLen = view.getUint32(8, true);
        const expected = 12 + guiLen + blocksLen + addonsLen;
        if (buffer.byteLength !== expected) return null;
        let offset = 12;
        const gui = new Uint8Array(buffer, offset, guiLen);
        offset += guiLen;
        const blocks = new Uint8Array(buffer, offset, blocksLen);
        offset += blocksLen;
        const addons = new Uint8Array(buffer, offset, addonsLen);
        return {gui, blocks, addons};
    }

    const localePromises = new Map();
    const fontPromises = new Map();
    const installedFonts = new Set();
    let activeWasm = null;
    let fontsPreloadStarted = false;

    function prefetchLocale(lang) {
        const resolved = matchBrowserLocale(lang);
        if (!resolved || resolved.slug === 'en') {
            return Promise.resolve(null);
        }
        if (localePromises.has(resolved.slug)) {
            return localePromises.get(resolved.slug);
        }
        const url = new URL(`static/i18n/${resolved.slug}.rwi18n`, assetBaseUrl).href;
        const promise = fetchBytesCached(url)
            .then(buffer => {
                const unpacked = unpackLocaleBundle(buffer);
                if (!unpacked) {
                    localePromises.delete(resolved.slug);
                    return null;
                }
                return {
                    lang: resolved.code,
                    slug: resolved.slug,
                    gui: unpacked.gui,
                    blocks: unpacked.blocks,
                    addons: unpacked.addons,
                };
            })
            .catch(() => {
                localePromises.delete(resolved.slug);
                return null;
            });
        localePromises.set(resolved.slug, promise);
        return promise;
    }

    function installPackIntoWasm(wasmModule, pack) {
        if (!wasmModule || !pack || typeof wasmModule.install_locale_pack !== 'function') {
            return false;
        }
        if (typeof wasmModule.has_locale_pack === 'function' && wasmModule.has_locale_pack(pack.lang)) {
            return true;
        }
        wasmModule.install_locale_pack(pack.lang, pack.gui, pack.blocks, pack.addons);
        return true;
    }

    async function loadAndInstallLocale(lang, wasmModule, {timeoutMs = 0, syncVm = false} = {}) {
        const wasm = wasmModule || activeWasm;
        if (wasm) activeWasm = wasm;
        const resolved = matchBrowserLocale(lang);
        if (!resolved || resolved.slug === 'en') return false;
        if (wasm && typeof wasm.has_locale_pack === 'function' && wasm.has_locale_pack(resolved.code)) {
            return true;
        }

        const parentSlug = REGIONAL_PARENTS[resolved.slug] || null;
        const fetches = [prefetchLocale(resolved.code)];
        if (parentSlug) fetches.push(prefetchLocale(parentSlug));

        let results;
        const combined = Promise.all(fetches);
        if (timeoutMs > 0) {
            const timeout = new Promise(resolve => setTimeout(() => resolve(null), timeoutMs));
            results = await Promise.race([combined, timeout]);
            if (!results) return false;
        } else {
            results = await combined;
        }

        let installedMain = false;
        const [mainPack, parentPack] = results;
        if (parentPack) {
            installPackIntoWasm(wasm, parentPack);
        }
        if (mainPack) {
            installedMain = installPackIntoWasm(wasm, mainPack);
        }

        if (installedMain && syncVm && document.documentElement.lang === resolved.code) {
            if (window.rustwarpHost?.send && wasm && typeof wasm.vm_locale_messages_json === 'function') {
                try {
                    const messagesJson = wasm.vm_locale_messages_json(resolved.code);
                    window.rustwarpHost.send(JSON.stringify({
                        type: 'raw',
                        method: 'tw.setLocale',
                        args_json: `[${JSON.stringify(resolved.code)},${messagesJson}]`,
                    }));
                } catch {
                    // Ignore VM sync errors when host is not active (e.g. addons.html).
                }
            }
            window.rustwarpHost?.notify?.();
        }

        return installedMain;
    }

    const initialLocale = detectInitialLocale();
    if (initialLocale.slug !== 'en') {
        const pack = prefetchLocale(initialLocale.code);
        const parentSlug = REGIONAL_PARENTS[initialLocale.slug];
        const parent = parentSlug && prefetchLocale(parentSlug);
        if (new URLSearchParams(location.search).get('perf') === '1') {
            performance.mark('rustwarp:locale-preload-start');
            Promise.all([pack, parent]).then(() => {
                performance.mark('rustwarp:locale-preload-end');
                performance.measure('rustwarp:locale-preload', 'rustwarp:locale-preload-start', 'rustwarp:locale-preload-end');
            });
        }
    }

    function ensureInitialLocaleLoaded(wasmModule) {
        if (wasmModule) activeWasm = wasmModule;
        if (initialLocale.slug === 'en') return Promise.resolve(false);
        return loadAndInstallLocale(initialLocale.code, wasmModule, {
            timeoutMs: INITIAL_LOCALE_TIMEOUT_MS,
            syncVm: false,
        }).catch(() => false);
    }

    function ensureLocaleLoaded(lang, wasmModule) {
        return loadAndInstallLocale(lang, wasmModule, {
            timeoutMs: 0,
            syncVm: true,
        }).catch(() => false);
    }

    function onLocaleRequested(lang) {
        if (!activeWasm) {
            prefetchLocale(lang);
            return;
        }
        ensureLocaleLoaded(lang, activeWasm);
    }

    function fetchPaintFont(file) {
        if (fontPromises.has(file)) return fontPromises.get(file);
        const url = new URL(`static/fonts/${file}`, assetBaseUrl).href;
        const promise = fetchBytesCached(url)
            .then(buffer => {
                if (!buffer || buffer.byteLength === 0) {
                    fontPromises.delete(file);
                    return null;
                }
                return new Uint8Array(buffer);
            })
            .catch(() => {
                fontPromises.delete(file);
                return null;
            });
        fontPromises.set(file, promise);
        return promise;
    }

    function preloadPaintFonts(wasmModule) {
        const wasm = wasmModule || activeWasm;
        if (wasm) activeWasm = wasm;
        if (!wasm || typeof wasm.install_paint_font !== 'function') {
            return Promise.resolve([]);
        }
        if (fontsPreloadStarted && installedFonts.size === PAINT_FONTS.length) {
            return Promise.resolve(PAINT_FONTS.map(f => f.name));
        }
        fontsPreloadStarted = true;
        return Promise.all(PAINT_FONTS.map(async font => {
            if (installedFonts.has(font.name)) return font.name;
            const bytes = await fetchPaintFont(font.file);
            if (!bytes) return null;
            try {
                wasm.install_paint_font(font.name, bytes);
                installedFonts.add(font.name);
                return font.name;
            } catch {
                return null;
            }
        }));
    }

    window.addEventListener('storage', event => {
        if (event.key === LANGUAGE_KEY && event.newValue) {
            onLocaleRequested(event.newValue);
        }
    });

    window.rustwarpExternalAssets = {
        initialLocale: initialLocale.code,
        prefetchLocale,
        ensureInitialLocaleLoaded,
        ensureLocaleLoaded,
        onLocaleRequested,
        preloadPaintFonts,
    };
})();
