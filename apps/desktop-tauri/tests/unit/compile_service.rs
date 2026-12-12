// SPDX-License-Identifier: Apache-2.0
use super::*;
use crate::{
    schemas::protocol::{FileRef, Timestamp},
    services::filesystem::FilesystemService,
    state::recent::RecentStore,
    state::sessions::SessionRegistry,
    state::settings::SettingsStore,
    state::workspace_leases::WorkspaceLeaseCoordinator,
    test_support::TempTestDir,
};
use std::{
    fs,
    sync::{Condvar, Mutex},
};
use uuid::Uuid;

impl CompileWorkspaceConfig {
    fn default_for_request(request: &CompileRequest) -> Self {
        Self {
            revision: 0,
            main_file: Some(request.entry_path.clone()),
            profile: match request.engine {
                Engine::Managed => CompileProfile::Managed,
                Engine::System => CompileProfile::System,
            },
            output_dir: None,
            pdf_path: None,
            log_path: None,
            custom_command: None,
        }
    }
}

impl CompileService {
    fn start(
        &self,
        owner: &OwnerId,
        request: CompileRequest,
    ) -> Result<CompileIdentity, CompileServiceError> {
        let config = CompileWorkspaceConfig::default_for_request(&request);
        self.start_with_workspace_config(owner, request, CompileOverlay::default(), config, false)
    }

    fn start_with_overlay(
        &self,
        owner: &OwnerId,
        request: CompileRequest,
        overlay: CompileOverlay,
    ) -> Result<CompileIdentity, CompileServiceError> {
        let config = CompileWorkspaceConfig::default_for_request(&request);
        self.start_with_workspace_config(owner, request, overlay, config, false)
    }

    fn take_result(
        &self,
        owner: &OwnerId,
        identity: &CompileIdentity,
    ) -> Result<Option<CompileResult>, CompileServiceError> {
        Ok(self
            .take_result_with_artifacts(owner, identity)?
            .map(|delivery| delivery.result))
    }

    fn wait_result(
        &self,
        owner: &OwnerId,
        identity: &CompileIdentity,
        timeout: Duration,
    ) -> Result<Option<CompileResult>, CompileServiceError> {
        Ok(self
            .wait_result_with_artifacts(owner, identity, timeout)?
            .map(|delivery| delivery.result))
    }
}

static TEST_LOCK: Mutex<()> = Mutex::new(());

#[test]
fn latex_initialization_is_not_a_problem_and_font_continuations_stay_together() {
    let entry = RelativePath::parse("main.tex").unwrap();
    let snapshot = CompileSourceSnapshot {
        entries: vec![],
        files: vec![],
    };
    let log = "LaTeX Info: Redefining \\frac on input line 234.\n\
LaTeX Font Info: Overwriting math alphabet `\\mathfrak' in version `bold'\n\
(Font) U/euf/m/n --> U/euf/b/n on input line 7.\n\
Package fontspec Info: Font family created\n\
LaTeX Font Warning: Font shape `TU/test' undefined\n\
(Font) using `TU/fallback' instead on input line 12.\n\
LaTeX Warning: No \\author given.\n";
    let diagnostics = parse_diagnostics(log, &snapshot, &entry);
    assert_eq!(diagnostics.len(), 2, "{diagnostics:?}");
    assert!(matches!(diagnostics[0].severity, Severity::Warning));
    assert!(diagnostics[0]
        .message
        .contains("using `TU/fallback' instead"));
    // Package initialization line numbers are not locations in the user's source.
    assert!(diagnostics[0].path.is_none());
    assert!(diagnostics[0].line.is_none());
    assert!(diagnostics[1].message.contains("No \\author"));
}

#[test]
fn log_tail_preserves_complete_scalars_and_truncation_status() {
    let marker = "[earlier compile log output truncated]\n";
    for seed in ["a", "𠀀", "a雪𠀀\r\n", "e\u{301}"] {
        let text = seed.repeat(48);
        let scalars: Vec<_> = text.chars().collect();
        for maximum in 0..=scalars.len() + 1 {
            let (actual, truncated) = truncate_log_tail(&text, maximum);
            assert_eq!(truncated, scalars.len() > maximum);
            if truncated {
                let keep = maximum.saturating_sub(marker.len());
                let suffix: String = scalars[scalars.len() - keep..].iter().collect();
                assert_eq!(actual, format!("{marker}{suffix}"));
            } else {
                assert_eq!(actual, text);
            }
        }
    }
}

#[test]
fn initialization_noise_preserves_actionable_diagnostics() {
    let entry = RelativePath::parse("chapters/main.tex").unwrap();
    let snapshot = CompileSourceSnapshot {
        entries: vec![],
        files: vec![],
    };
    for warning in [
        "LaTeX Warning: No \\author given.",
        "Missing character: There is no 我 (U+6211) in font cmr10!",
    ] {
        let expected = parse_diagnostics(warning, &snapshot, &entry);
        assert_eq!(expected.len(), 1);
        for line in [1, 234, 65535] {
            for eol in ["\n", "\r\n"] {
                let info = format!("LaTeX Font Info: Overwriting math alphabet{eol}(Font) using fallback on input line {line}.");
                for log in [
                    format!("{info}{eol}{warning}"),
                    format!("{warning}{eol}{info}"),
                ] {
                    let actual = parse_diagnostics(&log, &snapshot, &entry);
                    assert_eq!(actual, expected, "{log}");
                }
            }
        }
    }
}

#[test]
fn missing_glyphs_and_real_errors_remain_problems() {
    let entry = RelativePath::parse("main.tex").unwrap();
    let snapshot = CompileSourceSnapshot {
        entries: vec![],
        files: vec![],
    };
    let diagnostics = parse_diagnostics("Missing character: There is no 我 (U+6211) in font cmr10!\n! Undefined control sequence.\nl.15 \\bad\nwarning: Unresolved reference\n", &snapshot, &entry);
    assert_eq!(diagnostics.len(), 3, "{diagnostics:?}");
    assert!(diagnostics.iter().any(|d| d.message.contains("U+6211")));
    assert!(diagnostics
        .iter()
        .any(|d| matches!(d.severity, Severity::Error)));
}

