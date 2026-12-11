// SPDX-License-Identifier: GPL-3.0-only
//! Property tests for the text handling in `rw-blocks`: procedure `proccode`s, XML escaping,
//! colour parsing / darkening, and the generated toolbox XML.
//!
//! These run only in CI (`.github/workflows/tear.yml`). `tear/rust` is edition 2024, where `gen`
//! is a reserved keyword, so generator paths are spelled `r#gen::…`.
//!
//! References:
//! - `reference/scratch-blocks/blocks_vertical/procedures.js:242-283` splits a `proccode` on
//!   `%n`/`%b`/`%s` (skipping `\%`), trims every component and turns `\%` back into `%`.
//! - `reference/scratch-blocks/core/block.js:869-882` derives `colourSecondary`/`colourTertiary`
//!   from the primary with `goog.color.darken(rgb, 0.1 | 0.2)`; `goog.color.darken` is
//!   `blend(black, rgb, factor)` with a per-channel `Math.round` and a factor clamped to `[0,1]`.
//! - `reference/scratch-gui/src/lib/make-toolbox-xml.js:780-782` escapes the costume, backdrop and
//!   sound names and then interpolates each one once into the toolbox template.

use tear_pbt::prelude::*;

use rw_blocks::text::{
    Color32, ProcPart, darken, escape_proccode_label, escape_text, flyout_defaults_xml,
    is_valid_xml_char, parse_color, parse_proccode, workspace_xml_roundtrip,
};
use rw_core::{AppState, Costume, Sound, Target};

// ---------------------------------------------------------------------------
// XML normalization helpers (XML 1.0 §2.11 and §3.3.3 attribute-value normalization)
// ---------------------------------------------------------------------------

/// What a parser hands back for `value` in element content: line ends are normalized to `\n` and
/// characters XML cannot carry are unreachable in the first place.
fn normalized_text(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    let mut chars = value.chars().filter(|ch| is_valid_xml_char(*ch)).peekable();
    while let Some(ch) = chars.next() {
        match ch {
            '\r' => {
                // `\r\n` and a lone `\r` both become a single `\n`.
                if chars.peek() == Some(&'\n') {
                    chars.next();
                }
                out.push('\n');
            }
            other => out.push(other),
        }
    }
    out
}

/// What a parser hands back for `value` in an attribute value: as above, plus `#x9`, `#xA` and
/// `#xD` collapse to a space.
fn normalized_attribute(value: &str) -> String {
    normalized_text(value)
        .chars()
        .map(|ch| match ch {
            '\t' | '\n' | '\r' => ' ',
            other => other,
        })
        .collect()
}

// ---------------------------------------------------------------------------
// Generators
// ---------------------------------------------------------------------------

/// Characters that exercise the `proccode` grammar: the argument markers, the escape character,
/// `%` itself, ASCII space and one non-ASCII char.
fn proccode_chars() -> r#gen::Gen<char> {
    r#gen::constant_from(vec!['a', '%', 's', 'b', 'n', '\\', ' ', '日'])
}

/// A raw `proccode`, i.e. the string stored in `<mutation proccode="…">`.
fn proccode() -> r#gen::Gen<String> {
    r#gen::one_of(vec![
        r#gen::string_of(proccode_chars(), 0..=8),
        r#gen::constant_from(vec![
            String::new(),
            "%s".to_owned(),
            "%s %b %n".to_owned(),
            "\\%s".to_owned(),
            "save 50%s".to_owned(),
            " % ".to_owned(),
        ]),
    ])
}

/// Any text a user can type into a label or a field, including control characters and markup.
fn label() -> r#gen::Gen<String> {
    r#gen::one_of(vec![
        r#gen::string_of(proccode_chars(), 0..=8),
        r#gen::string(),
        r#gen::constant_from(vec![
            String::new(),
            "%s".to_owned(),
            "\\%s".to_owned(),
            " % ".to_owned(),
            "\u{0}\u{1}\u{b}\u{1f}".to_owned(),
            "\r\n\t".to_owned(),
            "'\"<>&".to_owned(),
            "\u{fffe}\u{ffff}".to_owned(),
        ]),
    ])
}

