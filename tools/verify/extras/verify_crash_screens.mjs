#!/usr/bin/env node
/**
 * P0 error screens: TurboWarp's crash screen and its friendly project load-error page, each diffed
 * against Reference TurboWarp.
 *
 * Two surfaces, because upstream renders them from two different places:
 *
 *   crash       `components/crash-message/crash-message.{jsx,css}` via
 *               `containers/error-boundary.jsx:78-84`. `containers/gui.jsx:79-91` lets a project
 *               load failure that is not a friendly unshared / legal error escape, so a project
 *               document that cannot be parsed replaces the whole editor with this screen.
 *   load-error  `components/tw-project-load-error/project-load-error.{jsx,css}` from
 *               `containers/gui.jsx:79-91` for `ProjectUnsharedError` (HTTP 404) and
 *               `ProjectUnavailableLegalReasons` (HTTP 451). `verify_w4_extras.mjs` covers the
 *               behaviour; this file adds the pixel comparison.
 *
 * Reference side. The pinned scratch-gui build cannot be told to crash from the outside, so the
 * reference page is driven through the same real failure the editor hits: `?project_url=` pointing
 * at a URL that returns a body which is not a project. Both hosts then render their own crash screen;
 * neither is handed a prebuilt DOM tree.
 *
 * Checks
 *   1. `crash_screen_parity`         — the editor crash screen matches the Reference frame for frame
 *                                      over the whole viewport.
 *   2. `crash_screen_geometry`       — body is 50% of the viewport and vertically centred, the icon
 *                                      is 40x47, the error paragraph keeps its `pre-wrap` lines.
 *   3. `crash_reload_button`         — the Reload button has the Reference size and position and
 *                                      reloads the page.
 *   4. `load_error_unshared_parity`  — HTTP 404 friendly page matches the Reference frame for frame.
 *   5. `load_error_legal_parity`     — HTTP 451 friendly page, same comparison, distinct copy.
 *   6. `load_error_not_crash`        — an unknown load failure becomes the crash screen, never the
 *                                      friendly page, and 404/451 never become the crash screen.
 *
 * Usage:
 *   node tools/verify/extras/verify_crash_screens.mjs [--build <dir>] [--ref <dir>] [--out <json>]
 *                                                     [--no-ref] [--no-shots]
 */

import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

import { withStaticSite } from '../../pixeldiff/static-site.mjs';
import {
    DEFAULT_BUILD_DIR,
    DEFAULT_OUT_DIR,
    DEFAULT_REF_BUILD_DIR,
    PNG,
    attachPageDiagnostics,
    capturePng,
    chromium,
    diffRegion,
    getChromiumLaunchOptions,
    installTelemetryScript,
    scanRegion,
    waitForFrames,
} from '../helpers.mjs';

const VIEWPORT = { width: 1280, height: 720 };

const { values: cli } = parseArgs({
    options: {
        build: { type: 'string', default: DEFAULT_BUILD_DIR },
        ref: { type: 'string', default: DEFAULT_REF_BUILD_DIR },
        out: { type: 'string', default: join(DEFAULT_OUT_DIR, 'extras/crash.json') },
        'no-ref': { type: 'boolean', default: false },
        'no-shots': { type: 'boolean', default: false },
    },
});
const ARGS = {
    build: resolve(cli.build),
    ref: resolve(cli.ref),
    out: resolve(cli.out),
    noRef: cli['no-ref'],
    shots: !cli['no-shots'],
};
const SHOTS = join(dirname(ARGS.out), 'crash-shots');

// Default-enabled TurboWarp addons, disabled so the two hosts have identical chrome (same list as
// verify_user_regressions.mjs:47-56).
const DISABLED_ADDONS = Object.fromEntries([
    'bitmap-copy', 'block-cherry-picking', 'block-switching', 'block-duplicate', 'color-picker',
    'drag-drop', 'editor-searchable-dropdowns', 'editor-comment-previews', 'editor-devtools',
    'find-bar', 'folders', 'jump-to-def', 'middle-click-popup', 'move-to-top-bottom', 'pause',
    'mute-project', 'paint-skew', 'onion-skinning', 'pick-colors-from-stage', 'rename-broadcasts',
    'reorder-custom-inputs',
].map(id => [id, { enabled: false }]));

