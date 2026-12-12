// SPDX-License-Identifier: Apache-2.0
//! ConPTY backend for `portable-pty` with kernel-atomic Job Object
//! containment. The process is assigned by `PROC_THREAD_ATTRIBUTE_JOB_LIST`
//! as part of `CreateProcessW`; it is never launched first and assigned later.

use anyhow::{anyhow, bail, Result};
use portable_pty::{Child, ChildKiller, ExitStatus, MasterPty, PtySize};
use std::{
    ffi::{c_void, OsStr, OsString},
    fs::{self, File},
    io::{self, Read, Write},
    mem::size_of,
    os::windows::{
        ffi::OsStrExt,
        io::{AsRawHandle, FromRawHandle, OwnedHandle, RawHandle},
    },
    path::{Path, PathBuf},
    ptr::{null, null_mut},
    sync::{Arc, Mutex},
    thread,
    time::{Duration, Instant},
};

use windows_sys::Win32::{
    Foundation::{
        CloseHandle, HANDLE as Handle, INVALID_HANDLE_VALUE, WAIT_FAILED, WAIT_OBJECT_0,
        WAIT_TIMEOUT,
    },
    Storage::FileSystem::GetShortPathNameW,
    System::{
        Console::{ClosePseudoConsole, CreatePseudoConsole, ResizePseudoConsole, COORD, HPCON},
        JobObjects::{
            CreateJobObjectW, JobObjectBasicAccountingInformation,
            JobObjectExtendedLimitInformation, QueryInformationJobObject, SetInformationJobObject,
            TerminateJobObject, JOBOBJECT_BASIC_ACCOUNTING_INFORMATION,
            JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        },
        Pipes::CreatePipe,
        Threading::{
            CreateProcessW, DeleteProcThreadAttributeList, GetExitCodeProcess,
            InitializeProcThreadAttributeList, UpdateProcThreadAttribute, WaitForSingleObject,
            EXTENDED_STARTUPINFO_PRESENT, PROCESS_INFORMATION, PROC_THREAD_ATTRIBUTE_JOB_LIST,
            PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE, STARTF_USESTDHANDLES, STARTUPINFOEXW,
            STARTUPINFOW,
        },
    },
};

/// Win32 wide strings are limited to 32,767 UTF-16 code units including NUL.
const MAX_WIN32_STRING_UTF16: usize = 32_767;
const MAX_PATH: usize = 260;

fn win32_error(operation: &str) -> anyhow::Error {
    anyhow!("{operation}: {}", io::Error::last_os_error())
}

fn pty_coord(size: PtySize) -> Result<COORD> {
    if size.cols == 0
        || size.rows == 0
        || size.cols > i16::MAX as u16
        || size.rows > i16::MAX as u16
    {
        bail!("invalid ConPTY dimensions {}x{}", size.cols, size.rows);
    }
    Ok(COORD {
        X: size.cols as i16,
        Y: size.rows as i16,
    })
}

fn os_units(value: &OsStr, label: &str, allow_empty: bool) -> Result<Vec<u16>> {
    let units: Vec<u16> = value.encode_wide().collect();
    if (!allow_empty && units.is_empty()) || units.contains(&0) {
        bail!("{label} is empty or contains an embedded NUL");
    }
    if units.len() >= MAX_WIN32_STRING_UTF16 {
        bail!("{label} exceeds the Win32 UTF-16 length limit");
    }
    Ok(units)
}

fn nul_terminated_wide(value: &OsStr, label: &str) -> Result<Vec<u16>> {
    let mut units = os_units(value, label, false)?;
    units.push(0);
    Ok(units)
}

fn append_backslashes(output: &mut Vec<u16>, count: usize) {
    output.extend(std::iter::repeat_n(b'\\' as u16, count));
}

