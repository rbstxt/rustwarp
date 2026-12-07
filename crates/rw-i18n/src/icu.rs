//! A small ICU MessageFormat subset, matching what react-intl does for the
//! messages scratch-gui actually ships.
//!
//! Supported: `{name}`, `{name, number}`, `{name, plural, …}`,
//! `{name, selectordinal, …}`, `{name, select, …}`, nested arguments, ICU
//! apostrophe quoting and `#` inside plural cases. Integers are grouped the way
//! `Intl.NumberFormat` groups them; plural categories follow the CLDR cardinal rules
//! for the locales TurboWarp supports.

/// Formats `message` with `args` for `locale` (a scratch-l10n code such as
/// `ja`, `zh-cn` or `pt-br`).
pub(crate) fn format(message: &str, args: &[(&str, &str)], locale: &str) -> String {
    let mut out = String::with_capacity(message.len() + 8);
    format_into(message, args, locale, None, &mut out);
    out
}

/// Advances past an ICU quoted literal starting immediately after the opening `'`,
/// handling doubled `''` escapes as a single literal `'` and unclosed trailing quotes.
/// Returns the byte offset (relative to `rest`) where the literal ends.
fn consume_quoted(rest: &str, mut out: Option<&mut String>) -> usize {
    let mut pos = 0;
    while pos < rest.len() {
        let Some(c) = rest[pos..].chars().next() else { break };
        if c == '\'' {
            if rest[pos + 1..].starts_with('\'') {
                if let Some(buf) = out.as_deref_mut() {
                    buf.push('\'');
                }
                pos += 2;
            } else {
                return pos + 1;
            }
        } else {
            if let Some(buf) = out.as_deref_mut() {
                buf.push(c);
            }
            pos += c.len_utf8();
        }
    }
    rest.len()
}

fn starts_icu_quote(next: Option<char>, in_plural: bool) -> bool {
    matches!(next, Some('{' | '}')) || (in_plural && next == Some('#'))
}

fn format_into(
    message: &str,
    args: &[(&str, &str)],
    locale: &str,
    plural: Option<f64>,
    out: &mut String,
) {
    let in_plural = plural.is_some();
    let mut i = 0;
    while i < message.len() {
        let Some(c) = message[i..].chars().next() else { break };
        match c {
            '\'' => {
                let rest = &message[i + 1..];
                match rest.chars().next() {
                    // `''` is a literal apostrophe.
                    Some('\'') => {
                        out.push('\'');
                        i += 2;
                    }
                    // A quote before a special character starts a quoted literal.
                    next if starts_icu_quote(next, in_plural) => {
                        let consumed = consume_quoted(rest, Some(out));
                        i += 1 + consumed;
                    }
                    _ => {
                        out.push('\'');
                        i += 1;
                    }
                }
            }
            '{' => match find_matching_brace(message, i + 1, in_plural) {
                Some(end) => {
                    expand_argument(&message[i + 1..end], args, locale, plural, out);
                    i = end + 1;
                }
                None => {
                    out.push('{');
                    i += 1;
                }
            },
            '#' if in_plural => {
                out.push_str(&format_number(plural.unwrap_or(0.0), locale));
                i += 1;
            }
            _ => {
                out.push(c);
                i += c.len_utf8();
            }
        }
    }
}

fn find_matching_brace(message: &str, start: usize, in_plural: bool) -> Option<usize> {
    let mut depth = 1usize;
    let mut i = start;
    while i < message.len() {
        let c = message[i..].chars().next()?;
        match c {
            '\'' => {
                let rest = &message[i + 1..];
                match rest.chars().next() {
                    Some('\'') => i += 2,
                    next if starts_icu_quote(next, in_plural) => {
                        let consumed = consume_quoted(rest, None);
                        i += 1 + consumed;
                    }
                    _ => i += 1,
                }
            }
            '{' => {
                depth += 1;
                i += 1;
            }
            '}' => {
                depth -= 1;
                if depth == 0 {
                    return Some(i);
                }
                i += 1;
            }
            _ => i += c.len_utf8(),
        }
    }
    None
}

