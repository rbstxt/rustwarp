// SPDX-License-Identifier: GPL-3.0-only
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {canonicalizeHashRoute, resolveRoute} from '../routing.js';

test('Addon Settings routes never select a project', () => {
    // scratch-gui playground/addon-settings.jsx:17-31 renders Settings directly.
    for (const pathname of ['/addons', '/addons/', '/addons.html', '/104/addons']) {
        const location = {pathname, hash: '#123', search: '?project_url=https://example.test/demo.sb3'};
        const route = resolveRoute(location);
        assert.equal(route.addons, true);
        assert.equal(route.playerOnly, false);
        assert.equal(route.projectId, null);
        assert.equal(canonicalizeHashRoute(location), null);
    }
});
