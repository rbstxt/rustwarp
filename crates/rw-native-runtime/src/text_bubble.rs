// SPDX-License-Identifier: GPL-3.0-only
// Bubble geometry ported from TurboWarp scratch-render/src/TextBubbleSkin.js,
// copyright Scratch Foundation and TurboWarp contributors.

use std::fmt::Write as _;
use std::sync::{Arc, LazyLock};

use resvg::{tiny_skia, usvg};
use rw_stage_render::{RasterizedImage, TextBubbleKind, TextRasterizer};

#[derive(Clone, Copy, Debug)]
pub(crate) struct NativeTextRasterizer;

// scratch-render/src/TextBubbleSkin.js DEFAULT_BUBBLE_STYLE.
const FONT_SIZE: f32 = 14.0;
const FONT_HEIGHT_RATIO: f32 = 0.9;
const LINE_HEIGHT: f32 = 16.0;
const MAX_LINE_WIDTH: f32 = 170.0;
const MIN_WIDTH: f32 = 50.0;
const PADDING: f32 = 10.0;
const RADIUS: f32 = 16.0;
const STROKE: f32 = 4.0;
const TAIL_HEIGHT: f32 = 12.0;
// Bubble text must resolve to the same faces the reference uses. Latin glyphs come from the
// embedded Ubuntu face (TurboWarp asks for `Helvetica, sans-serif`, TextBubbleSkin.js:24-31).
//
// CJK has no Latin fallback, so the name has to be explicit: leaving it to the per-character
// fallback made resvg take the first covering face in fontdb order, which is not the face Chromium
// resolves for the same text. Naming the CJK families first keeps the choice deterministic and
// lines it up with fontconfig's `sans-serif` preference on the CI image.
const FONT: &str = "Helvetica, Arial, Liberation Sans, DejaVu Sans, Ubuntu, \
Noto Sans CJK JP, Noto Sans CJK SC, Noto Sans CJK TC, Noto Sans CJK KR, Noto Sans JP, \
Noto Sans SC, Source Han Sans, sans-serif";

// The embedded font is the same fallback shipped with egui. It also serves CI
// systems where the OS has no sans-serif font installed.
static FONTS: LazyLock<Arc<fontdb::Database>> = LazyLock::new(|| {
    let mut db = fontdb::Database::new();
    load_system_fonts_sorted(&mut db);
    db.load_font_data(epaint_default_fonts::UBUNTU_LIGHT.to_vec());
    db.set_sans_serif_family("Ubuntu");
    Arc::new(db)
});

fn options() -> usvg::Options<'static> {
    usvg::Options {
        fontdb: Arc::clone(&FONTS),
        ..Default::default()
    }
}

/// Load the system fonts in a deterministic order.
///
/// `Database::load_system_fonts` inserts faces in directory-traversal order, and usvg resolves a
/// character that the requested family lacks with `default_fallback_selector`
/// (usvg-0.45.1 `src/text/mod.rs:147-188`), which returns the *first* face in database order that
/// covers the character. On a machine with several CJK faces installed (Noto Sans CJK JP/KR/SC/TC)
/// the winner therefore changed between runs, which changed glyph advances, the line wrap and the
/// bubble height: the same fixture captured 5 lines on one CI run and 6 on the next while the
/// TurboWarp reference frames were byte-identical.
///
/// Collecting the font files, sorting them and loading them in that order makes the database
/// deterministic, so the fallback choice is stable without overriding usvg's resolver.
fn load_system_fonts_sorted(db: &mut fontdb::Database) {
    fn collect(dir: &std::path::Path, out: &mut Vec<std::path::PathBuf>, depth: usize) {
        if depth > 8 {
            return;
        }
        let Ok(entries) = std::fs::read_dir(dir) else {
            return;
        };
        let mut children: Vec<std::path::PathBuf> =
            entries.filter_map(Result::ok).map(|entry| entry.path()).collect();
        children.sort();
        for path in children {
            let Ok(meta) = std::fs::metadata(&path) else {
                continue;
            };
            if meta.is_dir() {
                collect(&path, out, depth + 1);
                continue;
            }
            let extension = path
                .extension()
                .and_then(|extension| extension.to_str())
                .map(str::to_ascii_lowercase);
            if matches!(
                extension.as_deref(),
                Some("ttf" | "otf" | "ttc" | "otc")
            ) {
                out.push(path);
            }
        }
    }

    let mut roots: Vec<std::path::PathBuf> = vec![
        "/usr/share/fonts".into(),
        "/usr/local/share/fonts".into(),
        "/System/Library/Fonts".into(),
        "/Library/Fonts".into(),
        "C:/Windows/Fonts".into(),
    ];
    if let Some(home) = std::env::var_os("HOME") {
        let home = std::path::PathBuf::from(home);
        roots.push(home.join(".fonts"));
        roots.push(home.join(".local/share/fonts"));
        roots.push(home.join("Library/Fonts"));
    }

    let mut files = Vec::new();
    for root in roots {
        collect(&root, &mut files, 0);
    }
    files.sort();
    files.dedup();
    for file in files {
        // Individual unreadable or unsupported files are skipped, like `load_system_fonts`.
        let _ = db.load_font_file(file);
    }
}

