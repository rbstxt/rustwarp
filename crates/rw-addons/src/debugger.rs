//! Port of TurboWarp's bundled `debugger` addon window
//! (`reference/scratch-gui/src/addons/addons/debugger/`: `userscript.js`, `logs.js`,
//! `threads.js`, `performance.js`, `timing/createTimingTab.js`, `style.css`).
//!
//! The reference builds the window out of scratch-gui's card and modal stylesheets
//! (`components/cards/card.css`, `components/close-button/close-button.css`,
//! `components/modal/modal.css`). Every size and colour below is copied from those files or the
//! addon's own `style.css`, with the source next to the value.
//!
//! Copyright (C) 2021-2024 Scratch Addons contributors
//! SPDX-License-Identifier: GPL-3.0-only

use egui::{
    Align, Color32, CornerRadius, CursorIcon, Id, Layout, Rect, Sense, Stroke, StrokeKind, Ui, Vec2,
    pos2, vec2,
};
use rw_theme::{
    Theme,
    text::{self, Font, Overflow, TextStyle},
};

use crate::runtime::{DebuggerEntry, DebuggerThread, DebuggerTimer};

// ---------------------------------------------------------------------------------------------
// Metrics — `addons/debugger/style.css` and the scratch-gui CSS it inherits
// ---------------------------------------------------------------------------------------------

/// `.sa-debugger-interface { width: 540px; height: 25rem }` — debugger/style.css:37-38
/// (25rem = 400px).
pub(crate) const DEFAULT_SIZE: Vec2 = vec2(540.0, 400.0);
/// `.sa-debugger-interface { min-width: 300px; min-height: 200px }` — style.css:40-41.
pub(crate) const MIN_SIZE: Vec2 = vec2(300.0, 200.0);
/// `.card { border: 1px solid $ui-tertiary; border-radius: 0.75rem }` — cards/card.css:82-83
/// (0.75rem = 12px).
const CARD_BORDER: f32 = 1.0;
const CARD_RADIUS: u8 = 12;
/// `.card { box-shadow: 0px 5px 25px 5px $shadow }` — cards/card.css:87 with
/// `$shadow: hsla(0, 0%, 0%, 0.15)` (lib/themes/gui/light.js:68). egui's shadow colour is
/// premultiplied: 0.15 * 255 = 38.
const CARD_SHADOW: egui::epaint::Shadow = egui::epaint::Shadow {
    offset: [0, 5],
    blur: 25,
    spread: 5,
    color: Color32::from_rgba_premultiplied(5, 5, 5, 38),
};

/// `.sa-debugger-interface [class*="card_header-buttons_"] { background-color: #29beb8;
/// border-color: #3aa8a4 }` — style.css:44-47. The header keeps that border colour as its
/// `border-bottom` (`cards/card.css:100-108`).
const HEADER_BACKGROUND: Color32 = Color32::from_rgb(0x29, 0xBE, 0xB8);
const HEADER_BORDER: Color32 = Color32::from_rgb(0x3A, 0xA8, 0xA4);
const HEADER_BORDER_WIDTH: f32 = 1.0;

/// `.sa-debugger-tabs { gap: 10px; padding: 8px 15px; padding-right: 0px; font-size: 0.75rem }`
/// — style.css:56-66.
const TABS_GAP: f32 = 10.0;
const TABS_PAD_X: f32 = 15.0;
const TABS_PAD_Y: f32 = 8.0;
const TAB_FONT_SIZE: f32 = 12.0;
/// `.sa-debugger-tabs li { padding: 0.5em 1em; border-radius: 1rem }` — style.css:68-79. The `em`
/// resolves against the 12px tab font size.
const TAB_PAD_X_EM: f32 = 1.0;
const TAB_PAD_Y_EM: f32 = 0.5;
const TAB_RADIUS: u8 = 16;
/// `.sa-debugger-tabs li img { width: 1rem; height: 1rem; margin-right: 0.25rem }` —
/// style.css:90-96.
const TAB_ICON: f32 = 16.0;
const TAB_ICON_GAP: f32 = 4.0;

/// `.sa-debugger-compiler-warning { min-height: 32px; padding: 6px 12px; font-size: 12px;
/// line-height: 1.3 }` — style.css:105-123.
const WARNING_MIN_HEIGHT: f32 = 32.0;
const WARNING_PAD_X: f32 = 12.0;
const WARNING_PAD_Y: f32 = 6.0;
const WARNING_FONT_SIZE: f32 = 12.0;
const WARNING_LINE_HEIGHT: f32 = 15.6; // 12px * 1.3

/// `.sa-debugger-footer { padding: 8px 15px }` — style.css:134-142.
const FOOTER_PAD_X: f32 = 15.0;
const FOOTER_PAD_Y: f32 = 8.0;
/// `.sa-debugger-footer-buttons { gap: 10px }` — style.css:144-151.
const FOOTER_GAP: f32 = 10.0;
/// `.sa-debugger-footer-buttons [class*="card_shrink-expand-button"] { background-color: #29beb8;
/// border-radius: 4px; padding: 0.3rem 0.6rem; color: white; gap: 4px; font-size: 12px }` —
/// style.css:153-166 (0.3rem = 4.8px, 0.6rem = 9.6px). `:hover { background-color: #3aa8a4 }`.
const FOOTER_BUTTON_RADIUS: u8 = 4;
const FOOTER_BUTTON_PAD_X: f32 = 9.6;
const FOOTER_BUTTON_PAD_Y: f32 = 4.8;
const FOOTER_BUTTON_GAP: f32 = 4.0;
const FOOTER_BUTTON_FONT_SIZE: f32 = 12.0;
/// `.sa-debugger-footer-buttons img { width: 16px; height: 16px }` — style.css:172-175.
const FOOTER_BUTTON_ICON: f32 = 16.0;
const FOOTER_BUTTON_HOVER: Color32 = Color32::from_rgb(0x3A, 0xA8, 0xA4);

/// `.close-button.large { width: 1.75rem; height: 1.75rem; box-shadow: 0 0 0 2px
/// $ui-black-transparent }` — close-button/close-button.css:26-30; `.large .close-icon
/// { width: 0.75rem; height: 0.75rem }` — :44-52.
const CLOSE_SIZE: f32 = 28.0;
const CLOSE_ICON: f32 = 12.0;
/// `.sa-debugger-header-buttons [class*="modal_header-item-close"] { padding: 0 13px 0 0 }` —
/// style.css:101-103.
const CLOSE_PAD_RIGHT: f32 = 13.0;

/// `.sa-debugger-log { height: 20px; padding-left: 4px; border-bottom: 1px solid
/// var(--ui-black-transparent); font-family: monospace }`, with `font-size: 12px` and
/// `line-height: 1.2` from `.sa-debugger-log-inner` — style.css:216-260.
const LOG_ROW_HEIGHT: f32 = 20.0;
const LOG_FONT_SIZE: f32 = 12.0;
const LOG_PAD_LEFT: f32 = 4.0;
/// `.sa-debugger-log-repeats { background-color: #29beb8; color: white; border-radius: 100px;
/// padding: 1px 6px; margin-right: 4px }` — style.css:272-278.
const LOG_REPEAT_PAD_X: f32 = 6.0;
const LOG_REPEAT_PAD_Y: f32 = 1.0;
const LOG_REPEAT_GAP: f32 = 4.0;
/// `.sa-debugger-log-icon { width: 16px; height: 16px; margin-right: 4px }` — style.css:280-284.
const LOG_ICON: f32 = 16.0;
const LOG_ICON_GAP: f32 = 4.0;
/// `.sa-debugger-log-link { padding-left: 4px; margin-right: 4px }` — style.css:295-306.
const LOG_LINK_PAD: f32 = 4.0;
/// `.sa-debugger-log-empty { font-size: 20px; font-style: italic }` (also used by the Threads and
/// Timing placeholders through `LogView`) — style.css:229-237.
const LOG_EMPTY_FONT_SIZE: f32 = 20.0;

/// `.sa-debugger-thread-indent { width: calc(16px * var(--level)); margin-right: 4px }` —
/// style.css:329-332.
const THREAD_INDENT: f32 = 16.0;
/// `.sa-debugger-thread-target-name { font-weight: bold; margin-right: 8px }` — style.css:336.
const THREAD_NAME_GAP: f32 = 8.0;
/// `.sa-debugger-thread-running { background-color: rgba(255, 187, 0, 0.233) }` — style.css:340.
/// Premultiplied: 255*0.233 = 59, 187*0.233 = 44, 0.
const THREAD_RUNNING_BG: Color32 = Color32::from_rgba_premultiplied(59, 44, 0, 59);
/// `.sa-debugger-block-preview { padding: 1px 6px; margin-right: 4px }` — style.css:345-357.
const PREVIEW_PAD_X: f32 = 6.0;
const PREVIEW_PAD_Y: f32 = 1.0;

/// `.sa-performance-tab-content { padding: 15px }` — style.css:212-214.
const PERFORMANCE_PAD: f32 = 15.0;
/// `h2 { font-size: 1.5rem; font-weight: bold }` — css/typography.css:5-8 (24px), with the UA's
/// `0.83em` top/bottom margin (19.92px) and `normal` line-height (~27.6px for Helvetica).
const CHART_TITLE_SIZE: f32 = 24.0;
const CHART_TITLE_LINE: f32 = 27.6;
const CHART_TITLE_MARGIN: f32 = 19.92;
/// A Chart.js canvas without an explicit CSS height falls back to 150px
/// (`Chart.js` reads `canvas` `height=150`), inside `.sa-debugger-chart`.
const CHART_HEIGHT: f32 = 150.0;

/// `.sa-timing-timer > :first-child { width: 100px }` and `> span { width: 95px }` —
/// style.css:398-408.
const TIMING_LABEL_WIDTH: f32 = 100.0;
const TIMING_CELL_WIDTH: f32 = 95.0;
/// `.sa-timing-timer { padding-left: 4px; padding-top: 2px; padding-bottom: 2px }` —
/// style.css:359-372; the row is `line-height: normal` monospace 12px plus the 1px border.
const TIMING_ROW_HEIGHT: f32 = 20.0;

/// Chromium's `resize: auto` grip (`style.css:39`) is a bottom-right corner affordance.
const RESIZE_GRIP: f32 = 16.0;

