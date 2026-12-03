//! **TurboWarp homepage**（`https://turbowarp.org/`）— プレイヤー画面のページ UI。
//!
//! TurboWarp のプレイヤー文書はそのままホームページでもある:
//! `render-interface.jsx:216` の `isHomepage = isPlayerOnly && !isFullScreen`。
//! ステージ直下の `ProjectInput` / `Description` / 説明文 / `FeaturedProjects` /
//! `Footer`（`render-interface.jsx:255-302`）は `/<id>` のプロジェクトページと共通で、
//! ホームページ固有なのは「既定プロジェクト（id 0）が読み込まれたときの初期状態」だけ:
//!
//! - `ProjectInput.componentDidUpdate` は `projectId === defaultProjectId` になると
//!   入力欄へフォーカスし、キャレットを末尾へ置く（project-input.jsx:49-52）。
//! - `FeaturedProjects.componentDidUpdate` は `null → '0'` の遷移で featured 一覧を開く
//!   （featured-projects.jsx:28-36）。
//! - `Footer` は `{isHomepage && <Footer />}` で `.center` の外側・ページ幅に置く
//!   （render-interface.jsx:302、interface.css:65-94）。
//!
//! レイアウトの数値はすべて `reference/scratch-gui/src/playground/interface.css` と
//! ブラウザで実測した computed style（`line-height: normal` を含む）から取る。
//! 1 行ごとの中央寄せ（`.footer-text { text-align: center }`）と、flex-wrap する
//! `.footer-columns` も同じ CSS を写す。

use egui::{Color32, CursorIcon, Rect, Sense, Ui, pos2, vec2};
use rw_bridge::Runtime;
use rw_core::AppState;
use rw_theme::{
    Theme,
    text::{self, Overflow, TextStyle},
};

use crate::project_page;

/// `.footer { padding: 10px 0; margin-top: 10px; border-top: 2px solid $ui-black-transparent }`
/// （scratch-gui playground/interface.css:65-69）。
const FOOTER_PADDING_Y: f32 = 10.0;
const FOOTER_MARGIN_TOP: f32 = 10.0;
const FOOTER_BORDER: f32 = 2.0;
/// `.footer-content { max-width: 600px; margin: auto }`（interface.css:71-74）。
const FOOTER_CONTENT_MAX_W: f32 = 600.0;
/// `.footer-text { text-align: center; margin: 5px 0 10px 0 }`（interface.css:75-78）。
/// 隣り合う `.footer-text` の margin は相殺され、間隔は `max(10, 5) = 10px`。
const FOOTER_TEXT_MARGIN_TOP: f32 = 5.0;
const FOOTER_TEXT_MARGIN_BOTTOM: f32 = 10.0;
/// `.footer-section { display: flex; flex-direction: column; width: 200px;
/// margin-bottom: 10px }`（interface.css:85-91）。
const FOOTER_SECTION_W: f32 = 200.0;
const FOOTER_SECTION_MARGIN_BOTTOM: f32 = 10.0;
/// `.footer-section > * { margin-bottom: 10px }`（interface.css:92-94）。
const FOOTER_LINK_MARGIN_BOTTOM: f32 = 10.0;

// ============================================================================
// `isHomepage` — render-interface.jsx:216
// ============================================================================

/// ホームページ（既定プロジェクトを表示しているプレイヤー画面）かどうか。
///
/// プロジェクトページ `/<id>` も同じ `isHomepage` ブロックを描くが、featured 一覧は
/// 既定プロジェクトのときだけ自動で開き（featured-projects.jsx:28-36）、入力欄の
/// フォーカスも既定プロジェクトのときだけ（project-input.jsx:49-52）。
/// TurboWarp の `/1`（unshared）は featured を開かず入力欄にもフォーカスしないので、
/// ルートが要求した ID（`requested_project_id`）があるときはホームページ扱いにしない。
pub fn is_homepage(state: &AppState) -> bool {
    is_player_document(state)
        && state
            .project_id
            .as_deref()
            .is_none_or(|id| id.is_empty() || id == "0")
        && state.requested_project_id.is_none()
}

