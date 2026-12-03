//! TurboWarp-compatible URL route and query-parameter parsing.
//!
//! Mirrors `playground/embed.jsx`, `components/gui/gui.jsx`,
//! `components/stage-header/stage-header.jsx`, and `lib/tw-state-manager-hoc.jsx`.

#![cfg_attr(not(target_arch = "wasm32"), allow(dead_code))]

/// Startup UI configuration derived from `window.location`.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct UrlConfig {
    pub player_only: bool,
    pub embedded: bool,
    pub fullscreen: bool,
    pub settings_button: bool,
    pub fullscreen_background: Option<[u8; 4]>,
    pub project_title: Option<String>,
    pub pixel_test: bool,
    /// The project id the URL asks for (`/<id>`, `#<id>`, `/<id>/<mode>`).
    ///
    /// TurboWarp keeps this in `projectState.projectId` from the route, so the
    /// project input shows `.../projects/<id>` even when the load fails (an unshared
    /// project or a legal takedown). RustWarp's `project_id` only arrives with the
    /// metadata event, so the route id is kept separately.
    pub requested_project_id: Option<String>,
}

impl UrlConfig {
    #[cfg(target_arch = "wasm32")]
    pub fn from_browser() -> Self {
        let Some(window) = web_sys::window() else {
            return Self::default();
        };
        let location = window.location();
        let pathname = location.pathname().unwrap_or_default();
        let search = location.search().unwrap_or_default();
        let hash = location.hash().unwrap_or_default();
        Self::parse(&pathname, &search, &hash)
    }

    pub fn parse(pathname: &str, search: &str, hash: &str) -> Self {
        let mut config = Self::default();
        let params = parse_query(search);

        if params.iter().any(|(k, v)| k == "pixeltest" && v == "1") {
            config.pixel_test = true;
            return config;
        }

        let path_lower = pathname.trim_end_matches('/').to_ascii_lowercase();
        let hash_part = hash.trim_start_matches('#').split('?').next().unwrap_or("");

        let param_truthy = |name: &str| -> bool {
            params.iter().any(|(k, v)| {
                k.eq_ignore_ascii_case(name)
                    && !matches!(v.to_ascii_lowercase().as_str(), "0" | "false" | "no" | "off")
            })
        };

        // Wildcard routing (`web/routing.js`, port of scratch-gui `WildcardRouter`):
        // a numeric first path segment is a project page, so `/10128407` is the player
        // and `/10128407/editor` / `/10128407/fullscreen` select their own modes.
        let (wildcard_id, wildcard_segment) = wildcard_route(&path_lower);
        // The bare `/` document is the homepage (player-only, default project), like
        // turbowarp.org's player document; `/editor` is the editor.
        let root_home = path_lower.trim_matches('/').is_empty();
        // `?embed` / `?player` / `?fullscreen` are a RustWarp-only extension; production
        // ignores them (`/?embed` stays the homepage). Like `web/routing.js` they apply
        // only to the bare `/` entry point.
        let root_param = |name: &str| root_home && param_truthy(name);

        // `hash-parser-hoc.jsx:56` / `WildcardRouter.onhashchange`: only a run of digits
        // directly after `#` is a project id (`location.hash.match(/#(\d+)/)`). A hash
        // that does not start with digits is inert: `#embed`, `#fullscreen` and
        // `#embed/104` keep the current document (production keeps `/#embed` on the
        // homepage).
        let hash_bare_id = hash_part.bytes().next().is_some_and(|b| b.is_ascii_digit());

        let embedded_path = path_lower.ends_with("/embed") || path_lower.ends_with("/embed.html");
        config.embedded = embedded_path || root_param("embed");

        // `WildcardRouter.parseURL` ends `parsePageType` with a plain `else`, so an
        // unknown page type is the player page (`/foo`, `/104/foo`). `index.html`
        // is the player document upstream as well. `/addons` is a separate document
        // and never reaches the VM. turbowarp.org answers unknown paths with a real
        // 404 before the shell runs; RustWarp's Pages fallback has no 404 document
        // yet, so the client falls back to the player instead of the editor.
        let unknown_page = !matches!(
            wildcard_segment,
            "" | "editor" | "player" | "fullscreen" | "embed" | "addons"
        );
        let player_path = root_home
            || hash_bare_id
            || (wildcard_id && wildcard_segment.is_empty())
            || wildcard_segment == "player"
            || unknown_page;
        // `WildcardRouter.parseURL` puts the numeric segment in `projectId` whatever the
        // page type is, so `/1/editor` and `/#1` both show `.../projects/1` in the input.
        // The default project id (`0`) is not a project to display.
        config.requested_project_id = if wildcard_id {
            path_lower
                .trim_start_matches('/')
                .split('/')
                .next()
                .filter(|id| !id.is_empty() && *id != "0")
                .map(str::to_owned)
        } else if hash_bare_id {
            // `#<digits>` only; trailing text (`#104abc`) is ignored like upstream's
            // `match(/#(\d+)/)`, so keep just the digits.
            Some(
                hash_part
                    .chars()
                    .take_while(char::is_ascii_digit)
                    .collect::<String>(),
            )
        } else {
            None
        };
        let editor_path =
            path_lower.ends_with("/editor") || path_lower.ends_with("/editor.html");
        let editor = editor_path || wildcard_segment == "editor";
        config.player_only = config.embedded
            || (!editor && (player_path || root_param("player")));

        let fullscreen_path = path_lower.ends_with("/fullscreen")
            || path_lower.ends_with("/fullscreen.html")
            || wildcard_segment == "fullscreen";
        if !config.embedded && (fullscreen_path || root_param("fullscreen")) {
            config.fullscreen = true;
            if fullscreen_path {
                config.player_only = true;
            }
        }

        // `stage-header.jsx:64` uses `URLSearchParams.has('settings-button')`: the
        // parameter's presence is enough, so `?settings-button=0` still shows the
        // button.
        config.settings_button = params
            .iter()
            .any(|(k, _)| k.eq_ignore_ascii_case("settings-button"));

        // `gui.jsx:62-65` uses `params.get(...)`, i.e. the *first* value when the
        // parameter is repeated (and `URLSearchParams` decodes it once).
        if let Some((_, raw)) = params
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case("fullscreen-background"))
        {
            config.fullscreen_background = parse_css_color(raw);
        }

