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
// the same way library thumbnails already come from fixtures. The served page is empty:
// `rawProjects.length !== 40`, so `this.ended = true; this.onend()` runs and
// `cleanupPlaceholders()` (studioview.js:242-270, 194-199) drops nothing, because no
// project consumed a placeholder. All nine stay, `[loading]` is removed and no
// `.studioview-error` is appended -- the state the capture already matched at 6.838 %.

/** Studio rendered by `render-interface.jsx:295` (`<FeaturedProjects studio="27205657">`). */
const STUDIO_ID = '27205657';

// `StudioView.STUDIO_API` (studioview.js:301-302), including the `?offset=` query.
const STUDIO_API = new RegExp(
    `^https://trampoline\\.turbowarp\\.org/api/studios/${STUDIO_ID}/projects(\\?|$)`
);

const CORS = {
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET',
    'access-control-allow-headers': '*'
};

/**
 * Serve the featured studio feed offline and deterministically.
 *
 * Install before `page.goto`: `StudioViewComponent.componentDidMount` fires the XHR as
 * the player mounts (studioview.jsx:62-72), and `page.route` survives the navigation.
 */
export async function stubFeaturedStudio(page) {
    await page.route(STUDIO_API, route => route.fulfill({
        status: 200,
        headers: {...CORS, 'content-type': 'application/json'},
        body: '[]'
    }));
}

/**
 * Wait until `StudioView` has finished its first page.
 *
 * `studioview.js:237` sets `[loading]` on the root for the duration of the request and
 * `studioview.js:274` removes it in `xhr.onload`, so the attribute is the component's own
 * "still fetching" flag. It is absent on every page that renders no StudioView.
 */
export async function waitForFeaturedStudio(page) {
    await page.waitForFunction(() => {
        const root = document.querySelector('[class*="studioview-root_"]');
        return !root || !root.hasAttribute('loading');
    }, null, {timeout: 10000});
}
