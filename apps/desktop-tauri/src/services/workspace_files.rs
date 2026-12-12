// SPDX-License-Identifier: Apache-2.0
//! G2 WorkspaceFiles operations layered on the existing FilesystemService
//! admission and Windows TrustedRoot handle primitives.

use std::{
    collections::HashMap,
    sync::{atomic::AtomicBool, Mutex, OnceLock},
    time::{Instant, SystemTime, UNIX_EPOCH},
};

use crate::{
    platform::windows_files::{FileIdentity, FileStamp},
    schemas::protocol::{
        FileEntry, FileKind, OwnerId, Position, WorkspaceFileSearchHit, WorkspaceFileSearchResult,
        WorkspaceFileStat, WorkspaceId, MAX_READ_BYTES, MAX_SAFE_INTEGER, MAX_TEXT_UTF16,
    },
    services::filesystem::{FilesystemError, FilesystemService},
    shared::relative_path::RelativePath,
};

pub const MAX_WORKSPACE_SCAN_DEPTH: usize = 64;
pub const MAX_WORKSPACE_SCAN_ENTRIES: usize = 4096;
pub const MAX_WORKSPACE_SEARCH_RESULTS: usize = 256;
const MAX_WORKSPACE_SEARCH_BYTES: usize = 64 * 1024 * 1024;
const MAX_SEARCH_PREVIEW_CHARS: usize = 2048;
const MAX_SEARCH_CACHE_BYTES: usize = 32 * 1024 * 1024;
/// Windows FILETIME epoch offset from Unix epoch (1601-01-01 to 1970-01-01) in 100ns ticks.
const WINDOWS_TO_UNIX_EPOCH_TICKS: u64 = 116_444_736_000_000_000;
/// Guard against same-tick NTFS timestamp races when a file is overwritten in-place.
const RACY_FILETIME_WINDOW_TICKS: u64 = 250_000; // 25 ms in 100ns ticks

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct SearchScanMetrics {
    pub total_files: usize,
    pub cache_hits: usize,
    pub disk_reads: usize,
    pub skipped_oversized: usize,
    pub elapsed_us: u64,
}

#[derive(Clone)]
enum CachedSearchContent {
    Text {
        raw: std::sync::Arc<str>,
        lower: std::sync::Arc<str>,
    },
    Binary,
}

#[derive(Clone)]
struct CachedSearchFile {
    stamp: FileStamp,
    byte_len: usize,
    content: CachedSearchContent,
    memory_bytes: usize,
    order: u64,
}

#[derive(Default)]
struct WorkspaceSearchCache {
    entries: HashMap<(FileIdentity, String), CachedSearchFile>,
    total_bytes: usize,
    next_order: u64,
    last_metrics: SearchScanMetrics,
}

fn cacheable_timestamp(last_write: u64, now: u64) -> bool {
    last_write != 0 && now.saturating_sub(last_write) > RACY_FILETIME_WINDOW_TICKS
}

fn cacheable_stamp(stamp: FileStamp, now: u64) -> bool {
    cacheable_timestamp(stamp.last_write_time, now) && cacheable_timestamp(stamp.change_time, now)
}

impl WorkspaceSearchCache {
    fn get_fresh(
        &mut self,
        root: FileIdentity,
        path: &str,
        stamp: FileStamp,
        now_ticks: u64,
    ) -> Option<CachedSearchFile> {
        // Refuse cached reuse for files modified within the racy-timestamp window.
        if !cacheable_stamp(stamp, now_ticks) {
            return None;
        }
        let key = (root, path.to_owned());
        let entry = self.entries.get_mut(&key)?;
        if entry.stamp != stamp {
            return None;
        }
        self.next_order = self.next_order.wrapping_add(1);
        entry.order = self.next_order;
        Some(entry.clone())
    }

