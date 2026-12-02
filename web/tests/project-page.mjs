#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-only
//
// Project page (player screen) parity checks.
//
// The Rust player page is drawn on the egui canvas, so Playwright cannot query DOM
// nodes for it. Instead the app exposes the rects it just laid out through
// `window.__rustwarpProjectPage()` (filled by `crates/rw-app/src/project_page.rs`)
// and the test asserts geometry plus the *painted* text captured from Canvas2D
// (`window.__rwVerify.fillTexts`, installed by `tools/verify/helpers.mjs`).
//
// Sources for every expectation:
// - `reference/scratch-gui/src/playground/render-interface.jsx` (page order, `<title>`)
// - `reference/scratch-gui/src/components/tw-description/description.jsx` (`decorate`)
// - `reference/scratch-gui/src/components/tw-project-input/project-input.jsx`
// - `reference/scratch-gui/src/components/tw-featured-projects/featured-projects.jsx`
// - `reference/scratch-gui/src/components/tw-studioview/studioview.js`
// - `reference/scratch-gui/src/lib/tw-project-meta-fetcher-hoc.jsx`
//
// Usage (CI: .github/workflows/ci.yml "Project page parity"):
//   RUSTWARP_URL=http://127.0.0.1:5173/ node web/tests/project-page.mjs

import assert from 'node:assert/strict';
import {createRequire} from 'node:module';

const require = createRequire(import.meta.url);
const {chromium} = require(process.env.PLAYWRIGHT_MODULE ?? '../../tools/pixeldiff/node_modules/playwright');

const site = (process.env.RUSTWARP_URL ?? 'http://127.0.0.1:5173/').replace(/\/+$/, '') + '/';
const TIMEOUT = Number(process.env.PROJECT_PAGE_TIMEOUT_MS ?? 120_000);
const STUDIO_ID = '27205657';
const FEATURED_TITLES = ['Parity one', 'Parity two', 'Parity three', 'Parity four'];
const INSTRUCTIONS = 'Play me! Credit @griffpatch for the engine. See https://turbowarp.org #cool';
const CREDITS = 'Music by @Ada. Notes at https://scratch.mit.edu/users/Ada/ #credits';
const PROJECT_TITLE = 'Parity Playground';
const META = {
    id: '60917032',
    title: PROJECT_TITLE,
    project_token: 'parity-token',
    author: {id: 424242, username: 'ParityAuthor'},
    instructions: INSTRUCTIONS,
    description: CREDITS,
};
// A minimal but valid sb3 body: scratch-vm refuses a project without a stage target.
const PROJECT_JSON = JSON.stringify({
    targets: [{
        isStage: true,
        name: 'Stage',
        variables: {},
        lists: {},
        broadcasts: {},
        blocks: {},
        comments: {},
        currentCostume: 0,
        costumes: [{
            name: 'backdrop1',
            dataFormat: 'svg',
            assetId: 'cd21514d0531fdffb22204e0ec5ed84a',
            md5ext: 'cd21514d0531fdffb22204e0ec5ed84a.svg',
            rotationCenterX: 240,
            rotationCenterY: 180,
        }],
        sounds: [],
        volume: 100,
        layerOrder: 0,
        tempo: 60,
        videoTransparency: 50,
        videoState: 'on',
        textToSpeechLanguage: null,
    }],
    monitors: [],
    extensions: [],
    meta: {semver: '3.0.0', vm: '0.2.0', agent: 'parity-fixture'},
});
const FEATURED = FEATURED_TITLES.map((title, index) => ({
    id: String(7000 + index),
    title,
    username: `Featured${index}`,
}));

const GPU_ARGS = (process.env.PROJECT_PAGE_GPU_ARGS ?? process.env.SMOKE_GPU_ARGS ?? [
    '--use-angle=swiftshader',
    '--enable-unsafe-swiftshader',
    '--enable-unsafe-webgpu',
    '--enable-features=Vulkan',
    '--use-vulkan=swiftshader',
    '--use-webgpu-adapter=swiftshader',
    '--ignore-gpu-blocklist',
].join(' ')).split(/\s+/).filter(Boolean);

/**
 * Installs Canvas2D text telemetry (same idea as `tools/verify/helpers.mjs`).
 *
 * Lines are deduplicated per `text + font`, because the page repaints every frame
 * and a plain append would fill any cap with the first second of frames and lose the
 * text painted after the project metadata arrives.
 */
