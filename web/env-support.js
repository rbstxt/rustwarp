// SPDX-License-Identifier: GPL-3.0-only
// Pre-launch environment probes and pure-DOM fallback screens ported from TurboWarp scratch-gui:
// tw-environment-support-prober.js, browser-modal, webgl-modal, crash-message, tw-invalid-embed.

import unsupportedBrowserIcon from '../assets/gui/components/browser-modal/unsupported-browser.svg?url';
import unsupportedWebGlImage from '../assets/gui/components/webgl-modal/unsupported.png?url';
import reloadIcon from '../assets/gui/components/crash-message/reload.svg?url';

const APP_NAME = 'RustWarp';

const ENV_STYLE_ID = 'rw-env-support-styles';
const ENV_CSS = `
.rw-env-overlay {
    position: fixed;
    inset: 0;
    z-index: 9999;
    background-color: var(--ui-modal-overlay, rgb(255 76 76 / 90%));
    overflow: auto;
    font-family: "Helvetica Neue", Helvetica, Arial, sans-serif;
}
.rw-env-modal {
    margin: 100px auto;
    outline: none;
    border: 4px solid var(--ui-white-transparent, rgb(255 255 255 / 25%));
    padding: 0;
    border-radius: 8px;
    user-select: none;
    width: 500px;
    max-width: calc(100vw - 16px);
    color: var(--text-primary, #575e75);
    overflow: hidden;
    box-sizing: border-box;
}
.rw-browser-illustration {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 100%;
    height: 100px;
    background-color: #ffab19;
}
.rw-browser-illustration img {
    height: 80%;
    width: auto;
}
.rw-browser-body {
    background: var(--ui-modal-background, #ffffff);
    padding: 24px 36px;
    display: flex;
    flex-direction: column;
    gap: 4px;
    font-size: 14px;
    line-height: 1.5;
}
.rw-browser-body h2 {
    margin: 0 0 8px 0;
    text-align: center;
    font-size: 20px;
}
.rw-browser-body p {
    margin: 6px 0;
}
.rw-webgl-illustration {
    width: 100%;
    height: 208px;
    background-color: var(--looks-secondary, #ff4c4c);
    background-size: cover;
    background-position: center;
}
.rw-webgl-body {
    background: var(--ui-white, #ffffff);
    padding: 24px 36px;
    text-align: center;
    font-size: 14px;
    line-height: 1.5;
}
.rw-webgl-body h2 {
    margin: 0 0 12px 0;
    font-size: 20px;
}
.rw-webgl-button-row {
    margin: 24px 0;
    display: flex;
    justify-content: center;
}
.rw-webgl-back {
    border: 1px solid var(--looks-secondary, #ff4c4c);
    border-radius: 4px;
    padding: 8px 32px;
    background: var(--looks-secondary, #ff4c4c);
    color: #ffffff;
    font-weight: bold;
    font-size: 14px;
    cursor: pointer;
}
.rw-webgl-faq-text {
    margin: 32px 0 8px 0;
    font-size: 14px;
    color: var(--text-primary, #575e75);
}
.rw-webgl-link {
    color: var(--looks-secondary, #ff4c4c);
    text-decoration: none;
}
.rw-webgl-link:hover {
    text-decoration: underline;
}
/* components/crash-message/crash-message.css:5-31, ported value for value:
   \`.crash-wrapper { background-color: $menu-bar-background; width: 100%; height: 100%;
    display: flex; justify-content: center; align-items: center }\`. The wrapper is the root of the
   page here, so \`position: fixed; inset: 0\` stands in for the bounding box the boundary renders in. */
.rw-crash-wrapper {
    position: fixed;
    inset: 0;
    z-index: 10000;
    background-color: var(--menu-bar-background, #ff4c4c);
    width: 100%;
    height: 100%;
    display: flex;
    justify-content: center;
    align-items: center;
    font-family: "Helvetica Neue", Helvetica, Arial, sans-serif;
}
/* \`.body { width: 50%; color: white; text-align: center }\` — no padding, no max-width. */
.rw-crash-body {
    width: 50%;
    color: #ffffff;
    text-align: center;
}
/* \`playground/interface.css:4-10\` sets \`h1..p { margin: 0; padding: 0; border: 0 }\` for the editor
   document; this page has no other stylesheet, so restate it for the two text paragraphs. */
.rw-crash-body p {
    color: inherit;
    margin: 0;
    padding: 0;
    border: 0;
    font-size: 1rem;
    line-height: 1.5em;
}
/* \`.header { font-size: 1.5em; font-weight: bold }\` (\`crash-message.css:33-36\`).
   Specificity note: upstream is \`p { font-size: 1rem }\` (0,0,1) vs \`.header { font-size: 1.5em }\`
   (0,1,0), so the class wins. The base rule above is \`.rw-crash-body p\` (0,1,1), which would beat a
   bare \`.rw-crash-header\` (0,1,0), so scope the override to keep the upstream winner. */
.rw-crash-body .rw-crash-header {
    font-size: 1.5em;
    font-weight: bold;
}
/* \`.error-message { white-space: pre-wrap; font-family: monospace }\` (\`crash-message.css:42-45\`):
   the 16px \`p\` size and 24px line box are inherited, not restated. */
.rw-crash-error {
    white-space: pre-wrap;
    font-family: monospace;
}
/* \`.reloadButton { border: 1px solid $motion-primary; border-radius: 0.25rem;
   padding: 0.5rem 2rem; background: white; color: $motion-primary; font-weight: bold;
   font-size: 0.875rem; cursor: pointer }\` (\`crash-message.css:21-31\`). */
.rw-crash-reload {
    border: 1px solid var(--motion-primary, #4c97ff);
    border-radius: 0.25rem;
    padding: 0.5rem 2rem;
    background: #ffffff;
    color: var(--motion-primary, #4c97ff);
    font: inherit;
    font-weight: bold;
    font-size: 0.875rem;
    cursor: pointer;
}
.rw-invalid-embed {
    position: fixed;
    inset: 0;
    z-index: 10000;
    width: 100%;
    height: 100%;
    overflow: auto;
    background-color: #ff4c4c;
    color: #ffffff;
    box-sizing: border-box;
    padding: 8px;
    display: flex;
    flex-direction: column;
    gap: 12px;
    font-family: "Helvetica Neue", Helvetica, Arial, sans-serif;
}
.rw-invalid-embed h1,
.rw-invalid-embed p {
    margin: 0;
}
.rw-invalid-embed a {
    color: #ffffff;
    font-weight: bold;
}
.rw-invalid-embed-code {
    font-family: monospace;
    word-break: break-all;
}
`;