    fn insert(
        &mut self,
        root: FileIdentity,
        path: &str,
        stamp: FileStamp,
        byte_len: usize,
        content: CachedSearchContent,
    ) {
        let memory_bytes = match &content {
            CachedSearchContent::Text { raw, lower } => raw.len().saturating_add(lower.len()),
            CachedSearchContent::Binary => 0,
        };
        if memory_bytes > MAX_SEARCH_CACHE_BYTES {
            return;
        }
        let key = (root, path.to_owned());
        if let Some(old) = self.entries.remove(&key) {
            self.total_bytes = self.total_bytes.saturating_sub(old.memory_bytes);
        }
        while self.entries.len() >= MAX_WORKSPACE_SCAN_ENTRIES
            || self.total_bytes.saturating_add(memory_bytes) > MAX_SEARCH_CACHE_BYTES
        {
            if let Some(oldest_key) = self
                .entries
                .iter()
                .min_by_key(|(_, item)| item.order)
                .map(|(k, _)| k.clone())
            {
                if let Some(removed) = self.entries.remove(&oldest_key) {
                    self.total_bytes = self.total_bytes.saturating_sub(removed.memory_bytes);
                }
            } else {
                break;
            }
        }
        self.next_order = self.next_order.wrapping_add(1);
        self.total_bytes = self.total_bytes.saturating_add(memory_bytes);
        self.entries.insert(
            key,
            CachedSearchFile {
                stamp,
                byte_len,
                content,
                memory_bytes,
                order: self.next_order,
            },
        );
    }

    fn invalidate_path(&mut self, root: FileIdentity, path: &str) {
        if let Some(removed) = self.entries.remove(&(root, path.to_owned())) {
            self.total_bytes = self.total_bytes.saturating_sub(removed.memory_bytes);
        }
    }

    fn invalidate_root(&mut self, root: FileIdentity) {
        self.entries
            .retain(|(entry_root, _), _| *entry_root != root);
        self.total_bytes = self.entries.values().map(|v| v.memory_bytes).sum();
    }
}

static SEARCH_CACHE: OnceLock<Mutex<WorkspaceSearchCache>> = OnceLock::new();

fn search_cache() -> std::sync::MutexGuard<'static, WorkspaceSearchCache> {
    SEARCH_CACHE
        .get_or_init(Default::default)
        .lock()
        .unwrap_or_else(|p| p.into_inner())
}

pub fn last_search_scan_metrics() -> SearchScanMetrics {
    search_cache().last_metrics
}

fn current_filetime_ticks() -> u64 {
    let Ok(duration) = SystemTime::now().duration_since(UNIX_EPOCH) else {
        return 0;
    };
    let unix_ticks = duration
        .as_secs()
        .saturating_mul(10_000_000)
        .saturating_add(u64::from(duration.subsec_nanos() / 100));
    unix_ticks.saturating_add(WINDOWS_TO_UNIX_EPOCH_TICKS)
}

fn wire_stat(
    path: &RelativePath,
    kind: FileKind,
    size_bytes: u64,
) -> Result<WorkspaceFileStat, FilesystemError> {
    if size_bytes > MAX_SAFE_INTEGER {
        return Err(FilesystemError::FileTooLarge {
            size: size_bytes,
            limit: MAX_SAFE_INTEGER.min(usize::MAX as u64) as usize,
        });
    }
    Ok(WorkspaceFileStat {
        path: path.clone(),
        kind,
        size_bytes,
    })
}

impl FilesystemService {
    pub fn workspace_files_tree(
        &self,
        owner: &OwnerId,
        workspace_id: &WorkspaceId,
        cancelled: &AtomicBool,
    ) -> Result<Vec<FileEntry>, FilesystemError> {
        let access = self.workspace_file_read_access(owner, workspace_id)?;
        Ok(access.root.scan(
            None,
            MAX_WORKSPACE_SCAN_DEPTH,
            MAX_WORKSPACE_SCAN_ENTRIES,
            cancelled,
        )?)
    }

