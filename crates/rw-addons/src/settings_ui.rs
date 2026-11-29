//! Port of TurboWarp's addon settings view and search ranking.
//!
//! Copyright (C) 2021-2023 Thomas Weber
//! SPDX-License-Identifier: GPL-3.0-only

use std::collections::{BTreeSet, HashMap};
use std::sync::Arc;

use egui::{
    Align, Align2, Button, Color32, CornerRadius, FontId, Frame, Id, Label, Layout, Margin, Rect,
    Response, RichText, Sense, Shadow, Stroke, StrokeKind, TextEdit, Ui, UiBuilder, pos2, vec2,
};
use rw_theme::{
    Mode, Theme,
    text::{self, Overflow, TextStyle},
};
use serde_json::{Value, json};
use unicode_normalization::UnicodeNormalization;

use crate::catalog::{CATALOG, Manifest, NoticeKind, Setting, SettingKind, manifest};
use crate::locales::{Locale, display_value};
use crate::perf::span;
use crate::platform::Platform;
use crate::settings::SettingsStore;

macro_rules! icon {
    ($name:literal) => {
        egui::Image::from_bytes(
            concat!("bytes://addon-settings/", $name, ".svg"),
            include_bytes!(concat!("../assets/icons/", $name, ".svg")).as_slice(),
        )
    };
}