/// The debugger's addon-block procedure codes, exactly as `web/addons/runtime.js` registers them
/// (`userscript.js:43-92` prefixes each name with two zero-width spaces so it cannot collide with a
/// user's custom block). `debugger/block-*` are the localized display names
/// (`addons-l10n/en.json`), which `api.js:527-538` swaps in while building the call block.
pub const ADDON_BLOCKS: &[(&str, &str, &str)] = &[
    (
        "\u{200B}\u{200B}breakpoint\u{200B}\u{200B}",
        "debugger/block-breakpoint",
        "breakpoint",
    ),
    (
        "\u{200B}\u{200B}log\u{200B}\u{200B} %s",
        "debugger/block-log",
        "log %s",
    ),
    (
        "\u{200B}\u{200B}warn\u{200B}\u{200B} %s",
        "debugger/block-warn",
        "warn %s",
    ),
    (
        "\u{200B}\u{200B}error\u{200B}\u{200B} %s",
        "debugger/block-error",
        "error %s",
    ),
    (
        "\u{200B}\u{200B}start timer\u{200B}\u{200B} %s",
        "debugger/block-start-timer",
        "start timer %s",
    ),
    (
        "\u{200B}\u{200B}stop timer\u{200B}\u{200B} %s",
        "debugger/block-stop-timer",
        "stop timer %s",
    ),
];

/// The localized display name for an addon block's procedure code, or `None` when `proccode` is a
/// user-defined custom block.
pub fn addon_block_display(proccode: &str) -> Option<&'static str> {
    ADDON_BLOCKS
        .iter()
        .find(|(code, _, _)| *code == proccode)
        .map(|(_, id, default)| rw_i18n::addon_msg_or(id, default))
}

/// Whether `proccode` names one of the debugger's addon blocks.
pub fn is_addon_block(proccode: &str) -> bool {
    ADDON_BLOCKS.iter().any(|(code, _, _)| *code == proccode)
}

/// The `sa-pause` hidden block (`userscript.js:43-47`); never shown in the palette but still a
/// valid procedure code.
pub const HIDDEN_PAUSE_BLOCK: &str = "sa-pause";

// ---------------------------------------------------------------------------------------------
// Icons
// ---------------------------------------------------------------------------------------------

macro_rules! icon {
    ($name:literal) => {
        egui::Image::from_bytes(
            concat!("bytes://addon-debugger/", $name, ".svg"),
            include_bytes!(concat!("../assets/debugger/", $name, ".svg")).as_slice(),
        )
    };
}

const TAB_LOGS_SVG: &[u8] = include_bytes!("../assets/debugger/logs.svg");
const TAB_THREADS_SVG: &[u8] = include_bytes!("../assets/debugger/threads.svg");
const TAB_PERFORMANCE_SVG: &[u8] = include_bytes!("../assets/debugger/performance.svg");
const TAB_TIMING_SVG: &[u8] = include_bytes!("../assets/debugger/timing.svg");

/// `addon.tab.recolorable()` rewrites the SVG's `#855cd6` to `--looks-secondary`
/// (`addons/api.js:678-697`, `lib/themes/guiHelpers.js:69-72`); the selected tab keeps that accent
/// while the others take `filter: brightness(0) invert(1)` (`style.css:90-99`).
fn recolor_icon(name: &str, source: &[u8], color: Color32) -> egui::ImageSource<'static> {
    let svg = core::str::from_utf8(source).unwrap_or_default();
    let rgb = format!("{:02x}{:02x}{:02x}", color.r(), color.g(), color.b());
    egui::ImageSource::Bytes {
        uri: format!("bytes://addon-debugger/{name}-{rgb}.svg").into(),
        bytes: egui::load::Bytes::Shared(
            svg.replace("#855cd6", &format!("#{rgb}"))
                .into_bytes()
                .into(),
        ),
    }
}

// ---------------------------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum DebuggerTab {
    #[default]
    Logs,
    Threads,
    Performance,
    Timing,
}

/// Sort key of the Timing table (`createTimingTab.js:274-339`;
/// `ui-components/tableHeader.js:26-32` maps a header to a key:
/// `timing-label: idx, timing-total-time: totalTime, timing-average-time: avgTime,
///  timing-percent-time: totalTime, timing-call-count: callCount`).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum TimingSort {
    #[default]
    Idx,
    TotalTime,
    AvgTime,
    CallCount,
}

impl TimingSort {
    pub(crate) fn label(self) -> &'static str {
        match self {
            Self::Idx => "timing-label",
            Self::TotalTime => "timing-total-time",
            Self::AvgTime => "timing-average-time",
            Self::CallCount => "timing-call-count",
        }
    }
}

/// The block-scope `config` object plus the transients the Rust port keeps between frames
/// (`createTimingTab.js:268-288`).
#[derive(Debug)]
pub struct TimingState {
    pub sort: TimingSort,
    pub descending: bool,
    pub is_profiling: bool,
    pub show_heatmap: bool,
    /// `config.currentHeatmapMax`, driven by the heatmap slider (`createTimingTab.js:133-152`).
    pub heatmap_max: f32,
    /// The `(min, max)` percentage scale published per frame for the workspace heatmap
    /// (`HeatmapManager.js:60-73`).
    pub heatmap_range: Option<(f64, f64)>,
}

impl Default for TimingState {
    fn default() -> Self {
        Self {
            // `{ sortHeader: null, sortDirection: "descending", currentHeatmapMax: 1.0 }`
            // (createTimingTab.js:272-274).
            sort: TimingSort::Idx,
            descending: true,
            is_profiling: false,
            show_heatmap: false,
            heatmap_max: 1.0,
            heatmap_range: None,
        }
    }
}

/// `left`/`top` plus the CSS box size (`style.css:31-42`), remembered after a drag or resize.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Geometry {
    pub position: egui::Pos2,
    pub size: Vec2,
}

impl Default for Geometry {
    fn default() -> Self {
        // `moveInterface(0, 0)` (`userscript.js:213`) initialises the box at the page origin and
        // clamps it inside the viewport.
        Self {
            position: egui::Pos2::ZERO,
            size: DEFAULT_SIZE,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum FooterButton {
    Unpause,
    Step,
    ExportLogs,
    ClearLogs,
    ExportTiming,
    ClearTiming,
    Profiling,
    Heatmap,
}

impl FooterButton {
    fn message(self) -> (&'static str, &'static str) {
        match self {
            // `userscript.js:261-264` (`msg("unpause")`).
            Self::Unpause => ("debugger/unpause", "Resume"),
            // `threads.js:223-227` (`msg("step")`).
            Self::Step => ("debugger/step", "Step"),
            // `logs.js:87-91` (`msg("export")`).
            Self::ExportLogs => ("debugger/export", "Export"),
            // `logs.js:119-122` (`msg("clear")`).
            Self::ClearLogs => ("debugger/clear", "Clear"),
            // `createTimingTab.js:209-213`.
            Self::ExportTiming => ("debugger/export", "Export"),
            // `createTimingTab.js:254-258`.
            Self::ClearTiming => ("debugger/clear", "Clear"),
            // `createTimingTab.js:42-46`.
            Self::Profiling => ("debugger/timing-profiling", "Profiling"),
            // `createTimingTab.js:77-81`.
            Self::Heatmap => ("debugger/timing-heatmap", "Heatmap"),
        }
    }

    fn icon(self) -> Option<egui::Image<'static>> {
        match self {
            Self::Unpause => Some(icon!("play")),
            Self::Step => Some(icon!("step")),
            Self::ExportLogs | Self::ExportTiming => Some(icon!("download-white")),
            Self::ClearLogs | Self::ClearTiming => Some(icon!("delete")),
            Self::Profiling | Self::Heatmap => None,
        }
    }

    fn hover_text(self) -> Option<&'static str> {
        match self {
            // `threads.js:223-227` (`description: msg("step-desc")`).
            Self::Step => Some(rw_i18n::addon_msg_or(
                "debugger/step-desc",
                "Executes one block.",
            )),
            // `logs.js:87-91` (`description: msg("export-desc")`).
            Self::ExportLogs => Some(rw_i18n::addon_msg_or(
                "debugger/export-desc",
                "Click while holding Shift to customize export format.",
            )),
            _ => None,
        }
    }
}

/// Which footer buttons the reference shows (`userscript.js:606-648`): the unpause container while
/// paused, then the active tab's own `buttons`.
fn footer_buttons(tab: DebuggerTab, paused: bool) -> Vec<FooterButton> {
    let mut buttons = Vec::new();
    if paused {
        buttons.push(FooterButton::Unpause);
    }
    match tab {
        // `logs.js:182-190` (`buttons: [exportButton, trashButton]`).
        DebuggerTab::Logs => {
            buttons.push(FooterButton::ExportLogs);
            buttons.push(FooterButton::ClearLogs);
        }
        // `threads.js:274-280` (`buttons: [stepButton]`; `display: none` while not paused,
        // `threads.js:232-237`).
        DebuggerTab::Threads => {
            if paused {
                buttons.push(FooterButton::Step);
            }
        }
        // `performance.js:241-247` (`buttons: []`).
        DebuggerTab::Performance => {}
        // `createTimingTab.js:427-439` (`buttons: [export, clear, lineByLine, heatmap]`).
        DebuggerTab::Timing => {
            buttons.push(FooterButton::ExportTiming);
            buttons.push(FooterButton::ClearTiming);
            buttons.push(FooterButton::Profiling);
            buttons.push(FooterButton::Heatmap);
        }
    }
    buttons
}

/// What the caller should do after the frame: navigate somewhere, send a VM command, or update its
/// own window flags.
#[derive(Clone, Debug, Default)]
pub struct DebuggerAction {
    pub location: Option<crate::blocks::Location>,
    pub invoke: Option<&'static str>,
    pub close: bool,
    pub open_settings: bool,
}

/// Everything the window renders, borrowed from the runtime payload so `show` takes no `Addons`.
pub struct DebuggerInput<'a> {
    pub paused: bool,
    pub compiler_enabled: bool,
    pub logs: &'a [DebuggerEntry],
    pub threads: &'a [DebuggerThread],
    pub perf_fps: &'a [f32],
    pub perf_clones: &'a [f32],
    pub max_fps: f32,
    pub max_clones: f32,
    pub timers: &'a [DebuggerTimer],
    pub fancy_graphs: bool,
    pub show_ratio: bool,
    pub profiling_available: bool,
}

// ---------------------------------------------------------------------------------------------
// Theme colours
// ---------------------------------------------------------------------------------------------