        // `titled-hoc.jsx:55` uses `params.get('project_title')`; an empty value is
        // falsy and keeps the default title.
        if let Some((_, raw)) = params
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case("project_title"))
            && !raw.is_empty()
        {
            config.project_title = Some(raw.clone());
        }

        config
    }
}

/// `?scale=` (`lib/screen-utils.js:8`): `new URLSearchParams(location.search).get('scale')`.
///
/// Upstream keeps the raw string and evaluates `maxScaleParam ? Math.min(...) : innerWidth`
/// (screen-utils.js:57-62), so a missing/empty/`0`/`NaN` value keeps the viewport width.
/// RustWarp stores the parsed number and applies the same falsy rule in
/// `fullscreen_stage_dimensions`. `None` means "no usable cap".
pub fn parse_max_scale(pathname: &str, search: &str, hash: &str) -> Option<f32> {
    let _ = (pathname, hash);
    let params = parse_query(search);
    let (_, raw) = params.iter().find(|(k, _)| k.eq_ignore_ascii_case("scale"))?;
    let value: f32 = raw.trim().parse().ok()?;
    // `0`, `NaN` and infinity are falsy/non-finite upstream and keep the viewport width.
    (value.is_finite() && value != 0.0).then_some(value)
}

/// Splits a wildcard route like `web/routing.js`'s `splitWildcardPath`.
///
/// Returns `(has_numeric_id, mode_segment)` for `/`, `/<id>`, `/<mode>`,
/// `/<id>/<mode>` and the `*.html` spellings. Mirrors scratch-gui
/// `lib/tw-state-manager-hoc.jsx` `WildcardRouter.parseURL`: the first path
/// segment is the project id when it is numeric, and the next segment (or the
/// first when there is no id) is the page type.
fn wildcard_route(path_lower: &str) -> (bool, &str) {
    let path = path_lower.trim_start_matches('/').trim_end_matches('/');
    if path.is_empty() {
        return (false, "");
    }
    let mut parts = path.split('/');
    let first = parts.next().unwrap_or("");
    let has_id = !first.is_empty() && first.bytes().all(|b| b.is_ascii_digit());
    let segment = (if has_id { parts.next() } else { Some(first) }).unwrap_or("");
    (has_id, segment.trim_end_matches(".html"))
}

fn parse_query(search: &str) -> Vec<(String, String)> {
    search
        .trim_start_matches('?')
        .split('&')
        .filter(|part| !part.is_empty())
        .map(|part| match part.split_once('=') {
            Some((k, v)) => (percent_decode(k), percent_decode(v)),
            None => (percent_decode(part), String::new()),
        })
        .collect()
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            b'%' if i + 2 < bytes.len() => {
                if let (Some(h), Some(l)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2])) {
                    out.push((h << 4) | l);
                    i += 3;
                } else {
                    out.push(b'%');
                    i += 1;
                }
            }
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