/// Convert a monochrome black SVG into white so `Image::tint(color)` renders accurately in both
/// light and dark themes (multiplying black pixels by light text color would otherwise stay black).
fn themed_svg_bytes(raw: &'static [u8]) -> &'static [u8] {
    let svg = std::str::from_utf8(raw).unwrap_or_default();
    let white = svg
        .replace("fill=\"black\"", "fill=\"#ffffff\"")
        .replace("fill=\"#000\"", "fill=\"#ffffff\"")
        .replace("fill=\"#000000\"", "fill=\"#ffffff\"");
    let white = if !white.contains("fill=\"#ffffff\"") {
        white.replacen("<svg ", "<svg fill=\"#ffffff\" ", 1)
    } else {
        white
    };
    Box::leak(white.into_bytes().into_boxed_slice())
}

macro_rules! icon_tinted {
    ($name:literal, $color:expr) => {{
        static BYTES: std::sync::OnceLock<&'static [u8]> = std::sync::OnceLock::new();
        let bytes = *BYTES.get_or_init(|| {
            themed_svg_bytes(include_bytes!(concat!("../assets/icons/", $name, ".svg")).as_slice())
        });
        egui::Image::from_bytes(
            concat!("bytes://addon-settings/", $name, "-themed.svg"),
            bytes,
        )
        .tint($color)
    }};
}

#[derive(Default)]
pub struct SettingsPage {
    locale: Locale,
    search: String,
    search_cache: SearchCache,
    card_heights: HashMap<&'static str, f32>,
    card_text: HashMap<&'static str, CardText>,
    text_scale: f32,
    closed_groups: BTreeSet<&'static str>,
    open_danger: bool,
    debug: bool,
    first_frame: bool,
    escape_consumed: bool,
    drafts: HashMap<Id, String>,
    open_color_popup: Option<Id>,
    dialog: Option<Dialog>,
    error: Option<String>,
    json: String,
}

#[derive(Default)]
struct SearchCache {
    query: String,
    fields: Vec<(&'static Manifest, SearchFields)>,
    results: Arc<[&'static Manifest]>,
}

#[derive(Default)]
struct CardText {
    title: Option<(bool, text::TextLayout)>,
    description: Option<(f32, text::TextLayout)>,
}


enum Dialog {
    ResetAll,
    Danger(String),
    Import,
    Export,
}

struct Colors<'a> {
    theme: &'a Theme,
    page: Color32,
    text: Color32,
    input: Color32,
    shadow: Shadow,
}

impl<'a> Colors<'a> {
    fn new(theme: &'a Theme) -> Self {
        // scratch-gui addons/settings/settings.css:2-21,294 (light/dark palette & 0 2px 5px rgba(0,0,0,0.15) shadow)
        let dark = theme.mode == Mode::Dark;
        Self {
            theme,
            page: if dark { rgb(0x111111) } else { Color32::WHITE },
            text: if dark { rgb(0xeeeeee) } else { Color32::BLACK },
            input: if dark { rgb(0x1e1e1e) } else { Color32::WHITE },
            shadow: Shadow {
                offset: [0, 2],
                blur: 5,
                spread: 0,
                color: Color32::from_black_alpha(38),
            },
        }
    }

    fn border(&self) -> Stroke {
        Stroke::new(1.0, self.theme.ui_black_transparent)
    }

    fn text(&self, text: impl Into<String>, size: f32) -> RichText {
        RichText::new(text).size(size).color(self.text)
    }
}

pub(crate) struct PageState<'a> {
    pub store: &'a mut SettingsStore,
    pub dirty: &'a BTreeSet<String>,
    pub reload_required: bool,
    pub closable: bool,
    pub platform: &'a Platform,
}

pub(crate) struct PageOutcome {
    pub reload: bool,
    pub close: bool,
}

impl SettingsPage {
    pub(crate) fn show(
        &mut self,
        ui: &mut Ui,
        state: PageState<'_>,
        theme: &Theme,
        locale: &str,
    ) -> PageOutcome {
        let _layout = (!self.first_frame).then(|| span("addons-first-layout"));
        let locale_changed = {
            let _locale = (!self.first_frame).then(|| span("addons-locale"));
            self.locale.set(locale)
        };
        if locale_changed {
            self.search_cache = SearchCache::default();
        }
        if locale_changed || self.text_scale != ui.pixels_per_point() {
            self.card_text.clear();
            self.text_scale = ui.pixels_per_point();
        }
        self.escape_consumed = false;
        let modal_open_before = self.dialog.is_some() || self.error.is_some();
        let had_focus_before = ui.ctx().text_edit_focused();
        if let Some(result) = state.platform.receive_import() {
            match result.and_then(|text| self.import(state.store, &text)) {
                Ok(()) => {
                    self.search.clear();
                    self.drafts.clear();
                }
                Err(error) => self.error = Some(error),
            }
        }

        let colors = Colors::new(theme);
        let area = ui.available_rect_before_wrap();
        ui.painter().rect_filled(area, 0, colors.page);
        // scratch-gui addons/settings/settings.css:35-49,179,185-190 (max-width: 1280px, gutter 20px / 5px <= 700px, header 54px)
        let gutter = if area.width() <= 700.0 { 5.0 } else { 20.0 };
        let width = (area.width() - gutter * 2.0).clamp(0.0, 1280.0);
        let left = area.center().x - width * 0.5;
        let header = Rect::from_min_size(area.min, vec2(area.width(), 54.0));
        ui.painter().add(colors.shadow.as_shape(header, 0));
        ui.painter().rect_filled(header, 0, theme.ui_secondary);
        let resolve_hash = |query: String, locale: &Locale| {
            manifest(&query).map_or(query.clone(), |addon| {
                locale.addon(&addon.id, "name", &addon.name).to_owned()
            })
        };
        if !self.first_frame {
            self.search = state
                .platform
                .settings_search()
                .map(|query| resolve_hash(query, &self.locale))
                .unwrap_or_default();
        } else if let Some(query) = state.platform.take_hash_search() {
            self.search = if query.is_empty() {
                String::new()
            } else {
                resolve_hash(query, &self.locale)
            };
        }

        let close_clicked = self.header(
            ui,
            header,
            left,
            width,
            state.closable,
            &colors,
            state.platform,
        );
        let reload = if state.reload_required {
            self.dirty_notice(ui, header, &colors, modal_open_before)
        } else {
            false
        };
        let list = Rect::from_min_max(pos2(left, header.max.y), pos2(left + width, area.max.y));
        let mut body = ui.new_child(
            UiBuilder::new()
                .max_rect(list)
                .layout(Layout::top_down(Align::Min)),
        );
        body.set_clip_rect(list.intersect(ui.clip_rect()));
        body.spacing_mut().item_spacing = vec2(0.0, 0.0);
        body.visuals_mut().override_text_color = Some(colors.text);

        egui::ScrollArea::vertical()
            .id_salt("addons-list")
            .auto_shrink([false; 2])
            .show(&mut body, |ui| {
                ui.set_min_width(width);
                ui.add_space(10.0);
                self.list(ui, state.store, state.dirty, &colors);
                self.footer(ui, state.store, &colors, state.platform);
                ui.add_space(10.0);
            });
        self.dialogs(ui, state.store, &colors);
        ui.advance_cursor_after_rect(area);
        self.first_frame = true;
        let close = close_clicked
            || (state.closable
                && !modal_open_before
                && !had_focus_before
                && !self.escape_consumed
                && self.dialog.is_none()
                && self.error.is_none()
                && ui.input(|i| i.key_pressed(egui::Key::Escape)));
        PageOutcome { reload, close }
    }

    #[allow(clippy::too_many_arguments)]
    fn header(
        &mut self,
        ui: &mut Ui,
        rect: Rect,
        left: f32,
        width: f32,
        closable: bool,
        colors: &Colors<'_>,
        platform: &Platform,
    ) -> bool {
        // scratch-gui addons/settings/settings.css:192-235 (search bar 203x38, radius 4px, focus halo 3px)
        let search = Rect::from_min_size(pos2(left, rect.min.y + 8.0), vec2(203.0, 38.0));
        let tip = self.locale.label("search");
        let search_id = ui.make_persistent_id("addon-search");
        // Surrender search focus on pointerdown outside the search box so eframe's DOM text_agent
        // blurs before pointerup and never races with 1st-click buttons (e.g. Import filechooser).
        if ui.memory(|memory| memory.has_focus(search_id))
            && ui.input(|i| {
                i.pointer.any_pressed()
                    && i.pointer
                        .press_origin()
                        .is_some_and(|p| !search.contains(p))
            })
        {
            ui.memory_mut(|memory| memory.surrender_focus(search_id));
        }
        let holder = ui.interact(search, search_id.with("box"), Sense::hover());
        if ui.memory(|memory| memory.has_focus(search_id)) {
            ui.painter()
                .rect_filled(search.expand(3.0), 7, colors.theme.looks_transparent);
        }
        ui.painter().rect(
            search,
            4,
            colors.theme.ui_secondary,
            colors.border(),
            StrokeKind::Inside,
        );
        let field = Rect::from_min_max(search.min + vec2(16.0, 0.0), search.max - vec2(37.0, 0.0));
        let response = ui
            .put(
                field,
                TextEdit::singleline(&mut self.search)
                    .id(search_id)
                    .frame(Frame::NONE)
                    .margin(Margin::ZERO)
                    .font(FontId::proportional(14.0))
                    .text_color(colors.text)
                    .align(Align2::LEFT_CENTER)
                    .hint_text(tip),
            )
            .on_hover_text(tip);
        if response.changed() {
            platform.clear_search();
        }
        if response.lost_focus() && ui.input(|i| i.key_pressed(egui::Key::Escape)) {
            self.escape_consumed = true;
        }
        if !response.has_focus()
            && ui.input_mut(|input| {
                let mut matched = false;
                input.events.retain(|event| {
                    if !matched
                        && let egui::Event::Key {
                            key: egui::Key::F,
                            pressed: true,
                            modifiers,
                            ..
                        } = event
                        && modifiers.matches_exact(egui::Modifiers::COMMAND)
                    {
                        matched = true;
                        false
                    } else {
                        true
                    }
                });
                matched
            })
        {
            response.request_focus();
        }
        // Typing any printable non-space character while nothing is focused jumps to the search bar
        // (matching upstream settings.jsx handleKeyDown).
        if !response.has_focus()
            && self.dialog.is_none()
            && self.error.is_none()
            && self.open_color_popup.is_none()
            && !ui.ctx().text_edit_focused()
        {
            let typed: String = ui.input(|input| {
                if input.modifiers.ctrl || input.modifiers.command || input.modifiers.alt {
                    return String::new();
                }
                input
                    .events
                    .iter()
                    .filter_map(|ev| match ev {
                        egui::Event::Text(text) if text != " " && !text.is_empty() => {
                            Some(text.as_str())
                        }
                        _ => None,
                    })
                    .collect()
            });
            if !typed.is_empty() {
                self.search.push_str(&typed);
                platform.clear_search();
                response.request_focus();
                let mut state = TextEdit::load_state(ui.ctx(), search_id).unwrap_or_default();
                let end = self.search.chars().count();
                state
                    .cursor
                    .set_char_range(Some(egui::text::CCursorRange::one(
                        egui::text::CCursor::new(end),
                    )));
                TextEdit::store_state(ui.ctx(), search_id, state);
            }
        }
        let button = Rect::from_min_size(search.right_top() - vec2(37.0, -1.0), vec2(36.0, 36.0));
        let clear = ui
            .interact(button, holder.id.with("clear"), Sense::click())
            .on_hover_cursor(egui::CursorIcon::PointingHand);
        let mark = if self.search.is_empty() {
            icon_tinted!("search", colors.text)
        } else {
            icon_tinted!("clear", colors.text)
        };
        paint_icon(ui, mark, Rect::from_center_size(button.center(), vec2(16.0, 16.0)));
        if clear.clicked() {
            self.search.clear();
            platform.clear_search();
            response.request_focus();
        }
        let title = self.locale.label("addonFeedback");
        let feedback_style = TextStyle::gui(12.0).bold();
        let text_width = text::measure_width(ui.ctx(), title, feedback_style);
        let feedback = Rect::from_min_size(
            search.right_top() + vec2(10.0, 1.0),
            vec2(text_width + 38.0, 36.0),
        );
        if ui
            .put(
                feedback,
                Button::new(RichText::new(title).size(12.0).strong().color(colors.text))
                    .wrap_mode(egui::TextWrapMode::Extend)
                    .fill(colors.theme.ui_secondary)
                    .stroke(colors.border())
                    .corner_radius(4)
                    .min_size(feedback.size()),
            )
            .on_hover_cursor(egui::CursorIcon::PointingHand)
            .clicked()
        {
            ui.ctx().open_url(egui::OpenUrl::new_tab(
                "https://scratch.mit.edu/users/GarboMuffin/#comments",
            ));
        }
        if closable {
            let close_label = rw_i18n::t("gui.modal.close", "Close");
            let close_w = width_of(ui, &close_label, 14.0) + 26.0;
            let close_rect = Rect::from_min_size(
                pos2(left + width - close_w, rect.min.y + 9.0),
                vec2(close_w, 36.0),
            );
            if close_rect.left() > feedback.right() + 8.0 {
                return ui
                    .put(
                        close_rect,
                        button_text(&close_label, colors).min_size(close_rect.size()),
                    )
                    .clicked();
            }
        }
        false
    }

    fn list(
        &mut self,
        ui: &mut Ui,
        store: &mut SettingsStore,
        dirty: &BTreeSet<String>,
        colors: &Colors<'_>,
    ) {
        if !self.search.is_empty() {
            let matches = self.search_cache.results(&self.search, &self.locale, store);
            if matches.is_empty() {
                ui.with_layout(Layout::top_down(Align::Center), |ui| {
                    ui.label(colors.text(self.locale.label("noResults"), 16.0).italics());
                });
            }
            for &addon in matches.iter() {
                self.visible_card(ui, addon, store, dirty, colors);
            }
            return;
        }

        for category in ["new", "others", "danger"] {
            let group: Vec<_> = CATALOG
                .addons
                .iter()
                .filter(|addon| store.supported(addon) && category_for(addon) == category)
                .collect();
            if group.is_empty() {
                continue;
            }
            let open = if category == "danger" {
                self.open_danger
            } else {
                !self.closed_groups.contains(category)
            };
            let key = match category {
                "new" => "groupNew",
                "danger" => "groupDanger",
                _ => "groupOthers",
            };
            let label = self
                .locale
                .label(key)
                .replace("{number}", &group.len().to_string());
            // scratch-gui addons/settings/settings.css:145-177 (group header height 24px, icon 24px, font 13.33px, gap 10px)
            let (rect, response) =
                ui.allocate_exact_size(vec2(ui.available_width(), 24.0), Sense::click());
            if response.clicked() {
                if category == "danger" {
                    self.open_danger = !open;
                } else if open {
                    self.closed_groups.insert(category);
                } else {
                    self.closed_groups.remove(category);
                }
            }
            let image_rect = Rect::from_min_size(rect.min + vec2(6.0, 0.0), vec2(24.0, 24.0));
            if response.hovered() {
                ui.painter()
                    .rect_filled(image_rect, 5, colors.theme.ui_black_transparent);
            }
            paint_expand(ui, image_rect, colors.text, open, 24.0);
            let x = rect.min.x + 38.0;
            let label_style = TextStyle::gui(13.33);
            let label_right = x + text::measure_width(ui.ctx(), &label, label_style);
            text::paint_aligned(
                ui.painter(),
                pos2(x, rect.center().y),
                Align2::LEFT_CENTER,
                &label,
                label_style,
                colors.text,
            );
            if label_right + 16.0 < rect.right() - 6.0 {
                ui.painter().hline(
                    label_right + 16.0..=rect.right() - 6.0,
                    rect.center().y,
                    colors.border(),
                );
            }
            if open {
                ui.add_space(10.0);
                for addon in group {
                    self.visible_card(ui, addon, store, dirty, colors);
                }
            } else {
                ui.add_space(10.0);
            }
        }
    }

    fn visible_card(
        &mut self,
        ui: &mut Ui,
        addon: &'static Manifest,
        store: &mut SettingsStore,
        dirty: &BTreeSet<String>,
        colors: &Colors<'_>,
    ) {
        // settings.css:288-356 (50px header, 1px border on each side, 10px gap).
        const CLOSED_HEIGHT: f32 = 52.0 + 10.0;
        let enabled = store.enabled_manifest(addon);
        let height = if enabled {
            self.card_heights.get(addon.id.as_str()).copied().unwrap_or(CLOSED_HEIGHT)
        } else {
            CLOSED_HEIGHT
        };
        let top = ui.cursor().top();
        let margin = f32::from(colors.shadow.blur) + f32::from(colors.shadow.offset[1].abs());
        let clip = ui.clip_rect();
        if top > clip.bottom() + margin || top + height < clip.top() - margin {
            ui.add_space(height);
        } else {
            self.card(ui, addon, store, dirty, colors);
            if enabled {
                self.card_heights.insert(&addon.id, ui.cursor().top() - top);
            }
        }
    }

    fn card(
        &mut self,
        ui: &mut Ui,
        addon: &'static Manifest,
        store: &mut SettingsStore,
        dirty: &BTreeSet<String>,
        colors: &Colors<'_>,
    ) {
        let card_id = ui.scope_id().with(&addon.id);
        ui.scope_builder(UiBuilder::new().scope_id(card_id), |ui| {
            // scratch-gui addons/settings/settings.css:288-356 (card radius 5px, header 50px, switch 40x22, icon 16px, title 14px)
            Frame::new()
                .fill(if dirty.contains(&addon.id) {
                    colors.theme.ui_tertiary
                } else {
                    colors.page
                })
                .stroke(colors.border())
                .corner_radius(5)
                .shadow(colors.shadow)
                .show(ui, |ui| {
                    ui.set_min_width(ui.available_width());
                    let (header, _) =
                        ui.allocate_exact_size(vec2(ui.available_width(), 50.0), Sense::hover());
                    let enabled = store.enabled_manifest(addon);
                    let x = header.left() + 10.0;
                    let switch =
                        Rect::from_center_size(pos2(x + 20.0, header.center().y), vec2(40.0, 22.0));
                    paint_switch(ui, switch, enabled, colors);
                    let glyph = if addon.tags.iter().any(|tag| tag == "theme") {
                        icon_tinted!("brush", colors.text)
                    } else {
                        icon_tinted!("extension", colors.text)
                    };
                    let glyph_rect = Rect::from_center_size(
                        pos2(switch.right() + 16.0, header.center().y),
                        vec2(16.0, 16.0),
                    );
                    paint_icon(ui, glyph, glyph_rect);
                    let title_left = glyph_rect.right() + 8.0;
                    let title = self.card_title(ui, addon);
                    let title_right = title_left + title.size.x;
                    title.paint(
                        ui.painter(),
                        pos2(title_left, (header.center().y - title.size.y * 0.5).round()),
                        colors.text,
                    );
                    let toggle = Rect::from_min_max(
                        switch.min,
                        pos2(title_right.min(header.right()), switch.max.y),
                    );
                    let toggle = ui.interact(toggle, ui.scope_id().with("enabled"), Sense::click());
                    if toggle.clicked() {
                        if !enabled && addon.tags.iter().any(|tag| tag == "danger") {
                            self.dialog = Some(Dialog::Danger(addon.id.clone()));
                        } else {
                            let _ = store.set_enabled(&addon.id, Some(!enabled));
                        }
                    }
                    let end = header.right() - 10.0;
                    if enabled && !addon.settings.is_empty() {
                        let reset = Rect::from_center_size(
                            pos2(end - 14.0, header.center().y),
                            vec2(28.0, 20.0),
                        );
                        let reset_button = ui
                            .interact(reset, ui.scope_id().with("reset"), Sense::click())
                            .on_hover_text(self.locale.label("reset"));
                        if reset_button.hovered() {
                            ui.painter()
                                .rect_filled(reset, 4, colors.theme.ui_black_transparent);
                        }
                        icon_tinted!("undo", colors.text)
                            .paint_at(ui, Rect::from_center_size(reset.center(), vec2(16.0, 16.0)));
                        if reset_button.clicked() {
                            let _ = store.reset_addon(&addon.id, false);
                            self.drafts.clear();
                        }
                    }

                    let tag_end = if enabled && !addon.settings.is_empty() {
                        end - 32.0
                    } else {
                        end
                    };
                    let text_left = self.tags(ui, addon, title_right, header, tag_end);
                    if !enabled && text_left + 10.0 < end {
                        let avail = end - (text_left + 10.0);
                        let layout = self.card_description(ui, addon, avail);
                        layout.paint(
                            ui.painter(),
                            pos2(text_left + 10.0, header.center().y - layout.size.y * 0.5),
                            colors.text.gamma_multiply(0.7),
                        );
                    }
                    if enabled {
                        self.details(ui, addon, store, colors);
                    }
                });
            ui.add_space(10.0);
        });
    }

    fn card_title(&mut self, ui: &Ui, addon: &'static Manifest) -> &text::TextLayout {
        let entry = self.card_text.entry(&addon.id).or_default();
        if entry.title.as_ref().is_none_or(|(debug, _)| *debug != self.debug) {
            let name = self.locale.addon(&addon.id, "name", &addon.name);
            let title = if self.debug {
                std::borrow::Cow::Owned(format!("{name}  ({})", addon.id))
            } else {
                std::borrow::Cow::Borrowed(name)
            };
            let layout = text::layout(ui.ctx(), &title, TextStyle::gui(14.0), Overflow::Visible);
            entry.title = Some((self.debug, layout));
        }
        &entry.title.as_ref().expect("assigned title layout").1
    }

    fn card_description(
        &mut self,
        ui: &Ui,
        addon: &'static Manifest,
        width: f32,
    ) -> &text::TextLayout {
        let entry = self.card_text.entry(&addon.id).or_default();
        if entry.description.as_ref().is_none_or(|(available, _)| *available != width) {
            let description = self.locale.addon(&addon.id, "description", &addon.description);
            let layout = text::layout(ui.ctx(), description, TextStyle::gui(14.0), Overflow::Ellipsis(width));
            entry.description = Some((width, layout));
        }
        &entry.description.as_ref().expect("assigned description layout").1
    }

    fn tags(&self, ui: &Ui, addon: &Manifest, mut x: f32, header: Rect, right: f32) -> f32 {
        // scratch-gui addons/settings/settings.css:358-401 (tag palette, height 22px, radius 4px, hidden <= 550px)
        for (tag, key, fill, border, text) in [
            (
                "recommended",
                "tagRecommended",
                0x175ef8,
                0x0e44b8,
                Color32::WHITE,
            ),
            ("theme", "tagTheme", 0x9ad4cf, 0x628f8c, Color32::BLACK),
            ("beta", "tagBeta", 0xfd662b, 0xd84a12, Color32::WHITE),
            ("new", "tagNew", 0xb117f8, 0x6f0073, Color32::WHITE),
            ("danger", "tagDanger", 0xfd2b2b, 0xd81212, Color32::WHITE),
        ] {
            if (header.width() <= 550.0 && tag != "beta")
                || !addon.tags.iter().any(|item| item == tag)
            {
                continue;
            }
            let message = self.locale.label(key);
            let rect = Rect::from_min_size(
                pos2(x + 10.0, header.center().y - 11.0),
                vec2(width_of(ui, message, 14.0) + 10.0, 22.0),
            );
            if rect.right() >= right {
                return right;
            }
            ui.painter().rect_filled(rect, 4, rgb(border));
            ui.painter().rect_filled(
                Rect::from_min_max(rect.min, rect.max - vec2(0.0, 2.0)),
                4,
                rgb(fill),
            );
            text::paint_aligned(
                ui.painter(),
                rect.center() - vec2(0.0, 1.0),
                Align2::CENTER_CENTER,
                message,
                TextStyle::gui(14.0),
                text,
            );
            x = rect.right();
        }
        x
    }

    fn details(
        &mut self,
        ui: &mut Ui,
        addon: &Manifest,
        store: &mut SettingsStore,
        colors: &Colors<'_>,
    ) {
        // scratch-gui addons/settings/settings.css:403-432 (details margin 0 20px 10px, description 14px)
        Frame::new()
            .inner_margin(Margin {
                left: 20,
                right: 20,
                top: 0,
                bottom: 10,
            })
            .show(ui, |ui| {
                let description = self
                    .locale
                    .addon(&addon.id, "description", &addon.description);
                ui.add(
                    text::Label::new(description)
                        .style(TextStyle::gui(14.0))
                        .color(colors.text)
                        .wrap(),
                );
                if !addon.credits.is_empty() {
                    ui.horizontal_wrapped(|ui| {
                        ui.spacing_mut().item_spacing.x = 5.0;
                        ui.label(colors.text(self.locale.label("credits"), 14.0));
                        for (i, credit) in addon.credits.iter().enumerate() {
                            if let Some(link) = &credit.link {
                                let label = RichText::new(&credit.name)
                                    .size(14.0)
                                    .color(colors.theme.link_color)
                                    .underline();
                                ui.hyperlink_to(label, link);
                            } else {
                                ui.label(colors.text(&credit.name, 14.0));
                            }
                            if i + 1 < addon.credits.len() {
                                ui.label(colors.text(",", 14.0));
                            }
                        }
                    });
                }
                for info in &addon.info {
                    let message =
                        self.locale
                            .addon(&addon.id, &format!("info-{}", info.id), &info.text);
                    notice(ui, message, info.kind);
                }
                if addon.no_compiler {
                    notice(ui, self.locale.label("noCompiler"), NoticeKind::Warning);
                }
                if !addon.settings.is_empty() {
                    ui.add_space(10.0);
                    let visible: Vec<&Setting> = addon
                        .settings
                        .iter()
                        .filter(|setting| store.condition(&addon.id, setting.condition.as_ref()))
                        .collect();
                    let avail = ui.available_width().max(180.0);
                    let gap = 20.0;
                    let mut rows: Vec<Vec<&Setting>> = Vec::new();
                    let mut row_w = 0.0;
                    for setting in visible {
                        let w = self.estimate_setting_width(ui, addon, setting);
                        if !rows.is_empty() && row_w + gap + w > avail {
                            rows.push(vec![setting]);
                            row_w = w;
                        } else if let Some(last) = rows.last_mut() {
                            last.push(setting);
                            row_w += gap + w;
                        } else {
                            rows.push(vec![setting]);
                            row_w = w;
                        }
                    }
                    for row in rows {
                        ui.with_layout(Layout::left_to_right(Align::TOP), |ui| {
                            ui.spacing_mut().item_spacing = vec2(gap, 0.0);
                            for setting in row {
                                ui.push_id(&setting.id, |ui| {
                                    self.setting(ui, addon, setting, store, colors)
                                });
                            }
                        });
                    }
                }
                if !addon.presets.is_empty() {
                    ui.add_space(10.0);
                    ui.horizontal_wrapped(|ui| {
                        ui.spacing_mut().item_spacing = vec2(10.0, 4.0);
                        ui.label(
                            colors
                                .text(self.locale.label("presets").to_uppercase(), 12.0)
                                .strong(),
                        );
                        for preset in &addon.presets {
                            let label = self.locale.addon(
                                &addon.id,
                                &format!("preset-name-{}", preset.id),
                                &preset.name,
                            );
                            let tip = self.locale.addon(
                                &addon.id,
                                &format!("preset-description-{}", preset.id),
                                &preset.description,
                            );
                            if ui
                                .add(button_text(label, colors))
                                .on_hover_text(tip)
                                .clicked()
                            {
                                let _ = store.apply_preset(&addon.id, &preset.id);
                                self.drafts.clear();
                            }
                        }
                    });
                }
            });
    }

    fn estimate_setting_width(&self, ui: &Ui, addon: &Manifest, setting: &Setting) -> f32 {
        let name = self.locale.addon(
            &addon.id,
            &format!("settings-name-{}", setting.id),
            &setting.name,
        );
        let label_w =
            text::measure_width(ui.ctx(), &name.to_uppercase(), TextStyle::gui(12.0).bold());
        let control_w = match setting.kind {
            SettingKind::Boolean => 22.0,
            SettingKind::Color => 100.0 + 44.0,
            SettingKind::Integer
            | SettingKind::PositiveInteger
            | SettingKind::Untranslated
            | SettingKind::String
            | SettingKind::Key => 75.0 + 44.0,
            SettingKind::Select => setting
                .potential_values
                .iter()
                .map(|choice| {
                    let key = format!(
                        "settings-select-{}-{}",
                        setting.id,
                        display_value(&choice.id)
                    );
                    let label = self.locale.addon(&addon.id, &key, &choice.name);
                    width_of(ui, label, 14.0) + 24.0
                })
                .sum(),
        };
        // 10px left + 10px right margin + 10px label-to-control gap + safety padding
        label_w + control_w + 36.0
    }

    fn setting(
        &mut self,
        ui: &mut Ui,
        addon: &Manifest,
        setting: &Setting,
        store: &mut SettingsStore,
        colors: &Colors<'_>,
    ) {
        let name = self.locale.addon(
            &addon.id,
            &format!("settings-name-{}", setting.id),
            &setting.name,
        );
        let value = store
            .setting(&addon.id, &setting.id)
            .unwrap_or(&setting.default)
            .clone();
        let mut update = None;
        // scratch-gui addons/settings/settings.css:420-470 (setting margin 10px, min-height 35px, label 12px uppercase bold, select 35px radius 4px)
        Frame::new()
            .inner_margin(Margin {
                left: 10,
                right: 10,
                top: 10,
                bottom: 10,
            })
            .show(ui, |ui| {
                ui.horizontal(|ui| {
                    ui.spacing_mut().item_spacing = vec2(0.0, 0.0);
                    ui.set_min_height(35.0);
                    ui.label(colors.text(name.to_uppercase(), 12.0).strong());
                    ui.add_space(10.0);
                    match setting.kind {
                        SettingKind::Boolean => {
                            let mut checked = value.as_bool().unwrap_or(false);
                            if fancy_checkbox(ui, &mut checked, colors) {
                                update = Some(json!(checked));
                            }
                        }
                        SettingKind::Select => {
                            let count = setting.potential_values.len();
                            for (idx, choice) in setting.potential_values.iter().enumerate() {
                                let key = format!(
                                    "settings-select-{}-{}",
                                    setting.id,
                                    display_value(&choice.id)
                                );
                                let label = self.locale.addon(&addon.id, &key, &choice.name);
                                let radius = CornerRadius {
                                    nw: if idx == 0 { 4 } else { 0 },
                                    sw: if idx == 0 { 4 } else { 0 },
                                    ne: if idx + 1 == count { 4 } else { 0 },
                                    se: if idx + 1 == count { 4 } else { 0 },
                                };
                                let button = if choice.id == value {
                                    Button::new(
                                        RichText::new(label).size(13.33).color(Color32::WHITE),
                                    )
                                    .wrap_mode(egui::TextWrapMode::Extend)
                                    .fill(colors.theme.looks_secondary)
                                    .stroke(Stroke::new(1.0, colors.theme.looks_secondary))
                                    .corner_radius(radius)
                                    .min_size(vec2(0.0, 35.0))
                                } else {
                                    Button::new(colors.text(label, 13.33))
                                        .wrap_mode(egui::TextWrapMode::Extend)
                                        .fill(colors.theme.ui_secondary)
                                        .stroke(colors.border())
                                        .corner_radius(radius)
                                        .min_size(vec2(0.0, 35.0))
                                };
                                if ui
                                    .add(button)
                                    .on_hover_cursor(egui::CursorIcon::PointingHand)
                                    .clicked()
                                {
                                    update = Some(choice.id.clone());
                                }
                            }
                        }
                        SettingKind::Color => {
                            let popup_id = ui.scope_id().with("color-popup");
                            let hex_id = ui.scope_id().with("color-hex");
                            let mut c32 = color_from_json(&value).unwrap_or(Color32::BLACK);
                            let [r, g, b, _] = c32.to_srgba_unmultiplied();
                            // scratch-gui addons/settings/settings.css:450-454 (width: 100px; height: 30px; border-radius: 4px 0 0 4px)
                            let swatch_corners = CornerRadius {
                                nw: 4,
                                sw: 4,
                                ne: 0,
                                se: 0,
                            };
                            let (swatch_rect, swatch_resp) =
                                ui.allocate_exact_size(vec2(100.0, 30.0), Sense::click());
                            let swatch_resp =
                                swatch_resp.on_hover_cursor(egui::CursorIcon::PointingHand);
                            ui.painter().rect(
                                swatch_rect,
                                swatch_corners,
                                Color32::from_rgb(r, g, b),
                                colors.border(),
                                StrokeKind::Inside,
                            );
                            let was_open = self.open_color_popup == Some(popup_id);
                            if swatch_resp.clicked() {
                                self.open_color_popup = if was_open { None } else { Some(popup_id) };
                                if !was_open {
                                    self.drafts.remove(&hex_id);
                                }
                            }
                            if self.open_color_popup == Some(popup_id) {
                                let area_resp = egui::Area::new(popup_id)
                                    .order(egui::Order::Foreground)
                                    .fixed_pos(swatch_rect.left_bottom() + vec2(0.0, 4.0))
                                    .constrain(true)
                                    .show(ui.ctx(), |ui| {
                                        Frame::popup(ui.style())
                                            .fill(colors.page)
                                            .stroke(colors.border())
                                            .corner_radius(6)
                                            .inner_margin(Margin::same(10))
                                            .shadow(colors.shadow)
                                            .show(ui, |ui| {
                                                if egui::color_picker::color_picker_color32(
                                                    ui,
                                                    &mut c32,
                                                    egui::color_picker::Alpha::Opaque,
                                                ) {
                                                    let [nr, ng, nb, _] =
                                                        c32.to_srgba_unmultiplied();
                                                    let hex = format!("#{nr:02x}{ng:02x}{nb:02x}");
                                                    self.drafts.insert(hex_id, hex.clone());
                                                    update = Some(json!(hex));
                                                }
                                                ui.add_space(6.0);
                                                let current_hex = format!("#{r:02x}{g:02x}{b:02x}");
                                                let draft = self
                                                    .drafts
                                                    .entry(hex_id)
                                                    .or_insert_with(|| current_hex.clone());
                                                ui.horizontal(|ui| {
                                                    // Use Canvas2D `rw_theme::text` so "Hex" renders with the GUI font stack.
                                                    ui.add(
                                                        text::Label::new("Hex")
                                                            .style(TextStyle::gui(12.0))
                                                            .color(colors.text),
                                                    );
                                                    ui.add_space(6.0);
                                                    let hex_resp = ui.add_sized(
                                                        vec2(100.0, 28.0),
                                                        TextEdit::singleline(draft)
                                                            .id(hex_id)
                                                            .font(FontId::monospace(13.0))
                                                            .text_color(colors.text),
                                                    );
                                                    let commit = hex_resp.lost_focus()
                                                        || (hex_resp.has_focus()
                                                            && ui.input(|i| {
                                                                i.key_pressed(egui::Key::Enter)
                                                            }));
                                                    if commit || hex_resp.changed() {
                                                        let candidate = draft.trim();
                                                        let normalized = if candidate.starts_with('#')
                                                        {
                                                            candidate.to_owned()
                                                        } else {
                                                            format!("#{candidate}")
                                                        };
                                                        if let Some(parsed) =
                                                            color_from_json(&json!(normalized))
                                                        {
                                                            let [pr, pg, pb, _] =
                                                                parsed.to_srgba_unmultiplied();
                                                            let hex = format!(
                                                                "#{pr:02x}{pg:02x}{pb:02x}"
                                                            );
                                                            if commit {
                                                                *draft = hex.clone();
                                                            }
                                                            update = Some(json!(hex));
                                                        } else if commit {
                                                            // Revert invalid hex input so the saved valid color is never corrupted.
                                                            *draft = current_hex;
                                                        }
                                                    }
                                                });
                                            });
                                    });
                                let escaped = ui.input(|i| i.key_pressed(egui::Key::Escape));
                                let clicked_elsewhere = !swatch_resp.clicked()
                                    && ui.input(|i| {
                                        i.pointer.any_click()
                                            && i.pointer.interact_pos().is_some_and(|p| {
                                                !area_resp.response.rect.contains(p)
                                                    && !swatch_rect.contains(p)
                                            })
                                    });
                                if escaped {
                                    self.escape_consumed = true;
                                    self.open_color_popup = None;
                                } else if clicked_elsewhere {
                                    self.open_color_popup = None;
                                }
                            }
                            if reset_button(ui, colors, self.locale.label("reset"), false) {
                                self.drafts.remove(&hex_id);
                                update = Some(Value::Null);
                            }
                        }
                        SettingKind::Integer
                        | SettingKind::PositiveInteger
                        | SettingKind::Untranslated
                        | SettingKind::String
                        | SettingKind::Key => {
                            let id = ui.scope_id().with("value");
                            let draft = self
                                .drafts
                                .entry(id)
                                .or_insert_with(|| display_value(&value).into_owned());
                            // scratch-gui addons/settings/settings.css:458-471 (number/text input 75x35, left radius 20px, padding 8px 8px 8px 12px)
                            let frame = Frame::new()
                                .fill(colors.input)
                                .stroke(colors.border())
                                .inner_margin(Margin {
                                    left: 12,
                                    right: 8,
                                    top: 8,
                                    bottom: 8,
                                })
                                .corner_radius(CornerRadius {
                                    nw: 20,
                                    sw: 20,
                                    ..CornerRadius::ZERO
                                });
                            let response = ui.add_sized(
                                vec2(75.0, 35.0),
                                TextEdit::singleline(draft)
                                    .id(id)
                                    .font(FontId::proportional(14.0))
                                    .frame(frame)
                                    .align(Align2::LEFT_CENTER),
                            );
                            let escape_pressed = ui.input(|i| i.key_pressed(egui::Key::Escape));
                            if response.lost_focus() {
                                if escape_pressed {
                                    self.escape_consumed = true;
                                    self.drafts.remove(&id);
                                } else if matches!(
                                    setting.kind,
                                    SettingKind::Integer | SettingKind::PositiveInteger
                                ) {
                                    let min = if setting.kind == SettingKind::PositiveInteger {
                                        0.0
                                    } else {
                                        setting.min.unwrap_or(f64::MIN)
                                    };
                                    let draft = draft.trim();
                                    if let Ok(number) =
                                        (if draft.is_empty() { "0" } else { draft }).parse::<f64>()
                                        && number.is_finite()
                                    {
                                        let max = setting.max.unwrap_or(f64::MAX);
                                        update = Some(json!(
                                            (number.clamp(min, max) + 0.5).floor() as i64
                                        ));
                                    }
                                } else {
                                    update = Some(json!(draft));
                                }
                            }
                            if !response.has_focus() {
                                self.drafts.remove(&id);
                            }
                            if reset_button(ui, colors, self.locale.label("reset"), true) {
                                self.drafts.remove(&id);
                                update = Some(Value::Null);
                            }
                        }
                    }
                });
            });
        if let Some(value) = update {
            let _ = store.set_setting(&addon.id, &setting.id, value);
        }
    }

    fn footer(
        &mut self,
        ui: &mut Ui,
        store: &SettingsStore,
        colors: &Colors<'_>,
        platform: &Platform,
    ) {
        // scratch-gui addons/settings/settings.css:500-515 (footer button row, 10px spacing)
        ui.horizontal_wrapped(|ui| {
            ui.spacing_mut().item_spacing = vec2(10.0, 4.0);
            if ui
                .add(button_text(self.locale.label("resetAll"), colors))
                .on_hover_cursor(egui::CursorIcon::PointingHand)
                .clicked()
            {
                self.dialog = Some(Dialog::ResetAll);
            }
            if ui
                .add(button_text(self.locale.label("export"), colors))
                .on_hover_cursor(egui::CursorIcon::PointingHand)
                .clicked()
            {
                let data = store.export(colors.theme.mode != Mode::Dark).to_string();
                if !platform.export_file(&data) {
                    self.json = data;
                    self.dialog = Some(Dialog::Export);
                }
            }
            if ui
                .add(button_text(self.locale.label("import"), colors))
                .on_hover_cursor(egui::CursorIcon::PointingHand)
                .clicked()
                && !platform.import_file()
            {
                self.json.clear();
                self.dialog = Some(Dialog::Import);
            }
        });
        ui.add_space(10.0);
        let unsupported: Vec<_> = CATALOG
            .addons
            .iter()
            .filter(|addon| !store.supported(addon))
            .map(|addon| self.locale.addon(&addon.id, "name", &addon.name))
            .collect();
        if !unsupported.is_empty() {
            ui.label(colors.text(
                format!(
                    "{} {}",
                    self.locale.label("unsupported"),
                    unsupported.join(", ")
                ),
                16.0,
            ));
            ui.add_space(10.0);
        }
        let version = if self.debug {
            format!(
                "You have enabled debug mode. (Addons version {})",
                CATALOG.revision
            )
        } else {
            format!("Addons version {}", CATALOG.revision)
        };
        if ui
            .add(Label::new(colors.text(version, 16.0)).sense(Sense::click()))
            .clicked()
        {
            self.debug = !self.debug;
        }
    }

    fn dirty_notice(
        &self,
        ui: &mut Ui,
        header: Rect,
        colors: &Colors<'_>,
        modal_open: bool,
    ) -> bool {
        // scratch-gui addons/settings/settings.css:580-605 (floating dirty notice, radius 4px, padding 8px, 16px text)
        let message = self.locale.label("dirty");
        let button = self.locale.label("dirtyButton");
        let width = (width_of(ui, message, 16.0) + width_of(ui, button, 14.0) + 48.0)
            .min((header.width() - 20.0).max(200.0));
        let top = header.bottom() + 2.0;
        let area = Rect::from_min_size(
            pos2((header.center().x - width * 0.5).max(header.left() + 10.0), top),
            vec2(width, 48.0),
        );
        ui.scope_builder(
            UiBuilder::new().max_rect(area).layer_id(egui::LayerId::new(
                egui::Order::Middle,
                ui.scope_id().with("reload"),
            )),
            |ui| {
                if modal_open {
                    ui.disable();
                }
                Frame::new()
                    .fill(colors.theme.ui_tertiary)
                    .shadow(colors.shadow)
                    .corner_radius(4)
                    .inner_margin(8)
                    .show(ui, |ui| {
                        ui.with_layout(Layout::left_to_right(Align::Center), |ui| {
                            ui.set_min_height(32.0);
                            ui.spacing_mut().item_spacing = vec2(6.0, 0.0);
                            ui.add(
                                text::Label::new(message)
                                    .style(TextStyle::gui(16.0))
                                    .color(colors.text),
                            );
                            ui.add(button_text(button, colors)).clicked() && !modal_open
                        })
                        .inner
                    })
                    .inner
            },
        )
        .inner
    }

    fn import(&self, store: &mut SettingsStore, text: &str) -> Result<(), String> {
        let data = serde_json::from_str::<Value>(text).map_err(|error| error.to_string())?;
        store.import(&data).map_err(|error| error.to_string())
    }

    fn dialogs(&mut self, ui: &Ui, store: &mut SettingsStore, colors: &Colors<'_>) {
        let modal_frame = Frame::popup(ui.style())
            .fill(colors.page)
            .stroke(colors.border())
            .corner_radius(8)
            .inner_margin(Margin::same(16))
            .shadow(colors.shadow);
        if let Some(error) = &self.error {
            let ok_label = rw_i18n::t("gui.prompt.ok", "OK");
            let outcome = egui::Modal::new(ui.scope_id().with("addon-settings-error"))
                .frame(modal_frame)
                .show(ui.ctx(), |ui| {
                    ui.set_min_width(300.0);
                    ui.label(colors.text(error, 14.0));
                    ui.add_space(12.0);
                    ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                        ui.add(button_text(&ok_label, colors)).clicked()
                    })
                    .inner
                });
            if outcome.inner || outcome.should_close() {
                self.error = None;
            }
            return;
        }
        let Some(dialog) = &self.dialog else { return };
        let outcome = egui::Modal::new(ui.scope_id().with("addon-settings-confirm"))
            .frame(modal_frame)
            .show(ui.ctx(), |ui| {
                ui.set_min_width(340.0);
                ui.set_max_width(460.0);
                match dialog {
                    Dialog::ResetAll => {
                        ui.label(colors.text(self.locale.label("confirmResetAll"), 14.0));
                    }
                    Dialog::Danger(_) => {
                        ui.label(colors.text(self.locale.label("enableDangerous"), 14.0));
                    }
                    Dialog::Import | Dialog::Export => {
                        let export = matches!(dialog, Dialog::Export);
                        ui.label(
                            colors
                                .text(self.locale.label(if export { "export" } else { "import" }), 16.0)
                                .strong(),
                        );
                        ui.add_space(8.0);
                        ui.add(
                            TextEdit::multiline(&mut self.json)
                                .desired_rows(10)
                                .desired_width(420.0)
                                .text_color(colors.text),
                        );
                    }
                }
                ui.add_space(12.0);
                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                    ui.spacing_mut().item_spacing = vec2(8.0, 0.0);
                    let accept_label = match dialog {
                        Dialog::ResetAll => self.locale.label("resetAll").to_owned(),
                        Dialog::Danger(_) => rw_i18n::t("tw.addons.enable", "Enable"),
                        Dialog::Import => self.locale.label("import").to_owned(),
                        Dialog::Export => rw_i18n::t("tw.addons.copy", "Copy"),
                    };
                    let cancel_label = rw_i18n::t("gui.prompt.cancel", "Cancel");
                    let accept = ui
                        .add(
                            Button::new(RichText::new(accept_label).size(14.0).color(Color32::WHITE))
                                .fill(colors.theme.looks_secondary)
                                .stroke(Stroke::NONE)
                                .corner_radius(4)
                                .min_size(vec2(0.0, 32.0)),
                        )
                        .on_hover_cursor(egui::CursorIcon::PointingHand)
                        .clicked();
                    let cancel = ui
                        .add(button_text(&cancel_label, colors))
                        .on_hover_cursor(egui::CursorIcon::PointingHand)
                        .clicked();
                    (cancel, accept)
                })
                .inner
            });
        let (cancel, accept) = outcome.inner;
        if accept {
            match dialog {
                Dialog::ResetAll => {
                    store.reset_all();
                    self.search.clear();
                    self.drafts.clear();
                }
                Dialog::Danger(id) => {
                    let _ = store.set_enabled(id, Some(true));
                }
                Dialog::Import => match self.import(store, &self.json) {
                    Ok(()) => {
                        self.search.clear();
                        self.drafts.clear();
                    }
                    Err(error) => self.error = Some(error),
                },
                Dialog::Export => ui.ctx().copy_text(self.json.clone()),
            }
        }
        if cancel || accept || outcome.should_close() {
            self.dialog = None;
        }
    }
}

