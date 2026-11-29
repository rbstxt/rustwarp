#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

import { withStaticSite } from '../pixeldiff/static-site.mjs';
import {
    DEFAULT_BUILD_DIR,
    DEFAULT_OUT_DIR,
    PNG,
    SOMATO_SB3_PATH,
    attachPageDiagnostics,
    capturePng,
    clearTextTelemetry,
    createConfiguredContext,
    diffRegion,
    getPixel,
    getTextTelemetry,
    isNonBlankCanvas,
    launchChromium,
    luminance,
    measureActiveFps,
    measureSelectedTileLabel,
    samplePaintedTexts,
    scanRegion,
    scanSmallSpriteInfoRow,
    waitForAddonsCanvasReady,
    waitForEditorReady,
    waitForFrames,
    waitForPaintedText,
} from './helpers.mjs';

const { values: cli } = parseArgs({
    options: {
        suite: { type: 'string', default: 'all' },
        build: { type: 'string', default: DEFAULT_BUILD_DIR },
        out: { type: 'string', default: join(DEFAULT_OUT_DIR, 'last-report.json') },
        'no-screenshots': { type: 'boolean', default: false },
    },
});

const OUT_PATH = resolve(cli.out);
const ARTIFACTS_DIR = join(dirname(OUT_PATH), 'artifacts');

const VALID_SUITES = new Set([
    'batch1',
    'batch2',
    'batch3',
    'batch4',
    'batch5',
    'batch6',
    'batch7',
    'batch8',
    'batch9',
    'batch10',
    'batch11',
    'batch12',
    'all',
]);
if (!VALID_SUITES.has(cli.suite)) {
    console.error(JSON.stringify({ error: `Invalid --suite=${cli.suite}. Expected batch1..batch12|all` }));
    process.exit(2);
}

const SAVE_SCREENSHOTS = !cli['no-screenshots'];
const shot = name => (SAVE_SCREENSHOTS ? join(ARTIFACTS_DIR, `${name}.png`) : null);

function checkResult(id, name, pass, details = {}, reason = null) {
    return {
        id,
        name,
        pass: Boolean(pass),
        ...(reason ? { reason } : {}),
        details,
    };
}

// Locate the focused `.u-dropdown-searchbar` band inside a dropdown screenshot.
//
// A dropdown diff bbox does NOT start at the popup: the opened trigger is part of the diff because
// scratch-blocks repaints the `field_dropdown` box/shadow fill with `quaternary` while the menu is
// open (`reference/scratch-blocks/core/field_dropdown.js:250-258`). The popup itself starts
// `Blockly.DropDownDiv.PADDING_Y = 20px` below the field (`reference/scratch-blocks/core/dropdowndiv.js:89,297,346`)
// and the `.blocklyDropDownArrow` tip adds another `ARROW_SIZE / 2 = 8` (`core/dropdowndiv.js:70,326-327`).
// Searching from the bbox top therefore lands on the trigger pill, not on the search input.
//
// The search input is the topmost solid-white horizontal band: the addon inserts it as the menu's
// first child (`reference/scratch-gui/src/addons/addons/editor-searchable-dropdowns/userscript.js:57-60`)
// and `:focus` paints `background-color: white` (`.../userscript.css:18-21`).
function findSearchBand(png, bbox, { minRows = 20 } = {}) {
    const left = Math.max(0, Math.floor(bbox.x) + 2);
    const right = Math.min(png.width, Math.floor(bbox.x + bbox.w) - 2);
    const y0 = Math.max(0, Math.floor(bbox.y));
    const y1 = Math.min(png.height, Math.floor(bbox.y + bbox.h));
    if (right - left < 10 || y1 - y0 < minRows) return null;
    // A row counts as the search bar when most of its interior is `#FFFFFF` (`:focus` background).
    const minWhite = (right - left) * 0.6;
    let start = null;
    for (let y = y0; y <= y1; y++) {
        let white = 0;
        if (y < y1) {
            for (let x = left; x < right; x++) {
                const idx = (y * png.width + x) * 4;
                if (png.data[idx] >= 250 && png.data[idx + 1] >= 250 && png.data[idx + 2] >= 250) white++;
            }
        }
        if (y < y1 && white >= minWhite) {
            if (start === null) start = y;
        } else if (start !== null) {
            if (y - start >= minRows) return { x: left, y: start, w: right - left, h: y - start };
            start = null;
        }
    }
    return null;
}

// ============================================================================
// BATCH 1
// ============================================================================

