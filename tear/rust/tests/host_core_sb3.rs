// SPDX-License-Identifier: GPL-3.0-only
//! Property tests for the `.sb3` archive reader/writer (`rw_host_core::sb3`) and the
//! malicious-project ceilings (`rw_host_core::project_guard`).
//!
//! These run only in CI (`.github/workflows/tear.yml`). `tear/rust` is edition 2024, where `gen`
//! is a reserved keyword, so generator paths are spelled `r#gen::…`.

use std::collections::HashMap;
use std::panic::{AssertUnwindSafe, catch_unwind};

use serde_json::{Value, json};
use tear_pbt::prelude::*;

use rw_host_core::ProjectLimits;
use rw_host_core::project_guard::{
    count_reachable_blocks, duplicate_entry_names, guard_archive, guard_duplicate_entries,
    guard_project_json, guard_sprite_json, is_project_json_name,
};
use rw_host_core::sb3::{Sb3Project, ZipCompression, plan_initial_asset_priority};

// ---------------------------------------------------------------------------
// A minimal ZIP32 writer, so a test can name entries whatever it likes
// (`Sb3Project::to_zip_bytes` always writes `project.json` at the root).
// Stored (method 0) only; the reader accepts it (`extract_entry_limited`).
// ---------------------------------------------------------------------------

/// Standard IEEE CRC-32, as ZIP32 stores it.
fn crc32(data: &[u8]) -> u32 {
    let mut crc = 0xffff_ffffu32;
    for &byte in data {
        crc ^= u32::from(byte);
        for _ in 0..8 {
            let mask = (crc & 1).wrapping_neg();
            crc = (crc >> 1) ^ (0xedb8_8320 & mask);
        }
    }
    !crc
}

fn push_u16(out: &mut Vec<u8>, value: u16) {
    out.extend_from_slice(&value.to_le_bytes());
}

fn push_u32(out: &mut Vec<u8>, value: u32) {
    out.extend_from_slice(&value.to_le_bytes());
}

fn build_zip(entries: &[(&str, &[u8])]) -> Vec<u8> {
    let mut out = Vec::new();
    let mut central = Vec::new();
    for (name, data) in entries {
        let name_bytes = name.as_bytes();
        let offset = out.len() as u32;
        let crc = crc32(data);
        let size = data.len() as u32;

        // Local file header (30 bytes + name + payload), `web/fast-sb3.js:163-201`.
        push_u32(&mut out, 0x0403_4b50);
        push_u16(&mut out, 20);
        push_u16(&mut out, 0x0800); // UTF-8 names, as `to_zip_bytes` writes
        push_u16(&mut out, 0); // method 0 (stored)
        push_u16(&mut out, 0); // mod time
        push_u16(&mut out, 0); // mod date
        push_u32(&mut out, crc);
        push_u32(&mut out, size);
        push_u32(&mut out, size);
        push_u16(&mut out, name_bytes.len() as u16);
        push_u16(&mut out, 0);
        out.extend_from_slice(name_bytes);
        out.extend_from_slice(data);

        // Central directory header (46 bytes + name).
        push_u32(&mut central, 0x0201_4b50);
        push_u16(&mut central, 20);
        push_u16(&mut central, 20);
        push_u16(&mut central, 0x0800);
        push_u16(&mut central, 0);
        push_u16(&mut central, 0);
        push_u16(&mut central, 0);
        push_u32(&mut central, crc);
        push_u32(&mut central, size);
        push_u32(&mut central, size);
        push_u16(&mut central, name_bytes.len() as u16);
        push_u16(&mut central, 0); // extra len
        push_u16(&mut central, 0); // comment len
        push_u16(&mut central, 0); // disk number
        push_u16(&mut central, 0); // internal attrs
        push_u32(&mut central, 0); // external attrs
        push_u32(&mut central, offset);
        central.extend_from_slice(name_bytes);
    }

    let cd_offset = out.len() as u32;
    let cd_size = central.len() as u32;
    out.extend_from_slice(&central);

    // End of central directory (22 bytes, no comment).
    push_u32(&mut out, 0x0605_4b50);
    push_u16(&mut out, 0);
    push_u16(&mut out, 0);
    push_u16(&mut out, entries.len() as u16);
    push_u16(&mut out, entries.len() as u16);
    push_u32(&mut out, cd_size);
    push_u32(&mut out, cd_offset);
    push_u16(&mut out, 0);
    out
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/// A project JSON the guard accepts and the reader round-trips.
const BENIGN: &[u8] = br#"{"targets":[],"meta":{"semver":"3.0.0"}}"#;
/// The same JSON shape with a cyclic script: what a guard must never validate as benign.
const CYCLIC: &[u8] = br#"{"targets":[{"isStage":true,"blocks":{
    "a":{"opcode":"event_whenflagclicked","next":"b","topLevel":true},
    "b":{"opcode":"motion_movesteps","next":"b","topLevel":false}}}]}"#;
