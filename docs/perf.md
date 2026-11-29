# RustWarp Live Production Verification & Load Performance

This document records reproducible **Pillar 2** live production verification and Cold/Warm load benchmarks against **`https://rustwarp.1zworks.com/`** compared to **`https://turbowarp.org/`**.

## Environment & Deployment Metadata

| Field | Value |
| --- | --- |
| Verification date (UTC) | `2026-11-28T09:19:27Z` |
| Live origin | `https://rustwarp.1zworks.com/` (Cloudflare Pages, NRT PoP) |
| Reference origin | `https://turbowarp.org/` |
| Deployed commit | `49724d6` (post-PR #34 `feat/web-external-assets-slim-wasm`) |
| Live `.wasm.gz` artifact | `https://rustwarp.1zworks.com/rw_app_bg.020670f63ef01d40c691.wasm.gz` |
| Browser & viewport | Playwright headless Chromium, `1280×720`, DPR `1`, `en-US`, sequential 1-page contexts |
| Benchmark methodology | 3 sequential iterations per scenario (fresh `BrowserContext` for Cold → 800 ms settle → Warm reload in same context); median reported |

---

## 1. Slim `.wasm` / `.wasm.gz` Size Breakdown (Post-PR #34)

PR #34 (`49724d6`) externalized non-English `rw-i18n` locale packs and the 7 built-in `rw-paint` costume `.ttf` fonts from the `wasm32` binary into parallel static assets (`static/i18n/<slug>.rwi18n` and `static/fonts/*.ttf`).

| Artifact / Component | Raw / Uncompressed | Compressed / Wire | Notes |
| --- | ---: | ---: | --- |
| Live `rw_app_bg.020670f63ef01d40c691.wasm` | **17,962,697 B** (17.13 MiB) | **6,860,112 B** (6.54 MiB) body / **6,862,023 B** wire | `DecompressionStream('gzip')` + `WebAssembly.instantiateStreaming` succeeded; `0` fallback fetches to `.wasm` |
| Cloudflare Pages static file ceiling | 26,214,400 B (25.00 MiB) | — | **7.87 MiB (31.5%) headroom** on uncompressed `.wasm` |
| Externalized: 79 non-English `rw-i18n` tables | **2,434,668 B** (2.32 MiB) | e.g. `ja.rwi18n`: 73,703 B body / 74,288 B wire (72.5 KiB) | Only `keys.bin` (52,841 B) + `en.bin` (42,969 B) stay embedded in `.wasm`; non-English locales load in 1 request |
| Externalized: 7 `rw-paint` costume `.ttf` fonts | **1,040,176 B** (0.99 MiB) | **516.4 KiB** wire (528,772 B Brotli across 7 files; 550,041 B gzip-9) | Preloaded in background after `start(...)` and cached in `rustwarp-external-assets-v1` |
| **Total externalized from `.wasm` (PR #34)** | **3,474,844 B (3.31 MiB)** | — | Estimated pre-PR #34 `.wasm` ~21.4 MiB → post-PR #34 **17.13 MiB** |

### Built-in Costume Font Breakdown (`crates/rw-paint/assets/fonts/`)

| Font file | Raw bytes | gzip-9 bytes | Live Brotli wire bytes |
| --- | ---: | ---: | ---: |
| `NotoSans-Medium.ttf` | 447,760 B | 239,168 B | 227,082 B |
| `SourceSerifPro-Regular.ttf` | 215,076 B | 122,164 B | 117,576 B |
| `Griffy-Regular.ttf` | 208,464 B | 97,334 B | 91,052 B |
| `ScratchSavers_b2.ttf` | 63,628 B | 38,012 B | 37,690 B |
| `Knewave.ttf` | 44,428 B | 24,781 B | 25,354 B |
| `handlee-regular.ttf` | 38,924 B | 22,744 B | 23,529 B |
| `Grand9K-Pixel.ttf` | 21,896 B | 5,838 B | 6,489 B |
| **Total (7 fonts)** | **1,040,176 B** | **550,041 B** | **528,772 B** |

---

## 2. Cold vs Warm Load Benchmark (`rustwarp.1zworks.com` vs `turbowarp.org`)

All measurements are **3-run medians** collected sequentially via CDP (`Network.loadingFinished` for true wire bytes, distinguishing network bytes from Service Worker Cache Storage hits).

| Scenario | Cache | DCL | First Paint | FCP | Editor / Player Ready | Project Loaded | Network Transfer | `.wasm.gz` Net | SW Cache Served | Warm Speedup | Errors |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **RustWarp `/editor`** | Cold | 462.4 ms | 460.4 ms | 1548.9 ms | 1585.0 ms | — | 7,918.1 KiB | 6,701.2 KiB | 0.0 KiB | — | 0 |
| **RustWarp `/editor`** | Warm | 413.1 ms | 407.5 ms | 1389.0 ms | 1482.3 ms | — | **0.5 KiB** | **0 B** | 6,699.3 KiB | **1.07×** | 0 |
| TurboWarp `/editor` | Cold | 692.7 ms | 271.4 ms | 686.0 ms | 980.3 ms | — | 2,097.3 KiB | — | 0.0 KiB | — | 0 |
| TurboWarp `/editor` | Warm | 673.5 ms | 246.0 ms | 593.4 ms | 845.0 ms | — | 2.2 KiB | — | 0.0 KiB | 1.16× | 0 |
| **RustWarp `#104` (editor)** | Cold | 538.3 ms | 536.0 ms | 1792.4 ms | 2462.9 ms | 3007.6 ms | 9,591.4 KiB | 6,701.1 KiB | 0.0 KiB | — | 0 |
| **RustWarp `#104` (editor)** | Warm | 530.3 ms | 524.2 ms | 1595.2 ms | 1945.9 ms | 2444.2 ms | **5.6 KiB** | **0 B** | 6,699.3 KiB | **1.27× / 1.23×** | 0 |
| TurboWarp `/editor#104` | Cold | 1221.3 ms | 334.1 ms | 1083.5 ms | 1964.9 ms | 1964.9 ms | 2,105.4 KiB | — | 0.0 KiB | — | 0 |
| TurboWarp `/editor#104` | Warm | 964.3 ms | 246.2 ms | 768.6 ms | 1607.0 ms | 1607.0 ms | 8.3 KiB | — | 0.0 KiB | 1.22× / 1.22× | 0 |
| **RustWarp `/?player=1#104`** | Cold | 572.4 ms | 572.9 ms | 1734.0 ms | 1910.7 ms | 2051.4 ms | 9,591.3 KiB | 6,701.1 KiB | 0.0 KiB | — | 0 |
| **RustWarp `/?player=1#104`** | Warm | 532.5 ms | 526.7 ms | 1495.0 ms | 1711.1 ms | 1906.3 ms | **5.9 KiB** | **0 B** | 6,699.3 KiB | **1.12× / 1.08×** | 0 |
| TurboWarp `/#104` (player) | Cold | 633.1 ms | 270.3 ms | 640.8 ms | 1420.2 ms | 1420.2 ms | 1,715.4 KiB | — | 0.0 KiB | — | 0 |
| TurboWarp `/#104` (player) | Warm | 495.3 ms | 243.0 ms | 506.5 ms | 1092.9 ms | 1092.9 ms | 8.3 KiB | — | 0.0 KiB | 1.30× / 1.30× | 0 |

### Key Performance Takeaways

- **DOMContentLoaded is consistently faster on RustWarp** across all three cold scenarios (`462 ms` vs `693 ms` on `/editor`; `538 ms` vs `1221 ms` on `#104` editor; `572 ms` vs `633 ms` on `#104` player) because the HTML shell and preloader scripts are tiny (`~1.9 KiB` HTML + `~2.7 KiB` `early-preload` + `~2.6 KiB` `external-assets`).
- **Warm reload eliminates >99.9% of network traffic**: Service Worker (`/sw.js`) serves the `6,699.3 KiB` `.wasm.gz` and content-hashed bundles from `rustwarp-static-v1` with **`0 B` `.wasm.gz` network transfer**, reducing total warm network transfer to **`0.5 KiB`** (`/editor`) and **`5.6–5.9 KiB`** (`#104`) — lower than TurboWarp's warm transfer (`2.2–8.3 KiB`).
- **Where the remaining ~1.48 s warm `editorReady` budget goes**: Because warm network transfer is already `<6 KiB`, warm startup is now CPU-bound by `DecompressionStream('gzip')` + WASM compilation/instantiation + initial WebGL/egui shader warmup rather than network latency.

---

## 3. Live Production Verification Matrix

### 3A. Entrypoint `<title>` & Security Headers Audit

All 5 HTML entrypoints returned HTTP `200`, initial `<title>RustWarp</title>`, `Document-Isolation-Policy: isolate-and-credentialless`, `X-Content-Type-Options: nosniff`, and `Referrer-Policy: strict-origin-when-cross-origin`.

| Route | Status | Initial `<title>` | `Cache-Control` | DIP | Result |
| --- | :---: | --- | --- | --- | :---: |
| `/` | `200` | `RustWarp` | `no-cache` | `isolate-and-credentialless` | **PASS** |
| `/addons` | `200` | `RustWarp` | `public, max-age=0, must-revalidate` | `isolate-and-credentialless` | **PASS** |
| `/embed` | `200` | `RustWarp` | `public, max-age=0, must-revalidate` | `isolate-and-credentialless` | **PASS** |
| `/editor` | `200` | `RustWarp` | `public, max-age=0, must-revalidate` | `isolate-and-credentialless` | **PASS** |
| `/fullscreen` | `200` | `RustWarp` | `public, max-age=0, must-revalidate` | `isolate-and-credentialless` | **PASS** |

### 3B. Slim WASM, Service Worker, i18n Zero-Flash & Branding Audit

| Check | Observed Result | Console / Page / Panic Errors | Result |
| --- | --- | :---: | :---: |
| Slim `.wasm.gz` streaming (`/`) | `200`, `application/octet-stream`, no `Content-Encoding`, `public, max-age=31536000, immutable`; `DecompressionStream` + `instantiateStreaming` succeeded, no `.wasm` fallback | `0 / 0 / 0` | **PASS** |
| Service Worker (`/sw.js`) & warm cache | Registered & activated (`scope: https://rustwarp.1zworks.com/`); warm reload controlled (`swControlled: true`, `wasmGzFromServiceWorker: true`, `wasmGzNetworkBytes: 0`); caches populated (`rustwarp-static-v1`: 6, `rustwarp-shell-v1`: 2, `rustwarp-external-assets-v1`: 7) | `0 / 0 / 0` | **PASS** |
| Japanese locale via `?lang=ja` | Single `200` fetch to `/static/i18n/ja.rwi18n` (74,288 B wire), `0` other locale fetches; first UI draw (`firstJaIndex: 0`) localized (`設定`, `ファイル`, `編集`, `アドオン`, `高度`, `コード`, `コスチューム`, `音`); **zero English flash** (`enLabelsBeforeJa: []`, `enLabelsAnywhere: []`) | `0 / 0 / 0` | **PASS** |
| Japanese locale via `localStorage['tw:language']='ja'` | Single `200` fetch to `/static/i18n/ja.rwi18n` (74,332 B wire), `0` other locale fetches; `firstJaIndex: 0`, **zero English flash** | `0 / 0 / 0` | **PASS** |
| About modal copy & branding | Live decompressed `.wasm` verified to contain `github.com/rbstxt/rustwarp`, English & Japanese independent non-affiliation disclaimers, GNU GPL v3.0 license notice, and no `"fork"` wording. Live editor menu bar renders `RustWarp GitHub`; live player footer renders `RustWarp is not affiliated with Scratch...`. *(Note: `ModalKind::About` is compiled into the live WASM but currently has no clickable menu-bar trigger on web; only native `RUSTWARP_MODAL=about` opens it directly.)* | `0 / 0 / 0` | **PASS** |

### 3C. URL Parameter Modes & Real `.sb3` Load / Execution Matrix

| Mode / Flow | Live URL / Input | Observed `document.title` | Key Observations | Net Reqs | Console / Page / Panic Errors | Result |
| --- | --- | --- | --- | ---: | :---: | :---: |
| `#104` | `https://rustwarp.1zworks.com/#104` | `Weekend - RustWarp` | Trampoline `200`, Scratch project JSON `200`, 7 targets hydrated, Green Flag ran, stage canvas non-blank | 31 | `0 / 0 / 0` | **PASS** |
| `?project_url=` | `https://rustwarp.1zworks.com/?project_url=https%3A%2F%2Fraw.githubusercontent.com%2FTurboWarp%2Fscratch-vm%2Fdevelop%2Ftest%2Ffixtures%2Fdefault.sb3` | `RustWarp - Run Scratch projects faster` | Real public `.sb3` fetched (`200`, 42,526 B), Stage + Sprite1 loaded, stage non-blank | 24 | `0 / 0 / 0` | **PASS** |
| `?token=` | `https://rustwarp.1zworks.com/?token=<token>#104` | `Weekend - RustWarp` | Token parsed & forwarded verbatim on `projects.scratch.mit.edu/104?token=...` (`200`), 7 targets loaded | 31 | `0 / 0 / 0` | **PASS** |
| `/embed#104` | `https://rustwarp.1zworks.com/embed#104` | `RustWarp` | Embed player stage visible (`891×668` CSS px), non-blank, 7 targets loaded | 31 | `0 / 0 / 0` | **PASS** |
| `/?player=1#104` | `https://rustwarp.1zworks.com/?player=1#104` | `Weekend - RustWarp` | Player UI (`See inside`), project metadata (`Weekend` / `andresmh` / `Notes and Credits`), footer disclaimer, and non-blank stage all rendered | 32 | `0 / 0 / 0` | **PASS** |
| Local `.sb3` upload + Green Flag | Synthesized valid `.sb3` (5,607 B: Stage + `Runner` sprite + 5 blocks + 22.05 kHz WAV sound) via `#project-file` | `live-verify-runner - RustWarp` | Loaded `Runner` (7 VM blocks incl. 2 shadows, 1 WAV sound); Green Flag moved `Runner.x: 0 → 42` and updated `score: 0 → 7`; stage non-blank | 27 | `0 / 0 / 0` | **PASS** |

---

## 4. Remaining Live HTTP Header & Packaging Optimization Opportunities

1. **`/sw.js` `Cache-Control`**: Currently served with `Cache-Control: max-age=14400` because Cloudflare Pages' default TTL overrides the un-prefixed `Cache-Control: no-cache` rule in `web/_headers`. Adding `! Cache-Control` before `Cache-Control: no-cache` (Wave A) will ensure instant Service Worker updates.
2. **`/external-assets.<hash>.js` `Cache-Control`**: Currently served with `public, max-age=14400, must-revalidate` because `web/_headers` only lists `/main.*.js` and `/early-preload.*.js` as `immutable`. Adding `/external-assets.*.js` with `public, max-age=31536000, immutable` enables full CDN/browser immutability.
3. **`/static/i18n/<slug>.rwi18n` compression & caching**: Currently served uncompressed (`Content-Encoding: null`, `72.5 KiB` wire vs `23.3 KiB` gzip-9 — ~68% potential wire savings) and with `Cache-Control: public, max-age=0, must-revalidate` (`cf-cache-status: DYNAMIC`). Pre-compressing (`.rwi18n.gz` via `DecompressionStream`) or serving with edge caching + compression would cut non-English cold loads by ~49 KiB.
4. **`/static/fonts/*.ttf` `Cache-Control`**: Already Brotli-compressed by Cloudflare (`516.4 KiB` wire across 7 fonts) and cached in `rustwarp-external-assets-v1`, but served with `public, max-age=14400, must-revalidate` on first fetch; longer TTL or content-hashed filenames would improve CDN cache hit ratios.
5. **About modal web UI trigger**: `ModalKind::About` is compiled into the live WASM with the updated PR #34 disclaimer and links, but no web menu-bar button currently opens it (the right-hand menu button links directly to `https://github.com/rbstxt/rustwarp`).

---

## 5. How to Reproduce

Run the standalone sequential Playwright audit & benchmark script (also see `tools/perf/bench_load.mjs` for targeted local-build comparisons):

```sh
# Full live production verification + 3-run Cold/Warm benchmark vs turbowarp.org
node tools/perf/verify_live_prod.mjs

# Custom run count and JSON report export
node tools/perf/verify_live_prod.mjs --runs=3 --json=/tmp/live-prod-report.json

# Run Part 1 verification only (no benchmarks)
node tools/perf/verify_live_prod.mjs --skip-bench

# Run Part 2 benchmarks only
node tools/perf/verify_live_prod.mjs --skip-verify --runs=3
```

## 6. Web startup and the Wasm code cache

Use `/editor?perf=1` to log startup measures in the browser console. The
Editor Ready measure uses the same checks as the live audit. The UI and stage
canvases have dimensions, the stage is visible, and scratch-vm has at least one
target. The sample ends two animation frames after those checks pass.

The benchmark uses the CI **Web** job's `web-dist` artifact and a loopback
server with immutable hashed assets and the production isolation header. The
comparison uses Brotli quality 3, which produced 6,644,599 bytes for the raw Wasm.
It runs headless Playwright Chromium 159 at 1280×720 CSS pixels,
DPR 1 and `en-US`. Each of five pairs creates a fresh browser context, visits
`/editor`, settles for 800 ms after collecting the startup marks, then reloads
the same page. The script reports medians and individual samples. Lifecycle
and GPU timings can overlap. On loopback, WAN latency and Cloudflare's edge
compression time are absent.

```sh
gh run download <CI-run-id> -n web-dist -D /tmp/rustwarp-web-dist
node web/tests/startup-perf.mjs /tmp/rustwarp-web-dist
```

The production audit in §2 predates this change. The branch has no independent
Cloudflare preview deployment. The deploy workflow hardcodes `--branch=integration`,
including for manual dispatches. Rerun the live benchmark once the change
lands on `integration` with `node tools/perf/verify_live_prod.mjs
--skip-verify --runs=5`. The full audit in that script still expects the legacy
gzip asset.

### Editor Ready and startup phases

The comparison uses the [Web artifact from CI run 46141864184](https://github.com/rbstxt/rustwarp/actions/runs/46141864184)
at `4bb43ab`. The legacy and optimized modes use the same Wasm binary. The
optimized mode starts the raw Wasm fetch in the early script and passes the
original HTTP response to wasm-bindgen's `instantiateStreaming`. For the
default English editor, it starts loading the built-in project while Wasm and
egui initialize. The renderer support probe uses the stage canvas, which
lets scratch-render reuse its WebGL context. The localized and project-URL
paths keep their existing startup order.

| Editor Ready | Cold median | Warm median |
| --- | ---: | ---: |
| RustWarp legacy, loopback | 525.1 ms | 290.6 ms |
| RustWarp optimized, loopback | **450.3 ms** | **289.5 ms** |
| TurboWarp live, same benchmark session | 746.3 ms | 488.3 ms |
| TurboWarp live, historical §2 | 980.3 ms | 845.0 ms |

The optimized loopback run cut the cold median by 74.8 ms. Warm timings in
Playwright's off-the-record contexts were essentially unchanged. Both
optimized loopback medians were below the TurboWarp targets. Production
RustWarp timing still needs the post-merge live run.

| Phase | Legacy cold | Legacy warm | Optimized cold | Optimized warm |
| --- | ---: | ---: | ---: | ---: |
| Paint font preload, background | 279.6 ms | 113.1 ms | 204.3 ms | 89.8 ms |
| Wasm fetch, request start through body end | 88.0 ms | 67.1 ms | 185.0 ms | 124.0 ms |
| First egui frame, after `start()` returns | 225.8 ms | 60.5 ms | 172.9 ms | 58.7 ms |
| Wasm streaming compile and instantiate, from response headers | 73.0 ms | 70.1 ms | 100.1 ms | 87.7 ms |
| HTML to main bundle evaluated | 93.1 ms | 46.0 ms | 95.3 ms | 48.9 ms |
| Main bundle evaluation alone | 54.1 ms | 3.5 ms | 53.6 ms | 3.9 ms |
| Wasm `start()`, including wgpu setup | 41.1 ms | 14.1 ms | 26.3 ms | 15.0 ms |
| scratch-vm and host initialization | 33.1 ms | 13.5 ms | 20.2 ms | 11.3 ms |
| Default project load | 233.2 ms | 90.9 ms | 20.0 ms | 11.1 ms |
| wgpu adapter, device and surface creation | 23.9 ms | 3.0 ms | 10.5 ms | 3.0 ms |
| Locale installation, embedded English | <0.1 ms | <0.1 ms | <0.1 ms | <0.1 ms |

The phase medians overlap. In particular the early fetch starts during the
bundle load, and its streaming compile measure includes body delivery.
The first-frame measure ends at the animation frame following the first
egui render submission. The paint fonts load in the background. Remote
project and locale asset preloads have their own marks when requested.

With `?perf=1&split=1`, the browser compiles first and instantiates the
compiled module in a second call. In five diagnostic pairs per mode, the
legacy streaming compile took 61.1 ms cold and 70.3 ms warm. The direct raw
Wasm request from the main bundle took 86.7 ms cold and 82.8 ms warm to
compile, including streamed input. Instantiation and wasm-bindgen
initialization took 2.4 ms cold and 1.5 ms warm in both modes.

The transport and ordering trials used five pairs per mode on the same
artifact. The remapped HTTP gzip scenario served the existing precompressed
bytes as `application/wasm` with `Content-Encoding: gzip`. Identity used no
content encoding and transferred all 17.97 MB.

| Loopback trial | Cold median | Warm median |
| --- | ---: | ---: |
| Direct streaming from the main bundle, HTTP Brotli | 529.5 ms | 286.8 ms |
| Direct streaming with an early fetch and overlapping project load, HTTP Brotli | 523.8 ms | 340.0 ms |
| Early streaming compile, HTTP Brotli | 432.0 ms | 268.4 ms |
| Early streaming compile and overlapping project load, HTTP Brotli | 429.8 ms | 241.8 ms |
| Legacy JavaScript gzip and overlapping project load | 431.8 ms | 274.5 ms |
| Direct streaming, HTTP gzip | 444.1 ms | 318.1 ms |
| Direct streaming, identity | 484.8 ms | 255.3 ms |

Early compilation won this off-the-record trial. Its cold median rose to
585.9 ms in a separate run. In five further pairs using on-disk profiles
without tracing, direct streaming with the early fetch and project overlap
measured **772.8 ms cold / 311.0 ms warm**. Early compilation with the same
project overlap measured **855.3 ms / 321.4 ms**, and the legacy path
measured **854.7 ms / 301.6 ms**. The default uses direct streaming for its
lower cold median in the on-disk comparison and confirmed V8 cache reuse.

After the startup overlap changes, the first egui frame is the largest
remaining cold stage after Wasm is ready. The Wasm fetch and compile are the
largest earlier spans and overlap the bundle and VM work. Scheduling changes
reduced time spent waiting for the default project and left renderer setup,
first-frame rendering and Wasm payload size as the next places to measure.

### HTTP transfer and browser caching

The raw Wasm in the CI artifact was 17,972,152 bytes, leaving 8,242,248 bytes
below the 25 MiB Cloudflare Pages limit. Requests to the raw Wasm file already
on production returned `200`, `Content-Type: application/wasm` and
`Cache-Control: public, max-age=31536000, immutable`. Pages served
6,665,952 bytes of Brotli, 6,845,614 bytes of HTTP gzip and 17,970,818 bytes
with `Accept-Encoding: identity`. The legacy `.wasm.gz` returned 6,866,600 gzip
bytes as `application/octet-stream` with no HTTP content encoding.

Chromium's `structuredClone(module)` succeeded, but `IDBObjectStore.put(module)`
threw `DataCloneError`. The browser can pass a compiled module within a session
and rejects serialization to IndexedDB.

In diagnostic traces, V8 emitted `v8.wasm.cachedModule` for real HTTP
responses and never emitted it for the synthetic gzip response. Playwright's
default fresh browser contexts are off the record. Chromium skips creating
its generated-code cache in memory-only storage partitions, so those traces
recorded serialization without a warm `v8.wasm.moduleCacheHit`. The quality-3
Brotli response transferred again on warm reload in those contexts. An
earlier, smaller quality-5 response hit the HTTP cache there.
[Chromium storage partition implementation](https://chromium.googlesource.com/chromium/src/+/main/content/browser/storage_partition_impl.cc)

With a fresh on-disk Chromium profile per pair, the early direct stream
produced compiled code on **5/5** cold loads and reported
`v8.wasm.moduleCacheHit` on **5/5** warm reloads, with no invalid-cache events.
CDP also reported zero Wasm bytes transferred over the network on all five
warm reloads, with `fromDiskCache: true` and `fromServiceWorker: false`.
Use `RUSTWARP_PERF_PERSISTENT=1 RUSTWARP_PERF_TRACE=1` to reproduce the cache
diagnostic. The trace changes timing, so the timing comparison uses runs
without tracing.

## 7. Recurring CI startup benchmark

The [Editor Startup Benchmark workflow](../.github/workflows/perf-prod.yml)
runs daily at 06:23 UTC, after a successful Deploy Cloudflare Pages run on
`integration`, and on manual dispatch. It measures
`https://rustwarp.1zworks.com/editor?perf=1` and
`https://turbowarp.org/editor`. The query enables RustWarp's startup marks
with its default Wasm loading path.

Both sites use the same pinned Playwright Chromium in unified headless mode
with the Web smoke software GPU flags, at 1280×720 CSS pixels, DPR 1 and
`en-US`. Those flags make WebGPU available to RustWarp on a CPU runner.
Each of eight iterations runs one cold/warm pair per site and reverses the site order on
alternating iterations. The cold visit launches a new Chromium process
with an empty on-disk profile, so it starts with empty browser HTTP,
generated-code and service worker caches. The warm visit reloads the same
page in that profile 2 seconds after Editor Ready. CDN caches can already be
warm.

After DOMContentLoaded, CI checks the same Editor Ready predicates as the
live audit and takes the timestamp two animation frames after the predicate
passes.

- RustWarp requires positive backing dimensions on `#rustwarp-canvas` and
  `#stage-canvas`, a positive layout width on the stage canvas,
  `window.rustwarpHost`, and at least one scratch-vm runtime target.
- TurboWarp requires a positive layout width on the first `canvas` and
  the absence of an element whose class contains `loader_background`.

Editor Ready and FCP are measured from the navigation time origin. FCP comes
from Chromium's Paint Timing entries. CDP reports encoded transfer for
completed HTTP requests observed on the page through 2 seconds after Editor
Ready, excluding responses served by browser caches or a service worker.
Requests a service worker makes independently may be outside that tally.
The JSONL artifact includes the RustWarp marks, phase durations, and Wasm request
headers and cache sources. The job summary and Markdown artifact show the
median and linearly interpolated p25/p75. A measurement failure such as a
navigation error or missing Ready timestamp fails the job. Timings have no
pass threshold.

Changes to the benchmark or startup paths also trigger a pull request run.
It builds `web/dist` with the production build command and runs a second
comparison with RustWarp served on loopback and TurboWarp still live. The
server reads the built `_headers`, serves Brotli quality 3, and supports
ETag revalidation. The deploy workflow always publishes to production, so
the branch runs use the loopback build. It omits WAN and CDN delivery for
RustWarp. Compare live RustWarp and TurboWarp in the production section of
the report. Manual dispatch also accepts `proxy: true` to build and measure
the selected revision this way.

### Measured startup experiments

The trials used Chromium 159.0.8154.6. Rows marked unified headless use
the full Chromium browser. Earlier rows use Chromium headless shell.
Editor Ready medians are in ms. Each row compares the two editors
measured on the same runner.

| Trial | RustWarp cold | RustWarp warm | TurboWarp cold | TurboWarp warm | Run |
| --- | ---: | ---: | ---: | ---: | --- |
| Live baseline, both sites | 1733.1 | 747.7 | 822.2 | 533.3 | [Baseline](https://github.com/rbstxt/rustwarp/actions/runs/46149160860) |
| Loopback baseline | 1325.1 | 703.4 | 769.9 | 513.0 | [Baseline](https://github.com/rbstxt/rustwarp/actions/runs/46149160860) |
| Binaryen `-Oz` | 1330.0 | 739.9 | 759.4 | 474.1 | [Size trial](https://github.com/rbstxt/rustwarp/actions/runs/46149241574) |
| `-Oz` and Wasm fetch from the HTML | 1224.2 | 751.6 | 764.4 | 508.6 | [Early fetch trial](https://github.com/rbstxt/rustwarp/actions/runs/46149309029) |
| Early fetch, `-Oz`, and font preload after two frames | 1329.3 | 856.6 | 775.4 | 495.0 | [Font trial](https://github.com/rbstxt/rustwarp/actions/runs/46149359732) |
| Same build with the Web smoke Vulkan and WebGPU flags | 1679.4 | 1429.5 | 1129.4 | 784.0 | [Software WebGPU trial](https://github.com/rbstxt/rustwarp/actions/runs/46149783859) |
| Same flags with Rust `opt-level=s` and Binaryen `-O3` | 1251.3 | 861.1 | 1009.9 | 743.2 | [Rust size trial](https://github.com/rbstxt/rustwarp/actions/runs/46149927076) |
| Early fetch and Rust `opt-level=s`, original font schedule, unified headless with Web smoke flags | 1259.1 | 718.5 | 1335.0 | 742.9 | [Unified headless trial](https://github.com/rbstxt/rustwarp/actions/runs/46150216165) |
| Early fetch and Rust `opt-level=s`, unified headless and Web smoke flags, repeated after integrating #59 | 1739.2 | 977.0 | 1865.8 | 1023.7 | [Repeat trial](https://github.com/rbstxt/rustwarp/actions/runs/46150279660) |
| Same loading path, unified headless and Web smoke flags, repeated after integrating #65 | 1783.9 | 1402.4 | 1830.5 | 1048.8 | [Third trial](https://github.com/rbstxt/rustwarp/actions/runs/46151444846) |
| Stream compilation from the HTML with `opt-level=s`, unified headless with only ANGLE SwiftShader flags | 1731.6 | 1005.7 | 1593.7 | 842.6 | [Early compilation trial](https://github.com/rbstxt/rustwarp/actions/runs/46150616612) |
| Early fetch and `opt-level=s`, repaint only when Costumes is visible | 1378.1 | 794.7 | 1434.0 | 831.7 | [Repaint trial](https://github.com/rbstxt/rustwarp/actions/runs/46152684790) |
| Live editors in the repaint trial | 1868.3 | 1006.6 | 1506.8 | 863.9 | [Repaint trial](https://github.com/rbstxt/rustwarp/actions/runs/46152684790) |

The live baseline transferred 8260.6 KiB cold and 0.5 KiB warm for
RustWarp. TurboWarp transferred 2097.1 KiB cold and 2.2 KiB warm. All
eight warm RustWarp samples reused the Wasm HTTP response from disk.
The cold RustWarp Wasm fetch took 537.9 ms and the first egui frame took
510.5 ms after `start()` returned. Those spans include browser scheduling
and overlap with other startup phases.

With the loopback build, Binaryen `-Oz` increased the Brotli Wasm body
from 6,659,485 to 6,662,508 bytes. Starting the request from the HTML
reduced the cold median by about 106 ms versus the preceding trial.
Starting the costume font work after two frames reduced the median
cold first-frame span from 660.2 to 420.5 ms, while the cold and warm
Editor Ready medians increased. The branch restored the original font
schedule. The `opt-level=s` Rust build reduced the Brotli Wasm body to
6,093,238 bytes and cold loopback transfer by 555.8 KiB in the software
WebGPU trial. The final web build starts the Wasm fetch in the HTML and
lets wasm-bindgen instantiate the original HTTP response. It uses Rust
`opt-level=s` and keeps Binaryen `-O3`. Separate runs have runner and
network variation.

The loopback build's cold Editor Ready median was lower than live
TurboWarp's in all three unified headless runs with this loading path.
Its warm median was lower in two runs. In the third run, all eight warm
samples reused the Wasm HTTP response from disk, and six took over 1.3 s
to reach Editor Ready. The same run measured both deployed editors at
2103.8 ms cold and 1331.0 ms warm for RustWarp, and 1885.4 ms cold and
1060.0 ms warm for TurboWarp. A production run after merge is needed to
measure the branch's improvements with Cloudflare delivery.

The branch still loads costume fonts in the background. Installing a font
now requests a repaint only when the costume editor is visible. In the
repaint trial the loopback build reached Editor Ready 55.9 ms sooner
cold and 37.0 ms sooner warm than live TurboWarp on the same runner.

## 8. Web startup Wave 2 (both Cold and Warm faster than TurboWarp)

[PR #85](https://github.com/rbstxt/rustwarp/pull/85) attacked the phases that
the Wave 1 profile left at the top of the budget: the first egui frame, the
costume-font preload that ran during it, and the decoded costume fonts linked
into the Wasm payload. The PR-mode benchmark
([run 46181123122](https://github.com/rbstxt/rustwarp/actions/runs/46181123122),
build `ba73c3b`) measures the CI build on loopback against live TurboWarp with
the same eight interleaved cold/warm pairs described in §7.

| Target | Cache | Editor Ready (ms) | FCP (ms) | Transfer (KiB) |
| --- | --- | ---: | ---: | ---: |
| RustWarp loopback | cold | **1245.3** [1212.0, 1268.4] | 1233.1 [1196.0, 1256.2] | 6641.0 |
| RustWarp loopback | warm | **697.9** [688.2, 769.0] | 673.1 [665.6, 682.7] | 0.0 |
| TurboWarp production | cold | 1372.7 [1322.2, 1389.1] | 803.4 [770.4, 821.3] | 2115.5 |
| TurboWarp production | warm | 771.9 [765.5, 776.7] | 453.5 [443.2, 457.1] | 2.2 |

- **Cold: −127.4 ms** (RustWarp 1245.3 ms vs TurboWarp 1372.7 ms).
- **Warm: −74.0 ms** (RustWarp 697.9 ms vs TurboWarp 771.9 ms).

The preceding production run (`46163994184`, deployed `integration`) measured
1480.6 ms cold / 851.6 ms warm for RustWarp and 1282.8 ms / 702.2 ms for
TurboWarp, i.e. +197.8 ms cold and +149.4 ms warm. The changes below flip both
signs.

| Change | Effect |
| --- | --- |
| Costume fonts load when the Costumes tab appears, or from an idle fallback 2.5 s after Editor Ready (pixel tests keep the eager path) | Removes seven `.ttf` fetches and their parse/registration work from startup; cold transfer −528 KiB and no main-thread contention during the first frames |
| Stop linking the decoded costume SFNT tables (egui's native text engine only) into the web build; the web still registers the WOFF2 faces for Canvas2D | Wasm 15.94 MB → 14.93 MB raw; cold transfer 7161 KiB → 6641 KiB |
| Request a repaint while the eframe app is created | The first animation frame scheduled by the resize observer now runs the egui pass instead of only rescheduling; first-pass delay 444 ms → 24.7 ms cold / 2.1 ms warm |
| Draw the stage once at the end of the initial project load (which overlaps the Wasm fetch), and send a provisional stage rect at app creation in light mode | The stage's first draw and composite no longer land after the first UI frame. The Editor Ready condition passes at 640.2 ms cold / 272.4 ms warm instead of 1237.6 / 672.6 |
| `egui_wgpu::SurfaceConfig::LOW_LATENCY` (one frame of latency instead of two) | Shortens the first present and the two-frame Editor Ready sample |

The first egui pass itself is now 198.9 ms cold / 58.3 ms warm (menu bar
95.0 / 15.3, blocks 36.2 / 17.6, target pane 16.8 / 13.5, tabs 5.2 / 3.0).
The remaining cold-only cost inside the pass is first-call Wasm compilation
for SVG decoding and Canvas2D text. `first-paint-pipelines` and
`first-paint-prepare` are ~1 ms; the block renderer's cost is the software
GPU present (`first-paint-present` 341.1 ms cold / 335.1 ms warm), which is a
property of the headless SwiftShader runner and is paid by every editor.

`?perf=1` now also reports the first-pass spans (`first-pass-total`,
`first-pass-menu-bar`, `first-pass-blocks`, `first-pass-tabs`,
`first-pass-stage-header`, `first-pass-target-pane`, `first-pass-delay`) and
the paint-callback spans (`first-paint-gpu`, `first-paint-pipelines`,
`first-paint-text`, `first-paint-prepare`, `first-paint-present`), plus
`editor-condition` and `editor-condition-to-ready`.

The comparison above uses the loopback build because the deploy workflow
publishes only `integration`. Production cold/warm with Cloudflare delivery
will be re-measured by the scheduled benchmark after the merge.

## 9. Web startup Wave 3 (service worker shell, browser text stack, GPU warm-up)

Wave 2's loopback win did not survive Cloudflare delivery. The scheduled
production benchmark
([run 46186675622](https://github.com/rbstxt/rustwarp/actions/runs/46186675622))
measured `1673.9 ms` cold / `885.7 ms` warm for RustWarp against `1610.7 ms` /
`771.1 ms` for TurboWarp, i.e. **+63.2 ms cold and +114.6 ms warm**. The phase
breakdown named three separate causes.

| Phase (median, production run 46186675622) | Cold | Warm | Note |
| --- | ---: | ---: | --- |
| `navigation-to-bundle` | 485.0 | 250.5 | HTML and the 1.2 MB bundle are fetched over the network on every load |
| `wasm-fetch` | 565.4 | 159.4 | 6693 KiB of Brotli Wasm; on warm it is re-read from the HTTP disk cache for the V8 code cache |
| `wasm-compile-and-instantiate` | 302.7 | 121.7 | Overlaps the fetch |
| `first-egui-frame` | 641.8 | 451.3 | |
| `first-pass-menu-bar` | 95.7 | 7.4 | First Canvas2D text and font resolution in the browser process |
| `first-pass-total` | 202.0 | 57.0 | |
| `first-paint-present` | 398.9 | 384.3 | GPU-process device creation and the first software-rendered frame |

### What changed

1. **The HTML shell is served stale-while-revalidate, and the shell plus the
   content-hashed bundles are warmed after Editor Ready.** `web/sw.js` used
   `networkFirst` for every navigation, and `install` precached nothing, so on a
   cold visit the browser fetched `/editor` before the worker controlled the
   page and `rustwarp-shell-v2` stayed empty. The next load therefore paid the
   full CDN round trip for the HTML (~130 ms from the CI runner, and
   `Cache-Control: no-cache` makes it unavoidable) and another for `main.js`,
   because the cold page's bundle fetch never passed through the worker either.
   Now:
   - The shell cache is keyed by `origin + pathname`, so `/editor?perf=1`,
     `?player=1` and `?lang=ja` all hit the cached document immediately.
   - A cached shell younger than 60 s is served at once and revalidated in the
     background; older documents are fetched first, so a deployment can never be
     pinned behind a stale shell that points at replaced bundle hashes.
   - After Editor Ready the page posts its document path and `<script>` URLs to
     the worker (`rustwarp-warm`), which stores them under the same keys the
     fetch handler uses: the shell in `rustwarp-shell-v*`, the hashed bundles in
     `rustwarp-static-v*`. Nothing is fetched during the cold critical path.
   - `.wasm` stays on the browser HTTP cache (the V8 compiled-code cache is keyed
     to that response) and hashed assets stay `cacheFirst`.
   Cache Storage version goes `v2` → `v3`, so a deployed worker drops the stale
   entries from the previous shape.

2. **The menu bar title no longer builds an `egui::TextEdit` while it is
   unfocused.** The new `first-pass-menu-bar-*` spans split the menu bar cost into
   layout (2.0 ms), items (12.5–15.0 ms) and the right-hand controls (2.0 ms),
   which left ~95 ms unaccounted. It was `draw_title`: the project title is the
   only `egui::TextEdit` on the editor's first frame, and constructing it runs
   egui's lazy font parsing and builds the egui font atlas — no other widget on
   that frame touches `epaint::Fonts`, because `rw_theme` text is Canvas2D. The
   galley is never visible (an unfocused single-line input zeroes its own mesh
   and the opaque LCD tile below paints the run), so an unfocused title now
   hit-tests with the field's own id, requests focus on click, and builds the real
   editor on the following frame. Measured on the PR build:
   `first-pass-menu-bar` 114.7 → **13.9 ms** cold and 15.5 → 3.5 ms warm, and the
   first frame's present also drops because the atlas upload is gone.
   The Canvas2D warm-up added in the same wave (the GUI stack's
   `measureText`/`fillText`/`getImageData` while the Wasm fetch is in flight)
   stays: it is off the critical path and covers the first Canvas2D calls in the
   menu bar, tabs and sprite list.

3. **The GPU device is warmed before the first egui pass, and the WebGL2
   alternative was measured and rejected.** `wgpu-init` is only 6–15 ms because
   `requestDevice` resolves as soon as the adapter returns a device handle; the
   GPU process still has to create the real device before the first submission
   can run. `RustWarpApp::new` now submits a one-pixel clear immediately, so that
   work overlaps the first pass instead of following it. Rendering the editor
   canvas through wgpu's GL backend (WebGL2) instead of WebGPU removes the
   second GPU API next to `scratch-render`'s WebGL2 context, and it did cut warm
   `first-paint-present` to 215 ms — but `wgpu-init` became synchronous (~205 ms
   cold, up from 74 ms), cold Editor Ready regressed from 0.92× to 1.07× of
   TurboWarp, and it makes every browser depend on WebGL2 for the editor layer.
   The WebGPU path stayed; the trial was reverted after measurement.
   `first-paint-main-thread`, a zero-delay task scheduled at the end of the first
   pass, lands with `first-paint-present` on both backends, so the remaining
   ~390 ms is one-time GPU work serialized after the UI pass, not frame content.

4. **The Wasm fetch is explicitly high priority.** Cold traces show the Wasm
   response headers arriving ~470 ms after the inline script started the request
   while the 1.2 MB deferred bundles finished first, i.e. the 5.6 MB fetch was
   queued behind render-blocking scripts instead of multiplexing. Both the HTML
   shell's inline fetch and `early-preload.js` now pass `{priority: 'high'}`.

5. **Diagnostics.** `?perf=1` now also records `first-pass-menu-bar-layout`,
   `first-pass-menu-bar-items`, `first-pass-menu-bar-right` (which part of the
   bar pays the cold cost) and `first-paint-main-thread` (a zero-delay task
   scheduled at the end of the first pass, which distinguishes a paint that
   blocks the main thread from a wait in the browser's frame pipeline).

### Measured result

The PR-mode benchmark
([run 46192573954](https://github.com/rbstxt/rustwarp/actions/runs/46192573954),
head `ade7b67`) measures the CI build on loopback against live TurboWarp with the
same eight interleaved cold/warm pairs as §7.

| Target | Cache | Editor Ready (ms) | FCP (ms) | Transfer (KiB) |
| --- | --- | ---: | ---: | ---: |
| RustWarp loopback | cold | **1118.1** [1099.8, 1174.3] | 1102.6 | 6649.1 |
| RustWarp loopback | warm | **658.7** [619.0, 705.2] | 605.6 | 0.0 |
| TurboWarp production | cold | 1240.7 [1218.5, 1260.1] | 721.7 | 2115.6 |
| TurboWarp production | warm | 688.3 [672.4, 714.3] | 423.2 | 2.2 |

- **Cold: −122.6 ms** (RustWarp 1118.1 ms vs TurboWarp 1240.7 ms).
- **Warm: −29.6 ms** (RustWarp 658.7 ms vs TurboWarp 688.3 ms).

Further runs of the same code show how much the runner moves:

| Run | RustWarp cold | TurboWarp cold | Δ cold | RustWarp warm | TurboWarp warm | Δ warm |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| [46192573954](https://github.com/rbstxt/rustwarp/actions/runs/46192573954) | 1118.1 | 1240.7 | **−122.6** | 658.7 | 688.3 | **−29.6** |
| [46194344826](https://github.com/rbstxt/rustwarp/actions/runs/46194344826) | 1723.2 | 1911.9 | **−188.7** | 940.8 | 1034.4 | **−93.6** |
| [46195477855](https://github.com/rbstxt/rustwarp/actions/runs/46195477855) | 1376.0 | 1515.9 | **−139.9** | 831.6 | 796.3 | +35.3 |

Cold is negative on every run. Warm is at parity within the loopback noise: the
loopback server has no WAN latency, so the shell's Cache Storage hit saves only
~80 ms there, while in production the same two navigations cost ~250 ms of CDN
round trip. Warm is also dominated by a bimodal one-time GPU cost in the first
present (the same edit presents in 42 ms or 371 ms across samples depending on
whether the browser process has already initialized the device), which no change
in this wave could remove. The post-merge production run is the measurement that
decides warm; the production phase table in §2 of the old build is the baseline.

Both medians are now below TurboWarp's on the same runner, which Wave 2 could
only claim for cold. Loopback understates the warm win: the shell and the hashed
bundles come from Cache Storage instead of a CDN round trip, and the production
RTT for those two documents was ~250 ms in the run above, against ~80 ms on
loopback. Absolute numbers move a lot between runners (TurboWarp's own cold
median was 1240.7 ms here and 2034.7 ms in the previous PR run), so compare the
two targets within a run, not across runs.

| Phase (ms, loopback) | Cold | Warm |
| --- | ---: | ---: |
| `navigation-to-bundle` | 216.9 | 80.9 |
| `wasm-fetch` | 451.4 | 148.5 |
| `wasm-compile-and-instantiate` | 185.3 | 134.2 |
| `first-pass-total` | 174.9 | 40.0 |
| `first-pass-menu-bar` | 13.9 | 3.5 |
| `first-paint-present` | 294.1 | 155.0 |
| `first-paint-main-thread` | 307.0 | 30.2 |
| `editor-ready` | 1111.8 | 651.8 |

The remaining cold cost is the Wasm body, its compilation and the one-time GPU
work in the first present; the remaining warm cost is the two animation frames
the editor and the harness each wait for on a software GPU. Production timings
are re-measured by the scheduled benchmark after merge.

## 10. Static loading splash (FCP moves to the shell paint)

The shell had no contentful paint before the editor's canvas, so FCP equalled
Editor Ready: 1378.0 ms cold / 737.6 ms warm for the deployed build on the
runner that measured TurboWarp's 767.1 / 408.5 (run 46200016319, production
phase). TurboWarp paints its splash straight from the HTML, so its FCP is the
shell paint.

### What changed

`web/index.html` inlines TurboWarp's splash from
`reference/scratch-gui/src/playground/index.ejs:14-49`: the viewport filled with
the accent colour, the 64px / 6px / 1.2s spinner, `gap: 1rem`, the Helvetica
stack, and `#333` for dark mode. The accent comes from the same `tw:theme`
value the editor reads (`#ff4c4c`, or `#855cd6` / `#4c97ff` when the stored
preference is `purple` / `blue`), resolved by the inline theme script that
already ran before the first paint. The CSS and markup are part of the
document, so the splash adds no request to the critical path.

TurboWarp's splash is spinner-only, and Chromium does not count a background or
a CSS border as contentful: a copy of the splash without text reported
`first-paint` and no `first-contentful-paint` in a Playwright probe. That is why
the editor's FCP had been its canvas. The splash therefore also shows the
RustWarp wordmark in the loader title style
(`src/components/loader/loader.css:222-226`); the text is the contentful paint.
TurboWarp gets its earlier FCP from the post-bundle loader, whose block images
and "Loading Project" text are contentful.

Removal uses the end of the Wasm's first egui pass, reported through
`window.__rustwarpStartupMark`, which the page now installs on every load (the
`?perf=1` marks and measures inside it stay gated). That point is after egui has
recorded the first editor frame and before eframe submits it, so the DOM
removal and the first frame are composited in the same browser commit: no frame
shows the editor under the splash, and no extra frame has to rasterize a canvas
the splash was covering. Removing it one animation frame later instead measured
894.0 ms warm Editor Ready on the same runner (run 46198931566), ~170 ms slower
than this shape, so the synchronous removal stayed.

The addons page has no first-pass mark and drops the splash two frames after
`start_addons`. A 15 s fallback and the startup-failure path remove it as well,
so it can never stay over the editor. `?pixeltest=1` sets `data-splash="off"`
before the first paint, so `tools/pixeldiff` and `tools/verify` captures cannot
contain it.

### Measured result

The PR-mode benchmark (run
[46200016319](https://github.com/rbstxt/rustwarp/actions/runs/46200016319), head
`c62ed3c`) measures the CI build on loopback against live TurboWarp with the
same eight interleaved cold/warm pairs as §7.

| Target | Cache | Editor Ready (ms) | FCP (ms) | Transfer (KiB) |
| --- | --- | ---: | ---: | ---: |
| RustWarp loopback | cold | **1289.7** [1256.3, 1341.0] | 336.0 | 6647.4 |
| RustWarp loopback | warm | **721.8** [716.5, 841.5] | 53.7 | 0.0 |
| TurboWarp production | cold | 1350.3 [1315.2, 1391.5] | 784.8 | 2115.5 |
| TurboWarp production | warm | 724.8 [713.8, 777.4] | 403.5 | 2.2 |

- **FCP cold 336.0 ms**, down from 1378.0 ms for the deployed build measured in
  the same run's production phase. Integration's last production run
  ([46192100496](https://github.com/rbstxt/rustwarp/actions/runs/46192100496))
  reported 1959.9 ms, but its runner was slower (TurboWarp's cold FCP was
  1223.7 ms there and 767.1 ms here), so the within-run comparison is the one to
  trust. FCP is now the shell's first paint instead of Editor Ready.
- **FCP warm 53.7 ms**, down from 737.6 ms in the same run (1141.0 ms in
  46192100496).
- **Editor Ready cold −60.6 ms and warm −3.0 ms** against TurboWarp on the same
  runner, i.e. unchanged within the runner's spread (§9 measured −122.6 /
  −29.6 on a faster runner). `first-pass-total` (196.9 / 45.8 ms) and
  `navigation-to-bundle` (263.8 / 89.7 ms) stay in their usual range, so the
  splash costs nothing measurable before the first frame.

## 11. Addon Settings startup and scrolling

The deployed settings page used to download the editor's JavaScript and Wasm,
then build every card's layout on its first pass. The new `/addons` entry point
ships only the Wasm and JavaScript needed for settings. Web and desktop use the
same Rust settings view. Cargo generates the catalog index and sorted locale
tables from the existing JSON sources. The store reads manifest details on
demand. The view lays out only visible cards, retains expanded heights once
measured, and reuses title, description and search layouts across frames.

The [Addon Settings Benchmark](../.github/workflows/perf-addons.yml) builds the
current PR and its integration base on the same GitHub Actions runner. A manual
run accepts an optional baseline revision. It rotates the two loopback builds and
live `turbowarp.org/addons` through five cold Chromium contexts each at 1280×720,
DPR 1, light theme and en-US. The job summary contains the before/after table
and the `addon-settings-benchmark` artifact contains the raw samples.

- **First paint** is the browser's `first-paint` entry. **Settings first frame**
  records when the first card reaches a frame. **First toggle** records when
  enabling the first card persists to local storage. The check separately
  types a search query and verifies that the rendered list changes.
- **Scroll p50 and p95** use frame intervals during 25 wheel events of 120 px,
  spaced at least 32 ms apart. The benchmark verifies that the list moved.
  The RustWarp sample also counts GPU submissions during a separate 400 ms
  idle window.
- **Startup phases** use `?perf=1`. The Wasm fetch and compile/instantiate spans
  overlap. `addons-catalog` covers catalog initialization and
  `addons-manifest` covers the details parsed before first paint.
  `addons-locale-pack` covers the wait for the external locale pack and
  `addons-locale` covers selecting the Addon Settings translations.
  `addons-first-layout` includes the visible card layout and
  `addons-icons` measures the SVG loading and paint calls within it.

### Measured before and after

The first CI benchmark built integration base `3d23446` and PR head `516e47a`.
This run predates the merge of #110. Both RustWarp builds ran on loopback
with Chromium's SwiftShader on the same Linux runner. [CI run 46205530318](https://github.com/rbstxt/rustwarp/actions/runs/46205530318)

| Target | First paint (ms) | Settings first frame (ms) | First toggle (ms) | Scroll p50 (ms) | Scroll p95 (ms) | Idle submits (per 400 ms) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| RustWarp before | 292.9 | 567.0 | 597.5 | 216.7 | 433.3 | 0 |
| RustWarp after | 112.0 | 347.9 | 376.6 | 216.7 | 433.3 | 0 |
| TurboWarp live | 251.7 | 198.3 | 282.8 | 16.7 | 16.7 | n/a |

The first working toggle was 37% faster than the RustWarp baseline and 94 ms
slower than TurboWarp. The RustWarp p95 scroll interval was unchanged on this
runner and exceeded the 16.7 ms target. In a separate five-sample Mac run,
deployed RustWarp and TurboWarp both measured 16.7 ms at p95.

| Phase | Before (ms) | After (ms) |
| --- | ---: | ---: |
| Wasm fetch | 308.8 | 114.8 |
| Wasm compile and instantiate | 135.4 | 109.5 |
| Addon UI initialization | n/a | 44.8 |
| Catalog initialization | n/a | <0.1 |
| Manifest details before first paint | n/a | 1.0 |
| Locale pack wait | n/a | <0.1 |
| Addon locale lookup | n/a | 0.1 |
| SVG loading and painting | n/a | 17.8 |
| First layout | n/a | 91.6 |

## Library and asset-list scrolling

The [baseline CI run](https://github.com/rbstxt/rustwarp/actions/runs/46204491906)
built RustWarp at `2735fa8` and compared it with live TurboWarp. Chromium ran at
1280×720, DPR 1, English and light mode. Each view gets 18 wheel events of 48 px
at a target cadence of 60 Hz. The first sweep exposes new rows and four return
sweeps revisit them. The asset lists use an SB3 with 80 costumes and 80 sounds.

| View | RustWarp baseline first p50 / p95 (ms) | RustWarp baseline repeat p50 / p95 (ms) | TurboWarp baseline first p50 / p95 (ms) | TurboWarp baseline repeat p50 / p95 (ms) |
| --- | ---: | ---: | ---: | ---: |
| Extension library | 616.64 / 983.29 | 499.98 / 983.29 | 16.66 / 83.34 | 16.66 / 16.67 |
| Costume library | Timed out | Timed out | 16.66 / 66.66 | 16.66 / 16.67 |
| Sound library | Timed out | Timed out | 16.66 / 33.33 | 16.66 / 16.67 |
| Backdrop library | 499.98 / 999.96 | 499.98 / 983.30 | 16.66 / 16.67 | 16.66 / 16.67 |
| Costume asset list | 316.65 / 633.31 | 316.65 / 633.31 | 16.66 / 16.67 | 16.66 / 16.67 |
| Sound asset list | Timed out | Timed out | 16.66 / 16.67 | 16.66 / 16.67 |

The baseline RustWarp paint spans reached 967.63 ms at p95 on the first
backdrop sweep, 986.85 ms on repeat backdrop sweeps, and 624.71 ms on repeat
costume-list sweeps. Extension layout reached 7.02 ms at p95 on the first
sweep, and extension paint reached 65.47 ms. Many rAF gaps also fell outside
the measured egui UI pass. The benchmark reports browser frame intervals and
Rust UI intervals separately, including deferred thumbnail work.

Run **Editor Scroll Benchmark** to download `results.json` with raw frame
timestamps, missed 60 Hz slots in the Markdown summary, and long-task and Rust
profiling spans. The optimized measurements are pending the next CI run.
