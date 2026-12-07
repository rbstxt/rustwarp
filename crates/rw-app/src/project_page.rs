//! **Web 版プロジェクトページ（プレイヤー画面）** — TurboWarp の本家 UI を 1:1 で再現する。
//!
//! 一次ソース:
//! - `reference/scratch-gui/src/playground/render-interface.jsx` … ページ全体の構成
//!   （`isHomepage = isPlayerOnly && !isFullScreen` のときだけ `ProjectInput` /
//!   `CloudVariableBadge` / `Description` / `FeaturedProjects` / `Footer` を出す）。
//! - `reference/scratch-gui/src/playground/interface.css` … `p` / `h3` / `.section` の
//!   寸法と余白（`.footer*` は `crate::homepage` が持つ）。
//! - `reference/scratch-gui/src/components/tw-description/{description.jsx,description.css}`
//!   … Instructions / Notes and Credits と `@user` `#tag` `https?://` のリンク化。
//! - `reference/scratch-gui/src/components/tw-project-input/{project-input.jsx,project-input.css}`
//!   … ステージ直下の Scratch URL / ID 入力欄。
//! - `reference/scratch-gui/src/components/tw-featured-projects/*` +
//!   `components/tw-studioview/*` … Featured projects（スタジオ `27205657`）。
//! - `reference/scratch-gui/src/lib/tw-project-meta-fetcher-hoc.jsx` … メタデータ取得元
//!   （`https://trampoline.turbowarp.org/api/projects/<id>`）と `document.title` の規則。
//!
//! レイアウトは CSS のボックスモデルをそのまま写す。`.player-only .center` は
//! `margin: auto` の 480px カラム（`render-interface.jsx` の
//! `width: max(480, customStageSize.width) + 2`）で、その中に stage header / stage が入り、
//! その下に `.section { margin: 8px 0 }` が縦に並ぶ。

use egui::{
    Align2, Color32, CornerRadius, CursorIcon, Pos2, Rect, Sense, Stroke, StrokeKind, Ui, pos2, vec2,
};
use rw_bridge::Runtime;
use rw_core::{AppState, Command, FeaturedProject};
use rw_theme::{
    Theme,
    text::{self, Overflow, TextStyle},
};

/// `.section { margin: 8px 0 8px 0 }`（scratch-gui playground/interface.css:61-63）。
const SECTION_MARGIN: f32 = 8.0;

/// スタジオ ID。`render-interface.jsx:295` の `<FeaturedProjects studio="27205657" />`。
pub const FEATURED_STUDIO_ID: &str = "27205657";

/// `STAGE_BORDER`（`.stage { border: 1px solid $ui-black-transparent }`、
/// scratch-gui components/stage/stage.css）。
pub const STAGE_BORDER: f32 = 1.0;

// ============================================================================
// `<title>` — scratch-gui playground/render-interface.jsx:186-197
// ============================================================================

/// `handleUpdateProjectTitle` をそのまま移植する。
///
/// ```text
/// if (isDefault || !title) document.title = `${APP_NAME} - ${defaultTitle}`;
/// else                     document.title = `${title} - ${APP_NAME}`;
/// ```
///
/// `defaultTitle` は `defineMessages.defaultTitle` = `"Run Scratch projects faster"`
/// （`tw.guiDefaultTitle`、`render-interface.jsx:60-65`）。
pub fn document_title(project_title: &str, is_default: bool, app_name: &str) -> String {
    if is_default || project_title.is_empty() {
        let default_title = rw_i18n::t("tw.guiDefaultTitle", "Run Scratch projects faster");
        format!("{app_name} - {default_title}")
    } else {
        format!("{project_title} - {app_name}")
    }
}

// ============================================================================
// スクロール可能なページ本文
// ============================================================================

/// ステージ下の `.section` 群（入力欄 → cloud badge → description → 説明 → featured）。
///
/// `render-interface.jsx:255-300` の `isHomepage` ブロックと同じ順序で並べる。
///
/// 縦のリズムは CSS の margin collapsing をそのまま写す:
/// `.section { margin: 8px 0 8px 0 }`（interface.css:61-63）の中に
/// `.badge` / `.description` の `margin: 5px 0 8px 0` が入るが、`.section` には
/// border も padding も無いので子の margin は親の margin と相殺され、隣り合う
/// ブロックの間隔は常に `max(8, 5..8) = 8px` になる。したがってここでは各ブロックの
/// 境界ボックスの下端だけを返し、ブロック間に `SECTION_MARGIN` を 1 回だけ足す。
///
/// 戻り値は最後のブロックの下端（footer を引く前）。
#[allow(clippy::too_many_arguments)]
/// プレイヤー文書の本文色（`color: inherit` の継承元）。
///
/// TurboWarp の `.container`（`playground/interface.css:29-34`）は色を指定せず、
/// ページは `color-scheme` だけを切り替える（`scratch-gui` GUI テーマの
/// `lib/themes/gui/dark.js:2`）。そこで本文色は UA の既定 `canvastext`、つまり
/// light は `#000000`、dark は `#ffffff` になる。テーマの `$page-foreground` は
/// dark が `#eeeeee`（`lib/themes/gui/dark.js:35`）で、`credits.css:12` と
/// addon settings だけが使う値なのでプレイヤー本文には使わない。
pub(crate) fn document_foreground(theme: &Theme) -> Color32 {
    if theme.color_scheme == rw_theme::Mode::Dark {
        Color32::WHITE
    } else {
        theme.page_foreground
    }
}

/// 不透明な下地の上のテキストを Blink と同じ LCD（サブピクセル）カバレッジで描く。
///
/// プレイヤー文書の本文（`<p>`）は参照でもグレースケールだが、**不透明な箱の上に載る
/// フォーム部品**（focused な `<input>`、`ReactTooltip`）は Chromium が LCD で
/// ラスタライズする。参照画像の入力欄は `197,239,255`、tooltip は `253,237,234` の
/// ような色フリンジを持つ。`text::paint_opaque` が同じラスタライザを通す
/// （`rw-theme/src/text/opaque.rs`）。native / ズーム時はグレースケールへ落とす。
fn paint_lcd_aligned(
    painter: &egui::Painter,
    anchor: Pos2,
    align: Align2,
    value: &str,
    style: TextStyle,
    color: Color32,
    background: Color32,
) {
    let layout = text::layout(painter.ctx(), value, style, Overflow::Visible);
    // `rw_theme::text::aligned_position` と同じ配置（CSS 行ボックスの左上）。
    let mut position = align.anchor_size(anchor, layout.size).min;
    if align.y() == egui::Align::Center {
        position.y = position.y.round();
    }
    #[cfg(target_arch = "wasm32")]
    {
        if color.a() == u8::MAX
            && text::paint_opaque(
                painter.ctx(),
                painter,
                Rect::from_min_size(position, layout.size),
                &layout,
                color,
                background,
            )
            .is_some()
        {
            return;
        }
    }
    #[cfg(not(target_arch = "wasm32"))]
    let _ = background;
    layout.paint(painter, position, color);
}

#[cfg(target_arch = "wasm32")]
#[wasm_bindgen::prelude::wasm_bindgen]
extern "C" {
    #[wasm_bindgen(catch, js_name = rustwarpRootFontSize)]
    fn root_font_size() -> Result<f32, wasm_bindgen::JsValue>;
    #[wasm_bindgen(catch, js_name = rustwarpTakePlayerWheel)]
    pub(crate) fn take_player_wheel() -> Result<Vec<f32>, wasm_bindgen::JsValue>;
    #[wasm_bindgen(catch, js_name = rustwarpFeaturedScrollOffset)]
    fn featured_scroll_offset() -> Result<f32, wasm_bindgen::JsValue>;
    #[wasm_bindgen(catch, js_name = rustwarpSyncFeaturedScrollbar)]
    fn present_featured_scrollbar(geometry: &[f32], dark: bool) -> Result<(), wasm_bindgen::JsValue>;
}

#[cfg(target_arch = "wasm32")]
pub fn browser_root_font_size() -> Option<f32> {
    root_font_size().ok()
}

#[cfg(target_arch = "wasm32")]
fn featured_scrollbar_id() -> egui::Id {
    egui::Id::new("rw_featured_scrollbar")
}

#[cfg(target_arch = "wasm32")]
pub fn reset_featured_scrollbar(ctx: &egui::Context) {
    ctx.data_mut(|data| data.remove::<[f32; 8]>(featured_scrollbar_id()));
}

#[cfg(target_arch = "wasm32")]
pub fn sync_featured_scrollbar(ctx: &egui::Context, theme: &Theme, modal_open: bool) {
    let geometry = ctx.data(|data| data.get_temp::<[f32; 8]>(featured_scrollbar_id()));
    let geometry = geometry
        .as_ref()
        .filter(|_| !modal_open && rw_theme::foreground_popups(ctx).is_empty());
    let _ = present_featured_scrollbar(
        geometry.map_or(&[], |v| v.as_slice()),
        theme.color_scheme == rw_theme::Mode::Dark,
    );
}

/// Hides the DOM focus ring of the URL input while a canvas-drawn modal or menu covers it: the
/// ring's element is layered above the whole egui canvas.
#[cfg(target_arch = "wasm32")]
pub fn sync_input_ring(ctx: &egui::Context, modal_open: bool) {
    let popups = rw_theme::foreground_popups(ctx);
    probe(|p| {
        p.project_input_covered = modal_open
            || p.project_input_box.is_some_and(|[x, y, w, h]| {
                let input = Rect::from_min_size(pos2(x, y), vec2(w, h));
                popups.iter().any(|&[x, y, w, h]| {
                    Rect::from_min_size(pos2(x, y), vec2(w, h)).intersects(input)
                })
            });
    });
}

#[allow(clippy::too_many_arguments)]
pub fn sections(
    ui: &mut Ui,
    state: &mut AppState,
    rt: &mut dyn Runtime,
    theme: &Theme,
    col_x: f32,
    y: f32,
    col_w: f32,
    featured: &mut FeaturedProjects,
) -> f32 {
    let mut y = y + SECTION_MARGIN;

    // `<div className={styles.section}><ProjectInput /></div>`（render-interface.jsx:263-265）
    y = project_input(ui, state, rt, theme, col_x, y, col_w) + SECTION_MARGIN;

    // `hasCloudVariables && projectId !== '0'`（render-interface.jsx:266-272）
    let has_real_project_id = state
        .project_id
        .as_deref()
        .is_some_and(|id| !id.is_empty() && id != "0");
    if state.has_cloud_variables && has_real_project_id {
        y = cloud_variable_badge(ui, state, col_x, y, col_w, theme) + SECTION_MARGIN;
    }

    // `description.instructions || description.credits`（render-interface.jsx:273-281）
    if !state.instructions.is_empty() || !state.credits.is_empty() {
        y = description(ui, state, col_x, y, col_w, theme) + SECTION_MARGIN;
    }

    // `tw.home.description` の `<p>`（render-interface.jsx:282-292）。
    // `<p> { font-size: 1rem; line-height: 1.5em }`（css/typography.css:10-12）で
    // `interface.css:6-11` の `p { margin: 0 }` なので、`.section` の 8px だけが効く。
    let intro = rw_i18n::t_args(
        "tw.home.description",
        "{APP_NAME} is a Scratch mod that compiles projects to JavaScript to make them run really fast. Try it out by inputting a project ID or URL above or choosing a featured project below.",
        &[("APP_NAME", "RustWarp")],
    );
    let size = rw_theme::typography::PARAGRAPH_FONT_SIZE * rw_theme::player_rem_scale(ui.ctx());
    let intro_style = TextStyle::gui(size).line_height(size * 1.5); // css/typography.css:10-12
    let intro_layout = text::layout(ui.ctx(), &intro, intro_style, Overflow::Wrap(col_w));
    // `<p>` inherits the `dir="rtl"` container's text alignment (render-interface.jsx:232), so
    // Blink right-aligns each wrapped line. Mirror each line inside the column.
    let intro_rtl = rw_i18n::is_rtl();
    {
        let mut top = y;
        for line in &intro_layout.lines {
            let line_w = text::measure(ui.ctx(), &line.text, intro_style).x;
            let x = if intro_rtl { col_x + col_w - line_w } else { col_x };
            text::paint_baseline(
                ui.painter(),
                pos2(x, top + line.baseline),
                &line.text,
                intro_style,
                document_foreground(theme),
            );
            top += line.height;
        }
    }
    probe(|p| {
        p.intro = Some(rect_array(Rect::from_min_size(pos2(col_x, y), intro_layout.size)));
        let mut top = y;
        p.intro_lines = intro_layout
            .lines
            .iter()
            .map(|line| {
                let line_w = text::measure(ui.ctx(), &line.text, intro_style).x;
                let x = if intro_rtl { col_x + col_w - line_w } else { col_x };
                let rect = Rect::from_min_size(pos2(x, top), vec2(line_w, line.height));
                top += line.height;
                rect_array(rect)
            })
            .collect();
    });
    y += intro_layout.size.y + SECTION_MARGIN;

    // `<div className={styles.section}><FeaturedProjects studio="27205657" /></div>`
    // （render-interface.jsx:294-297）。`.container { margin-bottom: 8px }`
    // （featured-projects.css:3-5）も相殺して 8px になる。
    featured_projects(ui, state, rt, col_x, y, col_w, theme, featured)
}