struct Colors {
    /// `var(--ui-modal-background)` / `var(--ui-modal-foreground)` — modal/modal.css:9-10.
    background: Color32,
    foreground: Color32,
    /// `var(--ui-black-transparent)` — gui/light.js:19, gui/dark.js:16.
    black_transparent: Color32,
    /// `var(--ui-tertiary)`, the card border — gui/light.js:6.
    tertiary: Color32,
    /// `var(--looks-secondary)` — the selected tab, log links and active timing headers.
    accent: Color32,
    /// `var(--link-color)` — the compiler warning (`style.css:125-128`).
    link: Color32,
}

fn colors(theme: &Theme) -> Colors {
    Colors {
        background: theme.ui_modal_background,
        foreground: theme.ui_modal_foreground,
        black_transparent: theme.ui_black_transparent,
        tertiary: theme.ui_tertiary,
        accent: theme.looks_secondary,
        link: theme.link_color,
    }
}

/// `.sa-debugger-log[data-type="warn"] { border-color: hsl(38deg 100% 80%); color: hsl(38deg 100%
/// 18%); background-color: hsl(38deg 100% 95%) }` — style.css:261-265.
fn warn_colors() -> (Color32, Color32, Color32) {
    (
        Color32::from_rgb(0xFF, 0xE0, 0x99),
        Color32::from_rgb(0x5C, 0x3D, 0x00),
        Color32::from_rgb(0xFF, 0xF5, 0xE6),
    )
}

/// `.sa-debugger-log[data-type="error"] { border-color: hsl(20deg 100% 85%); color: hsl(20deg
/// 100% 45%); background-color: hsl(20deg 100% 95%) }` — style.css:266-270.
fn error_colors() -> (Color32, Color32, Color32) {
    (
        Color32::from_rgb(0xFF, 0xC2, 0xB3),
        Color32::from_rgb(0xE6, 0x58, 0x00),
        Color32::from_rgb(0xFF, 0xF0, 0xE6),
    )
}

fn log_palette(kind: &str) -> Option<(Color32, Color32, Color32)> {
    match kind {
        "warn" => Some(warn_colors()),
        "error" => Some(error_colors()),
        _ => None,
    }
}

// ---------------------------------------------------------------------------------------------
// Window
// ---------------------------------------------------------------------------------------------

/// The monospace run the addon uses for log rows and the compiler warning
/// (`.sa-debugger-log { font-family: monospace }`, `style.css:259`;
/// `.sa-debugger-compiler-warning { font-family: monospace }`, `style.css:120`).
fn mono(size: f32) -> TextStyle {
    TextStyle::new(Font::Monospace, size)
}

fn gui(size: f32) -> TextStyle {
    TextStyle::gui(size)
}

/// `#rrggbb` (as sent by the preview payload) → [`Color32`].
fn parse_hex_color(value: &str) -> Option<Color32> {
    let hex = value.trim().trim_start_matches('#');
    if hex.len() != 6 {
        return None;
    }
    let r = u8::from_str_radix(&hex[0..2], 16).ok()?;
    let g = u8::from_str_radix(&hex[2..4], 16).ok()?;
    let b = u8::from_str_radix(&hex[4..6], 16).ok()?;
    Some(Color32::from_rgb(r, g, b))
}

/// Paint the debugger window. Returns the caller's follow-up action, if any.
#[allow(clippy::too_many_arguments)]
pub fn show(
    ctx: &egui::Context,
    theme: &Theme,
    geometry: &mut Geometry,
    tab: &mut DebuggerTab,
    timing: &mut TimingState,
    input: &DebuggerInput<'_>,
) -> Option<DebuggerAction> {
    let palette = colors(theme);
    let viewport = ctx.content_rect();
    let mut action = DebuggerAction::default();

    // `moveInterface` (`userscript.js:188-197`) clamps the box to the viewport; the CSS keeps it
    // at or above 300x200 (`style.css:40-41`).
    geometry.size.x = geometry
        .size
        .x
        .clamp(MIN_SIZE.x, viewport.width().max(MIN_SIZE.x));
    geometry.size.y = geometry
        .size
        .y
        .clamp(MIN_SIZE.y, viewport.height().max(MIN_SIZE.y));
    geometry.position.x = geometry
        .position
        .x
        .clamp(0.0, (viewport.width() - geometry.size.x).max(0.0));
    geometry.position.y = geometry
        .position
        .y
        .clamp(0.0, (viewport.height() - geometry.size.y).max(0.0));

    let rect = Rect::from_min_size(geometry.position, geometry.size);
    let id = Id::unique("sa-debugger-interface");

    egui::Area::new(id)
        .order(egui::Order::Foreground)
        .fixed_pos(rect.min)
        .constrain(false)
        .show(ctx, |ui| {
            ui.set_min_size(rect.size());
            ui.set_max_size(rect.size());
            ui.spacing_mut().item_spacing = Vec2::ZERO;

            // `.card` — cards/card.css:82-88.
            ui.painter()
                .add(CARD_SHADOW.as_shape(rect, CornerRadius::same(CARD_RADIUS)));
            ui.painter().rect(
                rect,
                CornerRadius::same(CARD_RADIUS),
                palette.background,
                Stroke::new(CARD_BORDER, palette.tertiary),
                StrokeKind::Inside,
            );

            let inner = rect.shrink(CARD_BORDER);
            // The header is the window's drag handle (`userscript.js:205-206`
            // `interfaceHeader.addEventListener("pointerdown", handleStartDrag)`). Registered
            // before the tab pills so a press on a pill still becomes a tab click; egui gives the
            // later-registered widget the hit.
            let header_height = TABS_PAD_Y * 2.0 + TAB_ICON + TAB_PAD_Y_EM * TAB_FONT_SIZE * 2.0;
            let header_rect =
                Rect::from_min_size(rect.min, vec2(rect.width(), header_height));
            let header_resp = ui.interact(
                header_rect,
                id.with("header-drag"),
                Sense::click_and_drag(),
            );
            if header_resp.dragged() {
                geometry.position += ui.input(|i| i.pointer.delta());
                ui.ctx().set_cursor_icon(CursorIcon::Grabbing);
            } else if header_resp.hovered() {
                ui.ctx().set_cursor_icon(CursorIcon::Grab);
            }
            let mut content = ui.new_child(
                egui::UiBuilder::new()
                    .max_rect(inner)
                    .layout(Layout::top_down(Align::Min)),
            );
            content.set_clip_rect(inner.intersect(content.clip_rect()));
            content.spacing_mut().item_spacing = Vec2::ZERO;

            let header = header(
                &mut content,
                &palette,
                tab,
                &mut action,
            );
            let warning_height = if input.compiler_enabled && *tab != DebuggerTab::Timing {
                WARNING_MIN_HEIGHT
            } else {
                0.0
            };
            let footer = footer_height(*tab, input.paused);
            let body_top = header.bottom() + warning_height;
            let body_bottom = (inner.bottom() - footer).max(body_top);
            if warning_height > 0.0 {
                let warning_rect = Rect::from_min_size(
                    pos2(inner.left(), header.bottom()),
                    vec2(inner.width(), warning_height),
                );
                if compiler_warning(&mut content, &palette, warning_rect) {
                    action.open_settings = true;
                }
            }

            let body_rect = Rect::from_min_max(
                pos2(inner.left(), body_top),
                pos2(inner.right(), body_bottom),
            );
            if body_rect.is_positive() {
                let mut body = ui.new_child(
                    egui::UiBuilder::new()
                        .max_rect(body_rect)
                        .layout(Layout::top_down(Align::Min)),
                );
                body.set_clip_rect(body_rect.intersect(body.clip_rect()));
                body.spacing_mut().item_spacing = Vec2::ZERO;
                match *tab {
                    DebuggerTab::Logs => {
                        logs_body(&mut body, &palette, input.logs, &mut action);
                    }
                    DebuggerTab::Threads => {
                        threads_body(&mut body, &palette, input.threads, &mut action);
                    }
                    DebuggerTab::Performance => {
                        performance_body(&mut body, &palette, input);
                    }
                    DebuggerTab::Timing => {
                        timing_body(&mut body, theme, &palette, timing, input, &mut action);
                    }
                }
            }

            if footer > 0.0 {
                let footer_rect = Rect::from_min_max(
                    pos2(inner.left(), inner.bottom() - footer),
                    inner.max,
                );
                footer_bar(
                    &mut content,
                    &palette,
                    footer_rect,
                    *tab,
                    input,
                    &mut action,
                );
            }

            // `resize: auto` (`style.css:39`): bottom-right corner grip.
            let grip = Rect::from_min_max(
                pos2(rect.right() - RESIZE_GRIP, rect.bottom() - RESIZE_GRIP),
                rect.max,
            );
            let grip_resp = ui.interact(grip, id.with("resize"), Sense::drag());
            if grip_resp.hovered() || grip_resp.dragged() {
                ui.ctx().set_cursor_icon(CursorIcon::ResizeNwSe);
            }
            if grip_resp.dragged() {
                geometry.size += ui.input(|i| i.pointer.delta());
            }
            for i in 0..3 {
                let offset = 3.0 + i as f32 * 4.0;
                ui.painter().line_segment(
                    [
                        pos2(rect.right() - offset, rect.bottom() - 1.0),
                        pos2(rect.right() - 1.0, rect.bottom() - offset),
                    ],
                    Stroke::new(1.0, palette.black_transparent),
                );
            }
        });

    rw_theme::register_foreground_popup(ctx, rect);
    let relevant = action.location.is_some()
        || action.invoke.is_some()
        || action.close
        || action.open_settings;
    relevant.then_some(action)
}

