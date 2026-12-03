// SPDX-License-Identifier: GPL-3.0-only
//
// Deterministic `FeaturedProjects` feed for the `stage-player` reference capture.
//
// Why this file exists
// --------------------
// `stage-player` measured 6.838 %, 6.979 %, 7.026 %, 7.057 %, 7.331 % and 7.425 % on
// `Pixeldiff Scenarios` runs of the same and neighbouring trees, while the RustWarp
// capture was byte-identical in those runs and the `stage` sub-region stayed at exactly
// 2,571 px >16. Neither the project frame nor scratch-render moved: the bytes that
// changed were the reference's home column below the stage.
//
// `components/tw-studioview/studioview.js` owns two network round trips that the capture
// never waited for:
//
//   `loadNextPage()` (studioview.js:223-294) XHRs
//   `https://trampoline.turbowarp.org/api/studios/27205657/projects?offset=0`
//   then, per project, an `<img>` from
//   `https://trampoline.turbowarp.org/thumbnails/$id?width=144&height=108`
//   (studioview.js:304-315).
//
// Whichever state that XHR was in when the screenshot fired moved ~8,000 px >16:
//
//   pending  -> nine grey `.studioview-placeholder` wells (6.838 %)
//   loaded   -> cards with title/author text and thumbnails   (7.331 %)
//   failed   -> one `.studioview-error` line                  (7.425 %)
//
// The same build also raced `ProjectInput`: `ReactTooltip` (project-input.jsx:88-92)
// only puts its bubble above the input on hover, so the 295x33 `$extensions-primary`
// tooltip was present in some captures and absent in others.
//
// Serving the feed from here makes the capture a pure function of the committed tree,
// the same way library thumbnails already come from fixtures. The routed request is held
// pending, which pins the component in the placeholder state below.

/** Studio rendered by `render-interface.jsx:295` (`<FeaturedProjects studio="27205657">`). */
const STUDIO_ID = '27205657';

// `StudioView.PLACEHOLDER_COUNT = 9` (studioview.js:316).
const PLACEHOLDER_COUNT = 9;

// `StudioView.STUDIO_API` (studioview.js:301-302), including the `?offset=` query.
const STUDIO_API = new RegExp(
    `^https://trampoline\\.turbowarp\\.org/api/studios/${STUDIO_ID}/projects(\\?|$)`
);

/**
 * Hold the featured studio feed pending so the component stays in its placeholder state.
 *
 * `FeaturedProjects` mounts with `placeholder={!this.state.opened}` — `opened` starts
 * `false` (featured-projects.jsx:19-24), so `componentDidMount` calls
 * `StudioView.addPlaceholders()` (studioview.jsx:62-72) and no request is made. The
 * `componentDidUpdate` branch that would open the grid needs `prevProjectId === null`
 * (featured-projects.jsx:28-36), which the homepage never sees because it already reports the
 * default project `'0'`, so the homepage stays collapsed until the opener is clicked
 * (`handleOpenProjects`, featured-projects.jsx:38-42).
 *
 * `loadNextPage()` reuses the nine existing wells (`if (this.unusedPlaceholders.length === 0)`,
 * studioview.js:231-233) and only removes them in `xhr.onload` / `xhr.onerror`
 * (studioview.js:261, 281). Leaving the request pending therefore keeps the component in
 * the exact state that a slow feed produces: nine `.studioview-placeholder` wells, no
 * `.studioview-error`, no titles. Any completed response clears the wells, and a
 * non-array response adds the error line, so "settled" is not the state this capture
 * wants.
 *
 * This is also the state `docs/pixel-parity.md` already documents ("The player capture
 * omits the live featured-project feed"). Before this stub the capture took whichever of
 * pending/loaded/failed the network happened to produce, which moved ~8,000 px >16
 * between runs.
 */
export async function stubFeaturedStudio(page) {
    await page.route(STUDIO_API, () => {});
}

/**
 * Wait until the nine placeholder wells are in the DOM.
 *
 * `StudioView.PLACEHOLDER_COUNT = 9` (studioview.js:316) and `addPlaceholders` runs
 * synchronously from `componentDidMount`, so this resolves on the first frame that has the
 * mounted component. `[loading]` is set by `loadNextPage` (studioview.js:237) and never
 * cleared here, so it cannot be used to detect readiness.
 */
export async function waitForFeaturedStudio(page) {
    await page.waitForFunction(expected => {
        const root = document.querySelector('[class*="studioview-root_"]');
        // No StudioView on this page (every scenario that is not the player).
        if (!root) return true;
        return root.querySelectorAll('[class*="studioview-placeholder_"]').length === expected;
    }, PLACEHOLDER_COUNT, {timeout: 10000});
}