#[test]
fn default_pdf_is_saved_beside_root_and_nested_tex_and_failed_build_retains_it() {
    let _guard = TEST_LOCK.lock().unwrap();
    for (directory, filename) in ["", "sections/", "notes.tex/deep/"]
        .into_iter()
        .flat_map(|dir| {
            ["main.tex", "文稿.v2.TeX"]
                .into_iter()
                .map(move |name| (dir, name))
        })
    {
        let entry = format!("{directory}{filename}");
        let (dir, filesystem, mut fixture) = setup_compile_fixture("default-pdf-owner", "saved source\n");
        let input = fixture.root.join(&entry);
        fs::create_dir_all(input.parent().unwrap()).unwrap();
        fs::write(&input, "saved source\n").unwrap();
        fixture.entry = RelativePath::parse(&entry).unwrap();
        fixture.refresh_revision(&filesystem);
        let output = input.with_extension("pdf");
        let mut run = 0;
        let executor = Arc::new(MockProcessExecutor::new(move |invocation, _| {
            run += 1;
            let mut pdf = valid_pdf_bytes();
            pdf.extend_from_slice(format!("\n% generation {run}\n").as_bytes());
            write_mock_outputs(invocation, &pdf, "compile transcript\n", false);
            Ok(ok_output(1234, if run == 3 { 1 } else { 0 }, 0))
        }));
        let service = new_test_service(filesystem, dir.path(), executor);
        let mut prior = Vec::new();
        for version in 1..=3 {
            let identity = service
                .start(&fixture.owner, fixture.request(version))
                .unwrap();
            let result = service
                .wait_result(&fixture.owner, &identity, Duration::from_secs(5))
                .unwrap()
                .unwrap();
            if version < 3 {
                let CompileResult::Success { pdf, .. } = result else {
                    panic!("{result:?}")
                };
                let saved =
                    fs::read(&output).expect("PDF exported beside TeX without configuration");
                assert_eq!(saved, pdf);
                assert_ne!(saved, prior, "a later successful build replaces its output");
                prior = saved;
            } else {
                assert!(matches!(result, CompileResult::Failure { .. }));
                assert_eq!(fs::read(&output).unwrap(), prior);
            }
        }
        assert!(!fixture.root.join("build").exists());
        assert!(!input.with_extension("log").exists());
    }
}

#[test]
fn configured_pdf_and_output_directory_override_the_sibling_default() {
    let _guard = TEST_LOCK.lock().unwrap();
    for explicit_pdf in [false, true] {
        let (dir, filesystem, fixture) = setup_compile_fixture("custom-pdf-owner", "saved source\n");
        fs::create_dir(fixture.root.join("build")).unwrap();
        let executor = Arc::new(MockProcessExecutor::new(|invocation, _| {
            write_mock_outputs(invocation, &valid_pdf_bytes(), "clean compile transcript\n", false);
            Ok(ok_output(1234, 0, 0))
        }));
        let service = new_test_service(filesystem, dir.path(), executor);
        let request = fixture.request(1);
        let mut config = CompileWorkspaceConfig::default_for_request(&request);
        config.output_dir = Some(RelativePath::parse("build").unwrap());
        if explicit_pdf {
            config.pdf_path = Some(RelativePath::parse("sections/custom.pdf").unwrap());
        }
        let identity = service
            .start_with_workspace_config(
                &fixture.owner,
                request,
                CompileOverlay::default(),
                config,
                false,
            )
            .unwrap();
        let result = service
            .wait_result(&fixture.owner, &identity, Duration::from_secs(5))
            .unwrap()
            .unwrap();
        assert!(
            matches!(result, CompileResult::Success { .. }),
            "{result:?}"
        );
        assert!(fixture
            .root
            .join(if explicit_pdf {
                "sections/custom.pdf"
            } else {
                "build/main.pdf"
            })
            .exists());
        assert!(!fixture.root.join("main.pdf").exists());
    }
}

fn test_dir() -> TempTestDir {
    TempTestDir::new("modutex-g3-compile")
}

fn setup_compile_fixture(
    owner_label: &str,
    source: &str,
) -> (TempTestDir, Arc<FilesystemService>, WorkspaceFixture) {
    let dir = test_dir();
    let filesystem = new_filesystem(dir.path());
    let fixture = add_workspace(&filesystem, dir.path(), owner_label, source);
    (dir, filesystem, fixture)
}

fn new_test_service(
    filesystem: Arc<FilesystemService>,
    base: &Path,
    executor: Arc<MockProcessExecutor>,
) -> CompileService {
    CompileService::with_executor_for_test(filesystem, create_test_config(base), executor)
        .expect("service")
}

fn ok_output(pid: u32, exit_code: u32, active_processes_after_exit: u32) -> ProcessOutput {
    ProcessOutput {
        pid,
        exit_code,
        logs: ProcessLogs::default(),
        active_processes_after_exit,
    }
}

fn write_mock_outputs(invocation: &ProcessInvocation, pdf: &[u8], log: &str, with_synctex: bool) {
    if let Some(parent) = invocation.output_pdf.parent() {
        fs::create_dir_all(parent).unwrap();
    }
    fs::write(&invocation.output_pdf, pdf).unwrap();
    fs::write(&invocation.engine_log, log).unwrap();
    if with_synctex {
        write_valid_synctex(invocation);
    }
}

fn register_test_run(
    service: &CompileService,
    filesystem: &Arc<FilesystemService>,
    fixture: &WorkspaceFixture,
    run_id_str: &str,
    initial_phase: u8,
) -> (Arc<RunControl>, CompileIdentity, RunScope) {
    let request = fixture.request(1);
    let config = CompileWorkspaceConfig::default_for_request(&request);
    let profile = service
        .inner
        .resolve_profile(request.engine, &config, false)
        .expect("profile");
    let (cancellation, cancellation_token) = cancellation_pair();
    let run_id = RunId::parse(run_id_str).expect("run id");
    let identity = CompileIdentity {
        run_id: run_id.clone(),
        workspace_id: request.workspace_id.clone(),
        entry_path: request.entry_path.clone(),
        document_id: request.document_id.clone(),
        document_version: request.document_version,
        saved_revision: request.saved_revision.clone(),
    };
    let scope = RunScope {
        owner: fixture.owner.clone(),
        workspace_id: request.workspace_id.clone(),
        entry_path: request.entry_path.clone(),
        document_id: request.document_id.clone(),
    };
    let cancel_handle = cancellation.clone();
    let canceller: crate::services::filesystem::SubSystemCanceller = Box::new(move || {
        cancel_handle.cancel();
        Ok(())
    });
    let ticket = filesystem
        .prepare_compile(&fixture.owner, run_id.clone(), &request, canceller)
        .expect("prepare compile ticket");
    let drain_handle = ticket.drain_handle().expect("drain handle");
    let control = Arc::new(RunControl {
        owner: fixture.owner.clone(),
        identity: identity.clone(),
        request,
        scope: scope.clone(),
        profile,
        overlay: CompileOverlay::default(),
        workspace_config: config,
        cancellation,
        cancellation_token,
        cancel_reason: AtomicU8::new(CANCEL_NONE),
        publish_allowed: AtomicBool::new(true),
        admitted: AtomicBool::new(true),
        phase: AtomicU8::new(initial_phase),
        engine_state: AtomicU8::new(ENGINE_NEVER_STARTED),
        preparation_result: Mutex::new(None),
        ticket: Mutex::new(Some(ticket)),
        drain_handle: Mutex::new(Some(drain_handle)),
        run_directory: Mutex::new(None),
        pending_process_error: Mutex::new(None),
        result: Mutex::new(None),
        synctex_result: Mutex::new(None),
        workspace_root_for_redaction: Mutex::new(None),
    });
    let mut state = service.inner.lock_state();
    state.runs.insert(run_id.clone(), Arc::clone(&control));
    state.latest.insert(scope.clone(), run_id);
    drop(state);
    (control, identity, scope)
}

