import {mkdir, readFile, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';
import {chromium} from 'playwright';

export const root = fileURLToPath(new URL('.', import.meta.url));
export const out = join(root, 'out');
export const viewport = {width: 1280, height: 720};
export const profiles = {
    canonical: {locale: 'en', deviceScaleFactor: 1},
    dpr2: {locale: 'en', deviceScaleFactor: 2},
    ja: {locale: 'ja', deviceScaleFactor: 1},
    ar: {locale: 'ar', deviceScaleFactor: 1}
};
export const scenarios = JSON.parse(await readFile(join(root, 'scenarios.json'), 'utf8'));

export function selection(defaultProfile) {
    const {values} = parseArgs({options: {
        profile: {type: 'string', default: defaultProfile},
        state: {type: 'string', multiple: true}
    }});
    const names = values.profile === 'all' ? Object.keys(profiles) : [values.profile];
    for (const name of names) {
        if (!Object.hasOwn(profiles, name)) throw new Error(`Unknown profile: ${name}`);
    }
    const states = values.state ? scenarios.filter(s => values.state.includes(s.name)) : scenarios;
    for (const name of values.state ?? []) {
        if (!states.some(state => state.name === name)) throw new Error(`Unknown state: ${name}`);
    }
    return {names, states};
}

export function referenceDir(profile, source = 'local') {
    if (source === 'hosted') return join(out, 'hosted-reference', profile);
    return profile === 'canonical' ? join(root, 'reference') : join(out, 'reference', profile);
}

export async function writeJson(path, data) {
    await writeFile(path, JSON.stringify(data, null, 2) + '\n');
}

export function launchBrowser(extraArgs = []) {
    return chromium.launch({
        channel: 'chromium',
        args: ['--enable-unsafe-swiftshader', '--enable-unsafe-webgpu', ...extraArgs]
    });
}

export async function withBrowser(callback) {
    const browser = await launchBrowser();
    try {
        await callback(browser);
    } finally {
        await browser.close();
    }
}

const freezeStyle = `
    *, *::before, *::after {
        animation-play-state: paused !important;
        transition: none !important;
        caret-color: transparent !important;
        cursor: none !important;
        scroll-behavior: auto !important;
    }
`;

export async function withPage(browser, profile, callback) {
    const context = await browser.newContext({
        deviceScaleFactor: profiles[profile].deviceScaleFactor,
        viewport,
        locale: profiles[profile].locale,
        timezoneId: 'UTC',
        colorScheme: 'light',
        reducedMotion: 'reduce',
        serviceWorkers: 'block'
    });
    context.setDefaultTimeout(7000);
    try {
        await context.addInitScript(css => {
            const install = () => {
                const style = document.createElement('style');
                style.textContent = css;
                document.documentElement.append(style);
            };
            if (document.documentElement) {
                install();
            } else {
                const observer = new MutationObserver(() => {
                    if (document.documentElement) {
                        observer.disconnect();
                        install();
                    }
                });
                observer.observe(document, {childList: true});
            }
        }, freezeStyle);
        await callback(await context.newPage());
    } finally {
        await context.close();
    }
}

export async function settle(page) {
    await page.evaluate(async () => {
        await document.fonts.ready;
        // The wasm thumbnail loader is frame-budgeted (`crates/rw-gui/src/target_pane/thumbnails.rs`
        // `LOAD_BUDGET_MS`), so a library grid renders `TexturePoll::Pending` for a while and its
        // tiles are neither `document.images` nor `Context::has_pending_images()`. Poll the loader's
        // own queue so the shot is not a grid of empty cards (`library-backdrop` measured 18-21 %
        // >16 against its 6.43 % ceiling). Pages without the hook (every scenario except the
        // RustWarp pixeltest driver) behave exactly as before.
        const thumbnailsSettled = async deadline => {
            if (typeof window.rustwarpTest?.thumbnailsPending !== 'function') return;
            while (Date.now() < deadline) {
                let pending;
                try {
                    pending = window.rustwarpTest.thumbnailsPending();
                } catch {
                    return;
                }
                if (!(pending > 0)) return;
                await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
            }
        };
        const thumbnailDeadline = Date.now() + 15000;
        const images = [...document.images].filter(image => {
            const rect = image.getBoundingClientRect();
            return rect.width && rect.height && rect.bottom > 0 && rect.right > 0 &&
                rect.top < innerHeight && rect.left < innerWidth;
        });
        await Promise.race([
            Promise.allSettled(images.map(image => image.decode())),
            new Promise(resolve => setTimeout(resolve, 6000))
        ]);
        await thumbnailsSettled(thumbnailDeadline);
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });
}

export async function screenshot(page, dir, name) {
    await mkdir(dir, {recursive: true});
    await page.screenshot({path: join(dir, name), caret: 'hide', scale: 'device'});
}
