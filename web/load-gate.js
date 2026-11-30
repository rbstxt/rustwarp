// SPDX-License-Identifier: GPL-3.0-only
//
// Generation gate for in-flight project loads.
//
// `projectId` is published only after `vm.loadProject` resolves, so a Back/forward
// navigation during that await used to be ignored whenever the destination had no
// project id. scratch-vm's `deserializeProject` emits `targetsUpdate` from `clear`
// and again from `installTargets` before that promise resolves, which is before
// the host checks the token. Any newer navigation, including one to `/`, bumps
// the generation. Events from the superseded load stay dropped, its `finally`
// does not restart the VM, and a route with no project id loads the homepage
// default project instead of leaving the installed targets running.

export function createLoadGate() {
    let generation = 0;
    // True after the current load has been allowed to `vm.quit`, until it settles.
    let vmTornDown = false;
    // Token of a `loadProject` that has entered and not yet returned. Set before
    // `vm.quit`, so a prompt during precheck still counts as a pending load.
    let pendingToken = null;
    // VM events may be forwarded only while this matches `generation`. A
    // navigation during `vmTornDown` leaves it behind so `installTargets`'
    // `targetsUpdate` is dropped until the replacement load begins.
    let forwardGeneration = 0;

    return {
        /** Token for a load that is about to start (before its first await). */
        capture() {
            return generation;
        },
        isCurrent(token) {
            return token === generation;
        },
        isVmTornDown() {
            return vmTornDown;
        },
        /** `loadProject` has started for this token (including precheck). */
        noteLoadStarted(token) {
            if (token !== generation) return;
            pendingToken = token;
        },
        noteLoadFinished(token) {
            if (pendingToken === token) pendingToken = null;
        },
        hasPendingLoad() {
            return pendingToken !== null;
        },
        /**
         * Call immediately before `vm.quit` / `vm.loadProject`.
         * Returns false when a newer navigation already won: the caller must not
         * touch the VM or publish state.
         */
        beginVmMutation(token) {
            if (token !== generation) return false;
            vmTornDown = true;
            forwardGeneration = generation;
            return true;
        },
        /**
         * The load that tore the VM down has left its await. Forwarding stays
         * suppressed when a newer navigation already replaced this token; the
         * next `beginVmMutation` is what allows events again.
         */
        endVmMutation() {
            vmTornDown = false;
        },
        shouldEmitWorkspace() {
            return forwardGeneration === generation;
        },
        /**
         * Any history navigation. Supersedes every token captured so far, including
         * when the destination has no project id. Returns whether VM events may
         * still be forwarded. False once a load has already `quit()` the VM,
         * because that emit would publish targets the load is installing.
         */
        noteNavigation() {
            generation += 1;
            if (!vmTornDown) forwardGeneration = generation;
            return forwardGeneration === generation;
        },
    };
}

/**
 * What the host's `finally` should do once `vm.loadProject` has settled.
 * A stale token must not `vm.start()`: scratch-vm has already installed the
 * superseded targets, and starting here would run them under the previous
 * title and URL.
 *
 * @param {ReturnType<typeof createLoadGate>} gate
 * @param {number} token
 * @returns {{restartVm: boolean}}
 */
export function settleLoad(gate, token) {
    const restartVm = gate.isCurrent(token);
    gate.endVmMutation();
    return {restartVm};
}

/**
 * One popstate or hashchange.
 *
 * The generation always moves, even when `routeProjectId` is null (`/` has no
 * project id). That is what cancels an in-flight load. A numbered replacement
 * is queued when the destination names a different id, or the same id after
 * the VM was already `quit()`. A pending load whose destination has no project
 * id loads the homepage default project instead.
 *
 * @param {ReturnType<typeof createLoadGate>} gate
 * @param {string | null | undefined} routeProjectId
 * @param {string | null | undefined} currentProjectId
 * @returns {{allowWorkspace: boolean, loadToken: number, queueProjectId: string | null, loadDefault: boolean, supersededLoad: boolean}}
 */
export function planBrowserNavigation(gate, routeProjectId, currentProjectId) {
    const tornDown = gate.isVmTornDown();
    const pending = gate.hasPendingLoad();
    const allowWorkspace = gate.noteNavigation();
    const loadToken = gate.capture();
    let queueProjectId = null;
    let loadDefault = false;
    if (routeProjectId && (tornDown || routeProjectId !== currentProjectId)) {
        queueProjectId = routeProjectId;
    } else if (!routeProjectId && (tornDown || pending)) {
        loadDefault = true;
    }
    return {
        allowWorkspace,
        loadToken,
        queueProjectId,
        loadDefault,
        // True when this navigation cut off a load that had already entered
        // `loadProject` or `vm.quit`. The host dismisses a security prompt then.
        supersededLoad: tornDown || pending,
    };
}