/// Text shaped like a colour value, so `parse_color` is exercised on near-misses as well as on
/// the spellings Scratch writes. `#` plus arbitrary characters is exactly where a hand-rolled
/// hex parser goes wrong.
fn colour_text() -> r#gen::Gen<String> {
    r#gen::one_of(vec![
        label(),
        r#gen::tuple((
            r#gen::constant_from(vec!["#", "#+", "#-", "# ", "#0x", "rgba(", "RGBA(", "#"]),
            r#gen::one_of(vec![
                r#gen::alphanumeric().max_len(10),
                r#gen::string_of(r#gen::constant_from(vec!['0', '1', '9', 'a', 'f', 'F', '+', '-', ' ', '.', 'g']), 0..=10),
            ]),
            r#gen::constant_from(vec!["", ")", ",1)", ", 1)"]),
        ))
            .map(|(prefix, body, suffix)| format!("{prefix}{body}{suffix}")),
        r#gen::constant_from(vec![
            String::new(),
            "#".to_owned(),
            "#+1+2+3".to_owned(),
            "#+12".to_owned(),
            "#1234567890".to_owned(),
            "#12345".to_owned(),
            "#1234567".to_owned(),
            "#abc".to_owned(),
            "#abcdefff".to_owned(),
            "# 12345".to_owned(),
            "-12 34 56".to_owned(),
            "rgba(+1, 2, 3, 1)".to_owned(),
            "rgba(1,2,3)".to_owned(),
            "white".to_owned(),
            "black".to_owned(),
            "White".to_owned(),
        ]),
    ])
}

/// A name a project can give a costume, sound, variable or sprite, so it reaches the toolbox.
fn scratch_name() -> r#gen::Gen<String> {
    r#gen::one_of(vec![
        r#gen::alphanumeric().max_len(6),
        r#gen::constant_from(vec![
            String::new(),
            "@SOUND@".to_owned(),
            "@TARGET@".to_owned(),
            "@COSTUME@ @BACKDROP@".to_owned(),
            "a & b".to_owned(),
            "<tag>".to_owned(),
            "'quoted'".to_owned(),
            "\"double\"".to_owned(),
            "☁ cloud".to_owned(),
            "日 本 語".to_owned(),
        ]),
    ])
}

// ---------------------------------------------------------------------------
// 1. `proccode` parse → rebuild → parse
// ---------------------------------------------------------------------------

/// Rebuild a `proccode` from parsed parts the way the procedure dialog does
/// (`crates/rw-blocks/src/widgets.rs`, `Procedure::mutation`): components joined by one space,
/// every label escaped with `escape_proccode_label`.
fn rebuild(parts: &[ProcPart]) -> String {
    let mut code = Vec::with_capacity(parts.len());
    for part in parts {
        match part {
            ProcPart::Label(text) => {
                if !text.trim().is_empty() {
                    code.push(escape_proccode_label(text.trim()));
                }
            }
            ProcPart::Arg(kind) => code.push(format!("%{kind}")),
        }
    }
    code.join(" ")
}

fn argument_count(parts: &[ProcPart]) -> usize {
    parts
        .iter()
        .filter(|part| matches!(part, ProcPart::Arg(_)))
        .count()
}

/// parse → rebuild → parse returns exactly the same parts: editing a procedure never loses or
/// invents an argument.
#[tear_pbt::test(runs = 300)]
fn parsing_a_rebuilt_proccode_keeps_its_parts() {
    property(proccode(), |cx, code| {
        let parts = parse_proccode(&code);
        cx.collect(match parts.first() {
            None => "empty",
            Some(ProcPart::Label(_)) => "label first",
            Some(ProcPart::Arg(_)) => "arg first",
        });
        let rebuilt = rebuild(&parts);
        prop_assert_eq!(
            parse_proccode(&rebuilt),
            parts,
            "parse(rebuild(parse({:?}))) built {:?}",
            code,
            rebuilt
        );
    })
    .check();
}

/// A rebuilt `proccode` is a fixed point: saving a project again changes nothing, so its
/// procedures never drift between sessions.
#[tear_pbt::test(runs = 200)]
fn a_rebuilt_proccode_is_a_fixed_point() {
    property(proccode(), |_cx, code| {
        let once = rebuild(&parse_proccode(&code));
        let twice = rebuild(&parse_proccode(&once));
        prop_assert_eq!(&twice, &once, "rebuilding {:?} twice differed", code);
    })
    .check();
}