#[test]
fn managed_fontconfig_uses_private_configuration_and_preserves_existing_files() {
    let directory = test_dir();
    let cache = directory.path().join("cache & fonts");
    let environment =
        build_process_environment(&[], &[], None, directory.path(), Some(&cache)).unwrap();
    let path = environment
        .iter()
        .find(|(key, _)| key == "FONTCONFIG_FILE")
        .unwrap()
        .1
        .clone();
    assert_eq!(PathBuf::from(path), directory.path().join("fontconfig.xml"));
    let config = fs::read_to_string(directory.path().join("fontconfig.xml")).unwrap();
    assert!(config.contains("/Fonts</dir>"));
    assert!(config.contains("cache &amp; fonts/fontconfig"));
    assert!(!config.contains("<include"));
    assert!(build_process_environment(&[], &[], None, directory.path(), Some(&cache)).is_err());
    assert_eq!(
        fs::read_to_string(directory.path().join("fontconfig.xml")).unwrap(),
        config
    );
    let system = build_process_environment(&[], &[], None, directory.path(), None).unwrap();
    assert!(!system.iter().any(|(key, _)| key == "FONTCONFIG_FILE"));
    assert!(
        validate_profile_environment(vec![("FONTCONFIG_FILE".into(), "untrusted.xml".into())])
            .is_err()
    );
}

struct WorkspaceFixture {
    owner: OwnerId,
    workspace_id: WorkspaceId,
    entry: RelativePath,
    revision: crate::schemas::protocol::Revision,
    root: PathBuf,
    document_id: DocumentId,
}
impl WorkspaceFixture {
    fn request(&self, version: u64) -> CompileRequest {
        CompileRequest {
            workspace_id: self.workspace_id.clone(),
            entry_path: self.entry.clone(),
            document_id: self.document_id.clone(),
            document_version: DocumentVersion::new(version).expect("safe version"),
            saved_revision: self.revision.clone(),
            engine: Engine::System,
        }
    }
    fn refresh_revision(&mut self, filesystem: &Arc<FilesystemService>) {
        self.revision = filesystem
            .read_file(
                &self.owner,
                &FileRef {
                    workspace_id: self.workspace_id.clone(),
                    path: self.entry.clone(),
                },
            )
            .unwrap()
            .revision;
    }
}
fn new_filesystem(base: &Path) -> Arc<FilesystemService> {
    Arc::new(FilesystemService::new(
        Arc::new(SessionRegistry::new()),
        WorkspaceLeaseCoordinator::new(),
        RecentStore::new(base.join("recent")),
        SettingsStore::new(base.join("settings")),
    ))
}
fn add_workspace(
    filesystem: &Arc<FilesystemService>,
    base: &Path,
    owner_label: &str,
    source: &str,
) -> WorkspaceFixture {
    let owner = OwnerId::from_label(owner_label).expect("trusted test owner");
    let root = base.join(format!("workspace-{owner_label}"));
    fs::create_dir_all(root.join("sections")).expect("create nested source directory");
    fs::write(root.join("main.tex"), source).expect("write entry source");
    fs::write(
        root.join("sections").join("child.tex"),
        "Nested input for the compile snapshot.\n",
    )
    .expect("write nested source");
    let entry = RelativePath::parse("main.tex").expect("safe entry path");
    let opened = filesystem
        .open_workspace_folder(
            &owner,
            &root,
            Some(entry.clone()),
            Timestamp::new(1).expect("safe timestamp"),
        )
        .expect("open test workspace")
        .opened;
    let receipt = filesystem
        .read_file(
            &owner,
            &FileRef {
                workspace_id: opened.id.clone(),
                path: entry.clone(),
            },
        )
        .expect("read entry revision");
    WorkspaceFixture {
        owner,
        workspace_id: opened.id,
        entry,
        revision: receipt.revision,
        root,
        document_id: DocumentId::parse("doc-1").expect("safe document id"),
    }
}

type MockProcessRun =
    dyn FnMut(&ProcessInvocation, &CancellationToken) -> Result<ProcessOutput, ProcessError> + Send;

struct MockProcessExecutor {
    run_fn: Mutex<Box<MockProcessRun>>,
    cacheable: bool,
}
impl MockProcessExecutor {
    fn new<F>(f: F) -> Self
    where
        F: FnMut(&ProcessInvocation, &CancellationToken) -> Result<ProcessOutput, ProcessError>
            + Send
            + 'static,
    {
        Self {
            run_fn: Mutex::new(Box::new(f)),
            cacheable: false,
        }
    }
    fn cacheable<F>(f: F) -> Self
    where
        F: FnMut(&ProcessInvocation, &CancellationToken) -> Result<ProcessOutput, ProcessError>
            + Send
            + 'static,
    {
        Self {
            run_fn: Mutex::new(Box::new(f)),
            cacheable: true,
        }
    }
    fn successful(pdf: Vec<u8>, log: &str) -> Arc<Self> {
        let log = log.to_owned();
        Arc::new(Self::new(move |invocation, _| {
            if let Some(parent) = invocation.output_pdf.parent() {
                fs::create_dir_all(parent).unwrap();
            }
            fs::write(&invocation.output_pdf, &pdf).unwrap();
            fs::write(&invocation.engine_log, &log).unwrap();
            Ok(ProcessOutput {
                pid: 1234,
                exit_code: 0,
                logs: ProcessLogs {
                    stdout: b"mock engine stdout\n".to_vec(),
                    stderr: Vec::new(),
                    stdout_truncated: false,
                    stderr_truncated: false,
                },
                active_processes_after_exit: 0,
            })
        }))
    }
}
impl ProcessExecutor for MockProcessExecutor {
    fn run(
        &self,
        invocation: &ProcessInvocation,
        cancellation: &CancellationToken,
    ) -> Result<ProcessOutput, ProcessError> {
        lock_recover(&self.run_fn)(invocation, cancellation)
    }

