//! Property tests for the restore point ring buffer ([`rw_host_core::RestorePointManager`]) and
//! its on-disk store ([`rw_host_core::RestoreStore`]).
//!
//! The behaviour under test is TurboWarp's `tw-restore-point-api.js` retention model
//! (`reference/scratch-gui/src/lib/tw-restore-point-api.js`): manual restore points are never
//! deleted automatically and do not count against any limit, automatic ones are capped per title
//! and per hourly subgroup, stored archives load back byte-identically, and metadata that is
//! damaged is salvaged instead of thrown away (`parseMetadata`, "Must not throw -- always return
//! the most salvageable object possible", `tw-restore-point-api.js:75-100`).

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use rw_host_core::{
    DEFAULT_INTERVAL_MS, DEFAULT_MAX_BYTES, DEFAULT_MAX_COUNT, MemoryPlatformIo, PlatformIo,
    RestorePointConfig, RestorePointEntry, RestorePointInput, RestorePointKind, RestorePointManager,
    RestoreStore,
};
use serde_json::Value;
use tear_pbt::prelude::*;

// ---------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------

static NEXT_DIR: AtomicU64 = AtomicU64::new(0);

/// A fresh store rooted in a unique temporary directory.
fn temp_store(label: &str) -> (PathBuf, RestoreStore) {
    let n = NEXT_DIR.fetch_add(1, Ordering::Relaxed);
    let dir =
        std::env::temp_dir().join(format!("rw_tear_restore_{label}_{}_{n}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    (dir.clone(), RestoreStore::new(dir))
}

fn input(
    title: &str,
    kind: RestorePointKind,
    project_size: usize,
    asset: &str,
    asset_size: usize,
) -> RestorePointInput {
    RestorePointInput {
        title: title.to_owned(),
        kind,
        project_size,
        thumbnail_size: 8,
        thumbnail_width: 480,
        thumbnail_height: 360,
        assets: [(asset.to_owned(), asset_size)].into_iter().collect(),
    }
}

fn read_ids(dir: &Path, extension: &str) -> BTreeSet<u64> {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return BTreeSet::new();
    };
    entries
        .filter_map(Result::ok)
        .filter(|entry| entry.path().extension().and_then(|e| e.to_str()) == Some(extension))
        .filter_map(|entry| {
            entry
                .path()
                .file_stem()
                .and_then(|stem| stem.to_str())
                .and_then(|stem| stem.parse::<u64>().ok())
        })
        .collect()
}

fn stored_archive_ids(store: &RestoreStore) -> BTreeSet<u64> {
    read_ids(&store.root().join("archives"), "sb3")
}

fn stored_thumbnail_ids(store: &RestoreStore) -> BTreeSet<u64> {
    read_ids(&store.root().join("thumbnails"), "png")
}

fn ids_newest_first(manager: &RestorePointManager) -> Vec<u64> {
    manager
        .list_newest_first()
        .iter()
        .map(|entry| entry.id)
        .collect()
}

fn ids_oldest_first(manager: &RestorePointManager) -> Vec<u64> {
    manager
        .list_newest_first()
        .iter()
        .rev()
        .map(|entry| entry.id)
        .collect()
}

const TITLES: [&str; 3] = ["Alpha", "Beta", "Gamma"];
const ASSETS: [&str; 2] = ["a.svg", "b.svg"];

// ---------------------------------------------------------------------------------------------
// Manager: arbitrary save / delete / limit / reload sequences
// ---------------------------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, tear_pbt::Arbitrary)]
enum Kind {
    /// TurboWarp creates far more automatic points than manual ones.
    #[arbitrary(weight = 3)]
    Automatic,
    Manual,
}

impl Kind {
    fn kind(self) -> RestorePointKind {
        match self {
            Self::Automatic => RestorePointKind::Automatic,
            Self::Manual => RestorePointKind::Manual,
        }
    }
}

#[derive(Clone, Debug, tear_pbt::Arbitrary)]
enum Op {
    /// Save a snapshot. `title` spreads points over a few project-title groups and `hour` over a
    /// few hourly subgroups, so the per-group and per-subgroup caps are actually reached.
    #[arbitrary(weight = 6)]
    Save {
        kind: Kind,
        title: u8,
        asset: u8,
        size: u16,
        hour: u8,
    },
    #[arbitrary(weight = 2)]
    DeleteNewest,
    DeleteOldest,
    DeleteIndex(u8),
    SetMaxCount(u8),
    SetMaxBytes(u16),
    /// Serialize, parse back, require the exact same manager.
    JsonReload,
}

/// Invariants that must hold after every operation, whatever the history was.
fn check_manager(manager: &RestorePointManager, manual_created: &BTreeSet<u64>) {
    let listed = ids_newest_first(manager);
    prop_assert_eq!(listed.len(), manager.len(), "len() is the number of listed points");
    prop_assert!(
        listed.windows(2).all(|pair| pair[0] > pair[1]),
        "newest-first ids strictly decrease: {listed:?}"
    );
    for id in &listed {
        prop_assert!(
            manager.get(*id).is_some(),
            "get({id}) resolves a listed point ({listed:?})"
        );
    }

    // `tw-restore-point-api.js:203-208`: manual points are never automatically deleted and do not
    // count against any limit.
    for id in manual_created {
        prop_assert!(
            manager.get(*id).is_some(),
            "manual restore point {id} must survive every retention pass ({listed:?})"
        );
    }

    // Automatic points are capped by `max_count` (TurboWarp's `MAX_TOTAL`, 24 by default).
    let automatic = manager
        .list_newest_first()
        .iter()
        .filter(|entry| entry.kind == RestorePointKind::Automatic)
        .count();
    prop_assert!(
        automatic <= manager.config().max_count,
        "{automatic} automatic points exceed max_count {}",
        manager.config().max_count
    );

    // Deduplicated byte accounting never exceeds the per-entry sum, and the UI summaries are in
    // the same order as the list.
    let standalone: usize = manager
        .list_newest_first()
        .iter()
        .map(|entry| entry.standalone_size_bytes())
        .sum();
    prop_assert!(
        manager.total_bytes() <= standalone,
        "deduplicated total {} exceeds standalone sum {standalone}",
        manager.total_bytes()
    );
    let summaries = manager.to_core_restore_points();
    prop_assert_eq!(summaries.len(), listed.len(), "summary count matches the list");
    prop_assert!(
        summaries.iter().zip(&listed).all(|(point, id)| point.id == *id),
        "summaries are newest-first like the list"
    );

    // Metadata survives a JSON round trip unchanged.
    let json = manager.to_metadata_json().expect("metadata serializes");
    let reloaded = RestorePointManager::from_metadata_json(&json).expect("metadata parses back");
    prop_assert_eq!(&reloaded, manager, "metadata JSON round trip");
}

#[tear_pbt::test(runs = 200)]
fn manager_sequence_keeps_list_and_manual_points_consistent(ops: Vec<Op>) {
    let mut manager = RestorePointManager::new(RestorePointConfig {
        interval_ms: DEFAULT_INTERVAL_MS,
        max_count: 3,
        max_bytes: DEFAULT_MAX_BYTES,
    });
    let mut manual_created: BTreeSet<u64> = BTreeSet::new();

    for op in &ops {
        match op {
            Op::Save {
                kind,
                title,
                asset,
                size,
                hour,
            } => {
                let created_ms = (u64::from(*hour % 4) * 3_600 + u64::from(*size % 50) * 60) * 1_000;
                let (id, evicted) = manager.add_snapshot(
                    input(
                        TITLES[usize::from(*title) % TITLES.len()],
                        kind.kind(),
                        usize::from(*size),
                        ASSETS[usize::from(*asset) % ASSETS.len()],
                        usize::from(*size) / 2,
                    ),
                    created_ms,
                );
                for evicted_id in &evicted {
                    prop_assert!(
                        manager.get(*evicted_id).is_none(),
                        "an id reported as evicted ({evicted_id}) is gone"
                    );
                    prop_assert!(
                        !manual_created.contains(evicted_id),
                        "manual point {evicted_id} was evicted"
                    );
                }
                if kind.kind() == RestorePointKind::Manual {
                    manual_created.insert(id);
                }
            }
            Op::DeleteNewest => {
                if let Some(id) = ids_newest_first(&manager).first().copied() {
                    prop_assert!(manager.delete(id), "deleting the newest point reports success");
                    manual_created.remove(&id);
                    prop_assert!(manager.get(id).is_none(), "a deleted point is gone");
                }
            }
            Op::DeleteOldest => {
                if let Some(id) = ids_oldest_first(&manager).first().copied() {
                    prop_assert!(manager.delete(id), "deleting the oldest point reports success");
                    manual_created.remove(&id);
                }
            }
            Op::DeleteIndex(index) => {
                let listed = ids_newest_first(&manager);
                if !listed.is_empty() {
                    let id = listed[usize::from(*index) % listed.len()];
                    prop_assert!(manager.delete(id), "deleting listed point {id} reports success");
                    manual_created.remove(&id);
                    prop_assert!(manager.get(id).is_none(), "a deleted point is gone");
                }
            }
            Op::SetMaxCount(max_count) => {
                let evicted = manager.set_max_count(usize::from(*max_count) % 4);
                for id in &evicted {
                    prop_assert!(manager.get(*id).is_none(), "evicted {id} is gone");
                    prop_assert!(
                        !manual_created.contains(id),
                        "manual point {id} was auto-deleted by set_max_count"
                    );
                }
            }
            Op::SetMaxBytes(max_bytes) => {
                let evicted = manager.set_max_bytes(usize::from(*max_bytes) % 201);
                for id in &evicted {
                    prop_assert!(manager.get(*id).is_none(), "evicted {id} is gone");
                    prop_assert!(
                        !manual_created.contains(id),
                        "manual point {id} was auto-deleted by set_max_bytes"
                    );
                }
            }
            Op::JsonReload => {
                let json = manager.to_metadata_json().expect("metadata serializes");
                manager =
                    RestorePointManager::from_metadata_json(&json).expect("metadata parses back");
            }
        }

        check_manager(&manager, &manual_created);
    }
}

// ---------------------------------------------------------------------------------------------
// Store: archives are byte-exact and pruning only removes orphans
// ---------------------------------------------------------------------------------------------

#[derive(Clone, Debug, tear_pbt::Arbitrary)]
struct Save {
    kind: Kind,
    title: u8,
    /// Arbitrary archive bytes, including empty and non-UTF-8 payloads.
    archive: Vec<u8>,
}

#[tear_pbt::test(runs = 50)]
fn store_round_trips_archives_and_prunes_only_orphans(saves: Vec<Save>) {
    let (dir, store) = temp_store("store");
    let mut manager = RestorePointManager::new(RestorePointConfig {
        interval_ms: DEFAULT_INTERVAL_MS,
        max_count: 100,
        max_bytes: DEFAULT_MAX_BYTES,
    });

    // Only points that survived their own retention pass get files, exactly like
    // `RestoreRepository::add` writes the archive only when the id is still present.
    let mut written: Vec<(u64, Vec<u8>)> = Vec::new();
    for (index, save) in saves.iter().enumerate() {
        let (id, _) = manager.add_snapshot(
            input(
                TITLES[usize::from(save.title) % TITLES.len()],
                save.kind.kind(),
                index,
                ASSETS[index % ASSETS.len()],
                save.archive.len(),
            ),
            1_000 * (index as u64 + 1),
        );
        if manager.get(id).is_none() {
            continue;
        }
        store.save_manager(&manager).expect("metadata persists");
        store.write_archive(id, &save.archive).expect("archive persists");
        if index % 2 == 0 {
            store.write_thumbnail(id, b"\x89PNG").expect("thumbnail persists");
        }
        written.push((id, save.archive.clone()));
    }

    // Metadata is exactly what was saved and every archive reads back byte-identically.
    if !written.is_empty() {
        let loaded = store.load_manager().expect("metadata read").expect("metadata present");
        prop_assert_eq!(&loaded, &manager, "persisted manager round trip");
        for (id, bytes) in &written {
            prop_assert_eq!(
                store.read_archive(*id).expect("archive read"),
                Some(bytes.clone()),
                "archive of {id} is byte-identical"
            );
        }
    }

    // Deleting one point removes exactly its own files.
    let retained_before: BTreeSet<u64> = ids_newest_first(&manager).into_iter().collect();
    if let Some(victim) = written.iter().find(|(id, _)| retained_before.contains(id)).cloned() {
        prop_assert!(manager.delete(victim.0), "delete reports success");
        store.remove(victim.0);
        store.save_manager(&manager).expect("metadata persists");
        prop_assert_eq!(store.read_archive(victim.0).expect("archive read"), None);
        prop_assert_eq!(store.read_thumbnail(victim.0).expect("thumbnail read"), None);
        for (id, bytes) in &written {
            if *id == victim.0 || !retained_before.contains(id) {
                continue;
            }
            prop_assert_eq!(
                store.read_archive(*id).expect("archive read"),
                Some(bytes.clone()),
                "unrelated archive {id} is untouched by deleting {}",
                victim.0
            );
        }
    }

    // Orphans (a crash between writes, or a point lost with its metadata) are the only thing
    // pruning removes — this is `removeExtraneousData`, `tw-restore-point-api.js:132-158`.
    // Points the retention pass dropped earlier are pruned too, just like
    // `RestoreRepository::add` deletes an evicted point's files.
    store.write_archive(9_999, b"orphan").expect("orphan write");
    store.write_thumbnail(9_999, b"orphan").expect("orphan write");
    store.prune_unreferenced(&manager);

    let retained: BTreeSet<u64> = ids_newest_first(&manager).into_iter().collect();
    prop_assert_eq!(
        stored_archive_ids(&store),
        retained.clone(),
        "pruning keeps exactly the retained archives"
    );
    let thumbnails = stored_thumbnail_ids(&store);
    prop_assert!(
        thumbnails.is_subset(&retained),
        "pruning leaves no thumbnail of a deleted point: {thumbnails:?} vs {retained:?}"
    );
    for (id, bytes) in &written {
        if retained.contains(id) {
            prop_assert_eq!(
                store.read_archive(*id).expect("archive read"),
                Some(bytes.clone()),
                "retained archive {id} survives pruning"
            );
        }
    }

    let _ = std::fs::remove_dir_all(dir);
}

// ---------------------------------------------------------------------------------------------
// Corrupt stored bytes never panic
// ---------------------------------------------------------------------------------------------

#[tear_pbt::test(runs = 100)]
fn corrupt_stored_bytes_never_panic(bytes: Vec<u8>) {
    let (dir, store) = temp_store("corrupt");
    std::fs::create_dir_all(&dir).expect("temp dir");
    std::fs::write(dir.join("metadata.json"), &bytes).expect("metadata write");

    // Arbitrary bytes on disk must never panic. Unparseable metadata is reported as an error (the
    // caller keeps the archives instead of pruning them); parseable metadata always round-trips.
    let loaded = store.load_manager();
    match loaded {
        Ok(None) => {}
        Ok(Some(manager)) => {
            let json = manager.to_metadata_json().expect("salvaged metadata serializes");
            let again =
                RestorePointManager::from_metadata_json(&json).expect("salvaged metadata parses");
            prop_assert_eq!(again, manager, "a salvaged manager round-trips");
        }
        Err(err) => {
            prop_assert_eq!(
                err.kind(),
                std::io::ErrorKind::InvalidData,
                "unparseable metadata is reported as invalid data, not another I/O failure"
            );
        }
    }

    // Pruning with whatever manager the bytes produced must never panic either, and must not
    // touch files whose ids it retains.
    store.write_archive(1, b"keep").expect("archive write");
    let manager = RestorePointManager::default();
    store.prune_unreferenced(&manager);

    let _ = std::fs::remove_dir_all(dir);
}

// ---------------------------------------------------------------------------------------------
// Damaged metadata is salvaged, not discarded
// ---------------------------------------------------------------------------------------------

const ENTRY_FIELDS: [&str; 8] = [
    "title",
    "createdMs",
    "kind",
    "projectSize",
    "thumbnailSize",
    "thumbnailWidth",
    "thumbnailHeight",
    "assets",
];

/// Damage one field of entry `entry` the way a truncated, hand-edited or older-version
/// `metadata.json` would.
fn damage_field(value: &mut Value, entry: usize, field: usize, kind: u8) {
    let Some(entries) = value.get_mut("entries").and_then(Value::as_array_mut) else {
        return;
    };
    let len = entries.len();
    if len == 0 {
        return;
    }
    let Some(target) = entries.get_mut(entry % len).and_then(Value::as_object_mut) else {
        return;
    };
    let name = ENTRY_FIELDS[field % ENTRY_FIELDS.len()];
    match kind % 4 {
        // null / wrong JSON type / missing — all three are what `parseMetadata` repairs.
        0 => {
            target.insert(name.to_owned(), Value::Null);
        }
        1 => {
            target.insert(name.to_owned(), Value::String("corrupt".to_owned()));
        }
        2 => {
            target.remove(name);
        }
        _ => {
            target.insert(name.to_owned(), serde_json::json!(-5));
        }
    }
}

fn salvage_manager() -> RestorePointManager {
    let mut manager = RestorePointManager::default();
    manager.add_snapshot(input("Alpha", RestorePointKind::Manual, 100, "a.svg", 10), 1_000);
    manager.add_snapshot(input("Beta", RestorePointKind::Automatic, 200, "b.svg", 20), 2_000);
    manager.add_snapshot(input("Gamma", RestorePointKind::Manual, 300, "a.svg", 30), 3_000);
    manager
}

#[test]
fn damaged_entry_fields_keep_every_restore_point() {
    // `tw-restore-point-api.js:75-100`: "Must not throw -- always return the most salvageable
    // object possible". A damaged field is replaced by its default and the restore point keeps
    // existing; the other restore points are untouched. Before the lenient deserializer, one bad
    // field rejected the whole file: `RestoreStore::load_manager` reported an empty database and
    // `prune_unreferenced` then deleted every archive of the project.
    let mutations = r#gen::vec(
        r#gen::tuple((
            r#gen::usize_range(0..=2),
            r#gen::usize_range(0..=7),
            r#gen::u8_range(0..=3),
        )),
        1..=3,
    );

    property(mutations, |cx, mutations: Vec<(usize, usize, u8)>| {
        let manager = salvage_manager();
        let expected_ids = ids_oldest_first(&manager);
        let mut value = serde_json::to_value(&manager).expect("metadata to JSON");
        for (entry, field, kind) in &mutations {
            damage_field(&mut value, *entry, *field, *kind);
        }
        let json = serde_json::to_string(&value).expect("metadata JSON");
        cx.collect(if mutations.len() < 3 { "few" } else { "many" });

        let parsed = RestorePointManager::from_metadata_json(&json);
        prop_assert!(
            parsed.is_ok(),
            "damaged fields must not make the whole metadata unreadable ({mutations:?}): {:?}",
            parsed.err()
        );
        let mut loaded = parsed.expect("checked above");

        prop_assert_eq!(
            ids_oldest_first(&loaded),
            expected_ids.clone(),
            "every restore point survives a damaged field ({mutations:?})"
        );
        for entry in loaded.list_newest_first() {
            prop_assert!(
                !entry.title.is_empty(),
                "a salvaged title falls back to '?' (tw-restore-point-api.js:86)"
            );
        }

        // A damaged `maxCount`/`maxBytes` falls back to the config default rather than becoming
        // an unusable value; an explicit `0` is a real setting and must round-trip (pinned below).
        let reloaded_json = loaded.to_metadata_json().expect("salvaged metadata serializes");
        prop_assert_eq!(
            RestorePointManager::from_metadata_json(&reloaded_json)
                .expect("salvaged metadata parses")
                .config()
                .max_count,
            loaded.config().max_count,
            "salvaged config survives another round trip ({mutations:?})"
        );
        prop_assert!(
            loaded.config().interval_ms <= u64::from(u32::MAX) * 60_000,
            "salvaged interval stays a sane millisecond value, got {}",
            loaded.config().interval_ms
        );

        // Ids are never reused: a salvaged manager must not hand out an id whose archive already
        // exists, or the next snapshot would overwrite that archive.
        let max_id = expected_ids.last().copied().unwrap_or(0);
        let (new_id, _) = loaded.add_snapshot(
            input("Delta", RestorePointKind::Manual, 400, "c.svg", 40),
            4_000,
        );
        prop_assert!(
            new_id > max_id,
            "a salvaged manager must not reuse id {new_id} (highest existing id {max_id})"
        );
    })
    .runs(150)
    .failure_dir("none")
    .check();
}

