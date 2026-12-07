// Monitor actions, opcode labels, virtualized list monitors, and geometry follow
// TurboWarp scratch-gui (Copyright Scratch Foundation and TurboWarp contributors, GPL-3.0).
import {exportList, importList, parseListText} from './monitor-list.js';
import {createMonitorLayout} from './monitor-layout.js';
import {animateDrop} from './dom-drop.js';
import {guiText, guiTextArgs} from './i18n.js';

const COLOR_VARS = {
    motion: 'var(--stage-block-motion, #4c97ff)',
    looks: 'var(--stage-block-looks, #9966ff)',
    sound: 'var(--stage-block-sounds, #cf63cf)',
    control: 'var(--stage-block-control, #ffab19)',
    event: 'var(--stage-block-event, #ffbf00)',
    sensing: 'var(--stage-block-sensing, #5cb1d6)',
    operators: 'var(--stage-block-operators, #59c059)',
    data: 'var(--stage-block-data, #ff8c1a)',
    list: 'var(--stage-block-data-lists, #ff661a)',
    pen: 'var(--stage-block-pen, #0fbd8c)',
    extension: 'var(--stage-block-pen, #0fbd8c)',
    procedures: 'var(--stage-block-more, #ff6680)',
};

const CURRENT_LABELS = {
    year: 'year',
    month: 'month',
    date: 'date',
    dayofweek: 'day of week',
    hour: 'hour',
    minute: 'minute',
    second: 'second',
};

const OPCODE_MAP = {
    motion_xposition: {category: 'motion', label: 'x position'},
    motion_yposition: {category: 'motion', label: 'y position'},
    motion_direction: {category: 'motion', label: 'direction'},
    looks_size: {category: 'looks', label: 'size'},
    looks_costumenumbername: {
        category: 'looks',
        label: params => params?.NUMBER_NAME === 'number' ? 'costume number' : 'costume name',
    },
    looks_backdropnumbername: {
        category: 'looks',
        label: params => params?.NUMBER_NAME === 'number' ? 'backdrop number' : 'backdrop name',
    },
    looks_backdropname: {category: 'looks', label: 'backdrop name'},
    data_variable: {category: 'data', label: params => params?.VARIABLE ?? ''},
    data_listcontents: {category: 'list', label: params => params?.LIST ?? ''},
    sound_volume: {category: 'sound', label: 'volume'},
    sound_tempo: {category: 'sound', label: 'tempo'},
    sensing_answer: {category: 'sensing', label: 'answer'},
    sensing_mousedown: {category: 'sensing', label: 'mouse down?'},
    sensing_mousex: {category: 'sensing', label: 'mouse x'},
    sensing_mousey: {category: 'sensing', label: 'mouse y'},
    sensing_loudness: {category: 'sensing', label: 'loudness'},
    sensing_username: {category: 'sensing', label: 'username'},
    sensing_current: {
        category: 'sensing',
        label: params => CURRENT_LABELS[String(params?.CURRENTMENU ?? '').toLowerCase()] ?? '',
    },
    sensing_timer: {category: 'sensing', label: 'timer'},
    sensing_dayssince2000: {category: 'sensing', label: 'days since 2000'},
    sensing_online: {category: 'sensing', label: 'online?'},
};

const ROW_HEIGHT = 24;
const ROW_OVERSCAN = 4;
// Keep the physical spacer within browser CSS layout limits, while mapping the
// scrollbar onto every logical row. Normal lists keep a 1:1 pixel mapping.
// react-virtualized 9.20.1, Grid/utils/maxElementSize.js (used by Scratch GUI's List).
const MAX_LIST_SCROLL_HEIGHT = globalThis.chrome?.webstore ? 16_777_100 : 1_500_000;

function listScrollMetrics(length, viewportHeight) {
    const height = length * ROW_HEIGHT;
    const spacerHeight = Math.min(height, MAX_LIST_SCROLL_HEIGHT);
    const physicalRange = Math.max(0, spacerHeight - viewportHeight);
    const logicalRange = Math.max(0, height - viewportHeight);
    return {spacerHeight, scale: physicalRange > 0 ? logicalRange / physicalRange : 1};
}

// `components/monitor/list-monitor.jsx:31-43` renders `gui.monitor.listMonitor.listLength`
// (`length {length}`); `(empty)` is `gui.monitor.listMonitor.empty`
// (`components/monitor/list-monitor-scroller.jsx:23-32`).
function listLengthLabel(length) {
    return guiTextArgs('gui.monitor.listMonitor.listLength', 'length {length}', {length});
}