    fn supports_artifact_cache(&self) -> bool {
        self.cacheable
    }
}
fn valid_pdf_bytes() -> Vec<u8> {
    b"%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n".to_vec()
}

fn write_valid_synctex(invocation: &ProcessInvocation) {
    use std::io::Write;
    let source = invocation.working_directory.join("main.tex");
    let text = format!(
        "SyncTeX Version:1\nInput:1:{}\nOutput:pdf\nContent:\n{{1\n}}\nPostamble:\nCount:0\n",
        source.to_str().unwrap()
    );
    let mut encoder = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
    encoder.write_all(text.as_bytes()).unwrap();
    fs::write(
        invocation.output_synctex.as_ref().unwrap(),
        encoder.finish().unwrap(),
    )
    .unwrap();
}

fn repository_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .ancestors()
        .take(8)
        .find(|root| {
            root.join("apps/desktop-tauri/Cargo.toml").is_file()
                && root.join("apps/frontend").is_dir()
                && root
                    .join("packages/frontend-contracts/src/schemas/types.ts")
                    .is_file()
                && root.join("vendor").is_dir()
        })
        .expect("locate repository root using Cargo, frontend, contracts, and vendor markers")
        .to_path_buf()
}

fn fixed_vendor_tectonic() -> PathBuf {
    repository_root().join("vendor/tectonic/windows-x64/tectonic.exe")
}

fn create_test_system_profile(base: &Path) -> SystemProfile {
    let exe = env::current_exe().expect("test executable");
    let search = base.join("search");
    fs::create_dir_all(&search).expect("create search dir");
    SystemProfile::new(
        SystemTool::LatexMk,
        exe,
        vec![
            SystemArgument::Literal(OsString::from("-pdf")),
            SystemArgument::OutputDirectory,
            SystemArgument::EntryPath,
        ],
        vec![search],
        Vec::new(),
        Duration::from_secs(60),
        None,
    )
    .expect("valid system profile")
}
fn create_test_managed_profile(base: &Path) -> ManagedProfile {
    let exe = env::current_exe().expect("test executable");
    let cache = base.join("cache");
    let search = base.join("search");
    fs::create_dir_all(&cache).expect("create cache dir");
    fs::create_dir_all(&search).expect("create search dir");
    ManagedProfile::new(exe, cache, vec![search], Vec::new()).expect("valid managed profile")
}
fn create_test_config(base: &Path) -> TrustedCompileConfig {
    let temp_root = base.join("temp_root");
    fs::create_dir_all(&temp_root).expect("create temp root");
    TrustedCompileConfig::new(
        temp_root,
        Some(create_test_managed_profile(base)),
        Some(create_test_system_profile(base)),
    )
    .expect("valid config")
}

fn assert_unproven_process_output(owner_label: &str, pid: u32, active_processes_after_exit: u32) {
    let (dir, filesystem, fixture) = setup_compile_fixture(owner_label, "saved entry source\n");
    let cleanup_proven = Arc::new(AtomicBool::new(false));
    let executor = Arc::new(MockProcessExecutor::new(move |invocation, _| {
        write_mock_outputs(invocation, &valid_pdf_bytes(), "invalid process output test\n", false);
        Ok(ok_output(pid, 0, active_processes_after_exit))
    }));
    let service = new_test_service(Arc::clone(&filesystem), dir.path(), executor);
    let (control, identity, scope) = register_test_run(
        &service,
        &filesystem,
        &fixture,
        &format!("run-{owner_label}"),
        PHASE_PREPARING,
    );

    assert!(!service.inner.execute(&control));
    assert_eq!(control.phase.load(Ordering::Acquire), PHASE_UNPROVEN);
    assert_eq!(
        control.engine_state.load(Ordering::Acquire),
        ENGINE_MAY_BE_RUNNING
    );
    assert!(lock_recover(&control.result).is_none());
    assert!(lock_recover(&control.ticket).is_some());
    assert!(filesystem.has_undrained_cleanup(&fixture.workspace_id));
    {
        let state = service.inner.lock_state();
        assert!(state
            .runs
            .get(&identity.run_id)
            .is_some_and(|run| Arc::ptr_eq(run, &control)));
    }
    {
        let directory = lock_recover(&control.run_directory);
        let directory = directory.as_ref().expect("retained compile directory");
        assert!(directory.root.is_dir());
        assert!(!directory.allow_cleanup);
        assert!(!directory.removed);
    }

    // This mock never starts a process. The test releases its fixture only
    // after explicitly recording that mock-only cleanup proof.
    cleanup_proven.store(true, Ordering::Release);
    assert!(cleanup_proven.load(Ordering::Acquire));
    let mut directory = lock_recover(&control.run_directory)
        .take()
        .expect("retained compile directory");
    directory.allow_cleanup = true;
    directory.remove_owned().expect("mock cleanup proof");
    drop(directory);

    let mut ticket = lock_recover(&control.ticket)
        .take()
        .expect("retained compile ticket");
    ticket
        .finish_drain_with(|| {
            if cleanup_proven.load(Ordering::Acquire) {
                Ok(())
            } else {
                Err("mock process cleanup is not proven".to_owned())
            }
        })
        .expect("release ticket after mock cleanup proof");
    let drain_handle = lock_recover(&control.drain_handle)
        .take()
        .expect("retained drain handle");
    drain_handle
        .finish_drain_with(|| {
            if cleanup_proven.load(Ordering::Acquire) {
                Ok(())
            } else {
                Err("mock process cleanup is not proven".to_owned())
            }
        })
        .expect("release drain handle after mock cleanup proof");
    assert!(!filesystem.has_undrained_cleanup(&fixture.workspace_id));
    assert!(lock_recover(&control.result).is_none());
    {
        let mut state = service.inner.lock_state();
        state.runs.remove(&identity.run_id);
        state.latest.remove(&scope);
    }
}

#[test]
fn invalid_process_output_retains_the_run_directory_and_workspace_lease() {
    let _guard = TEST_LOCK.lock().unwrap();
    assert_unproven_process_output("invalid-pid-owner", 0, 0);
    assert_unproven_process_output("active-process-owner", 1234, 1);
}