/// Appends one argument using the Windows CRT backslash/quote rules. Quoting
/// every argument also preserves empty strings and arguments ending in `\`.
fn append_quoted_argument(output: &mut Vec<u16>, argument: &OsStr, label: &str) -> Result<()> {
    let units = os_units(argument, label, true)?;
    output.push(b'"' as u16);
    let mut backslashes = 0usize;

    for unit in units {
        if unit == b'\\' as u16 {
            backslashes += 1;
            continue;
        }
        if unit == b'"' as u16 {
            let escaped = backslashes
                .checked_mul(2)
                .and_then(|count| count.checked_add(1))
                .ok_or_else(|| anyhow!("{label} quoting overflow"))?;
            append_backslashes(output, escaped);
            output.push(unit);
        } else {
            append_backslashes(output, backslashes);
            output.push(unit);
        }
        backslashes = 0;
    }

    let trailing_backslashes = backslashes
        .checked_mul(2)
        .ok_or_else(|| anyhow!("{label} quoting overflow"))?;
    append_backslashes(output, trailing_backslashes);
    output.push(b'"' as u16);
    Ok(())
}

fn build_command_line(executable: &OsStr, arguments: &[OsString]) -> Result<Vec<u16>> {
    let mut command_line = Vec::new();
    append_quoted_argument(&mut command_line, executable, "application name")?;
    if command_line.len() >= MAX_WIN32_STRING_UTF16 {
        bail!("command line exceeds the Win32 UTF-16 length limit");
    }

    for argument in arguments {
        command_line.push(b' ' as u16);
        append_quoted_argument(&mut command_line, argument, "shell argument")?;
        if command_line.len() >= MAX_WIN32_STRING_UTF16 {
            bail!("command line exceeds the Win32 UTF-16 length limit");
        }
    }

    command_line.push(0);
    Ok(command_line)
}

fn canonical_native_path(path: &Path, directory: bool, label: &str) -> Result<PathBuf> {
    let _ = os_units(path.as_os_str(), label, false)?;
    if !path.is_absolute() {
        bail!("{label} must be an absolute path");
    }
    let canonical = fs::canonicalize(path)
        .map_err(|error| anyhow!("verify {label} {}: {error}", path.display()))?;
    let metadata = fs::metadata(&canonical)
        .map_err(|error| anyhow!("inspect verified {label} {}: {error}", canonical.display()))?;
    if (directory && !metadata.is_dir()) || (!directory && !metadata.is_file()) {
        bail!(
            "{label} has an unexpected file type: {}",
            canonical.display()
        );
    }
    let _ = os_units(canonical.as_os_str(), label, false)?;
    Ok(canonical)
}

fn starts_with_ascii_ignore_case(value: &[u16], prefix: &[u8]) -> bool {
    value.len() >= prefix.len()
        && prefix.iter().enumerate().all(|(index, expected)| {
            let expected = *expected;
            value[index] == u16::from(expected.to_ascii_lowercase())
                || value[index] == u16::from(expected.to_ascii_uppercase())
        })
}

fn is_drive_absolute_path(path: &[u16]) -> bool {
    path.len() >= 3
        && ((u16::from(b'A')..=u16::from(b'Z')).contains(&path[0])
            || (u16::from(b'a')..=u16::from(b'z')).contains(&path[0]))
        && path[1] == u16::from(b':')
        && path[2] == u16::from(b'\\')
}

fn is_standard_unc_path(path: &[u16]) -> bool {
    let separator = u16::from(b'\\');
    if path.len() < 5
        || path[0] != separator
        || path[1] != separator
        || starts_with_ascii_ignore_case(path, b"\\\\?\\")
        || starts_with_ascii_ignore_case(path, b"\\\\.\\")
    {
        return false;
    }

    let rest = &path[2..];
    let Some(server_end) = rest.iter().position(|unit| *unit == separator) else {
        return false;
    };
    if server_end == 0 {
        return false;
    }
    let share = &rest[server_end + 1..];
    share.iter().take_while(|unit| **unit != separator).count() > 0
}

