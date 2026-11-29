import init, {has_locale_pack, install_locale_pack, restart_addons, start_addons} from './pkg/rw_addons_page.js';
import wasmUrl from './pkg/rw_addons_page_bg.wasm';
import wasmGzUrl from './pkg/rw_addons_page_bg.wasm.gz';
import {probeEnvironment, showBrowserModal, showCrashMessage} from './env-support.js';
import {registerServiceWorker, scheduleServiceWorkerWarm} from './service-worker.js';
import {installDragReleaseGuards, installKeyboardGuards} from './ui-input-guards.js';
import {hideSplash, loadWasmStreaming, mark, measure} from './wasm-startup.js';
import css from './style.css?raw';

const showError = error => {
    hideSplash();
    showCrashMessage(error?.stack || error?.message || String(error));
};
window.rustwarpShowCrash = showCrashMessage;

async function main() {
    const stylesheet = document.createElement('style');
    stylesheet.textContent = css;
    document.head.append(stylesheet);
    document.title = 'Addon Settings - RustWarp';

    const env = probeEnvironment();
    if (!env.ok) {
        hideSplash();
        showBrowserModal(env);
        return;
    }

    const wasmReady = loadWasmStreaming(init, wasmUrl, wasmGzUrl);
    registerServiceWorker();

    const canvas = document.getElementById('rustwarp-canvas');
    installKeyboardGuards(canvas, true);
    installDragReleaseGuards(canvas);
    canvas.addEventListener('webglcontextlost', event => event.preventDefault());
    let restarting = false;
    canvas.addEventListener('webglcontextrestored', async () => {
        if (restarting) return;
        restarting = true;
        try {
            await restart_addons(canvas.id);
        } catch (error) {
            showError(error);
        } finally {
            restarting = false;
        }
    });

    await wasmReady;
    mark('addons-locale-pack-start');
    await window.rustwarpExternalAssets?.ensureInitialLocaleLoaded?.({has_locale_pack, install_locale_pack});
    mark('addons-locale-pack-ready');
    measure('addons-locale-pack', 'addons-locale-pack-start', 'addons-locale-pack-ready');
    mark('addons-ui-start');
    await start_addons(canvas.id);
    mark('addons-ui-ready');
    measure('addons-ui-init', 'addons-ui-start', 'addons-ui-ready');
    requestAnimationFrame(() => requestAnimationFrame(hideSplash));
    scheduleServiceWorkerWarm();
}

setTimeout(hideSplash, 15000);
main().catch(showError);