    pub fn workspace_files_scan(
        &self,
        owner: &OwnerId,
        workspace_id: &WorkspaceId,
        directory: &RelativePath,
        max_depth: usize,
        max_entries: usize,
        cancelled: &AtomicBool,
    ) -> Result<Vec<FileEntry>, FilesystemError> {
        let access = self.workspace_file_read_access(owner, workspace_id)?;
        Ok(access
            .root
            .scan(Some(directory), max_depth, max_entries, cancelled)?)
    }

    pub fn workspace_files_search(
        &self,
        owner: &OwnerId,
        workspace_id: &WorkspaceId,
        directory: Option<&RelativePath>,
        query: &str,
        max_results: usize,
        cancelled: &AtomicBool,
    ) -> Result<WorkspaceFileSearchResult, FilesystemError> {
        let started = Instant::now();
        if query.is_empty() || query.encode_utf16().count() > MAX_TEXT_UTF16 {
            return Err(FilesystemError::InvalidPath(
                "invalid WorkspaceFiles search query".to_owned(),
            ));
        }
        if max_results == 0 || max_results > MAX_WORKSPACE_SEARCH_RESULTS {
            return Err(FilesystemError::ResourceExhausted);
        }
        let access = self.workspace_file_read_access(owner, workspace_id)?;
        let root_id = access.root.identity();
        let entries = access.root.scan(
            directory,
            MAX_WORKSPACE_SCAN_DEPTH,
            MAX_WORKSPACE_SCAN_ENTRIES,
            cancelled,
        )?;
        let needle = query.to_lowercase();
        let now_ticks = current_filetime_ticks();
        let mut hits = Vec::new();
        let mut consumed = 0usize;
        let mut truncated = false;
        let mut metrics = SearchScanMetrics::default();

        for entry in entries.iter().filter(|entry| entry.kind == FileKind::File) {
            if cancelled.load(std::sync::atomic::Ordering::Acquire) {
                return Err(FilesystemError::Cancelled);
            }
            if consumed >= MAX_WORKSPACE_SEARCH_BYTES {
                truncated = true;
                break;
            }
            metrics.total_files += 1;
            let limit = MAX_READ_BYTES.min(MAX_WORKSPACE_SEARCH_BYTES - consumed);
            let stamp = access.root.stat_file_stamp(&entry.path)?;
            if stamp.size_bytes > limit as u64 {
                metrics.skipped_oversized += 1;
                truncated = true;
                continue;
            }

            let cached = search_cache().get_fresh(root_id, entry.path.as_str(), stamp, now_ticks);

            let file_content = if let Some(hit) = cached {
                metrics.cache_hits += 1;
                consumed = consumed
                    .checked_add(hit.byte_len)
                    .ok_or(FilesystemError::ResourceExhausted)?;
                hit.content
            } else {
                metrics.disk_reads += 1;
                let read = match access.root.read_file_bounded(&entry.path, limit) {
                    Ok(read) => read,
                    Err(crate::platform::windows_files::FsError::FileTooLarge { .. }) => {
                        truncated = true;
                        continue;
                    }
                    Err(error) => return Err(error.into()),
                };
                let byte_len = read.bytes.len();
                consumed = consumed
                    .checked_add(byte_len)
                    .ok_or(FilesystemError::ResourceExhausted)?;
                let content = match String::from_utf8(read.bytes) {
                    Ok(raw_string) => {
                        let lower_string = raw_string.to_lowercase();
                        CachedSearchContent::Text {
                            raw: std::sync::Arc::from(raw_string),
                            lower: std::sync::Arc::from(lower_string),
                        }
                    }
                    Err(_) => CachedSearchContent::Binary,
                };
                if cacheable_stamp(stamp, now_ticks)
                    && stamp.identity == read.identity
                    && stamp.size_bytes == byte_len as u64
                {
                    search_cache().insert(
                        root_id,
                        entry.path.as_str(),
                        stamp,
                        byte_len,
                        content.clone(),
                    );
                }
                content
            };

            let CachedSearchContent::Text { raw, lower } = file_content else {
                continue;
            };
            // Whole-file fast filter: skip line iteration completely when the file
            // does not contain the normalized needle anywhere.
            if !lower.contains(&needle) {
                continue;
            }
            for (index, (line, normalized)) in raw.lines().zip(lower.lines()).enumerate() {
                if cancelled.load(std::sync::atomic::Ordering::Acquire) {
                    return Err(FilesystemError::Cancelled);
                }
                if normalized.contains(&needle) {
                    let preview = line_preview(line);
                    let line_number = u64::try_from(index)
                        .ok()
                        .and_then(|value| value.checked_add(1))
                        .ok_or(FilesystemError::ResourceExhausted)?;
                    let line = Position::new(line_number)
                        .map_err(|_| FilesystemError::ResourceExhausted)?;
                    hits.push(WorkspaceFileSearchHit {
                        path: entry.path.clone(),
                        line,
                        preview,
                    });
                    if hits.len() == max_results {
                        truncated = true;
                        break;
                    }
                }
            }
            if hits.len() == max_results {
                break;
            }
        }
        metrics.elapsed_us = started.elapsed().as_micros() as u64;
        search_cache().last_metrics = metrics;
        Ok(WorkspaceFileSearchResult { hits, truncated })
    }

