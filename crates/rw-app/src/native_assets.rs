// SPDX-License-Identifier: GPL-3.0-only
//! Native upload conversions for costumes, backdrops, sounds and sprites.
//!
//! The Web build hands dropped or picked files to the browser (`web/asset-actions.js`,
//! `web/assets.js`), using `createImageBitmap`, `AudioContext.decodeAudioData` and DOM
//! sanitisation. The desktop build has no DOM, so the same conversions happen here in Rust:
//!
//! - images are decoded with `image` / `gif`, resized with scratch-gui
//!   `lib/file-uploader.js` + `@turbowarp/scratch-svg-renderer` `BitmapAdapter` rules and
//!   re-encoded as PNG,
//! - SVGs are repaired and sanitised with a port of scratch-svg-renderer
//!   `fixup-svg-string.js` plus an allow-list scrub (GPL-3.0),
//! - sounds keep WAV/MP3 bytes untouched and are otherwise decoded and re-encoded as PCM16 WAV,
//! - list monitor import/export mirrors `lib/import-csv.js` + `containers/monitor.jsx`.

use std::io::Cursor;

use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64;
use image::{ColorType, ImageEncoder, ImageReader, RgbaImage, codecs::png::PngEncoder};
use rw_host_core::project_guard::guard_svg_upload;
use rw_host_core::ProjectLimits;

/// Scratch's stage resolution, used by the bitmap upload scaling rules.
// scratch-gui lib/file-uploader.js passes `vm.runtime.stageWidth/stageHeight` (480x360) to the
// BitmapAdapter; `src/lib/screen-constants.js` uses the same defaults.
pub const STAGE_WIDTH: u32 = 480;
pub const STAGE_HEIGHT: u32 = 360;

/// Largest bitmap edge accepted by the VM/renderer paths in this crate.
const MAX_BITMAP_DIM: u32 = 8192;
/// A GIF with more frames than this is truncated instead of exhausting memory.
pub const MAX_GIF_FRAMES: usize = 512;

/// One costume (or backdrop) ready to hand to `scratch-vm`.
#[derive(Clone, Debug, PartialEq)]
pub struct PreparedCostume {
    pub name: String,
    pub data_format: &'static str,
    pub bytes: Vec<u8>,
    /// `None` for SVG: the VM derives the rotation centre from the rendered skin.
    pub bitmap_resolution: Option<u32>,
    pub rotation_center: Option<[f64; 2]>,
}

/// A sound ready to hand to `scratch-vm`.
#[derive(Clone, Debug, PartialEq)]
pub struct PreparedSound {
    pub name: String,
    pub data_format: &'static str,
    pub bytes: Vec<u8>,
}

/// What a dropped file should become, mirroring `web/asset-actions.js` `splitFilename` and
/// scratch-gui `lib/file-uploader.js` type switches.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DroppedKind {
    Image { is_svg: bool, is_gif: bool },
    Sound,
    SpriteArchive,
    Project,
    Unknown,
}

/// `web/asset-actions.js` `splitFilename`: the name is everything before the first dot and the
/// format is the text after the last dot.
pub fn split_filename(filename: &str) -> (String, String) {
    let first_dot = filename.find('.');
    let last_dot = filename.rfind('.');
    let name = match first_dot {
        Some(0) | None => filename.to_owned(),
        Some(index) => filename[..index].to_owned(),
    };
    let format = match last_dot {
        Some(index) => filename[index + 1..].to_ascii_lowercase(),
        None => String::new(),
    };
    (name, format)
}

/// `scratch-gui lib/file-uploader.js` sprite/zip detection: a `.sprite3`/`.sprite2` archive is a
/// ZIP, so `PK\x03\x04` is enough to route it to `vm.addSprite`.
pub fn looks_like_zip(bytes: &[u8]) -> bool {
    bytes.len() >= 2 && bytes[0] == b'P' && bytes[1] == b'K'
}

/// `web/asset-actions.js` `hasSpriteMagic`: ZIP, `ScratchV` (`.sprite`) or a JSON object.
pub fn has_sprite_magic(bytes: &[u8]) -> bool {    if looks_like_zip(bytes) {
        return true;
    }
    if bytes.len() >= 8 && &bytes[..8] == b"ScratchV" {
        return true;
    }
    let mut index = 0;
    if bytes.len() >= 3 && bytes[0] == 0xEF && bytes[1] == 0xBB && bytes[2] == 0xBF {
        index = 3;
    }
    while index < bytes.len()
        && matches!(bytes[index], b' ' | b'\t' | b'\n' | b'\r')
    {
        index += 1;
    }
    index < bytes.len() && bytes[index] == b'{'
}

/// Route a file by its extension first (the native dialog has no MIME type) and fall back to the
/// magic bytes, like `web/asset-actions.js` `importSpriteFile`.
pub fn classify(name: &str, mime: &str, bytes: &[u8]) -> DroppedKind {
    let (_, format) = split_filename(name);
    let mime = mime.to_ascii_lowercase();
    if matches!(format.as_str(), "sb" | "sb2" | "sb3") || mime.contains("scratch.sb") {
        return DroppedKind::Project;
    }
    if matches!(format.as_str(), "sprite" | "sprite2" | "sprite3")
        || mime.contains("scratch")
        || has_sprite_magic(bytes)
    {
        return DroppedKind::SpriteArchive;
    }
    let image = format == "svg"
        || mime.starts_with("image/")
        || matches!(format.as_str(), "png" | "jpg" | "jpeg" | "jfif" | "webp" | "gif" | "bmp");
    if image {
        return DroppedKind::Image {
            is_svg: format == "svg" || mime == "image/svg+xml",
            is_gif: format == "gif" || mime == "image/gif",
        };
    }
    if mime.starts_with("audio/")
        || matches!(format.as_str(), "wav" | "mp3" | "ogg" | "flac" | "m4a" | "aac")
    {
        return DroppedKind::Sound;
    }
    DroppedKind::Unknown
}

/// Validate a `.sprite3`/`.sprite2` archive before the VM's `addSprite` inflates it.
///
/// `vm.addSprite` runs scratch-parser's `unzip.js` and then `sb3.deserialize` with no
/// malicious-project guard, so a sprite could carry a 200,000-item list, a cyclic script, a
/// duplicate `sprite.json` entry or a 20 MB SVG into a project that refuses the same content as
/// `.sb3` (bugs #50, #51). This parses the archive with the same pure-Rust reader as a project and
/// applies the identical ceilings before the bytes reach V8. Mirrors `guardSpriteArchive` in
/// `web/fast-sb3.js`.
///
/// `validate_blocks` is `true` in editor mode, where a workspace will later be built.
pub fn guard_sprite_archive(bytes: &[u8], validate_blocks: bool) -> Result<(), String> {
    if !looks_like_zip(bytes) {
        // A bare `sprite.json` object is validated by the VM's scratch-parser; a non-ZIP here is
        // an old `.sprite` (ScratchV) that has no sprite.json guard to apply.
        return Ok(());
    }
    match rw_host_core::sb3::Sb3Project::sprite_from_zip_bytes_limited(
        bytes,
        ProjectLimits::default(),
        validate_blocks,
    ) {
        Ok(_) => Ok(()),
        // No `sprite.json`: this is not a sprite archive (e.g. an `.sb3` dropped in the sprite
        // zone). Leave it to `vm.addSprite`, which rejects it itself; the guard only refuses
        // archives that *are* sprites but break a ceiling.
        Err(rw_host_core::Sb3Error::MissingProjectJson) => Ok(()),
        Err(err) => Err(err.to_string()),
    }
}