fn rgb(rgb: u32) -> Color32 {
    Color32::from_rgb((rgb >> 16) as u8, (rgb >> 8) as u8, rgb as u8)
}

pub(crate) fn color_from_json(value: &Value) -> Option<Color32> {
    let color = value.as_str()?.strip_prefix('#')?;
    match color.len() {
        6 => u32::from_str_radix(color, 16).ok().map(rgb),
        8 => {
            let rgba = u32::from_str_radix(color, 16).ok()?;
            Some(Color32::from_rgba_unmultiplied(
                (rgba >> 24) as u8,
                (rgba >> 16) as u8,
                (rgba >> 8) as u8,
                rgba as u8,
            ))
        }
        _ => None,
    }
}

fn button_text<'a>(label: &str, colors: &Colors<'_>) -> Button<'a> {
    // scratch-gui addons/settings/settings.css:72-86 (border-radius: 4px; font-size: 14px; min-height: 32px)
    Button::new(colors.text(label, 14.0))
        .fill(colors.theme.ui_secondary)
        .stroke(colors.border())
        .corner_radius(4)
        .min_size(vec2(0.0, 32.0))
}

fn fancy_checkbox(ui: &mut Ui, checked: &mut bool, colors: &Colors<'_>) -> bool {
    // scratch-gui addons/settings/settings.css:435-445 (20x20 checkbox, radius 4px)
    let (rect, response) = ui.allocate_exact_size(vec2(20.0, 20.0), Sense::click());
    let response = response.on_hover_cursor(egui::CursorIcon::PointingHand);
    if response.clicked() {
        *checked = !*checked;
    }
    let dark = colors.theme.mode == Mode::Dark;
    if *checked {
        ui.painter()
            .rect_filled(rect, 4, colors.theme.looks_secondary);
        let pts = [
            pos2(rect.left() + 4.5, rect.center().y + 0.5),
            pos2(rect.left() + 8.5, rect.bottom() - 5.0),
            pos2(rect.right() - 4.0, rect.top() + 5.0),
        ];
        ui.painter().add(egui::Shape::line(
            pts.to_vec(),
            Stroke::new(2.2, Color32::WHITE),
        ));
    } else {
        let border_color = if response.hovered() {
            colors.theme.looks_secondary
        } else if dark {
            rgb(0x888888)
        } else {
            rgb(0x999999)
        };
        ui.painter().rect(
            rect,
            4,
            colors.input,
            Stroke::new(1.5, border_color),
            StrokeKind::Inside,
        );
    }
    response.clicked()
}