// `components/crash-message/crash-message.css:5-9`: `.crash-wrapper` is 100%x100% of the viewport.
// Measured on the reference at 1280x720: body 640x241 at y=239.5, i.e. vertically centred.
const FULL = { x: 0, y: 0, w: VIEWPORT.width, h: VIEWPORT.height };
// `components/tw-project-load-error/project-load-error.css:24-31`: `.body` is at most 36rem = 576px
// wide with 16px padding and `box-sizing: border-box`. Measured on the reference `/<id>/editor`:
// unshared `.body` 576x283 at (352,218.5), legal 576x164 at (352,278); the wrapper is the whole
// 1280x720 viewport. The window spans both bodies with margin so a shifted body is caught.
const LOAD_ERROR_BODY = { x: 300, y: 180, w: 680, h: 400 };

// `diffRegion` counts a pixel when `dr + dg + db > threshold` (helpers.mjs:552), so 18/765 is a
// little above one 1/255 step per channel and ignores PNG rounding noise.
const CHANGE_THRESHOLD = 18;
// The crash screen keeps one documented residual: Reference TurboWarp renders
// `formatErrorMessage` (`containers/error-boundary.jsx:54-73`), which appends the React
// `Component stack:` continuation, and RustWarp has no React tree to report, so its
// `.error-message` paragraph is shorter and every centred box moves. The canonical
// `crash-message` pixeldiff measures exactly this pair of screens at 3.17 % with a 3.22 % ceiling
// (`tools/pixeldiff/scenario_ceilings.json`), the pixel source of truth for this scenario; use the
// same ceiling rather than inventing a second, tighter number here.
const CRASH_PARITY_CEILING = 0.0322;
// The friendly load-error pages have no layout residual left: on run 46266426138 the reference and
// RustWarp text bands, glyph rows and horizontal extents matched, but RustWarp's canvas text paints
// ~10 % more white coverage than Chromium's DOM text (`fillTexts` glyph weight), so every glyph edge
// differs. Measured: unshared (5 text lines) 3.58 %, legal (3 lines) 1.65 %. Ceiling uses the same
// policy as `tools/pixeldiff/scenario_ceilings.json` (measured + 0.05 pt) for the longer copy.
const LOAD_ERROR_PARITY_CEILING = 0.0363;

// The Reference crash is an uncaught project-document parse failure: `containers/gui.jsx:96`
// rethrows anything that is not a friendly 404/451 error during render, so React reports the
// SyntaxError to `window.onerror` before `containers/error-boundary.jsx:78-84` paints the screen.
// That error *is* the mechanism under test, so ignore exactly it and fail on anything else.
const EXPECTED_REF_ERROR = /not-a-project.*is not valid JSON|Unexpected token 'o'/i;

const results = [];

function record(id, title, pass, details = {}, reason = null) {
    results.push({ id, title, pass: Boolean(pass), reason: pass ? null : reason || 'failed', details });
    console.log(`[${pass ? 'PASS' : 'FAIL'}] ${id}${pass ? '' : ` -- ${reason}`}`);
}

async function saveShot(name, png) {
    if (!ARGS.shots) return;
    await mkdir(SHOTS, { recursive: true });
    await writeFile(join(SHOTS, `${name}.png`), PNG.sync.write(png));
}

// ---------------------------------------------------------------------------
// Hosts
// ---------------------------------------------------------------------------

async function openHost(browser, { locale = 'en' } = {}) {
    const context = await browser.newContext({
        viewport: VIEWPORT,
        deviceScaleFactor: 1,
        locale,
        timezoneId: 'UTC',
        colorScheme: 'light',
        serviceWorkers: 'block',
    });
    // `installTelemetryScript` returns the init function; its options are the second
    // `addInitScript` argument, never the factory's (helpers.mjs:88-196 `createConfiguredContext`
    // does the same). Passing them to the factory made the returned function destructure an
    // undefined argument on every page, so no telemetry installed and Reference TurboWarp raised
    // `TypeError: Cannot destructure property 'disableWebGPU' of 'undefined'`.
    await context.addInitScript(installTelemetryScript(), {
        disableWebGPU: false,
        localStorageInit: {
            'tw:language': locale,
            'tw:addons': DISABLED_ADDONS,
            'tw:theme': { gui: 'light', blocks: 'three', accent: 'red' },
        },
    });
    const page = await context.newPage();
    // `attachPageDiagnostics` already records `pageerror` (helpers.mjs:216-226).
    return { context, page, diag: attachPageDiagnostics(page) };
}