/// Parses common CSS color strings used with `?fullscreen-background=`.
pub fn parse_css_color(raw: &str) -> Option<[u8; 4]> {
    let s = raw.trim().to_ascii_lowercase();
    if s.is_empty() {
        return None;
    }
    if let Some(hex) = s.strip_prefix('#') {
        let bytes = hex.as_bytes();
        return match bytes.len() {
            3 => Some([
                hex_val(bytes[0])? * 17,
                hex_val(bytes[1])? * 17,
                hex_val(bytes[2])? * 17,
                255,
            ]),
            4 => Some([
                hex_val(bytes[0])? * 17,
                hex_val(bytes[1])? * 17,
                hex_val(bytes[2])? * 17,
                hex_val(bytes[3])? * 17,
            ]),
            6 => Some([
                (hex_val(bytes[0])? << 4) | hex_val(bytes[1])?,
                (hex_val(bytes[2])? << 4) | hex_val(bytes[3])?,
                (hex_val(bytes[4])? << 4) | hex_val(bytes[5])?,
                255,
            ]),
            8 => Some([
                (hex_val(bytes[0])? << 4) | hex_val(bytes[1])?,
                (hex_val(bytes[2])? << 4) | hex_val(bytes[3])?,
                (hex_val(bytes[4])? << 4) | hex_val(bytes[5])?,
                (hex_val(bytes[6])? << 4) | hex_val(bytes[7])?,
            ]),
            _ => None,
        };
    }

    if let Some(inner) = s
        .strip_prefix("rgb(")
        .or_else(|| s.strip_prefix("rgba("))
        .and_then(|rest| rest.strip_suffix(')'))
    {
        let parts: Vec<&str> = inner
            .split([',', '/'])
            .flat_map(|p| p.split_whitespace())
            .filter(|p| !p.is_empty())
            .collect();
        if parts.len() == 3 || parts.len() == 4 {
            let r = parse_channel(parts[0])?;
            let g = parse_channel(parts[1])?;
            let b = parse_channel(parts[2])?;
            let a = if parts.len() == 4 {
                parse_alpha(parts[3])?
            } else {
                255
            };
            return Some([r, g, b, a]);
        }
        return None;
    }

    if let Some(inner) = s
        .strip_prefix("hsl(")
        .or_else(|| s.strip_prefix("hsla("))
        .and_then(|rest| rest.strip_suffix(')'))
    {
        let parts: Vec<&str> = inner
            .split([',', '/'])
            .flat_map(|p| p.split_whitespace())
            .filter(|p| !p.is_empty())
            .collect();
        if parts.len() == 3 || parts.len() == 4 {
            let h = parse_hue(parts[0])?;
            let sat = parse_percent(parts[1])?;
            let lit = parse_percent(parts[2])?;
            let a = if parts.len() == 4 {
                parse_alpha(parts[3])?
            } else {
                255
            };
            let [r, g, b] = hsl_to_rgb(h, sat, lit);
            return Some([r, g, b, a]);
        }
        return None;
    }

    if let Some(named) = named_css_color(&s) {
        return Some(named);
    }

    #[cfg(target_arch = "wasm32")]
    if let Some(parsed) = parse_css_color_browser(&s) {
        return Some(parsed);
    }

    None
}

fn parse_hue(s: &str) -> Option<f32> {
    let deg = if let Some(v) = s.strip_suffix("deg") {
        v.parse::<f32>().ok()?
    } else if let Some(v) = s.strip_suffix("rad") {
        v.parse::<f32>().ok()?.to_degrees()
    } else if let Some(v) = s.strip_suffix("grad") {
        v.parse::<f32>().ok()? * 0.9
    } else if let Some(v) = s.strip_suffix("turn") {
        v.parse::<f32>().ok()? * 360.0
    } else {
        s.parse::<f32>().ok()?
    };
    Some(deg.rem_euclid(360.0))
}

fn parse_percent(s: &str) -> Option<f32> {
    let pct = s.strip_suffix('%')?;
    Some((pct.parse::<f32>().ok()?.clamp(0.0, 100.0)) / 100.0)
}

fn hsl_to_rgb(h: f32, s: f32, l: f32) -> [u8; 3] {
    let c = (1.0 - (2.0 * l - 1.0).abs()) * s;
    let x = c * (1.0 - ((h / 60.0) % 2.0 - 1.0).abs());
    let m = l - c / 2.0;
    let (r, g, b) = if h < 60.0 {
        (c, x, 0.0)
    } else if h < 120.0 {
        (x, c, 0.0)
    } else if h < 180.0 {
        (0.0, c, x)
    } else if h < 240.0 {
        (0.0, x, c)
    } else if h < 300.0 {
        (x, 0.0, c)
    } else {
        (c, 0.0, x)
    };
    [
        ((r + m) * 255.0).round().clamp(0.0, 255.0) as u8,
        ((g + m) * 255.0).round().clamp(0.0, 255.0) as u8,
        ((b + m) * 255.0).round().clamp(0.0, 255.0) as u8,
    ]
}

