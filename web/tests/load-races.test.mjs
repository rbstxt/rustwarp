// SPDX-License-Identifier: GPL-3.0-only
//
// Regression tests for two web-host load bugs:
//
// 1. A rejected workspace latches `workspaceRejected`. The next project's first
//    `emitWorkspaceUpdate` (scratch-vm installTargets, virtual-machine.js) used to run
//    while that latch was still set, so the new sprite's binary was never sent.
//    `BLOCKS_NEED_UPDATE` cleared the latch only after the VM's own listener had already
//    called `emitWorkspaceUpdate` and skipped it, and the following edit raised the
//    invalid-project dialog again.
//
// 2. `popstate` during `vm.loadProject` queued a replacement only when the destination
//    had a different project id. Back from an in-app load of 200 to `/` left that load
//    free to pushState `/200` and to emit a workspace after `vm.quit()`.
//
// Run with: node --test web/tests/load-races.test.mjs
import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {connectEvents} from '../events.js';
import {createLoadGate, planBrowserNavigation} from '../load-gate.js';
import {BLOCK_SHARED_MESSAGE} from '../project-guard.js';

function emitter() {
    const listeners = new Map();
    return {
        on(type, fn) {
            const list = listeners.get(type) ?? [];
            list.push(fn);
            listeners.set(type, list);
            return this;
        },
        prependListener(type, fn) {
            const list = listeners.get(type) ?? [];
            list.unshift(fn);
            listeners.set(type, list);
            return this;
        },
        emit(type, ...args) {
            for (const fn of [...(listeners.get(type) ?? [])]) fn(...args);
            return true;
        },
    };
}

function block(id, extra = {}) {
    return {
        id,
        opcode: extra.opcode || 'event_whenflagclicked',
        next: extra.next ?? null,
        inputs: {},
        fields: {},
        topLevel: Boolean(extra.topLevel),
        shadow: false,
        x: 0,
        y: 0,
    };
}

/** Two top-level scripts share one `next` tail: the #700594743 shape, in miniature. */
function rejectedTarget(id = 'bad') {
    return {
        id,
        isStage: true,
        variables: {},
        comments: {},
        blocks: {
            _blocks: {
                a: block('a', {topLevel: true, next: 'tail', opcode: 'event_whenflagclicked'}),
                b: block('b', {topLevel: true, next: 'tail', opcode: 'event_whenflagclicked'}),
                tail: block('tail', {opcode: 'motion_movesteps'}),
            },
            _scripts: ['a', 'b'],
        },
    };
}

function goodTarget(id = 'sprite-good') {
    return {
        id,
        isStage: true,
        variables: {},
        comments: {},
        blocks: {
            _blocks: {
                only: block('only', {topLevel: true, opcode: 'looks_say'}),
            },
            _scripts: ['only'],
        },
    };
}

function contains(frame, text) {
    return Buffer.from(frame.buffer, frame.byteOffset, frame.byteLength).includes(Buffer.from(text));
}

/**
 * Minimal VM. The `BLOCKS_NEED_UPDATE` listener is registered *before* `connectEvents`,
 * matching scratch-vm's constructor (virtual-machine.js): it calls `emitWorkspaceUpdate`
 * synchronously, ahead of any listener connectEvents adds with `on`.
 */
function attach(options = {}) {
    const binaries = [];
    const rejections = [];
    const runtime = emitter();
    const vm = emitter();
    const stageTarget = options.stageTarget || rejectedTarget();
    vm.runtime = runtime;
    vm.renderer = {on() {}};
    vm.editingTarget = stageTarget;
    vm.listenerCount = () => 1;
    let origCalls = 0;
    vm.emitWorkspaceUpdate = () => {
        origCalls += 1;
    };
    vm.deserializeProject = () => {};
    runtime.targets = [stageTarget];
    runtime.threads = [];
    runtime._blockInfo = [];
    runtime.getBlocksJSON = () => [];
    runtime.getBlocksXML = () => [];
    runtime.getTargetForStage = () => (vm.editingTarget?.isStage ? vm.editingTarget : stageTarget);
    runtime.hasCloudData = () => false;
    // scratch-vm registers this first.
    runtime.on('BLOCKS_NEED_UPDATE', () => vm.emitWorkspaceUpdate());

    let allowWorkspace = options.allowWorkspace ?? true;
    const api = connectEvents(
        vm,
        {resizeMonitors() {}},
        () => {},
        error => {
            throw error;
        },
        frame => binaries.push(frame),
        {
            inEditor: () => options.inEditor ?? true,
            onWorkspaceRejected: message => rejections.push(message),
            shouldEmitWorkspace: () => allowWorkspace,
        },
    );
    return {
        vm,
        runtime,
        api,
        binaries,
        rejections,
        origCalls: () => origCalls,
        setAllow(next) {
            allowWorkspace = next;
        },
        use(target) {
            vm.editingTarget = target;
            runtime.targets = [target];
            runtime.getTargetForStage = () => target;
        },
    };
}