/// この文書自体がプレイヤー（ホームページ）か。`?player=1` も `web/routing.js` の
/// `MODULE.home` も Rust 側では `player_only` になる。
///
/// URL の pathname は見ない: ピクセル比較のキャプチャは `/editor.html?pixeltest=1`
/// をプレイヤー文書として使う（`crates/rw-app/src/pixel_test.rs` が `player_only` を
/// 立てる）ので、pathname で弾くと `homepage` / `homepage-dark` が TurboWarp と
/// 同じ `isHomepage`（render-interface.jsx:216）にならず、入力欄のフォーカスも
/// featured 一覧の自動オープンも起きない。プロジェクトページ `/<id>` は
/// `requested_project_id` が入るので `is_homepage` 側で除外できる。
fn is_player_document(state: &AppState) -> bool {
    state.player_only && !state.fullscreen && !state.embedded
}

/// ステージ下の `.section` 群（入力欄 → description → 説明 → featured）を描く。
///
/// ホームページでは既定プロジェクトの読み込みに合わせて
/// 入力欄のフォーカスと featured 一覧の自動オープンを行う。
#[allow(clippy::too_many_arguments)]
pub fn sections(
    ui: &mut Ui,
    state: &mut AppState,
    rt: &mut dyn Runtime,
    theme: &Theme,
    col_x: f32,
    y: f32,
    col_w: f32,
) -> f32 {
    if is_homepage(state) {
        homepage_initial_state(ui, state);
    }
    project_page::sections(ui, state, rt, theme, col_x, y, col_w)
}

/// `null → '0'` の 1 回だけの初期化（project-input.jsx:49-52）。
/// 状態は egui の temp data に持つ。
///
/// featured 一覧はここでは開かない。`FeaturedProjects` は `opened: false` でマウントし
/// （featured-projects.jsx:19-24）、`.opener-container`（「クリックしてプロジェクトの
/// 特集をみる。」）をクリックしたときだけ開く（featured-projects.jsx:38-42）。
fn homepage_initial_state(ui: &mut Ui, state: &AppState) {
    focus_project_input(ui, state);
}

/// `ProjectInput.componentDidUpdate` → `this.input.focus();
/// this.input.selectionStart = this.input.value.length`。
///
/// フォーカスは 1 度だけ要求する（ユーザーがページの他の場所をクリックした後で
/// 奪い返さない）。キャレットは TextEdit の状態ができた次のフレームで末尾へ置く。
fn focus_project_input(ui: &mut Ui, state: &AppState) {
    let stage_key = egui::Id::unique("tw_homepage_input_focus_stage");
    let stage = ui
        .ctx()
        .data(|data| data.get_temp::<u8>(stage_key))
        .unwrap_or(0);
    if stage >= 2 {
        return;
    }
    let input_id = project_page::project_input_id();
    if stage == 0 {
        ui.ctx().data_mut(|data| data.insert_temp(stage_key, 1u8));
        ui.memory_mut(|memory| memory.request_focus(input_id));
        return;
    }
    ui.ctx().data_mut(|data| data.insert_temp(stage_key, 2u8));
    if !ui.memory(|memory| memory.has_focus(input_id)) {
        return;
    }
    let caret = project_page::project_input_text(state).chars().count();
    if let Some(mut edit) = egui::TextEdit::load_state(ui.ctx(), input_id) {
        edit.cursor
            .set_char_range(Some(egui::text::CCursorRange::one(
                egui::text::CCursor::new(caret),
            )));
        egui::TextEdit::store_state(ui.ctx(), input_id, edit);
    }
}

// ============================================================================
// Footer — playground/render-interface.jsx:91-180 + interface.css:65-94
// ============================================================================

/// `<footer className={styles.footer}>`。`.center` の外側、`.container` 幅いっぱい。
///
/// `.footer { padding: 10px 0; margin-top: 10px; border-top: 2px solid
/// $ui-black-transparent }`（interface.css:65-69）。返り値はページ内容の下端。
pub fn footer(ui: &mut Ui, theme: &Theme, x: f32, width: f32, y: f32) -> f32 {
    let mut y = y + FOOTER_MARGIN_TOP;
    // Playwright（`web/tests/project-page.mjs` の `footerTop`）が読む。
    project_page::probe_footer_top(y);
    ui.painter().rect_filled(
        Rect::from_min_size(pos2(x, y), vec2(width, FOOTER_BORDER)),
        0.0,
        theme.ui_black_transparent,
    );
    y += FOOTER_BORDER + FOOTER_PADDING_Y;
    y += footer_content(ui, theme, x, width, y);
    y + FOOTER_PADDING_Y
}