#[test]
fn test_successful_system_compile_and_separate_synctex_delivery() {
    let _guard = TEST_LOCK.lock().unwrap();
    let (dir, filesystem, fixture) = setup_compile_fixture("success-owner", "saved entry source\n");
    let executor = Arc::new(MockProcessExecutor::new(|invocation, _| {
        write_mock_outputs(invocation, &valid_pdf_bytes(), "clean compile transcript\n", true);
        Ok(ok_output(1234, 0, 0))
    }));
    let service = new_test_service(filesystem, dir.path(), executor);
    let identity = service
        .start(&fixture.owner, fixture.request(1))
        .expect("start");
    let delivery = service
        .wait_result_with_artifacts(&fixture.owner, &identity, Duration::from_secs(5))
        .expect("wait")
        .expect("delivery");
    assert!(
        matches!(&delivery.result, CompileResult::Success { identity: result_identity, .. } if result_identity == &identity)
    );
    use std::io::Read;
    let artifact = delivery
        .synctex
        .as_deref()
        .expect("separate normalized SyncTeX artifact");
    let mut normalized = String::new();
    flate2::read::GzDecoder::new(artifact)
        .read_to_string(&mut normalized)
        .unwrap();
    assert!(normalized.contains("Input:1:main.tex\n"));
    assert!(!normalized.contains("modutex-g3-compile-"));
    assert!(matches!(
        service.take_result(&fixture.owner, &identity),
        Err(CompileServiceError::UnknownRun)
    ));
}

#[test]
fn test_wait_result_rejects_retrieval_after_consumption() {
    let _guard = TEST_LOCK.lock().unwrap();
    let (dir, filesystem, fixture) = setup_compile_fixture("one-shot-owner", "saved entry source\n");
    let service = new_test_service(
        filesystem,
        dir.path(),
        MockProcessExecutor::successful(valid_pdf_bytes(), "one-shot compile\n"),
    );
    let identity = service
        .start(&fixture.owner, fixture.request(1))
        .expect("start");

    let result = service
        .wait_result(&fixture.owner, &identity, Duration::from_secs(5))
        .expect("wait")
        .expect("compile result");
    assert!(matches!(
        &result,
        CompileResult::Success { pdf, .. } if pdf.starts_with(b"%PDF-")
    ));
    assert!(matches!(
        service.wait_result(&fixture.owner, &identity, Duration::from_secs(1)),
        Err(CompileServiceError::UnknownRun)
    ));
}

#[test]
fn test_unsaved_overlay_is_staged_without_writing_workspace_bytes() {
    let _guard = TEST_LOCK.lock().unwrap();
    let (dir, filesystem, fixture) = setup_compile_fixture("overlay-owner", "saved entry source\n");
    let entry_bytes = b"unsaved entry source\n".to_vec();
    let child_bytes = b"unsaved child source\n".to_vec();
    let expected_entry = entry_bytes.clone();
    let expected_child = child_bytes.clone();
    let executor = Arc::new(MockProcessExecutor::new(move |invocation, _| {
        assert_eq!(
            fs::read(invocation.working_directory.join("main.tex")).unwrap(),
            expected_entry
        );
        assert_eq!(
            fs::read(invocation.working_directory.join("sections").join("child.tex")).unwrap(),
            expected_child
        );
        write_mock_outputs(invocation, &valid_pdf_bytes(), "overlay compile ok\n", true);
        Ok(ok_output(1235, 0, 0))
    }));
    let service = new_test_service(Arc::clone(&filesystem), dir.path(), executor);
    let request = fixture.request(2);
    let overlay = CompileOverlay {
        entry: Some(CompileOverlayEntry {
            document_id: request.document_id.clone(),
            document_version: request.document_version,
            bytes: entry_bytes,
        }),
        files: vec![CompileOverlayFile {
            path: RelativePath::parse("sections/child.tex").unwrap(),
            bytes: child_bytes,
        }],
    };
    let identity = service
        .start_with_overlay(&fixture.owner, request, overlay)
        .expect("start overlay compile");
    let delivery = service
        .wait_result_with_artifacts(&fixture.owner, &identity, Duration::from_secs(5))
        .expect("wait")
        .expect("delivery");
    assert!(matches!(delivery.result, CompileResult::Success { .. }));
    assert!(delivery.synctex.is_some());
    assert_eq!(
        fs::read(fixture.root.join("main.tex")).unwrap(),
        b"saved entry source\n"
    );
    assert_eq!(
        fs::read(fixture.root.join("sections").join("child.tex")).unwrap(),
        b"Nested input for the compile snapshot.\n"
    );
}

#[test]
fn test_changed_dependency_suppresses_success_and_synctex() {
    let _guard = TEST_LOCK.lock().unwrap();
    let (dir, filesystem, fixture) = setup_compile_fixture("stale-input-owner", "saved entry source\n");
    let changed = fixture.root.join("sections").join("child.tex");
    let executor = Arc::new(MockProcessExecutor::new(move |invocation, _| {
        write_mock_outputs(invocation, &valid_pdf_bytes(), "compile completed\n", true);
        fs::write(&changed, b"changed outside captured snapshot\n").unwrap();
        Ok(ok_output(1236, 0, 0))
    }));
    let service = new_test_service(filesystem, dir.path(), executor);
    let identity = service
        .start(&fixture.owner, fixture.request(1))
        .expect("start");
    let delivery = service
        .wait_result_with_artifacts(&fixture.owner, &identity, Duration::from_secs(5))
        .expect("wait")
        .expect("delivery");
    assert!(matches!(delivery.result, CompileResult::Failure { .. }));
    assert!(delivery.synctex.is_none());
}

#[test]
fn test_invalid_tex_entry_is_rejected() {
    let _guard = TEST_LOCK.lock().unwrap();
    let (dir, filesystem, fixture) = setup_compile_fixture("invalid-owner", "entry\n");
    let service = new_test_service(
        filesystem,
        dir.path(),
        MockProcessExecutor::successful(valid_pdf_bytes(), "ok\n"),
    );
    let mut request = fixture.request(1);
    request.entry_path = RelativePath::parse("file.pdf").unwrap();
    assert_eq!(
        service.start(&fixture.owner, request).unwrap_err(),
        CompileServiceError::InvalidRequest("entryPath must name a TeX source")
    );
}