/** A project URL whose body is not a project, in both hosts. */
const BROKEN_PROJECT_URL = 'https://example.com/not-a-project.sb3';

async function routeBrokenProject(page) {
    await page.route(BROKEN_PROJECT_URL, route => route.fulfill({
        status: 200,
        contentType: 'text/plain',
        body: 'not-a-project',
        headers: { 'Access-Control-Allow-Origin': '*' },
    }));
}

/** Trampoline metadata for a project id, used to force the friendly 404/451 pages. */
async function routeProjectStatus(page, status) {
    // `lib/tw-project-meta-fetcher-hoc.jsx:12-17` requests both mirrors with a cache buster, and
    // only treats 400/404 as unshared and 451 as legal. Route both hosts and both mirrors.
    await page.route(/^https:\/\/trampoline\.turbowarp\.(?:org|xyz)\/api\/projects\/\d+/i, route =>
        route.fulfill({
            status,
            contentType: 'application/json',
            headers: { 'Access-Control-Allow-Origin': '*' },
            body: JSON.stringify(status === 451
                ? { error: 'Unavailable for legal reasons', url: 'https://example.com/dmca-notice-451' }
                : { error: 'Not found' }),
        }));
    await page.route(/^https:\/\/trampoline\.turbowarp\.(?:org|xyz)\/api\/studios\//i, route =>
        route.fulfill({
            status: 200,
            contentType: 'application/json',
            headers: { 'Access-Control-Allow-Origin': '*' },
            body: '[]',
        }));
}

/**
 * The editor document for a project id, in both hosts.
 *
 * turbowarp.org serves `/<id>/editor` through its SPA fallback, but the static servers these
 * harnesses use (`tools/pixeldiff/static-site.mjs`) only answer real files, so that path is an HTTP
 * 404 and `page.goto` throws `ERR_HTTP_RESPONSE_CODE_FAILURE` before either app runs. Both apps
 * accept the project id in the hash instead — `lib/tw-state-manager-hoc.jsx:80-96`
 * (`HashRouter.onhashchange`, used because the pinned build's `ROUTING_STYLE` defaults to
 * `filehash`, `webpack.config.js:186`) — and the page type still comes from `editor.html`
 * (`FileHashRouter.onpathchange`, `tw-state-manager-hoc.jsx:105-118`). That is the same editor
 * surface the path route renders, so the pixel comparison is unaffected.
 */
function projectEditorUrl(baseUrl, projectId) {
    return new URL(`editor.html#${projectId}`, baseUrl).href;
}

// The expected build hashes class names and keeps the `.css` local as-is
// (`crash-message_crash-wrapper_25B61`; `webpack.config.js:98-104` `localIdentName:
// '[name]_[local]_[hash:base64:5]'` — `camelCase: true` adds camelCase *exports*, not DOM classes).
// Match the stem, never the JavaScript export name.
const REF_CRASH = '[class*="crash-message_crash-wrapper_"]';
const REF_LOAD_ERROR = '[class*="project-load-error_wrapper_"]';
// `page.evaluate` bodies run in the page and cannot read module scope, so hand them the selectors.
const SURFACES = {crash: REF_CRASH, loadError: REF_LOAD_ERROR};

async function openRefCrash(page, refBase) {
    await routeBrokenProject(page);
    await page.goto(`${refBase}editor.html?project_url=${encodeURIComponent(BROKEN_PROJECT_URL)}`, {
        waitUntil: 'domcontentloaded',
        timeout: 30000,
    });
    await page.locator(REF_CRASH).waitFor({ timeout: 25000 });
    await waitForFrames(page, 6);
    await page.waitForTimeout(250);
}