/// `.footer-content { max-width: 600px; margin: auto }` の中身。
fn footer_content(ui: &mut Ui, theme: &Theme, x: f32, width: f32, y: f32) -> f32 {
    let content_w = width.min(FOOTER_CONTENT_MAX_W);
    let content_x = x + ((width - content_w) / 2.0).floor();
    // `.footer-text` は `<div>` なので、`p` の `line-height: 1.5em` ではなく
    // 継承した `line-height: normal`。`TextStyle` の既定（line_height: None）が
    // ブラウザの "normal" をそのまま測る。
    let body_style = TextStyle::gui(16.0);
    // `.footer` は `.container` の中（`render-interface.jsx:302`）で、色を指定しない
    // `<div>` なので本文色（UA の `canvastext`）を継承する。
    let color = crate::project_page::document_foreground(theme);

    let disclaimer = rw_i18n::t_args(
        "tw.footer.disclaimer",
        "{APP_NAME} is not affiliated with Scratch, the Scratch Team, or the Scratch Foundation.",
        &[("APP_NAME", "RustWarp")],
    );
    // `.footer-text { margin: 5px 0 10px 0 }` の最初の 5px。
    let mut y = y + FOOTER_TEXT_MARGIN_TOP;
    y += centered_paragraph(
        ui,
        &disclaimer,
        None,
        content_x,
        y,
        content_w,
        body_style,
        color,
        theme.link_color,
    );
    // margin collapsing: 下 10px と次の上 5px は相殺して 10px。
    y += FOOTER_TEXT_MARGIN_BOTTOM;

    // TurboWarp の免責に加えて、RustWarp は TurboWarp とも無関係であることを書く
    // （upstream には無い文なので、ロケールごとに自前の文言を持つ）。
    y += centered_paragraph(
        ui,
        &turbowarp_disclaimer(),
        None,
        content_x,
        y,
        content_w,
        body_style,
        color,
        theme.link_color,
    );
    y += FOOTER_TEXT_MARGIN_BOTTOM;

    // `{scratchDotOrg}` は `https://scratch.org/` へのリンク（render-interface.jsx:106-129）。
    let scratch_url = "https://scratch.org/";
    let scratch = rw_i18n::t_args(
        "tw.footer.scratchDisclaimer",
        "Scratch is a project of the Scratch Foundation. It is available for free at {scratchDotOrg}.",
        &[("scratchDotOrg", scratch_url)],
    );
    y += centered_paragraph(
        ui,
        &scratch,
        Some(scratch_url),
        content_x,
        y,
        content_w,
        body_style,
        color,
        theme.link_color,
    );
    y += FOOTER_TEXT_MARGIN_BOTTOM;

    y += footer_columns(ui, theme, content_x, content_w, y, body_style);
    y
}