/// `stage-player` のピクセル比較用の簡易描画。
///
/// キャプチャはライブの featured feed を出さない（`docs/pixel-parity.md`）ので、
/// 入力欄（フォーカス枠 + `https://scratch.mit.edu/projects/`）と tooltip、
/// `tw.home.description` の段落、そして `FeaturedProjects` の**プレースホルダ**だけを、
/// 通常と同じ座標で描く。
pub fn pixel_capture_sections(
    ui: &mut Ui,
    theme: &Theme,
    col_x: f32,
    y: f32,
    col_w: f32,
) -> f32 {
    // `<input>` は `width: 100%`（components/tw-project-input/project-input.css:5-6）だけで、
    // `box-sizing` を上書きする CSS は無いので content-box。UA の `input { padding: 1px 2px }`
    // が左右 2px・上下 1px を足すため、border box はカラム幅 + 4px の 486px、
    // 高さは `line-height: 32px`（同 :6）+ 1px*2 の 34px になる。
    // `reference/stage-player/layout.json` の `input` も `[399, 470, 486, 34]`。
    const INPUT_PAD_X: f32 = 2.0;
    const INPUT_PAD_Y: f32 = 1.0;
    const INPUT_LINE_HEIGHT: f32 = 32.0;
    let input = Rect::from_min_size(
        pos2(col_x, y + SECTION_MARGIN),
        vec2(
            col_w + INPUT_PAD_X * 2.0,
            INPUT_LINE_HEIGHT + INPUT_PAD_Y * 2.0,
        ),
    );
    // TurboWarp's `<input>` keeps its UA outline, so a focused field shows Chrome's
    // `:focus-visible` ring. Its colour depends on the platform and the scheme, so on wasm32 the
    // browser paints it from `web/project-page-focus.js`, positioned by the same probe the DOM
    // focus proxy reads (`page_focus_items_json`). Native has no browser, so keep the canonical
    // capture colour there.
    //
    // `reference/stage-player/reference.png` paints the Linux Chromium ring: a 2px band just
    // outside the border box (left x 398-399, top y 469-470) in `#005fcc`, with a rounded corner.
    #[cfg(target_arch = "wasm32")]
    probe(|p| {
        p.project_input = Some(rect_array(input));
        p.project_input_box = Some(rect_array(input));
        p.project_input_text = "https://scratch.mit.edu/projects/".to_owned();
        p.project_input_focused = true;
        p.project_input_dark = false;
    });
    #[cfg(not(target_arch = "wasm32"))]
    ui.painter().rect_stroke(
        input,
        4,
        Stroke::new(2.0, Color32::from_rgb(16, 16, 16)),
        StrokeKind::Middle,
    );
    // 入力欄の背景は `background-color: transparent`（project-input.css:7）なので、
    // 透けるのは `.container` の `$page-background`（playground/interface.css:29-34）。
    // 不透明な下地の上なので Blink は LCD（サブピクセル）カバレッジで描く —
    // 参照画像の入力欄テキストには `197,239,255` のような色フリンジが乗っている。
    paint_lcd_aligned(
        ui.painter(),
        pos2(input.left() + INPUT_PAD_X, input.center().y),
        Align2::LEFT_CENTER,
        "https://scratch.mit.edu/projects/",
        TextStyle::gui(23.0).line_height(INPUT_LINE_HEIGHT),
        // `.input:focus { opacity: 1 }` と `.container { color: $page-foreground }`。
        // 参照画像の入力欄は focused なので不透明度 1 の黒。
        document_foreground(theme),
        theme.page_background,
    );
    // `data-tip` を持つ wrapper `<div>`（project-input.jsx:110-113）は `.section` の
    // 内容幅（= `col_w`）で、`<input>` は UA padding の分だけ 4px はみ出す。
    // `ReactTooltip` はこの div を基準に中央寄せするので、アンカーははみ出す前の幅。
    let input_wrapper = Rect::from_min_size(input.min, vec2(col_w, input.height()));
    tooltip(
        ui,
        theme,
        input_wrapper,
        &rw_i18n::t(
            "tw.input.tooltip",
            "Copy and paste a Scratch project link here!",
        ),
    );

    let intro = rw_i18n::t_args(
        "tw.home.description",
        "{APP_NAME} is a Scratch mod that compiles projects to JavaScript to make them run really fast. Try it out by inputting a project ID or URL above or choosing a featured project below.",
        &[("APP_NAME", "RustWarp")],
    );
    let intro_layout = text::layout(
        ui.ctx(),
        &intro,
        TextStyle::gui(16.0).line_height(24.0),
        Overflow::Wrap(col_w),
    );
    let intro_y = input.bottom() + SECTION_MARGIN;
    intro_layout.paint(ui.painter(), pos2(col_x, intro_y), document_foreground(theme));
    // `<div className={styles.section}><FeaturedProjects studio="27205657" /></div>`
    // （render-interface.jsx:294-297）が段落の 8px 下に来る。
    let featured_y = intro_y + intro_layout.size.y + SECTION_MARGIN;
    let featured_h = featured_placeholders(ui, theme, col_x, featured_y, col_w);
    probe(|p| {
        p.featured = Some(rect_array(Rect::from_min_size(
            pos2(col_x, featured_y),
            vec2(col_w, featured_h),
        )));
    });
    featured_y + featured_h
}

/// `StudioView` のプレースホルダ（`addPlaceholders`）だけを描く。
///
/// 参照画像の `FeaturedProjects` はライブのスタジオ feed を待つ間
/// `StudioView.PLACEHOLDER_COUNT = 9` 個（studioview.js:316）の空き枠を並べる。
/// 各枠は `.studioview-project, .studioview-placeholder { display: inline-block;
/// width: 144px; padding: 3px; margin-bottom: 1px; margin-right: 1px }`
/// （studioview.css:25-31）、サムネイルは `.studioview-thumbnail { width: 144px;
/// height: 108px }`（studioview.css:71-74）、タイトルは `.studioview-title
/// { height: 20px; margin-top: 2px }`、作者は `.studioview-author { height: 18px }`
/// （studioview.css:100-105）。
///
/// 塗りは `.studioview-placeholder .studioview-thumbnail/.studioview-title/
/// .studioview-author { background-color: currentColor; opacity: 0.1 }`
/// （studioview.css:91-95）。`currentColor` は `.container` の
/// `color: $page-foreground`（#000000、light.js:77）なので、白地では
/// `0.1` の黒 = RGB 229（実測値と一致）。
///
/// `FeatureProjects` の枠は `.projects { height: 155px }`（featured-projects.css:33-35）で、
/// `.studioview-list { overflow-y: scroll }`（studioview.css:16-20）がこの高さで切る。
fn featured_placeholders(ui: &Ui, theme: &Theme, x: f32, y: f32, width: f32) -> f32 {
    // studioview.js:316
    const PLACEHOLDER_COUNT: usize = 9;
    // studioview.css:25-31
    const CARD_W: f32 = 144.0;
    const CARD_PAD: f32 = 3.0;
    const CARD_MARGIN_RIGHT: f32 = 1.0;
    // studioview.css:71-74,100-105
    const THUMB_H: f32 = 108.0;
    const TITLE_H: f32 = 20.0;
    const TITLE_GAP: f32 = 2.0;
    const AUTHOR_H: f32 = 18.0;
    // featured-projects.css:33-35,40-42
    const COLLAPSED_H: f32 = 155.0;

    let card_outer_w = CARD_W + CARD_PAD * 2.0 + CARD_MARGIN_RIGHT;
    let cols = ((width / card_outer_w).floor() as usize).max(1);
    // `opacity: 0.1` の `currentColor`（= `$page-foreground`）を白地に合成した色。
    let well_fill = theme.page_foreground.gamma_multiply(0.1);

    for index in 0..PLACEHOLDER_COUNT {
        let col = index % cols;
        let row = index / cols;
        let card_x = x + col as f32 * card_outer_w;
        let card_top = y + row as f32 * (THUMB_H + TITLE_GAP + TITLE_H + AUTHOR_H + CARD_PAD * 2.0);
        // 155px の枠で切れるので、はみ出す行は描かない（`overflow-y: scroll`）。
        if card_top + CARD_PAD >= y + COLLAPSED_H {
            break;
        }
        let inner_x = card_x + CARD_PAD;
        let inner_y = card_top + CARD_PAD;
        ui.painter().rect_filled(
            Rect::from_min_size(pos2(inner_x, inner_y), vec2(CARD_W, THUMB_H)),
            0.0,
            well_fill,
        );
        // `.studioview-placeholder .studioview-title { border-radius: 2px 2px 2px 0;
        // width: 100% }` と `.studioview-author { border-radius: 0 0 2px 2px;
        // width: 50% }`（studioview.css:106-113）。
        ui.painter().rect_filled(
            Rect::from_min_size(
                pos2(inner_x, inner_y + THUMB_H + TITLE_GAP),
                vec2(CARD_W, TITLE_H),
            ),
            CornerRadius {
                nw: 2,
                ne: 2,
                sw: 0,
                se: 2,
            },
            well_fill,
        );
        ui.painter().rect_filled(
            Rect::from_min_size(
                pos2(inner_x, inner_y + THUMB_H + TITLE_GAP + TITLE_H),
                vec2(CARD_W * 0.5, AUTHOR_H),
            ),
            CornerRadius {
                nw: 0,
                ne: 0,
                sw: 2,
                se: 2,
            },
            well_fill,
        );
    }
    COLLAPSED_H
}

// ============================================================================
// レイアウト検証用フック（`window.__rustwarpProjectPage()`）
// ============================================================================

/// ページ UI の矩形を Playwright に渡すための記録。
///
/// `web/tests/project-page.mjs` が「ステージ下に何がどの矩形で描かれたか」を
/// 数値で確かめる。画面には出さない（wasm 内の thread_local のみ）。
/// リンクは座標と URL を、カードは座標とプロジェクト ID を持つ。
#[derive(Clone, Debug, Default)]
pub struct PageProbe {
    pub stage_frame: Option<[f32; 4]>,
    pub project_input: Option<[f32; 4]>,
    /// The `<input>`'s border box (`project-input` content width + UA `padding: 1px 2px`,
    /// project-input.css:5-6 and the UA sheet). `project_input` is the `.section` width that
    /// `web/tests/project-page.mjs` compares against the stage; the DOM focus proxy needs the
    /// real border box to draw the browser's `:focus-visible` outline at the right place.
    pub project_input_box: Option<[f32; 4]>,
    pub cloud_badge: Option<[f32; 4]>,
    pub description: Option<[f32; 4]>,
    pub intro: Option<[f32; 4]>,
    pub featured: Option<[f32; 4]>,
    pub footer_top: Option<f32>,
    /// 文書の高さ（`show_player` が確定させたコンテンツ下端）。ウィンドウの高さに
    /// 依存してはならない（TurboWarp の `html, body` は内容の高さ）。
    pub document_bottom: Option<f32>,
    /// メニューバーの「See inside」/「See Project Page」ボタン（rw-gui が記録）。
    pub toggle_button: Option<[f32; 4]>,
    /// 折り返された段落の行矩形。
    pub intro_lines: Vec<[f32; 4]>,
    /// クリック可能なリンク（`@user` / `#tag` / `https?://`）の矩形と URL。
    pub links: Vec<([f32; 4], String)>,
    /// featured project カードの矩形とプロジェクト ID。
    pub cards: Vec<([f32; 4], String)>,
    /// このフレームでマウスが乗っているリンクの矩形（ヒットテストの確認用）。
    pub hovered_links: Vec<[f32; 4]>,
    /// egui が認識しているポインタ位置（CSS px）。
    pub pointer: Option<[f32; 2]>,
    /// `View project on Scratch` のリンク矩形。
    pub view_on_scratch: Option<[f32; 4]>,
    /// `View project on Scratch` の遷移先 URL（`<a href>` 相当）。
    pub view_on_scratch_url: String,
    /// `View project on Scratch` がキーボードフォーカスを持つか。
    pub view_on_scratch_focused: bool,
    /// 入力欄の現在値（フォーカス中は編集中のテキスト）。
    pub project_input_text: String,
    /// 入力欄がキーボードフォーカスを持つか（DOM focus proxy 用）。
    pub project_input_focused: bool,
    /// Whether the page's `color-scheme` is dark. The DOM focus proxy uses it so the browser
    /// paints the native focus ring for the theme TurboWarp renders (`scratch-gui`
    /// `lib/themes/gui/dark.js:2` sets `color-scheme: dark`, and `global-styles.css:7` applies it
    /// to `:root`). The `<input>`'s UA outline is only drawn by the browser, so letting the DOM
    /// paint it is the only way to stay correct across platforms.
    pub project_input_dark: bool,
    /// Whether a modal or menu covers the input, so its DOM focus ring must not show.
    pub project_input_covered: bool,
    /// このフレームでクリックされたリンクの遷移先（`@user` / `#tag` / URL /
    /// `View project on Scratch` / スタジオ）。ヘッドレス環境では `window.open` が
    /// 観測できないことがあるため、クリックが実際に届いたかをここで確かめる。
    pub clicks: Vec<String>,
    /// 記録したフレーム数（Playwright が 0 より大きいことを待つ）。
    pub frames: u64,
}

