# RustWarp — agent guide

RustWarp is a rewrite of the TurboWarp editor (scratch-gui fork) in Rust.
The goal is a fully working editor whose UI is **pixel-identical** to TurboWarp, including the bundled addons,
the costume editor (scratch-paint) and the sound editor.

## What stays in JavaScript

The project runtime and stage rendering are TurboWarp's own packages, unchanged:
scratch-vm, scratch-render, scratch-audio, scratch-storage, scratch-svg-renderer.
Everything else (menu bar, block editor, costume editor, sound editor, sprite pane, modals, addons) is drawn and
handled in Rust with egui 0.37 + wgpu 30, compiled to wasm32 and running in the same page as the JS runtime.

```
browser page (web/)
├─ <canvas> scratch-render stage (below)
├─ <canvas> egui app (above; transparent where the stage is)
└─ scratch-vm (JS)  <— window.rustwarpHost —>  rw-bridge (Rust)
```

## Reference sources

Read-only checkouts of TurboWarp live at `/Users/dia/.t3/projects/rustwarp/reference/`
(scratch-gui, scratch-vm, scratch-render, scratch-blocks, scratch-paint, scratch-audio, scratch-storage, desktop).
They are git-ignored; use the absolute path from any worktree. The source of truth for every pixel is the CSS/JSX
in `reference/scratch-gui/src` (and scratch-blocks / scratch-paint for their parts). Copy exact numbers, colors,
radii, shadows, font sizes and line heights from there; never eyeball.

## Crates and who owns them

See `docs/ownership.md`. Edit only the paths your task owns. If you need a change in a path you do not own
(for example a new field in `rw-core::AppState` or a new `Command`), make the smallest additive change, keep it
backward compatible, and list it under "Cross-boundary edits" in your final report.

- `rw-core` – shared state (`AppState`), `Command` (UI → runtime) and `Event` (runtime → UI). No UI deps.
- `rw-bridge` – `Runtime` trait; `WebRuntime` talks to `window.rustwarpHost`; `NullRuntime` for native/tests.
- `rw-theme` – colors, metrics (`metrics::*`, 1rem = 16px), fonts, and the `gui_asset!` macro.
- `rw-i18n` – `rw_i18n::t("gui.menuBar.file", "File")`; message ids match scratch-gui's react-intl ids.
- `rw-gui` – menu bar, stage header, target pane, asset list, modals/libraries.
- `rw-blocks` – the block workspace (scratch-blocks parity), toolbox, flyout.
- `rw-paint` – costume editor (scratch-paint parity).
- `rw-sound` – sound editor.
- `rw-addons` – reimplementation of the addons bundled in TurboWarp.
- `rw-app` – app shell and layout; native binary and wasm entry `start(canvas_id)`.
- `web/` – JS host page that loads TurboWarp's runtime and the wasm app.
- `tools/pixeldiff/` – reference screenshots of real TurboWarp and pixel comparison against RustWarp.

## Assets

`assets/gui/` mirrors every image under `reference/scratch-gui/src` (outside `lib/libraries` and `addons`) at the
same relative path. Use them with:

```rust
ui.add(egui::Image::new(rw_theme::gui_asset!("components/menu-bar/tw-advanced.svg")));
```

If you need an image that is not there, copy it from the reference checkout into `assets/` at the matching path.

## egui 0.37 API notes

- `eframe::App` implements `fn ui(&mut self, ui: &mut egui::Ui, frame: &mut eframe::Frame)` (no `update`).
- Panels are `egui::Panel::top/bottom/left/right(id).exact_size(px).show(ui, …)`; `egui::CentralPanel::default().show(ui, …)`.
- When unsure, read the source under `~/.cargo/registry/src/index.crates.io-*/egui-0.37.0/`.

## Build and check

```sh
cargo build                                              # native (NullRuntime)
cargo run -p rw-app                                      # native window
cargo build --target wasm32-unknown-unknown -p rw-app --lib
cargo clippy --workspace --all-targets
cargo test --workspace
```

