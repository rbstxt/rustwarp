// SPDX-License-Identifier: GPL-3.0-only
//
// Model test for `web/load-gate.js`: which project load owns the shared VM.
//
// scratch-vm is one mutable VM, and the editor swaps projects inside it without a page reload, so
// a navigation, a dropped file, a restore point and "See inside" can all start a load while an
// earlier one is still downloading or deserializing (see the header of `web/load-gate.js`, and
// `web/host.js:726-940` for the caller). This test asks the gate the questions the caller and the
// security manager rely on:
//
//   - does `begin` hand the current role to the newest request, and only to it?
//   - is the VM ever owned by a load that never deserialized?
//   - after the newest request ran its teardown, is the VM usable again? (a superseded load must
//     not leave it locked mid-deserialize)
//   - does the installed project answer `needsRoute` for its own key, so a popstate to that project
//     does not reload it?
//
// The host performs the gate calls `web/host.js` makes around one load: `begin` synchronously
// (`:733`, outside the load queue, which is what lets a navigation supersede a load that is still
// in flight), `activate` before reading (`:750`), `deserialize` before `vm.loadProject` (`:853`),
// `install` once the VM holds the project (`:904`), and the `finally` that either restores the
// previous owner or leaves a newer generation in charge (`:770-788`).
//
// Loads are queued (`enqueue`, `web/host.js:381-384`), so only the newest open load takes steps and
// a superseded load's remaining act is its teardown. What can land in the middle of an operation is
// `begin` — a second navigation — which is exactly the race this test is for, and why steps run in
// concurrent rounds (`concurrency: 2`).
//
//   bunx tear test tear/js/load-gate.tear.ts --runs 200
import { assert, choice, expect, host, test, type Choice } from "@anomaly/tear/mbt";

import { createLoadGate } from "../../web/load-gate.js";

/** One step a load request can take. */
type Act =
    | {op: "begin"; key: string; fromRoute: boolean}
    | {op: "download"; index: number}
    | {op: "deserialize"; index: number}
    | {op: "install"; index: number}
    | {op: "finish"; index: number};

/** What the gate (through the caller) answered. */
type Reply =
    | {kind: "begin"; index: number; generation: number}
    | {kind: "skipped"; index: number}
    | {kind: "deserialize"; index: number; previousIndex: number}
    | {kind: "install"; index: number; canUseVm: boolean}
    | {kind: "teardown"; index: number; recovered: boolean; canUseVm: boolean};

/** The gate at rest, as the UI and the runtime read it. */
interface Snap {
    generation: number;
    loads: number;
    /** Index of the one load `isCurrent` accepts, or -1. */
    currentIndex: number;
    /** How many loads `isCurrent` accepts. Never more than one. */
    currentCount: number;
    activeIndex: number;
    vmGeneration: number;
    /** The key of the load that owns the VM, or null. */
    vmKey: string | null;
    vmLoadIndex: number;
    canUseVm: boolean;
    canPrompt: boolean;
    phases: string[];
    keys: string[];
    /** `needsRoute` for each load's key. */
    needsRoute: boolean[];
}

/** Bookkeeping the gate cannot tell us. */
interface State {
    begins: number;
    /** Generation of the newest begun load, 0 before any. */
    newestGen: number;
    /** The newest begun load has run its teardown and nothing newer has begun. */
    newestFinished: boolean;
    /** Generations whose `deserialize` ran: the only source of VM ownership. */
    deserializedGens: number[];
}

interface Load {
    load: ReturnType<ReturnType<typeof createLoadGate>["begin"]>;
    key: string;
    fromRoute: boolean;
    downloading: boolean;
    deserializing: boolean;
    installed: boolean;
    finished: boolean;
}

/** One gate plus the loads the caller started through it. */
interface App {
    gate: ReturnType<typeof createLoadGate>;
    loads: Load[];
}

