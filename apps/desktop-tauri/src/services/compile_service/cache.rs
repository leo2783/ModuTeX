// SPDX-License-Identifier: Apache-2.0
//! Bounded, dependency-verified content-addressed compile artifact cache
//! and compile pipeline stage timings.

use std::{ffi::OsStr, fs, path::Path, sync::Arc, time::UNIX_EPOCH};

use sha2::{Digest, Sha256};

use crate::{
    compile_config::CompileProfile,
    schemas::protocol::{Diagnostic, Engine, FileKind, OwnerId, WorkspaceId},
};

use super::{
    profiles::{ResolvedProfile, SystemArgument},
    staging::CompileSourceSnapshot,
    RunControl,
};

const MAX_COMPILE_CACHE_ENTRIES: usize = 8;
const MAX_COMPILE_CACHE_BYTES: usize = 64 * 1024 * 1024;

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub(crate) struct CompileStageTimings {
    pub(crate) snapshot_us: u64,
    pub(crate) overlay_and_hash_us: u64,
    pub(crate) stage_us: u64,
    pub(crate) engine_us: u64,
    pub(crate) artifacts_us: u64,
    pub(crate) validate_and_commit_us: u64,
    pub(crate) total_us: u64,
    pub(crate) cache_hit: bool,
}

#[derive(Clone, Debug)]
pub(super) struct CachedCompileArtifact {
    pub(super) pdf: Vec<u8>,
    pub(super) log: String,
    pub(super) diagnostics: Vec<Diagnostic>,
    pub(super) synctex: Option<Vec<u8>>,
}

impl CachedCompileArtifact {
    fn byte_size(&self) -> usize {
        let bytes = self.pdf.capacity()
            + self.log.capacity()
            + self.synctex.as_ref().map_or(0, Vec::capacity)
            + self.diagnostics.capacity() * std::mem::size_of::<Diagnostic>();
        self.diagnostics.iter().fold(bytes, |sum, item| {
            sum + item.message.capacity() + item.path.as_ref().map_or(0, |p| p.as_str().len())
        })
    }
}

struct CacheEntry {
    key: [u8; 32],
    owner: OwnerId,
    workspace_id: WorkspaceId,
    artifact: Arc<CachedCompileArtifact>,
    bytes: usize,
}

#[derive(Default)]
pub(super) struct CompileArtifactCache {
    entries: Vec<CacheEntry>,
}

impl CompileArtifactCache {
    pub(super) fn get(&mut self, key: &[u8; 32]) -> Option<Arc<CachedCompileArtifact>> {
        let index = self.entries.iter().position(|entry| &entry.key == key)?;
        self.entries[index..].rotate_left(1);
        Some(Arc::clone(&self.entries.last()?.artifact))
    }

    fn used_bytes(&self) -> usize {
        self.entries.iter().map(|entry| entry.bytes).sum()
    }

    pub(super) fn insert(
        &mut self,
        key: [u8; 32],
        owner: OwnerId,
        workspace_id: WorkspaceId,
        artifact: CachedCompileArtifact,
    ) {
        let bytes = artifact.byte_size();
        if bytes > MAX_COMPILE_CACHE_BYTES {
            return;
        }
        self.entries.retain(|entry| entry.key != key);
        while self.entries.len() >= MAX_COMPILE_CACHE_ENTRIES
            || self.used_bytes() > MAX_COMPILE_CACHE_BYTES - bytes
        {
            self.entries.remove(0);
        }
        self.entries.push(CacheEntry {
            key,
            owner,
            workspace_id,
            artifact: Arc::new(artifact),
            bytes,
        });
    }

    pub(super) fn evict(&mut self, matches: impl Fn(&OwnerId, &WorkspaceId) -> bool) {
        self.entries
            .retain(|entry| !matches(&entry.owner, &entry.workspace_id));
    }
}

fn current_local_date() -> (u16, u16, u16) {
    use windows_sys::Win32::{Foundation::SYSTEMTIME, System::SystemInformation::GetLocalTime};
    let mut now = SYSTEMTIME::default();
    unsafe { GetLocalTime(&mut now) };
    (now.wYear, now.wMonth, now.wDay)
}

fn hash_bytes(hasher: &mut Sha256, bytes: &[u8]) {
    hasher.update((bytes.len() as u64).to_le_bytes());
    hasher.update(bytes);
}

fn hash_os_str(hasher: &mut Sha256, value: &OsStr) {
    // The cache is process-local. No platform-specific string encoding is persisted.
    hash_bytes(hasher, value.as_encoded_bytes());
}