/// Escaping a label leaves one literal label: a user typing `%s` into a block name gets the text
/// `%s`, not an argument slot.
#[tear_pbt::test(runs = 300)]
fn escaping_a_label_never_turns_it_into_arguments() {
    property(label(), |cx, text| {
        let escaped = escape_proccode_label(&text);
        let parts = parse_proccode(&escaped);
        cx.collect(if text.trim().is_empty() {
            "blank"
        } else {
            "label"
        });
        prop_assert!(
            parts.iter().all(|part| matches!(part, ProcPart::Label(_))),
            "escaping {:?} produced {:?}, which parses as {:?}",
            text,
            escaped,
            parts
        );
        match text.trim() {
            "" => prop_assert!(parts.is_empty(), "{:?} must parse to nothing", text),
            wanted => prop_assert_eq!(
                &parts,
                &vec![ProcPart::Label(wanted.to_owned())],
                "escaping {:?} produced {:?}",
                text,
                escaped
            ),
        }
    })
    .check();
}

/// The argument count is what scratch-vm reads out of
/// `procedureCode.match(/%[nbs]/g)` (`scratch-vm/src/engine/runtime.js:2838`), and an escaped
/// `\%s` must not count. Rebuilding must preserve it exactly.
#[tear_pbt::test(runs = 300)]
fn rebuilding_never_changes_the_argument_count() {
    property(proccode(), |_cx, code| {
        let parts = parse_proccode(&code);
        let rebuilt = rebuild(&parts);
        prop_assert_eq!(
            argument_count(&parse_proccode(&rebuilt)),
            argument_count(&parts),
            "{:?} rebuilt as {:?}",
            code,
            rebuilt
        );
    })
    .check();
}

// ---------------------------------------------------------------------------
// 2. `escape` always produces well-formed XML
// ---------------------------------------------------------------------------

/// `escape` output must parse back as element content and decode to the input minus the
/// characters XML cannot carry, so no raw markup ever escapes.
#[tear_pbt::test(runs = 300)]
fn escaped_text_is_always_well_formed_xml() {
    property(label(), |cx, value| {
        let escaped = escape_text(&value);
        let document = format!("<t>{escaped}</t>");
        cx.collect(if escaped.contains('&') {
            "has entity"
        } else {
            "plain"
        });
        let Ok(document) = roxmltree::Document::parse(&document) else {
            prop_assert!(
                false,
                "{:?} escaped to {:?}, which is not XML",
                value,
                escaped
            );
            return;
        };
        prop_assert_eq!(
            document.root_element().text().unwrap_or_default(),
            normalized_text(&value).as_str(),
            "{:?} escaped to {:?}",
            value,
            escaped
        );
    })
    .check();
}

/// The same for attribute values: a quote inside a name must never end the attribute early.
#[tear_pbt::test(runs = 300)]
fn escaped_attributes_cannot_close_the_quote() {
    property(label(), |cx, value| {
        let escaped = escape_text(&value);
        let document = format!("<t a=\"{escaped}\"/>");
        cx.collect(if value.contains('"') || value.contains('\'') {
            "quote"
        } else {
            "no quote"
        });
        let Ok(document) = roxmltree::Document::parse(&document) else {
            prop_assert!(
                false,
                "{:?} escaped to {:?}, which is not XML",
                value,
                escaped
            );
            return;
        };
        prop_assert_eq!(
            document.root_element().attribute("a"),
            Some(normalized_attribute(&value).as_str()),
            "{:?} escaped to {:?}",
            value,
            escaped
        );
    })
    .check();
}

/// Every `&` in the output starts one of the five entities `escape` writes, so the escaped text
/// never contains a bare ampersand that a stricter parser would reject.
#[tear_pbt::test(runs = 200)]
fn escape_never_leaves_a_bare_ampersand() {
    property(label(), |cx, value| {
        let escaped = escape_text(&value);
        cx.collect(if value.contains('&') {
            "has '&'"
        } else {
            "no '&'"
        });
        let mut rest = escaped.as_str();
        while let Some(index) = rest.find('&') {
            rest = &rest[index..];
            let entity = ["&amp;", "&lt;", "&gt;", "&quot;", "&apos;"]
                .into_iter()
                .find(|entity| rest.starts_with(entity));
            prop_assert!(
                entity.is_some(),
                "{:?} escaped to {:?} with a bare '&'",
                value,
                escaped
            );
            let Some(entity) = entity else {
                return;
            };
            rest = &rest[entity.len()..];
        }
    })
    .check();
}