// ---------------------------------------------------------------------------
// Bitmap scaling (scratch-svg-renderer src/bitmap-adapter.js)
// ---------------------------------------------------------------------------

/// `BitmapAdapter.getResizedWidthHeight` (bitmap-adapter.js:76-110).
///
/// Images at most the stage size are doubled so a bitmap costume keeps its natural CSS size at
/// 100% (all bitmap costumes are stored at `bitmapResolution` 2). Larger images are capped at
/// twice the stage size while preserving the aspect ratio.
pub fn resized_dimensions(old_width: u32, old_height: u32) -> (u32, u32) {
    let stage_w = STAGE_WIDTH as f64;
    let stage_h = STAGE_HEIGHT as f64;
    let stage_ratio = stage_w / stage_h;
    let width = if old_width == 0 { 1 } else { old_width };
    let height = if old_height == 0 { 1 } else { old_height };
    if width as f64 <= stage_w && height as f64 <= stage_h {
        return ((width * 2).max(1), (height * 2).max(1));
    }
    if width as f64 <= stage_w * 2.0 && height as f64 <= stage_h * 2.0 {
        return (width, height);
    }
    let image_ratio = f64::from(width) / f64::from(height);
    if image_ratio >= stage_ratio {
        // Wide image: fit the width, preserve the ratio.
        let new_w = stage_w * 2.0;
        let new_h = new_w / image_ratio;
        return ((new_w.round() as u32).max(1), (new_h.round() as u32).max(1));
    }
    // Tall image: fit the height, preserve the ratio.
    let new_h = stage_h * 2.0;
    let new_w = new_h * image_ratio;
    ((new_w.round() as u32).max(1), (new_h.round() as u32).max(1))
}

pub fn decode_bitmap(bytes: &[u8]) -> Result<RgbaImage, String> {
    let mut reader = ImageReader::new(Cursor::new(bytes))
        .with_guessed_format()
        .map_err(|error| format!("Could not read image: {error}"))?;
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(MAX_BITMAP_DIM);
    limits.max_image_height = Some(MAX_BITMAP_DIM);
    reader.limits(limits);
    reader
        .decode()
        .map(|image| image.into_rgba8())
        .map_err(|error| format!("Could not decode image: {error}"))
}

pub fn encode_png(image: &RgbaImage) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    PngEncoder::new(&mut out)
        .write_image(
            image.as_raw(),
            image.width(),
            image.height(),
            ColorType::Rgba8.into(),
        )
        .map_err(|error| format!("Could not encode PNG: {error}"))?;
    Ok(out)
}

/// Nearest-neighbour resize, matching `BitmapAdapter.resize`'s two-pass canvas stretch.
pub fn resize_nearest(image: &RgbaImage, width: u32, height: u32) -> RgbaImage {
    image::imageops::resize(
        image,
        width.max(1),
        height.max(1),
        image::imageops::FilterType::Nearest,
    )
}

/// Scratch stores bitmap costumes at resolution 2 with the rotation centre at the image centre.
fn bitmap_costume(name: String, image: &RgbaImage) -> Result<PreparedCostume, String> {
    Ok(PreparedCostume {
        name,
        data_format: "png",
        bytes: encode_png(image)?,
        bitmap_resolution: Some(2),
        rotation_center: Some([
            f64::from(image.width()) / 2.0,
            f64::from(image.height()) / 2.0,
        ]),
    })
}

// ---------------------------------------------------------------------------
// SVG fixup + sanitisation (scratch-svg-renderer src/fixup-svg-string.js, sanitize-svg.js)
// ---------------------------------------------------------------------------

/// Port of `fixup-svg-string.js`: repair the SVGs Scratch is known to mis-handle before parsing.
pub fn fixup_svg_string(input: &str) -> String {
    let mut svg = input.to_owned();

    // Add the root namespace when it is missing.
    if let Some(tag) = first_svg_tag(&svg)
        && !tag.contains("xmlns=")
    {
        svg = svg.replacen("<svg ", "<svg xmlns=\"http://www.w3.org/2000/svg\" ", 1);
    }
    // Illustrator SVGs with undeclared entities: replace them with an Adobe namespace reference.
    if let Some(tag) = first_svg_tag(&svg)
        && tag.contains("&ns_")
        && !svg.contains("<!DOCTYPE")
    {
        let replaced = replace_ns_entities(tag);
        svg = svg.replacen(tag, &replaced, 1);
    }
    // Photoshop writes `data:img/png`, which browsers refuse to render.
    if svg.contains("data:img/png") {
        svg = svg.replace("xlink:href=\"data:img/png", "xlink:href=\"data:image/png");
    }
    // Inkscape sometimes binds prefixes to the reserved XML namespace; rename the binding.
    svg = rename_reserved_xmlns(&svg);
    // `svg:` prefixed tags (Inkscape) are not recognised by parsers or the paint editor.
    svg = strip_svg_prefix(&svg);
    // `<metadata>` may hold unparseable garbage from Illustrator.
    svg = blank_element(&svg, "metadata");
    // Scripts are stripped entirely.
    svg = blank_element(&svg, "script");
    svg
}

fn first_svg_tag(svg: &str) -> Option<&str> {
    let start = svg.find("<svg ")?;
    let end = svg[start..].find('>')? + start + 1;
    Some(&svg[start..end])
}

fn replace_ns_entities(tag: &str) -> String {
    let mut out = String::with_capacity(tag.len());
    let mut rest = tag;
    while let Some(index) = rest.find("&ns_") {
        out.push_str(&rest[..index]);
        let after = &rest[index..];
        match after.find(';') {
            Some(end) => {
                out.push_str("http://ns.adobe.com/Extensibility/1.0/");
                rest = &after[end + 1..];
            }
            None => {
                out.push_str(after);
                return out;
            }
        }
    }
    out.push_str(rest);
    out
}

fn rename_reserved_xmlns(svg: &str) -> String {
    const RESERVED: &str = "\"http://www.w3.org/XML/1998/namespace\"";
    let mut out = String::with_capacity(svg.len());
    let mut rest = svg;
    while let Some(index) = rest.find("xmlns:") {
        let name_start = index + "xmlns:".len();
        let Some(colon_end) = rest[name_start..].find('=') else {
            break;
        };
        let name = &rest[name_start..name_start + colon_end];
        let attr_end = name_start + colon_end;
        if name == "xml" || !rest[attr_end..].starts_with(RESERVED) {
            out.push_str(&rest[..name_start]);
            rest = &rest[name_start..];
            continue;
        }
        out.push_str(&rest[..attr_end]);
        out.push_str("\"http://dummy.namespace\"");
        rest = &rest[attr_end + RESERVED.len()..];
    }
    out.push_str(rest);
    out
}

