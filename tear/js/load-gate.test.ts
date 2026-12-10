// SPDX-License-Identifier: GPL-3.0-only
//
// Property tests for `web/load-gate.js`'s `waitForDownload` and for the abort contract the gate
// hands to the download.
//
// `waitForDownload` exists for one case: the early preloader can supply a fetch promise that
// ignores its `AbortSignal` (`web/early-preload.js`, `web/host.js:749-757`), so the queue must be
// released as soon as the load is superseded, even though the read keeps running. The properties
// below are the contract of that helper for every read and every abort timing:
//
//   - an already-aborted load rejects before `read` is even called,
//   - an abort during the read rejects with the signal's own reason,
//   - a read that finishes first resolves with its value, whatever happens to the signal later,
//   - the abort listener is removed either way, so a finished read leaves no listener behind.
import { expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";

import { createLoadGate, waitForDownload } from "../../web/load-gate.js";

/** A read whose settlement the test controls. */
function controlledRead() {
    let resolve;
    let reject;
    let calls = 0;
    const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return {
        read: () => {
            calls += 1;
            return promise;
        },
        resolve,
        reject,
        calls: () => calls,
    };
}

const valueGen = gen.oneOf(
    gen.int({min: -1000, max: 1000}),
    gen.string({maxLength: 8}),
    gen.boolean(),
    gen.constant(null),
);

// An already-aborted load is the superseded-before-it-started case: `signal.throwIfAborted()`
// runs first, so the read must never be issued (`load-gate.js:67-69`).
propTest(
    "load-gate: an aborted load rejects without reading",
    property(valueGen, async value => {
        const gate = createLoadGate();
        const load = gate.begin("k", true);
        load.abort.abort();
        const pending = controlledRead();
        const failure = await waitForDownload(load, pending.read).then(
            () => null,
            error => error,
        );
        expect(failure).toBe(load.abort.signal.reason);
        expect(pending.calls()).toBe(0);
        void value;
    }),
);

// An abort after the read started rejects the wait with the signal's reason, not with whatever
// the read eventually does — that is what lets the caller's `finally` run while the orphaned
// fetch is still in flight.
propTest(
    "load-gate: an abort during the read wins the race",
    property(valueGen, async value => {
        const gate = createLoadGate();
        const load = gate.begin("k", false);
        const pending = controlledRead();
        const waiting = waitForDownload(load, pending.read);
        load.abort.abort();
        const failure = await waiting.then(() => null, error => error);
        expect(failure).toBe(load.abort.signal.reason);
        // The read keeps running; settling it afterwards must not change the outcome.
        pending.resolve(value);
        expect(await waiting.then(() => "resolved", error => error)).toBe(load.abort.signal.reason);
    }),
);

// A read that finishes first wins; a later abort does not turn a delivered project into a
// failure (nothing in `web/host.js` aborts an installed load, but the helper must not either).
propTest(
    "load-gate: a finished read resolves even if the load is aborted afterwards",
    property(valueGen, async value => {
        const gate = createLoadGate();
        const load = gate.begin("k", true);
        const pending = controlledRead();
        const waiting = waitForDownload(load, pending.read);
        pending.resolve(value);
        expect(await waiting).toBe(value);
        load.abort.abort();
        expect(await waiting).toBe(value);
    }),
);

// A failing read rejects with its own error when nothing aborted, so a network failure keeps its
// message for the load-error dialog (`web/host.js:762-770`).
propTest(
    "load-gate: a failing read rejects with the read's own error",
    property(gen.string({maxLength: 12}), async message => {
        const gate = createLoadGate();
        const load = gate.begin("k", true);
        const error = new Error(message);
        const failure = await waitForDownload(load, () => Promise.reject(error))
            .then(() => null, rejection => rejection);
        expect(failure).toBe(error);
    }),
);

// The abort listener is always removed: `waitForDownload` may run once per attempt, and a leaking
// listener would keep the whole load (and its buffered events) alive.
propTest(
    "load-gate: the abort listener is removed when the wait ends",
    property(gen.boolean(), async abortFirst => {
        // A stand-in for an `AbortSignal`: only the surface `waitForDownload` uses, with a live
        // listener count, so the assertion does not depend on patching a real signal instance.
        const listeners = new Set();
        const signal = {
            aborted: false,
            reason: undefined,
            throwIfAborted() {
                if (this.aborted) throw this.reason;
            },
            addEventListener(type, listener) {
                if (type === "abort") listeners.add(listener);
            },
            removeEventListener(type, listener) {
                if (type === "abort") listeners.delete(listener);
            },
        };
        const abort = reason => {
            signal.aborted = true;
            signal.reason = reason;
            for (const listener of [...listeners]) listener();
        };
        const load = {abort: {signal}};
        const pending = controlledRead();
        const waiting = waitForDownload(load, pending.read);
        expect(listeners.size).toBe(1);
        if (abortFirst) {
            abort(new Error("superseded"));
            const failure = await waiting.then(() => null, error => error);
            expect(failure.message).toBe("superseded");
        } else {
            pending.resolve(1);
            await waiting;
        }
        expect(listeners.size).toBe(0);
    }),
);

// Every load the gate hands out has its own controller, so aborting a load never cancels another:
// `begin` aborts the *previous* load, and only it.
propTest(
    "load-gate: begin aborts the previous load only",
    property(gen.int({min: 1, max: 5}), async count => {
        const gate = createLoadGate();
        const loads = [];
        for (let index = 0; index < count; index++) loads.push(gate.begin(`k${index}`, true));
        const newest = loads.at(-1);
        // Everything older was superseded and is aborted; the newest is the live one.
        expect(loads.slice(0, -1).every(load => load.abort.signal.aborted)).toBe(true);
        expect(newest.abort.signal.aborted).toBe(false);
        expect(new Set(loads.map(load => load.abort)).size).toBe(count);
        expect(newest.generation).toBe(count);
        expect(gate.generation()).toBe(count);
        // The newest load owns `isCurrent` alone.
        expect(loads.map(load => gate.isCurrent(load))).toEqual(
            loads.map((_, index) => index === loads.length - 1));
    }),
);
