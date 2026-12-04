// SPDX-License-Identifier: GPL-3.0-only
import catalog from "./manifests.json" with { type: "json" };
import initialiseSprite from "./upstream/addons/initialise-sprite-position/userscript.js";
import loadExtensions from "./upstream/addons/load-extensions/userscript.js";
import disableVibration from "./upstream/addons/tw-disable-vibration/userscript.js";
import disableCompiler from "./upstream/addons/tw-disable-compiler/userscript.js";
import { installEditorRuntime } from "./runtime.js";
import { startGamepad } from "./gamepad.js";
import { installBackpack } from "./backpack.js";
import { addonText } from "../i18n.js";

const storageKey = "tw:addons";
const upstreamScripts = new Map([
    ["load-extensions", loadExtensions],
    ["initialise-sprite-position", initialiseSprite],
    ["tw-disable-vibration", disableVibration],
    ["tw-disable-compiler", disableCompiler],
]);

const forcedQuery = () => new URLSearchParams(globalThis.location?.search || "").get("addons");

const readStore = () => {
    try {
        return JSON.parse(globalThis.localStorage.getItem(storageKey)) || {};
    } catch {
        return {};
    }
};

function isSupported(id) {
    if (id === "bitmap-copy") return typeof globalThis.navigator?.clipboard?.write === "function";
    if (id === "mediarecorder") return typeof globalThis.MediaRecorder === "function";
    return true;
}

function enabled(manifest, store) {
    if (!isSupported(manifest.id)) return false;
    const settings = Object.hasOwn(store, manifest.id) && store[manifest.id];
    if (settings && Object.hasOwn(settings, "enabled")) return Boolean(settings.enabled);
    if (manifest.id === "editor-searchable-dropdowns" && "ontouchstart" in globalThis) return false;
    return Boolean(manifest.enabledByDefault);
}

function sameSettings(before, after) {
    return Object.keys(before).length === Object.keys(after).length &&
        Object.keys(before).every(key => before[key] === after[key]);
}

function conditionMatches(id, condition, records) {
    if (!condition) return true;
    if (condition.addonEnabled && ![].concat(condition.addonEnabled).some(
        other => records.get(other)?.enabled
    )) return false;
    return Object.entries(condition.settings || {}).every(
        ([setting, expected]) => [].concat(expected).includes(records.get(id).addon.settings.get(setting))
    );
}

const installed = new WeakMap();

/**
 * Install once after the host creates the VM and before it loads a project.
 * The returned controller is also exposed as host.addons for the egui UI.
 */