function ensureStyles() {
    if (document.getElementById(ENV_STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = ENV_STYLE_ID;
    style.textContent = ENV_CSS;
    document.head.append(style);
}

function mountScreen(id, node) {
    ensureStyles();
    const existing = document.getElementById(id);
    if (existing) existing.remove();
    node.id = id;
    document.body.append(node);
    return node;
}

export function isNewFunctionSupported() {
    try {
        // eslint-disable-next-line no-new-func
        new Function('');
        return true;
    } catch {
        return false;
    }
}

function isRendererSupported(checkRenderer) {
    try {
        return Boolean(checkRenderer());
    } catch {
        return false;
    }
}

export function isWasmUiSupported() {
    if (typeof WebAssembly !== 'object') return false;
    if (typeof navigator !== 'undefined' && navigator.gpu) return true;
    try {
        const probe = document.createElement('canvas');
        const gl2 = probe.getContext('webgl2');
        if (!gl2) return false;
        gl2.getExtension('WEBGL_lose_context')?.loseContext();
        return true;
    } catch {
        return false;
    }
}

export function findIncompatibleUserscripts() {
    const errors = [];
    if (typeof window.chibi === 'object' && window.chibi !== null && Number(window.chibi.version) <= 3) {
        errors.push(
            'You are using an old version of the "Chibi" userscript that has known project corruption bugs. Please disable it, uninstall it, or update to version 4.'
        );
    }
    if (errors.length > 0) {
        const params = new URLSearchParams(location.search);
        if (params.get('ignore_unsupported_userscripts') === 'i_will_not_ask_for_help_if_something_breaks') {
            console.error('Ignoring unsupported userscripts', errors);
            return [];
        }
    }
    return errors;
}

export function probeEnvironment({checkRenderer} = {}) {
    const newFunctionOk = isNewFunctionSupported();
    const rendererOk = !checkRenderer || isRendererSupported(checkRenderer);
    const wasmUiOk = isWasmUiSupported();
    const incompatibleUserscripts = findIncompatibleUserscripts();
    const ok = newFunctionOk && rendererOk && wasmUiOk && incompatibleUserscripts.length === 0;
    return {ok, newFunctionOk, rendererOk, wasmUiOk, incompatibleUserscripts};
}

export function checkInvalidEmbed() {
    if (window.parent === window) return false;
    const urlParams = new URLSearchParams(location.search);
    if (urlParams.get('pixeltest') === '1') return false;
    const host = (location.hostname || '').toLowerCase();
    if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]') {
        return false;
    }
    try {
        if (window.parent.location.origin === window.location.origin) {
            return false;
        }
    } catch {
        // Cross-origin parent throws SecurityError; continue checking embed route.
    }
    const pathLower = location.pathname.replace(/\/+$/, '').toLowerCase();
    const hashLower = location.hash.replace(/^#/, '').split('?')[0].toLowerCase();
    const embedParam = urlParams.has('embed')
        && !['0', 'false', 'no', 'off'].includes((urlParams.get('embed') || '').toLowerCase());
    const isEmbedRoute = pathLower.endsWith('/embed')
        || pathLower.endsWith('/embed.html')
        || hashLower === 'embed'
        || hashLower.startsWith('embed/')
        || hashLower.endsWith('/embed')
        || embedParam;
    if (isEmbedRoute) return false;

    const root = document.createElement('div');
    root.className = 'rw-invalid-embed';
    root.setAttribute('role', 'alert');

    const heading = document.createElement('h1');
    heading.textContent = `Invalid ${APP_NAME} Embed :(`;

    const p1 = document.createElement('p');
    p1.append('See ');
    const docsLink = document.createElement('a');
    docsLink.href = 'https://docs.turbowarp.org/embedding';
    docsLink.target = '_blank';
    docsLink.rel = 'noreferrer';
    docsLink.textContent = 'docs.turbowarp.org/embedding';
    p1.append(docsLink, ' for more information. You need to replace the iframe src with the embed page:');

    const code1 = document.createElement('p');
    code1.className = 'rw-invalid-embed-code';
    code1.textContent = `${location.origin}/<project ID>/embed`;

    const p2 = document.createElement('p');
    p2.textContent = "Here's an example of a full iframe to embed a project:";

    const code2 = document.createElement('p');
    code2.className = 'rw-invalid-embed-code';
    code2.textContent = `<iframe src="${location.origin}/60917032/embed" width="482" height="412" allowtransparency="true" frameborder="0" scrolling="no" allowfullscreen></iframe>`;

    const p3 = document.createElement('p');
    p3.append("If you are seeing this page even though you aren't embedding anything, let us know on ");
    const feedbackLink = document.createElement('a');
    feedbackLink.href = 'https://github.com/rbstxt/rustwarp/issues';
    feedbackLink.target = '_blank';
    feedbackLink.rel = 'noreferrer';
    feedbackLink.textContent = 'github.com/rbstxt/rustwarp/issues';
    p3.append(feedbackLink, '.');

    root.append(heading, p1, code1, p2, code2, p3);
    mountScreen('rw-invalid-embed', root);
    return true;
}

export function showBrowserModal(probe = probeEnvironment()) {
    const overlay = document.createElement('div');
    overlay.className = 'rw-env-overlay';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-label', 'Browser is not supported');

    const modal = document.createElement('div');
    modal.className = 'rw-env-modal';

    const illus = document.createElement('div');
    illus.className = 'rw-browser-illustration';
    const img = document.createElement('img');
    img.src = unsupportedBrowserIcon;
    img.alt = '';
    img.draggable = false;
    illus.append(img);

    const body = document.createElement('div');
    body.className = 'rw-browser-body';

    const title = document.createElement('h2');
    title.textContent = 'Browser is not supported';
    body.append(title);

    if (!probe.newFunctionOk) {
        const p = document.createElement('p');
        p.textContent = "Unable to compile JavaScript with new Function(). This is most likely caused by an overly-strict Content-Security-Policy. The CSP must include 'unsafe-eval'.";
        body.append(p);
    }

    for (const message of probe.incompatibleUserscripts || []) {
        const p = document.createElement('p');
        p.textContent = message;
        body.append(p);
    }

    if (!probe.rendererOk || !probe.wasmUiOk) {
        const p1 = document.createElement('p');
        p1.textContent = `${APP_NAME} requires WebGL, however your computer does not seem to support it. This is often a temporary error that can be fixed by restarting your computer.`;
        const p2 = document.createElement('p');
        p2.textContent = 'Use a recent version of Chrome, Firefox, or Safari, and ensure your graphics drivers are up to date. You can also try toggling the "graphics acceleration" or "hardware acceleration" option in your browser\'s settings.';
        body.append(p1, p2);
    }

    modal.append(illus, body);
    overlay.append(modal);
    return mountScreen('rw-browser-modal', overlay);
}

export function showWebGlModal({onBack} = {}) {
    const overlay = document.createElement('div');
    overlay.className = 'rw-env-overlay';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-label', 'Your Browser Does Not Support WebGL');

    const modal = document.createElement('div');
    modal.className = 'rw-env-modal';

    const illus = document.createElement('div');
    illus.className = 'rw-webgl-illustration';
    illus.style.backgroundImage = `url("${unsupportedWebGlImage}")`;

    const body = document.createElement('div');
    body.className = 'rw-webgl-body';

    const heading = document.createElement('h2');
    heading.textContent = 'Your Browser Does Not Support WebGL';

    const desc = document.createElement('p');
    desc.append('Unfortunately it looks like your browser or computer ');
    const webglLink = document.createElement('a');
    webglLink.className = 'rw-webgl-link';
    webglLink.href = 'https://get.webgl.org/';
    webglLink.target = '_blank';
    webglLink.rel = 'noreferrer';
    webglLink.textContent = 'does not support WebGL';
    desc.append(webglLink, '. This technology is needed for Scratch 3.0 to run.');

    const row = document.createElement('div');
    row.className = 'rw-webgl-button-row';
    const back = document.createElement('button');
    back.type = 'button';
    back.className = 'rw-webgl-back';
    back.textContent = 'Back';
    back.addEventListener('click', () => {
        if (typeof onBack === 'function') {
            onBack();
        } else {
            overlay.remove();
            if (window.history.length > 1) window.history.back();
        }
    });
    row.append(back);

    const faq = document.createElement('div');
    faq.className = 'rw-webgl-faq-text';
    faq.append('To learn more, go to the ');
    const faqLink = document.createElement('a');
    faqLink.className = 'rw-webgl-link';
    faqLink.href = 'https://scratch.mit.edu/3faq';
    faqLink.target = '_blank';
    faqLink.rel = 'noreferrer';
    faqLink.textContent = 'FAQ';
    faq.append(faqLink, '.');

    body.append(heading, desc, row, faq);
    modal.append(illus, body);
    overlay.append(modal);
    return mountScreen('rw-webgl-modal', overlay);
}

/**
 * TurboWarp's crash screen (`components/crash-message/crash-message.jsx`).
 *
 * This DOM copy is what a wasm trap leaves on screen: the panic hook runs, then execution aborts
 * inside the instance, so the Rust screen in `crates/rw-gui/src/modals/crash_message.rs` can never
 * present that frame. Both copies follow the same CSS and are diffed against Reference TurboWarp by
 * `tools/verify/extras/verify_crash_screens.mjs`.
 *
 * `strings` carries the localized labels the Rust side resolved (`gui.crashMessage.label`,
 * `tw.gui.crashMessage.description`, `gui.crashMessage.reload`), because a panic cannot run i18n.
 */
export function showCrashMessage(errorMessage, strings = null) {
    const wrapper = document.createElement('div');
    wrapper.className = 'rw-crash-wrapper';
    wrapper.setAttribute('role', 'alert');

    const body = document.createElement('div');
    body.className = 'rw-crash-body';

    const img = document.createElement('img');
    img.src = reloadIcon;
    img.alt = '';
    img.draggable = false;

    const header = document.createElement('p');
    header.className = 'rw-crash-header';
    header.textContent = strings?.label ?? 'Oops! Something went wrong.';

    const desc = document.createElement('p');
    // `crash-message.jsx:26-31` concatenates three strings, so the sentence has single spaces.
    desc.textContent = strings?.description
        ?? 'We are so sorry, but it looks like the page has crashed. Please refresh your page to try again.';

    body.append(img, header, desc);

    if (errorMessage) {
        const pre = document.createElement('p');
        pre.className = 'rw-crash-error';
        pre.textContent = String(errorMessage);
        body.append(pre);
    }

    const reload = document.createElement('button');
    reload.type = 'button';
    reload.className = 'rw-crash-reload';
    reload.textContent = strings?.reload ?? 'Reload';
    // `containers/error-boundary.jsx:44-46` (`window.location.replace(origin + pathname)`).
    reload.addEventListener('click', () => window.location.reload());
    body.append(reload);

    wrapper.append(body);
    return mountScreen('rw-crash-message', wrapper);
}