fn strip_svg_prefix(svg: &str) -> String {
    let bytes = svg.as_bytes();
    let mut out = String::with_capacity(svg.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'<' {
            let mut cursor = index + 1;
            while matches!(bytes.get(cursor), Some(b' ' | b'\t' | b'\n' | b'\r')) {
                cursor += 1;
            }
            let mut after_slash = cursor;
            if bytes.get(after_slash) == Some(&b'/') {
                after_slash += 1;
                while matches!(bytes.get(after_slash), Some(b' ' | b'\t' | b'\n' | b'\r')) {
                    after_slash += 1;
                }
            }
            if svg.is_char_boundary(after_slash) && svg[after_slash..].starts_with("svg:") {
                out.push_str(&svg[index..after_slash]);
                index = after_slash + "svg:".len();
                continue;
            }
        }
        let ch = svg[index..].chars().next().unwrap_or('\u{0}');
        out.push(ch);
        index += ch.len_utf8();
    }
    out
}

/// Replace element contents with an empty body (`<metadata>…</metadata>` -> `<metadata></metadata>`).
fn blank_element(svg: &str, tag: &str) -> String {
    let open = format!("<{tag}");
    let close = format!("</{tag}>");
    let mut out = String::with_capacity(svg.len());
    let mut rest = svg;
    while let Some(start) = rest.find(&open) {
        // Only match a real tag (`<tag>` or `<tag ...>`), not `<tags>`.
        let after = &rest[start + open.len()..];
        if !(after.starts_with('>') || after.starts_with(' ') || after.starts_with('\t') || after.starts_with('\n') || after.starts_with('\r')) {
            out.push_str(&rest[..start + open.len()]);
            rest = &rest[start + open.len()..];
            continue;
        }
        let Some(open_end) = rest[start..].find('>') else {
            break;
        };
        let open_end = start + open_end + 1;
        // A self-closing tag has no body.
        if rest[start..open_end].ends_with("/>") {
            out.push_str(&rest[..open_end]);
            rest = &rest[open_end..];
            continue;
        }
        let Some(body_end) = rest[open_end..].find(&close) else {
            out.push_str(&rest[..open_end]);
            rest = &rest[open_end..];
            continue;
        };
        out.push_str(&rest[..open_end]);
        out.push_str(&close);
        rest = &rest[open_end + body_end + close.len()..];
    }
    out.push_str(rest);
    out
}

// The native renderer has no browser DOM. Rebuild a passive SVG from parsed nodes;
// do not pass through raw tags, attribute spellings, or foreign namespaces.
const SVG_NS: &str = "http://www.w3.org/2000/svg";
const XLINK_NS: &str = "http://www.w3.org/1999/xlink";
const SVG_ELEMENTS: &str = "svg a circle clipPath defs desc ellipse filter g image line linearGradient marker mask path pattern polygon polyline radialGradient rect stop switch symbol text textPath title tspan use view feBlend feColorMatrix feComponentTransfer feComposite feConvolveMatrix feDiffuseLighting feDisplacementMap feDistantLight feDropShadow feFlood feFuncA feFuncB feFuncG feFuncR feGaussianBlur feMerge feMergeNode feMorphology feOffset fePointLight feSpecularLighting feSpotLight feTile feTurbulence";
const SVG_ATTRIBUTES: &str = "alignment-baseline baseline-shift class clip clipPathUnits clip-path clip-rule color color-interpolation color-interpolation-filters cx cy d dx dy direction display dominant-baseline fill fill-opacity fill-rule filter filterUnits flood-color flood-opacity font-family font-size font-stretch font-style font-variant font-weight fx fy fr gradientUnits gradientTransform height id image-rendering letter-spacing marker-end marker-mid marker-start markerHeight markerUnits markerWidth mask maskContentUnits maskUnits mask-type offset opacity orient overflow paint-order pathLength patternContentUnits patternTransform patternUnits pointer-events points preserveAspectRatio r rx ry refX refY rotate shape-rendering stop-color stop-opacity stroke stroke-dasharray stroke-dashoffset stroke-linecap stroke-linejoin stroke-miterlimit stroke-opacity stroke-width text-anchor text-decoration textLength lengthAdjust text-rendering transform vector-effect viewBox visibility width word-spacing x x1 x2 y y1 y2 in in2 result type values mode operator k1 k2 k3 k4 stdDeviation baseFrequency numOctaves seed stitchTiles scale xChannelSelector yChannelSelector primitiveUnits surfaceScale diffuseConstant specularConstant specularExponent lighting-color kernelMatrix kernelUnitLength order targetX targetY divisor bias edgeMode preserveAlpha azimuth elevation z pointsAtX pointsAtY pointsAtZ limitingConeAngle amplitude exponent intercept slope tableValues radius";

fn escape_svg(out: &mut String, value: &str) {
    for c in value.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            _ => out.push(c),
        }
    }
}

fn fragment_reference(value: &str) -> bool {
    value.strip_prefix('#').is_some_and(|id| {
        !id.is_empty()
            && id.chars().all(|c| !c.is_whitespace() && !matches!(c, '"' | '\'' | '(' | ')' | '\\' | '<' | '>'))
    })
}

fn embedded_bitmap(value: &str) -> bool {
    let Some((header, data)) = value.split_once(',') else { return false };
    matches!(header, "data:image/png;base64" | "data:image/jpeg;base64" | "data:image/gif;base64" | "data:image/webp;base64")
        && !data.is_empty()
        && data.bytes().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'+' | b'/' | b'=') || c.is_ascii_whitespace())
}

fn passive_presentation(value: &str) -> bool {
    // Disallow CSS escaping, comments and indirect substitution. Resource-bearing
    // presentations only admit a single local fragment, such as a gradient fill.
    if value.contains(['\\', '@', ';', '{', '}']) || value.contains("/*") {
        return false;
    }
    let lower = value.to_ascii_lowercase();
    if lower.contains("var(") || lower.contains("attr(") {
        return false;
    }
    if lower.contains("url") {
        return lower.starts_with("url(")
            && value.ends_with(')')
            && fragment_reference(value[4..value.len() - 1].trim());
    }
    true
}

fn svg_elements() -> &'static std::collections::HashSet<&'static str> {
    static ELEMENTS: std::sync::OnceLock<std::collections::HashSet<&str>> = std::sync::OnceLock::new();
    ELEMENTS.get_or_init(|| SVG_ELEMENTS.split_ascii_whitespace().collect())
}