fn hash_executable_identity(hasher: &mut Sha256, path: &Path) -> Option<()> {
    hash_os_str(hasher, path.as_os_str());
    let metadata = fs::metadata(path).ok()?;
    if !metadata.is_file() {
        return None;
    }
    hasher.update(metadata.len().to_le_bytes());
    let modified = metadata.modified().ok()?.duration_since(UNIX_EPOCH).ok()?;
    hasher.update(modified.as_secs().to_le_bytes());
    hasher.update(modified.subsec_nanos().to_le_bytes());
    Some(())
}

// TeX can read arbitrary filenames. This conservative filter recognizes known
// volatile inputs, not the general expansion semantics of an arbitrary package.
fn volatile_input(bytes: &[u8]) -> bool {
    if memchr::memmem::find(bytes, b"^^").is_some() && std::str::from_utf8(bytes).is_ok() {
        return true;
    }
    memchr::memchr_iter(b'\\', bytes).any(|index| {
        let tail = &bytes[index + 1..];
        let end = tail.iter().take_while(|b| b.is_ascii_alphabetic()).count();
        match &tail[..end] {
            b"time" | b"pdfcreationdate" | b"pdffilemoddate" | b"pdfrandomseed"
            | b"pdfuniformdeviate" | b"pdfnormaldeviate" | b"uniformdeviate" | b"normaldeviate"
            | b"randomseed" | b"directlua" | b"latelua" | b"csname" | b"catcode"
            | b"pdfelapsedtime" | b"elapsedtime" => true,
            b"write" => {
                let stream = tail[end..].trim_ascii_start();
                !matches!(stream, [b'0'..=b'9', b'{', ..])
            }
            _ => false,
        }
    })
}