fn reset_button(ui: &mut Ui, colors: &Colors<'_>, label: &str, text_field: bool) -> bool {
    // scratch-gui addons/settings/settings.css:472-488 (width: 44px; height: 35px text / 30px color; radius 20px / 4px)
    let height = if text_field { 35.0 } else { 30.0 };
    let radius = if text_field { 20 } else { 4 };
    let response: Response = ui.add_sized(
        vec2(44.0, height),
        Button::image(icon_tinted!("undo", colors.text).fit_to_exact_size(vec2(20.0, 20.0)))
            .fill(colors.input)
            .stroke(colors.border())
            .corner_radius(CornerRadius {
                ne: radius,
                se: radius,
                ..CornerRadius::ZERO
            }),
    );
    response.on_hover_text(label).clicked()
}

fn paint_switch(ui: &Ui, rect: Rect, enabled: bool, colors: &Colors<'_>) {
    // scratch-gui addons/settings/settings.css:288-314 (40x22 switch, radius 12px, off #333333, 12px white knob)
    let fill = if enabled {
        colors.theme.looks_secondary
    } else {
        rgb(0x333333)
    };
    ui.painter()
        .rect(rect, 12, fill, colors.border(), StrokeKind::Inside);
    let x = if enabled {
        rect.right() - 10.0
    } else {
        rect.left() + 11.0
    };
    ui.painter()
        .circle_filled(pos2(x, rect.center().y), 6.0, Color32::WHITE);
}