fn svg_attributes() -> &'static std::collections::HashSet<&'static str> {
    static ATTRIBUTES: std::sync::OnceLock<std::collections::HashSet<&str>> = std::sync::OnceLock::new();
    ATTRIBUTES.get_or_init(|| SVG_ATTRIBUTES.split_ascii_whitespace().collect())
}

fn write_passive_svg(
    node: roxmltree::Node<'_, '_>, out: &mut String, depth: usize,
) -> Result<(), String> {
    if node.is_text() {
        escape_svg(out, node.text().unwrap_or_default());
        return Ok(());
    }
    let tag = node.tag_name().name();
    if !node.is_element()
        || node.tag_name().namespace().is_some_and(|ns| ns != SVG_NS)
        || !svg_elements().contains(tag)
    {
        return Ok(());
    }
    if depth >= 128 {
        return Err("SVG nesting exceeds the costume editor limit".into());
    }
    out.push('<');
    out.push_str(tag);
    if depth == 0 {
        out.push_str(" xmlns=\"http://www.w3.org/2000/svg\" xmlns:xlink=\"http://www.w3.org/1999/xlink\"");
    }
    for attr in node.attributes() {
        let name = attr.name();
        let value = attr.value().trim();
        let prefix = match (attr.namespace(), name) {
            (Some("http://www.w3.org/XML/1998/namespace"), "space")
                if matches!(value, "default" | "preserve") => "xml:",
            (Some("http://www.w3.org/XML/1998/namespace"), "lang") => "xml:",
            (None, "href") | (Some(XLINK_NS), "href")
                if fragment_reference(value) || (tag == "image" && embedded_bitmap(value)) =>
            {
                if attr.namespace().is_some() { "xlink:" } else { "" }
            }
            (None, _) if svg_attributes().contains(name)
                && passive_presentation(value) => "",
            (None, "style") => {
                // Preserve common inline presentation declarations, but never whole stylesheets.
                let mut style = String::new();
                for (property, value) in value.split(';').filter_map(|s| s.split_once(':')) {
                    let property = property.trim();
                    let value = value.trim();
                    if matches!(property, "fill" | "fill-opacity" | "fill-rule" | "stroke" | "stroke-width"
                        | "stroke-opacity" | "stroke-linecap" | "stroke-linejoin" | "stroke-dasharray"
                        | "opacity" | "display" | "visibility" | "font-family" | "font-style"
                        | "font-size" | "font-weight" | "text-anchor" | "stop-color" | "stop-opacity"
                        | "clip-path" | "mask" | "filter") && passive_presentation(value)
                    {
                        style.push_str(property);
                        style.push(':');
                        style.push_str(value);
                        style.push(';');
                    }
                }
                if !style.is_empty() {
                    out.push_str(" style=\"");
                    escape_svg(out, &style);
                    out.push('"');
                }
                continue;
            }
            _ => continue,
        };
        out.push(' ');
        out.push_str(prefix);
        out.push_str(name);
        out.push_str("=\"");
        escape_svg(out, value);
        out.push('"');
    }
    out.push('>');
    for child in node.children() {
        write_passive_svg(child, out, depth + 1)?;
    }
    out.push_str("</");
    out.push_str(tag);
    out.push('>');
    Ok(())
}

pub fn sanitize_svg(input: &str) -> Result<String, String> {
    let repaired = fixup_svg_string(input);
    // DTDs are disabled. A malformed upload fails before entering the VM or asset store.
    let document = roxmltree::Document::parse(&repaired)
        .map_err(|error| format!("Invalid SVG: {error}"))?;
    let root = document.root_element();
    if root.tag_name().name() != "svg" || root.tag_name().namespace().is_some_and(|ns| ns != SVG_NS) {
        return Err("SVG root element expected".into());
    }
    let mut output = String::with_capacity(repaired.len());
    write_passive_svg(root, &mut output, 0)?;
    if let Some(comment) = rotation_center_comment(input) {
        output.push_str(&comment);
    }
    Ok(output)
}

/// `sanitize-svg.js` keeps a trailing `<!--rotationCenter:x:y-->` comment verbatim.
fn rotation_center_comment(svg: &str) -> Option<String> {
    let trimmed = svg.trim_end();
    let start = trimmed.rfind("<!--rotationCenter:")?;
    let comment = &trimmed[start..];
    if !comment.ends_with("-->") {
        return None;
    }
    let inner = &comment["<!--rotationCenter:".len()..comment.len() - 3];
    let (x, y) = inner.split_once(':')?;
    x.parse::<f64>().ok()?;
    y.parse::<f64>().ok()?;
    Some(comment.to_owned())
}

// ---------------------------------------------------------------------------
// HD uploads (scratch-gui addons/better-img-uploads/userscript.js:112-238)
// ---------------------------------------------------------------------------

/// Wrap a bitmap in an SVG sized to the stage, exactly like the `better-img-uploads` addon.
pub fn wrap_hd_svg(bytes: &[u8], fitting: &str) -> Result<PreparedCostume, String> {
    let image = decode_bitmap(bytes)?;
    let natural_w = f64::from(image.width().max(1));
    let natural_h = f64::from(image.height().max(1));
    let png = encode_png(&image)?;
    let data_url = format!("data:image/png;base64,{}", BASE64.encode(png));

    let stage_w = f64::from(STAGE_WIDTH);
    let stage_h = f64::from(STAGE_HEIGHT);
    let (mut width, mut height, mut scale) = (natural_w, natural_h, 1.0f64);
    // userscript.js:150-168
    if fitting == "fit" {
        if natural_w > stage_w || natural_h > stage_h {
            scale = (stage_w / natural_w).min(stage_h / natural_h);
            width = natural_w * scale;
            height = natural_h * scale;
        }
    } else if fitting == "fill" {
        scale = (stage_w / natural_w).max(stage_h / natural_h);
        width = natural_w * scale;
        height = natural_h * scale;
    }
    let offset_x = 240.0 - width / 2.0;
    let offset_y = 180.0 - height / 2.0;
    // userscript.js:169-171
    let svg = format!(
        "<svg version=\"1.1\" xmlns=\"http://www.w3.org/2000/svg\" \
         xmlns:xlink=\"http://www.w3.org/1999/xlink\" width=\"{width}\" height=\"{height}\" \
         viewBox=\"0,0,{width},{height}\"><g transform=\"translate({tx},{ty})\"><g \
         data-paper-data=\"{{&quot;isPaintingLayer&quot;:true}}\" fill=\"none\" fill-rule=\"nonzero\" \
         stroke=\"none\" stroke-width=\"0.5\" stroke-linecap=\"butt\" stroke-linejoin=\"miter\" \
         stroke-miterlimit=\"10\" stroke-dasharray=\"\" stroke-dashoffset=\"0\" \
         style=\"mix-blend-mode: normal\"><image x=\"{ix}\" y=\"{iy}\" \
         transform=\"scale({scale},{scale})\" width=\"{natural_w}\" height=\"{natural_h}\" \
         xlink:href=\"{data_url}\"/></g></g></svg>",
        tx = -offset_x,
        ty = -offset_y,
        ix = offset_x / scale,
        iy = offset_y / scale,
    );
    Ok(PreparedCostume {
        name: String::new(),
        data_format: "svg",
        bytes: svg.into_bytes(),
        bitmap_resolution: Some(1),
        rotation_center: Some([width / 2.0, height / 2.0]),
    })
}