/// `is_valid_xml_char` must agree with the parser exactly: every accepted char is content and
/// every rejected char cannot appear in a document at all. `<` and `&` are skipped because raw
/// markup is rejected for a different reason than character validity.
#[tear_pbt::test(runs = 300)]
fn valid_xml_chars_are_exactly_the_ones_the_parser_accepts() {
    property(r#gen::char(), |cx, ch| {
        assume!(!matches!(ch, '<' | '&'));
        let valid = is_valid_xml_char(ch);
        cx.collect(if valid { "accepted" } else { "rejected" });
        let document = format!("<t>{ch}</t>");
        prop_assert_eq!(
            roxmltree::Document::parse(&document).is_ok(),
            valid,
            "U+{:04X} ({:?})",
            ch as u32,
            ch
        );
    })
    .check();
}

// ---------------------------------------------------------------------------
// 3. Colours
// ---------------------------------------------------------------------------

/// `parse_color` accepts every `#rrggbb` / `#rgb` spelling Scratch writes, including the collapsed
/// form `scratch-blocks/core/field_colour.js:138-149` prints for a value whose digits pair up.
#[tear_pbt::test(runs = 300)]
fn parse_color_accepts_every_scratch_spelling() {
    property(
        r#gen::tuple((
            r#gen::u8_range(0..=255),
            r#gen::u8_range(0..=255),
            r#gen::u8_range(0..=255),
            r#gen::bool(),
        )),
        |cx, (r, g, b, short)| {
            let (text, want) = if short {
                // A one-digit-per-channel value: `#abc` == `#aabbcc`.
                let (r, g, b) = (r & 0xF, g & 0xF, b & 0xF);
                cx.collect("#rgb");
                (
                    format!("#{r:x}{g:x}{b:x}"),
                    [u32::from(r) * 17, u32::from(g) * 17, u32::from(b) * 17],
                )
            } else {
                cx.collect("#rrggbb");
                (
                    format!("#{r:02x}{g:02x}{b:02x}"),
                    [r.into(), g.into(), b.into()],
                )
            };
            let Some(parsed) = parse_color(&text) else {
                prop_assert!(false, "{} must parse", text);
                return;
            };
            let [pr, pg, pb, pa] = parsed.to_srgba_unmultiplied();
            prop_assert_eq!(
                [u32::from(pr), u32::from(pg), u32::from(pb)],
                want,
                "{}",
                text
            );
            prop_assert_eq!(pa, 255, "{} must be opaque", text);
        },
    )
    .check();
}

/// An `#rrggbbaa` value keeps its alpha exactly; `Color32` is premultiplied, so compare the alpha
/// rather than the (lossy at low alpha) straight channels.
#[tear_pbt::test(runs = 200)]
fn parse_color_keeps_the_alpha_of_an_eight_digit_hex() {
    property(
        r#gen::tuple((
            r#gen::u8_range(0..=255),
            r#gen::u8_range(0..=255),
            r#gen::u8_range(0..=255),
            r#gen::u8_range(0..=255),
        )),
        |_cx, (r, g, b, a)| {
            let text = format!("#{r:02x}{g:02x}{b:02x}{a:02x}");
            let Some(parsed) = parse_color(&text) else {
                prop_assert!(false, "{} must parse", text);
                return;
            };
            prop_assert_eq!(parsed.to_srgba_unmultiplied()[3], a, "{}", text);
        },
    )
    .check();
}

