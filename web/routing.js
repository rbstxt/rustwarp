// SPDX-License-Identifier: GPL-3.0-only
//
// TurboWarp-compatible URL routing.
//
// Source of truth:
// - `reference/scratch-gui/src/lib/tw-state-manager-hoc.jsx`
//   (`Router`, `HashRouter`, `FileHashRouter`, `WildcardRouter`, and the
//   `onhashchange`/`onpathchange`/`generateURL` contract)
// - `reference/scratch-gui/src/lib/hash-parser-hoc.jsx` (legacy `#<id>` URLs)
// - `reference/scratch-gui/src/lib/tw-navigation-utils.js`
//   (`searchParamsToString`, `setSearchParams`)
// - `reference/scratch-gui/src/playground/embed.jsx` (embed project id lookup)
//
// turbowarp.org runs the wildcard router with ROOT = '/':
//
//   /                       homepage (player-only interface)
//   /<id>                   project page (player-only)
//   /<id>/editor            editor
//   /<id>/fullscreen        fullscreen player
//   /<id>/embed             transparent embed player
//   /editor /fullscreen /embed /addons     default-project variants
//   /<unknown>              player page (`WildcardRouter.parseURL` falls through
//                           to `parsePageType('…')` -> player for every page type
//                           it does not know). turbowarp.org answers these with a
//                           real 404 page before the shell runs; RustWarp's Pages
//                           SPA fallback has no 404 document yet, so the client
//                           falls back to the player page instead of the editor.
//                           `index.html` is the upstream player document too
//                           (`https://turbowarp.org/index.html` is the player).
//
// Every function here is pure so `web/tests/routing.mjs` can assert the matrix
// without a browser.

/** Route root, identical to scratch-gui's `process.env.ROOT` with a trailing slash. */
export const ROUTE_ROOT = '/';

/** scratch-gui `reducers/project-state.js` `defaultProjectId`. */
export const DEFAULT_PROJECT_ID = '0';

/** Route modes, named after the URL segment that selects them. */
export const MODE = {
    home: 'home',
    player: 'player',
    editor: 'editor',
    fullscreen: 'fullscreen',
    embed: 'embed',
    addons: 'addons',
};

/**
 * File-style entry points that TurboWarp also ships (`editor.html`,
 * `fullscreen.html`, `embed.html`, `addons.html`). Cloudflare Pages redirects
 * `X.html` to `X`, but a local static server or a `file://` build still serves
 * the extensions, so both spellings must resolve to the same mode.
 */
const FILE_ROUTES = {
    // `https://turbowarp.org/index.html` is the player document (200, player bundle).
    'index.html': MODE.player,
    'player.html': MODE.player,
    'editor.html': MODE.editor,
    'fullscreen.html': MODE.fullscreen,
    'embed.html': MODE.embed,
    'addons.html': MODE.addons,
};

/**
 * Legacy hash ids (`hash-parser-hoc.jsx:56`: `location.hash.match(/#(\d+)/)`).
 * Also accepts the `#<mode>/<id>` and `#<id>/<mode>` spellings this project
 * has always accepted via `early-preload.js`, so old links keep working.
 */
