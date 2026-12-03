// SPDX-License-Identifier: GPL-3.0-only
//
// Deterministic extension-gallery feed for the `library-extension` pixeldiff scenario.
//
// Why this file exists
// --------------------
// PR #212 measured `library-extension` at 0.517 % and 0.778 % on two runs of
// `Canonical scenario pixeldiff` with the RustWarp tree unchanged, so the ceiling had to
// keep a 0.05 margin over the worst run (0.83 %).
//
// The reference's gallery is a network feed:
//
//   `containers/extension-library.jsx:45` fetches
//   `https://extensions.turbowarp.org/generated-metadata/extensions-v0.json`
//   and `:65` then renders one `iconURL` per card,
//   `https://extensions.turbowarp.org/<extension.image>` (`images/*.svg|png`).
//
// Two runs therefore show whatever subset of that art the CDN happened to deliver, and
// the reference also swaps the trailing card for the 750 ms "loading gallery" card
// (`extension-library.jsx:105-108`) when the metadata fetch is slow. The RustWarp build
// reads the same metadata (`crates/rw-gui/src/modals/extension_gallery.rs:14-15`) and
// loads the same icons, so both sides were racing the same network.
//
// Serving both from `tools/pixeldiff/fixtures` makes the capture a pure function of the
// committed tree, the same way `featured-fixture.mjs` pins the homepage studio feed. The
// art is served, not blanked: both builds still fetch, decode, rasterize and lay out every
// card icon, so a RustWarp regression in that path still shows up in the diff.
import {readFile} from 'node:fs/promises';
import {extname, join, normalize, sep} from 'node:path';

import {root} from './common.mjs';

/** `generated-metadata/extensions-v0.json` (`extension-library.jsx:45`, `extension_gallery.rs:13-14`). */
const METADATA_PATH = 'generated-metadata/extensions-v0.json';

/** Snapshot of the metadata document, committed next to the icons it names. */
const METADATA_FIXTURE = join(root, 'fixtures', 'extensions-v0.json');

/** `https://extensions.turbowarp.org/<image path>`, mirrored under this directory. */
const IMAGE_ROOT = join(root, 'fixtures', 'extensions');

const GALLERY = /^https:\/\/extensions\.turbowarp\.org\//;

// The metadata is fetched with `fetch()` from both documents (the reference cross-origin),
// and `egui_extras`' HTTP loader also uses `fetch`, so both need CORS on every response.
const cors = {
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET',
    'access-control-allow-headers': '*'
};

const contentTypes = {
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp'
};

/**
 * Serve the extension gallery metadata and every icon it names from `fixtures/`.
 *
 * Unknown paths (for example an extension's `.js` source, which the scenario never loads)
 * keep going to the network so this stub only owns the pixels the scenario shows.
 */
export async function stubExtensionGallery(page) {
    const metadata = await readFile(METADATA_FIXTURE);
    await page.route(GALLERY, async route => {
        const path = new URL(route.request().url()).pathname.replace(/^\//, '');
        if (path === METADATA_PATH) {
            return route.fulfill({
                status: 200,
                headers: {...cors, 'content-type': 'application/json'},
                body: metadata
            });
        }
        const file = normalize(join(IMAGE_ROOT, ...path.split('/')));
        // `join` cannot leave the fixture directory through `..` after `normalize`, but keep
        // the check explicit: a crafted URL must never read outside `fixtures/`.
        if (!file.startsWith(IMAGE_ROOT + sep)) return route.continue();
        const image = await readFile(file).catch(() => null);
        if (!image) return route.continue();
        return route.fulfill({
            status: 200,
            headers: {
                ...cors,
                'content-type': contentTypes[extname(file).toLowerCase()] ?? 'application/octet-stream'
            },
            body: image
        });
    });
}