fn normalize_working_directory_syntax(raw: &[u16]) -> Result<Vec<u16>> {
    if raw.contains(&0) {
        bail!("working directory contains an embedded NUL");
    }

    if starts_with_ascii_ignore_case(raw, b"\\\\?\\UNC\\") {
        let tail = &raw[8..];
        let mut unc = Vec::with_capacity(tail.len() + 2);
        unc.extend_from_slice(&[b'\\' as u16, b'\\' as u16]);
        unc.extend_from_slice(tail);
        if !is_standard_unc_path(&unc) {
            bail!("working directory is not a supported UNC path");
        }
        Ok(unc)
    } else if starts_with_ascii_ignore_case(raw, b"\\\\?\\") {
        let drive_path = &raw[4..];
        if !is_drive_absolute_path(drive_path) {
            bail!("working directory is not a supported DOS drive path");
        }
        Ok(drive_path.to_vec())
    } else if is_drive_absolute_path(raw) || is_standard_unc_path(raw) {
        Ok(raw.to_vec())
    } else {
        bail!("working directory is not a supported absolute DOS drive or UNC path")
    }
}

fn try_identity_matched_short_path(path: &Path) -> Option<Vec<u16>> {
    let path_wide: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
    let mut buffer = vec![0u16; MAX_PATH + 16];
    let len =
        unsafe { GetShortPathNameW(path_wide.as_ptr(), buffer.as_mut_ptr(), buffer.len() as u32) };
    if len == 0 || len as usize >= buffer.len() {
        return None;
    }
    buffer.truncate(len as usize);
    let normalized_short = normalize_working_directory_syntax(&buffer).ok()?;
    if normalized_short.len() > MAX_PATH - 1 {
        return None;
    }
    use std::os::windows::ffi::OsStringExt;
    let short_os = OsString::from_wide(&normalized_short);
    let target_canonical = fs::canonicalize(path).ok()?;
    let short_canonical = fs::canonicalize(&short_os).ok()?;
    if target_canonical != short_canonical {
        return None;
    }
    Some(normalized_short)
}

fn working_directory_for_create_process(path: &Path) -> Result<Vec<u16>> {
    let raw: Vec<u16> = path.as_os_str().encode_wide().collect();
    let normalized = normalize_working_directory_syntax(&raw)?;
    let chosen = if normalized.len() > MAX_PATH - 1 {
        try_identity_matched_short_path(path).unwrap_or(normalized)
    } else {
        normalized
    };

    if chosen.len() >= MAX_WIN32_STRING_UTF16 {
        bail!("working directory exceeds the Win32 UTF-16 length limit");
    }
    let mut terminated = chosen;
    terminated.push(0);
    Ok(terminated)
}

/// Takes ownership of a successful Win32 call's non-pseudo handle.
unsafe fn owned_handle(raw: Handle, operation: &str) -> Result<OwnedHandle> {
    if raw.is_null() {
        return Err(win32_error(operation));
    }
    if raw == INVALID_HANDLE_VALUE {
        bail!("{operation}: API returned an invalid handle");
    }
    Ok(OwnedHandle::from_raw_handle(raw))
}

fn create_pipe() -> Result<(OwnedHandle, OwnedHandle)> {
    let mut read_pipe = null_mut();
    let mut write_pipe = null_mut();
    if unsafe { CreatePipe(&mut read_pipe, &mut write_pipe, null_mut(), 0) } == 0 {
        let error = win32_error("CreatePipe");
        unsafe {
            if !read_pipe.is_null() {
                let _ = CloseHandle(read_pipe);
            }
            if !write_pipe.is_null() {
                let _ = CloseHandle(write_pipe);
            }
        }
        return Err(error);
    }

    let read_pipe = unsafe { owned_handle(read_pipe, "CreatePipe(read)")? };
    let write_pipe = unsafe { owned_handle(write_pipe, "CreatePipe(write)")? };
    Ok((read_pipe, write_pipe))
}

#[derive(Debug)]
struct PseudoConsole(HPCON);

impl Drop for PseudoConsole {
    fn drop(&mut self) {
        unsafe {
            ClosePseudoConsole(self.0);
        }
    }
}

#[derive(Debug)]
struct JobObject {
    handle: OwnedHandle,
}