const SPRITE: &[u8] = br#"{"isStage":false,"name":"S","blocks":{},"costumes":[],"sounds":[]}"#;

/// Limits small enough that a mutated archive cannot make the reader allocate megabytes
/// (`extract_entry_limited` pre-reserves `min(uncomp_size, max_entry_bytes)`).
fn tight_limits() -> ProjectLimits {
    ProjectLimits {
        max_compressed_bytes: 4096,
        max_uncompressed_total: 8192,
        max_entry_bytes: 4096,
        max_project_json_bytes: 4096,
        max_svg_bytes: 4096,
        max_zip_entries: 8,
        ..ProjectLimits::default()
    }
}

/// Run every public archive entry point on `bytes` and fail the case on any panic.
fn assert_archive_entry_points_never_panic(label: &str, bytes: &[u8], limits: ProjectLimits) {
    let outcome = catch_unwind(AssertUnwindSafe(|| {
        let _ = guard_archive(bytes, limits);
        let _ = Sb3Project::from_zip_bytes_limited(bytes, limits, true);
        let _ = Sb3Project::from_zip_bytes_limited(bytes, limits, false);
        let _ = Sb3Project::extract_project_json_limited(bytes, limits);
        let _ = Sb3Project::sprite_from_zip_bytes_limited(bytes, limits, true);
        let _ = Sb3Project::sprite_from_zip_bytes_limited(bytes, limits, false);
    }));
    prop_assert!(
        outcome.is_ok(),
        "{label}: an archive entry point panicked on {} input bytes",
        bytes.len()
    );
}

// ---------------------------------------------------------------------------
// Properties
// ---------------------------------------------------------------------------

/// Arbitrary bytes are never a panic: every `.sb3`/`.sprite3` entry point returns an error.
#[tear_pbt::test(runs = 300)]
fn arbitrary_bytes_never_panic(bytes: Vec<u8>) {
    assert_archive_entry_points_never_panic("raw", &bytes, tight_limits());
    assert_archive_entry_points_never_panic("raw/default limits", &bytes, ProjectLimits::default());
}

/// Byte mutations of a *valid* archive reach the central-directory, local-header and inflate
/// paths that random bytes never do. They must still only ever produce `Err`.
#[tear_pbt::test(runs = 300)]
fn mutated_archives_never_panic() {
    property(
        r#gen::tuple((
            r#gen::vec(
                r#gen::tuple((r#gen::u8_range(0..=255), r#gen::u8_range(1..=255))),
                0..=6,
            ),
            r#gen::u8_range(0..=255),
        )),
        |_cx, (edits, keep)| {
            let base = build_zip(&[("project.json", BENIGN), ("a.svg", b"<svg/>")]);
            let mut bytes = base.clone();
            for (at, xor) in &edits {
                let index = usize::from(*at) % bytes.len();
                bytes[index] ^= *xor;
            }
            let keep_len = usize::from(keep) % (bytes.len() + 1);
            bytes.truncate(keep_len);
            assert_archive_entry_points_never_panic("mutated", &bytes, tight_limits());
        },
    )
    .check();
}

#[derive(Clone, Debug)]
struct TargetSpec {
    is_stage: bool,
    name: String,
    costumes: Vec<String>,
    sounds: Vec<String>,
    blocks: usize,
    rooted: bool,
    list_items: Vec<String>,
    list_name: String,
}

/// `<32 lowercase hex>.<ext>`: the only shape Scratch writes as an asset file name.
fn asset_name() -> r#gen::Gen<String> {
    r#gen::tuple((
        r#gen::u32_range(0..=u32::MAX),
        r#gen::constant_from(vec!["svg", "png", "wav", "mp3"]),
    ))
    .map(|(digits, ext)| format!("{digits:032x}.{ext}"))
}