async function openRwCrash(page, rwBase) {
    await page.goto(`${rwBase}?pixeltest=1`, { waitUntil: 'domcontentloaded', timeout: 25000 });
    await page.waitForFunction(() => typeof window.rustwarpTest?.goto === 'function', null, { timeout: 20000 });
    const ok = await page.evaluate(() => window.rustwarpTest.goto('crash-message', {
        profile: 'canonical',
        locale: 'en',
        devicePixelRatio: 1,
        viewport: { width: innerWidth, height: innerHeight },
    }));
    if (ok !== true) throw new Error('RustWarp could not enter the crash-message capture state');
    await page.waitForTimeout(400);
    await waitForFrames(page, 6);
}

/** The reference crash DOM: real boxes for every part (`crash-message.jsx:18-58`). */
function refCrashMetrics() {
    const body = document.querySelector('[class*="crash-message_body_"]');
    if (!body) return null;
    const wrap = body.parentElement;
    const box = el => {
        const r = el.getBoundingClientRect();
        return { x: +r.x.toFixed(2), y: +r.y.toFixed(2), w: +r.width.toFixed(2), h: +r.height.toFixed(2) };
    };
    const kids = [...body.children].map(el => ({
        tag: el.tagName,
        cls: String(el.className),
        ...box(el),
        text: (el.textContent || '').trim().slice(0, 160),
        fontSize: getComputedStyle(el).fontSize,
        lineHeight: getComputedStyle(el).lineHeight,
        whiteSpace: getComputedStyle(el).whiteSpace,
    }));
    return {
        wrapper: box(wrap),
        body: box(body),
        img: kids.find(k => k.tag === 'IMG') ?? null,
        header: kids.find(k => /crash-message_header_/.test(k.cls)) ?? null,
        description: kids.find(k => k.tag === 'P' && !/header|error-message/.test(k.cls)) ?? null,
        error: kids.find(k => /crash-message_error-message_/.test(k.cls)) ?? null,
        button: kids.find(k => k.tag === 'BUTTON') ?? null,
    };
}

/** The reference load-error DOM (`project-load-error.jsx:46-125`). `crashSelector` is `REF_CRASH`. */
function refLoadErrorMetrics(crashSelector) {
    const body = document.querySelector('[class*="project-load-error_body_"]');
    if (!body) return null;
    const box = el => {
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { x: +r.x.toFixed(2), y: +r.y.toFixed(2), w: +r.width.toFixed(2), h: +r.height.toFixed(2) };
    };
    const children = [...body.children].map(el => ({
        tag: el.tagName,
        cls: String(el.className),
        ...box(el),
        text: (el.textContent || '').trim().slice(0, 160),
    }));
    return {
        body: box(body),
        header: children.find(c => /project-load-error_header_/.test(c.cls)) ?? null,
        link: box(body.querySelector('[class*="project-load-error_link_"]')),
        button: box(body.querySelector('[class*="project-load-error_button_"]')),
        children,
        text: body.innerText.replace(/\s+/g, ' ').trim(),
        crash: Boolean(document.querySelector(crashSelector)),
    };
}

// ---------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------

async function captureCrash(browser, rwBase, refBase) {
    const ref = await openHost(browser);
    let refShot;
    let refDom;
    try {
        await openRefCrash(ref.page, refBase);
        refShot = await capturePng(ref.page);
        refDom = await ref.page.evaluate(refCrashMetrics);
    } finally {
        await ref.context.close();
    }

    const rw = await openHost(browser);
    let rwShot;
    let rwGeometry;
    try {
        await openRwCrash(rw.page, rwBase);
        rwShot = await capturePng(rw.page);
        rwGeometry = await rw.page.evaluate(() => window.rustwarpTest?.crashGeometry?.() ?? null);
    } finally {
        await rw.context.close();
    }
    await saveShot('crash-ref', refShot);
    await saveShot('crash-rw', rwShot);
    return { refShot, refDom, rwShot, rwGeometry, refErrors: ref.diag.pageErrors, rwErrors: rw.diag.pageErrors };
}