impl PageProbe {
    #[cfg_attr(not(target_arch = "wasm32"), allow(dead_code))]
    fn to_json(&self) -> String {
        let rect = |r: &Option<[f32; 4]>| match r {
            Some(v) => serde_json::json!(v),
            None => serde_json::Value::Null,
        };
        serde_json::json!({
            "stageFrame": rect(&self.stage_frame),
            "projectInput": rect(&self.project_input),
            "projectInputBox": rect(&self.project_input_box),
            "cloudBadge": rect(&self.cloud_badge),
            "description": rect(&self.description),
            "intro": rect(&self.intro),
            "featured": rect(&self.featured),
            "footerTop": self.footer_top,
            "documentBottom": self.document_bottom,
            "toggleButton": rect(&self.toggle_button),
            "introLines": self.intro_lines,
            "links": self
                .links
                .iter()
                .map(|(r, url)| serde_json::json!({"rect": r, "url": url}))
                .collect::<Vec<_>>(),
            "cards": self
                .cards
                .iter()
                .map(|(r, id)| serde_json::json!({"rect": r, "id": id}))
                .collect::<Vec<_>>(),
            "hoveredLinks": self.hovered_links,
            "pointer": self.pointer,
            "viewOnScratch": rect(&self.view_on_scratch),
            "viewOnScratchUrl": self.view_on_scratch_url,
            "viewOnScratchFocused": self.view_on_scratch_focused,
            "projectInputText": self.project_input_text,
            "projectInputFocused": self.project_input_focused,
            "projectInputDark": self.project_input_dark,
            "clicks": self.clicks,
            "frames": self.frames,
        })
        .to_string()
    }
}

#[cfg(target_arch = "wasm32")]
thread_local! {
    static PAGE_PROBE: std::cell::RefCell<PageProbe> =
        std::cell::RefCell::new(PageProbe::default());
}

/// `ProjectInput` -> `setProjectId` -> `location.href = '/<id>'`.
///
/// `lib/tw-navigation-utils.js:5-11` navigates the document under the wildcard router, so
/// TurboWarp's history is `[/, /<id>]` (measured; a fresh document load, not a
/// `history.pushState`). The web runtime forwards that to the host, which sets
/// `location.href`; a runtime without a document (native tests) keeps loading in place.
fn navigate_project_route(rt: &mut dyn Runtime, id: &str) {
    #[cfg(target_arch = "wasm32")]
    {
        rt.send(Command::Raw {
            method: "tw.openProjectRoute".into(),
            args_json: serde_json::json!([id]).to_string(),
        });
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        rt.send(Command::LoadProjectId {
            id: id.to_owned(),
        });
    }
}

fn probe(update: impl FnOnce(&mut PageProbe)) {
    #[cfg(target_arch = "wasm32")]
    PAGE_PROBE.with(|slot| update(&mut slot.borrow_mut()));
    #[cfg(not(target_arch = "wasm32"))]
    let _ = update;
}

/// ページ描画の開始時に呼ぶ。毎フレームの記録をリセットする。
///
/// `See inside` / `See Project Page` の矩形はメニューバーが先に描くので
/// （`rw_gui::menu_bar` が egui の temp data に置く）、ここで引き継ぐ。
pub fn probe_begin_frame(ctx: &egui::Context) {
    let toggle = ctx.data(|d| {
        d.get_temp::<[f32; 4]>(egui::Id::unique("rw_player_toggle_rect"))
    });
    probe(|p| {
        let frames = p.frames + 1;
        // `clicks` is a session log: keep it across frames so a click that happened
        // between two probes is still visible to the test.
        let clicks = std::mem::take(&mut p.clicks);
        *p = PageProbe {
            frames,
            toggle_button: toggle,
            clicks,
            ..PageProbe::default()
        };
    });
}

fn rect_array(rect: Rect) -> [f32; 4] {
    [rect.min.x, rect.min.y, rect.width(), rect.height()]
}

/// ステージ枠の矩形を記録する（Playwright が「ページ本文が stage の下にある」ことを確かめる）。
pub fn probe_stage_frame(frame: Rect) {
    probe(|p| p.stage_frame = Some(rect_array(frame)));
}

/// Playwright から `window.__rustwarpProjectPage()` で読む JSON。
#[cfg(target_arch = "wasm32")]
pub fn probe_json() -> String {
    PAGE_PROBE.with(|slot| slot.borrow().to_json())
}

/// One focusable element the project page hosts in its DOM focus-proxy shadow tree.
#[cfg(target_arch = "wasm32")]
#[derive(Clone, Debug)]
pub struct PageFocusItem {
    /// Stable order for the Tab sequence (assigned in visual reading order).
    pub order: usize,
    /// `input` (the Scratch URL field) or `link` (an `<a href>`).
    pub kind: &'static str,
    /// Accessible label / field value.
    pub text: String,
    /// Absolute CSS-pixel rect on the page (`[x, y, w, h]`), used to position the proxy.
    pub rect: [f32; 4],
    /// Activation target: the URL to open for a link, or empty for the input.
    pub href: String,
    /// Whether the element currently has keyboard focus.
    pub focused: bool,
    /// Whether the field is a `type="text"` input (for the proxy's `value` handling).
    pub value: String,
}

/// Every focusable project-page element, in DOM (Tab) order, for the wasm host's focus proxy.
///
/// The project page is drawn on the single egui canvas, which eframe makes one focusable
/// element, so a real browser Tab never reaches the individual links/input the way TurboWarp's
/// DOM does (`playground/render-interface.jsx` renders them as real `<a>`/`<input>` nodes).
/// `web/project-page-focus.js` mirrors this list into a visually transparent DOM shadow tree so
/// Tab and Shift+Tab walk the same elements in the same order with a visible ring.
///
/// Returns `{ "dark": bool, "covered": bool, "items": [...] }`: `dark` drives the proxy's `color-scheme` so the
/// browser paints the native `<input>` focus ring for the same theme TurboWarp uses.
#[cfg(target_arch = "wasm32")]
pub fn page_focus_items_json() -> String {
    PAGE_PROBE.with(|slot| {
        let probe = slot.borrow();
        let mut items = Vec::new();
        let mut order = 0usize;
        if let Some(rect) = probe.project_input {
            items.push(PageFocusItem {
                order,
                kind: "input",
                text: probe.project_input_text.clone(),
                rect: probe.project_input_box.unwrap_or(rect),
                href: String::new(),
                focused: probe.project_input_focused,
                value: probe.project_input_text.clone(),
            });
            order += 1;
        }
        if let Some(rect) = probe.view_on_scratch {
            items.push(PageFocusItem {
                order,
                kind: "link",
                text: rw_i18n::t("tw.viewOnScratch", "View project on Scratch"),
                rect,
                href: probe.view_on_scratch_url.clone(),
                focused: probe.view_on_scratch_focused,
                value: String::new(),
            });
            order += 1;
        }
        for (rect, url) in &probe.links {
            items.push(PageFocusItem {
                order,
                kind: "link",
                text: url.clone(),
                rect: *rect,
                href: url.clone(),
                focused: false,
                value: String::new(),
            });
            order += 1;
        }
        items.sort_by_key(|item| item.order);
        let items = items
            .iter()
            .map(|item| {
                serde_json::json!({
                    "order": item.order,
                    "kind": item.kind,
                    "text": item.text,
                    "rect": item.rect,
                    "href": item.href,
                    "focused": item.focused,
                    "value": item.value,
                })
            })
            .collect::<Vec<_>>();
        serde_json::json!({
            "dark": probe.project_input_dark,
            "covered": probe.project_input_covered,
            "items": items,
        })
        .to_string()
    })
}

/// `.center` の外側のフッター上端を Playwright に知らせる。
///
/// `{isHomepage && <Footer />}`（render-interface.jsx:302）の描画は
/// `crate::homepage::footer` が持つ（`.center` ではなくページ幅に置く）。
pub(crate) fn probe_footer_top(y: f32) {
    probe(|p| p.footer_top = Some(y));
}

/// 文書の高さ（= フッター下端）を Playwright に知らせる。
///
/// TurboWarp の `html, body` は内容の高さなので、この値はウィンドウの高さに依存
/// しない（`playground/interface.css:46-63`）。
pub(crate) fn probe_document_bottom(y: f32) {
    probe(|p| p.document_bottom = Some(y));
}

// ============================================================================
// tw-project-input — components/tw-project-input/project-input.{jsx,css}
// ============================================================================

/// プロジェクト URL 入力欄の egui Id。ホームページ層（`crate::homepage`）が
/// 既定プロジェクトの読み込み時にフォーカスするため、ここで 1 か所に持つ。
pub(crate) fn project_input_id() -> egui::Id {
    egui::Id::unique("tw_player_project_input")
}

const PROJECT_URL_PREFIX: &str = "https://scratch.mit.edu/projects/";

/// Full controlled input value (project-input.jsx:93-106).
/// Keep the requested route ID visible even when the project fails to load.
pub(crate) fn project_input_text(state: &AppState) -> String {
    let id = state
        .project_id
        .as_deref()
        .or(state.requested_project_id.as_deref())
        .filter(|id| !id.is_empty() && *id != "0")
        .unwrap_or("");
    format!("{PROJECT_URL_PREFIX}{id}")
}