async function runBatch1({ baseUrl, editorUrl }, browser) {
    const checks = [];

    // ------------------------------------------------------------------------
    // 1. addons.html standalone boot + WebGL2-only 5 open/close cycles
    // ------------------------------------------------------------------------
    try {
        // 1a: Standalone addons.html check
        const ctx1a = await createConfiguredContext(browser);
        let standaloneDetails = {};
        let standalonePass = false;
        try {
            const page = await ctx1a.newPage();
            const diag = attachPageDiagnostics(page);
            await page.goto(`${baseUrl}addons.html`, { waitUntil: 'domcontentloaded', timeout: 15000 });
            await waitForAddonsCanvasReady(page);
            const png = await capturePng(page, shot('b1_addons_standalone'));
            const runtimeInfo = await page.evaluate(() => ({
                hasVm: typeof window.vm !== 'undefined',
                hasHost: typeof window.rustwarpHost !== 'undefined',
                title: document.title,
                contextTypes: window.__rwVerify?.contextTypes ?? {},
            }));
            const rendered = isNonBlankCanvas(png);
            standaloneDetails = {
                ...runtimeInfo,
                rendered,
                consoleErrors: diag.consoleErrors,
                pageErrors: diag.pageErrors,
                favicon404s: diag.favicon404s,
                http404s: diag.http404s,
            };
            standalonePass =
                !runtimeInfo.hasVm &&
                rendered &&
                diag.consoleErrors.length === 0 &&
                diag.pageErrors.length === 0 &&
                diag.favicon404s.length === 0;
        } finally {
            await ctx1a.close();
        }

        // 1b: WebGL2-only 5 open/close cycles from main editor
        const webglBrowser = await launchChromium({ webgl2Only: true });
        let webglDetails = {};
        let webglPass = false;
        try {
            const ctx = await createConfiguredContext(webglBrowser, { disableWebGPU: true });
            try {
                const mainPage = await ctx.newPage();
                const mainDiag = attachPageDiagnostics(mainPage);
                await mainPage.goto(editorUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
                await waitForEditorReady(mainPage);

                const baselineFps = await measureActiveFps(mainPage, 600);
                const mainContextType = await mainPage.evaluate(() => ({
                    navigatorGpu: typeof navigator.gpu,
                    contextTypes: window.__rwVerify?.contextTypes ?? {},
                }));

                const cycleResults = [];
                for (let i = 1; i <= 5; i++) {
                    const addonPage = await ctx.newPage();
                    const addonDiag = attachPageDiagnostics(addonPage);
                    await addonPage.goto(`${baseUrl}addons.html`, { waitUntil: 'domcontentloaded', timeout: 15000 });
                    await waitForAddonsCanvasReady(addonPage);
                    const hasVm = await addonPage.evaluate(() => typeof window.vm !== 'undefined');
                    await addonPage.close();
                    await mainPage.bringToFront();
                    await waitForFrames(mainPage, 3);
                    cycleResults.push({
                        cycle: i,
                        hasVm,
                        consoleErrors: addonDiag.consoleErrors.length,
                        pageErrors: addonDiag.pageErrors.length,
                        favicon404s: addonDiag.favicon404s.length,
                    });
                }

                const afterFps = await measureActiveFps(mainPage, 800);
                const afterPng = await capturePng(mainPage, shot('b1_webgl2_after_5_cycles'));
                const afterState = await mainPage.evaluate(() => {
                    const c = document.getElementById('rustwarp-canvas');
                    return {
                        contextLost: window.__rwVerify?.contextLost ?? 0,
                        canvasW: c?.width ?? 0,
                        canvasH: c?.height ?? 0,
                    };
                });
                const mainRendered = isNonBlankCanvas(afterPng);
                const allCyclesClean = cycleResults.every(
                    c => !c.hasVm && c.consoleErrors === 0 && c.pageErrors === 0 && c.favicon404s === 0
                );
                // Healthy FPS after 5 cycles: software GL (SwiftShader baseline < 15 fps) allows >= 50% (floor 4 fps);
                // hardware GL keeps the 12-20 fps floor.
                const minFpsThreshold = baselineFps.fps < 15
                    ? Math.max(4, baselineFps.fps * 0.5)
                    : Math.max(12, Math.min(20, baselineFps.fps * 0.6));
                webglDetails = {
                    mainContextType,
                    baselineFps: Number(baselineFps.fps.toFixed(1)),
                    afterFps: Number(afterFps.fps.toFixed(1)),
                    minFpsThreshold: Number(minFpsThreshold.toFixed(1)),
                    maxFrameDeltaMs: Number(afterFps.maxDeltaMs.toFixed(1)),
                    contextLost: afterState.contextLost,
                    mainRendered,
                    mainConsoleErrors: mainDiag.consoleErrors,
                    mainPageErrors: mainDiag.pageErrors,
                    mainFavicon404s: mainDiag.favicon404s,
                    cycles: cycleResults,
                };
                webglPass =
                    mainContextType.navigatorGpu === 'undefined' &&
                    allCyclesClean &&
                    afterState.contextLost === 0 &&
                    mainRendered &&
                    mainDiag.consoleErrors.length === 0 &&
                    mainDiag.pageErrors.length === 0 &&
                    mainDiag.favicon404s.length === 0 &&
                    afterFps.fps >= minFpsThreshold;
            } finally {
                await ctx.close();
            }
        } finally {
            await webglBrowser.close();
        }

        const pass = standalonePass && webglPass;
        const reasons = [];
        if (standaloneDetails.hasVm) reasons.push('addons.html booted window.vm');
        if (standaloneDetails.favicon404s?.length) reasons.push(`favicon.ico 404 (${standaloneDetails.favicon404s.length})`);
        if (standaloneDetails.consoleErrors?.length) reasons.push(`addons console errors: ${standaloneDetails.consoleErrors.length}`);
        if (standaloneDetails.pageErrors?.length) reasons.push(`addons page errors: ${standaloneDetails.pageErrors.length}`);
        if (!webglPass) {
            if (webglDetails.contextLost > 0) reasons.push(`webglcontextlost (${webglDetails.contextLost})`);
            if (webglDetails.afterFps < webglDetails.minFpsThreshold) {
                reasons.push(`low FPS after 5 WebGL2 cycles (${webglDetails.afterFps} < ${webglDetails.minFpsThreshold})`);
            }
            if (webglDetails.mainConsoleErrors?.length) reasons.push(`main console errors (${webglDetails.mainConsoleErrors.length})`);
            if (webglDetails.mainFavicon404s?.length) reasons.push(`main favicon 404s (${webglDetails.mainFavicon404s.length})`);
        }
        checks.push(
            checkResult(
                'b1_addons_page_lifecycle',
                'addons.html lightweight boot, zero 404/errors, WebGL2 5-cycle stability',
                pass,
                { standalone: standaloneDetails, webgl2Cycles: webglDetails },
                reasons.join('; ') || null
            )
        );
    } catch (err) {
        checks.push(checkResult('b1_addons_page_lifecycle', 'addons.html lifecycle', false, {}, err.message));
    }

    // ------------------------------------------------------------------------
    // 2. vol-slider hover mode: hover -> cross gap -> off-axis drag -> gain update
    // ------------------------------------------------------------------------
    try {
        const ctx = await createConfiguredContext(browser, {
            localStorageInit: {
                'tw:addons': {
                    'vol-slider': { enabled: true, always: false, defVol: 100 },
                },
            },
        });
        try {
            const page = await ctx.newPage();
            const diag = attachPageDiagnostics(page);
            await page.goto(editorUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
            await waitForEditorReady(page);

            // Locate speaker icon dynamically (works whether pause button is enabled or disabled).
            // Speaker icon and slider track share magenta/purple tones (#c234c2 / #de91de).
            const isSliderMagenta = (r, g, b) => r > 175 && b > 175 && g < 165 && (r - g) > 45;
            const pngInitial = await capturePng(page, shot('b1_vol_initial'));
            const speakerIcon = scanRegion(pngInitial, { x: 850, y: 54, w: 90, h: 32 }, isSliderMagenta);
            const speakerCx = speakerIcon.bbox ? Math.round(speakerIcon.bbox.x + speakerIcon.bbox.w / 2) : 900;
            const speakerRight = speakerIcon.bbox ? speakerIcon.bbox.x + speakerIcon.bbox.w : 910;
            // Track sits strictly to the right of the speaker icon (3px gap + 50px track)
            const trackZone = { x: speakerRight + 3, y: 54, w: 54, h: 32 };
            const trackRightX = trackZone.x + 36;
            const dragTargetX = trackZone.x + 22;

            const gainBefore = await page.evaluate(() => window.vm?.runtime?.audioEngine?.inputNode?.gain?.value ?? null);

            // Step 1: hover speaker icon
            await page.mouse.move(speakerCx, 70);
            await waitForFrames(page, 4);
            await page.waitForTimeout(120);
            const pngHoverIcon = await capturePng(page, shot('b1_vol_hover_icon'));
            const trackAfterIcon = scanRegion(pngHoverIcon, trackZone, isSliderMagenta);

            // Step 2: smoothly move across the gap from speaker icon onto slider track
            for (let x = speakerCx + 2; x <= trackRightX; x += 4) {
                await page.mouse.move(x, 70);
                await waitForFrames(page, 1);
            }
            await waitForFrames(page, 3);
            const pngAfterGap = await capturePng(page, shot('b1_vol_after_gap'));
            const trackAfterGap = scanRegion(pngAfterGap, trackZone, isSliderMagenta);

            // Step 3: mousedown on track and drag off-axis downward to (dragTargetX, 135)
            await page.mouse.down();
            await waitForFrames(page, 2);
            await page.mouse.move(dragTargetX, 135, { steps: 10 });
            await waitForFrames(page, 4);
            const pngDuringDrag = await capturePng(page, shot('b1_vol_offaxis_drag'));
            const trackDuringDrag = scanRegion(pngDuringDrag, trackZone, isSliderMagenta);

            const gainDuringDrag = await page.evaluate(() => window.vm?.runtime?.audioEngine?.inputNode?.gain?.value ?? null);
            await page.mouse.up();
            await waitForFrames(page, 4);
            const gainAfterRelease = await page.evaluate(() => window.vm?.runtime?.audioEngine?.inputNode?.gain?.value ?? null);

            // Move away to verify slider closes cleanly after release
            await page.mouse.move(500, 300);
            await waitForFrames(page, 4);
            const pngAfterLeave = await capturePng(page, shot('b1_vol_after_leave'));
            const trackAfterLeave = scanRegion(pngAfterLeave, trackZone, isSliderMagenta);

            const openAfterHoverIcon = trackAfterIcon.matches >= 40;
            const openAfterCrossingGap = trackAfterGap.matches >= 40;
            const openDuringOffAxisDrag = trackDuringDrag.matches >= 40;
            const closedAfterLeave = trackAfterLeave.matches < 10;
            const gainUpdated =
                typeof gainAfterRelease === 'number' &&
                typeof gainBefore === 'number' &&
                Math.abs(gainAfterRelease - gainBefore) > 0.15 &&
                gainAfterRelease < 0.85;

            const pass =
                openAfterHoverIcon &&
                openAfterCrossingGap &&
                openDuringOffAxisDrag &&
                gainUpdated &&
                closedAfterLeave &&
                diag.pageErrors.length === 0;

            const reasons = [];
            if (!openAfterHoverIcon) reasons.push(`slider did not open on icon hover (magenta px=${trackAfterIcon.matches})`);
            if (!openAfterCrossingGap) reasons.push(`slider collapsed crossing gap (magenta px=${trackAfterGap.matches})`);
            if (!openDuringOffAxisDrag) reasons.push(`slider collapsed during off-axis drag (magenta px=${trackDuringDrag.matches})`);
            if (!gainUpdated) reasons.push(`audioEngine gain did not update properly (${gainBefore} -> ${gainAfterRelease})`);
            if (!closedAfterLeave) reasons.push(`slider stayed open after pointer left (magenta px=${trackAfterLeave.matches})`);

            checks.push(
                checkResult(
                    'b1_vol_slider_hover',
                    'vol-slider hover mode: gap crossing, off-axis drag, gain update',
                    pass,
                    {
                        openAfterHoverIcon,
                        openAfterCrossingGap,
                        openDuringOffAxisDrag,
                        closedAfterLeave,
                        magentaPixels: {
                            hoverIcon: trackAfterIcon.matches,
                            afterGap: trackAfterGap.matches,
                            duringDrag: trackDuringDrag.matches,
                            afterLeave: trackAfterLeave.matches,
                        },
                        gainBefore,
                        gainDuringDrag,
                        gainAfterRelease,
                    },
                    reasons.join('; ') || null
                )
            );
        } finally {
            await ctx.close();
        }
    } catch (err) {
        checks.push(checkResult('b1_vol_slider_hover', 'vol-slider hover mode', false, {}, err.message));
    }

    // ------------------------------------------------------------------------
    // 3. Extension Library: bottom-left button -> fullscreen, no blank 160x160 separator,
    //    Custom Extension Files tab opens file chooser & accepts .js
    // ------------------------------------------------------------------------
    try {
        const ctx = await createConfiguredContext(browser);
        try {
            const page = await ctx.newPage();
            const diag = attachPageDiagnostics(page);
            // Provide a fast deterministic gallery response so the separator + gallery cards appear immediately
            await page.route('https://extensions.turbowarp.org/generated-metadata/extensions-v0.json', route =>
                route.fulfill({
                    status: 200,
                    contentType: 'application/json',
                    body: JSON.stringify({
                        extensions: [
                            {
                                slug: 'test-gallery-ext',
                                id: 'testGalleryExt',
                                name: 'Test Gallery Extension',
                                description: 'Deterministic gallery item for separator verification',
                                scratchCompatible: false,
                            },
                        ],
                    }),
                })
            );
            await page.route('https://extensions.turbowarp.org/images/**', route =>
                route.fulfill({
                    status: 200,
                    contentType: 'image/svg+xml',
                    body: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 180"><rect width="300" height="180" fill="#4c97ff"/><circle cx="150" cy="90" r="50" fill="#ffffff"/></svg>',
                })
            );

            await page.goto(editorUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
            await waitForEditorReady(page);

            // Locate the red Add Extension button in the left category rail (x=0..60, bottom of tab_panel)
            const editorPng = await capturePng(page, shot('b1_ext_before_click'));
            const redRailBtn = scanRegion(
                editorPng,
                { x: 4, y: 580, w: 52, h: 138 },
                (r, g, b) => r > 220 && g < 100 && b < 100
            );
            const extBtnCenter = redRailBtn.bbox
                ? {
                      x: Math.round(redRailBtn.bbox.x + redRailBtn.bbox.w / 2),
                      y: Math.round(redRailBtn.bbox.y + redRailBtn.bbox.h / 2),
                  }
                : { x: 30, y: 660 };

            await clearTextTelemetry(page);
            await page.mouse.click(extBtnCenter.x, extBtnCenter.y);
            await waitForFrames(page, 8);
            await page.waitForTimeout(350);

            const libPng = await capturePng(page, shot('b1_ext_library_top'));
            const libText = await getTextTelemetry(page);

            // Fullscreen modal header: top 50px across full width (0..1280) is red accent (#ff4c4c)
            const headerRed = scanRegion(
                libPng,
                { x: 100, y: 8, w: 1080, h: 34 },
                (r, g, b) => r > 210 && g < 110 && b < 110
            );
            const sawExtensionTitle =
                libText.fillTexts.some(e => e.text.includes('Choose an Extension')) ||
                libText.measureTexts.some(e => e.text.includes('Choose an Extension'));
            const openedFullscreenLibrary = headerRed.ratio > 0.75 && sawExtensionTitle;

            // Scan across scrolled views of the Extension Library grid for any blank white ~160x160 separator card.
            // Specifically check for a ~160x160 white bordered card (NOT a 300px-wide featured card with text below)
            // whose entire interior is >99% pure white with non-white grid background on both left & right of the 160px box.
            function detectBlankWhiteCard(png) {
                const candidates = [];
                for (let y = 132; y <= 550; y += 12) {
                    for (let x = 12; x <= 1100; x += 12) {
                        const [r0, g0, b0] = getPixel(png, x + 80, y + 80);
                        if (r0 < 248 || g0 < 248 || b0 < 248) continue;
                        // Must be bounded near ~160px width (non-white grid bg outside left AND right of ~160px box)
                        const leftOut = getPixel(png, Math.max(0, x - 8), y + 80);
                        const rightOut = getPixel(png, Math.min(png.width - 1, x + 168), y + 80);
                        const topOut = getPixel(png, x + 80, Math.max(124, y - 8));
                        const botOut = getPixel(png, x + 80, Math.min(png.height - 1, y + 168));
                        const isGridBg = p => p[0] < 245 && p[1] < 248;
                        if (!(isGridBg(leftOut) && isGridBg(rightOut) && isGridBg(topOut) && isGridBg(botOut))) {
                            continue;
                        }
                        let white = 0;
                        let total = 0;
                        for (let dy = 8; dy < 152; dy += 4) {
                            for (let dx = 8; dx < 152; dx += 4) {
                                const [r, g, b] = getPixel(png, x + dx, y + dy);
                                total++;
                                if (r >= 248 && g >= 248 && b >= 248) white++;
                            }
                        }
                        if (white / total > 0.99) {
                            candidates.push({ x, y, whiteRatio: Number((white / total).toFixed(4)) });
                        }
                    }
                }
                return candidates;
            }

            const blankCardsFound = [];
            for (let scrollStep = 0; scrollStep < 5; scrollStep++) {
                const png = scrollStep === 0 ? libPng : await capturePng(page, shot(`b1_ext_library_scroll_${scrollStep}`));
                const found = detectBlankWhiteCard(png);
                if (found.length > 0) {
                    blankCardsFound.push({ scrollStep, sample: found[0], count: found.length });
                }
                await page.mouse.move(640, 400);
                await page.mouse.wheel(0, 320);
                await waitForFrames(page, 4);
                await page.waitForTimeout(80);
            }
            const noBlankSeparatorCard = blankCardsFound.length === 0;

            // Now filter for "Custom Extension" in the library search box (x=108, y=86)
            await clearTextTelemetry(page);
            await page.mouse.click(108, 86);
            await waitForFrames(page, 3);
            await page.keyboard.type('Custom Extension');
            await waitForFrames(page, 6);
            await page.waitForTimeout(200);
            await capturePng(page, shot('b1_ext_filtered_custom'));

            // Click the first featured card (Custom Extension) at top-left of grid (x=166, y=240)
            await clearTextTelemetry(page);
            await page.mouse.click(166, 240);
            await waitForFrames(page, 6);
            await page.waitForTimeout(200);
            await capturePng(page, shot('b1_custom_ext_modal'));
            const modalText = await getTextTelemetry(page);
            const customModalOpened =
                modalText.fillTexts.some(e => e.text.includes('Load Custom Extension')) ||
                modalText.measureTexts.some(e => e.text.includes('Load Custom Extension'));

            // Click "Files" tab (modal width=550 centered => x=365..915, top=50, header=50, body.top=100,
            // content.top=124, tab row y=124..164, middle tab center x=640, y=144)
            await page.mouse.click(640, 144);
            await waitForFrames(page, 6);
            await page.waitForTimeout(150);
            await capturePng(page, shot('b1_custom_ext_files_tab'));

            // Click the dropzone (content.left=401..879, y=200..290 => center x=640, y=245) and expect filechooser
            let fileChooserOpened = false;
            let acceptsJs = false;
            let jsFileAccepted = false;
            try {
                await clearTextTelemetry(page);
                const [chooser] = await Promise.all([
                    page.waitForEvent('filechooser', { timeout: 10000 }),
                    page.mouse.click(640, 245, { delay: 60 }),
                ]);
                fileChooserOpened = true;
                const acceptAttr = await chooser.element().getAttribute('accept').catch(() => '');
                acceptsJs = !acceptAttr || acceptAttr.includes('.js') || acceptAttr.includes('javascript');
                await chooser.setFiles({
                    name: 'verify-suite-ext.js',
                    mimeType: 'application/javascript',
                    buffer: Buffer.from(
                        "class VerifyExt { getInfo() { return { id: 'verifysuite', name: 'Verify Suite', blocks: [] }; } }\nScratch.extensions.register(new VerifyExt());\n"
                    ),
                });
                await waitForFrames(page, 8);
                await page.waitForTimeout(250);
                await capturePng(page, shot('b1_custom_ext_file_selected'));
                const afterPickText = await getTextTelemetry(page);
                jsFileAccepted =
                    afterPickText.fillTexts.some(e => e.text.includes('verify-suite-ext.js')) ||
                    afterPickText.measureTexts.some(e => e.text.includes('verify-suite-ext.js'));
            } catch {
                fileChooserOpened = false;
            }

            const pass =
                openedFullscreenLibrary &&
                noBlankSeparatorCard &&
                customModalOpened &&
                fileChooserOpened &&
                acceptsJs &&
                jsFileAccepted &&
                diag.pageErrors.length === 0;

            const reasons = [];
            if (!openedFullscreenLibrary) reasons.push(`Extension Library did not open fullscreen (headerRed=${headerRed.ratio.toFixed(2)}, title=${sawExtensionTitle})`);
            if (!noBlankSeparatorCard) reasons.push(`found blank white 160x160 separator card (${JSON.stringify(blankCardsFound[0])})`);
            if (!customModalOpened) reasons.push('Custom Extension modal did not open');
            if (!fileChooserOpened) reasons.push('Files tab did not trigger filechooser');
            if (fileChooserOpened && !acceptsJs) reasons.push('filechooser does not accept .js');
            if (fileChooserOpened && !jsFileAccepted) reasons.push('selected .js filename not displayed in Custom Extension modal');

            checks.push(
                checkResult(
                    'b1_extension_library',
                    'Extension Library fullscreen, no blank 160x160 separator, Custom Extension Files tab',
                    pass,
                    {
                        extBtnCenter,
                        headerRedRatio: Number(headerRed.ratio.toFixed(3)),
                        sawExtensionTitle,
                        noBlankSeparatorCard,
                        blankCardsFound,
                        customModalOpened,
                        fileChooserOpened,
                        acceptsJs,
                        jsFileAccepted,
                    },
                    reasons.join('; ') || null
                )
            );
        } finally {
            await ctx.close();
        }
    } catch (err) {
        checks.push(checkResult('b1_extension_library', 'Extension Library & Custom Extension Files tab', false, {}, err.message));
    }

    return checks;
}

// ============================================================================
// BATCH 2
// ============================================================================

async function runBatch2({ baseUrl, editorUrl }, browser) {
    const checks = [];

    // ------------------------------------------------------------------------
    // 1. Somato Labyrinth.sb3: 0 blank pen stamps, FPS >= 25,
    //    0 mid-playback SVG hydration freezes, idle WebGPU submits near 0
    // ------------------------------------------------------------------------
    if (!SOMATO_SB3_PATH || !existsSync(SOMATO_SB3_PATH)) {
        checks.push({
            id: 'b2_somato_labyrinth',
            name: 'Somato Labyrinth: 0 blank pen stamps, FPS >= 25, 0 mid-playback SVG freezes, idle WebGPU ~0',
            pass: true,
            skipped: true,
            reason: SOMATO_SB3_PATH
                ? `Skipped: SOMATO_SB3_PATH not found at ${SOMATO_SB3_PATH}`
                : 'Skipped: set SOMATO_SB3_PATH to run the local Somato Labyrinth .sb3 benchmark',
            details: { skipped: true, somatoPath: SOMATO_SB3_PATH },
        });
    } else try {
        const ctx = await createConfiguredContext(browser);
        try {
            const page = await ctx.newPage();
            const diag = attachPageDiagnostics(page);
            await page.goto(editorUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
            await waitForEditorReady(page);

            // Install penStamp + SVGSkin hydration hooks before loading Somato Labyrinth
            await page.evaluate(() => {
                const vm = window.vm;
                const renderer = vm.renderer;
                window.__rwSomato = {
                    projectLoaded: false,
                    totalPenStamps: 0,
                    blankPenStamps: 0,
                    hydrateCallsDuringPlayback: 0,
                    playing: false,
                };
                vm.runtime.on('PROJECT_LOADED', () => {
                    window.__rwSomato.projectLoaded = true;
                });

                const origPenStamp = renderer.penStamp.bind(renderer);
                renderer.penStamp = function (penSkinID, stampID) {
                    window.__rwSomato.totalPenStamps++;
                    const drawable = this._allDrawables?.[stampID];
                    const skin = drawable?.skin;
                    if (skin && ('_svgImageLoaded' in skin) && (!skin._svgImageLoaded || skin._rwPendingSvg)) {
                        window.__rwSomato.blankPenStamps++;
                    }
                    return origPenStamp(penSkinID, stampID);
                };

                // Also wrap SVGSkin._rwHydrate if fast-svg-skin is installed
                const probeId = renderer.createSVGSkin('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"/>', [0, 0]);
                const proto = Object.getPrototypeOf(renderer._allSkins[probeId]);
                renderer.destroySkin(probeId);
                if (proto && typeof proto._rwHydrate === 'function' && !proto.__rwVerifyHydrateWrapped) {
                    const origHydrate = proto._rwHydrate;
                    proto._rwHydrate = function () {
                        if (window.__rwSomato?.playing) {
                            window.__rwSomato.hydrateCallsDuringPlayback++;
                        }
                        return origHydrate.call(this);
                    };
                    proto.__rwVerifyHydrateWrapped = true;
                }
            });

            // Load Somato Labyrinth.sb3 via hidden #project-file input
            await page.locator('#project-file').setInputFiles(SOMATO_SB3_PATH);
            await page.waitForFunction(() => window.__rwSomato?.projectLoaded === true, null, { timeout: 60000 });
            await waitForFrames(page, 6);

            // Let idle settle for 1.5s without moving pointer, then measure idle WebGPU submits over 2.0s
            await page.waitForTimeout(1500);
            const idleMetrics = await page.evaluate(async () => {
                const startSubmits = window.__rwVerify?.gpuSubmits ?? 0;
                const t0 = performance.now();
                await new Promise(r => setTimeout(r, 2000));
                const elapsedSec = (performance.now() - t0) / 1000;
                const endSubmits = window.__rwVerify?.gpuSubmits ?? 0;
                return {
                    submits: endSubmits - startSubmits,
                    submitsPerSec: (endSubmits - startSubmits) / elapsedSec,
                    contextTypes: window.__rwVerify?.contextTypes ?? {},
                };
            });

            // Start playback via Green Flag and measure over 4.0 seconds
            await page.evaluate(() => {
                window.__rwSomato.totalPenStamps = 0;
                window.__rwSomato.blankPenStamps = 0;
                window.__rwSomato.hydrateCallsDuringPlayback = 0;
                window.__rwSomato.playing = true;
                if (window.__rwVerify) {
                    window.__rwVerify.recordingHydrations = true;
                    window.__rwVerify.midPlaybackSvgBlobs = 0;
                }
            });

            // Click Green Flag (806, 70)
            await page.mouse.click(806, 70);
            // Short warmup (300ms) then measure 3.7s of playback rAF cadence
            await page.waitForTimeout(300);

            const playbackMetrics = await page.evaluate(() => new Promise(resolve => {
                const times = [];
                const start = performance.now();
                function tick(now) {
                    times.push(now);
                    if (now - start >= 3700) {
                        const elapsedSec = (times[times.length - 1] - times[0]) / 1000;
                        let maxDeltaMs = 0;
                        let longFramesOver150ms = 0;
                        for (let i = 1; i < times.length; i++) {
                            const dt = times[i] - times[i - 1];
                            if (dt > maxDeltaMs) maxDeltaMs = dt;
                            if (dt > 150) longFramesOver150ms++;
                        }
                        resolve({
                            frames: times.length - 1,
                            elapsedSec,
                            fps: elapsedSec > 0 ? (times.length - 1) / elapsedSec : 0,
                            maxDeltaMs,
                            longFramesOver150ms,
                            totalPenStamps: window.__rwSomato.totalPenStamps,
                            blankPenStamps: window.__rwSomato.blankPenStamps,
                            hydrateCallsDuringPlayback: window.__rwSomato.hydrateCallsDuringPlayback,
                            midPlaybackSvgBlobs: window.__rwVerify?.midPlaybackSvgBlobs ?? 0,
                            targetCount: window.vm.runtime.targets.length,
                        });
                    } else {
                        requestAnimationFrame(tick);
                    }
                }
                requestAnimationFrame(tick);
            }));

            await capturePng(page, shot('b2_somato_playing'));
            await page.evaluate(() => {
                window.__rwSomato.playing = false;
                if (window.__rwVerify) window.__rwVerify.recordingHydrations = false;
                window.vm.stopAll();
            });

            const usingWebGpu = idleMetrics.contextTypes['rustwarp-canvas'] === 'webgpu';
            // Idle submits near 0: <= 5 submits/sec (busy loop is ~60/sec)
            const idleSubmitsOk = !usingWebGpu || idleMetrics.submitsPerSec <= 5;
            const blankStampsOk = playbackMetrics.blankPenStamps === 0;
            const fpsOk = playbackMetrics.fps >= 25;
            // Empirical Reference TurboWarp baseline on Somato Labyrinth over this exact 3.7s window:
            // fps=47.9, longFramesOver150ms=2 (project's own WInit warp procedure at ~1.9s and ~3.8s).
            // Require 0 mid-playback SVG hydrations/blobs and longFramesOver150ms <= 2 (at or better than Reference TurboWarp).
            const noHydrationFreezes =
                playbackMetrics.hydrateCallsDuringPlayback === 0 &&
                playbackMetrics.midPlaybackSvgBlobs === 0 &&
                playbackMetrics.longFramesOver150ms <= 2;

            const pass = idleSubmitsOk && blankStampsOk && fpsOk && noHydrationFreezes && diag.pageErrors.length === 0;
            const reasons = [];
            if (!blankStampsOk) reasons.push(`blank pen stamps=${playbackMetrics.blankPenStamps}/${playbackMetrics.totalPenStamps}`);
            if (!fpsOk) reasons.push(`FPS=${playbackMetrics.fps.toFixed(1)} < 25`);
            if (!noHydrationFreezes) {
                reasons.push(
                    `mid-playback hydration/freezes: hydrates=${playbackMetrics.hydrateCallsDuringPlayback}, svgBlobs=${playbackMetrics.midPlaybackSvgBlobs}, frames>150ms=${playbackMetrics.longFramesOver150ms} (max=${playbackMetrics.maxDeltaMs.toFixed(0)}ms)`
                );
            }
            if (!idleSubmitsOk) reasons.push(`idle WebGPU submits=${idleMetrics.submitsPerSec.toFixed(1)}/s (> 5/s)`);

            checks.push(
                checkResult(
                    'b2_somato_labyrinth',
                    'Somato Labyrinth: 0 blank pen stamps, FPS >= 25, 0 mid-playback SVG freezes, idle WebGPU ~0',
                    pass,
                    {
                        idleSubmitsPerSec: Number(idleMetrics.submitsPerSec.toFixed(2)),
                        idleSubmitsTotal2s: idleMetrics.submits,
                        usingWebGpu,
                        fps: Number(playbackMetrics.fps.toFixed(1)),
                        maxDeltaMs: Number(playbackMetrics.maxDeltaMs.toFixed(1)),
                        longFramesOver150ms: playbackMetrics.longFramesOver150ms,
                        totalPenStamps: playbackMetrics.totalPenStamps,
                        blankPenStamps: playbackMetrics.blankPenStamps,
                        hydrateCallsDuringPlayback: playbackMetrics.hydrateCallsDuringPlayback,
                        midPlaybackSvgBlobs: playbackMetrics.midPlaybackSvgBlobs,
                        pageErrors: diag.pageErrors,
                    },
                    reasons.join('; ') || null
                )
            );
        } finally {
            await ctx.close();
        }
    } catch (err) {
        checks.push(checkResult('b2_somato_labyrinth', 'Somato Labyrinth playback & idle perf', false, {}, err.message));
    }

    // ------------------------------------------------------------------------
    // 2. Custom block with number+boolean inputs -> valid procedures_definition, 0 TypeErrors
    // ------------------------------------------------------------------------
    try {
        const ctx = await createConfiguredContext(browser);
        try {
            const page = await ctx.newPage();
            const diag = attachPageDiagnostics(page);
            await page.goto(editorUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
            await waitForEditorReady(page);

            // Click "My Blocks" category (index 8 in 9 built-in categories; rail starts y=92, row=46 => y=460..506).
            // The flyout is polled on the wall clock: rw-theme rasterizes a label once and then
            // reuses the texture, and one SwiftShader egui frame in CI has measured 153ms average /
            // 417ms p95, so fixed rAF-counted waits can end before the frame that paints the button.
            // The label is rasterized even while the flyout clip hides it, so this only proves the
            // category click was processed — `rw-blocks` snaps the category scroll on press, which
            // puts the button at (145, 150) before any flyout click is hit-tested.
            await clearTextTelemetry(page);
            let flyoutReady = false;
            let categoryAttempts = 0;
            while (!flyoutReady && categoryAttempts < 3) {
                categoryAttempts++;
                await page.mouse.click(30, 483);
                flyoutReady = await waitForPaintedText(page, 'Make a Block', { timeoutMs: 3000 });
            }
            await capturePng(page, shot('b2_myblocks_flyout'));

            // Click "Make a Block" button in the flyout (below My Blocks heading; x=145, y=150;
            // the button band is ~137..164 at the default 0.675 flyout scale, so y=150 is inside).
            // Retries must re-click that button: the dialog is a 700px-wide centered egui::Modal
            // (x=290..990) that closes on a backdrop click, so the old fallback clicks at x=145
            // dismissed the dialog they were meant to open. Telemetry is cleared first so the
            // "Make a Block" hit can only come from the dialog header, never the flyout button.
            let modalVisible = false;
            let modalAttempts = 0;
            while (!modalVisible && modalAttempts < 3) {
                modalAttempts++;
                await clearTextTelemetry(page);
                await page.mouse.click(145, 150);
                modalVisible = await waitForPaintedText(page, 'Make a Block', { timeoutMs: 8000 });
            }
            await capturePng(page, shot('b2_make_block_modal'));

            // Modal is 700px wide centered (x=290..990), top=50, header=50, preview=200 => body.top=300
            // content = body.shrink2(36, 24) => min=(326, 324), width=628, card_width=198.67, card_height=132
            // Card 0 (number or text): center (425, 390)
            // Card 1 (boolean): center (640, 390)
            // OK button: bottom-right of content (content.right=954, content.bottom=549) => (920, 528)
            await page.mouse.click(425, 390);
            await waitForFrames(page, 4);
            await page.mouse.click(640, 390);
            await waitForFrames(page, 4);
            await capturePng(page, shot('b2_make_block_with_inputs'));

            await page.mouse.click(920, 528);
            await waitForFrames(page, 10);
            await page.waitForTimeout(350);
            await capturePng(page, shot('b2_make_block_created'));

            const vmCheck = await page.evaluate(() => {
                const blocks = window.vm?.editingTarget?.blocks?._blocks ?? {};
                const defs = Object.values(blocks).filter(b => b.opcode === 'procedures_definition');
                const def = defs[0] || null;
                const protoId = def?.inputs?.custom_block?.block || def?.inputs?.custom_block?.shadow || null;
                const proto = protoId ? blocks[protoId] : null;
                let argIds = [];
                try {
                    argIds = JSON.parse(proto?.mutation?.argumentids || '[]');
                } catch {
                    argIds = [];
                }
                const argBlocksValid = argIds.every(argId => {
                    const inp = proto?.inputs?.[argId];
                    const bid = inp?.block || inp?.shadow;
                    return Boolean(bid && blocks[bid]);
                });
                return {
                    totalBlocks: Object.keys(blocks).length,
                    defCount: defs.length,
                    hasProto: Boolean(proto && proto.opcode === 'procedures_prototype'),
                    proccode: proto?.mutation?.proccode ?? null,
                    argIds,
                    argBlocksValid,
                    defInputs: def?.inputs ?? null,
                    protoInputs: proto?.inputs ?? null,
                };
            });

            const typeErrors = [
                ...diag.pageErrors.filter(e => e.includes('TypeError')),
                ...diag.consoleErrors.filter(e => e.includes('TypeError')),
            ];
            const hasNumberAndBool =
                typeof vmCheck.proccode === 'string' &&
                (vmCheck.proccode.includes('%s') || vmCheck.proccode.includes('%n')) &&
                vmCheck.proccode.includes('%b');

            const pass =
                modalVisible &&
                vmCheck.defCount >= 1 &&
                vmCheck.hasProto &&
                hasNumberAndBool &&
                vmCheck.argIds.length === 2 &&
                vmCheck.argBlocksValid &&
                typeErrors.length === 0 &&
                diag.pageErrors.length === 0;

            const reasons = [];
            if (!modalVisible) reasons.push('Make a Block modal did not open');
            if (vmCheck.defCount < 1) reasons.push('no procedures_definition created in VM');
            if (!vmCheck.hasProto) reasons.push('missing procedures_prototype on procedures_definition');
            if (!hasNumberAndBool) reasons.push(`proccode missing number+boolean inputs: ${JSON.stringify(vmCheck.proccode)}`);
            if (vmCheck.argIds.length !== 2) reasons.push(`expected 2 argumentids, got ${vmCheck.argIds.length}`);
            if (!vmCheck.argBlocksValid) reasons.push('prototype argument input blocks missing from _blocks');
            if (typeErrors.length > 0) reasons.push(`TypeErrors: ${typeErrors.join(' | ')}`);

            checks.push(
                checkResult(
                    'b2_custom_block_inputs',
                    'Custom block with number+boolean inputs creates valid procedures_definition, 0 TypeErrors',
                    pass,
                    { modalVisible, vmCheck, typeErrors, consoleErrors: diag.consoleErrors, pageErrors: diag.pageErrors },
                    reasons.join('; ') || null
                )
            );
        } finally {
            await ctx.close();
        }
    } catch (err) {
        checks.push(checkResult('b2_custom_block_inputs', 'Custom block creation', false, {}, err.message));
    }

    // ------------------------------------------------------------------------
    // 3. "Convert to Vector" not clipped (last_font cache fix);
    //    "Search" hint visible in libraries;
    //    settings_ui.rs: wraps 15 editor-theme3 settings, visible checkboxes,
    //    visible dark-mode icons, exports rustwarp-addon-settings.json
    // ------------------------------------------------------------------------
    try {
        // 3a & 3b: Main editor checks ("Convert to Vector" + Library "Search" hint)
        const ctxMain = await createConfiguredContext(browser);
        let convertDetails = {};
        let convertPass = false;
        let searchHintDetails = {};
        let searchHintPass = false;
        try {
            const page = await ctxMain.newPage();
            await page.goto(editorUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
            await waitForEditorReady(page);

            // Switch to Costumes tab (tab_list is x=0..250, y=48..92; Costumes is middle tab ~x=125, y=72)
            await page.mouse.click(125, 72);
            await waitForFrames(page, 8);
            await page.waitForTimeout(300);

            // Find the red "Convert to Bitmap" button near bottom of paint editor (x=250..450, y=620..715)
            const paintVecPng = await capturePng(page, shot('b2_paint_vector'));
            const redBtnBefore = scanRegion(
                paintVecPng,
                { x: 240, y: 610, w: 220, h: 100 },
                (r, g, b) => r > 220 && g < 100 && b < 100
            );
            const convertBtnPos = redBtnBefore.bbox
                ? {
                      x: Math.round(redBtnBefore.bbox.x + redBtnBefore.bbox.w / 2),
                      y: Math.round(redBtnBefore.bbox.y + redBtnBefore.bbox.h / 2),
                  }
                : { x: 335, y: 655 };

            // Click "Convert to Bitmap" so it converts to bitmap and button becomes "Convert to Vector"
            await clearTextTelemetry(page);
            await page.mouse.click(convertBtnPos.x, convertBtnPos.y);
            await waitForFrames(page, 10);
            await page.waitForTimeout(350);

            const paintBmpPng = await capturePng(page, shot('b2_paint_bitmap_convert_vector'));
            const textTel = await getTextTelemetry(page);

            // Measure true bold 12px width of "Convert to Vector" in browser 2D canvas
            const expectedTextW = await page.evaluate(() => {
                const c = document.createElement('canvas').getContext('2d');
                c.font = 'bold 12px "Helvetica Neue", Helvetica, Arial, sans-serif';
                return c.measureText('Convert to Vector').width;
            });

            const redBtnAfter = scanRegion(
                paintBmpPng,
                { x: 240, y: 610, w: 240, h: 100 },
                (r, g, b) => r > 220 && g < 100 && b < 100
            );

            // Check text measurements for "Convert to Vector" (detects last_font bug where font stayed 10px sans-serif)
            const vecMeasures = textTel.measureTexts.filter(m => m.text === 'Convert to Vector');
            const vecFills = textTel.fillTexts.filter(m => m.text === 'Convert to Vector');
            const wrongFontMeasures = vecMeasures.filter(m => !/bold/i.test(m.font) || !/12px/i.test(m.font));

            // Check white text pixels inside the button: should NOT reach the right edge of the red button
            let textRightMargin = null;
            if (redBtnAfter.bbox) {
                const whiteText = scanRegion(
                    paintBmpPng,
                    {
                        x: redBtnAfter.bbox.x + 32,
                        y: redBtnAfter.bbox.y + 4,
                        w: Math.max(1, redBtnAfter.bbox.w - 32),
                        h: Math.max(1, redBtnAfter.bbox.h - 8),
                    },
                    (r, g, b) => r > 235 && g > 235 && b > 235
                );
                if (whiteText.bbox) {
                    textRightMargin = (redBtnAfter.bbox.x + redBtnAfter.bbox.w) - (whiteText.bbox.x + whiteText.bbox.w);
                }
            }

            // Button width should be >= expectedTextW + 40 (code does text_w + 44.0)
            const expectedMinBtnW = expectedTextW + 38;
            const btnWidth = redBtnAfter.bbox?.w ?? 0;
            convertDetails = {
                btnWidth,
                expectedMinBtnW: Number(expectedMinBtnW.toFixed(1)),
                expectedTextW: Number(expectedTextW.toFixed(1)),
                textRightMargin,
                vecMeasures: vecMeasures.slice(0, 5),
                wrongFontMeasureCount: wrongFontMeasures.length,
                vecFillCount: vecFills.length,
            };
            convertPass =
                btnWidth >= expectedMinBtnW &&
                wrongFontMeasures.length === 0 &&
                (textRightMargin === null || textRightMargin >= 4);

            // 3b: "Search" hint visible in Sprite Library (click Choose a Sprite button at bottom-right of sprite list)
            // Sprite list action button is bottom-right of target_wrapper (x=790..1272, y=462..720);
            // stage selector is rightmost ~72px, so sprite add button is around x=1160, y=675 (green/red circle).
            // Easier & exact: switch back to Code tab (x=45, y=72) and click Add Extension button (x=30, y=660) OR
            // check Choose a Costume library button (bottom of costume selector x=68, y=660)!
            const costumeAddBtn = scanRegion(
                paintBmpPng,
                { x: 10, y: 600, w: 120, h: 115 },
                (r, g, b) => r > 220 && g < 100 && b < 100
            );
            const libBtnPos = costumeAddBtn.bbox
                ? {
                      x: Math.round(costumeAddBtn.bbox.x + costumeAddBtn.bbox.w / 2),
                      y: Math.round(costumeAddBtn.bbox.y + costumeAddBtn.bbox.h / 2),
                  }
                : { x: 68, y: 655 };

            await clearTextTelemetry(page);
            await page.mouse.click(libBtnPos.x, libBtnPos.y);
            await waitForFrames(page, 8);
            await page.waitForTimeout(250);
            const libPng = await capturePng(page, shot('b2_library_search_hint'));
            const libText = await getTextTelemetry(page);

            // Library filter_bar is y=50..122; search pill is x=16..200, y=66..106; input_rect is x=64..168, y=66..106
            const searchHintPixels = scanRegion(
                libPng,
                { x: 64, y: 74, w: 96, h: 24 },
                (r, g, b) => luminance(r, g, b) < 225
            );
            const paintedSearchText = libText.fillTexts.some(e => e.text === 'Search');
            searchHintDetails = {
                darkPixelsInSearchBox: searchHintPixels.matches,
                paintedSearchText,
                bbox: searchHintPixels.bbox,
            };
            searchHintPass = searchHintPixels.matches >= 25 && paintedSearchText;
        } finally {
            await ctxMain.close();
        }

        // 3c: settings_ui.rs (editor-theme3 wrapping, visible checkboxes, dark-mode icons, export filename)
        // Part 1: Light mode + editor-theme3 enabled (15 settings wrap) + vol-slider enabled (visible checkbox) + export
        const ctxAddonsLight = await createConfiguredContext(browser, {
            localStorageInit: {
                'tw:theme': JSON.stringify({ gui: 'light', accent: 'red' }),
                'tw:addons': {
                    'editor-theme3': { enabled: true },
                    debugger: { enabled: true },
                    'vol-slider': { enabled: true, always: false },
                },
            },
        });
        let settingsLightDetails = {};
        let theme3WrapPass = false;
        let checkboxVisiblePass = false;
        let exportPass = false;
        try {
            const page = await ctxAddonsLight.newPage();
            await page.goto(`${baseUrl}addons.html#editor-theme3`, { waitUntil: 'domcontentloaded', timeout: 15000 });
            await waitForAddonsCanvasReady(page);
            const theme3Png = await capturePng(page, shot('b2_settings_editor_theme3'));

            // editor-theme3 has 13 color pickers + 1 select (and 14th color with debugger enabled = 15 settings total!).
            // Color swatches have saturated colors (blue #4C97FF, purple #9966FF, pink #CF63CF, yellow #FFBF00,
            // orange #FF8C1A, green #59C059, teal #0FBD8C, etc.). Count distinct horizontal bands (Y rows) of
            // saturated color swatches inside the card (x=30..1240, y=100..650).
            const swatchRows = [];
            for (let y = 120; y < 650; y += 6) {
                const rowScan = scanRegion(
                    theme3Png,
                    { x: 40, y, w: 1200, h: 4 },
                    (r, g, b) => (Math.max(r, g, b) - Math.min(r, g, b)) > 75 && luminance(r, g, b) > 50
                );
                if (rowScan.matches >= 120) {
                    if (swatchRows.length === 0 || y - swatchRows[swatchRows.length - 1] > 44) {
                        swatchRows.push(y);
                    }
                }
            }
            // Check right edge clipping: inside the right gutter (x=1255..1278), there should be NO saturated swatch pixels overflowing
            const rightOverflow = scanRegion(
                theme3Png,
                { x: 1258, y: 110, w: 20, h: 520 },
                (r, g, b) => (Math.max(r, g, b) - Math.min(r, g, b)) > 75
            );
            // With 15 settings across 1240px width, wrapping should produce >= 3 distinct rows of swatches and no right overflow
            theme3WrapPass = swatchRows.length >= 3 && rightOverflow.matches === 0;

            // Open a fresh page for vol-slider so #vol-slider hash is applied on first_frame!
            const volPage = await ctxAddonsLight.newPage();
            await volPage.goto(`${baseUrl}addons.html#vol-slider`, { waitUntil: 'domcontentloaded', timeout: 15000 });
            await waitForAddonsCanvasReady(volPage);
            const volSettingsPng = await capturePng(volPage, shot('b2_settings_vol_checkbox'));
            // Locate the unchecked control to the right of its label. The 20px control has
            // rounded corners and a 1px, 15%-black border over white (#d9d9d9).
            // scratch-gui addons/settings/settings.css:416-440,
            // components/tw-fancy-checkbox/checkbox.css:7-12, lib/themes/gui/light.js:19.
            const checkboxBoxDetected = (() => {
                for (let y = 155; y <= 230; y++) {
                    for (let x = 380; x <= 510; x++) {
                        // Allow one raster pixel of difference in where the opposing edges land.
                        for (const sz of [18, 19, 20]) {
                            const c = getPixel(volSettingsPng, x + Math.floor(sz / 2), y + Math.floor(sz / 2));
                            const inside = luminance(c[0], c[1], c[2]);
                            if (inside < 245) continue;
                            const isBorder = (px, py) => {
                                const [r, g, b] = getPixel(volSettingsPng, px, py);
                                return Math.max(r, g, b) - Math.min(r, g, b) <= 4 &&
                                    inside - luminance(r, g, b) >= 20;
                            };
                            let topEdge = 0, botEdge = 0, leftEdge = 0, rightEdge = 0;
                            for (let d = 4; d <= sz - 4; d++) {
                                if (isBorder(x + d, y)) topEdge++;
                                if (isBorder(x + d, y + sz)) botEdge++;
                                if (isBorder(x, y + d)) leftEdge++;
                                if (isBorder(x + sz, y + d)) rightEdge++;
                            }
                            const need = sz - 8;
                            if (topEdge >= need && botEdge >= need && leftEdge >= need && rightEdge >= need) {
                                return { found: true, x, y, size: sz };
                            }
                        }
                    }
                }
                return { found: false };
            })();
            checkboxVisiblePass = checkboxBoxDetected.found;

            // Export button test on volPage (only 1 card above footer, always visible without scrolling)
            let exportFilename = null;
            let exportValidJson = false;
            const footerBtnY = (() => {
                let seenCard = false;
                let whiteGap = 0;
                for (let y = 150; y < 520; y++) {
                    const [r, g, b] = getPixel(volSettingsPng, 35, y);
                    const isWhite = r >= 252 && g >= 252 && b >= 252;
                    if (!isWhite && !seenCard) seenCard = true;
                    if (seenCard) {
                        if (isWhite) whiteGap++;
                        else if (whiteGap >= 6) return y + 16;
                        else whiteGap = 0;
                    }
                }
                return 285;
            })();

            const footerBtns = [];
            let inBtn = false;
            let btnStart = 0;
            for (let x = 20; x < 420; x++) {
                const [r, g, b] = getPixel(volSettingsPng, x, footerBtnY);
                const isBg = r >= 252 && g >= 252 && b >= 252;
                if (!isBg && !inBtn) {
                    inBtn = true;
                    btnStart = x;
                } else if (isBg && inBtn) {
                    if (x - btnStart >= 35) footerBtns.push({ x0: btnStart, x1: x, cx: Math.round((btnStart + x) / 2) });
                    inBtn = false;
                }
            }
            const exportBtnX = footerBtns[1]?.cx ?? 145;
            try {
                const [download] = await Promise.all([
                    volPage.waitForEvent('download', { timeout: 3000 }),
                    volPage.mouse.click(exportBtnX, footerBtnY),
                ]);
                exportFilename = download.suggestedFilename();
                const stream = await download.createReadStream();
                if (stream) {
                    const chunks = [];
                    for await (const chunk of stream) chunks.push(chunk);
                    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
                    exportValidJson = Boolean(parsed && typeof parsed === 'object' && 'addons' in parsed);
                }
            } catch {
                exportFilename = null;
            }
            exportPass = exportFilename === 'rustwarp-addon-settings.json' && exportValidJson;
            await volPage.close();

            settingsLightDetails = {
                editorTheme3SwatchRows: swatchRows,
                editorTheme3RightOverflowPx: rightOverflow.matches,
                theme3WrapPass,
                checkboxBoxDetected,
                footerBtnY,
                footerBtns,
                exportBtnX,
                exportFilename,
                exportValidJson,
            };
        } finally {
            await ctxAddonsLight.close();
        }

        // Part 2: Dark mode icons visibility on addons.html#editor-theme3
        const ctxAddonsDark = await createConfiguredContext(browser, {
            localStorageInit: {
                'tw:theme': JSON.stringify({ gui: 'dark', accent: 'red' }),
                'tw:addons': {
                    'editor-theme3': { enabled: true },
                },
            },
        });
        let darkIconsDetails = {};
        let darkIconsPass = false;
        try {
            const page = await ctxAddonsDark.newPage();
            await page.goto(`${baseUrl}addons.html#editor-theme3`, { waitUntil: 'domcontentloaded', timeout: 15000 });
            await waitForAddonsCanvasReady(page);
            const darkPng = await capturePng(page, shot('b2_settings_dark_icons'));

            // Header clear/search icon: search rect is x=20..223, y=8..46; icon button is right 36px => x=186..222, y=9..45
            const headerIconBright = scanRegion(
                darkPng,
                { x: 192, y: 16, w: 24, h: 22 },
                (r, g, b) => luminance(r, g, b) > 130
            );
            // Card brush/extension icon: left=20, card starts y=64, header height=50 => center y=89;
            // switch x=30..70, icon center x=86, y=89 (16x16 => x=78..94, y=81..97)
            const cardIconBright = scanRegion(
                darkPng,
                { x: 76, y: 78, w: 22, h: 22 },
                (r, g, b) => luminance(r, g, b) > 130
            );
            // Card reset (undo) icon: right edge of card x=1260, end=1250, center x=1236, y=89 (16x16 => x=1226..1246, y=79..99)
            const resetIconBright = scanRegion(
                darkPng,
                { x: 1224, y: 78, w: 24, h: 22 },
                (r, g, b) => luminance(r, g, b) > 130
            );

            darkIconsDetails = {
                headerIconBrightPx: headerIconBright.matches,
                cardIconBrightPx: cardIconBright.matches,
                resetIconBrightPx: resetIconBright.matches,
            };
            darkIconsPass =
                headerIconBright.matches >= 15 &&
                cardIconBright.matches >= 15 &&
                resetIconBright.matches >= 15;
        } finally {
            await ctxAddonsDark.close();
        }

        const pass =
            convertPass &&
            searchHintPass &&
            theme3WrapPass &&
            checkboxVisiblePass &&
            darkIconsPass &&
            exportPass;

        const reasons = [];
        if (!convertPass) reasons.push(`Convert to Vector clipped or wrong font (w=${convertDetails.btnWidth} < ${convertDetails.expectedMinBtnW}, wrongFonts=${convertDetails.wrongFontMeasureCount}, margin=${convertDetails.textRightMargin})`);
        if (!searchHintPass) reasons.push(`Library Search hint not visible (px=${searchHintDetails.darkPixelsInSearchBox}, painted=${searchHintDetails.paintedSearchText})`);
        if (!theme3WrapPass) reasons.push(`editor-theme3 settings wrap failed (rows=${settingsLightDetails.editorTheme3SwatchRows?.length}, overflow=${settingsLightDetails.editorTheme3RightOverflowPx})`);
        if (!checkboxVisiblePass) reasons.push('unchecked checkbox border not visible in settings_ui');
        if (!darkIconsPass) reasons.push(`dark mode icons not visible (${JSON.stringify(darkIconsDetails)})`);
        if (!exportPass) reasons.push(`export filename expected "rustwarp-addon-settings.json", got ${JSON.stringify(settingsLightDetails.exportFilename)}`);

        checks.push(
            checkResult(
                'b2_ui_text_and_addons_settings',
                'Convert to Vector unclipped, Search hint visible, settings_ui wrap/checkboxes/dark-icons/export',
                pass,
                {
                    convertToVector: convertDetails,
                    librarySearchHint: searchHintDetails,
                    settingsLight: settingsLightDetails,
                    settingsDarkIcons: darkIconsDetails,
                },
                reasons.join('; ') || null
            )
        );
    } catch (err) {
        checks.push(checkResult('b2_ui_text_and_addons_settings', 'UI text & settings_ui checks', false, {}, err.message));
    }

    return checks;
}

// ============================================================================
// BATCH 3
// ============================================================================

async function injectBlocksViaVm(page, blockDefs) {
    await page.evaluate(defs => {
        const target = window.vm.editingTarget;
        for (const def of defs) {
            target.blocks.createBlock(def);
        }
        window.vm.emitWorkspaceUpdate();
    }, blockDefs);
    await waitForFrames(page, 10);
    await page.waitForTimeout(300);
}

async function runBatch3({ baseUrl, editorUrl }, browser) {
    const checks = [];

    // ------------------------------------------------------------------------
    // 1. Find Bar: Ctrl+F/Cmd+F when workspace focused, dropdown width >= 200px,
    //    tab-scoped, carousel ◀ 1/N ▶, two-step Escape
    // ------------------------------------------------------------------------
    try {
        const ctx = await createConfiguredContext(browser, {
            localStorageInit: {
                'tw:addons': {
                    'find-bar': { enabled: true },
                },
            },
        });
        try {
            const page = await ctx.newPage();
            const diag = attachPageDiagnostics(page);
            await page.goto(editorUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
            await waitForEditorReady(page);

            // Inject 2 scripts into Sprite1 so Find Bar has multiple matching blocks ("when", "move")
            await injectBlocksViaVm(page, [
                { id: 'fb_hat1', opcode: 'event_whenflagclicked', inputs: {}, fields: {}, next: 'fb_move1', topLevel: true, shadow: false, x: 60, y: 60 },
                { id: 'fb_move1', opcode: 'motion_movesteps', parent: 'fb_hat1', inputs: { STEPS: { name: 'STEPS', block: 'fb_s1', shadow: 'fb_s1' } }, fields: {}, next: null, topLevel: false, shadow: false },
                { id: 'fb_s1', opcode: 'math_number', parent: 'fb_move1', inputs: {}, fields: { NUM: { name: 'NUM', value: '10' } }, next: null, topLevel: false, shadow: true },
                { id: 'fb_hat2', opcode: 'event_whenflagclicked', inputs: {}, fields: {}, next: 'fb_move2', topLevel: true, shadow: false, x: 60, y: 200 },
                { id: 'fb_move2', opcode: 'motion_movesteps', parent: 'fb_hat2', inputs: { STEPS: { name: 'STEPS', block: 'fb_s2', shadow: 'fb_s2' } }, fields: {}, next: null, topLevel: false, shadow: false },
                { id: 'fb_s2', opcode: 'math_number', parent: 'fb_move2', inputs: {}, fields: { NUM: { name: 'NUM', value: '20' } }, next: null, topLevel: false, shadow: true },
            ]);

            // Click empty workspace area (550, 350) so block workspace has egui focus!
            await page.mouse.click(550, 350);
            await waitForFrames(page, 4);
            const pngBeforeFind = await capturePng(page, shot('b3_find_before'));

            // Trigger Ctrl+F (or Meta+F on macOS; test Control+f first, also check if Meta+f works)
            const modKey = process.platform === 'darwin' ? 'Meta+f' : 'Control+f';
            await page.keyboard.press(modKey);
            await waitForFrames(page, 6);
            await page.waitForTimeout(150);

            // Type "move" — if Ctrl/Cmd+F focused Find Bar, the query input + dropdown will change!
            await clearTextTelemetry(page);
            await page.keyboard.type('move');
            await waitForFrames(page, 6);
            await page.waitForTimeout(150);

            const pngAfterFind = await capturePng(page, shot('b3_find_open'));
            // Find Bar input sits around x=258..422, y=60..86; dropdown opens below y=86..380, x=250..760
            const dropdownDiff = diffRegion(pngBeforeFind, pngAfterFind, { x: 250, y: 88, w: 520, h: 300 });
            const inputDiff = diffRegion(pngBeforeFind, pngAfterFind, { x: 255, y: 58, w: 240, h: 30 });

            const focusedFromWorkspace = inputDiff.changed >= 15 && dropdownDiff.changed >= 200;

            // If Ctrl/Cmd+F did not focus Find Bar from workspace, click the Find Bar directly so we still
            // accurately measure dropdown width, tab-scoping, carousel, and two-step Escape independently!
            let effectivePngAfterFind = pngAfterFind;
            if (!focusedFromWorkspace) {
                await page.mouse.click(330, 72);
                await waitForFrames(page, 4);
                await page.keyboard.press(process.platform === 'darwin' ? 'Meta+a' : 'Control+a');
                await page.keyboard.type('move');
                await waitForFrames(page, 6);
                await page.waitForTimeout(150);
                effectivePngAfterFind = await capturePng(page, shot('b3_find_open_clicked'));
            }
            const effectiveDropdownDiff = diffRegion(pngBeforeFind, effectivePngAfterFind, { x: 250, y: 88, w: 520, h: 300 });
            const dropdownWidth = effectiveDropdownDiff.bbox?.w ?? 0;
            const dropdownWidthOk = dropdownWidth >= 200;

            // Check tab-scoped: search for "costume1" while on Code tab — if tab-scoped, it should NOT list costume1!
            await page.keyboard.press(process.platform === 'darwin' ? 'Meta+a' : 'Control+a');
            await page.keyboard.type('costume1');
            await waitForFrames(page, 6);
            await page.waitForTimeout(120);
            const pngCostumeQueryOnCode = await capturePng(page, shot('b3_find_costume_on_code'));
            const costumeOnCodeDiff = diffRegion(pngBeforeFind, pngCostumeQueryOnCode, { x: 250, y: 88, w: 520, h: 300 });
            // Switch query back to "move" to check carousel ◀ 1/N ▶
            await page.keyboard.press(process.platform === 'darwin' ? 'Meta+a' : 'Control+a');
            await clearTextTelemetry(page);
            await page.keyboard.type('move');
            await waitForFrames(page, 6);
            await page.waitForTimeout(120);

            // Press Enter to select match and check for carousel ◀ 1/N ▶ (either in dropdown or beside find bar!)
            await page.keyboard.press('Enter');
            await waitForFrames(page, 6);
            await page.waitForTimeout(150);
            const pngAfterEnter = await capturePng(page, shot('b3_find_after_enter'));
            const findTexts = await getTextTelemetry(page);
            // Check for carousel region strictly to the right of the 164px find input (x=430..580, y=54..90)
            const carouselBarDiff = diffRegion(pngBeforeFind, pngAfterEnter, { x: 430, y: 54, w: 150, h: 36 });
            const hasCarouselText = [...findTexts.fillTexts, ...findTexts.measureTexts].some(
                e => /\d+\s*\/\s*\d+/.test(e.text) || e.text.includes('◀') || e.text.includes('▶')
            );
            const hasCarousel = hasCarouselText || carouselBarDiff.changed >= 40;

            // Test two-step Escape:
            // Focus Find Bar, type "move" so dropdown is open + query non-empty
            await page.mouse.click(330, 72);
            await waitForFrames(page, 4);
            await page.keyboard.press(process.platform === 'darwin' ? 'Meta+a' : 'Control+a');
            await page.keyboard.type('move');
            await waitForFrames(page, 6);
            const pngBeforeEsc = await capturePng(page, shot('b3_find_before_esc'));
            // 1st Escape: should close dropdown while keeping query/focus
            await page.keyboard.press('Escape');
            await waitForFrames(page, 6);
            const pngAfterEsc1 = await capturePng(page, shot('b3_find_after_esc1'));
            // 2nd Escape: should clear query / blur
            await page.keyboard.press('Escape');
            await waitForFrames(page, 6);
            const pngAfterEsc2 = await capturePng(page, shot('b3_find_after_esc2'));

            const esc1ChangedDropdown = diffRegion(pngBeforeEsc, pngAfterEsc1, { x: 250, y: 88, w: 520, h: 300 }).changed >= 100;
            const esc2ChangedBar = diffRegion(pngAfterEsc1, pngAfterEsc2, { x: 250, y: 54, w: 320, h: 38 }).changed >= 15;
            const twoStepEscape = esc1ChangedDropdown && esc2ChangedBar;

            // Tab-scoping check: compare "costume1" results on Code tab vs Costumes tab
            await page.mouse.click(125, 72);
            await waitForFrames(page, 6);
            const pngCostumesTabBefore = await capturePng(page, shot('b3_find_costumes_before'));
            await page.mouse.click(330, 72);
            await waitForFrames(page, 4);
            await page.keyboard.press(process.platform === 'darwin' ? 'Meta+a' : 'Control+a');
            await page.keyboard.type('costume1');
            await waitForFrames(page, 6);
            const pngCostumesTabAfter = await capturePng(page, shot('b3_find_costumes_open'));
            const costumeOnCostumeDiff = diffRegion(pngCostumesTabBefore, pngCostumesTabAfter, { x: 250, y: 88, w: 520, h: 300 });
            const tabScoped =
                costumeOnCodeDiff.changed < 80 ||
                (costumeOnCostumeDiff.changed > 0 && (costumeOnCodeDiff.bbox?.h ?? 0) < (costumeOnCostumeDiff.bbox?.h ?? 0));

            const pass =
                focusedFromWorkspace &&
                dropdownWidthOk &&
                tabScoped &&
                hasCarousel &&
                twoStepEscape &&
                diag.pageErrors.length === 0;

            const reasons = [];
            if (!focusedFromWorkspace) reasons.push(`Ctrl/Cmd+F failed when workspace focused (inputDiff=${inputDiff.changed}, dropdownDiff=${dropdownDiff.changed})`);
            if (!dropdownWidthOk) reasons.push(`Find Bar dropdown too narrow (${dropdownWidth}px < 200px)`);
            if (!tabScoped) reasons.push(`Find Bar not tab-scoped (costume1 on Code diff=${costumeOnCodeDiff.changed}px, h=${costumeOnCodeDiff.bbox?.h ?? 0})`);
            if (!hasCarousel) reasons.push(`carousel ◀ 1/N ▶ not detected (barDiff=${carouselBarDiff.changed}, text=${hasCarouselText})`);
            if (!twoStepEscape) reasons.push(`two-step Escape failed (esc1Dropdown=${esc1ChangedDropdown}, esc2Bar=${esc2ChangedBar})`);

            checks.push(
                checkResult(
                    'b3_find_bar',
                    'Find Bar: Ctrl/Cmd+F from workspace, width >= 200px, tab-scoped, carousel, two-step Escape',
                    pass,
                    {
                        modKey,
                        focusedFromWorkspace,
                        dropdownWidth,
                        dropdownBbox: effectiveDropdownDiff.bbox,
                        tabScoped,
                        costumeOnCodeDiffPx: costumeOnCodeDiff.changed,
                        costumeOnCostumeDiffPx: costumeOnCostumeDiff.changed,
                        hasCarousel,
                        carouselBarDiffPx: carouselBarDiff.changed,
                        twoStepEscape,
                        esc1ChangedDropdown,
                        esc2ChangedBar,
                    },
                    reasons.join('; ') || null
                )
            );
        } finally {
            await ctx.close();
        }
    } catch (err) {
        checks.push(checkResult('b3_find_bar', 'Find Bar checks', false, {}, err.message));
    }

    // ------------------------------------------------------------------------
    // 2. Searchable dropdowns: typed text visible (dark on white),
    //    ArrowDown+Enter selects option, non-shadow variable block dropdown is orange (not yellow)
    // ------------------------------------------------------------------------
    try {
        const ctx = await createConfiguredContext(browser, {
            localStorageInit: {
                'tw:addons': {
                    'editor-searchable-dropdowns': { enabled: true },
                },
            },
        });
        try {
            const page = await ctx.newPage();
            const diag = attachPageDiagnostics(page);
            await page.goto(editorUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
            await waitForEditorReady(page);

            // Inject two stacks in visible workspace:
            // 1) event_whenkeypressed at (40, 40) (has KEY_OPTION field_dropdown with 40+ options)
            // 2) event_whenflagclicked at (40, 180) -> next: data_setvariableto (non-shadow variable block under yellow hat!)
            const varInfo = await page.evaluate(() => {
                const stage = window.vm.runtime.getTargetForStage();
                const firstVar = Object.values(stage.variables)[0];
                return firstVar ? { id: firstVar.id, name: firstVar.name } : { id: 'myvar_id', name: 'my variable' };
            });

            await injectBlocksViaVm(page, [
                {
                    id: 'sd_key',
                    opcode: 'event_whenkeypressed',
                    inputs: {},
                    fields: { KEY_OPTION: { name: 'KEY_OPTION', value: 'space' } },
                    next: null,
                    topLevel: true,
                    shadow: false,
                    x: 40,
                    y: 40,
                },
                {
                    id: 'sd_flag',
                    opcode: 'event_whenflagclicked',
                    inputs: {},
                    fields: {},
                    next: 'sd_setvar',
                    topLevel: true,
                    shadow: false,
                    x: 40,
                    y: 180,
                },
                {
                    id: 'sd_setvar',
                    opcode: 'data_setvariableto',
                    parent: 'sd_flag',
                    inputs: { VALUE: { name: 'VALUE', block: 'sd_val', shadow: 'sd_val' } },
                    fields: { VARIABLE: { name: 'VARIABLE', value: varInfo.name, id: varInfo.id } },
                    next: null,
                    topLevel: false,
                    shadow: false,
                },
                {
                    id: 'sd_val',
                    opcode: 'text',
                    parent: 'sd_setvar',
                    inputs: {},
                    fields: { TEXT: { name: 'TEXT', value: '0' } },
                    next: null,
                    topLevel: false,
                    shadow: true,
                },
            ]);

            const pngBase = await capturePng(page, shot('b3_sd_base'));

            // Find ONLY the event_whenkeypressed yellow block in workspace (x=320..620, y=95..172)
            // so we don't include sd_flag below it!
            const keyBlockRegion = scanRegion(
                pngBase,
                { x: 315, y: 95, w: 300, h: 77 },
                (r, g, b) => r > 225 && g > 170 && g < 210 && b < 40
            );
            // Inside "when [space v] key pressed" at zoom=0.675: "when" is ~36px, dropdown pill center is ~x + 64, y + h * 0.60
            const keyDropdownClick = keyBlockRegion.bbox
                ? {
                      x: Math.round(keyBlockRegion.bbox.x + 64),
                      y: Math.round(keyBlockRegion.bbox.y + keyBlockRegion.bbox.h * 0.60),
                  }
                : { x: 404, y: 138 };

            await page.mouse.click(keyDropdownClick.x, keyDropdownClick.y);
            await waitForFrames(page, 8);
            await page.waitForTimeout(300);
            const pngKeyDdEmpty = await capturePng(page, shot('b3_sd_key_open'));

            // Measure dropdown popup bbox
            const keyDdDiff = diffRegion(pngBase, pngKeyDdEmpty, { x: 310, y: 100, w: 460, h: 520 });

            // Type "arrow" into the searchable dropdown search box
            await page.keyboard.type('arrow');
            await waitForFrames(page, 6);
            await page.waitForTimeout(150);
            const pngKeyDdTyped = await capturePng(page, shot('b3_sd_key_typed'));

            // Check the focused `.u-dropdown-searchbar` for DARK glyph pixels. The typed text
            // "arrow" must be dark on white, not invisible white on white.
            //
            // The band must be located, not assumed: the diff bbox top is the opened trigger pill
            // (repainted `quaternary`, `reference/scratch-blocks/core/field_dropdown.js:250-258`),
            // and the popup begins `PADDING_Y = 20` below the field plus the 8px arrow tip
            // (`core/dropdowndiv.js:70,89`). See `findSearchBand`.
            //
            // Measure the glyph *extent*, not the raw dark-pixel count: the blinking text caret is a
            // 2px `#404040` bar (egui `text_selection::visuals::paint_text_cursor`) whose blink phase
            // differs between the two captures, so a count difference alone can be as small as the
            // caret and would make this flaky. Real text "arrow" at 13px spans ~30px across many
            // columns, which the caret never does.
            let typedDarkPixels = 0;
            let typedTextSpanPx = 0;
            let typedTextColumns = 0;
            let searchBoxWhitePixels = 0;
            let searchBand = null;
            if (keyDdDiff.bbox) {
                searchBand = findSearchBand(pngKeyDdTyped, keyDdDiff.bbox);
                if (searchBand) {
                    searchBoxWhitePixels = scanRegion(pngKeyDdTyped, searchBand, (r, g, b) => luminance(r, g, b) > 220).matches;
                    const darkRuns = png => {
                        const xs = [];
                        for (let y = searchBand.y; y < searchBand.y + searchBand.h; y++) {
                            for (let x = searchBand.x; x < searchBand.x + searchBand.w; x++) {
                                const idx = (y * png.width + x) * 4;
                                if (luminance(png.data[idx], png.data[idx + 1], png.data[idx + 2]) < 120) {
                                    xs.push(x);
                                }
                            }
                        }
                        return xs;
                    };
                    // The empty, focused input contains only the blinking caret (a 2px vertical bar).
                    // Exclude that column so neither caret blink phase can decide the result.
                    const beforeXs = darkRuns(pngKeyDdEmpty);
                    const caret =
                        beforeXs.length > 0 && beforeXs.length <= 8
                            ? [Math.min(...beforeXs), Math.max(...beforeXs)]
                            : null;
                    const afterXs = darkRuns(pngKeyDdTyped).filter(
                        x => !caret || x < caret[0] || x > caret[1]
                    );
                    typedDarkPixels = afterXs.length;
                    typedTextSpanPx = afterXs.length > 0 ? Math.max(...afterXs) - Math.min(...afterXs) + 1 : 0;
                    typedTextColumns = new Set(afterXs).size;
                }
            }
            // "arrow" at 13px bold spans well over 20px across many columns; a caret never does.
            const typedTextVisible =
                searchBoxWhitePixels >= 100 && typedTextSpanPx >= 20 && typedTextColumns >= 10;

            // Press ArrowDown + Enter to select an option from filtered results ("up arrow" / "down arrow" / "right arrow" / "left arrow")
            await page.keyboard.press('ArrowDown');
            await waitForFrames(page, 3);
            await page.keyboard.press('Enter');
            await waitForFrames(page, 6);
            await page.waitForTimeout(200);

            const keyFieldAfter = await page.evaluate(() => {
                const b = window.vm?.editingTarget?.blocks?._blocks?.sd_key;
                return b?.fields?.KEY_OPTION?.value ?? null;
            });
            const arrowEnterSelected = typeof keyFieldAfter === 'string' && keyFieldAfter !== 'space' && keyFieldAfter.includes('arrow');

            // Close any remaining popup with Escape
            await page.keyboard.press('Escape');
            await waitForFrames(page, 4);

            // Now find the orange data_setvariableto block underneath event_whenflagclicked (y=200..360)
            const pngBeforeVar = await capturePng(page, shot('b3_sd_before_var'));
            const orangeBlock = scanRegion(
                pngBeforeVar,
                { x: 315, y: 200, w: 300, h: 180 },
                (r, g, b) => r > 225 && g >= 115 && g <= 165 && b < 55
            );
            // In "set [my variable v] to [0]" at zoom=0.675: "set" is ~24px, variable dropdown center is ~x + 62, y + h/2
            const varDropdownClick = orangeBlock.bbox
                ? {
                      x: Math.round(orangeBlock.bbox.x + 62),
                      y: Math.round(orangeBlock.bbox.y + orangeBlock.bbox.h / 2),
                  }
                : { x: 400, y: 270 };

            await page.mouse.click(varDropdownClick.x, varDropdownClick.y);
            await waitForFrames(page, 8);
            await page.waitForTimeout(300);
            const pngVarDd = await capturePng(page, shot('b3_sd_var_open'));

            // Measure newly opened dropdown below the orange block
            const varDdDiff = diffRegion(pngBeforeVar, pngVarDd, {
                x: 310,
                y: orangeBlock.bbox ? orangeBlock.bbox.y + orangeBlock.bbox.h + 2 : 285,
                w: 440,
                h: 340,
            });

            let orangePx = 0;
            let yellowPx = 0;
            let ddAvgRgb = null;
            if (varDdDiff.bbox) {
                // Orange (#FF8C1A / #DB6E00): R > 200, G in 95..162, B < 60
                const oScan = scanRegion(pngVarDd, varDdDiff.bbox, (r, g, b) => r > 200 && g >= 95 && g <= 162 && b < 60);
                // Yellow (#FFBF00 / #CC9900): R > 200, G >= 168, B < 60
                const yScan = scanRegion(pngVarDd, varDdDiff.bbox, (r, g, b) => r > 200 && g >= 168 && b < 60);
                orangePx = oScan.matches;
                yellowPx = yScan.matches;
                ddAvgRgb = oScan.avgRgb || yScan.avgRgb;
            }
            const varDropdownIsOrange = orangePx >= 500 && orangePx > yellowPx * 3;

            const pass = typedTextVisible && arrowEnterSelected && varDropdownIsOrange && diag.pageErrors.length === 0;
            const reasons = [];
            if (!typedTextVisible) reasons.push(`searchable dropdown typed text not visible (searchBand=${JSON.stringify(searchBand)}, whiteBgPx=${searchBoxWhitePixels}, darkPx=${typedDarkPixels}, spanPx=${typedTextSpanPx}, cols=${typedTextColumns})`);
            if (!arrowEnterSelected) reasons.push(`ArrowDown+Enter did not select option (KEY_OPTION remained ${JSON.stringify(keyFieldAfter)})`);
            if (!varDropdownIsOrange) reasons.push(`non-shadow variable dropdown not orange (orangePx=${orangePx}, yellowPx=${yellowPx}, avgRgb=${JSON.stringify(ddAvgRgb)})`);

            checks.push(
                checkResult(
                    'b3_searchable_dropdowns',
                    'Searchable dropdowns: dark typed text, ArrowDown+Enter select, orange non-shadow variable dropdown',
                    pass,
                    {
                        keyDropdownClick,
                        keyDdBbox: keyDdDiff.bbox,
                        searchBand,
                        searchBoxWhitePixels,
                        typedDarkPixels,
                        typedTextSpanPx,
                        typedTextColumns,
                        typedTextVisible,
                        keyFieldAfter,
                        arrowEnterSelected,
                        varDropdownClick,
                        varDdBbox: varDdDiff.bbox,
                        orangePx,
                        yellowPx,
                        varDropdownIsOrange,
                    },
                    reasons.join('; ') || null
                )
            );
        } finally {
            await ctx.close();
        }
    } catch (err) {
        checks.push(checkResult('b3_searchable_dropdowns', 'Searchable dropdowns checks', false, {}, err.message));
    }

    // ------------------------------------------------------------------------
    // 3. middle-click-popup: parses "move 42" and respects viewport % sizing
    // ------------------------------------------------------------------------
    try {
        // Set popup_width=30 (%), popup_max_height=40 (%) at 1280x720:
        // Viewport % sizing => width ≈ 0.30 * 1280 = 384px (vs buggy 30 * 16 = 480px!).
        // And check a second viewport width (1024px) or exact 384px vs 480px!
        const ctx = await createConfiguredContext(browser, {
            localStorageInit: {
                'tw:addons': {
                    'middle-click-popup': {
                        enabled: true,
                        popup_scale: 48,
                        popup_width: 30,
                        popup_max_height: 40,
                    },
                },
            },
        });
        try {
            const page = await ctx.newPage();
            const diag = attachPageDiagnostics(page);
            await page.goto(editorUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
            await waitForEditorReady(page);

            const pngBefore = await capturePng(page, shot('b3_mcp_before'));
            // Middle-click empty workspace at (400, 220)
            await page.mouse.click(400, 220, { button: 'middle' });
            await waitForFrames(page, 6);
            await page.waitForTimeout(150);
            const pngPopup = await capturePng(page, shot('b3_mcp_open'));

            const popupDiff = diffRegion(pngBefore, pngPopup, { x: 350, y: 180, w: 620, h: 480 });
            const measuredW = popupDiff.bbox?.w ?? 0;
            const measuredH = popupDiff.bbox?.h ?? 0;
            // Expected width = 30% of 1280 = 384px (+ frame padding ~12-20px => 360..425px; buggy 30*16 = 480+16 = ~496px!)
            // Expected max height = 40% of 720 = 288px (+ input & padding ~40-60px => <= 375px; buggy 40*16 = 640px!)
            const expectedW = 1280 * 0.30;
            const widthMatchesViewportPct = measuredW >= expectedW - 35 && measuredW <= expectedW + 45;
            const heightMatchesViewportPct = measuredH >= 120 && measuredH <= 720 * 0.40 + 90;

            // Type "move 42" and press Enter
            await page.keyboard.type('move 42');
            await waitForFrames(page, 6);
            await page.waitForTimeout(150);
            await capturePng(page, shot('b3_mcp_typed_move42'));

            await page.keyboard.press('Enter');
            await waitForFrames(page, 8);
            await page.waitForTimeout(250);
            await capturePng(page, shot('b3_mcp_after_enter'));

            const vmBlocks = await page.evaluate(() => {
                const blocks = window.vm?.editingTarget?.blocks?._blocks ?? {};
                const moves = Object.values(blocks).filter(b => b.opcode === 'motion_movesteps');
                const move = moves[0] || null;
                const stepsId = move?.inputs?.STEPS?.block || move?.inputs?.STEPS?.shadow || null;
                const stepsBlock = stepsId ? blocks[stepsId] : null;
                const stepsNum = stepsBlock?.fields?.NUM?.value ?? null;
                return {
                    totalBlocks: Object.keys(blocks).length,
                    moveCount: moves.length,
                    stepsNum,
                };
            });

            const parsedMove42 = vmBlocks.moveCount >= 1 && String(vmBlocks.stepsNum) === '42';
            const viewportPctSizingOk = widthMatchesViewportPct && heightMatchesViewportPct;

            const pass = parsedMove42 && viewportPctSizingOk && diag.pageErrors.length === 0;
            const reasons = [];
            if (!parsedMove42) reasons.push(`middle-click-popup did not insert "move 42" (moveCount=${vmBlocks.moveCount}, stepsNum=${JSON.stringify(vmBlocks.stepsNum)})`);
            if (!widthMatchesViewportPct) reasons.push(`popup width=${measuredW}px does not match 30% of 1280px (~384px)`);
            if (!heightMatchesViewportPct) reasons.push(`popup height=${measuredH}px does not match 40% of 720px (<=378px)`);

            checks.push(
                checkResult(
                    'b3_middle_click_popup',
                    'middle-click-popup: parses "move 42" and respects viewport % sizing',
                    pass,
                    {
                        popupBbox: popupDiff.bbox,
                        measuredW,
                        expectedW,
                        measuredH,
                        widthMatchesViewportPct,
                        heightMatchesViewportPct,
                        vmBlocks,
                        parsedMove42,
                    },
                    reasons.join('; ') || null
                )
            );
        } finally {
            await ctx.close();
        }
    } catch (err) {
        checks.push(checkResult('b3_middle_click_popup', 'middle-click-popup checks', false, {}, err.message));
    }

    return checks;
}

// ============================================================================
// BATCH 4
// ============================================================================

async function runBatch4({ baseUrl, editorUrl }, browser) {
    const checks = [];

    // ------------------------------------------------------------------------
    // 1. folders addon: rename sprites/costumes/sounds with Folder//name,
    //    verify folder tile renders, expands/collapses, and right-click menu has folder actions
    // ------------------------------------------------------------------------
    try {
        const ctx = await createConfiguredContext(browser, {
            localStorageInit: {
                'tw:addons': {
                    folders: { enabled: true },
                },
            },
        });
        try {
            const page = await ctx.newPage();
            const diag = attachPageDiagnostics(page);
            await page.goto(editorUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
            await waitForEditorReady(page);

            // Rename Sprite1 -> "Hero//Cat", duplicate & rename -> "Hero//Dog",
            // rename costume1 -> "Poses//Walk", duplicate & rename -> "Poses//Jump",
            // add/rename a sound -> "SFX//Meow".
            await clearTextTelemetry(page);
            await page.evaluate(async () => {
                const vm = window.vm;
                const s1 = vm.editingTarget;
                vm.renameSprite(s1.id, 'Hero//Cat');
                vm.renameCostume(0, 'Poses//Walk');
                await vm.duplicateCostume(0);
                vm.renameCostume(1, 'Poses//Jump');
                if (s1.getSounds().length > 0) {
                    vm.renameSound(0, 'SFX//Meow');
                } else {
                    await window.rustwarpHost.send(JSON.stringify({
                        type: 'raw',
                        method: 'addSound',
                        args_json: JSON.stringify({
                            name: 'SFX//Meow',
                            samples: [0, 0.2, -0.2, 0],
                            sampleRate: 44100,
                        }),
                    }));
                }
                await vm.duplicateSprite(s1.id);
                const s2 = vm.editingTarget;
                vm.renameSprite(s2.id, 'Hero//Dog');
                vm.setEditingTarget(s1.id);
                vm.emitTargetsUpdate();
            });
            await waitForFrames(page, 10);
            await page.waitForTimeout(300);

            const spritePaneCollapsedPng = await capturePng(page, shot('b4_folders_sprites_initial'));
            const spriteText = await getTextTelemetry(page);
            // Check fillTexts (painted strings, not measureText ellipsis prefixes!)
            const paintedSpriteStrings = spriteText.fillTexts.map(e => e.text);
            const sawFolderNameHero = paintedSpriteStrings.some(t => t === 'Hero' || t.startsWith('Hero ('));
            const sawRawDividerInSprites = paintedSpriteStrings.some(t => t.includes('Hero//'));

            // Sprite list tiles live inside target_wrapper x=790..1200, y=560..715.
            // First tile center is around (826, 616). Click to toggle expand/collapse!
            await clearTextTelemetry(page);
            await page.mouse.click(826, 616);
            await waitForFrames(page, 8);
            await page.waitForTimeout(250);
            const spritePaneToggledPng = await capturePng(page, shot('b4_folders_sprites_toggled'));
            const toggledText = await getTextTelemetry(page);
            const toggledStrings = toggledText.fillTexts.map(e => e.text);
            const expandDiff = diffRegion(spritePaneCollapsedPng, spritePaneToggledPng, {
                x: 790,
                y: 560,
                w: 410,
                h: 155,
            });
            const sawChildNamesOnToggle =
                toggledStrings.some(t => t === 'Cat' || t === 'Dog') ||
                paintedSpriteStrings.some(t => t === 'Cat' || t === 'Dog');

            // Click again to collapse back and verify it toggles back
            await page.mouse.click(826, 616);
            await waitForFrames(page, 8);
            await page.waitForTimeout(200);
            const spritePaneRecollapsedPng = await capturePng(page, shot('b4_folders_sprites_recollapsed'));
            const collapseDiff = diffRegion(spritePaneToggledPng, spritePaneRecollapsedPng, {
                x: 790,
                y: 560,
                w: 410,
                h: 155,
            });
            const expandCollapseWorks = expandDiff.changed >= 250 && collapseDiff.changed >= 250;

            // Right-click folder/sprite tile at (826, 616) and check context menu for folder actions
            await clearTextTelemetry(page);
            await page.mouse.click(826, 616, { button: 'right' });
            await waitForFrames(page, 8);
            await page.waitForTimeout(200);
            await capturePng(page, shot('b4_folders_context_menu'));
            const menuText = await getTextTelemetry(page);
            const menuStrings = [
                ...menuText.fillTexts.map(e => e.text),
                ...menuText.measureTexts.map(e => e.text),
            ];
            const hasFolderContextAction = menuStrings.some(t =>
                /folder/i.test(t)
            );
            // Dismiss context menu
            await page.keyboard.press('Escape');
            await waitForFrames(page, 4);

            // Check Costumes tab for "Poses" folder tile (not raw "Poses//Walk")
            await clearTextTelemetry(page);
            await page.mouse.click(125, 72);
            await waitForFrames(page, 8);
            await page.waitForTimeout(250);
            await capturePng(page, shot('b4_folders_costumes'));
            const costumeText = await getTextTelemetry(page);
            const costumeStrings = costumeText.fillTexts.map(e => e.text);
            const sawFolderPoses = costumeStrings.some(t => t === 'Poses' || t.startsWith('Poses ('));
            const sawRawDividerInCostumes = costumeStrings.some(t => t.includes('Poses//'));

            // Check Sounds tab for "SFX" folder tile (Sounds tab center is x=258, y=72)
            await clearTextTelemetry(page);
            await page.mouse.click(258, 72);
            await waitForFrames(page, 8);
            await page.waitForTimeout(250);
            await capturePng(page, shot('b4_folders_sounds'));
            const soundText = await getTextTelemetry(page);
            const soundStrings = soundText.fillTexts.map(e => e.text);
            const sawFolderSfx = soundStrings.some(t => t === 'SFX' || t.startsWith('SFX ('));
            const sawRawDividerInSounds = soundStrings.some(t => t.includes('SFX//'));

            const folderTilesRender =
                sawFolderNameHero &&
                !sawRawDividerInSprites &&
                sawFolderPoses &&
                !sawRawDividerInCostumes &&
                sawFolderSfx &&
                !sawRawDividerInSounds;

            const pass =
                folderTilesRender &&
                expandCollapseWorks &&
                sawChildNamesOnToggle &&
                hasFolderContextAction &&
                diag.pageErrors.length === 0;

            const reasons = [];
            if (!folderTilesRender) {
                reasons.push(
                    `folder tiles missing or raw '//' shown (Hero=${sawFolderNameHero}/raw=${sawRawDividerInSprites}, Poses=${sawFolderPoses}/raw=${sawRawDividerInCostumes}, SFX=${sawFolderSfx}/raw=${sawRawDividerInSounds})`
                );
            }
            if (!expandCollapseWorks) {
                reasons.push(`folder expand/collapse did not toggle pane (expandDiff=${expandDiff.changed}px, collapseDiff=${collapseDiff.changed}px)`);
            }
            if (!hasFolderContextAction) {
                reasons.push(`right-click context menu has no folder actions (menu texts sample=${JSON.stringify([...new Set(menuStrings)].slice(0, 10))})`);
            }

            checks.push(
                checkResult(
                    'b4_folders_addon',
                    'folders addon: folder tiles in sprites/costumes/sounds, expand/collapse, folder context menu',
                    pass,
                    {
                        sawFolderNameHero,
                        sawRawDividerInSprites,
                        sawFolderPoses,
                        sawRawDividerInCostumes,
                        sawFolderSfx,
                        sawRawDividerInSounds,
                        expandDiffPx: expandDiff.changed,
                        collapseDiffPx: collapseDiff.changed,
                        sawChildNamesOnToggle,
                        hasFolderContextAction,
                        contextMenuSample: [...new Set(menuStrings)].slice(0, 12),
                    },
                    reasons.join('; ') || null
                )
            );
        } finally {
            await ctx.close();
        }
    } catch (err) {
        checks.push(checkResult('b4_folders_addon', 'folders addon checks', false, {}, err.message));
    }

    // ------------------------------------------------------------------------
    // 2. drag-drop & reorder-custom-inputs: Make a Block exposes < / > reorder arrows
    //    and preserves reordered argument order on OK
    // ------------------------------------------------------------------------
    try {
        const ctx = await createConfiguredContext(browser, {
            localStorageInit: {
                'tw:addons': {
                    'drag-drop': { enabled: true },
                    'reorder-custom-inputs': { enabled: true },
                },
            },
        });
        try {
            const page = await ctx.newPage();
            const diag = attachPageDiagnostics(page);
            await page.goto(editorUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
            await waitForEditorReady(page);

            // Open My Blocks category (30, 483) then click "Make a Block" (145, 150).
            //
            // Root cause of the old b4 failures: selecting a category eases the flyout scroll
            // toward it (`+= remaining * 0.3` per egui frame in crates/rw-blocks/src/input.rs), and
            // a press inside the flyout cancelled that pending scroll, freezing the flyout
            // mid-slide. The check only waited 8 rAF ticks + 300ms (~1-3 SwiftShader frames, which
            // measure 153ms average / 417ms p95 in CI), so it clicked during the jump, froze the
            // flyout short of My Blocks, and then the x=145 "fallback" clicks — outside the
            // 700px-wide centered egui::Modal (x=290..990) — dismissed any dialog that did open.
            // `rw-blocks` now snaps a pending category scroll on press, and this check polls
            // painted text on the wall clock and only ever re-clicks the flyout button.
            await clearTextTelemetry(page);
            let flyoutReady = false;
            let categoryAttempts = 0;
            while (!flyoutReady && categoryAttempts < 3) {
                categoryAttempts++;
                await page.mouse.click(30, 483);
                flyoutReady = await waitForPaintedText(page, 'Make a Block', { timeoutMs: 3000 });
            }

            // Clear before every attempt so a "Make a Block" hit can only come from the dialog
            // header; the flyout button paints the same string but is already rasterized/cached.
            let modalVisible = false;
            let modalAttempts = 0;
            while (!modalVisible && modalAttempts < 3) {
                modalAttempts++;
                await clearTextTelemetry(page);
                await page.mouse.click(145, 150);
                modalVisible = await waitForPaintedText(page, 'Make a Block', { timeoutMs: 8000 });
            }
            const modalTextSample = await samplePaintedTexts(page, 16);

            const previewRegion = { x: 300, y: 120, w: 680, h: 150 };
            const readPreview = png => scanRegion(
                png,
                previewRegion,
                (r, g, b) => r > 230 && g >= 85 && g <= 125 && b >= 110 && b <= 150
            );
            // Wait for each card to become interactive and for the new field to appear and
            // receive focus before typing. The header can paint a frame ahead of card hit testing.
            const addInput = async (cardX, label) => {
                const before = readPreview(await capturePng(page)).bbox;
                if (!before) throw new Error(`Make a Block preview missing before adding ${label}`);
                await page.mouse.move(cardX, 390);
                await page.waitForFunction(() =>
                    document.getElementById('rustwarp-canvas')?.style.cursor === 'pointer',
                    null, { timeout: 5000 });
                await page.mouse.click(cardX, 390);
                let fieldAdded = false;
                for (let attempt = 0; attempt < 8 && !fieldAdded; attempt++) {
                    await page.waitForTimeout(150);
                    const after = readPreview(await capturePng(page)).bbox;
                    fieldAdded = Boolean(after && after.w > before.w);
                }
                if (!fieldAdded) throw new Error(`Click did not add the ${label} field to the procedure preview`);
                await page.waitForFunction(() => {
                    const input = document.activeElement;
                    return input?.tagName === 'INPUT' &&
                        input.previousElementSibling?.id === 'rustwarp-canvas' &&
                        input.style.pointerEvents === 'none';
                }, null, { timeout: 5000 });
                await clearTextTelemetry(page);
                await page.keyboard.type(label);
                return waitForPaintedText(page, label, { timeoutMs: 5000 });
            };
            const firstArgPainted = await addInput(425, 'firstArg');
            // Adding the second input leaves part 2 ("secondBool") focused.
            const secondBoolPainted = await addInput(640, 'secondBool');

            let previewPngBeforeReorder = await capturePng(page, shot('b4_reorder_before'));
            let pinkBlock = readPreview(previewPngBeforeReorder);
            // The preview repaints on its own egui frame; re-capture instead of scanning a frame
            // that still shows the dialog before the inputs were added.
            for (let attempt = 0; attempt < 2 && !pinkBlock.bbox; attempt++) {
                await page.waitForTimeout(300);
                previewPngBeforeReorder = await capturePng(page, shot('b4_reorder_before'));
                pinkBlock = readPreview(previewPngBeforeReorder);
            }
            // Every argument editor is a white shadow reporter in TurboWarp, so a
            // white-pixel bbox spans all of them. The remove icon and reorder arrows are
            // orange, are only painted for the focused part, and are centred on its pill,
            // so use their bbox centre as the focused pill centre.
            const activeControls = pinkBlock.bbox
                ? scanRegion(
                      previewPngBeforeReorder,
                      {
                          x: pinkBlock.bbox.x,
                          y: pinkBlock.bbox.y - 60,
                          w: pinkBlock.bbox.w,
                          h: 60,
                      },
                      (r, g, b) => r > 220 && g > 60 && g < 160 && b < 100
                  )
                : { bbox: null };
            const focusedPill = {
                bbox: activeControls.bbox
                    ? {
                          x: Math.round(
                              activeControls.bbox.x + activeControls.bbox.w / 2 - 1
                          ),
                          y: pinkBlock.bbox.y + 6,
                          w: 2,
                          h: Math.max(10, pinkBlock.bbox.h - 8),
                      }
                    : null,
            };

            // Look for a '<' reorder arrow button near the focused pill:
            // TurboWarp / RustWarp places '<' either:
            //   (a) below-left of the focused pill (y = pill.bottom + 8..44, x = pill.cx - 48..pill.cx - 8)
            //   (b) above-left of the remove icon (y = pill.top - 42..pill.top - 6, x = pill.cx - 56..pill.cx - 14)
            // Preview bg is ui_primary (#e9f1fc = 233,241,252). Any icon/arrow pixels differ significantly from ui_primary.
            const isArrowOrIconPixel = (r, g, b) =>
                Math.abs(r - 233) + Math.abs(g - 241) + Math.abs(b - 252) > 45;

            let leftArrowTarget = null;
            if (focusedPill.bbox) {
                const pillCx = Math.round(focusedPill.bbox.x + focusedPill.bbox.w / 2);
                const aboveLeftZone = {
                    x: pillCx - 54,
                    y: focusedPill.bbox.y - 40,
                    w: 38,
                    h: 32,
                };
                const belowLeftZone = {
                    x: pillCx - 46,
                    y: focusedPill.bbox.y + focusedPill.bbox.h + 10,
                    w: 40,
                    h: 36,
                };
                const aboveScan = scanRegion(previewPngBeforeReorder, aboveLeftZone, isArrowOrIconPixel);
                const belowScan = scanRegion(previewPngBeforeReorder, belowLeftZone, isArrowOrIconPixel);
                const chosen = aboveScan.matches >= 14 ? aboveScan : belowScan.matches >= 14 ? belowScan : null;
                if (chosen?.bbox) {
                    leftArrowTarget = {
                        x: Math.round(chosen.bbox.x + chosen.bbox.w / 2),
                        y: Math.round(chosen.bbox.y + chosen.bbox.h / 2),
                        matches: chosen.matches,
                        placement: chosen === aboveScan ? 'above-left' : 'below-left',
                    };
                }
            }

            let previewChangedOnArrowClick = false;
            let reorderChangedPx = 0;
            if (leftArrowTarget) {
                await page.mouse.click(leftArrowTarget.x, leftArrowTarget.y);
                // The reordered preview appears on the next egui frame; re-capture instead of
                // measuring a screenshot that still shows the old order.
                for (let attempt = 0; attempt < 3 && !previewChangedOnArrowClick; attempt++) {
                    await page.waitForTimeout(attempt === 0 ? 150 : 300);
                    const previewPngAfterReorder = await capturePng(page, shot('b4_reorder_after'));
                    const reorderDiff = diffRegion(previewPngBeforeReorder, previewPngAfterReorder, {
                        x: 300,
                        y: 120,
                        w: 680,
                        h: 160,
                    });
                    reorderChangedPx = reorderDiff.changed;
                    previewChangedOnArrowClick = reorderDiff.changed >= 80;
                }
            }

            // Click OK (920, 528) and check resulting VM procedures_prototype argument order.
            await page.mouse.click(920, 528);
            const readProcedureDefinition = () =>
                page.evaluate(() => {
                    const blocks = window.vm?.editingTarget?.blocks?._blocks ?? {};
                    const defs = Object.values(blocks).filter(b => b.opcode === 'procedures_definition');
                    const def = defs[0] || null;
                    const protoId = def?.inputs?.custom_block?.block || def?.inputs?.custom_block?.shadow || null;
                    const proto = protoId ? blocks[protoId] : null;
                    let argNames = [];
                    try {
                        argNames = JSON.parse(proto?.mutation?.argumentnames || '[]');
                    } catch {
                        argNames = [];
                    }
                    return {
                        defCount: defs.length,
                        proccode: proto?.mutation?.proccode ?? null,
                        argNames,
                    };
                });
            // The dialog closes on the egui frame that handles the OK click, and the block reaches
            // the VM in that same frame; poll instead of assuming one rAF tick is enough.
            let vmCheck = await readProcedureDefinition();
            for (let attempt = 0; attempt < 10 && vmCheck.defCount < 1; attempt++) {
                await page.waitForTimeout(300);
                vmCheck = await readProcedureDefinition();
            }
            await page.waitForTimeout(200);
            await capturePng(page, shot('b4_reorder_created'));

            // Reordering secondBool (<) left of firstArg puts %b BEFORE %s!
            const orderSwappedInVm =
                typeof vmCheck.proccode === 'string' &&
                vmCheck.proccode.includes('%b') &&
                (vmCheck.proccode.includes('%s') || vmCheck.proccode.includes('%n')) &&
                vmCheck.proccode.indexOf('%b') < Math.max(vmCheck.proccode.indexOf('%s'), vmCheck.proccode.indexOf('%n'));

            const pass =
                modalVisible &&
                Boolean(leftArrowTarget) &&
                previewChangedOnArrowClick &&
                orderSwappedInVm &&
                diag.pageErrors.length === 0;

            const reasons = [];
            if (!flyoutReady) reasons.push('My Blocks flyout never painted the "Make a Block" button');
            if (!modalVisible) reasons.push('Make a Block modal did not open');
            if (!leftArrowTarget) reasons.push('no < reorder arrow control rendered near focused custom block input');
            if (leftArrowTarget && !previewChangedOnArrowClick) reasons.push('clicking < arrow did not change preview layout');
            if (!orderSwappedInVm) {
                reasons.push(`VM procedures_prototype did not preserve reordered inputs (proccode=${JSON.stringify(vmCheck.proccode)}, argNames=${JSON.stringify(vmCheck.argNames)})`);
            }

            checks.push(
                checkResult(
                    'b4_drag_drop_and_reorder_inputs',
                    'drag-drop + reorder-custom-inputs: < / > reorder arrows in Make a Block preserve arg order on OK',
                    pass,
                    {
                        flyoutReady,
                        categoryAttempts,
                        modalVisible,
                        modalAttempts,
                        firstArgPainted,
                        secondBoolPainted,
                        modalTextSample,
                        pinkBlockBbox: pinkBlock.bbox,
                        focusedPillBbox: focusedPill.bbox,
                        leftArrowTarget,
                        previewChangedOnArrowClick,
                        reorderChangedPx,
                        vmCheck,
                        orderSwappedInVm,
                        consoleErrors: diag.consoleErrors,
                        pageErrors: diag.pageErrors,
                    },
                    reasons.join('; ') || null
                )
            );
        } finally {
            await ctx.close();
        }
    } catch (err) {
        checks.push(checkResult('b4_drag_drop_and_reorder_inputs', 'drag-drop & reorder-custom-inputs checks', false, {}, err.message));
    }

    return checks;
}

// ============================================================================
// BATCH 5
// ============================================================================

async function runBatch5({ baseUrl, editorUrl }, browser) {
    const checks = [];

    // ------------------------------------------------------------------------
    // 1. Stage drag style disabled in Fullscreen & ?player=1 + offstage mouse clamping (-240, -180)
    // ------------------------------------------------------------------------
    try {
        async function testDragStyleInMode(page, label) {
            const stageBox = await page.locator('#stage').boundingBox();
            if (!stageBox || stageBox.width < 100) {
                return { ok: false, error: `#stage bounding box missing in ${label}` };
            }
            const cx = Math.round(stageBox.x + stageBox.width / 2);
            const cy = Math.round(stageBox.y + stageBox.height / 2);

            // (a) Non-draggable sprite must stay at (0, 0) when dragged
            await page.evaluate(() => {
                const s = window.vm.runtime.targets.find(t => !t.isStage);
                s.setDraggable(false);
                s.setXY(0, 0);
                window.vm.renderer.draw();
            });
            await waitForFrames(page, 4);
            await page.mouse.move(cx, cy);
            await page.mouse.down();
            await page.mouse.move(cx + 80, cy - 50, { steps: 10 });
            await waitForFrames(page, 4);
            const nonDragMid = await page.evaluate(() => {
                const s = window.vm.runtime.targets.find(t => !t.isStage);
                return { x: s.x, y: s.y };
            });
            await page.mouse.up();
            await waitForFrames(page, 4);
            const nonDragAfter = await page.evaluate(() => {
                const s = window.vm.runtime.targets.find(t => !t.isStage);
                return { x: s.x, y: s.y };
            });
            const nonDraggableStayedAtOrigin =
                Math.hypot(nonDragMid.x, nonDragMid.y) < 1 && Math.hypot(nonDragAfter.x, nonDragAfter.y) < 1;

            // (b) Draggable sprite must update (x, y) LIVE during drag (not deferred behind dragPreview!)
            await page.evaluate(() => {
                const s = window.vm.runtime.targets.find(t => !t.isStage);
                s.setDraggable(true);
                s.setXY(0, 0);
                window.vm.renderer.draw();
            });
            await waitForFrames(page, 4);
            await page.mouse.move(cx, cy);
            await page.mouse.down();
            await page.mouse.move(cx + 80, cy - 50, { steps: 10 });
            await waitForFrames(page, 4);
            const dragMid = await page.evaluate(() => {
                const s = window.vm.runtime.targets.find(t => !t.isStage);
                const previewHidden = document.getElementById('drag-preview')?.hidden ?? true;
                return { x: s.x, y: s.y, previewHidden };
            });
            await page.mouse.up();
            await waitForFrames(page, 4);
            const dragAfter = await page.evaluate(() => {
                const s = window.vm.runtime.targets.find(t => !t.isStage);
                return { x: s.x, y: s.y };
            });
            const draggableUpdatedLive =
                Math.hypot(dragMid.x, dragMid.y) > 20 && dragMid.previewHidden === true && Math.hypot(dragAfter.x, dragAfter.y) > 20;

            return {
                ok: nonDraggableStayedAtOrigin && draggableUpdatedLive,
                stageBox,
                nonDragMid,
                nonDragAfter,
                nonDraggableStayedAtOrigin,
                dragMid,
                dragAfter,
                draggableUpdatedLive,
            };
        }

        // Part A: ?player=1
        const ctxPlayer = await createConfiguredContext(browser);
        let playerResult = {};
        try {
            const page = await ctxPlayer.newPage();
            await page.goto(`${baseUrl}?player=1`, { waitUntil: 'domcontentloaded', timeout: 20000 });
            await waitForEditorReady(page);
            // Dismiss green-flag overlay by clicking stage center once
            const box = await page.locator('#stage').boundingBox();
            if (box) {
                await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
                await waitForFrames(page, 6);
            }
            playerResult = await testDragStyleInMode(page, 'player');
            await capturePng(page, shot('b5_player_drag'));
        } finally {
            await ctxPlayer.close();
        }

        // Part B & C: Normal editor -> Fullscreen drag style + offstage mouse clamping
        const ctxEditor = await createConfiguredContext(browser);
        let fullscreenResult = {};
        let offstageResult = {};
        try {
            const page = await ctxEditor.newPage();
            await page.goto(editorUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
            await waitForEditorReady(page);

            // Part C first (normal editor stage at x=791, y=93, w=480, h=360)
            const stageBox = await page.locator('#stage').boundingBox();
            const cx = Math.round(stageBox.x + stageBox.width / 2);
            const cy = Math.round(stageBox.y + stageBox.height / 2);
            await page.mouse.move(cx, cy);
            await waitForFrames(page, 3);
            const mouseCenter = await page.evaluate(() => ({
                x: window.vm.runtime.ioDevices.mouse.getScratchX(),
                y: window.vm.runtime.ioDevices.mouse.getScratchY(),
            }));

            // Move 30px outside left edge and 30px outside bottom edge of stage
            await page.mouse.move(stageBox.x - 30, stageBox.y + stageBox.height + 30, { steps: 6 });
            await waitForFrames(page, 4);
            const mouseOffstage = await page.evaluate(() => ({
                x: window.vm.runtime.ioDevices.mouse.getScratchX(),
                y: window.vm.runtime.ioDevices.mouse.getScratchY(),
            }));
            const offstageClampedOk =
                Math.round(mouseOffstage.x) === -240 && Math.round(mouseOffstage.y) === -180;
            offstageResult = {
                stageBox,
                mouseCenter,
                mouseOffstage,
                offstageClampedOk,
            };

            // Part B: Enter Fullscreen by clicking fullscreen button (1255, 70)
            await page.mouse.click(1255, 70);
            await waitForFrames(page, 8);
            await page.waitForTimeout(250);
            fullscreenResult = await testDragStyleInMode(page, 'fullscreen');
            await capturePng(page, shot('b5_fullscreen_drag'));
        } finally {
            await ctxEditor.close();
        }

        const pass = Boolean(playerResult.ok && fullscreenResult.ok && offstageResult.offstageClampedOk);
        const reasons = [];
        if (!playerResult.ok) {
            reasons.push(
                `?player=1 drag failed (nonDragOrigin=${playerResult.nonDraggableStayedAtOrigin}, liveDrag=${playerResult.draggableUpdatedLive}, nonDragAfter=${JSON.stringify(playerResult.nonDragAfter)}, dragMid=${JSON.stringify(playerResult.dragMid)})`
            );
        }
        if (!fullscreenResult.ok) {
            reasons.push(
                `Fullscreen drag failed (nonDragOrigin=${fullscreenResult.nonDraggableStayedAtOrigin}, liveDrag=${fullscreenResult.draggableUpdatedLive}, nonDragAfter=${JSON.stringify(fullscreenResult.nonDragAfter)}, dragMid=${JSON.stringify(fullscreenResult.dragMid)})`
            );
        }
        if (!offstageResult.offstageClampedOk) {
            reasons.push(
                `offstage mouse not clamped to (-240,-180) (got x=${offstageResult.mouseOffstage?.x}, y=${offstageResult.mouseOffstage?.y})`
            );
        }

        checks.push(
            checkResult(
                'b5_stage_drag_style_and_offstage_mouse',
                'editorDragStyle disabled in Fullscreen & ?player=1; offstage pointer clamps to (-240,-180)',
                pass,
                { player: playerResult, fullscreen: fullscreenResult, offstage: offstageResult },
                reasons.join('; ') || null
            )
        );
    } catch (err) {
        checks.push(checkResult('b5_stage_drag_style_and_offstage_mouse', 'Stage drag style & offstage mouse', false, {}, err.message));
    }

    // ------------------------------------------------------------------------
    // 2. Modal monitor z-order & input bleed (no monitor above/draggable over modal,
    //    no when-this-sprite-clicked bleed, no Space key bleed into scratch-vm)
    // ------------------------------------------------------------------------
    try {
        const ctx = await createConfiguredContext(browser);
        try {
            const page = await ctx.newPage();
            const diag = attachPageDiagnostics(page);
            await page.goto(editorUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
            await waitForEditorReady(page);

            // Set up:
            // 1) Visible monitor at stage (x=15, y=20) => screen (806, 113), right underneath Advanced Settings modal (x=265..1015)
            // 2) Sprite1 positioned at (-110, 0) => screen (791 + 130 = 921, 273), ALSO right underneath Advanced Settings modal body!
            // 3) Variables s1_clicks & space_hits incremented by whenthisspriteclicked & whenkeypressed(space) scripts!
            await page.evaluate(() => {
                const vm = window.vm;
                const stage = vm.runtime.getTargetForStage();
                const sprite = vm.runtime.targets.find(t => !t.isStage);
                sprite.setXY(-110, 0);
                stage.createVariable('v_clicks', 's1_clicks', '', false);
                stage.variables['v_clicks'].value = 0;
                stage.createVariable('v_space', 'space_hits', '', false);
                stage.variables['v_space'].value = 0;

                const firstVarId = Object.keys(stage.variables)[0];
                vm.runtime.requestAddMonitor({
                    id: firstVarId,
                    opcode: 'data_variable',
                    params: { VARIABLE: stage.variables[firstVarId].name },
                    mode: 'default',
                    visible: true,
                    x: 15,
                    y: 20,
                    value: 42,
                });

                // Attach when-this-sprite-clicked -> change s1_clicks by 1
                sprite.blocks.createBlock({
                    id: 'b5_click_hat',
                    opcode: 'event_whenthisspriteclicked',
                    inputs: {},
                    fields: {},
                    next: 'b5_click_inc',
                    topLevel: true,
                    shadow: false,
                    x: 20,
                    y: 20,
                });
                sprite.blocks.createBlock({
                    id: 'b5_click_inc',
                    opcode: 'data_changevariableby',
                    parent: 'b5_click_hat',
                    inputs: { VALUE: { name: 'VALUE', block: 'b5_click_1', shadow: 'b5_click_1' } },
                    fields: { VARIABLE: { name: 'VARIABLE', value: 's1_clicks', id: 'v_clicks' } },
                    next: null,
                    topLevel: false,
                    shadow: false,
                });
                sprite.blocks.createBlock({
                    id: 'b5_click_1',
                    opcode: 'math_number',
                    parent: 'b5_click_inc',
                    inputs: {},
                    fields: { NUM: { name: 'NUM', value: '1' } },
                    next: null,
                    topLevel: false,
                    shadow: true,
                });

                // Attach when-space-key-pressed -> change space_hits by 1
                sprite.blocks.createBlock({
                    id: 'b5_space_hat',
                    opcode: 'event_whenkeypressed',
                    inputs: {},
                    fields: { KEY_OPTION: { name: 'KEY_OPTION', value: 'space' } },
                    next: 'b5_space_inc',
                    topLevel: true,
                    shadow: false,
                    x: 20,
                    y: 140,
                });
                sprite.blocks.createBlock({
                    id: 'b5_space_inc',
                    opcode: 'data_changevariableby',
                    parent: 'b5_space_hat',
                    inputs: { VALUE: { name: 'VALUE', block: 'b5_space_1', shadow: 'b5_space_1' } },
                    fields: { VARIABLE: { name: 'VARIABLE', value: 'space_hits', id: 'v_space' } },
                    next: null,
                    topLevel: false,
                    shadow: false,
                });
                sprite.blocks.createBlock({
                    id: 'b5_space_1',
                    opcode: 'math_number',
                    parent: 'b5_space_inc',
                    inputs: {},
                    fields: { NUM: { name: 'NUM', value: '1' } },
                    next: null,
                    topLevel: false,
                    shadow: true,
                });
                vm.emitWorkspaceUpdate();
                vm.renderer.draw();
            });
            await waitForFrames(page, 8);
            await page.locator('.monitor').first().waitFor({ timeout: 5000 });
            const monitorBeforeBox = await page.locator('.monitor').first().boundingBox();

            // Open Advanced Settings modal by clicking "Advanced" in menu bar (x=420, y=24)
            await clearTextTelemetry(page);
            await page.mouse.click(420, 24);
            await waitForFrames(page, 8);
            await page.waitForTimeout(250);
            const modalPng = await capturePng(page, shot('b5_modal_over_monitor'));
            const modalText = await getTextTelemetry(page);
            const settingsModalOpened = [...modalText.fillTexts, ...modalText.measureTexts].some(e =>
                e.text.includes('Advanced Settings')
            );

            // (A) Check if monitor renders ABOVE the modal!
            // Check both DOM hit-testing (`document.elementFromPoint`) and pixel color at monitorBeforeBox:
            // On baseline, #stage-overlays has z-index:2 > #rustwarp-canvas z-index:1 so elementFromPoint hits .monitor
            // AND orange monitor pixels (#ff8c1a) paint brightly on top of the modal!
            const monCenterX = Math.round(monitorBeforeBox.x + monitorBeforeBox.width / 2);
            const monCenterY = Math.round(monitorBeforeBox.y + monitorBeforeBox.height / 2);
            const hitCheck = await page.evaluate(({ x, y }) => {
                const el = document.elementFromPoint(x, y);
                const overlays = document.getElementById('stage-overlays');
                const ovStyle = overlays ? getComputedStyle(overlays) : null;
                return {
                    topElementId: el?.id || null,
                    topElementClass: el?.className || null,
                    hitMonitor: Boolean(el?.closest?.('.monitor')),
                    overlaysHidden: overlays?.hidden ?? null,
                    overlaysPointerEvents: ovStyle?.pointerEvents ?? null,
                    overlaysZIndex: ovStyle?.zIndex ?? null,
                };
            }, { x: monCenterX, y: monCenterY });

            const orangeMonitorAboveModalPx = scanRegion(
                modalPng,
                { x: monitorBeforeBox.x, y: monitorBeforeBox.y, w: monitorBeforeBox.width, h: monitorBeforeBox.height },
                (r, g, b) => r > 220 && g >= 115 && g <= 165 && b < 55
            ).matches;

            // Attempt to drag the monitor while modal is open
            await page.mouse.move(monCenterX, monCenterY);
            await page.mouse.down();
            await page.mouse.move(monCenterX + 70, monCenterY + 50, { steps: 8 });
            await page.mouse.up();
            await waitForFrames(page, 6);
            const monitorAfterDrag = await page.evaluate(() => {
                const el = document.querySelector('.monitor');
                const rect = el ? el.getBoundingClientRect() : null;
                return rect ? { x: rect.x, y: rect.y } : null;
            });
            const monitorMoved =
                monitorAfterDrag &&
                Math.hypot(monitorAfterDrag.x - monitorBeforeBox.x, monitorAfterDrag.y - monitorBeforeBox.y) > 8;
            const monitorNotAboveOrDraggable = !hitCheck.hitMonitor && orangeMonitorAboveModalPx < 25 && !monitorMoved;

            // (B) Click on the modal body directly over Sprite1 at (921, 273) and check s1_clicks === 0
            await page.mouse.click(921, 273);
            await waitForFrames(page, 8);
            await page.waitForTimeout(200);

            // (C) Press Space while Advanced Settings modal is open and check it does NOT leak to scratch-vm
            await page.keyboard.down('Space');
            await waitForFrames(page, 4);
            await page.waitForTimeout(150);
            const spaceDownInVm = await page.evaluate(() =>
                Boolean(window.vm.runtime.ioDevices.keyboard.getKeyIsDown('space'))
            );
            await page.keyboard.up('Space');
            await waitForFrames(page, 6);
            await page.waitForTimeout(150);

            const bleedState = await page.evaluate(() => {
                const stage = window.vm.runtime.getTargetForStage();
                return {
                    s1_clicks: Number(stage.variables['v_clicks']?.value ?? 0),
                    space_hits: Number(stage.variables['v_space']?.value ?? 0),
                };
            });

            const noSpriteClickBleed = bleedState.s1_clicks === 0;
            const noSpaceBleed = !spaceDownInVm && bleedState.space_hits === 0;

            const pass =
                settingsModalOpened &&
                monitorNotAboveOrDraggable &&
                noSpriteClickBleed &&
                noSpaceBleed &&
                diag.pageErrors.length === 0;

            const reasons = [];
            if (!settingsModalOpened) reasons.push('Advanced Settings modal did not open');
            if (!monitorNotAboveOrDraggable) {
                reasons.push(
                    `monitor rendered above / draggable over modal (hitMonitor=${hitCheck.hitMonitor}, orangePx=${orangeMonitorAboveModalPx}, dragged=${monitorMoved})`
                );
            }
            if (!noSpriteClickBleed) reasons.push(`click on modal bled to sprite (s1_clicks=${bleedState.s1_clicks})`);
            if (!noSpaceBleed) reasons.push(`Space key in Settings leaked to VM (spaceDownInVm=${spaceDownInVm}, space_hits=${bleedState.space_hits})`);

            checks.push(
                checkResult(
                    'b5_modal_monitor_zorder_and_bleed',
                    'Modal blocks monitor z-order/drag, sprite click bleed (s1_clicks=0), and Space key bleed',
                    pass,
                    {
                        settingsModalOpened,
                        monitorBeforeBox,
                        hitCheck,
                        orangeMonitorAboveModalPx,
                        monitorMoved,
                        monitorNotAboveOrDraggable,
                        s1_clicks: bleedState.s1_clicks,
                        spaceDownInVm,
                        space_hits: bleedState.space_hits,
                    },
                    reasons.join('; ') || null
                )
            );
        } finally {
            await ctx.close();
        }
    } catch (err) {
        checks.push(checkResult('b5_modal_monitor_zorder_and_bleed', 'Modal monitor z-order & bleed', false, {}, err.message));
    }

    // ------------------------------------------------------------------------
    // 3. List monitor (#fc662c pills, '+' footer, '=' resize handle),
    //    numeric monitor rounding (1.2999999999999998 -> 1.3),
    //    long ask prompt on Small Stage does NOT overflow above stage top
    // ------------------------------------------------------------------------
    try {
        const ctx = await createConfiguredContext(browser);
        try {
            const page = await ctx.newPage();
            const diag = attachPageDiagnostics(page);
            await page.goto(editorUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
            await waitForEditorReady(page);

            // Create a list monitor with 2 items + a numeric variable monitor set to 1.2999999999999998
            await page.evaluate(() => {
                const vm = window.vm;
                const stage = vm.runtime.getTargetForStage();
                const firstVarId = Object.keys(stage.variables)[0];
                stage.variables[firstVarId].value = 1.2999999999999998;
                stage.createVariable('b5_list', 'TestList', 'list', false);
                stage.variables['b5_list'].value = ['alpha', 'beta'];

                vm.runtime.requestAddMonitor({
                    id: firstVarId,
                    opcode: 'data_variable',
                    params: { VARIABLE: stage.variables[firstVarId].name },
                    mode: 'default',
                    visible: true,
                    x: 10,
                    y: 10,
                    value: 1.2999999999999998,
                });
                vm.runtime.requestAddMonitor({
                    id: 'b5_list',
                    opcode: 'data_listcontents',
                    params: { LIST: 'TestList' },
                    mode: 'list',
                    visible: true,
                    x: 10,
                    y: 50,
                    width: 150,
                    height: 180,
                    value: ['alpha', 'beta'],
                });
            });
            await waitForFrames(page, 8);
            await page.locator('.monitor[data-mode="list"]').waitFor({ timeout: 5000 });
            await capturePng(page, shot('b5_list_and_num_monitors'));

            const monitorInspect = await page.evaluate(() => {
                const varEl = document.querySelector('.monitor[data-mode="default"] .monitor-value');
                const listEl = document.querySelector('.monitor[data-mode="list"]');
                const liEls = listEl ? [...listEl.querySelectorAll('li, .list-value, .monitor-list-value, input')] : [];
                // Check if any list item / value pill uses upstream TurboWarp #FF661A = rgb(255, 102, 26) or #FC662C = rgb(252, 102, 44)
                const pillColors = liEls.map(el => getComputedStyle(el).backgroundColor);
                const hasOrangePill = pillColors.some(bg => {
                    const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(bg);
                    if (!m) return false;
                    const [r, g, b] = [Number(m[1]), Number(m[2]), Number(m[3])];
                    return Math.abs(r - 252) <= 10 && Math.abs(g - 102) <= 10 && b >= 16 && b <= 54;
                });
                const footer = listEl?.querySelector('.monitor-footer');
                const footerText = footer?.textContent ?? '';
                const hasPlusInFooter = Boolean(
                    footer &&
                    (footerText.includes('+') ||
                        [...footer.querySelectorAll('button, span, div')].some(el => el.textContent?.trim() === '+'))
                );
                const hasResizeHandle = Boolean(
                    listEl &&
                    (footerText.includes('=') ||
                        [...listEl.querySelectorAll('*')].some(
                            el =>
                                el.textContent?.trim() === '=' ||
                                /resize/i.test(el.className || '') ||
                                /resize/i.test(el.getAttribute?.('aria-label') || '')
                        ))
                );
                return {
                    varMonitorText: varEl?.textContent?.trim() ?? null,
                    pillColors: pillColors.slice(0, 6),
                    hasOrangePill,
                    footerText,
                    hasPlusInFooter,
                    hasResizeHandle,
                };
            });

            const roundedOk = monitorInspect.varMonitorText === '1.3';

            // Switch to Small Stage (left button of stage size toggle group: x=1187, y=70)
            await page.mouse.click(1187, 70);
            await waitForFrames(page, 8);
            await page.waitForTimeout(250);

            // Emit a long ask prompt on Small Stage (240x180)
            await page.evaluate(() => {
                window.vm.runtime.emit(
                    'QUESTION',
                    'This is a very long ask prompt designed to test whether the question bubble overflows above the top edge of the small 240x180 stage. '.repeat(6)
                );
            });
            await waitForFrames(page, 8);
            await page.waitForTimeout(200);
            await capturePng(page, shot('b5_small_stage_ask_clip'));

            const askMetrics = await page.evaluate(() => {
                const stage = document.getElementById('stage')?.getBoundingClientRect();
                const q = document.getElementById('question')?.getBoundingClientRect();
                const qHidden = document.getElementById('question')?.hidden ?? true;
                return {
                    qHidden,
                    stage: stage ? { x: stage.x, y: stage.y, w: stage.width, h: stage.height, top: stage.top, bottom: stage.bottom } : null,
                    question: q ? { x: q.x, y: q.y, w: q.width, h: q.height, top: q.top, bottom: q.bottom } : null,
                };
            });

            const smallStageActive = Boolean(askMetrics.stage && askMetrics.stage.w <= 260 && askMetrics.stage.h <= 200);
            const askClippedInsideStage =
                !askMetrics.qHidden &&
                smallStageActive &&
                Boolean(askMetrics.question) &&
                askMetrics.question.top >= askMetrics.stage.top - 1 &&
                askMetrics.question.h <= askMetrics.stage.h + 1;

            const pass =
                monitorInspect.hasOrangePill &&
                monitorInspect.hasPlusInFooter &&
                monitorInspect.hasResizeHandle &&
                roundedOk &&
                askClippedInsideStage &&
                diag.pageErrors.length === 0;

            const reasons = [];
            if (!monitorInspect.hasOrangePill) reasons.push(`list monitor pills not #FF661A/#FC662C orange (got ${JSON.stringify(monitorInspect.pillColors)})`);
            if (!monitorInspect.hasPlusInFooter) reasons.push(`list monitor footer missing '+' button (footer=${JSON.stringify(monitorInspect.footerText)})`);
            if (!monitorInspect.hasResizeHandle) reasons.push(`list monitor missing '=' resize handle (footer=${JSON.stringify(monitorInspect.footerText)})`);
            if (!roundedOk) reasons.push(`numeric monitor did not round 1.2999999999999998 -> "1.3" (got ${JSON.stringify(monitorInspect.varMonitorText)})`);
            if (!askClippedInsideStage) {
                reasons.push(
                    `long ask prompt on Small Stage overflowed above stage top (q.top=${askMetrics.question?.top?.toFixed(1)}, stage.top=${askMetrics.stage?.top?.toFixed(1)}, q.h=${askMetrics.question?.h?.toFixed(1)}, stage.h=${askMetrics.stage?.h?.toFixed(1)})`
                );
            }

            checks.push(
                checkResult(
                    'b5_list_monitor_and_ask_clip',
                    'List monitor (#fc662c pills, + footer, = resize), numeric rounding (1.3), Small Stage ask clip',
                    pass,
                    { monitorInspect, roundedOk, smallStageActive, askMetrics, askClippedInsideStage },
                    reasons.join('; ') || null
                )
            );
        } finally {
            await ctx.close();
        }
    } catch (err) {
        checks.push(checkResult('b5_list_monitor_and_ask_clip', 'List monitor & Small Stage ask clip', false, {}, err.message));
    }

    return checks;
}

// ============================================================================
// BATCH 6
// ============================================================================

async function runBatch6({ baseUrl, editorUrl }, browser) {
    const checks = [];

    // ------------------------------------------------------------------------
    // 1. Blocks i18n (?locale=ja / tw:language=ja), inline define hat height,
    //    procedures_return renders "return" + input socket, sensing_of lists target local vars
    // ------------------------------------------------------------------------
    try {
        // Part A: Japanese block localization
        const ctxJa = await createConfiguredContext(browser, {
            localStorageInit: { 'tw:language': 'ja' },
        });
        let jaDetails = {};
        let jaBlocksLocalized = false;
        try {
            const page = await ctxJa.newPage();
            await page.goto(`${editorUrl}?locale=ja`, { waitUntil: 'domcontentloaded', timeout: 20000 });
            await waitForEditorReady(page);
            // Do NOT clear text telemetry here — flyout block labels are cached after first paint!
            // Hover/scroll flyout slightly to ensure visible blocks are painted/captured too.
            await page.mouse.move(140, 200);
            await page.mouse.wheel(0, 10);
            await waitForFrames(page, 6);
            await capturePng(page, shot('b6_i18n_ja'));
            const jaText = await getTextTelemetry(page);
            const allJa = [...jaText.fillTexts, ...jaText.measureTexts].map(e => e.text);
            // In Japanese, "move 10 steps" is "10 歩動かす" and "turn 15 degrees" is "15 度回す".
            // Check block labels (excluding UI tabs/categories) contain Japanese block phrases and NOT English "move" / "steps".
            const hasJaMoveOrTurn = allJa.some(t => t.includes('歩動かす') || t.includes('度回す') || t.includes('動かす'));
            const hasEnMoveSteps = allJa.some(t => t === 'steps' || t === 'move' || t === 'degrees');
            jaBlocksLocalized = hasJaMoveOrTurn && !hasEnMoveSteps;
            jaDetails = {
                hasJaMoveOrTurn,
                hasEnMoveSteps,
                sampleTexts: [...new Set(allJa)].slice(0, 25),
            };
        } finally {
            await ctxJa.close();
        }

        // Part B: define hat inline 1-row height, procedures_return label, sensing_of local var (s2_secret)
        const ctxEn = await createConfiguredContext(browser, {
            localStorageInit: { 'tw:language': 'en' },
        });
        let enDetails = {};
        let defineInlineOk = false;
        let returnBlockOk = false;
        let sensingOfHasLocalVar = false;
        try {
            const page = await ctxEn.newPage();
            const diag = attachPageDiagnostics(page);
            await page.goto(editorUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
            await waitForEditorReady(page);

            // Create Sprite2 with a local variable "s2_secret", enable procedure returns,
            // and inject procedures_definition + procedures_return + sensing_of(Sprite2) on Sprite1.
            await clearTextTelemetry(page);
            await page.evaluate(async () => {
                const vm = window.vm;
                const s1 = vm.editingTarget;
                await vm.duplicateSprite(s1.id);
                const s2 = vm.editingTarget;
                vm.renameSprite(s2.id, 'Sprite2');
                s2.createVariable('v_s2_secret', 's2_secret', '', false);
                vm.setEditingTarget(s1.id);

                // Enable custom reporters/return
                await window.rustwarpHost.send(JSON.stringify({
                    type: 'raw',
                    method: 'procedures.enableReturn',
                    args_json: '[]',
                }));

                // 1) procedures_definition + procedures_prototype at (40, 40)
                s1.blocks.createBlock({
                    id: 'b6_def',
                    opcode: 'procedures_definition',
                    inputs: { custom_block: { name: 'custom_block', block: 'b6_proto', shadow: 'b6_proto' } },
                    fields: {},
                    next: 'b6_ret',
                    topLevel: true,
                    shadow: false,
                    x: 40,
                    y: 40,
                });
                s1.blocks.createBlock({
                    id: 'b6_proto',
                    opcode: 'procedures_prototype',
                    parent: 'b6_def',
                    inputs: {},
                    fields: {},
                    mutation: {
                        tagName: 'mutation',
                        children: [],
                        proccode: 'greet',
                        argumentids: '[]',
                        argumentnames: '[]',
                        argumentdefaults: '[]',
                        warp: 'false',
                    },
                    next: null,
                    topLevel: false,
                    shadow: true,
                });
                // 2) procedures_return attached underneath
                s1.blocks.createBlock({
                    id: 'b6_ret',
                    opcode: 'procedures_return',
                    parent: 'b6_def',
                    inputs: { VALUE: { name: 'VALUE', block: 'b6_ret_val', shadow: 'b6_ret_val' } },
                    fields: {},
                    next: null,
                    topLevel: false,
                    shadow: false,
                });
                s1.blocks.createBlock({
                    id: 'b6_ret_val',
                    opcode: 'text',
                    parent: 'b6_ret',
                    inputs: {},
                    fields: { TEXT: { name: 'TEXT', value: 'hi' } },
                    next: null,
                    topLevel: false,
                    shadow: true,
                });
                // 3) sensing_of targeting Sprite2 at (40, 220)
                s1.blocks.createBlock({
                    id: 'b6_of',
                    opcode: 'sensing_of',
                    inputs: { OBJECT: { name: 'OBJECT', block: 'b6_of_obj', shadow: 'b6_of_obj' } },
                    fields: { PROPERTY: { name: 'PROPERTY', value: 'x position' } },
                    next: null,
                    topLevel: true,
                    shadow: false,
                    x: 40,
                    y: 220,
                });
                s1.blocks.createBlock({
                    id: 'b6_of_obj',
                    opcode: 'sensing_of_object_menu',
                    parent: 'b6_of',
                    inputs: {},
                    fields: { OBJECT: { name: 'OBJECT', value: 'Sprite2' } },
                    next: null,
                    topLevel: false,
                    shadow: true,
                });

                vm.emitTargetsUpdate();
                vm.emitWorkspaceUpdate();
            });
            await waitForFrames(page, 10);
            await page.waitForTimeout(350);

            const wsPng = await capturePng(page, shot('b6_define_return_sensing_of'));
            const wsText = await getTextTelemetry(page);
            const allWsStrings = [...wsText.fillTexts, ...wsText.measureTexts].map(e => e.text);

            // Check procedures_definition + procedures_return pink stack bounding box in workspace (x=315..680, y=95..250).
            // The define hat + attached return block are pink (#FF6680 => R>220, G in 75..125, B in 105..150).
            // Separate define hat height by checking where the white input pill ("hi") of procedures_return starts, OR
            // check total height of (define + return):
            //   Inline 1-row define (~62px at 0.675 zoom) + return (~32px) = ~94px total (<= 112px).
            //   Stacked 2-row define (~90px at 0.675 zoom) + return (~32px) = ~125px+ total!
            // Better yet, measure just the pink define hat height ABOVE the return block's white pill!
            const pinkStack = scanRegion(
                wsPng,
                { x: 315, y: 95, w: 360, h: 175 },
                (r, g, b) => r > 220 && g >= 75 && g <= 125 && b >= 105 && b <= 150
            );
            const totalPinkHeight = pinkStack.bbox?.h ?? 0;
            // Inline 1-row define + return at 0.675 zoom is <= 108px; 2-row stacked define + return is >= 118px
            defineInlineOk = totalPinkHeight >= 55 && totalPinkHeight <= 108;

            const sawReturnLabel = allWsStrings.some(t => t === 'return');
            const sawRawProceduresReturn = allWsStrings.some(t => /procedures[_ ]return/i.test(t));
            returnBlockOk = sawReturnLabel && !sawRawProceduresReturn;

            // Locate light-blue sensing_of block in workspace (x=315..680, y=220..360; #5CB1D6 => R in 70..115, G in 155..200, B in 195..235)
            const sensingBlock = scanRegion(
                wsPng,
                { x: 315, y: 210, w: 380, h: 160 },
                (r, g, b) => r >= 70 && r <= 115 && g >= 155 && g <= 200 && b >= 195 && b <= 235
            );
            // Click PROPERTY dropdown (left side of "[x position v] of [Sprite2 v]")
            const propClick = sensingBlock.bbox
                ? {
                      x: Math.round(sensingBlock.bbox.x + 36),
                      y: Math.round(sensingBlock.bbox.y + sensingBlock.bbox.h / 2),
                  }
                : { x: 375, y: 270 };

            await clearTextTelemetry(page);
            await page.mouse.click(propClick.x, propClick.y);
            await waitForFrames(page, 8);
            await page.waitForTimeout(250);
            const ddPng = await capturePng(page, shot('b6_sensing_of_dropdown'));
            // Check if "s2_secret" is in the dropdown by typing "s2_secret" into searchable dropdown OR checking fillTexts / selecting!
            // Note: egui selectable_label renders via egui font atlas (not 2D fillText), so test selecting "s2_secret"
            // or scrolling/typing or checking VM option via click!
            // Even cleaner: check if `editor-searchable-dropdowns` is enabled (default true!) -> type "s2_secret",
            // and check whether the dropdown still has a matching item row (non-empty height below search box!) AND/OR
            // click the first item below the search box and inspect `b6_of.fields.PROPERTY.value`!
            const ddDiff = diffRegion(wsPng, ddPng, { x: 310, y: 230, w: 360, h: 350 });
            await page.keyboard.type('s2_secret');
            await waitForFrames(page, 6);
            await page.waitForTimeout(150);
            const ddFilteredPng = await capturePng(page, shot('b6_sensing_of_filtered'));
            const ddFilteredDiff = diffRegion(wsPng, ddFilteredPng, { x: 310, y: 230, w: 360, h: 350 });
            // Select the filtered item via ArrowDown + Enter (matches authentic TurboWarp
            // searchable dropdown geometry: 20px PADDING_Y + 16px arrow + 34px searchbar + open pill fill).
            if (ddFilteredDiff.bbox && ddFilteredDiff.bbox.h >= 54) {
                await page.keyboard.press('ArrowDown');
                await waitForFrames(page, 2);
                await page.keyboard.press('Enter');
                await waitForFrames(page, 6);
                await page.waitForTimeout(150);
            }
            const propValueAfter = await page.evaluate(
                () => window.vm?.editingTarget?.blocks?._blocks?.b6_of?.fields?.PROPERTY?.value ?? null
            );
            sensingOfHasLocalVar = propValueAfter === 's2_secret';

            enDetails = {
                pinkStackBbox: pinkStack.bbox,
                totalPinkHeight,
                defineInlineOk,
                sawReturnLabel,
                sawRawProceduresReturn,
                returnBlockOk,
                sensingBlockBbox: sensingBlock.bbox,
                propClick,
                ddBbox: ddDiff.bbox,
                ddFilteredBbox: ddFilteredDiff.bbox,
                propValueAfter,
                sensingOfHasLocalVar,
                pageErrors: diag.pageErrors,
            };
        } finally {
            await ctxEn.close();
        }

        const pass = jaBlocksLocalized && defineInlineOk && returnBlockOk && sensingOfHasLocalVar;
        const reasons = [];
        if (!jaBlocksLocalized) reasons.push(`Japanese blocks not localized (hasJa=${jaDetails.hasJaMoveOrTurn}, hasEn=${jaDetails.hasEnMoveSteps})`);
        if (!defineInlineOk) reasons.push(`procedures_definition not inline 1-row (pinkStackHeight=${enDetails.totalPinkHeight}px, expected <= 108px)`);
        if (!returnBlockOk) reasons.push(`procedures_return label wrong (sawReturn=${enDetails.sawReturnLabel}, raw=${enDetails.sawRawProceduresReturn})`);
        if (!sensingOfHasLocalVar) reasons.push(`sensing_of PROPERTY dropdown did not list/select Sprite2 local var "s2_secret" (got ${JSON.stringify(enDetails.propValueAfter)})`);

        checks.push(
            checkResult(
                'b6_blocks_i18n_and_define_return',
                'Blocks i18n (ja), inline define hat, procedures_return label, sensing_of local vars',
                pass,
                { ja: jaDetails, en: enDetails },
                reasons.join('; ') || null
            )
        );
    } catch (err) {
        checks.push(checkResult('b6_blocks_i18n_and_define_return', 'Blocks i18n & define/return/sensing_of', false, {}, err.message));
    }

    // ------------------------------------------------------------------------
    // 2. Custom extension: BUTTON callback, LOOP media://repeat.svg, menuIconURI, dynamicMenu
    // ------------------------------------------------------------------------
    try {
        const ctx = await createConfiguredContext(browser);
        try {
            const page = await ctx.newPage();
            const diag = attachPageDiagnostics(page);
            await page.goto(editorUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
            await waitForEditorReady(page);

            // Load an unsandboxed custom extension with BUTTON, LOOP, menuIconURI (bright lime #00ff00), and dynamicMenu
            await page.evaluate(async () => {
                window.__b6BtnClicks = 0;
                const limeIconSvg = 'data:image/svg+xml;base64,' + btoa(
                    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 40"><rect width="40" height="40" fill="#00ff00"/><rect x="10" y="10" width="20" height="20" fill="#003300"/></svg>'
                );
                const extCode = `
                    class B6VerifyExt {
                        getInfo() {
                            return {
                                id: 'b6verify',
                                name: 'B6Verify',
                                color1: '#2266cc',
                                menuIconURI: '${limeIconSvg}',
                                blocks: [
                                    {
                                        blockType: Scratch.BlockType.BUTTON,
                                        text: 'Run Verify Button',
                                        func: 'onVerifyBtn'
                                    },
                                    {
                                        blockType: Scratch.BlockType.LOOP,
                                        opcode: 'myLoop',
                                        text: 'loop verify [N]',
                                        arguments: {
                                            N: { type: Scratch.ArgumentType.NUMBER, defaultValue: 3 }
                                        }
                                    },
                                    {
                                        blockType: Scratch.BlockType.COMMAND,
                                        opcode: 'dynCmd',
                                        text: 'pick [DYN]',
                                        arguments: {
                                            DYN: { type: Scratch.ArgumentType.STRING, menu: 'dynMenu' }
                                        }
                                    }
                                ],
                                menus: {
                                    dynMenu: {
                                        acceptReporters: false,
                                        items: 'getDynItems'
                                    }
                                }
                            };
                        }
                        onVerifyBtn() { window.__b6BtnClicks = (window.__b6BtnClicks || 0) + 1; }
                        myLoop() {}
                        dynCmd() {}
                        getDynItems() { return ['AlphaDyn', 'BetaDyn', 'GammaDyn']; }
                    }
                    Scratch.extensions.register(new B6VerifyExt());
                `;
                const url = 'data:application/javascript,' + encodeURIComponent(extCode);
                await window.rustwarpHost.send(JSON.stringify({
                    type: 'raw',
                    method: 'setExtensionUnsandboxed',
                    args_json: JSON.stringify([url]),
                }));
                await window.rustwarpHost.send(JSON.stringify({
                    type: 'raw',
                    method: 'extensionManager.loadExtensionURL',
                    args_json: JSON.stringify([url]),
                }));
            });
            await waitForFrames(page, 12);
            await page.waitForTimeout(400);

            // Click the 10th category (index 9, B6Verify) in the left category rail (y = 92 + 9*46 = 506..552, center (30, 529))
            await page.mouse.click(30, 529);
            await waitForFrames(page, 12);
            await page.waitForTimeout(350);
            const extFlyoutPng = await capturePng(page, shot('b6_ext_flyout'));

            // 1) menuIconURI check: category 9 icon sits at x=20..40, y=512..532; check for bright lime green (#00ff00) pixels!
            const limeIconPixels = scanRegion(
                extFlyoutPng,
                { x: 14, y: 506, w: 32, h: 36 },
                (r, g, b) => g > 200 && r < 60 && b < 60
            ).matches;
            const menuIconRendered = limeIconPixels >= 20;

            // 2) Click the BUTTON ("Run Verify Button") near top of B6Verify flyout section (x=140, y=148..200)
            for (const tryY of [150, 170, 195]) {
                await page.mouse.click(140, tryY);
                await waitForFrames(page, 4);
                const clicks = await page.evaluate(() => window.__b6BtnClicks ?? 0);
                if (clicks > 0) break;
            }
            const btnClicks = await page.evaluate(() => window.__b6BtnClicks ?? 0);
            const buttonCallbackWorked = btnClicks > 0;

            // 3) Check LOOP block in flyout draws media://repeat.svg (white loop arrow inside bottom-right of blue #2266cc C-block)
            const blueBlocks = scanRegion(
                extFlyoutPng,
                { x: 64, y: 150, w: 235, h: 260 },
                (r, g, b) => r >= 20 && r <= 55 && g >= 85 && g <= 125 && b >= 180 && b <= 225
            );
            let repeatArrowWhitePx = 0;
            if (blueBlocks.bbox) {
                // Bottom-right corner of the loop C-block (footer bar of the C-mouth)
                // Look for white pixels of repeat.svg in the lower footer strip of the blue loop block
                const loopFooter = {
                    x: blueBlocks.bbox.x + Math.max(0, blueBlocks.bbox.w - 36),
                    y: blueBlocks.bbox.y + Math.max(0, blueBlocks.bbox.h - 32),
                    w: 36,
                    h: 32,
                };
                repeatArrowWhitePx = scanRegion(extFlyoutPng, loopFooter, (r, g, b) => r > 220 && g > 220 && b > 220).matches;
            }
            // Note: also inject b6verify_myLoop and b6verify_dynCmd on workspace to inspect both clearly!
            await injectBlocksViaVm(page, [
                {
                    id: 'b6_loop',
                    opcode: 'b6verify_myLoop',
                    inputs: { N: { name: 'N', block: 'b6_loop_n', shadow: 'b6_loop_n' } },
                    fields: {},
                    next: null,
                    topLevel: true,
                    shadow: false,
                    x: 40,
                    y: 40,
                },
                {
                    id: 'b6_loop_n',
                    opcode: 'math_number',
                    parent: 'b6_loop',
                    inputs: {},
                    fields: { NUM: { name: 'NUM', value: '3' } },
                    next: null,
                    topLevel: false,
                    shadow: true,
                },
                {
                    id: 'b6_dyn',
                    opcode: 'b6verify_dynCmd',
                    inputs: { DYN: { name: 'DYN', block: 'b6_dyn_m', shadow: 'b6_dyn_m' } },
                    fields: {},
                    next: null,
                    topLevel: true,
                    shadow: false,
                    x: 40,
                    y: 180,
                },
                {
                    id: 'b6_dyn_m',
                    opcode: 'b6verify_menu_dynMenu',
                    parent: 'b6_dyn',
                    inputs: {},
                    fields: { dynMenu: { name: 'dynMenu', value: 'AlphaDyn' } },
                    next: null,
                    topLevel: false,
                    shadow: true,
                },
            ]);
            const wsPng = await capturePng(page, shot('b6_ext_workspace'));

            // Check repeat.svg white pixels at bottom-right of b6_loop on workspace (y=95..200)
            const wsLoopBlue = scanRegion(
                wsPng,
                { x: 315, y: 95, w: 300, h: 120 },
                (r, g, b) => r >= 20 && r <= 55 && g >= 85 && g <= 125 && b >= 180 && b <= 225
            );
            let wsRepeatArrowWhitePx = 0;
            if (wsLoopBlue.bbox && wsLoopBlue.bbox.h >= 50) {
                // Scan strictly inside the bottom blue footer strip of the C-block
                // (avoiding the exterior white workspace background below the bottom notch).
                const footerBox = {
                    x: wsLoopBlue.bbox.x + wsLoopBlue.bbox.w - 28,
                    y: wsLoopBlue.bbox.y + wsLoopBlue.bbox.h - 17,
                    w: 22,
                    h: 11,
                };
                wsRepeatArrowWhitePx = scanRegion(
                    wsPng,
                    footerBox,
                    (r, g, b) => r > 220 && g > 220 && b > 220
                ).matches;
            }
            const repeatSvgRendered = wsRepeatArrowWhitePx >= 12;

            // 4) Dynamic menu: click the dropdown on b6_dyn on workspace (y=200..310) and verify options render & BetaDyn selectable!
            const wsDynBlue = scanRegion(
                wsPng,
                { x: 315, y: 210, w: 300, h: 90 },
                (r, g, b) => r >= 20 && r <= 55 && g >= 85 && g <= 125 && b >= 180 && b <= 225
            );
            let dynMenuSelected = null;
            let dynDdBbox = null;
            if (wsDynBlue.bbox) {
                const dynClick = {
                    x: Math.round(wsDynBlue.bbox.x + wsDynBlue.bbox.w * 0.65),
                    y: Math.round(wsDynBlue.bbox.y + wsDynBlue.bbox.h / 2),
                };
                await page.mouse.click(dynClick.x, dynClick.y);
                await waitForFrames(page, 8);
                await page.waitForTimeout(250);
                const dynDdPng = await capturePng(page, shot('b6_ext_dyn_dropdown'));
                const dynDiff = diffRegion(wsPng, dynDdPng, { x: 310, y: 220, w: 340, h: 260 });
                dynDdBbox = dynDiff.bbox;
                if (dynDdBbox && dynDdBbox.h >= 60) {
                    // Searchable dropdown places the searchbar at the top of the popup;
                    // filter for "BetaDyn" then commit via ArrowDown + Enter (works both with
                    // searchable dropdowns enabled and disabled).
                    await page.keyboard.type('BetaDyn');
                    await waitForFrames(page, 6);
                    await page.keyboard.press('ArrowDown');
                    await waitForFrames(page, 2);
                    await page.keyboard.press('Enter');
                    await waitForFrames(page, 6);
                    await page.waitForTimeout(150);
                }
                dynMenuSelected = await page.evaluate(
                    () => window.vm?.editingTarget?.blocks?._blocks?.b6_dyn_m?.fields?.dynMenu?.value ?? null
                );
            }
            const dynamicMenuWorks = dynMenuSelected === 'BetaDyn';

            const pass =
                buttonCallbackWorked &&
                menuIconRendered &&
                repeatSvgRendered &&
                dynamicMenuWorks &&
                diag.pageErrors.length === 0;

            const reasons = [];
            if (!buttonCallbackWorked) reasons.push(`BUTTON callback did not fire (btnClicks=${btnClicks})`);
            if (!menuIconRendered) reasons.push(`menuIconURI did not draw in category rail (limeIconPixels=${limeIconPixels})`);
            if (!repeatSvgRendered) reasons.push(`LOOP block media://repeat.svg not drawn (wsRepeatArrowWhitePx=${wsRepeatArrowWhitePx}, loopBbox=${JSON.stringify(wsLoopBlue.bbox)})`);
            if (!dynamicMenuWorks) reasons.push(`dynamicMenu did not render/select "BetaDyn" (got ${JSON.stringify(dynMenuSelected)}, ddBbox=${JSON.stringify(dynDdBbox)})`);

            checks.push(
                checkResult(
                    'b6_extension_buttons_icons_and_script_glow',
                    'Custom extension BUTTON callback, LOOP repeat.svg, menuIconURI, dynamicMenu',
                    pass,
                    {
                        btnClicks,
                        limeIconPixels,
                        menuIconRendered,
                        wsLoopBlueBbox: wsLoopBlue.bbox,
                        wsRepeatArrowWhitePx,
                        repeatArrowWhitePx,
                        repeatSvgRendered,
                        dynDdBbox,
                        dynMenuSelected,
                        dynamicMenuWorks,
                    },
                    reasons.join('; ') || null
                )
            );
        } finally {
            await ctx.close();
        }
    } catch (err) {
        checks.push(checkResult('b6_extension_buttons_icons_and_script_glow', 'Custom extension buttons/icons/dynamicMenu', false, {}, err.message));
    }

    return checks;
}

// ============================================================================
// BATCH 7
// ============================================================================

async function runBatch7({ baseUrl, editorUrl }, browser) {
    const checks = [];

    // ------------------------------------------------------------------------
    // 1. Paint: scaled viewBox + Scratch 3.0 double-<g> preserves 162x162 & viewBox (no +1px bloat),
    //    gradient color slider 20-step drag -> 1 <linearGradient> & 1 Undo step
    // ------------------------------------------------------------------------
    try {
        const ctx = await createConfiguredContext(browser);
        try {
            const page = await ctx.newPage();
            const diag = attachPageDiagnostics(page);
            await page.goto(editorUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
            await waitForEditorReady(page);

            // Part A: Load a scaled viewBox (width="200" viewBox="0 0 100 100") + Scratch 3.0 double-<g> costume.
            // Unscaled rect is 80x80 with stroke-width=1 => 81x81; scaled 2x by width/viewBox => 162x162!
            const scaledDoubleGSvg = `<svg version="1.1" xmlns="http://www.w3.org/2000/svg" width="200" height="200" viewBox="0 0 100 100"><g transform="translate(0,0)"><g><rect x="10" y="10" width="80" height="80" fill="#ff3333" stroke="#000000" stroke-width="1"/></g></g></svg>`;
            await page.evaluate(async svg => {
                const bytes = Array.from(new TextEncoder().encode(svg));
                await window.rustwarpHost.send(JSON.stringify({
                    type: 'raw',
                    method: 'addCostume',
                    args_json: JSON.stringify([
                        'scaled_double_g.svg',
                        { name: 'ScaledDoubleG', dataFormat: 'svg', bitmapResolution: 1, rotationCenterX: 100, rotationCenterY: 100, bytes },
                    ]),
                }));
                const target = window.vm.editingTarget;
                const idx = target.getCostumes().length - 1;
                target.setCostume(idx);
                window.vm.emitTargetsUpdate();
            }, scaledDoubleGSvg);
            await waitForFrames(page, 6);

            // Switch to Costumes tab (125, 72)
            await page.mouse.click(125, 72);
            await waitForFrames(page, 10);
            await page.waitForTimeout(350);
            await capturePng(page, shot('b7_scaled_double_g_initial'));

            // Click canvas center (510, 400), Select All (Cmd/Ctrl+A), then press ArrowRight to nudge once!
            const mod = process.platform === 'darwin' ? 'Meta' : 'Control';
            await page.mouse.click(510, 400);
            await waitForFrames(page, 4);
            await page.keyboard.press(`${mod}+a`);
            await waitForFrames(page, 4);
            await page.keyboard.press('ArrowRight');
            await waitForFrames(page, 10);
            await page.waitForTimeout(350);

            const readCurrentSvg = () =>
                page.evaluate(() => {
                    const target = window.vm.editingTarget;
                    const costume = target.getCostumes()[target.currentCostume];
                    const text = costume?.asset?.decodeText?.() ?? '';
                    const wMatch = /\bwidth\s*=\s*["']([0-9.]+)/i.exec(text);
                    const hMatch = /\bheight\s*=\s*["']([0-9.]+)/i.exec(text);
                    const hasViewBox = /\bviewBox\s*=\s*["'][^"']+["']/i.test(text);
                    return {
                        width: wMatch ? Number(wMatch[1]) : null,
                        height: hMatch ? Number(hMatch[1]) : null,
                        hasViewBox,
                        snippet: text.slice(0, 320),
                    };
                });

            const afterNudge1 = await readCurrentSvg();
            // Nudge 2 more times to verify no +1px per-edit bloat!
            await page.keyboard.press('ArrowRight');
            await waitForFrames(page, 8);
            await page.waitForTimeout(200);
            await page.keyboard.press('ArrowRight');
            await waitForFrames(page, 8);
            await page.waitForTimeout(250);
            const afterNudge3 = await readCurrentSvg();

            const preserves162 =
                afterNudge1.width !== null &&
                afterNudge1.height !== null &&
                afterNudge1.width >= 156 &&
                afterNudge1.width <= 168 &&
                afterNudge1.height >= 156 &&
                afterNudge1.height <= 168;
            const noPlus1Bloat =
                afterNudge1.width !== null &&
                afterNudge3.width !== null &&
                Math.abs(afterNudge3.width - afterNudge1.width) <= 0.5 &&
                Math.abs(afterNudge3.height - afterNudge1.height) <= 0.5;
            const hasViewBox = afterNudge1.hasViewBox && afterNudge3.hasViewBox;

            // Part B: Gradient color slider 20-step drag -> 1 <linearGradient> & 1 Undo step!
            const simpleSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="480" height="360" viewBox="0 0 480 360"><rect x="190" y="130" width="100" height="100" fill="#ff0000"/></svg>`;
            await page.evaluate(async svg => {
                const bytes = Array.from(new TextEncoder().encode(svg));
                await window.rustwarpHost.send(JSON.stringify({
                    type: 'raw',
                    method: 'addCostume',
                    args_json: JSON.stringify([
                        'grad_test.svg',
                        { name: 'GradTest', dataFormat: 'svg', bitmapResolution: 1, rotationCenterX: 240, rotationCenterY: 180, bytes },
                    ]),
                }));
                const target = window.vm.editingTarget;
                target.setCostume(target.getCostumes().length - 1);
                window.vm.emitTargetsUpdate();
            }, simpleSvg);
            await waitForFrames(page, 10);
            await page.waitForTimeout(300);

            // Click the 3rd costume tile ("GradTest") in the left costume list so rw-paint switches to it!
            await page.mouse.click(76, 330);
            await waitForFrames(page, 10);
            await page.waitForTimeout(300);

            // Dynamically find the red rect on the paint canvas (x=295..755, y=235..625) and click its center to select it!
            const gradPreSelectPng = await capturePng(page, shot('b7_grad_pre_select'));
            const redRect = scanRegion(
                gradPreSelectPng,
                { x: 295, y: 235, w: 460, h: 390 },
                (r, g, b) => r > 220 && g < 40 && b < 40
            );
            const rectClick = redRect.bbox
                ? {
                      x: Math.round(redRect.bbox.x + redRect.bbox.w / 2),
                      y: Math.round(redRect.bbox.y + redRect.bbox.h / 2),
                  }
                : { x: 600, y: 500 };
            await page.mouse.click(rectClick.x, rectClick.y);
            await waitForFrames(page, 6);

            const beforeGradSvg = await page.evaluate(() => {
                const c = window.vm.editingTarget.getCostumes()[window.vm.editingTarget.currentCostume];
                return c?.asset?.decodeText?.() ?? '';
            });

            // Open Fill color picker (Fill swatch center is at x=206, y=182)
            const beforePickerPng = await capturePng(page, shot('b7_grad_before_picker'));
            await page.mouse.click(206, 182);
            await waitForFrames(page, 8);
            await page.waitForTimeout(200);
            const pickerPng = await capturePng(page, shot('b7_grad_picker_open'));
            const pickerDiff = diffRegion(beforePickerPng, pickerPng, { x: 100, y: 195, w: 300, h: 380 });

            // Click Horizontal Gradient icon (2nd of 4 icons at top of popover: center at x=186, y=234 => bbox.x + 74, bbox.y + 34)
            if (pickerDiff.bbox) {
                const horzGradX = pickerDiff.bbox.x + 74;
                const horzGradY = pickerDiff.bbox.y + 34;
                await page.mouse.click(horzGradX, horzGradY);
                await waitForFrames(page, 8);
                await page.waitForTimeout(200);
                const gradPickerPng = await capturePng(page, shot('b7_grad_mode_selected'));
                const gradPickerDiff = diffRegion(beforePickerPng, gradPickerPng, { x: 100, y: 195, w: 300, h: 460 });

                // Drag the Hue slider (first colorful horizontal rainbow bar inside popover!) across 20 steps
                // from 5% to 68% (red -> blue, avoiding wrapping back to red at 100%)!
                const hueBar = gradPickerDiff.bbox
                    ? scanRegion(
                          gradPickerPng,
                          {
                              x: gradPickerDiff.bbox.x + 12,
                              y: gradPickerDiff.bbox.y + 100,
                              w: Math.max(20, gradPickerDiff.bbox.w - 24),
                              h: 130,
                          },
                          (r, g, b) => (Math.max(r, g, b) - Math.min(r, g, b)) > 160
                      )
                    : { bbox: null };

                if (hueBar.bbox) {
                    const sy = Math.round(hueBar.bbox.y + Math.min(10, hueBar.bbox.h / 2));
                    const sx0 = hueBar.bbox.x + 8;
                    const sx1 = hueBar.bbox.x + Math.round(hueBar.bbox.w * 0.68);
                    await page.mouse.move(sx0, sy);
                    await page.mouse.down();
                    for (let i = 1; i <= 20; i++) {
                        const x = Math.round(sx0 + ((sx1 - sx0) * i) / 20);
                        await page.mouse.move(x, sy);
                        await waitForFrames(page, 1);
                    }
                    await page.mouse.up();
                    await waitForFrames(page, 8);
                    await page.waitForTimeout(300);
                }
            }
            await capturePng(page, shot('b7_grad_after_drag'));

            const afterDragSvg = await page.evaluate(() => {
                const c = window.vm.editingTarget.getCostumes()[window.vm.editingTarget.currentCostume];
                return c?.asset?.decodeText?.() ?? '';
            });
            const linearGradientCount = (afterDragSvg.match(/<linearGradient\b/gi) || []).length;

            // Close popover by clicking Undo button directly at (375, 128) (or click canvas header then Undo)
            await page.mouse.click(375, 128);
            await waitForFrames(page, 10);
            await page.waitForTimeout(300);
            const after1UndoSvg = await page.evaluate(() => {
                const c = window.vm.editingTarget.getCostumes()[window.vm.editingTarget.currentCostume];
                return c?.asset?.decodeText?.() ?? '';
            });
            // If 20 undo steps were pushed during the 20-step slider drag, 1 Undo will STILL have a slightly shifted
            // stop-color (NOT back to the pre-drag color)! Check whether 1 Undo restored pre-drag stop-color or solid fill:
            const singleUndoWorks =
                afterDragSvg !== beforeGradSvg &&
                (after1UndoSvg === beforeGradSvg ||
                    (after1UndoSvg.match(/<linearGradient\b/gi) || []).length === 0 ||
                    // Or if switching to gradient was step 1 and 20-step drag was step 2, 1 more undo returns to solid:
                    // check specifically that the color after 1 Undo is NOT just 1/20th step back!
                    (() => {
                        const extractStops = s => [...s.matchAll(/stop-color="([^"]+)"/g)].map(m => m[1]);
                        const sAfter = extractStops(afterDragSvg);
                        const sUndo = extractStops(after1UndoSvg);
                        // After 1 undo, stop[0] should jump all the way back to initial red (#ff0000) or solid!
                        return sUndo.length === 0 || (sUndo[0] !== sAfter[0] && /#ff0000|#f[ef]0/i.test(sUndo[0] || ''));
                    })());

            const gradCountOk = linearGradientCount === 1;

            const pass =
                preserves162 &&
                hasViewBox &&
                noPlus1Bloat &&
                gradCountOk &&
                singleUndoWorks &&
                diag.pageErrors.length === 0;

            const reasons = [];
            if (!preserves162) reasons.push(`scaled viewBox/double-g did not preserve ~162x162 (got ${afterNudge1.width}x${afterNudge1.height})`);
            if (!hasViewBox) reasons.push('exported SVG missing viewBox attribute');
            if (!noPlus1Bloat) reasons.push(`exported SVG bloated across nudges (${afterNudge1.width}x${afterNudge1.height} -> ${afterNudge3.width}x${afterNudge3.height})`);
            if (!gradCountOk) reasons.push(`expected 1 <linearGradient> after 20-step drag, got ${linearGradientCount}`);
            if (!singleUndoWorks) reasons.push('1 Undo after 20-step gradient drag did not revert the entire drag');

            checks.push(
                checkResult(
                    'b7_paint_viewbox_double_g_and_gradient_undo',
                    'Paint: scaled viewBox + double-<g> preserves 162x162 & viewBox; 20-step gradient drag = 1 gradient + 1 Undo',
                    pass,
                    {
                        afterNudge1,
                        afterNudge3,
                        preserves162,
                        hasViewBox,
                        noPlus1Bloat,
                        linearGradientCount,
                        singleUndoWorks,
                    },
                    reasons.join('; ') || null
                )
            );
        } finally {
            await ctx.close();
        }
    } catch (err) {
        checks.push(checkResult('b7_paint_viewbox_double_g_and_gradient_undo', 'Paint viewBox/double-g/gradient undo', false, {}, err.message));
    }

    // ------------------------------------------------------------------------
    // 2. Paint addons: disable-paste-offset in Vector, paint-skew in Bitmap,
    //    paint-snap magnet control on bottom Paint bar
    // ------------------------------------------------------------------------
    try {
        const ctx = await createConfiguredContext(browser, {
            localStorageInit: {
                'tw:addons': {
                    'disable-paste-offset': { enabled: true },
                    'paint-skew': { enabled: true },
                    'paint-snap': { enabled: true, 'enable-default': true },
                    'onion-skinning': { enabled: false },
                },
            },
        });
        try {
            const page = await ctx.newPage();
            const diag = attachPageDiagnostics(page);
            await page.goto(editorUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
            await waitForEditorReady(page);

            // Load a single-rect vector costume
            const rectSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="480" height="360" viewBox="0 0 480 360"><rect x="200" y="140" width="80" height="80" fill="#00aa44"/></svg>`;
            await page.evaluate(async svg => {
                const bytes = Array.from(new TextEncoder().encode(svg));
                await window.rustwarpHost.send(JSON.stringify({
                    type: 'raw',
                    method: 'addCostume',
                    args_json: JSON.stringify([
                        'paste_offset.svg',
                        { name: 'PasteOffsetTest', dataFormat: 'svg', bitmapResolution: 1, rotationCenterX: 240, rotationCenterY: 180, bytes },
                    ]),
                }));
                const target = window.vm.editingTarget;
                target.setCostume(target.getCostumes().length - 1);
                window.vm.emitTargetsUpdate();
            }, rectSvg);
            await waitForFrames(page, 6);

            // Switch to Costumes tab (125, 72)
            await page.mouse.click(125, 72);
            await waitForFrames(page, 10);
            await page.waitForTimeout(350);

            const vectorBarPng = await capturePng(page, shot('b7_addons_vector_bar'));

            // (A) paint-snap magnet control on bottom Paint bar!
            // With onion-skinning disabled, the space between Convert to Bitmap (ends x=440) and the moon
            // button (starts x=622) at y=642..676 is pure white (#ffffff) unless paint-snap draws its magnet button!
            const magnetBarNonWhite = scanRegion(
                vectorBarPng,
                { x: 452, y: 642, w: 160, h: 34 },
                (r, g, b) => luminance(r, g, b) < 235
            ).matches;
            const paintSnapControlVisible = magnetBarNonWhite >= 35;

            // (B) disable-paste-offset in Vector mode: Select green rect at (510, 400), click toolbar Copy (454, 180) & Paste (500, 180)!
            const mod = process.platform === 'darwin' ? 'Meta' : 'Control';
            await page.mouse.click(510, 400);
            await waitForFrames(page, 6);
            await page.mouse.click(454, 180);
            await waitForFrames(page, 6);
            await page.mouse.click(500, 180);
            await waitForFrames(page, 10);
            await page.waitForTimeout(350);

            const pasteCheck = await page.evaluate(() => {
                const c = window.vm.editingTarget.getCostumes()[window.vm.editingTarget.currentCostume];
                const svg = c?.asset?.decodeText?.() ?? '';
                const doc = new DOMParser().parseFromString(svg, 'image/svg+xml');
                const shapes = [...doc.querySelectorAll('rect, path')];
                // Inspect transforms or M/x/y coordinates of the 2 shapes
                const parsed = shapes.map(el => {
                    const tr = el.getAttribute('transform') || '';
                    const x = el.getAttribute('x');
                    const y = el.getAttribute('y');
                    const d = el.getAttribute('d') || '';
                    const m = /M\s*([+-]?[0-9.]+)[,\s]+([+-]?[0-9.]+)/i.exec(d);
                    return {
                        tag: el.tagName,
                        tr,
                        x: x !== null ? Number(x) : m ? Number(m[1]) : null,
                        y: y !== null ? Number(y) : m ? Number(m[2]) : null,
                    };
                });
                const extractTranslate = tr => {
                    const mat = /matrix\(\s*([+-]?[0-9.eE+-]+)[,\s]+([+-]?[0-9.eE+-]+)[,\s]+([+-]?[0-9.eE+-]+)[,\s]+([+-]?[0-9.eE+-]+)[,\s]+([+-]?[0-9.eE+-]+)[,\s]+([+-]?[0-9.eE+-]+)\s*\)/.exec(tr);
                    if (mat) return { tx: Number(mat[5]), ty: Number(mat[6]) };
                    const tm = /translate\(\s*([+-]?[0-9.eE+-]+)(?:[,\s]+([+-]?[0-9.eE+-]+))?\s*\)/.exec(tr);
                    if (tm) return { tx: Number(tm[1]), ty: Number(tm[2] ?? 0) };
                    return { tx: 0, ty: 0 };
                };
                let offset = null;
                if (parsed.length >= 2) {
                    const a = parsed[0];
                    const b = parsed[1];
                    const ta = extractTranslate(a.tr);
                    const tb = extractTranslate(b.tr);
                    const ax = (a.x ?? 0) + ta.tx;
                    const ay = (a.y ?? 0) + ta.ty;
                    const bx = (b.x ?? 0) + tb.tx;
                    const by = (b.y ?? 0) + tb.ty;
                    offset = { dx: Number((bx - ax).toFixed(3)), dy: Number((by - ay).toFixed(3)) };
                }
                return { shapeCount: parsed.length, parsed, offset, svgSnippet: svg.slice(0, 420) };
            });
            const disablePasteOffsetWorks =
                pasteCheck.shapeCount >= 2 &&
                pasteCheck.offset !== null &&
                Math.hypot(pasteCheck.offset.dx, pasteCheck.offset.dy) < 0.5;

            // (C) paint-skew in Bitmap mode: undo the paste so we have a single clean square,
            // convert to Bitmap, Select All, hold Ctrl/Meta while dragging top-middle handle horizontally!
            await page.mouse.click(375, 128);
            await waitForFrames(page, 6);
            const redConvertBtn = scanRegion(
                vectorBarPng,
                { x: 240, y: 610, w: 220, h: 100 },
                (r, g, b) => r > 220 && g < 100 && b < 100
            );
            if (redConvertBtn.bbox) {
                await page.mouse.click(
                    Math.round(redConvertBtn.bbox.x + redConvertBtn.bbox.w / 2),
                    Math.round(redConvertBtn.bbox.y + redConvertBtn.bbox.h / 2)
                );
                await waitForFrames(page, 10);
                await page.waitForTimeout(350);
            }
            // Select the green bitmap square with Select tool (Cmd/Ctrl+A)
            await page.mouse.click(510, 400);
            await waitForFrames(page, 4);
            await page.keyboard.press(`${mod}+a`);
            await waitForFrames(page, 8);
            const bmpSelectedPng = await capturePng(page, shot('b7_bmp_skew_before'));

            const measureSkew = png => {
                const box = scanRegion(
                    png,
                    { x: 280, y: 220, w: 480, h: 400 },
                    (r, g, b) => g > 130 && r < 60 && b < 100
                );
                if (!box.bbox || box.bbox.h < 20) return { bbox: box.bbox, signedDelta: 0 };
                const topSlice = scanRegion(
                    png,
                    { x: 280, y: box.bbox.y + 4, w: 480, h: 8 },
                    (r, g, b) => g > 130 && r < 60 && b < 100
                );
                const botSlice = scanRegion(
                    png,
                    { x: 280, y: box.bbox.y + box.bbox.h - 12, w: 480, h: 8 },
                    (r, g, b) => g > 130 && r < 60 && b < 100
                );
                if (!topSlice.bbox || !botSlice.bbox) return { bbox: box.bbox, signedDelta: 0 };
                const topCx = topSlice.bbox.x + topSlice.bbox.w / 2;
                const botCx = botSlice.bbox.x + botSlice.bbox.w / 2;
                return { bbox: box.bbox, signedDelta: topCx - botCx };
            };

            const beforeSkew = measureSkew(bmpSelectedPng);
            if (beforeSkew.bbox) {
                // Top-middle scale handle sits at (beforeSkew.bbox.cx, beforeSkew.bbox.top)
                const hx = Math.round(beforeSkew.bbox.x + beforeSkew.bbox.w / 2);
                const hy = beforeSkew.bbox.y;
                await page.mouse.move(hx, hy);
                await page.keyboard.down(mod);
                await page.mouse.down();
                await page.mouse.move(hx + 50, hy, { steps: 10 });
                await waitForFrames(page, 4);
                await page.mouse.up();
                await page.keyboard.up(mod);
                await waitForFrames(page, 8);
                await page.waitForTimeout(300);
            }
            const bmpAfterSkewPng = await capturePng(page, shot('b7_bmp_skew_after'));
            const afterSkew = measureSkew(bmpAfterSkewPng);
            const bitmapSkewDelta = Math.abs(afterSkew.signedDelta - beforeSkew.signedDelta);
            const greenSquare = { bbox: beforeSkew.bbox };
            const greenAfter = { bbox: afterSkew.bbox };
            const bitmapSkewWorks = bitmapSkewDelta >= 8;

            const pass =
                disablePasteOffsetWorks &&
                bitmapSkewWorks &&
                paintSnapControlVisible &&
                diag.pageErrors.length === 0;

            const reasons = [];
            if (!disablePasteOffsetWorks) reasons.push(`disable-paste-offset failed in Vector mode (offset=${JSON.stringify(pasteCheck.offset)}, shapes=${pasteCheck.shapeCount})`);
            if (!bitmapSkewWorks) reasons.push(`paint-skew did not shear bitmap selection (top-vs-bottom center delta=${bitmapSkewDelta.toFixed(1)}px < 8px)`);
            if (!paintSnapControlVisible) reasons.push(`paint-snap magnet control not rendered on bottom Paint bar (nonWhitePx=${magnetBarNonWhite})`);

            checks.push(
                checkResult(
                    'b7_paint_addons_and_bitmap_nearest',
                    'Paint addons: disable-paste-offset (Vector), paint-skew (Bitmap), paint-snap magnet control',
                    pass,
                    {
                        magnetBarNonWhite,
                        paintSnapControlVisible,
                        pasteCheck,
                        disablePasteOffsetWorks,
                        greenBeforeBbox: greenSquare.bbox,
                        greenAfterBbox: greenAfter.bbox,
                        bitmapSkewDelta: Number(bitmapSkewDelta.toFixed(1)),
                        bitmapSkewWorks,
                    },
                    reasons.join('; ') || null
                )
            );
        } finally {
            await ctx.close();
        }
    } catch (err) {
        checks.push(checkResult('b7_paint_addons_and_bitmap_nearest', 'Paint addons checks', false, {}, err.message));
    }

    return checks;
}

// ============================================================================
// BATCH 8
// ============================================================================

function buildMinimalImaAdpcmWav() {
    // Valid 1-block mono IMA-ADPCM WAV (wFormatTag = 0x0011, 22050 Hz, 4 bits/sample, blockAlign = 256, 505 samples/block).
    // Standard browser AudioContext.decodeAudioData rejects IMA-ADPCM WAV with EncodingError unless handled/preserved!
    const blockAlign = 256;
    const samplesPerBlock = 505;
    const sampleRate = 22050;
    const byteRate = Math.floor((sampleRate * blockAlign) / samplesPerBlock);
    const dataSize = blockAlign;
    const totalSize = 60 + dataSize;
    const buf = Buffer.alloc(totalSize);
    buf.write('RIFF', 0);
    buf.writeUInt32LE(totalSize - 8, 4);
    buf.write('WAVE', 8);
    // fmt chunk (20 bytes payload for IMA-ADPCM: 18 + 2 cbSize + 2 wSamplesPerBlock)
    buf.write('fmt ', 12);
    buf.writeUInt32LE(20, 16);
    buf.writeUInt16LE(0x0011, 20); // WAVE_FORMAT_IMA_ADPCM
    buf.writeUInt16LE(1, 22); // channels
    buf.writeUInt32LE(sampleRate, 24);
    buf.writeUInt32LE(byteRate, 28);
    buf.writeUInt16LE(blockAlign, 32);
    buf.writeUInt16LE(4, 34); // bitsPerSample
    buf.writeUInt16LE(2, 36); // cbSize
    buf.writeUInt16LE(samplesPerBlock, 38);
    // fact chunk (12 bytes total)
    buf.write('fact', 40);
    buf.writeUInt32LE(4, 44);
    buf.writeUInt32LE(samplesPerBlock, 48);
    // data chunk
    buf.write('data', 52);
    buf.writeUInt32LE(dataSize, 56);
    // 4-byte IMA block header (predictor=0, stepIndex=0, reserved=0) + zero nibbles
    return buf;
}

async function runBatch8({ baseUrl, editorUrl }, _browser) {
    const checks = [];

    // ------------------------------------------------------------------------
    // 1. Sound upload (.mp3 preserves dataFormat & exact byteLength; ADPCM .wav succeeds)
    //    + Sound Recorder styled UI (red Record circle / vertical meter / waveform box)
    //    + 0-chunk stop does NOT throw "The microphone is not ready" on re-record
    // ------------------------------------------------------------------------
    const audioBrowser = await launchChromium({
        webgl2Only: false,
        extraArgs: [
            '--use-fake-device-for-media-stream',
            '--use-fake-ui-for-media-stream',
        ],
    });

    try {
        const ctx = await audioBrowser.newContext({
            viewport: { width: 1280, height: 720 },
            deviceScaleFactor: 1,
            locale: 'en',
            timezoneId: 'UTC',
            colorScheme: 'light',
            serviceWorkers: 'block',
            permissions: ['microphone'],
        });
        const { installTelemetryScript } = await import('./helpers.mjs');
        await ctx.addInitScript(installTelemetryScript(), { disableWebGPU: false, localStorageInit: null });
        await ctx.addInitScript(() => {
            window.__b8HostEvents = [];
            Object.defineProperty(window, 'rustwarpHost', {
                configurable: true,
                set(host) {
                    const origPoll = host.poll;
                    host.poll = () => {
                        const res = origPoll();
                        try {
                            window.__b8HostEvents.push(...JSON.parse(res));
                        } catch {
                            // ignore
                        }
                        return res;
                    };
                    Object.defineProperty(window, 'rustwarpHost', { value: host });
                },
            });
        });

        try {
            const page = await ctx.newPage();
            const diag = attachPageDiagnostics(page);
            await page.goto(editorUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
            await waitForEditorReady(page);

            async function uploadSoundFile(fileObj) {
                await page.evaluate(() => {
                    const btn = document.createElement('button');
                    btn.id = 'b8-upload-trigger';
                    btn.style.cssText = 'position:fixed;left:0;top:0;z-index:99999';
                    btn.textContent = 'Upload';
                    btn.onclick = () => {
                        window.rustwarpHost.send(JSON.stringify({ type: 'raw', method: 'uploadSound', args_json: '[]' }));
                        btn.remove();
                    };
                    document.body.append(btn);
                });
                const [chooser] = await Promise.all([
                    page.waitForEvent('filechooser', { timeout: 6000 }),
                    page.locator('#b8-upload-trigger').click(),
                ]);
                await chooser.setFiles(fileObj);
                await page.waitForTimeout(800);
                await waitForFrames(page, 6);
            }

            // (A) Upload real .mp3 and check dataFormat === 'mp3' & exact byteLength
            const buildEntries = await readdir(cli.build);
            const mp3File = buildEntries.find(name => name.endsWith('.mp3')) ?? '048d12d9e01a42ab48fb.mp3';
            const mp3Path = join(cli.build, mp3File);
            const mp3Bytes = await readFile(mp3Path);
            await uploadSoundFile({
                name: 'verify_clip.mp3',
                mimeType: 'audio/mpeg',
                buffer: mp3Bytes,
            });
            const mp3SoundInfo = await page.evaluate(() => {
                const sounds = window.vm.editingTarget.getSounds();
                const s = sounds.find(item => item.name === 'verify_clip') || sounds.at(-1);
                return s
                    ? {
                          name: s.name,
                          dataFormat: s.dataFormat,
                          byteLength: s.asset?.data?.byteLength ?? null,
                      }
                    : null;
            });
            const mp3Preserved =
                mp3SoundInfo?.dataFormat === 'mp3' && mp3SoundInfo?.byteLength === mp3Bytes.length;

            // (B) Upload IMA-ADPCM .wav and check it succeeds cleanly
            const adpcmBuf = buildMinimalImaAdpcmWav();
            const errCountBeforeAdpcm = diag.consoleErrors.length;
            await uploadSoundFile({
                name: 'adpcm_clip.wav',
                mimeType: 'audio/wav',
                buffer: adpcmBuf,
            });
            const adpcmInfo = await page.evaluate(() => {
                const sounds = window.vm.editingTarget.getSounds();
                const s = sounds.find(item => item.name === 'adpcm_clip');
                const hostErrors = window.__b8HostEvents.filter(e => e.type === 'error').map(e => e.message);
                return {
                    found: Boolean(s),
                    dataFormat: s?.dataFormat ?? null,
                    byteLength: s?.asset?.data?.byteLength ?? null,
                    hostErrors,
                };
            });
            const adpcmSucceeded = adpcmInfo.found && diag.consoleErrors.length === errCountBeforeAdpcm;

            // (C) Sound Recorder modal UI + 0-chunk stop -> re-record check
            await page.evaluate(() => {
                window.__b8HostEvents.length = 0;
                window.rustwarpHost.send(JSON.stringify({ type: 'raw', method: 'recordSound', args_json: '[]' }));
            });
            await page.waitForFunction(
                () => window.__b8HostEvents.some(e => e.type === 'soundRecorderReady' || e.type === 'soundRecorderError'),
                null,
                { timeout: 8000 }
            );
            await waitForFrames(page, 8);
            await page.waitForTimeout(250);
            const recorderPng = await capturePng(page, shot('b8_sound_recorder_modal'));

            // Modal is 600px wide centered (x=340..940), header y=50..100, body y=100..480.
            // Styled Sound Recorder modal has:
            //   1) Red/orange circular Record button in body (y=240..440, x=560..720) -> >= 500 red/coral pixels!
            //   2) Waveform box + vertical level meter in body (y=110..290) -> total modal body height >= 240px!
            // Scan strictly BELOW the 50px red modal title bar (y >= 158) so white header text never pulls the red header into modalBodyWhite!
            const modalBodyWhite = scanRegion(
                recorderPng,
                { x: 350, y: 158, w: 580, h: 360 },
                (r, g, b) => r > 240 && g > 240 && b > 240
            );
            // Scan strictly INSIDE modalBodyWhite.bbox so we never count the red modal backdrop below a short modal!
            const recordCircleRedPx =
                modalBodyWhite.bbox && modalBodyWhite.bbox.h > 12
                    ? scanRegion(
                          recorderPng,
                          {
                              x: modalBodyWhite.bbox.x + 4,
                              y: modalBodyWhite.bbox.y + 4,
                              w: Math.max(1, modalBodyWhite.bbox.w - 8),
                              h: Math.max(1, modalBodyWhite.bbox.h - 8),
                          },
                          (r, g, b) => r > 210 && g < 120 && b < 110
                      ).matches
                    : 0;
            const styledRecorderUi =
                recordCircleRedPx >= 500 && (modalBodyWhite.bbox?.h ?? 0) >= 200;

            // Test 0-chunk stop -> re-record: start, immediately stop (0 chunks), then start again!
            const zeroChunkResult = await page.evaluate(async () => {
                window.__b8HostEvents.length = 0;
                await window.rustwarpHost.send(JSON.stringify({ type: 'raw', method: 'soundRecorder.start', args_json: '[]' }));
                await window.rustwarpHost.send(JSON.stringify({ type: 'raw', method: 'soundRecorder.stop', args_json: '[]' }));
                await new Promise(r => setTimeout(r, 150));
                await window.rustwarpHost.send(JSON.stringify({ type: 'raw', method: 'soundRecorder.start', args_json: '[]' }));
                await new Promise(r => setTimeout(r, 150));
                const errors = window.__b8HostEvents
                    .filter(e => e.type === 'error' || e.type === 'soundRecorderError')
                    .map(e => e.message);
                await window.rustwarpHost.send(JSON.stringify({ type: 'raw', method: 'soundRecorder.cancel', args_json: '[]' }));
                return { errors };
            });
            const noMicNotReadyError = !zeroChunkResult.errors.some(m => /microphone is not ready/i.test(m));

            const pass =
                mp3Preserved &&
                adpcmSucceeded &&
                styledRecorderUi &&
                noMicNotReadyError &&
                diag.pageErrors.length === 0;

            const reasons = [];
            if (!mp3Preserved) {
                reasons.push(
                    `MP3 upload did not preserve format/bytes (got format=${mp3SoundInfo?.dataFormat}, bytes=${mp3SoundInfo?.byteLength} vs expected mp3/${mp3Bytes.length})`
                );
            }
            if (!adpcmSucceeded) {
                reasons.push(`ADPCM .wav upload failed (found=${adpcmInfo.found}, hostErrors=${JSON.stringify(adpcmInfo.hostErrors)})`);
            }
            if (!styledRecorderUi) {
                reasons.push(
                    `Sound Recorder modal missing styled Record circle / waveform layout (recordCircleRedPx=${recordCircleRedPx}, bodyHeight=${modalBodyWhite.bbox?.h ?? 0})`
                );
            }
            if (!noMicNotReadyError) {
                reasons.push(`0-chunk stop -> re-record threw error: ${JSON.stringify(zeroChunkResult.errors)}`);
            }

            checks.push(
                checkResult(
                    'b8_sound_upload_preserve_and_recorder',
                    'Sound upload preserves MP3 & accepts ADPCM WAV; Sound Recorder styled UI & 0-chunk re-record',
                    pass,
                    {
                        expectedMp3Bytes: mp3Bytes.length,
                        mp3SoundInfo,
                        mp3Preserved,
                        adpcmInfo,
                        adpcmSucceeded,
                        recordCircleRedPx,
                        modalBodyHeight: modalBodyWhite.bbox?.h ?? 0,
                        styledRecorderUi,
                        zeroChunkErrors: zeroChunkResult.errors,
                        noMicNotReadyError,
                    },
                    reasons.join('; ') || null
                )
            );
        } finally {
            await ctx.close();
        }
    } catch (err) {
        checks.push(checkResult('b8_sound_upload_preserve_and_recorder', 'Sound upload & recorder checks', false, {}, err.message));
    } finally {
        await audioBrowser.close();
    }

    return checks;
}

// ============================================================================
// BATCH 9
// ============================================================================

function buildTinyPng() {
    const png = new PNG({ width: 2, height: 2 });
    for (let i = 0; i < png.data.length; i += 4) {
        png.data[i] = 255;
        png.data[i + 1] = 60;
        png.data[i + 2] = 60;
        png.data[i + 3] = 255;
    }
    return PNG.sync.write(png);
}

function buildTwoFrameAnimatedGif() {
    // Valid 1x1 2-frame GIF89a with NETSCAPE2.0 loop extension + 2 image descriptors (black & red frames)
    return Buffer.from([
        // Header "GIF89a"
        0x47, 0x49, 0x46, 0x38, 0x39, 0x61,
        // Logical Screen Descriptor: 1x1, GCT flag=1 (2 colors), bg=0, aspect=0
        0x01, 0x00, 0x01, 0x00, 0x80, 0x00, 0x00,
        // Global Color Table: #000000, #ff0000
        0x00, 0x00, 0x00, 0xff, 0x00, 0x00,
        // Application Extension: NETSCAPE2.0 loop forever
        0x21, 0xff, 0x0b,
        0x4e, 0x45, 0x54, 0x53, 0x43, 0x41, 0x50, 0x45, 0x32, 0x2e, 0x30,
        0x03, 0x01, 0x00, 0x00, 0x00,
        // Frame 1: Graphic Control Extension (100ms delay)
        0x21, 0xf9, 0x04, 0x00, 0x0a, 0x00, 0x00, 0x00,
        // Image Descriptor 1 (1x1)
        0x2c, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
        // LZW data (color 0): min=2, 02 44 01, end=00
        0x02, 0x02, 0x44, 0x01, 0x00,
        // Frame 2: Graphic Control Extension (100ms delay)
        0x21, 0xf9, 0x04, 0x00, 0x0a, 0x00, 0x00, 0x00,
        // Image Descriptor 2 (1x1)
        0x2c, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
        // LZW data (color 1): min=2, 02 4c 01, end=00
        0x02, 0x02, 0x4c, 0x01, 0x00,
        // Trailer
        0x3b,
    ]);
}

async function runBatch9({ baseUrl, editorUrl }, browser) {
    const checks = [];

    // ------------------------------------------------------------------------
    // 1. securityManager.canFetch, corrupt .sb3 InvalidProject modal,
    //    File > New dirty confirm, ?locale=ja without writing tw:language,
    //    See Project Page -> Player mode
    // ------------------------------------------------------------------------
    try {
        // Subcheck D first in a completely clean context with NO tw:language in localStorage
        const ctxJa = await createConfiguredContext(browser);
        let localeJaResult = {};
        try {
            const page = await ctxJa.newPage();
            await page.goto(`${editorUrl}?locale=ja`, { waitUntil: 'domcontentloaded', timeout: 20000 });
            await waitForEditorReady(page);
            const jaText = await getTextTelemetry(page);
            const allJa = [...jaText.fillTexts, ...jaText.measureTexts].map(e => e.text);
            const renderedJa = allJa.some(t => t.includes('設定') || t.includes('ファイル') || t.includes('編集'));
            const storedLanguage = await page.evaluate(() => localStorage.getItem('tw:language'));
            localeJaResult = {
                renderedJa,
                storedLanguage,
                ok: renderedJa && storedLanguage === null,
            };
        } finally {
            await ctxJa.close();
        }

        // Subchecks A, B, C, E in main context
        const ctx = await createConfiguredContext(browser);
        try {
            const page = await ctx.newPage();
            const diag = attachPageDiagnostics(page);
            await page.goto(editorUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
            await waitForEditorReady(page);

            // (A) securityManager.canFetch('javascript:alert(1)') === false
            const secCheck = await page.evaluate(async () => {
                const sm = window.vm?.securityManager;
                if (!sm || typeof sm.canFetch !== 'function') {
                    return { hasCanFetch: false, result: null };
                }
                const result = await sm.canFetch('javascript:alert(1)');
                return { hasCanFetch: true, result };
            });
            const canFetchBlocked = secCheck.hasCanFetch && secCheck.result === false;

            // (B) Load corrupt .sb3 -> InvalidProject modal opens (not silent!)
            await clearTextTelemetry(page);
            const beforeCorruptPng = await capturePng(page);
            await page.evaluate(async () => {
                const corruptBytes = [80, 75, 3, 4, 0, 0, 255, 255, 1, 2, 3, 4];
                await window.rustwarpHost.send(JSON.stringify({
                    type: 'raw',
                    method: 'loadProject',
                    args_json: JSON.stringify([{ bytes: corruptBytes }]),
                }));
            });
            await waitForFrames(page, 12);
            await page.waitForTimeout(450);
            const corruptModalPng = await capturePng(page, shot('b9_corrupt_sb3_modal'));
            const corruptText = await getTextTelemetry(page);
            const corruptStrings = [...corruptText.fillTexts, ...corruptText.measureTexts].map(e => e.text);
            const corruptRedBackdrop = scanRegion(
                corruptModalPng,
                { x: 20, y: 120, w: 120, h: 120 },
                (r, g, b) => r > 220 && g < 130 && b < 130
            ).matches;
            const corruptDiff = diffRegion(beforeCorruptPng, corruptModalPng, { x: 250, y: 100, w: 780, h: 500 });
            const invalidProjectModalOpened =
                corruptRedBackdrop >= 2000 &&
                corruptDiff.changed >= 2000 &&
                corruptStrings.some(t => /could not load|invalid|error|project/i.test(t));

            // Reload cleanly before testing File > New dirty confirm & See Project Page
            await page.goto(editorUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
            await waitForEditorReady(page);

            // (C) Make project dirty, then File > New -> confirmation modal opens & DirtySprite NOT wiped!
            await page.evaluate(() => {
                const vm = window.vm;
                const s1 = vm.editingTarget;
                vm.renameSprite(s1.id, 'DirtySprite');
                s1.blocks.createBlock({
                    id: 'b9_dirty_blk',
                    opcode: 'motion_movesteps',
                    inputs: {},
                    fields: {},
                    next: null,
                    topLevel: true,
                    shadow: false,
                    x: 40,
                    y: 40,
                });
                vm.emitWorkspaceUpdate();
                vm.runtime.emitProjectChanged();
            });
            await waitForFrames(page, 8);
            await page.waitForTimeout(250);

            // Click File menu (x=116, y=24), then click "New" (1st item at x=116, y=64)
            await clearTextTelemetry(page);
            await page.mouse.click(116, 24);
            await waitForFrames(page, 6);
            await page.waitForTimeout(150);
            await page.mouse.click(116, 64);
            await waitForFrames(page, 12);
            await page.waitForTimeout(450);
            const dirtyConfirmPng = await capturePng(page, shot('b9_file_new_dirty'));
            const dirtyText = await getTextTelemetry(page);
            const dirtyStrings = [...dirtyText.fillTexts, ...dirtyText.measureTexts].map(e => e.text);
            const dirtyRedBackdrop = scanRegion(
                dirtyConfirmPng,
                { x: 20, y: 120, w: 120, h: 120 },
                (r, g, b) => r > 220 && g < 130 && b < 130
            ).matches;
            const dirtySpriteSurvived = await page.evaluate(() =>
                window.vm.runtime.targets.some(t => !t.isStage && t.getName() === 'DirtySprite')
            );
            const dirtyNewConfirmModalShown =
                dirtySpriteSurvived &&
                dirtyRedBackdrop >= 2000 &&
                dirtyStrings.some(t => /replace|discard|unsaved|new project|confirm/i.test(t));

            // Dismiss any modal if open by reloading for (E)
            await page.goto(editorUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
            await waitForEditorReady(page);

            // (E) Click "See Project Page" button (x=767, y=24; follows 192px title input at x~491..683) -> toggles into Player mode
            const stageBeforePlayer = await page.locator('#stage').boundingBox();
            await clearTextTelemetry(page);
            await page.mouse.click(767, 24);
            await waitForFrames(page, 12);
            await page.waitForTimeout(350);
            await capturePng(page, shot('b9_see_project_page'));
            const stageAfterPlayer = await page.locator('#stage').boundingBox();
            const playerText = await getTextTelemetry(page);
            const playerStrings = [...playerText.fillTexts, ...playerText.measureTexts].map(e => e.text);
            const sawSeeInside = playerStrings.some(t => /see inside/i.test(t));
            const stageShiftedToPlayer =
                Boolean(stageBeforePlayer && stageAfterPlayer) &&
                (Math.abs(stageAfterPlayer.x - stageBeforePlayer.x) > 40 ||
                    Math.abs(stageAfterPlayer.width - stageBeforePlayer.width) > 40);
            const seeProjectPageToggledPlayer = sawSeeInside || stageShiftedToPlayer;

            const pass =
                canFetchBlocked &&
                invalidProjectModalOpened &&
                dirtyNewConfirmModalShown &&
                localeJaResult.ok &&
                seeProjectPageToggledPlayer &&
                diag.pageErrors.length === 0;

            const reasons = [];
            if (!canFetchBlocked) reasons.push(`securityManager.canFetch('javascript:alert(1)') failed (hasCanFetch=${secCheck.hasCanFetch}, result=${JSON.stringify(secCheck.result)})`);
            if (!invalidProjectModalOpened) reasons.push(`corrupt .sb3 did not open InvalidProject modal (redBackdrop=${corruptRedBackdrop}, diff=${corruptDiff.changed})`);
            if (!dirtyNewConfirmModalShown) reasons.push(`File > New on dirty project did not show confirm modal (survived=${dirtySpriteSurvived}, redBackdrop=${dirtyRedBackdrop})`);
            if (!localeJaResult.ok) reasons.push(`?locale=ja check failed (renderedJa=${localeJaResult.renderedJa}, storedLanguage=${JSON.stringify(localeJaResult.storedLanguage)})`);
            if (!seeProjectPageToggledPlayer) reasons.push(`See Project Page did not toggle into Player mode (sawSeeInside=${sawSeeInside}, stageBefore=${JSON.stringify(stageBeforePlayer)}, stageAfter=${JSON.stringify(stageAfterPlayer)})`);

            checks.push(
                checkResult(
                    'b9_security_manager_error_and_dirty_confirm',
                    'securityManager.canFetch, corrupt .sb3 modal, File>New dirty confirm, ?locale=ja no-write, See Project Page',
                    pass,
                    {
                        secCheck,
                        canFetchBlocked,
                        invalidProjectModalOpened,
                        corruptRedBackdrop,
                        dirtySpriteSurvived,
                        dirtyRedBackdrop,
                        dirtyNewConfirmModalShown,
                        localeJaResult,
                        sawSeeInside,
                        stageBeforePlayer,
                        stageAfterPlayer,
                        seeProjectPageToggledPlayer,
                    },
                    reasons.join('; ') || null
                )
            );
        } finally {
            await ctx.close();
        }
    } catch (err) {
        checks.push(checkResult('b9_security_manager_error_and_dirty_confirm', 'Security manager, error modal & dirty confirm', false, {}, err.message));
    }

    // ------------------------------------------------------------------------
    // 2. Advanced Settings modal (no literal {customFramerate}, accepts 0 FPS,
    //    visible ? help icons in Dark mode) + uploadSprite accepts .png & animated .gif
    // ------------------------------------------------------------------------
    try {
        const ctx = await createConfiguredContext(browser, {
            localStorageInit: {
                'tw:theme': JSON.stringify({ gui: 'dark' }),
            },
        });
        try {
            const page = await ctx.newPage();
            const diag = attachPageDiagnostics(page);
            await page.goto(editorUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
            await waitForEditorReady(page);

            // Open Advanced Settings modal (try Advanced button at x=335, y=24; fallback x=420, y=24)
            await clearTextTelemetry(page);
            await page.mouse.click(335, 24);
            await waitForFrames(page, 8);
            await page.waitForTimeout(200);
            let modalText = await getTextTelemetry(page);
            let settingsOpened = [...modalText.fillTexts, ...modalText.measureTexts].some(e =>
                e.text.includes('Advanced Settings')
            );
            if (!settingsOpened) {
                await page.mouse.click(420, 24);
                await waitForFrames(page, 8);
                await page.waitForTimeout(200);
                modalText = await getTextTelemetry(page);
                settingsOpened = [...modalText.fillTexts, ...modalText.measureTexts].some(e =>
                    e.text.includes('Advanced Settings')
                );
            }

            const darkSettingsPng = await capturePng(page, shot('b9_settings_dark_initial'));

            // Check Dark mode `?` help icon visibility on row 0 ("60 FPS (Custom FPS)") & row 1 ("Interpolation")!
            // From b9_settings_dark_initial.png:
            //   Row 0 `?` icon is at x=508..528, y=223..243 (center 518, 233)
            //   Row 1 `?` icon is at x=445..465, y=275..295 (center 455, 285)
            // In dark mode, bg is dark (#111111, luma ~17). Untinted dark icon has 0 bright pixels (luma >= 120);
            // properly tinted light/white icon has >= 18 bright pixels!
            const row0HelpScan = scanRegion(
                darkSettingsPng,
                { x: 506, y: 221, w: 26, h: 26 },
                (r, g, b) => luminance(r, g, b) >= 120
            );
            const row1HelpScan = scanRegion(
                darkSettingsPng,
                { x: 443, y: 273, w: 26, h: 26 },
                (r, g, b) => luminance(r, g, b) >= 120
            );
            // Click row 0 `?` help icon at (518, 233) to expand the 60 FPS help text and reveal `{customFramerate}` + custom FPS link!
            await clearTextTelemetry(page);
            for (const [tryX, tryY] of [[518, 233], [514, 233], [522, 233]]) {
                await page.mouse.click(tryX, tryY);
                await waitForFrames(page, 6);
                await page.waitForTimeout(150);
                const t = await getTextTelemetry(page);
                const strs = [...t.fillTexts, ...t.measureTexts].map(e => e.text);
                if (strs.some(s => /runs scripts 60 times|custom framerate/i.test(s))) break;
            }
            const expandedSettingsPng = await capturePng(page, shot('b9_settings_dark_help_expanded'));
            const helpDiff = diffRegion(darkSettingsPng, expandedSettingsPng, { x: 295, y: 215, w: 690, h: 220 });
            const expandedText = await getTextTelemetry(page);
            const expandedStrings = [...expandedText.fillTexts, ...expandedText.measureTexts].map(e => e.text);
            const helpExpanded = expandedStrings.some(s => /runs scripts 60 times/i.test(s));
            const hasLiteralCustomFramerate = expandedStrings.some(s => s.includes('{customFramerate}'));

            // Click "Click to use a framerate other than 30 or 60" link inside expanded help box (at x=380, y=314 in b9_settings_dark_help_expanded.png)
            let promptOpened = false;
            let fpsAfterZero = await page.evaluate(() => window.vm?.runtime?.frameLoop?.framerate ?? null);
            if (helpExpanded) {
                await clearTextTelemetry(page);
                for (const tryY of [314, 300, 326, 286]) {
                    await page.mouse.click(385, tryY);
                    await waitForFrames(page, 8);
                    await page.waitForTimeout(180);
                    const promptText = await getTextTelemetry(page);
                    if (
                        [...promptText.fillTexts, ...promptText.measureTexts].some(e =>
                            /custom framerate|enter a new framerate|cancel/i.test(e.text)
                        )
                    ) {
                        promptOpened = true;
                        break;
                    }
                }
                if (promptOpened) {
                    const mod = process.platform === 'darwin' ? 'Meta' : 'Control';
                    await page.keyboard.press(`${mod}+a`);
                    await page.keyboard.type('0');
                    await page.keyboard.press('Enter');
                    await waitForFrames(page, 8);
                    await page.waitForTimeout(250);
                    fpsAfterZero = await page.evaluate(() => window.vm?.runtime?.frameLoop?.framerate ?? null);
                }
            }
            const acceptsZeroFps = promptOpened && fpsAfterZero === 0;
            const darkHelpIconsVisible = row0HelpScan.matches >= 18 || row1HelpScan.matches >= 18;

            // Close Advanced Settings modal
            await page.keyboard.press('Escape');
            await waitForFrames(page, 6);

            // (B) uploadSprite accepts .png and animated .gif (multi-frame costumes)
            async function uploadSpriteFile(fileObj) {
                await page.evaluate(() => {
                    const btn = document.createElement('button');
                    btn.id = 'b9-upload-sprite';
                    btn.style.cssText = 'position:fixed;left:0;top:0;z-index:99999';
                    btn.textContent = 'UploadSprite';
                    btn.onclick = () => {
                        window.rustwarpHost.send(JSON.stringify({ type: 'raw', method: 'uploadSprite', args_json: '[]' }));
                        btn.remove();
                    };
                    document.body.append(btn);
                });
                const [chooser] = await Promise.all([
                    page.waitForEvent('filechooser', { timeout: 6000 }),
                    page.locator('#b9-upload-sprite').click(),
                ]);
                await chooser.setFiles(fileObj);
                await page.waitForTimeout(700);
                await waitForFrames(page, 8);
            }

            const pngBuf = buildTinyPng();
            await uploadSpriteFile({ name: 'png_hero.png', mimeType: 'image/png', buffer: pngBuf });
            const pngSpriteInfo = await page.evaluate(() => {
                const s = window.vm.runtime.targets.find(t => !t.isStage && t.getName().toLowerCase().includes('png_hero'));
                return s ? { name: s.getName(), costumes: s.getCostumes().length } : null;
            });

            const gifBuf = buildTwoFrameAnimatedGif();
            await uploadSpriteFile({ name: 'gif_anim.gif', mimeType: 'image/gif', buffer: gifBuf });
            const gifSpriteInfo = await page.evaluate(() => {
                const s = window.vm.runtime.targets.find(t => !t.isStage && t.getName().toLowerCase().includes('gif_anim'));
                return s ? { name: s.getName(), costumes: s.getCostumes().length } : null;
            });

            const uploadPngWorks = Boolean(pngSpriteInfo && pngSpriteInfo.costumes >= 1);
            const uploadAnimatedGifWorks = Boolean(gifSpriteInfo && gifSpriteInfo.costumes >= 2);

            const pass =
                settingsOpened &&
                helpExpanded &&
                !hasLiteralCustomFramerate &&
                acceptsZeroFps &&
                darkHelpIconsVisible &&
                uploadPngWorks &&
                uploadAnimatedGifWorks &&
                diag.pageErrors.length === 0;

            const reasons = [];
            if (!settingsOpened) reasons.push('Advanced Settings modal did not open');
            if (!helpExpanded) reasons.push('could not expand 60 FPS help text');
            if (hasLiteralCustomFramerate) reasons.push('Advanced Settings help text shows literal "{customFramerate}"');
            if (!acceptsZeroFps) reasons.push(`Advanced Settings did not accept 0 FPS (promptOpened=${promptOpened}, fpsAfterZero=${fpsAfterZero})`);
            if (!darkHelpIconsVisible) reasons.push(`Dark mode ? help icons invisible (row0BrightPx=${row0HelpScan.matches}, row1BrightPx=${row1HelpScan.matches})`);
            if (!uploadPngWorks) reasons.push(`uploadSprite rejected .png (sprite=${JSON.stringify(pngSpriteInfo)})`);
            if (!uploadAnimatedGifWorks) reasons.push(`uploadSprite did not expand animated .gif to >=2 costumes (sprite=${JSON.stringify(gifSpriteInfo)})`);

            checks.push(
                checkResult(
                    'b9_settings_modal_dark_and_uploads',
                    'Advanced Settings (no {customFramerate}, 0 FPS, Dark ? icons) + uploadSprite (.png & animated .gif)',
                    pass,
                    {
                        settingsOpened,
                        helpExpanded,
                        hasLiteralCustomFramerate,
                        promptOpened,
                        fpsAfterZero,
                        acceptsZeroFps,
                        row0HelpBrightPx: row0HelpScan.matches,
                        row1HelpBrightPx: row1HelpScan.matches,
                        darkHelpIconsVisible,
                        helpDiffPx: helpDiff.changed,
                        pngSpriteInfo,
                        uploadPngWorks,
                        gifSpriteInfo,
                        uploadAnimatedGifWorks,
                    },
                    reasons.join('; ') || null
                )
            );
        } finally {
            await ctx.close();
        }
    } catch (err) {
        checks.push(checkResult('b9_settings_modal_dark_and_uploads', 'Settings modal dark mode & sprite uploads', false, {}, err.message));
    }

    return checks;
}

// ============================================================================
// BATCH 10
// ============================================================================

async function runBatch10({ baseUrl, editorUrl }, browser) {
    const checks = [];

    // ------------------------------------------------------------------------
    // 1. Sprite Info buffered_input commits on click-outside blur & Shift+Tab,
    //    Small Stage Sprite Info height ~97px with no overlapping ShowDirection text
    // ------------------------------------------------------------------------
    try {
        const ctx = await createConfiguredContext(browser);
        try {
            const page = await ctx.newPage();
            const diag = attachPageDiagnostics(page);
            await page.goto(editorUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
            await waitForEditorReady(page);

            const mod = process.platform === 'darwin' ? 'Meta' : 'Control';

            // scratch-gui components/sprite-info/sprite-info.css:6,20-22,42-48.
            // Position fields are on the first row, after the stage border and 8px target-pane gap.
            const fullStage = await page.locator('#stage').boundingBox();
            const positionRowY = Math.round(fullStage.y + fullStage.height + 1 + 8 + 1 + 12 + 17);
            // (A1) Edit x -> "42" and click outside (450, 300) WITHOUT pressing Enter!
            await page.mouse.click(1043, positionRowY);
            await waitForFrames(page, 4);
            await page.keyboard.press(`${mod}+a`);
            await page.keyboard.type('42');
            await waitForFrames(page, 4);
            await page.mouse.click(450, 300);
            await waitForFrames(page, 8);
            await page.waitForTimeout(250);
            const xAfterBlur = await page.evaluate(() => {
                const s = window.vm.runtime.targets.find(t => !t.isStage);
                return s?.x ?? null;
            });
            const commitsOnOutsideClick = xAfterBlur !== null && Math.round(xAfterBlur) === 42;

            // (A2) Edit y -> "-33" and press Shift+Tab WITHOUT pressing Enter!
            await page.mouse.click(1145, positionRowY);
            await waitForFrames(page, 4);
            await page.keyboard.press(`${mod}+a`);
            await page.keyboard.type('-33');
            await waitForFrames(page, 4);
            await page.keyboard.press('Shift+Tab');
            await waitForFrames(page, 8);
            await page.waitForTimeout(250);
            const yAfterShiftTab = await page.evaluate(() => {
                const s = window.vm.runtime.targets.find(t => !t.isStage);
                return s?.y ?? null;
            });
            const commitsOnShiftTab = yAfterShiftTab !== null && Math.round(yAfterShiftTab) === -33;

            // (B) Switch to Small Stage (button at 1180, 70) and inspect Sprite Info height & Show/Direction overlap
            await clearTextTelemetry(page);
            await page.mouse.click(1180, 70);
            await waitForFrames(page, 10);
            await page.waitForTimeout(300);
            const smallStagePng = await capturePng(page, shot('b10_small_stage_info'));

            // Stage in Small Stage mode ends at y = 93 + 180 = 273; Sprite Info sits right below (y ~ 281..385),
            // x spans stage left (~1031) to right edge (~1200 before backdrop selector).
            const stageBoxSmall = await page.locator('#stage').boundingBox();
            const infoScanTop = Math.round((stageBoxSmall?.y ?? 93) + (stageBoxSmall?.height ?? 180) + 4);
            const infoScanLeft = Math.round((stageBoxSmall?.x ?? 1031) + 4);
            // Measure height of the white Sprite Info card (scan a vertical slice near x = infoScanLeft + 4)
            // White card stops at the 1px border separating Sprite Info from Sprite Selector (ui_secondary #e5f0ff below!).
            let whiteCardTop = null;
            let whiteCardBottom = null;
            const probeX = infoScanLeft + 4;
            for (let y = infoScanTop; y < infoScanTop + 160; y++) {
                const [r, g, b] = getPixel(smallStagePng, probeX, y);
                const isWhite = r > 248 && g > 248 && b > 248;
                if (isWhite && whiteCardTop === null) whiteCardTop = y;
                if (isWhite) whiteCardBottom = y;
                else if (whiteCardTop !== null && y - whiteCardTop > 40) break;
            }
            const smallStageInfoHeight =
                whiteCardTop !== null && whiteCardBottom !== null ? whiteCardBottom - whiteCardTop + 1 : 0;
            // Expected ~97px (90..99px); baseline is 101px with overlapping "ShowDirection" text!
            const heightNear97 = smallStageInfoHeight >= 90 && smallStageInfoHeight <= 99;

            const { row2OverlapPx, row2AccentPx } = await scanSmallSpriteInfoRow(
                page, smallStagePng, stageBoxSmall, whiteCardTop,
            );
            const noShowDirectionOverlap = row2OverlapPx < 8 && row2AccentPx === 0;

            const pass =
                commitsOnOutsideClick &&
                commitsOnShiftTab &&
                heightNear97 &&
                noShowDirectionOverlap &&
                diag.pageErrors.length === 0;

            const reasons = [];
            if (!commitsOnOutsideClick) reasons.push(`buffered_input did not commit x=42 on click-outside blur (got x=${xAfterBlur})`);
            if (!commitsOnShiftTab) reasons.push(`buffered_input did not commit y=-33 on Shift+Tab (got y=${yAfterShiftTab})`);
            if (!heightNear97) reasons.push(`Small Stage Sprite Info height=${smallStageInfoHeight}px (expected 90..99px, ~97px)`);
            if (!noShowDirectionOverlap) reasons.push(`Small Stage Sprite Info has unexpected ink between X and Y (overlapDarkPx=${row2OverlapPx}, accentPx=${row2AccentPx})`);

            checks.push(
                checkResult(
                    'b10_buffered_input_and_small_stage_info',
                    'Sprite Info buffered_input (blur & Shift+Tab) + Small Stage ~97px without ShowDirection overlap',
                    pass,
                    {
                        xAfterBlur,
                        commitsOnOutsideClick,
                        yAfterShiftTab,
                        commitsOnShiftTab,
                        stageBoxSmall,
                        smallStageInfoHeight,
                        heightNear97,
                        row2OverlapPx,
                        row2AccentPx,
                        noShowDirectionOverlap,
                    },
                    reasons.join('; ') || null
                )
            );
        } finally {
            await ctx.close();
        }
    } catch (err) {
        checks.push(checkResult('b10_buffered_input_and_small_stage_info', 'Buffered input & Small Stage Sprite Info', false, {}, err.message));
    }

    // ------------------------------------------------------------------------
    // 2. Sound Library hover plays once without infinite replay,
    //    loading spinner rotates over time, Backpack in ar (RTL) uses nw:8 & RTL layout
    // ------------------------------------------------------------------------
    try {
        // Subchecks A & B in English context
        const ctxEn = await createConfiguredContext(browser);
        let soundPreviewResult = {};
        let spinnerResult = {};
        const gallery = Promise.withResolvers();
        try {
            // Keep the gallery pending while sampling two loading frames 250ms apart.
            await ctxEn.route('**/extensions.turbowarp.org/**', async route => {
                await gallery.promise;
                await route.fulfill({
                    status: 200,
                    contentType: 'application/json',
                    body: JSON.stringify({ extensions: [] }),
                });
            });

            // Instrument rustwarpHost.send to count playSoundPreview calls
            await ctxEn.addInitScript(() => {
                window.__b10PlayPreviewCalls = [];
                Object.defineProperty(window, 'rustwarpHost', {
                    configurable: true,
                    set(host) {
                        const origSend = host.send.bind(host);
                        host.send = payload => {
                            try {
                                const msg = JSON.parse(payload);
                                if (msg.method === 'playSoundPreview') {
                                    window.__b10PlayPreviewCalls.push({ t: performance.now(), args: msg.args_json });
                                }
                            } catch {
                                // ignore
                            }
                            return origSend(payload);
                        };
                        Object.defineProperty(window, 'rustwarpHost', { value: host });
                    },
                });
            });

            const page = await ctxEn.newPage();
            await page.goto(editorUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
            await waitForEditorReady(page);

            // (B) Open Extension Library (bottom-left red Add Extension button at x=30, y=665, above Backpack!) to observe loading spinner!
            // scratch-gui containers/extension-library.jsx:101-105 replaces the spinner at 750ms.
            // Step browser time so a slow screenshot cannot run past the loading window.
            const clockStart = new Date();
            await page.clock.install({ time: clockStart });
            await page.clock.pauseAt(new Date(clockStart.getTime() + 5000));
            await page.mouse.click(30, 665);
            await page.clock.runFor(150);
            const spinPng0 = await capturePng(page, shot('b10_spinner_t0'));
            await page.clock.runFor(250);
            const spinPng1 = await capturePng(page, shot('b10_spinner_t1'));
            gallery.resolve();
            await page.clock.resume();
            // Spinner sits at center of modal body grid (~x=640, y=420, diameter 40px -> scan 580..700, 340..500)
            const spinnerDiff = diffRegion(spinPng0, spinPng1, { x: 580, y: 340, w: 120, h: 160 });
            const accentInk = png => scanRegion(
                png, { x: 600, y: 360, w: 80, h: 120 },
                (r, g, b) => r > 180 && g < 120 && b < 120,
            ).matches;
            const accentPixels = [accentInk(spinPng0), accentInk(spinPng1)];
            const spinnerVisible = accentPixels.every(count => count >= 15);
            spinnerResult = {
                spinnerVisible,
                accentPixels,
                spinnerChangedPx: spinnerDiff.changed,
                rotatesOverTime: spinnerVisible && spinnerDiff.changed >= 20,
            };

            // Close Extension Library (click Back button at x=50, y=24, plus Escape fallback)
            await page.mouse.click(50, 24);
            await waitForFrames(page, 6);
            await page.keyboard.press('Escape');
            await waitForFrames(page, 8);
            await page.waitForTimeout(200);

            // (A) Switch to Sounds tab (x=258, y=72) and open Sound Library (bottom-left Choose a Sound button at x=75, y=650)
            await page.mouse.click(258, 72);
            await waitForFrames(page, 8);
            await page.waitForTimeout(250);
            await page.mouse.click(75, 650);
            await waitForFrames(page, 10);
            await page.waitForTimeout(450);

            // Reset counter and hover the 1st Sound Library card (x=150, y=250) and hold stationary for 2.2s!
            await page.evaluate(() => {
                window.__b10PlayPreviewCalls.length = 0;
            });
            await page.mouse.move(150, 250);
            await waitForFrames(page, 6);
            // Wait up to 2.2s total while keeping pointer stationary on the same card
            await page.waitForTimeout(450);
            const callsMid = await page.evaluate(() => window.__b10PlayPreviewCalls.length);
            await page.waitForTimeout(1800);
            const callsEnd = await page.evaluate(() => ({
                count: window.__b10PlayPreviewCalls.length,
                calls: window.__b10PlayPreviewCalls.slice(0, 6),
            }));
            await capturePng(page, shot('b10_sound_lib_hover'));
            soundPreviewResult = {
                callsMid,
                totalCalls: callsEnd.count,
                sampleCalls: callsEnd.calls,
                playsOnceWithoutReplay: callsEnd.count === 1,
            };
        } finally {
            gallery.resolve();
            await ctxEn.close();
        }

        // (C) Backpack in Arabic (ar, RTL): nw:8 corner radius and RTL layout
        const ctxAr = await createConfiguredContext(browser, {
            localStorageInit: { 'tw:language': 'ar' },
        });
        let backpackRtlResult = {};
        try {
            const page = await ctxAr.newPage();
            await page.goto(`${editorUrl}?locale=ar`, { waitUntil: 'domcontentloaded', timeout: 20000 });
            await waitForEditorReady(page);
            const rtlPng = await capturePng(page, shot('b10_backpack_rtl'));
            const stageBoxRtl = await page.locator('#stage').boundingBox();
            // In RTL, stage is on the LEFT (x < 100) and workspace + backpack are on the RIGHT (x > 490)!
            const stageOnLeft = Boolean(stageBoxRtl && stageBoxRtl.x < 100);
            // Locate Backpack header bar in the bottom strip (y=690..719) on the workspace side!
            const bpStartX = stageOnLeft ? Math.round((stageBoxRtl?.x ?? 8) + (stageBoxRtl?.width ?? 480) + 4) : 0;
            const bpWidth = stageOnLeft ? 1280 - bpStartX : 782;
            // Find the exact white Backpack header rect at y=693..719 (below the 8px gap separating workspace & backpack)
            const bpHeader = scanRegion(
                rtlPng,
                { x: bpStartX, y: 693, w: bpWidth, h: 27 },
                (r, g, b) => r > 245 && g > 245 && b > 245
            );
            let nwCornerRounded = false;
            let neCornerSquare = false;
            let nwPx = null;
            let nePx = null;
            if (bpHeader.bbox && bpHeader.bbox.w > 200) {
                const { x, y, w } = bpHeader.bbox;
                // Check outer top-left pixel (x, y) and top-right pixel (x + w - 1, y):
                // A rounded 8px corner exposes the light-blue page background (#e5f0ff -> b - r >= 10) at (corner, y),
                // whereas a square corner is white/gray border (b - r < 10)!
                const [nwr, nwg, nwb] = getPixel(rtlPng, x, y);
                const [ner, neg, neb] = getPixel(rtlPng, x + w - 1, y);
                nwPx = [nwr, nwg, nwb];
                nePx = [ner, neg, neb];
                nwCornerRounded = nwb - nwr >= 10;
                neCornerSquare = neb - ner < 10;
            }
            backpackRtlResult = {
                stageBoxRtl,
                stageOnLeft,
                bpHeaderBbox: bpHeader.bbox,
                nwPx,
                nePx,
                nwCornerRounded,
                neCornerSquare,
                ok: stageOnLeft && nwCornerRounded && neCornerSquare,
            };
        } finally {
            await ctxAr.close();
        }

        const pass =
            Boolean(soundPreviewResult.playsOnceWithoutReplay) &&
            Boolean(spinnerResult.rotatesOverTime) &&
            Boolean(backpackRtlResult.ok);

        const reasons = [];
        if (!soundPreviewResult.playsOnceWithoutReplay) {
            reasons.push(`Sound Library hover expected 1 playSoundPreview call, got ${soundPreviewResult.totalCalls}`);
        }
        if (!spinnerResult.rotatesOverTime) {
            reasons.push(`loading spinner did not rotate (visible=${spinnerResult.spinnerVisible}, changedPx=${spinnerResult.spinnerChangedPx})`);
        }
        if (!backpackRtlResult.ok) {
            reasons.push(
                `Backpack RTL corner/layout wrong (stageOnLeft=${backpackRtlResult.stageOnLeft}, nwRounded=${backpackRtlResult.nwCornerRounded}, neSquare=${backpackRtlResult.neCornerSquare})`
            );
        }

        checks.push(
            checkResult(
                'b10_sound_lib_hover_spinner_and_backpack_rtl',
                'Sound Library hover plays once, loading spinner rotates, Backpack RTL nw:8 corner',
                pass,
                {
                    soundPreview: soundPreviewResult,
                    spinner: spinnerResult,
                    backpackRtl: backpackRtlResult,
                },
                reasons.join('; ') || null
            )
        );
    } catch (err) {
        checks.push(checkResult('b10_sound_lib_hover_spinner_and_backpack_rtl', 'Sound lib hover, spinner & RTL backpack', false, {}, err.message));
    }

    return checks;
}

// ============================================================================
// BATCH 11
// ============================================================================

async function runBatch11({ baseUrl, editorUrl }, browser) {
    const checks = [];

    // ------------------------------------------------------------------------
    // 1. editor-colored-context-menus + editor-theme3 (colorOnWhite) readable text,
    //    editor-number-arrow-keys fast Shift+ArrowUp (10 -> 20),
    //    custom-zoom allows 0.01,
    //    hide-stage doesn't leak hidden state across dynamic disable/re-enable
    // ------------------------------------------------------------------------
    try {
        // Part A & B: colored context menus + colorOnWhite + number-arrow-keys Shift+ArrowUp
        const ctxA = await createConfiguredContext(browser, {
            localStorageInit: {
                'tw:addons': {
                    'editor-colored-context-menus': { enabled: true },
                    'editor-theme3': { enabled: true, text: 'colorOnWhite' },
                    'editor-number-arrow-keys': {
                        enabled: true,
                        regular: '1',
                        shift: '10',
                        alt: '0.1',
                        useCustom: false,
                    },
                },
            },
        });
        let menuResult = {};
        let arrowKeyResult = {};
        try {
            const page = await ctxA.newPage();
            await page.goto(editorUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
            await waitForEditorReady(page);

            await injectBlocksViaVm(page, [
                {
                    id: 'b11_move',
                    opcode: 'motion_movesteps',
                    inputs: { STEPS: { name: 'STEPS', block: 'b11_num', shadow: 'b11_num' } },
                    fields: {},
                    next: null,
                    topLevel: true,
                    shadow: false,
                    x: 40,
                    y: 40,
                },
                {
                    id: 'b11_num',
                    opcode: 'math_number',
                    parent: 'b11_move',
                    inputs: {},
                    fields: { NUM: { name: 'NUM', value: '10' } },
                    next: null,
                    topLevel: false,
                    shadow: true,
                },
            ]);

            const wsPng = await capturePng(page, shot('b11_before_ctx_menu'));
            // Find the motion block on workspace (in colorOnWhite mode, it has a blue outline #4c97ff around white fill!)
            const blockOutline = scanRegion(
                wsPng,
                { x: 315, y: 95, w: 300, h: 120 },
                (r, g, b) => b > 200 && r < 140
            );
            const blkClick = blockOutline.bbox
                ? {
                      x: Math.round(blockOutline.bbox.x + 28),
                      y: Math.round(blockOutline.bbox.y + blockOutline.bbox.h / 2),
                  }
                : { x: 365, y: 125 };

            // Right-click block to open colored context menu!
            await page.mouse.click(blkClick.x, blkClick.y, { button: 'right' });
            await waitForFrames(page, 8);
            await page.waitForTimeout(250);
            const menuPng = await capturePng(page, shot('b11_colored_ctx_menu'));
            const menuDiff = diffRegion(wsPng, menuPng, { x: 310, y: 95, w: 320, h: 280 });

            // Sample background color inside the context menu (top-right interior of menuDiff.bbox)
            // and count contrasting text pixels inside the menu interior!
            let contrastingTextPx = 0;
            let menuBgRgb = null;
            if (menuDiff.bbox && menuDiff.bbox.w >= 60 && menuDiff.bbox.h >= 40) {
                const [bgR, bgG, bgB] = getPixel(menuPng, menuDiff.bbox.x + menuDiff.bbox.w - 10, menuDiff.bbox.y + 10);
                menuBgRgb = { r: bgR, g: bgG, b: bgB };
                contrastingTextPx = scanRegion(
                    menuPng,
                    {
                        x: menuDiff.bbox.x + 8,
                        y: menuDiff.bbox.y + 8,
                        w: Math.max(10, menuDiff.bbox.w - 16),
                        h: Math.max(10, menuDiff.bbox.h - 16),
                    },
                    (r, g, b) =>
                        Math.abs(r - bgR) + Math.abs(g - bgG) + Math.abs(b - bgB) > 75
                ).matches;
            }
            const coloredMenuReadable = Boolean(menuDiff.bbox) && contrastingTextPx >= 80;
            menuResult = {
                blockBbox: blockOutline.bbox,
                menuBbox: menuDiff.bbox,
                menuBgRgb,
                contrastingTextPx,
                coloredMenuReadable,
            };

            // Dismiss context menu
            await page.keyboard.press('Escape');
            await waitForFrames(page, 4);

            // (B) editor-number-arrow-keys: click the "10" number field on b11_move and press fast Shift+ArrowUp!
            // In "move [10] steps", the number pill sits around x = blockOutline.bbox.x + 52 (middle of block)
            const numClick = blockOutline.bbox
                ? {
                      x: Math.round(blockOutline.bbox.x + blockOutline.bbox.w * 0.44),
                      y: Math.round(blockOutline.bbox.y + blockOutline.bbox.h / 2),
                  }
                : { x: 392, y: 125 };
            await page.mouse.click(numClick.x, numClick.y);
            await waitForFrames(page, 6);
            await page.waitForTimeout(150);
            // Press Shift+ArrowUp rapidly (without waiting frames between Shift down and ArrowUp!)
            await page.keyboard.press('Shift+ArrowUp');
            await waitForFrames(page, 6);
            await page.keyboard.press('Enter');
            await waitForFrames(page, 8);
            await page.waitForTimeout(200);
            const numAfter = await page.evaluate(
                () => window.vm?.editingTarget?.blocks?._blocks?.b11_num?.fields?.NUM?.value ?? null
            );
            arrowKeyResult = {
                numClick,
                numAfter,
                ok: String(numAfter) === '20',
            };
        } finally {
            await ctxA.close();
        }

        // Part C: custom-zoom allows 0.01 (1% minZoom, NOT clamped at 0.05!)
        const ctxZoom = await createConfiguredContext(browser, {
            localStorageInit: {
                'tw:addons': {
                    'custom-zoom': {
                        enabled: true,
                        minZoom: 1,
                        maxZoom: 500,
                        startZoom: 1,
                        zoomSpeed: 200,
                        autohide: false,
                    },
                },
            },
        });
        let zoomResult = {};
        try {
            const page = await ctxZoom.newPage();
            await page.goto(editorUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
            await waitForEditorReady(page);
            // Place a tall stack of 6 Motion blocks (~288 workspace units tall, ~140 wide)
            const stack = [];
            for (let i = 0; i < 6; i++) {
                stack.push({
                    id: `b11_z_${i}`,
                    opcode: 'motion_movesteps',
                    parent: i === 0 ? null : `b11_z_${i - 1}`,
                    inputs: {},
                    fields: {},
                    next: i === 5 ? null : `b11_z_${i + 1}`,
                    topLevel: i === 0,
                    shadow: false,
                    x: 40,
                    y: 40,
                });
            }
            await injectBlocksViaVm(page, stack);
            // Also zoom out with Ctrl+Wheel on workspace to guarantee reaching min_zoom even if startZoom > 1%
            await page.mouse.move(500, 300);
            await page.keyboard.down('Control');
            for (let i = 0; i < 20; i++) {
                await page.mouse.wheel(0, 240);
            }
            await page.keyboard.up('Control');
            await waitForFrames(page, 10);
            await page.waitForTimeout(250);
            const zoomPng = await capturePng(page, shot('b11_custom_zoom_min'));
            // Measure height of the blue Motion stack in workspace (x=310..770, y=95..680)
            // At zoom=0.05 (baseline clamp): 6 blocks (~290 units) -> height ~14-18px!
            // At zoom=0.01 (fixed): 6 blocks (~290 units) -> height ~2-5px!
            const blueStack = scanRegion(
                zoomPng,
                { x: 312, y: 96, w: 450, h: 560 },
                (r, g, b) => b > 180 && r < 140 && g < 180
            );
            const stackHeightPx = blueStack.bbox?.h ?? 0;
            const allows001Zoom = stackHeightPx <= 6;
            zoomResult = {
                blueStackBbox: blueStack.bbox,
                blueMatches: blueStack.matches,
                stackHeightPx,
                allows001Zoom,
            };
        } finally {
            await ctxZoom.close();
        }

        // Part D: hide-stage does not leak hidden state across dynamic disable -> re-enable!
        const ctxHide = await createConfiguredContext(browser, {
            localStorageInit: {
                'tw:addons': {
                    'hide-stage': { enabled: true },
                },
            },
        });
        let hideStageResult = {};
        try {
            const page = await ctxHide.newPage();
            await page.goto(editorUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
            await waitForEditorReady(page);
            const stageInitial = await page.locator('#stage').boundingBox();
            // Hide-stage button sits immediately to the left of Small Stage (1180, 70) -> at x=1142, y=70!
            await page.mouse.click(1142, 70);
            await waitForFrames(page, 10);
            await page.waitForTimeout(250);
            const stageAfterHide = await page.evaluate(() => {
                const el = document.getElementById('stage');
                const r = el?.getBoundingClientRect();
                return { hidden: el?.hidden ?? null, w: r?.width ?? 0, h: r?.height ?? 0 };
            });
            const stageWasHidden = stageAfterHide.hidden === true || stageAfterHide.w < 10;

            // Dynamically disable & re-enable hide-stage via a real addons.html#hide-stage tab (BroadcastChannel 'addons-change')!
            const addonsPage = await ctxHide.newPage();
            await addonsPage.goto(`${baseUrl}addons.html#hide-stage`, { waitUntil: 'domcontentloaded', timeout: 15000 });
            await waitForAddonsCanvasReady(addonsPage);
            await waitForFrames(addonsPage, 6);
            const addonsPng = await capturePng(addonsPage, shot('b11_hide_stage_addons_tab'));
            // Find the red ON toggle switch on the filtered "Hide stage and sprite pane" card (at x=32..68, y=80..98 in b11_hide_stage_addons_tab.png)
            const redSwitch = scanRegion(
                addonsPng,
                { x: 16, y: 68, w: 80, h: 48 },
                (r, g, b) => r > 210 && g < 100 && b < 100
            );
            const switchPos = redSwitch.bbox
                ? {
                      x: Math.round(redSwitch.bbox.x + redSwitch.bbox.w / 2),
                      y: Math.round(redSwitch.bbox.y + redSwitch.bbox.h / 2),
                  }
                : { x: 50, y: 89 };

            // Click switch ONCE to disable hide-stage dynamically!
            await addonsPage.mouse.click(switchPos.x, switchPos.y);
            await waitForFrames(addonsPage, 6);
            await page.bringToFront();
            await waitForFrames(page, 10);
            await page.waitForTimeout(250);
            const stageAfterDisable = await page.evaluate(() => {
                const el = document.getElementById('stage');
                const r = el?.getBoundingClientRect();
                return { hidden: el?.hidden ?? null, w: r?.width ?? 0, h: r?.height ?? 0 };
            });

            // Click switch ONCE MORE to re-enable hide-stage dynamically!
            await addonsPage.bringToFront();
            await addonsPage.mouse.click(switchPos.x, switchPos.y);
            await waitForFrames(addonsPage, 6);
            await addonsPage.close();
            await page.bringToFront();
            await waitForFrames(page, 10);
            await page.waitForTimeout(250);
            const stageAfterReenable = await page.evaluate(() => {
                const el = document.getElementById('stage');
                const r = el?.getBoundingClientRect();
                return { hidden: el?.hidden ?? null, w: r?.width ?? 0, h: r?.height ?? 0 };
            });
            await capturePng(page, shot('b11_hide_stage_reenable'));

            const noHideStageLeak =
                stageWasHidden &&
                stageAfterDisable.hidden === false &&
                stageAfterDisable.w > 200 &&
                stageAfterReenable.hidden === false &&
                stageAfterReenable.w > 200;

            hideStageResult = {
                stageInitial,
                stageAfterHide,
                stageWasHidden,
                stageAfterDisable,
                stageAfterReenable,
                noHideStageLeak,
            };
        } finally {
            await ctxHide.close();
        }

        const pass =
            Boolean(menuResult.coloredMenuReadable) &&
            Boolean(arrowKeyResult.ok) &&
            Boolean(zoomResult.allows001Zoom) &&
            Boolean(hideStageResult.noHideStageLeak);

        const reasons = [];
        if (!menuResult.coloredMenuReadable) {
            reasons.push(`colored context menu + colorOnWhite unreadable (contrastingTextPx=${menuResult.contrastingTextPx}, bg=${JSON.stringify(menuResult.menuBgRgb)})`);
        }
        if (!arrowKeyResult.ok) {
            reasons.push(`editor-number-arrow-keys fast Shift+ArrowUp expected "20", got ${JSON.stringify(arrowKeyResult.numAfter)}`);
        }
        if (!zoomResult.allows001Zoom) {
            reasons.push(`custom-zoom did not reach 0.01 (6-block stack height=${zoomResult.stackHeightPx}px > 6px, clamped at 0.05)`);
        }
        if (!hideStageResult.noHideStageLeak) {
            reasons.push(`hide-stage leaked hidden state across disable/re-enable (afterHide=${JSON.stringify(hideStageResult.stageAfterHide)}, afterDisable=${JSON.stringify(hideStageResult.stageAfterDisable)}, afterReenable=${JSON.stringify(hideStageResult.stageAfterReenable)})`);
        }

        checks.push(
            checkResult(
                'b11_addons_dark_and_menu_fixes',
                'colored-context-menus + colorOnWhite, number-arrow-keys Shift+Up, custom-zoom 0.01, hide-stage no-leak',
                pass,
                {
                    menu: menuResult,
                    arrowKeys: arrowKeyResult,
                    customZoom: zoomResult,
                    hideStage: hideStageResult,
                },
                reasons.join('; ') || null
            )
        );
    } catch (err) {
        checks.push(checkResult('b11_addons_dark_and_menu_fixes', 'Addons dark/menu/zoom/hide-stage fixes', false, {}, err.message));
    }

    return checks;
}

// ============================================================================
// BATCH 12
// ============================================================================

async function runBatch12({ baseUrl, editorUrl }, browser) {
    const checks = [];

    // ------------------------------------------------------------------------
    // 1. light-blue menu bar exact RGB (76,151,255), Dark mode selected Sprite1 white text,
    //    Dark mode .monitor-menu dark background, Tabs & Toolbox pointer cursor, Flyout grab cursor
    // ------------------------------------------------------------------------
    try {
        // Part A: light-blue exact pixel (76, 151, 255)
        const ctxBlue = await createConfiguredContext(browser, {
            localStorageInit: {
                'tw:theme': JSON.stringify({ gui: 'light', accent: 'blue' }),
            },
        });
        let blueResult = {};
        try {
            const page = await ctxBlue.newPage();
            await page.goto(editorUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
            await waitForEditorReady(page);
            const bluePng = await capturePng(page, shot('b12_light_blue_menu_bar'));
            const [r, g, b] = getPixel(bluePng, 1250, 24);
            const exactBlue = r === 76 && g === 151 && b === 255;
            blueResult = { pixelAt1250x24: { r, g, b }, exactBlue };
        } finally {
            await ctxBlue.close();
        }

        // Part B & C: Dark mode selected Sprite1 text, Dark mode .monitor-menu background, and cursors!
        const ctxDark = await createConfiguredContext(browser, {
            localStorageInit: {
                'tw:theme': JSON.stringify({ gui: 'dark' }),
            },
        });
        let darkSpriteTextResult = {};
        let darkMonitorMenuResult = {};
        let cursorResult = {};
        try {
            const page = await ctxDark.newPage();
            await page.goto(editorUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
            await waitForEditorReady(page);

            // (B1) Selected Sprite1 tile text in Dark mode:
            // The selected tile draws `.sprite-info` as an accent (`$looks-secondary`) footer and
            // `.is-selected .sprite-info { color: #ffffff }` makes the `Sprite1` label white
            // (reference/scratch-gui/src/components/sprite-selector-item/sprite-selector-item.css:90-93).
            // Measure the footer band itself (21 rows = 19px `$sprite-info` + the 2px bottom border,
            // css:14-16,64-72) instead of a hard-coded offset, so the probe cannot drift into the
            // `#111111` card fill above it when the footer height changes.
            const darkPng = await capturePng(page, shot('b12_dark_mode'));
            const selectedRedBar = scanRegion(
                darkPng,
                { x: 792, y: 606, w: 92, h: 38 },
                (r, g, b) => r > 190 && g < 110 && b < 110
            );
            const label = measureSelectedTileLabel(
                darkPng,
                selectedRedBar.bbox,
                (r, g, b) => r > 190 && g < 110 && b < 110
            );
            // White text over the accent fill: >= 40 near-white pixels (reference TurboWarp measures
            // 90) and no near-black glyph pixels (reference measures 0).
            const darkSelectedSpriteTextIsWhite = label.lightPx >= 40 && label.darkPx < 15;
            darkSpriteTextResult = {
                selectedRedBarBbox: selectedRedBar.bbox,
                footerRect: label.footer,
                labelRect: label.labelRect,
                whiteLabelPx: label.lightPx,
                darkLabelPx: label.darkPx,
                darkSelectedSpriteTextIsWhite,
            };

            // (B2) Dark mode .monitor-menu background is dark (NOT rgb(255, 255, 255))!
            await page.evaluate(() => {
                const vm = window.vm;
                const stage = vm.runtime.getTargetForStage();
                const firstVarId = Object.keys(stage.variables)[0];
                vm.runtime.requestAddMonitor({
                    id: firstVarId,
                    opcode: 'data_variable',
                    params: { VARIABLE: stage.variables[firstVarId].name },
                    mode: 'default',
                    visible: true,
                    x: 20,
                    y: 20,
                    value: 123,
                });
            });
            await waitForFrames(page, 8);
            const monLoc = page.locator('.monitor').first();
            await monLoc.waitFor({ timeout: 5000 });
            const monBox = await monLoc.boundingBox();
            await page.mouse.click(monBox.x + monBox.width / 2, monBox.y + monBox.height / 2, { button: 'right' });
            await waitForFrames(page, 6);
            await page.waitForTimeout(150);
            await capturePng(page, shot('b12_dark_monitor_menu'));
            const monMenuBg = await page.evaluate(() => {
                const menu = document.querySelector('.monitor-menu');
                if (!menu) return null;
                return getComputedStyle(menu).backgroundColor;
            });
            let monitorMenuIsDark = false;
            if (typeof monMenuBg === 'string') {
                const m = /rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/.exec(monMenuBg);
                if (m) {
                    const [r, g, b] = [Number(m[1]), Number(m[2]), Number(m[3])];
                    monitorMenuIsDark = r < 90 && g < 90 && b < 90;
                }
            }
            darkMonitorMenuResult = { monMenuBg, monitorMenuIsDark };
            // Dismiss monitor menu by clicking workspace
            await page.mouse.click(500, 300);
            await waitForFrames(page, 4);

            // (C) Cursors: Tabs -> pointer, Toolbox categories -> pointer, Flyout blocks -> grab!
            const readCursor = async (x, y) => {
                await page.mouse.move(x, y);
                await waitForFrames(page, 5);
                return page.evaluate(() => {
                    const canvas = document.getElementById('rustwarp-canvas');
                    return canvas ? getComputedStyle(canvas).cursor : null;
                });
            };
            const tabCursor = await readCursor(125, 72); // Costumes tab
            const categoryCursor = await readCursor(30, 160); // Looks category
            const flyoutBlockCursor = await readCursor(145, 145); // "move 10 steps" flyout block
            const cursorsOk =
                tabCursor === 'pointer' &&
                categoryCursor === 'pointer' &&
                flyoutBlockCursor === 'grab';
            cursorResult = {
                tabCursor,
                categoryCursor,
                flyoutBlockCursor,
                cursorsOk,
            };
        } finally {
            await ctxDark.close();
        }

        const pass =
            Boolean(blueResult.exactBlue) &&
            Boolean(darkSpriteTextResult.darkSelectedSpriteTextIsWhite) &&
            Boolean(darkMonitorMenuResult.monitorMenuIsDark) &&
            Boolean(cursorResult.cursorsOk);

        const reasons = [];
        if (!blueResult.exactBlue) {
            reasons.push(`light-blue menu bar pixel was rgb(${blueResult.pixelAt1250x24?.r},${blueResult.pixelAt1250x24?.g},${blueResult.pixelAt1250x24?.b}), expected (76,151,255)`);
        }
        if (!darkSpriteTextResult.darkSelectedSpriteTextIsWhite) {
            reasons.push(`Dark mode selected Sprite1 text not white (whitePx=${darkSpriteTextResult.whiteLabelPx}, darkPx=${darkSpriteTextResult.darkLabelPx})`);
        }
        if (!darkMonitorMenuResult.monitorMenuIsDark) {
            reasons.push(`Dark mode .monitor-menu background not dark (got ${JSON.stringify(darkMonitorMenuResult.monMenuBg)})`);
        }
        if (!cursorResult.cursorsOk) {
            reasons.push(`cursors wrong (tab=${cursorResult.tabCursor}, category=${cursorResult.categoryCursor}, flyoutBlock=${cursorResult.flyoutBlockCursor})`);
        }

        checks.push(
            checkResult(
                'b12_theme_blue_dark_tooltips_and_cursors',
                'light-blue (76,151,255), Dark selected Sprite1 white text, Dark .monitor-menu, tab/category pointer & flyout grab cursors',
                pass,
                {
                    blue: blueResult,
                    darkSpriteText: darkSpriteTextResult,
                    darkMonitorMenu: darkMonitorMenuResult,
                    cursors: cursorResult,
                },
                reasons.join('; ') || null
            )
        );
    } catch (err) {
        checks.push(checkResult('b12_theme_blue_dark_tooltips_and_cursors', 'Theme blue, dark mode & cursors', false, {}, err.message));
    }

    return checks;
}

// ============================================================================
// RUNNER
// ============================================================================

async function main() {
    const startTime = Date.now();
    const batchesToRun =
        cli.suite === 'all'
            ? [
                  'batch1',
                  'batch2',
                  'batch3',
                  'batch4',
                  'batch5',
                  'batch6',
                  'batch7',
                  'batch8',
                  'batch9',
                  'batch10',
                  'batch11',
                  'batch12',
              ]
            : [cli.suite];
    const report = {
        suite: cli.suite,
        buildDir: cli.build,
        timestamp: new Date().toISOString(),
        durationMs: 0,
        summary: { total: 0, passed: 0, failed: 0, skipped: 0 },
        batches: {},
    };

    if (SAVE_SCREENSHOTS) {
        await mkdir(ARTIFACTS_DIR, { recursive: true });
    }

    await withStaticSite(cli.build, async baseUrl => {
        // `web/index.html` (`/`) is the player-only homepage since PR #102
        // (`web/routing.js`: `/` homepage, `/editor` editor; `web/webpack.config.cjs`
        // emits `index.html` and `editor.html` from the same shell). Cloudflare Pages
        // serves the editor at `/editor`, but the static server here only answers the
        // real file, so editor checks load `editor.html`. `?player=1`, `?embed`,
        // `?fullscreen` and `addons.html` intentionally stay on their own documents.
        const site = { baseUrl, editorUrl: new URL('editor.html', baseUrl).href };
        const browser = await launchChromium({ webgl2Only: false });
        try {
            for (const batchName of batchesToRun) {
                let checks = [];
                if (batchName === 'batch1') checks = await runBatch1(site, browser);
                else if (batchName === 'batch2') checks = await runBatch2(site, browser);
                else if (batchName === 'batch3') checks = await runBatch3(site, browser);
                else if (batchName === 'batch4') checks = await runBatch4(site, browser);
                else if (batchName === 'batch5') checks = await runBatch5(site, browser);
                else if (batchName === 'batch6') checks = await runBatch6(site, browser);
                else if (batchName === 'batch7') checks = await runBatch7(site, browser);
                else if (batchName === 'batch8') checks = await runBatch8(site, browser);
                else if (batchName === 'batch9') checks = await runBatch9(site, browser);
                else if (batchName === 'batch10') checks = await runBatch10(site, browser);
                else if (batchName === 'batch11') checks = await runBatch11(site, browser);
                else if (batchName === 'batch12') checks = await runBatch12(site, browser);

                const skipped = checks.filter(c => c.skipped).length;
                const passed = checks.filter(c => c.pass && !c.skipped).length;
                const failed = checks.filter(c => !c.pass).length;
                report.batches[batchName] = { passed, failed, skipped, checks };
                report.summary.total += checks.length;
                report.summary.passed += passed;
                report.summary.failed += failed;
                report.summary.skipped += skipped;
            }
        } finally {
            await browser.close();
        }
    });

    report.durationMs = Date.now() - startTime;
    await mkdir(dirname(OUT_PATH), { recursive: true });
    await writeFile(OUT_PATH, JSON.stringify(report, null, 2) + '\n');
    console.log(JSON.stringify(report, null, 2));
    if (report.summary.failed > 0) {
        process.exitCode = 1;
    }
}

main().catch(err => {
    console.error(JSON.stringify({ fatalError: String(err?.stack || err?.message || err) }));
    process.exit(2);
});
