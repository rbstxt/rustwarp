// Access to rw-i18n's tables from the JS host page.
//
// The editor chrome is drawn by egui, so `rw-i18n` owns the translations. A few
// pieces of the page are still DOM (stage monitors, list import, the sprite
// deletion confirmation addon, the name a painted costume gets), and they use
// the same react-intl / Scratch Addons ids as upstream. `web/main.js` publishes
// the wasm lookups as `window.rustwarpTranslate`; these helpers keep the call
// sites readable and fall back to the English source string before the wasm is
// ready (and in tests that never load it).

function lookup(kind, id, fallback) {
    try {
        const translate = globalThis.rustwarpTranslate?.[kind];
        if (typeof translate === 'function') {
            const value = translate(id, fallback);
            if (typeof value === 'string' && value.length > 0) return value;
        }
    } catch {
        // The wasm module is not bound yet (or was torn down); use English.
    }
    return fallback;
}

/** Translates a scratch-gui message id (`gui.monitor.contextMenu.hide`). */
export function guiText(id, fallback) {
    return lookup('gui', id, fallback);
}

/** Like `guiText`, then substitutes `{name}` placeholders (`{index}`, `{length}`). */
export function guiTextArgs(id, fallback, args) {
    const pairs = Object.entries(args || {}).map(([name, value]) => [name, String(value)]);
    try {
        const translate = globalThis.rustwarpTranslate?.guiArgs;
        if (typeof translate === 'function') {
            const value = translate(id, fallback, JSON.stringify(pairs));
            if (typeof value === 'string' && value.length > 0) return value;
        }
    } catch {
        // Fall through to the client-side substitution below.
    }
    let text = guiText(id, fallback);
    for (const [name, value] of pairs) {
        text = text.split(`{${name}}`).join(value);
    }
    return text;
}

/** Translates a Scratch Addons message id (`remove-sprite-confirm/confirm`). */
export function addonText(id, fallback) {
    return lookup('addon', id, fallback);
}
