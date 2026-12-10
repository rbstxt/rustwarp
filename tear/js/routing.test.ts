// SPDX-License-Identifier: GPL-3.0-only
//
// Property tests for `web/routing.js`: the TurboWarp URL <-> route model.
//
// Sources:
//   reference/scratch-gui/src/lib/tw-state-manager-hoc.jsx:148-232  WildcardRouter.parseURL / generateURL
//   reference/scratch-gui/src/lib/tw-state-manager-hoc.jsx:160-172  onhashchange (replaceState)
//   reference/scratch-gui/src/lib/tw-state-manager-hoc.jsx:384-399  generateURL + pushState
//   reference/scratch-gui/src/lib/hash-parser-hoc.jsx:56            `location.hash.match(/#(\d+)/)`
//   reference/scratch-gui/src/lib/tw-navigation-utils.js:14-28      searchParamsToString
//   reference/scratch-gui/src/reducers/custom-stage-size.js:8-31    `?size`
//
// Every function under test is pure, so these run without a browser. `web/tests/routing.mjs`
// pins individual routes; the properties here pin the round trips the router promises for
// *every* id, mode, hash and query.
import { expect, test } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";

import {
    DEFAULT_PROJECT_ID,
    MODE,
    canonicalProjectUrl,
    generateRoutePath,
    hashRouteHistory,
    modeForSegment,
    resolveRoute,
    runtimeSearchParams,
    searchParamsToString,
    splitWildcardPath,
} from "../../web/routing.js";

/** A document origin for `new URL(relative, base)`, never fetched. */
const BASE = "https://rustwarp.invalid";

/** `generateRoutePath` takes the three flags `resolveRoute` returns. */
const FLAGS = {
    editor: {playerOnly: false, fullscreen: false, embedded: false},
    player: {playerOnly: true, fullscreen: false, embedded: false},
    fullscreen: {playerOnly: true, fullscreen: true, embedded: false},
    embed: {playerOnly: true, fullscreen: false, embedded: true},
};

/** The route fields two resolutions of the same URL must agree on. */
const routeShape = route => ({
    mode: route.mode,
    projectId: route.projectId,
    playerOnly: route.playerOnly,
    fullscreen: route.fullscreen,
    embedded: route.embedded,
    addons: route.addons,
});

const formatRoute = route => generateRoutePath({
    projectId: route.projectId ?? DEFAULT_PROJECT_ID,
    playerOnly: route.playerOnly,
    fullscreen: route.fullscreen,
    embedded: route.embedded,
});

// `WildcardRouter.generateURL` (`tw-state-manager-hoc.jsx:213-231`) writes `<root><id?>/<mode?>`
// and `parseURL` (`:186-211`) reads it back; a path the router itself produced must therefore
// name the same project and mode after a reload.
propTest(
    "routing: a generated route path resolves back to the same id and mode",
    property(
        gen.constantFrom("0", "1", "104", "007", "99999999"),
        gen.constantFrom("editor", "player", "fullscreen", "embed"),
        (projectId, mode) => {
            const path = generateRoutePath({projectId, ...FLAGS[mode]});
            const route = resolveRoute({pathname: path});
            const expectedId = projectId === DEFAULT_PROJECT_ID ? null : projectId;

            expect(route.mode).toBe(mode);
            expect(route.projectId).toBe(expectedId);
            expect(route.embedded).toBe(mode === "embed");
            expect(route.fullscreen).toBe(mode === "fullscreen");
            expect(route.playerOnly).toBe(mode !== "editor");

            // `link[rel=canonical]` (`:227-228`) names the same project as the route.
            const canonical = canonicalProjectUrl({projectId, origin: BASE});
            expect(splitWildcardPath(new URL(canonical).pathname).projectId).toBe(expectedId);
        },
    ),
);