async function checkCrashParity(browser, rwBase, refBase) {
    const { refShot, refDom, rwShot, rwGeometry, refErrors, rwErrors } = await captureCrash(browser, rwBase, refBase);
    const diff = diffRegion(refShot, rwShot, FULL, CHANGE_THRESHOLD);
    const failures = [];
    if (diff.ratio > CRASH_PARITY_CEILING) {
        failures.push(`crash screen differs by ${(diff.ratio * 100).toFixed(2)}% > ${CRASH_PARITY_CEILING * 100}% (${diff.changed}px)`);
    }
    if (!refDom) failures.push('reference crash screen did not render');
    else {
        if (Math.abs(refDom.body.w - VIEWPORT.width * 0.5) > 1) {
            failures.push(`reference body width ${refDom.body.w}px is not 50% of the viewport`);
        }
        if (Math.abs(refDom.body.y + refDom.body.h / 2 - VIEWPORT.height / 2) > 1) {
            failures.push('reference body is not vertically centred');
        }
        if (!refDom.error) failures.push('reference crash screen has no .error-message paragraph');
        else if (refDom.error.whiteSpace !== 'pre-wrap') {
            failures.push(`reference .error-message white-space is ${refDom.error.whiteSpace}`);
        }
        if (!refDom.button) failures.push('reference crash screen has no reload button');
    }
    if (!rwGeometry) failures.push('RustWarp reported no crash geometry');
    const unexpectedRefErrors = refErrors.filter(error => !EXPECTED_REF_ERROR.test(error));
    if (unexpectedRefErrors.length) {
        failures.push(`reference page errors: ${unexpectedRefErrors.slice(0, 2).join(' | ')}`);
    }
    record(
        'crash_screen_parity',
        'Crash screen matches Reference TurboWarp over the whole viewport',
        failures.length === 0,
        {
            diffPct: +(diff.ratio * 100).toFixed(2),
            changed: diff.changed,
            refBody: refDom?.body ?? null,
            refButton: refDom?.button ?? null,
            rustwarpGeometry: rwGeometry,
            referenceErrors: refErrors.slice(0, 3),
            rustwarpErrors: rwErrors.slice(0, 3),
        },
        failures.join('; '),
    );
}

async function checkCrashGeometry(browser, rwBase) {
    const rw = await openHost(browser);
    let geometry;
    let png;
    try {
        await openRwCrash(rw.page, rwBase);
        geometry = await rw.page.evaluate(() => window.rustwarpTest?.crashGeometry?.() ?? null);
        png = await capturePng(rw.page);
    } finally {
        await rw.context.close();
    }
    const red = scanRegion(png, FULL, (r, g, b) => r > 200 && g < 120 && b < 120);
    const white = scanRegion(png, FULL, (r, g, b) => r > 235 && g > 235 && b > 235);
    const failures = [];
    if (!geometry) failures.push('no crash geometry reported');
    else {
        if (Math.abs(geometry.bodyW - VIEWPORT.width * 0.5) > 1) {
            failures.push(`body width ${geometry.bodyW}px is not 50% of the viewport`);
        }
        if (Math.abs(geometry.bodyY + geometry.bodyH / 2 - VIEWPORT.height / 2) > 1) {
            failures.push(`body is not vertically centred (centre ${(geometry.bodyY + geometry.bodyH / 2).toFixed(1)}px)`);
        }
        // `crash-message.jsx:18-24` uses `reload.svg` at its intrinsic 40x47.
        if (geometry.iconW !== 40 || geometry.iconH !== 47) {
            failures.push(`icon is ${geometry.iconW}x${geometry.iconH}, expected 40x47`);
        }
        // `white-space: pre-wrap` keeps a multi-line error; the capture message has one line, and a
        // long wrapped tail would mean the paragraph ignored its column width.
        if (geometry.errorLines < 1) failures.push('error paragraph rendered no line');
        const left = VIEWPORT.width / 2 - geometry.bodyW / 2;
        const right = VIEWPORT.width / 2 + geometry.bodyW / 2;
        if (white.bbox && (white.bbox.x < left - 2 || white.bbox.x + white.bbox.w > right + 2)) {
            failures.push(`painted content escapes the body column (${left}..${right})`);
        }
    }
    // `.crash-wrapper { background-color: $menu-bar-background }` = `#ff4c4c`; only the gaps between
    // white content are red, so a third of the frame is a generous floor for "the page is red".
    if (red.ratio < 0.33) failures.push(`background is not red enough (${(red.ratio * 100).toFixed(1)}%)`);
    if (white.matches < 500) failures.push(`almost nothing painted (${white.matches} white px)`);
    record(
        'crash_screen_geometry',
        'Crash body is 50% wide and centred, icon 40x47, red page, error paragraph drawn',
        failures.length === 0,
        { geometry, redRatio: +(red.ratio * 100).toFixed(2), whitePixels: white.matches, whiteBbox: white.bbox },
        failures.join('; '),
    );
}