// ---------------------------------------------------------------------------
// GIF frames (web/asset-actions.js decodeGifFrames, scratch-gui lib/gif-decoder.js)
// ---------------------------------------------------------------------------

/// Decode every frame of a GIF as a fully composited RGBA image, honouring disposal methods.
pub fn decode_gif_frames(bytes: &[u8]) -> Result<Vec<RgbaImage>, String> {
    let mut options = gif::DecodeOptions::new();
    options.set_color_output(gif::ColorOutput::RGBA);
    let mut decoder = options
        .read_info(Cursor::new(bytes))
        .map_err(|error| format!("Could not read GIF: {error}"))?;
    let width = u32::from(decoder.width());
    let height = u32::from(decoder.height());
    if width == 0 || height == 0 {
        return Err("GIF has no pixels".into());
    }
    if width > MAX_BITMAP_DIM || height > MAX_BITMAP_DIM {
        return Err("GIF is too large".into());
    }
    let mut canvas = vec![0u8; width as usize * height as usize * 4];
    let mut frames = Vec::new();
    let mut previous: Option<(gif::DisposalMethod, (u32, u32, u32, u32), Vec<u8>)> = None;
    while let Some(frame) = decoder
        .read_next_frame()
        .map_err(|error| format!("Could not decode GIF frame: {error}"))?
    {
        if frames.len() >= MAX_GIF_FRAMES {
            break;
        }
        // Apply the previous frame's disposal before drawing this one.
        if let Some((disposal, (x, y, fw, fh), saved)) = previous.take() {
            match disposal {
                gif::DisposalMethod::Background => {
                    for row in y..(y + fh).min(height) {
                        let start = ((row * width + x) * 4) as usize;
                        let end = ((row * width + (x + fw).min(width)) * 4) as usize;
                        canvas[start..end].fill(0);
                    }
                }
                gif::DisposalMethod::Previous => {
                    for row in y..(y + fh).min(height) {
                        let start = ((row * width + x) * 4) as usize;
                        let end = ((row * width + (x + fw).min(width)) * 4) as usize;
                        let src = ((row - y) * fw) as usize * 4;
                        let len = end - start;
                        if let Some(saved) = saved.get(src..src + len) {
                            canvas[start..end].copy_from_slice(saved);
                        }
                    }
                }
                _ => {}
            }
        }
        let fx = u32::from(frame.left).min(width.saturating_sub(1));
        let fy = u32::from(frame.top).min(height.saturating_sub(1));
        let fw = u32::from(frame.width).min(width - fx);
        let fh = u32::from(frame.height).min(height - fy);
        let saved = if frame.dispose == gif::DisposalMethod::Previous {
            let mut saved = vec![0u8; (fw * fh * 4) as usize];
            for row in 0..fh {
                let start = (((fy + row) * width + fx) * 4) as usize;
                let dst = (row * fw * 4) as usize;
                saved[dst..dst + (fw * 4) as usize]
                    .copy_from_slice(&canvas[start..start + (fw * 4) as usize]);
            }
            Some(saved)
        } else {
            None
        };
        // Source-over composite of the frame over the canvas.
        for row in 0..fh {
            for col in 0..fw {
                let src = (row * u32::from(frame.width) + col) as usize * 4;
                let Some(pixel) = frame.buffer.get(src..src + 4) else {
                    continue;
                };
                let alpha = u32::from(pixel[3]);
                if alpha == 0 {
                    continue;
                }
                let dst = (((fy + row) * width + fx + col) * 4) as usize;
                if alpha == 255 {
                    canvas[dst..dst + 4].copy_from_slice(pixel);
                } else {
                    let inv = 255 - alpha;
                    for channel in 0..3 {
                        canvas[dst + channel] = ((u32::from(pixel[channel]) * alpha
                            + u32::from(canvas[dst + channel]) * inv)
                            / 255) as u8;
                    }
                    canvas[dst + 3] =
                        (alpha + u32::from(canvas[dst + 3]) * inv / 255).min(255) as u8;
                }
            }
        }
        previous = Some((frame.dispose, (fx, fy, fw, fh), saved.unwrap_or_default()));
        let snapshot = RgbaImage::from_raw(width, height, canvas.clone())
            .ok_or_else(|| "Could not build GIF frame".to_owned())?;
        frames.push(snapshot);
    }
    if frames.is_empty() {
        return Err("GIF has no frames".into());
    }
    Ok(frames)
}

// ---------------------------------------------------------------------------
// Image -> costumes
// ---------------------------------------------------------------------------

/// Convert one uploaded image into the costumes `vm.addCostume` expects.
///
/// Mirrors `web/asset-actions.js` `importImageAsCostumes` + `lib/file-uploader.js` `costumeUpload`.
pub fn prepare_image_costumes(
    name: &str,
    bytes: &[u8],
    format: &str,
    hd_fitting: Option<&str>,
) -> Result<Vec<PreparedCostume>, String> {
    if bytes.is_empty() {
        return Err("The file is empty".into());
    }
    let is_svg = format == "svg";
    if is_svg {
        // The same byte/element/nesting ceilings `.sb3` loading applies to costume entries
        // (bug #51), checked before the sanitiser allocates a passive tree.
        guard_svg_upload("The SVG", bytes, ProjectLimits::default()).map_err(|err| err.to_string())?;
        let text = String::from_utf8_lossy(bytes);
        let sanitized = sanitize_svg(&text)?;
        let sanitized = sanitized.into_bytes();
        // The passive rebuild can only shrink the markup, but re-check so the VM sees the
        // guarded bytes.
        guard_svg_upload("The SVG", &sanitized, ProjectLimits::default())
            .map_err(|err| err.to_string())?;
        return Ok(vec![PreparedCostume {
            name: name.to_owned(),
            data_format: "svg",
            bytes: sanitized,
            bitmap_resolution: None,
            rotation_center: None,
        }]);
    }
    if format == "gif" {
        let frames = decode_gif_frames(bytes)?;
        let mut costumes = Vec::with_capacity(frames.len());
        for (index, frame) in frames.iter().enumerate() {
            let (width, height) = resized_dimensions(frame.width(), frame.height());
            let resized = resize_nearest(frame, width, height);
            let mut costume = bitmap_costume(fallback_frame_name(name, index), &resized)?;
            costume.rotation_center = Some([f64::from(width) / 2.0, f64::from(height) / 2.0]);
            costumes.push(costume);
        }
        return Ok(costumes);
    }
    if let Some(fitting) = hd_fitting {
        let mut costume = wrap_hd_svg(bytes, fitting)?;
        costume.name = name.to_owned();
        return Ok(vec![costume]);
    }
    let image = decode_bitmap(bytes)?;
    let (width, height) = resized_dimensions(image.width(), image.height());
    let resized = resize_nearest(&image, width, height);
    let mut costume = bitmap_costume(name.to_owned(), &resized)?;
    costume.rotation_center = Some([f64::from(width) / 2.0, f64::from(height) / 2.0]);
    Ok(vec![costume])
}