function installTextTelemetry() {
    const fillTexts = [];
    const seenFill = new Set();
    const seenMeasure = new Set();
    let fragments = [];
    const flushLine = () => {
        if (fragments.length === 0) return;
        const {font} = fragments[0];
        const text = fragments.sort((a, b) => a.x - b.x).map(entry => entry.text).join(' ');
        fragments = [];
        const key = `${font}\u0000${text}`;
        if (!seenFill.has(key)) {
            seenFill.add(key);
            fillTexts.push({text, font});
        }
    };
    const state = {
        get fillTexts() {
            flushLine();
            return fillTexts;
        },
        measureTexts: [],
    };
    window.__rwVerify = state;
    window.__rwResetTexts = () => {
        fragments = [];
        seenFill.clear();
        seenMeasure.clear();
        fillTexts.length = 0;
        state.measureTexts.length = 0;
    };
    const origFill = CanvasRenderingContext2D.prototype.fillText;
    CanvasRenderingContext2D.prototype.fillText = function (text, x, y, ...rest) {
        if (typeof text === 'string' && text.length > 0) {
            const canvas = this.canvas;
            const font = this.font;
            const previous = fragments.at(-1);
            if (previous && (previous.canvas !== canvas || previous.font !== font ||
                previous.y !== y || previous.x >= x)) {
                flushLine();
            }
            fragments.push({canvas, x, y, font, text});
        }
        return origFill.call(this, text, x, y, ...rest);
    };
    // The grayscale rasterizer reuses its canvas and baseline for successive tiles.
    const origRead = CanvasRenderingContext2D.prototype.getImageData;
    CanvasRenderingContext2D.prototype.getImageData = function (...args) {
        flushLine();
        return origRead.apply(this, args);
    };
    const origMeasure = CanvasRenderingContext2D.prototype.measureText;
    CanvasRenderingContext2D.prototype.measureText = function (text) {
        const metrics = origMeasure.call(this, text);
        if (typeof text === 'string' && text.length > 0) {
            const key = `${this.font}\u0000${text}`;
            if (!seenMeasure.has(key)) {
                seenMeasure.add(key);
                state.measureTexts.push({text, font: this.font, width: metrics.width});
            }
        }
        return metrics;
    };
}

const browser = await chromium.launch({
    channel: 'chromium',
    executablePath: process.env.CHROMIUM_PATH,
    headless: process.env.PROJECT_PAGE_HEADLESS !== '0',
    args: GPU_ARGS,
});

const checks = [];
function check(name, pass, details = {}, reason = null) {
    checks.push({name, pass: Boolean(pass), ...(reason ? {reason} : {}), details});
    if (!pass) console.error(`FAIL ${name}: ${reason ?? JSON.stringify(details)}`);
    return Boolean(pass);
}

