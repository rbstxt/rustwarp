//! アプリの外枠。scratch-gui の `components/gui/gui.jsx` + `gui.css` の配置、
//! ステージヘッダー、ステージ枠を再現する。
//!
//! 1280x720 の基準ビューポートでは次の矩形になる（CSS px、左上原点）。
//!
//! ```text
//! menu bar        0,   0   1280 x 48
//! body            0,  48   1280 x 672
//! editor column   0,  48    782 x 672
//! tab list        0,  48    250 x 44
//! tab panel       0,  92    782 x 628
//! stage column  782,  48    498 x 672   (padding 8px)
//! stage header  790,  48    482 x 44
//! stage border  790,  92    482 x 362
//! stage canvas  791,  93    480 x 360
//! target pane   790, 462    482 x 258
//! ```

use egui::emath::GuiRounding;
use egui::{
    Align, Color32, CornerRadius, Rect, Sense, Stroke, StrokeKind, Ui, UiBuilder, pos2, vec2,
};
use rw_addons::blocks::Location;
use rw_bridge::Runtime;
use rw_core::{AppState, EditorTab, StageSize, StageSizeMode};
use rw_theme::{
    Theme, metrics,
    preferences::Preferences,
    text::{self, TextStyle},
};

#[cfg(target_arch = "wasm32")]
mod addons_page;
mod homepage;
#[cfg(target_arch = "wasm32")]
mod web_runner;
#[cfg(target_arch = "wasm32")]
pub use addons_page::{restart_addons, start_addons};
#[cfg(target_arch = "wasm32")]
use web_runner::{
    install_wasm_panic_hook, prime_gpu_pipeline, register_pagehide_destroy, web_options,
};

#[cfg(all(target_arch = "wasm32", feature = "pixeltest"))]
mod pixel_test;
mod project_page;
mod tabs_bar;
mod url_params;
#[cfg(target_arch = "wasm32")]
mod web_assets;

// Pure-native desktop host (embedded V8 + TurboWarp `scratch-vm`, `rw-stage-render`, remote
// project loading, cloud variables, restore points). Exposed from the library so the CLI binary
// (`src/main.rs`), the `paper_minecraft` example harness, and integration tests all drive exactly
// the same code path the desktop editor uses.
#[cfg(not(target_arch = "wasm32"))]
pub mod native_assets;
#[cfg(not(target_arch = "wasm32"))]
pub mod native_cloud;
#[cfg(not(target_arch = "wasm32"))]
pub mod native_host;
#[cfg(not(target_arch = "wasm32"))]
pub mod native_library;
#[cfg(not(target_arch = "wasm32"))]
pub mod native_media;
#[cfg(not(target_arch = "wasm32"))]
pub mod native_monitors;
#[cfg(not(target_arch = "wasm32"))]
pub mod native_projects;
#[cfg(not(target_arch = "wasm32"))]
pub mod native_restore;
#[cfg(not(target_arch = "wasm32"))]
pub mod native_settings;
#[cfg(not(target_arch = "wasm32"))]
pub mod native_smoke_fixture;
#[cfg(not(target_arch = "wasm32"))]
pub mod native_stage_input;

use rw_gui::asset_list::{self, AssetKind};
use rw_gui::backpack::{self, Backpack, Kind as BackpackKind};
use rw_gui::stage_header::icons::{self, Filter, Icon};
use rw_gui::stage_header::{HEADER_HEIGHT, StageHeaderLayout};

/// Startup timing only exists in the browser build (`?perf=1`).
#[cfg(target_arch = "wasm32")]
fn perf_now() -> f64 {
    web_assets::perf_now()
}
#[cfg(not(target_arch = "wasm32"))]
#[allow(dead_code)]
fn perf_now() -> f64 {
    0.0
}
#[cfg(target_arch = "wasm32")]
fn perf_measure(name: &str, start: f64, end: f64) {
    web_assets::perf_measure(name, start, end);
}
#[cfg(not(target_arch = "wasm32"))]
fn perf_measure(_name: &str, _start: f64, _end: f64) {}

/// `STAGE_DISPLAY_SCALE_METADATA[constrained].scale`
const CONSTRAINED_SCALE: f32 = 0.85;
/// `UNCONSTRAINED_NON_STAGE_WIDTH + FIXED_WIDTH`。ウィンドウがこれ以上なら full をそのまま表示する。
const UNCONSTRAINED_WIDTH: f32 = 1096.0;
/// `FIXED_WIDTH`（large ステージの幅）
const FIXED_WIDTH: f32 = 480.0;
/// `.tab-list { width: 250px }`（ツールボックスと同じ幅）
const TAB_LIST_WIDTH: f32 = 250.0;
/// `.tab { border-radius: 1rem 1rem 0 0 }`
const TAB_RADIUS: u8 = 16;
/// `$stage-standard-border-width` / `$stage-full-screen-border-width` = 0.0625rem
const STAGE_BORDER: f32 = 1.0;
/// `.stage { border-radius: $space }`
const STAGE_RADIUS: u8 = 8;
/// `$stage-full-screen-stage-padding` = 0.1875rem
const FULLSCREEN_STAGE_PADDING: f32 = 3.0;
/// `STAGE_DIMENSION_DEFAULTS.fullScreenSpacingBorderAdjustment`
const FULLSCREEN_SPACING_ADJUSTMENT: f32 = 8.0;
/// `.page-wrapper` の `minWidth` / `minHeight` の基準値。
const PAGE_MIN_WIDTH: f32 = 1024.0;
const PAGE_MIN_HEIGHT: f32 = 640.0;

/// `STAGE_DISPLAY_SIZES`
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum DisplaySize {
    Large,
    Small,
    Constrained,
    Full,
}

impl DisplaySize {
    fn is_small(self) -> bool {
        self == Self::Small
    }
}

pub struct RustWarpApp {
    state: AppState,
    featured: project_page::FeaturedProjects,
    rt: Box<dyn Runtime>,
    theme: Theme,
    blocks: rw_blocks::Editor,
    paint: rw_paint::Editor,
    sound: rw_sound::Editor,
    addons: rw_addons::Addons,
    backpack: Backpack,
    asset_selection: [Option<(String, usize)>; 2],
    /// Editing target and its costume names at the last `TargetsUpdate`.
    costume_names: Option<(String, Vec<String>)>,
    sound_counts: Option<(String, usize)>,
    pending_block: Option<(String, String)>,
    fullscreen_exit: u32,
    browser_fullscreen: bool,
    last_embedded_fullscreen: bool,
    paint_eyedropper: bool,
    paint_visible: bool,
    last_editor_drag_style: Option<bool>,
    last_in_editor: Option<bool>,
    last_route_state: Option<(bool, bool)>,
    last_viewport_size: Option<egui::Vec2>,
    dismiss_popups: bool,
    #[cfg(all(target_arch = "wasm32", feature = "pixeltest"))]
    pixel_test: Option<pixel_test::Driver>,
    #[cfg(target_arch = "wasm32")]
    canvas: Option<web_sys::HtmlCanvasElement>,
    #[cfg(target_arch = "wasm32")]
    player_wheel_delta: egui::Vec2,
    #[cfg(target_arch = "wasm32")]
    pending_system_prefs: std::rc::Rc<std::cell::Cell<Option<Preferences>>>,
    #[cfg(target_arch = "wasm32")]
    _system_pref_listener: Option<rw_theme::preferences::SystemPreferenceListener>,
    #[cfg(target_arch = "wasm32")]
    last_doc_title_key: (String, bool, &'static str),
}

#[cfg(not(target_arch = "wasm32"))]
impl RustWarpApp {
    pub fn set_native_sound_preview(
        &mut self,
        play: impl Fn(&[f32], u32) -> Option<Box<dyn FnOnce()>> + 'static,
    ) {
        self.sound.set_native_preview(play);
    }

    /// Mutable editor state for the desktop window shell.
    ///
    /// The native shell needs this to run host-side dialogs that must live in the egui modal
    /// stack (the list monitor column prompt in `native_host.rs`). The Web build keeps those
    /// flows entirely inside the JS host.
    pub fn state_mut(&mut self) -> &mut AppState {
        &mut self.state
    }
}

impl RustWarpApp {
    pub fn new(cc: &eframe::CreationContext<'_>) -> Self {
        egui_extras::install_image_loaders(&cc.egui_ctx);
        #[cfg(target_arch = "wasm32")]
        prime_gpu_pipeline(cc);
        // Browser buttons treat any press-release without pointer travel as a click,
        // regardless of how long the press lasted. egui's default 0.6s window makes a
        // click on a slow frame (software WebGPU, a thumbnail decode storm, a busy CI
        // runner) silently turn into "neither click nor drag", so widen it.
        cc.egui_ctx.options_mut(|options| {
            options.input_options.max_click_duration = 2.0;
        });
        #[cfg(target_arch = "wasm32")]
        web_assets::register_repaint_ctx(cc.egui_ctx.clone());
        let locale = rw_i18n::detect_locale();
        rw_i18n::init_locale(locale);
        rw_theme::text::set_rtl(rw_i18n::is_rtl());
        #[cfg(target_arch = "wasm32")]
        let url_config = url_params::UrlConfig::from_browser();
        #[cfg(not(target_arch = "wasm32"))]
        let url_config = url_params::UrlConfig::default();
        // `?scale=` (lib/screen-utils.js:8); only read on the web.
        #[cfg(target_arch = "wasm32")]
        let max_scale = web_sys::window()
            .and_then(|w| w.location().search().ok())
            .and_then(|search| url_params::parse_max_scale("", &search, ""));
        #[cfg(not(target_arch = "wasm32"))]
        let max_scale: Option<f32> = None;

        // Embedded players always use the light theme unless explicitly overridden.
        let theme = if url_config.embedded {
            Theme::default()
        } else {
            Theme::detect(&cc.egui_ctx)
        };
        theme.install(&cc.egui_ctx);
        cc.egui_ctx
            .data_mut(|data| data.insert_temp(egui::Id::unique("rw_block_theme"), theme.blocks));

        let mut rt = rw_bridge::default_runtime();
        let messages = rw_i18n::vm_locale_messages_json(locale);
        rt.send(rw_core::Command::Raw {
            method: "tw.setLocale".into(),
            args_json: format!("[{},{}]", serde_json::json!(locale.code()), messages),
        });

        let (project_title, is_default_title) = match url_config.project_title {
            Some(title) => (title, false),
            None => (rw_i18n::t("tw.gui.defaultProjectTitle", "Project"), true),
        };

        let state = AppState {
            project_title,
            is_default_title,
            pixel_test_mode: cfg!(feature = "pixeltest") && url_config.pixel_test,
            player_only: url_config.player_only,
            embedded: url_config.embedded,
            fullscreen: url_config.fullscreen,
            settings_button: url_config.settings_button,
            fullscreen_background: url_config.fullscreen_background,
            has_started: !url_config.player_only && !url_config.embedded,
            requested_project_id: url_config.requested_project_id.clone(),
            max_scale,
            ..Default::default()
        };

        // Lay the stage out as soon as the editor starts so the stage renderer can
        // composite its first frame while the Wasm is still loading. The first UI
        // pass replaces this provisional rect with the exact one. Dark mode skips
        // it: a light stage on the dark page would flash before the chrome paints.
        #[cfg(target_arch = "wasm32")]
        if theme.mode == rw_theme::Mode::Light
            && !state.player_only
            && !state.embedded
            && !state.fullscreen
            && let Some(window) = web_sys::window()
        {
            let width = window
                .inner_width()
                .ok()
                .and_then(|value| value.as_f64())
                .unwrap_or(0.0) as f32;
            let height = window
                .inner_height()
                .ok()
                .and_then(|value| value.as_f64())
                .unwrap_or(0.0) as f32;
            if width > 0.0 && height > 0.0 {
                let provisional = Layout::new_with_compact(
                    Rect::from_min_size(pos2(0.0, 0.0), vec2(width, height)),
                    state.custom_stage_size,
                    state.stage_size,
                    rw_i18n::is_rtl(),
                    false,
                    rw_addons::theme::CompactMetrics::NORMAL,
                );
                let rect = provisional.stage_rect;
                if rect.width() > 0.0 && rect.height() > 0.0 {
                    rt.set_stage_rect(Some([rect.min.x, rect.min.y, rect.width(), rect.height()]));
                }
            }
        }

        #[cfg(target_arch = "wasm32")]
        let (pending_system_prefs, system_pref_listener, last_doc_title_key) = {
            if !state.embedded {
                sync_document_title(&state);
            }
            let pending = std::rc::Rc::new(std::cell::Cell::new(None));
            let listener = if url_config.embedded {
                None
            } else {
                let slot = std::rc::Rc::clone(&pending);
                let ctx = cc.egui_ctx.clone();
                rw_theme::preferences::SystemPreferenceListener::new(move |prefs| {
                    slot.set(Some(prefs));
                    ctx.request_repaint();
                })
            };
            let key = (
                state.project_title.clone(),
                state.is_default_title,
                rw_i18n::locale_code(),
            );
            (pending, listener, key)
        };

        Self {
            state,
            featured: Default::default(),
            rt,
            theme,
            blocks: rw_blocks::Editor::new(
                cc.wgpu_render_state
                    .as_ref()
                    .map(|render| render.target_format),
            ),
            paint: Default::default(),
            sound: Default::default(),
            addons: Default::default(),
            backpack: Backpack::default(),
            asset_selection: [None, None],
            costume_names: None,
            sound_counts: None,
            pending_block: None,
            fullscreen_exit: 0,
            browser_fullscreen: false,
            last_embedded_fullscreen: url_config.fullscreen,
            paint_eyedropper: false,
            paint_visible: false,
            last_editor_drag_style: None,
            last_in_editor: None,
            last_route_state: Some((url_config.player_only, url_config.fullscreen)),
            last_viewport_size: None,
            dismiss_popups: false,
            #[cfg(all(target_arch = "wasm32", feature = "pixeltest"))]
            pixel_test: pixel_test::Driver::register(&cc.egui_ctx),
            #[cfg(target_arch = "wasm32")]
            canvas: None,
            #[cfg(target_arch = "wasm32")]
            player_wheel_delta: egui::Vec2::ZERO,
            #[cfg(target_arch = "wasm32")]
            pending_system_prefs,
            #[cfg(target_arch = "wasm32")]
            _system_pref_listener: system_pref_listener,
            #[cfg(target_arch = "wasm32")]
            last_doc_title_key,
        }
    }

    fn apply_theme(&mut self, ctx: &egui::Context, preferences: Preferences) {
        if Preferences::from(&self.theme) != preferences {
            self.theme = preferences.theme();
            self.theme.apply(ctx);
            ctx.request_repaint();
        }
    }

    fn apply_appearance(&mut self, ctx: &egui::Context) {
        use rw_theme::{Accent, Mode, blocks::BlockTheme, preferences::Preferences};
        let mut preferences = Preferences::from(&self.theme);
        let previous = preferences;
        if let Some(dark) = self.state.gui_dark.take() {
            preferences.mode = if dark { Mode::Dark } else { Mode::Light };
        }
        if let Some(blocks) = self.state.blocks_theme.take() {
            preferences.blocks = match blocks.as_str() {
                "dark" => BlockTheme::Dark,
                "high-contrast" => BlockTheme::HighContrast,
                _ => BlockTheme::Three,
            };
        }
        if let Some(accent) = self.state.accent.take() {
            preferences.accent = match accent.as_str() {
                "purple" => Accent::Purple,
                "blue" => Accent::Blue,
                "rainbow" => Accent::Rainbow,
                _ => Accent::Red,
            };
        }
        if preferences != previous {
            self.theme = preferences.theme();
            self.theme.apply(ctx);
            #[cfg(target_arch = "wasm32")]
            preferences.persist();
        }
    }

    fn pump_events(&mut self) {
        self.dismiss_popups = false;
        self.featured.sync_mount(&self.state);
        // Leaving the costume tab unmounts it, so it opens on the current costume again
        // (scratch-gui components/gui/gui.jsx:422, containers/costume-tab.jsx:98).
        if self.state.tab != EditorTab::Costumes {
            self.asset_selection[AssetKind::Costumes as usize] = None;
        }
        for ev in self.rt.poll() {
            if matches!(ev, rw_core::Event::DismissPopups) {
                self.dismiss_popups = true;
            }
            if matches!(ev, rw_core::Event::ProjectLoaded) {
                self.pending_block = None;
                self.asset_selection = [None, None];
                self.costume_names = None;
                self.sound_counts = None;
                #[cfg(all(target_arch = "wasm32", feature = "pixeltest"))]
                if let Some(driver) = &mut self.pixel_test {
                    driver.project_loaded();
                }
            }
            if let rw_core::Event::StageSizeChanged { width, height } = ev {
                self.state.custom_stage_size = StageSize {
                    width: width as f32,
                    height: height as f32,
                };
            }
            if let rw_core::Event::WindowFullscreenChanged { fullscreen } = ev {
                self.last_embedded_fullscreen = fullscreen;
            }
            if let rw_core::Event::RouteChanged {
                player_only,
                fullscreen,
                ..
            } = ev
                && !self.state.embedded
            {
                self.last_route_state = Some((player_only, fullscreen));
            }
            self.state.apply(&ev);
            match &ev {
                rw_core::Event::RouteChanged { project_id, .. }
                | rw_core::Event::ProjectMetadata { project_id, .. } => {
                    if let Some(id) = project_id {
                        self.featured.select_project(&self.state, id);
                    } else {
                        self.featured.sync_mount(&self.state);
                    }
                }
                _ => {}
            }
            if matches!(ev, rw_core::Event::TargetsUpdate { .. }) {
                let costumes_tab = self.state.tab == EditorTab::Costumes;
                let selection = &mut self.asset_selection[AssetKind::Costumes as usize];
                if let Some(target) = self.state.editing() {
                    sync_costume_selection(selection, &mut self.costume_names, target, costumes_tab);
                } else {
                    *selection = None;
                }
                if self.state.select_last_sound_on_next_update
                    && let Some(target) = self.state.editing()
                    && !target.sounds.is_empty()
                {
                    let idx = target.sounds.len() - 1;
                    self.asset_selection[AssetKind::Sounds as usize] =
                        Some((target.id.clone(), idx));
                    self.sound.set_selected_index(idx);
                    self.state.select_last_sound_on_next_update = false;
                }
            }
            self.blocks.on_event(&ev);
            self.paint.on_event(&ev);
            self.sound.on_event(&ev);
            self.addons.on_event(&ev);
            if let rw_core::Event::TargetsUpdate {
                targets,
                editing_target,
            } = &ev
            {
                if let Some(target_id) = editing_target.as_ref()
                    && let Some(target) = targets.iter().find(|t| &t.id == target_id)
                {
                    let new_count = target.sounds.len();
                    if self
                        .sound_counts
                        .as_ref()
                        .is_some_and(|(id, count)| id == target_id && new_count > *count)
                        && !self.sound.take_skip_auto_select()
                    {
                        let idx = new_count - 1;
                        self.asset_selection[AssetKind::Sounds as usize] =
                            Some((target_id.clone(), idx));
                        self.sound.set_selected_index(idx);
                    }
                    self.sound_counts = Some((target_id.clone(), new_count));
                } else {
                    self.sound_counts = None;
                }
            }
        }
    }
}

/// 画面全体の配置。すべて CSS px（= egui の point）。
#[derive(Clone, Copy, Debug)]
struct Layout {
    menu_bar: Rect,
    body: Rect,
    tab_list: Rect,
    tab_panel: Rect,
    stage_header: Rect,
    stage_frame: Rect,
    stage_rect: Rect,
    target_wrapper: Rect,
    display: DisplaySize,
    custom: StageSize,
}

impl Layout {
    #[cfg(test)]
    fn new(viewport: Rect, custom: StageSize, mode: StageSizeMode) -> Self {
        Self::new_with_rtl(viewport, custom, mode, rw_i18n::is_rtl())
    }

