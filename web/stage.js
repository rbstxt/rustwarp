// Drag timing, offsets and drop behavior follow TurboWarp scratch-gui's stage
// container (Copyright Scratch Foundation and TurboWarp contributors, GPL-3.0).
import {connectMonitors} from './monitors.js';
import {animateDrop} from './dom-drop.js';
import {attachRustStageRendererIfRequested} from './rust-stage-bridge.js';
import micIcon from '../assets/gui/components/mic-indicator/mic-indicator.svg?url';

const STAGE_OVERLAY_STYLE_ID = 'rw-stage-overlay-styles';
const STAGE_OVERLAY_CSS = `
#stage-bottom {
    position: absolute;
    inset: 0;
    display: flex;
    flex-direction: column;
    justify-content: flex-end;
    overflow: hidden;
    pointer-events: none;
}
#stage-bottom > #question {
    position: relative;
    inset: auto;
    flex: 0 1 auto;
}
#mic-indicator {
    align-self: flex-end;
    transform-origin: bottom right;
    z-index: 45;
    pointer-events: none;
}
[dir="rtl"] #mic-indicator {
    transform-origin: bottom left;
}
#mic-indicator img {
    display: block;
    margin: 10px;
    transform-origin: center;
    animation: rw-mic-pop-in 0.1s ease-in-out;
}
@keyframes rw-mic-pop-in {
    from { transform: scale(0.5); }
    to { transform: scale(1); }
}
#target-highlight {
    position: absolute;
    box-sizing: border-box;
    background: var(--looks-transparent, rgb(255 77 77 / 35%));
    border: 2px solid var(--looks-secondary, #ff4c4c);
    border-radius: 0.5rem;
    pointer-events: none;
    z-index: 40;
    animation: rw-target-flash 0.75s forwards;
}
@keyframes rw-target-flash {
    0% { opacity: 1; }
    100% { opacity: 0; }
}
`;

const DRAG_THRESHOLD = 3;
const DRAG_DELAY = 400;