fn find_top_level(part: &str, needle: char, in_plural: bool) -> Option<usize> {
    let mut depth = 0usize;
    let mut i = 0;
    while i < part.len() {
        let c = part[i..].chars().next()?;
        match c {
            '\'' => {
                let rest = &part[i + 1..];
                match rest.chars().next() {
                    Some('\'') => i += 2,
                    next if starts_icu_quote(next, in_plural) => {
                        let consumed = consume_quoted(rest, None);
                        i += 1 + consumed;
                    }
                    _ => i += 1,
                }
            }
            '{' => {
                depth += 1;
                i += 1;
            }
            '}' => {
                depth = depth.saturating_sub(1);
                i += 1;
            }
            c if c == needle && depth == 0 => return Some(i),
            _ => i += c.len_utf8(),
        }
    }
    None
}

fn lookup<'a>(args: &[(&str, &'a str)], name: &str) -> Option<&'a str> {
    args.iter().find(|(key, _)| *key == name).map(|(_, value)| *value)
}

fn expand_argument(
    inner: &str,
    args: &[(&str, &str)],
    locale: &str,
    plural: Option<f64>,
    out: &mut String,
) {
    let in_plural = plural.is_some();
    let inner = inner.trim();
    let (name, rest) = match find_top_level(inner, ',', in_plural) {
        Some(comma) => (inner[..comma].trim(), inner[comma + 1..].trim()),
        None => (inner, ""),
    };
    let (kind, style) = if rest.is_empty() {
        ("", "")
    } else {
        match find_top_level(rest, ',', in_plural) {
            Some(comma) => (rest[..comma].trim(), rest[comma + 1..].trim_start()),
            None => (rest, ""),
        }
    };
    let value = lookup(args, name);

    match kind {
        "" => match value {
            Some(value) => out.push_str(value),
            None => push_placeholder(out, inner),
        },
        "number" | "date" | "time" => match value {
            Some(value) => out.push_str(value),
            None => push_placeholder(out, inner),
        },
        "plural" | "selectordinal" => {
            expand_plural(name, value, style, args, locale, kind == "selectordinal", out);
        }
        "select" => expand_select(value, style, args, locale, plural, out),
        _ => match value {
            Some(value) => out.push_str(value),
            None => push_placeholder(out, inner),
        },
    }
}

fn push_placeholder(out: &mut String, inner: &str) {
    // Leave the argument visible rather than silently dropping it; call sites
    // with a missing argument are bugs we want to see on screen.
    out.push('{');
    out.push_str(inner);
    out.push('}');
}

fn expand_plural(
    name: &str,
    value: Option<&str>,
    style: &str,
    args: &[(&str, &str)],
    locale: &str,
    ordinal: bool,
    out: &mut String,
) {
    let original: f64 = value.and_then(|value| value.trim().parse().ok()).unwrap_or(0.0);
    let (offset, style) = parse_offset(style);
    let number = original - offset;
    let category = if ordinal {
        ordinal_category(locale, number)
    } else {
        plural_category(locale, number)
    };

    let cases = parse_cases(style, true);
    let mut chosen = None;
    if original.fract() == 0.0 {
        for (selector, message) in &cases {
            if selector.strip_prefix('=').and_then(|exact| exact.trim().parse::<f64>().ok())
                == Some(original)
            {
                chosen = Some(*message);
                break;
            }
        }
    }
    let chosen = chosen
        .or_else(|| cases.iter().find(|(selector, _)| *selector == category).map(|(_, m)| *m))
        .or_else(|| cases.iter().find(|(selector, _)| *selector == "other").map(|(_, m)| *m))
        .or_else(|| cases.first().map(|(_, m)| *m));

    if let Some(message) = chosen {
        format_into(message, args, locale, Some(number), out);
    } else if value.is_none() {
        // Nothing to select and no argument: surface the broken message.
        out.push('{');
        out.push_str(name);
        out.push('}');
    }
}