fn escape(text: &str) -> String {
    text.chars()
        .filter(|&c| c >= ' ' || c == '\t')
        .fold(String::new(), |mut out, ch| {
            match ch {
                '&' => out.push_str("&amp;"),
                '<' => out.push_str("&lt;"),
                '>' => out.push_str("&gt;"),
                _ => out.push(ch),
            }
            out
        })
}

fn line_svg(line: &str, x: f32, y: f32) -> String {
    let escaped = escape(line);
    format!(
        r##"<text x="{x}" y="{y}" font-family="{FONT}" font-size="{FONT_SIZE}" fill="#575E75" xml:space="preserve">{escaped}</text>"##
    )
}

fn measure(line: &str, options: &usvg::Options<'_>) -> f32 {
    let svg = format!(
        r#"<svg xmlns="http://www.w3.org/2000/svg" width="480" height="360">{}</svg>"#,
        line_svg(line, 0.0, FONT_SIZE)
    );
    usvg::Tree::from_str(&svg, options).map_or(0.0, |tree| tree.root().bounding_box().width())
}

fn wrap(text: &str, options: &usvg::Options<'_>) -> Vec<(String, f32)> {
    let mut lines = Vec::new();
    for paragraph in text.split('\n') {
        let mut rest = paragraph;
        while measure(rest, options) > MAX_LINE_WIDTH {
            let mut fit = 0;
            let mut word_end = 0;
            for (index, character) in rest.char_indices() {
                let end = index + character.len_utf8();
                if fit > 0 && measure(&rest[..end], options) > MAX_LINE_WIDTH {
                    break;
                }
                if character.is_whitespace() {
                    word_end = index;
                }
                fit = end;
            }
            let end = if word_end > 0 { word_end } else { fit };
            let (line, remaining) = rest.split_at(end);
            lines.push((line.to_owned(), measure(line, options)));
            rest = remaining.trim_start();
        }
        lines.push((rest.to_owned(), measure(rest, options)));
    }
    lines
}

/// Bubble geometry in Scratch units (`TextBubbleSkin._reflowLines`,
/// `scratch-render src/TextBubbleSkin.js:141-161`).
struct Layout {
    lines: Vec<(String, f32)>,
    /// `_textAreaSize.width` — padded text area (`TextBubbleSkin.js:151,154`).
    body_w: f32,
    /// `_textAreaSize.height` (`TextBubbleSkin.js:152,155`).
    body_h: f32,
    /// `_size[0]` (`TextBubbleSkin.js:157`).
    width: f32,
    /// `_size[1]` (`TextBubbleSkin.js:158`).
    height: f32,
}

fn layout(text: &str, options: &usvg::Options<'_>) -> Layout {
    let lines = wrap(text, options);
    // paddedWidth = max(longestLineWidth, minWidth) + padding * 2
    // (TextBubbleSkin.js:151). The reference keeps this a float; only the canvas is ceiled
    // (TextBubbleSkin.js:179-180), so do not round it here.
    let body_w = lines
        .iter()
        .map(|(_, width)| *width)
        .fold(MIN_WIDTH, f32::max)
        + 2.0 * PADDING;
    // paddedHeight = lineHeight * lines + padding * 2 (TextBubbleSkin.js:152)
    let body_h = (lines.len() as f32) * LINE_HEIGHT + 2.0 * PADDING;
    Layout {
        lines,
        body_w,
        body_h,
        // _size[0] = paddedWidth + strokeWidth; _size[1] = paddedHeight + strokeWidth +
        // tailHeight (TextBubbleSkin.js:157-158)
        width: body_w + STROKE,
        height: body_h + STROKE + TAIL_HEIGHT,
    }
}

impl TextRasterizer for NativeTextRasterizer {
    fn measure_text_bubble(
        &self,
        _kind: TextBubbleKind,
        text: &str,
        _points_left: bool,
    ) -> Result<[f64; 2], String> {
        let options = options();
        let l = layout(text, &options);
        Ok([l.width as f64, l.height as f64])
    }

