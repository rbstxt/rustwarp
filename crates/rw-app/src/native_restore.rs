// SPDX-License-Identifier: GPL-3.0-only
//! Native restore point repository.
//!
//! `rw-host-core` owns the TurboWarp retention rules ([`RestorePointManager`]) and the on-disk
//! layout ([`RestoreStore`]). This module glues them together for the desktop shell and keeps the
//! in-memory cache used by headless runs and tests.

use std::collections::HashMap;

use rw_core::RestorePoint;
use rw_host_core::restore_points::DEFAULT_INTERVAL_MS;
use rw_host_core::{
    RestorePointEntry, RestorePointInput, RestorePointKind, RestorePointManager, RestoreStore,
};

/// Persistent (or in-memory) store of automatic and manual restore points.
#[derive(Debug)]
pub struct RestoreRepository {
    store: Option<RestoreStore>,
    manager: RestorePointManager,
    /// Used when `store` is `None`, and as a small write-through cache otherwise.
    archives: HashMap<u64, Vec<u8>>,
    thumbnails: HashMap<u64, Vec<u8>>,
}

impl RestoreRepository {
    /// Create a repository. When `store` is `Some`, existing metadata is loaded and entries whose
    /// archive is missing are dropped; when it is `None` everything stays in memory.
    pub fn load(store: Option<RestoreStore>) -> Self {
        // "No metadata yet" and "metadata could not be read" must not be confused: an unreadable
        // index must never make us delete the archives it failed to describe.
        let mut metadata_unreadable = false;
        let mut manager = match store.as_ref().map(|store| store.load_manager()) {
            None => RestorePointManager::default(),
            Some(Ok(manager)) => manager.unwrap_or_default(),
            Some(Err(err)) => {
                metadata_unreadable = true;
                if let Some(store) = &store {
                    log::warn!(
                        "[native-restore] could not read restore points from {}: {err}",
                        store.root().display()
                    );
                }
                RestorePointManager::default()
            }
        };

        let mut dropped = Vec::new();
        if let Some(store) = &store {
            if metadata_unreadable {
                // The archives on disk are still there and still good; only the index that named
                // them is lost. Rebuild the index from them (TurboWarp's `parseMetadata` keeps a
                // damaged point with default fields the same way) and write it back, so the next
                // load does not see them as orphans and prune them. The unreadable file is kept
                // beside it for diagnosis.
                let metadata = store.root().join("metadata.json");
                let _ = std::fs::copy(&metadata, store.root().join("metadata.json.unreadable"));
                for entry in recovered_entries(store) {
                    manager.recover_entry(entry);
                }
                if let Err(err) = store.save_manager(&manager) {
                    log::warn!(
                        "[native-restore] could not rewrite restore point metadata {}: {err}",
                        metadata.display()
                    );
                }
            } else {
                for entry in manager.list_newest_first() {
                    match store.read_archive(entry.id) {
                        Ok(Some(_)) => {}
                        Ok(None) => dropped.push(entry.id),
                        Err(err) => {
                            log::warn!(
                                "[native-restore] could not read archive {}: {err}",
                                store.archive_path(entry.id).display()
                            );
                            dropped.push(entry.id);
                        }
                    }
                }
                for id in &dropped {
                    manager.delete(*id);
                    store.remove(*id);
                }
                // `prune_unreferenced` deletes every archive the manager does not mention, which is
                // only safe when the manager is the real index (dropped entries are already
                // removed above, one by one).
                if !dropped.is_empty() {
                    let _ = store.save_manager(&manager);
                }
                store.prune_unreferenced(&manager);
            }
        }

        Self {
            store,
            manager,
            archives: HashMap::new(),
            thumbnails: HashMap::new(),
        }
    }

    /// Empty in-memory repository with the default 5 minute interval.
    pub fn in_memory() -> Self {
        Self::load(None)
    }

    pub fn manager(&self) -> &RestorePointManager {
        &self.manager
    }

    pub fn store(&self) -> Option<&RestoreStore> {
        self.store.as_ref()
    }

    pub fn interval_ms(&self) -> u64 {
        self.manager.config().interval_ms
    }

    /// Set the automatic snapshot interval. `0` disables automatic restore points.
    pub fn set_interval_ms(&mut self, interval_ms: u64) {
        self.manager.set_interval_ms(interval_ms);
    }

    /// Interval rounded to whole minutes for the settings UI (`0` = disabled).
    pub fn interval_minutes(&self) -> u32 {
        (self.manager.config().interval_ms / 60_000) as u32
    }

    pub fn set_auto_save_baseline(&mut self, now_ms: u64) {
        self.manager.set_auto_save_baseline(now_ms);
    }

    pub fn should_auto_save(&self, now_ms: u64) -> bool {
        self.manager.should_auto_save(now_ms)
    }