/// `.header-buttons { width: 100%; display: flex; justify-content: space-between; align-items:
/// center }` — cards/card.css:100-108, as tall as the tab pills plus their 8px padding.
fn header(ui: &mut Ui, palette: &Colors, tab: &mut DebuggerTab, action: &mut DebuggerAction) -> Rect {
    let width = ui.available_width();
    let pill_height = TAB_ICON + TAB_PAD_Y_EM * TAB_FONT_SIZE * 2.0;
    let height = TABS_PAD_Y * 2.0 + pill_height;
    let (rect, _) = ui.allocate_exact_size(vec2(width, height), Sense::hover());
    ui.painter().rect_filled(rect, 0.0, HEADER_BACKGROUND);
    // `border-bottom: 1px solid $extensions-tertiary` (`#3aa8a4` via style.css:44-47).
    ui.painter().line_segment(
        [rect.left_bottom(), rect.right_bottom()],
        Stroke::new(HEADER_BORDER_WIDTH, HEADER_BORDER),
    );

    let label_style = gui(TAB_FONT_SIZE).bold();
    let tabs: [(DebuggerTab, &str, &str, &[u8]); 4] = [
        (
            DebuggerTab::Logs,
            // `logs.js:7-10` (`msg("tab-logs")`).
            rw_i18n::addon_msg_or("debugger/tab-logs", "Logs"),
            "logs",
            TAB_LOGS_SVG,
        ),
        (
            DebuggerTab::Threads,
            // `threads.js:14-17` (`msg("tab-threads")`).
            rw_i18n::addon_msg_or("debugger/tab-threads", "Threads"),
            "threads",
            TAB_THREADS_SVG,
        ),
        (
            DebuggerTab::Performance,
            // `performance.js:36-39` (`msg("tab-performance")`).
            rw_i18n::addon_msg_or("debugger/tab-performance", "Performance"),
            "performance",
            TAB_PERFORMANCE_SVG,
        ),
        (
            DebuggerTab::Timing,
            // `createTimingTab.js:422-425` (`msg("tab-timing")`).
            rw_i18n::addon_msg_or("debugger/tab-timing", "Timing"),
            "timing",
            TAB_TIMING_SVG,
        ),
    ];
    let mut x = rect.left() + TABS_PAD_X;
    for (kind, title, name, svg) in tabs {
        let pad_x = TAB_PAD_X_EM * TAB_FONT_SIZE;
        let text_w = text::measure_width(ui.ctx(), title, label_style);
        let pill = Rect::from_min_size(
            pos2(x, rect.center().y - pill_height / 2.0),
            vec2(pad_x * 2.0 + TAB_ICON + TAB_ICON_GAP + text_w, pill_height),
        );
        let selected = *tab == kind;
        let resp = ui
            .interact(pill, ui.scope_id().with(("debugger-tab", name)), Sense::click())
            .on_hover_cursor(CursorIcon::PointingHand);
        if selected {
            // `.sa-debugger-tabs li.sa-debugger-tab-selected { background-color:
            // var(--ui-modal-background); border-color: rgba(0, 0, 0, 0.25) }` — style.css:83-89.
            ui.painter().rect(
                pill,
                TAB_RADIUS,
                palette.background,
                Stroke::new(1.0, Color32::from_black_alpha(64)),
                StrokeKind::Inside,
            );
        } else {
            // `.sa-debugger-tabs li { background-color: rgba(0, 0, 0, 0.1); border: 1px solid
            // rgba(0, 0, 0, 0.15) }`; `:hover { background-color: rgba(0, 0, 0, 0.15) }` —
            // style.css:68-82.
            let fill = if resp.hovered() {
                Color32::from_black_alpha(38)
            } else {
                Color32::from_black_alpha(26)
            };
            ui.painter().rect(
                pill,
                TAB_RADIUS,
                fill,
                Stroke::new(1.0, Color32::from_black_alpha(38)),
                StrokeKind::Inside,
            );
        }
        let icon_rect = Rect::from_min_size(
            pos2(pill.left() + pad_x, pill.center().y - TAB_ICON / 2.0),
            Vec2::splat(TAB_ICON),
        );
        let tint = if selected { palette.accent } else { Color32::WHITE };
        egui::Image::new(recolor_icon(name, svg, tint)).paint_at(ui, icon_rect);
        let layout = text::layout(ui.ctx(), title, label_style, Overflow::Visible);
        layout.paint(
            ui.painter(),
            pos2(
                icon_rect.right() + TAB_ICON_GAP,
                pill.center().y - layout.size.y / 2.0,
            ),
            if selected { palette.accent } else { Color32::WHITE },
        );
        if resp.clicked() {
            *tab = kind;
        }
        x = pill.right() + TABS_GAP;
    }

    // `.sa-debugger-header-buttons [class*="modal_header-item-close"] { padding: 0 13px 0 0 }` —
    // style.css:101-103; the 28px `.close-button.large` — close-button.css:26-30.
    let close_center = pos2(
        rect.right() - CLOSE_PAD_RIGHT - CLOSE_SIZE / 2.0,
        rect.center().y,
    );
    let close_rect = Rect::from_center_size(close_center, Vec2::splat(CLOSE_SIZE));
    let close_resp = ui
        .interact(close_rect, ui.scope_id().with("debugger-close"), Sense::click())
        .on_hover_cursor(CursorIcon::PointingHand)
        // `userscript.js:285` (`title: msg("close")`).
        .on_hover_text(rw_i18n::addon_msg_or("debugger/close", "Close"));
    if close_resp.hovered() {
        // `.close-button.large:hover { transform: scale(1.1, 1.1); box-shadow: 0 0 0 4px
        // $ui-black-transparent }` — close-button.css:20-24.
        ui.painter().circle_stroke(
            close_center,
            CLOSE_SIZE / 2.0 + 2.0,
            Stroke::new(4.0, palette.black_transparent),
        );
    }
    ui.painter()
        .circle_filled(close_center, CLOSE_SIZE / 2.0, palette.black_transparent);
    // `close-button_close-icon { transform: rotate(45deg) }` on a plus glyph draws the X
    // (close-button.css:44-52); `.large` is 0.75rem wide.
    let half = CLOSE_ICON / 2.0;
    let arm = Stroke::new(1.5, Color32::WHITE);
    ui.painter().line_segment(
        [
            close_center + vec2(-half, -half),
            close_center + vec2(half, half),
        ],
        arm,
    );
    ui.painter().line_segment(
        [
            close_center + vec2(-half, half),
            close_center + vec2(half, -half),
        ],
        arm,
    );
    if close_resp.clicked() {
        action.close = true;
    }

    rect
}

/// `.sa-debugger-compiler-warning` — style.css:105-131: monospace 12px, `var(--link-color)` on
/// `var(--ui-modal-background)`, centred, `1px solid var(--ui-black-transparent)` bottom border.
/// Clicking it opens the editor's settings modal (`userscript.js:142-148`). Returns `true` when
/// clicked.
fn compiler_warning(ui: &mut Ui, palette: &Colors, rect: Rect) -> bool {
    ui.painter().rect_filled(rect, 0.0, palette.background);
    ui.painter().line_segment(
        [rect.left_bottom(), rect.right_bottom()],
        Stroke::new(1.0, palette.black_transparent),
    );
    // The reference string is untranslated (`userscript.js:150-151` TODO: translate).
    let label = "The debugger works best when the compiler is disabled.";
    let style = mono(WARNING_FONT_SIZE).line_height(WARNING_LINE_HEIGHT);
    let layout = text::layout(
        ui.ctx(),
        label,
        style,
        Overflow::Wrap((rect.width() - WARNING_PAD_X * 2.0).max(1.0)),
    );
    layout.paint(
        ui.painter(),
        pos2(
            rect.center().x - layout.size.x / 2.0,
            rect.top() + WARNING_PAD_Y,
        ),
        palette.link,
    );
    ui.interact(
        rect,
        ui.scope_id().with("debugger-compiler-warning"),
        Sense::click(),
    )
    .on_hover_cursor(CursorIcon::PointingHand)
    .clicked()
}

/// `.sa-debugger-footer-buttons [class*="card_shrink-expand-button"]` line box: a 16px icon or a
/// 12px run plus `padding: 0.3rem 0.6rem` (style.css:153-166).
const FOOTER_BUTTON_HEIGHT: f32 = 16.0 + FOOTER_BUTTON_PAD_Y * 2.0;

/// The footer is `display: none` when every button is hidden (`userscript.js:606-616`).
fn footer_height(tab: DebuggerTab, paused: bool) -> f32 {
    if footer_buttons(tab, paused).is_empty() {
        0.0
    } else {
        1.0 + FOOTER_PAD_Y * 2.0 + FOOTER_BUTTON_HEIGHT
    }
}

fn footer_bar(
    ui: &mut Ui,
    palette: &Colors,
    rect: Rect,
    tab: DebuggerTab,
    input: &DebuggerInput<'_>,
    action: &mut DebuggerAction,
) {
    ui.painter().rect_filled(rect, 0.0, palette.background);
    // `border-top: 1px solid var(--editorDarkMode-border, rgba(0, 0, 0, 0.15))` —
    // style.css:134-142.
    ui.painter().line_segment(
        [rect.left_top(), rect.right_top()],
        Stroke::new(1.0, palette.black_transparent),
    );
    let buttons = footer_buttons(tab, input.paused);
    let style = gui(FOOTER_BUTTON_FONT_SIZE).bold();
    let items: Vec<(FooterButton, String, f32)> = buttons
        .iter()
        .map(|button| {
            let (id, default) = button.message();
            let label = rw_i18n::addon_msg_or(id, default);
            let text_w = text::measure_width(ui.ctx(), label, style);
            let icon_w = if button.icon().is_some() {
                FOOTER_BUTTON_ICON + FOOTER_BUTTON_GAP
            } else {
                0.0
            };
            (
                *button,
                label.to_owned(),
                FOOTER_BUTTON_PAD_X * 2.0 + icon_w + text_w,
            )
        })
        .collect();
    let total: f32 = items.iter().map(|(_, _, w)| *w).sum::<f32>()
        + FOOTER_GAP * items.len().saturating_sub(1) as f32;
    let mut x = rect.center().x - total / 2.0;
    let y = rect.top() + (rect.height() - FOOTER_BUTTON_HEIGHT) / 2.0;
    for (index, (button, label, width)) in items.into_iter().enumerate() {
        let enabled = match button {
            // `updateTimingAvailability` (`createTimingTab.js:358-367`) greys the button out.
            FooterButton::Profiling => input.profiling_available,
            // `createExportButton` returns early on an empty table (`createTimingTab.js:215-216`);
            // upstream never disables the element, so this only guards the click.
            FooterButton::ExportTiming => !input.timers.is_empty(),
            _ => true,
        };
        let pill = Rect::from_min_size(pos2(x, y), vec2(width, FOOTER_BUTTON_HEIGHT));
        let mut resp = ui
            .interact(
                pill,
                ui.scope_id().with(("debugger-footer", index)),
                Sense::click(),
            )
            .on_hover_cursor(if enabled {
                CursorIcon::PointingHand
            } else {
                CursorIcon::NotAllowed
            });
        if let Some(hover) = button.hover_text() {
            resp = resp.on_hover_text(hover);
        }
        let fill = if resp.hovered() && enabled {
            FOOTER_BUTTON_HOVER
        } else {
            HEADER_BACKGROUND
        };
        ui.painter()
            .rect_filled(pill, FOOTER_BUTTON_RADIUS, fill);
        // `.sa-debugger-unpause-container:not(:last-child) { border-right: 1px solid
        // var(--editorDarkMode-border, rgba(0, 0, 0, 0.15)); padding-right: 10px }` —
        // style.css:182-185.
        if button == FooterButton::Unpause && index + 1 < footer_buttons(tab, input.paused).len() {
            let divider = x + width + FOOTER_GAP / 2.0;
            ui.painter().line_segment(
                [
                    pos2(divider, pill.top()),
                    pos2(divider, pill.bottom()),
                ],
                Stroke::new(1.0, palette.black_transparent),
            );
        }
        let mut icon_x = pill.left() + FOOTER_BUTTON_PAD_X;
        if let Some(image) = button.icon() {
            image
                .tint(if enabled {
                    Color32::WHITE
                } else {
                    Color32::from_white_alpha(180)
                })
                .paint_at(
                    ui,
                    Rect::from_min_size(
                        pos2(icon_x, pill.center().y - FOOTER_BUTTON_ICON / 2.0),
                        Vec2::splat(FOOTER_BUTTON_ICON),
                    ),
                );
            icon_x += FOOTER_BUTTON_ICON + FOOTER_BUTTON_GAP;
        }
        let layout = text::layout(ui.ctx(), &label, style, Overflow::Visible);
        layout.paint(
            ui.painter(),
            pos2(icon_x, pill.center().y - layout.size.y / 2.0),
            if enabled {
                Color32::WHITE
            } else {
                Color32::from_white_alpha(180)
            },
        );
        if resp.clicked() && enabled {
            action.invoke = Some(match button {
                FooterButton::Unpause => "togglePause",
                FooterButton::Step => "singleStep",
                FooterButton::ExportLogs => "exportDebuggerLogs",
                FooterButton::ClearLogs => "clearDebugger",
                FooterButton::ExportTiming => "exportDebuggerTiming",
                FooterButton::ClearTiming => "clearDebuggerTimers",
                FooterButton::Profiling => "toggleTimingProfiling",
                FooterButton::Heatmap => "toggleDebuggerHeatmap",
            });
        }
        x += width + FOOTER_GAP;
    }
}

