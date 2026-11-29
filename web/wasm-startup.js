export const startupParams = new URLSearchParams(location.search);
export const profileStartup = startupParams.get('perf') === '1';
export const wasmMode = profileStartup ? startupParams.get('wasm') : null;
const splitWasmPhases = profileStartup && startupParams.get('split') === '1';
export const mark = name => {
    if (profileStartup) performance.mark(`rustwarp:${name}`);
};
export const measure = (name, start, end) => {
    if (!profileStartup) return;
    performance.measure(`rustwarp:${name}`, {
        start: typeof start === 'number' ? start : `rustwarp:${start}`,
        end: typeof end === 'number' ? end : `rustwarp:${end}`,
    });
};
mark('bundle-ready');
measure('navigation-to-bundle', 0, 'bundle-ready');
if (profileStartup && performance.getEntriesByName('rustwarp:html').length) {
    measure('html-to-bundle', 'html', 'bundle-ready');
}
if (profileStartup && performance.getEntriesByName('rustwarp:bundle-start').length) {
    measure('bundle-evaluation', 'bundle-start', 'bundle-ready');
}

async function gzipWasmResponse(wasmGzUrl) {
    const response = await fetch(wasmGzUrl);
    if (!response.ok || !response.body) throw new Error(`Wasm gzip fetch failed (${response.status})`);
    const encoding = response.headers.get('content-encoding') || '';
    const body = encoding.toLowerCase().includes('gzip')
        ? response.body
        : response.body.pipeThrough(new DecompressionStream('gzip'));
    return new Response(body, {headers: {'Content-Type': 'application/wasm'}});
}

async function initializeWasm(init, responsePromise, url) {
    // Keep the original Response for wasm-bindgen's instantiateStreaming fast path.
    // Splitting the APIs is useful for diagnosis and changes how the browser schedules the work.
    mark('wasm-pipeline-start');
    if (profileStartup) {
        responsePromise.then(() => mark('wasm-headers'), () => {});
    }
    let source = responsePromise;
    if (splitWasmPhases) {
        const response = await responsePromise;
        mark('wasm-compile-start');
        source = typeof WebAssembly.compileStreaming === 'function' &&
            response.headers.get('content-type') === 'application/wasm'
            ? await WebAssembly.compileStreaming(response)
            : await WebAssembly.compile(await response.arrayBuffer());
        mark('wasm-compile-end');
        measure('wasm-compile-stream', 'wasm-compile-start', 'wasm-compile-end');
        mark('wasm-instantiate-start');
    }
    await init({module_or_path: source});
    mark('wasm-pipeline-end');
    measure('wasm-compile-and-instantiate', 'wasm-headers', 'wasm-pipeline-end');
    if (splitWasmPhases) {
        measure('wasm-instantiate-and-bindgen', 'wasm-instantiate-start', 'wasm-pipeline-end');
    }
    measureWasmFetch(url);
}

function measureWasmFetch(url) {
    if (!profileStartup) return;
    const resource = performance.getEntriesByName(new URL(url, location.href).href, 'resource').at(-1);
    if (resource) measure('wasm-fetch', resource.startTime, resource.responseEnd);
}

export async function loadWasmStreaming(init, wasmUrl, wasmGzUrl) {
    if (wasmMode === 'gzip' && typeof DecompressionStream === 'function') {
        try {
            return await initializeWasm(init, gzipWasmResponse(wasmGzUrl), wasmGzUrl);
        } catch (error) {
            console.warn('[RustWarp] Streaming .wasm.gz load failed; trying .wasm', error);
        }
    }
    // Early preloading is optional. wasm-bindgen can also fall back to arrayBuffer
    // when the browser lacks instantiateStreaming or the host has the wrong MIME type.
    const early = window.__rustwarpWasmSource;
    delete window.__rustwarpWasmSource;
    if (early?.compile) {
        let module;
        try {
            module = await early.source;
        } catch (error) {
            console.warn('[RustWarp] Early .wasm compile failed; trying standard initialization', error);
        }
        if (!module) return initializeWasm(init, fetch(wasmUrl), wasmUrl);
        measure('wasm-compile-stream', 'wasm-headers', 'wasm-compile-end');
        mark('wasm-instantiate-start');
        await init({module_or_path: module});
        mark('wasm-pipeline-end');
        measure('wasm-instantiate-and-bindgen', 'wasm-instantiate-start', 'wasm-pipeline-end');
        measure('wasm-compile-and-instantiate', 'wasm-headers', 'wasm-pipeline-end');
        measureWasmFetch(wasmUrl);
        return;
    }
    await initializeWasm(init, early?.source || fetch(wasmUrl), wasmUrl);
}

export function hideSplash() {
    document.getElementById('rustwarp-splash')?.remove();
}