/// `.footer-text` の 1 段落。`text-align: center` と折り返しを CSS どおりに写す。
///
/// `link` を渡すとその部分だけ `a`（`.footer a` なので太字・下線なし）の色と
/// クリックになる（`{scratchDotOrg}` のリンク）。行の高さは、リンクを含む行だけ
/// `max(通常テキストの行高, リンクの行高)` になる（インラインの太字が
/// 行ボックスを高くする CSS の挙動。実測 38.5px / 2 行）。
#[allow(clippy::too_many_arguments)]
fn centered_paragraph(
    ui: &mut Ui,
    value: &str,
    link: Option<&str>,
    x: f32,
    y: f32,
    width: f32,
    style: TextStyle,
    color: Color32,
    link_color: Color32,
) -> f32 {
    let ctx = ui.ctx().clone();
    let layout = text::layout(&ctx, value, style, Overflow::Wrap(width));
    let link_range = link.and_then(|url| value.find(url).map(|start| start..start + url.len()));
    let mut remaining = value;
    let mut top = y;
    for (line_index, line) in layout.lines.iter().enumerate() {
        let mut segments: Vec<(&str, bool)> = Vec::new();
        let mut height = line.height;
        // render-interface.jsx:100-117 gives the whole URL one anchor. If it
        // wraps, every fragment still belongs to that anchor.
        if let Some(offset) = remaining.find(&line.text) {
            let start = value.len() - remaining.len() + offset;
            let end = start + line.text.len();
            remaining = &value[end..];
            if let Some(range) = &link_range {
                let link_start = start.max(range.start);
                let link_end = end.min(range.end);
                if link_start < link_end {
                    let before = &value[start..link_start];
                    let label = &value[link_start..link_end];
                    let after = &value[link_end..end];
                    segments.extend([(before, false), (label, true), (after, false)]);
                    height = height.max(text::measure(&ctx, label, style.bold()).y);
                }
            }
        }
        if segments.is_empty() {
            segments.push((line.text.as_str(), false));
        }
        let widths: Vec<f32> = segments
            .iter()
            .map(|(segment, is_link)| {
                text::measure(&ctx, *segment, if *is_link { style.bold() } else { style }).x
            })
            .collect();
        let total: f32 = widths.iter().sum();
        let mut sx = x + ((width - total) / 2.0).floor().max(0.0);
        for (segment_index, ((segment, is_link), segment_w)) in
            segments.iter().zip(widths.iter()).enumerate()
        {
            let baseline = pos2(sx, top + line.baseline);
            if *is_link {
                // フッター内の `a` は `.footer a { font-weight: bold; text-decoration: none }`
                // （interface.css:70-73）なので太字・下線なし。実測も
                // fontWeight 700 / textDecorationLine none。
                text::paint_baseline(ui.painter(), baseline, *segment, style.bold(), link_color);
                let rect = Rect::from_min_size(pos2(sx, top), vec2(*segment_w, height));
                let response = ui
                    .interact(
                        rect,
                        egui::Id::new(("tw_homepage_footer_text_link", line_index, segment_index)),
                        Sense::click(),
                    )
                    .on_hover_cursor(CursorIcon::PointingHand);
                if response.clicked()
                    && let Some(url) = link
                {
                    ui.ctx().open_url(egui::OpenUrl::new_tab(url.to_owned()));
                }
            } else {
                text::paint_baseline(ui.painter(), baseline, *segment, style, color);
            }
            sx += segment_w;
        }
        top += height;
    }
    top - y
}

/// `.footer-columns { display: flex; justify-content: center; justify-items: center;
/// flex-wrap: wrap }`（interface.css:79-84）。
///
/// 1280px 幅では 3 列（200px × 3 = 600px）が 1 行に並び、600px 未満では折り返す。
/// 各行は中央寄せ。列の高さはリンクの行高 + `margin-bottom: 10px` の合計で、
/// 行の高さは最も高い列で決まる。
fn footer_columns(
    ui: &mut Ui,
    theme: &Theme,
    x: f32,
    width: f32,
    y: f32,
    body_style: TextStyle,
) -> f32 {
    let link_style = body_style.bold();
    let columns = footer_links();
    let per_row = ((width / FOOTER_SECTION_W).floor() as usize).max(1);
    let mut top = y;
    let mut index = 0usize;
    for row in columns.chunks(per_row) {
        let row_w = row.len() as f32 * FOOTER_SECTION_W;
        let start_x = x + ((width - row_w) / 2.0).floor().max(0.0);
        let mut row_height: f32 = 0.0;
        for (column_index, items) in row.iter().enumerate() {
            let cx = start_x + column_index as f32 * FOOTER_SECTION_W;
            let mut cy = top;
            for (label, url) in items {
                let layout = text::layout(ui.ctx(), label, link_style, Overflow::Visible);
                let height = layout.size.y;
                text::paint_baseline(
                    ui.painter(),
                    pos2(cx, cy + layout.baseline),
                    label,
                    link_style,
                    theme.link_color,
                );
                // `.footer a { text-decoration: none }`（interface.css:70-73）なので
                // 下線は描かない（ホバーでも変わらない）。クリックだけ `a` と同じ。
                let rect =
                    Rect::from_min_size(pos2(cx, cy), vec2(FOOTER_SECTION_W.min(width), height));
                let response = ui
                    .interact(
                        rect,
                        egui::Id::new(("tw_homepage_footer_column_link", index)),
                        Sense::click(),
                    )
                    .on_hover_cursor(CursorIcon::PointingHand);
                if response.clicked() {
                    ui.ctx().open_url(egui::OpenUrl::new_tab((*url).to_owned()));
                }
                cy += height + FOOTER_LINK_MARGIN_BOTTOM;
                index += 1;
            }
            row_height = row_height.max(cy - top);
        }
        // `.footer-section { margin-bottom: 10px }` は flex アイテムの margin なので
        // 相殺されず、行の下にそのまま残る。
        top += row_height + FOOTER_SECTION_MARGIN_BOTTOM;
    }
    top - y
}