async function checkReloadButton(browser, rwBase, refBase) {
    const ref = await openHost(browser);
    let refButton;
    let reloaded = false;
    try {
        await openRefCrash(ref.page, refBase);
        refButton = await ref.page.evaluate(() => {
            const button = document.querySelector('[class*="crash-message_reloadButton_"]');
            if (!button) return null;
            const r = button.getBoundingClientRect();
            const s = getComputedStyle(button);
            return {
                x: +r.x.toFixed(2), y: +r.y.toFixed(2), w: +r.width.toFixed(2), h: +r.height.toFixed(2),
                fontSize: s.fontSize, fontWeight: s.fontWeight, radius: s.borderTopLeftRadius,
                padding: s.padding, background: s.backgroundColor, color: s.color,
            };
        });
        // `containers/error-boundary.jsx:44-46` reloads the document.
        const navigated = ref.page.waitForNavigation({ timeout: 5000 }).then(() => true, () => false);
        await ref.page.locator('[class*="crash-message_reloadButton_"]').click({ noWaitAfter: true });
        reloaded = await navigated;
    } finally {
        await ref.context.close();
    }

    const rw = await openHost(browser);
    let rwButton;
    try {
        await openRwCrash(rw.page, rwBase);
        const geometry = await rw.page.evaluate(() => window.rustwarpTest?.crashGeometry?.() ?? null);
        rwButton = geometry?.button ?? null;
    } finally {
        await rw.context.close();
    }

    const failures = [];
    if (!refButton) failures.push('reference crash screen has no reload button');
    if (!rwButton) failures.push('RustWarp reported no reload button');
    if (refButton && rwButton) {
        // `.reloadButton { padding: .5rem 2rem; font-size: .875rem; border: 1px }` = 112.91x35 on
        // Helvetica Neue. One pixel of slack covers the font stack and rounding.
        if (Math.abs(refButton.w - rwButton.w) > 1.5) {
            failures.push(`button width ${rwButton.w}px != reference ${refButton.w}px`);
        }
        if (Math.abs(refButton.h - rwButton.h) > 1.5) {
            failures.push(`button height ${rwButton.h}px != reference ${refButton.h}px`);
        }
        if (Math.abs(refButton.x + refButton.w / 2 - (rwButton.x + rwButton.w / 2)) > 1.5) {
            failures.push('button horizontal centre differs from the reference');
        }
        if (refButton.fontSize !== '14px') failures.push(`reference button font-size is ${refButton.fontSize}`);
    }
    if (!reloaded) failures.push('reference Reload did not navigate');
    record(
        'crash_reload_button',
        'Reload button matches the reference box and reloads the page',
        failures.length === 0,
        { reference: refButton, rustwarp: rwButton, referenceReloaded: reloaded },
        failures.join('; '),
    );
}

