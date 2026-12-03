import {mkdir, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {platform, release, arch} from 'node:os';
import {launchBrowser, profiles, referenceDir, root, screenshot, selection, settle, viewport, withPage, writeJson} from './common.mjs';
import {layoutJson, platformFonts, readLayout} from './layout.mjs';
import {stubFeaturedStudio, waitForFeaturedStudio} from './featured-stub.mjs';
import {withReference} from './reference-source.mjs';
import {stubExtensionGallery} from './extension-fixture.mjs';

const {names, states} = selection('all');
const stage = '[class*="stage_stage_"] canvas';
const loader = '[class*="loader_background_"]';
const spriteImage = '[class*="sprite-selector_sprite-selector_"] img[class*="sprite-selector-item_sprite-image_"]';
// Use the same Skia CPU paths on runners with different SIMD capabilities.
const launchReferenceBrowser = () => launchBrowser(['--disable-skia-runtime-opts']);
// The pinned manifests enable these addons on a fresh profile.
const enabledByDefault = [
    'bitmap-copy', 'block-cherry-picking', 'block-switching', 'block-duplicate', 'color-picker',
    'drag-drop', 'editor-searchable-dropdowns', 'editor-comment-previews', 'editor-devtools',
    'find-bar', 'folders', 'jump-to-def', 'middle-click-popup', 'move-to-top-bottom', 'pause',
    'mute-project', 'paint-skew', 'onion-skinning', 'pick-colors-from-stage', 'rename-broadcasts',
    'reorder-custom-inputs'
];
const disabledAddons = Object.fromEntries(enabledByDefault.map(id => [id, {enabled: false}]));

async function loadWatermark(page) {
    await page.locator(`${spriteImage}[src]`).first().waitFor();
    // containers/watermark.jsx throttles asset updates. If the target loads within 500 ms of
    // mount, throttled-property-hoc.jsx skips the render and never schedules a trailing update.
    await page.locator('img[class*="watermark_sprite-image_"]').evaluate(async image => {
        if (!image.getAttribute('src')) {
            const key = Object.keys(image).find(key => key.startsWith('__reactInternalInstance$'));
            for (let fiber = image[key]; fiber; fiber = fiber.return) {
                const owner = fiber.stateNode;
                if (owner?.props?.asset && Object.hasOwn(owner, '_lastRenderedValue')) {
                    await new Promise(resolve => owner.forceUpdate(resolve));
                    break;
                }
            }
        }
        image.loading = 'eager';
        await image.decode();
    });
}

async function setSensingSwatches(page) {
    await page.locator('[class*="blocks_blocks_"]').evaluate(element => {
        const key = Object.keys(element).find(key => key.startsWith('__reactInternalInstance$'));
        for (let fiber = element[key]; fiber; fiber = fiber.return) {
            const flyout = fiber.stateNode?.workspace?.getFlyout();
            if (!flyout) continue;
            const shadows = flyout.getWorkspace().getAllBlocks(true).filter(block => block.type === 'colour_picker');
            if (shadows.length !== 3) throw new Error(`Expected three Sensing swatches, found ${shadows.length}`);
            // scratch-blocks blocks_common/colour.js picks a random RGB. Use the fixed default
            // from rw-blocks/data/definitions.json as the color input on both sides.
            for (const block of shadows) block.getField('COLOUR').setValue('#800000');
            return;
        }
        throw new Error('Could not locate the pinned TurboWarp Blocks component.');
    });
}

// `library-item.css` `.featured-image { width: 100%; aspect-ratio: 2 }` draws every extension card's
// art at roughly half its intrinsic size, so the browser paints it from a scaled bitmap that
// Chromium's image cache keeps. Whether the cache holds a full-resolution decode or a reduced one
// depends on when the card was first painted; the `library-extension` reference measured 0.517 %
// and 0.778 % with interior card pixels identical and only the art's edges resampled. Re-request
// the art through a unique URL once the grid geometry is final, so every run decodes and paints
// the replacement at the same settled size. (`extension-fixture.mjs` hands the same bytes back.)
async function rerasterLibraryArt(page) {
    await page.evaluate(async () => {
        const images = [...document.querySelectorAll('[class*="library-item_"] img')].filter(image => {
            const card = image.closest('[class*="library-item_library-item_"]');
            const rect = card?.getBoundingClientRect();
            return rect && rect.bottom > 0 && rect.top < innerHeight && image.getAttribute('src');
        });
        await Promise.all(images.map(async image => {
            const source = image.currentSrc || image.src;
            if (!source || source.startsWith('data:')) return;
            const url = new URL(source, location.href);
            url.searchParams.set('pixeldiff-raster', '1');
            image.loading = 'eager';
            image.src = url.href;
            await image.decode();
            if (!image.complete || !image.naturalWidth) throw new Error(`Missing library art: ${url.href}`);
        }));
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });
}

// scratch-gui switches categories by scrolling the flyout/workspace through requestAnimationFrame, which
// `animation-play-state: paused` cannot freeze. A screenshot taken mid-scroll moves the flyout blocks by a
// few pixels and made `code-*` differ from itself by up to 3.1% >16 between two runs on the same runner.
// Wait until the animated geometry stops changing before the layout dump and the shot.
async function waitForStableGeometry(page) {
    await page.evaluate(async () => {
        const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
        const selectors = [
            '.blocklyFlyout', '.blocklyFlyout .blocklyBlockCanvas', '.blocklyFlyout .blocklyScrollbarHandle',
            '.blocklyWorkspace .blocklyBlockCanvas', '.blocklyWorkspace .blocklyScrollbarHandle',
            '.blocklyToolboxDiv', '[class*="paint-editor_canvas-container_"]'
        ];
        const signature = () => selectors.map(selector => {
            const element = document.querySelector(selector);
            if (!element) return '';
            const rect = element.getBoundingClientRect();
            return [rect.x, rect.y, rect.width, rect.height, getComputedStyle(element).transform].join(',');
        }).join('|');
        let previous = null;
        let stable = 0;
        const deadline = performance.now() + 5000;
        while (stable < 3 && performance.now() < deadline) {
            await frame();
            const current = signature();
            stable = current === previous ? stable + 1 : 0;
            previous = current;
        }
    });
}

function stateUrl(editor, state, locale) {
    const url = new URL(editor);
    const hosted = url.origin === 'https://turbowarp.org';
    if (state.page === 'addons') url.pathname = new URL(hosted ? 'addons' : 'addons.html', url).pathname;
    if (state.page === 'player') url.pathname = new URL('./', url).pathname;
    url.searchParams.set('lang', locale);
    for (const [key, value] of Object.entries(state.query ?? {})) url.searchParams.set(key, value);
    return url.href;
}

async function reduxAction(page, action) {
    await page.evaluate(action => {
        const element = document.querySelector('[class*="gui_page-wrapper_"]');
        const fiberKey = Object.keys(element).find(key => key.startsWith('__reactInternalInstance$'));
        for (let fiber = element[fiberKey]; fiber; fiber = fiber.return) {
            const store = fiber.memoizedProps?.store;
            if (store?.dispatch && store.getState().scratchGui) {
                store.dispatch(action);
                return;
            }
        }
        throw new Error('Could not locate the pinned TurboWarp Redux provider.');
    }, action);
}

async function applyStep(page, step) {
    if (step.action === 'compileError') {
        await reduxAction(page, {
            type: 'tw/ADD_COMPILE_ERROR',
            error: {id: 0, sprite: 'Sprite1', error: 'Example compiler error'}
        });
        return;
    }
    if (step.action === 'alert') {
        await reduxAction(page, {type: 'scratch-gui/alerts/SHOW_ALERT', alertId: step.alertId});
        return;
    }
    const matches = page.locator(step.selector);
    const locator = step.index === undefined ? matches : matches.nth(step.index);
    switch (step.action) {
        case 'visible':
            if (step.count !== undefined) await page.waitForFunction(
                ([selector, count]) => document.querySelectorAll(selector).length === count,
                [step.selector, step.count]);
            else await locator.waitFor({state: 'visible'});
            break;
        case 'click':
            await locator.click();
            break;
        case 'hover':
            await locator.hover();
            break;
        case 'rightClick':
            await locator.click({button: 'right', position: step.position});
            break;
        case 'uploadSound':
            await locator.setInputFiles(join(root, 'fixtures', 'Pixel tone.wav'));
            break;
        case 'drag': {
            await locator.waitFor();
            const box = await locator.boundingBox();
            if (!box) throw new Error(`Cannot drag hidden locator: ${step.selector}`);
            await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
            await page.mouse.down();
            await page.mouse.move(step.x, step.y, {steps: 12});
            await page.mouse.up();
            break;
        }
        default:
            throw new Error(`Unknown action: ${step.action}`);
    }
}

async function capture(page, dir, editor, state, profile, provenance) {
    const {locale, deviceScaleFactor} = profiles[profile];
    await page.addInitScript(({locale, storage}) => {
        localStorage.setItem('tw:language', locale);
        for (const [key, value] of Object.entries(storage)) localStorage.setItem(key, JSON.stringify(value));
    }, {locale, storage: {
        ...state.storage,
        'tw:addons': {...disabledAddons, ...state.storage?.['tw:addons']}
    }});
    if (state.page === 'loading') await page.addInitScript(() => {
        window.showOpenFilePicker = undefined;
    });
    // The homepage's `FeaturedProjects` mounts with `opened: false`
    // (featured-projects.jsx:19-24), so the grid shows the nine grey `StudioView` wells and
    // the "Click to view featured projects." opener and never asks for the studio feed.
    // Holding the request keeps that state deterministic if a build does fetch it.
    if (state.name.startsWith('homepage')) await stubFeaturedStudio(page);
    // `stage-player` has no stage mask and no `steps`, so everything the diff measures
    // below the stage is the home column. Freeze the two network round trips that column
    // owns before the document loads (see featured-stub.mjs for the measurements).
    // `tw-studioview/studioview.js` creates the nine placeholder wells synchronously before
    // sending the XHR, so holding the request keeps them on screen (the wait below pins it).
    if (state.name === 'stage-player') await stubFeaturedStudio(page);
    // The extension gallery's metadata and card art are two live CDN round trips
    // (`extension-library.jsx:45,65`). Serve the pinned copies so both captures show the
    // same gallery (`extension-fixture.mjs` explains the 0.517 %/0.778 % spread this fixes).
    if (state.name === 'library-extension') await stubExtensionGallery(page);
    if (state.page === 'crash') {
        // `containers/error-boundary.jsx:78-84`: a project document that cannot be parsed throws out
        // of `containers/gui.jsx:79-91` and the whole tree becomes the crash screen. Serve the
        // project URL as non-JSON so the failure and its message are the same in both builds.
        // `lib/project-fetcher-hoc.jsx:108-122` fetches it cross-origin, so the fulfilled response
        // needs the same CORS header the network would send; without it the fetch fails as
        // "TypeError: Failed to fetch" instead of the JSON `SyntaxError` both builds show.
        await page.route(state.query.project_url, route => route.fulfill({
            status: 200,
            contentType: 'text/plain',
            headers: {'Access-Control-Allow-Origin': '*'},
            body: 'not-a-project'
        }));
    }
    await page.goto(stateUrl(editor, state, locale), {waitUntil: 'domcontentloaded', timeout: 20000});
    if (state.page === 'addons') {
        await page.locator('[class*="settings_addon-header_"]').first().waitFor();
    } else if (state.page === 'crash') {
        // The reference build's CSS modules name DOM classes `[name]_[local]_[hash]`
        // (`webpack.config.js:98-104`; `camelCase: true` only adds camelCase *exports*, the class in
        // the document keeps the `.css` local, here `.crash-wrapper`). Wait for the wrapper and its
        // error paragraph: `.error-message` only renders for a truthy `props.errorMessage`
        // (`components/crash-message/crash-message.jsx:38-42`).
        await page.locator('[class*="crash-message_crash-wrapper_"]').waitFor();
        await page.locator('[class*="crash-message_error-message_"]').waitFor();
    } else {
        await page.locator(stage).waitFor();
        await page.locator(loader).first().waitFor({state: 'hidden'});
        if (state.page === 'player') {
            // `stage-player` and the `homepage*` states hold the studio request pending
            // (stubFeaturedStudio above), so the wells stay on screen.
            if (state.name === 'stage-player' || state.name.startsWith('homepage')) {
                await page.locator('[class*="studioview_studioview-placeholder_"]').first().waitFor();
            }
        } else {
            await page.locator('.scratchCategoryMenuItem').first().waitFor();
            await page.locator('[class*="sprite-selector-item_sprite-name_"]').first().waitFor();
            await loadWatermark(page);
        }
    }
    if (state.page === 'loading') {
        // Hold the normal FileReader callback so the real project loader remains on screen.
        await page.evaluate(() => {
            const read = FileReader.prototype.readAsArrayBuffer;
            FileReader.prototype.readAsArrayBuffer = function (file) {
                if (file.name !== 'Pixel fixture.sb3') return read.call(this, file);
            };
        });
        const chooserPromise = page.waitForEvent('filechooser');
        await page.locator('[class*="menu-bar_file-group_"] > [class*="menu-bar_menu-bar-item_"]').nth(1).click();
        await page.locator('[class*="menu-bar_menu-bar-menu_"] li').nth(1).click();
        await (await chooserPromise).setFiles({
            name: 'Pixel fixture.sb3', mimeType: 'application/x.scratch.sb3', buffer: Buffer.alloc(0)
        });
        await page.locator(loader).waitFor();
    }
    for (const step of state.steps) await applyStep(page, step);
    if (state.pointer !== 'keep') await page.mouse.move(1279, 719);
    if (state.name === 'code-sensing') await setSensingSwatches(page);
    if (state.name.startsWith('costumes-bitmap')) {
        // The bitmap toolbar changes before scratch-vm virtual-machine.js _updateBitmap finishes
        // encoding the PNG and emits its targets update. Wait for the sprite pane to use the PNG.
        const bitmapThumbnail = page.locator(`${spriteImage}[src^="data:image/png;"]`).first();
        await bitmapThumbnail.evaluate(async image => {
            image.loading = 'eager';
            await image.decode();
        });
    }
    if (state.name.startsWith('library-')) {
        // `library-item.jsx` renders the card art as an `<img loading="lazy">`; a capture taken
        // while one is still decoding draws the empty 2px border box, which moved
        // `library-extension` by up to 0.26 % between runs. Wait for every on-screen card image
        // to be complete *and* have intrinsic pixels before the shot; `decode()` alone can
        // resolve for an image the compositor has not painted yet.
        await page.evaluate(async () => {
            const images = [...document.querySelectorAll('[class*="library-item_"] img')].filter(image => {
                const card = image.closest('[class*="library-item_library-item_"]');
                const rect = card?.getBoundingClientRect();
                return rect && rect.bottom > 0 && rect.top < innerHeight && image.getAttribute('src');
            });
            for (const image of images) image.loading = 'eager';
            const failures = await Promise.race([
                Promise.all(images.map(async image => {
                    try {
                        await image.decode();
                        if (!image.complete || !image.naturalWidth) return image.currentSrc || image.src;
                        return null;
                    } catch {
                        return image.currentSrc || image.src;
                    }
                })),
                new Promise((_, reject) => setTimeout(() => reject(new Error('Library images did not finish loading')), 15000))
            ]);
            const missing = failures.filter(Boolean);
            if (missing.length) throw new Error(`Missing ${missing.length} library images, including ${missing[0]}`);
        });
    }
    await settle(page);
    await waitForStableGeometry(page);
    if (state.name.startsWith('library-')) await rerasterLibraryArt(page);
    if (state.name === 'stage-player') await waitForFeaturedStudio(page);
    if (state.page === 'loading') {
        await page.locator(loader).evaluate(element => {
            for (const animation of element.getAnimations({subtree: true})) animation.currentTime = 1499;
        });
    }
    const layout = await readLayout(page, state.masks ?? []);
    if (!layout.elements.length) throw new Error('The visible layout is empty.');
    layout.state = state.name;
    layout.profile = profile;
    layout.viewport = viewport;
    layout.locale = locale;
    layout.devicePixelRatio = deviceScaleFactor;
    layout.provenance = provenance;
    if (state.name === 'editor-code') layout.platformFonts = await platformFonts(page);
    await screenshot(page, dir, 'reference.png');
    await writeFile(join(dir, 'layout.json'), layoutJson(layout));
}

await withReference(async (editor, provenance) => {
    let failures = 0;
    let browser = await launchReferenceBrowser();
    try {
        for (const profile of names) {
            const profileDir = referenceDir(profile, provenance.source);
            await mkdir(profileDir, {recursive: true});
            const metadata = {
                ...provenance, profile, ...profiles[profile], viewport,
                browser: `Chromium ${browser.version()}`, os: platform(), osRelease: release(), arch: arch()
            };
            await writeJson(join(profileDir, 'capture.json'), metadata);
            for (const state of states) {
                const dir = join(profileDir, state.name);
                const run = () => withPage(browser, profile, page =>
                    capture(page, dir, editor, state, profile, provenance));
                try {
                    try {
                        await run();
                    } catch (error) {
                        if (browser.isConnected()) throw error;
                        console.warn(`${profile}/${state.name}: Chromium disconnected. Restarting once.`);
                        browser = await launchReferenceBrowser();
                        await run();
                    }
                    console.log(`Captured ${profile}/${state.name}`);
                } catch (error) {
                    failures++;
                    console.error(`${profile}/${state.name}: ${error.message}`);
                }
            }
        }
    } finally {
        await browser.close();
    }
    if (failures) process.exitCode = 1;
});
