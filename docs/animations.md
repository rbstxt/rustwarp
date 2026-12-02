# UI animations — reference vs RustWarp

TurboWarp only animates what a component declares with `transition` / `animation` or drives from JS.
Anything else switches on the frame the state changes. This page lists every animation RustWarp draws,
the exact upstream declaration it mirrors (or drops), and where the code lives.

`reference/` is the read-only TurboWarp checkout; all `file:line` references below are relative to it
(`reference/scratch-gui/src/...`, `reference/scratch-blocks/...`).

## Global egui defaults (the P0 bug)

| Source of animation | Upstream behaviour | RustWarp before | RustWarp after |
| --- | --- | --- | --- |
| `Style::animation_time` (egui default `0.2`, `egui-0.37 src/style.rs:1550`) fade-in for every `Area`/`Window` (`containers/area.rs:698-710`, `containers/window.rs:639`), collapsing headers (`collapsing_header.rs:78`), panels (`panel.rs:27`), scroll-bar show/hide (`scroll_area.rs:832,1391,1482,1611`) | No default transition anywhere: menus, context menus, popups, tooltips, modals and tabs are opaque on the frame they appear (`components/menu/menu.css` has no `transition`, `components/modal/modal.css` has none, `components/gui/gui.css:72-140` `.tab` has none) | 0.2 s fade/expansion everywhere | `animation_time = 0.0` (`crates/rw-theme/src/style.rs`) |
| `Style::scroll_animation` (egui default 1000 px/s, clamped to 0.1–0.3 s, `egui-0.37 src/style.rs:941-956`) for `Ui::scroll_to_rect` / `scroll_to_cursor` | Instant: `addons/find-bar/userscript.js:466` `scrollIntoView({block: "nearest"})` without `behavior`; `components/menu-bar/language-menu.jsx:58` assigns `scrollTop` | Animated | `ScrollAnimation::none()` (same file) |
| Wheel low-pass filter: `unprocessed_wheel_delta` applies ~32 %/frame and takes ~0.2 s (`egui-0.37 src/input_state/wheel_state.rs:154-211`) | Instant: `scratch-blocks core/flyout_horizontal.js:275-302` sets the scrollbar straight from the delta; DOM scroll containers apply the notch in the event | Wheel steps spread over ~170–230 ms | `split_wheel_events` re-sends each `Point` notch as sub-8-point pieces, which egui applies in full that frame (`wheel_state.rs:169-178`) (`crates/rw-app/src/lib.rs`) |

## Animations kept (they exist upstream)

| Animation | Upstream value | RustWarp |
| --- | --- | --- |
| Prompt close button | `transition: all 0.15s ease-out`, hover scales the button to 1.1 and increases its shadow spread from 2px to 4px (`components/close-button/close-button.css:15-20,35-39`) | Same timing, scale, and shadow spread (`crates/rw-gui/src/modals/frame.rs`) |
| Library search field width | `.filter-input { width: 11.5rem; transition: .2s }`, `:focus`/non-empty → `18.75rem` (`components/library/library.css:41-48`); default `ease` | 0.2 s, CSS `ease`, lerping 184 → 300 px (`crates/rw-gui/src/modals/library.rs`) |
| Sprite-properties drawer | `transition-property: height, padding, transform; transition-duration: var(--spriteProperties-transitionDuration)` = `0s`/`0.15s`/`0.25s`/`0.5s` (`addons/addons/sprite-properties/userstyle.css:5-6`, `_manifest_entry.js:26-39`); default `ease` | Same duration from the addon setting, CSS `ease`; `none` is instant (`crates/rw-gui/src/target_pane.rs`) |
| `drag-drop` drop highlight | `element.animate([{}, {backgroundColor: "hsla(0,100%,77%,1)"}], {duration: 250, fill: "forwards", easing: "ease"})`, reversed on dragleave (`addons/addons/drag-drop/userscript.js:16-35`) | 250 ms, CSS `ease` (`crates/rw-gui/src/drop_zones.rs`) |
| Action-menu drawer | `.more-buttons { max-height: 0; transition: max-height 1s }` → `.expanded { max-height: 1000px }` (`components/action-menu/action-menu.css:88-103`) | Kept by PR #118 (`crates/rw-gui/src/target_pane/action_menu.rs`); not touched here |
| Running-script glow / reporter bubble | `animation: glowing 250ms` (`components/sprite-selector/sprite-selector.css:115`, `components/stage-selector/stage-selector.css:112`) and scratch-blocks' own glow | Kept (`crates/rw-blocks/src/stack_glow.rs`, `crates/rw-gui/src/target_pane/widgets.rs`); not touched here |
| Flyout category scroll | `scrollAnimationFraction = 0.3`, `requestAnimationFrame` easing in `startScrollAnimation`/`stepScrollAnimation` (`scratch-blocks core/flyout_base.js:267,656-689`) | Kept (`crates/rw-blocks/src/input.rs`: `flyout_scroll += remaining * 0.3`); not touched here |
| Spinners | `spin 1.5s cubic-bezier(0.4, 0.1, 0.4, 1) infinite` (`components/spinner/spinner.css:24-30`); loader `1.5s ease infinite` (`components/loader/loader.css:42`) | Kept with the CSS Bézier (`crates/rw-gui/src/modals.rs`, `crates/rw-gui/src/modals/loader.rs`) |
| Selector wiggle / `glowing` on sprite & stage cards | `animation-duration: 500ms` (`components/sprite-selector/sprite-selector.css:99-102`) | Kept (`crates/rw-gui/src/target_pane/widgets.rs`) |

## Animations removed (nothing upstream animates them)

| Animation | Why it was wrong | RustWarp |
| --- | --- | --- |
| Stage-size toggle icons scaling to `0.92` on press | `.button > img { transition: transform 0.1s }` (`components/toggle-buttons/toggle-buttons.css:28`) exists, but no rule ever changes the transform on press or hover. The only toggle-icon transform is the RTL mirror `[dir="rtl"] .stage-button-icon { transform: scaleX(-1) }` (`components/stage-header/stage-header.css:87`); the pressed state is only `.button:active { background-color: $looks-transparent }` (`:79-81`) | Removed; the icon always fills the CSS content box (`crates/rw-gui/src/stage_header.rs`) |
| Every implicit egui fade listed above (menus, context menus, popups, tooltips, modals, collapsing headers, tab switching, hover/selected fill interpolation, scroll-bar fade-in) | No upstream declaration | `animation_time = 0.0` |
| `scroll_to_rect` / `scroll_to_cursor` easing | Upstream jumps | `ScrollAnimation::none()` |
| Wheel scroll smoothing | Upstream applies the notch immediately | Sub-8-point wheel pieces |

## Checking

- Unit tests: `crates/rw-theme/src/style.rs` asserts the installed style has `animation_time == 0.0`
  and `scroll_animation == ScrollAnimation::none()`, plus the `css_ease` curve values;
  `crates/rw-app/src/lib.rs` asserts a 53 px notch is split into sub-8-point pieces that still sum to
  53 px, and that small/`Line`/non-wheel events are untouched.
- Browser: `tools/verify/extras/verify_user_regressions.mjs` check
  `vreg_11_no_extra_menu_animation` opens the File drop-down and the sprite context menu and requires
  the frame after the click to already be final (see `docs/verify-coverage.md`).