    pub fn to_core_restore_points(&self) -> Vec<RestorePoint> {
        self.manager.to_core_restore_points()
    }

    pub fn total_bytes(&self) -> usize {
        self.manager.total_bytes()
    }

    pub fn len(&self) -> usize {
        self.manager.len()
    }

    pub fn is_empty(&self) -> bool {
        self.manager.is_empty()
    }

    pub fn get(&self, id: u64) -> Option<&RestorePointEntry> {
        self.manager.get(id)
    }

    /// Record a snapshot. Returns `(id, evicted_ids)`.
    pub fn add(
        &mut self,
        input: RestorePointInput,
        archive: Vec<u8>,
        thumbnail: Option<Vec<u8>>,
        now_ms: u64,
    ) -> (u64, Vec<u64>) {
        let (id, evicted) = self.manager.add_snapshot(input, now_ms);
        // The retention pass may decide the new automatic snapshot is over the limits.
        if self.manager.get(id).is_some() {
            if let Some(store) = &self.store {
                if let Err(err) = store.write_archive(id, &archive) {
                    log::warn!(
                        "[native-restore] could not write archive {}: {err}",
                        store.archive_path(id).display()
                    );
                }
                if let Some(png) = &thumbnail
                    && let Err(err) = store.write_thumbnail(id, png)
                {
                    log::warn!(
                        "[native-restore] could not write thumbnail {}: {err}",
                        store.thumbnail_path(id).display()
                    );
                }
            } else {
                self.archives.insert(id, archive);
                if let Some(png) = thumbnail {
                    self.thumbnails.insert(id, png);
                }
            }
        }
        self.remove_evicted(&evicted);
        self.save_metadata();
        (id, evicted)
    }

    pub fn delete(&mut self, id: u64) -> bool {
        let existed = self.manager.delete(id);
        if existed {
            self.remove_cached(id);
            self.save_metadata();
        }
        existed
    }

    pub fn delete_all(&mut self) {
        self.manager.delete_all();
        self.archives.clear();
        self.thumbnails.clear();
        if let Some(store) = &self.store {
            store.clear();
        }
    }

    pub fn archive(&self, id: u64) -> Option<Vec<u8>> {
        if let Some(store) = &self.store {
            return store.read_archive(id).ok().flatten();
        }
        self.archives.get(&id).cloned()
    }

    pub fn thumbnail(&self, id: u64) -> Option<Vec<u8>> {
        if let Some(store) = &self.store {
            return store.read_thumbnail(id).ok().flatten();
        }
        self.thumbnails.get(&id).cloned()
    }

    fn remove_evicted(&mut self, ids: &[u64]) {
        for id in ids {
            self.remove_cached(*id);
        }
    }

    fn remove_cached(&mut self, id: u64) {
        self.archives.remove(&id);
        self.thumbnails.remove(&id);
        if let Some(store) = &self.store {
            store.remove(id);
        }
    }

    fn save_metadata(&self) {
        if let Some(store) = &self.store
            && let Err(err) = store.save_manager(&self.manager)
        {
            log::warn!(
                "[native-restore] could not save restore point metadata in {}: {err}",
                store.root().display()
            );
        }
    }
}

/// Restore point entries rebuilt from the `<id>.sb3` archives in the store, for when the metadata
/// index could not be read.
///
/// The fields `parseMetadata` (`tw-restore-point-api.js:75-100`) would default are defaulted the
/// same way (title `?`, 480×360 thumbnail, no asset list); the creation time comes from the
/// archive's modification time. Recovered points are manual so retention never deletes them
/// automatically — the user decides.
fn recovered_entries(store: &RestoreStore) -> Vec<RestorePointEntry> {
    let Ok(entries) = std::fs::read_dir(store.root().join("archives")) else {
        return Vec::new();
    };
    let file_size = |path: &std::path::Path| {
        std::fs::metadata(path).map_or(0, |meta| usize::try_from(meta.len()).unwrap_or(usize::MAX))
    };
    entries
        .flatten()
        .filter_map(|entry| {
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) != Some("sb3") {
                return None;
            }
            let id = path.file_stem()?.to_str()?.parse::<u64>().ok()?;
            let created_ms = std::fs::metadata(&path)
                .and_then(|meta| meta.modified())
                .ok()
                .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
                .map_or(0, |since| u64::try_from(since.as_millis()).unwrap_or(u64::MAX));
            Some(RestorePointEntry {
                id,
                title: "?".to_owned(),
                created_ms,
                kind: RestorePointKind::Manual,
                project_size: file_size(&path),
                thumbnail_size: file_size(&store.thumbnail_path(id)),
                thumbnail_width: 480,
                thumbnail_height: 360,
                assets: Default::default(),
            })
        })
        .collect()
}

