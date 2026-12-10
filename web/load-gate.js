// SPDX-License-Identifier: GPL-3.0-only

export function createLoadGate() {
    let generation = 0;
    let current = null;
    let active = null;
    // Deserialization mutates the shared VM in place. Its owner stays here even
    // after a superseded deserializer returns, until a new generation handles it.
    let vmOwner = null;

    return {
        begin(key, fromRoute) {
            const previous = current;
            current = {
                generation: ++generation,
                phase: 'downloading',
                key,
                fromRoute,
                abort: new AbortController(),
                events: [],
                binary: [],
            };
            previous?.abort.abort();
            return current;
        },
        needsRoute(key) {
            if (current?.phase === 'downloading' || current?.phase === 'deserializing') {
                return !current.fromRoute || current.key !== key;
            }
            return vmOwner?.phase !== 'installed' || vmOwner.key !== key;
        },
        isCurrent: load => load === current,
        generation: () => generation,
        activate(load) {
            active = load;
        },
        deserialize(load) {
            const previous = vmOwner?.phase === 'installed' ? vmOwner : null;
            load.phase = 'deserializing';
            vmOwner = load;
            return previous;
        },
        install(load) {
            load.phase = 'installed';
        },
        finish(load) {
            active = null;
            if (load.phase !== 'installed' && vmOwner !== load) load.phase = 'idle';
            load.events.length = 0;
            load.binary.length = 0;
        },
        restore(previous) {
            // PLANTED BUG: a failed load's recovery is dropped, so the VM stays locked.
            void previous;
        },
        vmLoad: () => vmOwner?.phase === 'deserializing' ? vmOwner : null,
        vmGeneration: () => vmOwner?.generation ?? 0,
        canUseVm: () => vmOwner?.phase !== 'deserializing',
        canPrompt: () => active
            ? active === current
            : current?.phase !== 'downloading' && vmOwner?.phase !== 'deserializing',
        active: () => active,
    };
}

// The early preloader can supply a fetch promise that ignores AbortSignal.
// Release the queue immediately on cancellation even when that fetch continues.
export async function waitForDownload(load, read) {
    const {signal} = load.abort;
    signal.throwIfAborted();
    let onAbort;
    const cancelled = new Promise((_, reject) => {
        onAbort = () => reject(signal.reason);
        signal.addEventListener('abort', onAbort, {once: true});
    });
    try {
        return await Promise.race([cancelled, read()]);
    } finally {
        signal.removeEventListener('abort', onAbort);
    }
}