/// Project URL input (project-input.css:4-15).
pub fn project_input(
    ui: &mut Ui,
    state: &mut AppState,
    rt: &mut dyn Runtime,
    theme: &Theme,
    col_x: f32,
    y: f32,
    col_w: f32,
) -> f32 {
    // `.section` 自体は 482px（stage 幅 + 2px）だが、`<input>` は UA の
    // `padding: 1px 2px` を持つ content-box なので border-box は +4px 広い。
    // 実測: section 482px / input 486×34（`.input { width: 100% }`、project-input.css:3-9）。
    let outer = Rect::from_min_size(pos2(col_x, y), vec2(col_w, 34.0));
    let rect = Rect::from_min_size(pos2(col_x, y), vec2(col_w + 4.0, 34.0));
    let input_id = project_input_id();
    // `.input { font-size: 23px; line-height: 32px }`（project-input.css:6-8）
    let input_style = TextStyle::gui(23.0).line_height(32.0);

    let last_id_key = input_id.with("last_project_id");
    let focus_orig_key = input_id.with("focus_orig");
    let dirty_key = input_id.with("dirty");
    let pending_select_key = input_id.with("pending_select_all");
    // `componentDidUpdate` が見るのは表示中の ID（`projectState.projectId`）なので、
    // ルート由来の `requested_project_id` も含めて比べる。
    let effective_id = state
        .project_id
        .clone()
        .or_else(|| state.requested_project_id.clone());
    let last_id = ui.ctx().data(|d| d.get_temp::<Option<String>>(last_id_key));
    let mut text_val = if last_id.as_ref() != Some(&effective_id) {
        ui.ctx()
            .data_mut(|d| d.insert_temp(last_id_key, effective_id.clone()));
        // `componentDidUpdate`: 既定プロジェクト以外になったら `this.input.blur()`（相手は
        // ページ遷移なので、RustWarp でもフォーカス枠と tooltip を消す）。
        let is_default_project = effective_id
            .as_deref()
            .is_none_or(|id| id.is_empty() || id == "0");
        if !is_default_project {
            ui.memory_mut(|m| m.surrender_focus(input_id));
        }
        project_input_text(state)
    } else {
        ui.ctx()
            .data(|d| d.get_temp::<String>(input_id))
            .unwrap_or_else(|| project_input_text(state))
    };
    let focused_before = ui.memory(|m| m.has_focus(input_id));
    if focused_before {
        // TurboWarp's `<input>` keeps its UA outline, so a focused field shows Chrome's
        // `:focus-visible` ring. Its colour is platform- and scheme-dependent (macOS Chrome dark
        // paints a light blue, Linux captures `#101010`/`#eeeeee`), so on wasm32 the browser draws
        // it from `web/project-page-focus.js` at the same rect; see `project_page`'s
        // `page_focus_items_json`. Native has no browser, so keep the canonical capture colour.
        #[cfg(not(target_arch = "wasm32"))]
        {
            let ring = if theme.color_scheme == rw_theme::Mode::Dark {
                theme.page_foreground
            } else {
                Color32::from_rgb(16, 16, 16)
            };
            let painter = ui.ctx().layer_painter(ui.layer_id());
            painter.rect_stroke(rect, 2, Stroke::new(2.0, ring), StrokeKind::Middle);
        }
    } else {
        let bg_resp = ui
            .interact(
                rect,
                ui.scope_id().with("tw_player_project_input_bg"),
                Sense::click(),
            )
            .on_hover_cursor(CursorIcon::Text);
        if bg_resp.clicked() {
            ui.memory_mut(|m| m.request_focus(input_id));
            ui.ctx()
                .data_mut(|d| d.insert_temp(pending_select_key, true));
        }
    }
    // `.input { opacity: 0.5 }` / `.input:focus { opacity: 1 }`（project-input.css:9,12-14）。
    // 色は `.container` から継承した `$page-foreground`（実測: light #000 / dark #fff）。
    let text_color = if focused_before {
        document_foreground(theme)
    } else {
        document_foreground(theme).gamma_multiply(0.5)
    };
    let text_rect = rect.shrink2(vec2(2.0, 1.0));
    let resp = ui.add(
        rw_theme::TextInput::unframed(&mut text_val, text_rect, input_style, text_color)
            .width(text_rect.width())
            .id(input_id),
    );
    // The focused input is transparent at full opacity (project-input.css:4-15)
    // over the opaque page background (playground/interface.css:40-46). Chromium
    // uses LCD text here. The prefilled URL fits with the caret at its end, so
    // the tile can cover its glyphs while the shared editor keeps painting the caret.
    #[cfg(target_arch = "wasm32")]
    if focused_before
        && resp.has_focus()
        && crate::homepage::is_homepage(state)
        && text_val == project_input_text(state)
        && egui::TextEdit::load_state(ui.ctx(), input_id)
            .and_then(|edit| edit.cursor.char_range()?.single())
            .is_some_and(|cursor| cursor.index.0 == text_val.chars().count())
    {
        let layout = text::layout(ui.ctx(), &text_val, input_style, Overflow::Visible);
        if layout.size.x <= text_rect.width() && layout.size.y <= text_rect.height() {
            let top_left = pos2(text_rect.left(), resp.rect.center().y - layout.size.y / 2.0);
            let line_box = Rect::from_min_size(top_left, layout.size);
            let mut clip = text_rect;
            // Leave the existing blinking caret (including its antialiased edge) visible.
            clip.max.x = line_box.right() - ui.visuals().text_cursor.stroke.width;
            if clip.is_positive() {
                let _ = text::paint_opaque(
                    ui.ctx(),
                    &ui.painter_at(clip),
                    line_box,
                    &layout,
                    text_color,
                    theme.page_background,
                );
            }
        }
    }
    if resp.hovered() {
        ui.ctx().set_cursor_icon(CursorIcon::Text);
    }
    // `handleFocus` → `e.target.select()`（project-input.jsx:80-84）と
    // `componentDidUpdate` の `selectionStart = value.length`（project-input.jsx:49-52）。
    let pending_select = ui
        .ctx()
        .data(|d| d.get_temp::<bool>(pending_select_key))
        .unwrap_or(false);
    if resp.gained_focus() || (resp.has_focus() && pending_select) {
        if resp.gained_focus() {
            ui.ctx().data_mut(|d| {
                d.insert_temp(focus_orig_key, text_val.clone());
                d.insert_temp(dirty_key, false);
            });
        }
        ui.ctx()
            .data_mut(|d| d.insert_temp(pending_select_key, false));
        if text_val != PROJECT_URL_PREFIX
            && let Some(mut edit_state) = egui::TextEdit::load_state(ui.ctx(), input_id)
        {
            let len = text_val.chars().count();
            edit_state
                .cursor
                .set_char_range(Some(egui::text::CCursorRange::two(
                    egui::text::CCursor::new(0),
                    egui::text::CCursor::new(len),
                )));
            egui::TextEdit::store_state(ui.ctx(), input_id, edit_state);
        }
        ui.ctx().request_repaint();
    }
    if resp.changed() {
        // React's controlled input restores the prefix after every edit and keeps
        // the first run of digits (project-input.jsx:65-79, 93-106).
        let id = text_val
            .split(|c: char| !c.is_ascii_digit())
            .find(|part| !part.is_empty())
            .filter(|id| *id != "0")
            .unwrap_or_default();
        let canonical = format!("{PROJECT_URL_PREFIX}{id}");
        if text_val != canonical {
            text_val = canonical;
            if let Some(mut edit_state) = egui::TextEdit::load_state(ui.ctx(), input_id) {
                edit_state
                    .cursor
                    .set_char_range(Some(egui::text::CCursorRange::one(egui::text::CCursor::new(
                        text_val.len(),
                    ))));
                egui::TextEdit::store_state(ui.ctx(), input_id, edit_state);
            }
            ui.ctx().request_repaint();
        }
        ui.ctx().data_mut(|d| d.insert_temp(dirty_key, true));
    }
    // `handleKeyDown`: Enter で blur → `handleBlur` が `setProjectId` を呼ぶ
    // （project-input.jsx:72-90）。
    let pressed_enter =
        (resp.has_focus() || resp.lost_focus()) && ui.input(|i| i.key_pressed(egui::Key::Enter));
    let dirty = ui
        .ctx()
        .data(|d| d.get_temp::<bool>(dirty_key))
        .unwrap_or(false);
    let focus_orig = ui.ctx().data(|d| d.get_temp::<String>(focus_orig_key));
    let text_changed = dirty && focus_orig.as_deref() != Some(text_val.as_str());
    if pressed_enter || (resp.lost_focus() && text_changed) {
        ui.ctx().data_mut(|d| {
            d.insert_temp(dirty_key, false);
            d.insert_temp(focus_orig_key, text_val.clone());
        });
        // `handleKeyDown` → `this.input.blur()`（project-input.jsx:72-77）。
        // ページ遷移しない RustWarp でも、読み込み後はフォーカス枠と tooltip を消す。
        if pressed_enter {
            ui.memory_mut(|m| m.surrender_focus(input_id));
        }
        let id = extract_scratch_id(&text_val).unwrap_or_else(|| "0".to_owned());
        let effective_id = effective_id
            .as_deref()
            .filter(|id| !id.is_empty())
            .unwrap_or("0");
        if id != effective_id {
            navigate_project_route(rt, &id);
        }
    }
    if resp.lost_focus() {
        ui.ctx()
            .data_mut(|d| d.insert_temp(pending_select_key, false));
    }
    let focused = resp.has_focus();
    ui.ctx().data_mut(|d| d.insert_temp(input_id, text_val));

    // `.input { line-height: 32px }` の行ボックスが入力欄の高さ（34px のうち 1px 上下は
    // `TextInput::unframed` の内側パディング）。`.section` の margin 8px を足す。
    // `data-tip` の tooltip はフォーカス時のみ（`ReactTooltip.show`、project-input.jsx:82,88）。
    // `.tooltip { background-color: $extensions-primary; border: 1px solid $ui-black-transparent;
    // box-shadow: 0 0 .5rem $shadow }`（project-input.css:18-28）。
    if focused {
        tooltip(
            ui,
            theme,
            outer,
            &rw_i18n::t(
                "tw.input.tooltip",
                "Copy and paste a Scratch project link here!",
            ),
        );
    }

    probe(|p| p.project_input = Some(rect_array(outer)));
    // The DOM focus proxy positions a transparent `<input>` over this field and mirrors its
    // value/focus, so the page's Tab order matches TurboWarp's real `<input>`. The proxy also
    // needs the page's `color-scheme` so the browser's native focus ring matches the theme.
    {
        let focused = ui.memory(|m| m.has_focus(input_id));
        let text = ui
            .ctx()
            .data(|d| d.get_temp::<String>(input_id))
            .unwrap_or_default();
        let dark = theme.color_scheme == rw_theme::Mode::Dark;
        probe(|p| {
            p.project_input_text = text;
            p.project_input_focused = focused;
            p.project_input_dark = dark;
            p.project_input_box = Some(rect_array(rect));
        });
    }
    rect.bottom()
}

/// `ReactTooltip` の吹き出し（`project-input.css:18-37`）。
///
/// react-tooltip の既定: `font-size: 13px`、`font-weight: 400`、
/// `line-height: normal`、`padding: 8px 21px`、`border: 1px`、`border-radius: 3px`。
/// 実測（Chromium 159 / Helvetica Neue）: box 295.15×34（テキスト 251.15 + padding 42 +
/// border 2）、矢印は 14px 幅・6px 高さで box の最終行 y=457 から 462 まで。
fn tooltip(ui: &Ui, theme: &Theme, anchor: Rect, label: &str) {
    // `.tooltip { font-family: "Helvetica Neue", ... !important }`（project-input.css:26-32）
    // と ReactTooltip の既定 `font-size: 13px; font-weight: 400`、`padding: 8px 21px`、
    // `border: 1px solid $ui-black-transparent`。参照の実測ボックスは
    // `[492, 425, 295.15625, 33]`（`reference/stage-player/layout.json` の
    // `__react_component_tooltip`）で、入力欄の上端 470 から 45px 上、幅は
    // テキスト 253.156 + 21*2 = 295.156。`after` の矢印は `border-width: 6px`
    // （default.css）で、`place-top` では枠の下に付く。
    const PAD_X: f32 = 21.0;
    const PAD_Y: f32 = 8.0;
    const BORDER: f32 = 1.0;
    // `.tooltip { box-shadow: 0 0 .5rem $shadow !important }`（project-input.css:25）
    let style = TextStyle::gui(13.0).line_height(15.0);
    let text_w = text::measure(ui.ctx(), label, style).x;
    let size = vec2(
        text_w.ceil() + PAD_X * 2.0 + BORDER * 2.0,
        15.0 + PAD_Y * 2.0 + BORDER * 2.0,
    );
    // `place-top` は対象要素の 12px 上に置く（`ReactTooltip` の既定 offset）。
    // 矢印 6px を含めて入力欄の上端から 45px 上になる。
    let rect = Rect::from_min_size(
        pos2(
            (anchor.center().x - size.x / 2.0).round(),
            anchor.top() - 45.0,
        ),
        size,
    );
    // `.section` はステージ下のスクロール領域の中にあり、tooltip は入力欄の上
    // （ステージの下端に重なる位置）へ出る。ReactTooltip は `z-index: $z-index-menu-bar`
    // でスクロール領域に切り取られないので、ここでも同じレイヤーの画面全体 clip で描く
    // （project-input.css:22-27）。`Painter::with_clip_rect` は clip を狭めるだけなので
    // `layer_painter` を使う。
    let painter = ui.ctx().layer_painter(ui.layer_id());
    let fill = theme.extensions_primary;
    // `box-shadow: 0 0 .5rem $shadow`（project-input.css:25）
    painter.add(
        rw_theme::shadows::FEATURED_PROJECT
            .egui(theme.shadow)
            .as_shape(rect, 3),
    );
    painter.rect_filled(rect, 3, fill);
    painter.rect_stroke(
        rect,
        3,
        Stroke::new(BORDER, theme.ui_black_transparent),
        StrokeKind::Inside,
    );
    // `.tooltip:after { border-top-color: $extensions-primary !important }`
    // （project-input.css:33-35）。`place-top` の矢印は枠の下端中央に、幅 14px・高さ 6px。
    //
    // 参照キャプチャの実測（`tools/pixeldiff` の canonical `homepage`）:
    // 枠の最終行 y=457（`rect.bottom() - 1`）で x=633-646 が塗り色になり、
    // その下へ y=458: 12px / 459: 10px / 460: 8px / 461: 4px / 462: 2px と
    // 細くなる（y=463 は背景）。つまり矢印の底辺は枠の border 行に重なり、
    // 幅 14px（中心 639.575 の ±7px）・高さ 6px。
    // 以前は border 行の 1px 下から幅 12px で描いていたため、矢印が 1px 低く
    // 2px 細かった。
    painter.add(egui::Shape::convex_polygon(
        vec![
            pos2(rect.center().x - 7.0, rect.bottom() - 1.0),
            pos2(rect.center().x + 7.0, rect.bottom() - 1.0),
            pos2(rect.center().x, rect.bottom() - 1.0 + 6.0),
        ],
        fill,
        Stroke::NONE,
    ));
    // `.tooltip` は `box-shadow` + `z-index` で独自のコンポジット層に載るため、
    // Chromium はこのラベルをグレースケールでラスタライズする（参照画像の tooltip
    // テキストは 3 チャンネルのカバレッジが一致し、最大クロマ 0.04）。入力欄と違い
    // LCD にしてはいけない。
    text::paint_aligned(
        &painter,
        rect.center(),
        Align2::CENTER_CENTER,
        label,
        style,
        Color32::WHITE,
    );
}

// ============================================================================
// tw-cloud-variable-badge — components/tw-cloud-variable-badge/*
// ============================================================================