/// `parse_color` never panics, only accepts one of the spellings it implements, and every value
/// it accepts prints back in a spelling it accepts again.
#[tear_pbt::test(runs = 400)]
fn parse_color_never_panics_and_only_accepts_real_spellings() {
    property(colour_text(), |cx, text| {
        let parsed = parse_color(&text);
        cx.collect(if parsed.is_some() {
            "colour"
        } else {
            "not a colour"
        });
        let Some(color) = parsed else {
            return;
        };
        // Every spelling `parse_color` implements (`scratch-blocks/core/block.js:853-858`,
        // `field_colour.js:138-149`, the theme `rgba()` values).
        let hex = text.strip_prefix('#');
        let well_formed_hex = hex.is_some_and(|hex| {
            matches!(hex.len(), 3 | 6 | 8) && hex.bytes().all(|byte| byte.is_ascii_hexdigit())
        });
        let rgba = text
            .strip_prefix("rgba(")
            .and_then(|rest| rest.strip_suffix(')'))
            .is_some_and(|body| {
                // `parse::<f32>` accepts `NaN`/`inf` too, and `parse_color` casts them; that is
                // the accepted spelling as far as this parser is concerned.
                let parts: Vec<&str> = body.split(',').map(str::trim).collect();
                parts.len() == 4 && parts.iter().all(|part| part.parse::<f32>().is_ok())
            });
        prop_assert!(
            well_formed_hex || rgba || text == "white" || text == "black",
            "{:?} was accepted but is not one of Scratch's colour spellings",
            text
        );
        let [r, g, b, a] = color.to_srgba_unmultiplied();
        let printed = format!("#{r:02x}{g:02x}{b:02x}{a:02x}");
        prop_assert!(
            parse_color(&printed).is_some(),
            "{:?} parsed to {:?}, which does not print back as a colour",
            text,
            color
        );
    })
    .check();
}

/// `darken` is `goog.color.blend(black, rgb, factor)` (`goog.color.darken`), so it only ever
/// moves each channel toward black, keeps the alpha and is exact at the two factors Scratch
/// derives block colours with (`0.1` and `0.2`, `scratch-blocks/core/block.js:876,882`).
#[tear_pbt::test(runs = 300)]
fn darken_blends_toward_black_and_keeps_alpha() {
    property(
        r#gen::tuple((
            r#gen::u8_range(0..=255),
            r#gen::u8_range(0..=255),
            r#gen::u8_range(0..=255),
            r#gen::constant_from(vec![0.0f32, 0.1, 0.2, 0.5, 1.0]),
        )),
        |cx, (r, g, b, factor)| {
            let color = Color32::from_rgb(r, g, b);
            cx.collect(if factor == 0.0 {
                "no-op"
            } else if factor == 1.0 {
                "black"
            } else if factor == 0.1 {
                "secondary"
            } else {
                "blend"
            });
            let [dr, dg, db, da] = darken(color, factor).to_srgba_unmultiplied();
            prop_assert_eq!(da, 255, "darken must keep the colour opaque");
            for (before, after) in [(r, dr), (g, dg), (b, db)] {
                prop_assert!(
                    after <= before,
                    "channel {} darkened by {} became {}",
                    before,
                    factor,
                    after
                );
            }
            // The exact endpoints of `blend(black, rgb, 0 | 1)`.
            let want = if factor == 0.0 { (r, g, b) } else { (0, 0, 0) };
            if factor == 0.0 || factor == 1.0 {
                prop_assert_eq!((dr, dg, db), want, "factor {}", factor);
            }
        },
    )
    .check();
}

/// A larger factor always darkens at least as much: the derived secondary (`0.1`) and tertiary
/// (`0.2`) colours of the same block stay ordered.
#[tear_pbt::test(runs = 300)]
fn darken_is_monotone_in_the_factor() {
    property(
        r#gen::tuple((
            r#gen::u8_range(0..=255),
            r#gen::u8_range(0..=255),
            r#gen::u8_range(0..=255),
            r#gen::f32_range(0.0..=1.0),
            r#gen::f32_range(0.0..=1.0),
        )),
        |_cx, (r, g, b, a, c)| {
            let (low, high) = if a <= c { (a, c) } else { (c, a) };
            let color = Color32::from_rgb(r, g, b);
            let lighter = darken(color, low).to_srgba_unmultiplied();
            let darker = darken(color, high).to_srgba_unmultiplied();
            for channel in 0..3 {
                prop_assert!(
                    darker[channel] <= lighter[channel],
                    "darken by {} gave {:?}, darken by {} gave {:?}",
                    low,
                    lighter,
                    high,
                    darker
                );
            }
        },
    )
    .check();
}