// Canonicalising a route and resolving it again must be a fixpoint: otherwise a reload of the
// address bar would move the user to a different page type than the one they are looking at.
propTest(
    "routing: formatting a resolved route and resolving it again is stable",
    property(
        gen.array(
            gen.constantFrom(
                "", "104", "0", "007", "editor", "fullscreen", "embed", "player",
                "index.html", "editor.html", "fullscreen.html", "embed.html", "player.html",
                "foo", "104x", "104editor", "EDITOR", "Foo",
            ),
            {maxLength: 3},
        ).map(parts => `/${parts.join("/")}`),
        pathname => {
            const route = resolveRoute({pathname});
            // Addon Settings is a separate document (`playground/addon-settings.jsx`) with
            // `routingStyle="none"` and no `generateURL`; every other route is representable.
            if (route.addons) return;

            const path = formatRoute(route);
            const again = resolveRoute({pathname: path});
            expect(routeShape(again)).toEqual(routeShape(route));
            // ... and the canonical form is stable under a second pass.
            expect(formatRoute(again)).toBe(path);
        },
    ),
);

// `WildcardRouter.onhashchange` (`:160-172`) reads `#<digits>`, replaces the hash away and then
// pushes the wildcard URL the project-id change produces (`:384-399`). The pushed URL must name
// the hash id, keep the document's page type and carry the merged query through both steps.
propTest(
    "routing: a legacy hash route keeps its id and the document's page type",
    property(
        gen.constantFrom(
            "/", "/editor", "/fullscreen", "/embed",
            "/104", "/104/editor", "/104/fullscreen", "/104/embed", "/007",
        ),
        gen.constantFrom("0", "1", "104", "007", "999"),
        gen.constantFrom("", "?token=abc", "?fps=60&a=b"),
        gen.constantFrom("", "?fps=60", "?token=xyz"),
        (pathname, id, hashQuery, search) => {
            const hash = `#${id}${hashQuery}`;
            const history = hashRouteHistory({pathname, search, hash});
            expect(history === null).toBe(false);

            const replaced = new URL(history.replacedUrl, BASE);
            const pushed = new URL(history.pushedUrl, BASE);
            // Step 1 is `history.replaceState(null, null, pathname + search)`: no hash left.
            expect(history.replacedUrl.includes("#")).toBe(false);
            expect(replaced.pathname).toBe(pathname);
            // Step 2 keeps the same query; only the pathname changes.
            expect(pushed.search).toBe(replaced.search);

            const route = resolveRoute({pathname: pushed.pathname, search: pushed.search});
            expect(route.projectId).toBe(id === DEFAULT_PROJECT_ID ? null : id);
            const segment = splitWildcardPath(pathname).segment;
            expect(route.mode).toBe(modeForSegment(segment) ?? MODE.player);

            // `onSetProjectId` returns early when the id does not change, so nothing is pushed
            // and the hash-free pathname stays put (`/#0`, `/104#104`, `/104/editor#104`).
            const pathId = splitWildcardPath(pathname).projectId;
            const sameId = id === DEFAULT_PROJECT_ID
                ? pathId === null || pathId === DEFAULT_PROJECT_ID
                : pathId === id;
            if (sameId) expect(history.pushedUrl).toBe(history.replacedUrl);
        },
    ),
);

// `searchParamsToString` (`tw-navigation-utils.js:14-28`) only rewrites the encoding: empty
// values lose their `=`, and `/` / `:` stay readable. Re-parsing must give the same parameters.
propTest(
    "routing: searchParamsToString only changes the encoding",
    property(
        gen.array(
            gen.tuple(
                gen.constantFrom("a", "b", "fps", "project_url", "size", "x y", "0"),
                gen.constantFrom(
                    "", "1", "a/b", "a:b", "x=y", "a&b", "ünïcode", "100%", " ", "fps=60",
                    "https://projects.scratch.mit.edu/104",
                ),
            ),
            {maxLength: 4},
        ),
        pairs => {
            const params = new URLSearchParams(pairs);
            const search = searchParamsToString(params);
            if (params.toString() === "") {
                expect(search).toBe("");
                return;
            }
            expect(search.startsWith("?")).toBe(true);
            expect([...new URLSearchParams(search).entries()]).toEqual([...params.entries()]);
        },
    ),
);