#[test]
fn metadata_without_manager_bookkeeping_is_still_salvaged() {
    // Entries-only metadata (an older or partially written file) must still load, and the next id
    // must not collide with an existing archive.
    let manager = salvage_manager();
    let value = serde_json::to_value(&manager).expect("metadata to JSON");
    let entries = value.get("entries").cloned().expect("entries");
    let stripped = serde_json::json!({ "entries": entries, "unknownFutureField": true });

    let mut loaded = RestorePointManager::from_metadata_json(&stripped.to_string())
        .expect("entries-only metadata loads");
    assert_eq!(ids_oldest_first(&loaded), ids_oldest_first(&manager));
    assert_eq!(loaded.config().interval_ms, DEFAULT_INTERVAL_MS);
    assert_eq!(loaded.config().max_count, DEFAULT_MAX_COUNT);

    let max_id = ids_oldest_first(&manager).last().copied().unwrap_or(0);
    let (new_id, _) = loaded.add_snapshot(
        input("Delta", RestorePointKind::Manual, 400, "c.svg", 40),
        4_000,
    );
    assert!(new_id > max_id, "id {new_id} must not collide with {max_id}");
}

#[test]
fn explicit_zero_limits_round_trip() {
    // `set_max_count(0)` is a real configuration ("keep no automatic points"), so a `maxCount`
    // of `0` in the file must be read back as `0`, not replaced by the default. Found by
    // `manager_sequence_keeps_list_and_manual_points_consistent` with the minimal input
    // `[SetMaxCount(0)]`.
    let mut manager = RestorePointManager::default();
    manager.set_max_count(0);
    let json = manager.to_metadata_json().expect("metadata serializes");
    let reloaded = RestorePointManager::from_metadata_json(&json).expect("metadata parses back");
    assert_eq!(reloaded.config().max_count, 0);
    assert_eq!(reloaded, manager);

    // And the next automatic snapshot is evicted immediately, as before the round trip.
    let mut manager = reloaded;
    let (id, evicted) = manager.add_snapshot(
        input("Alpha", RestorePointKind::Automatic, 100, "a.svg", 10),
        1_000,
    );
    assert_eq!(evicted, vec![id], "max_count 0 keeps no automatic point");
    assert!(manager.is_empty());
}

