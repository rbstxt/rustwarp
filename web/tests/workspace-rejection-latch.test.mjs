// SPDX-License-Identifier: GPL-3.0-only
//
// Regression: a rejected workspace latches `workspaceRejected`. The next project's
// first `emitWorkspaceUpdate` (scratch-vm `installTargets`, virtual-machine.js) used
// to run while that latch was still set, so the new sprite's binary was never sent.
// The latch clears only when a new load starts. `BLOCKS_NEED_UPDATE` (sensing
// dropdowns, blocks.js `requestBlocksUpdate`) and `PROJECT_LOADED` of that same load
// must not clear it, or the invalid-project dialog is raised again.
//
// The VM below is not scratch-vm, but the listener order is the one scratch-vm
// actually uses: the constructor registers `BLOCKS_NEED_UPDATE` -> `emitWorkspaceUpdate`
// before `connectEvents` adds any listener (virtual-machine.js). `deserializeProject`
// then `emitWorkspaceUpdate` then `PROJECT_LOADED` is `loadProject`'s order.
//
// Run with: node --test web/tests/workspace-rejection-latch.test.mjs
import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {connectEvents} from '../events.js';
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
function attach() {
    const binaries = [];
    const rejections = [];
    const runtime = emitter();
    const vm = emitter();
    const stageTarget = rejectedTarget();
    vm.runtime = runtime;
    vm.renderer = {on() {}};
    vm.editingTarget = stageTarget;
    vm.listenerCount = () => 1;
    vm.emitWorkspaceUpdate = () => {};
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

    const api = connectEvents(
        vm,
        {resizeMonitors() {}},
        () => {},
        error => {
            throw error;
        },
        frame => binaries.push(frame),
        {
            inEditor: () => true,
            onWorkspaceRejected: message => rejections.push(message),
        },
    );
    return {
        vm,
        runtime,
        api,
        binaries,
        rejections,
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

    it('clears the latch at the start of deserializeProject, including a reload of the same project', () => {
        const host = attach();
        host.vm.emitWorkspaceUpdate();
        assert.equal(host.rejections.length, 1);

        // Same target id, now a valid graph: reloading that project is a new load.
        // connectEvents wrapped deserializeProject. The wrapper clears the latch,
        // then installTargets emits the first workspace update.
        host.use(goodTarget('bad'));
        host.vm.deserializeProject({projectVersion: 3}, null);
        host.vm.emitWorkspaceUpdate();
        assert.equal(host.rejections.length, 1);
        assert.equal(host.binaries.length, 1);
        assert.equal(contains(host.binaries[0], 'bad'), true);

        // PROJECT_LOADED follows installTargets (loadProject / handleProjectLoaded)
        // and must not be what sent the binary.
        host.runtime.emit('PROJECT_LOADED');
        assert.equal(host.rejections.length, 1);
        assert.equal(host.binaries.length, 1);
    });

    it('does not clear the latch on BLOCKS_NEED_UPDATE or PROJECT_LOADED of the same load', () => {
        const host = attach();
        host.vm.emitWorkspaceUpdate();
        assert.equal(host.rejections.length, 1);

        // Sensing dropdowns emit BLOCKS_NEED_UPDATE (blocks.js requestBlocksUpdate).
        // The VM listener calls emitWorkspaceUpdate synchronously. The latch stays
        // up, so the guard does not run again and the dialog is not raised twice.
        host.runtime.emit('BLOCKS_NEED_UPDATE');
        host.runtime.emit('BLOCKS_NEED_UPDATE');
        assert.equal(host.rejections.length, 1);
        assert.equal(host.binaries.length, 0);

        // PROJECT_LOADED is still that same load. installTargets may have rejected
        // during it. This event must not arm the guard again.
        host.runtime.emit('PROJECT_LOADED');
        host.vm.emitWorkspaceUpdate();
        assert.equal(host.rejections.length, 1);
        assert.equal(host.binaries.length, 0);

        // The next load generation clears the latch before its first workspace emit.
        host.use(goodTarget('after-new-load'));
        host.api.beginProjectLoad();
        host.vm.emitWorkspaceUpdate();
        assert.equal(host.rejections.length, 1);
        assert.equal(host.binaries.length, 1);
        assert.equal(contains(host.binaries[0], 'after-new-load'), true);
    });

    it('rechecks a reloaded rejected project once, then keeps the latch', () => {
        const host = attach();
        host.vm.emitWorkspaceUpdate();
        assert.equal(host.rejections.length, 1);

        // deserializeProject is the reload. installTargets emits once and rejects again.
        host.vm.deserializeProject({projectVersion: 3}, null);
        host.vm.emitWorkspaceUpdate();
        assert.equal(host.rejections.length, 2);

        // Same load: PROJECT_LOADED, then the VM's BLOCKS_NEED_UPDATE listener.
        host.runtime.emit('PROJECT_LOADED');
        host.runtime.emit('BLOCKS_NEED_UPDATE');
        host.runtime.emit('BLOCKS_NEED_UPDATE');
        assert.equal(host.rejections.length, 2);
        assert.equal(host.binaries.length, 0);
    });
});