// ---------------------------------------------------------------------------------------------
// Logs tab — `logs.js` + `log-view.js`
// ---------------------------------------------------------------------------------------------

/// `.sa-debugger-log-empty { display: flex; align-items: center; justify-content: center; width:
/// 100%; height: 100%; font-size: 20px; font-style: italic }` — style.css:229-237.
fn empty_placeholder(ui: &mut Ui, palette: &Colors, rect: Rect, text: &str) {
    let layout = text::layout(
        ui.ctx(),
        text,
        gui(LOG_EMPTY_FONT_SIZE).italic(),
        Overflow::Visible,
    );
    layout.paint(
        ui.painter(),
        pos2(
            rect.center().x - layout.size.x / 2.0,
            rect.center().y - layout.size.y / 2.0,
        ),
        palette.foreground,
    );
}

fn logs_body(ui: &mut Ui, palette: &Colors, logs: &[DebuggerEntry], action: &mut DebuggerAction) {
    let outer = ui.available_rect_before_wrap();
    if logs.is_empty() {
        // `logs.js:13` (`msg("no-logs")`).
        empty_placeholder(
            ui,
            palette,
            outer,
            rw_i18n::addon_msg_or("debugger/no-logs", "There are no logs to display."),
        );
        return;
    }
    let mut list = ui.new_child(
        egui::UiBuilder::new()
            .max_rect(outer)
            .layout(Layout::top_down(Align::Min)),
    );
    list.set_clip_rect(outer.intersect(list.clip_rect()));
    list.spacing_mut().item_spacing = Vec2::ZERO;
    egui::ScrollArea::vertical()
        .id_salt("debugger_logs_scroll")
        .auto_shrink([false, false])
        // `_queueScrollToEnd` keeps the newest row in view while the user has not scrolled up
        // (`log-view.js:155-167`).
        .stick_to_bottom(true)
        .show_rows(&mut list, LOG_ROW_HEIGHT, logs.len(), |ui, range| {
            ui.spacing_mut().item_spacing = Vec2::ZERO;
            for index in range {
                if let Some(entry) = logs.get(index) {
                    log_row(ui, palette, entry, action);
                }
            }
        });
}

fn log_row(ui: &mut Ui, palette: &Colors, entry: &DebuggerEntry, action: &mut DebuggerAction) {
    let (rect, _) = ui.allocate_exact_size(
        vec2(ui.available_width().max(1.0), LOG_ROW_HEIGHT),
        Sense::hover(),
    );
    if !ui.is_rect_visible(rect) {
        return;
    }
    let row = log_palette(&entry.kind);
    if let Some((_, _, background)) = row {
        ui.painter().rect_filled(rect, 0.0, background);
    }
    // `.sa-debugger-log { border-bottom: 1px solid var(--ui-black-transparent) }`, recoloured per
    // type (`style.css:257-270`).
    ui.painter().line_segment(
        [rect.left_bottom(), rect.right_bottom()],
        Stroke::new(1.0, row.map_or(palette.black_transparent, |(border, _, _)| border)),
    );

    let mut x = rect.left() + LOG_PAD_LEFT;
    // `.sa-debugger-log-icon` (`style.css:280-293`): a 16px box that `[data-type]` fills with the
    // warning / error glyph; `title` names them (`logs.js:35-40`).
    let icon_rect = Rect::from_min_size(
        pos2(x, rect.center().y - LOG_ICON / 2.0),
        Vec2::splat(LOG_ICON),
    );
    match entry.kind.as_str() {
        "warn" => {
            icon!("warning").paint_at(ui, icon_rect);
        }
        "error" => {
            icon!("error").paint_at(ui, icon_rect);
        }
        _ => {}
    }
    x += LOG_ICON + LOG_ICON_GAP;

    let style = mono(LOG_FONT_SIZE);
    // `.sa-debugger-log-repeats` — style.css:272-278, written only when `row.count > 1`
    // (`logs.js:79-85`).
    if entry.count > 1 {
        let label = entry.count.to_string();
        let text_w = text::measure_width(ui.ctx(), &label, style);
        let pill_w = text_w + LOG_REPEAT_PAD_X * 2.0;
        let pill_h = LOG_FONT_SIZE + LOG_REPEAT_PAD_Y * 2.0;
        let pill = Rect::from_min_size(
            pos2(x, rect.center().y - pill_h / 2.0),
            vec2(pill_w, pill_h),
        );
        ui.painter().rect_filled(
            pill,
            100.0,
            Color32::from_rgb(0x29, 0xBE, 0xB8),
        );
        let layout = text::layout(ui.ctx(), &label, style, Overflow::Visible);
        layout.paint(
            ui.painter(),
            pos2(
                pill.center().x - layout.size.x / 2.0,
                pill.center().y - layout.size.y / 2.0,
            ),
            Color32::WHITE,
        );
        x += pill_w + LOG_REPEAT_GAP;
    }

    // `.sa-debugger-log-link { float: right; text-align: right; padding-left: 4px; margin-right:
    // 4px; margin-left: auto }` — style.css:295-306, so the link is laid out first.
    let link_name = (!entry.target_name.is_empty() && !entry.target.is_empty())
        .then_some(entry.target_name.as_str());
    let link_width = link_name.map_or(0.0, |name| {
        text::measure_width(ui.ctx(), name, style) + LOG_LINK_PAD * 2.0 + LOG_LINK_PAD
    });
    let link_rect = Rect::from_min_size(
        pos2(rect.right() - link_width, rect.top()),
        vec2(link_width, rect.height()),
    );
    let text_right = (link_rect.left() - LOG_LINK_PAD).max(x);

    // `.sa-debugger-log-text { overflow: hidden; text-overflow: ellipsis; white-space: pre }`;
    // empty messages become `msg("empty-string")` in italics (`logs.js:58-67`,
    // `style.css:317-327`), and internal rows are italic too
    // (`.sa-debugger-log-internal .sa-debugger-log-text { font-style: italic }`).
    let mut text_style = style;
    let empty = entry.message.is_empty();
    let label = if empty {
        rw_i18n::addon_msg_or("debugger/empty-string", "(empty string)")
    } else {
        entry.message.as_str()
    };
    if empty || entry.internal {
        text_style = text_style.italic();
    }
    let layout = text::layout(
        ui.ctx(),
        label,
        text_style,
        Overflow::Ellipsis((text_right - x).max(0.0)),
    );
    layout.paint(
        ui.painter(),
        pos2(x, rect.center().y - layout.size.y / 2.0),
        row.map_or(palette.foreground, |(_, text, _)| text),
    );

    if let Some(name) = link_name {
        let resp = ui
            .interact(
                link_rect,
                ui.scope_id().with(("debugger-log-link", name)),
                Sense::click(),
            )
            .on_hover_cursor(CursorIcon::PointingHand);
        // `.sa-debugger-log-link { opacity: 0.5; text-decoration: underline }` and
        // `:hover { color: var(--looks-secondary); opacity: 1 }` — style.css:295-315.
        let base = row.map_or(palette.foreground, |(_, text, _)| text);
        let color = if resp.hovered() {
            palette.accent
        } else {
            base.gamma_multiply(0.5)
        };
        let layout = text::layout(ui.ctx(), name, style, Overflow::Visible);
        let pos = pos2(
            link_rect.right() - LOG_LINK_PAD * 1.5 - layout.size.x,
            rect.center().y - layout.size.y / 2.0,
        );
        layout.paint(ui.painter(), pos, color);
        let underline_y = pos.y + layout.size.y - 1.0;
        ui.painter().line_segment(
            [
                pos2(pos.x, underline_y),
                pos2(pos.x + layout.size.x, underline_y),
            ],
            Stroke::new(1.0, color),
        );
        if resp.clicked() {
            action.location = Some(crate::blocks::Location::Block {
                target: entry.target.clone(),
                block: entry.block.clone(),
            });
        }
    }
}

// ---------------------------------------------------------------------------------------------
// Threads tab — `threads.js`
// ---------------------------------------------------------------------------------------------