impl JobObject {
    fn create() -> Result<Arc<Self>> {
        let raw = unsafe { CreateJobObjectW(null_mut(), null()) };
        // A private, non-inheritable job is configured before any process exists.
        let handle = unsafe { owned_handle(raw, "CreateJobObjectW")? };
        let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        let configured = unsafe {
            SetInformationJobObject(
                handle.as_raw_handle(),
                JobObjectExtendedLimitInformation,
                (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
                size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            )
        };
        if configured == 0 {
            return Err(win32_error("SetInformationJobObject"));
        }
        Ok(Arc::new(Self { handle }))
    }

    fn active_processes(&self) -> io::Result<u32> {
        let mut information = JOBOBJECT_BASIC_ACCOUNTING_INFORMATION::default();
        let queried = unsafe {
            QueryInformationJobObject(
                self.handle.as_raw_handle(),
                JobObjectBasicAccountingInformation,
                (&mut information as *mut JOBOBJECT_BASIC_ACCOUNTING_INFORMATION).cast(),
                size_of::<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION>() as u32,
                null_mut(),
            )
        };
        if queried == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(information.ActiveProcesses)
    }

    fn terminate_all(&self, exit_code: u32) -> io::Result<()> {
        if self.active_processes()? == 0 {
            return Ok(());
        }
        if unsafe { TerminateJobObject(self.handle.as_raw_handle(), exit_code) } != 0 {
            return Ok(());
        }

        let error = io::Error::last_os_error();
        // The last member may have exited between the accounting query and
        // TerminateJobObject. Treat that race as an already-completed kill.
        if self.active_processes()? == 0 {
            Ok(())
        } else {
            Err(error)
        }
    }
}

/// Retained job capability used by session cleanup and native verification.
/// A group is drained only when the kernel reports no active job processes.
#[derive(Clone, Debug)]
pub(crate) struct JobProcessGroup(Arc<JobObject>);

impl JobProcessGroup {
    pub(crate) fn active_processes(&self) -> io::Result<u32> {
        self.0.active_processes()
    }

    pub(crate) fn terminate_all(&self, exit_code: u32) -> io::Result<()> {
        self.0.terminate_all(exit_code)
    }
}

#[derive(Debug)]
struct JobKiller {
    job: Arc<JobObject>,
}

impl ChildKiller for JobKiller {
    fn kill(&mut self) -> io::Result<()> {
        self.job.terminate_all(1)?;
        Ok(())
    }

    fn clone_killer(&self) -> Box<dyn ChildKiller + Send + Sync> {
        Box::new(Self {
            job: Arc::clone(&self.job),
        })
    }
}

/// Owns the attribute list and its JOB_LIST array together. Windows requires
/// the array referenced by JOB_LIST to remain valid through
/// DeleteProcThreadAttributeList.
struct ProcThreadAttributeList {
    buffer: Vec<usize>,
    job_handles: Vec<Handle>,
}

impl ProcThreadAttributeList {
    fn new(job: Handle, pseudo_console: Handle) -> Result<Self> {
        let mut required_size = 0usize;
        unsafe {
            let _ = InitializeProcThreadAttributeList(null_mut(), 2, 0, &mut required_size);
        }
        if required_size == 0 {
            return Err(win32_error("InitializeProcThreadAttributeList(size)"));
        }
        let words = required_size.div_ceil(size_of::<usize>());
        let mut buffer = vec![0usize; words];
        if unsafe {
            InitializeProcThreadAttributeList(buffer.as_mut_ptr().cast(), 2, 0, &mut required_size)
        } == 0
        {
            return Err(win32_error("InitializeProcThreadAttributeList"));
        }

        let mut result = Self {
            buffer,
            job_handles: Vec::new(),
        };
        result
            .job_handles
            .try_reserve_exact(1)
            .map_err(|error| anyhow!("allocate JOB_LIST storage: {error}"))?;
        result.job_handles.push(job);

        // JOB_LIST receives a pointer to the ordered HANDLE array, not a HANDLE
        // value. Its Vec is retained until this attribute list is deleted.
        if unsafe {
            UpdateProcThreadAttribute(
                result.buffer.as_mut_ptr().cast(),
                0,
                PROC_THREAD_ATTRIBUTE_JOB_LIST as usize,
                result.job_handles.as_ptr() as *mut c_void,
                size_of::<Handle>(),
                null_mut(),
                null_mut(),
            )
        } == 0
        {
            return Err(win32_error("UpdateProcThreadAttribute(JOB_LIST)"));
        }

        // PSEUDOCONSOLE takes the HPCON value itself as lpValue.
        if unsafe {
            UpdateProcThreadAttribute(
                result.buffer.as_mut_ptr().cast(),
                0,
                PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE as usize,
                pseudo_console,
                size_of::<Handle>(),
                null_mut(),
                null_mut(),
            )
        } == 0
        {
            return Err(win32_error("UpdateProcThreadAttribute(PSEUDOCONSOLE)"));
        }

        Ok(result)
    }