pub(super) fn compute_compile_cache_key(
    control: &RunControl,
    snapshot: &CompileSourceSnapshot<'_>,
) -> Option<[u8; 32]> {
    if matches!(control.workspace_config.profile, CompileProfile::Custom) {
        return None;
    }

    let mut hasher = Sha256::new();
    hasher.update(b"modutex-compile-cache-v2:");
    hash_bytes(&mut hasher, control.owner.as_str().as_bytes());
    hash_bytes(
        &mut hasher,
        control.identity.workspace_id.as_str().as_bytes(),
    );
    hasher.update([match control.request.engine {
        Engine::Managed => 1u8,
        Engine::System => 2u8,
    }]);
    hash_bytes(&mut hasher, control.request.entry_path.as_str().as_bytes());

    // The class may supply a default date even without a literal \today.
    let (year, month, day) = current_local_date();
    hasher.update(year.to_le_bytes());
    hasher.update(month.to_le_bytes());
    hasher.update(day.to_le_bytes());

    let (search_paths, environment) = match &control.profile {
        ResolvedProfile::Managed {
            #[cfg(test)]
            test_bundle,
            executable,
            cache_directory,
            search_paths,
            environment,
            ..
        } => {
            hasher.update([1u8]);
            hash_executable_identity(&mut hasher, executable)?;
            hash_os_str(&mut hasher, cache_directory.as_os_str());
            #[cfg(test)]
            {
                match test_bundle {
                    Some(bundle) => {
                        hasher.update([1u8]);
                        hash_os_str(&mut hasher, bundle.as_os_str());
                    }
                    None => hasher.update([0u8]),
                }
            }
            (search_paths, environment)
        }
        ResolvedProfile::System {
            executable,
            arguments,
            search_paths,
            environment,
            output_stem,
            synctex,
            ..
        } => {
            hasher.update([2u8]);
            hash_executable_identity(&mut hasher, executable)?;
            hasher.update((arguments.len() as u64).to_le_bytes());
            for arg in arguments {
                match arg {
                    SystemArgument::Literal(value) => {
                        hasher.update([1u8]);
                        hash_os_str(&mut hasher, value);
                    }
                    SystemArgument::EntryPath => hasher.update([2u8]),
                    SystemArgument::OutputDirectory => hasher.update([3u8]),
                    SystemArgument::OutputDirectoryWithPrefix(prefix) => {
                        hasher.update([4u8]);
                        hash_os_str(&mut hasher, prefix);
                    }
                }
            }
            match output_stem {
                Some(stem) => {
                    hasher.update([1u8]);
                    hash_os_str(&mut hasher, stem);
                }
                None => hasher.update([0u8]),
            }
            hasher.update([u8::from(*synctex)]);
            (search_paths, environment)
        }
    };
    hasher.update((search_paths.len() as u64).to_le_bytes());
    for path in search_paths {
        hash_os_str(&mut hasher, path.as_os_str());
    }
    hasher.update((environment.len() as u64).to_le_bytes());
    for (k, v) in environment {
        hash_os_str(&mut hasher, k);
        hash_os_str(&mut hasher, v);
    }

    hasher.update((snapshot.entries.len() as u64).to_le_bytes());
    for entry in &snapshot.entries {
        hasher.update([match entry.kind {
            FileKind::File => 1u8,
            FileKind::Directory => 2u8,
        }]);
        hash_bytes(&mut hasher, entry.path.as_str().as_bytes());
    }

    hasher.update((snapshot.files.len() as u64).to_le_bytes());
    for file in &snapshot.files {
        hash_bytes(&mut hasher, file.path.as_str().as_bytes());
        if volatile_input(file.bytes) {
            return None;
        }
        // Disk revisions already bind file identity, length and every byte.
        // Separate domains prevent literal overlay text from impersonating a revision.
        match file.disk_revision {
            Some(revision) => {
                hasher.update([0]);
                hash_bytes(&mut hasher, revision.as_str().as_bytes());
            }
            None => {
                hasher.update([1]);
                hash_bytes(&mut hasher, file.bytes);
            }
        }
    }

    Some(hasher.finalize().into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn volatile_inputs_are_rejected_independent_of_whitespace_and_position() {
        for command in [
            r"\time",
            r"\pdfcreationdate",
            r"\pdffilemoddate",
            r"\pdfrandomseed",
            r"\pdfuniformdeviate",
            r"\pdfnormaldeviate",
            r"\uniformdeviate",
            r"\normaldeviate",
            r"\randomseed",
            r"\directlua",
            r"\latelua",
            r"\csname time\endcsname",
            r"\catcode",
            "^^5ctime",
            r"\pdfelapsedtime",
            r"\elapsedtime",
        ] {
            for prefix in ["", "雪\n", r"\\", "abc"] {
                assert!(
                    volatile_input(format!("{prefix}{command}{{}}").as_bytes()),
                    "{command}"
                );
            }
        }
        for space in ["", " ", "   ", "\t", "\r\n"] {
            assert!(volatile_input(format!(r"\write{space}18{{}}").as_bytes()));
            assert!(!volatile_input(format!(r"\write{space}1{{ok}}").as_bytes()));
        }
        assert!(!volatile_input(br"\today\year\month\day\times"));
    }

    #[test]
    fn compile_artifact_cache_enforces_entry_and_byte_bounds_and_owner_isolation() {
        let mut cache = CompileArtifactCache::default();
        let owners = ["main", "secondary"].map(|name| OwnerId::from_label(name).unwrap());
        let workspaces = ["ws-1", "ws-2"].map(|name| WorkspaceId::parse(name).unwrap());
        let artifact = |size| CachedCompileArtifact {
            pdf: vec![0x25; size],
            synctex: None,
            log: String::new(),
            diagnostics: Vec::new(),
        };
        for i in 0..MAX_COMPILE_CACHE_ENTRIES + 4 {
            cache.insert(
                [i as u8; 32],
                owners[i % 2].clone(),
                workspaces[i % 2].clone(),
                artifact(1024),
            );
            assert_eq!(cache.entries.len(), (i + 1).min(MAX_COMPILE_CACHE_ENTRIES));
            assert_eq!(cache.used_bytes(), cache.entries.len() * 1024);
        }
        // Promote the oldest entry. Inserting one more must evict its successor.
        assert!(cache.get(&[4; 32]).is_some());
        cache.insert(
            [42; 32],
            owners[0].clone(),
            workspaces[1].clone(),
            artifact(1024),
        );
        assert!(cache.get(&[5; 32]).is_none());
        assert!(cache.get(&[4; 32]).is_some());
        cache.evict(|owner, _| owner == &owners[0]);
        assert!(cache.entries.iter().all(|e| e.owner == owners[1]));

        let before = cache.used_bytes();
        let mut oversized = artifact(MAX_COMPILE_CACHE_BYTES);
        oversized.diagnostics.push(Diagnostic {
            severity: crate::schemas::protocol::Severity::Info,
            message: "not free".to_owned(),
            path: None,
            line: None,
            column: None,
        });
        cache.insert(
            [99; 32],
            owners[1].clone(),
            workspaces[0].clone(),
            oversized,
        );
        assert_eq!(cache.used_bytes(), before);
        assert!(cache.get(&[99; 32]).is_none());
    }
}
