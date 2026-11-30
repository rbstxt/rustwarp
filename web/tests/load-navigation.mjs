// SPDX-License-Identifier: GPL-3.0-only

import assert from 'node:assert/strict';

const extensionUrl = name => `https://example.invalid/${name}.js`;
const scratchXProject = {
    objName: 'Stage',
    scripts: ['Navigation', 'Queued'].map((name, index) => [0, index * 50, [[name + '\u001fcommand']]]),
    sounds: [],
    costumes: [],
    currentCostumeIndex: 0,
    penLayerMD5: null,
    tempoBPM: 60,
    children: [],
    info: {
        savedExtensions: ['Navigation', 'Queued'].map(name => ({
            extensionName: name,
            javascriptURL: extensionUrl(name),
            blockSpecs: [],
            menus: {},
        })),
    },
};

export async function addLoadNavigationTests({add, context, origin, projectBytes, timeout}) {
    const fixture = JSON.parse(projectBytes);
    const scratchProject = (name, platform) => ({
        ...fixture,
        targets: [fixture.targets[0], {...fixture.targets[1], name}],
        meta: platform ? {...fixture.meta, platform: {name: platform}} : fixture.meta,
    });
    const fulfill = (route, project) => route.fulfill({
        contentType: 'application/json',
        headers: {'access-control-allow-origin': '*'},
        body: JSON.stringify(project),
    });

    async function withPage(path, body) {
        const page = await context.newPage();
        page.setDefaultTimeout(timeout);
        const blocked = [];
        const project = (id, data) => page.route(`https://projects.scratch.mit.edu/${id}*`,
            route => fulfill(route, data));
        const waitForProject = (path, name) => page.waitForFunction(([path, name]) =>
            location.pathname === path && window.vm?.runtime.frameLoop.running &&
            window.vm.runtime.targets.some(target => target.getName() === name), [path, name]);
        const holdProject = async (id, data) => {
            let release;
            const url = `https://projects.scratch.mit.edu/${id}*`;
            const requested = page.waitForRequest(url);
            requested.catch(() => {});
            const releasePromise = new Promise(resolve => { release = resolve; });
            blocked.push(release);
            await page.route(url, async route => {
                await releasePromise;
                await fulfill(route, data).catch(() => {}); // A canceled fetch may have closed the route.
            });
            return {requested, release};
        };
        const back = async path => {
            await page.evaluate(() => history.back());
            await page.waitForFunction(path => location.pathname === path, path);
        };
        const load = id => page.evaluate(id => {
            window.rustwarpHost.send(JSON.stringify({type: 'loadProjectId', id}));
        }, id);
        const event = (type, id) => page.waitForFunction(([type, id]) =>
            window.__loadNavigation.events.find(event => event.type === type &&
                (id === null || id === event.id)), [type, id ?? null]).then(handle => handle.jsonValue());

        // Observe the real bridge without draining events before the Wasm UI sees them.
        await page.addInitScript(() => {
            const trace = window.__loadNavigation = {events: [], starts: [], workspaces: [], pushedPaths: []};
            const pushState = history.pushState.bind(history);
            history.pushState = (state, unused, url) => {
                if (url) trace.pushedPaths.push(new URL(url, location.href).pathname);
                return pushState(state, unused, url);
            };
            const observe = (name, wrap) => {
                const descriptor = Object.getOwnPropertyDescriptor(window, name);
                let current;
                Object.defineProperty(window, name, {
                    configurable: true,
                    get: () => descriptor?.get ? descriptor.get() : current,
                    set: value => {
                        wrap(value);
                        if (descriptor?.set) descriptor.set(value);
                        else current = value;
                    },
                });
            };
            observe('rustwarpHost', host => {
                const poll = host.poll.bind(host);
                host.poll = () => {
                    const json = poll();
                    trace.events.push(...JSON.parse(json));
                    return json;
                };
                const pollBinary = host.pollBinary.bind(host);
                const decoder = new TextDecoder();
                host.pollBinary = () => {
                    const bytes = pollBinary();
                    if (bytes) trace.workspaces.push(decoder.decode(bytes));
                    return bytes;
                };
            });
            observe('vm', vm => {
                const start = vm.start.bind(vm);
                vm.start = () => {
                    trace.starts.push(vm.runtime.targets.map(target => target.getName()));
                    return start();
                };
            });
        });
        const go = () => page.goto(origin + path, {waitUntil: 'domcontentloaded'});
        try {
            await body({page, go, project, holdProject, waitForProject, back, load, event});
        } finally {
            for (const release of blocked) release();
            await page.close();
        }
    }

    async function assertResult(page, id, sprite, staleId) {
        await page.waitForFunction(([id, sprite]) => {
            const {events, starts} = window.__loadNavigation;
            return events.some(event => event.type === 'projectMetadata' && event.project_id === id) &&
                events.some(event => event.type === 'projectLoaded') &&
                starts.at(-1)?.includes(sprite);
        }, [id, sprite]);
        const trace = await page.evaluate(() => {
            const {events, starts, staleTarget, workspaces, pushedPaths} = window.__loadNavigation;
            return {events, starts, pushedPaths, leakedWorkspace: Boolean(staleTarget &&
                workspaces.some(frame => frame.includes(staleTarget)))};
        });
        const wrongTarget = `Project${staleId}`;
        assert.equal(trace.starts.some(targets => targets.includes(wrongTarget)), false);
        if (staleId === '200') assert.equal(trace.pushedPaths.some(path => /^\/200(?:\/|$)/.test(path)), false);
        assert.equal(trace.events.some(event => event.type === 'projectMetadata' && event.project_id === staleId), false);
        assert.equal(trace.events.some(event => event.targets?.some(target => target.name === wrongTarget)), false);
        assert.equal(trace.events.some(event => ['error', 'projectLoadError'].includes(event.type)), false);
        assert.equal(trace.leakedWorkspace, false);
    }

    await add('History', 'back_during_initial_download', 'Back loads the homepage before the first download finishes',
        () => withPage('/#104', async ({page, go, holdProject, back, waitForProject}) => {
            const first = await holdProject('104', scratchProject('Project104'));
            await go();
            await first.requested;
            await page.waitForFunction(() => location.pathname === '/104' && typeof window.vm !== 'undefined');
            await back('/');
            await waitForProject('/', 'Sprite1');
            first.release();
            await assertResult(page, null, 'Sprite1', '104');
        }));

    // Hold installTargets after the VM clears the old project. The real install
    // then emits targets, workspace, and project-loaded while the load is stale.
    async function pauseInstall(page) {
        await page.evaluate(() => {
            const trace = window.__loadNavigation;
            const install = window.vm.installTargets.bind(window.vm);
            window.vm.installTargets = async (targets, ...args) => {
                const sprite = targets.find(target => target.getName() === 'Project200');
                if (sprite) {
                    trace.staleTarget = sprite.id;
                    await new Promise(resolve => { trace.finishStaleInstall = resolve; });
                }
                return install(targets, ...args);
            };
        });
    }

    await add('History', 'back_during_deserialize', 'Back from /100 wins over an in-app load of 200',
        () => withPage('/#100', async ({page, go, project, waitForProject, load, back}) => {
            await project('100', scratchProject('Project100'));
            const stale = scratchProject('Project200');
            stale.targets[0] = {...stale.targets[0], comments: {config: {
                blockId: null, x: 0, y: 0, width: 200, height: 100, minimized: false,
                text: '{"framerate":60} // _twconfig_',
            }}};
            await project('200', stale);
            await go();
            await waitForProject('/100', 'Project100');
            await pauseInstall(page);
            await load('200');
            await page.waitForFunction(() => Boolean(window.__loadNavigation.finishStaleInstall));
            await back('/');
            await page.evaluate(() => window.__loadNavigation.finishStaleInstall());
            await waitForProject('/', 'Sprite1');
            assert.equal(await page.evaluate(() => window.vm.runtime.frameLoop.framerate), 30);
            assert.equal(await page.evaluate(() => location.search), '');
            await assertResult(page, null, 'Sprite1', '200');
        }));

    await add('History', 'back_during_replacement_download', 'A second Back replaces a pending download with a running homepage',
        () => withPage('/editor#100', async ({page, go, project, holdProject, waitForProject, load, back}) => {
            await project('100', scratchProject('Project100'));
            await project('200', scratchProject('Project200'));
            await go();
            await waitForProject('/100/editor', 'Project100');
            const replacement = await holdProject('100', scratchProject('Project100'));
            // /editor → /100/editor → /100. Back first reaches the same Scratch ID
            // as the previous installed project, which the stale install has cleared.
            await page.evaluate(() => history.pushState({}, '', '/100'));
            await pauseInstall(page);
            await load('200');
            await page.waitForFunction(() => Boolean(window.__loadNavigation.finishStaleInstall));
            await back('/100/editor');
            await page.evaluate(() => window.__loadNavigation.finishStaleInstall());
            await replacement.requested;
            assert.equal(await page.evaluate(() => window.vm.runtime.frameLoop.running), false);
            await back('/editor');
            await waitForProject('/editor', 'Sprite1');
            await page.waitForFunction(() => window.__loadNavigation.workspaces
                .some(frame => frame.includes(window.vm.editingTarget.id)));
            replacement.release();
            await assertResult(page, null, 'Sprite1', '200');
        }));

    for (const [kind, data, prompt] of [
        ['platform', scratchProject('Project200', 'Another Scratch player'), 'unknownPlatform'],
        ['scratchx', scratchXProject, 'securityManager'],
    ]) {
        await add('History', `back_dismisses_${kind}_prompt`, `Back settles the VM-owned ${kind} prompt`,
            () => withPage('/editor#100', async ({page, go, project, waitForProject, load, back, event}) => {
                await project('100', scratchProject('Project100'));
                await project('200', data);
                await go();
                await waitForProject('/100/editor', 'Project100');
                await load('200');
                const displayed = await event(prompt + 'Prompt');
                assert.equal(await page.evaluate(() => window.vm.runtime.frameLoop.running), false);
                await back('/editor');
                await event(prompt + 'Close', displayed.id);
                await waitForProject('/editor', 'Sprite1');
                await assertResult(page, null, 'Sprite1', '200');
                if (kind === 'scratchx') {
                    assert.ok(['Navigation', 'Queued'].some(name => displayed.url === extensionUrl(name)));
                    const prompts = await page.evaluate(() => window.__loadNavigation.events
                        .filter(event => event.type === 'securityManagerPrompt').length);
                    assert.equal(prompts, 1, 'Queued extension approval must settle without reopening a prompt');
                }
            }));
    }

    await add('History', 'back_before_scratchx_prompt', 'ScratchX approval requested after Back is denied immediately',
        () => withPage('/editor#100', async ({page, go, project, waitForProject, load, back}) => {
            await project('100', scratchProject('Project100'));
            await project('200', scratchXProject);
            await go();
            await waitForProject('/100/editor', 'Project100');
            await page.evaluate(() => {
                const loadExtensions = window.vm._loadExtensions.bind(window.vm);
                window.vm._loadExtensions = async (ids, urls) => {
                    if (ids.has('sbxnavigation')) {
                        await new Promise(resolve => { window.__loadNavigation.enterExtensionCheck = resolve; });
                    }
                    return loadExtensions(ids, urls);
                };
            });
            await load('200');
            await page.waitForFunction(() => Boolean(window.__loadNavigation.enterExtensionCheck));
            await back('/editor');
            await page.evaluate(() => window.__loadNavigation.enterExtensionCheck());
            await waitForProject('/editor', 'Sprite1');
            await assertResult(page, null, 'Sprite1', '200');
            assert.equal(await page.evaluate(() => window.__loadNavigation.events
                .some(event => event.type === 'securityManagerPrompt')), false);
        }));
}