impl Default for RestoreRepository {
    fn default() -> Self {
        let mut repository = Self::in_memory();
        repository.set_interval_ms(DEFAULT_INTERVAL_MS);
        repository
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rw_host_core::RestorePointConfig;

    fn input(title: &str, kind: RestorePointKind) -> RestorePointInput {
        RestorePointInput {
            title: title.into(),
            kind,
            project_size: 32,
            thumbnail_size: 8,
            thumbnail_width: 480,
            thumbnail_height: 360,
            assets: [("a.svg".to_string(), 16)].into_iter().collect(),
        }
    }

    fn temp_dir(label: &str) -> std::path::PathBuf {
        std::env::temp_dir().join(format!(
            "rustwarp_restore_repo_{label}_{}_{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ))
    }

    #[test]
    fn manual_and_automatic_points_survive_a_reload() {
        let dir = temp_dir("reload");
        let store = RestoreStore::new(dir.join("restore-points"));
        let mut repo = RestoreRepository::load(Some(store.clone()));
        repo.set_interval_ms(60_000);

        let (manual, _) = repo.add(
            input("Demo", RestorePointKind::Manual),
            b"manual-sb3".to_vec(),
            Some(b"png".to_vec()),
            1_000,
        );
        let (automatic, _) = repo.add(
            input("Demo", RestorePointKind::Automatic),
            b"auto-sb3".to_vec(),
            None,
            2_000,
        );
        assert_eq!(repo.len(), 2);

        let mut reloaded = RestoreRepository::load(Some(store));
        assert_eq!(reloaded.len(), 2);
        assert_eq!(reloaded.archive(manual).unwrap(), b"manual-sb3");
        assert_eq!(reloaded.archive(automatic).unwrap(), b"auto-sb3");
        assert_eq!(reloaded.thumbnail(manual).unwrap(), b"png");
        assert!(reloaded.delete(automatic));
        assert!(reloaded.archive(automatic).is_none());
        reloaded.delete_all();
        assert!(reloaded.is_empty());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn missing_archives_are_dropped_on_load() {
        let dir = temp_dir("missing");
        let store = RestoreStore::new(dir.join("restore-points"));
        let mut repo = RestoreRepository::load(Some(store.clone()));
        let (id, _) = repo.add(
            input("Demo", RestorePointKind::Manual),
            b"bytes".to_vec(),
            None,
            1_000,
        );
        std::fs::remove_file(store.archive_path(id)).unwrap();
        let reloaded = RestoreRepository::load(Some(store));
        assert!(reloaded.is_empty());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn unreadable_metadata_does_not_delete_the_archives_it_describes() {
        // A crash or a bad write can leave `metadata.json` truncated. Reading it fails, and the
        // repository must not then prune archives whose ids it could not learn: that would
        // destroy every restore point of the project.
        let dir = temp_dir("corrupt");
        let store = RestoreStore::new(dir.join("restore-points"));
        let mut repo = RestoreRepository::load(Some(store.clone()));
        let (id, _) = repo.add(
            input("Demo", RestorePointKind::Manual),
            b"important".to_vec(),
            None,
            1_000,
        );
        assert!(store.read_archive(id).unwrap().is_some());

        std::fs::write(dir.join("restore-points").join("metadata.json"), b"{\"entries\":[")
            .unwrap();

        let reloaded = RestoreRepository::load(Some(store.clone()));
        assert_eq!(
            store.read_archive(id).unwrap(),
            Some(b"important".to_vec()),
            "an unreadable metadata file must not delete restore point {id}"
        );
        assert_eq!(
            reloaded.len(),
            1,
            "the restore point is rebuilt from its archive when the index is unreadable"
        );

        // A new point gets a fresh id, and the rebuilt index keeps the old point on later loads
        // instead of pruning its archive as an orphan.
        let mut reloaded = reloaded;
        let (new_id, _) = reloaded.add(
            input("Demo", RestorePointKind::Manual),
            b"recovered".to_vec(),
            None,
            2_000,
        );
        assert!(new_id > id, "a recovery must not reuse id {id}");
        assert_eq!(
            store.read_archive(id).unwrap(),
            Some(b"important".to_vec()),
            "recovering must not overwrite the old archive"
        );
        assert_eq!(
            RestoreRepository::load(Some(store.clone())).len(),
            2,
            "the recovered metadata loads again with both points"
        );
        assert_eq!(
            store.read_archive(id).unwrap(),
            Some(b"important".to_vec()),
            "a later load must not prune the recovered archive"
        );
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn in_memory_repository_uses_turbowarp_defaults() {
        let repo = RestoreRepository::default();
        assert_eq!(repo.interval_ms(), DEFAULT_INTERVAL_MS);
        assert_eq!(repo.interval_minutes(), 5);
        assert!(repo.is_empty());

        let manager = RestorePointManager::new(RestorePointConfig::default());
        assert_eq!(manager.config().max_count, 24);
    }
}
