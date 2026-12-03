// SPDX-License-Identifier: GPL-3.0-only
//
// Deterministic featured-project fixture for the `homepage` pixeldiff scenario.
//
// TurboWarp's StudioView fetches `https://trampoline.turbowarp.org/api/studios/27205657/projects`
// and then one thumbnail per project (`?width=144&height=108`). Both the reference
// capture and the RustWarp capture intercept those requests and serve the files in
// `tools/pixeldiff/fixtures/featured-*`, so the comparison does not depend on the live
// studio contents (which change every day).
//
// Source of the request shapes:
// - reference/scratch-gui/src/components/tw-studioview/studioview.js:301-315
// - web/projects.js `fetchFeaturedProjects`
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';

import {root} from './common.mjs';

const FEATURED_STUDIO = '27205657';
const api = new RegExp(
    `^https://trampoline\\.turbowarp\\.org/api/studios/${FEATURED_STUDIO}/projects(\\?|$)`
);
const thumbnail = /^https:\/\/trampoline\.turbowarp\.org\/thumbnails\//;

const cors = {
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET',
    'access-control-allow-headers': '*'
};

/**
 * Serve the featured studio feed and thumbnails from `tools/pixeldiff/fixtures`.
 *
 * Both documents request the feed cross-origin (the reference with XHR, RustWarp
 * with `fetch`), so the stubbed responses carry `access-control-allow-origin: *`.
 */
export async function stubFeaturedProjects(page) {
    const projects = await readFile(join(root, 'fixtures', 'featured-projects.json'));
    const image = await readFile(join(root, 'fixtures', 'featured-thumbnail.png'));
    await page.route(api, route => route.fulfill({
        status: 200,
        headers: {...cors, 'content-type': 'application/json'},
        body: projects
    }));
    await page.route(thumbnail, route => route.fulfill({
        status: 200,
        headers: {...cors, 'content-type': 'image/png'},
        body: image
    }));
}