#[cfg(target_arch = "wasm32")]
fn parse_css_color_browser(raw: &str) -> Option<[u8; 4]> {
    use wasm_bindgen::{JsCast, JsValue};
    let document = web_sys::window()?.document()?;
    let canvas: web_sys::HtmlCanvasElement = document.create_element("canvas").ok()?.dyn_into().ok()?;
    let ctx = canvas.get_context("2d").ok().flatten()?;
    let sentinel = "#010203";
    let _ = js_sys::Reflect::set(&ctx, &JsValue::from_str("fillStyle"), &JsValue::from_str(sentinel));
    let _ = js_sys::Reflect::set(&ctx, &JsValue::from_str("fillStyle"), &JsValue::from_str(raw));
    let normalized = js_sys::Reflect::get(&ctx, &JsValue::from_str("fillStyle"))
        .ok()
        .and_then(|v| v.as_string())?;
    if normalized == sentinel && raw != sentinel {
        return None;
    }
    if normalized.starts_with('#') || normalized.starts_with("rgb") {
        let s = normalized.trim().to_ascii_lowercase();
        if let Some(hex) = s.strip_prefix('#') {
            let b = hex.as_bytes();
            if b.len() == 6 {
                return Some([
                    (hex_val(b[0])? << 4) | hex_val(b[1])?,
                    (hex_val(b[2])? << 4) | hex_val(b[3])?,
                    (hex_val(b[4])? << 4) | hex_val(b[5])?,
                    255,
                ]);
            }
        } else if let Some(inner) = s
            .strip_prefix("rgb(")
            .or_else(|| s.strip_prefix("rgba("))
            .and_then(|rest| rest.strip_suffix(')'))
        {
            let parts: Vec<&str> = inner
                .split([',', '/'])
                .flat_map(|p| p.split_whitespace())
                .filter(|p| !p.is_empty())
                .collect();
            if parts.len() == 3 || parts.len() == 4 {
                let r = parse_channel(parts[0])?;
                let g = parse_channel(parts[1])?;
                let b = parse_channel(parts[2])?;
                let a = if parts.len() == 4 { parse_alpha(parts[3])? } else { 255 };
                return Some([r, g, b, a]);
            }
        }
    }
    None
}