fn asset_bytes(name: &str) -> Vec<u8> {
    if name.ends_with(".svg") {
        b"<svg/>".to_vec()
    } else {
        b"data".to_vec()
    }
}

fn target_spec() -> r#gen::Gen<TargetSpec> {
    r#gen::tuple((
        r#gen::bool(),
        r#gen::constant_from(vec!["Stage", "Sprite1", "\u{732b}", ""]),
        r#gen::vec(asset_name(), 0..=2),
        r#gen::vec(asset_name(), 0..=1),
        r#gen::usize_range(0..=4),
        r#gen::bool(),
        r#gen::vec(
            r#gen::constant_from(vec!["a", "", "x y", "200000"]).map(str::to_owned),
            0..=2,
        ),
        r#gen::constant_from(vec!["list1", "list2", ""]),
    ))
    .map(
        |(is_stage, name, costumes, sounds, blocks, rooted, list_items, list_name)| TargetSpec {
            is_stage,
            name: name.to_owned(),
            costumes,
            sounds,
            blocks,
            rooted,
            list_items,
            list_name: list_name.to_owned(),
        },
    )
}

/// Render specs as a Scratch 3 `project.json` plus its asset payloads.
fn render_project(specs: &[TargetSpec]) -> (Value, HashMap<String, Vec<u8>>) {
    let mut targets = Vec::with_capacity(specs.len());
    let mut assets: HashMap<String, Vec<u8>> = HashMap::new();

    for spec in specs {
        let mut blocks = serde_json::Map::new();
        for index in 0..spec.blocks {
            let next = if index + 1 < spec.blocks {
                Value::String(format!("b{}", index + 1))
            } else {
                Value::Null
            };
            blocks.insert(
                format!("b{index}"),
                json!({
                    "opcode": "motion_movesteps",
                    "next": next,
                    "parent": Value::Null,
                    "inputs": {},
                    "fields": {},
                    "shadow": false,
                    "topLevel": index == 0 && spec.rooted,
                }),
            );
        }

        let costume_json: Vec<Value> = spec
            .costumes
            .iter()
            .enumerate()
            .map(|(index, name)| {
                let (asset_id, format) = name.split_once('.').expect("asset names keep a dot");
                json!({
                    "name": format!("costume{index}"),
                    "assetId": asset_id,
                    "dataFormat": format,
                    "md5ext": name,
                })
            })
            .collect();
        let sound_json: Vec<Value> = spec
            .sounds
            .iter()
            .enumerate()
            .map(|(index, name)| {
                let (asset_id, format) = name.split_once('.').expect("asset names keep a dot");
                json!({
                    "name": format!("sound{index}"),
                    "assetId": asset_id,
                    "dataFormat": format,
                    "md5ext": name,
                })
            })
            .collect();

        let mut lists = serde_json::Map::new();
        if !spec.list_items.is_empty() {
            lists.insert(
                spec.list_name.clone(),
                json!([spec.list_name.clone(), spec.list_items.clone()]),
            );
        }

        for name in spec.costumes.iter().chain(spec.sounds.iter()) {
            assets
                .entry(name.clone())
                .or_insert_with(|| asset_bytes(name));
        }

        targets.push(json!({
            "isStage": spec.is_stage,
            "name": spec.name,
            "variables": {},
            "lists": Value::Object(lists),
            "blocks": Value::Object(blocks),
            "comments": {},
            "currentCostume": 0,
            "costumes": costume_json,
            "sounds": sound_json,
            "volume": 100,
            "layerOrder": 0,
        }));
    }

    (
        json!({
            "targets": targets,
            "monitors": [],
            "extensions": [],
            "meta": {"semver": "3.0.0", "vm": "0.2.0"},
        }),
        assets,
    )
}

fn project_spec() -> r#gen::Gen<Vec<TargetSpec>> {
    r#gen::vec(target_spec(), 0..=3)
}

