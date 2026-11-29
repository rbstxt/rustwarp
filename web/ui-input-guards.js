export function installKeyboardGuards(canvas, isAddonsPage) {
    let findBarEnabled = true;
    const syncFindBarFromStorage = () => {
        if (isAddonsPage) {
            findBarEnabled = true;
            return;
        }
        try {
            const raw = localStorage.getItem('tw:addons');
            if (raw) {
                const parsed = JSON.parse(raw);
                if (parsed && typeof parsed['find-bar'] === 'object' && parsed['find-bar'] !== null) {
                    if (typeof parsed['find-bar'].enabled === 'boolean') {
                        findBarEnabled = parsed['find-bar'].enabled;
                        return;
                    }
                }
            }
        } catch {
            // Fall back to TurboWarp default (find-bar is enabledByDefault).
        }
        findBarEnabled = true;
    };
    syncFindBarFromStorage();
    window.addEventListener('rustwarp:addon-settings', event => {
        try {
            const detail = typeof event.detail === 'string' ? JSON.parse(event.detail) : event.detail;
            if (detail && typeof detail['find-bar'] === 'object' && detail['find-bar'] !== null) {
                if (typeof detail['find-bar'].enabled === 'boolean') {
                    findBarEnabled = detail['find-bar'].enabled;
                }
            }
        } catch {
            // ignore
        }
    });
    window.addEventListener('storage', event => {
        if (event.key === 'tw:addons') syncFindBarFromStorage();
    });

    const isEframeTextAgent = el =>
        Boolean(el && el.tagName === 'INPUT' && el.previousElementSibling === canvas && el.style.pointerEvents === 'none');
    const isRealDomInput = el => {
        if (!el || el === document.body || el === document.documentElement || el === canvas) return false;
        if (isEframeTextAgent(el)) return false;
        return el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable;
    };

    let forwardingEscape = false;

    document.addEventListener('keydown', event => {
        const active = document.activeElement;
        if (isRealDomInput(active)) return;

        if (!forwardingEscape && !event.ctrlKey && !event.metaKey && !event.altKey && event.key === 'Escape') {
            const hasOpenDomPopup = Boolean(
                document.querySelector('dialog[open], .monitor-menu:not([hidden])')
            );
            if (!hasOpenDomPopup && active !== canvas) {
                canvas.focus({preventScroll: true});
                if (event.target !== canvas) {
                    forwardingEscape = true;
                    try {
                        canvas.dispatchEvent(new KeyboardEvent('keydown', {
                            key: 'Escape',
                            code: 'Escape',
                            keyCode: 27,
                            which: 27,
                            bubbles: true,
                            cancelable: true,
                        }));
                        window.rustwarpHost?.notify?.();
                    } finally {
                        forwardingEscape = false;
                    }
                }
            }
        }

        const mod = event.ctrlKey || event.metaKey;
        const key = (event.key || '').toLowerCase();
        const bodyOrCanvas = !active
            || active === document.body
            || active === document.documentElement
            || active === canvas;

        const forwardToCanvas = () => {
            if (active === document.body || active === document.documentElement || !active) {
                canvas.focus({preventScroll: true});
                if (event.target !== canvas) {
                    // eframe attaches keydown directly to #rustwarp-canvas, so a keydown
                    // targeting document.body never reaches canvas unless forwarded.
                    canvas.dispatchEvent(new KeyboardEvent('keydown', {
                        key: event.key,
                        code: event.code,
                        keyCode: event.keyCode,
                        which: event.which,
                        ctrlKey: event.ctrlKey,
                        metaKey: event.metaKey,
                        shiftKey: event.shiftKey,
                        altKey: event.altKey,
                        repeat: event.repeat,
                        bubbles: false,
                        cancelable: true,
                    }));
                }
            }
        };

        if (mod && !event.altKey) {
            const isFind = key === 'f' && !event.shiftKey && (isAddonsPage || findBarEnabled);
            const isSaveOrOpen = !isAddonsPage && !event.shiftKey && (key === 's' || key === 'o');
            if (isSaveOrOpen || isFind) {
                event.preventDefault();
                forwardToCanvas();
                return;
            }
            if ((bodyOrCanvas || isEframeTextAgent(active)) && (key === 'z' || key === 'y' || key === 'a' || key === 'g')) {
                event.preventDefault();
                forwardToCanvas();
                return;
            }
            if (bodyOrCanvas && !event.shiftKey && (key === 'c' || key === 'x' || key === 'v')) {
                // Allow Ctrl/Cmd+C/X/V when document.body has focus without blocking
                // native copy/cut/paste clipboard events.
                forwardToCanvas();
                return;
            }
            if (bodyOrCanvas && !isAddonsPage && (key === 'arrowleft' || key === 'arrowright' || key === ' ')) {
                event.preventDefault();
                forwardToCanvas();
                return;
            }
        }

        if (!mod && !event.altKey && (bodyOrCanvas || isEframeTextAgent(active)) && (event.key === 'Delete' || (bodyOrCanvas && event.key === 'Backspace'))) {
            event.preventDefault();
            forwardToCanvas();
        }
    }, {capture: true});

    // eframe 0.37's web dragover/drop listeners do not emit PointerMoved, leaving egui's
    // hover_pos/latest_pos stale during OS file drags. Record live CSS-px canvas coordinates
    // in capture phase so RustWarpApp::raw_input_hook injects PointerMoved before UI layout.
    if (!isAddonsPage) {
        window.__rwDragPointer = {active: false, x: 0, y: 0};
        const updateDragPos = (event, active) => {
            const rect = canvas.getBoundingClientRect();
            window.__rwDragPointer = {
                active,
                x: event.clientX - rect.left,
                y: event.clientY - rect.top,
            };
        };
        canvas.addEventListener('dragover', event => {
            if (event.dataTransfer?.types?.includes('Files')) {
                updateDragPos(event, true);
                event.dataTransfer.dropEffect = 'copy';
            }
        }, {capture: true});
        canvas.addEventListener('dragleave', () => {
            window.__rwDragPointer.active = false;
        }, {capture: true});
        canvas.addEventListener('drop', event => {
            updateDragPos(event, true);
        }, {capture: true});
    }
}