fn expand_select(
    value: Option<&str>,
    style: &str,
    args: &[(&str, &str)],
    locale: &str,
    plural: Option<f64>,
    out: &mut String,
) {
    let cases = parse_cases(style, plural.is_some());
    let key = value.unwrap_or("");
    let chosen = cases
        .iter()
        .find(|(selector, _)| *selector == key)
        .or_else(|| cases.iter().find(|(selector, _)| *selector == "other"))
        .or_else(|| cases.first());
    if let Some((_, message)) = chosen {
        format_into(message, args, locale, plural, out);
    }
}

fn parse_offset(style: &str) -> (f64, &str) {
    let style = style.trim_start();
    if let Some(rest) = style.strip_prefix("offset:") {
        let end = rest.find(char::is_whitespace).unwrap_or(rest.len());
        let offset = rest[..end].trim().parse().unwrap_or(0.0);
        (offset, rest[end..].trim_start())
    } else {
        (0.0, style)
    }
}

fn parse_cases(style: &str, in_plural: bool) -> Vec<(&str, &str)> {
    let mut cases = Vec::new();
    let mut rest = style;
    loop {
        let rest_trimmed = rest.trim_start();
        if rest_trimmed.is_empty() {
            break;
        }
        let Some(open) = rest_trimmed.find('{') else { break };
        let selector = rest_trimmed[..open].trim();
        let Some(close) = find_matching_brace(rest_trimmed, open + 1, in_plural) else { break };
        cases.push((selector, &rest_trimmed[open + 1..close]));
        rest = &rest_trimmed[close + 1..];
    }
    cases
}

/// CLDR grouping separator and `minimumGroupingDigits` for `locale`.
fn grouping(locale: &str) -> (char, usize) {
    match locale {
        "de" | "nl" | "it" | "tr" | "pt-br" | "id" | "el" | "da" | "ro" | "sl" | "hr" | "sr"
        | "vi" | "is" | "gl" => ('.', 1),
        "eu" => ('.', 1),
        "es" | "ca" => ('.', 2),
        "fr" => ('\u{202f}', 1),
        "pl" | "pt" | "bg" | "et" | "lv" => ('\u{a0}', 2),
        "ru" | "uk" | "be" | "cs" | "sk" | "hu" | "fi" | "sv" | "nb" | "nn" | "lt" => ('\u{a0}', 1),
        _ => (',', 1),
    }
}

fn format_number(number: f64, locale: &str) -> String {
    if number.fract() == 0.0 && number.abs() < 9.0e15 {
        let digits = (number.abs() as i64).to_string();
        let (separator, minimum) = grouping(&locale.to_ascii_lowercase());
        let mut out = String::new();
        if number < 0.0 {
            out.push('-');
        }
        for (i, digit) in digits.chars().enumerate() {
            let rest = digits.len() - i;
            if i > 0 && rest % 3 == 0 && digits.len() >= 3 + minimum {
                out.push(separator);
            }
            out.push(digit);
        }
        out
    } else {
        number.to_string()
    }
}

// ---------------------------------------------------------------------------
// CLDR cardinal plural rules for the locales scratch-l10n ships.

#[derive(Clone, Copy)]
enum Rules {
    Other,
    OneOther,
    ZeroOne,
    Slavic,
    SerboCroatian,
    Polish,
    Czech,
    Lithuanian,
    Latvian,
    Romanian,
    Slovenian,
    Arabic,
    Welsh,
    Irish,
    ScottishGaelic,
    Hebrew,
    Icelandic,
    Filipino,
}