fn paint_icon(ui: &Ui, icon: egui::Image<'_>, rect: Rect) {
    let _span = span("addons-icons");
    icon.paint_at(ui, rect);
}

fn paint_expand(ui: &Ui, rect: Rect, color: Color32, expanded: bool, size: f32) {
    let icon = icon_tinted!("expand", color);
    let icon = if expanded {
        icon.uv(Rect::from_min_max(pos2(0.0, 1.0), pos2(1.0, 0.0)))
    } else {
        icon
    };
    paint_icon(ui, icon, Rect::from_center_size(rect.center(), vec2(size, size)));
}

fn notice(ui: &mut Ui, message: &str, kind: NoticeKind) {
    // scratch-gui addons/settings/settings.css:540-575 (notice rgba(154,212,207,0.7), warning rgba(255,171,25,0.55), radius 5px, padding 10px)
    ui.add_space(10.0);
    let fill = match kind {
        NoticeKind::Notice => Color32::from_rgba_unmultiplied(154, 212, 207, 179),
        NoticeKind::Warning => Color32::from_rgba_unmultiplied(255, 171, 25, 140),
    };
    Frame::new()
        .fill(fill)
        .corner_radius(5)
        .inner_margin(10)
        .show(ui, |ui| {
            let full_width = ui.available_width().max(60.0);
            let text_width = (full_width - 26.0).max(40.0);
            let layout = text::layout(
                ui.ctx(),
                message,
                TextStyle::gui(14.0).bold(),
                Overflow::Wrap(text_width),
            );
            let height = layout.size.y.max(16.0);
            let (rect, _) = ui.allocate_exact_size(vec2(full_width, height), Sense::hover());
            let icon_rect = Rect::from_center_size(
                pos2(rect.left() + 8.0, rect.center().y),
                vec2(16.0, 16.0),
            );
            paint_icon(ui, icon!("info"), icon_rect);
            layout.paint(
                ui.painter(),
                pos2(rect.left() + 26.0, rect.center().y - layout.size.y * 0.5),
                Color32::BLACK,
            );
        });
}