fn threads_body(
    ui: &mut Ui,
    palette: &Colors,
    threads: &[DebuggerThread],
    action: &mut DebuggerAction,
) {
    let outer = ui.available_rect_before_wrap();
    if threads.is_empty() {
        // `threads.js:22` (`msg("no-threads-running")`).
        empty_placeholder(
            ui,
            palette,
            outer,
            rw_i18n::addon_msg_or("debugger/no-threads-running", "No threads running."),
        );
        return;
    }
    let mut list = ui.new_child(
        egui::UiBuilder::new()
            .max_rect(outer)
            .layout(Layout::top_down(Align::Min)),
    );
    list.set_clip_rect(outer.intersect(list.clip_rect()));
    list.spacing_mut().item_spacing = Vec2::ZERO;
    egui::ScrollArea::vertical()
        .id_salt("debugger_threads_scroll")
        .auto_shrink([false, false])
        .show(&mut list, |ui| {
            ui.spacing_mut().item_spacing = Vec2::ZERO;
            for thread in threads {
                thread_rows(ui, palette, thread, action);
            }
        });
}

fn thread_rows(
    ui: &mut Ui,
    palette: &Colors,
    thread: &DebuggerThread,
    action: &mut DebuggerAction,
) {
    // Header row (`threads.js:36-56`): indent, optional sub-thread icon below the first level,
    // the bold target name and `msg("thread", {id})`.
    let (rect, _) = ui.allocate_exact_size(
        vec2(ui.available_width().max(1.0), LOG_ROW_HEIGHT),
        Sense::hover(),
    );
    // `.sa-debugger-thread-running { background-color: rgba(255, 187, 0, 0.233) }` —
    // style.css:340-343, toggled in `renderRow` (`threads.js:83-86`).
    if thread.running {
        ui.painter().rect_filled(rect, 0.0, THREAD_RUNNING_BG);
    }
    ui.painter().line_segment(
        [rect.left_bottom(), rect.right_bottom()],
        Stroke::new(1.0, palette.black_transparent),
    );
    let name_style = gui(LOG_FONT_SIZE).bold();
    let id_style = gui(LOG_FONT_SIZE);
    let mut x = rect.left() + LOG_PAD_LEFT;
    let name = text::layout(ui.ctx(), &thread.target_name, name_style, Overflow::Visible);
    name.paint(
        ui.painter(),
        pos2(x, rect.center().y - name.size.y / 2.0),
        palette.foreground,
    );
    x += name.size.x + THREAD_NAME_GAP;
    // `threads.js:50-56` (`msg("thread", {id})`); ICU needs a string argument.
    let id = thread.id.to_string();
    let id_text = rw_i18n::addon_msg_args("debugger/thread", &[("id", &id)]);
    let id_text = if id_text.is_empty() {
        format!("Thread {id}")
    } else {
        id_text
    };
    let id_layout = text::layout(ui.ctx(), &id_text, id_style, Overflow::Visible);
    id_layout.paint(
        ui.painter(),
        pos2(x, rect.center().y - id_layout.size.y / 2.0),
        palette.foreground,
    );

    if thread.is_compiled {
        // `threads.js:65-72`: one `compiled` row per compiled thread.
        let (note, _) = ui.allocate_exact_size(
            vec2(ui.available_width().max(1.0), LOG_ROW_HEIGHT),
            Sense::hover(),
        );
        let indent = LOG_PAD_LEFT + THREAD_INDENT;
        let layout = text::layout(
            ui.ctx(),
            "Compiled threads can't be stepped and have no stack information.",
            gui(LOG_FONT_SIZE),
            Overflow::Ellipsis((note.width() - indent - 8.0).max(0.0)),
        );
        layout.paint(
            ui.painter(),
            pos2(note.left() + indent, note.center().y - layout.size.y / 2.0),
            palette.foreground,
        );
        return;
    }

    for frame in &thread.stack {
        // Stack rows are one indent level deeper (`threads.js:33`, `--level = depth + 1`).
        let (row, resp) = ui.allocate_exact_size(
            vec2(ui.available_width().max(1.0), LOG_ROW_HEIGHT),
            Sense::click(),
        );
        ui.painter().line_segment(
            [row.left_bottom(), row.right_bottom()],
            Stroke::new(1.0, palette.black_transparent),
        );
        let mut x = row.left() + LOG_PAD_LEFT + THREAD_INDENT;
        // `.sa-debugger-block-preview` (style.css:345-357) shows the frame's block as a coloured
        // pill; `data-shape="round"` gets `border-radius: 100px` (`:351-353`).
        if !frame.label.is_empty() {
            let preview_style = gui(LOG_FONT_SIZE);
            let text_w = text::measure_width(ui.ctx(), &frame.label, preview_style);
            let pill_w =
                (text_w + PREVIEW_PAD_X * 2.0).min((row.right() - x - LOG_LINK_PAD).max(0.0));
            if pill_w > 0.0 {
                let pill_h = LOG_FONT_SIZE + PREVIEW_PAD_Y * 2.0;
                let pill = Rect::from_min_size(
                    pos2(x, row.center().y - pill_h / 2.0),
                    vec2(pill_w, pill_h),
                );
                let fill = frame
                    .color
                    .as_deref()
                    .and_then(parse_hex_color)
                    .unwrap_or(Color32::from_rgb(0x29, 0xBE, 0xB8));
                let radius = if frame.shape == "round" { 100.0 } else { 3.0 };
                ui.painter().rect_filled(pill, radius, fill);
                if let Some(border) = frame.border.as_deref().and_then(parse_hex_color) {
                    ui.painter().rect_stroke(
                        pill,
                        radius,
                        Stroke::new(1.0, border),
                        StrokeKind::Inside,
                    );
                }
                let layout = text::layout(
                    ui.ctx(),
                    &frame.label,
                    preview_style,
                    Overflow::Ellipsis((pill_w - PREVIEW_PAD_X * 2.0).max(0.0)),
                );
                layout.paint(
                    ui.painter(),
                    pos2(
                        pill.left() + PREVIEW_PAD_X,
                        pill.center().y - layout.size.y / 2.0,
                    ),
                    frame
                        .text_color
                        .as_deref()
                        .and_then(parse_hex_color)
                        .unwrap_or(Color32::WHITE),
                );
                x += pill_w + LOG_LINK_PAD;
            }
        }
        // `threads.js:74-76` appends `createBlockLink(...)` for every frame; clicking jumps to the
        // block.
        let name = &thread.target_name;
        if !name.is_empty() && !frame.block.is_empty() {
            let style = gui(LOG_FONT_SIZE);
            let layout = text::layout(ui.ctx(), name, style, Overflow::Visible);
            let pos = pos2(
                (row.right() - LOG_PAD_LEFT - LOG_LINK_PAD * 1.5 - layout.size.x).max(x),
                row.center().y - layout.size.y / 2.0,
            );
            let color = if resp.hovered() {
                palette.accent
            } else {
                palette.foreground.gamma_multiply(0.5)
            };
            layout.paint(ui.painter(), pos, color);
            let underline_y = pos.y + layout.size.y - 1.0;
            ui.painter().line_segment(
                [
                    pos2(pos.x, underline_y),
                    pos2(pos.x + layout.size.x, underline_y),
                ],
                Stroke::new(1.0, color),
            );
        }
        if resp.clicked() && !frame.block.is_empty() {
            action.location = Some(crate::blocks::Location::Block {
                target: thread.target.clone(),
                block: frame.block.clone(),
            });
        }
    }
}

// ---------------------------------------------------------------------------------------------
// Performance tab — `performance.js`
// ---------------------------------------------------------------------------------------------

fn performance_body(ui: &mut Ui, palette: &Colors, input: &DebuggerInput<'_>) {
    // `.sa-performance-tab-content { padding: 15px }` — style.css:212-214.
    let outer = ui.available_rect_before_wrap();
    let content = Rect::from_min_max(
        pos2(outer.left() + PERFORMANCE_PAD, outer.top() + PERFORMANCE_PAD),
        pos2(
            outer.right() - PERFORMANCE_PAD,
            outer.bottom() - PERFORMANCE_PAD,
        ),
    );
    if !content.is_positive() {
        return;
    }
    let mut body = ui.new_child(
        egui::UiBuilder::new()
            .max_rect(content)
            .layout(Layout::top_down(Align::Min)),
    );
    body.set_clip_rect(content.intersect(body.clip_rect()));
    body.spacing_mut().item_spacing = Vec2::ZERO;
    egui::ScrollArea::vertical()
        .id_salt("debugger_performance_scroll")
        .auto_shrink([false, false])
        .show(&mut body, |ui| {
            let width = ui.available_width().max(120.0);
            // `createChart` builds `<h2>` + `<canvas class="sa-debugger-chart">`
            // (`performance.js:45-56`).
            chart(
                ui,
                palette,
                width,
                // `performance.js:68-70` (`msg("performance-framerate-title")`).
                rw_i18n::addon_msg_or("debugger/performance-framerate-title", "FPS"),
                input.perf_fps,
                input.max_fps.max(1.0),
                input.fancy_graphs,
                // `.sa-debugger-chart { width: 100%; height: 100% }` (style.css:207-210).
                &perf_label(
                    // `performance.js:104` (`msg("performance-framerate-graph-tooltip")`).
                    rw_i18n::addon_msg_or(
                        "debugger/performance-framerate-graph-tooltip",
                        "FPS: {fps}",
                    ),
                    input.perf_fps.last().copied().unwrap_or(0.0),
                ),
            );
            chart(
                ui,
                palette,
                width,
                // `performance.js:111-113` (`msg("performance-clonecount-title")`).
                rw_i18n::addon_msg_or("debugger/performance-clonecount-title", "Clones"),
                input.perf_clones,
                input.max_clones.max(1.0),
                input.fancy_graphs,
                &perf_label(
                    // `performance.js:147` (`msg("performance-clonecount-graph-tooltip")`).
                    rw_i18n::addon_msg_or(
                        "debugger/performance-clonecount-graph-tooltip",
                        "Clones: {clones}",
                    ),
                    input.perf_clones.last().copied().unwrap_or(0.0),
                ),
            );
        });
}

fn perf_label(template: &str, value: f32) -> String {
    let number = format!("{value:.0}");
    if template.contains("{fps}") {
        template.replace("{fps}", &number)
    } else if template.contains("{clones}") {
        template.replace("{clones}", &number)
    } else {
        template.to_owned()
    }
}