describe('workspace rejection latch', () => {
    it('sends the new project binary on the first workspace update after a load starts', () => {
        const host = attach();
        host.vm.emitWorkspaceUpdate();
        assert.equal(host.rejections.length, 1);
        assert.equal(host.rejections[0], BLOCK_SHARED_MESSAGE);
        assert.equal(host.binaries.length, 0);
        // Later VM events in the same project must not run the guard again.
        host.vm.emitWorkspaceUpdate();
        host.vm.emit('PROJECT_CHANGED');
        host.vm.emitWorkspaceUpdate();
        assert.equal(host.rejections.length, 1);
        assert.equal(host.binaries.length, 0);

        // Project load clears the latch before scratch-vm's first workspaceUpdate.
        // No RUNTIME_DISPOSED, PROJECT_LOADED, or BLOCKS_NEED_UPDATE has fired.
        host.use(goodTarget());
        host.api.beginProjectLoad();
        host.vm.emitWorkspaceUpdate();
        assert.equal(host.rejections.length, 1);
        assert.equal(host.binaries.length, 1);
        assert.equal(contains(host.binaries[0], 'sprite-good'), true);

        // The new project keeps the within-project latch if its own graph is rejected.
        host.use(rejectedTarget('bad-2'));
        host.vm.emitWorkspaceUpdate();
        assert.equal(host.rejections.length, 2);
        host.vm.emitWorkspaceUpdate();
        assert.equal(host.rejections.length, 2);
        assert.equal(host.binaries.length, 1);
    });

    it('clears the latch at the start of deserializeProject, before the load emits', () => {
        const host = attach();
        host.vm.emitWorkspaceUpdate();
        assert.equal(host.rejections.length, 1);
        // connectEvents wrapped the empty deserializeProject installed by attach().
        // Calling that wrapper clears the latch, then the original runs. Swap the
        // editing target first so the workspace emit that follows is the new project.
        host.use(goodTarget('from-deserialize'));
        host.vm.deserializeProject();
        host.vm.emitWorkspaceUpdate();
        assert.equal(host.rejections.length, 1);
        assert.equal(host.binaries.length, 1);
        assert.equal(contains(host.binaries[0], 'from-deserialize'), true);
    });

    it('retries on BLOCKS_NEED_UPDATE itself, not on the following edit', () => {
        const host = attach();
        host.vm.emitWorkspaceUpdate();
        assert.equal(host.rejections.length, 1);

        // The VM listener calls emitWorkspaceUpdate during this event. The latch has to be
        // down before that call, or the new sprite is skipped and the next edit re-raises.
        host.use(goodTarget('after-blocks-update'));
        host.runtime.emit('BLOCKS_NEED_UPDATE');
        assert.equal(host.rejections.length, 1);
        assert.equal(host.binaries.length, 1);
        assert.equal(contains(host.binaries[0], 'after-blocks-update'), true);

        // A rejected graph stays latched across a plain workspace event after that retry.
        host.use(rejectedTarget('still-bad'));
        host.runtime.emit('BLOCKS_NEED_UPDATE');
        assert.equal(host.rejections.length, 2);
        host.vm.emitWorkspaceUpdate();
        assert.equal(host.rejections.length, 2);
    });

    it('drops workspace emits while a superseded load has the VM torn down', () => {
        const host = attach();
        host.use(goodTarget());
        host.api.beginProjectLoad();
        host.setAllow(false);
        host.vm.emitWorkspaceUpdate();
        assert.equal(host.binaries.length, 0);
        assert.equal(host.origCalls(), 0);
        host.setAllow(true);
        host.vm.emitWorkspaceUpdate();
        assert.equal(host.binaries.length, 1);
        assert.equal(host.origCalls(), 1);
    });
});

describe('in-flight load vs Back', () => {
    it('Back to / supersedes a load that already quit the VM and does not queue or emit', () => {
        const gate = createLoadGate();
        // On /100, an in-app load of 200 has passed vm.quit() and is awaiting vm.loadProject.
        const loadOf200 = gate.capture();
        assert.equal(gate.beginVmMutation(loadOf200), true);

        const plan = planBrowserNavigation(gate, null, '100');
        assert.equal(plan.queueProjectId, null);
        assert.equal(plan.allowWorkspace, false);
        assert.equal(gate.shouldEmitWorkspace(), false);
        assert.equal(gate.isCurrent(loadOf200), false);
        // The stale load must not quit again, pushState, or publish project 200.
        assert.equal(gate.beginVmMutation(loadOf200), false);

        const effects = {pushState: false, projectId: '100', workspace: false};
        if (gate.isCurrent(loadOf200) && gate.shouldEmitWorkspace()) {
            effects.workspace = true;
        }
        if (gate.isCurrent(loadOf200)) {
            effects.projectId = '200';
            effects.pushState = true;
        }
        assert.deepEqual(effects, {pushState: false, projectId: '100', workspace: false});

        // Once that load settles, later editor emits are allowed. The stale token stays dead.
        gate.endVmMutation();
        assert.equal(gate.shouldEmitWorkspace(), true);
        assert.equal(gate.isCurrent(loadOf200), false);
        assert.equal(gate.isCurrent(plan.loadToken), true);
    });

    it('Back to a different id queues that id under a new token', () => {
        const gate = createLoadGate();
        const loadOf200 = gate.capture();
        const plan = planBrowserNavigation(gate, '50', '100');
        assert.equal(plan.queueProjectId, '50');
        assert.equal(plan.allowWorkspace, true);
        assert.equal(gate.isCurrent(loadOf200), false);
        assert.equal(gate.beginVmMutation(loadOf200), false);
        assert.equal(gate.beginVmMutation(plan.loadToken), true);
    });

    it('does not queue when the destination id is already current, but still supersedes', () => {
        const gate = createLoadGate();
        const loadOf200 = gate.capture();
        const plan = planBrowserNavigation(gate, '100', '100');
        assert.equal(plan.queueProjectId, null);
        assert.equal(gate.isCurrent(loadOf200), false);
        assert.notEqual(plan.loadToken, loadOf200);
    });

    it('treats generation 0 as a real token', () => {
        const gate = createLoadGate();
        const token = gate.capture();
        assert.equal(token, 0);
        assert.equal(gate.isCurrent(token), true);
        gate.noteNavigation();
        assert.equal(gate.isCurrent(token), false);
    });
});