#[test]
fn test_cancelled_service_does_not_publish_success() {
    let _guard = TEST_LOCK.lock().unwrap();
    let (dir, filesystem, fixture) = setup_compile_fixture("cancel-owner", "saved source\n");
    let pair = Arc::new((Mutex::new(false), Condvar::new()));
    let entered = Arc::clone(&pair);
    let executor = Arc::new(MockProcessExecutor::new(move |_, cancellation| {
        let (lock, cvar) = &*entered;
        let mut started = lock.lock().unwrap();
        *started = true;
        cvar.notify_all();
        // Let the test observe entry and issue cancellation before waiting.
        drop(started);
        while !cancellation.is_cancelled() {
            thread::sleep(Duration::from_millis(10));
        }
        Err(ProcessError {
            kind: ProcessErrorKind::Cancelled,
            cause: None,
            detail: "cancelled".into(),
            exit_code: None,
            logs: ProcessLogs::default(),
            cleanup: CleanupProof::JobDrained,
            pending_cleanup: None,
        })
    }));
    let service = new_test_service(filesystem, dir.path(), executor);
    let identity = service
        .start(&fixture.owner, fixture.request(1))
        .expect("start");
    {
        let (lock, cvar) = &*pair;
        let mut started = lock.lock().unwrap();
        while !*started {
            started = cvar.wait(started).unwrap();
        }
    }
    assert!(service.cancel(&fixture.owner, &identity).unwrap());
    let result = service
        .wait_result(&fixture.owner, &identity, Duration::from_secs(5))
        .expect("wait");
    assert!(matches!(result, Some(CompileResult::Cancelled { .. })));
}

#[test]
fn test_document_overlay_requires_matching_identity_and_version() {
    let request = CompileRequest {
        workspace_id: WorkspaceId::parse("ws-1").unwrap(),
        entry_path: RelativePath::parse("main.tex").unwrap(),
        document_id: DocumentId::parse("doc-1").unwrap(),
        document_version: DocumentVersion::new(2).unwrap(),
        saved_revision: crate::schemas::protocol::Revision::parse("rev-1").unwrap(),
        engine: Engine::System,
    };
    let overlay = CompileOverlay {
        entry: Some(CompileOverlayEntry {
            document_id: DocumentId::parse("doc-2").unwrap(),
            document_version: DocumentVersion::new(2).unwrap(),
            bytes: b"x".to_vec(),
        }),
        files: Vec::new(),
    };
    assert!(matches!(
        validate_overlay(&request, &overlay),
        Err(CompileServiceError::InvalidRequest(_))
    ));
}

#[test]
fn test_recover_after_panic_with_never_started_engine_drains_lease() {
    let _guard = TEST_LOCK.lock().unwrap();
    let (dir, filesystem, fixture) = setup_compile_fixture("panic-recovery-owner", "saved source\n");
    let service = new_test_service(
        Arc::clone(&filesystem),
        dir.path(),
        MockProcessExecutor::successful(valid_pdf_bytes(), "ok\n"),
    );
    let (control, identity, _) = register_test_run(
        &service,
        &filesystem,
        &fixture,
        "mtx-panic-recovery-1",
        PHASE_RUNNING,
    );
    assert!(filesystem.has_undrained_cleanup(&fixture.workspace_id));
    let terminal = service.inner.recover_after_panic(&control);
    assert!(terminal);
    let result = service
        .take_result(&fixture.owner, &identity)
        .expect("take")
        .expect("result");
    assert!(matches!(result, CompileResult::Failure { .. }));
    assert!(!filesystem.has_undrained_cleanup(&fixture.workspace_id));
}

#[cfg(all(windows, target_arch = "x86_64"))]
mod native_tests {
    use super::*;

    static NATIVE_TEST_LOCK: Mutex<()> = Mutex::new(());

    // This test is also the real child executable for the native runner
    // regression below. Ordinary test-harness invocation has no `--`
    // separator and therefore performs no work.
    #[test]
    fn native_compile_helper() {
        let arguments = env::args_os().collect::<Vec<_>>();
        let Some(separator) = arguments
            .iter()
            .position(|argument| argument == std::ffi::OsStr::new("--"))
        else {
            return;
        };
        if arguments
            .get(separator + 1)
            .and_then(|value| value.to_str())
            != Some("write-pdf")
        {
            return;
        }
        let output = PathBuf::from(
            arguments
                .get(separator + 2)
                .expect("native compile helper output directory"),
        );
        fs::write(output.join("main.pdf"), valid_pdf_bytes())
            .expect("write native compile helper PDF");
        fs::write(
            output.join("main.log"),
            "native process-tree compile helper\n",
        )
        .expect("write native compile helper log");
    }

    #[test]
    fn native_process_tree_compile_releases_task_and_staging() {
        let _guard = NATIVE_TEST_LOCK.lock().unwrap();
        let (dir, filesystem, fixture) = setup_compile_fixture("native-runner-owner", "saved entry source\n");
        let executable = env::current_exe().expect("native test executable");
        let profile = SystemProfile::new(
            SystemTool::TrustedCustom,
            executable,
            vec![
                SystemArgument::Literal(OsString::from("--exact")),
                SystemArgument::Literal(OsString::from(
                    "services::compile_service::tests::native_tests::native_compile_helper",
                )),
                SystemArgument::Literal(OsString::from("--nocapture")),
                SystemArgument::Literal(OsString::from("--")),
                SystemArgument::Literal(OsString::from("write-pdf")),
                SystemArgument::OutputDirectory,
                SystemArgument::EntryPath,
            ],
            Vec::new(),
            Vec::new(),
            Duration::from_secs(30),
            None,
        )
        .expect("valid test-only trusted helper profile");
        let temporary_root = dir.path().join("native-compile-temp");
        let config = TrustedCompileConfig::new(temporary_root.clone(), None, Some(profile))
            .expect("trusted test configuration");
        let service =
            CompileService::new(Arc::clone(&filesystem), config).expect("native compile service");

        let identity = service
            .start(&fixture.owner, fixture.request(1))
            .expect("start native process-tree compile");
        let result = service
            .wait_result(&fixture.owner, &identity, Duration::from_secs(45))
            .expect("wait for native process-tree compile")
            .expect("native compile result");
        assert!(
            matches!(result, CompileResult::Success { .. }),
            "native runner result: {result:?}"
        );
        assert!(!filesystem.has_undrained_cleanup(&fixture.workspace_id));
        assert!(
            fs::read_dir(&temporary_root)
                .expect("inspect compile staging root")
                .next()
                .is_none(),
            "native compile staging directory must be removed before settlement"
        );
    }