export function installDragReleaseGuards(canvas) {
    let downButtons = 0;
    let activeTouch = false;
    let lastX = 0;
    let lastY = 0;
    let lastPointerId = 1;
    let lastTouchId = 0;
    let synthesizing = false;

    const release = (fromTouch = false) => {
        if (synthesizing || (!downButtons && !activeTouch && !fromTouch)) return;
        const prevButtons = downButtons || (activeTouch || fromTouch ? 1 : 0);
        const hadTouch = activeTouch || fromTouch;
        downButtons = 0;
        activeTouch = false;
        synthesizing = true;
        try {
            if (hadTouch && typeof TouchEvent === 'function') {
                try {
                    let init = {bubbles: true, cancelable: true};
                    if (typeof Touch === 'function') {
                        const touch = new Touch({
                            identifier: lastTouchId,
                            target: canvas,
                            clientX: lastX,
                            clientY: lastY,
                            pageX: lastX + window.scrollX,
                            pageY: lastY + window.scrollY,
                        });
                        init = {...init, touches: [], targetTouches: [], changedTouches: [touch]};
                    }
                    canvas.dispatchEvent(new TouchEvent('touchend', init));
                } catch {
                    // Some browsers disallow synthetic TouchEvent construction.
                }
            }
            for (const [mask, button] of [[1, 0], [4, 1], [2, 2]]) {
                if (!(prevButtons & mask)) continue;
                const common = {
                    bubbles: true,
                    cancelable: true,
                    clientX: lastX,
                    clientY: lastY,
                    button,
                    buttons: 0,
                };
                if (typeof PointerEvent === 'function') {
                    canvas.dispatchEvent(new PointerEvent('pointerup', {
                        ...common,
                        pointerId: lastPointerId,
                        isPrimary: true,
                    }));
                }
                canvas.dispatchEvent(new MouseEvent('mouseup', common));
            }
            window.rustwarpHost?.notify?.();
        } finally {
            synthesizing = false;
        }
    };

    canvas.addEventListener('pointerdown', e => {
        if (synthesizing) return;
        downButtons |= e.buttons || (1 << (e.button === 1 ? 2 : e.button === 2 ? 1 : 0));
        lastX = e.clientX;
        lastY = e.clientY;
        lastPointerId = e.pointerId;
    }, true);
    canvas.addEventListener('mousedown', e => {
        if (synthesizing) return;
        downButtons |= e.buttons || (1 << (e.button === 1 ? 2 : e.button === 2 ? 1 : 0));
        lastX = e.clientX;
        lastY = e.clientY;
    }, true);
    canvas.addEventListener('touchstart', e => {
        if (synthesizing) return;
        activeTouch = true;
        downButtons |= 1;
        const t = e.touches?.[0];
        if (t) {
            lastX = t.clientX;
            lastY = t.clientY;
            lastTouchId = t.identifier ?? 0;
        }
    }, {capture: true, passive: true});
    window.addEventListener('touchmove', e => {
        if (synthesizing) return;
        const t = e.touches?.[0];
        if (t) {
            lastX = t.clientX;
            lastY = t.clientY;
            lastTouchId = t.identifier ?? 0;
        }
    }, {capture: true, passive: true});
    window.addEventListener('touchend', e => {
        if (!synthesizing && (!e.touches || e.touches.length === 0)) {
            activeTouch = false;
            downButtons = 0;
        }
    }, {capture: true, passive: true});
    const onTouchCancel = () => {
        if (synthesizing) return;
        release(true);
    };
    canvas.addEventListener('touchcancel', onTouchCancel, true);
    window.addEventListener('touchcancel', onTouchCancel, true);
    window.addEventListener('pointermove', e => {
        if (synthesizing) return;
        lastX = e.clientX;
        lastY = e.clientY;
        if (downButtons && !activeTouch && e.buttons === 0) release();
    }, true);
    window.addEventListener('mousemove', e => {
        if (synthesizing) return;
        lastX = e.clientX;
        lastY = e.clientY;
        if (downButtons && !activeTouch && e.buttons === 0) release();
    }, true);
    window.addEventListener('pointerup', e => {
        if (!synthesizing) downButtons = e.buttons ?? 0;
    }, true);
    window.addEventListener('mouseup', e => {
        if (!synthesizing) downButtons = e.buttons ?? 0;
    }, true);
    window.addEventListener('pointercancel', () => release(), true);
    window.addEventListener('blur', () => release());
    document.addEventListener('visibilitychange', () => {
        if (document.hidden) release();
    });
}