/// `TWCloudVariableBadge`（`render-interface.jsx:266-272`）。
fn cloud_variable_badge(
    ui: &mut Ui,
    state: &mut AppState,
    col_x: f32,
    mut y: f32,
    col_w: f32,
    theme: &Theme,
) -> f32 {
    // `.badge { margin: 5px 0 8px 0; padding: 0.5rem; gap: 0.5rem; border-radius: 0.5rem; }`
    // (scratch-gui components/tw-cloud-variable-badge/cloud-variable-badge.css:4-13)
    const PAD: f32 = 8.0;
    const GAP: f32 = 8.0;
    const ICON: f32 = 32.0; // cloud-variable-badge.jsx:25-26

    // `.badge { margin: 5px 0 8px 0 }` — 下の 8px は次の `.section` と相殺。
    y += 5.0;
    let inner_w = (col_w - PAD * 2.0).max(40.0);
    let title_style = TextStyle::gui(14.0).bold().line_height(20.0);
    let body_style = TextStyle::gui(14.0).line_height(20.0);
    let link_style = TextStyle::gui(14.0).bold().line_height(20.0);

    let title_text = rw_i18n::t(
        "tw.usesCloudVariables",
        "This project uses cloud variables.",
    );
    let title_layout = text::layout(
        ui.ctx(),
        &title_text,
        title_style,
        Overflow::Wrap((inner_w - ICON - GAP).max(40.0)),
    );
    let row1_h = ICON.max(title_layout.size.y);

    let change_label = rw_i18n::t("tw.usesCloudVariables2.change", "change their username");
    let sentinel = "\u{E000}";
    let body_template = rw_i18n::t_args(
        "tw.usesCloudVariables2",
        "{APP_NAME}'s cloud variables are not connected to Scratch's. Anyone can {changeTheirUsername} to anything, so beware of impersonation.",
        &[("APP_NAME", "RustWarp"), ("changeTheirUsername", sentinel)],
    );
    let row2_runs: Vec<InlineRun> = if let Some((before, after)) = body_template.split_once(sentinel)
    {
        let mut runs = Vec::new();
        if !before.is_empty() {
            runs.push(InlineRun::Plain(before.to_owned()));
        }
        runs.push(InlineRun::Action {
            text: change_label,
            action: InlineAction::OpenUsernameModal,
        });
        if !after.is_empty() {
            runs.push(InlineRun::Plain(after.to_owned()));
        }
        runs
    } else {
        vec![InlineRun::Plain(body_template)]
    };

    let custom_host = state
        .cloud_host
        .as_deref()
        .filter(|h| !h.is_empty() && *h != "wss://clouddata.turbowarp.org");
    let custom_layout = custom_host.map(|host| {
        let msg = rw_i18n::t_args(
            "tw.customCloudServer",
            "Using a custom cloud variable server: {server}",
            &[("server", host)],
        );
        text::layout(ui.ctx(), &msg, body_style, Overflow::Wrap(inner_w))
    });

    let more_label = rw_i18n::t("tw.moreCloud", "Learn more about cloud variables.");
    let more_size = text::measure(ui.ctx(), &more_label, link_style);

    let row2_h = measure_inline_runs(ui.ctx(), &row2_runs, inner_w, body_style, link_style, 20.0);
    let mut content_h = row1_h + GAP + row2_h + GAP + more_size.y.max(20.0);
    if let Some(cl) = &custom_layout {
        content_h += GAP + cl.size.y;
    }
    let box_rect = Rect::from_min_size(pos2(col_x, y), vec2(col_w, content_h + PAD * 2.0));
    ui.painter()
        .rect_filled(box_rect, CornerRadius::same(8), theme.badge_background);
    ui.painter().rect_stroke(
        box_rect,
        CornerRadius::same(8),
        Stroke::new(1.0, theme.badge_border),
        StrokeKind::Inside,
    );

    let mut cy = box_rect.top() + PAD;
    let icon_rect = Rect::from_min_size(
        pos2(col_x + PAD, cy + (row1_h - ICON) * 0.5),
        vec2(ICON, ICON),
    );
    let icon_tint = if theme.mode == rw_theme::Mode::Dark {
        Color32::from_rgb(0xCC, 0xCC, 0xCC)
    } else {
        theme.text_primary
    };
    egui::Image::new(rw_theme::gui_asset!(
        "components/tw-cloud-variable-badge/clouddata.svg"
    ))
    .tint(icon_tint)
    .paint_at(ui, icon_rect);
    title_layout.paint(
        ui.painter(),
        pos2(
            col_x + PAD + ICON + GAP,
            cy + (row1_h - title_layout.size.y) * 0.5,
        ),
        document_foreground(theme),
    );
    cy += row1_h + GAP;

    let mut open_username = false;
    cy = paint_inline_runs(
        ui,
        "tw_cloud_badge_row2",
        &row2_runs,
        col_x + PAD,
        cy,
        inner_w,
        body_style,
        link_style,
        20.0,
        document_foreground(theme),
        theme.link_color,
        &mut open_username,
        rw_i18n::is_rtl(),
    );
    if open_username {
        let current = state.username.clone();
        state.modals.show_username(&current, false);
    }
    cy += GAP;

    if let Some(cl) = &custom_layout {
        cl.paint(ui.painter(), pos2(col_x + PAD, cy), document_foreground(theme));
        cy += cl.size.y + GAP;
    }

    let more_rect = Rect::from_min_size(
        pos2(col_x + PAD, cy),
        vec2(more_size.x.min(inner_w), more_size.y.max(20.0)),
    );
    let more_resp = ui
        .interact(
            more_rect,
            ui.scope_id().with("tw_cloud_more_link"),
            Sense::click(),
        )
        .on_hover_cursor(CursorIcon::PointingHand);
    text::paint_aligned(
        ui.painter(),
        pos2(more_rect.left(), more_rect.center().y),
        Align2::LEFT_CENTER,
        &more_label,
        link_style,
        theme.link_color,
    );
    ui.painter().line_segment(
        [
            pos2(more_rect.left(), more_rect.bottom() - 2.0),
            pos2(more_rect.right(), more_rect.bottom() - 2.0),
        ],
        Stroke::new(1.0, theme.link_color),
    );
    if more_resp.clicked() {
        ui.ctx()
            .open_url(egui::OpenUrl::new_tab("https://docs.turbowarp.org/cloud-variables"));
    }

    probe(|p| p.cloud_badge = Some(rect_array(box_rect)));
    box_rect.bottom()
}

