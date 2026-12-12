// SPDX-License-Identifier: Apache-2.0
//! Bounded, dependency-verified content-addressed compile artifact cache
//! and compile pipeline stage timings.

use std::{
    ffi::OsStr,
    fs,
    path::Path,
    time::UNIX_EPOCH,
};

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
        self.pdf
            .len()
            .saturating_add(self.log.len())
            .saturating_add(self.synctex.as_ref().map_or(0, Vec::len))
    }
}

struct CacheEntry {
    key: [u8; 32],
    owner: OwnerId,
    workspace_id: WorkspaceId,
    artifact: CachedCompileArtifact,
    bytes: usize,
}

#[derive(Default)]
pub(super) struct CompileArtifactCache {
    entries: Vec<CacheEntry>,
    total_bytes: usize,
}

impl CompileArtifactCache {
    pub(super) fn get(&mut self, key: &[u8; 32]) -> Option<CachedCompileArtifact> {
        let index = self.entries.iter().position(|entry| &entry.key == key)?;
        let entry = self.entries.remove(index);
        let artifact = entry.artifact.clone();
        self.entries.push(entry);
        Some(artifact)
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
        if let Some(index) = self.entries.iter().position(|entry| entry.key == key) {
            let removed = self.entries.remove(index);
            self.total_bytes = self.total_bytes.saturating_sub(removed.bytes);
        }
        while !self.entries.is_empty()
            && (self.entries.len() >= MAX_COMPILE_CACHE_ENTRIES
                || self.total_bytes.saturating_add(bytes) > MAX_COMPILE_CACHE_BYTES)
        {
            let evicted = self.entries.remove(0);
            self.total_bytes = self.total_bytes.saturating_sub(evicted.bytes);
        }
        self.total_bytes = self.total_bytes.saturating_add(bytes);
        self.entries.push(CacheEntry {
            key,
            owner,
            workspace_id,
            artifact,
            bytes,
        });
    }

    pub(super) fn evict_owner(&mut self, owner: &OwnerId) {
        self.entries.retain(|entry| &entry.owner != owner);
        self.recompute_bytes();
    }

    pub(super) fn evict_workspace(&mut self, owner: &OwnerId, workspace_id: &WorkspaceId) {
        self.entries
            .retain(|entry| &entry.owner != owner || &entry.workspace_id != workspace_id);
        self.recompute_bytes();
    }

    pub(super) fn clear(&mut self) {
        self.entries.clear();
        self.total_bytes = 0;
    }

    fn recompute_bytes(&mut self) {
        self.total_bytes = self.entries.iter().map(|entry| entry.bytes).sum();
    }
}

#[repr(C)]
struct SystemTimeWin {
    year: u16,
    month: u16,
    day_of_week: u16,
    day: u16,
    hour: u16,
    minute: u16,
    second: u16,
    milliseconds: u16,
}

#[link(name = "kernel32")]
extern "system" {
    fn GetLocalTime(system_time: *mut SystemTimeWin);
}

fn current_local_date() -> (u16, u16, u16) {
    let mut now = SystemTimeWin {
        year: 0,
        month: 0,
        day_of_week: 0,
        day: 0,
        hour: 0,
        minute: 0,
        second: 0,
        milliseconds: 0,
    };
    unsafe {
        GetLocalTime(&mut now);
    }
    (now.year, now.month, now.day)
}

fn hash_bytes(hasher: &mut Sha256, bytes: &[u8]) {
    hasher.update((bytes.len() as u64).to_le_bytes());
    hasher.update(bytes);
}

fn hash_os_str(hasher: &mut Sha256, value: &OsStr) {
    use std::os::windows::ffi::OsStrExt;
    let units: Vec<u16> = value.encode_wide().collect();
    hasher.update((units.len() as u64).to_le_bytes());
    for unit in units {
        hasher.update(unit.to_le_bytes());
    }
}