Both the native and the wasm32 builds must pass before you finish. Do not leave `todo!()` or panics in paths that
run at startup.

## Pixel parity rules

- Canonical comparison viewport: 1280×720 CSS px at devicePixelRatio 1, TurboWarp default theme (light, red accent),
  English locale, default settings, no addons enabled unless the test says so. `tools/pixeldiff` produces the
  reference screenshots; check `docs/pixel-parity.md` for the current method once it exists.
- TurboWarp's UI code is the single source of truth for every value. Every px size, color, radius, stroke width,
  padding and font size in Rust or JS UI code must come from `reference/` (scratch-gui CSS/JSX, scratch-blocks
  `core/constants.js` / `block_render_svg_vertical.js` / `field_*.js` / `css.js`, scratch-paint). Write the source next
  to the value, e.g. `// scratch-blocks core/constants.js:123`. A value without a cited source is a bug; replace any
  eyeballed number you find.
- The block workspace scales like scratch-blocks' SVG `scale` transform: block shapes, outline strokes, fields and
  text all scale with the zoom level (no constant-screen-px strokes). Use the zoom range from scratch-gui
  `containers/blocks.jsx`. Rasterize text at zoom × devicePixelRatio, and keep it correct at maximum zoom.
- Check parity across zoom levels (min, 0.675, 1, 2, max), both themes and at least `en` / `ja`, not only at the
  canonical viewport.
- Lay out with explicit rects computed from the CSS (`ui.allocate_exact_size`, `painter.rect_filled`, etc.) rather
  than egui's default widget spacing. Set `ui.spacing_mut()` explicitly where you use egui widgets.
- Fonts: TurboWarp uses `"Helvetica Neue", Helvetica, Arial, sans-serif`. Font loading and text rasterization are
  owned by `rw-theme`; use `rw_theme` text helpers once they exist, otherwise egui's default text.

## Git

Work on the branch your task names. Commit in small logical steps with clear messages. Do not touch `main`, do
not rewrite shared history, never force-push.

The public repository is `rbstxt/rustwarp` (remote `origin`). Heavy checks run in GitHub Actions
(`.github/workflows/ci.yml`: native clippy/test/build, wasm32 release build + webpack, wasm size limit, host smoke
test). Locally run only what you need to iterate (`cargo check`, a single crate's tests); do not run full
release/wasm-opt/webpack/Playwright gates locally unless CI cannot cover them.

- Task branches (`fix/*`, `feat/*`, `ci/*`): rebase on the latest `origin/integration`, push to `origin`, and open a
  pull request into `integration` (`gh pr create --base integration`). CI on the PR is the gate.
- Only the integrator merges into `integration`, and only when the PR's CI is green.
- **The merge gate is every check in `.github/workflows/`, not whatever the PR page happens to show.** `CI` and
  `CI gate` are always-run and cheap, so they go green while a pixel gate is still measuring; a PR that touches
  `crates/rw-gui|rw-paint|rw-sound|rw-addons|rw-app|rw-theme`, `tools/pixeldiff`, `assets/gui` must show
  `Canonical scenario pixeldiff` green before it is merged. Confirm with `gh pr checks <n>` and read the failing
  job's `##[error]` line, never a summary count.
- A pixel gate that fails on a PR may be failing on `integration` already. Before blaming the PR (or merging anyway
  "because it is pre-existing"), check the same job on the `integration` push run: `gh run list --branch integration`
  then `gh run view <id> --log`. If it fails there, stop merging and fix `integration` first.
- A gate that has `paths:` triggers only runs when those paths change. A PR whose diff misses them still inherits the
  regression it introduces for everyone else, so re-run the gate by hand
  (`gh workflow run pixeldiff-scenarios.yml --ref <branch>`) when in doubt.

Before finishing, make sure `git status` is clean, your branch is pushed, and its CI is green.

## License

TurboWarp's scratch-gui, scratch-blocks, scratch-paint and the Scratch Addons code are GPL-3.0, so RustWarp is
GPL-3.0-only. Porting their logic and reusing their assets is fine; keep upstream copyright notices where you port
substantial code.