    fn as_raw(&mut self) -> *mut c_void {
        self.buffer.as_mut_ptr().cast()
    }
}

impl Drop for ProcThreadAttributeList {
    fn drop(&mut self) {
        // `job_handles` remains alive until after this Drop body completes.
        unsafe {
            DeleteProcThreadAttributeList(self.buffer.as_mut_ptr().cast());
        }
    }
}

/// Host-created, non-IPC spawn descriptor. The terminal service supplies its
/// already verified executable and cwd, plus the trusted shell argv.
pub(crate) struct NativeSpawnDescriptor<'a> {
    pub(crate) executable: &'a Path,
    pub(crate) arguments: &'a [OsString],
    pub(crate) working_directory: &'a Path,
}

pub(crate) struct SpawnedChild {
    pub(crate) child: Box<dyn Child + Send + Sync>,
    pub(crate) job: JobProcessGroup,
}

pub(crate) struct NativePtyPair {
    pub(crate) master: Box<dyn MasterPty + Send>,
    slave: Option<ConPtySlave>,
}

#[derive(Clone, Copy, Debug, Default)]
pub(crate) struct JobPtySystem;

impl JobPtySystem {
    pub(crate) fn openpty(&self, size: PtySize) -> Result<NativePtyPair> {
        let coordinate = pty_coord(size)?;
        let (input_for_console, input_for_host) = create_pipe()?;
        let (output_for_host, output_for_console) = create_pipe()?;
        let mut raw_console = 0;
        let result = unsafe {
            CreatePseudoConsole(
                coordinate,
                input_for_console.as_raw_handle(),
                output_for_console.as_raw_handle(),
                0,
                &mut raw_console,
            )
        };
        if result < 0 {
            if raw_console != 0 {
                unsafe {
                    ClosePseudoConsole(raw_console);
                }
            }
            bail!(
                "CreatePseudoConsole failed with HRESULT 0x{:08X}",
                result as u32
            );
        }
        if raw_console == 0 {
            bail!("CreatePseudoConsole returned a null HPCON");
        };
        let pseudo_console = Arc::new(PseudoConsole(raw_console));

        // ConPTY owns its duplicated ends; only the host's input writer and
        // output reader remain open in this process.
        drop(input_for_console);
        drop(output_for_console);

        Ok(NativePtyPair {
            master: Box::new(ConPtyMaster {
                pseudo_console: Arc::clone(&pseudo_console),
                size: Mutex::new(size),
                input_writer: Mutex::new(Some(File::from(input_for_host))),
                output_reader: Mutex::new(Some(File::from(output_for_host))),
            }),
            slave: Some(ConPtySlave { pseudo_console }),
        })
    }
}

struct ConPtyMaster {
    pseudo_console: Arc<PseudoConsole>,
    size: Mutex<PtySize>,
    input_writer: Mutex<Option<File>>,
    output_reader: Mutex<Option<File>>,
}

impl MasterPty for ConPtyMaster {
    fn resize(&self, size: PtySize) -> Result<()> {
        let coordinate = pty_coord(size)?;
        let mut current_size = self
            .size
            .lock()
            .map_err(|_| anyhow!("ConPTY size mutex poisoned"))?;
        let result = unsafe { ResizePseudoConsole(self.pseudo_console.0, coordinate) };
        if result < 0 {
            bail!(
                "ResizePseudoConsole failed with HRESULT 0x{:08X}",
                result as u32
            );
        }
        *current_size = size;
        Ok(())
    }

    fn get_size(&self) -> Result<PtySize> {
        self.size
            .lock()
            .map(|size| *size)
            .map_err(|_| anyhow!("ConPTY size mutex poisoned"))
    }