/// `web/asset-actions.js`: the first GIF frame keeps the file name, later frames get a number.
fn fallback_frame_name(name: &str, index: usize) -> String {
    if index == 0 {
        name.to_owned()
    } else {
        format!("{name}{}", index + 1)
    }
}

// ---------------------------------------------------------------------------
// Sound conversion
// ---------------------------------------------------------------------------

/// PCM16 WAV encoder, matching the `wav-encoder` output used by the Web build
/// (`web/assets.js` `wavBytes` writes a 44-byte RIFF header followed by interleaved 16-bit PCM).
pub fn encode_pcm16_wav(sample_rate: u32, channels: &[Vec<f32>]) -> Result<Vec<u8>, String> {
    let count = channels.len();
    if !(count == 1 || count == 2) {
        return Err("Only mono and stereo sounds are supported".into());
    }
    let frames = channels[0].len();
    if frames == 0 {
        return Err("The sound has no samples".into());
    }
    if channels.iter().any(|channel| channel.len() != frames) {
        return Err("Sound channels have different lengths".into());
    }
    if sample_rate == 0 {
        return Err("The sound has no sample rate".into());
    }
    let data_bytes = (frames * count * 2) as u32;
    let mut out = Vec::with_capacity(44 + data_bytes as usize);
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&(36 + data_bytes).to_le_bytes());
    out.extend_from_slice(b"WAVEfmt ");
    out.extend_from_slice(&16u32.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes());
    out.extend_from_slice(&(count as u16).to_le_bytes());
    out.extend_from_slice(&sample_rate.to_le_bytes());
    out.extend_from_slice(&(sample_rate * count as u32 * 2).to_le_bytes());
    out.extend_from_slice(&((count * 2) as u16).to_le_bytes());
    out.extend_from_slice(&16u16.to_le_bytes());
    out.extend_from_slice(b"data");
    out.extend_from_slice(&data_bytes.to_le_bytes());
    for frame in 0..frames {
        for channel in channels {
            let sample = channel[frame].clamp(-1.0, 1.0);
            let value = if sample < 0.0 {
                (sample * 32768.0).round() as i32
            } else {
                (sample * 32767.0).round() as i32
            };
            out.extend_from_slice(&(value as i16).to_le_bytes());
        }
    }
    Ok(out)
}

/// Convert an uploaded sound to the bytes stored in the project.
///
/// `lib/file-uploader.js` `soundUpload` keeps `audio/wav` and `audio/mpeg` byte-for-byte and
/// re-encodes everything else (`convertAudioToWav`), which is what the desktop build does with
/// the native decoder.
pub fn prepare_sound(
    name: &str,
    bytes: &[u8],
    format: &str,
) -> Result<PreparedSound, String> {
    if bytes.is_empty() {
        return Err("The file is empty".into());
    }
    match format {
        "wav" => Ok(PreparedSound {
            name: name.to_owned(),
            data_format: "wav",
            bytes: bytes.to_vec(),
        }),
        "mp3" => Ok(PreparedSound {
            name: name.to_owned(),
            data_format: "mp3",
            bytes: bytes.to_vec(),
        }),
        _ => {
            let decoded =
                rw_native_audio::decode::decode_audio(bytes, Some(format)).map_err(|error| {
                    format!("Could not decode the sound: {error}")
                })?;
            let channels = usize::from(decoded.channels).max(1);
            let channel_data: Vec<Vec<f32>> = (0..channels)
                .map(|channel| {
                    decoded
                        .samples
                        .iter()
                        .skip(channel)
                        .step_by(channels)
                        .copied()
                        .collect()
                })
                .collect();
            let wav = encode_pcm16_wav(decoded.sample_rate, &channel_data)?;
            Ok(PreparedSound {
                name: name.to_owned(),
                data_format: "wav",
                bytes: wav,
            })
        }
    }
}

// ---------------------------------------------------------------------------
// List monitor import / export (lib/import-csv.js, containers/monitor.jsx)
// ---------------------------------------------------------------------------

/// Detect the delimiter Papa.parse would pick for the first line.
fn detect_delimiter(text: &str) -> char {
    let first_line = text.lines().next().unwrap_or_default();
    let counts = [
        (',', first_line.matches(',').count()),
        ('\t', first_line.matches('\t').count()),
        (';', first_line.matches(';').count()),
        ('|', first_line.matches('|').count()),
    ];
    counts
        .into_iter()
        .max_by_key(|(_, count)| *count)
        .filter(|(_, count)| *count > 0)
        .map_or(',', |(delimiter, _)| delimiter)
}

/// Parse delimited text into rows, honouring double-quoted fields (RFC 4180 / Papa.parse).
pub fn parse_delimited(text: &str, delimiter: char) -> Vec<Vec<String>> {
    let mut rows = Vec::new();
    let mut row = Vec::new();
    let mut field = String::new();
    let mut quoted = false;
    let mut chars = text.chars().peekable();
    while let Some(ch) = chars.next() {
        if quoted {
            match ch {
                '"' => {
                    if chars.peek() == Some(&'"') {
                        chars.next();
                        field.push('"');
                    } else {
                        quoted = false;
                    }
                }
                other => field.push(other),
            }
            continue;
        }
        match ch {
            '"' if field.is_empty() => quoted = true,
            c if c == delimiter => {
                row.push(std::mem::take(&mut field));
            }
            '\r' => {
                if chars.peek() == Some(&'\n') {
                    chars.next();
                }
                row.push(std::mem::take(&mut field));
                rows.push(std::mem::take(&mut row));
            }
            '\n' => {
                row.push(std::mem::take(&mut field));
                rows.push(std::mem::take(&mut row));
            }
            other => field.push(other),
        }
    }
    row.push(field);
    rows.push(row);
    // Papa.parse drops the empty row produced by a trailing newline.
    if rows.len() > 1 && rows.last().is_some_and(|row| row.len() == 1 && row[0].is_empty()) {
        rows.pop();
    }
    rows
}

/// Number of columns in the first row, i.e. what the column prompt reports.
pub fn list_column_count(text: &str) -> usize {
    let delimiter = detect_delimiter(text);
    parse_delimited(text, delimiter)
        .first()
        .map_or(1, |row| row.len().max(1))
}