function safeStringify(input) {
    if (typeof input === 'object' && input !== null) {
        const seen = new WeakSet();
        return JSON.stringify(input, (_, v) => {
            if (typeof v === 'object' && v !== null) {
                if (seen.has(v)) return Array.isArray(v) ? '[...]' : '{...}';
                seen.add(v);
            }
            return v;
        });
    }
    if (Object.is(input, -0)) return '-0';
    return `${input}`;
}

function formatMonitorValue(value) {
    if (typeof value === 'number' && !Object.is(value, -0)) {
        value = Number(value.toFixed(6));
    }
    return safeStringify(value);
}

function lookupExtensionColor(vm, opcode) {
    const blockInfo = vm?.runtime?._blockInfo;
    if (!Array.isArray(blockInfo) || typeof opcode !== 'string') return null;
    const extId = opcode.split('_')[0];
    const normalizeCustomColor = value => {
        if (typeof value !== 'string') return null;
        const trimmed = value.trim();
        if (!trimmed || trimmed.toLowerCase() === '#0fbd8c') return null;
        return trimmed;
    };
    for (let i = 0; i < blockInfo.length; i++) {
        const cat = blockInfo[i];
        if (!cat) continue;
        if (Array.isArray(cat.blocks)) {
            for (let j = 0; j < cat.blocks.length; j++) {
                const b = cat.blocks[j];
                const bOpcode = b?.info?.opcode || b?.json?.type;
                if (bOpcode === opcode) {
                    const blockColor = normalizeCustomColor(b?.info?.color1 || b?.json?.colour || cat.color1);
                    if (blockColor) return blockColor;
                }
            }
        }
        if (cat.id === extId) {
            const catColor = normalizeCustomColor(cat.color1);
            if (catColor) return catColor;
        }
    }
    return null;
}

function resolveOpcode(vm, monitor) {
    const opcode = monitor.opcode;
    const params = monitor.params || {};
    let category = 'extension';
    let label = opcode || '';
    let color = null;

    const extLabel = vm.runtime?.getLabelForOpcode?.(opcode);
    if (extLabel) {
        category = extLabel.category || 'extension';
        label = typeof extLabel.labelFn === 'function'
            ? extLabel.labelFn(params)
            : (extLabel.label ?? opcode);
        color = category === 'extension'
            ? (lookupExtensionColor(vm, opcode) ?? COLOR_VARS.pen)
            : (COLOR_VARS[category] ?? lookupExtensionColor(vm, opcode) ?? COLOR_VARS.pen);
    } else if (Object.hasOwn(OPCODE_MAP, opcode)) {
        const entry = OPCODE_MAP[opcode];
        category = entry.category;
        label = typeof entry.label === 'function' ? entry.label(params) : entry.label;
        color = COLOR_VARS[category] ?? COLOR_VARS.pen;
    } else {
        const prefix = typeof opcode === 'string' ? opcode.split('_')[0] : '';
        category = (prefix && prefix !== 'extension' && Object.hasOwn(COLOR_VARS, prefix))
            ? prefix
            : 'extension';
        label = params.VARIABLE ?? params.LIST ?? opcode ?? '';
        color = category === 'extension'
            ? (lookupExtensionColor(vm, opcode) ?? COLOR_VARS.pen)
            : COLOR_VARS[category];
    }

    const fullLabel = monitor.spriteName ? `${monitor.spriteName}: ${label}` : String(label);
    return {category, label: fullLabel, color};
}