    fn try_clone_reader(&self) -> Result<Box<dyn Read + Send>> {
        let reader = self
            .output_reader
            .lock()
            .map_err(|_| anyhow!("ConPTY output-reader mutex poisoned"))?;
        let reader = reader
            .as_ref()
            .ok_or_else(|| anyhow!("ConPTY output reader was already closed"))?;
        Ok(Box::new(reader.try_clone()?))
    }

    fn take_writer(&self) -> Result<Box<dyn Write + Send>> {
        let mut writer = self
            .input_writer
            .lock()
            .map_err(|_| anyhow!("ConPTY input-writer mutex poisoned"))?;
        let writer = writer
            .take()
            .ok_or_else(|| anyhow!("ConPTY input writer was already taken"))?;
        Ok(Box::new(writer))
    }
}

impl NativePtyPair {
    pub(crate) fn spawn_trusted(
        &mut self,
        descriptor: &NativeSpawnDescriptor<'_>,
    ) -> Result<SpawnedChild> {
        let slave = self
            .slave
            .as_ref()
            .ok_or_else(|| anyhow!("ConPTY slave can spawn only one process"))?;
        let spawned = slave.spawn_trusted(descriptor)?;
        self.slave.take();
        Ok(spawned)
    }
}

struct ConPtySlave {
    pseudo_console: Arc<PseudoConsole>,
}

impl ConPtySlave {
    fn spawn_trusted(&self, descriptor: &NativeSpawnDescriptor<'_>) -> Result<SpawnedChild> {
        let executable = canonical_native_path(descriptor.executable, false, "shell executable")?;
        let working_directory =
            canonical_native_path(descriptor.working_directory, true, "working directory")?;
        let application_name = nul_terminated_wide(executable.as_os_str(), "application name")?;
        let mut command_line = build_command_line(executable.as_os_str(), descriptor.arguments)?;
        let current_directory = working_directory_for_create_process(&working_directory)?;
        let is_unc = is_standard_unc_path(&current_directory[..current_directory.len() - 1]);
        let is_cmd = executable
            .file_name()
            .and_then(|name| name.to_str())
            .is_some_and(|name| name.eq_ignore_ascii_case("cmd.exe"));
        if is_unc && is_cmd {
            bail!("cmd.exe does not support UNC paths as working directory");
        }

        let job = JobObject::create()?;
        let process_group = JobProcessGroup(Arc::clone(&job));
        // Allocate the Child before process creation. On CreateProcessW success,
        // its native process handle is adopted immediately with no fallible gap.
        let mut child = Box::new(WinChild::before_spawn(Arc::clone(&job)));
        let mut attributes = ProcThreadAttributeList::new(
            job.handle.as_raw_handle(),
            self.pseudo_console.0 as Handle,
        )?;
        let startup_info_ex = STARTUPINFOEXW {
            StartupInfo: STARTUPINFOW {
                cb: size_of::<STARTUPINFOEXW>() as u32,
                dwFlags: STARTF_USESTDHANDLES,
                hStdInput: INVALID_HANDLE_VALUE,
                hStdOutput: INVALID_HANDLE_VALUE,
                hStdError: INVALID_HANDLE_VALUE,
                ..Default::default()
            },
            lpAttributeList: attributes.as_raw(),
        };
        let mut process_information = PROCESS_INFORMATION::default();

        // The host supplies no environment overrides. A null environment pointer
        // preserves CreateProcessW inheritance, including non-Unicode entries.
        // JOB_LIST assigns the process before it can run. No suspended process,
        // post-spawn assignment, or forwarded parent stdio handles are used.
        let created = unsafe {
            CreateProcessW(
                application_name.as_ptr(),
                command_line.as_mut_ptr(),
                null_mut(),
                null_mut(),
                0,
                EXTENDED_STARTUPINFO_PRESENT,
                null(),
                current_directory.as_ptr(),
                &startup_info_ex.StartupInfo,
                &mut process_information,
            )
        };
        if created == 0 {
            let error = io::Error::last_os_error();
            unsafe {
                if !process_information.hThread.is_null() {
                    let _ = CloseHandle(process_information.hThread);
                }
                if !process_information.hProcess.is_null() {
                    let _ = CloseHandle(process_information.hProcess);
                }
            }
            return Err(anyhow!("CreateProcessW: {error}"));
        }

        // CreateProcessW success guarantees these handles. Adopt both before any
        // cleanup or other operation can fail.
        let process_handle = unsafe { OwnedHandle::from_raw_handle(process_information.hProcess) };
        let thread_handle = unsafe { OwnedHandle::from_raw_handle(process_information.hThread) };
        child.process = Some(process_handle);
        child.process_id = process_information.dwProcessId;
        drop(thread_handle);
        drop(attributes);

        let child: Box<dyn Child + Send + Sync> = child;
        Ok(SpawnedChild {
            child,
            job: process_group,
        })
    }
}