// ============================================================================
// decorate — components/tw-description/description.jsx:8-39
// ============================================================================

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum InlineAction {
    OpenUrl(String),
    OpenUsernameModal,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum InlineRun {
    Plain(String),
    Action { text: String, action: InlineAction },
}

fn is_scratch_ident_char(b: u8) -> bool {
    // `[\w-]+` — JS の `\w` は ASCII の `[A-Za-z0-9_]`。
    b.is_ascii_alphanumeric() || b == b'_' || b == b'-'
}

fn is_url_trailing_char(b: u8) -> bool {
    // linkRegex の末尾: `[\w:/#[\]@$&'()*+=]`
    b.is_ascii_alphanumeric()
        || matches!(
            b,
            b':' | b'/' | b'#' | b'[' | b']' | b'@' | b'$' | b'&' | b'\'' | b'(' | b')' | b'*'
                | b'+' | b'=' | b'_'
        )
}

/// `decorate` の移植。1 行を `Plain` と `Action` の列に分解する。
///
/// 1. `@([\w-]+)` → `https://scratch.mit.edu/users/<name>/`（description.jsx:11-18）
/// 2. `https?://[\w\d_\-.]{1,256}(?:/(?:\S*[\w:/#[\]@$&'()*+=])?)?…`（description.jsx:21-28）
/// 3. `#([\w-]+)` → `https://scratch.mit.edu/search/projects?q=<tag>`（description.jsx:31-37）
pub fn tokenize_description_line(line: &str) -> Vec<InlineRun> {
    let mut runs = Vec::new();
    let bytes = line.as_bytes();
    let len = bytes.len();
    let mut i = 0;
    let mut plain_start = 0;

    let flush_plain = |runs: &mut Vec<InlineRun>, start: usize, end: usize| {
        if start < end {
            runs.push(InlineRun::Plain(line[start..end].to_owned()));
        }
    };

    // `i` is always a UTF-8 character boundary: it only advances by a whole
    // character or jumps to `end`, which the scanners below keep on a boundary.
    // Slicing `line[i..]` directly would otherwise panic on multi-byte characters
    // (`▶`, Japanese, emoji, …), which project descriptions do contain.
    while i < len {
        // 1. `http://` / `https://` URL（description.jsx:21）
        if (bytes[i..].starts_with(b"https://") || bytes[i..].starts_with(b"http://"))
            && i + 8 <= len
        {
            let scheme_end = if bytes[i..].starts_with(b"https://") {
                i + 8
            } else {
                i + 7
            };
            let mut end = scheme_end;
            while end < len && !bytes[end].is_ascii_whitespace() {
                end += 1;
            }
            // Trim trailing punctuation like the upstream regex, and never leave `end`
            // inside a multi-byte character.
            while end > scheme_end && (!is_url_trailing_char(bytes[end - 1]) || !line.is_char_boundary(end)) {
                end -= 1;
            }
            if end > scheme_end {
                flush_plain(&mut runs, plain_start, i);
                let url = line[i..end].to_owned();
                runs.push(InlineRun::Action {
                    text: url.clone(),
                    action: InlineAction::OpenUrl(url),
                });
                i = end;
                plain_start = i;
                continue;
            }
        }
        // 2. `@mention`（description.jsx:12）
        if bytes[i] == b'@' && i + 1 < len && is_scratch_ident_char(bytes[i + 1]) {
            let mut end = i + 1;
            while end < len && is_scratch_ident_char(bytes[end]) {
                end += 1;
            }
            flush_plain(&mut runs, plain_start, i);
            let name = &line[i + 1..end];
            runs.push(InlineRun::Action {
                text: line[i..end].to_owned(),
                action: InlineAction::OpenUrl(format!("https://scratch.mit.edu/users/{name}/")),
            });
            i = end;
            plain_start = i;
            continue;
        }
        // 3. `#hashtag`（description.jsx:31）
        if bytes[i] == b'#' && i + 1 < len && is_scratch_ident_char(bytes[i + 1]) {
            let mut end = i + 1;
            while end < len && is_scratch_ident_char(bytes[end]) {
                end += 1;
            }
            flush_plain(&mut runs, plain_start, i);
            let tag = &line[i + 1..end];
            runs.push(InlineRun::Action {
                text: line[i..end].to_owned(),
                action: InlineAction::OpenUrl(format!(
                    "https://scratch.mit.edu/search/projects?q={tag}"
                )),
            });
            i = end;
            plain_start = i;
            continue;
        }
        // Skip one whole character (1-4 bytes) so `line[i..]` stays valid.
        i += line[i..].chars().next().map_or(1, char::len_utf8);
    }
    flush_plain(&mut runs, plain_start, len);
    runs
}

/// A laid-out inline token: x, y, width, text, and the action it triggers when clicked.
type InlineToken = (f32, f32, f32, String, Option<InlineAction>);

/// Split plain text into word-and-whitespace pieces while keeping clickable links intact as single tokens.
fn layout_inline_tokens(
    ctx: &egui::Context,
    runs: &[InlineRun],
    max_w: f32,
    plain_style: TextStyle,
    link_style: TextStyle,
    line_h: f32,
) -> (Vec<InlineToken>, f32) {
    let mut out = Vec::new();
    let mut x = 0.0_f32;
    let mut y = 0.0_f32;

    for run in runs {
        match run {
            InlineRun::Plain(text_str) => {
                // `.description { white-space: pre-line }`（description.css:5）なので
                // 連続する空白は潰さず、改行だけを折り返しとして扱う。
                let mut seg_start = 0;
                let mut in_space = false;
                for (idx, ch) in text_str.char_indices() {
                    let is_ws = ch.is_whitespace();
                    if idx > seg_start && is_ws != in_space {
                        let seg = &text_str[seg_start..idx];
                        let w = text::measure(ctx, seg, plain_style).x;
                        if !in_space && x > 0.0 && x + w > max_w {
                            x = 0.0;
                            y += line_h;
                        }
                        if !(in_space && x == 0.0) {
                            out.push((x, y, w, seg.to_owned(), None));
                            x += w;
                        }
                        seg_start = idx;
                    }
                    in_space = is_ws;
                }
                if seg_start < text_str.len() {
                    let seg = &text_str[seg_start..];
                    let w = text::measure(ctx, seg, plain_style).x;
                    if !in_space && x > 0.0 && x + w > max_w {
                        x = 0.0;
                        y += line_h;
                    }
                    if !(in_space && x == 0.0) {
                        out.push((x, y, w, seg.to_owned(), None));
                        x += w;
                    }
                }
            }
            InlineRun::Action { text: label, action } => {
                let w = text::measure(ctx, label, link_style).x;
                if x > 0.0 && x + w > max_w {
                    x = 0.0;
                    y += line_h;
                }
                out.push((x, y, w, label.clone(), Some(action.clone())));
                x += w;
            }
        }
    }
    (out, y + line_h)
}

fn measure_inline_runs(
    ctx: &egui::Context,
    runs: &[InlineRun],
    max_w: f32,
    plain_style: TextStyle,
    link_style: TextStyle,
    line_h: f32,
) -> f32 {
    layout_inline_tokens(ctx, runs, max_w, plain_style, link_style, line_h).1
}

#[allow(clippy::too_many_arguments)]
fn paint_inline_runs(
    ui: &mut Ui,
    id_salt: &str,
    runs: &[InlineRun],
    origin_x: f32,
    origin_y: f32,
    max_w: f32,
    plain_style: TextStyle,
    link_style: TextStyle,
    line_h: f32,
    plain_color: Color32,
    link_color: Color32,
    open_username: &mut bool,
    rtl: bool,
) -> f32 {
    let (placed, total_h) =
        layout_inline_tokens(ui.ctx(), runs, max_w, plain_style, link_style, line_h);
    // `.description` is inside the `dir="rtl"` container (`playground/render-interface.jsx:232`),
    // so Blink right-aligns every line: `layout_inline_tokens` lays runs out from `x = 0`, and
    // mirroring `dx` inside `max_w` reproduces the same right-aligned rows. A row's used width is
    // `dx + w` of its last run; precompute it per `dy` bucket before consuming `placed`.
    let mut line_widths: std::collections::HashMap<i32, f32> = std::collections::HashMap::new();
    for (dx, dy, w, _, _) in &placed {
        let key = (dy * 2.0).round() as i32;
        let used = dx + w;
        line_widths
            .entry(key)
            .and_modify(|v| *v = v.max(used))
            .or_insert(used);
    }
    let line_width = |dy: f32| {
        line_widths
            .get(&((dy * 2.0).round() as i32))
            .copied()
            .unwrap_or(0.0)
    };
    for (idx, (dx, dy, w, text_str, action)) in placed.into_iter().enumerate() {
        let dx = if rtl { max_w - line_width(dy) + dx } else { dx };
        let pos = pos2(origin_x + dx, origin_y + dy + line_h * 0.5);
        if let Some(action) = action {
            let rect = Rect::from_min_size(pos2(origin_x + dx, origin_y + dy), vec2(w, line_h));
            let resp = ui
                // A stable, globally unique id: `ui.scope_id()` can change between
                // frames inside a scroll area, which loses the press/release pairing.
                .interact(
                    rect,
                    egui::Id::new(("tw_description_link", id_salt, idx)),
                    Sense::click(),
                )
                .on_hover_cursor(CursorIcon::PointingHand);
            if resp.hovered() {
                probe(|p| p.hovered_links.push(rect_array(rect)));
            }
            text::paint_aligned(
                ui.painter(),
                pos,
                Align2::LEFT_CENTER,
                &text_str,
                link_style,
                link_color,
            );
            // `.description a:hover` に相当する下線（description.css:17-20 の
            // `text-decoration: none` なので通常時は線なし、hover のみ）。
            if resp.hovered() {
                ui.painter().line_segment(
                    [
                        pos2(rect.left(), rect.bottom() - 2.0),
                        pos2(rect.right(), rect.bottom() - 2.0),
                    ],
                    Stroke::new(1.0, link_color),
                );
            }
            if let InlineAction::OpenUrl(url) = &action {
                probe(|p| p.links.push((rect_array(rect), url.clone())));
            }
            if resp.clicked() {
                match action {
                    InlineAction::OpenUrl(url) => {
                        probe(|p| p.clicks.push(url.clone()));
                        ui.ctx().open_url(egui::OpenUrl::new_tab(url));
                    }
                    InlineAction::OpenUsernameModal => {
                        probe(|p| p.clicks.push("username-modal".to_owned()));
                        *open_username = true;
                    }
                }
            }
        } else {
            text::paint_aligned(
                ui.painter(),
                pos,
                Align2::LEFT_CENTER,
                &text_str,
                plain_style,
                plain_color,
            );
        }
    }
    origin_y + total_h
}

// ============================================================================
// Description — components/tw-description/description.{jsx,css}
// ============================================================================

/// `Description`（Instructions + Notes and Credits）。
///
/// `.description { max-height: 250px; overflow: auto; white-space: pre-line;
/// overflow-wrap: break-word; line-height: 1.5em; padding: 0.5rem; margin: 5px 0 8px 0;
/// border: 1px solid $badge-border; background-color: $badge-background;
/// border-radius: 0.5rem }`（description.css:3-14）。
/// `.header { font-weight: bold; font-size: 1em }`（description.css:22-27, 1em = 16px）と
/// `.project-link { margin-bottom: 2px }`（description.css:32-34）。
fn description(
    ui: &mut Ui,
    state: &AppState,
    col_x: f32,
    mut y: f32,
    col_w: f32,
    theme: &Theme,
) -> f32 {
    const PAD: f32 = 8.0;
    const MAX_H: f32 = 250.0;
    // `line-height: 1.5em` × `font-size: 1em` = 16px → 24px。
    // `.header` の `h2` は `font-size: 1em`（description.css:23）なので同じ 24px 行。
    const LINE_H: f32 = 24.0;
    // `.divider { margin-top: 8px }`（description.css:29-31）
    const DIVIDER_GAP: f32 = 8.0;

    // `.description { margin: 5px 0 8px 0 }` — 下の 8px は次の `.section` と相殺。
    // `.description { margin: 5px 0 8px 0 }` — 下の 8px は次の `.section` と相殺。
    y += 5.0;
    probe(|p| {
        p.pointer = ui.ctx().input(|i| i.pointer.hover_pos()).map(|pos| [pos.x, pos.y]);
    });
    let inner_w = (col_w - PAD * 2.0).max(40.0);
    let plain_style = TextStyle::gui(16.0).line_height(LINE_H);
    let bold_style = TextStyle::gui(16.0).bold().line_height(LINE_H);

    let project_id = state
        .project_id
        .as_deref()
        .filter(|id| !id.is_empty() && *id != "0");
    let view_on_scratch = rw_i18n::t("tw.viewOnScratch", "View project on Scratch");
    let instructions_heading = rw_i18n::t("tw.home.instructions", "Instructions");
    let credits_heading = rw_i18n::t("tw.home.credit", "Notes and Credits");

    let instr_lines: Vec<Vec<InlineRun>> = if state.instructions.is_empty() {
        Vec::new()
    } else {
        state
            .instructions
            .lines()
            .map(tokenize_description_line)
            .collect()
    };
    let credit_lines: Vec<Vec<InlineRun>> = if state.credits.is_empty() {
        Vec::new()
    } else {
        state.credits.lines().map(tokenize_description_line).collect()
    };

    let mut content_h = 0.0_f32;
    if project_id.is_some() {
        content_h += LINE_H + 2.0;
    }
    if !instr_lines.is_empty() {
        content_h += LINE_H;
        for runs in &instr_lines {
            content_h += measure_inline_runs(ui.ctx(), runs, inner_w, plain_style, bold_style, LINE_H);
        }
    }
    if !instr_lines.is_empty() && !credit_lines.is_empty() {
        content_h += DIVIDER_GAP;
    }
    if !credit_lines.is_empty() {
        content_h += LINE_H;
        for runs in &credit_lines {
            content_h += measure_inline_runs(ui.ctx(), runs, inner_w, plain_style, bold_style, LINE_H);
        }
    }

    let box_h = (content_h + PAD * 2.0).min(MAX_H);
    let box_rect = Rect::from_min_size(pos2(col_x, y), vec2(col_w, box_h));
    ui.painter()
        .rect_filled(box_rect, CornerRadius::same(8), theme.badge_background);
    ui.painter().rect_stroke(
        box_rect,
        CornerRadius::same(8),
        Stroke::new(1.0, theme.badge_border),
        StrokeKind::Inside,
    );

    let scroll_rect = box_rect.shrink(PAD);
    let mut child = ui.new_child(
        egui::UiBuilder::new()
            .max_rect(scroll_rect)
            .layout(egui::Layout::top_down(egui::Align::Min)),
    );
    child.set_clip_rect(scroll_rect.intersect(child.clip_rect()));
    egui::ScrollArea::vertical()
        .id_salt("tw_player_desc_scroll")
        .max_height((MAX_H - PAD * 2.0).max(20.0))
        .auto_shrink([false, false])
        .show(&mut child, |ui| {
            let top = ui.cursor().top();
            let left = ui.cursor().left();
            let mut cy = top;
            let mut dummy_user = false;

            let rtl = rw_i18n::is_rtl();
            if let Some(pid) = project_id {
                let link_w = text::measure(ui.ctx(), &view_on_scratch, bold_style).x;
                // `.project-link` は `dir="rtl"` コンテナ内なので、リンクの行も右端に寄る
                // （render-interface.jsx:232）。`.description a` はインライン要素なので、
                // RTL では行頭（右端）から描かれる。
                let link_x = if rtl { left + inner_w - link_w.min(inner_w) } else { left };
                let link_rect =
                    Rect::from_min_size(pos2(link_x, cy), vec2(link_w.min(inner_w), LINE_H));
                let link_url = format!("https://scratch.mit.edu/projects/{pid}/");
                probe(|p| p.view_on_scratch = Some(rect_array(link_rect)));
                let resp = ui
                    .interact(
                        link_rect,
                        egui::Id::new("tw_desc_view_on_scratch"),
                        Sense::click(),
                    )
                    .on_hover_cursor(CursorIcon::PointingHand);
                // DOM focus proxy: mirror this link's rect, URL and keyboard focus so Tab reaches
                // it like TurboWarp's real `<a href>`.
                {
                    let focused = resp.has_focus();
                    let url = link_url.clone();
                    probe(|p| {
                        p.view_on_scratch_url = url;
                        p.view_on_scratch_focused = focused;
                    });
                }
                let (text_pos, text_align) = if rtl {
                    (pos2(link_rect.right(), link_rect.center().y), Align2::RIGHT_CENTER)
                } else {
                    (pos2(link_rect.left(), link_rect.center().y), Align2::LEFT_CENTER)
                };
                text::paint_aligned(
                    ui.painter(),
                    text_pos,
                    text_align,
                    &view_on_scratch,
                    bold_style,
                    theme.link_color,
                );
                // `.description a { text-decoration: none }`（description.css:17-20）
                if resp.hovered() {
                    ui.painter().line_segment(
                        [
                            pos2(link_rect.left(), link_rect.bottom() - 2.0),
                            pos2(link_rect.right(), link_rect.bottom() - 2.0),
                        ],
                        Stroke::new(1.0, theme.link_color),
                    );
                }
                if resp.clicked() {
                    probe(|p| p.clicks.push(link_url.clone()));
                    ui.ctx()
                        .open_url(egui::OpenUrl::new_tab(link_url.clone()));
                }
                cy += LINE_H + 2.0;
            }

            if !instr_lines.is_empty() {
                // `.header { margin: 0; padding: 0 }` だが `h2` の UA マージンは
                // `interface.css:6-11` の `h2 { margin: 0; padding: 0 }` で消える。
                // `.description` は `dir="rtl"` コンテナ内（render-interface.jsx:232）なので
                // RTL では heading も右端から描く。
                let (heading_pos, heading_align) = if rtl {
                    (pos2(left + inner_w, cy + LINE_H * 0.5), Align2::RIGHT_CENTER)
                } else {
                    (pos2(left, cy + LINE_H * 0.5), Align2::LEFT_CENTER)
                };
                text::paint_aligned(
                    ui.painter(),
                    heading_pos,
                    heading_align,
                    &instructions_heading,
                    bold_style,
                    document_foreground(theme),
                );
                cy += LINE_H;
                for (li, runs) in instr_lines.iter().enumerate() {
                    cy = paint_inline_runs(
                        ui,
                        &format!("tw_desc_instr_{li}"),
                        runs,
                        left,
                        cy,
                        inner_w,
                        plain_style,
                        bold_style,
                        LINE_H,
                        document_foreground(theme),
                        theme.link_color,
                        &mut dummy_user,
                        rtl,
                    );
                }
            }

            if !instr_lines.is_empty() && !credit_lines.is_empty() {
                cy += DIVIDER_GAP;
            }

            if !credit_lines.is_empty() {
                let (heading_pos, heading_align) = if rtl {
                    (pos2(left + inner_w, cy + LINE_H * 0.5), Align2::RIGHT_CENTER)
                } else {
                    (pos2(left, cy + LINE_H * 0.5), Align2::LEFT_CENTER)
                };
                text::paint_aligned(
                    ui.painter(),
                    heading_pos,
                    heading_align,
                    &credits_heading,
                    bold_style,
                    document_foreground(theme),
                );
                cy += LINE_H;
                for (li, runs) in credit_lines.iter().enumerate() {
                    cy = paint_inline_runs(
                        ui,
                        &format!("tw_desc_credit_{li}"),
                        runs,
                        left,
                        cy,
                        inner_w,
                        plain_style,
                        bold_style,
                        LINE_H,
                        document_foreground(theme),
                        theme.link_color,
                        &mut dummy_user,
                        rtl,
                    );
                }
            }

            ui.allocate_exact_size(vec2(inner_w, (cy - top).max(1.0)), Sense::hover());
        });

    probe(|p| p.description = Some(rect_array(box_rect)));
    box_rect.bottom()
}

// ============================================================================
// FeaturedProjects + StudioView — components/tw-featured-projects/*, tw-studioview/*
// ============================================================================

#[derive(Default)]
pub(crate) struct FeaturedProjects {
    mounted: bool,
    has_project_id: bool,
    opened: bool,
    // Preserve the loaded feed across player remounts so reopening cannot append duplicate cards.
    feed_requested: bool,
}

impl FeaturedProjects {
    pub(crate) fn sync_mount(&mut self, state: &AppState) {
        // scratch-gui playground/render-interface.jsx:224,260-301 mounts the component
        // in the non-fullscreen player. featured-projects.jsx:18-21 starts it closed.
        let mounted = crate::homepage::is_player_document(state);
        if mounted != self.mounted {
            self.opened = false;
        }
        self.mounted = mounted;
    }

    pub(crate) fn select_project(&mut self, state: &AppState, id: &str) {
        let was_mounted = self.mounted;
        self.sync_mount(state);
        // featured-projects.jsx:23-30 runs only on an update of a mounted component.
        if was_mounted && self.mounted && !self.has_project_id && id == "0" {
            self.opened = true;
        }
        self.has_project_id = true;
    }

    #[cfg(all(target_arch = "wasm32", feature = "pixeltest"))]
    pub(crate) fn open_for_homepage_fixture(&mut self) {
        self.opened = true;
    }
}

#[cfg(test)]
#[test]
fn featured_grid_opens_only_for_a_mounted_null_to_default_transition() {
    let mut featured = FeaturedProjects::default();
    let mut state = AppState {
        player_only: true,
        ..Default::default()
    };
    featured.sync_mount(&state);
    assert!(!featured.opened);
    featured.select_project(&state, "0");
    assert!(featured.opened);

    state.player_only = false;
    featured.sync_mount(&state);
    state.player_only = true;
    featured.select_project(&state, "0");
    assert!(
        !featured.opened,
        "the existing default ID was present when the player mounted"
    );

    let mut featured = FeaturedProjects::default();
    featured.sync_mount(&state);
    featured.select_project(&state, "104");
    assert!(!featured.opened, "a numbered project starts with the opener");
    featured.select_project(&state, "0");
    assert!(!featured.opened, "a numbered project ID is not null");

    let mut featured = FeaturedProjects::default();
    featured.select_project(&state, "0");
    assert!(!featured.opened, "the player can mount with an existing ID");
}

/// `FeaturedProjects` + `StudioView` (featured-projects.jsx:40-84).
#[allow(clippy::too_many_arguments)]
fn featured_projects(
    ui: &mut Ui,
    state: &AppState,
    rt: &mut dyn Runtime,
    col_x: f32,
    y: f32,
    col_w: f32,
    theme: &Theme,
    featured: &mut FeaturedProjects,
) -> f32 {
    // featured-projects.css:34,40
    const COLLAPSED_H: f32 = 155.0;
    const EXPANDED_H: f32 = 310.0;
    // studioview.css:27-30,65-104
    const CARD_W: f32 = 144.0;
    const THUMB_H: f32 = 108.0;
    const CARD_PAD: f32 = 3.0;
    const TITLE_H: f32 = 20.0;
    const TITLE_GAP: f32 = 2.0;
    const AUTHOR_H: f32 = 18.0;
    const CARD_OUTER_W: f32 = CARD_W + CARD_PAD * 2.0 + 1.0;
    const CARD_OUTER_H: f32 = THUMB_H + TITLE_GAP + TITLE_H + AUTHOR_H + CARD_PAD * 2.0 + 1.0;

    let box_h = if featured.opened {
        EXPANDED_H
    } else {
        COLLAPSED_H
    };
    let box_rect = Rect::from_min_size(pos2(col_x, y), vec2(col_w, box_h));
    let cols = ((col_w / CARD_OUTER_W).floor() as usize).max(1);

    if !featured.opened {
        // `StudioView.addPlaceholders()` は 9 枚（studioview.js:230, PLACEHOLDER_COUNT = 9）。
        // 155px の枠に収まる行だけ描く。`.studioview-placeholder .studioview-thumbnail { opacity: 0.1 }`。
        let placeholder_fill = document_foreground(theme).gamma_multiply(0.1);
        for c in 0..cols {
            let cx = box_rect.left() + c as f32 * CARD_OUTER_W + CARD_PAD;
            let cy = box_rect.top() + CARD_PAD;
            ui.painter().rect_filled(
                Rect::from_min_size(pos2(cx, cy), vec2(CARD_W, THUMB_H)),
                0.0,
                placeholder_fill,
            );
            ui.painter().rect_filled(
                Rect::from_min_size(pos2(cx, cy + THUMB_H + TITLE_GAP), vec2(CARD_W, TITLE_H)),
                2.0,
                placeholder_fill,
            );
            ui.painter().rect_filled(
                Rect::from_min_size(
                    pos2(cx, cy + THUMB_H + TITLE_GAP + TITLE_H),
                    vec2(CARD_W * 0.5, AUTHOR_H),
                ),
                2.0,
                placeholder_fill,
            );
        }
        // `.opener-container { position: absolute; inset: 0; display: flex; align-items: center;
        // justify-content: center; cursor: pointer; opacity: 0.8 }` と `:hover { opacity: 1 }`
        // （featured-projects.css:5-22）。
        let opener_resp = ui
            .interact(
                box_rect,
                ui.scope_id().with("tw_featured_projects_opener"),
                Sense::click(),
            )
            .on_hover_cursor(CursorIcon::PointingHand);
        let opener_label = rw_i18n::t("tw.viewFeaturedProjects", "Click to view featured projects.");
        let opener_style = TextStyle::gui(rw_theme::REM * rw_theme::player_rem_scale(ui.ctx()));
        // `.opener-content { padding: 4px; border: 1px }`（featured-projects.css:24-30）
        let opener_size = text::measure(ui.ctx(), &opener_label, opener_style) + vec2(10.0, 10.0);
        let opener_rect = Rect::from_center_size(box_rect.center(), opener_size);
        // `.opener-content { background-color: $ui-modal-background; padding: 4px;
        // border: 1px solid $ui-black-transparent; box-shadow: 0 0 8px 0 $shadow }`
        // （featured-projects.css:24-30）
        //
        // `.opener-container { opacity: 0.8 }` / `:hover { opacity: 1 }`
        // （featured-projects.css:11-22）is a CSS *group* opacity: it composites the whole
        // `.opener-content` subtree — fill, 1px border, shadow and text — at that alpha, so the
        // 10% placeholder wells behind it stay faintly visible through the box. Multiplying only
        // the fill left the border and text fully opaque, which reads as a solid black chip whose
        // card gaps disappear (the reported bug). Blend each layer by the same factor instead.
        let opacity = if opener_resp.hovered() { 1.0 } else { 0.8 };
        let alpha = |color: Color32| -> Color32 {
            let [r, g, b, a] = color.to_array();
            Color32::from_rgba_unmultiplied(r, g, b, (f32::from(a) * opacity).round() as u8)
        };
        ui.painter().add(
            egui::epaint::Shadow {
                offset: [0, 0],
                blur: 8,
                spread: 0,
                color: alpha(theme.shadow),
            }
            .as_shape(opener_rect, 0),
        );
        ui.painter()
            .rect_filled(opener_rect, 0.0, alpha(theme.ui_modal_background));
        ui.painter().rect_stroke(
            opener_rect,
            0.0,
            Stroke::new(1.0, alpha(theme.ui_black_transparent)),
            StrokeKind::Inside,
        );
        text::paint_aligned(
            ui.painter(),
            opener_rect.center(),
            Align2::CENTER_CENTER,
            &opener_label,
            opener_style,
            // `.opener-content` は色を継承する（`$page-foreground`）。
            alpha(document_foreground(theme)),
        );
        if opener_resp.clicked() {
            featured.opened = true;
            ui.ctx().request_repaint();
        }
    } else {
        // studioview.jsx:47-59 starts loading when the placeholder is removed.
        if !featured.feed_requested {
            featured.feed_requested = true;
            rt.send(Command::Raw {
                method: "tw.fetchFeaturedProjects".into(),
                args_json: serde_json::json!([FEATURED_STUDIO_ID, 0]).to_string(),
            });
        }
        let mut child = ui.new_child(
            egui::UiBuilder::new()
                .max_rect(box_rect)
                .layout(egui::Layout::top_down(egui::Align::Min)),
        );
        child.set_clip_rect(box_rect.intersect(child.clip_rect()));
        let scroll = egui::ScrollArea::vertical()
            .id_salt("tw_featured_projects_scroll")
            .max_height(EXPANDED_H)
            .auto_shrink([false, false]);
        #[cfg(target_arch = "wasm32")]
        let scroll = if let Ok(offset) = featured_scroll_offset() {
            let scroll = scroll.scroll_bar_visibility(egui::scroll_area::ScrollBarVisibility::AlwaysHidden);
            if offset.is_finite() {
                scroll.vertical_scroll_offset(offset / ui.ctx().zoom_factor())
            } else {
                scroll
            }
        } else {
            scroll
        };
        let mut painted_offset = 0.0;
        let output = scroll.show_viewport(&mut child, |ui, viewport| {
            painted_offset = viewport.top();
            let top = ui.cursor().top();
            let left = ui.cursor().left();
            if state.featured_projects.is_empty() {
                // `StudioView.addPlaceholders()`（studioview.js:205-212）: 9 枚の
                // `.studioview-placeholder`。310px の枠に見える行だけ描く。
                // `.studioview-placeholder .studioview-thumbnail,
                //  .studioview-placeholder .studioview-title,
                //  .studioview-placeholder .studioview-author
                //  { background-color: currentColor; opacity: 0.1 }`
                // （studioview.css:128-135）。title は 20px・radius 2px 2px 2px 0、
                // author は 18px・radius 0 0 2px 2px・幅 50%（同 137-148）。
                let placeholder_fill = document_foreground(theme).gamma_multiply(0.1);
                let rows = 2;
                for r in 0..rows {
                    for c in 0..cols {
                        let cx = left + c as f32 * CARD_OUTER_W + CARD_PAD;
                        let cy = top + r as f32 * CARD_OUTER_H + CARD_PAD;
                        ui.painter().rect_filled(
                            Rect::from_min_size(pos2(cx, cy), vec2(CARD_W, THUMB_H)),
                            0.0,
                            placeholder_fill,
                        );
                        ui.painter().rect_filled(
                            Rect::from_min_size(
                                pos2(cx, cy + THUMB_H + TITLE_GAP),
                                vec2(CARD_W, TITLE_H),
                            ),
                            2.0,
                            placeholder_fill,
                        );
                        ui.painter().rect_filled(
                            Rect::from_min_size(
                                pos2(cx, cy + THUMB_H + TITLE_GAP + TITLE_H),
                                vec2(CARD_W * 0.5, AUTHOR_H),
                            ),
                            2.0,
                            placeholder_fill,
                        );
                    }
                }
                ui.allocate_exact_size(vec2(col_w, rows as f32 * CARD_OUTER_H), Sense::hover());
            } else {
                let rows = state.featured_projects.len().div_ceil(cols);
                for (idx, proj) in state.featured_projects.iter().enumerate() {
                    let r = idx / cols;
                    let c = idx % cols;
                    paint_project_card(
                        ui,
                        proj,
                        idx,
                        Rect::from_min_size(
                            pos2(left + c as f32 * CARD_OUTER_W, top + r as f32 * CARD_OUTER_H),
                            vec2(CARD_W + CARD_PAD * 2.0, CARD_OUTER_H - 1.0),
                        ),
                        theme,
                        rt,
                    );
                }
                ui.allocate_exact_size(vec2(col_w, rows as f32 * CARD_OUTER_H), Sense::hover());
            }
        });
        if painted_offset != output.state.offset().y {
            child.request_repaint();
        }
        #[cfg(target_arch = "wasm32")]
        {
            let rect = output.inner_rect;
            let clip = rect.intersect(child.clip_rect());
            // Leave the card hit areas on the canvas. The unused fraction of
            // the inline-block row hosts the browser scrollbar (studioview.css:25-31).
            let left = rect.left() + cols as f32 * CARD_OUTER_W;
            if clip.is_positive() && left < rect.right() && output.content_size.y > rect.height() {
                let zoom = ui.ctx().zoom_factor();
                let geometry = [
                    left,
                    rect.top(),
                    rect.right() - left,
                    rect.height(),
                    clip.top() - rect.top(),
                    rect.bottom() - clip.bottom(),
                    output.content_size.y,
                    output.state.offset().y,
                ]
                .map(|value| value * zoom);
                ui.ctx().data_mut(|data| data.insert_temp(featured_scrollbar_id(), geometry));
            }
        }
    }

    // `<div className={styles.footer}><a href="...studios/<id>/">View studio on Scratch.</a></div>`
    // （featured-projects.jsx:73-85）。`.footer` に独自スタイルは無いので `a` の
    // 既定（16px 通常、`text-decoration: underline`）のまま。実測 rect 169.2×18.5、
    // リスト（310px）の直下 y=902 から始まり、`.container { margin-bottom: 8px }`
    // （featured-projects.css:3-5）を含めた下端が 921px。
    let footer_label = rw_i18n::t("tw.featuredProjectsStudio", "View studio on Scratch.");
    let footer_style = TextStyle::gui(rw_theme::REM * rw_theme::player_rem_scale(ui.ctx()));
    let footer_layout = text::layout(ui.ctx(), &footer_label, footer_style, Overflow::Visible);
    let footer_size = footer_layout.size;
    let footer_rect = Rect::from_min_size(
        pos2(col_x, box_rect.bottom()),
        vec2(footer_size.x.min(col_w), footer_size.y),
    );
    let footer_resp = ui
        .interact(
            footer_rect,
            ui.scope_id().with("tw_featured_studio_link"),
            Sense::click(),
        )
        .on_hover_cursor(CursorIcon::PointingHand);
    text::paint_baseline(
        ui.painter(),
        pos2(footer_rect.left(), footer_rect.top() + footer_layout.baseline),
        &footer_label,
        footer_style,
        theme.link_color,
    );
    // 常時下線（`a` の既定）。Chromium の実測では baseline の 1.5px 下、太さ 1.5px。
    let underline_y = (footer_rect.top() + footer_layout.baseline + 1.5).round();
    ui.painter().line_segment(
        [
            pos2(footer_rect.left(), underline_y),
            pos2(footer_rect.right(), underline_y),
        ],
        Stroke::new(1.5, theme.link_color),
    );
    if footer_resp.clicked() {
        let url = scratch_studio_url(FEATURED_STUDIO_ID);
        probe(|p| p.clicks.push(url.clone()));
        ui.ctx().open_url(egui::OpenUrl::new_tab(url));
    }

    probe(|p| p.featured = Some(rect_array(box_rect)));
    // `.container { margin-bottom: 8px }`（featured-projects.css:3-5）は
    // `.footer { margin-top: 10px }`（interface.css:65-69）と相殺され、間隔は 10px。
    footer_rect.bottom()
}

/// `StudioView.THUMBNAIL_SRC`（studioview.js:305）は
/// `https://trampoline.turbowarp.org/thumbnails/$id?width=144&height=108`。
/// `web/projects.js` はサイズ指定なしの URL を作るので、ここで合わせる
/// （サーバー側で 144×108 に縮小された同じ画像になる）。
fn featured_thumbnail_src(url: &str) -> String {
    const HOST: &str = "https://trampoline.turbowarp.org/thumbnails/";
    if url.starts_with(HOST) && !url.contains('?') {
        format!("{url}?width=144&height=108")
    } else {
        url.to_owned()
    }
}

/// 1 枚の `.studioview-project`。
///
/// - `title` 属性 = `"{title} by {author}"`（studioview.jsx:20-25 の `hoverText`）
/// - `.studioview-title { font-size: 0.8em; font-weight: bold }`（studioview.css:96-99）
/// - `.studioview-author { font-size: 0.75em }`（studioview.css:100-102）
/// - `.studioview-thumbnail::before { background-color: currentColor; opacity: 0.1 }`（studioview.css:118-126）
/// - クリックで `setProjectId(id)`（studioview.js:147-160, featured-projects.jsx:43-45）
fn paint_project_card(
    ui: &mut Ui,
    proj: &FeaturedProject,
    idx: usize,
    card_rect: Rect,
    theme: &Theme,
    rt: &mut dyn Runtime,
) {
    const CARD_W: f32 = 144.0;
    const THUMB_H: f32 = 108.0;
    const CARD_PAD: f32 = 3.0;
    const TITLE_GAP: f32 = 2.0;

    let hover_text = rw_i18n::t_args(
        "tw.studioview.hoverText",
        "{title} by {author}",
        &[("title", &proj.title), ("author", &proj.author)],
    );
    let resp = ui
        .interact(
            card_rect,
            ui.scope_id().with(("tw_featured_card", idx)),
            Sense::click(),
        )
        .on_hover_cursor(CursorIcon::PointingHand)
        .on_hover_text(hover_text);
    // `.studioview-loaded:hover::before { background-color: currentColor; opacity: 0.1 }`
    // （studioview.css:74-86）。`:active` は 0.2。
    if resp.is_pointer_button_down_on() {
        ui.painter()
            .rect_filled(card_rect, 0.0, document_foreground(theme).gamma_multiply(0.2));
    } else if resp.hovered() {
        ui.painter()
            .rect_filled(card_rect, 0.0, document_foreground(theme).gamma_multiply(0.1));
    }

    let thumb_rect = Rect::from_min_size(
        card_rect.min + vec2(CARD_PAD, CARD_PAD),
        vec2(CARD_W, THUMB_H),
    );
    // `.studioview-thumbnail::before { position: absolute; inset: 0; background-color:
    // currentColor; opacity: 0.1 }` は `<img>` の**上**に重なる（`::before` は
    // `position: absolute` で、`<img>` は通常フロー。`opacity` がスタッキング
    // コンテキストを作るので `::before` が後から描かれる）。実測でも
    // TurboWarp のサムネイルは 10% 暗い: (60,140,220) → (54,126,198)。
    if !proj.thumbnail.is_empty() {
        // TurboWarp's `<img>` shows nothing (a transparent box over the card's grey well) while
        // the thumbnail loads — `studioview.css:118-126` only paints the `::before` well under
        // it. egui's `Image` draws a spinner by default; suppress it so a freshly opened
        // Featured Projects grid matches the skeleton cards instead of spinning.
        egui::Image::new(featured_thumbnail_src(&proj.thumbnail))
            .show_loading_spinner(false)
            .paint_at(ui, thumb_rect);
    }
    ui.painter()
        .rect_filled(thumb_rect, 0.0, document_foreground(theme).gamma_multiply(0.1));

    // `.studioview-title { height: 20px; margin-top: 2px; font-size: 0.8em; font-weight: bold }`
    // 0.8em は親の 16px 基準 → 12.8px（studioview.css:96-99,111-114）。`line-height` は
    // `normal` のまま（`height: 20px` は行ボックスではなく div の高さ）。Chromium の
    // 行ボックスは content の先頭に置かれ、baseline は ascent の位置になる。
    let title_style = TextStyle::gui(12.8 * rw_theme::player_rem_scale(ui.ctx())).bold();
    // CSS collapses whitespace before laying out the single line (studioview.css:52-56).
    let title = proj.title.split_ascii_whitespace().collect::<Vec<_>>().join(" ");
    let title_layout = text::layout(ui.ctx(), &title, title_style, Overflow::Ellipsis(CARD_W));
    text::paint_baseline(
        ui.painter(),
        pos2(
            thumb_rect.left(),
            thumb_rect.bottom() + TITLE_GAP + title_layout.baseline,
        ),
        &title_layout.lines[0].text,
        title_style,
        document_foreground(theme),
    );

    // `.studioview-author { height: 18px; font-size: 0.75em }` → 12px。
    let author_style = TextStyle::gui(12.0 * rw_theme::player_rem_scale(ui.ctx()));
    let author_label = rw_i18n::t_args(
        "tw.studioview.authorAttribution",
        "by {author}",
        &[("author", &proj.author)],
    );
    let author_layout = text::layout(
        ui.ctx(),
        &author_label,
        author_style,
        Overflow::Ellipsis(CARD_W),
    );
    text::paint_baseline(
        ui.painter(),
        pos2(
            thumb_rect.left(),
            thumb_rect.bottom() + TITLE_GAP + 20.0 + author_layout.baseline,
        ),
        &author_layout.lines[0].text,
        author_style,
        document_foreground(theme),
    );

    probe(|p| p.cards.push((rect_array(card_rect), proj.id.clone())));

    if resp.clicked() {
        probe(|p| p.clicks.push(format!("project:{}", proj.id)));
        // `FeaturedProjects.handleSelect` -> `setProjectId` も `location.href = '/<id>'`
        // （featured-projects.jsx:43-45 + tw-navigation-utils.js:5-11）。
        navigate_project_route(rt, &proj.id);
    }
}

/// `ProjectInput.extractProjectId`（project-input.jsx:65-68）は最初の `\d+` を返す。
///
/// RustWarp では Scratch / TurboWarp / RustWarp の URL も受け付けるが、任意の
/// `.sb3` URL（`https://example.com/w4-12345.sb3`）からは数字を拾わない
/// （`LoadProjectUrl` に回す）。
pub fn extract_scratch_id(input: &str) -> Option<String> {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return None;
    }
    // Bare numeric ID or `#123456`
    let bare = trimmed.strip_prefix('#').unwrap_or(trimmed);
    if !bare.is_empty() && bare.bytes().all(|b| b.is_ascii_digit()) {
        return Some(bare.to_owned());
    }
    // Known Scratch / TurboWarp / RustWarp project URLs only — never steal digits from arbitrary `.sb3` URLs!
    let lower = trimmed.to_ascii_lowercase();
    let after_host = ["scratch.mit.edu/projects/", "turbowarp.org/", "rustwarp.1zworks.com/"]
        .iter()
        .find_map(|prefix| lower.find(prefix).map(|idx| &trimmed[idx + prefix.len()..]))?;
    let digits: String = after_host
        .split(|c: char| !c.is_ascii_digit())
        .find(|s| !s.is_empty())?
        .to_owned();
    (!digits.is_empty()).then_some(digits)
}

