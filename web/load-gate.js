// SPDX-License-Identifier: GPL-3.0-only
//
// Generation gate for in-flight project loads.
//
// `projectId` is published only after `vm.loadProject` resolves, so a Back/forward
// navigation during that await used to be ignored whenever the destination had no
// project id. The load then `pushState`d its own URL and could emit a workspace
// against a VM `quit()` had already stopped. Any newer navigation, including one
// to `/`, bumps the generation. A load captured under an older generation must not
// quit the VM, push history, emit a workspace, or write project state.

export function createLoadGate() {
    let generation = 0;
    // True after the current load has been allowed to `vm.quit`, until it settles.
    let vmTornDown = false;
    // Drop workspace emits that belong to a load a newer navigation already replaced.
    let suppressWorkspace = false;

    return {
        /** Token for a load that is about to start (before its first await). */
        capture() {
            return generation;
        },
        isCurrent(token) {
            return token === generation;
        },
        /**
         * Call immediately before `vm.quit` / `vm.loadProject`.
         * Returns false when a newer navigation already won: the caller must not
         * touch the VM or publish state.
         */
        beginVmMutation(token) {
            if (token !== generation) return false;
            vmTornDown = true;
            // This load is the one the editor is waiting on. Its own workspace
            // emit (scratch-vm installTargets) is wanted.
            suppressWorkspace = false;
            return true;
        },
        /**
         * The load that tore the VM down has left its await, whether or not it
         * was still current. Later editor emits are allowed again; `isCurrent`
         * is what stops the superseded load from publishing.
         */
        endVmMutation() {
            vmTornDown = false;
            suppressWorkspace = false;
        },
        shouldEmitWorkspace() {
            return !suppressWorkspace;
        },
        /**
         * Any history navigation. Supersedes every token captured so far, including
         * when the destination has no project id. Returns whether this navigation
         * may emit a workspace: false once a load has already `quit()` the VM,
         * because that emit would run against a runtime the load is tearing down.
         */
        noteNavigation() {
            generation += 1;
            if (vmTornDown) suppressWorkspace = true;
            return !suppressWorkspace;
        },
    };
}

/**
 * One popstate or hashchange.
 *
 * The generation always moves, even when `routeProjectId` is null (`/` has no
 * project id). That is what cancels an in-flight load. A replacement load is
 * queued only when the destination names a different id.
 *
 * @param {ReturnType<typeof createLoadGate>} gate
 * @param {string | null | undefined} routeProjectId
 * @param {string | null | undefined} currentProjectId
 * @returns {{allowWorkspace: boolean, loadToken: number, queueProjectId: string | null}}
 */
export function planBrowserNavigation(gate, routeProjectId, currentProjectId) {
    const allowWorkspace = gate.noteNavigation();
    const loadToken = gate.capture();
    const queueProjectId = routeProjectId && routeProjectId !== currentProjectId
        ? routeProjectId
        : null;
    return {allowWorkspace, loadToken, queueProjectId};
}
