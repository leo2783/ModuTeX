// SPDX-License-Identifier: Apache-2.0
//! Unit & core verification tests for G2 DesktopPort host commands (`src/tests/frontend_files.rs`).

use std::{
    fs,
    path::PathBuf,
    sync::{Arc, Mutex},
};

use crate::{
    platform::dialogs::DialogSeam,
    schemas::protocol::{
        DocumentId, DocumentVersion, FileRef, OwnerId, Revision, SaveAsRequest, Timestamp,
        WriteRequest, MAX_PDF_BYTES, MAX_READ_BYTES,
    },
    services::filesystem::{FilesystemError, FilesystemService},
    services::watch_native::NativeWatchRegistry,
    shared::relative_path::RelativePath,
    state::binary_tokens::{BinaryTokenStore, TokenDenied, TokenLimits},
    state::desktop::FrontendFilesState,
};

#[test]
fn native_pdf_selection_preserves_file_workspace_kind_and_entry() {
    let (state, tmp) = create_test_state(Arc::new(MockDialog::new(None, None)));
    let owner = OwnerId::from_label("main").unwrap();
    fs::write(tmp.join("private.tex"), b"unselected sibling").unwrap();
    for name in ["selected.pdf", "文稿.v2.PdF", "report 2026.PDF"] {
        let pdf = tmp.join(name);
        fs::write(&pdf, b"%PDF-1.7\nselected").unwrap();
        let workspace = super::open_workspace_for_owner(
            &state,
            &owner,
            crate::schemas::protocol::WorkspaceKind::File,
            &pdf,
        )
        .unwrap();
        let (kind, _) = state.service.workspace_info(&owner, &workspace.id).unwrap();
        assert_eq!(kind, crate::schemas::protocol::WorkspaceKind::File);
        assert_eq!(workspace.entry_path.as_ref().unwrap().as_str(), name);
        assert!(state.workspace_grant(&owner, &workspace.id).is_ok());
        state.service.close_workspace(&owner, &workspace.id).unwrap();
    }
    drop(state);
    fs::remove_dir_all(tmp).unwrap();
}

#[test]
fn native_pdf_admission_and_recent_reopen_preserve_distinct_size_limits() {
    let (state, tmp) = create_test_state(Arc::new(MockDialog::new(None, None)));
    let owner = OwnerId::from_label("main").unwrap();
    let timestamp = Timestamp::new(1).unwrap();
    let pdf = tmp.join("large.PDF");
    let mut bytes = vec![b' '; MAX_READ_BYTES + 1];
    bytes[..5].copy_from_slice(b"%PDF-");
    fs::write(&pdf, &bytes).unwrap();
    let opened = state
        .service
        .open_workspace_file(&owner, &pdf, timestamp)
        .unwrap()
        .opened;
    let recent = state
        .service
        .list_recent()
        .unwrap()
        .into_iter()
        .find(|entry| {
            entry
                .entry_path
                .as_ref()
                .is_some_and(|path| path.as_str() == "large.PDF")
        })
        .unwrap();
    state.service.close_workspace(&owner, &opened.id).unwrap();
    let reopened = state
        .service
        .reopen_recent(&owner, recent.id.as_str(), timestamp)
        .unwrap()
        .opened;
    assert_eq!(reopened.entry_path.unwrap().as_str(), "large.PDF");
    state.service.close_workspace(&owner, &reopened.id).unwrap();

    let tex = tmp.join("large.tex");
    fs::write(&tex, &bytes).unwrap();
    assert!(matches!(
        state.service.open_workspace_file(&owner, &tex, timestamp),
        Err(FilesystemError::FileTooLarge { .. })
    ));
    let file = fs::OpenOptions::new().write(true).open(&pdf).unwrap();
    file.set_len((MAX_PDF_BYTES + 1) as u64).unwrap();
    drop(file);
    assert!(matches!(
        state.service.open_workspace_file(&owner, &pdf, timestamp),
        Err(FilesystemError::FileTooLarge { .. })
    ));
    fs::write(&pdf, b"invalid PDF header").unwrap();
    assert!(state
        .service
        .open_workspace_file(&owner, &pdf, timestamp)
        .is_err());
    drop(state);
    fs::remove_dir_all(tmp).unwrap();
}

struct MockDialog {
    pick_result: Mutex<Option<PathBuf>>,
    save_result: Mutex<Option<PathBuf>>,
}