fn rules(locale: &str) -> Rules {
    match locale {
        // No plural distinction.
        "ja" | "ja-hira" | "ko" | "th" | "vi" | "id" | "zh-cn" | "zh-tw" | "km" | "rap" | "qu"
        | "mi" => Rules::Other,

        "ar" => Rules::Arabic,
        "cy" => Rules::Welsh,
        "ga" => Rules::Irish,
        "gd" => Rules::ScottishGaelic,
        "he" => Rules::Hebrew,
        "is" => Rules::Icelandic,
        "lt" => Rules::Lithuanian,
        "lv" => Rules::Latvian,
        "pl" => Rules::Polish,
        "cs" | "sk" => Rules::Czech,
        "sl" => Rules::Slovenian,
        "ro" => Rules::Romanian,
        "ru" | "uk" | "be" => Rules::Slavic,
        "sr" | "hr" => Rules::SerboCroatian,
        "fil" => Rules::Filipino,

        // one for 0 and 1.
        "fr" | "pt" | "pt-br" | "ht" | "oc" | "an" => Rules::ZeroOne,
        // one for 0 and 1 (CLDR: i = 0,1).
        "am" | "bn" | "fa" | "hi" | "or" => Rules::ZeroOne,

        _ => Rules::OneOther,
    }
}

pub(crate) fn plural_category(locale: &str, number: f64) -> &'static str {
    let locale = locale.to_ascii_lowercase();
    if !number.is_finite() || number.fract() != 0.0 {
        return "other";
    }
    let n = number.abs() as i64;
    let n10 = n % 10;
    let n100 = n % 100;
    match rules(&locale) {
        Rules::Other => "other",
        Rules::OneOther => {
            if n == 1 {
                "one"
            } else {
                "other"
            }
        }
        Rules::ZeroOne => {
            if n == 0 || n == 1 {
                "one"
            } else {
                "other"
            }
        }
        Rules::Slavic => {
            if n10 == 1 && n100 != 11 {
                "one"
            } else if (2..=4).contains(&n10) && !(12..=14).contains(&n100) {
                "few"
            } else {
                "many"
            }
        }
        Rules::SerboCroatian => {
            if n10 == 1 && n100 != 11 {
                "one"
            } else if (2..=4).contains(&n10) && !(12..=14).contains(&n100) {
                "few"
            } else {
                "other"
            }
        }
        Rules::Polish => {
            if n == 1 {
                "one"
            } else if (2..=4).contains(&n10) && !(12..=14).contains(&n100) {
                "few"
            } else {
                "many"
            }
        }
        Rules::Czech => {
            if n == 1 {
                "one"
            } else if (2..=4).contains(&n) {
                "few"
            } else {
                "other"
            }
        }
        Rules::Lithuanian => {
            if n10 == 1 && !(11..=19).contains(&n100) {
                "one"
            } else if (2..=9).contains(&n10) && !(11..=19).contains(&n100) {
                "few"
            } else {
                "other"
            }
        }
        Rules::Latvian => {
            if n10 == 0 || (11..=19).contains(&n100) {
                "zero"
            } else if n10 == 1 && n100 != 11 {
                "one"
            } else {
                "other"
            }
        }
        Rules::Romanian => {
            if n == 1 {
                "one"
            } else if n == 0 || (1..=19).contains(&n100) {
                "few"
            } else {
                "other"
            }
        }
        Rules::Slovenian => {
            if n100 == 1 {
                "one"
            } else if n100 == 2 {
                "two"
            } else if (3..=4).contains(&n100) {
                "few"
            } else {
                "other"
            }
        }
        Rules::Arabic => {
            if n == 0 {
                "zero"
            } else if n == 1 {
                "one"
            } else if n == 2 {
                "two"
            } else if (3..=10).contains(&n100) {
                "few"
            } else if (11..=99).contains(&n100) {
                "many"
            } else {
                "other"
            }
        }
        Rules::Welsh => match n {
            0 => "zero",
            1 => "one",
            2 => "two",
            3 => "few",
            6 => "many",
            _ => "other",
        },
        Rules::Irish => match n {
            1 => "one",
            2 => "two",
            3..=6 => "few",
            7..=10 => "many",
            _ => "other",
        },
        Rules::ScottishGaelic => match n {
            1 | 11 => "one",
            2 | 12 => "two",
            3..=10 | 13..=19 => "few",
            _ => "other",
        },
        Rules::Hebrew => {
            if n == 1 {
                "one"
            } else if n == 2 {
                "two"
            } else if n > 10 && n10 == 0 {
                "many"
            } else {
                "other"
            }
        }
        Rules::Icelandic => {
            if n10 == 1 && n100 != 11 {
                "one"
            } else {
                "other"
            }
        }
        Rules::Filipino => {
            if n == 1 || n == 2 || n == 3 || (n10 != 4 && n10 != 6 && n10 != 9) {
                "one"
            } else {
                "other"
            }
        }
    }
}