/// `to_zip_bytes` → `from_zip_bytes` is the identity, in both compression modes, and the
/// writer is deterministic.
#[tear_pbt::test(runs = 120)]
fn written_archives_read_back_unchanged() {
    property(project_spec(), |cx, specs| {
        cx.collect(if specs.is_empty() { "no targets" } else { "targets" });
        let (project_json, assets) = render_project(&specs);
        let project = Sb3Project::new(project_json, assets);

        let deflated = project.to_zip_bytes().expect("an in-limit project must deflate");
        prop_assert_eq!(
            &project.to_zip_bytes().expect("repeat write"),
            &deflated,
            "to_zip_bytes must be deterministic"
        );

        prop_assert_eq!(
            Sb3Project::from_zip_bytes(&deflated).expect("own archive must read"),
            project.clone()
        );
        prop_assert_eq!(
            Sb3Project::from_zip_bytes_limited(&deflated, ProjectLimits::default(), true)
                .expect("an in-limit project must pass the editor guard"),
            project.clone()
        );
        prop_assert_eq!(
            Sb3Project::extract_project_json(&deflated).expect("fast project.json extract"),
            project.project_json.clone()
        );

        let stored = project
            .to_zip_bytes_with_compression(ZipCompression::Stored)
            .expect("an in-limit project must store");
        prop_assert_eq!(
            Sb3Project::from_zip_bytes(&stored).expect("stored archive must read"),
            project
        );
    })
    .check();
}

/// The ceilings only ever remove acceptance: deleting a target, a block or an asset from an
/// accepted project can never make it rejected (and never panics).
#[tear_pbt::test(runs = 120)]
fn guard_ceilings_are_monotone_under_removal() {
    property(project_spec(), |cx, specs| {
        let limits = ProjectLimits::default();
        let (project_json, assets) = render_project(&specs);
        cx.collect(match project_json["targets"].as_array().map(Vec::len) {
            Some(0) => "no targets",
            _ => "targets",
        });
        prop_assert!(
            guard_project_json(&project_json, limits, true).is_ok(),
            "the generated project must be inside the default ceilings"
        );

        let targets = project_json["targets"]
            .as_array()
            .expect("render_project always writes targets")
            .clone();

        // Removing a target.
        for skip in 0..targets.len() {
            let mut fewer = targets.clone();
            fewer.remove(skip);
            let mut project = project_json.clone();
            project["targets"] = Value::Array(fewer);
            prop_assert!(
                guard_project_json(&project, limits, true).is_ok(),
                "removing target {skip} must not make the project invalid"
            );
            let archive = Sb3Project::new(project, assets.clone())
                .to_zip_bytes()
                .expect("write");
            prop_assert!(
                Sb3Project::from_zip_bytes_limited(&archive, limits, true).is_ok(),
                "the archive without target {skip} must still load"
            );
        }

        // Removing one block record and one costume from the first target that has them.
        if let Some(index) = targets.iter().position(|target| {
            target["blocks"]
                .as_object()
                .is_some_and(|blocks| !blocks.is_empty())
        }) {
            let mut project = project_json.clone();
            let last = project["targets"][index]["blocks"]
                .as_object()
                .and_then(|blocks| blocks.keys().next_back().cloned())
                .expect("a non-empty block map");
            project["targets"][index]["blocks"]
                .as_object_mut()
                .expect("object")
                .remove(&last);
            prop_assert!(
                guard_project_json(&project, limits, true).is_ok(),
                "removing block '{last}' must not make the project invalid"
            );
        }
        if let Some(index) = targets.iter().position(|target| {
            target["costumes"]
                .as_array()
                .is_some_and(|costumes| !costumes.is_empty())
        }) {
            let mut project = project_json.clone();
            project["targets"][index]["costumes"]
                .as_array_mut()
                .expect("array")
                .pop();
            prop_assert!(
                guard_project_json(&project, limits, true).is_ok(),
                "removing a costume must not make the project invalid"
            );
        }
    })
    .check();
}

/// Entry names an archive may be keyed under, including the leading-slash spellings the
/// reference `project.json` regex (`web/project-guard.js:141`) accepts.
fn name_part() -> r#gen::Gen<String> {
    r#gen::constant_from(vec![
        "project.json",
        "/project.json",
        "dir/project.json",
        "x/project.json",
        "a/b/project.json",
        "//project.json",
        "PROJECT.JSON",
        "project.json.bak",
        "a.svg",
    ])
    .map(str::to_owned)
}