/// Complete CSS Color Module Level 4 named colors (148 keywords + `transparent`).
fn named_css_color(name: &str) -> Option<[u8; 4]> {
    let rgb = match name {
        "transparent" => return Some([0, 0, 0, 0]),
        "aliceblue" => [0xF0, 0xF8, 0xFF],
        "antiquewhite" => [0xFA, 0xEB, 0xD7],
        "aqua" => [0x00, 0xFF, 0xFF],
        "aquamarine" => [0x7F, 0xFF, 0xD4],
        "azure" => [0xF0, 0xFF, 0xFF],
        "beige" => [0xF5, 0xF5, 0xDC],
        "bisque" => [0xFF, 0xE4, 0xC4],
        "black" => [0x00, 0x00, 0x00],
        "blanchedalmond" => [0xFF, 0xEB, 0xCD],
        "blue" => [0x00, 0x00, 0xFF],
        "blueviolet" => [0x8A, 0x2B, 0xE2],
        "brown" => [0xA5, 0x2A, 0x2A],
        "burlywood" => [0xDE, 0xB8, 0x87],
        "cadetblue" => [0x5F, 0x9E, 0xA0],
        "chartreuse" => [0x7F, 0xFF, 0x00],
        "chocolate" => [0xD2, 0x69, 0x1E],
        "coral" => [0xFF, 0x7F, 0x50],
        "cornflowerblue" => [0x64, 0x95, 0xED],
        "cornsilk" => [0xFF, 0xF8, 0xDC],
        "crimson" => [0xDC, 0x14, 0x3C],
        "cyan" => [0x00, 0xFF, 0xFF],
        "darkblue" => [0x00, 0x00, 0x8B],
        "darkcyan" => [0x00, 0x8B, 0x8B],
        "darkgoldenrod" => [0xB8, 0x86, 0x0B],
        "darkgray" | "darkgrey" => [0xA9, 0xA9, 0xA9],
        "darkgreen" => [0x00, 0x64, 0x00],
        "darkkhaki" => [0xBD, 0xB7, 0x6B],
        "darkmagenta" => [0x8B, 0x00, 0x8B],
        "darkolivegreen" => [0x55, 0x6B, 0x2F],
        "darkorange" => [0xFF, 0x8C, 0x00],
        "darkorchid" => [0x99, 0x32, 0xCC],
        "darkred" => [0x8B, 0x00, 0x00],
        "darksalmon" => [0xE9, 0x96, 0x7A],
        "darkseagreen" => [0x8F, 0xBC, 0x8F],
        "darkslateblue" => [0x48, 0x3D, 0x8B],
        "darkslategray" | "darkslategrey" => [0x2F, 0x4F, 0x4F],
        "darkturquoise" => [0x00, 0xCE, 0xD1],
        "darkviolet" => [0x94, 0x00, 0xD3],
        "deeppink" => [0xFF, 0x14, 0x93],
        "deepskyblue" => [0x00, 0xBF, 0xFF],
        "dimgray" | "dimgrey" => [0x69, 0x69, 0x69],
        "dodgerblue" => [0x1E, 0x90, 0xFF],
        "firebrick" => [0xB2, 0x22, 0x22],
        "floralwhite" => [0xFF, 0xFA, 0xF0],
        "forestgreen" => [0x22, 0x8B, 0x22],
        "fuchsia" => [0xFF, 0x00, 0xFF],
        "gainsboro" => [0xDC, 0xDC, 0xDC],
        "ghostwhite" => [0xF8, 0xF8, 0xFF],
        "gold" => [0xFF, 0xD7, 0x00],
        "goldenrod" => [0xDA, 0xA5, 0x20],
        "gray" | "grey" => [0x80, 0x80, 0x80],
        "green" => [0x00, 0x80, 0x00],
        "greenyellow" => [0xAD, 0xFF, 0x2F],
        "honeydew" => [0xF0, 0xFF, 0xF0],
        "hotpink" => [0xFF, 0x69, 0xB4],
        "indianred" => [0xCD, 0x5C, 0x5C],
        "indigo" => [0x4B, 0x00, 0x82],
        "ivory" => [0xFF, 0xFF, 0xF0],
        "khaki" => [0xF0, 0xE6, 0x8C],
        "lavender" => [0xE6, 0xE6, 0xFA],
        "lavenderblush" => [0xFF, 0xF0, 0xF5],
        "lawngreen" => [0x7C, 0xFC, 0x00],
        "lemonchiffon" => [0xFF, 0xFA, 0xCD],
        "lightblue" => [0xAD, 0xD8, 0xE6],
        "lightcoral" => [0xF0, 0x80, 0x80],
        "lightcyan" => [0xE0, 0xFF, 0xFF],
        "lightgoldenrodyellow" => [0xFA, 0xFA, 0xD2],
        "lightgray" | "lightgrey" => [0xD3, 0xD3, 0xD3],
        "lightgreen" => [0x90, 0xEE, 0x90],
        "lightpink" => [0xFF, 0xB6, 0xC1],
        "lightsalmon" => [0xFF, 0xA0, 0x7A],
        "lightseagreen" => [0x20, 0xB2, 0xAA],
        "lightskyblue" => [0x87, 0xCE, 0xFA],
        "lightslategray" | "lightslategrey" => [0x77, 0x88, 0x99],
        "lightsteelblue" => [0xB0, 0xC4, 0xDE],
        "lightyellow" => [0xFF, 0xFF, 0xE0],
        "lime" => [0x00, 0xFF, 0x00],
        "limegreen" => [0x32, 0xCD, 0x32],
        "linen" => [0xFA, 0xF0, 0xE6],
        "magenta" => [0xFF, 0x00, 0xFF],
        "maroon" => [0x80, 0x00, 0x00],
        "mediumaquamarine" => [0x66, 0xCD, 0xAA],
        "mediumblue" => [0x00, 0x00, 0xCD],
        "mediumorchid" => [0xBA, 0x55, 0xD3],
        "mediumpurple" => [0x93, 0x70, 0xDB],
        "mediumseagreen" => [0x3C, 0xB3, 0x71],
        "mediumslateblue" => [0x7B, 0x68, 0xEE],
        "mediumspringgreen" => [0x00, 0xFA, 0x9A],
        "mediumturquoise" => [0x48, 0xD1, 0xCC],
        "mediumvioletred" => [0xC7, 0x15, 0x85],
        "midnightblue" => [0x19, 0x19, 0x70],
        "mintcream" => [0xF5, 0xFF, 0xFA],
        "mistyrose" => [0xFF, 0xE4, 0xE1],
        "moccasin" => [0xFF, 0xE4, 0xB5],
        "navajowhite" => [0xFF, 0xDE, 0xAD],
        "navy" => [0x00, 0x00, 0x80],
        "oldlace" => [0xFD, 0xF5, 0xE6],
        "olive" => [0x80, 0x80, 0x00],
        "olivedrab" => [0x6B, 0x8E, 0x23],
        "orange" => [0xFF, 0xA5, 0x00],
        "orangered" => [0xFF, 0x45, 0x00],
        "orchid" => [0xDA, 0x70, 0xD6],
        "palegoldenrod" => [0xEE, 0xE8, 0xAA],
        "palegreen" => [0x98, 0xFB, 0x98],
        "paleturquoise" => [0xAF, 0xEE, 0xEE],
        "palevioletred" => [0xDB, 0x70, 0x93],
        "papayawhip" => [0xFF, 0xEF, 0xD5],
        "peachpuff" => [0xFF, 0xDA, 0xB9],
        "peru" => [0xCD, 0x85, 0x3F],
        "pink" => [0xFF, 0xC0, 0xCB],
        "plum" => [0xDD, 0xA0, 0xDD],
        "powderblue" => [0xB0, 0xE0, 0xE6],
        "purple" => [0x80, 0x00, 0x80],
        "rebeccapurple" => [0x66, 0x33, 0x99],
        "red" => [0xFF, 0x00, 0x00],
        "rosybrown" => [0xBC, 0x8F, 0x8F],
        "royalblue" => [0x41, 0x69, 0xE1],
        "saddlebrown" => [0x8B, 0x45, 0x13],
        "salmon" => [0xFA, 0x80, 0x72],
        "sandybrown" => [0xF4, 0xA4, 0x60],
        "seagreen" => [0x2E, 0x8B, 0x57],
        "seashell" => [0xFF, 0xF5, 0xEE],
        "sienna" => [0xA0, 0x52, 0x2D],
        "silver" => [0xC0, 0xC0, 0xC0],
        "skyblue" => [0x87, 0xCE, 0xEB],
        "slateblue" => [0x6A, 0x5A, 0xCD],
        "slategray" | "slategrey" => [0x70, 0x80, 0x90],
        "snow" => [0xFF, 0xFA, 0xFA],
        "springgreen" => [0x00, 0xFF, 0x7F],
        "steelblue" => [0x46, 0x82, 0xB4],
        "tan" => [0xD2, 0xB4, 0x8C],
        "teal" => [0x00, 0x80, 0x80],
        "thistle" => [0xD8, 0xBF, 0xD8],
        "tomato" => [0xFF, 0x63, 0x47],
        "turquoise" => [0x40, 0xE0, 0xD0],
        "violet" => [0xEE, 0x82, 0xEE],
        "wheat" => [0xF5, 0xDE, 0xB3],
        "white" => [0xFF, 0xFF, 0xFF],
        "whitesmoke" => [0xF5, 0xF5, 0xF5],
        "yellow" => [0xFF, 0xFF, 0x00],
        "yellowgreen" => [0x9A, 0xCD, 0x32],
        _ => return None,
    };
    Some([rgb[0], rgb[1], rgb[2], 255])
}