pub(crate) fn ordinal_category(locale: &str, number: f64) -> &'static str {
    let locale = locale.to_ascii_lowercase();
    if !number.is_finite() || number.fract() != 0.0 {
        return "other";
    }
    let n = number.abs() as i64;
    match locale.as_str() {
        "en" => {
            let n10 = n % 10;
            let n100 = n % 100;
            if n10 == 1 && n100 != 11 {
                "one"
            } else if n10 == 2 && n100 != 12 {
                "two"
            } else if n10 == 3 && n100 != 13 {
                "few"
            } else {
                "other"
            }
        }
        "fr" => match n {
            1 => "one",
            _ => "other",
        },
        _ => "other",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn substitutes_arguments() {
        assert_eq!(format("Hello {name}!", &[("name", "World")], "en"), "Hello World!");
        assert_eq!(format("no args", &[], "en"), "no args");
    }

    #[test]
    fn plural_one_and_other() {
        let message = "{count, plural, one {# block} other {# blocks}}";
        assert_eq!(format(message, &[("count", "1")], "en"), "1 block");
        assert_eq!(format(message, &[("count", "3")], "en"), "3 blocks");
    }

    #[test]
    fn plural_offset_and_exact() {
        let message = "{count, plural, offset:1 =0 {nobody} =1 {just you} one {you and # other} other {you and # others}}";
        assert_eq!(format(message, &[("count", "0")], "en"), "nobody");
        assert_eq!(format(message, &[("count", "1")], "en"), "just you");
        assert_eq!(format(message, &[("count", "2")], "en"), "you and 1 other");
        assert_eq!(format(message, &[("count", "4")], "en"), "you and 3 others");
    }

    #[test]
    fn select_picks_matching_branch() {
        let message = "{kind, select, sprite {sprite} stage {stage} other {thing}}";
        assert_eq!(format(message, &[("kind", "stage")], "en"), "stage");
        assert_eq!(format(message, &[("kind", "sound")], "en"), "thing");
    }

    #[test]
    fn categories_follow_cldr() {
        assert_eq!(plural_category("en", 1.0), "one");
        assert_eq!(plural_category("en", 2.0), "other");
        assert_eq!(plural_category("ru", 3.0), "few");
        assert_eq!(plural_category("ru", 5.0), "many");
        assert_eq!(plural_category("ru", 21.0), "one");
        assert_eq!(plural_category("pl", 22.0), "few");
        assert_eq!(plural_category("ar", 0.0), "zero");
        assert_eq!(plural_category("ar", 7.0), "few");
        assert_eq!(plural_category("ja", 3.0), "other");
        assert_eq!(plural_category("fr", 0.0), "one");
        assert_eq!(ordinal_category("en", 22.0), "two");
    }

    #[test]
    fn quoted_braces_are_literal() {
        assert_eq!(format("'{'not an arg'}'", &[], "en"), "{not an arg}");
        assert_eq!(format("don't touch", &[], "en"), "don't touch");
    }

    #[test]
    fn missing_argument_stays_visible() {
        assert_eq!(format("Hi {name}", &[], "en"), "Hi {name}");
    }
}