fn width_of(ui: &Ui, label: &str, size: f32) -> f32 {
    text::measure_width(ui.ctx(), label, TextStyle::gui(size))
}

fn category_for(addon: &Manifest) -> &'static str {
    if addon.tags.iter().any(|tag| tag == "new") {
        "new"
    } else if addon.no_compiler || addon.tags.iter().any(|tag| tag == "danger") {
        "danger"
    } else {
        "others"
    }
}

fn words(text: &str) -> Vec<String> {
    let normalized: String = text
        .nfd()
        .filter(|c| !matches!(*c, '\u{0300}'..='\u{036f}'))
        .flat_map(char::to_lowercase)
        .map(|ch| if "'\"()-+,./[]".contains(ch) { ' ' } else { ch })
        .collect();
    normalized
        .trim()
        .split(' ')
        .filter(|word| !word.is_empty())
        .map(str::to_owned)
        .collect()
}

type SearchFields = Vec<(f32, Vec<String>)>;

impl SearchCache {
    fn results(
        &mut self,
        query: &str,
        locale: &Locale,
        store: &SettingsStore,
    ) -> Arc<[&'static Manifest]> {
        if self.query != query {
            self.query = query.to_owned();
            let terms = words(query);
            if terms.is_empty() {
                self.results = Arc::default();
                return Arc::clone(&self.results);
            }
            if self.fields.is_empty() {
                self.fields = CATALOG.addons.iter()
                    .map(|addon| (addon, search_fields(addon, locale)))
                    .collect();
            }
            let mut matches: Vec<_> = self.fields.iter()
                .filter(|(addon, _)| store.supported(addon))
                .filter_map(|(addon, fields)| rank(fields, &terms).map(|score| (*addon, score)))
                .collect();
            matches.sort_by(|a, b| b.1.total_cmp(&a.1));
            self.results = matches.into_iter().take(20).map(|(addon, _)| addon).collect();
        }
        Arc::clone(&self.results)
    }
}