/// The two derived block colours Scratch computes from a primary never brighten it, and the
/// tertiary is never brighter than the secondary.
#[tear_pbt::test(runs = 200)]
fn derived_colours_never_brighten_the_primary() {
    property(
        r#gen::tuple((
            r#gen::u8_range(0..=255),
            r#gen::u8_range(0..=255),
            r#gen::u8_range(0..=255),
        )),
        |_cx, (r, g, b)| {
            let primary = [r, g, b];
            let secondary = darken(Color32::from_rgb(r, g, b), 0.1).to_srgba_unmultiplied();
            let tertiary = darken(Color32::from_rgb(r, g, b), 0.2).to_srgba_unmultiplied();
            for channel in 0..3 {
                prop_assert!(
                    secondary[channel] <= primary[channel],
                    "secondary {:?} must not be brighter than {:?}",
                    secondary,
                    primary
                );
                prop_assert!(
                    tertiary[channel] <= secondary[channel],
                    "tertiary {:?} must not be brighter than secondary {:?}",
                    tertiary,
                    secondary
                );
            }
        },
    )
    .check();
}

// ---------------------------------------------------------------------------
// 4. Generated toolbox XML
// ---------------------------------------------------------------------------

/// Suffixes of the sprite template's `id="@TARGET@_…"` blocks, in template order
/// (`crates/rw-blocks/data/toolbox-sprite.xml`; `make-toolbox-xml.js:143-294`).
const TARGET_ID_SUFFIXES: [&str; 9] = [
    "_xposition",
    "_yposition",
    "_direction",
    "_switchcostumeto",
    "_costumenumbername",
    "_size",
    "_sound_playuntildone",
    "_sound_play",
    "_volume",
];

/// Build the sprite flyout for a sprite with the given id, whose costume and sound are the given
/// names, with a stage whose last costume is `backdrop`.
fn sprite_toolbox_xml(target: &str, costume: &str, backdrop: &str, sound: &str) -> String {
    let mut state = AppState::default();
    let sprite = Target {
        id: target.to_owned(),
        name: "Sprite1".to_owned(),
        is_stage: false,
        costumes: vec![Costume {
            name: costume.to_owned(),
            ..Costume::default()
        }],
        sounds: vec![Sound {
            name: sound.to_owned(),
            ..Sound::default()
        }],
        ..Target::default()
    };
    let stage = Target {
        id: "stage".to_owned(),
        name: "Stage".to_owned(),
        is_stage: true,
        costumes: vec![Costume {
            name: backdrop.to_owned(),
            ..Costume::default()
        }],
        ..Target::default()
    };
    state.editing_target = Some(sprite.id.clone());
    state.targets = vec![stage, sprite];
    flyout_defaults_xml(&state)
}

/// Costume, backdrop, sound and target-id text is user data: the generated flyout must always be
/// parseable, each name must come back verbatim, and the target-derived block ids must keep the
/// target id intact.
#[tear_pbt::test(runs = 300)]
fn toolbox_xml_is_parseable_for_arbitrary_names() {
    property(
        r#gen::tuple((
            scratch_name(),
            scratch_name(),
            scratch_name(),
            scratch_name(),
        )),
        |cx, (target, costume, backdrop, sound)| {
            let xml = sprite_toolbox_xml(&target, &costume, &backdrop, &sound);
            cx.collect(
                if [&target, &costume, &backdrop, &sound]
                    .iter()
                    .any(|value| value.contains('@'))
                {
                    "contains '@'"
                } else {
                    "plain"
                },
            );
            let Ok(document) = roxmltree::Document::parse(&xml) else {
                prop_assert!(
                    false,
                    "toolbox XML for target {:?}, costume {:?}, backdrop {:?}, sound {:?} is not XML",
                    target,
                    costume,
                    backdrop,
                    sound
                );
                return;
            };
            for node in document
                .descendants()
                .filter(|node| node.has_tag_name("field"))
            {
                let wanted = match node.attribute("name") {
                    Some("COSTUME") => Some(costume.as_str()),
                    Some("BACKDROP") => Some(backdrop.as_str()),
                    Some("SOUND_MENU") => Some(sound.as_str()),
                    _ => None,
                };
                if let Some(wanted) = wanted {
                    let got = node.text().unwrap_or_default();
                    prop_assert_eq!(
                        got, wanted,
                        "a toolbox field must hold the plain name, it held {:?}",
                        got
                    );
                }
            }
            // `make-toolbox-xml.js:143` and friends bake `${targetId}` into the block id.
            let ids: Vec<&str> = document
                .descendants()
                .filter(|node| node.has_tag_name("block"))
                .filter_map(|node| node.attribute("id"))
                .collect();
            for suffix in TARGET_ID_SUFFIXES {
                let wanted = format!("{target}{suffix}");
                prop_assert!(
                    ids.contains(&wanted.as_str()),
                    "toolbox is missing the block id {:?} for target {:?}: {:?}",
                    wanted,
                    target,
                    ids
                );
            }
        },
    )
    .check();
}

