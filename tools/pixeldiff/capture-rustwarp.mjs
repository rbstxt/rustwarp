import {rm, stat} from 'node:fs/promises';
import {join} from 'node:path';
import {out, profiles, root, screenshot, selection, settle, viewport, withBrowser, withPage} from './common.mjs';

import {withStaticSite} from './static-site.mjs';
import {stubFeaturedProjects} from './featured-fixture.mjs';
import {stubExtensionGallery} from './extension-fixture.mjs';

const {names, states} = selection('canonical');

for (const profile of names) {
    for (const {name} of states) {
        await rm(join(out, profile, name, 'rustwarp.png'), {force: true});
    }
}

const build = process.env.RUSTWARP_BUILD ?? join(root, '../../web/dist');
if (process.env.RUSTWARP_URL) {
    await capture(process.env.RUSTWARP_URL);
} else if (await stat(join(build, 'index.html')).then(file => file.isFile(), () => false)) {
    await withStaticSite(build, capture);
} else {
    await capture('http://127.0.0.1:5173/');
}

async function capture(address) {
    const url = new URL(address);
    // `web/index.html` (`/`) is the player-only homepage since PR #102 (`web/routing.js`);
    // the editor document is `editor.html`. `?pixeltest=1` short-circuits the router
    // (`web/host.js:429-432`, `crates/rw-app/src/url_params.rs:37-40`), so the capture
    // still works on `/`, but naming the editor document keeps the URL honest and
    // survives a future where the pixel-test driver is gated on the route.
    if (!url.pathname.endsWith('.html')) url.pathname = 'editor.html';
    url.searchParams.set('pixeltest', '1');

    try {
        const response = await fetch(url, {signal: AbortSignal.timeout(3000)});
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        await response.body?.cancel();
    } catch (error) {
        console.log(`RustWarp capture skipped. ${url.href} is unavailable (${error.message}).`);
        return;
    }

    await withBrowser(async browser => {
        let failures = 0;
        for (const profile of names) {
            const options = {
                profile, viewport, locale: profiles[profile].locale,
                devicePixelRatio: profiles[profile].deviceScaleFactor
            };
            let hookAvailable = true;
            for (const {name} of states) {
                try {
                    await withPage(browser, profile, async page => {
                        if (name.startsWith('homepage')) await stubFeaturedProjects(page);
                        // Same pinned gallery the reference capture uses (`extension-fixture.mjs`):
                        // both builds render the identical card art instead of racing the CDN.
                        if (name === 'library-extension') await stubExtensionGallery(page);
                        await page.goto(url.href, {waitUntil: 'domcontentloaded', timeout: 15000});
                        const hasHook = await page.waitForFunction(
                            () => typeof window.rustwarpTest?.goto === 'function', null, {timeout: 8000}
                        ).then(() => true, error => {
                            if (error.name === 'TimeoutError') return false;
                            throw error;
                        });
                        if (!hasHook) {
                            hookAvailable = false;
                            return;
                        }
                        const resolved = await page.evaluate(async ({name, options}) => {
                            let timer;
                            // The homepage waits for the six featured-project images, which are
                            // network textures; everything else settles within the default budget.
                            const budget = name.startsWith('homepage') ? 20000 : 10000;
                            try {
                                return await Promise.race([
                                    window.rustwarpTest.goto(name, options),
                                    new Promise((_, reject) => {
                                        timer = setTimeout(() => reject(new Error('goto timed out')), budget);
                                    })
                                ]);
                            } finally {
                                clearTimeout(timer);
                            }
                        }, {name, options});
                        if (resolved !== true) {
                            if (resolved === false) {
                                console.log(`Skipped ${profile}/${name}: state is unimplemented.`);
                                return;
                            }
                            throw new Error('goto must resolve to true or false');
                        }
                        await settle(page);
                        await screenshot(page, join(out, profile, name), 'rustwarp.png');
                        console.log(`Captured ${profile}/${name}`);
                    });
                    if (!hookAvailable) {
                        console.log(`Skipped ${profile}: window.rustwarpTest.goto is unavailable.`);
                        break;
                    }
                } catch (error) {
                    failures++;
                    console.error(`${profile}/${name}: ${error.message}`);
                }
            }
        }
        if (failures) process.exitCode = 1;
    });
}