fn search_fields(addon: &Manifest, locale: &Locale) -> SearchFields {
    let mut fields = Vec::new();
    let mut add = |weight, text: &str| fields.push((weight, words(text)));
    add(1.0, &addon.id);
    add(1.0, &addon.name);
    add(1.0, locale.addon(&addon.id, "name", &addon.name));
    add(0.5, &addon.description);
    add(
        0.5,
        locale.addon(&addon.id, "description", &addon.description),
    );
    for setting in &addon.settings {
        add(0.25, &setting.name);
        add(
            0.25,
            locale.addon(
                &addon.id,
                &format!("settings-name-{}", setting.id),
                &setting.name,
            ),
        );
    }
    for preset in &addon.presets {
        add(0.1, &preset.name);
        add(0.1, &preset.description);
        add(
            0.1,
            locale.addon(
                &addon.id,
                &format!("preset-name-{}", preset.id),
                &preset.name,
            ),
        );
        add(
            0.1,
            locale.addon(
                &addon.id,
                &format!("preset-description-{}", preset.id),
                &preset.description,
            ),
        );
    }
    for info in &addon.info {
        add(0.25, &info.text);
        add(
            0.25,
            locale.addon(&addon.id, &format!("info-{}", info.id), &info.text),
        );
    }
    fields
}