/// `fetchProjectMeta`（`lib/tw-project-meta-fetcher-hoc.jsx:12-58`）の URL 群。
///
/// 1 本目が失敗したら 2 本目（ミラー）を試す。ホスト名は TurboWarp と同じ。
pub const METADATA_HOSTS: [&str; 2] = ["trampoline.turbowarp.org", "trampoline.turbowarp.xyz"];

/// `https://trampoline.turbowarp.org/api/projects/<id>?rudebuster=...`
/// （tw-project-meta-fetcher-hoc.jsx:15-18 のキャッシュバスター）。
pub fn metadata_path(project_id: &str) -> String {
    format!("/api/projects/{project_id}")
}

/// `https://trampoline.turbowarp.org/avatars/<author id>`
/// （tw-project-meta-fetcher-hoc.jsx:88）。
pub fn avatar_url(author_id: &str) -> String {
    format!("https://trampoline.turbowarp.org/avatars/{author_id}")
}

/// `https://scratch.mit.edu/projects/<id>/`（`description.jsx:48`）。
pub fn scratch_project_url(project_id: &str) -> String {
    format!("https://scratch.mit.edu/projects/{project_id}/")
}

/// `https://scratch.mit.edu/users/<name>/`（`description.jsx:13`）。
pub fn scratch_user_url(username: &str) -> String {
    format!("https://scratch.mit.edu/users/{username}/")
}