    #[cfg(test)]
    fn new_with_rtl(viewport: Rect, custom: StageSize, mode: StageSizeMode, rtl: bool) -> Self {
        Self::new_with_options(viewport, custom, mode, rtl, false)
    }

    #[cfg(test)]
    fn new_with_options(
        viewport: Rect,
        custom: StageSize,
        mode: StageSizeMode,
        rtl: bool,
        stage_on_left: bool,
    ) -> Self {
        Self::new_with_compact(
            viewport,
            custom,
            mode,
            rtl,
            stage_on_left,
            rw_addons::theme::CompactMetrics::NORMAL,
        )
    }

    fn new_with_compact(
        viewport: Rect,
        custom: StageSize,
        mode: StageSizeMode,
        rtl: bool,
        stage_on_left: bool,
        compact: rw_addons::theme::CompactMetrics,
    ) -> Self {
        let custom = clamp_stage_size(custom);
        let unconstrained =
            viewport.width() >= UNCONSTRAINED_WIDTH + (custom.width - FIXED_WIDTH).max(0.0);
        let display = resolve_stage_size(mode, unconstrained);
        let (stage_width, stage_height) = stage_dimensions(display, custom);

        // `.page-wrapper { min-width: 1024px + max(0, customStageSize.width - 480);
        //                 min-height: 640px + max(0, customStageSize.height - 360) }`
        let page_width = viewport
            .width()
            .max(PAGE_MIN_WIDTH + (custom.width - FIXED_WIDTH).max(0.0));
        let page_height = viewport
            .height()
            .max(PAGE_MIN_HEIGHT + (custom.height - metrics::STAGE_HEIGHT).max(0.0));

        let menu_bar_h = compact.menu_bar_height;
        let tab_h = compact.tab_height;
        let stage_header_h = compact.stage_header_height;

        let menu_bar = Rect::from_min_size(viewport.min, vec2(viewport.width(), menu_bar_h));
        let body = Rect::from_min_size(
            pos2(viewport.min.x, viewport.min.y + menu_bar_h),
            vec2(page_width, page_height - menu_bar_h),
        );

        // `.editor-wrapper { flex-basis: calc(1024px - 408px - (($space + 1px) * 2)) }` は
        // flex-grow 1 で伸び、ステージ列はステージ幅 + 左右の $space で決まる。
        // RTL ではステージ列が左、エディタ列が右になる（`flex-direction: row` + `dir="rtl"`）。
        // `editor-stage-left` は `flex-direction: row-reverse` なので RTL と XOR で左右が反転する。
        let stage_left = rtl ^ stage_on_left;
        let stage_outer_width = stage_width.max(min_stage_width(display)) + 2.0;
        let stage_col_width = stage_outer_width + metrics::SPACE * 2.0;
        let (editor, stage_target) = if stage_left {
            let stage_target =
                Rect::from_min_max(body.min, pos2(body.min.x + stage_col_width, body.max.y));
            let editor = Rect::from_min_max(pos2(stage_target.max.x, body.min.y), body.max);
            (editor, stage_target)
        } else {
            let stage_target = Rect::from_min_max(
                pos2(body.max.x - stage_col_width, body.min.y),
                pos2(body.max.x, body.max.y),
            );
            let editor = Rect::from_min_max(body.min, pos2(stage_target.min.x, body.max.y));
            (editor, stage_target)
        };

        let tab_list_w = TAB_LIST_WIDTH.min(editor.width());
        let tab_list = if rtl {
            Rect::from_min_size(
                pos2(editor.max.x - tab_list_w, editor.min.y),
                vec2(tab_list_w, tab_h),
            )
        } else {
            Rect::from_min_size(editor.min, vec2(tab_list_w, tab_h))
        };
        let tab_panel = Rect::from_min_max(
            pos2(editor.min.x, tab_list.max.y),
            pos2(editor.max.x, editor.max.y),
        );

        let stage_wrapper = Rect::from_min_size(
            pos2(stage_target.min.x + metrics::SPACE, body.min.y),
            vec2(stage_col_width - metrics::SPACE * 2.0, body.height()),
        );
        let stage_header = Rect::from_min_size(
            stage_wrapper.min,
            vec2(stage_wrapper.width(), stage_header_h),
        );
        // `.stage { border: 1px ... }` は content-box なので、枠の外側は +2px。
        let frame_w = stage_width + STAGE_BORDER * 2.0;
        let stage_offset_x = ((stage_wrapper.width() - frame_w) / 2.0).max(0.0).floor();
        let stage_frame = Rect::from_min_size(
            pos2(stage_wrapper.min.x + stage_offset_x, stage_header.max.y),
            vec2(frame_w, stage_height + STAGE_BORDER * 2.0),
        );
        let stage_rect = stage_frame.shrink(STAGE_BORDER);
        // `.target-wrapper { padding-top: $space }`
        let target_wrapper = Rect::from_min_max(
            pos2(stage_wrapper.min.x, stage_frame.max.y + metrics::SPACE),
            pos2(stage_wrapper.max.x, body.max.y),
        );

        Self {
            menu_bar,
            body,
            tab_list,
            tab_panel,
            stage_header,
            stage_frame,
            stage_rect,
            target_wrapper,
            display,
            custom,
        }
    }

    /// `.stage-menu-wrapper`（ヘッダー内の 44px の行）。
    fn stage_menu(&self) -> Rect {
        self.stage_header
    }

    fn hide_stage(&mut self, rtl: bool, stage_on_left: bool) {
        if stage_on_left {
            let header_w = 242.0_f32;
            let shift = 258.0_f32;
            if rtl {
                self.stage_header = Rect::from_min_max(
                    pos2(
                        self.body.right() - metrics::SPACE - header_w,
                        self.body.top(),
                    ),
                    pos2(self.body.right() - metrics::SPACE, self.tab_list.bottom()),
                );
                let tab_right =
                    (self.body.right() - shift).max(self.body.left() + self.tab_list.width());
                self.tab_list = Rect::from_min_size(
                    pos2(tab_right - self.tab_list.width(), self.body.top()),
                    self.tab_list.size(),
                );
            } else {
                self.stage_header = Rect::from_min_max(
                    pos2(self.body.left() + metrics::SPACE, self.body.top()),
                    pos2(
                        self.body.left() + metrics::SPACE + header_w,
                        self.tab_list.bottom(),
                    ),
                );
                self.tab_list = Rect::from_min_size(
                    pos2(self.body.left() + shift, self.body.top()),
                    self.tab_list.size(),
                );
            }
            self.tab_panel = Rect::from_min_max(
                pos2(self.body.left(), self.tab_list.bottom()),
                self.body.max,
            );
            return;
        }
        self.tab_list = if rtl {
            Rect::from_min_size(
                pos2(self.body.right() - self.tab_list.width(), self.body.top()),
                self.tab_list.size(),
            )
        } else {
            Rect::from_min_size(self.body.min, self.tab_list.size())
        };
        self.tab_panel = Rect::from_min_max(
            pos2(self.body.left(), self.tab_list.bottom()),
            self.body.max,
        );
        self.stage_header = if rtl {
            Rect::from_min_max(
                pos2(self.body.left() + metrics::SPACE, self.body.top()),
                pos2(self.body.right(), self.tab_list.bottom()),
            )
        } else {
            Rect::from_min_max(
                self.body.min,
                pos2(self.body.right() - metrics::SPACE, self.tab_list.bottom()),
            )
        };
    }

    /// 固定 large ステージを選べるか（`StageHeader.showFixedLargeSize`）。
    fn show_fixed_large(&self) -> bool {
        show_fixed_large_size(self.custom)
    }
}

/// 0 除算や負のサイズでレイアウトが壊れないようにする。
fn clamp_stage_size(custom: StageSize) -> StageSize {
    StageSize {
        width: custom.width.max(1.0),
        height: custom.height.max(1.0),
    }
}

/// `resolveStageSize`
fn resolve_stage_size(mode: StageSizeMode, unconstrained: bool) -> DisplaySize {
    match mode {
        StageSizeMode::Small => DisplaySize::Small,
        StageSizeMode::Large => DisplaySize::Large,
        StageSizeMode::Full => {
            if unconstrained {
                DisplaySize::Full
            } else {
                DisplaySize::Constrained
            }
        }
        // 表示専用の解決済み状態。トグルからは選ばれない。
        StageSizeMode::Constrained => DisplaySize::Constrained,
    }
}

/// `showFixedLargeSize`: constrained の方が固定 large より広いときだけ large を出す。
fn show_fixed_large_size(custom: StageSize) -> bool {
    custom.width * CONSTRAINED_SCALE > FIXED_WIDTH
}

/// `getStageDimensions`（全画面でないとき）。端数は CSS と同じく四捨五入する。
fn stage_dimensions(display: DisplaySize, custom: StageSize) -> (f32, f32) {
    let (width, height) = match display {
        DisplaySize::Large => {
            let scale = FIXED_WIDTH / custom.width;
            (FIXED_WIDTH, scale * custom.height)
        }
        DisplaySize::Small => {
            let width = FIXED_WIDTH * 0.5;
            (width, (width / custom.width) * custom.height)
        }
        DisplaySize::Constrained => (
            CONSTRAINED_SCALE * custom.width,
            CONSTRAINED_SCALE * custom.height,
        ),
        DisplaySize::Full => (custom.width, custom.height),
    };
    (width.round(), height.round())
}

/// `getMinWidth`: ステージ領域の最小幅（枠の 2px は含まない）。
fn min_stage_width(display: DisplaySize) -> f32 {
    match display {
        DisplaySize::Large => FIXED_WIDTH,
        DisplaySize::Small => FIXED_WIDTH * 0.5,
        DisplaySize::Constrained => FIXED_WIDTH * CONSTRAINED_SCALE,
        DisplaySize::Full => FIXED_WIDTH,
    }
}

/// `getStageDimensions(..., isFullScreen = true)`。
fn fullscreen_stage_dimensions(
    viewport: Rect,
    custom: StageSize,
    max_scale: Option<f32>,
) -> (f32, f32) {
    let custom = clamp_stage_size(custom);
    let mut height = (viewport.height() - HEADER_HEIGHT - FULLSCREEN_SPACING_ADJUSTMENT).max(0.0);
    let mut width = height * (custom.width / custom.height);
    // `lib/screen-utils.js:57-62`: `maxWidth = min(innerWidth, scale * customStageSize.width)`
    // (the JS expression is `maxScaleParam ? Math.min(...) : innerWidth`, so a falsy
    // `0`/`NaN` falls back to the full viewport width).
    let max_width = match max_scale {
        Some(scale) if scale.is_finite() && scale != 0.0 => {
            viewport.width().min(scale * custom.width)
        }
        _ => viewport.width(),
    };
    if width > max_width {
        width = max_width;
        height = width * (custom.height / custom.width);
    }
    (width.round(), height.round())
}

/// The player uses ordinary document scrolling (scratch-gui playground/interface.css:40-63).
/// Pass CSS-pixel deltas straight through to the nested scroll areas. Keeping
/// them out of egui's smoothing queue lets a reverse notch work immediately
/// after a large delta has already reached either end.
#[cfg(any(target_arch = "wasm32", test))]
fn take_player_point_wheel(events: &mut Vec<egui::Event>) -> egui::Vec2 {
    let mut sum = egui::Vec2::ZERO;
    events.retain(|event| {
        if let egui::Event::MouseWheel {
            unit: egui::MouseWheelUnit::Point,
            delta,
            phase: egui::TouchPhase::Move,
            modifiers,
            ..
        } = event
            && *modifiers == egui::Modifiers::NONE
        {
            sum += *delta;
            false
        } else {
            true
        }
    });
    sum
}

/// egui low-pass filters a discrete mouse-wheel notch over roughly 0.2 s: a `Point` wheel event
/// whose length is >= 8 goes to `unprocessed_wheel_delta` and only ~32 % of the remainder is
/// applied per 60 Hz frame (`egui-0.37 src/input_state/wheel_state.rs:154-180,187-211`). TurboWarp
/// scrolls on the frame the notch arrives: `scratch-blocks core/flyout_horizontal.js:275-302`
/// assigns the scrollbar position straight from the wheel delta, and every browser scroll
/// container under scratch-gui (sprite list, asset list, library grid, menu submenus) applies the
/// notch immediately. egui applies a sub-8-point `Point` delta in full on the current frame
/// (`wheel_state.rs:169-178`), so split each larger notch into pieces below that threshold.
fn split_wheel_events(events: &mut Vec<egui::Event>) {
    // `wheel_state.rs:170` (`delta.length() < 8.0`).
    const EGUI_SMOOTH_POINT_THRESHOLD: f32 = 8.0;
    // Half the threshold, so float rounding can never push a piece back over the limit.
    const PIECE_MAX: f32 = EGUI_SMOOTH_POINT_THRESHOLD / 2.0;
    // Real wheels send at most a few hundred points per notch; this only guards against a
    // pathological delta (a trackpad fling) blowing up the event list.
    const MAX_PIECES: f32 = 64.0;

    if !events.iter().any(|event| {
        matches!(
            event,
            egui::Event::MouseWheel {
                unit: egui::MouseWheelUnit::Point,
                delta,
                ..
            } if delta.length() >= EGUI_SMOOTH_POINT_THRESHOLD
        )
    }) {
        return;
    }
    let mut split = Vec::with_capacity(events.len());
    for event in events.drain(..) {
        match event {
            egui::Event::MouseWheel {
                unit: egui::MouseWheelUnit::Point,
                delta,
                phase,
                source,
                modifiers,
            } if delta.length() >= EGUI_SMOOTH_POINT_THRESHOLD => {
                let pieces = (delta.length() / PIECE_MAX).ceil().clamp(1.0, MAX_PIECES);
                let piece = delta / pieces;
                for _ in 0..pieces as usize {
                    split.push(egui::Event::MouseWheel {
                        unit: egui::MouseWheelUnit::Point,
                        delta: piece,
                        phase,
                        source,
                        modifiers,
                    });
                }
            }
            other => split.push(other),
        }
    }
    *events = split;
}

#[cfg(target_arch = "wasm32")]
impl RustWarpApp {
    fn web_input_hook(&mut self, ctx: &egui::Context, input: &mut egui::RawInput) {
        let (Some(canvas), Some(window)) = (&self.canvas, web_sys::window()) else {
            return;
        };
        // Chromium can report CSS pixels in devicePixelContentBoxSize under DPR emulation.
        // The backing store and egui's viewport must both use the browser's actual DPR.
        let dpr = window.device_pixel_ratio();
        let width = (f64::from(canvas.client_width()) * dpr).round() as u32;
        let height = (f64::from(canvas.client_height()) * dpr).round() as u32;
        if width == 0 || height == 0 {
            return;
        }
        if width.abs_diff(canvas.width()) > 1 || height.abs_diff(canvas.height()) > 1 {
            canvas.set_width(width);
            canvas.set_height(height);
            let pixels_per_point = dpr as f32 * ctx.zoom_factor();
            input.screen_rect = Some(Rect::from_min_size(
                egui::Pos2::ZERO,
                vec2(width as f32, height as f32) / pixels_per_point,
            ));
        }

        // eframe 0.37 omits PointerMoved during web dragover/drop; inject live coordinates
        // captured by web/main.js so drop-zone hit-testing & highlights track the cursor.
        if !input.hovered_files.is_empty() || !input.dropped_files.is_empty() {
            if let Ok(dp) = js_sys::Reflect::get(&window, &"__rwDragPointer".into())
                && !dp.is_undefined()
                && !dp.is_null()
            {
                let x = js_sys::Reflect::get(&dp, &"x".into())
                    .ok()
                    .and_then(|v| v.as_f64());
                let y = js_sys::Reflect::get(&dp, &"y".into())
                    .ok()
                    .and_then(|v| v.as_f64());
                if let (Some(x), Some(y)) = (x, y) {
                    let zoom = ctx.zoom_factor().max(0.001);
                    let pos = pos2(x as f32 / zoom, y as f32 / zoom);
                    input.events.push(egui::Event::PointerMoved(pos));
                }
                if !input.dropped_files.is_empty() {
                    let _ = js_sys::Reflect::set(&dp, &"active".into(), &false.into());
                }
            }
        }
    }
}

impl eframe::App for RustWarpApp {
    fn raw_input_hook(&mut self, ctx: &egui::Context, input: &mut egui::RawInput) {
        #[cfg(target_arch = "wasm32")]
        {
            self.web_input_hook(ctx, input);
            if let Ok(wheel) = project_page::take_player_wheel()
                && homepage::is_player_document(&self.state)
            {
                for event in wheel.chunks_exact(4) {
                    let unit = match event[3] as u32 {
                        0 => egui::MouseWheelUnit::Point,
                        1 => egui::MouseWheelUnit::Line,
                        2 => egui::MouseWheelUnit::Page,
                        _ => continue,
                    };
                    input.events.push(egui::Event::PointerMoved(
                        pos2(event[0], event[1]) / ctx.zoom_factor(),
                    ));
                    input.events.push(egui::Event::MouseWheel {
                        unit,
                        delta: vec2(0.0, -event[2]),
                        phase: egui::TouchPhase::Move,
                        source: egui::MouseWheelSource::Unknown,
                        modifiers: egui::Modifiers::default(),
                    });
                }
            }
            if homepage::is_player_document(&self.state) {
                self.player_wheel_delta = take_player_point_wheel(&mut input.events) / ctx.zoom_factor();
            }
        }
        #[cfg(not(target_arch = "wasm32"))]
        let _ = ctx;
        split_wheel_events(&mut input.events);
    }