/// A name that happens to spell another placeholder must stay literal: Scratch escapes each name
/// and interpolates it once (`make-toolbox-xml.js:780-782`), so a costume called
/// `@SOUND@ kitty` keeps that text instead of taking the sound's name.
#[test]
fn a_name_that_looks_like_a_placeholder_stays_literal() {
    let xml = sprite_toolbox_xml("sprite-1", "@SOUND@ kitty", "backdrop", "meow");
    let document = roxmltree::Document::parse(&xml).expect("the toolbox template is XML");
    let costume = document
        .descendants()
        .find(|node| node.has_tag_name("field") && node.attribute("name") == Some("COSTUME"))
        .and_then(|node| node.text())
        .expect("the looks category has a costume field");
    assert_eq!(costume, "@SOUND@ kitty");

    // The same holds for a target id substituted before the token it spells.
    let xml = sprite_toolbox_xml("@COSTUME@ sprite", "costume", "backdrop", "sound");
    let document = roxmltree::Document::parse(&xml).expect("the toolbox template is XML");
    let ids: Vec<&str> = document
        .descendants()
        .filter(|node| node.has_tag_name("block"))
        .filter_map(|node| node.attribute("id"))
        .filter(|id| id.ends_with("_xposition"))
        .collect();
    assert_eq!(ids, ["@COSTUME@ sprite_xposition"]);
}

/// Substituting ordinary names leaves no `@` behind: every placeholder in the shipped templates
/// is replaced.
#[test]
fn every_template_placeholder_is_replaced() {
    let xml = sprite_toolbox_xml("sprite-1", "costume", "backdrop", "sound");
    assert!(
        !xml.contains('@'),
        "a fully substituted template must not keep a placeholder: {xml}"
    );
}

// ---------------------------------------------------------------------------
// 5. Workspace re-serialization
// ---------------------------------------------------------------------------

/// A workspace whose field text and variable names contain markup must re-serialize to XML that
/// parses back to the same values: this is the XML the editor hands to scratch-vm.
#[tear_pbt::test(runs = 300)]
fn workspace_xml_round_trips_arbitrary_text() {
    property(r#gen::tuple((label(), label())), |cx, (field_text, variable)| {
        let workspace = format!(
            "<xml><variables><variable type=\"\" id=\"v1\">{variable}</variable></variables>\
             <block id=\"a\" type=\"data_setvariableto\">\
             <field name=\"VARIABLE\" id=\"v1\" variabletype=\"\">{variable}</field>\
             <value name=\"VALUE\"><shadow id=\"b\" type=\"text\">\
             <field name=\"TEXT\">{field_text}</field></shadow></value>\
             </block></xml>",
            variable = escape_text(&variable),
            field_text = escape_text(&field_text),
        );
        let Some((xml, ids)) = workspace_xml_roundtrip(&workspace) else {
            prop_assert!(false, "a workspace built from escaped text must parse");
            return;
        };
        cx.collect(match ids.len() {
            0 => "empty",
            1 => "one block",
            _ => "several blocks",
        });
        let Ok(document) = roxmltree::Document::parse(&xml) else {
            prop_assert!(false, "re-serialized workspace is not XML: {}", xml);
            return;
        };
        let text = document
            .descendants()
            .filter(|node| node.has_tag_name("field") && node.attribute("name") == Some("TEXT"))
            .map(|node| node.text().unwrap_or_default())
            .next();
        prop_assert_eq!(
            text.unwrap_or_default(),
            normalized_text(&field_text).as_str(),
            "field text changed through `block_xml`: {}",
            xml
        );
    })
    .check();
}