    fn rasterize_text_bubble(
        &self,
        kind: TextBubbleKind,
        text: &str,
        points_left: bool,
        scale: f32,
    ) -> Result<RasterizedImage, String> {
        let options = options();
        let l = layout(text, &options);
        let (body_w, body_h, width, height) = (l.body_w, l.body_h, l.width, l.height);
        let inset = STROKE / 2.0;
        let right = body_w - RADIUS;
        let bottom = body_h - RADIUS;
        let mut svg = format!(
            r#"<svg xmlns="http://www.w3.org/2000/svg" width="{width}" height="{height}"><g transform="translate({inset} {inset})">"#
        );
        if points_left {
            let _ = write!(svg, r#"<g transform="translate({body_w} 0) scale(-1 1)">"#);
        }
        // _renderTextBubble draws the stroke first, then the fill over its inner half.
        let outline = format!(
            "M {RADIUS} {body_h} A {RADIUS} {RADIUS} 0 0 1 0 {bottom} V {RADIUS} A {RADIUS} {RADIUS} 0 0 1 {RADIUS} 0 H {right} A {RADIUS} {RADIUS} 0 0 1 {body_w} {RADIUS} V {bottom} A {RADIUS} {RADIUS} 0 0 1 {right} {body_h}"
        );
        let tail = match kind {
            TextBubbleKind::Say => "c 0 4 4 8 4 10 a 2 2 0 0 1 -2 2 c -3 0 -13 -4 -18 -12 Z",
            TextBubbleKind::Think => "h -12 a 4 4 0 0 1 -8 0 Z",
        };
        let _ = write!(
            svg,
            r#"<g fill="white" stroke="black" stroke-opacity="0.15" stroke-width="{STROKE}" paint-order="stroke fill"><path d="{outline} {tail}"/>"#
        );
        if kind == TextBubbleKind::Think {
            let _ = write!(
                svg,
                r#"<circle cx="{}" cy="{}" r="2.25"/><circle cx="{}" cy="{}" r="1.5"/>"#,
                right - 9.25,
                body_h + 7.25,
                right - 1.5,
                body_h + 9.5
            );
        }
        svg.push_str("</g>");
        if points_left {
            svg.push_str("</g>");
        }
        for (i, (line, _)) in l.lines.iter().enumerate() {
            svg.push_str(&line_svg(
                line,
                PADDING,
                PADDING + FONT_HEIGHT_RATIO * FONT_SIZE + i as f32 * LINE_HEIGHT,
            ));
        }
        svg.push_str("</g></svg>");

        let tree = usvg::Tree::from_str(&svg, &options).map_err(|err| err.to_string())?;
        // The canvas is `Math.ceil(size * scale)` (TextBubbleSkin.js:179-180).
        let width_px = (width * scale).ceil() as u32;
        let height_px = (height * scale).ceil() as u32;
        let mut image =
            tiny_skia::Pixmap::new(width_px, height_px).ok_or("Invalid text bubble dimensions")?;
        resvg::render(
            &tree,
            tiny_skia::Transform::from_scale(scale, scale),
            &mut image.as_mut(),
        );
        Ok(RasterizedImage {
            width: width_px,
            height: height_px,
            rgba8: image.take(),
            premultiplied: true,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn speech_and_thought_rasterize_text_wrap_and_mirror_only_the_tail() {
        let text = "Scratch <&>\nThe quick brown fox jumps over the lazy dog.";
        let render = |kind, left| {
            NativeTextRasterizer
                .rasterize_text_bubble(kind, text, left, 2.0)
                .unwrap()
        };
        let say = render(TextBubbleKind::Say, false);
        let left = render(TextBubbleKind::Say, true);
        let think = render(TextBubbleKind::Think, false);
        assert!(say.height > 2 * (LINE_HEIGHT + 2.0 * PADDING + STROKE + TAIL_HEIGHT) as u32);
        assert!(
            say.rgba8
                .chunks_exact(4)
                .any(|p| p == [0x57, 0x5e, 0x75, 255])
        );
        // Everything above the tail is the rounded body, which is horizontally symmetric.
        let body_h = layout(text, &options()).body_h;
        let body_bytes = (body_h * 2.0) as usize * say.width as usize * 4;
        assert_eq!(say.rgba8[..body_bytes], left.rgba8[..body_bytes]);
        assert_ne!(say.rgba8[body_bytes..], left.rgba8[body_bytes..]);
        assert_ne!(say.rgba8[body_bytes..], think.rgba8[body_bytes..]);
    }

    /// The font database must be ordered independently of directory-traversal order, because
    /// usvg's fallback selector takes the first face covering a character.
    #[test]
    fn sorted_system_fonts_produce_a_stable_face_order() {
        fn face_names(db: &fontdb::Database) -> Vec<(String, u32)> {
            db.faces()
                .map(|face| {
                    (
                        face.families
                            .first()
                            .map(|(name, _)| name.clone())
                            .unwrap_or_default(),
                        face.index,
                    )
                })
                .collect()
        }

        let mut first = fontdb::Database::new();
        load_system_fonts_sorted(&mut first);
        let mut second = fontdb::Database::new();
        load_system_fonts_sorted(&mut second);

        assert_eq!(face_names(&first), face_names(&second));
    }

    #[test]
    fn cjk_bubble_wraps_to_the_same_geometry_on_every_render() {
        let text = "こんにちは世界。スクラッチのステージで日本語のふきだしを表示します。";
        let first = NativeTextRasterizer
            .rasterize_text_bubble(TextBubbleKind::Say, text, false, 2.0)
            .unwrap();
        for _ in 0..3 {
            let again = NativeTextRasterizer
                .rasterize_text_bubble(TextBubbleKind::Say, text, false, 2.0)
                .unwrap();
            assert_eq!((first.width, first.height), (again.width, again.height));
            assert_eq!(first.rgba8, again.rgba8);
        }
    }
}