fn rank(fields: &SearchFields, terms: &[String]) -> Option<f32> {
    let mut score = 0.0;
    for term in terms {
        let mut max: f32 = 0.0;
        for (weight, words) in fields {
            for word in words {
                if let Some(index) = word.find(term) {
                    max = max.max(weight * if index == 0 { 1.5 } else { 1.0 });
                }
            }
        }
        if max == 0.0 {
            return None;
        }
        score += max;
    }
    (score > 0.0).then_some(score)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn settings_draw_at_the_reference_viewport_and_mobile_width() {
        let mut addons = crate::Addons::default();
        let theme = Theme::default();
        for width in [1280.0, 320.0] {
            let ctx = egui::Context::default();
            let mut output = ctx.run_ui(
                egui::RawInput {
                    screen_rect: Some(Rect::from_min_size(egui::Pos2::ZERO, vec2(width, 720.0))),
                    ..Default::default()
                },
                |ui| addons.show_settings(ui, &theme, "en"),
            );
            output.textures_delta.clear();
            assert!(output.shapes.len() > 20);
        }
    }

    #[test]
    fn import_button_triggers_on_first_click_while_search_is_focused() {
        let mut store = SettingsStore::default();
        let dirty = BTreeSet::new();
        let platform = Platform::new();
        let theme = Theme::default();
        let ctx = egui::Context::default();
        let mut page = SettingsPage::default();
        let screen = Rect::from_min_size(egui::Pos2::ZERO, vec2(1280.0, 720.0));

        let run_frame = |ctx: &egui::Context, page: &mut SettingsPage, store: &mut SettingsStore, events: Vec<egui::Event>| {
            let mut output = ctx.run_ui(
                egui::RawInput {
                    screen_rect: Some(screen),
                    events,
                    ..Default::default()
                },
                |ui| {
                    page.show(
                        ui,
                        PageState {
                            store,
                            dirty: &dirty,
                            reload_required: false,
                            closable: false,
                            platform: &platform,
                        },
                        &theme,
                        "en",
                    );
                },
            );
            output.textures_delta.clear();
        };

        // Frame 1: initial layout
        run_frame(&ctx, &mut page, &mut store, vec![]);

        // Focus search bar at (100, 27) and type a query with no results
        let search_pos = pos2(100.0, 27.0);
        run_frame(
            &ctx,
            &mut page,
            &mut store,
            vec![
                egui::Event::PointerMoved(search_pos),
                egui::Event::PointerButton {
                    pos: search_pos,
                    button: egui::PointerButton::Primary,
                    pressed: true,
                    modifiers: egui::Modifiers::NONE,
                },
            ],
        );
        run_frame(
            &ctx,
            &mut page,
            &mut store,
            vec![egui::Event::PointerButton {
                pos: search_pos,
                button: egui::PointerButton::Primary,
                pressed: false,
                modifiers: egui::Modifiers::NONE,
            }],
        );
        run_frame(
            &ctx,
            &mut page,
            &mut store,
            vec![egui::Event::Text("zzzznoresult".to_owned())],
        );
        run_frame(&ctx, &mut page, &mut store, vec![]);
        assert_eq!(page.search, "zzzznoresult");
        assert!(ctx.text_edit_focused(), "search should be focused before clicking Import");

        // Inspect actual button rects (ui_secondary fill, height >= 30) in the footer row
        let mut out = ctx.run_ui(
            egui::RawInput {
                screen_rect: Some(screen),
                ..Default::default()
            },
            |ui| {
                page.show(
                    ui,
                    PageState {
                        store: &mut store,
                        dirty: &dirty,
                        reload_required: false,
                        closable: false,
                        platform: &platform,
                    },
                    &theme,
                    "en",
                );
            },
        );
        out.textures_delta.clear();
        let footer_rects: Vec<Rect> = out
            .shapes
            .iter()
            .filter_map(|cs| match &cs.shape {
                egui::Shape::Rect(r)
                    if r.fill == theme.ui_secondary && r.rect.top() > 54.0 && r.rect.height() >= 30.0 =>
                {
                    Some(r.rect)
                }
                _ => None,
            })
            .collect();
        assert_eq!(footer_rects.len(), 3, "expected 3 footer buttons, got {footer_rects:?}");
        let import_pos = footer_rects[2].center();
        run_frame(
            &ctx,
            &mut page,
            &mut store,
            vec![
                egui::Event::PointerMoved(import_pos),
                egui::Event::PointerButton {
                    pos: import_pos,
                    button: egui::PointerButton::Primary,
                    pressed: true,
                    modifiers: egui::Modifiers::NONE,
                },
            ],
        );
        assert!(
            !ctx.text_edit_focused(),
            "search must surrender focus immediately on pointerdown outside search"
        );
        run_frame(
            &ctx,
            &mut page,
            &mut store,
            vec![egui::Event::PointerButton {
                pos: import_pos,
                button: egui::PointerButton::Primary,
                pressed: false,
                modifiers: egui::Modifiers::NONE,
            }],
        );
        assert!(
            matches!(page.dialog, Some(Dialog::Import)),
            "Import button at {import_pos:?} (rects={footer_rects:?}) should trigger on the very first click while search was focused"
        );
    }

    #[test]
    fn color_picker_commits_valid_hex_and_reverts_invalid_input() {
        let mut store = SettingsStore::default();
        store.set_enabled("editor-theme3", Some(true)).unwrap();
        let dirty = BTreeSet::new();
        let platform = Platform::new();
        let theme = Theme::default();
        let ctx = egui::Context::default();
        let mut page = SettingsPage {
            search: "editor-theme3".to_owned(),
            first_frame: true,
            ..Default::default()
        };
        let screen = Rect::from_min_size(egui::Pos2::ZERO, vec2(1280.0, 720.0));

        // Frame 1: draw editor-theme3 card so its color swatches exist
        let mut out = ctx.run_ui(
            egui::RawInput {
                screen_rect: Some(screen),
                ..Default::default()
            },
            |ui| {
                page.show(
                    ui,
                    PageState {
                        store: &mut store,
                        dirty: &dirty,
                        reload_required: false,
                        closable: false,
                        platform: &platform,
                    },
                    &theme,
                    "en",
                );
            },
        );
        out.textures_delta.clear();

        // Find the first color swatch rect (100x30) rendered on the card
        let motion_color = store.color_setting("editor-theme3", "motion-color").unwrap();
        let swatch_rect = out
            .shapes
            .iter()
            .find_map(|cs| match &cs.shape {
                egui::Shape::Rect(r)
                    if r.fill == motion_color
                        && (r.rect.width() - 100.0).abs() < 1.0
                        && (r.rect.height() - 30.0).abs() < 1.0 =>
                {
                    Some(r.rect)
                }
                _ => None,
            })
            .expect("expected 100x30 motion-color swatch");

        // Click swatch to open color popup
        for pressed in [true, false] {
            let mut out = ctx.run_ui(
                egui::RawInput {
                    screen_rect: Some(screen),
                    events: vec![
                        egui::Event::PointerMoved(swatch_rect.center()),
                        egui::Event::PointerButton {
                            pos: swatch_rect.center(),
                            button: egui::PointerButton::Primary,
                            pressed,
                            modifiers: egui::Modifiers::NONE,
                        },
                    ],
                    ..Default::default()
                },
                |ui| {
                    page.show(
                        ui,
                        PageState {
                            store: &mut store,
                            dirty: &dirty,
                            reload_required: false,
                            closable: false,
                            platform: &platform,
                        },
                        &theme,
                        "en",
                    );
                },
            );
            out.textures_delta.clear();
        }
        assert!(page.open_color_popup.is_some(), "color popup should open on swatch click");

        // Render one frame with popup open so hex_id draft is initialized
        let mut out = ctx.run_ui(
            egui::RawInput {
                screen_rect: Some(screen),
                ..Default::default()
            },
            |ui| {
                page.show(
                    ui,
                    PageState {
                        store: &mut store,
                        dirty: &dirty,
                        reload_required: false,
                        closable: false,
                        platform: &platform,
                    },
                    &theme,
                    "en",
                );
            },
        );
        out.textures_delta.clear();
        let hex_id = *page.drafts.keys().next().expect("hex draft should exist");

        // Commit valid "#12ab34"
        page.drafts.insert(hex_id, "#12ab34".to_owned());
        ctx.memory_mut(|m| m.request_focus(hex_id));
        let mut out = ctx.run_ui(
            egui::RawInput {
                screen_rect: Some(screen),
                events: vec![egui::Event::Key {
                    key: egui::Key::Enter,
                    physical_key: None,
                    pressed: true,
                    repeat: false,
                    modifiers: egui::Modifiers::NONE,
                }],
                ..Default::default()
            },
            |ui| {
                page.show(
                    ui,
                    PageState {
                        store: &mut store,
                        dirty: &dirty,
                        reload_required: false,
                        closable: false,
                        platform: &platform,
                    },
                    &theme,
                    "en",
                );
            },
        );
        out.textures_delta.clear();
        assert_eq!(
            store.string_setting("editor-theme3", "motion-color"),
            "#12ab34",
            "valid hex should commit to motion-color"
        );

        // Enter invalid "zzzzzz" and commit -> must keep "#12ab34" and revert draft
        page.drafts.insert(hex_id, "zzzzzz".to_owned());
        ctx.memory_mut(|m| m.request_focus(hex_id));
        let mut out = ctx.run_ui(
            egui::RawInput {
                screen_rect: Some(screen),
                events: vec![egui::Event::Key {
                    key: egui::Key::Enter,
                    physical_key: None,
                    pressed: true,
                    repeat: false,
                    modifiers: egui::Modifiers::NONE,
                }],
                ..Default::default()
            },
            |ui| {
                page.show(
                    ui,
                    PageState {
                        store: &mut store,
                        dirty: &dirty,
                        reload_required: false,
                        closable: false,
                        platform: &platform,
                    },
                    &theme,
                    "en",
                );
            },
        );
        out.textures_delta.clear();
        assert_eq!(
            store.string_setting("editor-theme3", "motion-color"),
            "#12ab34",
            "invalid hex must not corrupt saved color"
        );
        assert_eq!(
            page.drafts.get(&hex_id).map(String::as_str),
            Some("#12ab34"),
            "invalid hex draft should revert to last valid color"
        );
    }
}
