# Changelog

All notable changes to RustWarp are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.1.0] - 2026-11-29

First release: the RustWarp Web editor, the native desktop app for macOS arm64,
Linux x86_64 and Windows x86_64, and the parity and verification tooling behind
them. The editor UI is drawn in Rust (`egui 0.37` + `wgpu 30`); projects run on
TurboWarp's own `scratch-vm` in the browser or in an embedded V8 isolate.

### Added

#### Web editor

- Static Web build at <https://rustwarp.1zworks.com/>, redeployed after every
  green CI run on `integration`.
- TurboWarp-compatible routes: `/editor`, project pages, `?player=1`, fullscreen,
  embed and addons entry points, with project ids in the path or hash and a
  Cloudflare Pages redirect map.
- Menu bar, tabs, stage header, stage and backdrop selector, sprite pane, asset
  lists, block workspace with toolbox and flyout, costume editor, sound editor,
  libraries, modals, settings, restore points and the local Backpack.
- Project loading and saving as `.sb3`, project URL and id loading, the security
  manager, cloud-variable support, and a service worker that serves the cached
  wasm bundle on warm loads.
- 80 locale tables. English is embedded; the other locales load on demand from
  `static/i18n/`.
- Light and dark themes, the red/purple/blue/rainbow accents, and customizable
  block colours.
- A 25 MiB cap on the uncompressed `.wasm` in CI (the Cloudflare Pages static
  asset limit).

#### Native desktop app

- Release builds for macOS arm64 (`RustWarp.app`, macOS 12+), Linux x86_64 and
  Windows x86_64, produced by `.github/workflows/native-release.yml`.
- Embedded V8 running TurboWarp's `scratch-vm`, with the stage rendered by
  `rw-stage-render` on the editor's wgpu device.
- Native audio through CPAL, including the mixer, sound recording, trimming and
  preview.
- Pen, Music, Makey Makey, Video Sensing, Translate and Text to Speech. Video
  Sensing uses the system camera and the sound editor records through the shared
  microphone stream.
- Native Open / Save As pickers, smart save, OS drag-and-drop and file-picker
  asset imports (bitmap, SVG, animated GIF, WAV/MP3 and other audio, `.sprite3`),
  library actions with a content-addressed disk cache, monitor and list-monitor
  editing with CSV/TSV list import and export, and stage sprite dragging.
- Restore points in the OS application-data directory, remote project loading by
  id or URL, and cloud variables over `wss://clouddata.turbowarp.org`.
- A headless smoke project (`--smoke-sb3`) that runs scripts, draws with pen,
  renders a bubble and monitor, decodes and mixes audio, then serializes the
  project.

#### Addons

- All 81 TurboWarp addon manifest entries appear in the addon settings catalog,
  with their defaults, settings, presets, import/export and lifecycle rules.
- 21 addons are complete, 59 are partial and 1 is not implemented in the
  editor; `docs/addons.md` lists the status of every addon.

#### Parity and verification tooling

- `tools/pixeldiff`: 91 captured editor scenarios at 1280×720, with canonical,
  DPR 2 and Japanese reference sets and an HTML diff report.
- `tools/verify`: Playwright UI batches, the user-regression extras, and a
  multi-zoom pixel diff over 20 cases (5 zooms × light/dark × en/ja) that breaks
  each frame into 11 regions and ratchets every (case, region) ceiling.
- `tools/native-parity`: fixture projects rendered by the Reference TurboWarp
  build and by the native stage renderer, compared per fixture with ceilings.

### Parity

At the 1280×720, DPR 1 canonical viewport, the 20-case × 12-region matrix has no
pair above its ratchet ceiling. The worst full-viewport frame is 1.91%
(`dark_ja_zdefault`) of pixels above `>16/255`. The stage canvas is 0.03% (it is
the shared `scratch-render` output). The remaining difference is concentrated in
the menu bar (7.19% worst; the intentional RustWarp GitHub link, the host-driven
save-status label and Canvas2D-versus-Skia glyph edges), the block workspace
(2.86% worst; structural text rasterization) and the flyout (3.75% worst;
Bezier block outlines against Chromium's Skia SVG rasterization).

Native stage fixtures: bitmap costumes are 0.02–0.15% above `>16/255`; vector
costume edges are 2.9–3.5% at 480×360 / 960×720 while the same frame's `>64/255`
share is 0.15–0.39%, because TurboWarp rasterizes SVG skins with the browser
canvas and the native build uses `resvg` + `tiny-skia`.

### Known limitations

- RustWarp is not pixel-identical to TurboWarp. Text and SVG rasterization run
  through different engines, so glyph edges, dense Bezier block outlines and
  some icon edges keep a structural difference. The menu bar also shows
  "RustWarp GitHub" instead of TurboWarp's Feedback link.
- 1 addon has no editor effect yet and 59 more have partial behaviour; see
  `docs/addons.md`.
- Native stage parity and bubble typography still need verification across stage
  sizes, themes and locales. CJK bubbles use a system font fallback, so glyph
  advances can differ from Chromium's.
- The native app supports the six built-in software/hardware extensions only;
  custom extensions and other hardware extensions are unavailable. Live camera,
  microphone and speech-service permission flows have not been verified on
  physical devices.
- The native app does not implement TurboWarp Desktop's cross-window
  `BroadcastChannel` mode.
- The macOS app is ad-hoc signed but not notarized, so Gatekeeper blocks the
  first launch until the user right-clicks → Open or removes the quarantine
  attribute. Windows and Linux binaries are unsigned.
- Release builds exist for macOS arm64, Linux x86_64 and Windows x86_64 only.
- The Web build needs the `Document-Isolation-Policy` header for
  `SharedArrayBuffer` and is deployed to Cloudflare Pages, whose static asset
  limit caps the uncompressed wasm at 25 MiB.