/// One `h2` title plus a 150px line chart on the modal background
/// (`performance.js:45-56`, `style.css:207-214`).
#[allow(clippy::too_many_arguments)]
fn chart(
    ui: &mut Ui,
    palette: &Colors,
    width: f32,
    title: &str,
    samples: &[f32],
    max_y: f32,
    fancy: bool,
    tooltip: &str,
) {
    let title_style = gui(CHART_TITLE_SIZE).bold();
    ui.add_space(CHART_TITLE_MARGIN);
    let (title_rect, _) = ui.allocate_exact_size(
        vec2(width, CHART_TITLE_LINE),
        Sense::hover(),
    );
    let layout = text::layout(ui.ctx(), title, title_style, Overflow::Ellipsis(width));
    layout.paint(
        ui.painter(),
        pos2(title_rect.left(), title_rect.center().y - layout.size.y / 2.0),
        palette.foreground,
    );
    let (chart_rect, resp) =
        ui.allocate_exact_size(vec2(width, CHART_HEIGHT), Sense::hover());
    ui.add_space(CHART_TITLE_MARGIN);
    if !ui.is_rect_visible(chart_rect) {
        return;
    }
    let painter = ui.painter_at(chart_rect);
    // Chart.js draws the axes and grid in `--ui-black-transparent` with
    // `--ui-modal-foreground` ticks (`performance.js:17-34`).
    painter.rect_stroke(
        chart_rect,
        0.0,
        Stroke::new(1.0, palette.foreground),
        StrokeKind::Inside,
    );
    let grid = Stroke::new(1.0, palette.black_transparent);
    for i in 1..4 {
        let y = chart_rect.top() + chart_rect.height() * i as f32 / 4.0;
        painter.line_segment(
            [pos2(chart_rect.left(), y), pos2(chart_rect.right(), y)],
            grid,
        );
    }
    for i in 1..4 {
        let x = chart_rect.left() + chart_rect.width() * i as f32 / 4.0;
        painter.line_segment(
            [pos2(x, chart_rect.top()), pos2(x, chart_rect.bottom())],
            grid,
        );
    }
    if samples.is_empty() {
        return;
    }
    let scale_max = samples.iter().copied().fold(max_y.max(1.0), f32::max);
    let inner = chart_rect.shrink(1.0);
    let count = samples.len();
    let step_x = if count > 1 {
        inner.width() / (count - 1) as f32
    } else {
        0.0
    };
    let points: Vec<egui::Pos2> = samples
        .iter()
        .enumerate()
        .map(|(i, &value)| {
            let frac = (value / scale_max).clamp(0.0, 1.0);
            pos2(
                inner.left() + step_x * i as f32,
                inner.bottom() - frac * inner.height(),
            )
        })
        .collect();
    // `fancyGraphs` uses `hsla(178, 65%, 45%, 0.5)` at 1px, otherwise
    // `hsla(178, 65%, 45%, 1)` at 2px (`performance.js:15-16`).
    let line_color = if fancy {
        Color32::from_rgba_unmultiplied(0x28, 0xBD, 0xB4, 128)
    } else {
        Color32::from_rgb(0x28, 0xBD, 0xB4)
    };
    if fancy && points.len() >= 2 {
        // `fill: fancyGraphs` with `backgroundColor: "#29beb8"` (`performance.js:79-84`).
        let fill_color = Color32::from_rgba_unmultiplied(0x29, 0xBE, 0xB8, 0x44);
        let mut mesh = egui::epaint::Mesh::default();
        for pair in points.windows(2) {
            let base = mesh.vertices.len() as u32;
            for p in [
                pair[0],
                pair[1],
                pos2(pair[0].x, inner.bottom()),
                pos2(pair[1].x, inner.bottom()),
            ] {
                mesh.colored_vertex(p, fill_color);
            }
            mesh.add_triangle(base, base + 1, base + 2);
            mesh.add_triangle(base + 2, base + 1, base + 3);
        }
        painter.add(egui::Shape::mesh(mesh));
    }
    if points.len() >= 2 {
        painter.add(egui::Shape::line(
            points,
            Stroke::new(if fancy { 1.0 } else { 2.0 }, line_color),
        ));
    } else if let Some(point) = points.first() {
        painter.circle_filled(*point, 1.5, line_color);
    }
    resp.on_hover_text(tooltip);
}

// ---------------------------------------------------------------------------------------------
// Timing tab — `timing/createTimingTab.js`, `ui-components/tableHeader.js`, `TableRows.js`
// ---------------------------------------------------------------------------------------------

struct TimingRow {
    label: String,
    total_time: f64,
    avg_time: f64,
    percent: f64,
    call_count: u32,
    target: String,
    block: String,
}

/// `TableRows.rows` order after `sortRows` (`TableRows.js:134-142`).
fn timing_rows(timers: &[DebuggerTimer], timing: &TimingState, show_ratio: bool) -> Vec<TimingRow> {
    let total_all: f64 = timers.iter().map(|timer| timer.total_time).sum();
    // `getMinTime` (`TableRows.js:203-208`): `0.1` when the minimum is 0 or infinite.
    let min_time = timers
        .iter()
        .map(|timer| timer.total_time)
        .fold(f64::INFINITY, f64::min);
    let min_time = if min_time == 0.0 || !min_time.is_finite() {
        0.1
    } else {
        min_time
    };
    let mut rows: Vec<TimingRow> = timers
        .iter()
        .map(|timer| {
            let avg_time = if timer.call_count > 0 {
                timer.total_time / f64::from(timer.call_count)
            } else {
                0.0
            };
            // `getRowNumbers` (`TableRows.js:39-52`): ratio divides by the smallest timer, the
            // percentage divides by the table total (`getPercent`, `TableRows.js:114-116`).
            let percent = if show_ratio {
                timer.total_time / min_time
            } else if total_all == 0.0 {
                100.0
            } else {
                100.0 * timer.total_time / total_all
            };
            TimingRow {
                label: timer.label.clone(),
                total_time: timer.total_time,
                avg_time,
                percent,
                call_count: timer.call_count,
                target: timer.target.clone(),
                block: timer.block.clone(),
            }
        })
        .collect();
    let descending = timing.descending;
    let key = timing.sort;
    rows.sort_by(|a, b| {
        let ord = match key {
            // `idx` is the timer's creation index; the payload is already ordered by it
            // (`TimingManager` assigns `idx` in creation order, `buildDebuggerTimers` sorts by it).
            TimingSort::Idx => return std::cmp::Ordering::Equal,
            TimingSort::TotalTime => a.total_time.total_cmp(&b.total_time),
            TimingSort::AvgTime => a.avg_time.total_cmp(&b.avg_time),
            TimingSort::CallCount => a.call_count.cmp(&b.call_count),
        };
        if descending { ord.reverse() } else { ord }
    });
    rows
}

fn timing_body(
    ui: &mut Ui,
    _theme: &Theme,
    palette: &Colors,
    timing: &mut TimingState,
    input: &DebuggerInput<'_>,
    action: &mut DebuggerAction,
) {
    let outer = ui.available_rect_before_wrap();
    let cell_style = mono(LOG_FONT_SIZE);
    // `.sa-timing-content .sa-debugger-log-outer { height: auto; flex-grow: 1 }` —
    // style.css:393-396.
    let empty = input.timers.is_empty();
    if empty {
        // `TableRows` inherits LogView's placeholder (`ui-components/TableRows.js:20`,
        // `addons-l10n/en.json` `debugger/timing-no-timers`).
        empty_placeholder(
            ui,
            palette,
            outer,
            rw_i18n::addon_msg_or("debugger/timing-no-timers", "No timers started."),
        );
        return;
    }
    // `.sa-timing-timer.sa-timing-header { font-weight: bold }` and `display: none` while empty
    // (`TableRows.js:114-121`, `style.css:416-430`).
    let (header_rect, _) = ui.allocate_exact_size(
        vec2(outer.width().max(1.0), TIMING_ROW_HEIGHT),
        Sense::hover(),
    );
    ui.painter().line_segment(
        [header_rect.left_bottom(), header_rect.right_bottom()],
        Stroke::new(1.0, palette.black_transparent),
    );
    let percent_title = if input.show_ratio {
        // `updatePercentageHeader` (`createTimingTab.js:274-278`).
        rw_i18n::addon_msg_or("debugger/timing-ratio-time", "Ratio Time")
    } else {
        rw_i18n::addon_msg_or("debugger/timing-percent-time", "Percent Time")
    };
    let headers = [
        (
            TimingSort::Idx,
            rw_i18n::addon_msg_or("debugger/timing-label", "Label"),
            TIMING_LABEL_WIDTH,
        ),
        (
            TimingSort::TotalTime,
            rw_i18n::addon_msg_or("debugger/timing-total-time", "Total Time"),
            TIMING_CELL_WIDTH,
        ),
        (
            TimingSort::AvgTime,
            rw_i18n::addon_msg_or("debugger/timing-average-time", "Average Time"),
            TIMING_CELL_WIDTH,
        ),
        (TimingSort::TotalTime, percent_title, TIMING_CELL_WIDTH),
        (
            TimingSort::CallCount,
            rw_i18n::addon_msg_or("debugger/timing-call-count", "Call Count"),
            TIMING_CELL_WIDTH,
        ),
    ];
    let mut x = header_rect.left() + LOG_PAD_LEFT;
    for (sort, title, width) in headers {
        let cell = Rect::from_min_size(
            pos2(x, header_rect.top()),
            vec2(width, header_rect.height()),
        );
        let active = timing.sort == sort;
        let resp = ui
            .interact(
                cell,
                ui.scope_id().with(("debugger-timing-sort", sort.label(), active)),
                Sense::click(),
            )
            .on_hover_cursor(CursorIcon::PointingHand);
        let style = cell_style;
        let layout = text::layout(
            ui.ctx(),
            title,
            style,
            Overflow::Ellipsis((width - LOG_PAD_LEFT).max(0.0)),
        );
        layout.paint(
            ui.painter(),
            pos2(cell.left(), cell.center().y - layout.size.y / 2.0),
            if active {
                // `span.active-header { color: var(--looks-secondary) }` — style.css:426-430.
                palette.accent
            } else {
                palette.foreground
            },
        );
        if resp.clicked() {
            // `createTableHeader` (`tableHeader.js:33-47`): clicking the active header flips the
            // direction, otherwise it becomes the descending sort key.
            if timing.sort == sort {
                timing.descending = !timing.descending;
            } else {
                timing.sort = sort;
                timing.descending = true;
            }
        }
        x += width;
    }

    let rows = timing_rows(input.timers, timing, input.show_ratio);
    let list_rect = Rect::from_min_max(
        pos2(outer.left(), header_rect.bottom()),
        outer.max,
    );
    if !list_rect.is_positive() {
        return;
    }
    let mut list = ui.new_child(
        egui::UiBuilder::new()
            .max_rect(list_rect)
            .layout(Layout::top_down(Align::Min)),
    );
    list.set_clip_rect(list_rect.intersect(list.clip_rect()));
    list.spacing_mut().item_spacing = Vec2::ZERO;
    egui::ScrollArea::vertical()
        .id_salt("debugger_timing_scroll")
        .auto_shrink([false, false])
        .show(&mut list, |ui| {
            ui.spacing_mut().item_spacing = Vec2::ZERO;
            for row in &rows {
                timing_row(ui, palette, row, input.show_ratio, action);
            }
        });
}