/// 「RustWarp は TurboWarp とも提携していません」の一文。
///
/// TurboWarp 自身の免責（`tw.footer.disclaimer`）には無い文なので、翻訳テーブルには
/// 入れず、RustWarp 側で en / ja を持つ（他のロケールは英語にフォールバック）。
fn turbowarp_disclaimer() -> String {
    let locale = rw_i18n::locale_code();
    let text = if locale.starts_with("ja") {
        "{APP_NAME}は、TurboWarpとも提携していません。"
    } else {
        "{APP_NAME} is also not affiliated with TurboWarp."
    };
    text.replace("{APP_NAME}", rw_i18n::APP_NAME)
}

/// `render-interface.jsx:91-180` のリンク一覧（3 列、`justify-content: center`）。
fn footer_links() -> [Vec<(String, &'static str)>; 3] {
    [
        vec![(
            rw_i18n::t("tw.footer.credits", "Credits"),
            "https://turbowarp.org/credits.html",
        )],
        vec![
            // RustWarp のブランド（upstream は `TurboWarp Desktop`）。リリース後は
            // `/releases/latest` へ向ける。
            (
                "RustWarp Desktop".to_owned(),
                // TODO(release v0.1.0): switch to https://github.com/rbstxt/rustwarp/releases/latest
                "https://github.com/rbstxt/rustwarp",
            ),
            // Packager は TurboWarp のものなので、名前もリンクもそのまま
            // （`{/* Do not translate */}`、render-interface.jsx:135-140）。
            (
                "TurboWarp Packager".to_owned(),
                "https://packager.turbowarp.org/",
            ),
            (
                rw_i18n::t("tw.footer.embed", "Embedding"),
                "https://docs.turbowarp.org/embedding",
            ),
            (
                rw_i18n::t("tw.footer.parameters", "URL Parameters"),
                "https://docs.turbowarp.org/url-parameters",
            ),
            (
                rw_i18n::t("tw.footer.documentation", "Documentation"),
                "https://docs.turbowarp.org/",
            ),
        ],
        vec![
            (
                rw_i18n::t("tw.feedback", "Feedback & Bugs"),
                "https://github.com/rbstxt/rustwarp/issues",
            ),
            (
                rw_i18n::t("tw.code", "Source Code"),
                "https://github.com/rbstxt/rustwarp",
            ),
            (
                rw_i18n::t("tw.privacy", "Privacy Policy"),
                "https://turbowarp.org/privacy.html",
            ),
        ],
    ]
}

#[cfg(test)]
mod tests {
    use super::*;
    use rw_core::{StageSize, StageSizeMode};

    fn player_state() -> AppState {
        AppState {
            player_only: true,
            has_started: false,
            custom_stage_size: StageSize::default(),
            stage_size: StageSizeMode::Full,
            ..Default::default()
        }
    }

    /// `render-interface.jsx:216` — プレイヤー画面で、プロジェクト ID が無いとき
    /// （= 既定プロジェクト）だけホームページの初期化を行う。
    #[test]
    fn homepage_is_the_player_document_with_the_default_project() {
        let mut state = player_state();
        assert!(is_homepage(&state));
        state.project_id = Some("0".to_owned());
        assert!(is_homepage(&state));
        state.project_id = Some("60917032".to_owned());
        assert!(
            !is_homepage(&state),
            "a project page must keep featured collapsed"
        );
        state.project_id = None;
        // `/1` (unshared) keeps the route id, so the input shows it and the grid stays
        // collapsed like TurboWarp.
        state.requested_project_id = Some("1".to_owned());
        assert!(
            !is_homepage(&state),
            "a requested project id is not the default project"
        );
        state.requested_project_id = None;
        state.fullscreen = true;
        assert!(!is_homepage(&state), "fullscreen is not the homepage");
        state.fullscreen = false;
        state.embedded = true;
        assert!(!is_homepage(&state), "embeds are not the homepage");
        state.embedded = false;
        state.player_only = false;
        assert!(!is_homepage(&state), "the editor is not the homepage");
    }

    /// `.footer-columns` は 200px 列の flex-wrap。列数は
    /// `floor(width / 200).max(1)`（interface.css:79-91）。
    #[test]
    fn footer_columns_wrap_like_flex_wrap() {
        assert_eq!(footer_rows(600.0), 1);
        assert_eq!(footer_rows(1280.0), 1);
        assert_eq!(footer_rows(599.0), 2, "599px fits two 200px columns");
        assert_eq!(footer_rows(400.0), 2);
        assert_eq!(footer_rows(399.0), 3, "one 200px column per row");
        assert_eq!(footer_rows(100.0), 3);
    }

    /// `FeaturedProjects` は `opened: false` でマウントし（featured-projects.jsx:19-24）、
    /// `.opener-container`（同 44-56）が 155px の枠と「クリックしてプロジェクトの特集を
    /// みる。」を出す。クリックすると `handleOpenProjects`（同 38-42）が
    /// `.projects.opened { height: 310px }` に開く。ホームページの初回描画で、クリックを
    /// 待たずに一覧を出してはいけない（報告 1578000088318353490）。
    #[test]
    fn featured_projects_start_collapsed_until_the_opener_is_clicked() {
        use rw_bridge::NullRuntime;

        // featured-projects.css:34 (`.projects { height: 155px }`), :38-42 (`.opened`).
        assert_eq!(project_page::featured_box_height_for_test(false), 155.0);
        assert_eq!(project_page::featured_box_height_for_test(true), 310.0);

        let theme = Theme::default();
        let mut state = player_state();
        state.project_id = Some("0".to_owned());
        let mut rt = NullRuntime::default();
        let ctx = egui::Context::default();
        let mut frame = |ctx: &egui::Context, state: &mut AppState, rt: &mut NullRuntime| {
            let mut bottom = 0.0;
            let mut output = ctx.run_ui(
                egui::RawInput {
                    screen_rect: Some(Rect::from_min_size(
                        egui::Pos2::ZERO,
                        egui::Vec2::new(1280.0, 720.0),
                    )),
                    ..Default::default()
                },
                |ui| bottom = sections(ui, state, rt, &theme, 399.0, 190.0, 482.0),
            );
            output.textures_delta.clear();
            bottom
        };
        let first = frame(&ctx, &mut state, &mut rt);
        let second = frame(&ctx, &mut state, &mut rt);
        // `.footer` の `View studio on Scratch.`（16px の line box）までで 493px。
        // 開いた 310px の枠（2 行のカード 306px + `inline-block` の 4px）なら
        // 155px 下の 648px になるので、特別なキャプチャ用モードでなくても区別できる。
        assert!(
            (first - 493.0).abs() < 1.0,
            "featured grid must start collapsed (155px): {first}"
        );
        assert!(
            (second - first).abs() < f32::EPSILON,
            "the next frame must keep the grid collapsed: {first} -> {second}"
        );
        project_page::open_featured_projects_for_test(&ctx);
        let expanded = frame(&ctx, &mut state, &mut rt);
        assert!(
            expanded > 640.0,
            "the opener must expand the grid to 310px: {expanded}"
        );
    }

    fn footer_rows(width: f32) -> usize {
        let per_row = ((width / FOOTER_SECTION_W).floor() as usize).max(1);
        3_usize.div_ceil(per_row)
    }
}