fn parse_channel(s: &str) -> Option<u8> {
    if let Some(pct) = s.strip_suffix('%') {
        let v: f32 = pct.parse().ok()?;
        Some((v.clamp(0.0, 100.0) * 2.55).round() as u8)
    } else {
        let v: f32 = s.parse().ok()?;
        Some(v.clamp(0.0, 255.0).round() as u8)
    }
}

fn parse_alpha(s: &str) -> Option<u8> {
    if let Some(pct) = s.strip_suffix('%') {
        let v: f32 = pct.parse().ok()?;
        Some((v.clamp(0.0, 100.0) * 2.55).round() as u8)
    } else {
        let v: f32 = s.parse().ok()?;
        Some((v.clamp(0.0, 1.0) * 255.0).round() as u8)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_embed_and_player_routes() {
        let cfg = UrlConfig::parse("/", "?embed&settings-button&fullscreen-background=%2300ff00", "");
        assert!(cfg.embedded);
        assert!(cfg.player_only);
        assert!(cfg.settings_button);
        assert_eq!(cfg.fullscreen_background, Some([0, 255, 0, 255]));

        let cfg = UrlConfig::parse("/12345/embed", "", "");
        assert!(cfg.embedded);
        assert!(cfg.player_only);

        // `#embed` is inert on turbowarp.org: the homepage stays the homepage (a bare
        // hash never selects a page type, `hash-parser-hoc.jsx:56`).
        let cfg = UrlConfig::parse("/", "", "#embed");
        assert!(!cfg.embedded);
        assert!(cfg.player_only);

        let cfg = UrlConfig::parse("/", "?player", "");
        assert!(cfg.player_only);
        assert!(!cfg.embedded);

        let cfg = UrlConfig::parse("/fullscreen.html", "?fullscreen-background=black", "");
        assert!(cfg.fullscreen);
        assert!(cfg.player_only);
        assert_eq!(cfg.fullscreen_background, Some([0, 0, 0, 255]));
    }

    /// Wildcard routes, matching `web/routing.js` and scratch-gui's `WildcardRouter`.
    #[test]
    fn parses_wildcard_project_routes() {
        // `/<id>` is the project page (player), like turbowarp.org.
        let cfg = UrlConfig::parse("/10128407", "", "");
        assert!(cfg.player_only);
        assert!(!cfg.embedded);
        assert!(!cfg.fullscreen);

        // A legacy `#<id>` inherits the player `index.html` document upstream.
        let cfg = UrlConfig::parse("/", "", "#10128407");
        assert!(cfg.player_only);
        // `#(\d+)` only needs leading digits (`hash-parser-hoc.jsx:56`).
        let cfg = UrlConfig::parse("/", "", "#10128407abc");
        assert!(cfg.player_only);
        // A hash that does not start with digits is not a project id; the editor
        // document keeps its mode.
        let cfg = UrlConfig::parse("/editor", "", "#project10128407");
        assert!(!cfg.player_only);
        // A hash id never selects a page type: `/#104/editor` is the player page for 104
        // (production rewrites it to `/104`), and `#104abc` ignores the trailing text.
        let cfg = UrlConfig::parse("/", "", "#10128407/editor");
        assert!(cfg.player_only);
        assert_eq!(cfg.requested_project_id.as_deref(), Some("10128407"));
        // `#embed/104` is not a project id and never embeds: inert like `#embed`.
        let cfg = UrlConfig::parse("/", "", "#embed/10128407");
        assert!(!cfg.embedded);
        assert!(cfg.player_only);
        assert_eq!(cfg.requested_project_id, None);

        let cfg = UrlConfig::parse("/10128407/", "", "");
        assert!(cfg.player_only);

        let cfg = UrlConfig::parse("/10128407/editor", "", "");
        assert!(!cfg.player_only);
        assert!(!cfg.fullscreen);

        let cfg = UrlConfig::parse("/10128407/fullscreen", "", "");
        assert!(cfg.player_only);
        assert!(cfg.fullscreen);

        let cfg = UrlConfig::parse("/10128407/embed", "", "");
        assert!(cfg.embedded);
        assert!(cfg.player_only);

        // Default-project page types stay put.
        let cfg = UrlConfig::parse("/editor", "", "");
        assert!(!cfg.player_only);
        let cfg = UrlConfig::parse("/fullscreen", "", "");
        assert!(cfg.fullscreen);
        let cfg = UrlConfig::parse("/embed", "", "");
        assert!(cfg.embedded);
    }

    /// `ProjectInput` shows the route id even before a successful load, so `/1`
    /// (unshared) keeps `.../projects/1` like TurboWarp.
    #[test]
    fn route_id_is_kept_for_the_project_input() {
        assert_eq!(
            UrlConfig::parse("/1", "", "").requested_project_id.as_deref(),
            Some("1")
        );
        assert_eq!(
            UrlConfig::parse("/10128407/editor", "", "")
                .requested_project_id
                .as_deref(),
            Some("10128407")
        );
        assert_eq!(
            UrlConfig::parse("/", "", "#1").requested_project_id.as_deref(),
            Some("1")
        );
        // No numeric route segment -> the default project's empty input.
        assert_eq!(UrlConfig::parse("/", "", "").requested_project_id, None);
        assert_eq!(
            UrlConfig::parse("/editor", "", "").requested_project_id,
            None
        );
        // The default project id is not a project to display.
        assert_eq!(UrlConfig::parse("/0", "", "").requested_project_id, None);
    }

    /// `?embed` / `?player` / `?fullscreen` are a RustWarp-only extension; production
    /// ignores them, so they apply only to the bare `/` and never move a pathname
    /// document out of its mode (matching `web/routing.js`).
    #[test]
    fn mode_query_parameters_only_apply_to_the_root() {
        for (q, embed, fs, player) in [
            ("?embed", true, false, true),
            ("?player", false, false, true),
            ("?fullscreen", false, true, true),
        ] {
            let cfg = UrlConfig::parse("/", q, "");
            assert_eq!(cfg.embedded, embed, "/{q}");
            assert_eq!(cfg.fullscreen, fs, "/{q}");
            assert_eq!(cfg.player_only, player, "/{q}");
            // `/editor?embed` stays the editor (`inside` a path the param is inert).
            let editor = UrlConfig::parse("/editor", q, "");
            assert!(!editor.embedded, "/editor{q} must stay the editor");
            assert!(!editor.fullscreen, "/editor{q}");
            assert!(!editor.player_only, "/editor{q}");
            // `/<id>` is the player either way and never becomes an embed.
            let project = UrlConfig::parse("/10128407", q, "");
            assert!(project.player_only, "/<id>{q}");
            assert!(!project.embedded, "/<id>{q}");
        }
    }

    /// `?scale=` (lib/screen-utils.js:8): a positive finite number caps the fullscreen
    /// stage width; missing/0/NaN/infinity keep the viewport width (`None`).
    #[test]
    fn parses_the_fullscreen_scale_cap() {
        assert_eq!(parse_max_scale("/", "?scale=1", ""), Some(1.0));
        assert_eq!(parse_max_scale("/", "?scale=1.5", ""), Some(1.5));
        assert_eq!(parse_max_scale("/", "?scale=abc", ""), None);
        assert_eq!(parse_max_scale("/", "?scale=", ""), None);
        assert_eq!(parse_max_scale("/", "?scale=0", ""), None);
        assert_eq!(parse_max_scale("/", "", ""), None);
        assert_eq!(parse_max_scale("/", "?scale=Infinity", ""), None);
    }

    /// A bare `#mode` hash is inert upstream; only `#<digits>` selects a project.
    #[test]
    fn bare_hash_modes_are_inert() {
        for hash in ["#embed", "#fullscreen", "#player", "#embed/104", "#/104"] {
            let cfg = UrlConfig::parse("/", "", hash);
            assert!(!cfg.embedded, "{hash} must not embed");
            assert!(!cfg.fullscreen, "{hash} must not fullscreen");
            assert!(cfg.player_only, "{hash} stays the homepage");
            assert_eq!(cfg.requested_project_id, None, "{hash} has no project id");
        }
    }

    /// The bare `/` document is the homepage (player-only), like turbowarp.org.
    #[test]
    fn root_is_the_homepage() {
        let cfg = UrlConfig::parse("/", "", "");
        assert!(cfg.player_only);
        assert!(!cfg.embedded);
        assert!(!cfg.fullscreen);
        assert!(!UrlConfig::parse("/editor", "", "").player_only);
    }

    /// `WildcardRouter.parsePageType`'s final `else` is the player page.
    #[test]
    fn unknown_page_types_are_player_pages() {
        for path in ["/foo", "/104/foo", "/index.html", "/104/not-a-mode"] {
            let cfg = UrlConfig::parse(path, "", "");
            assert!(cfg.player_only, "{path} should be a player page");
            assert!(!cfg.embedded, "{path} is not an embed");
            assert!(!cfg.fullscreen, "{path} is not fullscreen");
        }
        // Known page types keep their mode.
        assert!(!UrlConfig::parse("/editor", "", "").player_only);
        assert!(!UrlConfig::parse("/104/editor", "", "").player_only);
    }

    /// `URLSearchParams.has` ignores the value; `get` returns the first value.
    #[test]
    fn parameter_presence_and_first_value_win() {
        let cfg = UrlConfig::parse("/embed", "?settings-button=0", "");
        assert!(cfg.settings_button);
        let cfg = UrlConfig::parse("/embed", "?settings-button=false", "");
        assert!(cfg.settings_button);
        let cfg = UrlConfig::parse("/embed", "", "");
        assert!(!cfg.settings_button);

        let cfg = UrlConfig::parse(
            "/fullscreen",
            "?fullscreen-background=red&fullscreen-background=blue",
            "",
        );
        assert_eq!(cfg.fullscreen_background, Some([255, 0, 0, 255]));

        let cfg = UrlConfig::parse("/", "?project_title=First&project_title=Second", "");
        assert_eq!(cfg.project_title.as_deref(), Some("First"));
    }

    #[test]
    fn wildcard_route_segments() {
        assert_eq!(wildcard_route("/"), (false, ""));
        assert_eq!(wildcard_route("/editor"), (false, "editor"));
        assert_eq!(wildcard_route("/editor.html"), (false, "editor"));
        assert_eq!(wildcard_route("/10128407"), (true, ""));
        assert_eq!(wildcard_route("/10128407/"), (true, ""));
        assert_eq!(wildcard_route("/10128407/editor"), (true, "editor"));
        assert_eq!(wildcard_route("/10128407/fullscreen"), (true, "fullscreen"));
        // Non-numeric first segments are page types, not project ids.
        assert_eq!(wildcard_route("/addons"), (false, "addons"));
    }

    #[test]
    fn parses_css_colors() {
        assert_eq!(parse_css_color("#123"), Some([0x11, 0x22, 0x33, 255]));
        assert_eq!(parse_css_color("#112233"), Some([0x11, 0x22, 0x33, 255]));
        assert_eq!(parse_css_color("rgb(10, 20, 30)"), Some([10, 20, 30, 255]));
        assert_eq!(parse_css_color("rgba(10, 20, 30, 0.5)"), Some([10, 20, 30, 128]));
        assert_eq!(parse_css_color("transparent"), Some([0, 0, 0, 0]));
        assert_eq!(parse_css_color("white"), Some([255, 255, 255, 255]));
    }
}