    pub fn workspace_file_stat(
        &self,
        owner: &OwnerId,
        workspace_id: &WorkspaceId,
        path: &RelativePath,
    ) -> Result<WorkspaceFileStat, FilesystemError> {
        let access = self.workspace_file_read_access(owner, workspace_id)?;
        let stat = access.root.stat(path)?;
        wire_stat(path, stat.kind, stat.size_bytes)
    }

    pub fn workspace_file_create(
        &self,
        owner: &OwnerId,
        workspace_id: &WorkspaceId,
        path: &RelativePath,
        bytes: &[u8],
    ) -> Result<WorkspaceFileStat, FilesystemError> {
        let access = self.workspace_file_write_access(owner, workspace_id)?;
        access.root.create_file(path, bytes)?;
        search_cache().invalidate_path(access.root.identity(), path.as_str());
        wire_stat(path, FileKind::File, bytes.len() as u64)
    }

    pub fn workspace_directory_create(
        &self,
        owner: &OwnerId,
        workspace_id: &WorkspaceId,
        path: &RelativePath,
    ) -> Result<WorkspaceFileStat, FilesystemError> {
        let access = self.workspace_file_write_access(owner, workspace_id)?;
        access.root.create_directory(path)?;
        wire_stat(path, FileKind::Directory, 0)
    }

    pub fn workspace_file_move(
        &self,
        owner: &OwnerId,
        workspace_id: &WorkspaceId,
        source: &RelativePath,
        destination: &RelativePath,
    ) -> Result<WorkspaceFileStat, FilesystemError> {
        let access = self.workspace_file_write_access(owner, workspace_id)?;
        let stat = access.root.move_path(source, destination)?;
        search_cache().invalidate_root(access.root.identity());
        wire_stat(destination, stat.kind, stat.size_bytes)
    }

    pub fn workspace_file_copy(
        &self,
        owner: &OwnerId,
        workspace_id: &WorkspaceId,
        source: &RelativePath,
        destination: &RelativePath,
        cancelled: &AtomicBool,
    ) -> Result<WorkspaceFileStat, FilesystemError> {
        let access = self.workspace_file_write_access(owner, workspace_id)?;
        let stat = access.root.copy_path(source, destination, cancelled)?;
        search_cache().invalidate_root(access.root.identity());
        wire_stat(destination, stat.kind, stat.size_bytes)
    }

