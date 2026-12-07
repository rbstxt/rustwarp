// A DOM focus proxy for the project page / homepage.
//
// `playground/render-interface.jsx` renders the input, the "View project on Scratch" link,
// the linked `@user` / `#tag` / URL tokens and the featured cards as real DOM nodes, so a
// browser Tab / Shift+Tab walks them in source order and each one shows the native focus ring.
// RustWarp draws that page inside the single egui canvas, which eframe makes one focusable
// element (`eframe-0.37 web/web_runner.rs` `canvas.set_tab_index(0)`), so Tab never reaches the
// individual elements.
//
// This module mirrors `window.__rustwarpProjectFocusItems()` (exported by
// `crates/rw-app/src/project_page.rs`) into a visually transparent DOM subtree layered over the
// canvas. The proxy nodes are `position: fixed`, zero-opacity and pointer-events:none, but they
// stay in the document's focus order, so Tab / Shift+Tab focus them like upstream. A focus ring is
// painted by the wasm side (the `.tw-page-focus-ring` cue) — the proxy only forwards focus and
// activation. Because the nodes are `opacity: 0`, focusing them does not "steal" anything visible:
// clicking still goes to the canvas, and the wasm input field keeps handling text entry.

const PROXY_ID = 'rustwarp-page-focus';
const STYLE_ID = 'rustwarp-page-focus-style';

function ensureStyle() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    // The nodes must be laid out (so the browser keeps them tabbable and reports their rect)
    // but invisible and non-interactive: pointer events stay on the canvas below.
    style.textContent = `
#${PROXY_ID} { position: fixed; inset: 0; z-index: 4; pointer-events: none; }
#${PROXY_ID} a,
#${PROXY_ID} input { position: fixed; opacity: 0; pointer-events: none; border: 0; padding: 0;
    margin: 0; outline: none; background: transparent; color: transparent; }
#${PROXY_ID} .ring { position: fixed; display: none; pointer-events: none;
    border: 2px solid #005fcc; border-radius: 2px; box-sizing: border-box; }
`;
    document.head.append(style);
}

function ensureRoot() {
    let root = document.getElementById(PROXY_ID);
    if (root) return root;
    ensureStyle();
    root = document.createElement('div');
    root.id = PROXY_ID;
    root.setAttribute('aria-hidden', 'false');
    document.body.append(root);
    return root;
}

// A visible focus ring drawn by the DOM, matching Chrome's `:focus-visible` outline
// (`outline: 1px auto rgb(0, 95, 204)`; the reference paints it as a 2px band). It follows the
// focused proxy node's rect and is hidden when focus leaves the proxy.
function ringFor(root) {
    let ring = root.querySelector(':scope > .ring');
    if (!ring) {
        ring = document.createElement('div');
        ring.className = 'ring';
        root.append(ring);
    }
    return ring;
}

function place(node, rect) {
    node.style.left = `${rect[0]}px`;
    node.style.top = `${rect[1]}px`;
    node.style.width = `${rect[2]}px`;
    node.style.height = `${rect[3]}px`;
}

function syncItem(root, item, existing) {
    let node = existing;
    if (!node || node.dataset.kind !== item.kind) {
        node?.remove();
        node = document.createElement(item.kind === 'input' ? 'input' : 'a');
        node.dataset.kind = item.kind;
        if (item.kind === 'input') {
            node.type = 'text';
            node.spellcheck = false;
            node.autocomplete = 'off';
            // The proxy is presentational: real text entry still happens in the egui canvas.
            // Read the value aloud for assistive tech but never mutate the editor from here.
            node.addEventListener('beforeinput', event => event.preventDefault());
            node.addEventListener('keydown', event => {
                if (event.key === 'Enter') event.preventDefault();
            });
        } else {
            node.href = item.href || '#';
            node.rel = 'noreferrer';
            node.addEventListener('click', event => {
                event.preventDefault();
                if (item.href) window.open(item.href, '_blank', 'noopener');
            });
        }
        root.append(node);
    }
    place(node, item.rect);
    if (item.kind === 'input') {
        if (node.value !== item.value) node.value = item.value;
        node.setAttribute('aria-label', item.text || 'Project URL');
    } else {
        node.textContent = item.text || item.href || '';
        node.setAttribute('aria-label', item.text || '');
    }
    return node;
}

/**
 * Start mirroring the project page's focusable elements. Idempotent.
 * Returns a stop function that removes the proxy tree.
 */
export function installProjectPageFocus() {
    if (window.__rustwarpPageFocusInstalled) return window.__rustwarpPageFocusStop;
    window.__rustwarpPageFocusInstalled = true;

    let nodes = [];
    let raf = 0;
    let visible = false;

    const root = ensureRoot();
    const ring = ringFor(root);

    const show = value => {
        if (value === visible) return;
        visible = value;
        root.style.display = value ? '' : 'none';
    };

    const updateRing = () => {
        const active = document.activeElement;
        if (active && root.contains(active) && active.dataset.kind) {
            const r = active.getBoundingClientRect();
            ring.style.display = '';
            ring.style.left = `${r.left - 2}px`;
            ring.style.top = `${r.top - 2}px`;
            ring.style.width = `${r.width + 4}px`;
            ring.style.height = `${r.height + 4}px`;
        } else {
            ring.style.display = 'none';
        }
    };

    const tick = () => {
        raf = requestAnimationFrame(tick);
        const read = window.__rustwarpProjectFocusItems;
        if (typeof read !== 'function') {
            show(false);
            return;
        }
        let items;
        try {
            items = JSON.parse(read());
        } catch {
            return;
        }
        if (!Array.isArray(items) || items.length === 0) {
            show(false);
            // Drop stale nodes so they leave the Tab order when the page is not a player
            // document (the editor) or a project without a description link.
            for (const node of nodes) node.remove();
            nodes = [];
            updateRing();
            return;
        }
        show(true);
        // Keep tab order by DOM order == `order`. Re-append only when the count changes so a
        // node keeps focus across frames.
        if (nodes.length === items.length) {
            nodes = items.map((item, i) => syncItem(root, item, nodes[i]));
        } else {
            const focusedKind = document.activeElement?.dataset?.kind;
            const focusedIndex = nodes.indexOf(document.activeElement);
            for (const node of nodes) node.remove();
            nodes = items.map(item => syncItem(root, item, null));
            // Restore focus to the equivalent element after a re-creation.
            if (focusedKind && focusedIndex >= 0) {
                const replacement = nodes[Math.min(focusedIndex, nodes.length - 1)];
                replacement?.focus({preventScroll: true});
            }
        }
        updateRing();
    };

    document.addEventListener('focusin', updateRing, true);
    document.addEventListener('focusout', updateRing, true);
    raf = requestAnimationFrame(tick);

    const stop = () => {
        cancelAnimationFrame(raf);
        document.removeEventListener('focusin', updateRing, true);
        document.removeEventListener('focusout', updateRing, true);
        root.remove();
        window.__rustwarpPageFocusInstalled = false;
    };
    window.__rustwarpPageFocusStop = stop;
    return stop;
}