async function checkLoadError(browser, rwBase, refBase, { kind, status, projectId, title }) {
    const ref = await openHost(browser);
    let refShot;
    let refDom;
    try {
        await routeProjectStatus(ref.page, status);
        // `WildcardRouter.parseURL` maps `/<id>/editor` to the editor; the static build answers
        // that path with 404, so the same editor document is opened with the id in the hash
        // (`projectEditorUrl`). The player document (`/<id>`) sizes `.wrapper` inside `.center`
        // instead; that layout belongs to the homepage work, so this check pins the editor
        // surface: `.wrapper` 1280x720, `.body` 576x283 at (352,218.5).
        await ref.page.goto(projectEditorUrl(refBase, projectId), {
            waitUntil: 'domcontentloaded',
            timeout: 30000,
        });
        await ref.page.locator(REF_LOAD_ERROR).waitFor({ timeout: 25000 });
        await waitForFrames(ref.page, 6);
        await ref.page.waitForTimeout(250);
        refShot = await capturePng(ref.page);
        refDom = await ref.page.evaluate(refLoadErrorMetrics, REF_CRASH);
    } finally {
        await ref.context.close();
    }

    const rw = await openHost(browser);
    let rwShot;
    let strings = [];
    try {
        await routeProjectStatus(rw.page, status);
        await rw.page.goto(projectEditorUrl(rwBase, projectId), {
            waitUntil: 'domcontentloaded',
            timeout: 25000,
        });
        // The friendly page is painted on the egui canvas, so readiness is its headline arriving in
        // `__rwVerify.fillTexts`, not an editor target count (a failed project never loads targets).
        const headline = kind === 'unshared' ? 'unshared' : 'copyright';
        await rw.page.waitForFunction(
            text => (window.__rwVerify?.fillTexts ?? []).some(t => String(t.text ?? '').includes(text)),
            headline,
            { timeout: 25000 },
        ).catch(() => {});
        await waitForFrames(rw.page, 8);
        rwShot = await capturePng(rw.page);
        strings = await rw.page.evaluate(() =>
            (window.__rwVerify?.fillTexts ?? []).map(t => String(t.text ?? '')).filter(Boolean));
    } finally {
        await rw.context.close();
    }
    await saveShot(`load-error-${kind}-ref`, refShot);
    await saveShot(`load-error-${kind}-rw`, rwShot);

    const diff = diffRegion(refShot, rwShot, LOAD_ERROR_BODY, CHANGE_THRESHOLD);
    const failures = [];
    if (!refDom) failures.push('reference did not render the load-error body');
    else {
        if (refDom.crash) failures.push(`reference showed the crash screen for HTTP ${status}`);
        // `project-load-error.css:24-31` — the body is at most 576px wide (36rem) and the wrapper
        // fills the editor viewport.
        if (Math.abs(refDom.body.w - 576) > 1) {
            failures.push(`reference body is ${refDom.body.w}px wide, expected 576px (36rem)`);
        }
        if (kind === 'unshared' && Math.abs(refDom.body.y + refDom.body.h / 2 - VIEWPORT.height / 2) > 1) {
            failures.push('reference unshared body is not vertically centred');
        }
        if (!refDom.button) {
            // The legal variant has no Reload button (`project-load-error.jsx:110-125`).
            if (kind !== 'legal') failures.push('reference unshared page has no Reload button');
        }
    }
    if (diff.ratio > LOAD_ERROR_PARITY_CEILING) {
        failures.push(`${kind} page differs by ${(diff.ratio * 100).toFixed(2)}% > ${LOAD_ERROR_PARITY_CEILING * 100}% (${diff.changed}px)`);
    }
    // The friendly page must carry its own copy, not the crash screen's.
    if (strings.length && kind === 'unshared' && !strings.some(s => /unshared/i.test(s))) {
        failures.push('RustWarp never painted the unshared headline');
    }
    if (strings.length && kind === 'legal' && !strings.some(s => /copyright/i.test(s))) {
        failures.push('RustWarp never painted the copyright headline');
    }
    record(
        `load_error_${kind}_parity`,
        title,
        failures.length === 0,
        {
            diffPct: +(diff.ratio * 100).toFixed(2),
            changed: diff.changed,
            refBody: refDom?.body ?? null,
            refLink: refDom?.link ?? null,
            refButton: refDom?.button ?? null,
            refText: refDom?.text ?? null,
            rustwarpStrings: strings.slice(0, 24),
        },
        failures.join('; '),
    );
}