    #[test]
    fn vendor_tectonic_compiles_and_reuses_test_owned_warm_cache() {
        let _guard = NATIVE_TEST_LOCK.lock().unwrap();
        let (dir, filesystem, fixture) = setup_compile_fixture(
            "vendor-tectonic-owner",
            "\\documentclass{article}\n\\begin{document}\nG3 native integration.\n\\end{document}\n",
        );
        let executable = fixed_vendor_tectonic();
        assert!(
            executable.is_file(),
            "fixed vendor Tectonic executable is missing: {}",
            executable.display()
        );

        // Keep mutable engine cache state under this test's isolated directory.
        // The first real compile warms it; the second verifies warm-timeout selection.
        let cache = dir.path().join("tectonic-cache");
        fs::create_dir(&cache).expect("create test-owned Tectonic cache");
        assert!(!has_cached_latex_format(&cache).unwrap());
        let temporary_root = dir.path().join("tectonic-compile-temp");
        let first_profile =
            ManagedProfile::new(executable.clone(), cache.clone(), Vec::new(), Vec::new())
                .expect("fixed vendor managed profile")
                .with_test_bundle(crate::services::test_bundle::verified_path());
        let first_config =
            TrustedCompileConfig::new(temporary_root.clone(), Some(first_profile), None)
                .expect("first managed configuration");
        let first_service = CompileService::new(Arc::clone(&filesystem), first_config)
            .expect("first managed compile service");
        let mut first_request = fixture.request(1);
        first_request.engine = Engine::Managed;
        let first_identity = first_service
            .start(&fixture.owner, first_request)
            .expect("start first vendor Tectonic compile");
        let first_result = first_service
            .wait_result(&fixture.owner, &first_identity, Duration::from_secs(360))
            .expect("wait for first vendor Tectonic compile")
            .expect("first vendor Tectonic result");
        assert!(
            matches!(first_result, CompileResult::Success { .. }),
            "first vendor Tectonic result: {first_result:?}"
        );
        assert!(
            has_cached_latex_format(&cache).expect("inspect verified Tectonic cache"),
            "the first compile must populate test-owned warm-format evidence"
        );
        drop(first_service);

        let warm_profile = ManagedProfile::new(executable, cache.clone(), Vec::new(), Vec::new())
            .expect("fixed vendor managed profile")
            .with_test_bundle(crate::services::test_bundle::verified_path())
            .with_timeouts(Duration::from_millis(1), Duration::from_secs(120))
            .expect("bounded test-only warm timeout");
        let warm_config =
            TrustedCompileConfig::new(temporary_root.clone(), Some(warm_profile), None)
                .expect("warm managed configuration");
        let warm_service = CompileService::new(Arc::clone(&filesystem), warm_config)
            .expect("warm managed compile service");
        let mut warm_request = fixture.request(2);
        warm_request.engine = Engine::Managed;
        let warm_identity = warm_service
            .start(&fixture.owner, warm_request)
            .expect("start warm vendor Tectonic compile");
        let warm_result = warm_service
            .wait_result(&fixture.owner, &warm_identity, Duration::from_secs(150))
            .expect("wait for warm vendor Tectonic compile")
            .expect("warm vendor Tectonic result");
        assert!(
            matches!(warm_result, CompileResult::Success { .. }),
            "warm vendor Tectonic result: {warm_result:?}"
        );
        assert!(!filesystem.has_undrained_cleanup(&fixture.workspace_id));
        assert!(
            fs::read_dir(&temporary_root)
                .expect("inspect Tectonic staging root")
                .next()
                .is_none(),
            "Tectonic staging directory must be removed before settlement"
        );
    }
}

#[test]
fn custom_executable_resolution_accepts_bare_names_and_quoted_absolute_paths() {
    let dir = test_dir();
    let bin = dir.path().join("owned custom tools");
    fs::create_dir_all(&bin).expect("create owned executable directory");
    let test_executable = env::current_exe().expect("test executable");
    let latexmk = bin.join("latexmk.exe");
    let lualatex = bin.join("lualatex.EXE");
    fs::copy(&test_executable, &latexmk).expect("create owned latexmk executable fixture");
    fs::copy(&test_executable, &lualatex).expect("create owned lualatex executable fixture");
    let path_value = bin.as_os_str();

    let trusted_latexmk = resolve_trusted_executable(&latexmk).expect("trusted latexmk fixture");
    assert_eq!(
        resolve_custom_executable("latexmk", Some(path_value)).unwrap(),
        trusted_latexmk
    );
    assert_eq!(
        resolve_custom_executable("latexmk.exe", Some(path_value)).unwrap(),
        trusted_latexmk
    );

    let trusted_lualatex = resolve_trusted_executable(&lualatex).expect("trusted lualatex fixture");
    assert_eq!(
        resolve_custom_executable("lualatex", Some(path_value)).unwrap(),
        trusted_lualatex
    );
    assert_eq!(
        resolve_custom_executable("lualatex.EXE", Some(path_value)).unwrap(),
        trusted_lualatex
    );

    let command = format!("\"{}\" {{out}} {{main}}", lualatex.display());
    let _profile =
        custom_system_profile(&command).expect("quoted absolute executable path with spaces");
}

#[test]
fn custom_executable_resolution_rejects_relative_paths_and_scripts() {
    let dir = test_dir();
    let bin = dir.path().join("owned executables");
    fs::create_dir_all(&bin).expect("create owned executable directory");
    let script = bin.join("compile.cmd");
    fs::write(&script, b"@echo off\n").expect("create owned script fixture");

    assert!(matches!(
        resolve_custom_executable(r".\compile.exe", Some(bin.as_os_str())),
        Err(CompileServiceError::InvalidConfiguration(
            "custom executable must be absolute or a PATH name"
        ))
    ));
    assert!(matches!(
        resolve_custom_executable("compile.cmd", Some(bin.as_os_str())),
        Err(CompileServiceError::InvalidConfiguration(
            "custom executable must be a native Windows executable"
        ))
    ));
    assert!(matches!(
        resolve_custom_executable(script.to_str().unwrap(), Some(bin.as_os_str())),
        Err(CompileServiceError::InvalidConfiguration(
            "custom executable must be a native Windows executable"
        ))
    ));

    let name = format!("modutex-owned-{}.exe", Uuid::new_v4().simple());
    fs::copy(
        env::current_exe().expect("test executable"),
        bin.join(&name),
    )
    .expect("create owned current-directory lookup fixture");
    let bare_name = name.strip_suffix(".exe").unwrap();
    assert!(matches!(
        resolve_custom_executable(bare_name, Some(std::ffi::OsStr::new("."))),
        Err(CompileServiceError::InvalidConfiguration(
            "custom executable is missing or unsafe"
        ))
    ));
}