/// Bug #37, generalized: when two entries both *select* as `project.json` for a reader, the
/// archive must be refused, because one reader sees the file the guard checked and the other
/// sees the attacker's copy. Selection is measured, not assumed: an entry selects if a
/// one-entry archive holding it yields a `project.json`.
#[tear_pbt::test(runs = 200)]
fn the_duplicate_guard_covers_every_project_json_candidate() {
    property(
        r#gen::tuple((name_part(), name_part())),
        |cx, (first, second)| {
            let selects_first = Sb3Project::extract_project_json(&build_zip(&[(&first, CYCLIC)])).is_ok();
            let selects_second =
                Sb3Project::extract_project_json(&build_zip(&[(&second, BENIGN)])).is_ok();
            cx.collect(match (selects_first, selects_second) {
                (true, true) => "both select",
                (true, false) | (false, true) => "one selects",
                (false, false) => "neither selects",
            });
            assume!(selects_first && selects_second);

            let both = build_zip(&[(&first, CYCLIC), (&second, BENIGN)]);
            let outcome = Sb3Project::extract_project_json(&both);
            prop_assert!(
                outcome.is_err(),
                "both '{first}' and '{second}' read as project.json, so the guard must refuse the \
                 archive instead of validating one while a reader opens the other; got {:?}",
                outcome.map(|value| value.to_string())
            );
        },
    )
    .example(("/project.json".to_owned(), "project.json".to_owned()))
    .check();
}

/// The duplicate guard must recognise every name the reader selects as `project.json`; a name
/// the reader accepts but the guard does not recognise is an unguarded second candidate.
#[tear_pbt::test(runs = 120)]
fn every_selected_project_json_is_a_guarded_name() {
    property(name_part(), |_cx, name| {
        let archive = build_zip(&[(&name, BENIGN)]);
        if Sb3Project::extract_project_json(&archive).is_ok() {
            prop_assert!(
                is_project_json_name(&name),
                "the reader selects '{name}' as project.json, so \
                 guard_duplicate_entries/is_project_json_name must count it too"
            );
        }
    })
    .example("/project.json".to_owned())
    .check();
}

/// The same #37 rule for `.sprite3` uploads: an entry the reader selects as `sprite.json` must
/// never share the archive with a second `sprite.json` candidate.
#[tear_pbt::test(runs = 120)]
fn a_selected_sprite_json_never_gains_a_second_candidate() {
    property(name_part(), |_cx, name| {
        let sprite_name = name.replace("project", "sprite");
        let limits = ProjectLimits::default();
        let single = Sb3Project::sprite_from_zip_bytes_limited(
            &build_zip(&[(&sprite_name, SPRITE)]),
            limits,
            true,
        );
        assume!(single.is_ok());

        let shadowed = build_zip(&[(&sprite_name, SPRITE), ("sprite.json", SPRITE)]);
        let both = Sb3Project::sprite_from_zip_bytes_limited(&shadowed, limits, true);
        prop_assert!(
            both.is_err(),
            "'{sprite_name}' reads as sprite.json, so adding 'sprite.json' must be refused; got {:?}",
            both.map(|project| project.project_json.to_string())
        );
    })
    .example("nested/sprite.json".to_owned())
    .check();
}

/// `guard_duplicate_entries` refuses exactly the name lists with a repeated name (compared
/// case-insensitively, like `JSZip`, `web/project-guard.js:160-172`) or a second
/// `project.json`, and always explains itself.
#[tear_pbt::test(runs = 200)]
fn duplicate_entry_guard_matches_its_duplicate_list() {
    property(r#gen::vec(name_part(), 0..=4), |cx, names| {
        let duplicates = duplicate_entry_names(names.iter().map(String::as_str));
        let project_jsons = names
            .iter()
            .filter(|name| is_project_json_name(name))
            .count();
        cx.collect(match (duplicates.is_empty(), project_jsons) {
            (true, 0) => "no project.json",
            (true, 1) => "one project.json",
            (false, _) => "repeated name",
            _ => "two project.json",
        });
        let result = guard_duplicate_entries(names.iter().map(String::as_str));
        let expected_ok = duplicates.is_empty() && project_jsons <= 1;
        match result {
            Ok(()) => prop_assert!(
                expected_ok,
                "accepted {names:?} (duplicates {duplicates:?}, {project_jsons} project.json)"
            ),
            Err(err) => {
                prop_assert!(!expected_ok, "refused {names:?}: {}", err.message());
                prop_assert!(!err.message().is_empty(), "a rejection must carry a message");
            }
        }
    })
    .check();
}