try {
    const context = await browser.newContext({
        viewport: {width: 1280, height: 720},
        deviceScaleFactor: 1,
        locale: 'en-US',
        serviceWorkers: 'block',
    });
    await context.addInitScript(installTextTelemetry);
    const page = await context.newPage();
    page.setDefaultTimeout(TIMEOUT);

    const pageErrors = [];
    page.on('pageerror', error => pageErrors.push(String(error?.stack ?? error?.message ?? error)));

    // --- fixtures: keep the run independent of Scratch and of the trampoline -----------
    // scratch-gui lib/tw-project-meta-fetcher-hoc.jsx: trampoline /api/projects/<id>
    const metaRequests = [];
    await page.route('https://trampoline.turbowarp.org/api/projects/**', async route => {
        metaRequests.push(route.request().url());
        await route.fulfill({
            contentType: 'application/json',
            headers: {'access-control-allow-origin': '*'},
            body: JSON.stringify(META),
        });
    });
    // studioview.js: STUDIO_API = https://trampoline.turbowarp.org/api/studios/$id/projects
    const studioRequests = [];
    await page.route('https://trampoline.turbowarp.org/api/studios/**', async route => {
        studioRequests.push(route.request().url());
        await route.fulfill({
            contentType: 'application/json',
            headers: {'access-control-allow-origin': '*'},
            body: JSON.stringify(FEATURED),
        });
    });
    await page.route('https://projects.scratch.mit.edu/**', route => route.fulfill({
        contentType: 'application/json',
        headers: {'access-control-allow-origin': '*'},
        body: PROJECT_JSON,
    }));
    await page.route('https://assets.scratch.mit.edu/**', route => route.fulfill({
        contentType: 'image/svg+xml',
        headers: {'access-control-allow-origin': '*'},
        body: '<svg xmlns="http://www.w3.org/2000/svg" width="480" height="360"></svg>',
    }));
    // Avatars (`https://trampoline.turbowarp.org/avatars/<id>`) and thumbnails
    // (`https://trampoline.turbowarp.org/thumbnails/<id>`) are tiny PNGs.
    const PNG = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jMioAAAAASUVORK5CYII=',
        'base64',
    );
    const avatarRequests = [];
    await page.route('https://trampoline.turbowarp.org/avatars/**', route => {
        avatarRequests.push(route.request().url());
        return route.fulfill({
            contentType: 'image/png',
            headers: {'access-control-allow-origin': '*'},
            body: PNG,
        });
    });
    await page.route('https://trampoline.turbowarp.org/thumbnails/**', route => route.fulfill({
        contentType: 'image/png',
        headers: {'access-control-allow-origin': '*'},
        body: PNG,
    }));
    // Record every `window.open` so link targets can be asserted without new tabs.
    await page.addInitScript(() => {
        window.__openedUrls = [];
        const open = window.open;
        window.open = (url, ...rest) => {
            window.__openedUrls.push(String(url));
            if (String(url).startsWith('about:') || String(url).startsWith('blob:')) {
                return open(url, ...rest);
            }
            return null;
        };
    });

    const href = url => {
        const target = new URL(url, site);
        return target.href;
    };
    // turbowarp.org's project page for `<id>` is `/<id>` (web/routing.js
    // `generateRoutePath`); the CI server falls back to the shell like Cloudflare Pages.
    const playerRoute = id => `/${id}`;
    const waitForPage = async () => {
        try {
            await page.waitForFunction(() => {
                const probe = window.__rustwarpProjectPage?.();
                if (!probe) return false;
                const data = JSON.parse(probe);
                // `description` only exists once the trampoline metadata has been
                // applied, so waiting for it also waits for the Instructions text.
                return Boolean(data.stageFrame && data.projectInput && data.description && data.featured) &&
                    data.frames > 2;
            }, null, {timeout: TIMEOUT});
        } catch (error) {
            // Dump what the page actually rendered so the CI log alone is enough to
            // diagnose the failure.
            const diagnostic = await page.evaluate(() => ({
                pathname: location.pathname,
                hash: location.hash,
                hasProbe: typeof window.__rustwarpProjectPage,
                probe: window.__rustwarpProjectPage?.() ?? null,
                targets: window.vm?.runtime?.targets?.length ?? -1,
                texts: (window.__rwVerify?.fillTexts ?? []).map(entry => entry.text).slice(0, 60),
            })).catch(reason => ({evaluateFailed: String(reason)}));
            console.error('waitForPage diagnostic: ' + JSON.stringify(diagnostic));
            throw error;
        }
        return page.evaluate(() => JSON.parse(window.__rustwarpProjectPage()));
    };
    const texts = () => page.evaluate(() => window.__rwVerify.fillTexts.map(entry => entry.text));
    const openedUrls = () => page.evaluate(() => window.__openedUrls.slice());
    // A navigation (project input / featured card, `location.href = '/<id>'`) replaces
    // the document and the new one installs `window.__rustwarpProjectPage` again, so
    // probe reads just before that must not throw.
    const probeNow = () => page.evaluate(async () => {
        for (let attempt = 0; attempt < 200; attempt++) {
            if (typeof window.__rustwarpProjectPage === 'function') {
                return JSON.parse(window.__rustwarpProjectPage());
            }
            await new Promise(resolve => setTimeout(resolve, 50));
        }
        throw new Error('window.__rustwarpProjectPage was never installed');
    });

    /**
     * The whole player document scrolls as one (menu bar, stage, sections and footer
     * are all normal flow, exactly like turbowarp.org's `html, body` scroll), so the
     * featured panel sits below the 720px fold at 1280x720. Wheel over the empty gutter
     * to the left of the 480px column so the description box (which has its own
     * `overflow: auto`) does not swallow the scroll, then return the on-screen rect.
     */
    // egui animates wheel scrolling, so a rect read right after `mouse.wheel` is still
    // moving and a click at its centre misses small targets. Wait until two reads agree.
    const settleRect = async getRect => {
        let previous = await getRect();
        for (let attempt = 0; attempt < 25; attempt++) {
            await page.waitForTimeout(120);
            const next = await getRect();
            const moved = Math.abs(next[0] - previous[0]) + Math.abs(next[1] - previous[1]);
            if (moved < 0.5) return next;
            previous = next;
        }
        return previous;
    };

    const scrollToRect = async getRect => {
        let rect = await settleRect(getRect);
        for (let attempt = 0; attempt < 30; attempt++) {
            const centerY = rect[1] + rect[3] / 2;
            if (centerY > 100 && centerY < 680) return rect;
            await page.mouse.move(100, 600);
            await page.mouse.wheel(0, centerY >= 680 ? 400 : -400);
            rect = await settleRect(getRect);
        }
        throw new Error(`could not scroll into view: ${JSON.stringify(rect)}`);
    };

    /** Scrolls `getRect` into view and clicks its centre. */
    const clickRect = async getRect => {
        const rect = await scrollToRect(getRect);
        await page.mouse.click(rect[0] + rect[2] / 2, rect[1] + rect[3] / 2);
        return rect;
    };

    // =================================================================================
    // 1. Player page (`#<id>` opens the player, like render-interface.jsx isHomepage)
    // =================================================================================
    await page.goto(href(playerRoute(META.id)), {waitUntil: 'domcontentloaded', timeout: TIMEOUT});
    await page.waitForFunction(() => window.vm?.runtime?.targets?.length > 0, null, {timeout: TIMEOUT});
    const probe = await waitForPage();
    await page.waitForTimeout(200);
    const painted = await texts();

    check(
        'title/author/avatar come from project metadata',
        painted.includes(PROJECT_TITLE) &&
            painted.some(text => text.includes('ParityAuthor')) &&
            painted.some(text => /\bby\b/.test(text)) &&
            (await page.title()) === `${PROJECT_TITLE} - RustWarp`,
        {title: await page.title(), painted: painted.filter(t => /Parity|\bby\b/.test(t))},
        'render-interface.jsx:186-197 + lib/tw-project-meta-fetcher-hoc.jsx:88',
    );
    check(
        'author avatar is fetched from trampoline /avatars/<author id>',
        avatarRequests.some(url => url.includes('/avatars/424242')),
        {avatarRequests},
        'lib/tw-project-meta-fetcher-hoc.jsx:88 + components/menu-bar/user-avatar.jsx:14-22',
    );
    check(
        'metadata fetched from trampoline /api/projects/<id>',
        metaRequests.some(url => url.includes(`/api/projects/${META.id}`)),
        {metaRequests},
        'lib/tw-project-meta-fetcher-hoc.jsx:15-18',
    );

    // Instructions / Notes and Credits are painted with their upstream headings.
    check(
        'Instructions and Notes and Credits headings',
        painted.includes('Instructions') && painted.includes('Notes and Credits'),
        {painted: painted.filter(t => /Instructions|Notes/.test(t))},
        'description.jsx:50-97 (tw.home.instructions / tw.home.credit)',
    );
    check(
        'View project on Scratch link',
        painted.includes('View project on Scratch'),
        {},
        'description.jsx:44-59',
    );

    // `decorate` links: @user / #tag / https?:// (description.jsx:8-39).
    const links = probe.links.map(entry => entry.url);
    check(
        'decorate() linkifies @user, #tag and URLs',
        links.includes('https://scratch.mit.edu/users/griffpatch/') &&
            links.includes('https://scratch.mit.edu/users/Ada/') &&
            links.includes('https://turbowarp.org') &&
            links.includes('https://scratch.mit.edu/search/projects?q=cool') &&
            links.includes('https://scratch.mit.edu/search/projects?q=credits'),
        {links},
        'description.jsx:8-39',
    );

    // Clicking an `@mention` inside Instructions opens the Scratch profile
    // (description.jsx:11-18 uses a plain `<a href=...>`). Done before the featured
    // panel is expanded: loading its thumbnails makes single CI frames long enough
    // that a press/release pair can straddle two of them.
    const mention = probe.links.find(entry => entry.url.endsWith('/users/griffpatch/'));
    check('@mention link rect is inside the description box', Boolean(mention), {links: probe.links});
    if (mention) {
        const mentionUrl = 'https://scratch.mit.edu/users/griffpatch/';
        const mentionRect = async () => {
            const links = (await probeNow()).links;
            const found = links.find(entry => entry.url.endsWith('/users/griffpatch/'));
            return found ? found.rect : mention.rect;
        };
        // Sweep a few points inside the run: an inline link is only 24px tall.
        const fractions = [[0.5, 0.5], [0.5, 0.3], [0.5, 0.7], [0.3, 0.5], [0.7, 0.5]];
        let urls = [];
        let clicks = [];
        let hovered = [];
        let cursor = null;
        for (const [fx, fy] of fractions) {
            const rect = await scrollToRect(mentionRect);
            const px = rect[0] + rect[2] * fx;
            const py = rect[1] + rect[3] * fy;
            await page.mouse.move(px, py);
            await page.waitForTimeout(250);
            // eframe writes the egui cursor icon onto the canvas element, so this tells
            // us whether the inline run's hit rect was actually hit.
            cursor = await page.evaluate(() =>
                document.querySelector('#rustwarp-canvas')?.style.cursor ?? null);
            hovered = (await probeNow()).hoveredLinks;
            // No press hold: both events must be handled in one frame, because egui drops
            // a press that is released more than `max_click_duration` later.
            await page.mouse.click(px, py);
            await page.waitForTimeout(300);
            urls = await openedUrls();
            clicks = (await probeNow()).clicks;
            if (urls.includes(mentionUrl) || clicks.includes(mentionUrl)) break;
        }
        check(
            '@mention opens https://scratch.mit.edu/users/<name>/',
            urls.includes(mentionUrl) || clicks.includes(mentionUrl),
            {mention, urls, clicks, hovered, cursor},
            'description.jsx:11-18',
        );
    }

    // `FeaturedProjects` starts collapsed behind the "Click to view featured projects."
    // opener (featured-projects.jsx:19-22,52-70); clicking it mounts StudioView, which
    // then loads the first studio page.
    check(
        'featured projects start collapsed behind the opener',
        painted.includes('Click to view featured projects.') && probe.cards.length === 0,
        {painted: painted.filter(t => /featured/i.test(t))},
        'featured-projects.jsx:52-70 (tw.viewFeaturedProjects)',
    );
    try {
        // CI can miss the click while egui is still processing the scroll. Retry
        // only while the opener is collapsed, before waiting for the studio feed.
        for (let attempt = 0; attempt < 3; attempt++) {
            const rect = await scrollToRect(async () => (await probeNow()).featured);
            if (rect[3] > probe.featured[3]) break;
            const x = rect[0] + rect[2] / 2;
            const y = rect[1] + rect[3] / 2;
            await page.mouse.move(x, y);
            try {
                await page.waitForFunction(
                    () => document.querySelector('#rustwarp-canvas')?.style.cursor === 'pointer',
                    null, {timeout: 3000},
                );
                await page.mouse.click(x, y);
                await page.waitForFunction(collapsedHeight => {
                    const data = JSON.parse(window.__rustwarpProjectPage());
                    return data.featured?.[3] > collapsedHeight;
                }, probe.featured[3], {timeout: 3000});
                break;
            } catch (error) {
                if (error.name !== 'TimeoutError' || attempt === 2) throw error;
            }
        }
        await page.waitForFunction(() => {
            const data = JSON.parse(window.__rustwarpProjectPage());
            return data.cards.length > 0;
        }, null, {timeout: TIMEOUT});
    } catch (error) {
        const diagnostic = await page.evaluate(() => ({
            probe: window.__rustwarpProjectPage?.() ?? null,
            texts: (window.__rwVerify?.fillTexts ?? []).map(entry => entry.text).slice(-40),
        })).catch(reason => ({evaluateFailed: String(reason)}));
        console.error('featured opener diagnostic: ' + JSON.stringify({diagnostic, studioRequests}));
        throw error;
    }
    const expanded = await page.evaluate(() => JSON.parse(window.__rustwarpProjectPage()));
    // Telemetry dedupes per line+font, so waiting two frames is enough to see the
    // studio view's title/author runs.
    await page.waitForTimeout(600);
    const paintedOpened = await texts();

    // Project input geometry: under the stage, 480px column, `.input { font-size: 23px }`.
    const {stageFrame, projectInput, intro, featured, footerTop} = probe;
    const cards = expanded.cards;
    check(
        'project input sits directly under the stage in the 480px column',
        projectInput[0] === stageFrame[0] &&
            Math.abs(projectInput[2] - stageFrame[2]) < 2 &&
            projectInput[1] >= stageFrame[1] + stageFrame[3] &&
            intro[1] > projectInput[1] &&
            featured[1] > intro[1] &&
            footerTop > featured[1] + featured[3],
        {stageFrame, projectInput, intro, featured, footerTop},
        'render-interface.jsx:210-260 (.center width = max(480, stage) + 2)',
    );

    // The document scrolls as one: the menu bar is not sticky (`.menu` has no
    // `position`, components/menu-bar/menu-bar.css:1-36), so it leaves the viewport
    // together with the stage. One scroll area reaches both the menu bar and the footer.
    // egui smooths each wheel notch over several frames, so one large delta can land
    // well short of the requested distance. Wheel in steps and wait for the stage to
    // stop moving rather than assuming the whole delta arrived in 400 ms.
    // down: scroll until the stage is off the top (the probe stops reporting it).
    // up: scroll until the stage is back on screen below the menu bar.
    const wheelUntil = async (direction, done) => {
        for (let attempt = 0; attempt < 40; attempt++) {
            const p = await probeNow();
            if (done(p)) return p;
            await page.mouse.move(100, 600);
            await page.mouse.wheel(0, direction * 400);
            await page.waitForTimeout(120);
        }
        return probeNow();
    };
    const atTop = p => p.stageFrame !== null && p.stageFrame[1] > 0;
    const gone = p => p.stageFrame === null;
    const menuPhotos = [];
    for (const target of [0, 1200]) {
        const p = await wheelUntil(target === 0 ? -1 : 1, target === 0 ? atTop : gone);
        menuPhotos.push({scroll: target, stageFrame: p.stageFrame});
    }
    check(
        'the whole document scrolls as one (stage leaves the viewport, menu bar is not sticky)',
        // Scrolling the document by 1200px moves the stage off the top of the viewport
        // (the probe stops reporting a rect once it is not visible). An inner scroll area
        // below the stage would have kept the stage pinned, so this is the difference.
        menuPhotos[0].stageFrame !== null &&
            menuPhotos[0].stageFrame[1] > 0 &&
            menuPhotos[1].stageFrame === null,
        {menuPhotos},
        'playground/interface.css:46-63 (no position: fixed/sticky on .menu or .center)',
    );

    // The document is as tall as its content, not as tall as the window: TurboWarp's
    // `html, body` are content-sized (`playground/interface.css:46-63`), so growing the
    // viewport must not add scrollable space below the footer. RustWarp used to
    // allocate the document height through the vertical egui layout, which wrapped the
    // oversize child into a new column and grew `min_size` with the viewport (measured:
    // document height ~ 1448 + windowHeight / 2, so the page scrolled far past the text).
    await page.mouse.move(100, 600);
    await page.mouse.wheel(0, -100000);
    await page.waitForTimeout(600);
    const shortDocument = (await probeNow()).documentBottom;
    const originalViewport = page.viewportSize();
    const documentBottoms = [];
    for (const height of [720, 900, 1400]) {
        await page.setViewportSize({width: originalViewport.width, height});
        await page.waitForTimeout(500);
        documentBottoms.push({height, bottom: (await probeNow()).documentBottom});
    }
    await page.setViewportSize(originalViewport);
    await page.waitForTimeout(500);
    check(
        'player document height follows the content, not the window height',
        typeof shortDocument === 'number' &&
            documentBottoms.every(entry => Math.abs(entry.bottom - shortDocument) < 1.5),
        {shortDocument, documentBottoms},
        'playground/interface.css:46-63 (html, body are content-sized)',
    );
    const inputFonts = await page.evaluate(() => window.__rwVerify.measureTexts
        .filter(entry => entry.text.startsWith('https://scratch.mit.edu/projects/'))
        .map(entry => entry.font));
    check(
        'project input renders https://scratch.mit.edu/projects/<id> at 23px',
        inputFonts.some(font => /23px/.test(font)),
        {inputFonts},
        'project-input.css:4-10 (.input { font-size: 23px; line-height: 32px })',
    );

    // =================================================================================
    // 2. Featured projects (tw-featured-projects + tw-studioview)
    // =================================================================================
    check(
        'featured projects request the TurboWarp studio 27205657',
        studioRequests.some(url => url.includes(`/api/studios/${STUDIO_ID}/projects`)),
        {studioRequests},
        'render-interface.jsx:295-297 (studio="27205657") + studioview.js:300',
    );
    check(
        'featured project cards use the studioview layout (144x108 thumb, 3px pad)',
        cards.length === FEATURED.length &&
            cards.every(({rect}) => Math.round(rect[2]) === 150 && Math.round(rect[3]) === 154),
        {cards},
        'studioview.css:65-73 (.studioview-project { width: 144px; padding: 3px }), :108-112',
    );
    check(
        'featured card titles and authors are painted',
        FEATURED_TITLES.every(title => paintedOpened.includes(title)) &&
            paintedOpened.some(text => text.startsWith('by Featured')),
        {painted: paintedOpened.filter(t => /Parity|Featured/.test(t))},
        'studioview.js:167-172 + studioview.jsx:20-25',
    );

    // =================================================================================
    // 3. Clicking a card loads that project (featured-projects.jsx:43-45 -> setProjectId)
    // =================================================================================
    const before = await page.evaluate(() => location.pathname);
    const card = await clickRect(async () => {
        const live = (await probeNow()).cards;
        return live.length > 1 ? live[1].rect : cards[1].rect;
    });
    await page.waitForFunction(
        previous => location.pathname !== previous || window.vm?.runtime?.projectId === '7001',
        before,
        {timeout: TIMEOUT},
    );
    // The card navigates to `/7001` as a new document (TurboWarp's wildcard
    // `location.href`), so wait for that document's player page.
    let cardLoadedNewDocument = false;
    try {
        await page.waitForFunction(
            () => typeof window.__rustwarpProjectPage === 'function' &&
                location.pathname === '/7001',
            null,
            {timeout: TIMEOUT},
        );
        cardLoadedNewDocument = true;
    } catch {
        // fall back to the in-place load path below
    }
    check(
        'clicking a featured card opens /<id> as a new document',
        cardLoadedNewDocument,
        {
            pathname: await page.evaluate(() => location.pathname),
            projectId: await page.evaluate(() => window.vm?.runtime?.projectId ?? null),
        },
        'studioview.js:147-160 + featured-projects.jsx:43-45 + tw-navigation-utils.js:5-11',
    );
    await page.waitForFunction(() => window.vm?.runtime?.targets?.length > 0, null, {timeout: TIMEOUT});
    await waitForPage();

    // =================================================================================
    // 4. Project input: paste a URL and press Enter -> new document at `/<id>`
    // =================================================================================
    // `setProjectId` under the wildcard router does `location.href = '/<id>'`
    // (`lib/tw-navigation-utils.js:5-11`), so TurboWarp loads a *new document*:
    // measured history is `[/, /<id>]` and the old page is gone. The Rust player page
    // forwards Enter to the host (`tw.openProjectRoute`), so assert the same thing.
    const historyBefore = await page.evaluate(() => history.length);
    let typedLoaded = false;
    for (let attempt = 0; attempt < 3 && !typedLoaded; attempt++) {
        await clickRect(async () => (await probeNow()).projectInput);
        await page.waitForTimeout(250);
        await page.keyboard.press('ControlOrMeta+A');
        await page.keyboard.type('https://scratch.mit.edu/projects/123456789/');
        await page.keyboard.press('Enter');
        try {
            // Wait for the navigation, not for an in-place load: the document that
            // replaces this one installs the probe hook again from scratch.
            await page.waitForFunction(
                () => typeof window.__rustwarpProjectPage === 'function' &&
                    location.pathname.includes('123456789'),
                null,
                {timeout: 20000},
            );
            typedLoaded = true;
        } catch {
            // The click may have landed before the input took focus; try again.
        }
    }
    if (!typedLoaded) {
        const diagnostic = await page.evaluate(() => ({
            pathname: location.pathname,
            probe: window.__rustwarpProjectPage?.() ?? null,
        })).catch(reason => ({evaluateFailed: String(reason)}));
        console.error('project input diagnostic: ' + JSON.stringify(diagnostic));
    }
    const historyAfter = await page.evaluate(() => history.length);
    check(
        'typing a Scratch URL + Enter opens a new document at /<id>',
        typedLoaded &&
            (await page.evaluate(() => location.pathname)) === '/123456789' &&
            historyAfter === historyBefore + 1,
        {
            pathname: await page.evaluate(() => location.pathname),
            historyBefore,
            historyAfter,
        },
        'project-input.jsx:65-90 (blur -> setProjectId) + tw-navigation-utils.js:5-11 (location.href)',
    );
    await page.waitForFunction(() => window.vm?.runtime?.targets?.length > 0, null, {timeout: TIMEOUT});

    // =================================================================================
    // 5. See Inside: player -> editor -> player (menu-bar tw-see-inside.jsx)
    // =================================================================================
    await page.goto(href(playerRoute(META.id)), {waitUntil: 'domcontentloaded', timeout: TIMEOUT});
    const playerProbe = await waitForPage();
    check(
        'player page exposes the See inside / See Project Page button',
        Array.isArray(playerProbe.toggleButton),
        {toggleButton: playerProbe.toggleButton},
        'components/menu-bar/tw-see-inside.jsx:18-35',
    );
    const clickToggle = async () => {
        const rect = (await waitForPage()).toggleButton;
        await page.mouse.click(rect[0] + rect[2] / 2, rect[1] + rect[3] / 2);
    };
    await clickToggle();
    await page.waitForFunction(() => {
        // `WildcardRouter.generateURL`: player -> `/`, editor -> `/<id>/editor`.
        return !/^\/\d+\/?$/.test(location.pathname);
    }, null, {timeout: TIMEOUT});
    await page.waitForFunction(() => {
        const probe = window.__rustwarpProjectPage?.();
        if (!probe) return false;
        const data = JSON.parse(probe);
        // The editor does not draw the project page, so every player rect is null.
        return data.featured === null && data.projectInput === null;
    }, null, {timeout: TIMEOUT});
    const editorState = await page.evaluate(() => {
        const probe = window.__rustwarpProjectPage?.();
        return {
            pathname: location.pathname,
            canvasVisible: document.querySelector('#rustwarp-canvas')?.offsetWidth > 0,
            stageVisible: document.querySelector('#stage')?.offsetWidth > 0,
            probe: probe ? JSON.parse(probe) : null,
        };
    });
    check(
        'See Inside switches the player page into the editor',
        editorState.canvasVisible &&
            editorState.stageVisible &&
            editorState.probe?.stageFrame === null &&
            editorState.probe?.featured === null,
        editorState,
        'components/menu-bar/tw-see-inside.jsx:18-35 -> mode.setIsPlayerOnly(false)',
    );
    // Back to the player page from the editor: the same menu-bar slot now reads
    // "See Project Page" (components/menu-bar/community-button.jsx:18-35).
    const [tx, ty, tw, th] = editorState.probe.toggleButton;
    await page.mouse.click(tx + tw / 2, ty + th / 2);
    await page.waitForFunction(
        id => location.pathname === `/${id}` || location.pathname === `/${id}/`,
        META.id,
        {timeout: TIMEOUT},
    );
    const backToPlayer = await waitForPage();
    check(
        'the editor returns to the player page with input / description / featured drawn',
        Array.isArray(backToPlayer.projectInput) && Array.isArray(backToPlayer.featured),
        {backToPlayer},
        'components/menu-bar/community-button.jsx:18-35 -> mode.setIsPlayerOnly(true)',
    );

    // =================================================================================
    // 6. Unshared (404) and legal (451) project states
    // =================================================================================
    for (const status of [404, 451]) {
        const ctx = await browser.newContext({
            viewport: {width: 1280, height: 720},
            deviceScaleFactor: 1,
            locale: 'en-US',
            serviceWorkers: 'block',
        });
        await ctx.addInitScript(installTextTelemetry);
        const errPage = await ctx.newPage();
        errPage.setDefaultTimeout(TIMEOUT);
        await errPage.route('https://trampoline.turbowarp.org/api/projects/**', route =>
            route.fulfill({
                status,
                contentType: 'application/json',
                headers: {'access-control-allow-origin': '*'},
                body: status === 451 ? JSON.stringify({url: 'https://scratch.mit.edu/legal'}) : '{}',
            }));
        await errPage.route('https://trampoline.turbowarp.xyz/**', route =>
            route.fulfill({
                status,
                contentType: 'application/json',
                headers: {'access-control-allow-origin': '*'},
                body: '{}',
            }));
        await errPage.goto(href(playerRoute(META.id)), {waitUntil: 'domcontentloaded', timeout: TIMEOUT});
        await errPage.waitForTimeout(2500);
        const errTexts = await errPage.evaluate(() =>
            window.__rwVerify.fillTexts.map(entry => entry.text));
        const errProbe = await errPage.evaluate(() => {
            const probe = window.__rustwarpProjectPage?.();
            return {
                probe: probe ? JSON.parse(probe) : null,
                canvas: document.querySelector('#rustwarp-canvas')?.offsetWidth ?? 0,
            };
        });
        if (status === 404) {
            check(
                'HTTP 404 shows the unshared project notice',
                errTexts.some(text => text.includes('unshared')) &&
                    errTexts.some(text => text.includes('Learn more about unshared projects')),
                {errTexts},
                'components/tw-project-load-error/project-load-error.jsx (tw.unshared3.1)',
            );
        } else {
            check(
                'HTTP 451 shows the legal/copyright notice',
                errTexts.some(text => /copyright claim/i.test(text)),
                {errTexts},
                'components/tw-project-load-error/project-load-error.jsx (tw.legalReason.title)',
            );
        }
        // TurboWarp keeps showing the *requested* id in the project input and drops the
        // stage header (controls) entirely: `.center` contains `.wrapper` + the page
        // sections, so the input sits below the error panel at `…/projects/<id>`.
        check(
            `HTTP ${status} keeps the requested project id in the input`,
            errTexts.some(text => text === `https://scratch.mit.edu/projects/${META.id}`),
            {errTexts: errTexts.filter(text => text.includes('scratch.mit.edu/projects'))},
            'project-input.jsx:93-95 (value = PROJECT_BASE + projectState.projectId)',
        );
        check(
            `HTTP ${status} draws the panel in the stage's slot instead of the stage`,
            // `containers/gui.jsx:79-91` replaces the stage GUI (stage header + stage) with
            // the error surface, so no stage frame is recorded while the panel is up. The
            // menu bar and its See inside button stay, exactly like turbowarp.org.
            errProbe.probe !== null && errProbe.probe.stageFrame === null,
            errProbe,
            'containers/gui.jsx:79-91 (the whole GUI is replaced by the error surface)',
        );
        await ctx.close();
    }

    // =================================================================================
    // 7. Embed mode: only the stage + controls (playground/embed.jsx)
    // =================================================================================
    const embedCtx = await browser.newContext({
        viewport: {width: 640, height: 480},
        deviceScaleFactor: 1,
        locale: 'en-US',
        serviceWorkers: 'block',
    });
    const embed = await embedCtx.newPage();
    embed.setDefaultTimeout(TIMEOUT);
    await embed.route('https://trampoline.turbowarp.org/api/projects/**', route => route.fulfill({
        contentType: 'application/json',
        headers: {'access-control-allow-origin': '*'},
        body: JSON.stringify(META),
    }));
    await embed.route('https://projects.scratch.mit.edu/**', route => route.fulfill({
        contentType: 'application/json',
        headers: {'access-control-allow-origin': '*'},
        body: PROJECT_JSON,
    }));
    await embed.addInitScript(installTextTelemetry);
    await embed.goto(href(`${playerRoute(META.id)}/embed`), {waitUntil: 'domcontentloaded', timeout: TIMEOUT});
    await embed.waitForFunction(() => window.vm?.runtime?.targets?.length > 0, null, {timeout: TIMEOUT});
    await embed.waitForTimeout(1200);
    const embedTexts = await embed.evaluate(() => window.__rwVerify.fillTexts.map(entry => entry.text));
    check(
        'embed mode draws no project page sections (no input / description / footer)',
        !embedTexts.some(text => text.includes('https://scratch.mit.edu/projects/')) &&
            !embedTexts.some(text => text === 'Instructions') &&
            !embedTexts.some(text => /not affiliated with Scratch/.test(text)),
        {embedTexts},
        'playground/embed.jsx:70-120 (embed renders only the stage)',
    );
    await embedCtx.close();

    // =================================================================================
    // 8. Fullscreen mode: stage fills the window, no page sections
    // =================================================================================
    const fsCtx = await browser.newContext({
        viewport: {width: 1280, height: 720},
        deviceScaleFactor: 1,
        locale: 'en-US',
        serviceWorkers: 'block',
    });
    await fsCtx.addInitScript(installTextTelemetry);
    const fullscreen = await fsCtx.newPage();
    fullscreen.setDefaultTimeout(TIMEOUT);
    await fullscreen.route('https://trampoline.turbowarp.org/api/projects/**', route => route.fulfill({
        contentType: 'application/json',
        headers: {'access-control-allow-origin': '*'},
        body: JSON.stringify(META),
    }));
    await fullscreen.route('https://projects.scratch.mit.edu/**', route => route.fulfill({
        contentType: 'application/json',
        headers: {'access-control-allow-origin': '*'},
        body: PROJECT_JSON,
    }));
    await fullscreen.goto(href(`${playerRoute(META.id)}/fullscreen`), {waitUntil: 'domcontentloaded', timeout: TIMEOUT});
    await fullscreen.waitForFunction(() => window.vm?.runtime?.targets?.length > 0, null, {timeout: TIMEOUT});
    await fullscreen.waitForTimeout(1500);
    const fsTexts = await fullscreen.evaluate(() => window.__rwVerify.fillTexts.map(entry => entry.text));
    check(
        'fullscreen mode hides the project page sections',
        !fsTexts.some(text => text === 'Instructions') &&
            !fsTexts.some(text => /not affiliated with Scratch/.test(text)),
        {fsTexts: fsTexts.slice(0, 40)},
        'playground/fullscreen.jsx (fullscreen renders only the stage)',
    );
    await fsCtx.close();

    check('no page errors', pageErrors.length === 0, {pageErrors});
    await context.close();
} finally {
    await browser.close();
}

const failed = checks.filter(entry => !entry.pass);
console.log(JSON.stringify({checks, failed: failed.length}, null, 2));
if (failed.length > 0) {
    console.error(`${failed.length}/${checks.length} project page checks failed`);
    process.exit(1);
}
console.log(`${checks.length}/${checks.length} project page checks passed`);
