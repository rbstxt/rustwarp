//! Friendly full-surface HTTP 404 (Unshared) and HTTP 451 (Legal/Copyright) project load error UI.
//!
//! Reference: `reference/scratch-gui/src/components/tw-project-load-error/project-load-error.{jsx,css}`.
//! Strictly separate from corrupt `.sb3` `ModalKind::InvalidProject` ("sb3fix").

use egui::{Align2, Color32, CornerRadius, CursorIcon, Pos2, Rect, Sense, Stroke, StrokeKind, Ui, pos2, vec2};
use rw_bridge::Runtime;
use rw_core::{Command, ProjectLoadErrorKind};
use rw_theme::{
    Theme,
    text::{self, Overflow, TextStyle},
};

const UNSHARED_DOCS_URL: &str = "https://docs.turbowarp.org/unshared-projects";

fn is_safe_url(url: &str) -> bool {
    url.starts_with("https://") || url.starts_with("http://")
}

fn open_url(rt: &mut dyn Runtime, url: &str) {
    if let Ok(args_json) = serde_json::to_string(&[url]) {
        rt.send(Command::Raw {
            method: "openURL".into(),
            args_json,
        });
    }
}

/// Paint TurboWarp's `ProjectLoadError` surface inside `rect`.
///
/// In Player non-fullscreen mode `rect` is the stage frame; in Editor / Fullscreen / Embed
/// `rect` covers the viewport. Callers must hide the underlying stage (`state.stage_rect = None`)
/// while this surface is visible.
pub fn show(
    ui: &mut Ui,
    rect: Rect,
    kind: ProjectLoadErrorKind,
    more_url: Option<&str>,
    rt: &mut dyn Runtime,
    theme: &Theme,
) {
    if rect.width() <= 1.0 || rect.height() <= 1.0 {
        return;
    }

    let bg = theme.menu_bar_background;
    ui.painter().rect_filled(rect, 0.0, bg);
    // Block clicks from passing through to anything behind the error surface.
    ui.interact(
        rect,
        ui.scope_id().with("tw_project_load_error_bg"),
        Sense::click(),
    );

    // scratch-gui components/tw-project-load-error/project-load-error.css:24-25 (max-width: 36rem = 576px; padding: 1rem = 16px)
    let max_col_w = (rect.width() - 32.0).clamp(160.0, 576.0);
    // scratch-gui components/tw-project-load-error/project-load-error.css:29,37-40 (font-size: 1.5em = 24px; line-height: 1.5 -> 36px)
    let header_style = TextStyle::gui(24.0).bold().line_height(36.0);
    // scratch-gui css/typography.css:11 (p: 1rem = 16px) + project-load-error.css:29 (line-height: 1.5 -> 24px)
    let body_style = TextStyle::gui(16.0).line_height(24.0);
    // scratch-gui components/tw-project-load-error/project-load-error.css:42-47 (.link: font-weight: bold)
    let link_style = TextStyle::gui(16.0).bold().line_height(24.0);
    // scratch-gui components/tw-project-load-error/project-load-error.css:49-59 (.button: font-size: 0.875rem = 14px; font-weight: bold)
    let btn_style = TextStyle::gui(14.0).bold().line_height(21.0);
    // scratch-gui components/tw-project-load-error/project-load-error.css:34 (.body p { margin: 0.75rem 0; } = 12px)
    let gap = 12.0;

    enum Block {
        Text(text::TextLayout),
        Link { layout: text::TextLayout, url: String },
        ReloadButton { label: String, size: egui::Vec2 },
    }

    let mut blocks: Vec<Block> = Vec::new();
    match kind {
        ProjectLoadErrorKind::Unshared => {
            let header = rw_i18n::t("tw.unshared3.1", "This project is unshared.");
            let wrong_id = rw_i18n::t(
                "tw.unshared.wrongId",
                "Make sure you entered the right project ID or URL.",
            );
            let cache = rw_i18n::t_args(
                "tw.unshared3.cache",
                "If it was shared recently, it may take up to {minutes} minutes to load here.",
                &[("minutes", "30")],
            );
            let bug = rw_i18n::t(
                "tw.unshared.bug",
                "If this project is actually shared, please report a bug.",
            );
            let learn_more = rw_i18n::t(
                "tw.unshared3.learnMore",
                "Learn more about unshared projects",
            );
            let reload_label = rw_i18n::t("gui.crashMessage.reload", "Reload");

            blocks.push(Block::Text(text::layout(
                ui.ctx(),
                &header,
                header_style,
                Overflow::Wrap(max_col_w),
            )));
            for line in [&wrong_id, &cache, &bug] {
                blocks.push(Block::Text(text::layout(
                    ui.ctx(),
                    line,
                    body_style,
                    Overflow::Wrap(max_col_w),
                )));
            }
            blocks.push(Block::Link {
                layout: text::layout(ui.ctx(), &learn_more, link_style, Overflow::Wrap(max_col_w)),
                url: UNSHARED_DOCS_URL.to_owned(),
            });
            let label_sz = text::measure(ui.ctx(), &reload_label, btn_style);
            blocks.push(Block::ReloadButton {
                label: reload_label,
                // `.button` is a content-box button (`project-load-error.css:49-59`): the 1px border
                // and `.5rem` padding add to the label box, and `.body`'s `line-height: 1.5`
                // (line 29) gives the 14px label a 21px line box, so the reference measures 39px
                // tall. Width keeps the measured 112.69px: the local font stack's 14px label is 2px
                // wider than the reference's, the same compensation the crash screen's identical
                // button already makes (`crash_message.rs`).
                size: vec2(label_sz.x + 64.0, label_sz.y + 16.0 + 2.0),
            });
        }
        ProjectLoadErrorKind::Legal => {
            let header = rw_i18n::t(
                "tw.legalReason.title",
                "This project is unavailable due to a copyright claim.",
            );
            blocks.push(Block::Text(text::layout(
                ui.ctx(),
                &header,
                header_style,
                Overflow::Wrap(max_col_w),
            )));
            if let Some(url) = more_url.filter(|u| is_safe_url(u)) {
                let notice = rw_i18n::t("tw.legalReason.notice", "Read the notice");
                blocks.push(Block::Link {
                    layout: text::layout(ui.ctx(), &notice, link_style, Overflow::Wrap(max_col_w)),
                    url: url.to_owned(),
                });
            }
        }
        ProjectLoadErrorKind::Invalid => return,
    }

    // `project-load-error.css:34` `.body p { margin: 0.75rem 0 }`: every paragraph carries 12px
    // above and below. Adjacent margins collapse to one `gap`, but the first top margin and the last
    // bottom margin stay inside `.body`'s 16px padding (they cannot collapse through it), and a
    // `<button>` is inline-block, so its `margin-top: .5rem` adds to the preceding paragraph's
    // bottom margin instead of collapsing with it.
    let ends_with_button = matches!(blocks.last(), Some(Block::ReloadButton { .. }));
    let total_h: f32 = blocks
        .iter()
        .map(|b| {
            let h = match b {
                Block::Text(l) | Block::Link { layout: l, .. } => l.size.y,
                Block::ReloadButton { size, .. } => size.y + 8.0,
            };
            h + gap
        })
        .sum::<f32>()
        + if ends_with_button { 0.0 } else { gap };

    let inner = rect.shrink(16.0);
    let mut y = inner.top() + ((inner.height() - total_h) * 0.5).max(0.0);
    let painter = ui.painter().with_clip_rect(rect);

    for (idx, block) in blocks.into_iter().enumerate() {
        // Every block starts a paragraph, so it is preceded by the collapsed/contained 12px margin
        // computed into `total_h` above.
        y += gap;
        match block {
            Block::Text(layout) => {
                let sz = layout.size;
                let x = inner.center().x - sz.x * 0.5;
                layout.paint(&painter, pos2(x, y), Color32::WHITE);
                y += sz.y;
            }
            Block::Link { layout, url } => {
                let sz = layout.size;
                let x = inner.center().x - sz.x * 0.5;
                let link_rect = Rect::from_min_size(pos2(x, y), sz);
                let resp = ui
                    .interact(
                        link_rect,
                        ui.scope_id().with(("tw_project_load_err_link", idx)),
                        Sense::click(),
                    )
                    .on_hover_cursor(CursorIcon::PointingHand);
                layout.paint(&painter, pos2(x, y), Color32::WHITE);
                // `project-load-error.css:42-47` `.link { text-decoration: underline }`: Chromium
                // draws the decoration at the font's underline position, 2px below the baseline
                // (measured on the reference at 1280x720: baseline row 419, underline row 421), not
                // at the bottom of the 1.5 line box.
                let underline_y = link_rect.top() + layout.baseline + 2.0;
                painter.line_segment(
                    [
                        Pos2::new(link_rect.left(), underline_y),
                        Pos2::new(link_rect.right(), underline_y),
                    ],
                    Stroke::new(1.0, Color32::WHITE),
                );
                if resp.clicked() {
                    open_url(rt, &url);
                }
                y += sz.y;
            }
            Block::ReloadButton { label, size } => {
                y += 8.0;
                let btn_rect = Rect::from_center_size(
                    pos2(inner.center().x, y + size.y * 0.5),
                    size,
                );
                let resp = ui
                    .interact(
                        btn_rect,
                        ui.scope_id().with("tw_project_load_err_reload"),
                        Sense::click(),
                    )
                    .on_hover_cursor(CursorIcon::PointingHand);
                let fill = if resp.hovered() {
                    Color32::from_rgb(0xF2, 0xF6, 0xFF)
                } else {
                    Color32::WHITE
                };
                painter.rect(
                    btn_rect,
                    CornerRadius::same(4),
                    fill,
                    Stroke::new(1.0, theme.motion_primary),
                    StrokeKind::Inside,
                );
                text::paint_aligned(
                    &painter,
                    btn_rect.center(),
                    Align2::CENTER_CENTER,
                    &label,
                    btn_style,
                    theme.motion_primary,
                );
                if resp.clicked() {
                    rt.send(Command::Raw {
                        method: "tw.reload".into(),
                        args_json: "[]".into(),
                    });
                }
                y += size.y;
            }
        }
    }
}