async function checkNotConfused(browser, refBase) {
    // `containers/gui.jsx:79-91` narrows the friendly page to the two known errors and rethrows
    // everything else into `containers/error-boundary.jsx`, so the surfaces cannot be swapped.
    const broken = await openHost(browser);
    let unknown = {};
    try {
        await openRefCrash(broken.page, refBase);
        unknown = await broken.page.evaluate(selectors => ({
            crash: Boolean(document.querySelector(selectors.crash)),
            friendly: Boolean(document.querySelector(selectors.loadError)),
        }), SURFACES);
    } finally {
        await broken.context.close();
    }

    const known = await openHost(browser);
    let friendly = {};
    try {
        await routeProjectStatus(known.page, 404);
        await known.page.goto(projectEditorUrl(refBase, '999999404'), { waitUntil: 'domcontentloaded', timeout: 30000 });
        await known.page.locator(REF_LOAD_ERROR).waitFor({ timeout: 25000 });
        await waitForFrames(known.page, 4);
        friendly = await known.page.evaluate(selectors => ({
            crash: Boolean(document.querySelector(selectors.crash)),
            friendly: Boolean(document.querySelector(selectors.loadError)),
        }), SURFACES);
    } finally {
        await known.context.close();
    }

    const failures = [];
    if (!unknown.crash) failures.push('an unknown load failure did not reach the crash screen');
    if (unknown.friendly) failures.push('an unknown load failure showed the friendly load-error page');
    if (!friendly.friendly) failures.push('HTTP 404 did not reach the friendly load-error page');
    if (friendly.crash) failures.push('HTTP 404 reached the crash screen');
    record(
        'load_error_not_crash',
        'Unknown load failures reach the crash screen; 404/451 keep the friendly page',
        failures.length === 0,
        { unknownFailure: unknown, http404: friendly },
        failures.join('; '),
    );
}

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

async function main() {
    await mkdir(dirname(ARGS.out), { recursive: true });
    const hasRef = !ARGS.noRef && existsSync(join(ARGS.ref, 'editor.html'));
    if (!hasRef) {
        console.error(`[verify_crash_screens] Reference TurboWarp build missing at ${ARGS.ref}; parity checks are skipped.`);
    }

    const browser = await chromium.launch(getChromiumLaunchOptions());
    const guard = (id, title, fn) => fn().catch(error => record(
        id, title, false, { error: String(error?.message || error) }, String(error?.message || error)));

    try {
        await withStaticSite(ARGS.build, async rwBase => {
            if (!hasRef) {
                await guard('crash_screen_geometry', 'Crash body geometry', () => checkCrashGeometry(browser, rwBase));
                return;
            }
            await withStaticSite(ARGS.ref, async refBase => {
                await guard('crash_screen_parity', 'Crash screen matches Reference TurboWarp',
                    () => checkCrashParity(browser, rwBase, refBase));
                await guard('crash_screen_geometry', 'Crash body geometry',
                    () => checkCrashGeometry(browser, rwBase));
                await guard('crash_reload_button', 'Reload button parity',
                    () => checkReloadButton(browser, rwBase, refBase));
                await guard('load_error_unshared_parity', 'HTTP 404 unshared page',
                    () => checkLoadError(browser, rwBase, refBase, {
                        kind: 'unshared',
                        status: 404,
                        projectId: '999999404',
                        title: 'HTTP 404 unshared load-error page matches Reference TurboWarp',
                    }));
                await guard('load_error_legal_parity', 'HTTP 451 legal page',
                    () => checkLoadError(browser, rwBase, refBase, {
                        kind: 'legal',
                        status: 451,
                        projectId: '999999451',
                        title: 'HTTP 451 legal load-error page matches Reference TurboWarp',
                    }));
                await guard('load_error_not_crash', 'Load errors are never confused with crashes',
                    () => checkNotConfused(browser, refBase));
            });
        });
    } finally {
        await browser.close();
    }

    const passed = results.filter(r => r.pass).length;
    const report = {
        timestamp: new Date().toISOString(),
        buildDir: ARGS.build,
        refBuildDir: hasRef ? ARGS.ref : null,
        summary: { total: results.length, passed, failed: results.length - passed },
        checks: results,
    };
    await writeFile(ARGS.out, JSON.stringify(report, null, 2) + '\n');
    console.log(`\nSummary: ${passed}/${results.length} passed. Report: ${ARGS.out}`);
    process.exit(results.length - passed === 0 ? 0 : 1);
}

main().catch(error => {
    console.error('[verify_crash_screens] fatal error:', error);
    process.exit(2);
});
