// SPDX-License-Identifier: Apache-2.0
use std::{
    fs,
    path::{Path, PathBuf},
};

use uuid::Uuid;

use crate::{
    schemas::protocol::{DocumentId, DocumentVersion, OwnerId, Timestamp},
    shared::relative_path::RelativePath,
};

pub(crate) struct TempTestDir(pub(crate) PathBuf);

impl TempTestDir {
    pub(crate) fn new(prefix: &str) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "modutex-{prefix}-{}-{}",
            std::process::id(),
            Uuid::new_v4()
        ));
        fs::create_dir_all(&dir).expect("create temp test dir");
        Self(dir)
    }

    pub(crate) fn path(&self) -> &Path {
        &self.0
    }

    pub(crate) fn join(&self, rel: impl AsRef<Path>) -> PathBuf {
        self.0.join(rel)
    }
}

impl Drop for TempTestDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

pub(crate) fn owner(label: &str) -> OwnerId {
    OwnerId::from_label(label).expect("valid test owner")
}

pub(crate) fn ts(value: u64) -> Timestamp {
    Timestamp::new(value).expect("valid test timestamp")
}

pub(crate) fn rel(value: &str) -> RelativePath {
    RelativePath::parse(value).expect("valid test relative path")
}

pub(crate) fn doc_id(value: &str) -> DocumentId {
    DocumentId::parse(value).expect("valid test document id")
}

pub(crate) fn doc_ver(value: u64) -> DocumentVersion {
    DocumentVersion::new(value).expect("valid test document version")
}