#[derive(Debug)]
struct WinChild {
    process: Option<OwnedHandle>,
    job: Arc<JobObject>,
    process_id: u32,
    reaped_exit_code: Option<u32>,
    termination_requested: bool,
}

impl WinChild {
    fn before_spawn(job: Arc<JobObject>) -> Self {
        Self {
            process: None,
            job,
            process_id: 0,
            reaped_exit_code: None,
            termination_requested: false,
        }
    }

    fn direct_exit_code(&self) -> io::Result<Option<u32>> {
        let process = self
            .process
            .as_ref()
            .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "process handle unavailable"))?;
        match unsafe { WaitForSingleObject(process.as_raw_handle(), 0) } {
            WAIT_TIMEOUT => Ok(None),
            WAIT_OBJECT_0 => {
                let mut exit_code = 0;
                if unsafe { GetExitCodeProcess(process.as_raw_handle(), &mut exit_code) } == 0 {
                    return Err(io::Error::last_os_error());
                }
                Ok(Some(exit_code))
            }
            WAIT_FAILED => Err(io::Error::last_os_error()),
            value => Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!("WaitForSingleObject returned unexpected status {value}"),
            )),
        }
    }
}

impl ChildKiller for WinChild {
    fn kill(&mut self) -> io::Result<()> {
        self.job.terminate_all(1)?;
        Ok(())
    }

    fn clone_killer(&self) -> Box<dyn ChildKiller + Send + Sync> {
        Box::new(JobKiller {
            job: Arc::clone(&self.job),
        })
    }
}

impl Child for WinChild {
    fn try_wait(&mut self) -> io::Result<Option<ExitStatus>> {
        if let Some(exit_code) = self.reaped_exit_code {
            return Ok(Some(ExitStatus::with_exit_code(exit_code)));
        }
        let Some(exit_code) = self.direct_exit_code()? else {
            return Ok(None);
        };

        // A signaled leader is not a completed PTY session while any process
        // remains in its private job. Terminate the owned job and poll until its
        // active-process count reaches zero before returning Some.
        let deadline = Instant::now() + Duration::from_millis(250);
        loop {
            if self.job.active_processes()? == 0 {
                self.reaped_exit_code = Some(exit_code);
                return Ok(Some(ExitStatus::with_exit_code(exit_code)));
            }
            if !self.termination_requested {
                self.job.terminate_all(1)?;
                self.termination_requested = true;
            }
            if Instant::now() >= deadline {
                return Ok(None);
            }
            thread::sleep(Duration::from_millis(5));
        }
    }

    fn wait(&mut self) -> io::Result<ExitStatus> {
        loop {
            if let Some(status) = self.try_wait()? {
                return Ok(status);
            }
            thread::sleep(Duration::from_millis(10));
        }
    }

    fn process_id(&self) -> Option<u32> {
        Some(self.process_id)
    }

    fn as_raw_handle(&self) -> Option<RawHandle> {
        self.process.as_ref().map(AsRawHandle::as_raw_handle)
    }
}

impl Drop for WinChild {
    fn drop(&mut self) {
        if self.reaped_exit_code.is_none() {
            // Drop and cleanup-ticket handoff retain the job capability. Closing
            // its last handle is also protected by KILL_ON_JOB_CLOSE.
            let _ = self.job.terminate_all(1);
        }
    }
}

#[cfg(test)]
#[path = "../../tests/unit/win_conpty.rs"]
mod tests;