fn hash_executable_identity(hasher: &mut Sha256, path: &Path) -> Option<()> {
    hash_os_str(hasher, path.as_os_str());
    let metadata = fs::metadata(path).ok()?;
    if !metadata.is_file() {
        return None;
    }
    hasher.update(metadata.len().to_le_bytes());
    let modified = metadata
        .modified()
        .ok()?
        .duration_since(UNIX_EPOCH)
        .ok()?;
    hasher.update(modified.as_secs().to_le_bytes());
    hasher.update(modified.subsec_nanos().to_le_bytes());
    Some(())
}

fn is_tex_source_like(path: &str) -> bool {
    let Some((_, ext)) = path.rsplit_once('.') else {
        return false;
    };
    matches!(
        ext.to_ascii_lowercase().as_str(),
        "tex" | "ltx" | "sty" | "cls" | "clo" | "def" | "bib" | "cfg" | "fd" | "bbx" | "cbx"
            | "lbx" | "txt"
    )
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum SourceDeterminism {
    Deterministic,
    DateDependent,
    NonDeterministic,
}

fn inspect_tex_determinism(bytes: &[u8]) -> SourceDeterminism {
    let mut date_dependent = false;
    let mut index = 0usize;
    while index < bytes.len() {
        if bytes[index] != b'\\' {
            index += 1;
            continue;
        }
        let start = index + 1;
        let mut end = start;
        while end < bytes.len() && bytes[end].is_ascii_alphabetic() {
            end += 1;
        }
        if end > start {
            let macro_name = &bytes[start..end];
            if matches!(
                macro_name,
                b"time"
                    | b"pdfcreationdate"
                    | b"pdffilemoddate"
                    | b"pdfrandomseed"
                    | b"pdfuniformdeviate"
                    | b"pdfnormaldeviate"
                    | b"uniformdeviate"
                    | b"normaldeviate"
                    | b"randomseed"
                    | b"write"
            ) {
                if macro_name != b"write"
                    || bytes[end..].starts_with(b"18")
                    || bytes[end..].starts_with(b" 18")
                {
                    return SourceDeterminism::NonDeterministic;
                }
            } else if matches!(macro_name, b"today" | b"year" | b"month" | b"day") {
                date_dependent = true;
            }
        }
        index = end.max(index + 1);
    }
    if date_dependent {
        SourceDeterminism::DateDependent
    } else {
        SourceDeterminism::Deterministic
    }
}

pub(super) fn compute_compile_cache_key(
    control: &RunControl,
    snapshot: &CompileSourceSnapshot<'_>,
) -> Option<[u8; 32]> {
    if matches!(control.workspace_config.profile, CompileProfile::Custom) {
        return None;
    }

    let mut date_dependent = false;
    for file in &snapshot.files {
        if is_tex_source_like(file.path.as_str()) {
            match inspect_tex_determinism(file.bytes) {
                SourceDeterminism::NonDeterministic => return None,
                SourceDeterminism::DateDependent => date_dependent = true,
                SourceDeterminism::Deterministic => {}
            }
        }
    }

    let mut hasher = Sha256::new();
    hasher.update(b"modutex-compile-cache-v1:");
    hash_bytes(&mut hasher, control.owner.as_str().as_bytes());
    hasher.update([match control.request.engine {
        Engine::Managed => 1u8,
        Engine::System => 2u8,
    }]);
    hash_bytes(&mut hasher, control.request.entry_path.as_str().as_bytes());

    if date_dependent {
        hasher.update([1u8]);
        let (year, month, day) = current_local_date();
        hasher.update(year.to_le_bytes());
        hasher.update(month.to_le_bytes());
        hasher.update(day.to_le_bytes());
    } else {
        hasher.update([0u8]);
    }

    match &control.profile {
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
            hasher.update((search_paths.len() as u64).to_le_bytes());
            for path in search_paths {
                hash_os_str(&mut hasher, path.as_os_str());
            }
            hasher.update((environment.len() as u64).to_le_bytes());
            for (k, v) in environment {
                hash_os_str(&mut hasher, k);
                hash_os_str(&mut hasher, v);
            }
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
            hasher.update((search_paths.len() as u64).to_le_bytes());
            for path in search_paths {
                hash_os_str(&mut hasher, path.as_os_str());
            }
            hasher.update((environment.len() as u64).to_le_bytes());
            for (k, v) in environment {
                hash_os_str(&mut hasher, k);
                hash_os_str(&mut hasher, v);
            }
            match output_stem {
                Some(stem) => {
                    hasher.update([1u8]);
                    hash_os_str(&mut hasher, stem);
                }
                None => hasher.update([0u8]),
            }
            hasher.update([u8::from(*synctex)]);
        }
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
        hash_bytes(&mut hasher, file.bytes);
    }

    Some(hasher.finalize().into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tex_determinism_classifier_rejects_all_nondeterministic_primitives_and_marks_dates() {
        for prim in [
            "\\time",
            "\\pdfcreationdate",
            "\\pdffilemoddate",
            "\\pdfrandomseed",
            "\\pdfuniformdeviate",
            "\\pdfnormaldeviate",
            "\\uniformdeviate",
            "\\normaldeviate",
            "\\randomseed",
            "\\write18{echo hi}",
            "\\write 18{echo hi}",
        ] {
            let src = format!("\\documentclass{{article}}\n\\begin{{document}}\n{prim}\n\\end{{document}}");
            assert_eq!(
                inspect_tex_determinism(src.as_bytes()),
                SourceDeterminism::NonDeterministic,
                "primitive {prim} must fail closed as NonDeterministic"
            );
        }

        for date_prim in ["\\today", "\\number\\year", "\\number\\month", "\\number\\day"] {
            let src = format!("\\date{{{date_prim}}}");
            assert_eq!(
                inspect_tex_determinism(src.as_bytes()),
                SourceDeterminism::DateDependent,
                "primitive {date_prim} must be DateDependent"
            );
        }

        // Benign \write to stream 1 (not 18) and ordinary documents remain deterministic
        assert_eq!(
            inspect_tex_determinism(b"\\documentclass{article}\\write1{ok}\\begin{document}Hello\\end{document}"),
            SourceDeterminism::Deterministic
        );
    }

    #[test]
    fn compile_artifact_cache_enforces_entry_and_byte_bounds_and_owner_isolation() {
        let mut cache = CompileArtifactCache::default();
        let owner_a = OwnerId::from_label("main").unwrap();
        let owner_b = OwnerId::from_label("secondary").unwrap();
        let ws_1 = WorkspaceId::parse("ws-1").unwrap();
        let ws_2 = WorkspaceId::parse("ws-2").unwrap();

        // Insert MAX_COMPILE_CACHE_ENTRIES + 4 entries: count must never exceed cap
        for idx in 0..(MAX_COMPILE_CACHE_ENTRIES + 4) {
            let mut key = [0u8; 32];
            key[0] = idx as u8;
            cache.insert(
                key,
                if idx % 2 == 0 { owner_a.clone() } else { owner_b.clone() },
                if idx % 3 == 0 { ws_1.clone() } else { ws_2.clone() },
                CachedCompileArtifact {
                    pdf: vec![0x25; 1024],
                    synctex: None,
                    log: String::new(),
                    diagnostics: Vec::new(),
                },
            );
            assert!(cache.entries.len() <= MAX_COMPILE_CACHE_ENTRIES);
            assert!(cache.total_bytes <= MAX_COMPILE_CACHE_BYTES);
        }

        // Evicting owner_a leaves only owner_b entries
        cache.evict_owner(&owner_a);
        assert!(cache.entries.iter().all(|e| e.owner == owner_b));

        // Oversized single entry (> MAX_COMPILE_CACHE_BYTES) is never inserted
        let before_len = cache.entries.len();
        cache.insert(
            [0xff; 32],
            owner_b.clone(),
            ws_1.clone(),
            CachedCompileArtifact {
                pdf: vec![0x25; MAX_COMPILE_CACHE_BYTES + 1],
                synctex: None,
                log: String::new(),
                diagnostics: Vec::new(),
            },
        );
        assert_eq!(cache.entries.len(), before_len);
    }
}
