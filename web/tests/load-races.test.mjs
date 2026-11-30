// SPDX-License-Identifier: GPL-3.0-only
//
// Regression tests for two web-host load bugs:
//
// 1. A rejected workspace latches `workspaceRejected`. The next project's first
//    `emitWorkspaceUpdate` (scratch-vm installTargets, virtual-machine.js) used to run
//    while that latch was still set, so the new sprite's binary was never sent.
//    The latch clears only when a new load starts. `BLOCKS_NEED_UPDATE` (sensing
//    dropdowns) and `PROJECT_LOADED` of that same load must not clear it, or the
//    dialog is raised again.
//
// 2. `popstate` during `vm.loadProject` queued a replacement only when the destination
//    had a different project id. scratch-vm emits `targetsUpdate` from `clear` /
//    `installTargets` before the host checks the token. Back to `/` used to forward
//    that event and `vm.start()` the superseded project under the old title.
//
// Run with: node --test web/tests/load-races.test.mjs
import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {connectEvents} from '../events.js';
import {createLoadGate, planBrowserNavigation, settleLoad} from '../load-gate.js';
import {BLOCK_SHARED_MESSAGE} from '../project-guard.js';
import {installSecurityManager} from '../security-manager.js';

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

/** Shape `events.js` `targetInfo` reads off a `targetsUpdate` payload. */
function listedTarget(id) {
    return {
        id,
        name: id,
        isStage: true,
        x: 0,
        y: 0,
        size: 100,
        direction: 90,
        visible: true,
        draggable: false,
        rotationStyle: 'all around',
        currentCostume: 0,
        costumes: [{
            name: 'costume1',
            assetId: '',
            dataFormat: 'svg',
            bitmapResolution: 1,
            rotationCenterX: 0,
            rotationCenterY: 0,
        }],
        sounds: [],
        variables: {},
    };
}

/**
 * Minimal VM. The `BLOCKS_NEED_UPDATE` listener is registered *before* `connectEvents`,
 * matching scratch-vm's constructor (virtual-machine.js): it calls `emitWorkspaceUpdate`
 * synchronously, ahead of any listener connectEvents adds with `on`.
 */
function attach(options = {}) {
    const binaries = [];
    const rejections = [];
    const forwarded = [];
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
        (type, data) => forwarded.push({type, ...data}),
        error => {
            throw error;
        },
        frame => binaries.push(frame),
        {
            inEditor: () => options.inEditor ?? true,
            onWorkspaceRejected: message => rejections.push(message),
            shouldEmitWorkspace: () => (
                options.shouldEmitWorkspace ? options.shouldEmitWorkspace() : allowWorkspace
            ),
        },
    );
    return {
        vm,
        runtime,
        api,
        binaries,
        rejections,
        forwarded,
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
        // during it; this event must not arm the guard again.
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
    it('Back to / drops targetsUpdate emitted before the token check and does not restart', () => {
        const gate = createLoadGate();
        const host = attach({
            shouldEmitWorkspace: () => gate.shouldEmitWorkspace(),
        });
        // On /100, an in-app load of 200 has passed vm.quit() and is inside
        // deserializeProject. scratch-vm emits targetsUpdate before the promise
        // resolves; the host checks the token only after that await.
        const loadOf200 = gate.capture();
        gate.noteLoadStarted(loadOf200);
        assert.equal(gate.beginVmMutation(loadOf200), true);

        const plan = planBrowserNavigation(gate, null, '100');
        assert.equal(plan.queueProjectId, null);
        assert.equal(plan.loadDefault, true);
        assert.equal(plan.supersededLoad, true);
        assert.equal(plan.allowWorkspace, false);
        assert.equal(gate.isCurrent(loadOf200), false);

        host.vm.emit('targetsUpdate', {
            targetList: [listedTarget('superseded-200')],
            editingTarget: 'superseded-200',
        });
        assert.equal(
            host.forwarded.filter(event => event.type === 'targetsUpdate').length,
            0,
        );

        // The stale finally. Restarting here would run installTargets' project
        // under /100's title and URL. `/` has no id, so the homepage default
        // project is the replacement, and only that load may emit.
        const settled = settleLoad(gate, loadOf200);
        assert.equal(settled.restartVm, false);
        assert.equal(gate.shouldEmitWorkspace(), false);
        assert.equal(gate.beginVmMutation(loadOf200), false);
        gate.noteLoadFinished(loadOf200);

        assert.equal(gate.isCurrent(plan.loadToken), true);
        assert.equal(gate.beginVmMutation(plan.loadToken), true);
        host.vm.emit('targetsUpdate', {
            targetList: [listedTarget('default-sprite')],
            editingTarget: 'default-sprite',
        });
        const updates = host.forwarded.filter(event => event.type === 'targetsUpdate');
        assert.equal(updates.length, 1);
        assert.equal(updates[0].editing_target, 'default-sprite');
    });

    it('Back to / during precheck queues the default project', () => {
        const gate = createLoadGate();
        const token = gate.capture();
        gate.noteLoadStarted(token);
        const plan = planBrowserNavigation(gate, null, '100');
        assert.equal(plan.loadDefault, true);
        assert.equal(plan.queueProjectId, null);
        assert.equal(plan.supersededLoad, true);
        assert.equal(gate.isCurrent(token), false);
        assert.equal(gate.isVmTornDown(), false);
    });

    it('does not reload the homepage when nothing is loading', () => {
        const gate = createLoadGate();
        const plan = planBrowserNavigation(gate, null, '100');
        assert.equal(plan.loadDefault, false);
        assert.equal(plan.queueProjectId, null);
        assert.equal(plan.supersededLoad, false);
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

describe('extension approval vs Back', () => {
    async function until(predicate) {
        for (let i = 0; i < 20; i++) {
            if (predicate()) return;
            await new Promise(resolve => setTimeout(resolve, 0));
        }
        throw new Error('timed out waiting for the extension prompt');
    }

    it('does not keep an approval granted after the load was superseded', async () => {
        const prompts = [];
        const closed = [];
        const vm = {runtime: emitter(), securityManager: {}};
        const security = installSecurityManager(vm, (type, data) => {
            if (type === 'securityManagerPrompt') prompts.push(data);
            if (type === 'securityManagerClose') closed.push(data);
        });
        const project = {extensionURLs: {ext: 'https://example.com/ext.js'}};
        let current = true;
        const pending = security.precheckProjectJson(project, () => current);
        await until(() => prompts.length === 1);

        // Back while the prompt is open, then a late Allow. The write is inside
        // the precheck cleanup, and the token is already stale, so the URL must
        // not stay approved for the next project.
        current = false;
        security.dismissActivePrompt();
        assert.equal(closed.length, 1);
        security.respond(prompts[0].id, true, false);
        assert.equal(await pending, false);

        current = true;
        const again = security.precheckProjectJson(project, () => current);
        await until(() => prompts.length === 2);
        security.respond(prompts[1].id, true, false);
        assert.equal(await again, true);
    });
});