export function connectMonitors(vm, container, reportError, dismissPopups = () => {}) {
    const elements = new Map();
    const layout = createMonitorLayout();
    vm.runtime.on('PROJECT_LOADED', () => layout.reset());

    let draggable = true;
    let drag;
    let resizeDrag;

    const menu = document.createElement('div');
    menu.className = 'monitor-menu';
    menu.hidden = true;
    menu.setAttribute('role', 'menu');
    document.body.append(menu);
    const closeMenu = () => { menu.hidden = true; };
    document.addEventListener('pointerdown', event => {
        if (!menu.contains(event.target)) closeMenu();
    }, true);
    document.addEventListener('keydown', event => {
        if (event.key === 'Escape') closeMenu();
    });
    window.addEventListener('resize', closeMenu);

    const modes = monitor => monitor.mode === 'list' ? ['list'] :
        monitor.opcode === 'data_variable' ? ['default', 'large', 'slider'] : ['default', 'large'];
    const target = monitor => monitor.targetId == null ? vm.runtime.getTargetForStage() :
        vm.runtime.getTargetById(monitor.targetId);

    function change(monitor, properties) {
        vm.runtime.requestUpdateMonitor({id: monitor.id, ...properties});
        vm.runtime.emitProjectChanged();
    }

    function commitListValues(monitor, values) {
        const owner = target(monitor);
        if (owner && vm.setVariableValue(owner.id, monitor.id, values)) {
            vm.runtime.emitProjectChanged();
            return true;
        }
        return false;
    }

    function getListValues(view) {
        return Array.isArray(view.listValues) ? view.listValues : [];
    }

    function sliderRange(monitor) {
        dismissPopups();
        const dialog = document.createElement('dialog');
        dialog.className = 'monitor-range';
        const title = guiText('gui.sliderModal.title', 'Change slider range');
        const minLabel = guiText('gui.sliderModal.min', 'Minimum value');
        const maxLabel = guiText('gui.sliderModal.max', 'Maximum value');
        const cancel = guiText('gui.sliderPrompt.cancel', 'Cancel');
        // `components/slider-prompt/slider-prompt.jsx:72-85`: the OK button is untranslated.
        dialog.innerHTML = `<form method="dialog">
            <header>
                <span class="monitor-range-title"></span>
                <button type="button" class="monitor-range-close" aria-label="Close">×</button>
            </header>
            <div class="monitor-range-body">
                <label><span class="monitor-range-min-label"></span> <input name="min" inputmode="decimal" required></label>
                <label><span class="monitor-range-max-label"></span> <input name="max" inputmode="decimal" required></label>
                <footer>
                    <button type="button" class="monitor-range-cancel"></button>
                    <button type="submit" value="ok">OK</button>
                </footer>
            </div>
        </form>`;
        dialog.querySelector('.monitor-range-title').textContent = title;
        dialog.querySelector('.monitor-range-min-label').textContent = minLabel;
        dialog.querySelector('.monitor-range-max-label').textContent = maxLabel;
        dialog.querySelector('.monitor-range-cancel').textContent = cancel;
        const form = dialog.querySelector('form');
        const {min, max} = form.elements;
        const digits = monitor.isDiscrete ? 0 : 2;
        min.value = monitor.sliderMin.toFixed(digits);
        max.value = monitor.sliderMax.toFixed(digits);

        dialog.querySelector('.monitor-range-close').addEventListener('click', () => dialog.close('cancel'));
        dialog.querySelector('.monitor-range-cancel').addEventListener('click', () => dialog.close('cancel'));
        dialog.addEventListener('click', event => {
            if (event.target !== dialog) return;
            const r = dialog.getBoundingClientRect();
            const outside = event.clientX < r.left || event.clientX > r.right ||
                event.clientY < r.top || event.clientY > r.bottom;
            if (outside) dialog.close('cancel');
        });
        dialog.addEventListener('keydown', event => {
            if (event.key !== 'Tab') return;
            const focusables = [...dialog.querySelectorAll(
                'button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])'
            )];
            if (focusables.length === 0) return;
            const first = focusables[0];
            const last = focusables[focusables.length - 1];
            if (event.shiftKey && (document.activeElement === first || !dialog.contains(document.activeElement))) {
                event.preventDefault();
                last.focus();
            } else if (!event.shiftKey && document.activeElement === last) {
                event.preventDefault();
                first.focus();
            }
        });
        dialog.addEventListener('close', () => {
            const limits = [parseFloat(min.value), parseFloat(max.value)];
            if (dialog.returnValue === 'ok' && limits.every(Number.isFinite)) {
                change(monitor, {
                    sliderMin: Math.min(...limits),
                    sliderMax: Math.max(...limits),
                    isDiscrete: !min.value.includes('.') && !max.value.includes('.'),
                });
            }
            dialog.remove();
        });
        document.body.append(dialog);
        dialog.showModal();
        min.focus();
        min.select();
    }

    function contextMenu(event, monitor) {
        if (!draggable && monitor.mode !== 'list') return;
        event.preventDefault();
        dismissPopups();
        menu.replaceChildren();
        const add = (label, action, bordered = false) => {
            const button = document.createElement('button');
            button.type = 'button';
            button.textContent = label;
            button.setAttribute('role', 'menuitem');
            if (bordered) button.classList.add('bordered');
            button.onclick = () => {
                closeMenu();
                action();
            };
            menu.append(button);
        };
        // `components/monitor/monitor.jsx:83-135`: mode items, then (slider only, bordered)
        // the range item, then import/export for lists, then the bordered hide item.
        if (monitor.mode === 'list') {
            add(guiText('gui.monitor.contextMenu.import', 'import'), () => importList(values => {
                commitListValues(monitor, values);
            }, reportError));
            add(guiText('gui.monitor.contextMenu.export', 'export'), () => {
                const variable = target(monitor)?.lookupVariableById(monitor.id);
                if (variable) exportList(variable);
            });
        } else {
            const labels = {
                default: guiText('gui.monitor.contextMenu.default', 'normal readout'),
                large: guiText('gui.monitor.contextMenu.large', 'large readout'),
                slider: guiText('gui.monitor.contextMenu.slider', 'slider'),
            };
            for (const mode of modes(monitor)) add(labels[mode], () => change(monitor, {mode}));
            if (monitor.mode === 'slider') {
                add(guiText('gui.monitor.contextMenu.sliderRange', 'change slider range'),
                    () => sliderRange(monitor), true);
            }
        }
        if (draggable) {
            add(guiText('gui.monitor.contextMenu.hide', 'hide'),
                () => change(monitor, {visible: false}), true);
        }
        menu.hidden = false;
        menu.style.left = `${Math.max(0, Math.min(event.clientX, innerWidth - menu.offsetWidth))}px`;
        menu.style.top = `${Math.max(0, Math.min(event.clientY, innerHeight - menu.offsetHeight - 2))}px`;
    }

    function scrollRowIntoView(view, index) {
        if (!view.listBody) return;
        const top = index * ROW_HEIGHT;
        const bottom = top + ROW_HEIGHT;
        const height = view.listBody.clientHeight;
        const {scale} = listScrollMetrics(getListValues(view).length, height);
        const viewTop = view.listBody.scrollTop * scale;
        const viewBottom = viewTop + height;
        if (top < viewTop) view.listBody.scrollTop = Math.floor(top / scale);
        else if (bottom > viewBottom) view.listBody.scrollTop = Math.ceil((bottom - height) / scale);
    }

    function activateListRow(view, index, {focus = true, scroll = true} = {}) {
        const values = getListValues(view);
        if (!draggable || index == null || index < 0 || index >= values.length) {
            view.activeIndex = null;
            renderVisibleRows(view, true);
            return;
        }
        view.activeIndex = index;
        if (scroll) scrollRowIntoView(view, index);
        renderVisibleRows(view, true);
        if (focus) {
            const input = view.listSpacer?.querySelector(`.monitor-list-row[data-index="${index}"] input.monitor-list-input`);
            if (input) {
                input.focus();
                input.select();
            }
        }
    }

    function commitActiveInput(view, index, rawValue) {
        const values = getListValues(view);
        if (index < 0 || index >= values.length) return;
        if (safeStringify(values[index]) !== rawValue) {
            const copy = values.slice();
            copy[index] = rawValue;
            view.listValues = copy;
            commitListValues(view.monitor, copy);
        }
    }

    function renderVisibleRows(view, force = false) {
        if (!view.listBody || !view.listSpacer || !view.listEmpty) return;
        const values = getListValues(view);
        const len = values.length;
        view.listEmpty.hidden = len > 0;
        view.listSpacer.hidden = len === 0;
        const bodyH = view.listBody.clientHeight || (parseFloat(view.element.style.height) || 200);
        const {spacerHeight, scale} = listScrollMetrics(len, bodyH);
        view.listSpacer.style.height = `${spacerHeight}px`;

        if (len === 0) {
            if (view.listSpacer.childElementCount > 0) view.listSpacer.replaceChildren();
            view.renderedRange = null;
            return;
        }

        const physicalTop = view.listBody.scrollTop;
        const scrollTop = physicalTop * scale;
        const offset = physicalTop - scrollTop;
        if (view.renderedRange?.offset !== offset) {
            for (const row of view.listSpacer.children) {
                row.style.top = `${Number(row.dataset.index) * ROW_HEIGHT + offset}px`;
            }
            if (view.renderedRange) view.renderedRange.offset = offset;
        }
        const startIdx = Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - ROW_OVERSCAN);
        const endIdx = Math.min(len, Math.ceil((scrollTop + bodyH) / ROW_HEIGHT) + ROW_OVERSCAN);

        // If user is actively typing in an input inside this window and neither range nor list reference changed, skip rebuild.
        if (!force &&
            view.renderedRange &&
            view.renderedRange.start === startIdx &&
            view.renderedRange.end === endIdx &&
            view.renderedRange.values === values &&
            view.renderedRange.activeIndex === view.activeIndex &&
            view.renderedRange.draggable === draggable) {
            return;
        }

        const activeInput = view.activeIndex !== null
            ? view.listSpacer.querySelector(`.monitor-list-row[data-index="${view.activeIndex}"] input.monitor-list-input`)
            : null;
        if (!force && activeInput && document.activeElement === activeInput &&
            view.renderedRange?.start === startIdx &&
            view.renderedRange?.end === endIdx &&
            view.renderedRange?.activeIndex === view.activeIndex &&
            view.renderedRange?.draggable === draggable &&
            view.renderedRange?.len === len) {
            return;
        }

        view.renderedRange = {start: startIdx, end: endIdx, values, len, offset, activeIndex: view.activeIndex, draggable};
        const frag = document.createDocumentFragment();
        for (let i = startIdx; i < endIdx; i++) {
            const row = document.createElement('div');
            row.className = 'monitor-list-row';
            row.dataset.index = String(i);
            row.style.top = `${i * ROW_HEIGHT + offset}px`;

            const idx = document.createElement('span');
            idx.className = 'monitor-list-index';
            idx.textContent = String(i + 1);
            row.append(idx);

            const valBox = document.createElement('div');
            valBox.className = 'monitor-list-value';

            if (draggable && view.activeIndex === i) {
                const wrap = document.createElement('div');
                wrap.className = 'monitor-list-input-wrap';

                const input = document.createElement('input');
                input.type = 'text';
                input.className = 'monitor-list-input no-drag';
                input.value = safeStringify(values[i]);
                let handled = false;
                input.addEventListener('blur', () => {
                    if (handled) return;
                    handled = true;
                    commitActiveInput(view, i, input.value);
                    if (view.activeIndex === i) {
                        view.activeIndex = null;
                        renderVisibleRows(view, true);
                    }
                });
                input.addEventListener('keydown', event => {
                    if (event.key === 'Tab' || event.key === 'ArrowUp' || event.key === 'ArrowDown') {
                        event.preventDefault();
                        handled = true;
                        commitActiveInput(view, i, input.value);
                        const curLen = getListValues(view).length;
                        if (curLen > 0) {
                            const delta = (event.key === 'ArrowUp' || (event.key === 'Tab' && event.shiftKey)) ? -1 : 1;
                            const nextIdx = (i + delta + curLen) % curLen;
                            activateListRow(view, nextIdx);
                        }
                    } else if (event.key === 'Enter') {
                        event.preventDefault();
                        handled = true;
                        commitActiveInput(view, i, input.value);
                        const copy = getListValues(view).slice();
                        const insertAt = event.shiftKey ? i : i + 1;
                        copy.splice(insertAt, 0, '');
                        view.listValues = copy;
                        commitListValues(view.monitor, copy);
                        view.listLength.textContent = listLengthLabel(copy.length);
                        activateListRow(view, insertAt);
                    } else if (event.key === 'Escape') {
                        event.preventDefault();
                        handled = true;
                        commitActiveInput(view, i, input.value);
                        view.activeIndex = null;
                        renderVisibleRows(view, true);
                    }
                });

                const removeBtn = document.createElement('button');
                removeBtn.type = 'button';
                removeBtn.className = 'monitor-list-remove no-drag';
                removeBtn.setAttribute('aria-label', 'Remove item');
                removeBtn.textContent = '✖︎';
                const onRemove = event => {
                    event.preventDefault();
                    event.stopPropagation();
                    handled = true;
                    const copy = getListValues(view).slice();
                    copy.splice(i, 1);
                    view.listValues = copy;
                    commitListValues(view.monitor, copy);
                    view.listLength.textContent = listLengthLabel(copy.length);
                    const nextIdx = copy.length > 0 ? Math.min(copy.length - 1, i) : null;
                    activateListRow(view, nextIdx);
                };
                removeBtn.addEventListener('pointerdown', onRemove);
                removeBtn.addEventListener('mousedown', event => {
                    event.preventDefault();
                    event.stopPropagation();
                });

                wrap.append(input, removeBtn);
                valBox.append(wrap);
            } else {
                const inner = document.createElement('div');
                inner.className = 'monitor-list-value-inner';
                inner.textContent = safeStringify(values[i]);
                valBox.append(inner);
                valBox.addEventListener('click', event => {
                    if (!draggable) return;
                    event.stopPropagation();
                    activateListRow(view, i);
                });
            }

            row.append(valBox);
            frag.append(row);
        }
        view.listSpacer.replaceChildren(frag);
    }

    function connectPointer(view) {
        const {element} = view;
        element.addEventListener('contextmenu', event => contextMenu(event, view.monitor));
        element.addEventListener('dblclick', event => {
            const {monitor} = view;
            if (!draggable || monitor.mode === 'list' || event.target.closest('input,button')) return;
            const available = modes(monitor);
            change(monitor, {mode: available[(available.indexOf(monitor.mode) + 1) % available.length]});
        });
        element.addEventListener('pointerdown', event => {
            dismissPopups();
            if (!draggable || drag || resizeDrag || event.button !== 0 ||
                event.target.closest('.no-drag, input, button, .monitor-list-body')) return;
            element.setPointerCapture(event.pointerId);
            closeMenu();
            drag = {view, pointer: event.pointerId, clientX: event.clientX, clientY: event.clientY,
                x: element.offsetLeft, y: element.offsetTop, moved: false};
        });
        element.addEventListener('pointermove', event => {
            if (drag?.view !== view || drag.pointer !== event.pointerId) return;
            const {width, height} = container.getBoundingClientRect();
            const [nativeWidth, nativeHeight] = vm.renderer.getNativeSize();
            if (!width || !height) return;
            const x = drag.x + (event.clientX - drag.clientX) * nativeWidth / width;
            const y = drag.y + (event.clientY - drag.clientY) * nativeHeight / height;
            drag.moved ||= event.clientX !== drag.clientX || event.clientY !== drag.clientY;
            if (!drag.moved) return;
            element.classList.add('dragging');
            element.style.left = `${Math.max(0, Math.min(x, nativeWidth - element.offsetWidth))}px`;
            element.style.top = `${Math.max(0, Math.min(y, nativeHeight - element.offsetHeight))}px`;
        });
        const finish = event => {
            if (drag?.view !== view || drag.pointer !== event.pointerId) return;
            if (drag.moved) {
                const nextX = element.offsetLeft;
                const nextY = element.offsetTop;
                layout.move(view.monitor.id, nextX, nextY);
                change(view.monitor, {x: nextX, y: nextY});
            }
            element.classList.remove('dragging');
            drag = null;
        };
        element.addEventListener('pointerup', finish);
        element.addEventListener('lostpointercapture', finish);
    }

    function connectListResize(view) {
        const handle = view.listResize;
        if (!handle) return;
        handle.addEventListener('pointerdown', event => {
            if (!draggable || event.button !== 0) return;
            event.preventDefault();
            event.stopPropagation();
            dismissPopups();
            closeMenu();
            handle.setPointerCapture(event.pointerId);
            // `containers/list-monitor.jsx:31-32,153-160`: TurboWarp stores the *inner*
            // `.list-monitor` size in the monitor record, so the list box is 2px larger
            // than `width`/`height`. `clientWidth` is that inner size (the list element
            // is content-box and has no padding); `offsetWidth` is the bordered box.
            resizeDrag = {
                view,
                pointer: event.pointerId,
                clientX: event.clientX,
                clientY: event.clientY,
                startW: view.element.clientWidth || view.monitor.width || 100,
                startH: view.element.clientHeight || view.monitor.height || 200,
            };
        });
        handle.addEventListener('pointermove', event => {
            if (resizeDrag?.view !== view || resizeDrag.pointer !== event.pointerId) return;
            const {width, height} = container.getBoundingClientRect();
            const [nativeWidth, nativeHeight] = vm.renderer.getNativeSize();
            if (!width || !height) return;
            const dx = (event.clientX - resizeDrag.clientX) * nativeWidth / width;
            const dy = (event.clientY - resizeDrag.clientY) * nativeHeight / height;
            const nextW = Math.round(Math.max(100, Math.min(nativeWidth, resizeDrag.startW + dx)));
            const nextH = Math.round(Math.max(60, Math.min(nativeHeight, resizeDrag.startH + dy)));
            view.element.style.width = `${nextW}px`;
            view.element.style.height = `${nextH}px`;
            renderVisibleRows(view);
        });
        const finishResize = event => {
            if (resizeDrag?.view !== view || resizeDrag.pointer !== event.pointerId) return;
            const {width, height} = resizeDrag;
            resizeDrag = null;
            // `containers/monitor.jsx:110-114` resizes the collision rect with the
            // rendered (bordered) box, while the record keeps the inner size.
            layout.resize(view.monitor.id, view.element.offsetWidth, view.element.offsetHeight);
            change(view.monitor, {width, height});
        };
        handle.addEventListener('pointerup', finishResize);
        handle.addEventListener('lostpointercapture', finishResize);
    }

    function create(monitor) {
        const element = document.createElement('div');
        element.className = 'monitor';
        element.dataset.mode = monitor.mode;
        element.dataset.id = monitor.id;
        element.dataset.opcode = monitor.opcode;

        const {color} = resolveOpcode(vm, monitor);
        if (color) element.style.setProperty('--monitor-color', color);

        const view = {element, monitor, activeIndex: null, listValues: [], renderedRange: null};

        if (monitor.mode === 'list') {
            const label = document.createElement('div');
            label.className = 'monitor-label monitor-list-header';

            const body = document.createElement('div');
            body.className = 'monitor-list-body';

            const empty = document.createElement('div');
            empty.className = 'monitor-list-empty';
            empty.textContent = guiText('gui.monitor.listMonitor.empty', '(empty)');

            const spacer = document.createElement('div');
            spacer.className = 'monitor-list-spacer';
            body.append(empty, spacer);
            body.addEventListener('scroll', () => renderVisibleRows(view));

            const footer = document.createElement('div');
            footer.className = 'monitor-footer';

            const addBtn = document.createElement('button');
            addBtn.type = 'button';
            addBtn.className = 'monitor-list-add no-drag';
            addBtn.setAttribute('aria-label', 'Add item');
            addBtn.textContent = '+';
            addBtn.addEventListener('click', event => {
                if (!draggable) return;
                event.stopPropagation();
                const copy = getListValues(view).slice();
                copy.push('');
                view.listValues = copy;
                commitListValues(view.monitor, copy);
                view.listLength.textContent = listLengthLabel(copy.length);
                activateListRow(view, copy.length - 1);
            });

            const lengthSpan = document.createElement('span');
            lengthSpan.className = 'monitor-list-length';
            lengthSpan.textContent = listLengthLabel(0);

            const resizeHandle = document.createElement('div');
            resizeHandle.className = 'monitor-list-resize no-drag';
            resizeHandle.setAttribute('aria-label', 'Resize list');
            resizeHandle.textContent = '=';

            footer.append(addBtn, lengthSpan, resizeHandle);
            element.append(label, body, footer);

            view.label = label;
            view.listBody = body;
            view.listEmpty = empty;
            view.listSpacer = spacer;
            view.footer = footer;
            view.listAdd = addBtn;
            view.listLength = lengthSpan;
            view.listResize = resizeHandle;
            addBtn.classList.toggle('is-draggable', draggable);
            resizeHandle.classList.toggle('is-draggable', draggable);

            container.append(element);
            connectPointer(view);
            connectListResize(view);

            element.addEventListener('dragover', event => {
                if (!window.rustwarpHost?.addons?.isEnabled?.('drag-drop')) return;
                if (!event.dataTransfer?.types?.includes('Files')) return;
                event.preventDefault();
                event.stopPropagation();
                event.dataTransfer.dropEffect = 'copy';
                animateDrop([element, body], true);
            });
            element.addEventListener('dragleave', event => {
                if (event.relatedTarget && element.contains(event.relatedTarget)) return;
                animateDrop([element, body], false);
            });
            element.addEventListener('drop', async event => {
                if (!window.rustwarpHost?.addons?.isEnabled?.('drag-drop')) return;
                const file = event.dataTransfer?.files?.[0];
                if (!file) return;
                event.preventDefault();
                event.stopPropagation();
                animateDrop([element, body], false);
                try {
                    const text = await file.text();
                    parseListText(text, values => {
                        commitListValues(view.monitor, values);
                    }, reportError);
                } catch (error) {
                    reportError(error, 'Import list');
                }
            });
            return view;
        }

        const label = document.createElement('span');
        label.className = 'monitor-label';
        const value = document.createElement('span');
        value.className = 'monitor-value';
        const row = document.createElement('div');
        row.className = 'monitor-row';
        if (monitor.mode !== 'large') row.append(label);
        row.append(value);
        element.append(row);

        let slider;
        if (monitor.mode === 'slider') {
            slider = document.createElement('input');
            slider.type = 'range';
            slider.className = 'no-drag';
            slider.addEventListener('input', () => {
                const id = target(elements.get(monitor.id).monitor)?.id;
                vm.setVariableValue(id, monitor.id, slider.valueAsNumber);
            });
            element.append(slider);
        }

        container.append(element);
        view.label = label;
        view.value = value;
        view.slider = slider;
        connectPointer(view);
        return view;
    }

    return {
        style: container.style,
        closeMenu,
        setDraggable(value) {
            draggable = Boolean(value);
            closeMenu();
            for (const view of elements.values()) {
                if (view.listAdd) view.listAdd.classList.toggle('is-draggable', draggable);
                if (view.listResize) view.listResize.classList.toggle('is-draggable', draggable);
                if (!draggable && view.activeIndex !== null) {
                    view.activeIndex = null;
                }
                if (view.monitor.mode === 'list') renderVisibleRows(view, true);
            }
        },
        update(monitors) {
            const hidden = new Set(elements.keys());
            for (const monitor of monitors) {
                if (!monitor.visible) continue;
                hidden.delete(monitor.id);
                let view = elements.get(monitor.id);
                if (view?.element.dataset.mode !== monitor.mode) {
                    view?.element.remove();
                    view = create(monitor);
                    elements.set(monitor.id, view);
                }
                view.monitor = monitor;

                const resolved = resolveOpcode(vm, monitor);
                if (resolved.color) {
                    view.element.style.setProperty('--monitor-color', resolved.color);
                }
                view.label.textContent = resolved.label;

                if (monitor.mode === 'list') {
                    const values = Array.isArray(monitor.value) ? monitor.value : [];
                    view.listValues = values;
                    if (view.activeIndex !== null && view.activeIndex >= values.length) {
                        view.activeIndex = null;
                    }
                    if (resizeDrag?.view !== view) {
                        view.element.style.width = `${monitor.width || 100}px`;
                        view.element.style.height = `${monitor.height || 200}px`;
                    }
                    if (view.listAdd) view.listAdd.classList.toggle('is-draggable', draggable);
                    if (view.listResize) view.listResize.classList.toggle('is-draggable', draggable);
                    view.listLength.textContent = listLengthLabel(values.length);
                    renderVisibleRows(view);
                } else {
                    view.value.textContent = formatMonitorValue(monitor.value ?? '');
                }

                if (view.slider) {
                    view.slider.min = monitor.sliderMin;
                    view.slider.max = monitor.sliderMax;
                    view.slider.step = monitor.isDiscrete ? '1' : '0.01';
                    view.slider.value = Number(monitor.value) || 0;
                }

                let x = monitor.x;
                let y = monitor.y;
                if (x === null || y === null) {
                    const w = view.element.offsetWidth || (monitor.mode === 'list' ? (monitor.width || 100) : 100);
                    const h = view.element.offsetHeight || (monitor.mode === 'list' ? (monitor.height || 200) : 24);
                    const pos = layout.getInitialPosition(monitor.id, w, h);
                    x = pos.upperStart.x;
                    y = pos.upperStart.y;
                    layout.add(monitor.id, x, y, w, h, false);
                    vm.runtime.requestUpdateMonitor({id: monitor.id, x, y});
                } else if (!layout.has(monitor.id)) {
                    const w = view.element.offsetWidth || (monitor.mode === 'list' ? (monitor.width || 100) : 100);
                    const h = view.element.offsetHeight || (monitor.mode === 'list' ? (monitor.height || 200) : 24);
                    layout.add(monitor.id, x, y, w, h, true);
                }
                if (drag?.view !== view) {
                    view.element.style.left = `${x}px`;
                    view.element.style.top = `${y}px`;
                }
            }
            for (const id of hidden) {
                layout.remove(id);
                elements.get(id).element.remove();
                elements.delete(id);
            }
        },
    };
}