/// One `operator_add` reporter nested `depth` times, optionally with `[1, [4, "0"]]` at the
/// leaf, which scratch-vm's `deserializeInputDesc` hydrates into one more shadow block
/// (`sb3.js:787-929`).
fn nested_operator_add(depth: usize, leaf_literal: bool) -> serde_json::Map<String, Value> {
    let mut blocks = serde_json::Map::new();
    for index in 0..=depth {
        let inputs = if index < depth {
            json!({"NUM1": [2, format!("n{}", index + 1)]})
        } else if leaf_literal {
            json!({"NUM1": [1, [4, "0"]]})
        } else {
            json!({})
        };
        blocks.insert(
            format!("n{index}"),
            json!({
                "opcode": "operator_add",
                "next": Value::Null,
                "topLevel": index == 0,
                "inputs": inputs,
            }),
        );
    }
    blocks
}

/// The nesting ceiling counts every level scratch-vm hydrates, including the shadow a numeric
/// literal becomes, and is exact at the boundary.
#[tear_pbt::test(runs = 120)]
fn the_input_depth_cap_counts_every_hydrated_level() {
    property(
        r#gen::tuple((
            r#gen::constant_from(vec![0usize, 1, 2, 250, 498, 499, 500, 501, 502]),
            r#gen::bool(),
        )),
        |cx, (depth, leaf_literal)| {
            cx.collect(if leaf_literal { "literal leaf" } else { "no literal" });
            let limits = ProjectLimits::default();
            let blocks = nested_operator_add(depth, leaf_literal);
            let result = count_reachable_blocks(&blocks, limits);
            // `n0` is depth 0, so `n{depth}` is `depth` levels down; a numeric literal at the
            // leaf makes one more block at `depth + 1`.
            let expected_reject = depth + usize::from(leaf_literal) > limits.max_input_depth;
            prop_assert_eq!(
                result.is_err(),
                expected_reject,
                "depth={} literal={}",
                depth,
                leaf_literal
            );
        },
    )
    .check();
}

fn json_key() -> r#gen::Gen<String> {
    r#gen::constant_from(vec![
        "targets",
        "blocks",
        "inputs",
        "next",
        "topLevel",
        "costumes",
        "sounds",
        "lists",
        "currentCostume",
        "md5ext",
        "isStage",
        "name",
        "variables",
        "opcode",
        "shadow",
        "parent",
        "fields",
        "SUBSTACK",
        "NUM1",
    ])
    .map(str::to_owned)
}

fn json_leaf() -> r#gen::Gen<Value> {
    r#gen::one_of(vec![
        r#gen::constant(Value::Null),
        r#gen::bool().map(Value::from),
        r#gen::i64_range(-4..=13).map(Value::from),
        r#gen::constant_from(vec![
            json!(4),
            json!(4.0),
            json!(4.5),
            json!(-1),
            json!(0),
            json!(500),
            json!(u64::MAX),
            json!(u64::MAX as f64),
            json!(1e308),
            json!(""),
            json!("project.json"),
            json!("/project.json"),
            json!("sprite.json"),
            json!("a.svg"),
        ]),
    ])
}

fn json_value() -> r#gen::Gen<Value> {
    r#gen::recursive_with_depth(json_leaf(), 3, |inner| {
        r#gen::one_of(vec![
            r#gen::vec(inner.clone(), 0..=3).map(Value::Array),
            r#gen::vec(r#gen::tuple((json_key(), inner)), 0..=3)
                .map(|pairs| Value::Object(pairs.into_iter().collect())),
        ])
    })
}

/// Arbitrary `project.json`-shaped JSON — including huge numbers, decimal descriptor kinds and
/// nested containers — never panics a guard or the writer.
#[tear_pbt::test(runs = 200)]
fn arbitrary_project_json_never_panics() {
    property(json_value(), |cx, value| {
        cx.collect(match &value {
            Value::Object(_) => "object",
            Value::Array(_) => "array",
            _ => "scalar",
        });
        let limits = ProjectLimits::default();
        let shown = value.to_string();
        let outcome = catch_unwind(AssertUnwindSafe(|| {
            let _ = guard_project_json(&value, limits, true);
            let _ = guard_project_json(&value, limits, false);
            let _ = guard_sprite_json(&value, limits, true);
            let _ = plan_initial_asset_priority(&value);
            if let Some(blocks) = value.get("blocks").and_then(Value::as_object) {
                let _ = count_reachable_blocks(blocks, limits);
            }
            let _ = Sb3Project::new(value.clone(), HashMap::new()).to_zip_bytes();
        }));
        prop_assert!(outcome.is_ok(), "a guard panicked on {shown}");
    })
    .check();
}