const settingsGen = gen.record({
    params: gen.array(
        gen.tuple(
            gen.constantFrom(
                "fps", "60fps", "interpolate", "turbo", "hqpen", "clones", "offscreen",
                "limitless", "size", "stuck", "nocompile", "token",
            ),
            gen.constantFrom("", "60", "30", "abc"),
        ),
        {maxLength: 3},
    ).map(pairs => new URLSearchParams(pairs)),
    stage: gen.option(gen.record({
        width: gen.int({min: 0, max: 1024}),
        height: gen.int({min: 0, max: 1024}),
    })),
    framerate: gen.int({min: 0, max: 250}),
    interpolation: gen.boolean(),
    turbo: gen.boolean(),
    highQualityPen: gen.boolean(),
    enabled: gen.boolean(),
    warpTimer: gen.boolean(),
    maxClones: gen.oneOf(gen.int({min: 0, max: 400}), gen.constant(300)),
    fencing: gen.boolean(),
    miscLimits: gen.boolean(),
    isPlayerOnly: gen.boolean(),
});

const searchParamsArgs = settings => ({
    params: settings.params,
    customStageSize: settings.stage,
    framerate: settings.framerate,
    interpolation: settings.interpolation,
    turbo: settings.turbo,
    highQualityPen: settings.highQualityPen,
    compilerOptions: {enabled: settings.enabled, warpTimer: settings.warpTimer},
    runtimeOptions: {maxClones: settings.maxClones, fencing: settings.fencing, miscLimits: settings.miscLimits},
    isPlayerOnly: settings.isPlayerOnly,
});

// `tw-state-manager-hoc.jsx:410-481` mirrors the runtime settings into `location.search` on every
// change, so the produced search must be a fixpoint of that same call and must agree with the
// settings it was given.
propTest(
    "routing: runtimeSearchParams agrees with the runtime and is a fixpoint",
    property(settingsGen, settings => {
        const once = runtimeSearchParams(searchParamsArgs(settings));
        const twice = runtimeSearchParams({...searchParamsArgs(settings), params: once});
        expect([...twice.entries()]).toEqual([...once.entries()]);

        expect(once.has("60fps")).toBe(false);
        expect(once.has("fps")).toBe(settings.framerate !== 30);
        if (settings.framerate !== 30) expect(once.get("fps")).toBe(String(settings.framerate));
        expect(once.has("interpolate")).toBe(settings.interpolation);
        expect(once.has("turbo")).toBe(settings.turbo);
        expect(once.has("hqpen")).toBe(settings.highQualityPen);
        expect(once.has("clones")).toBe(settings.maxClones !== 300);
        if (settings.maxClones !== 300) expect(once.get("clones")).toBe(String(settings.maxClones));
        expect(once.has("offscreen")).toBe(!settings.fencing);
        expect(once.has("limitless")).toBe(!settings.miscLimits);

        if (settings.stage) {
            const isDefault = settings.stage.width === 480 && settings.stage.height === 360;
            expect(once.has("size")).toBe(!isDefault);
            if (!isDefault) expect(once.get("size")).toBe(`${settings.stage.width}x${settings.stage.height}`);
        } else {
            // `host.js` passes `null` for the default size and leaves an existing `?size` alone.
            expect(once.has("size")).toBe(settings.params.has("size"));
        }

        // `stuck` is only managed outside the editor.
        expect(once.has("stuck")).toBe(settings.isPlayerOnly
            ? settings.warpTimer
            : settings.params.has("stuck"));
        // `compilerOptions.enabled` deletes `nocompile`; a disabled compiler leaves it untouched.
        expect(once.has("nocompile")).toBe(!settings.enabled && settings.params.has("nocompile"));
    }),
);

// Fixed order: `tw-state-manager-hoc.jsx:415-481` sets the parameters in this sequence and
// `URLSearchParams` keeps insertion order, so the URL a fresh document grows must match byte for
// byte.
test("routing: runtimeSearchParams produces the upstream parameter order", () => {
    const params = runtimeSearchParams({
        params: new URLSearchParams(),
        customStageSize: {width: 640, height: 480},
        framerate: 45,
        interpolation: true,
        turbo: true,
        highQualityPen: true,
        compilerOptions: {enabled: true, warpTimer: true},
        runtimeOptions: {maxClones: 42, fencing: false, miscLimits: false},
        isPlayerOnly: true,
    });
    expect([...params.keys()]).toEqual([
        "size", "fps", "interpolate", "turbo", "hqpen", "stuck", "clones", "offscreen", "limitless",
    ]);
    expect(searchParamsToString(params)).toBe(
        "?size=640x480&fps=45&interpolate&turbo&hqpen&stuck&clones=42&offscreen&limitless",
    );
});