export function readHashRoute(hash = '') {
    const raw = (hash || '').replace(/^#/, '');
    if (!raw) return null;
    const queryIndex = raw.indexOf('?');
    const path = (queryIndex >= 0 ? raw.slice(0, queryIndex) : raw)
        .replace(/^\/+|\/+$/g, '');
    const query = queryIndex >= 0 ? raw.slice(queryIndex + 1) : '';
    const modeFirst = /^(embed|player|editor|fullscreen|addons)\/(\d+)$/i.exec(path);
    const idFirst = /^(\d+)(?:\/(embed|player|editor|fullscreen|addons))?$/i.exec(path);
    // `hash-parser-hoc.jsx:56` / `tw-state-manager-hoc.jsx:44` use
    // `location.hash.match(/#(\d+)/)`, which only requires the digits directly
    // after `#`. So `#104abc` (or `#104/anything`) is project 104 with no page
    // type of its own; the trailing text is ignored.
    const looseId = /^\/?(\d+)/.exec(path);
    if (!modeFirst && !idFirst && !looseId) return null;
    return {
        projectId: modeFirst ? modeFirst[2] : (idFirst ? idFirst[1] : looseId[1]),
        mode: (modeFirst ? modeFirst[1] : (idFirst?.[2] || '')).toLowerCase(),
        query,
        raw,
    };
}

/** `WildcardRouter.parseURL`: split a pathname into project id + page type. */
export function splitWildcardPath(pathname = '/') {
    let path = pathname || ROUTE_ROOT;
    path = path.startsWith(ROUTE_ROOT) ? path.slice(ROUTE_ROOT.length) : path.replace(/^\/+/, '');
    path = path.replace(/\/+$/, '');
    const parts = path === '' ? [] : path.split('/');
    const first = parts[0] ?? '';
    const hasId = /^\d+$/.test(first);
    const segment = (hasId ? (parts[1] ?? '') : first).toLowerCase();
    return {
        projectId: hasId ? first : null,
        hasId,
        segment,
        remaining: hasId ? parts.slice(2) : parts.slice(1),
    };
}

/** Maps a path segment (`editor`, `editor.html`, …) to a route mode. */
export function modeForSegment(segment) {
    if (!segment) return null;
    const name = segment.toLowerCase();
    if (Object.hasOwn(FILE_ROUTES, name)) return FILE_ROUTES[name];
    if (name === 'editor') return MODE.editor;
    if (name === 'fullscreen') return MODE.fullscreen;
    if (name === 'embed') return MODE.embed;
    if (name === 'player') return MODE.player;
    if (name === 'addons') return MODE.addons;
    return null;
}

const truthyParam = (params, name) => params.has(name) &&
    !['0', 'false', 'no', 'off'].includes((params.get(name) || '').toLowerCase());

/**
 * Resolves the current location into a route.
 *
 * The pathname is authoritative whenever it names a page type, exactly like
 * `WildcardRouter.parseURL` (the URL, not a query parameter, decides the mode
 * on turbowarp.org). Query parameters only pick a mode for the bare `/`
 * entry point, which is how this project has always accepted the legacy
 * `?embed` / `?player` / `?fullscreen` forms.
 *
 * The bare `/` entry point is the homepage: `isPlayerOnly` with the default
 * project, `ProjectInput` / description / featured / footer, exactly like
 * turbowarp.org (`render-interface.jsx` `isHomepage = isPlayerOnly &&
 * !isFullScreen`). `/editor` is the default-project editor and `generateURL`
 * pushes `/` when the homepage is restored. Every other bare path (`/foo`,
 * `/104/foo`) resolves to the player page as well, which is what upstream's
 * `parsePageType` falls through to.
 */
export function resolveRoute({
    pathname = '/',
    search = '',
    hash = '',
    protocol = 'http:',
    homeMode = MODE.player,
} = {}) {
    const params = new URLSearchParams(search);
    const hashRoute = readHashRoute(hash);
    const {projectId, hasId, segment} = splitWildcardPath(pathname);

    // A HashRouter-style URL sets the project id; when `hashRoute` carries a mode
    // (`#embed/104`, `#104/editor`) that mode applies unless the pathname already
    // names one, so `#104` on `/editor` stays in the editor while `/#104` — the
    // upstream player document — becomes the project page.
    const pathMode = modeForSegment(segment);
    const hashMode = hashRoute?.mode ? modeForSegment(hashRoute.mode) : null;
    const pathId = hashRoute?.projectId ?? projectId;

    let mode = pathMode ?? hashMode;
    if (!mode) {
        if (truthyParam(params, 'fullscreen')) mode = MODE.fullscreen;
        else if (truthyParam(params, 'embed')) mode = MODE.embed;
        else if (truthyParam(params, 'player')) mode = MODE.player;
        else if (hasId) mode = MODE.player; // turbowarp.org/<id> is the project page
        // A legacy `#<id>` inherits the page type of the document it is on. Upstream
        // serves the player from `index.html`, so `/#104` is the project page.
        else if (hashRoute?.projectId) mode = MODE.player;
        // `WildcardRouter.parseURL` calls `parsePageType(parts[0])`, whose final
        // `else` is the player page: `/foo` and `/104/foo` are player pages
        // upstream (after the server answered 404, which RustWarp does not do yet).
        else if (segment) mode = MODE.player;
        else mode = homeMode;
    }

    const addons = mode === MODE.addons;
    const embedded = mode === MODE.embed;
    const fullscreen = mode === MODE.fullscreen;
    const playerOnly = !addons && (embedded || fullscreen || mode === MODE.player || mode === MODE.home && homeMode !== MODE.editor);

    return {
        mode,
        addons,
        embedded,
        fullscreen,
        playerOnly,
        // scratch-gui playground/addon-settings.jsx:17-31 renders settings without a project.
        projectId: !addons && pathId && pathId !== DEFAULT_PROJECT_ID ? pathId : null,
        // The file-style entry points below are addressed by pathname alone.
        hasPathId: hasId || Boolean(hashRoute),
        hashRoute,
    };
}

/**
 * `WildcardRouter.generateURL`: `<root><id?>/<mode?>`. The default project
 * omits the id, fullscreen wins over editor, and only editor needs a suffix
 * (the bare `/<id>` is already the player page).
 *
 * `embedded` is not part of upstream's `generateURL` (the embed document uses
 * `routingStyle="none"`), but `/embed` and `/<id>/embed` are real documents
 * here, so a legacy `#embed/<id>` keeps its mode instead of degrading to the
 * project page.
 */
export function generateRoutePath({projectId, playerOnly, fullscreen, embedded}) {
    const parts = [];
    const id = projectId == null ? '' : String(projectId);
    if (id && id !== DEFAULT_PROJECT_ID) parts.push(id);
    if (embedded) parts.push('embed');
    else if (fullscreen) parts.push('fullscreen');
    else if (!playerOnly) parts.push('editor');
    return `${ROUTE_ROOT}${parts.join('/')}`;
}

/**
 * Rewrites a legacy hash URL into its wildcard equivalent, mirroring
 * `WildcardRouter.onhashchange` (read `#<id>`, then `history.replaceState` to
 * drop the hash). Hash query parameters (`#104?token=…`) are moved into
 * `location.search`, because this project's token lookup reads both places and
 * upstream would otherwise silently drop them.
 */
export function canonicalizeHashRoute({pathname = '/', search = '', hash = '', protocol = 'http:'} = {}) {
    return hashRouteHistory({pathname, search, hash, protocol})?.pushedUrl ?? null;
}

/**
 * The **two** history steps a legacy hash URL takes upstream:
 *
 * 1. `WildcardRouter.onhashchange` (`tw-state-manager-hoc.jsx:160-172`) reads the
 *    id and calls `history.replaceState(null, null, pathname + search)`, which
 *    drops the hash from the current entry.
 * 2. The resulting project-id change runs `componentDidUpdate`'s
 *    `history.pushState(null, null, router.generateURL(...))`, which adds a new
 *    entry for `/<id>` (`/editor#104` → `/104/editor`).
 *
 * So `/#104` ends with `[/, /104]` and `back` returns to the hash-free `/`.
 * `pushedUrl` equals `replacedUrl` when the id did not change (e.g. `/#0` on
 * `/`), and upstream pushes nothing in that case.
 */
export function hashRouteHistory({pathname = '/', search = '', hash = '', protocol = 'http:'} = {}) {
    if (protocol !== 'http:' && protocol !== 'https:') return null;
    const hashRoute = readHashRoute(hash);
    if (!hashRoute) return null;
    const {projectId, segment} = splitWildcardPath(pathname);
    const pathMode = modeForSegment(segment);
    // The hash id is the project the document is switching to, exactly like
    // `WildcardRouter.onhashchange` (`onSetProjectId(readHashProjectId())`); the
    // pathname id is only kept when the hash carries none.
    const nextId = hashRoute.projectId ?? projectId;
    // The path's own mode wins; otherwise the hash mode (`#embed/104`) applies, and
    // a bare `#104` keeps the player document it came from.
    const mode = pathMode ?? modeForSegment(hashRoute.mode) ?? MODE.player;
    // Addon Settings is a separate document with `routingStyle="none"`; its hash
    // is an addon id to focus (`render-interface.jsx` `handleClickAddonSettings`
    // builds `addons#<id>`), not a project. Never rewrite `/addons#foo` to `/<id>`.
    if (mode === MODE.addons) return null;
    const params = new URLSearchParams(search);
    if (hashRoute.query) {
        for (const [key, value] of new URLSearchParams(hashRoute.query)) params.set(key, value);
    }
    const nextSearch = (() => {
        const text = params.toString();
        return text ? `?${text}` : '';
    })();
    const path = pathname || ROUTE_ROOT;
    const pushedPath = generateRoutePath({
        projectId: nextId,
        embedded: mode === MODE.embed,
        playerOnly: mode !== MODE.editor,
        fullscreen: mode === MODE.fullscreen,
    });
    return {
        projectId: nextId,
        mode,
        // Step 1: `history.replaceState` — same entry, hash gone.
        replacedUrl: `${path}${nextSearch}`,
        // Step 2: `history.pushState` — new entry for the wildcard path.
        pushedUrl: `${pushedPath}${nextSearch}`,
    };
}

/**
 * `searchParamsToString` from `tw-navigation-utils.js:14-28`: empty values lose
 * their `=`, and `/` / `:` stay readable (common inside `?project_url=`).
 */
export function searchParamsToString(params) {
    let search = params.toString();
    if (search.length > 0) {
        search = `?${search}`
            .replace(/=(?=$|&)/g, '')
            .replace(/%2F/g, '/')
            .replace(/%3A/g, ':');
    }
    return search;
}

/**
 * Runtime settings that TurboWarp mirrors into `location.search`
 * (`tw-state-manager-hoc.jsx:401-481`). `stuck` is only managed outside the
 * editor, where upstream leaves the parameter untouched.
 */
export function runtimeSearchParams({
    params = new URLSearchParams(),
    customStageSize = null,
    defaultStageSize = {width: 480, height: 360},
    framerate = 30,
    interpolation = false,
    turbo = false,
    highQualityPen = false,
    compilerOptions = {},
    runtimeOptions = {},
    isPlayerOnly = false,
} = {}) {
    const next = new URLSearchParams(params);
    // Always remove the legacy parameter (tw-state-manager-hoc.jsx:415).
    next.delete('60fps');

    if (customStageSize) {
        if (customStageSize.width === defaultStageSize.width &&
            customStageSize.height === defaultStageSize.height) {
            next.delete('size');
        } else {
            next.set('size', `${customStageSize.width}x${customStageSize.height}`);
        }
    }

    if (framerate === 30) next.delete('fps');
    else next.set('fps', String(framerate));

    if (interpolation) next.set('interpolate', '');
    else next.delete('interpolate');

    if (turbo) next.set('turbo', '');
    else next.delete('turbo');

    if (highQualityPen) next.set('hqpen', '');
    else next.delete('hqpen');

    if (compilerOptions.enabled) next.delete('nocompile');

    if (isPlayerOnly) {
        if (compilerOptions.warpTimer) next.set('stuck', '');
        else next.delete('stuck');
    }

    // `tw-state-manager-hoc.jsx:447-481` sets `clones` before `offscreen` /
    // `limitless`; `URLSearchParams` keeps insertion order, so the produced URL
    // must use the same order.
    if (runtimeOptions.maxClones === 300) next.delete('clones');
    else next.set('clones', String(runtimeOptions.maxClones));

    if (runtimeOptions.fencing) next.delete('offscreen');
    else next.set('offscreen', '');

    if (runtimeOptions.miscLimits) next.delete('limitless');
    else next.set('limitless', '');

    return next;
}

/** Same as `runtimeSearchParams`, but only with the values worth rewriting. */
export function urlSettingsFromRuntime(vm) {
    const runtime = vm?.runtime;
    if (!runtime) return {};
    return {
        framerate: runtime.frameLoop?.framerate ?? 30,
        interpolation: Boolean(runtime.interpolationEnabled),
        turbo: Boolean(runtime.turboMode),
        highQualityPen: Boolean(runtime.renderer?.useHighQualityRender),
        compilerOptions: runtime.compilerOptions ?? {},
        runtimeOptions: runtime.runtimeOptions ?? {},
        customStageSize: (runtime.stageWidth || 480) === 480 && (runtime.stageHeight || 360) === 360
            ? null
            : {width: runtime.stageWidth, height: runtime.stageHeight},
    };
}

/**
 * `<origin>/<id>` for `link[rel=canonical]`, exactly like
 * `WildcardRouter.generateURL` (tw-state-manager-hoc.jsx:227-228).
 */
export function canonicalProjectUrl({projectId, origin = ''} = {}) {
    const id = projectId == null ? '' : String(projectId);
    return `${origin}${ROUTE_ROOT}${id === DEFAULT_PROJECT_ID ? '' : id}`;
}