export function connectStage(vm, editorCanvas, emit, reportError, wakeEditor) {
    const renderer = attachRustStageRendererIfRequested(vm) || vm.renderer;
    const stage = document.getElementById('stage');
    const overlays = document.getElementById('stage-overlays');
    const dragPreview = document.getElementById('drag-preview');
    const question = document.getElementById('question');
    const answer = document.getElementById('answer');
    const micIndicator = document.getElementById('mic-indicator');
    const targetHighlight = document.getElementById('target-highlight');

    if (!document.getElementById(STAGE_OVERLAY_STYLE_ID)) {
        const styleEl = document.createElement('style');
        styleEl.id = STAGE_OVERLAY_STYLE_ID;
        styleEl.textContent = STAGE_OVERLAY_CSS;
        document.head.append(styleEl);
    }
    const micImg = micIndicator?.querySelector('img');
    if (micImg) {
        micImg.src = micIcon;
    }

    let highlightTimer = null;
    const hideTargetHighlight = () => {
        clearTimeout(highlightTimer);
        highlightTimer = null;
        if (targetHighlight) targetHighlight.hidden = true;
    };

    const setMicListening = listening => {
        if (!micIndicator) return;
        const active = Boolean(listening);
        if (active && micIndicator.hidden && micImg) {
            micImg.style.animation = 'none';
            void micImg.offsetWidth;
            micImg.style.animation = '';
        }
        micIndicator.hidden = !active;
    };
    vm.on('MIC_LISTENING', setMicListening);
    vm.runtime.on('PROJECT_LOADED', () => {
        setMicListening(false);
        hideTargetHighlight();
    });

    let rect;
    let renderedSize;
    let monitorRecords = [];
    let editorDragStyle = true;
    let press;
    let drag;
    let eyedropper = false;
    let paintEyedropper = false;
    let modalBlocked = false;
    let popupBlocked = false;
    let popupRects = [];
    const pressedKeys = new Map();
    const downButtons = new Set();

    const dismissPopups = () => {
        if (popupBlocked) emit('dismissPopups');
    };
    const monitors = connectMonitors(vm, document.getElementById('monitors'), reportError, dismissPopups);
    overlays.prepend(renderer.overlayContainer);

    const stageMenu = document.createElement('div');
    stageMenu.className = 'monitor-menu';
    stageMenu.hidden = true;
    stageMenu.setAttribute('role', 'menu');
    const saveImageBtn = document.createElement('button');
    saveImageBtn.type = 'button';
    saveImageBtn.textContent = 'Save image as...';
    saveImageBtn.setAttribute('role', 'menuitem');
    saveImageBtn.onclick = () => {
        closeStageMenu();
        renderer.requestSnapshot(dataUrl => {
            const a = document.createElement('a');
            a.href = dataUrl;
            a.download = 'stage.png';
            a.click();
        });
    };
    stageMenu.append(saveImageBtn);
    document.body.append(stageMenu);

    function closeStageMenu() {
        stageMenu.hidden = true;
    }

    function openStageMenu(clientX, clientY) {
        stageMenu.hidden = false;
        stageMenu.style.left = `${Math.max(0, Math.min(clientX, innerWidth - stageMenu.offsetWidth))}px`;
        stageMenu.style.top = `${Math.max(0, Math.min(clientY, innerHeight - stageMenu.offsetHeight - 2))}px`;
    }

    document.addEventListener('pointerdown', event => {
        if (!stageMenu.hidden && !stageMenu.contains(event.target)) closeStageMenu();
    }, true);
    document.addEventListener('keydown', event => {
        if (event.key === 'Escape') closeStageMenu();
    });
    window.addEventListener('resize', closeStageMenu);

    function pointInPopupRects(clientX, clientY) {
        for (let i = 0; i < popupRects.length; i++) {
            const r = popupRects[i];
            if (clientX >= r[0] && clientX <= r[0] + r[2] &&
                clientY >= r[1] && clientY <= r[1] + r[3]) {
                return true;
            }
        }
        return false;
    }

    function anyPopupIntersectsStage() {
        if (!rect || popupRects.length === 0) return false;
        const [sx, sy, sw, sh] = rect;
        const sr = sx + sw;
        const sb = sy + sh;
        for (let i = 0; i < popupRects.length; i++) {
            const [px, py, pw, ph] = popupRects[i];
            if (pw > 0 && ph > 0 && px < sr && px + pw > sx && py < sb && py + ph > sy) {
                return true;
            }
        }
        return false;
    }

    function syncOverlayClasses() {
        overlays.classList.toggle('modal-blocked', modalBlocked);
        overlays.classList.toggle('popup-over-stage', !modalBlocked && anyPopupIntersectsStage());
    }

    function releaseAllKeys() {
        for (const key of pressedKeys.values()) vm.postIOData('keyboard', {...key, isDown: false});
        pressedKeys.clear();
    }

    function releaseAllButtons(point) {
        if (downButtons.size === 0) return;
        for (const button of Array.from(downButtons)) {
            vm.postIOData('mouse', {
                ...(point || {}),
                isDown: false,
                button,
                wasDragged: false,
            });
        }
        downButtons.clear();
    }

    function coordinates(event) {
        if (!rect) return null;
        const [left, top, width, height] = rect;
        return {x: event.clientX - left, y: event.clientY - top, canvasWidth: width, canvasHeight: height};
    }

    function inside(point) {
        return point && point.x >= 0 && point.y >= 0 &&
            point.x < point.canvasWidth && point.y < point.canvasHeight;
    }

    function scratchPosition({x, y, canvasWidth, canvasHeight}) {
        const [width, height] = renderer.getNativeSize();
        return [width * (x / canvasWidth - 0.5), height * (0.5 - y / canvasHeight)];
    }

    function targetAt(point) {
        const drawable = renderer.pick(point.x, point.y);
        if (drawable !== -1) return vm.runtime.getTargetById(vm.getTargetIdForDrawableId(drawable));
    }

    function positionPreview(point) {
        dragPreview.style.transform = `translate(${rect[0] + point.x}px, ${rect[1] + point.y}px)`;
    }

    function beginDrag(point) {
        if (drag || !press) return;
        const target = targetAt(point);
        if (!target || (!editorDragStyle && !target.draggable)) return;

        const preview = editorDragStyle ? renderer.extractDrawableScreenSpace(target.drawableID) : null;
        const [x, y] = scratchPosition(point);
        target.goToFront();
        vm.startDrag(target.id);
        drag = {target, dx: target.x - x, dy: target.y - y, preview: Boolean(preview)};

        if (preview) {
            const {imageData, x: left, y: top, width, height} = preview;
            dragPreview.width = imageData.width;
            dragPreview.height = imageData.height;
            Object.assign(dragPreview.style, {
                left: `${left - point.x}px`,
                top: `${top - point.y}px`,
                width: `${width}px`,
                height: `${height}px`,
            });
            dragPreview.getContext('2d').putImageData(imageData, 0, 0);
            positionPreview(point);
            dragPreview.hidden = false;
            vm.postSpriteInfo({visible: false});
            renderer.draw();
        }
    }

    function placeDraggedSprite(point, properties = {}) {
        const [x, y] = scratchPosition(point);
        vm.postSpriteInfo({...properties, x: x + drag.dx, y: y + drag.dy, force: true});
    }

    function finishPress(point, canceled = false) {
        if (!press) return;
        clearTimeout(press.timer);
        const wasDragged = Boolean(drag);
        if (drag) {
            if (vm.runtime.getTargetById(drag.target.id)) {
                if (drag.preview) {
                    if (!canceled && inside(point)) placeDraggedSprite(point, {visible: true});
                    else vm.postSpriteInfo({visible: true});
                }
                vm.stopDrag(drag.target.id);
            } else {
                // The VM retains the drag target reference when a project is
                // replaced or the sprite is deleted before pointer-up.
                vm._dragTarget = null;
            }
            dragPreview.hidden = true;
            dragPreview.width = dragPreview.height = 0;
            drag = null;
            renderer.draw();
        }
        downButtons.delete(press.button);
        vm.postIOData('mouse', {
            ...(point || {}),
            isDown: false,
            button: press.button,
            wasDragged: wasDragged || canceled,
        });
        press = null;
    }

    function syncChordedButtons(event, point) {
        if (event.pointerType !== 'mouse' || downButtons.size === 0 || typeof event.buttons !== 'number') return;
        for (const [mask, button] of [[1, 0], [4, 1], [2, 2]]) {
            const isHeld = Boolean(event.buttons & mask);
            const wasHeld = downButtons.has(button);
            if (isHeld && !wasHeld) {
                downButtons.add(button);
                vm.postIOData('mouse', {...point, isDown: true, button});
            } else if (!isHeld && wasHeld) {
                if (press?.button === button && press?.id === event.pointerId) {
                    finishPress(point, false);
                } else {
                    downButtons.delete(button);
                    vm.postIOData('mouse', {...point, isDown: false, button, wasDragged: false});
                }
            }
        }
    }

    function sampleColor(x, y, selected = false) {
        const point = coordinates({clientX: x, clientY: y});
        if (!inside(point)) return;
        const {data, width, height, color} = renderer.extractColor(point.x, point.y, 20);
        emit('stageColorSampled', {
            x, y, width, height, rgba: color ? [color.r, color.g, color.b, color.a] : [0, 0, 0, 0],
            pixels: Array.from(data), selected,
        });
    }

    function setEyedropper(enabled) {
        eyedropper = enabled;
        if (enabled) {
            finishPress(press?.point, true);
            releaseAllButtons(press?.point);
        }
        editorCanvas.classList.toggle('stage-eyedropper', enabled);
        if (!enabled) emit('stageEyedropperEnded');
    }

    function setPaintEyedropper(enabled) {
        paintEyedropper = Boolean(enabled);
        if (paintEyedropper) finishPress(press?.point, true);
    }

    function setInputBlocked(nextModal, nextPopup, rects = []) {
        const becameModal = nextModal && !modalBlocked;
        const becamePopup = nextPopup && !popupBlocked;
        modalBlocked = nextModal;
        popupBlocked = nextPopup;
        popupRects = Array.isArray(rects) ? rects : [];
        syncOverlayClasses();
        if (becameModal) {
            finishPress(press?.point, true);
            releaseAllButtons(press?.point);
            releaseAllKeys();
            monitors.closeMenu();
            closeStageMenu();
            if (eyedropper) setEyedropper(false);
        } else if (becamePopup) {
            monitors.closeMenu();
            closeStageMenu();
        }
    }

    document.addEventListener('pointerdown', event => {
        const point = coordinates(event);
        if (eyedropper) {
            if (inside(point) && event.button === 0) {
                sampleColor(event.clientX, event.clientY, true);
                event.preventDefault();
                event.stopPropagation();
            }
            setEyedropper(false);
            return;
        }
        if (paintEyedropper && inside(point)) return;
        if (modalBlocked || popupBlocked || event.target !== editorCanvas || !inside(point)) return;
        if (!press && event.button === 0) {
            press = {point, id: event.pointerId, button: 0};
            press.timer = setTimeout(() => beginDrag(point), DRAG_DELAY);
        }
        if (!downButtons.has(event.button)) {
            downButtons.add(event.button);
            vm.postIOData('mouse', {...point, isDown: true, button: event.button});
        }
    }, true);

    document.addEventListener('pointermove', event => {
        const point = coordinates(event);
        if (eyedropper) {
            sampleColor(event.clientX, event.clientY);
            return;
        }
        if (modalBlocked || !point) return;
        if (press && event.pointerId !== press.id) return;
        if (!press && pointInPopupRects(event.clientX, event.clientY)) return;
        syncChordedButtons(event, point);
        if (press?.button === 0 && !drag &&
                Math.hypot(point.x - press.point.x, point.y - press.point.y) > DRAG_THRESHOLD) {
            clearTimeout(press.timer);
            beginDrag(press.point);
        }
        if (drag?.preview) positionPreview(point);
        else if (drag) placeDraggedSprite(point);
        vm.postIOData('mouse', point);
    }, true);

    document.addEventListener('pointerup', event => {
        const point = coordinates(event);
        if (press?.id === event.pointerId && event.button === 0) {
            finishPress(point, false);
        } else if (downButtons.has(event.button)) {
            downButtons.delete(event.button);
            vm.postIOData('mouse', {
                ...(point || {}),
                isDown: false,
                button: event.button,
                wasDragged: false,
            });
        }
    }, true);
    document.addEventListener('pointercancel', event => {
        const point = coordinates(event);
        if (press?.id === event.pointerId) finishPress(point, true);
        releaseAllButtons(point);
    }, true);
    document.addEventListener('dblclick', event => {
        if (modalBlocked || popupBlocked || !editorDragStyle || event.target !== editorCanvas) return;
        const point = coordinates(event);
        const target = inside(point) && targetAt(point);
        if (target) vm.setEditingTarget(target.id);
    }, true);
    document.addEventListener('wheel', event => {
        if (modalBlocked || popupBlocked || pointInPopupRects(event.clientX, event.clientY)) return;
        if (event.target === editorCanvas && inside(coordinates(event))) {
            vm.postIOData('mouseWheel', {deltaX: event.deltaX, deltaY: event.deltaY});
        }
    }, {capture: true, passive: true});
    document.addEventListener('contextmenu', event => {
        if (modalBlocked || popupBlocked) return;
        const point = coordinates(event);
        if (!inside(point) || event.target !== editorCanvas) return;
        event.preventDefault();
        if (vm.runtime.ioDevices.mouse.usesRightClickDown) return;
        monitors.closeMenu();
        dismissPopups();
        openStageMenu(event.clientX, event.clientY);
    }, true);

    document.addEventListener('keydown', event => {
        if (eyedropper && event.key === 'Escape') {
            setEyedropper(false);
            return;
        }
        if (modalBlocked) return;
        if (!rect || event.isComposing ||
            ![document, document.body, editorCanvas].includes(event.target)) return;
        const {keyCode} = event;
        const key = !event.key || event.key === 'Dead' ? keyCode : event.key;
        pressedKeys.set(event.code || keyCode, {key, keyCode});
        vm.postIOData('keyboard', {key, keyCode, isDown: true});
        if ([8, 32, 37, 38, 39, 40, 191, 222].includes(keyCode)) event.preventDefault();
        const deletionKey = {8: 'backspace', 46: 'delete'}[keyCode];
        if (deletionKey && (!editorDragStyle || vm.runtime.ioDevices.keyboard.hasUsedKey(deletionKey))) {
            event.stopPropagation();
        }
    }, true);

    document.addEventListener('keyup', event => {
        const id = event.code || event.keyCode;
        const key = pressedKeys.get(id);
        if (key) vm.postIOData('keyboard', {...key, isDown: false});
        pressedKeys.delete(id);
    }, true);

    window.addEventListener('blur', () => {
        finishPress(press?.point, true);
        releaseAllButtons(press?.point);
        releaseAllKeys();
    });

    question.addEventListener('pointerdown', () => {
        dismissPopups();
    }, true);

    let revealQuestion = false;
    let focusAnswer = false;
    function focusVisibleAnswer() {
        if (!focusAnswer || !rect) return;
        const bounds = answer.getBoundingClientRect();
        if (bounds.right > 0 && bounds.left < window.innerWidth &&
            bounds.bottom > 0 && bounds.top < window.innerHeight) {
            focusAnswer = false;
            answer.focus({preventScroll: true});
        }
    }

    vm.runtime.on('QUESTION', text => {
        revealQuestion = focusAnswer = text !== null;
        question.hidden = text === null;
        answer.value = '';
        if (text !== null) {
            question.querySelector('label').textContent = text;
            focusVisibleAnswer();
            wakeEditor();
        } else if (document.activeElement === answer) {
            answer.blur();
            editorCanvas.focus({preventScroll: true});
        }
    });
    question.addEventListener('submit', event => {
        event.preventDefault();
        revealQuestion = focusAnswer = false;
        const value = answer.value;
        answer.value = '';
        question.hidden = true;
        editorCanvas.focus({preventScroll: true});
        vm.runtime.emit('ANSWER', value);
    });

    // drag-drop addon: text file drop into ask-and-wait #answer input.
    answer.addEventListener('dragover', event => {
        if (!window.rustwarpHost?.addons?.isEnabled?.('drag-drop')) return;
        if (!event.dataTransfer?.types?.includes('Files')) return;
        event.preventDefault();
        event.stopPropagation();
        event.dataTransfer.dropEffect = 'copy';
        animateDrop([answer], true);
    });
    answer.addEventListener('dragleave', () => {
        animateDrop([answer], false);
    });
    answer.addEventListener('drop', async event => {
        if (!window.rustwarpHost?.addons?.isEnabled?.('drag-drop')) return;
        if (!event.dataTransfer?.files?.length) return;
        event.preventDefault();
        event.stopPropagation();
        animateDrop([answer], false);
        try {
            // drag-drop/userscript.js:139-154: join the files with no separator, strip only the
            // trailing CR/LF run, then replace every remaining line break with a space; insert at
            // the current selection and select the inserted range.
            const text = (await Promise.all(
                Array.from(event.dataTransfer.files, file => file.text())
            ))
                .join('')
                .replace(/[\r\n]+$/, '')
                .replace(/\r?\n|\r/g, ' ');
            const start = answer.selectionStart ?? answer.value.length;
            const end = answer.selectionEnd ?? answer.value.length;
            answer.value = answer.value.slice(0, start) + text + answer.value.slice(end);
            answer.setSelectionRange(start, start + text.length);
            answer.dispatchEvent(new Event('input', {bubbles: true}));
        } catch (error) {
            reportError(error, 'Drop answer text');
        }
    });

    let lastDpr = window.devicePixelRatio || 1;
    const syncDpr = () => {
        const dpr = window.devicePixelRatio || 1;
        if (dpr === lastDpr) return;
        lastDpr = dpr;
        renderedSize = null;
        if (rect) resizeStage();
    };
    const resizeStage = () => {
        const [, , width, height] = rect;
        if (renderedSize?.[0] === width && renderedSize[1] === height) return;
        renderer.resize(width, height);
        renderer.draw();
        renderedSize = [width, height];
    };
    let dprMedia = null;
    const onDprChange = () => {
        syncDpr();
        watchDpr();
    };
    const watchDpr = () => {
        dprMedia?.removeEventListener?.('change', onDprChange);
        const dpr = window.devicePixelRatio || 1;
        if (typeof window.matchMedia === 'function') {
            dprMedia = window.matchMedia(`(resolution: ${dpr}dppx)`);
            dprMedia.addEventListener?.('change', onDprChange, {once: true});
        }
    };
    window.addEventListener('resize', syncDpr);
    watchDpr();

    function updateMicScale() {
        if (!rect || !micIndicator) return;
        const activeRenderer = vm.renderer || renderer;
        const [nativeW, nativeH] = activeRenderer.getNativeSize();
        if (!nativeW || !nativeH) return;
        const sx = rect[2] / nativeW;
        const sy = rect[3] / nativeH;
        if (Math.abs(sx - 1) > 1e-4 || Math.abs(sy - 1) > 1e-4) {
            micIndicator.style.transform = `scale(${sx}, ${sy})`;
        } else {
            micIndicator.style.transform = '';
        }
    }

    function highlightTarget(targetId) {
        if (!rect || !targetId || !targetHighlight) return;
        const activeRenderer = vm.renderer || renderer;
        if (!activeRenderer) return;
        const target = vm.runtime.getTargetById(targetId);
        if (!target || target.isStage) return;
        const bounds = activeRenderer.getBounds(target.drawableID);
        if (!bounds) return;
        const [, , stageWidth, stageHeight] = rect;
        const [nativeW, nativeH] = activeRenderer.getNativeSize();
        if (!nativeW || !nativeH) return;
        const left = ((stageWidth / nativeW) * bounds.left) + (stageWidth / 2);
        const top = -((stageHeight / nativeH) * bounds.top) + (stageHeight / 2);
        const right = ((stageWidth / nativeW) * bounds.right) + (stageWidth / 2);
        const bottom = -((stageHeight / nativeH) * bounds.bottom) + (stageHeight / 2);
        const pad = 2;
        Object.assign(targetHighlight.style, {
            left: `${left - pad}px`,
            top: `${top - pad}px`,
            width: `${Math.max(0, (right - left) + 2 * pad)}px`,
            height: `${Math.max(0, (bottom - top) + 2 * pad)}px`,
            animation: 'none',
        });
        targetHighlight.hidden = false;
        void targetHighlight.offsetWidth;
        targetHighlight.style.animation = '';
        clearTimeout(highlightTimer);
        highlightTimer = setTimeout(() => {
            targetHighlight.hidden = true;
            highlightTimer = null;
        }, 760);
    }

    function resizeMonitors() {
        if (!rect) return;
        const [width, height] = renderer.getNativeSize();
        monitors.style.setProperty('--monitor-width', `${width}px`);
        monitors.style.setProperty('--monitor-height', `${height}px`);
        monitors.style.transform = `scale(${rect[2] / width}, ${rect[3] / height})`;
        updateMicScale();
    }

    return {
        resizeMonitors,
        // Compile the stage's WebGL programs and draw the first frame while the
        // editor UI is still loading, so the visible stage never pays that cost.
        // The canvas keeps its hidden 0x0 CSS layout until `setRect` runs.
        warmup(width, height) {
            try {
                renderer.resize(width, height);
                renderer.draw();
            } catch {
                // The project may not have produced any drawables yet.
            }
        },
        highlightTarget,
        setEyedropper,
        setPaintEyedropper,
        sampleColor,
        setInputBlocked,
        updateMonitors(records) {
            monitorRecords = records;
            if (rect) monitors.update(records);
        },
        finishPress: () => {
            finishPress(press?.point, true);
            releaseAllButtons(press?.point);
        },
        setEditorDragStyle: value => {
            editorDragStyle = value;
            monitors.setDraggable(value);
        },
        takeQuestionFocus() {
            const pending = revealQuestion;
            revealQuestion = false;
            return pending;
        },
        setRect(next) {
            if (next && (next[2] <= 0 || next[3] <= 0)) next = null;
            const dpr = window.devicePixelRatio || 1;
            const dprChanged = dpr !== lastDpr;
            lastDpr = dpr;
            if (dprChanged) renderedSize = null;
            if (!dprChanged && (next ? next.every((value, index) => value === rect?.[index]) : !rect)) return;
            if (!next) {
                finishPress(press?.point, true);
                releaseAllButtons(press?.point);
                closeStageMenu();
                hideTargetHighlight();
                if (eyedropper) setEyedropper(false);
            }
            const previous = rect;
            rect = next;
            stage.hidden = overlays.hidden = !rect;
            syncOverlayClasses();
            if (!rect) return;
            const [left, top, width, height] = rect;
            const style = {left: `${left}px`, top: `${top}px`, width: `${width}px`, height: `${height}px`};
            // scratch-gui components/stage-wrapper/stage-wrapper.css:5-7,13-20.
            // The stage and all overlays move together in viewport coordinates.
            // Scrolling either changes their origin or hides them until visible again.
            Object.assign(stage.style, style);
            Object.assign(overlays.style, style);
            resizeStage();
            if (!previous || width !== previous[2] || height !== previous[3]) resizeMonitors();
            if (!previous) monitors.update(monitorRecords);
            focusVisibleAnswer();
        },
    };
}