#[test]
fn retiring_a_run_evicts_previous_results_and_rejects_late_cache_writes() {
    let _guard = TEST_LOCK.lock().unwrap();
    for reason in [CANCEL_OWNER_REVOKED, CANCEL_WORKSPACE_CLOSED, CANCEL_SERVICE_DROPPED] {
        let (dir, filesystem, ws) = setup_compile_fixture("retire", "saved");
        let executor = Arc::new(MockProcessExecutor::new(|_, _| unreachable!()));
        let service = new_test_service(Arc::clone(&filesystem), dir.path(), executor);
        let (control, _, _) = register_test_run(&service, &filesystem, &ws, "retire-1", PHASE_RUNNING);
        let inner = &service.inner;
        let write = || inner.cache_if_active(&control, [7; 32], CachedCompileArtifact {
            pdf: valid_pdf_bytes(), log: String::new(), diagnostics: vec![], synctex: None,
        });
        let present = || lock_recover(&inner.artifact_cache).get(&[7; 32]).is_some();
        write();
        assert!(present());
        match reason {
            CANCEL_OWNER_REVOKED => assert_eq!(service.revoke_owner(&ws.owner), 1),
            CANCEL_WORKSPACE_CLOSED => assert_eq!(service.close_workspace(&ws.owner, &ws.workspace_id), 1),
            _ => inner.shutdown(),
        }
        assert_eq!(control.cancel_reason.load(Ordering::Acquire), reason);
        assert!(!present());
        write();
        assert!(!present());
        assert!(inner.recover_after_panic(&control));
        assert!(!filesystem.has_undrained_cleanup(&ws.workspace_id));
    }
}

#[test]
fn compile_cache_reuses_identical_inputs_and_invalidates_on_any_dependency_change() {
    let _guard = TEST_LOCK.lock().unwrap();
    let (dir, filesystem, mut fixture) = setup_compile_fixture(
        "compile-cache-owner",
        "\\documentclass{article}\n\\begin{document}\nHello cache.\n\\end{document}\n",
    );
    fs::create_dir_all(fixture.root.join("assets")).unwrap();
    fs::write(fixture.root.join("assets/logo.png"), b"\x89PNG\r\n\x1a\nAAA").unwrap();
    fs::write(fixture.root.join("assets/custom.ttf"), b"OTTOFONT1").unwrap();
    fs::write(fixture.root.join("refs.bib"), b"@article{k,title={A}}\n").unwrap();

    let invocations = Arc::new(AtomicUsize::new(0));
    let invocations_ref = Arc::clone(&invocations);
    let executor = Arc::new(MockProcessExecutor::cacheable(move |invocation, _| {
        let count = invocations_ref.fetch_add(1, Ordering::AcqRel) + 1;
        let mut pdf = valid_pdf_bytes();
        pdf.extend_from_slice(format!("\n% cached-run-{count}\n").as_bytes());
        write_mock_outputs(invocation, &pdf, &format!("run {count} ok\n"), true);
        Ok(ok_output(4321, 0, 0))
    }));
    let service = new_test_service(Arc::clone(&filesystem), dir.path(), executor);

    let version_counter = std::cell::Cell::new(0u64);
    let compile = |ws: &WorkspaceFixture, overlay: CompileOverlay, hit: bool| {
        let version = version_counter.get() + 1;
        version_counter.set(version);
        let before = invocations.load(Ordering::Acquire);
        let id = service.start_with_overlay(&ws.owner, ws.request(version), overlay).unwrap();
        let delivery = service.wait_result_with_artifacts(&ws.owner, &id, Duration::from_secs(5))
            .unwrap().expect("compile delivery");
        let CompileResult::Success { pdf, identity, .. } = delivery.result else {
            panic!("compile {version} failed");
        };
        assert_eq!(identity, id);
        assert_eq!(invocations.load(Ordering::Acquire), before + usize::from(!hit), "run {version}");
        let timings = service.last_timings().unwrap();
        assert_eq!(timings.cache_hit, hit, "run {version}");
        if hit {
            assert_eq!((timings.stage_us, timings.engine_us, timings.artifacts_us), (0, 0, 0));
        }
        (pdf, delivery.synctex.expect("SyncTeX"))
    };

    let first = compile(&fixture, CompileOverlay::default(), false);
    assert_eq!(first, compile(&fixture, CompileOverlay::default(), true));
    for (name, bytes) in [
        ("assets/logo.png", b"\x89PNG\r\n\x1a\nBBB".as_slice()),
        ("assets/custom.ttf", b"OTTOFONT2"),
        ("refs.bib", b"@article{k,title={B}}\n"),
    ] {
        fs::write(fixture.root.join(name), bytes).unwrap();
        compile(&fixture, CompileOverlay::default(), false);
    }
    fs::create_dir_all(fixture.root.join("empty-dir")).unwrap();
    compile(&fixture, CompileOverlay::default(), false);
    for primitive in [r"\time", r"\pdfcreationdate"] {
        fs::write(fixture.root.join("main.tex"), format!("\\documentclass{{article}}\n\\begin{{document}}\n{primitive}\n\\end{{document}}\n")).unwrap();
        fixture.refresh_revision(&filesystem);
        for _ in 0..2 {
            compile(&fixture, CompileOverlay::default(), false);
        }
    }

    // Two roots under one owner with every disk file replaced by identical overlays.
    // No file ID or saved revision can accidentally distinguish their cache keys.
    let same_owner = |name: &str| add_workspace(&filesystem, &dir.path().join(name), "compile-cache-owner", "saved");
    let a = same_owner("a");
    let b = same_owner("b");
    assert_ne!(a.workspace_id, b.workspace_id);
    for (ws, child, hit) in [
        (&a, "one", false), (&a, "one", true), (&b, "one", false), (&b, "one", true),
        (&a, "two", false), (&a, "one", true), (&a, r"\time", false), (&a, r"\time", false),
    ] {
        let overlay = CompileOverlay {
            entry: Some(CompileOverlayEntry {
                document_id: ws.document_id.clone(),
                document_version: DocumentVersion::new(version_counter.get() + 1).unwrap(),
                bytes: br"\input{sections/child.tex}\input{extra}".to_vec(),
            }),
            files: vec![
                CompileOverlayFile { path: RelativePath::parse("sections/child.tex").unwrap(), bytes: b"nested".to_vec() },
                CompileOverlayFile { path: RelativePath::parse("extra").unwrap(), bytes: child.as_bytes().to_vec() },
            ],
        };
        compile(ws, overlay, hit);
    }
}