impl MockDialog {
    fn new(pick: Option<PathBuf>, save: Option<PathBuf>) -> Self {
        Self {
            pick_result: Mutex::new(pick),
            save_result: Mutex::new(save),
        }
    }
}

impl DialogSeam for MockDialog {
    fn pick_folder(&self, _window: &tauri::WebviewWindow) -> Option<PathBuf> {
        self.pick_result.lock().unwrap().clone()
    }
    fn pick_file(&self, _window: &tauri::WebviewWindow) -> Option<PathBuf> {
        self.pick_result.lock().unwrap().clone()
    }
    fn save_file(&self, _window: &tauri::WebviewWindow) -> Option<PathBuf> {
        self.save_result.lock().unwrap().clone()
    }
}

fn create_test_state(mock_dialog: Arc<MockDialog>) -> (FrontendFilesState, PathBuf) {
    let tmp = std::env::temp_dir().join(format!("modutex-g2-test-{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(&tmp).unwrap();

    let host_data = tmp.join("host-data");
    let service = FilesystemService::new(
        Arc::new(crate::state::sessions::SessionRegistry::new()),
        crate::state::workspace_leases::WorkspaceLeaseCoordinator::new(),
        crate::state::recent::RecentStore::new(&host_data),
        crate::state::settings::SettingsStore::new(&host_data),
    );
    let tokens = Arc::new(BinaryTokenStore::new(TokenLimits::default()).unwrap());
    let native_watch = Arc::new(NativeWatchRegistry::new());
    let state = FrontendFilesState::new(service, tokens, native_watch, mock_dialog);
    state.register_document_window_label("main").unwrap();
    state.register_document_window_label("other").unwrap();
    (state, tmp)
}

fn admit_workspace(
    state: &FrontendFilesState,
    owner: &OwnerId,
    workspace_id: crate::schemas::protocol::WorkspaceId,
) -> Result<crate::state::binary_tokens::WorkspaceAdmission, String> {
    let _transition = state.lock_watch_transition();
    let mut lifecycle = state.lock_lifecycle();
    state.admit_workspace_locked(&mut lifecycle, owner, workspace_id)
}

#[test]
fn unregistered_window_is_denied_and_revoked_window_cannot_register_again() {
    let (state, tmp) = create_test_state(Arc::new(MockDialog::new(None, None)));
    let unknown = OwnerId::from_label("unregistered").unwrap();
    assert!(state.ensure_owner_admission(&unknown).is_err());
    state
        .register_document_window_label("unregistered")
        .unwrap();
    assert!(state.ensure_owner_admission(&unknown).is_ok());
    state.revoke_owner(&unknown);
    assert!(state
        .register_document_window_label("unregistered")
        .is_err());
    assert!(state.ensure_owner_admission(&unknown).is_err());
    let _ = fs::remove_dir_all(tmp);
}

#[test]
fn native_picker_cancellation_returns_null_without_modifications() {
    let dialog = Arc::new(MockDialog::new(None, None));
    let (state, tmp) = create_test_state(dialog);
    let owner = OwnerId::from_label("main").unwrap();

    let now_ms = 1_000_000u64;
    let opened_at = Timestamp::new(now_ms).unwrap();

    // Cancellation in save_as
    let req = SaveAsRequest {
        images: None,
        workspace_id: None,
        bytes: b"\\documentclass{article}".to_vec(),
        document_id: DocumentId::parse("doc-1").unwrap(),
        document_version: DocumentVersion::new(1).unwrap(),
    };
    let res = state
        .service
        .save_as(&owner, &req, None, opened_at)
        .unwrap();
    assert!(res.is_none());

    let _ = fs::remove_dir_all(&tmp);
}

#[test]
fn file_size_limits_5mib_source_blocked_and_pdf_32mib_accepted() {
    let dialog = Arc::new(MockDialog::new(None, None));
    let (state, tmp) = create_test_state(dialog);
    let owner = OwnerId::from_label("main").unwrap();
    let opened_at = Timestamp::new(1_000_000).unwrap();

    let root_file = tmp.join("main.tex");
    fs::write(&root_file, b"% entry").unwrap();

    let outcome = state
        .service
        .open_workspace_file(&owner, &root_file, opened_at)
        .unwrap();
    let ws_id = outcome.opened.id;

    // 1. Source write > 5 MiB is rejected
    let big_source = vec![b'a'; MAX_READ_BYTES + 1];
    let write_req = WriteRequest {
        workspace_id: ws_id.clone(),
        path: RelativePath::parse("section.tex").unwrap(),
        bytes: big_source,
        expected_revision: None,
        document_id: DocumentId::parse("doc-section").unwrap(),
        document_version: DocumentVersion::new(1).unwrap(),
    };
    let write_res = state.service.write_file(&owner, &write_req);
    assert!(matches!(
        write_res,
        Err(FilesystemError::FileTooLarge { .. })
    ));

    // 2. PDF write of 5 MiB + 1 is accepted (up to 32 MiB)
    let mut big_pdf = vec![0u8; MAX_READ_BYTES + 1024];
    big_pdf[..5].copy_from_slice(b"%PDF-");
    let pdf_req = WriteRequest {
        workspace_id: ws_id.clone(),
        path: RelativePath::parse("output.pdf").unwrap(),
        bytes: big_pdf.clone(),
        expected_revision: None,
        document_id: DocumentId::parse("doc-pdf").unwrap(),
        document_version: DocumentVersion::new(1).unwrap(),
    };
    let pdf_res = state.service.write_file(&owner, &pdf_req);
    assert!(pdf_res.is_ok());

    // 3. PDF write > 32 MiB is rejected
    let mut huge_pdf = vec![0u8; MAX_PDF_BYTES + 1];
    huge_pdf[..5].copy_from_slice(b"%PDF-");
    let huge_pdf_req = WriteRequest {
        workspace_id: ws_id.clone(),
        path: RelativePath::parse("oversized.pdf").unwrap(),
        bytes: huge_pdf,
        expected_revision: None,
        document_id: DocumentId::parse("doc-huge").unwrap(),
        document_version: DocumentVersion::new(1).unwrap(),
    };
    let huge_res = state.service.write_file(&owner, &huge_pdf_req);
    assert!(matches!(
        huge_res,
        Err(FilesystemError::FileTooLarge { .. })
    ));

    let _ = fs::remove_dir_all(&tmp);
}

#[test]
fn raw_pdf_token_one_shot_and_cross_owner_denial() {
    let dialog = Arc::new(MockDialog::new(None, None));
    let (state, tmp) = create_test_state(dialog);
    let owner_a = OwnerId::from_label("main").unwrap();
    let owner_b = OwnerId::from_label("other").unwrap();
    let opened_at = Timestamp::new(1_000_000).unwrap();

    let root_file = tmp.join("doc.tex");
    fs::write(&root_file, b"\\documentclass{article}").unwrap();
    let pdf_file = tmp.join("doc.pdf");
    let pdf_content = b"%PDF-1.7 mock output stream";
    fs::write(&pdf_file, pdf_content).unwrap();

    let outcome = state
        .service
        .open_workspace_file(&owner_a, &root_file, opened_at)
        .unwrap();
    let ws_id = outcome.opened.id;

    // Match the real successful-open path: explicitly admit before reading tokens.
    let ws_adm = admit_workspace(&state, &owner_a, ws_id.clone()).unwrap();
    let token = state
        .tokens
        .issue_file_read_pdf(
            &ws_adm,
            RelativePath::parse("doc.pdf").unwrap(),
            Revision::parse("rev-1").unwrap(),
            pdf_content.to_vec(),
        )
        .unwrap();
    let wire = token.to_wire();

    // Cross-owner take is denied
    let owner_b_adm = state.ensure_owner_admission(&owner_b).unwrap();
    assert_eq!(
        state.tokens.take_file_pdf(&owner_b_adm, &wire),
        Err(TokenDenied)
    );

    // Legitimate owner takes token once
    let owner_a_adm = state.ensure_owner_admission(&owner_a).unwrap();
    let taken = state.tokens.take_file_pdf(&owner_a_adm, &wire).unwrap();
    assert_eq!(taken, pdf_content);

    // Second take fails (one-shot)
    assert_eq!(
        state.tokens.take_file_pdf(&owner_a_adm, &wire),
        Err(TokenDenied)
    );

    let _ = fs::remove_dir_all(&tmp);
}

#[test]
fn path_traversal_is_blocked() {
    assert!(RelativePath::parse("../evil.tex").is_err());
    assert!(RelativePath::parse("foo/../../bar.tex").is_err());
    assert!(RelativePath::parse("/absolute.tex").is_err());
    assert!(RelativePath::parse("c:\\windows\\system32").is_err());
}

#[test]
fn large_pdf_read_service_path_and_header_validation() {
    let dialog = Arc::new(MockDialog::new(None, None));
    let (state, tmp) = create_test_state(dialog);
    let owner = OwnerId::from_label("main").unwrap();
    let opened_at = Timestamp::new(1_000_000).unwrap();

    let root_file = tmp.join("doc.tex");
    fs::write(&root_file, b"\\documentclass{article}").unwrap();

    let outcome = state
        .service
        .open_workspace_file(&owner, &root_file, opened_at)
        .unwrap();
    let ws_id = outcome.opened.id;
    let _ = admit_workspace(&state, &owner, ws_id.clone()).unwrap();

    // 1. Valid 6 MiB PDF file write (> 5 MiB source limit)
    let mut big_pdf = vec![0u8; MAX_READ_BYTES + 1024 * 1024];
    big_pdf[..5].copy_from_slice(b"%PDF-");
    let pdf_rel = RelativePath::parse("document.pdf").unwrap();
    let write_req = WriteRequest {
        workspace_id: ws_id.clone(),
        path: pdf_rel.clone(),
        bytes: big_pdf.clone(),
        expected_revision: None,
        document_id: DocumentId::parse("doc-pdf-large").unwrap(),
        document_version: DocumentVersion::new(1).unwrap(),
    };
    state.service.write_file(&owner, &write_req).unwrap();

    let file_ref = FileRef {
        workspace_id: ws_id.clone(),
        path: pdf_rel.clone(),
    };

    // 2. Normal read_file caps at 5 MiB and rejects the 6 MiB file
    let normal_res = state.service.read_file(&owner, &file_ref);
    assert!(matches!(
        normal_res,
        Err(FilesystemError::FileTooLarge { .. })
    ));

    // 3. Explicit read_file_pdf accepts the 6 MiB PDF
    let pdf_receipt = state.service.read_file_pdf(&owner, &file_ref).unwrap();
    assert_eq!(pdf_receipt.bytes.len(), big_pdf.len());
    assert_eq!(pdf_receipt.bytes[..5], *b"%PDF-");
    assert_eq!(
        pdf_receipt.document_id,
        Some(DocumentId::parse("doc-pdf-large").unwrap())
    );
    assert_eq!(
        pdf_receipt.document_version,
        Some(DocumentVersion::new(1).unwrap())
    );

    // 4. Invalid header is rejected before allocation
    let fake_pdf_rel = RelativePath::parse("fake.pdf").unwrap();
    let fake_req = WriteRequest {
        workspace_id: ws_id.clone(),
        path: fake_pdf_rel.clone(),
        bytes: b"%PDF-valid-for-write-only".to_vec(),
        expected_revision: None,
        document_id: DocumentId::parse("doc-fake").unwrap(),
        document_version: DocumentVersion::new(1).unwrap(),
    };
    state.service.write_file(&owner, &fake_req).unwrap();
    // Overwrite with invalid header
    fs::write(tmp.join("fake.pdf"), b"NOT_A_VALID_PDF_HEADER").unwrap();
    let fake_ref = FileRef {
        workspace_id: ws_id.clone(),
        path: fake_pdf_rel,
    };
    let invalid_header_res = state.service.read_file_pdf(&owner, &fake_ref);
    assert!(invalid_header_res.is_err());

    let _ = fs::remove_dir_all(&tmp);
}

#[test]
fn window_revocation_durable_fence_prevents_readmission() {
    let dialog = Arc::new(MockDialog::new(None, None));
    let (state, tmp) = create_test_state(dialog);
    let owner = OwnerId::from_label("main").unwrap();
    let opened_at = Timestamp::new(1_000_000).unwrap();

    let root_file = tmp.join("doc.tex");
    fs::write(&root_file, b"\\documentclass{article}").unwrap();

    let outcome = state
        .service
        .open_workspace_file(&owner, &root_file, opened_at)
        .unwrap();
    let ws_id = outcome.opened.id;
    let _ = admit_workspace(&state, &owner, ws_id.clone()).unwrap();

    // Durable owner revocation
    state.revoke_owner(&owner);
    assert!(state.is_owner_revoked(&owner));

    // Subsequent attempts to ensure owner or admit workspace MUST fail
    assert!(state.ensure_owner_admission(&owner).is_err());
    assert!(admit_workspace(&state, &owner, ws_id.clone()).is_err());
    assert!(state.workspace_grant(&owner, &ws_id).is_err());

    // Verification that workspace session is closed in service
    assert_eq!(
        state.service.workspace_generation(&owner, &ws_id),
        Err(FilesystemError::SessionClosed)
    );

    let _ = fs::remove_dir_all(&tmp);
}