/// `containers/monitor.jsx` `handleImport`:
/// - one column (or no answer to the prompt): the raw text split on newlines with `\r` removed,
/// - several columns: the chosen 1-based column, dropping cells that do not exist.
pub fn import_list_values(text: &str, column: Option<usize>) -> Vec<String> {
    let columns = list_column_count(text);
    match column {
        Some(column) if columns > 1 && column >= 1 => {
            let delimiter = detect_delimiter(text);
            parse_delimited(text, delimiter)
                .into_iter()
                .filter_map(|row| row.get(column - 1).cloned())
                .collect()
        }
        _ => text.replace('\r', "").split('\n').map(str::to_owned).collect(),
    }
}

/// `containers/monitor.jsx` `handleExport`: values joined with CRLF.
pub fn export_list_text(values: &[String]) -> String {
    values.join("\r\n")
}

/// Values of a list monitor from the `MONITORS_UPDATE` payload.
pub fn monitor_list_values(monitor: &serde_json::Value) -> Vec<String> {
    monitor["value"]
        .as_array()
        .map(|items| {
            items
                .iter()
                .map(|item| match item {
                    serde_json::Value::String(text) => text.clone(),
                    other => other.to_string(),
                })
                .collect()
        })
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn png_bytes(width: u32, height: u32) -> Vec<u8> {
        let image = RgbaImage::from_pixel(width, height, image::Rgba([255, 0, 0, 255]));
        encode_png(&image).unwrap()
    }

    /// A minimal 1x1 GIF89a (transparent-ish but with a red pixel).
    fn tiny_gif() -> Vec<u8> {
        let mut gif = Vec::new();
        gif.extend_from_slice(b"GIF89a");
        gif.extend_from_slice(&[1, 0, 1, 0]); // 1x1
        gif.push(0x80); // global colour table, 2 entries
        gif.push(0); // background index
        gif.push(0); // aspect
        gif.extend_from_slice(&[255, 0, 0, 0, 0, 0]); // red, black
        gif.push(0x2C); // image descriptor
        gif.extend_from_slice(&[0, 0, 0, 0, 1, 0, 1, 0, 0]);
        gif.push(0x02); // LZW minimum code size
        gif.push(0x02); // block size
        gif.extend_from_slice(&[0x44, 0x01]); // pixels: index 0, end of data
        gif.push(0); // block terminator
        gif.push(0x3B); // trailer
        gif
    }

    #[test]
    fn bitmap_upload_scaling_matches_bitmap_adapter() {
        // At or below the stage size: doubled.
        assert_eq!(resized_dimensions(100, 50), (200, 100));
        assert_eq!(resized_dimensions(480, 360), (960, 720));
        // Between stage and double stage: unchanged.
        assert_eq!(resized_dimensions(700, 400), (700, 400));
        // Larger than double stage: capped at 960x720 preserving ratio.
        assert_eq!(resized_dimensions(1920, 1080), (960, 540));
        assert_eq!(resized_dimensions(1000, 2000), (360, 720));
        // Degenerate inputs never divide by zero.
        assert_eq!(resized_dimensions(0, 0), (2, 2));
    }

    #[test]
    fn png_upload_becomes_resolution_two_png_with_centered_rotation() {
        let bytes = png_bytes(10, 8);
        let costumes = prepare_image_costumes("cat", &bytes, "png", None).unwrap();
        assert_eq!(costumes.len(), 1);
        let costume = &costumes[0];
        assert_eq!(costume.name, "cat");
        assert_eq!(costume.data_format, "png");
        assert_eq!(costume.bitmap_resolution, Some(2));
        assert_eq!(costume.rotation_center, Some([10.0, 8.0]));
        let decoded = decode_bitmap(&costume.bytes).unwrap();
        assert_eq!((decoded.width(), decoded.height()), (20, 16));
    }

    #[test]
    fn large_photo_is_capped_at_twice_the_stage() {
        // Build a large but cheap PNG (solid colour compresses well).
        let bytes = png_bytes(2000, 1000);
        let costume = prepare_image_costumes("photo", &bytes, "jpeg", None)
            .unwrap()
            .remove(0);
        let decoded = decode_bitmap(&costume.bytes).unwrap();
        assert_eq!((decoded.width(), decoded.height()), (960, 480));
        assert_eq!(costume.rotation_center, Some([480.0, 240.0]));
    }

    #[test]
    fn gif_upload_produces_one_costume_per_frame() {
        let frames = decode_gif_frames(&tiny_gif()).unwrap();
        assert_eq!(frames.len(), 1);
        assert_eq!((frames[0].width(), frames[0].height()), (1, 1));
        let costumes = prepare_image_costumes("anim", &tiny_gif(), "gif", None).unwrap();
        assert_eq!(costumes.len(), 1);
        assert_eq!(costumes[0].name, "anim");
        assert_eq!(costumes[0].bitmap_resolution, Some(2));
    }

    #[test]
    fn svg_upload_enforces_the_same_limits_as_sb3_loading() {
        // Bug #51: uploading an SVG costume/backdrop must apply the `.sb3` SVG ceilings.
        let limits = ProjectLimits::default();
        let big = vec![b'<'; limits.max_svg_bytes + 16];
        assert!(prepare_image_costumes("big", &big, "svg", None).is_err());

        let deep = format!("<svg>{}<rect/>{}</svg>", "<g>".repeat(200), "</g>".repeat(200));
        let err = prepare_image_costumes("deep", deep.as_bytes(), "svg", None).unwrap_err();
        assert!(err.contains("nesting"), "got {err}");
    }

    #[test]
    fn svg_upload_sanitises_scripts_and_keeps_rotation_center_comment() {
        let svg = r##"<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10" onload="steal()"><script>alert(1)</script><rect width="10" height="10" fill="#0f0"/></svg><!--rotationCenter:5:5-->"##;
        let costume = prepare_image_costumes("shape", svg.as_bytes(), "svg", None)
            .unwrap()
            .remove(0);
        let text = String::from_utf8(costume.bytes).unwrap();
        assert!(!text.contains("script"), "{text}");
        assert!(!text.contains("onload"), "{text}");
        assert!(text.contains("<rect"), "{text}");
        assert!(text.ends_with("<!--rotationCenter:5:5-->"), "{text}");
        assert_eq!(costume.data_format, "svg");
        assert_eq!(costume.bitmap_resolution, None);
    }

    #[test]
    fn svg_fixups_repair_common_exporters() {
        // Missing namespace is added.
        let fixed = fixup_svg_string("<svg width=\"4\" height=\"4\"><rect/></svg>");
        assert!(fixed.contains("xmlns=\"http://www.w3.org/2000/svg\""));
        // Inkscape `svg:` prefixes are stripped from open and close tags.
        let fixed = fixup_svg_string(
            "<svg xmlns=\"http://www.w3.org/2000/svg\"><svg:rect /></svg:svg>",
        );
        assert!(fixed.contains("<rect />"), "{fixed}");
        assert!(fixed.contains("</svg>"), "{fixed}");
        // Photoshop's invalid mime type is corrected.
        let fixed = fixup_svg_string(
            "<svg xmlns=\"http://www.w3.org/2000/svg\"><image xlink:href=\"data:img/png;base64,AA\"/></svg>",
        );
        assert!(fixed.contains("data:image/png;base64,AA"), "{fixed}");
        // JavaScript URLs are neutralised.
        let sanitized = sanitize_svg(
            "<svg xmlns=\"http://www.w3.org/2000/svg\" xmlns:xlink=\"http://www.w3.org/1999/xlink\"><a xlink:href=\"javascript:alert(1)\"><rect/></a></svg>",
        ).unwrap();
        assert!(!sanitized.contains("javascript:"), "{sanitized}");
    }

    #[test]
    fn svg_upload_keeps_local_paint_and_drops_external_resources() {
        let source = r##"<svg xmlns="http://www.w3.org/2000/svg" xmlns:other="urn:other">
          <defs><linearGradient id="paint"><stop offset="0" stop-color="red"/></linearGradient></defs>
          <image href="https://example.invalid/picture.png"/>
          <other:g><rect id="foreign"/></other:g>
          <rect id="art" fill="url(#paint)" style="stroke:blue;stroke-width:2"/>
        </svg><!--rotationCenter:12:34-->"##;
        let output = sanitize_svg(source).unwrap();
        assert!(output.contains(r##"fill="url(#paint)""##));
        assert!(output.contains(r#"style="stroke:blue;stroke-width:2;""#));
        assert!(!output.contains("example.invalid"));
        assert!(!output.contains("foreign"));
        assert!(output.ends_with("<!--rotationCenter:12:34-->"));
        assert!(sanitize_svg("<svg><g></svg>").is_err());
    }

    #[test]
    fn hd_upload_wraps_the_bitmap_in_a_stage_sized_svg() {
        let bytes = png_bytes(960, 720);
        let costume = wrap_hd_svg(&bytes, "fit").unwrap();
        let text = String::from_utf8(costume.bytes).unwrap();
        assert!(text.contains("width=\"480\" height=\"360\""), "{text}");
        assert!(text.contains("data:image/png;base64,"), "{text}");
        assert_eq!(costume.bitmap_resolution, Some(1));
        assert_eq!(costume.rotation_center, Some([240.0, 180.0]));

        let filled = wrap_hd_svg(&bytes, "fill").unwrap();
        assert_eq!(filled.rotation_center, Some([240.0, 180.0]));
        // `fill` keeps a square image at the larger scale.
        let square = wrap_hd_svg(&png_bytes(100, 100), "fill").unwrap();
        let text = String::from_utf8(square.bytes).unwrap();
        assert!(text.contains("width=\"480\" height=\"480\""), "{text}");
    }

    #[test]
    fn wav_upload_is_passed_through_and_other_formats_are_reencoded() {
        let wav = encode_pcm16_wav(22_050, &[vec![0.0, 0.5, -0.5]]).unwrap();
        let sound = prepare_sound("pop", &wav, "wav").unwrap();
        assert_eq!(sound.data_format, "wav");
        assert_eq!(sound.bytes, wav);

        // A 2-frame MP3 fixture is decoded and stored as PCM16 WAV.
        let mut mp3 = Vec::new();
        for _ in 0..3 {
            let mut frame = [0u8; 104];
            frame[0] = 0xFF;
            frame[1] = 0xFB;
            frame[2] = 0x10;
            frame[3] = 0xC4;
            mp3.extend_from_slice(&frame);
        }
        let sound = prepare_sound("beep", &mp3, "ogg").unwrap();
        assert_eq!(sound.data_format, "wav");
        assert!(sound.bytes.starts_with(b"RIFF"));
        let decoded = rw_native_audio::decode::decode_audio(&sound.bytes, Some("wav")).unwrap();
        assert_eq!(decoded.sample_rate, 44_100);
    }

    #[test]
    fn encoded_wav_round_trips_through_the_native_decoder() {
        let wav = encode_pcm16_wav(48_000, &[vec![0.0, 0.25, -0.25], vec![0.5, -0.5, 0.0]])
            .unwrap();
        let decoded = rw_native_audio::decode::decode_audio(&wav, Some("wav")).unwrap();
        assert_eq!(decoded.sample_rate, 48_000);
        assert_eq!(decoded.channels, 2);
        assert_eq!(decoded.frame_count(), 3);
    }

    #[test]
    fn filenames_split_at_the_first_and_last_dot() {
        assert_eq!(
            split_filename("my.sprite.name.png"),
            ("my".to_owned(), "png".to_owned())
        );
        assert_eq!(split_filename("noext"), ("noext".to_owned(), String::new()));
        assert_eq!(
            split_filename(".hidden.png"),
            (".hidden.png".to_owned(), "png".to_owned())
        );
    }

    #[test]
    fn dropped_files_are_routed_like_the_web_host() {
        assert_eq!(
            classify("cat.png", "", &[]),
            DroppedKind::Image {
                is_svg: false,
                is_gif: false
            }
        );
        assert_eq!(
            classify("cat.SVG", "", &[]),
            DroppedKind::Image {
                is_svg: true,
                is_gif: false
            }
        );
        assert_eq!(classify("meow.wav", "", &[]), DroppedKind::Sound);
        assert_eq!(classify("thing.sprite3", "", b"PK\x03\x04"), DroppedKind::SpriteArchive);
        assert_eq!(classify("project.sb3", "", b"PK"), DroppedKind::Project);
        // Without an extension or MIME type there is nothing to route on.
        assert_eq!(classify("blob", "", &tiny_gif()), DroppedKind::Unknown);
        assert_eq!(classify("blob", "", b"{\"name\":\"x\"}"), DroppedKind::SpriteArchive);
        assert_eq!(classify("notes.txt", "", b"hi"), DroppedKind::Unknown);
    }

    #[test]
    fn list_import_matches_the_web_csv_rules() {
        assert_eq!(list_column_count("one\ntwo\n"), 1);
        assert_eq!(list_column_count("a,b\nc,d\n"), 2);
        assert_eq!(
            import_list_values("one\ntwo\n", None),
            vec!["one".to_owned(), "two".to_owned(), String::new()]
        );
        assert_eq!(
            import_list_values("a,b\nc,d\ne\n", Some(2)),
            vec!["b".to_owned(), "d".to_owned()]
        );
        // Quoted fields may contain the delimiter and escaped quotes.
        let quoted = "name,value\n\"a,b\",\"say \"\"hi\"\"\"\n";
        assert_eq!(
            import_list_values(quoted, Some(1)),
            vec!["name".to_owned(), "a,b".to_owned()]
        );
        assert_eq!(
            import_list_values(quoted, Some(2)),
            vec!["value".to_owned(), "say \"hi\"".to_owned()]
        );
        // Tabs are detected too.
        assert_eq!(
            import_list_values("x\ty\nz\tw\n", Some(2)),
            vec!["y".to_owned(), "w".to_owned()]
        );
        assert_eq!(export_list_text(&["a".into(), "b".into()]), "a\r\nb");
    }
}