    fn persist_egui_memory(&self) -> bool {
        !self.addons.is_settings_page()
    }

    fn clear_color(&self, _visuals: &egui::Visuals) -> [f32; 4] {
        if cfg!(target_arch = "wasm32") {
            [0.0; 4]
        } else {
            egui::Color32::from_rgba_unmultiplied(12, 12, 12, 180).to_normalized_gamma_f32()
        }
    }

    fn ui(&mut self, ui: &mut egui::Ui, _frame: &mut eframe::Frame) {
        let _scroll_perf = rw_gui::scroll_span("app-ui");
        let ctx = ui.ctx().clone();
        #[cfg(target_arch = "wasm32")]
        let perf_start = web_assets::take_startup_first_pass().then(perf_now);
        #[cfg(not(target_arch = "wasm32"))]
        let perf_start: Option<f64> = None;
        #[cfg(target_arch = "wasm32")]
        if perf_start.is_some() {
            startup_mark("first-egui-begin");
        }
        self.pump_events();
        #[cfg(target_arch = "wasm32")]
        {
            let delta = std::mem::take(&mut self.player_wheel_delta);
            if homepage::is_player_document(&self.state) {
                ctx.input_mut(|input| input.smooth_scroll_delta += delta);
            }
        }
        rw_theme::text::set_rtl(rw_i18n::is_rtl());
        let viewport_size = ctx.content_rect().size();
        let resized = self
            .last_viewport_size
            .is_some_and(|prev| (prev - viewport_size).length_sq() > 0.25);
        self.last_viewport_size = Some(viewport_size);
        if resized {
            egui::Popup::close_all(&ctx);
        }
        rw_theme::begin_frame_popups(&ctx, self.dismiss_popups || resized);
        #[cfg(target_arch = "wasm32")]
        if let Some(root) = web_sys::window()
            .and_then(|w| w.document())
            .and_then(|d| d.document_element())
        {
            let dir = if rw_i18n::is_rtl() { "rtl" } else { "ltr" };
            if root.get_attribute("dir").as_deref() != Some(dir) {
                let _ = root.set_attribute("dir", dir);
            }
        }
        #[cfg(all(target_arch = "wasm32", feature = "pixeltest"))]
        let capture = pixel_test::prepare(self, &ctx);
        #[cfg(all(target_arch = "wasm32", feature = "pixeltest"))]
        if capture
            .as_deref()
            .is_some_and(|name| name.starts_with("homepage"))
        {
            // capture-reference.mjs serves the opened homepage fixture.
            self.featured.open_for_homepage_fixture();
        }
        #[cfg(not(all(target_arch = "wasm32", feature = "pixeltest")))]
        let capture: Option<String> = None;
        #[cfg(target_arch = "wasm32")]
        if !self.state.embedded
            && capture.is_none()
            && let Some(prefs) = self.pending_system_prefs.take()
        {
            self.apply_theme(&ctx, prefs);
        }
        self.apply_appearance(&ctx);
        #[cfg(target_arch = "wasm32")]
        if web_assets::take_locale_installed() && self.state.is_default_title {
            self.state.project_title = rw_i18n::t("tw.gui.defaultProjectTitle", "Project");
        }
        #[cfg(target_arch = "wasm32")]
        if !self.state.embedded {
            let title_key = (
                self.state.project_title.clone(),
                self.state.is_default_title,
                rw_i18n::locale_code(),
            );
            if title_key != self.last_doc_title_key {
                self.last_doc_title_key = title_key;
                sync_document_title(&self.state);
            }
        }
        self.addons
            .before_frame(&ctx, &mut self.state, self.rt.as_mut());
        let theme = self.theme.clone();
        ctx.data_mut(|data| data.insert_temp(egui::Id::unique("rw_block_theme"), theme.blocks));
        let mut changed_theme = None;
        let rt = self.rt.as_mut();
        let state = &mut self.state;
        if self.fullscreen_exit != self.addons.runtime().fullscreen_exit {
            self.fullscreen_exit = self.addons.runtime().fullscreen_exit;
            state.fullscreen = false;
        }
        if state.tab == EditorTab::Variables && !self.addons.variable_manager_enabled() {
            state.tab = EditorTab::Sounds;
        }
        if state.tab != EditorTab::Sounds || state.fullscreen {
            self.sound.hide();
        }
        let show_paint = state.tab == EditorTab::Costumes
            && !state.fullscreen
            && !state.player_only
            && !state.embedded;
        #[cfg(target_arch = "wasm32")]
        web_assets::set_paint_visible(show_paint);
        if self.paint_visible && !show_paint {
            self.paint.hide(rt);
        }
        self.paint_visible = show_paint;

        // `StageHeader.checkInvalidStageSizeMode`: large が選べない環境では full にする。
        if state.stage_size == StageSizeMode::Large
            && !show_fixed_large_size(state.custom_stage_size)
        {
            state.stage_size = StageSizeMode::Full;
        }

        let viewport = ui.max_rect();
        let mut location = None;
        // プロジェクトページ（プレイヤー画面）の矩形を毎フレーム記録し直す。
        // メニューバーが同じフレームで先に描いた See inside / See Project Page の
        // 矩形もここで引き継ぐ（`window.__rustwarpProjectPage()`、CI の
        // `web/tests/project-page.mjs` が読む）。
        project_page::probe_begin_frame(&ctx);
        #[cfg(target_arch = "wasm32")]
        {
            project_page::reset_featured_scrollbar(&ctx);
            let size = if state.player_only {
                project_page::browser_root_font_size().unwrap_or(rw_theme::REM)
            } else {
                rw_theme::REM
            };
            rw_theme::set_player_root_font_size(&ctx, size);
        }

        if capture.as_deref() == Some("addon-settings") || self.addons.settings_visible(&ctx) {
            self.addons
                .show_settings(ui, &theme, rw_i18n::locale_code());
            state.stage_rect = None;
        } else if let Some(message) = rw_core::crash_message() {
            // `containers/error-boundary.jsx:78-84` returns `<CrashMessage>` instead of
            // `this.props.children`, so `containers/gui.jsx:79-91` never runs: there is no menu bar,
            // no stage, no panels and no modal behind the screen, only `.crash-wrapper`.
            rw_gui::drop_zones::DropZones::clear(&ctx);
            self.paint.hide(rt);
            self.sound.hide();
            self.backpack
                .layout(&ctx, Rect::NOTHING, self.addons.active(), false);
            state.stage_rect = None;
            // Editor and fullscreen: `.crash-wrapper` is the whole document.
            rw_gui::modals::crash_message::show(ui, viewport, &message, None, true, rt, &theme);
        } else if state.embedded {
            self.backpack
                .layout(&ctx, Rect::NOTHING, self.addons.active(), false);
            show_embed(ui, state, rt, &theme, viewport, &mut self.addons);
            if state.fullscreen != self.last_embedded_fullscreen {
                self.last_embedded_fullscreen = state.fullscreen;
                rt.send(rw_core::Command::Raw {
                    method: "tw.setWindowFullscreen".into(),
                    args_json: format!("[{}]", state.fullscreen),
                });
            }
        } else if (capture.as_deref() == Some("stage-player") || state.player_only)
            && !state.fullscreen
        {
            self.backpack
                .layout(&ctx, Rect::NOTHING, self.addons.active(), false);
            changed_theme = show_player(
                ui,
                state,
                rt,
                &theme,
                viewport,
                capture.as_deref() == Some("stage-player"),
                &mut self.addons,
                &mut self.featured,
            );
        } else if state.fullscreen {
            self.backpack
                .layout(&ctx, Rect::NOTHING, self.addons.active(), false);
            // 全画面時は通常のエディター UI を描かない（DOM 上は後ろに残るが、
            // オーバーレイが全面を覆うので見えない）。同じ widget ID の重複も避ける。
            show_fullscreen(ui, state, rt, &theme, viewport, &mut self.addons);
        } else {
            rw_gui::drop_zones::DropZones::clear(&ctx);
            rw_gui::drop_zones::DropZones::update(&ctx, |zones| {
                zones.editor_root = Some(viewport);
            });
            let rtl = rw_i18n::is_rtl();
            let stage_hidden = self.addons.stage_hidden();
            let stage_on_left = self.addons.active().stage_on_left();
            let stage_radius = self.addons.active().stage_radius(STAGE_RADIUS as f32);
            let custom = clamp_stage_size(state.custom_stage_size);
            let min_w = PAGE_MIN_WIDTH + (custom.width - FIXED_WIDTH).max(0.0);
            let min_h = PAGE_MIN_HEIGHT + (custom.height - metrics::STAGE_HEIGHT).max(0.0);
            // `containers/gui.jsx:231-232`: `.page-wrapper` scrolls only below its
            // 1024x640 minimum (plus any custom-stage extra). At or above it the editor
            // is exactly the viewport and TurboWarp shows no page scrollbar.
            let needs_scroll = viewport.width() < min_w || viewport.height() < min_h;

            let compact = self.addons.active().compact();
            let variable_manager = self.addons.variable_manager_enabled();
            // Library dialogs fill the viewport with an opaque background. Skip the
            // covered editor and its stage canvas until the dialog closes.
            let library_covers_editor = state.modals.library_kind.is_some()
                && state.modals.pending_library_select.is_none();
            let mut render_editor =
                |ui: &mut egui::Ui, page_rect: Rect, location: &mut Option<Location>| {
                    if library_covers_editor {
                        state.stage_rect = None;
                        return;
                    }
                    let mut layout = Layout::new_with_compact(
                        page_rect,
                        state.custom_stage_size,
                        state.stage_size,
                        rtl,
                        !stage_hidden && stage_on_left,
                        compact,
                    );
                    if stage_hidden {
                        layout.hide_stage(rtl, stage_on_left);
                    }

                    // メニューバー
                    let menu_start = perf_start.map(|_| perf_now());
                    component_ui(ui, layout.menu_bar, |ui| {
                        changed_theme = rw_gui::menu_bar::show(ui, state, rt, &theme);
                    });
                    if let Some(start) = menu_start {
                        perf_measure("first-pass-menu-bar", start, perf_now());
                    }

                    // `.body-wrapper { background-color: $ui-primary }`。
                    // ステージの矩形は透明のまま残し、下の scratch-render canvas を見せる。
                    if stage_hidden {
                        ui.painter().rect_filled(layout.body, 0.0, theme.ui_primary);
                    } else {
                        paint_stage_surround(
                            ui,
                            layout.body,
                            layout.stage_frame,
                            theme.ui_primary,
                            stage_radius,
                        );
                    }

                    // Sync active editor tab to the JS addon runtime (for editor-devtools shortcuts).
                    self.addons.set_editor_tab(match state.tab {
                        EditorTab::Code => 0,
                        EditorTab::Costumes => 1,
                        EditorTab::Sounds => 2,
                        EditorTab::Variables => 3,
                    });

                    // Consume Escape for an active Find Bar BEFORE tab editors (paint / sound) run so
                    // they cannot steal 1st Escape from Find Bar's two-stage Escape handling.
                    {
                        let allow_find = !state.modals.blocks_input();
                        let (settings, tools) = self.addons.blocks();
                        tools.pre_handle_find_escape(&ctx, settings, allow_find);                    }

                    if state.tab != EditorTab::Code {
                        state.dragging_block = false;
                        state.block_drop_feedback = None;
                    }

                    // タブパネル（ブロック / コスチューム / 音）
                    let strip = self.backpack.layout(
                        &ctx,
                        layout.tab_panel,
                        self.addons.active(),
                        self.addons.show_backpack(),
                    );
                    let tab_panel = tab_panel_above_backpack(layout.tab_panel, strip);
                    component_ui(ui, tab_panel, |ui| match state.tab {
                        EditorTab::Code => {
                            let blocks_start = perf_start.map(|_| perf_now());
                            self.blocks
                                .set_script_drop_zone(self.backpack.script_drop_zone(&ctx));
                            self.blocks
                                .set_executing_blocks(&self.addons.runtime().executing_blocks);
                            self.blocks.show(ui, state, rt, &theme);
                            let (settings, tools) = self.addons.blocks();
                            self.blocks.show_insert(&ctx, settings, tools, rt);
                            if let Some(start) = blocks_start {
                                perf_measure("first-pass-blocks", start, perf_now());
                            }
                            *location = tools.find_history(&ctx, settings);
                            if let Some((target, block)) = self.pending_block.as_ref()
                                && self.blocks.current_target() == Some(target)
                                && self.blocks.focus_block(block)
                            {
                                self.pending_block = None;
                                ctx.request_repaint();
                            }
                            if let Some(target) = state.editing_target.as_deref()
                                && let Some(script) = self.blocks.take_script_drop()
                            {
                                self.backpack.save_script(
                                    &ctx,
                                    target,
                                    script.block,
                                    script.block_ids,
                                    script.thumbnail,
                                );
                            }
                            if let Some(pointer) = ctx.input(|input| input.pointer.interact_pos())
                                && let Some((rect, position)) = self.blocks.workspace_drop(pointer)
                            {
                                backpack::accept(
                                    &ctx,
                                    rect,
                                    state.editing_target.as_deref(),
                                    &[BackpackKind::Script],
                                    Some(position),
                                );
                            }
                        }
                        EditorTab::Costumes | EditorTab::Sounds => {
                            let kind = if state.tab == EditorTab::Costumes {
                                AssetKind::Costumes
                            } else {
                                AssetKind::Sounds
                            };
                            let outer = ui.max_rect();
                            if kind == AssetKind::Sounds {
                                asset_list::draw_sound_wrapper(ui.painter(), outer, &theme, rtl);
                            } else {
                                asset_list::draw_wrapper(ui.painter(), outer, &theme);
                            }
                            let inner = outer.shrink(1.0);
                            let selection = &mut self.asset_selection[kind as usize];
                            let selected = selection
                                .as_ref()
                                .and_then(|(id, index)| {
                                    (Some(id) == state.editing_target.as_ref()).then_some(*index)
                                })
                                .or_else(|| {
                                    (kind == AssetKind::Sounds).then(|| self.sound.selected_index())
                                });
                            let mut selector_w =
                                asset_list::selector_width_for(&ctx, kind, inner.width());
                            if kind == AssetKind::Costumes
                                && state.editing().is_some_and(|target| {
                                    target.costumes.get(selected.unwrap_or(target.current_costume))
                                        .is_some_and(|costume| costume.data_format.eq_ignore_ascii_case("svg"))
                                })
                                && let Some(preferred) = rw_paint::rtl_vector_editor_preferred_width(&ctx)
                            {
                                selector_w = asset_list::selector_width_for_paint_basis(
                                    &ctx, inner.width(), selector_w, preferred,
                                );
                            }
                            let (selector_rect, detail) = asset_pane_rects(outer, selector_w, rtl);
                            let selected = component_ui(ui, selector_rect, |ui| {
                                asset_list::show_kind(ui, state, rt, &theme, kind, selected)
                            });
                            *selection = state.editing_target.clone().zip(selected);
                            if let Some(restored) = backpack::accept(
                                &ctx,
                                selector_rect,
                                state.editing_target.as_deref(),
                                &[BackpackKind::Costume, BackpackKind::Sound],
                                None,
                            ) {
                                state.tab = if restored == BackpackKind::Sound {
                                    EditorTab::Sounds
                                } else {
                                    EditorTab::Costumes
                                };
                            }
                            asset_list::draw_detail_border(ui.painter(), detail, &theme);
                            match kind {
                                AssetKind::Costumes => {
                                    component_ui(ui, detail, |ui| {
                                        self.paint.show_with_addons(
                                            ui,
                                            state,
                                            rt,
                                            &theme,
                                            selected,
                                            Some(&mut self.addons),
                                        );
                                    });
                                    if self.paint.take_open_fonts_modal() {
                                        state.modals.open(rw_core::ModalKind::Fonts);
                                    }
                                }
                                AssetKind::Sounds => {
                                    if let Some(index) = selected {
                                        self.sound.set_selected_index(index);
                                    }
                                    let editor = sound_editor_rect(detail, rtl);
                                    // 選択範囲のハンドルは詳細エリアの外にはみ出す（TurboWarp と同じ）ので切り抜かない。
                                    let mut child = ui.new_child(
                                        UiBuilder::new()
                                            .max_rect(editor)
                                            .layout(egui::Layout::top_down(Align::Min)),
                                    );
                                    self.sound.set_folders_enabled(
                                        self.addons.active().enabled("folders"),
                                    );
                                    self.sound.set_hide_labels(compact.hide_labels);
                                    self.sound.show(&mut child, state, rt, &theme);
                                }
                            }
                        }
                        EditorTab::Variables => {
                            self.addons.show_variable_manager(ui, state, &theme);
                        }
                    });

                    if state.tab == EditorTab::Code {
                        rw_gui::target_pane::show_watermark(ui, state, tab_panel);
                    }

                    // タブ（パネルの上に 1px 重なる）
                    let tabs_start = perf_start.map(|_| perf_now());
                    let (settings, tools) = self.addons.blocks();
                    let find_bar_enabled = settings.enabled("find-bar");
                    // reference/scratch-gui/src/addons/addons/find-bar/userstyle.css:48–53.
                    let tab_list = if find_bar_enabled {
                        Rect::from_min_max(
                            pos2(layout.tab_panel.left(), layout.tab_list.top()),
                            pos2(layout.tab_panel.right(), layout.tab_list.bottom()),
                        )
                    } else {
                        layout.tab_list
                    };
                    let tabs_end = tabs_bar::show(
                        ui,
                        state,
                        &theme,
                        tab_list,
                        variable_manager,
                        find_bar_enabled,
                        compact,
                    );
                    if let Some(start) = tabs_start {
                        perf_measure("first-pass-tabs", start, perf_now());
                    }
                    // reference/scratch-gui/src/addons/addons/find-bar/userscript.js:62–69.
                    if find_bar_enabled
                        && matches!(
                            state.tab,
                            EditorTab::Code | EditorTab::Costumes | EditorTab::Sounds
                        )
                        && let Some(area) = find_bar_rect(tabs_end, tab_list, rtl)
                    {
                        let allow_find = !state.modals.blocks_input();
                        // `find_items` walks every script (and re-walks them per custom block), so
                        // it only runs while the dropdown is open (`find-bar/userscript.js:80-115`)
                        // and is memoized in `rw-blocks`.
                        let find_items = if tools.find_is_open() {
                            self.blocks.find_items(state)
                        } else {
                            std::rc::Rc::new(Vec::new())
                        };
                        let choice = component_ui(ui, area, |ui| {
                            tools.show_find_themed(
                                ui,
                                settings,
                                &theme,
                                find_items.as_slice(),
                                allow_find,
                            )
                        });
                        if choice.is_some() {
                            *location = choice;
                        }
                    }

                    // ステージヘッダー
                    let header_layout = StageHeaderLayout::editor(
                        layout.stage_menu(),
                        layout.display.is_small(),
                        layout.show_fixed_large(),
                    );
                    let header_start = perf_start.map(|_| perf_now());
                    component_ui(ui, layout.stage_header, |ui| {
                        rw_gui::stage_header::show_with_addons(
                            ui,
                            state,
                            rt,
                            &theme,
                            header_layout,
                            &mut self.addons,
                        );
                    });
                    if let Some(start) = header_start {
                        perf_measure("first-pass-stage-header", start, perf_now());
                    }

                    // Scratch GUI focuses the answer input on mount (components/question/question.jsx:23-25).
                    // Its DOM input cannot scroll the egui page, so reveal the input's region here.
                    let reveal_question = rt.take_stage_question_focus();
                    if reveal_question && needs_scroll && !stage_hidden {
                        let stage = layout.stage_rect;
                        // web/style.css #question and #answer: 8px margin, 2px border,
                        // 16px padding and a 32px answer row.
                        let margin = 8.0 + 2.0 + 16.0;
                        ui.scroll_to_rect(
                            Rect::from_min_max(
                                stage.left_bottom() + vec2(margin, -margin - 32.0),
                                stage.right_bottom() - vec2(margin, margin),
                            ),
                            None,
                        );
                    }

                    // ステージ枠（透明な stage_rect の周りだけを塗る）
                    if !stage_hidden {
                        draw_stage_frame(ui, layout.stage_frame, &theme, stage_radius);
                        self.addons.paint_gamepad_cursor(
                            ui,
                            layout.stage_rect,
                            layout.custom.width,
                            layout.custom.height,
                        );
                    }

                    // スプライト一覧 / ステージセレクター
                    let target_wrapper = layout.target_wrapper;
                    if !stage_hidden && target_wrapper.is_positive() {
                        let info_size = match layout.display {
                            DisplaySize::Small => rw_gui::target_pane::SpriteInfoSize::Small,
                            DisplaySize::Constrained => {
                                rw_gui::target_pane::SpriteInfoSize::Constrained
                            }
                            DisplaySize::Full | DisplaySize::Large => {
                                rw_gui::target_pane::SpriteInfoSize::Full
                            }
                        };
                        // 選択中ステージの 4px 外側リングがクリップされないよう clip_rect のみ 4px 拡張する。
                        let mut child = ui.new_child(
                            UiBuilder::new()
                                .max_rect(target_wrapper)
                                .layout(egui::Layout::top_down(Align::Min)),
                        );
                        child.set_clip_rect(
                            target_wrapper
                                .expand2(vec2(4.0, 4.0))
                                .intersect(ui.clip_rect()),
                        );
                        let targets_start = perf_start.map(|_| perf_now());
                        rw_gui::target_pane::show(&mut child, state, rt, &theme, info_size);
                        if let Some(start) = targets_start {
                            perf_measure("first-pass-target-pane", start, perf_now());
                        }
                    } else {
                        state.block_drop_targets.clear();
                    }
                    self.backpack.show(
                        ui,
                        strip,
                        &theme,
                        self.addons.active(),
                        state.tab == EditorTab::Code && self.blocks.dragging_script(),
                    );

                    state.stage_rect = (!stage_hidden && layout.stage_rect.intersects(viewport))
                        .then(|| rect_to_array(layout.stage_rect));
                    if let Some(start) = perf_start {
                        perf_measure("first-pass-editor", start, perf_now());
                    }
                };

            if needs_scroll {
                let page_w = viewport.width().max(min_w);
                let page_h = viewport.height().max(min_h);
                egui::ScrollArea::both()
                    .id_salt("rw_page_scroll")
                    .auto_shrink([false, false])
                    .show(ui, |ui| {
                        let (content_rect, _) =
                            ui.allocate_exact_size(vec2(page_w, page_h), Sense::hover());
                        render_editor(ui, content_rect, &mut location);
                    });
            } else {
                render_editor(ui, viewport, &mut location);
            }
        }

        if let Some(location) = self
            .addons
            .show_stage_dialogs(&ctx, state, &theme)
            .or(location)
        {
            let (tab, target) = match location {
                Location::Block { target, block } => {
                    self.pending_block = Some((target.clone(), block));
                    (Some(EditorTab::Code), target)
                }
                Location::Costume { target, index } => {
                    self.asset_selection[AssetKind::Costumes as usize] =
                        Some((target.clone(), index));
                    (Some(EditorTab::Costumes), target)
                }
                Location::Sound { target, index } => {
                    self.asset_selection[AssetKind::Sounds as usize] =
                        Some((target.clone(), index));
                    (Some(EditorTab::Sounds), target)
                }
                Location::Sprite { target } => (None, target),
            };
            if state.targets.iter().any(|item| item.id == target) {
                if let Some(tab) = tab {
                    state.tab = tab;
                }
                if state.editing_target.as_deref() != Some(target.as_str()) {
                    rt.send(rw_core::Command::SetEditingTarget { id: target });
                }
                ctx.request_repaint();
            }
        }

        if !state.modals.any_modal_open() {
            let zones = rw_gui::drop_zones::DropZones::get(&ctx);
            let (dropped, pointer) =
                ctx.input(|input| (input.raw.dropped_files.clone(), input.pointer.latest_pos()));
            if !dropped.is_empty() {
                // The base editor's project import is not part of `drag-drop`
                // (drag-drop/userscript.js:50-60 only handles the upload regions, list monitors
                // and the Ask input); routing the two separately keeps `.sb3` drops working with
                // the addon off.
                if !handle_project_drop(&dropped, rt) && self.addons.active().enabled("drag-drop") {
                    handle_file_drops(&zones, &dropped, pointer, self.addons.active(), rt);
                }
            }
        }

        rw_gui::target_pane::show_drag_layer(&ctx, &theme);
        rw_gui::modals::show(&ctx, state, rt, &theme);
        if !state.player_only
            && let Some((err_kind, more_url)) = state.project_load_error.clone()
        {
            state.stage_rect = None;
            let _ = rw_gui::modals::project_load_error::show(
                ui,
                viewport,
                err_kind,
                more_url.as_deref(),
                true,
                rt,
                &theme,
            );
        }
        if let Some(request) = state.addon_settings.take() {
            let addon = match &request {
                rw_core::AddonSettingsRequest::All => None,
                rw_core::AddonSettingsRequest::Addon(id) => Some(id.as_str()),
            };
            rw_addons::Addons::open_settings(&ctx, addon);
        }
        #[cfg(target_arch = "wasm32")]
        project_page::sync_featured_scrollbar(&ctx, &theme, state.modals.any_modal_open());
        #[cfg(target_arch = "wasm32")]
        project_page::sync_input_ring(
            &ctx,
            state.modals.any_modal_open() || state.modals.loader.visible,
        );
        #[cfg(target_arch = "wasm32")]
        rt.set_stage_rect(
            state.stage_rect.map(|rect| rect.map(|value| value * ctx.zoom_factor())),
        );
        #[cfg(not(target_arch = "wasm32"))]
        rt.set_stage_rect(state.stage_rect);
        let paint_eyedropper = self.paint.is_eyedropper_active();
        if paint_eyedropper != self.paint_eyedropper {
            self.paint_eyedropper = paint_eyedropper;
            rt.send(rw_core::Command::Raw {
                method: "setPaintEyedropper".into(),
                args_json: format!("[{paint_eyedropper}]"),
            });
        }
        let recording_dialog = rw_gui::modals::stage_recording::show(
            &ctx,
            rt,
            &theme,
            !state.player_only && !state.embedded && !state.fullscreen,
        );
        let overlay_blocking = recording_dialog
            || state.modals.any_modal_open()
            || state.modals.loader.visible
            || self.addons.settings_visible(&ctx)
            || (!state.has_started
                && !state.running
                && (state.player_only || state.embedded || state.fullscreen));
        let popup_rects = rw_theme::foreground_popups(&ctx);
        let popup_open = !popup_rects.is_empty();
        rt.set_stage_input_blocked(overlay_blocking, popup_open, &popup_rects);

        let in_editor = !state.player_only && !state.embedded;
        let editor_drag_style = in_editor && !state.fullscreen;
        // search-sprites/userscript.js:54-65 re-mounts the search box on every editor mount
        // (`reduxCondition: !isPlayerOnly`) and calls `reset()`, which clears the query.
        // Shared with the persistent key the sprite list reads (`sprite_list::search_sprites_id`).
        let returning_to_editor = in_editor && self.last_in_editor == Some(false);
        if returning_to_editor {
            ctx.data_mut(|data| {
                data.remove::<String>(rw_gui::target_pane::search_sprites_id());
            });
        }
        if self.last_in_editor != Some(in_editor) {
            self.last_in_editor = Some(in_editor);
            rt.send(rw_core::Command::Raw {
                method: "tw.setInEditor".into(),
                args_json: format!("[{in_editor}]"),
            });
        }
        if !state.embedded && !state.pixel_test_mode {
            // `tw-state-manager-hoc.jsx:384-399` pushes on project-id, player-only and
            // fullscreen changes alike, and `generateURL` encodes fullscreen as the
            // `/fullscreen` suffix in both the player and the editor
            // (containers/stage-header.jsx:101-102 dispatch `setFullScreen`).
            let route_state = (state.player_only, state.fullscreen);
            if self.last_route_state != Some(route_state) {
                self.last_route_state = Some(route_state);
                rt.send(rw_core::Command::Raw {
                    method: "tw.syncRoute".into(),
                    args_json: format!("[{},{}]", route_state.0, route_state.1),
                });
            }
        }
        if self.last_editor_drag_style != Some(editor_drag_style) {
            self.last_editor_drag_style = Some(editor_drag_style);
            rt.send(rw_core::Command::Raw {
                method: "setEditorDragStyle".into(),
                args_json: format!("[{editor_drag_style}]"),
            });
        }
        let browser_fullscreen = !state.embedded
            && state.fullscreen
            && self.addons.active().enabled("fullscreen")
            && self
                .addons
                .active()
                .bool_setting("fullscreen", "browserFullscreen");
        if browser_fullscreen != self.browser_fullscreen {
            self.browser_fullscreen = browser_fullscreen;
            self.addons.set_browser_fullscreen(browser_fullscreen);
        }
        if let Some(preferences) = changed_theme {
            #[cfg(target_arch = "wasm32")]
            if capture.is_none() {
                preferences.persist();
            }
            self.apply_theme(&ctx, preferences);
        }
        if let Some(start) = perf_start {
            perf_measure("first-pass-total", start, perf_now());
        }
        #[cfg(all(target_arch = "wasm32", feature = "pixeltest"))]
        pixel_test::finish_frame(self, &ctx);
    }
}

fn effective_fullscreen_background(state: &AppState, theme: &Theme) -> Color32 {
    if let Some([r, g, b, a]) = state.fullscreen_background {
        Color32::from_rgba_unmultiplied(r, g, b, a)
    } else {
        theme.fullscreen_background
    }
}

fn dropped_file_meta(file: &egui::DroppedFileHandle) -> (String, String) {
    let name = file
        .path()
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    #[cfg(target_arch = "wasm32")]
    let mime = file.web_file().map(|wf| wf.type_()).unwrap_or_default();
    #[cfg(not(target_arch = "wasm32"))]
    let mime = String::new();
    (name, mime)
}

/// Loads a dropped `.sb`/`.sb2`/`.sb3` as a project. This is the base editor behaviour and works
/// with the `drag-drop` addon disabled; the addon never handles project files
/// (`drag-drop/userscript.js:50-60`).
fn handle_project_drop(dropped: &[egui::DroppedFileHandle], rt: &mut dyn Runtime) -> bool {
    // `.sb`, `.sb2`, `.sb3` anywhere load the project (the base editor behaviour).
    let Some(project_file) = dropped.iter().find(|file| {
        let (name, _) = dropped_file_meta(file);
        let name = name.to_ascii_lowercase();
        name.ends_with(".sb") || name.ends_with(".sb2") || name.ends_with(".sb3")
    }) else {
        return false;
    };
    #[cfg(target_arch = "wasm32")]
    if let Some(web_file) = project_file.web_file() {
        call_host_drop_files("project", std::slice::from_ref(web_file), false, "fit");
        return true;
    }
    #[cfg(not(target_arch = "wasm32"))]
    if let Ok(bytes) = project_file.bytes() {
        rt.send(rw_core::Command::LoadProject { bytes });
        return true;
    }
    let _ = rt;
    false
}

fn handle_file_drops(
    zones: &rw_gui::drop_zones::DropZones,
    dropped: &[egui::DroppedFileHandle],
    pointer: Option<egui::Pos2>,
    settings: &rw_addons::SettingsStore,
    rt: &mut dyn Runtime,
) {
    use rw_addons::stage::FileDrop;
    use rw_gui::drop_zones::DropZone;

    let zone = pointer
        .and_then(|pos| zones.hit(pos))
        .map_or(DropZone::EditorRoot, |(z, _)| z);

    // The `drag-drop` addon only handles upload regions, list monitors and the Ask input
    // (`drag-drop/userscript.js:50-60`); it never consumes project files.
    let (zone_name, want): (&str, fn(FileDrop) -> bool) = match zone {
        DropZone::SpriteList => ("sprite", |k| {
            matches!(k, FileDrop::Sprite | FileDrop::Image { .. })
        }),
        DropZone::StageSelector => ("stage", |k| matches!(k, FileDrop::Image { .. })),
        DropZone::CostumesList => ("costume", |k| matches!(k, FileDrop::Image { .. })),
        DropZone::SoundsList => ("sound", |k| matches!(k, FileDrop::Sound)),
        DropZone::EditorRoot => return,
    };

    let hd = settings.enabled("better-img-uploads")
        && settings.bool_setting("drag-drop", "use-hd-upload");
    let fitting = settings.hd_upload_fitting();

    #[cfg(target_arch = "wasm32")]
    {
        let files: Vec<web_sys::File> = dropped
            .iter()
            .filter(|f| {
                let (name, mime) = dropped_file_meta(f);
                settings.file_drop(&name, &mime).is_some_and(want)
            })
            .filter_map(|f| f.web_file().cloned())
            .collect();
        if !files.is_empty() {
            call_host_drop_files(zone_name, &files, hd, fitting);
        }
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        use base64::Engine as _;
        let files: Vec<serde_json::Value> = dropped
            .iter()
            .filter(|f| {
                let (name, mime) = dropped_file_meta(f);
                settings.file_drop(&name, &mime).is_some_and(want)
            })
            .filter_map(|f| {
                let (name, _) = dropped_file_meta(f);
                let bytes = f.bytes().ok()?;
                Some(serde_json::json!({
                    "name": name,
                    "bytes": base64::engine::general_purpose::STANDARD.encode(bytes),
                }))
            })
            .collect();
        if !files.is_empty() {
            rt.send(rw_core::Command::Raw {
                method: "dropFiles".into(),
                args_json: serde_json::json!([zone_name, files, hd, fitting]).to_string(),
            });
        }
    }
}

#[cfg(target_arch = "wasm32")]
fn call_host_drop_files(zone: &str, files: &[web_sys::File], hd: bool, hd_fitting: &str) {
    use wasm_bindgen::JsCast;
    let Some(window) = web_sys::window() else {
        return;
    };
    let Ok(host) = js_sys::Reflect::get(&window, &"rustwarpHost".into()) else {
        return;
    };
    let Ok(drop_fn) = js_sys::Reflect::get(&host, &"dropFiles".into()) else {
        return;
    };
    let Some(drop_fn) = drop_fn.dyn_ref::<js_sys::Function>() else {
        return;
    };
    let arr = js_sys::Array::new();
    for file in files {
        arr.push(file);
    }
    let opts = js_sys::Object::new();
    let _ = js_sys::Reflect::set(&opts, &"hd".into(), &wasm_bindgen::JsValue::from_bool(hd));
    let _ = js_sys::Reflect::set(
        &opts,
        &"hdFitting".into(),
        &wasm_bindgen::JsValue::from_str(hd_fitting),
    );
    let _ = drop_fn.call3(&host, &wasm_bindgen::JsValue::from_str(zone), &arr, &opts);
}

/// `containers/green-flag-overlay.jsx` + `components/stage/stage.css`:
/// Shown over the stage before the project has started in player/embed/fullscreen modes.
fn draw_green_flag_overlay(
    ui: &mut Ui,
    state: &mut AppState,
    rt: &mut dyn Runtime,
    theme: &Theme,
    frame: Rect,
    radius: f32,
) {
    if state.has_started || state.running {
        return;
    }
    let play = ui
        .interact(
            frame,
            ui.scope_id().with("green-flag-overlay"),
            Sense::click(),
        )
        .on_hover_cursor(egui::CursorIcon::PointingHand);
    // `.green-flag-overlay-wrapper`（stage.css:124-134）: 全面 `rgba(0,0,0,0.25)`、
    // `border-radius: 0.5rem`（= 8px）。
    ui.painter().rect_filled(
        frame,
        CornerRadius::same(radius as u8),
        Color32::from_black_alpha(64),
    );
    // `.green-flag-overlay`（stage.css:136-147）: `width/height: 5rem`（= 80px）、
    // `background: rgba(255,255,255,0.75)`、`border: 3px solid #ffffff`、
    // `box-sizing: border-box` なので外径 80px・内側の塗りは半径 37px。
    // epaint の円ストロークは半径の**外側**へ描かれる（`PathStroke::outside()`）ため、
    // 外径 40px になる半径は 40 - 3 = 37px。
    let rem = rw_theme::player_rem_scale(ui.ctx());
    let g = green_flag_overlay_geometry(frame.center(), rem);
    ui.painter().circle(
        g.center,
        g.outer_radius - g.border,
        Color32::from_white_alpha(191),
        Stroke::new(g.border, Color32::WHITE),
    );
    // `.green-flag-overlay > img`（stage.css:149-152）: content box は
    // 80 - 2*16（padding）- 2*3（border）= 42px 幅、`width: 100%` + 自動高さで
    // `icon--green-flag.svg` の viewBox 16.63 × 17.5 の比率どおり 42 × 44.197px。
    icons::paint(
        ui,
        Icon::GreenFlag,
        Filter::None,
        theme.looks_secondary,
        Rect::from_center_size(g.center, g.icon_size),
    );
    if play.clicked() {
        state.has_started = true;
        rt.send(rw_core::Command::GreenFlag);
    }
}

/// The `.green-flag-overlay` circle over the stage.
///
/// `components/stage/stage.jsx:136-141` renders `<GreenFlagOverlay>` (from
/// `containers/green-flag-overlay.jsx`, which draws a `<Box className={wrapperClass}>` around a
/// `<div className={className}>` holding the flag image) unless `isStarted`.
/// `components/stage/stage.css`:
///
/// - `:124-134` the wrapper fills the stage, dims it with `rgba(0,0,0,0.25)` and rounds the
///   corners to `0.5rem` (drawn by the caller, which owns the stage rect).
/// - `:136-147` the button is `width/height: 5rem`, `padding: 1rem`, `border: 3px solid
///   $ui-white-default`, `border-radius: 100%`, `background: rgba(255,255,255,0.75)` and
///   `box-sizing: border-box`.
/// - `:149-152` the image is `width: 100%` with automatic height.
///
/// The catch: `5rem` is 80px, but the padding box is 80 - 2*16 - 2*3 = 42px wide and the
/// `<img>` only sets a width, so the flag keeps its own `16.63 : 17.5` aspect ratio.
#[derive(Clone, Copy, Debug, PartialEq)]
struct GreenFlagOverlayGeometry {
    center: egui::Pos2,
    /// Outer radius of the white ring: half of the `5rem` border box.
    outer_radius: f32,
    border: f32,
    icon_size: egui::Vec2,
}

fn green_flag_overlay_geometry(center: egui::Pos2, rem_scale: f32) -> GreenFlagOverlayGeometry {
    let rem = rw_theme::REM * rem_scale;
    // stage.css:145-146
    let diameter = 5.0 * rem;
    // stage.css:140
    let border = 3.0;
    // stage.css:137 (padding: 1rem) + :140 (border) subtracted from the 5rem border box.
    let icon_width = diameter - 2.0 * (rem + border);
    GreenFlagOverlayGeometry {
        center,
        outer_radius: diameter / 2.0,
        border,
        // stage.css:149-151 (`width: 100%`, height auto) with the viewBox of
        // components/green-flag/icon--green-flag.svg:1 (`0 0 16.63 17.5`).
        icon_size: vec2(icon_width, icon_width * 17.5 / 16.63),
    }
}

fn is_fullscreen_enabled() -> bool {
    #[cfg(target_arch = "wasm32")]
    {
        web_sys::window()
            .and_then(|w| w.document())
            .map(|d| d.fullscreen_enabled())
            .unwrap_or(true)
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        true
    }
}

/// Renders the embedded stage header without a fullscreen button when
/// `document.fullscreenEnabled` is `false` (e.g. `<iframe allowfullscreen="false">`).
fn show_embed_header_no_fullscreen(
    ui: &mut Ui,
    state: &mut AppState,
    rt: &mut dyn Runtime,
    theme: &Theme,
    menu_rect: Rect,
) {
    let rtl = rw_i18n::is_rtl();
    let controls_y =
        menu_rect.min.y + (menu_rect.height() - rw_gui::stage_header::controls::HEIGHT) / 2.0;
    let controls_x = if rtl {
        menu_rect.max.x
    } else {
        menu_rect.min.x
    };
    rw_gui::stage_header::controls::show(ui, state, rt, theme, pos2(controls_x, controls_y), false);
    if state.settings_button {
        const BUTTON_SIZE: f32 = 34.0;
        const STAGE_BUTTON_PADDING: f32 = 7.0;
        let btn_x = if rtl {
            menu_rect.min.x
        } else {
            menu_rect.max.x - BUTTON_SIZE
        };
        let btn_y = menu_rect.min.y + (menu_rect.height() - BUTTON_SIZE) / 2.0;
        let btn_rect = Rect::from_min_size(pos2(btn_x, btn_y), vec2(BUTTON_SIZE, BUTTON_SIZE));
        let resp = ui
            .interact(
                btn_rect,
                ui.scope_id().with("embed_settings_btn_no_fs"),
                Sense::click(),
            )
            .on_hover_cursor(egui::CursorIcon::PointingHand);
        ui.painter()
            .rect_filled(btn_rect, CornerRadius::same(4), theme.ui_white);
        ui.painter().rect_stroke(
            btn_rect,
            CornerRadius::same(4),
            Stroke::new(1.0, theme.ui_black_transparent),
            StrokeKind::Inside,
        );
        icons::paint(
            ui,
            Icon::Settings,
            Filter::None,
            theme.looks_secondary,
            btn_rect.shrink(STAGE_BUTTON_PADDING),
        );
        if resp.clicked() {
            state.modals.open(rw_core::ModalKind::Settings);
        }
    }
}

/// 埋め込みモード（`playground/embed.jsx`、`?embed` / `#embed`）。
fn show_embed(
    ui: &mut egui::Ui,
    state: &mut AppState,
    rt: &mut dyn Runtime,
    theme: &Theme,
    viewport: Rect,
    addons: &mut rw_addons::Addons,
) {
    // TurboWarp's `playground/embed.jsx` only runs addons when `?addons=` is supplied.
    let use_addons = addons.active().is_forced();
    let stage_radius = if use_addons {
        addons.active().stage_radius(STAGE_RADIUS as f32)
    } else {
        STAGE_RADIUS as f32
    };
    let custom = state.custom_stage_size;
    let (stage_width, stage_height) =
        fullscreen_stage_dimensions(viewport, custom, state.max_scale);

    let header_rect = Rect::from_min_size(viewport.min, vec2(viewport.width(), HEADER_HEIGHT));
    let frame_w = stage_width + STAGE_BORDER * 2.0;
    let frame_x = ((viewport.width() - frame_w) / 2.0).floor();
    let menu_rect = Rect::from_min_size(
        pos2(frame_x + STAGE_BORDER, viewport.min.y),
        vec2(stage_width, HEADER_HEIGHT),
    );
    let wrapper = Rect::from_min_max(
        pos2(viewport.min.x, viewport.min.y + HEADER_HEIGHT),
        viewport.max,
    );
    let frame = Rect::from_min_size(
        pos2(frame_x, wrapper.min.y + FULLSCREEN_STAGE_PADDING),
        vec2(frame_w, stage_height + STAGE_BORDER * 2.0),
    );

    if let Some(message) = rw_core::crash_message() {
        // Embed: `.crash-wrapper`'s parent height is auto, so the wrapper is content-sized
        // (measured `0,0 1280x321`, body at the top) and the stage header/frame disappear with it.
        state.stage_rect = None;
        rw_gui::modals::crash_message::show(ui, viewport, &message, None, false, rt, theme);
        return;
    }

    if state.fullscreen {
        let bg = effective_fullscreen_background(state, theme);
        ui.painter().rect_filled(header_rect, 0.0, bg);
        paint_stage_surround(ui, wrapper, frame, bg, stage_radius);
    }

    let header_layout = StageHeaderLayout::embedded(menu_rect);
    let fs_allowed = is_fullscreen_enabled();
    component_ui(ui, header_rect, |ui| {
        if !fs_allowed {
            show_embed_header_no_fullscreen(ui, state, rt, theme, menu_rect);
        } else if use_addons {
            rw_gui::stage_header::show_with_addons(ui, state, rt, theme, header_layout, addons);
        } else {
            rw_gui::stage_header::show(ui, state, rt, theme, header_layout);
        }
    });

    draw_stage_frame(ui, frame, theme, stage_radius);
    if let Some((err_kind, more_url)) = state.project_load_error.clone() {
        state.stage_rect = None;
        let _ = rw_gui::modals::project_load_error::show(
            ui,
            viewport,
            err_kind,
            more_url.as_deref(),
            false,
            rt,
            theme,
        );
    } else {
        if use_addons {
            addons.paint_gamepad_cursor(
                ui,
                frame.shrink(STAGE_BORDER),
                custom.width,
                custom.height,
            );
        }
        state.stage_rect = None;
        if state.modals.loader.visible {
            if !state.fullscreen {
                // scratch-gui components/stage-wrapper/stage-wrapper.css:5-7,40-42.
                let stage_wrapper = Rect::from_min_max(
                    pos2(viewport.left(), header_rect.top()),
                    pos2(viewport.right(), frame.bottom()),
                );
                rw_gui::modals::loader::show_in(ui, stage_wrapper, state, theme);
            }        } else {
            state.stage_rect = Some(rect_to_array(frame.shrink(STAGE_BORDER)));
            draw_green_flag_overlay(ui, state, rt, theme, frame, stage_radius);
        }
    }

    if state.fullscreen && ui.input(|i| i.key_pressed(egui::Key::Escape)) {
        state.fullscreen = false;
    }
}

#[allow(clippy::too_many_arguments)]
fn show_player(
    ui: &mut Ui,
    state: &mut AppState,
    rt: &mut dyn Runtime,
    theme: &Theme,
    viewport: Rect,
    pixel_capture: bool,
    addons: &mut rw_addons::Addons,
    featured: &mut project_page::FeaturedProjects,
) -> Option<Preferences> {
    // TurboWarp のプレイヤー文書は**ページ全体が 1 つのスクロール**。`html, body` が
    // スクロールし、メニューバーも一緒に流れる（`.menu` と `.center` は通常フローの
    // 要素で、`position: fixed` / `sticky` は無い。components/menu-bar/menu-bar.css:1-36、
    // playground/interface.css:46-63）。ここでも内側に ScrollArea を入れ子にせず、
    // 文書全体を 1 つの `ScrollArea` にする。
    let rem = rw_theme::player_rem_scale(ui.ctx());
    // scratch-gui components/stage/stage.css:13 and css/units.css:4 ($space).
    let stage_radius = addons.active().stage_radius(STAGE_RADIUS as f32 * rem);
    let load_error = state.project_load_error.clone();
    let document_error = if load_error.is_some() {
        None
    } else {
        state.player_document_error.clone()
    };
    let (width, height) = stage_dimensions(DisplaySize::Full, state.custom_stage_size);
    let stage_col_w = width.max(480.0) + 2.0;
    let frame_w = width + 2.0;

    let mut changed_theme = None;
    let mut stage_rect = None;
    // TurboWarp はブラウザ既定の文書スクロール（`html, body` に `overflow: hidden` は
    // 無い）なので、内容が収まるときはバーが出ない。egui の既定も同じ。ただし
    // Chrome の overlay scrollbar と同じく、バーはレイアウト幅を奪わない
    // （`floating` を切ると 8px を予約して中央寄せのカラムが左へずれる）。
    let mut scroll_style = ui.spacing().scroll.clone();
    scroll_style.floating = true;
    scroll_style.bar_width = 10.0;
    scroll_style.floating_allocated_width = 0.0;
    // The player document follows normal browser scrolling (playground/interface.css:40-63).
    scroll_style.kinetic.rubber_band = false;
    ui.spacing_mut().scroll = scroll_style;
    player_document_scroll(
        ui,
        |ui| {
            // この `ui` の座標系はスクロール後の画面座標で、`ui.max_rect().min` が
            // コンテンツ先頭（スクロールで上へ動く）。
            let origin = ui.max_rect().min;
            let visible = ui.clip_rect();

            // `.container { position: absolute; top: 0; left: 0; width: 100% }`
            // （interface.css:46-50）— ページ幅。上端はコンテンツの先頭、高さは
            // 画面の下端まで（地色を塗る範囲として使う）。
            let page = Rect::from_min_max(
                pos2(viewport.left(), origin.y),
                pos2(viewport.right(), viewport.bottom()),
            );
            // `.menu { margin-bottom: 8px }`（interface.css:56-58）。中身はメニューバー
            // （$menu-bar-height = 48px）だけ。
            let menu_bar =
                Rect::from_min_size(page.min, vec2(page.width(), metrics::MENU_BAR_HEIGHT * rem));
            let menu = Rect::from_min_size(
                pos2(
                    page.left() + ((page.width() - stage_col_w) / 2.0).floor(),
                    menu_bar.bottom() + metrics::SPACE, // playground/interface.css:58-60 (8px)
                ),
                vec2(stage_col_w, HEADER_HEIGHT * rem),
            );
            let frame_x = (menu.min.x + (menu.width() - frame_w) / 2.0).floor();
            let frame = Rect::from_min_size(pos2(frame_x, menu.bottom()), vec2(frame_w, height + 2.0));

            // The menu is a sibling of GUI, including when GUI renders an error
            // (scratch-gui playground/render-interface.jsx:234-259).
            if menu_bar.intersects(visible) {
                component_ui(ui, menu_bar, |ui| {
                    changed_theme = rw_gui::menu_bar::show_player(ui, state, rt, theme);
                });
            }
            let has_error = load_error.is_some() || document_error.is_some();
            let page_bg = Rect::from_min_max(
                pos2(page.left(), menu_bar.bottom()),
                pos2(page.right(), page.bottom()),
            );
            if has_error {
                ui.painter().rect_filled(page_bg, 0, theme.page_background);
            } else if page_bg.intersects(visible) {
                paint_stage_surround(ui, page_bg, frame, theme.page_background, stage_radius);
            }

            // The error uses its own content height, including below the viewport.
            let error_anchor = Rect::from_min_size(menu.min, vec2(menu.width(), 0.0));
            let surface_bottom = if let Some((err_kind, more_url)) = load_error.as_ref() {
                rw_gui::modals::project_load_error::show(
                    ui,
                    error_anchor,
                    *err_kind,
                    more_url.as_deref(),
                    false,
                    rt,
                    theme,
                ) + menu.min.y
            } else if let Some(message) = document_error.as_deref() {
                rw_gui::modals::project_load_error::show_crash(
                    ui, error_anchor, message, rt, theme,
                ) + menu.min.y
            } else {
                if state.modals.loader.visible {
                    // scratch-gui playground/render-interface.jsx:246-259 and
                    // components/stage-wrapper/stage-wrapper.jsx:25-56.
                    let wrapper = Rect::from_min_max(menu.min, pos2(menu.right(), frame.bottom()));
                    rw_gui::modals::loader::show_in(ui, wrapper, state, theme);
                } else {
                    if menu.intersects(visible) {
                        component_ui(ui, menu, |ui| {
                            rw_gui::stage_header::show_player_with_addons(
                                ui, state, rt, theme, menu, addons,
                            );
                        });
                    }
                    if frame.intersects(visible) {
                        draw_stage_frame(ui, frame, theme, stage_radius);
                        let stage = frame.shrink(STAGE_BORDER);
                        addons.paint_gamepad_cursor(
                            ui,
                            stage,
                            state.custom_stage_size.width,
                            state.custom_stage_size.height,
                        );
                        draw_green_flag_overlay(ui, state, rt, theme, frame, stage_radius);
                        stage_rect = player_stage_rect(stage, visible);
                    }
                }
                frame.bottom()
            };

            // ステージ下の `.section` 群（render-interface.jsx:255-300）。
            // `pixel_capture`（`stage-player` のピクセル比較）はライブの featured feed を
            // 出さない（docs/pixel-parity.md）。
            let sections_end = if pixel_capture {
                project_page::pixel_capture_sections(
                    ui,
                    theme,
                    frame.left(),
                    surface_bottom,
                    width + 2.0,
                )
            } else {
                // プローブは画面座標（スクロール後）を記録する。Playwright は
                // ステージ直下の要素の位置をこの矩形と比べる。エラー面がステージの
                // 位置を占めているフレームはステージが無いので記録しない。
                if stage_rect.is_some() {
                    project_page::probe_stage_frame(frame);
                }
                homepage::sections(
                    ui,
                    state,
                    rt,
                    theme,
                    frame.left(),
                    surface_bottom,
                    width + 2.0,
                    featured,
                )
            };
            // `{isHomepage && <Footer />}` は `.center` の外側（render-interface.jsx:302）
            // なのでページ幅で描く。
            let footer_end = homepage::footer(ui, theme, page.left(), page.width(), sections_end);
            project_page::probe_document_bottom(footer_end - origin.y);
            footer_end
        },
    );

    state.stage_rect = stage_rect;
    changed_theme
}

/// scratch-gui playground/interface.css:40-63,65-69 and render-interface.jsx:299-302.
fn player_document_scroll(
    ui: &mut Ui,
    paint_document: impl FnOnce(&mut Ui) -> f32,
) -> egui::scroll_area::ScrollAreaOutput<()> {
    let mut painted_offset = 0.0;
    let output = egui::ScrollArea::vertical()
        .id_salt("tw_player_document_scroll")
        .content_margin(egui::Margin::ZERO)
        .min_scrolled_height(0.0)
        .auto_shrink([false, false])
        .animated(false)
        .show_viewport(ui, |scroll_ui, viewport| {
            painted_offset = viewport.top();
            let page = scroll_ui.max_rect();
            // Child widgets may reserve their own layout space. Only the document's
            // absolute bounds count toward the outer scroll range.
            let mut document = scroll_ui.new_child(UiBuilder::new().max_rect(page));
            let bottom = paint_document(&mut document);
            scroll_ui.advance_cursor_after_rect(Rect::from_min_max(
                page.min,
                pos2(page.right(), bottom),
            ));
        });
    // egui commits wheel, scrollbar and content-size clamps after painting.
    // The DOM stage and links use the offset that was actually painted above.
    if painted_offset != output.state.offset().y {
        ui.request_repaint();
    }
    output
}

// scratch-gui components/stage-wrapper/stage-wrapper.jsx:44-53 keeps the
// whole stage in the document. Only visibility is clipped by the viewport.
fn player_stage_rect(stage: Rect, viewport: Rect) -> Option<[f32; 4]> {
    stage.intersect(viewport).is_positive().then(|| rect_to_array(stage))
}

/// 全画面表示を描き、`state.stage_rect` を全画面のステージに更新する。
/// Height of the full-screen "phantom header" strip
/// (`fullscreen/hideToolbar.css:11-19` `.phantom-header { height: 8px; top: 0; z-index: 5000 }`).
const PHANTOM_HEADER_HEIGHT: f32 = 8.0;
/// `fullscreen/hideToolbar.css:14-18`: `transition: transform 0.3s` while hidden and
/// `transform 0.3s 0.25s` while `.stage-header-hover` is set.
const PHANTOM_TRANSITION_SECS: f32 = 0.3;
const PHANTOM_SHOW_DELAY_SECS: f32 = 0.25;

fn show_fullscreen(
    ui: &mut egui::Ui,
    state: &mut AppState,
    rt: &mut dyn Runtime,
    theme: &Theme,
    viewport: Rect,
    addons: &mut rw_addons::Addons,
) {
    let custom = state.custom_stage_size;
    let enhanced = addons.active().enabled("fullscreen");
    let toolbar = if enhanced {
        addons.active().string_setting("fullscreen", "toolbar")
    } else {
        "show"
    };
    // `fullscreen/resizeWindow.css:1-18` reserves 44px only for `toolbar: "show"`;
    // `resizeWindow_noToolbar.css:1-12` reserves nothing for `hide`/`hover`.
    let toolbar_in_layout = toolbar == "show";
    let header_height = if toolbar_in_layout {
        HEADER_HEIGHT
    } else {
        0.0
    };
    // `fullscreen/hideToolbar.css:1-25`: the toolbar is hidden above the stage
    // (`transform: translateY(-101%)`) and slides in from the phantom 8px strip while hovered.
    let phantom = enhanced && toolbar == "hover";
    let pointer_y = ui.ctx().pointer_hover_pos().map(|p| p.y);
    let phantom_hover_id = egui::Id::unique("rw_fullscreen_phantom_hover");
    let was_hovering = phantom
        && ui
            .ctx()
            .data(|d| d.get_temp::<bool>(phantom_hover_id))
            .unwrap_or(false);
    let over_header = phantom
        && pointer_y.is_some_and(|y| y <= viewport.top() + PHANTOM_HEADER_HEIGHT + HEADER_HEIGHT);
    // The phantom header wraps the toolbar, so its `mouseleave` fires only after the pointer
    // leaves both the 8px strip and the revealed header (userscript.js:83-89). While the
    // header is sliding in, the pointer is already over where it will land, so keep it open.
    let hovering = match pointer_y {
        Some(_) if over_header => true,
        Some(_) => false,
        // No pointer in the window (browser fullscreen edge): keep the last state.
        None => was_hovering,
    };
    if phantom && hovering != was_hovering {
        ui.ctx()
            .data_mut(|d| d.insert_temp(phantom_hover_id, hovering));
    }
    let phantom_hover = phantom && hovering;
    let reveal_linear = ui.ctx().animate_value_with_time(
        egui::Id::unique("rw_fullscreen_header_reveal"),
        if phantom_hover { 1.0 } else { 0.0 },
        PHANTOM_TRANSITION_SECS,
    );
    if reveal_linear > 0.0 && reveal_linear < 1.0 {
        ui.ctx().request_repaint();
    }
    // CSS `transition-delay` only applies on the way in (`hideToolbar.css:14-18`); the way
    // out is a plain 0.3s transition. Sampling the normalised curve with an offset reproduces
    // that without a second timer.
    let delay_fraction = PHANTOM_SHOW_DELAY_SECS / PHANTOM_TRANSITION_SECS;
    let reveal = if phantom_hover {
        let shifted = ((reveal_linear - delay_fraction) / (1.0 - delay_fraction)).clamp(0.0, 1.0);
        rw_theme::css_ease(shifted)
    } else {
        let shifted = (reveal_linear / (1.0 - delay_fraction)).clamp(0.0, 1.0);
        rw_theme::css_ease(shifted)
    };
    let toolbar_visible = toolbar_in_layout || (phantom && reveal > 0.0);
    let header_offset = if phantom {
        // `translateY(-101%)` hidden, `translateY(0%)` shown.
        -(1.0 - reveal) * HEADER_HEIGHT * 1.01
    } else {
        0.0
    };
    let (stage_width, stage_height) = if enhanced {
        // fullscreen/resizeWindow.css:1-18 and resizeWindow_noToolbar.css:1-12.
        let custom = clamp_stage_size(custom);
        let aspect = custom.width / custom.height;
        let available_h = (viewport.height() - header_height).max(0.0);
        let height = available_h.min(viewport.width() / aspect);
        (height * aspect, height)
    } else {
        fullscreen_stage_dimensions(viewport, custom, state.max_scale)
    };

    // fullscreen/removeBorder.css:1-5 and resizeWindow.css:16-18.
    let border = if enhanced { 0.0 } else { STAGE_BORDER };
    let padding = if enhanced {
        0.0
    } else {
        FULLSCREEN_STAGE_PADDING
    };
    let stage_radius = if enhanced {
        0.0
    } else {
        addons.active().stage_radius(STAGE_RADIUS as f32)
    };
    let header_rect = Rect::from_min_size(viewport.min, vec2(viewport.width(), HEADER_HEIGHT));
    let frame_w = stage_width + border * 2.0;
    let centered_x = (viewport.width() - frame_w) / 2.0;
    let frame_x = viewport.left()
        + if enhanced {
            centered_x
        } else {
            centered_x.floor()
        };
    let menu_rect = Rect::from_min_size(
        pos2(frame_x + border, viewport.min.y),
        vec2(stage_width, HEADER_HEIGHT),
    );
    let wrapper = Rect::from_min_max(
        pos2(viewport.min.x, viewport.min.y + header_height),
        viewport.max,
    );
    let frame = Rect::from_min_size(
        pos2(frame_x, wrapper.min.y + padding),
        vec2(frame_w, stage_height + border * 2.0),
    );
    if let Some(message) = rw_core::crash_message() {
        // Fullscreen keeps `height: 100%`, so `.crash-wrapper` is the whole viewport and the
        // toolbar and stage disappear with the editor (`containers/error-boundary.jsx:78-84`).
        state.stage_rect = None;
        rw_gui::modals::crash_message::show(ui, viewport, &message, None, true, rt, theme);
        if ui.input(|i| i.key_pressed(egui::Key::Escape)) {
            state.fullscreen = false;
        }
        return;
    }
    let bg = effective_fullscreen_background(state, theme);
    paint_stage_surround_with_border(ui, wrapper, frame, bg, stage_radius, border);

    let header_layout = StageHeaderLayout::overlay(menu_rect, false);
    if toolbar_visible {
        // Phantom header slides the whole toolbar down from above (`translateY`), clipped to
        // the phantom strip plus the header height so nothing paints over the stage while hidden.
        let shifted_header = header_rect.translate(vec2(0.0, header_offset));
        let clip = Rect::from_min_max(
            viewport.min,
            pos2(
                viewport.max.x,
                viewport.top() + PHANTOM_HEADER_HEIGHT + HEADER_HEIGHT,
            ),
        );
        component_ui(ui, shifted_header.intersect(clip), |ui| {
            rw_gui::stage_header::show_with_addons(ui, state, rt, theme, header_layout, addons);
        });
    }

    if !enhanced {
        draw_stage_frame(ui, frame, theme, stage_radius);
    }
    if let Some((err_kind, more_url)) = state.project_load_error.clone() {
        state.stage_rect = None;
        let _ = rw_gui::modals::project_load_error::show(
            ui,
            viewport,
            err_kind,
            more_url.as_deref(),
            true,
            rt,
            theme,
        );
    } else {
        addons.paint_gamepad_cursor(ui, frame.shrink(border), custom.width, custom.height);
        state.stage_rect = Some(rect_to_array(frame.shrink(border)));

        if state.player_only {
            draw_green_flag_overlay(ui, state, rt, theme, frame, stage_radius);
        }
    }

    if ui.input(|i| i.key_pressed(egui::Key::Escape)) {
        state.fullscreen = false;
    }
}

fn rect_to_array(rect: Rect) -> [f32; 4] {
    [rect.min.x, rect.min.y, rect.width(), rect.height()]
}

/// 子 UI を `rect` に固定して描く。クリップも `rect` に合わせる。
fn component_ui<R>(ui: &mut egui::Ui, rect: Rect, add_contents: impl FnOnce(&mut Ui) -> R) -> R {
    let mut child = ui.new_child(
        UiBuilder::new()
            .max_rect(rect)
            .layout(egui::Layout::top_down(Align::Min)),
    );
    child.set_clip_rect(rect.intersect(child.clip_rect()));
    add_contents(&mut child)
}

/// タブパネルから Backpack のストリップを除いた、エディター本体の矩形。
///
/// `reference/scratch-gui/src/components/gui/gui.jsx:428-434` は `<Backpack>` を
/// `<Tabs>` の *下* の兄弟として描く（`TabPanel` の中ではない）ので、
/// Code / Costumes / Sounds / Variables のどのタブでも `components/backpack/backpack.css:1-5`
/// の折りたたみヘッダー分だけタブパネルが短くなる。タブごとの差は中身だけ。
fn tab_panel_above_backpack(tab_panel: Rect, strip: Rect) -> Rect {
    Rect::from_min_max(tab_panel.min, strip.right_top())
}

/// 1px の `asset_list` 外枠の内側で、左（RTL は右）のセレクター列と詳細ペインに分ける。
///
/// 参照 `tools/pixeldiff/reference/costumes-vector` のレイアウトダンプ:
/// パネル `[0,92,782,686]` -> セレクター `[1,93,151,685]`、詳細 `[151,93,781,685]`。
fn asset_pane_rects(panel: Rect, selector_w: f32, rtl: bool) -> (Rect, Rect) {
    let inner = panel.shrink(1.0);
    if rtl {
        (
            Rect::from_min_max(pos2(inner.right() - selector_w, inner.top()), inner.max),
            Rect::from_min_max(inner.min, inner.max - vec2(selector_w, 0.0)),
        )
    } else {
        (
            Rect::from_min_max(inner.min, pos2(inner.left() + selector_w, inner.bottom())),
            Rect::from_min_max(inner.min + vec2(selector_w, 0.0), inner.max),
        )
    }
}

/// サウンドエディターは詳細ペインの先頭側 1px ボーダーの内側に置く
/// （`asset_list::draw_detail_border` が引く 1px 線）。
fn sound_editor_rect(detail: Rect, rtl: bool) -> Rect {
    if rtl {
        Rect::from_min_max(detail.min, detail.max - vec2(1.0, 0.0))
    } else {
        Rect::from_min_max(detail.min + vec2(1.0, 0.0), detail.max)
    }
}

/// `area` を `color` で塗る。`frame`（ステージの外枠）の内側は透明のまま残し、
/// 下の scratch-render canvas を見せる。角丸の外側だけを塗る。
fn paint_stage_surround(ui: &Ui, area: Rect, frame: Rect, color: Color32, radius: f32) {
    paint_stage_surround_with_border(ui, area, frame, color, radius, STAGE_BORDER);
}

fn paint_stage_surround_with_border(
    ui: &Ui,
    area: Rect,
    frame: Rect,
    color: Color32,
    radius: f32,
    border: f32,
) {
    // Align the mask with the stroke's device-pixel edges.
    let frame = frame.round_to_pixels(ui.ctx().pixels_per_point());
    let painter = ui.painter();
    let strips = [
        // 上
        Rect::from_min_max(area.min, pos2(area.max.x, frame.min.y)),
        // 下
        Rect::from_min_max(pos2(area.min.x, frame.max.y), area.max),
        // 左
        Rect::from_min_max(
            pos2(area.min.x, frame.min.y),
            pos2(frame.min.x, frame.max.y),
        ),
        // 右
        Rect::from_min_max(
            pos2(frame.max.x, frame.min.y),
            pos2(area.max.x, frame.max.y),
        ),
    ];
    for strip in strips {
        let strip = strip.intersect(area);
        if strip.is_positive() {
            painter.rect_filled(strip, 0.0, color);
        }
    }

    // ステージ枠の角（角丸の外側）を背景で埋める。
    if border > 0.0 && frame.intersects(area) {
        let ppp = ui.ctx().pixels_per_point();
        let fractional = (ppp - ppp.round()).abs() > 1e-3;
        let outer_bleed = if fractional { 1.0 / ppp } else { 0.0 };
        let inner_bleed = if fractional { 0.5 / ppp } else { 0.0 };
        paint_rounded_corner_masks(painter, frame, area, radius, outer_bleed, color);
        // 枠の 1px リングも背景で埋める。CSS では border が親の背景色の上に
        // 半透明で乗るので、透明な egui canvas のままだと色が変わってしまう。
        paint_stage_ring(
            painter,
            frame,
            area,
            radius,
            border + inner_bleed,
            outer_bleed,
            color,
        );
    }
}

/// 角丸矩形の外周と、そこから `width` 内側の角丸矩形の間のリングを塗る。
fn paint_stage_ring(
    painter: &egui::Painter,
    rect: Rect,
    area: Rect,
    radius: f32,
    width: f32,
    outer_bleed: f32,
    color: Color32,
) {
    const SEGMENTS: usize = 8;
    let inner_radius = (radius - width).max(0.0);
    let mut mesh = egui::epaint::Mesh::default();
    let mut quad = |a: egui::Pos2, b: egui::Pos2, c: egui::Pos2, d: egui::Pos2| {
        let base = mesh.vertices.len() as u32;
        for point in [a, b, c, d] {
            mesh.colored_vertex(point, color);
        }
        mesh.add_triangle(base, base + 1, base + 2);
        mesh.add_triangle(base + 2, base + 1, base + 3);
    };

    let top_outer = (rect.min.y - outer_bleed).max(area.min.y);
    let bottom_outer = (rect.max.y + outer_bleed).min(area.max.y);
    let left_outer = (rect.min.x - outer_bleed).max(area.min.x);
    let right_outer = (rect.max.x + outer_bleed).min(area.max.x);

    // 直線部分
    quad(
        pos2(rect.min.x + radius, top_outer),
        pos2(rect.max.x - radius, top_outer),
        pos2(rect.min.x + radius, rect.min.y + width),
        pos2(rect.max.x - radius, rect.min.y + width),
    );
    quad(
        pos2(rect.min.x + radius, rect.max.y - width),
        pos2(rect.max.x - radius, rect.max.y - width),
        pos2(rect.min.x + radius, bottom_outer),
        pos2(rect.max.x - radius, bottom_outer),
    );
    quad(
        pos2(left_outer, rect.min.y + radius),
        pos2(rect.min.x + width, rect.min.y + radius),
        pos2(left_outer, rect.max.y - radius),
        pos2(rect.min.x + width, rect.max.y - radius),
    );
    quad(
        pos2(rect.max.x - width, rect.min.y + radius),
        pos2(right_outer, rect.min.y + radius),
        pos2(rect.max.x - width, rect.max.y - radius),
        pos2(right_outer, rect.max.y - radius),
    );

    // 角のリング
    let corners = [
        (pos2(rect.min.x + radius, rect.min.y + radius), 180.0_f32),
        (pos2(rect.max.x - radius, rect.min.y + radius), 270.0),
        (pos2(rect.max.x - radius, rect.max.y - radius), 0.0),
        (pos2(rect.min.x + radius, rect.max.y - radius), 90.0),
    ];
    for (center, start) in corners {
        for step in 0..SEGMENTS {
            let a0 = (start + 90.0 * step as f32 / SEGMENTS as f32).to_radians();
            let a1 = (start + 90.0 * (step + 1) as f32 / SEGMENTS as f32).to_radians();
            let outer0 = center + vec2(a0.cos(), a0.sin()) * radius;
            let outer1 = center + vec2(a1.cos(), a1.sin()) * radius;
            let inner0 = center + vec2(a0.cos(), a0.sin()) * inner_radius;
            let inner1 = center + vec2(a1.cos(), a1.sin()) * inner_radius;
            quad(outer0, outer1, inner0, inner1);
        }
    }
    painter.add(egui::Shape::mesh(mesh));
}

/// 角丸矩形の 4 つの角について、外接矩形と角丸の間の隙間を塗る。
fn paint_rounded_corner_masks(
    painter: &egui::Painter,
    rect: Rect,
    area: Rect,
    radius: f32,
    outer_bleed: f32,
    color: Color32,
) {
    const SEGMENTS: usize = 8;
    let top_outer = (rect.min.y - outer_bleed).max(area.min.y);
    let bottom_outer = (rect.max.y + outer_bleed).min(area.max.y);
    let left_outer = (rect.min.x - outer_bleed).max(area.min.x);
    let right_outer = (rect.max.x + outer_bleed).min(area.max.x);
    let corners = [
        (
            pos2(left_outer, top_outer),
            pos2(left_outer, rect.min.y + radius),
            pos2(rect.min.x + radius, top_outer),
            pos2(rect.min.x + radius, rect.min.y + radius),
            180.0_f32,
        ),
        (
            pos2(right_outer, top_outer),
            pos2(rect.max.x - radius, top_outer),
            pos2(right_outer, rect.min.y + radius),
            pos2(rect.max.x - radius, rect.min.y + radius),
            270.0,
        ),
        (
            pos2(right_outer, bottom_outer),
            pos2(right_outer, rect.max.y - radius),
            pos2(rect.max.x - radius, bottom_outer),
            pos2(rect.max.x - radius, rect.max.y - radius),
            0.0,
        ),
        (
            pos2(left_outer, bottom_outer),
            pos2(rect.min.x + radius, bottom_outer),
            pos2(left_outer, rect.max.y - radius),
            pos2(rect.min.x + radius, rect.max.y - radius),
            90.0,
        ),
    ];
    for (corner, start_edge, end_edge, center, start) in corners {
        let mut mesh = egui::epaint::Mesh::default();
        let corner_index = mesh.vertices.len() as u32;
        mesh.colored_vertex(corner, color);
        let mut previous: Option<u32> = None;
        let mut push_edge = |point: egui::Pos2| {
            let index = mesh.vertices.len() as u32;
            mesh.colored_vertex(point, color);
            if let Some(prev) = previous {
                mesh.add_triangle(corner_index, prev, index);
            }
            previous = Some(index);
        };
        if outer_bleed > 0.0 {
            push_edge(start_edge);
        }
        for step in 0..=SEGMENTS {
            let angle = (start + 90.0 * step as f32 / SEGMENTS as f32).to_radians();
            push_edge(center + vec2(angle.cos(), angle.sin()) * radius);
        }
        if outer_bleed > 0.0 {
            push_edge(end_edge);
        }
        painter.add(egui::Shape::mesh(mesh));
    }
}

/// `.stage { border: 1px solid $ui-black-transparent; border-radius: $space }`
fn draw_stage_frame(ui: &Ui, frame: Rect, theme: &Theme, radius: f32) {
    ui.painter().rect_stroke(
        frame.round_to_pixels(ui.ctx().pixels_per_point()),
        CornerRadius::same(radius as u8),
        Stroke::new(STAGE_BORDER, theme.ui_black_transparent),
        StrokeKind::Inside,
    );
}

/// reference/scratch-gui/src/addons/addons/find-bar/userstyle.css:3–22, 48–53.
fn find_bar_rect(tabs_end: f32, tab_list: Rect, rtl: bool) -> Option<Rect> {
    // reference/scratch-gui/src/components/gui/gui.css:68 sets the inherited em.
    const EM: f32 = 0.80 * rw_theme::REM;
    const MARGIN_LEFT: f32 = EM;
    const MAX_WIDTH: f32 = 16.0 * EM;
    const WRAPPER_HEIGHT: f32 = 2.0 * rw_theme::REM;

    let top = tab_list.center().y - WRAPPER_HEIGHT * 0.5;
    // The stylesheet uses physical margin-left in both writing directions.
    let (left, right) = if rtl {
        (tab_list.left() + MARGIN_LEFT, tabs_end)
    } else {
        (tabs_end + MARGIN_LEFT, tab_list.right())
    };
    let width = (right - left).min(MAX_WIDTH);
    (width > 0.0).then(|| {
        let x = if rtl { right - width } else { left };
        Rect::from_min_size(pos2(x, top), vec2(width, WRAPPER_HEIGHT))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn viewport(width: f32, height: f32) -> Rect {
        Rect::from_min_size(pos2(0.0, 0.0), vec2(width, height))
    }

    /// `components/stage/stage.css:124-152` — the numbers the `stage-player` capture shows.
    ///
    /// In the canonical TurboWarp reference
    /// (`tools/pixeldiff/reference/stage-player/reference.png`) the white ring spans
    /// x=600..679, y=241..320 around the stage centre (640, 281): an 80px border box containing
    /// a 3px `$ui-white-default` border and a `rgba(255,255,255,0.75)` fill, with a 42 x
    /// 44.197px flag in the 42px padding box. The `stage-player` rustwarp capture differs from
    /// it on 57 of the 6400 overlay pixels by more than 16/255, all glyph anti-aliasing around
    /// the flag; the ring, the `rgba(0,0,0,0.25)` dim and the fill match exactly. This test pins
    /// the geometry the raster is generated from rather than the anti-aliasing itself.
    #[test]
    fn green_flag_overlay_matches_the_reference_geometry() {
        let geometry = green_flag_overlay_geometry(pos2(640.0, 281.0), 1.0);
        // 5rem = 80px wide border box (stage.css:145-146).
        assert_eq!(geometry.outer_radius, 40.0);
        assert_eq!(geometry.border, 3.0); // stage.css:140
        // 80 - 2 * 1rem (padding, stage.css:137) - 2 * 3px (border) = 42px.
        assert_eq!(geometry.icon_size.x, 42.0);
        // stage.css:149-151 keeps the 16.63 : 17.5 viewBox ratio of
        // components/green-flag/icon--green-flag.svg:1.
        assert!((geometry.icon_size.y - 42.0 * 17.5 / 16.63).abs() < 0.01);
        assert_eq!(geometry.center, pos2(640.0, 281.0));
        // The white ring is drawn outside-in, so its painted radius is 40 - 3 = 37px.
        assert_eq!(geometry.outer_radius - geometry.border, 37.0);
    }

    #[test]
    fn player_scroll_range_ends_at_the_footer_padding() {
        let ctx = egui::Context::default();
        let theme = Theme::default();
        let mut document_height = None;
        for height in [720.0, 900.0, 1400.0] {
            let mut output = ctx.run_ui(
                egui::RawInput {
                    screen_rect: Some(viewport(1280.0, height)),
                    ..Default::default()
                },
                |ui| {
                    let output = player_document_scroll(ui, |document| {
                        let page = document.max_rect();
                        let footer_y = page.top() + rw_theme::metrics::STAGE_HEIGHT;
                        let bottom =
                            homepage::footer(document, &theme, page.left(), page.width(), footer_y);
                        // A viewport-sized child can reserve space beyond the footer.
                        document.advance_cursor_after_rect(Rect::from_min_max(
                            page.min,
                            pos2(page.right(), bottom + height),
                        ));
                        assert_close(
                            bottom - page.top(),
                            *document_height.get_or_insert(bottom - page.top()),
                        );
                        bottom
                    });
                    assert_close(output.content_size.y, document_height.unwrap());
                },
            );
            output.textures_delta.clear();
        }
    }

    #[test]
    fn player_wheel_and_resize_clamp_to_the_current_footer() {
        let ctx = egui::Context::default();
        let theme = Theme::default();
        let scroll = |height, section_end, mut events| {
            let delta = take_player_point_wheel(&mut events);
            let mut measured = None;
            ctx.run_ui(
                egui::RawInput {
                    screen_rect: Some(viewport(1280.0, height)),
                    events,
                    ..Default::default()
                },
                |ui| {
                    ui.input_mut(|input| input.smooth_scroll_delta += delta);
                    let mut origin = 0.0;
                    let mut footer_end = 0.0;
                    let output = player_document_scroll(ui, |document| {
                        let page = document.max_rect();
                        origin = page.top();
                        footer_end = homepage::footer(
                            document, &theme, page.left(), page.width(), origin + section_end,
                        );
                        footer_end
                    });
                    measured = Some((output.state.offset().y, output.content_size.y, footer_end));
                },
            )
            .drop_without_applying_deltas();
            measured.unwrap()
        };

        for height in [240.0, 480.0, 720.0] {
            let section_end = 880.0;
            let _ = scroll(height, section_end, vec![]);
            let events = vec![
                egui::Event::PointerMoved(pos2(16.0, height / 2.0)),
                wheel(vec2(0.0, -100_000.0)),
            ];
            let (offset, content_height, _) = scroll(height, section_end, events);
            assert_close(offset, content_height - height);
            let (_, _, bottom) = scroll(height, section_end, vec![]);
            // egui snaps the painted origin to a physical pixel.
            assert!((bottom - height).abs() <= 1.0, "footer bottom {bottom}, viewport {height}");
            let (reversed, _, _) = scroll(height, section_end, vec![wheel(vec2(0.0, 5.0))]);
            assert_close(reversed, offset - 5.0);

            // A collapsed section shrinks the range. Expanding it again preserves
            // the offset instead of pulling the reader to the new bottom.
            let (offset, content_height, _) = scroll(height, 725.0, vec![]);
            assert_close(offset, content_height - height);
            let (expanded_offset, _, _) = scroll(height, section_end, vec![]);
            assert_close(expanded_offset, offset);
        }
    }

    #[test]
    fn player_footer_link_hit_testing_moves_with_the_document() {
        let ctx = egui::Context::default();
        let theme = Theme::default();
        let link = egui::Id::new(("tw_homepage_footer_column_link", 5usize));
        let draw = |mut events| {
            let delta = take_player_point_wheel(&mut events);
            let mut interact_rect = None;
            let mut output = ctx.run_ui(
                egui::RawInput {
                    screen_rect: Some(viewport(1280.0, 480.0)),
                    events,
                    ..Default::default()
                },
                |ui| {
                    ui.input_mut(|input| input.smooth_scroll_delta += delta);
                    player_document_scroll(ui, |document| {
                        let page = document.max_rect();
                        homepage::footer(
                            document, &theme, page.left(), page.width(), page.top() + 880.0,
                        )
                    });
                    // Read the current pass before egui swaps its widget buffers.
                    interact_rect = ctx.read_response(link).map(|response| response.interact_rect);
                },
            );
            output.textures_delta.clear();
            (output, interact_rect.unwrap())
        };

        let (_, interact_rect) = draw(vec![]);
        assert!(!interact_rect.is_positive());
        let events = vec![
            egui::Event::PointerMoved(pos2(16.0, 240.0)),
            wheel(vec2(0.0, -100_000.0)),
        ];
        let _ = draw(events);
        let (_, interact_rect) = draw(vec![]);
        assert!(interact_rect.is_positive());
        let position = interact_rect.center();
        assert!(viewport(1280.0, 480.0).contains(position));
        let button = |pressed| egui::Event::PointerButton {
            pos: position,
            button: egui::PointerButton::Primary,
            pressed,
            modifiers: egui::Modifiers::NONE,
        };
        let (hover, _) = draw(vec![egui::Event::PointerMoved(position)]);
        assert_eq!(hover.platform_output.cursor_icon, egui::CursorIcon::PointingHand);
        let _ = draw(vec![button(true)]);
        let (click, _) = draw(vec![button(false)]);
        assert!(click.platform_output.commands.iter().any(|command| matches!(
            command, egui::OutputCommand::OpenUrl(url) if url.url == "https://docs.turbowarp.org/"
        )));
    }

    #[test]
    fn player_stage_scroll_does_not_resize_the_canvas() {
        let viewport = viewport(1280.0, 480.0);
        let stage = Rect::from_min_size(pos2(400.0, 101.0), vec2(480.0, 360.0));
        assert_eq!(player_stage_rect(stage, viewport), Some([400.0, 101.0, 480.0, 360.0]));
        assert_eq!(
            player_stage_rect(stage.translate(vec2(0.0, -200.0)), viewport),
            Some([400.0, -99.0, 480.0, 360.0]),
        );
        assert_eq!(player_stage_rect(stage.translate(vec2(0.0, -461.0)), viewport), None);
    }

    fn assert_close(actual: f32, expected: f32) {
        assert!((actual - expected).abs() < 0.01, "{actual} != {expected}");
    }

    #[test]
    fn layout_1280x720_full_stage() {
        let layout = Layout::new(
            viewport(1280.0, 720.0),
            StageSize::default(),
            StageSizeMode::Full,
        );
        assert_eq!(
            layout.menu_bar,
            Rect::from_min_max(pos2(0.0, 0.0), pos2(1280.0, 48.0))
        );
        assert_eq!(
            layout.body,
            Rect::from_min_max(pos2(0.0, 48.0), pos2(1280.0, 720.0))
        );
        assert_eq!(
            layout.tab_list,
            Rect::from_min_max(pos2(0.0, 48.0), pos2(250.0, 92.0))
        );
        assert_eq!(
            layout.tab_panel,
            Rect::from_min_max(pos2(0.0, 92.0), pos2(782.0, 720.0))
        );
        assert_eq!(
            layout.stage_header,
            Rect::from_min_max(pos2(790.0, 48.0), pos2(1272.0, 92.0))
        );
        assert_eq!(
            layout.stage_frame,
            Rect::from_min_size(pos2(790.0, 92.0), vec2(482.0, 362.0))
        );
        assert_eq!(
            layout.stage_rect,
            Rect::from_min_size(pos2(791.0, 93.0), vec2(480.0, 360.0))
        );
        assert_eq!(
            layout.target_wrapper,
            Rect::from_min_max(pos2(790.0, 462.0), pos2(1272.0, 720.0))
        );
    }

    #[test]
    fn layout_small_stage() {
        let layout = Layout::new(
            viewport(1280.0, 720.0),
            StageSize::default(),
            StageSizeMode::Small,
        );
        assert_eq!(
            layout.stage_rect,
            Rect::from_min_size(pos2(1031.0, 93.0), vec2(240.0, 180.0))
        );
        assert_eq!(
            layout.stage_frame,
            Rect::from_min_size(pos2(1030.0, 92.0), vec2(242.0, 182.0))
        );
        // 右列は 242 + 左右の $space 8px。
        assert_eq!(layout.tab_panel.max.x, 1280.0 - 258.0);
        assert_eq!(layout.target_wrapper.min, pos2(1030.0, 282.0));
    }

    #[test]
    fn layout_constrained_when_narrow() {
        let layout = Layout::new(
            viewport(1000.0, 668.0),
            StageSize::default(),
            StageSizeMode::Full,
        );
        // `.page-wrapper { min-width: 1024px }`
        assert_eq!(layout.body.max.x, 1024.0);
        assert_eq!(layout.display, DisplaySize::Constrained);
        // 0.85 * 480 x 0.85 * 360
        assert_eq!(
            layout.stage_rect,
            Rect::from_min_size(pos2(607.0, 93.0), vec2(408.0, 306.0))
        );
    }

    #[test]
    fn layout_custom_stage_size() {
        let custom = StageSize {
            width: 640.0,
            height: 480.0,
        };
        let layout = Layout::new(viewport(1440.0, 900.0), custom, StageSizeMode::Full);
        // 1440 >= 1096 + (640 - 480) なので full。
        assert_eq!(layout.display, DisplaySize::Full);
        assert_eq!(
            layout.stage_rect,
            Rect::from_min_size(pos2(791.0, 93.0), vec2(640.0, 480.0))
        );
        assert_eq!(
            layout.stage_frame,
            Rect::from_min_size(pos2(790.0, 92.0), vec2(642.0, 482.0))
        );
    }

    #[test]
    fn fullscreen_dimensions_match_screen_utils() {
        let (width, height) =
            fullscreen_stage_dimensions(viewport(1280.0, 720.0), StageSize::default(), None);
        // (720 - 44 - 8) * 480 / 360 = 890.67 -> 891
        assert_close(width, 891.0);
        assert_close(height, 668.0);
    }

    /// `lib/screen-utils.js:57-62`: `?scale=` caps the fullscreen stage width at
    /// `scale * customStageSize.width` when that is smaller than the viewport.
    #[test]
    fn fullscreen_scale_parameter_caps_the_width() {
        let default = StageSize::default();
        // scale 1 -> min(1280, 480) = 480 wide, 480 * 360/480 = 360 tall.
        let (width, height) =
            fullscreen_stage_dimensions(viewport(1280.0, 720.0), default, Some(1.0));
        assert_close(width, 480.0);
        assert_close(height, 360.0);
        // 1.5 -> min(1280, 720) = 720 wide, 540 tall (production measured 722x542 with the
        // 2px stage border on both sides).
        let (width, height) =
            fullscreen_stage_dimensions(viewport(1280.0, 720.0), default, Some(1.5));
        assert_close(width, 720.0);
        assert_close(height, 540.0);
        // A cap larger than the height-limited width changes nothing (the stage is
        // height-limited at 891 wide either way).
        let (width, _) = fullscreen_stage_dimensions(viewport(1280.0, 720.0), default, Some(10.0));
        assert_close(width, 891.0);
        // `0` and `NaN` are falsy in `screen-utils.js` (`maxScaleParam ?`), so they keep
        // the full viewport width.
        for scale in [Some(0.0), Some(f32::NAN)] {
            let (width, _) = fullscreen_stage_dimensions(viewport(1280.0, 720.0), default, scale);
            assert_close(width, 891.0);
        }
    }

    #[test]
    fn fixed_large_is_only_offered_for_wide_custom_stages() {
        assert!(!show_fixed_large_size(StageSize::default()));
        assert!(show_fixed_large_size(StageSize {
            width: 640.0,
            height: 480.0
        }));
    }

    #[test]
    fn layout_narrow_custom_stage_centers_horizontally() {
        let custom = StageSize {
            width: 360.0,
            height: 360.0,
        };
        let layout = Layout::new(viewport(1280.0, 720.0), custom, StageSizeMode::Full);
        assert_eq!(layout.stage_header.width(), 482.0);
        assert_eq!(layout.stage_frame.width(), 362.0);
        assert_eq!(layout.stage_frame.min.x - layout.stage_header.min.x, 60.0);
        assert_eq!(
            layout.stage_rect,
            Rect::from_min_size(
                pos2(layout.stage_header.min.x + 61.0, 93.0),
                vec2(360.0, 360.0)
            )
        );
    }

    #[test]
    fn layout_1280x720_rtl_mirrors_columns_and_tabs() {
        let layout = Layout::new_with_rtl(
            viewport(1280.0, 720.0),
            StageSize::default(),
            StageSizeMode::Full,
            true,
        );
        // Stage column is on the left (width 498), editor column is on the right (498..1280).
        assert_eq!(
            layout.stage_header,
            Rect::from_min_max(pos2(8.0, 48.0), pos2(490.0, 92.0))
        );
        assert_eq!(
            layout.stage_frame,
            Rect::from_min_size(pos2(8.0, 92.0), vec2(482.0, 362.0))
        );
        assert_eq!(
            layout.stage_rect,
            Rect::from_min_size(pos2(9.0, 93.0), vec2(480.0, 360.0))
        );
        assert_eq!(
            layout.tab_panel,
            Rect::from_min_max(pos2(498.0, 92.0), pos2(1280.0, 720.0))
        );
        assert_eq!(
            layout.tab_list,
            Rect::from_min_max(pos2(1030.0, 48.0), pos2(1280.0, 92.0))
        );
    }

    #[test]
    fn find_bar_uses_the_tab_row_center_and_physical_left_margin() {
        let row = Rect::from_min_max(pos2(0.0, 48.0), pos2(790.0, 92.0));
        let ltr = find_bar_rect(308.0, row, false).unwrap();
        assert_close(ltr.left(), 308.0 + 12.8);
        assert_close(ltr.width(), 204.8);
        assert_close(ltr.top(), 54.0);
        assert_close(ltr.height(), 32.0);

        let rtl = find_bar_rect(482.0, row, true).unwrap();
        assert_close(rtl.right(), 482.0);
        assert_close(rtl.width(), 204.8);
        assert_eq!(rtl.y_range(), ltr.y_range());

        let narrow_ltr = find_bar_rect(740.0, row, false).unwrap();
        assert_close(narrow_ltr.right(), row.right());
        assert_close(narrow_ltr.width(), 50.0 - 12.8);
        let narrow_rtl = find_bar_rect(50.0, row, true).unwrap();
        assert_close(narrow_rtl.left(), 12.8);
        assert_close(narrow_rtl.width(), narrow_ltr.width());
        assert!(find_bar_rect(row.right(), row, false).is_none());
    }

    fn wheel(delta: egui::Vec2) -> egui::Event {
        egui::Event::MouseWheel {
            unit: egui::MouseWheelUnit::Point,
            delta,
            phase: egui::TouchPhase::Move,
            source: egui::MouseWheelSource::Wheel,
            modifiers: egui::Modifiers::NONE,
        }
    }

    #[test]
    fn wheel_notch_scrolls_in_one_frame_instead_of_being_smoothed() {
        // egui only applies a `Point` wheel delta in full on the current frame when its length is
        // below 8 (`egui-0.37 src/input_state/wheel_state.rs:169-178`); larger notches are spread
        // over ~0.2 s. TurboWarp applies the notch immediately, so every piece must be < 8.
        let mut events = vec![wheel(vec2(0.0, -53.0))];
        split_wheel_events(&mut events);
        assert!(
            events.len() > 1,
            "a 53 px notch must be split, got {events:?}"
        );
        let total: f32 = events
            .iter()
            .map(|event| match event {
                egui::Event::MouseWheel { delta, .. } => delta.y.abs(),
                _ => 0.0,
            })
            .sum();
        assert_close(total, 53.0);
        for event in &events {
            match event {
                egui::Event::MouseWheel { delta, .. } => assert!(
                    delta.length() < 8.0,
                    "piece {delta:?} would still be smoothed by egui"
                ),
                other => panic!("unexpected event {other:?}"),
            }
        }
    }

    #[test]
    fn small_and_gesture_wheel_events_are_left_alone() {
        // Trackpads already deliver small deltas that egui applies immediately, and Line/Page
        // units are converted and applied in full (`wheel_state.rs:139-150,169-178`), so nothing
        // may be split there.
        let small = wheel(vec2(0.0, -1.5));
        let mut events = vec![
            small.clone(),
            egui::Event::MouseWheel {
                unit: egui::MouseWheelUnit::Line,
                delta: vec2(0.0, -3.0),
                phase: egui::TouchPhase::Move,
                source: egui::MouseWheelSource::Wheel,
                modifiers: egui::Modifiers::NONE,
            },
            egui::Event::Key {
                key: egui::Key::A,
                physical_key: None,
                pressed: true,
                repeat: false,
                modifiers: egui::Modifiers::NONE,
            },
        ];
        let before = events.len();
        split_wheel_events(&mut events);
        assert_eq!(events.len(), before, "no event may be split or dropped");
        match &events[0] {
            egui::Event::MouseWheel { delta, .. } => assert_eq!(*delta, vec2(0.0, -1.5)),
            other => panic!("unexpected event {other:?}"),
        }
    }

    /// `components/gui/gui.jsx:428-434` renders `<Backpack>` under `<Tabs>`, so the costume
    /// and sound editors must end at the strip's top edge exactly like the code workspace.
    #[test]
    fn costume_and_sound_panes_stop_above_the_backpack_strip() {
        let layout = Layout::new(
            viewport(1280.0, 720.0),
            StageSize::default(),
            StageSizeMode::Full,
        );
        // Collapsed strip in `tools/pixeldiff/reference/costumes-vector`:
        // `[0,686,782,34]` = 8px `margin-top` + 26px header (`backpack.css:10-15`).
        let strip = Rect::from_min_max(pos2(0.0, 686.0), pos2(782.0, 720.0));
        let panel = tab_panel_above_backpack(layout.tab_panel, strip);
        assert_eq!(
            panel,
            Rect::from_min_max(pos2(0.0, 92.0), pos2(782.0, 686.0))
        );

        // Reference dump: selector `[1,93,151,685]`, detail `[151,93,781,685]`.
        let (selector, detail) = asset_pane_rects(panel, 150.0, false);
        assert_eq!(
            selector,
            Rect::from_min_max(pos2(1.0, 93.0), pos2(151.0, 685.0))
        );
        assert_eq!(
            detail,
            Rect::from_min_max(pos2(151.0, 93.0), pos2(781.0, 685.0))
        );
        assert!(selector.bottom() <= strip.top());
        assert!(detail.bottom() <= strip.top());
        assert!(sound_editor_rect(detail, false).bottom() <= strip.top());

        // RTL mirrors both the selector column and the sound editor inset.
        let (selector_rtl, detail_rtl) = asset_pane_rects(panel, 150.0, true);
        assert_eq!(
            selector_rtl,
            Rect::from_min_max(pos2(631.0, 93.0), pos2(781.0, 685.0))
        );
        assert_eq!(
            detail_rtl,
            Rect::from_min_max(pos2(1.0, 93.0), pos2(631.0, 685.0))
        );
        assert_eq!(
            sound_editor_rect(detail_rtl, true),
            Rect::from_min_max(pos2(1.0, 93.0), pos2(630.0, 685.0))
        );
    }

    #[test]
    fn hidden_backpack_strip_leaves_the_tab_panel_full_height() {
        let panel = Rect::from_min_max(pos2(0.0, 92.0), pos2(782.0, 720.0));
        // `Backpack::layout` returns a zero-height rect at the panel bottom when hidden.
        let strip = Rect::from_min_max(pos2(0.0, 720.0), pos2(782.0, 720.0));
        assert_eq!(tab_panel_above_backpack(panel, strip), panel);
    }
}

#[cfg(target_arch = "wasm32")]
thread_local! {
    static ACTIVE_RUNNER: std::cell::RefCell<Option<eframe::WebRunner>> =
        const { std::cell::RefCell::new(None) };
}

#[cfg(target_arch = "wasm32")]
fn sync_document_title(state: &AppState) {
    // scratch-gui playground/render-interface.jsx:190-198 (product name: RustWarp)
    let Some(document) = web_sys::window().and_then(|w| w.document()) else {
        return;
    };
    document.set_title(&project_page::document_title(
        &state.project_title,
        state.is_default_title,
        "RustWarp",
    ));
}

/// プロジェクトページのレイアウトを Playwright から読めるようにする。
///
/// `web/tests/project-page.mjs` は `window.__rustwarpProjectPage()` で
/// 「ステージ直下の入力欄・説明文・links・featured カード・フッター」の矩形を受け取り、
/// ヘッドレスブラウザでは取れない canvas 内のテキスト配置を数値で検証する。
#[cfg(target_arch = "wasm32")]
fn install_project_page_probe() {
    use wasm_bindgen::{JsCast as _, JsValue, closure::Closure};
    let Some(window) = web_sys::window() else {
        return;
    };
    let read: Closure<dyn Fn() -> JsValue> =
        Closure::new(|| JsValue::from_str(&project_page::probe_json()));
    let _ = js_sys::Reflect::set(
        window.as_ref(),
        &JsValue::from_str("__rustwarpProjectPage"),
        read.as_ref(),
    );
    read.forget();
    // The focus proxy (`web/project-page-focus.js`) asks for the current focusable page
    // elements each animation frame while the player document is showing.
    let focus: Closure<dyn Fn() -> JsValue> =
        Closure::new(|| JsValue::from_str(&project_page::page_focus_items_json()));
    let _ = js_sys::Reflect::set(
        window.as_ref(),
        &JsValue::from_str("__rustwarpProjectFocusItems"),
        focus.as_ref(),
    );
    focus.forget();
}

/// Expose `window.rustwarpCaptureCrash(message, strings)` for the JS host.
///
/// `web/main.js` forwards uncaught errors here (`containers/error-boundary.jsx:78-84` catches
/// everything inside the React tree). Returns `true` meaning "handled, do not paint the DOM copy":
/// `rw_core::capture_crash` keeps the first error, so a later one leaves the screen the user is
/// reading alone instead of re-rendering over it. `web/main.js` only falls back to the DOM screen
/// when this is missing (before `start()` returns) or throws.
#[cfg(target_arch = "wasm32")]
fn install_crash_capture() {
    use wasm_bindgen::{JsCast as _, JsValue, closure::Closure};
    let Some(window) = web_sys::window() else {
        return;
    };
    let capture: Closure<dyn Fn(JsValue, JsValue) -> bool> =
        Closure::new(|message: JsValue, _strings: JsValue| {
            let message = message.as_string().unwrap_or_else(|| {
                js_sys::JSON::stringify(&message)
                    .ok()
                    .and_then(|s| s.as_string())
                    .unwrap_or_else(|| "Unknown error".to_owned())
            });
            rw_core::capture_crash(message);
            true
        });
    let _ = js_sys::Reflect::set(
        window.as_ref(),
        &JsValue::from_str("rustwarpCaptureCrash"),
        capture.as_ref(),
    );
    capture.forget();
}

#[cfg(target_arch = "wasm32")]
fn startup_mark(name: &str) -> bool {
    use wasm_bindgen::{JsCast, JsValue};
    let Some(window) = web_sys::window() else {
        return false;
    };
    let Ok(callback) = js_sys::Reflect::get(&window, &JsValue::from_str("__rustwarpStartupMark"))
        .and_then(|value| value.dyn_into::<js_sys::Function>())
    else {
        return false;
    };
    let _ = callback.call1(&window, &JsValue::from_str(name));
    true
}

/// この wasm をコンパイルした git コミット。`web/build.sh` が
/// `RUSTWARP_BUILD_SHA`（既定は `git rev-parse HEAD`）から焼き込む。
///
/// 値は `build_sha()` の export と `window.__rustwarpBuildSha` に出るので、
/// CI（`tools/ci/check-build-sha.sh`）は「計測しようとしている web/dist が
/// 本当にそのコミットのものか」を確かめられる。復元されたビルドキャッシュで
/// 別コミットの wasm を計測してしまう事故を防ぐためのもの。
pub const BUILD_SHA: &str = match option_env!("RUSTWARP_BUILD_SHA") {
    Some(sha) => sha,
    None => "unknown",
};

/// `BUILD_SHA` を wasm の export として残す。文字列がデータセクションに
/// 残り、CI が wasm のバイト列から SHA を検証できる。
#[cfg(target_arch = "wasm32")]
#[wasm_bindgen::prelude::wasm_bindgen]
pub fn build_sha() -> String {
    BUILD_SHA.to_owned()
}

/// ブラウザ向けの入口。web/ のホストから `start("rustwarp-canvas")` で呼ぶ。
#[cfg(target_arch = "wasm32")]
#[wasm_bindgen::prelude::wasm_bindgen]
pub async fn start(canvas_id: String) -> Result<(), wasm_bindgen::JsValue> {
    use wasm_bindgen::JsCast;
    install_wasm_panic_hook();
    // ページから「どのコミットのビルドか」を読めるようにする（バグ報告と CI の確認用）。
    if let Some(window) = web_sys::window() {
        let _ = js_sys::Reflect::set(
            &window,
            &wasm_bindgen::JsValue::from_str("__rustwarpBuildSha"),
            &wasm_bindgen::JsValue::from_str(BUILD_SHA),
        );
    }
    let canvas = web_sys::window()
        .and_then(|w| w.document())
        .and_then(|d| d.get_element_by_id(&canvas_id))
        .ok_or("canvas not found")?
        .dyn_into::<web_sys::HtmlCanvasElement>()?;
    let runner = eframe::WebRunner::new();
    ACTIVE_RUNNER.with(|slot| {
        if let Some(prev) = slot.borrow_mut().replace(runner.clone()) {
            prev.destroy();
        }
    });
    register_pagehide_destroy(runner.clone());
    install_project_page_probe();
    install_crash_capture();
    let profile_startup = startup_mark("wgpu-start");
    runner
        .start(
            canvas.clone(),
            web_options(),
            Box::new(move |cc| {
                if profile_startup {
                    startup_mark("wgpu-ready");
                    let first_pass = std::sync::Once::new();
                    cc.egui_ctx.on_end_pass(
                        "startup timing",
                        std::sync::Arc::new(move |_| {
                            first_pass.call_once(|| {
                                startup_mark("first-egui-pass");
                            });
                        }),
                    );
                }
                let context = cc.egui_ctx.clone();
                rw_bridge::web::wake_on_events(move || context.request_repaint());
                let mut app = RustWarpApp::new(cc);
                // The browser schedules the first animation frame from the resize
                // observer. Without a pending repaint that frame only reschedules
                // itself, so request the first editor frame up front.
                cc.egui_ctx.request_repaint();
                app.canvas = Some(canvas);
                Ok(Box::new(app))
            }),
        )
        .await?;
    if let Some(window) = web_sys::window() {
        runner.add_event_listener::<web_sys::Event>(
            &window,
            "rustwarp-player-chrome",
            |_, app| {
                app.egui_ctx().request_repaint();
            },
        )?;
    }
    Ok(())
}

/// Destroy the existing egui runner (e.g. after WebGL context loss) and mount a fresh one.
#[cfg(target_arch = "wasm32")]
#[wasm_bindgen::prelude::wasm_bindgen]
pub async fn restart_ui(canvas_id: String) -> Result<(), wasm_bindgen::JsValue> {
    ACTIVE_RUNNER.with(|slot| {
        if let Some(prev) = slot.borrow_mut().take() {
            prev.destroy();
        }
    });
    start(canvas_id).await
}

/// The costume selected in the costume tab after the runtime reports new target state.
///
/// A running script that changes the sprite's costume must not move the selection: the tab keeps
/// its own `selectedCostumeIndex` and adopts the target's current costume only when it mounts, the
/// editing target changes or the number of costumes changes
/// (scratch-gui containers/costume-tab.jsx:88-131). A reorder keeps the selected costume selected
/// (costume-tab.jsx:217-223).
fn sync_costume_selection(
    selection: &mut Option<(String, usize)>,
    known: &mut Option<(String, Vec<String>)>,
    target: &rw_core::Target,
    costumes_tab: bool,
) {
    let previous = known.as_ref().filter(|(id, _)| *id == target.id).map(|(_, names)| names);
    let unchanged = previous
        .is_some_and(|names| names.iter().eq(target.costumes.iter().map(|costume| &costume.name)));
    let selected = selection.as_ref().filter(|(id, _)| *id == target.id).map(|(_, index)| *index);
    let index = match (selected, previous) {
        (Some(selected), Some(names)) if costumes_tab && names.len() == target.costumes.len() => {
            if unchanged {
                selected
            } else {
                names
                    .get(selected)
                    .and_then(|name| target.costumes.iter().position(|c| c.name == *name))
                    .unwrap_or(selected)
            }
        }
        _ => target.current_costume,
    };
    *selection = Some((target.id.clone(), index));
    if !unchanged {
        let names = target.costumes.iter().map(|costume| costume.name.clone()).collect();
        *known = Some((target.id.clone(), names));
    }
}

#[cfg(test)]
mod costume_selection_tests {
    use super::sync_costume_selection;

    fn target(current: usize, names: &[&str]) -> rw_core::Target {
        rw_core::Target {
            id: "a".to_owned(),
            current_costume: current,
            costumes: names
                .iter()
                .map(|name| rw_core::Costume { name: (*name).to_owned(), ..Default::default() })
                .collect(),
            ..Default::default()
        }
    }

    #[test]
    fn running_scripts_do_not_move_the_selection() {
        let (mut selection, mut known) = (None, None);
        let mut sync = |selection: &mut Option<(String, usize)>, target: rw_core::Target, tab| {
            sync_costume_selection(selection, &mut known, &target, tab);
            selection.as_ref().unwrap().1
        };
        assert_eq!(sync(&mut selection, target(1, &["x", "y", "z"]), true), 1);
        // The script switches costumes.
        assert_eq!(sync(&mut selection, target(2, &["x", "y", "z"]), true), 1);
        // Reordering follows the selected costume.
        assert_eq!(sync(&mut selection, target(2, &["y", "x", "z"]), true), 0);
        // Adding one adopts the current costume.
        assert_eq!(sync(&mut selection, target(3, &["y", "x", "z", "w"]), true), 3);
        // So does mounting the tab again.
        assert_eq!(sync(&mut selection, target(1, &["y", "x", "z", "w"]), false), 1);
    }
}