/// `https://scratch.mit.edu/studios/<id>/`（`featured-projects.jsx:79`）。
pub fn scratch_studio_url(studio_id: &str) -> String {
    format!("https://scratch.mit.edu/studios/{studio_id}/")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn document_title_matches_render_interface() {
        // render-interface.jsx:186-197
        assert_eq!(
            document_title("Weekend", false, "RustWarp"),
            "Weekend - RustWarp"
        );
        assert_eq!(
            document_title("Run Scratch projects faster", true, "RustWarp"),
            "RustWarp - Run Scratch projects faster"
        );
        assert_eq!(
            document_title("", false, "RustWarp"),
            "RustWarp - Run Scratch projects faster"
        );
    }

    #[test]
    fn tokenize_linkifies_mentions_hashtags_and_urls_in_decorate_order() {
        let runs = tokenize_description_line(
            "Press green flag! Credit @griffpatch see https://turbowarp.org #games",
        );
        assert!(runs.iter().any(|r| matches!(
            r,
            InlineRun::Action { text, action: InlineAction::OpenUrl(url) }
                if text == "@griffpatch" && url == "https://scratch.mit.edu/users/griffpatch/"
        )));
        assert!(runs.iter().any(|r| matches!(
            r,
            InlineRun::Action { text, action: InlineAction::OpenUrl(url) }
                if text == "https://turbowarp.org" && url == "https://turbowarp.org"
        )));
        assert!(runs.iter().any(|r| matches!(
            r,
            InlineRun::Action { text, action: InlineAction::OpenUrl(url) }
                if text == "#games" && url == "https://scratch.mit.edu/search/projects?q=games"
        )));
    }

    #[test]
    fn tokenize_keeps_scratch_urls_intact_and_trims_trailing_punctuation() {
        // `linkRegex` の末尾 `(?![^?!,:;\w\s]\S)` 相当。
        let runs = tokenize_description_line("See https://scratch.mit.edu/projects/60917032/ now.");
        assert!(runs.iter().any(|r| matches!(
            r,
            InlineRun::Action { text, action: InlineAction::OpenUrl(url) }
                if text == "https://scratch.mit.edu/projects/60917032/" && url == text
        )));
        // 末尾の `.` は URL に含めない。
        assert!(!runs.iter().any(|r| matches!(
            r,
            InlineRun::Action { text, .. } if text.ends_with("/ now.")
        )));
    }

    /// Regression for the UTF-8 panic in Paper Minecraft's description
    /// (`start byte index 16 is not a char boundary; it is inside '▶'`): the tokenizer
    /// used to advance one byte at a time and slice `line[i..]`.
    #[test]
    fn tokenize_is_utf8_safe_on_multibyte_descriptions() {
        let runs = tokenize_description_line(
            "Controls ▶ WASD 日本語 https://example.com @griffpatch #games",
        );
        let urls: Vec<_> = runs
            .iter()
            .filter_map(|run| match run {
                InlineRun::Action { action: InlineAction::OpenUrl(url), .. } => Some(url.as_str()),
                _ => None,
            })
            .collect();
        assert_eq!(
            urls,
            [
                "https://example.com",
                "https://scratch.mit.edu/users/griffpatch/",
                "https://scratch.mit.edu/search/projects?q=games",
            ]
        );
        // The plain text around the links survives byte-for-byte.
        let plain: String = runs
            .iter()
            .filter_map(|run| match run {
                InlineRun::Plain(text) => Some(text.as_str()),
                _ => None,
            })
            .collect();
        // Each link is preceded by its own plain space, so the concatenated plain runs
        // keep all three ("… 日本語 " + " " + " "), exactly as `decorate` leaves them.
        assert_eq!(plain, "Controls ▶ WASD 日本語   ");

        // A URL immediately followed by a multi-byte character must not split it.
        let runs = tokenize_description_line("https://example.com▶▶ next");
        assert!(matches!(
            runs.first(),
            Some(InlineRun::Action { text, action: InlineAction::OpenUrl(url) })
                if text == "https://example.com" && url == "https://example.com"
        ));
        let plain: String = runs
            .iter()
            .filter_map(|run| match run {
                InlineRun::Plain(text) => Some(text.as_str()),
                _ => None,
            })
            .collect();
        assert!(plain.contains("▶▶"), "plain text kept the characters: {plain:?}");

        // Widths/layout of those runs must not panic either.
        let style = TextStyle::gui(16.0).line_height(24.0);
        let ctx = egui::Context::default();
        rw_theme::Theme::default().install(&ctx);
        ctx.run_ui(Default::default(), |ui| {
            let _ = layout_inline_tokens(ui.ctx(), &runs, 200.0, style, style.bold(), 24.0);
        })
        .drop_without_applying_deltas();

        // Every start position must be a boundary (fuzz-ish sweep over the description).
        for text in [
            "▶▶▶",
            "日本語の説明 @user #tag",
            "émoji 😀 https://例え.jp/テスト",
            "\u{0301}combining",
            "",
        ] {
            let runs = tokenize_description_line(text);
            for run in &runs {
                if let InlineRun::Plain(value) = run {
                    assert!(text.contains(value.as_str()));
                }
            }
        }
    }

    #[test]
    fn extract_scratch_id_handles_scratch_urls_and_rejects_arbitrary_sb3_urls() {
        assert_eq!(extract_scratch_id("123456789").as_deref(), Some("123456789"));
        assert_eq!(extract_scratch_id("#123456789").as_deref(), Some("123456789"));
        assert_eq!(
            extract_scratch_id("https://scratch.mit.edu/projects/60917032/").as_deref(),
            Some("60917032")
        );
        assert_eq!(
            extract_scratch_id("https://turbowarp.org/60917032/editor").as_deref(),
            Some("60917032")
        );
        assert_eq!(
            extract_scratch_id("https://rustwarp.1zworks.com/#60917032").as_deref(),
            Some("60917032")
        );
        assert_eq!(
            extract_scratch_id("https://example.com/w4-12345.sb3"),
            None,
            "arbitrary custom project_url must NOT be misparsed as a Scratch ID"
        );
        assert_eq!(extract_scratch_id("https://scratch.mit.edu/projects/"), None);
    }

    #[test]
    fn scratch_links_match_upstream_templates() {
        assert_eq!(
            scratch_project_url("60917032"),
            "https://scratch.mit.edu/projects/60917032/"
        );
        assert_eq!(
            scratch_user_url("griffpatch"),
            "https://scratch.mit.edu/users/griffpatch/"
        );
        assert_eq!(
            scratch_studio_url(FEATURED_STUDIO_ID),
            "https://scratch.mit.edu/studios/27205657/"
        );
        assert_eq!(
            avatar_url("12345"),
            "https://trampoline.turbowarp.org/avatars/12345"
        );
        assert_eq!(metadata_path("60917032"), "/api/projects/60917032");
    }
}