fn timing_row(
    ui: &mut Ui,
    palette: &Colors,
    row: &TimingRow,
    show_ratio: bool,
    action: &mut DebuggerAction,
) {
    let (rect, _) = ui.allocate_exact_size(
        vec2(ui.available_width().max(1.0), TIMING_ROW_HEIGHT),
        Sense::hover(),
    );
    if !ui.is_rect_visible(rect) {
        return;
    }
    ui.painter().line_segment(
        [rect.left_bottom(), rect.right_bottom()],
        Stroke::new(1.0, palette.black_transparent),
    );
    let style = mono(LOG_FONT_SIZE);
    // `getRowLabel` (`TableRows.js:24-37`): an empty label keeps its height with `\u00A0`; profiler
    // rows show `idx: block text`.
    let label = if row.label.is_empty() {
        "\u{00A0}".to_owned()
    } else {
        row.label.clone()
    };
    let mut x = rect.left() + LOG_PAD_LEFT;
    let label_rect = Rect::from_min_size(
        pos2(x, rect.top()),
        vec2(TIMING_LABEL_WIDTH - LOG_PAD_LEFT, rect.height()),
    );
    let layout = text::layout(
        ui.ctx(),
        &label,
        style,
        Overflow::Ellipsis(label_rect.width()),
    );
    // `.sa-timing-content .sa-debugger-log-link` is the label for profiler rows; plain timer labels
    // are `.sa-timing-plain-label` (`TableRows.js:56-99`).
    let clickable = !row.target.is_empty() && !row.block.is_empty();
    let resp = clickable.then(|| {
        ui.interact(
            label_rect,
            ui.scope_id().with(("debugger-timing-label", &row.block)),
            Sense::click(),
        )
        .on_hover_cursor(CursorIcon::PointingHand)
    });
    let hovered = resp.as_ref().is_some_and(|response| response.hovered());
    layout.paint(
        ui.painter(),
        pos2(
            label_rect.left(),
            rect.center().y - layout.size.y / 2.0,
        ),
        if clickable {
            if hovered {
                palette.accent
            } else {
                palette.foreground
            }
        } else {
            palette.foreground
        },
    );
    if clickable && resp.as_ref().is_some_and(|response| response.clicked()) {
        action.location = Some(crate::blocks::Location::Block {
            target: row.target.clone(),
            block: row.block.clone(),
        });
    }
    x += TIMING_LABEL_WIDTH;
    // `renderRow` (`TableRows.js:101-112`): `${totalTime} ms`, `${avgTime} ms`, `${percent} %`.
    let cells = [
        format!("{:.1} ms", row.total_time),
        if row.call_count == 0 {
            String::new()
        } else {
            format!("{:.2} ms", row.avg_time)
        },
        if show_ratio {
            format!("{:.1} ", row.percent)
        } else {
            format!("{:.2} %", row.percent)
        },
        if row.call_count == 0 {
            String::new()
        } else {
            row.call_count.to_string()
        },
    ];
    for cell in cells {
        let cell_rect = Rect::from_min_size(pos2(x, rect.top()), vec2(TIMING_CELL_WIDTH, rect.height()));
        // `> span { width: 95px; text-align: center }` — style.css:398-401.
        let layout = text::layout(
            ui.ctx(),
            &cell,
            style,
            Overflow::Ellipsis(TIMING_CELL_WIDTH),
        );
        layout.paint(
            ui.painter(),
            pos2(
                cell_rect.center().x - layout.size.x / 2.0,
                rect.center().y - layout.size.y / 2.0,
            ),
            palette.foreground,
        );
        x += TIMING_CELL_WIDTH;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn footer_buttons_follow_the_reference_tab_buttons() {
        // `userscript.js:634-641` appends the unpause container and then `tab.buttons`.
        assert_eq!(
            footer_buttons(DebuggerTab::Logs, false),
            vec![FooterButton::ExportLogs, FooterButton::ClearLogs]
        );
        assert_eq!(
            footer_buttons(DebuggerTab::Logs, true),
            vec![
                FooterButton::Unpause,
                FooterButton::ExportLogs,
                FooterButton::ClearLogs
            ]
        );
        // `threads.js:232-237`: the Step button is hidden while the project runs.
        assert_eq!(footer_buttons(DebuggerTab::Threads, false), vec![]);
        assert_eq!(
            footer_buttons(DebuggerTab::Threads, true),
            vec![FooterButton::Unpause, FooterButton::Step]
        );
        // `performance.js:241-247` has no buttons.
        assert_eq!(footer_buttons(DebuggerTab::Performance, false), vec![]);
        assert_eq!(
            footer_buttons(DebuggerTab::Performance, true),
            vec![FooterButton::Unpause]
        );
        assert_eq!(
            footer_buttons(DebuggerTab::Timing, false),
            vec![
                FooterButton::ExportTiming,
                FooterButton::ClearTiming,
                FooterButton::Profiling,
                FooterButton::Heatmap
            ]
        );
    }

    #[test]
    fn warn_and_error_rows_use_the_reference_hsl_palette() {
        // style.css:261-270.
        assert_eq!(
            log_palette("warn"),
            Some((
                Color32::from_rgb(0xFF, 0xE0, 0x99),
                Color32::from_rgb(0x5C, 0x3D, 0x00),
                Color32::from_rgb(0xFF, 0xF5, 0xE6)
            ))
        );
        assert_eq!(
            log_palette("error"),
            Some((
                Color32::from_rgb(0xFF, 0xC2, 0xB3),
                Color32::from_rgb(0xE6, 0x58, 0x00),
                Color32::from_rgb(0xFF, 0xF0, 0xE6)
            ))
        );
        assert_eq!(log_palette("log"), None);
    }

    #[test]
    fn timing_rows_sort_like_the_reference_table() {
        let timers = vec![
            DebuggerTimer {
                label: "first".into(),
                total_time: 10.0,
                call_count: 2,
                ..DebuggerTimer::default()
            },
            DebuggerTimer {
                label: "second".into(),
                total_time: 40.0,
                call_count: 8,
                ..DebuggerTimer::default()
            },
            DebuggerTimer {
                label: "third".into(),
                total_time: 20.0,
                call_count: 1,
                ..DebuggerTimer::default()
            },
        ];
        let mut timing = TimingState::default();
        // `{ sortHeader: null, sortDirection: "descending" }` keeps creation order.
        let rows = timing_rows(&timers, &timing, false);
        assert_eq!(
            rows.iter().map(|row| row.label.as_str()).collect::<Vec<_>>(),
            ["first", "second", "third"]
        );
        assert!((rows[0].percent - 14.285_714).abs() < 1e-6);
        // Ratio time divides by the smallest timer (`getMinTime`, `TableRows.js:203-208`).
        let ratio = timing_rows(&timers, &timing, true);
        assert!((ratio[0].percent - 1.0).abs() < 1e-9);
        assert!((ratio[1].percent - 4.0).abs() < 1e-9);
        // Clicking a header sorts descending, then flips on the second click (`tableHeader.js:33-47`).
        timing.sort = TimingSort::TotalTime;
        timing.descending = true;
        let sorted = timing_rows(&timers, &timing, false);
        assert_eq!(
            sorted
                .iter()
                .map(|row| row.label.as_str())
                .collect::<Vec<_>>(),
            ["second", "third", "first"]
        );
        timing.descending = false;
        let ascending = timing_rows(&timers, &timing, false);
        assert_eq!(
            ascending
                .iter()
                .map(|row| row.label.as_str())
                .collect::<Vec<_>>(),
            ["first", "third", "second"]
        );
    }

    #[test]
    fn geometry_defaults_to_the_css_box() {
        let geometry = Geometry::default();
        assert_eq!(geometry.size, vec2(540.0, 400.0));
        assert_eq!(geometry.position, egui::Pos2::ZERO);
    }

    /// Render the window through egui and confirm the CSS box, the header drag handle and the
    /// footer buttons are all reachable in the painted output.
    #[test]
    fn window_renders_the_css_box_and_tab_bars() {
        use rw_theme::Theme;
        let ctx = egui::Context::default();
        let theme = Theme::default();
        theme.install(&ctx);
        let mut geometry = Geometry::default();
        let mut tab = DebuggerTab::Logs;
        let mut timing = TimingState::default();
        let logs = vec![DebuggerEntry {
            kind: "log".into(),
            message: "hello".into(),
            target: "sprite".into(),
            target_name: "Sprite1".into(),
            block: "b1".into(),
            count: 5,
            internal: false,
        }];
        let mut rect = Rect::NOTHING;
        for _ in 0..3 {
            let mut out = ctx.run_ui(
                egui::RawInput {
                    screen_rect: Some(Rect::from_min_size(egui::Pos2::ZERO, vec2(1280.0, 720.0))),
                    ..Default::default()
                },
                |ui| {
                    let input = DebuggerInput {
                        paused: false,
                        compiler_enabled: true,
                        logs: &logs,
                        threads: &[],
                        perf_fps: &[],
                        perf_clones: &[],
                        max_fps: 60.0,
                        max_clones: 300.0,
                        timers: &[],
                        fancy_graphs: false,
                        show_ratio: false,
                        profiling_available: true,
                    };
                    show(ui.ctx(), &theme, &mut geometry, &mut tab, &mut timing, &input);
                    rect = rw_theme::foreground_popups(ui.ctx())
                        .first()
                        .map(|[x, y, w, h]| Rect::from_min_size(pos2(*x, *y), vec2(*w, *h)))
                        .unwrap_or(Rect::NOTHING);
                },
            );
            out.textures_delta.clear();
        }
        assert!((rect.width() - 540.0).abs() <= 1.0, "width {rect:?}");
        assert!((rect.height() - 400.0).abs() <= 1.0, "height {rect:?}");
    }
}