const gateHost = host<App, Act, Reply, Snap>({
    open: () => ({gate: createLoadGate(), loads: []}),
    act(app, a) {
        const {gate, loads} = app;
        const indexOf = load => loads.findIndex(entry => entry.load === load);

        /**
         * The caller's `finally` (`web/host.js:770-788`): only the current load recovers the VM,
         * and only when it failed after the deserializer already changed it. `recoverVm` (`:792`)
         * restores the previous owner, or nothing when the load never took the VM.
         */
        const teardown = (index: number): Reply => {
            const entry = loads[index];
            if (entry.finished) {
                return {kind: "teardown", index, recovered: false, canUseVm: gate.canUseVm()};
            }
            let recovered = false;
            if (gate.isCurrent(entry.load) && entry.load.phase !== "installed" && !gate.canUseVm()) {
                gate.restore(entry.load.previousVmOwner ?? null);
                recovered = true;
            }
            gate.finish(entry.load);
            entry.finished = true;
            return {kind: "teardown", index, recovered, canUseVm: gate.canUseVm()};
        };

        if (a.op === "begin") {
            // `requestProject` begins the load synchronously, outside the queue, so it supersedes a
            // load that is still downloading or deserializing.
            const load = gate.begin(a.key, a.fromRoute);
            loads.push({
                load,
                key: a.key,
                fromRoute: a.fromRoute,
                downloading: false,
                deserializing: false,
                installed: false,
                finished: false,
            });
            return {kind: "begin", index: loads.length - 1, generation: load.generation};
        }

        const entry = loads[a.index];
        if (!entry || entry.finished) return {kind: "skipped", index: a.index};

        switch (a.op) {
            case "download": {
                // `web/host.js:749-757`: a load superseded before it started never runs at all.
                if (!gate.isCurrent(entry.load) || entry.downloading) {
                    return {kind: "skipped", index: a.index};
                }
                gate.activate(entry.load);
                entry.downloading = true;
                return {kind: "skipped", index: a.index};
            }
            case "deserialize": {
                // Deserialization follows a completed download, and only the current load reaches
                // it (`:847-853`).
                if (!gate.isCurrent(entry.load) || !entry.downloading || entry.deserializing) {
                    return {kind: "skipped", index: a.index};
                }
                entry.load.previousVmOwner = gate.deserialize(entry.load);
                entry.deserializing = true;
                return {
                    kind: "deserialize",
                    index: a.index,
                    previousIndex: entry.load.previousVmOwner
                        ? indexOf(entry.load.previousVmOwner)
                        : -1,
                };
            }
            case "install": {
                // `install` only runs once the VM holds the project (`:904`), after deserialize.
                if (!gate.isCurrent(entry.load) || !entry.deserializing) {
                    return {kind: "skipped", index: a.index};
                }
                gate.install(entry.load);
                entry.installed = true;
                return {kind: "install", index: a.index, canUseVm: gate.canUseVm()};
            }
            case "finish":
                return teardown(a.index);
        }
    },
    observe: app => {
        const {gate, loads} = app;
        const currentFlags = loads.map(entry => gate.isCurrent(entry.load));
        const vmLoad = gate.vmLoad();
        const vmGeneration = gate.vmGeneration();
        return {
            generation: gate.generation(),
            loads: loads.length,
            currentIndex: currentFlags.indexOf(true),
            currentCount: currentFlags.filter(Boolean).length,
            activeIndex: loads.findIndex(entry => gate.active() === entry.load),
            vmGeneration,
            vmKey: loads.find(entry => entry.load.generation === vmGeneration)?.key ?? null,
            vmLoadIndex: vmLoad === null ? -1 : loads.findIndex(entry => entry.load === vmLoad),
            canUseVm: gate.canUseVm(),
            canPrompt: gate.canPrompt(),
            phases: loads.map(entry => entry.load.phase),
            keys: loads.map(entry => entry.key),
            needsRoute: loads.map(entry => gate.needsRoute(entry.key)),
        };
    },
});