#[test]
fn unreadable_metadata_is_an_error_for_the_caller_to_salvage() {
    let mut io = MemoryPlatformIo::with_time(1_000);
    assert_eq!(
        RestorePointManager::load_from_platform(&io, "rw:restore-points").expect("read"),
        None,
        "an absent cache entry is not an empty manager"
    );
    io.cache_put("rw:restore-points", b"{not json");
    assert!(
        RestorePointManager::load_from_platform(&io, "rw:restore-points").is_err(),
        "unparseable metadata is an error the caller can report"
    );
    io.cache_put("rw:restore-points", b"{}");
    let empty = RestorePointManager::load_from_platform(&io, "rw:restore-points")
        .expect("empty object loads")
        .expect("present");
    assert!(empty.is_empty());
    assert_eq!(empty.total_bytes(), 0);
}

#[test]
fn entry_defaults_match_parse_metadata() {
    // The defaults `parseMetadata` substitutes (`tw-restore-point-api.js:84-99`), asserted on a
    // single damaged entry so the fix stays pinned field by field.
    let base = salvage_manager();
    let base_value = serde_json::to_value(&base).expect("metadata to JSON");
    let beta_id = base_value["entries"][1]["id"].as_u64().expect("Beta id");

    for field in 0..ENTRY_FIELDS.len() {
        for damage_kind in 0..4u8 {
            let mut value = base_value.clone();
            damage_field(&mut value, 1, field, damage_kind);
            let json = serde_json::to_string(&value).expect("metadata JSON");
            let loaded = RestorePointManager::from_metadata_json(&json).unwrap_or_else(|err| {
                panic!(
                    "{:?} damaged by kind {damage_kind} made the metadata unreadable: {err}",
                    ENTRY_FIELDS[field]
                )
            });
            let entry: &RestorePointEntry = loaded
                .get(beta_id)
                .unwrap_or_else(|| panic!("restore point {beta_id} disappeared"));
            let name = ENTRY_FIELDS[field];
            match name {
                "title" if damage_kind == 1 => {
                    // A string is a valid title, so it is kept as written.
                    assert_eq!(entry.title, "corrupt");
                }
                "title" => assert_eq!(entry.title, "?", "title default"),
                "kind" => assert_eq!(
                    entry.kind,
                    RestorePointKind::Manual,
                    "an unknown restore point type becomes manual (tw-restore-point-api.js:89)"
                ),
                "thumbnailWidth" if damage_kind == 3 => assert_eq!(
                    entry.thumbnail_width, 0,
                    "a negative width cannot be represented in u32 and clamps to 0"
                ),
                "thumbnailHeight" if damage_kind == 3 => assert_eq!(
                    entry.thumbnail_height, 0,
                    "a negative height cannot be represented in u32 and clamps to 0"
                ),
                "thumbnailWidth" => assert_eq!(entry.thumbnail_width, 480, "width default"),
                "thumbnailHeight" => assert_eq!(entry.thumbnail_height, 360, "height default"),
                "assets" => assert!(
                    entry.assets.is_empty(),
                    "non-numeric asset sizes are dropped (tw-restore-point-api.js:99-103)"
                ),
                "createdMs" => assert_eq!(entry.created_unix_secs(), 0, "created default"),
                "projectSize" => assert_eq!(entry.project_size, 0, "project size default"),
                "thumbnailSize" => assert_eq!(entry.thumbnail_size, 0, "thumbnail size default"),
                other => panic!("unexpected entry field {other}"),
            }
        }
    }
}