    pub fn workspace_file_recycle(
        &self,
        owner: &OwnerId,
        workspace_id: &WorkspaceId,
        path: &RelativePath,
    ) -> Result<(), FilesystemError> {
        let access = self.workspace_file_write_access(owner, workspace_id)?;
        access.root.recycle_path(path)?;
        search_cache().invalidate_root(access.root.identity());
        Ok(())
    }

    pub fn workspace_file_reveal(
        &self,
        owner: &OwnerId,
        workspace_id: &WorkspaceId,
        path: &RelativePath,
    ) -> Result<(), FilesystemError> {
        let access = self.workspace_file_read_access(owner, workspace_id)?;
        access.root.reveal_in_explorer(path)?;
        Ok(())
    }
}

fn line_preview(line: &str) -> String {
    line.chars().take(MAX_SEARCH_PREVIEW_CHARS).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        schemas::protocol::Timestamp,
        state::{
            recent::RecentStore, sessions::SessionRegistry, settings::SettingsStore,
            workspace_leases::WorkspaceLeaseCoordinator,
        },
    };
    use std::{fs, sync::Arc, thread, time::Duration};
    use uuid::Uuid;

    #[test]
    fn zero_payload_entries_obey_lru_capacity_and_timestamp_guards() {
        let mut cache = WorkspaceSearchCache::default();
        let root = FileIdentity {
            volume_serial: 1,
            file_id: 2,
        };
        let stamp = FileStamp {
            identity: root,
            size_bytes: 0,
            last_write_time: 1,
            change_time: 1,
        };
        let now = RACY_FILETIME_WINDOW_TICKS + 2;
        for i in 0..MAX_WORKSPACE_SCAN_ENTRIES {
            cache.insert(root, &i.to_string(), stamp, 0, CachedSearchContent::Binary);
        }
        assert!(cache.get_fresh(root, "0", stamp, now).is_some());
        cache.insert(root, "new", stamp, 0, CachedSearchContent::Binary);
        assert_eq!(cache.entries.len(), MAX_WORKSPACE_SCAN_ENTRIES);
        assert!(cache.get_fresh(root, "1", stamp, now).is_none());
        assert!(cache.get_fresh(root, "0", stamp, now).is_some());
        for time in [0, 2, now, u64::MAX] {
            assert!(!cacheable_stamp(
                FileStamp {
                    change_time: time,
                    ..stamp
                },
                now
            ));
            assert!(!cacheable_stamp(
                FileStamp {
                    last_write_time: time,
                    ..stamp
                },
                now
            ));
        }
    }

    #[test]
    fn timestamp_guard_matches_strict_age_without_overflow() {
        let window = RACY_FILETIME_WINDOW_TICKS;
        for written in [0, 1, window, u64::MAX - window, u64::MAX] {
            for age in [0, 1, window - 1, window, window + 1, u64::MAX] {
                let now = written.saturating_add(age);
                assert_eq!(
                    cacheable_timestamp(written, now),
                    written != 0 && u128::from(now) > u128::from(written) + u128::from(window)
                );
                assert!(!cacheable_timestamp(now, written));
            }
        }
    }

    #[test]
    fn workspace_search_caches_unchanged_files_and_invalidates_modified_entries() {
        let dir = std::env::temp_dir().join(format!("modutex-search-cache-{}", Uuid::new_v4()));
        let ws = dir.join("ws");
        fs::create_dir_all(&ws).unwrap();
        for index in 0..48 {
            let content = format!(
                "\\section{{Chapter {index}}}\nLine two with marker_{index} and shared TokenAlpha.\n"
            );
            fs::write(ws.join(format!("chap_{index:02}.tex")), content).unwrap();
        }
        // Let file timestamps settle past the 25ms racy-mtime window.
        thread::sleep(Duration::from_millis(40));

        let service = FilesystemService::new(
            Arc::new(SessionRegistry::new()),
            WorkspaceLeaseCoordinator::new(),
            RecentStore::new(dir.join("recent.json")),
            SettingsStore::new(dir.join("settings.json")),
        );
        let owner = OwnerId::from_label("search-cache-owner").unwrap();
        let opened = service
            .open_workspace_folder(&owner, &ws, None, Timestamp::new(1).unwrap())
            .unwrap()
            .opened;
        let cancel = AtomicBool::new(false);

        // First search populates the cache from disk.
        let r1 = service
            .workspace_files_search(&owner, &opened.id, None, "TokenAlpha", 256, &cancel)
            .unwrap();
        assert_eq!(r1.hits.len(), 48);
        let m1 = last_search_scan_metrics();
        assert_eq!(m1.total_files, 48);
        assert_eq!(m1.disk_reads, 48);
        assert_eq!(m1.cache_hits, 0);

        // Repeat search for a different query scans 0 unchanged files from disk.
        let r2 = service
            .workspace_files_search(&owner, &opened.id, None, "marker_17", 256, &cancel)
            .unwrap();
        assert_eq!(r2.hits.len(), 1);
        assert_eq!(r2.hits[0].path.as_str(), "chap_17.tex");
        let m2 = last_search_scan_metrics();
        assert_eq!(m2.total_files, 48);
        assert_eq!(m2.disk_reads, 0);
        assert_eq!(m2.cache_hits, 48);

        // A tool preserving the original mtime and length still changes NTFS ChangeTime.
        let path = ws.join("chap_17.tex");
        let original = fs::metadata(&path).unwrap().modified().unwrap();
        let content = fs::read_to_string(&path).unwrap();
        for token in ["TokenBravo", "TokenDelta", "TokenGamma"] {
            fs::write(&path, content.replace("TokenAlpha", token)).unwrap();
            fs::File::options()
                .write(true)
                .open(&path)
                .unwrap()
                .set_modified(original)
                .unwrap();
            thread::sleep(Duration::from_millis(40));
            let result = service
                .workspace_files_search(&owner, &opened.id, None, token, 256, &cancel)
                .unwrap();
            assert_eq!(result.hits.len(), 1);
            assert_eq!(result.hits[0].path.as_str(), "chap_17.tex");
        }

        // Modifying a single file immediately invalidates only that file (even inside racy window).
        fs::write(
            ws.join("chap_17.tex"),
            "\\section{Updated}\nNewUniquePhraseHere\n",
        )
        .unwrap();
        let r3 = service
            .workspace_files_search(
                &owner,
                &opened.id,
                None,
                "NewUniquePhraseHere",
                256,
                &cancel,
            )
            .unwrap();
        assert_eq!(r3.hits.len(), 1);
        assert_eq!(r3.hits[0].path.as_str(), "chap_17.tex");
        let m3 = last_search_scan_metrics();
        assert_eq!(m3.disk_reads, 1);
        assert_eq!(m3.cache_hits, 47);

        for (sample, query) in [("K", "k"), ("İ", "i"), ("ΟΣ", "ος"), ("雪", "雪")] {
            let text = format!("first\r\n{sample}\n{sample}\r\n");
            fs::write(ws.join("chap_17.tex"), &text).unwrap();
            let result = service
                .workspace_files_search(&owner, &opened.id, None, query, 256, &cancel)
                .unwrap();
            let actual: Vec<_> = result
                .hits
                .iter()
                .filter(|hit| hit.path.as_str() == "chap_17.tex")
                .map(|hit| hit.preview.as_str())
                .collect();
            let expected: Vec<_> = text
                .lines()
                .filter(|line| line.to_lowercase().contains(query))
                .collect();
            assert_eq!(actual, expected);
        }

        let r4 = service
            .workspace_files_search(&owner, &opened.id, None, "marker_17", 256, &cancel)
            .unwrap();
        assert!(r4.hits.is_empty());

        let _ = service.close_workspace(&owner, &opened.id);
        let _ = fs::remove_dir_all(&dir);
    }
}