export default test<Act, State, {gate: typeof gateHost}>({
    id: "load-gate",
    description: "which project load owns the shared VM while requests overlap",
    maxSteps: 14,
    concurrency: 2,
    hosts: {gate: gateHost},

    state: () => ({
        begins: 0,
        newestGen: 0,
        newestFinished: false,
        deserializedGens: [],
    }),

    choices(w): Choice<Act>[] {
        const {loads} = w.apps.gate;
        const out: Choice<Act>[] = [];
        // Two different route loads and one that is not from the route (a dropped file or a
        // restore point), so either kind can be superseded.
        if (loads.length < 4) {
            out.push(choice<Act>({op: "begin", key: "A", fromRoute: true}, 3));
            out.push(choice<Act>({op: "begin", key: "B", fromRoute: true}, 2));
            out.push(choice<Act>({op: "begin", key: "default", fromRoute: false}, 2));
        }
        const newest = loads.length - 1;
        let olderOpen = false;
        loads.forEach((entry, index) => {
            if (entry.finished || index === newest) return;
            olderOpen = true;
            // A superseded load bails at its next check; its teardown is all that is left.
            out.push(choice<Act>({op: "finish", index}));
        });
        const current = loads[newest];
        if (current && !current.finished && !olderOpen) {
            if (!current.downloading) {
                out.push(choice<Act>({op: "download", index: newest}, 2));
                // A download that fails is a load that never took the VM.
                out.push(choice<Act>({op: "finish", index: newest}));
            }
            if (current.downloading && !current.deserializing) {
                out.push(choice<Act>({op: "deserialize", index: newest}, 2));
                out.push(choice<Act>({op: "finish", index: newest}));
            }
            if (current.deserializing && !current.installed) {
                out.push(choice<Act>({op: "install", index: newest}, 2));
                out.push(choice<Act>({op: "finish", index: newest}, 2));
            }
            if (current.installed) out.push(choice<Act>({op: "finish", index: newest}, 2));
        }
        return out;
    },

    act(w, a) {
        w.hosts.gate.send(a);
    },

    reply(w, sent, raw) {
        const reply = raw as Reply;
        const state = w.state;
        const loads = w.apps.gate.loads;
        switch (reply.kind) {
            case "begin":
                state.begins += 1;
                // `begin` numbers loads monotonically; `max` keeps this true whatever order the
                // round's replies arrive in.
                state.newestGen = Math.max(state.newestGen, reply.generation);
                state.newestFinished = false;
                break;
            case "deserialize":
                state.deserializedGens.push(loads[reply.index].load.generation);
                break;
            case "install":
                // Installing the newest load is what puts it in charge of the VM.
                assert(reply.canUseVm, "install-unlocks-vm",
                    `installing load ${reply.index} left the VM unusable`);
                break;
            case "teardown":
                if (loads[reply.index].load.generation === state.newestGen) {
                    state.newestFinished = true;
                }
                break;
            default:
                break;
        }
    },

    check(w) {
        const snap = w.snapshots.gate;
        const state = w.state;
        const newest = snap.loads - 1;

        expect(snap.generation, "generation-counts-begins").toEqual(state.begins);
        // Only `begin` sets `current`, so exactly one load is current and it is the newest begun.
        expect(snap.currentCount, "one-current").toEqual(snap.loads > 0 ? 1 : 0);
        expect(snap.currentIndex, "current-is-newest").toEqual(newest);

        // `vmOwner` is set by `deserialize`, or by `restore` to a load `deserialize` reported as
        // installed; it can never name a load that skipped both.
        assert(snap.vmGeneration === 0 ||
            state.deserializedGens.includes(snap.vmGeneration) ||
            snap.phases[snap.vmGeneration - 1] === "installed", "vm-owner-deserialized",
            `the VM is owned by generation ${snap.vmGeneration}, which never deserialized`);

        // The VM is unusable exactly while its owner is mid-deserialize.
        expect(snap.canUseVm, "vm-load-locks-vm").toEqual(snap.vmLoadIndex === -1);
        if (snap.vmLoadIndex !== -1) {
            expect(snap.phases[snap.vmLoadIndex], "vm-load-deserializing").toEqual("deserializing");
        }

        // Liveness: once the newest request has run its teardown, nothing may keep the VM locked.
        if (state.newestFinished) {
            assert(snap.canUseVm, "vm-usable-after-teardown",
                `the newest load is finished (phases ${JSON.stringify(snap.phases)}) ` +
                    "but the VM is still locked");
        }

        // `needsRoute` (`web/load-gate.js:26-31`) is what stops a popstate from reloading the
        // project the VM already holds: once the newest load installed, its own key needs no load
        // and every other key does.
        if (state.newestFinished && snap.phases[newest] === "installed") {
            const key = snap.keys[newest];
            snap.keys.forEach((other, index) => {
                expect(snap.needsRoute[index], `needs-route-${index}`).toEqual(other !== key);
            });
        }
    },
});