export function installAddons(vm, host) {
    if (installed.has(vm)) return installed.get(vm);
    const page = globalThis.window || globalThis;
    const query = forcedQuery();
    let editor = !host.playerOnly;
    const records = new Map();
    const runtime = installEditorRuntime(vm, host);
    const scripts = new Map(upstreamScripts);
    scripts.set("gamepad", ({ addon }) => startGamepad(addon, runtime));
    scripts.set("block-count", ({ addon }) => runtime.enableBlockCount(addon));
    scripts.set("pause", ({ addon }) => runtime.enablePause(addon));
    scripts.set("mute-project", ({ addon }) => runtime.enableMute(addon));
    scripts.set("vol-slider", ({ addon }) => runtime.enableVolume(addon));
    scripts.set("debugger", ({ addon }) => runtime.enableDebugger(addon));
    scripts.set("editor-stepping", ({ addon }) => runtime.enableStepping(addon));
    scripts.set("folders", ({ addon }) => runtime.enableFolders(addon));
    scripts.set("remove-sprite-confirm", ({ addon }) => {
        // remove-sprite-confirm/userscript.js:3-21 wraps the VM's delete entry point so both the
        // delete badge and the context menu go through one confirmation. On cancel the
        // restore-deletion state is kept exactly as it was (the source re-dispatches the saved
        // state after 100ms; nothing changes it in between here, so leaving it alone matches).
        const remove = vm.deleteSprite;
        vm.deleteSprite = function (...args) {
            if (!addon.self.disabled && addon.tab.editorMode === "editor"
                && !globalThis.confirm(addonText(
                    "remove-sprite-confirm/confirm", "Do you want to delete the sprite?"))) {
                return Promise.resolve();
            }
            return remove.apply(this, args);
        };
    });
    scripts.set("tw-disable-cloud-variables", () => {
        // `tw-disable-cloud-variables/userscript.js:1-6` dispatches `tw/SET_CLOUD {cloud: false}`
        // a single time. `forceDisable` disables the *capability* too
        // (`containers/tw-cloud-toggler.jsx:57`), which would hide the Edit > Enable entry;
        // the manifest promises it stays available. Only turn the cloud state off.
        if (host.setCloudEnabled) host.setCloudEnabled(false);
        else vm.setCloudProvider(null);
    });
    scripts.set("disable-stage-drag-select", ({ addon }) => {
        // disable-stage-drag-select/userscript.js:4-13 samples Shift on captured `mousedown`
        // and keeps it until the next mousedown. The value is never reset by a project load.
        let shiftPressed = false;
        globalThis.document?.addEventListener("mousedown", event => {
            shiftPressed = event.shiftKey;
        }, true);
        // userscript.js:20,33 reads `scratchGui.vmStatus.running`, which follows
        // `PROJECT_RUN_START` / `PROJECT_RUN_STOP` (lib/vm-listener-hoc.jsx:330-331), not a
        // private flag that `PROJECT_LOADED` clears.
        let vmRunning = false;
        vm.on("PROJECT_RUN_START", () => { vmRunning = true; });
        vm.on("PROJECT_RUN_STOP", () => { vmRunning = false; });
        const allowDrag = () => addon.self.disabled
            || shiftPressed
            || (addon.settings.get("drag_while_stopped") && !vmRunning);

        // userscript.js:15-26: stopDrag must not focus the sprite.
        const oldStopDrag = vm.stopDrag;
        vm.stopDrag = function (...args) {
            if (allowDrag()) return oldStopDrag.call(this, ...args);
            const setEditingTarget = this.setEditingTarget;
            this.setEditingTarget = () => {};
            try {
                return oldStopDrag.call(this, ...args);
            } finally {
                this.setEditingTarget = setEditingTarget;
            }
        };

        // userscript.js:28-43: only sprites marked draggable can be dragged.
        const oldGetTargetId = vm.getTargetIdForDrawableId;
        vm.getTargetIdForDrawableId = function (...args) {
            const targetId = oldGetTargetId.call(this, ...args);
            if (allowDrag() || !targetId) return targetId;
            const target = this.runtime.getTargetById(targetId);
            if (target && !target.draggable) return null;
            return targetId;
        };
    });

    for (const manifest of catalog.addons) {
        const id = manifest.id;
        const tab = Object.assign(new EventTarget(), { traps: { vm } });
        Object.defineProperty(tab, "editorMode", { get: () => editor ? "editor" : "player" });
        const self = Object.assign(new EventTarget(), {
            id,
            disabled: false,
            enabledLate: false,
            getResource(path) {
                throw new Error(`Unknown asset: ${path}`);
            },
        });
        const record = { manifest, values: {}, enabled: false, started: false };
        const settings = Object.assign(new EventTarget(), {
            get(key) {
                if (Object.hasOwn(record.values, key)) return record.values[key];
                const setting = manifest.settings?.find(item => item.id === key);
                if (setting) return setting.default;
                throw new Error(`Unknown setting ${id}/${key}`);
            },
        });
        record.addon = { tab, settings, self };
        records.set(id, record);
    }

    function run(record, late) {
        const { manifest, addon } = record;
        if (record.started || !record.enabled || (manifest.editorOnly && !editor)) return;
        const script = scripts.get(manifest.id);
        if (!script || !manifest.userscripts.some(entry => conditionMatches(manifest.id, entry.if, records))) return;
        record.started = true;
        addon.self.enabledLate = late;
        const report = error => console.error(`Addon ${manifest.id}:`, error);
        try {
            const result = script({ addon, console, global: globalThis, msg: key => key, safeMsg: key => key });
            Promise.resolve(result).catch(report);
        } catch (error) {
            report(error);
        }
    }

    function update(snapshot, late = true) {
        if (!snapshot || typeof snapshot !== "object") return;
        const notifications = [];
        for (const [id, record] of records) {
            const previous = record.values;
            if (!Object.hasOwn(snapshot, id) && late) continue;
            record.values = { ...snapshot[id] };
            const requested = enabled(record.manifest, snapshot);
            if (record.started && record.enabled) {
                for (const setting of record.manifest.settings || []) {
                    if (setting.dynamic) continue;
                    if (Object.hasOwn(previous, setting.id)) record.values[setting.id] = previous[setting.id];
                    else delete record.values[setting.id];
                }
            }
            record.enabled = requested || (record.started && record.enabled && !record.manifest.dynamicDisable);
            const disabled = !record.enabled;
            if (record.started && !sameSettings(previous, record.values)) {
                notifications.push(() => record.addon.settings.dispatchEvent(new Event("change")));
            }
            if (record.started && record.addon.self.disabled !== disabled) {
                record.addon.self.disabled = disabled;
                notifications.push(() => record.addon.self.dispatchEvent(new Event(disabled ? "disabled" : "reenabled")));
            }
        }
        for (const notify of notifications) notify();
        for (const record of records.values()) run(record, late);
        const radius = records.get("remove-curved-stage-border").enabled ? "0" : "";
        const stage = page.document?.getElementById("stage");
        if (stage) stage.style.borderRadius = radius;
        const overlays = page.document?.getElementById("stage-overlays");
        if (overlays) overlays.style.borderRadius = radius;
    }

    function listen(name, handle) {
        if (typeof BroadcastChannel === "undefined") return;
        try {
            const channel = new BroadcastChannel(name);
            channel.addEventListener("message", handle);
            page.addEventListener?.("pagehide", event => {
                if (!event.persisted) channel.close();
            });
        } catch {
            // Same-tab changes still use the window event.
        }
    }

    page.addEventListener?.("rustwarp:addon-settings", event => {
        try {
            update(JSON.parse(event.detail));
        } catch (error) {
            console.error("Invalid addon settings snapshot", error);
        }
    });
    if (query === null) {
        listen("addons-change", event => {
            const { version, store } = event.data || {};
            if (version === catalog.revision) update(store);
        });
        page.addEventListener?.("storage", event => {
            if (event.key === storageKey) {
                update(readStore());
            }
        });
    }
    page.addEventListener?.("keydown", event => {
        // scratch-gui addons/pause/userscript.js:21-33 toggles on every matching keydown,
        // including auto-repeat, in the capture phase.
        if (event.altKey && (event.key.toLowerCase() === "x" || event.keyCode === 88)
            && records.get("pause").enabled) {
            event.preventDefault();
            event.stopImmediatePropagation();
            runtime.invoke("togglePause", "{}");
            return;
        }
        // scratch-gui addons/editor-devtools/DevTools.js:620-660: the handler only checks
        // `e.ctrlKey || e.metaKey` (no Shift/Alt filter) and that the focused element is not a
        // text INPUT; it ignores repeat by forwarding only the first press to the Rust side.
        if (editor
            && records.get("editor-devtools")?.enabled
            && (event.ctrlKey || event.metaKey)
            && runtime.getEditorTab() === 1) {
            const active = page.document?.activeElement;
            const tag = active?.tagName?.toUpperCase();
            if (tag === "INPUT") {
                return;
            }
            let delta = 0;
            if (event.key === "ArrowLeft") delta = -1;
            else if (event.key === "ArrowRight") delta = 1;
            if (delta !== 0) {
                event.preventDefault();
                event.stopImmediatePropagation();
                if (!event.repeat) {
                    runtime.invoke("switchCostume", JSON.stringify({ delta }));
                }
            }
        }
    }, { capture: true });
    let projectChanged = false;
    vm.runtime?.on("PROJECT_CHANGED", () => {
        projectChanged = true;
    });
    vm.runtime?.on("PROJECT_LOADED", () => {
        projectChanged = false;
    });
    listen("addons-reload", () => {
        if (page.location.pathname.endsWith("/addons.html")) return;
        if (!projectChanged || page.confirm("Reload page to apply addon changes? Unsaved project changes may be lost.")) {
            page.location.reload();
        }
    });

    const controller = {
        setEditorMode(isEditor) {
            editor = isEditor;
            for (const record of records.values()) {
                record.addon.tab.dispatchEvent(new Event("mode-changed"));
                run(record, true);
            }
        },
        isEnabled(id) {
            return Boolean(records.get(id)?.enabled);
        },
        invoke: runtime.invoke,
        getEditorTab: runtime.getEditorTab,
        state: runtime.state,
        pollState: runtime.pollState,
    };
    installed.set(vm, controller);
    host.addons = controller;
    host.backpack = installBackpack(vm);

    // The URL override starts from manifest settings, without reading localStorage.
    const initial = query === null ? readStore() : Object.fromEntries(
        catalog.addons.map(({ id }) => [id, { enabled: query.split(",").includes(id) }])
    );
    update(initial, false);
    return controller;
}
