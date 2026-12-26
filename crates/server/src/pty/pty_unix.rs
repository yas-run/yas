use std::collections::HashMap;
use std::ffi::CString;
use std::os::fd::{AsRawFd, BorrowedFd, OwnedFd};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Instant;
use tokio::sync::{Notify, mpsc};

use crate::{AppState, PTY_CHANNEL_CAPACITY, PtyInput};

/// One exact platform-byte environment mutation: `Some(value)` sets the key,
/// while `None` removes it.
pub type ExactEnvironmentEntry = (Vec<u8>, Option<Vec<u8>>);

/// What to run in a terminal, and where.
///
/// `command` and `argv` are mutually exclusive: a command is handed to the
/// login shell, an argv is exec'd directly. Both are absent for a plain shell.
/// The owned counterpart, [`OwnedChildSpec`], is what a `Pty` keeps so a
/// restart can replay the same child rather than degrading to a bare shell.
#[derive(Clone, Copy, Debug, Default)]
pub struct ChildSpec<'a> {
    /// Run through `$SHELL -<flags>c`.
    pub command: Option<&'a str>,
    /// Exec directly, no shell.
    pub argv: Option<&'a [&'a str]>,
    pub dir: Option<&'a str>,
    /// Environment overrides, applied after everything the server derives.
    pub env: &'a [(String, String)],
    /// Keys removed after the selected base is constructed.
    pub env_remove: &'a [String],
    /// How the environment preceding `env_remove` and `env` is constructed.
    pub environment_base: ChildEnvironmentBase,
    /// Exact platform-byte SET/REMOVE entries used by native YAS. `Some`
    /// bypasses the string-based `env` override path; for the server base,
    /// these entries are still applied after the session environment.
    pub exact_env: Option<&'a [ExactEnvironmentEntry]>,
    pub program: Option<&'a ProgramLookup>,
}

/// Environment construction used by a terminal child.
///
/// `Derived` preserves the default YAS terminal behavior. `Server` and
/// `Empty` are the native YAS launch variants. `Server` receives the live
/// session environment and the server's `YAS_SOCK`/`PATH` rules (see
/// [`build_child_env`]) before the request's exact entries; `Empty` remains
/// byte-for-byte exact. Neither receives terminal or locale variables unless
/// the launch explicitly supplies them.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum ChildEnvironmentBase {
    #[default]
    Derived,
    Server,
    Empty,
}

/// [`ChildSpec`] with owned strings, held by a `Pty` for the lifetime of the
/// terminal so a restart re-runs what was actually started.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct OwnedChildSpec {
    pub command: Option<String>,
    pub argv: Option<Vec<String>>,
    pub dir: Option<String>,
    pub env: Vec<(String, String)>,
    pub env_remove: Vec<String>,
    pub environment_base: ChildEnvironmentBase,
    pub exact_env: Option<Vec<ExactEnvironmentEntry>>,
}

impl OwnedChildSpec {
    pub fn borrowed<'a>(&'a self, argv: &'a [&'a str]) -> ChildSpec<'a> {
        ChildSpec {
            command: self.command.as_deref(),
            argv: self.argv.is_some().then_some(argv),
            dir: self.dir.as_deref(),
            env: &self.env,
            env_remove: &self.env_remove,
            environment_base: self.environment_base,
            exact_env: self.exact_env.as_deref(),
            program: None,
        }
    }

    /// The `&[&str]` backing store `borrowed` needs, since `Vec<String>` and
    /// `&[&str]` have no shared layout.
    pub fn argv_refs(&self) -> Vec<&str> {
        self.argv
            .as_deref()
            .map(|args| args.iter().map(String::as_str).collect())
            .unwrap_or_default()
    }
}

impl ChildSpec<'_> {
    pub fn to_owned_spec(self) -> OwnedChildSpec {
        OwnedChildSpec {
            command: self.command.map(str::to_owned),
            argv: self
                .argv
                .map(|args| args.iter().map(|a| (*a).to_owned()).collect()),
            dir: self.dir.map(str::to_owned),
            env: self.env.to_vec(),
            env_remove: self.env_remove.to_vec(),
            environment_base: self.environment_base,
            exact_env: self.exact_env.map(<[_]>::to_vec),
        }
    }
}

/// Build the environment array for a child process before fork().
/// This avoids calling std::env::set_var/remove_var after fork() in a
/// multi-threaded process (which is UB per POSIX — those functions are
/// not async-signal-safe).
///
/// `overrides` are applied **dead last**, after the inherit filter, after the
/// terminal and `YAS_*` rewrites, and after the session environment — so a
/// client entry always wins, whichever layer would otherwise have set the key.
/// This is the precedence the process family already documents for
/// `PROCESS_SPAWN` (`command_for` in `process.rs`).
///
/// `yas_sock` is set only when the server exports its socket; `own_sock` is
/// the path it listens on either way. A `Server` base never forwards an
/// inherited `YAS_SOCK` naming some other server, since `yas` inside the
/// terminal would then drive that server instead of this one.
#[allow(clippy::too_many_arguments)]
fn build_child_env(
    session_env: Option<&crate::app_env::SessionEnv>,
    yas_sock: Option<&str>,
    own_sock: Option<&str>,
    path_dir: Option<&str>,
    overrides: &[(String, String)],
    removals: &[String],
    base: ChildEnvironmentBase,
    exact: Option<&[ExactEnvironmentEntry]>,
) -> Vec<CString> {
    if let Some(entries) = exact {
        use std::os::unix::ffi::OsStrExt;

        let mut env: Vec<(Vec<u8>, Vec<u8>)> = match base {
            ChildEnvironmentBase::Empty => Vec::new(),
            ChildEnvironmentBase::Server => std::env::vars_os()
                .map(|(key, value)| {
                    (
                        key.as_os_str().as_bytes().to_vec(),
                        value.as_os_str().as_bytes().to_vec(),
                    )
                })
                .collect(),
            // Native YAS never selects Derived, but keeping this total makes
            // a malformed internal ChildSpec fail closed to the server base.
            ChildEnvironmentBase::Derived => std::env::vars_os()
                .map(|(key, value)| {
                    (
                        key.as_os_str().as_bytes().to_vec(),
                        value.as_os_str().as_bytes().to_vec(),
                    )
                })
                .collect(),
        };
        if base == ChildEnvironmentBase::Server
            && let Some(session) = session_env
        {
            for key in &session.remove {
                env.retain(|(candidate, _)| candidate.as_slice() != key.as_bytes());
            }
            for (key, value) in &session.set {
                env.retain(|(candidate, _)| candidate.as_slice() != key.as_bytes());
                env.push((key.as_bytes().to_vec(), value.as_bytes().to_vec()));
            }
        }
        if base == ChildEnvironmentBase::Server {
            apply_server_yas_env(&mut env, yas_sock, own_sock, path_dir);
        }
        // The request is the final authority, including over session values.
        for (key, value) in entries {
            env.retain(|(candidate, _)| candidate != key);
            if let Some(value) = value {
                env.push((key.clone(), value.clone()));
            }
        }
        return env
            .into_iter()
            .filter_map(|(key, value)| {
                let mut entry = Vec::with_capacity(key.len() + value.len() + 1);
                entry.extend_from_slice(&key);
                entry.push(b'=');
                entry.extend_from_slice(&value);
                CString::new(entry).ok()
            })
            .collect();
    }

    let mut env: Vec<(String, String)> = match base {
        ChildEnvironmentBase::Empty => Vec::new(),
        ChildEnvironmentBase::Server => std::env::vars().collect(),
        ChildEnvironmentBase::Derived => std::env::vars()
            .filter(|(k, _)| {
                k != "COLUMNS"
                    && k != "LINES"
                    && k != "DISPLAY"
                    && k != "PIPEWIRE_REMOTE"
                    && k != "DBUS_SESSION_BUS_ADDRESS"
                    && k != "DBUS_SYSTEM_BUS_ADDRESS"
                    && !(k.starts_with("YAS_") && k != "YAS_HUB")
            })
            .collect(),
    };
    // Set/override entries.
    let set = |env: &mut Vec<(String, String)>, key: &str, val: &str| {
        if let Some(entry) = env.iter_mut().find(|(k, _)| k == key) {
            entry.1 = val.to_string();
        } else {
            env.push((key.to_string(), val.to_string()));
        }
    };
    if base == ChildEnvironmentBase::Derived {
        set(&mut env, "TERM", "xterm-256color");
        set(&mut env, "COLORTERM", "truecolor");
        // Opt-in (Config::export_sock): point `yas` invocations inside the
        // terminal at this server.  Added after the YAS_* filter above so the
        // exported value is always the path this server actually listens on.
        if let Some(sock) = yas_sock {
            set(&mut env, "YAS_SOCK", sock);
        }
        // Opt-in (Config::inject_path): make the server's own binary reachable from
        // spawned terminals, so an exported YAS_SOCK has something to talk to.
        // Appended rather than prepended because the binary can share a directory
        // with other tools, which must not shadow what is already on PATH.
        if let Some(dir) = path_dir {
            let current = env
                .iter()
                .find(|(k, _)| k == "PATH")
                .map(|(_, v)| v.clone())
                .unwrap_or_default();
            if !current.split(':').any(|entry| entry == dir) {
                let next = if current.is_empty() {
                    dir.to_string()
                } else {
                    format!("{current}:{dir}")
                };
                set(&mut env, "PATH", &next);
            }
        }
        // The session half — compositor socket, toolkit steering, desktop bus, and
        // audio sockets — is shared with native `PROCESS_SPAWN_SESSION_ENV` children
        // so both routes reach the same display.
        if let Some(session) = session_env {
            for key in &session.remove {
                env.retain(|(candidate, _)| candidate != key);
            }
            for (key, value) in &session.set {
                set(&mut env, key, value);
            }
        }
    }
    for key in removals {
        env.retain(|(candidate, _)| candidate != key);
    }
    // Last word to the client, over every layer above — including the `YAS_*`
    // filter and the exported socket, which a caller may legitimately want to
    // point somewhere else.
    for (key, value) in overrides {
        set(&mut env, key, value);
    }
    env.into_iter()
        .filter_map(|(k, v)| CString::new(format!("{k}={v}")).ok())
        .collect()
}

/// The `YAS_SOCK` and `PATH` rules for a `Server` base environment; see
/// [`build_child_env`].
fn apply_server_yas_env(
    env: &mut Vec<(Vec<u8>, Vec<u8>)>,
    yas_sock: Option<&str>,
    own_sock: Option<&str>,
    path_dir: Option<&str>,
) {
    env.retain(|(key, value)| {
        key.as_slice() != b"YAS_SOCK"
            || own_sock.is_some_and(|own| value.as_slice() == own.as_bytes())
    });
    if let Some(sock) = yas_sock {
        env.retain(|(key, _)| key.as_slice() != b"YAS_SOCK");
        env.push((b"YAS_SOCK".to_vec(), sock.as_bytes().to_vec()));
    }
    if let Some(dir) = path_dir {
        match env.iter_mut().find(|(key, _)| key.as_slice() == b"PATH") {
            Some((_, value)) => {
                if !value
                    .split(|byte| *byte == b':')
                    .any(|entry| entry == dir.as_bytes())
                {
                    if !value.is_empty() {
                        value.push(b':');
                    }
                    value.extend_from_slice(dir.as_bytes());
                }
            }
            None => env.push((b"PATH".to_vec(), dir.as_bytes().to_vec())),
        }
    }
}

/// The environment a terminal child of this server is started with.
fn spawn_child_env(
    spec: &ChildSpec<'_>,
    state: &AppState,
    session_env: Option<&crate::app_env::SessionEnv>,
) -> Vec<CString> {
    let yas_sock = state
        .config
        .export_sock
        .then(|| state.config.ipc_path.as_str());
    let path_dir = state.config.inject_path.then(exe_dir).flatten();
    build_child_env(
        session_env,
        yas_sock,
        Some(state.config.ipc_path.as_str()),
        path_dir,
        spec.env,
        spec.env_remove,
        spec.environment_base,
        spec.exact_env,
    )
}

/// A single PATH search shared by the launch attempt and error reporting.
/// Resolve before acquiring the session lock, including the missing case.
#[derive(Debug)]
pub struct ProgramLookup(Option<std::path::PathBuf>);

pub fn lookup_program(
    spec: ChildSpec<'_>,
    state: &AppState,
    session_env: Option<&crate::app_env::SessionEnv>,
) -> ProgramLookup {
    let program = spec
        .argv
        .and_then(|argv| argv.first().copied())
        .unwrap_or(&state.config.shell);
    let env = spawn_child_env(&spec, state, session_env);
    ProgramLookup(resolve_in_path(program, child_path(&env).as_deref()))
}

/// Whether `spec` names an argv program that cannot be found on the PATH the
/// child would run with, so a failed spawn can be reported as not found
/// rather than as a generic failure.
pub fn launch_program_missing(
    spec: ChildSpec<'_>,
    state: &AppState,
    session_env: Option<&crate::app_env::SessionEnv>,
) -> bool {
    let Some(program) = spec.argv.and_then(|argv| argv.first()) else {
        return false;
    };
    if let Some(lookup) = spec.program {
        return lookup.0.is_none();
    }
    let env = spawn_child_env(&spec, state, session_env);
    resolve_in_path(program, child_path(&env).as_deref()).is_none()
}

/// Everything the child needs to `execve`, built entirely before `fork()`.
///
/// Nothing here may be deferred to the child: after fork in a multi-threaded
/// process only async-signal-safe calls are legal, and every allocation risks
/// an allocator mutex some dead thread still holds. That includes the
/// `CString`s — a NUL in a client-supplied argument must fail *here*, not as a
/// panic on the wrong side of the fork.
struct ExecPlan {
    /// Kept alive because `ptrs` borrows their interiors.
    _argv: Vec<CString>,
    program: CString,
    ptrs: Vec<*const libc::c_char>,
}

impl ExecPlan {
    /// `program` is what runs; `args` is the child's whole argv, argv[0]
    /// included. The two are allowed to disagree, and both callers make them:
    /// `program` is resolved against the child's own `PATH`, while argv[0]
    /// stays as it was written — the client's word for it, or the shell's
    /// name — so `ps` and busybox-style dispatch see the request rather than
    /// the path it resolved to.
    fn new(program: &std::path::Path, args: &[&str]) -> Option<Self> {
        let program = CString::new(program.as_os_str().as_encoded_bytes()).ok()?;
        let argv: Vec<CString> = args
            .iter()
            .map(|arg| CString::new(*arg).ok())
            .collect::<Option<_>>()?;
        let ptrs = argv
            .iter()
            .map(|arg| arg.as_ptr())
            .chain(std::iter::once(std::ptr::null()))
            .collect();
        Some(Self {
            _argv: argv,
            program,
            ptrs,
        })
    }

    /// Only `execve` and `_exit` run after this; both are async-signal-safe.
    unsafe fn exec(&self, envp: &[*const libc::c_char]) -> ! {
        unsafe {
            libc::execve(self.program.as_ptr(), self.ptrs.as_ptr(), envp.as_ptr());
            libc::_exit(1);
        }
    }
}

/// Resolve and lay out the child's `execve` arguments before forking.
///
/// `env` is the child's own environment, so `PATH` lookup honors an override
/// the caller asked for rather than silently using the server's.
fn plan_exec(
    spec: &ChildSpec<'_>,
    shell: &str,
    shell_flags: &str,
    env: &[CString],
) -> Option<ExecPlan> {
    let resolve = |program: &str| match spec.program {
        Some(lookup) => lookup.0.clone(),
        None => resolve_in_path(program, child_path(env).as_deref()),
    };
    if let Some(argv) = spec.argv.filter(|argv| !argv.is_empty()) {
        let program = resolve(argv[0])?;
        return ExecPlan::new(&program, argv);
    }
    let program = resolve(shell).unwrap_or_else(|| std::path::PathBuf::from(shell));
    let flag = match (spec.command, shell_flags) {
        (Some(_), "") => Some("-c".to_owned()),
        (Some(_), flags) => Some(format!("-{flags}c")),
        (None, "") => None,
        (None, flags) => Some(format!("-{flags}")),
    };
    let mut args: Vec<&str> = vec![shell];
    if let Some(flag) = &flag {
        args.push(flag);
    }
    if let Some(command) = spec.command {
        args.push(command);
    }
    ExecPlan::new(&program, &args)
}

/// The `PATH` the child will actually run with, read back out of its own
/// prepared environment.
fn child_path(env: &[CString]) -> Option<String> {
    env.iter().find_map(|entry| {
        entry
            .to_str()
            .ok()
            .and_then(|entry| entry.strip_prefix("PATH="))
            .map(str::to_owned)
    })
}

/// Write a diagnostic to the terminal and terminate the child.
///
/// Runs after fork, so it is restricted to `write` and `_exit`. The message
/// reaches the pty, which is the only place a person is looking.
unsafe fn child_fail(what: &[u8], detail: &[u8]) -> ! {
    unsafe {
        for part in [b"yas: " as &[u8], what, detail, b"\r\n"] {
            libc::write(2, part.as_ptr().cast(), part.len());
        }
        libc::_exit(1);
    }
}

/// Directory holding the running server binary, resolved once.  `None` when the
/// path can't be read or has no usable parent.
fn exe_dir() -> Option<&'static str> {
    static DIR: OnceLock<Option<String>> = OnceLock::new();
    DIR.get_or_init(|| {
        let exe = std::env::current_exe().ok()?;
        Some(exe.parent()?.to_str()?.to_owned())
    })
    .as_deref()
}

/// Resolve a program name to an absolute path by searching `$PATH`.
/// Called before fork() so the child can use execve (which doesn't search PATH).
///
/// `path` is the child's own `PATH` when the caller has one — an override that
/// changes where a program comes from has to change where we look for it, or
/// the terminal runs a different binary than the same command would in a shell.
/// Falls back to the server's.
fn resolve_in_path(program: &str, path: Option<&str>) -> Option<std::path::PathBuf> {
    if program.contains('/') {
        let candidate = std::path::PathBuf::from(program);
        return candidate.is_file().then_some(candidate);
    }
    let owned;
    let path_var = match path {
        Some(path) => path,
        None => {
            owned = std::env::var("PATH").unwrap_or_default();
            &owned
        }
    };
    for dir in path_var.split(':') {
        let candidate = std::path::Path::new(dir).join(program);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

/// Close all file descriptors >= `from` except those in the `keep` set.
/// Called in the child after fork() to prevent leaking parent fds (IPC
/// listener, other PTY masters, epoll fd, compositor fds, etc.).
///
/// Only uses async-signal-safe libc calls — no heap allocation, no Rust
/// stdlib — because the child inherits locked allocator mutexes from
/// other threads that no longer exist after fork().
unsafe fn close_fds_except(from: libc::c_int, keep: &[libc::c_int]) {
    // Every production caller currently closes the whole suffix.  Linux's
    // close_range is one async-signal-safe syscall instead of up to
    // `_SC_OPEN_MAX` individual closes (commonly 1,048,576), which otherwise
    // leaves a freshly forked PTY child visibly stalled before exec.
    #[cfg(any(target_os = "linux", target_os = "android"))]
    if keep.is_empty()
        && unsafe {
            libc::syscall(
                libc::SYS_close_range,
                from as libc::c_uint,
                libc::c_uint::MAX,
                0 as libc::c_uint,
            )
        } == 0
    {
        return;
    }
    let max_fd = unsafe { libc::sysconf(libc::_SC_OPEN_MAX) } as libc::c_int;
    let max_fd = if max_fd <= 0 { 4096 } else { max_fd };
    for fd in from..max_fd {
        if !keep.contains(&fd) {
            unsafe { libc::close(fd) };
        }
    }
}

pub type PtyWriteTarget = libc::c_int;

pub struct PtyHandle {
    pub(crate) master_fd: libc::c_int,
    pub(crate) child_pid: libc::pid_t,
}

pub fn pty_write_all(fd: PtyWriteTarget, mut data: &[u8]) {
    while !data.is_empty() {
        let ret = unsafe { libc::write(fd, data.as_ptr().cast(), data.len()) };
        if ret > 0 {
            data = &data[ret as usize..];
        } else if ret < 0 {
            let err = std::io::Error::last_os_error();
            if err.kind() == std::io::ErrorKind::Interrupted {
                continue;
            }
            break;
        } else {
            break;
        }
    }
}

pub fn pty_lflag(handle: &PtyHandle) -> (bool, bool) {
    unsafe {
        let mut termios: libc::termios = std::mem::zeroed();
        if libc::tcgetattr(handle.master_fd, &mut termios) == 0 {
            (
                termios.c_lflag & libc::ECHO != 0,
                termios.c_lflag & libc::ICANON != 0,
            )
        } else {
            (false, false)
        }
    }
}

/// Capture only the child PID. The caller runs the lookup on a blocking
/// worker after releasing the session lock.
pub fn cwd_lookup(handle: &PtyHandle) -> impl FnOnce() -> Option<String> + use<> {
    let pid = handle.child_pid;
    move || child_cwd(pid)
}

fn child_cwd(pid: libc::pid_t) -> Option<String> {
    #[cfg(target_os = "linux")]
    {
        std::fs::read_link(format!("/proc/{pid}/cwd"))
            .ok()
            .and_then(|p| p.into_os_string().into_string().ok())
    }
    #[cfg(target_os = "macos")]
    {
        use std::ffi::CStr;
        let mut buf = vec![0u8; libc::PROC_PIDPATHINFO_MAXSIZE as usize];
        let ret = unsafe {
            libc::proc_pidinfo(
                pid,
                libc::PROC_PIDVNODEPATHINFO,
                0,
                buf.as_mut_ptr() as *mut libc::c_void,
                std::mem::size_of::<libc::proc_vnodepathinfo>() as i32,
            )
        };
        if ret <= 0 {
            return None;
        }
        let info = unsafe { &*(buf.as_ptr() as *const libc::proc_vnodepathinfo) };
        let cstr =
            unsafe { CStr::from_ptr(info.pvi_cdir.vip_path.as_ptr() as *const libc::c_char) };
        cstr.to_str().ok().map(|s| s.to_owned())
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        let _ = pid;
        None
    }
}

fn set_qos_user_interactive() {
    #[cfg(target_os = "macos")]
    {
        const QOS_CLASS_USER_INTERACTIVE: libc::c_uint = 0x21;
        unsafe extern "C" {
            fn pthread_set_qos_class_self_np(
                qos_class: libc::c_uint,
                relative_priority: libc::c_int,
            ) -> libc::c_int;
        }
        unsafe {
            pthread_set_qos_class_self_np(QOS_CLASS_USER_INTERACTIVE, 0);
        }
    }
}

pub fn resize_pty_os(handle: &PtyHandle, rows: u16, cols: u16) {
    unsafe {
        let ws = libc::winsize {
            ws_row: rows,
            ws_col: cols,
            ws_xpixel: 0,
            ws_ypixel: 0,
        };
        libc::ioctl(handle.master_fd, libc::TIOCSWINSZ, &ws);
        let mut fg_pgid: libc::pid_t = 0;
        libc::ioctl(handle.master_fd, libc::TIOCGPGRP, &mut fg_pgid);
        if fg_pgid > 0 {
            libc::kill(-fg_pgid, libc::SIGWINCH);
        }
        libc::kill(-handle.child_pid, libc::SIGWINCH);
    }
}

/// Signal a PTY's child.
///
/// `group` sends to process groups rather than to the session leader alone.
/// Every yas child becomes a `setsid()` session leader (see `spawn_pty`), so
/// its pgid equals its pid. There is a short post-fork window before that call
/// where `kill(-pid)` returns `ESRCH`; fall back to the leader pid so an
/// immediate signal is not lost. That reaches the leader's own group; a shell
/// puts each job in a *separate* group, so the foreground job is signalled
/// through `TIOCGPGRP` the same way `resize_pty_os` delivers `SIGWINCH`.
/// Backgrounded jobs in neither group still survive — bounding those needs a
/// cgroup, not a signal.
///
/// Leader-only remains available because `SIGINT`-to-the-leader is what a
/// caller wants when emulating a keystroke, not a tree-wide interrupt.
pub fn kill_pty(handle: &PtyHandle, signal: i32, group: bool) {
    unsafe {
        if !group {
            libc::kill(handle.child_pid, signal);
            return;
        }
        let mut fg_pgid: libc::pid_t = 0;
        libc::ioctl(handle.master_fd, libc::TIOCGPGRP, &mut fg_pgid);
        if fg_pgid > 0 && fg_pgid != handle.child_pid {
            libc::kill(-fg_pgid, signal);
        }
        if libc::kill(-handle.child_pid, signal) != 0 {
            libc::kill(handle.child_pid, signal);
        }
    }
}

/// Hang up a PTY: `SIGHUP` the child's group, then drop the master.
///
/// Closing the master alone makes the kernel hang up the terminal, but only
/// processes still attached to it notice.  A grandchild that redirected away
/// from the tty keeps running and keeps the slave open, which is why the
/// signal goes to the group first.
pub fn close_pty(handle: &PtyHandle) {
    kill_pty(handle, libc::SIGHUP, true);
    unsafe {
        libc::close(handle.master_fd);
    }
}

pub fn collect_exit_status(handle: &PtyHandle) -> i32 {
    // Take reaped_statuses before deregistering, matching reap_zombies'
    // reaped-then-pty_pids order: the backstop locks reaped first, so holding
    // it here excludes the backstop across the deregister and our waitpid.
    // Deregistering first (outside this lock) would let the backstop reap the
    // child — seeing it absent from pty_pids, it drops the status on the floor.
    let mut reaped = reaped_statuses().lock().unwrap();
    pty_pids().lock().unwrap().remove(&handle.child_pid);
    if let Some(status) = reaped.remove(&handle.child_pid) {
        return status;
    }
    unsafe {
        let mut wstatus: libc::c_int = 0;
        if libc::waitpid(handle.child_pid, &mut wstatus, libc::WNOHANG) > 0 {
            return status_from_wstatus(wstatus);
        }
    }
    yas_terminal_model::EXIT_STATUS_UNKNOWN
}

/// Has this child exited?  Non-blocking, and it parks the status so the
/// `cleanup_pty_internal` that follows still reports the real exit code.
///
/// This is what decouples exit detection from EOF on the master fd.  A
/// grandchild that keeps the slave open means the master never reaches EOF,
/// so a child could exit with the terminal stuck in `running` forever; the
/// supervisor polls this instead, woken by SIGCHLD.
pub fn poll_child_exited(handle: &PtyHandle) -> bool {
    let mut reaped = reaped_statuses().lock().unwrap();
    if reaped.contains_key(&handle.child_pid) {
        return true;
    }
    // Same lock order as reap_zombies and collect_exit_status: reaped first,
    // then pty_pids, so a concurrent reaper cannot take the status between
    // the check and the park.
    let owned = pty_pids().lock().unwrap();
    if !owned.contains(&handle.child_pid) {
        // Already collected — the caller has its status.
        return false;
    }
    let mut wstatus: libc::c_int = 0;
    let pid = unsafe { libc::waitpid(handle.child_pid, &mut wstatus, libc::WNOHANG) };
    if pid > 0 {
        reaped.insert(pid, status_from_wstatus(wstatus));
        return true;
    }
    false
}

/// Give up on a child's exit status without giving up on reaping it, and
/// schedule the `SIGKILL` that finishes the job if the `SIGHUP` did not.
///
/// Closing a terminal hangs a live child up and never reports what it exited with,
/// so nothing will ever call `collect_exit_status` for it.  It still has to be
/// waited: the `SIGHUP` only asks it to die, and an unwaited child is a
/// zombie for the life of the server.  Moving the pid here keeps
/// `reap_zombies` sweeping it — discarding the status rather than parking it —
/// until the wait succeeds and the registration goes away for good.
///
/// `kill_group_at` is when [`escalate_abandoned`] stops asking.  Reaping is
/// what cancels it: a pid the kernel has taken back may already name somebody
/// else's process group, and this is the one place that signals a group by
/// number with no handle left to check it against.
pub fn abandon_pty_pid(handle: &PtyHandle, kill_group_at: Instant) {
    let mut reaped = reaped_statuses().lock().unwrap();
    pty_pids().lock().unwrap().remove(&handle.child_pid);
    reaped.remove(&handle.child_pid);
    abandoned_pids()
        .lock()
        .unwrap()
        .insert(handle.child_pid, Some(kill_group_at));
}

/// `SIGKILL` the process groups whose hangup grace has run out.
///
/// The second half of the terminal stop sequence: `SIGHUP` to the
/// group, wait `TimeoutStopSec`, then this.  A child that ignores `SIGHUP`, or
/// one whose descendants redirected away from the terminal, gets no say in
/// this one.
pub fn escalate_abandoned(now: Instant) {
    let mut pids = abandoned_pids().lock().unwrap();
    for (&pid, kill_at) in pids.iter_mut() {
        if kill_at.is_some_and(|at| now >= at) {
            *kill_at = None;
            unsafe {
                libc::kill(-pid, libc::SIGKILL);
            }
        }
    }
}

/// When [`escalate_abandoned`] next has work, so the supervisor sleeps until
/// exactly then instead of finding out on its backstop sweep.
pub fn next_abandoned_kill() -> Option<Instant> {
    abandoned_pids()
        .lock()
        .unwrap()
        .values()
        .flatten()
        .min()
        .copied()
}

/// Is reaping unowned children this process's job?
///
/// Only as PID 1.  A PTY grandchild that outlives its parent reparents to
/// init, and if that is us, nobody else will ever wait for it.  Elsewhere an
/// unowned child of this process belongs to a subsystem that reaps it itself,
/// and taking its status is the theft this reaper used to commit.
///
/// A nested `PR_SET_CHILD_SUBREAPER` ancestor would also collect orphans, but
/// yas never sets that on itself and nothing in the tree arranges it, so the
/// PID check is the whole realistic surface.
fn adopts_orphans() -> bool {
    unsafe { libc::getpid() == 1 }
}

pub fn reap_zombies() {
    // Backstop reaper, targeted at pids this module owns.
    //
    // It used to drain `waitpid(-1)` unconditionally and discard anything
    // foreign, which reaped other subsystems' children out from under them:
    // the audio pipeline's own `try_wait` would find the status already
    // taken, and a language server's engine likewise.  The supervisor reaps
    // PTY children promptly off SIGCHLD; this stays as a slow sweep so a
    // missed wakeup cannot leave one a zombie.
    let mut reaped = reaped_statuses().lock().unwrap();
    let owned = pty_pids().lock().unwrap();
    for &pid in owned.iter() {
        let mut wstatus: libc::c_int = 0;
        if unsafe { libc::waitpid(pid, &mut wstatus, libc::WNOHANG) } > 0 {
            reaped.insert(pid, status_from_wstatus(wstatus));
        }
    }
    // Children hung up by terminal close. Nobody wants their status, but they
    // still have to be waited or they stay zombies — a server cycling
    // terminals would march to RLIMIT_NPROC.  Drop each registration only
    // once the wait succeeds, so a child still winding down is retried; that
    // is also what disarms a pending group `SIGKILL`, since the pid stops
    // being ours to signal the moment the kernel takes it back.
    let mut abandoned = abandoned_pids().lock().unwrap();
    abandoned
        .retain(|&pid, _| unsafe { libc::waitpid(pid, std::ptr::null_mut(), libc::WNOHANG) } <= 0);
    if !adopts_orphans() {
        return;
    }
    // Running as init (a container entrypoint, say).  Escaped grandchildren
    // reparent here and nothing else will ever collect them, so drain what is
    // left.  This is the old unconditional behaviour, now scoped to the one
    // case where it is correct rather than merely harmful-and-tolerated.
    loop {
        let mut wstatus: libc::c_int = 0;
        let pid = unsafe { libc::waitpid(-1, &mut wstatus, libc::WNOHANG) };
        if pid <= 0 {
            break;
        }
        if owned.contains(&pid) {
            reaped.insert(pid, status_from_wstatus(wstatus));
        }
        // This drain is indiscriminate, so it can collect an abandoned child
        // out from under its own escalation.  Forget the pid with the status:
        // signalling a group whose number the kernel has already recycled is
        // worse than letting a survivor run.
        abandoned.remove(&pid);
    }
}

/// Statuses reaped by `reap_zombies` before the owning PTY collected them;
/// drained by `collect_exit_status`, so it stays near-empty in the usual path.
fn reaped_statuses() -> &'static Mutex<HashMap<libc::pid_t, i32>> {
    static REAPED: OnceLock<Mutex<HashMap<libc::pid_t, i32>>> = OnceLock::new();
    REAPED.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Children hung up by terminal close, each mapped to the instant its process
/// group gets `SIGKILL` — `None` once that has gone out, or once the child was
/// reaped before the grace elapsed.  Emptied by `reap_zombies` as each one
/// dies.
fn abandoned_pids() -> &'static Mutex<HashMap<libc::pid_t, Option<Instant>>> {
    static PIDS: OnceLock<Mutex<HashMap<libc::pid_t, Option<Instant>>>> = OnceLock::new();
    PIDS.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Live PTY child pids, so the backstop parks statuses only for
/// children this module owns. A PTY registers on spawn and deregisters
/// when its exit status is collected.
fn pty_pids() -> &'static Mutex<std::collections::HashSet<libc::pid_t>> {
    static PIDS: OnceLock<Mutex<std::collections::HashSet<libc::pid_t>>> = OnceLock::new();
    PIDS.get_or_init(|| Mutex::new(std::collections::HashSet::new()))
}

/// Serialize every raw fork with `std::process::Command` spawning.
///
/// `Command::spawn` waits for EOF on a private exec-error pipe. A concurrent
/// raw fork can inherit that pipe and keep it open indefinitely (PTY children
/// do substantial setup before exec, and test children may never exec), which
/// makes the spawning thread hang. All server fork sites use this lock.
fn child_spawn_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

/// Fork while excluding `Command::spawn` error-pipe creation.
///
/// Signals stay blocked across `fork()` until the child has put every
/// signal the server catches back to its default action. Until `execve` the
/// child would otherwise run the server's handlers: a SIGTERM sent to a
/// terminal that had just started ran the server's shutdown handler in the
/// child and was lost, and the program the child became kept running. A
/// signal sent in that window now waits, then takes its default action, as
/// it would after exec.
///
/// The child deliberately leaks its copied guard: unlocking a pthread mutex
/// after fork is not async-signal-safe, and exec/_exit will discard it.
pub(crate) fn fork_child() -> libc::pid_t {
    let guard = child_spawn_lock().lock().unwrap();
    // SAFETY: plain sigset_t values; this thread's mask is restored on both
    // sides of the fork below.
    let mut all: libc::sigset_t = unsafe { std::mem::zeroed() };
    let mut previous: libc::sigset_t = unsafe { std::mem::zeroed() };
    unsafe {
        libc::sigfillset(&mut all);
        libc::pthread_sigmask(libc::SIG_SETMASK, &all, &mut previous);
    }
    let pid = unsafe { libc::fork() };
    if pid == 0 {
        std::mem::forget(guard);
        // SAFETY: the forked child has one thread and only makes
        // async-signal-safe calls here.
        unsafe {
            reset_caught_signals();
            libc::sigprocmask(libc::SIG_SETMASK, &previous, std::ptr::null_mut());
        }
    } else {
        unsafe {
            libc::pthread_sigmask(libc::SIG_SETMASK, &previous, std::ptr::null_mut());
        }
    }
    pid
}

/// Put every signal this process catches back to its default action, as
/// `execve` does. Ignored signals stay ignored, as they would across exec.
///
/// # Safety
///
/// For a freshly forked child: only calls `sigaction`, which is
/// async-signal-safe.
unsafe fn reset_caught_signals() {
    // Past the last signal, sigaction fails with EINVAL and is skipped.
    for signal in 1..=64 {
        if signal == libc::SIGKILL || signal == libc::SIGSTOP {
            continue;
        }
        let mut current: libc::sigaction = unsafe { std::mem::zeroed() };
        if unsafe { libc::sigaction(signal, std::ptr::null(), &mut current) } != 0 {
            continue;
        }
        if current.sa_sigaction == libc::SIG_DFL || current.sa_sigaction == libc::SIG_IGN {
            continue;
        }
        let mut default: libc::sigaction = unsafe { std::mem::zeroed() };
        default.sa_sigaction = libc::SIG_DFL;
        unsafe { libc::sigaction(signal, &default, std::ptr::null_mut()) };
    }
}

/// Register a pid as a live PTY child (backstop-parkable).
pub(crate) fn register_pty_pid(pid: libc::pid_t) {
    pty_pids().lock().unwrap().insert(pid);
}

/// Spawn and register a non-PTY child while excluding the server backstop.
///
/// The PID-1 orphan sweep uses `waitpid(-1)`. Holding the registry locks over
/// OS child creation and insertion prevents it from observing a freshly
/// spawned child before that child has an owner and discarding its status.
pub(crate) fn spawn_registered_child<T, E>(
    spawn: impl FnOnce() -> Result<(libc::pid_t, T), E>,
) -> Result<T, E> {
    let _spawn = child_spawn_lock().lock().unwrap();
    let _reaped = reaped_statuses().lock().unwrap();
    let mut owned = pty_pids().lock().unwrap();
    let (pid, child) = spawn()?;
    owned.insert(pid);
    Ok(child)
}

/// Forget a registered child after its owner collected the status itself.
pub(crate) fn deregister_child_pid(pid: libc::pid_t) {
    let mut reaped = reaped_statuses().lock().unwrap();
    pty_pids().lock().unwrap().remove(&pid);
    reaped.remove(&pid);
}

/// Recover a status parked by the server backstop, deregistering the child.
///
/// Returns the same convention as PTYs: non-negative exit code, negative
/// signal, or `None` when the backstop did not collect this child.
pub(crate) fn take_reaped_child_status(pid: libc::pid_t) -> Option<i32> {
    let mut reaped = reaped_statuses().lock().unwrap();
    pty_pids().lock().unwrap().remove(&pid);
    reaped.remove(&pid)
}

/// WEXITSTATUS on normal exit, negated signal if signalled, else UNKNOWN.
fn status_from_wstatus(wstatus: libc::c_int) -> i32 {
    if libc::WIFEXITED(wstatus) {
        libc::WEXITSTATUS(wstatus)
    } else if libc::WIFSIGNALED(wstatus) {
        -(libc::WTERMSIG(wstatus) as i32)
    } else {
        yas_terminal_model::EXIT_STATUS_UNKNOWN
    }
}

/// Emit parser-owned keyboard replies before the legacy query responses.
pub fn respond_to_queries(
    handle: &PtyHandle,
    scan: &mut crate::TerminalScan,
    keyboard_replies: &[u8],
) {
    pty_write_all(handle.master_fd, keyboard_replies);
    for resp in std::mem::take(&mut scan.responses) {
        pty_write_all(handle.master_fd, resp.as_bytes());
    }
}

pub fn pty_reader(
    reader_fd: OwnedFd,
    tx: mpsc::Sender<PtyInput>,
    notify: Arc<Notify>,
    finish: Arc<AtomicBool>,
) {
    // Closing/restarting a terminal may recycle the writer's descriptor while
    // this thread is polling or publishing a chunk. Keep an independent owned
    // descriptor until the reader exits, so it cannot read another terminal.
    let fd = reader_fd.as_raw_fd();
    unsafe {
        let flags = libc::fcntl(fd, libc::F_GETFL);
        libc::fcntl(fd, libc::F_SETFL, flags & !libc::O_NONBLOCK);
    }
    let mut buf = vec![0u8; 64 * 1024];
    let mut sync_scan_tail = Vec::new();
    let mut drain_remaining = None;

    while !tx.is_closed() {
        if drain_remaining.is_none() && finish.load(Ordering::Acquire) {
            // Take a finite cutoff: a surviving descendant may keep writing.
            // The previous read's entire chunk has already been sent.
            let mut available: libc::c_int = 0;
            if unsafe { libc::ioctl(fd, libc::FIONREAD, &mut available) } < 0 {
                let _ = tx.blocking_send(PtyInput::Eof);
                notify.notify_one();
                return;
            }
            drain_remaining = Some(available.max(0) as usize);
        }
        if drain_remaining == Some(0) {
            let _ = tx.blocking_send(PtyInput::Eof);
            notify.notify_one();
            return;
        }
        let mut pollfd = libc::pollfd {
            fd,
            events: libc::POLLIN,
            revents: 0,
        };
        let ready = unsafe { libc::poll(&mut pollfd, 1, 50) };
        if ready == 0 {
            continue;
        }
        if ready < 0 && std::io::Error::last_os_error().kind() == std::io::ErrorKind::Interrupted {
            continue;
        }
        let limit = drain_remaining.unwrap_or(buf.len()).min(buf.len());
        let n = if ready < 0 {
            -1
        } else {
            unsafe { libc::read(fd, buf.as_mut_ptr().cast(), limit) }
        };
        if n < 0
            && matches!(
                std::io::Error::last_os_error().kind(),
                std::io::ErrorKind::Interrupted | std::io::ErrorKind::WouldBlock
            )
        {
            continue;
        }
        if n > 0 {
            if let Some(remaining) = &mut drain_remaining {
                *remaining -= n as usize;
            }
            let data = buf[..n as usize].to_vec();
            let mut remaining = data;
            loop {
                if remaining.is_empty() {
                    break;
                }
                if let Some(boundary) = crate::find_sync_output_end(&sync_scan_tail, &remaining) {
                    let before = remaining[..boundary].to_vec();
                    let after = remaining[boundary..].to_vec();
                    crate::update_sync_scan_tail(&mut sync_scan_tail, &before);
                    if tx.blocking_send(PtyInput::SyncBoundary { before }).is_err() {
                        return;
                    }
                    notify.notify_one();
                    remaining = after;
                } else {
                    crate::update_sync_scan_tail(&mut sync_scan_tail, &remaining);
                    if tx.blocking_send(PtyInput::Data(remaining)).is_err() {
                        return;
                    }
                    notify.notify_one();
                    break;
                }
            }
        } else {
            let _ = tx.blocking_send(PtyInput::Eof);
            notify.notify_one();
            return;
        }
    }
}

/// Spawn a terminal.
///
/// `list_command` is what the terminal catalogue will show; the caller
/// renders it, because the same string has to clear the catalog's size guard
/// before the id is allocated.
#[allow(clippy::too_many_arguments)]
pub fn spawn_pty(
    shell: &str,
    shell_flags: &str,
    rows: u16,
    cols: u16,
    id: u16,
    tag: &str,
    spec: ChildSpec<'_>,
    list_command: Option<&str>,
    scrollback: usize,
    state: AppState,
    session_env: Option<&crate::app_env::SessionEnv>,
) -> Option<crate::Pty> {
    let mut master: libc::c_int = 0;
    let mut slave: libc::c_int = 0;
    unsafe {
        if libc::openpty(
            &mut master,
            &mut slave,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
        ) != 0
        {
            eprintln!("openpty failed for pty {id}");
            return None;
        }
        let ws = libc::winsize {
            ws_row: rows,
            ws_col: cols,
            ws_xpixel: 0,
            ws_ypixel: 0,
        };
        libc::ioctl(master, libc::TIOCSWINSZ, &ws);
    }

    // Build the child's environment before fork() to avoid calling
    // set_var/remove_var after fork in a multi-threaded process (UB per POSIX).
    let child_env = spawn_child_env(&spec, &state, session_env);
    let child_envp: Vec<*const libc::c_char> = child_env
        .iter()
        .map(|c| c.as_ptr())
        .chain(std::iter::once(std::ptr::null()))
        .collect();
    // Resolve the program and lay out its argv before fork: execve does not
    // search PATH, and neither the allocation nor a NUL-check may happen on
    // the child's side of the fork.
    let Some(plan) = plan_exec(&spec, shell, shell_flags, &child_env) else {
        eprintln!("cannot resolve a program to run for pty {id}");
        unsafe {
            libc::close(master);
            libc::close(slave);
        }
        return None;
    };
    let dir_c = match spec.dir.map(CString::new) {
        Some(Ok(dir)) => Some(dir),
        None => None,
        Some(Err(_)) => {
            eprintln!("working directory for pty {id} contains a NUL");
            unsafe {
                libc::close(master);
                libc::close(slave);
            }
            return None;
        }
    };

    let reader_fd = match unsafe { BorrowedFd::borrow_raw(master) }.try_clone_to_owned() {
        Ok(fd) => fd,
        Err(_) => {
            unsafe {
                libc::close(master);
                libc::close(slave);
            }
            return None;
        }
    };
    let pid = fork_child();
    if pid < 0 {
        eprintln!("fork failed for pty {id}");
        unsafe {
            libc::close(master);
            libc::close(slave);
        }
        return None;
    }

    if pid == 0 {
        unsafe {
            libc::close(master);
            libc::setsid();
            libc::ioctl(slave, libc::TIOCSCTTY as _, 0);
            libc::dup2(slave, 0);
            libc::dup2(slave, 1);
            libc::dup2(slave, 2);
            if slave > 2 {
                libc::close(slave);
            }
            // Close all inherited parent fds (IPC listener, other PTY masters,
            // epoll fd, compositor fds, etc.) to prevent the child from
            // accessing other sessions or accepting new connections.
            close_fds_except(3, &[]);
            // Reset SIGPIPE to default — the Rust runtime sets it to SIG_IGN,
            // and child programs that rely on SIGPIPE (e.g. piped commands)
            // would get EPIPE errors instead of being killed.
            libc::signal(libc::SIGPIPE, libc::SIG_DFL);
        }
        set_qos_user_interactive();
        // A working directory that cannot be entered used to be ignored, which
        // left the child running somewhere the client never asked for and had
        // no way to notice. Say so on the terminal and stop.
        if let Some(dir_c) = &dir_c
            && unsafe { libc::chdir(dir_c.as_ptr()) } != 0
        {
            unsafe { child_fail(b"cannot enter working directory: ", dir_c.as_bytes()) };
        }
        unsafe { plan.exec(&child_envp) }
    }

    unsafe {
        libc::close(slave);
        let flags = libc::fcntl(master, libc::F_GETFL);
        libc::fcntl(master, libc::F_SETFL, flags | libc::O_NONBLOCK);
    }

    state.pty_fds.write().unwrap().insert(id, master);
    let (byte_tx, byte_rx) = mpsc::channel(PTY_CHANNEL_CAPACITY);
    let reader_handle = crate::PtyReaderHandle::spawn(id, {
        let notify = state.delivery_notify.clone();
        move |finish| pty_reader(reader_fd, byte_tx, notify, finish)
    });
    let handle = PtyHandle {
        master_fd: master,
        child_pid: pid,
    };
    register_pty_pid(pid);
    let lflag_cache = pty_lflag(&handle);

    Some(crate::Pty {
        handle,
        driver: Box::new(yas_terminal_driver::TerminalDriver::new(
            rows, cols, scrollback,
        )),
        tag: tag.to_owned(),
        dirty: true,
        snapshot_not_before: None,
        snapshot_by: None,
        ready_frames: std::collections::VecDeque::new(),
        byte_rx,
        reader_handle,
        lflag_cache,
        lflag_last: std::time::Instant::now(),
        last_title_send: std::time::Instant::now(),
        title_pending: false,
        last_used_rows_sent: 0,
        last_scrolled_lines: 0,
        deadline: None,
        stop_deadline: None,
        exit_drain_deadline: None,
        exit_reason: yas_terminal_model::EXIT_REASON_NORMAL,
        exited: false,
        exited_at: None,
        generation: 0,
        exit_status: yas_terminal_model::EXIT_STATUS_UNKNOWN,
        command: list_command.map(str::to_owned),
        spec: spec.to_owned_spec(),
        native_launch: None,
        osc7_cwd: None,
        indicators: Default::default(),
        journal: crate::journal::CommandJournal::default(),
        osc_carry: Vec::new(),
    })
}

#[allow(clippy::too_many_arguments)]
pub fn respawn_child(
    shell: &str,
    shell_flags: &str,
    rows: u16,
    cols: u16,
    pty_id: u16,
    spec: ChildSpec<'_>,
    state: AppState,
    session_env: Option<&crate::app_env::SessionEnv>,
) -> Option<(PtyHandle, crate::PtyReaderHandle, mpsc::Receiver<PtyInput>)> {
    let mut master: libc::c_int = 0;
    let mut slave: libc::c_int = 0;
    unsafe {
        if libc::openpty(
            &mut master,
            &mut slave,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
        ) != 0
        {
            return None;
        }
        let ws = libc::winsize {
            ws_row: rows,
            ws_col: cols,
            ws_xpixel: 0,
            ws_ypixel: 0,
        };
        libc::ioctl(master, libc::TIOCSWINSZ, &ws);
    }

    // Build the child's environment before fork() (same rationale as spawn_pty).
    let child_env = spawn_child_env(&spec, &state, session_env);
    let child_envp: Vec<*const libc::c_char> = child_env
        .iter()
        .map(|c| c.as_ptr())
        .chain(std::iter::once(std::ptr::null()))
        .collect();
    let Some(plan) = plan_exec(&spec, shell, shell_flags, &child_env) else {
        unsafe {
            libc::close(master);
            libc::close(slave);
        }
        return None;
    };
    let dir_c = match spec.dir.map(CString::new) {
        Some(Ok(dir)) => Some(dir),
        None => None,
        Some(Err(_)) => {
            unsafe {
                libc::close(master);
                libc::close(slave);
            }
            return None;
        }
    };

    let reader_fd = match unsafe { BorrowedFd::borrow_raw(master) }.try_clone_to_owned() {
        Ok(fd) => fd,
        Err(_) => {
            unsafe {
                libc::close(master);
                libc::close(slave);
            }
            return None;
        }
    };
    let pid = fork_child();
    if pid < 0 {
        unsafe {
            libc::close(master);
            libc::close(slave);
        }
        return None;
    }
    if pid == 0 {
        unsafe {
            libc::close(master);
            libc::setsid();
            libc::ioctl(slave, libc::TIOCSCTTY as _, 0);
            libc::dup2(slave, 0);
            libc::dup2(slave, 1);
            libc::dup2(slave, 2);
            if slave > 2 {
                libc::close(slave);
            }
            close_fds_except(3, &[]);
            libc::signal(libc::SIGPIPE, libc::SIG_DFL);
        }
        set_qos_user_interactive();
        if let Some(dir_c) = &dir_c
            && unsafe { libc::chdir(dir_c.as_ptr()) } != 0
        {
            unsafe { child_fail(b"cannot enter working directory: ", dir_c.as_bytes()) };
        }
        unsafe { plan.exec(&child_envp) }
    }

    unsafe {
        libc::close(slave);
        let flags = libc::fcntl(master, libc::F_GETFL);
        libc::fcntl(master, libc::F_SETFL, flags | libc::O_NONBLOCK);
    }

    state.pty_fds.write().unwrap().insert(pty_id, master);
    let (byte_tx, byte_rx) = mpsc::channel(PTY_CHANNEL_CAPACITY);
    let reader_handle = crate::PtyReaderHandle::spawn(pty_id, {
        let notify = state.delivery_notify.clone();
        move |finish| pty_reader(reader_fd, byte_tx, notify, finish)
    });
    let handle = PtyHandle {
        master_fd: master,
        child_pid: pid,
    };
    register_pty_pid(pid);
    Some((handle, reader_handle, byte_rx))
}

#[cfg(test)]
mod tests {
    use super::{
        ChildEnvironmentBase, ChildSpec, PtyHandle, apply_server_yas_env, build_child_env,
        child_path, collect_exit_status, plan_exec, reap_zombies, resolve_in_path,
    };
    use std::collections::HashMap;
    use std::ffi::CString;
    use std::time::{Duration, Instant};

    #[test]
    fn kitty_detection_reply_precedes_device_attributes_barrier() {
        use std::io::Read;
        use std::os::fd::AsRawFd;
        let (mut reader, writer) = os_pipe::pipe().unwrap();
        let handle = PtyHandle {
            master_fd: writer.as_raw_fd(),
            child_pid: -1,
        };
        let mut driver = yas_terminal_driver::TerminalDriver::new(24, 80, 0);
        let mut scan = crate::parse_terminal_queries(b"\x1b[?u\x1b[c", (24, 80), (0, 0));
        let expected = [b"\x1b[?0u".as_slice(), scan.responses.concat().as_bytes()].concat();
        driver.process(b"\x1b[?u\x1b[c");
        super::respond_to_queries(&handle, &mut scan, &driver.take_keyboard_replies());
        drop(writer);
        let mut replies = Vec::new();
        reader.read_to_end(&mut replies).unwrap();
        assert_eq!(replies, expected);
        assert!(scan.responses.is_empty());
    }

    #[tokio::test]
    async fn retired_reader_cannot_consume_reused_descriptor_output() {
        use std::io::{Read, Write};
        use std::os::fd::{AsFd, AsRawFd};
        use std::sync::{Arc, atomic::AtomicBool};
        use tokio::sync::{Notify, mpsc};

        let (old_read, mut old_write) = os_pipe::pipe().unwrap();
        let (mut new_read, mut new_write) = os_pipe::pipe().unwrap();
        let expected = b"\x1b[?2026hold-1\x1b[?2026l\x1b[?2026hold-2\x1b[?2026l";
        old_write.write_all(expected).unwrap();
        let (tx, mut rx) = mpsc::channel(1);
        let reader_fd = old_read.as_fd().try_clone_to_owned().unwrap();
        let reader = std::thread::spawn(move || {
            super::pty_reader(
                reader_fd,
                tx,
                Arc::new(Notify::new()),
                Arc::new(AtomicBool::new(false)),
            );
        });
        tokio::time::timeout(Duration::from_secs(5), async {
            while rx.is_empty() {
                tokio::time::sleep(Duration::from_millis(1)).await;
            }
        })
        .await
        .unwrap();

        // The reader is blocked publishing its old chunk. Replace the original
        // descriptor atomically to model close followed by descriptor reuse,
        // without letting another test acquire the descriptor in between.
        assert_eq!(
            unsafe { libc::dup2(new_read.as_raw_fd(), old_read.as_raw_fd()) },
            old_read.as_raw_fd(),
        );
        drop(old_write);
        new_write.write_all(b"new-generation").unwrap();
        drop(new_write);
        let actual = tokio::time::timeout(Duration::from_secs(5), async {
            let mut actual = Vec::new();
            loop {
                match rx.recv().await.expect("ordered EOF before channel close") {
                    crate::PtyInput::Data(data) => actual.extend_from_slice(&data),
                    crate::PtyInput::SyncBoundary { before } => actual.extend_from_slice(&before),
                    crate::PtyInput::Eof => return actual,
                }
            }
        })
        .await
        .expect("retired reader reached EOF");
        reader.join().unwrap();
        assert_eq!(actual, expected);
        let mut untouched = String::new();
        new_read.read_to_string(&mut untouched).unwrap();
        assert_eq!(untouched, "new-generation");
    }

    #[tokio::test]
    async fn reader_releases_its_descriptor_when_receiver_closes() {
        use std::sync::{Arc, atomic::AtomicBool};
        use tokio::sync::{Notify, mpsc, oneshot};

        let (read, _write) = os_pipe::pipe().unwrap();
        let (tx, mut rx) = mpsc::channel(1);
        let (done, finished) = oneshot::channel();
        let reader = std::thread::spawn(move || {
            super::pty_reader(
                read.into(),
                tx,
                Arc::new(Notify::new()),
                Arc::new(AtomicBool::new(false)),
            );
            let _ = done.send(());
        });
        rx.close();
        tokio::time::timeout(Duration::from_secs(5), finished)
            .await
            .expect("reader exits even while the writer stays open")
            .unwrap();
        reader.join().unwrap();
    }

    #[tokio::test]
    async fn exit_drain_preserves_reader_chunk_and_pending_kernel_bytes() {
        use std::io::Write;
        use std::os::fd::{FromRawFd, OwnedFd};
        use std::sync::{
            Arc,
            atomic::{AtomicBool, Ordering},
        };
        use tokio::sync::{Notify, mpsc};

        let mut fds = [-1; 2];
        assert_eq!(unsafe { libc::pipe(fds.as_mut_ptr()) }, 0);
        let read_fd = unsafe { OwnedFd::from_raw_fd(fds[0]) };
        let mut writer = unsafe { std::fs::File::from_raw_fd(fds[1]) };
        let mut expected = Vec::new();
        for i in 0..100 {
            expected.extend_from_slice(format!("\x1b[?2026hframe-{i}\r\n\x1b[?2026l").as_bytes());
        }
        writer.write_all(&expected).unwrap();
        // The reader has room for one frame, then blocks inside its current
        // read. More bytes remain in that chunk than the channel can hold.
        let (tx, mut rx) = mpsc::channel(1);
        let finish = Arc::new(AtomicBool::new(false));
        let request = finish.clone();
        let reader = std::thread::spawn(move || {
            super::pty_reader(read_fd, tx, Arc::new(Notify::new()), request);
        });
        tokio::time::timeout(Duration::from_secs(5), async {
            while rx.is_empty() {
                tokio::time::sleep(Duration::from_millis(1)).await;
            }
        })
        .await
        .unwrap();
        // These bytes cannot be in the blocked reader's first read.
        let tail = b"FINAL-KERNEL-MARKER\r\n";
        writer.write_all(tail).unwrap();
        expected.extend_from_slice(tail);
        finish.store(true, Ordering::Release);
        let actual = tokio::time::timeout(Duration::from_secs(5), async {
            let mut actual = Vec::new();
            loop {
                match rx.recv().await.expect("ordered EOF before channel close") {
                    crate::PtyInput::Data(data) => actual.extend_from_slice(&data),
                    crate::PtyInput::SyncBoundary { before } => actual.extend_from_slice(&before),
                    crate::PtyInput::Eof => break,
                }
            }
            actual
        })
        .await
        .expect("drain completes even while the writer stays open");
        reader.join().unwrap();
        assert_eq!(actual, expected);
        drop(writer);
    }

    /// `build_child_env` with no client overrides — the shape every test that
    /// predates them expects.
    #[allow(clippy::too_many_arguments)]
    fn session_child_env(
        wayland_display: Option<&str>,
        x_display: Option<&str>,
        desktop_bus: Option<&str>,
        pulse_server: Option<&str>,
        pipewire_remote: Option<&str>,
        yas_sock: Option<&str>,
        path_dir: Option<&str>,
    ) -> Vec<CString> {
        let session_env = crate::app_env::session_env(
            wayland_display,
            x_display,
            desktop_bus,
            pulse_server,
            pipewire_remote,
        );
        build_child_env(
            Some(&session_env),
            yas_sock,
            None,
            path_dir,
            &[],
            &[],
            ChildEnvironmentBase::Derived,
            None,
        )
    }

    /// Block until `pid` exits but leave it unreaped (`WNOWAIT`), so the reaper
    /// under test still finds a zombie to consume. A concurrently running
    /// supervisor may win the reap and park its status first; `ECHILD` is the
    /// equivalent completed state for these tests.
    fn wait_until_zombie(pid: libc::pid_t) {
        let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
        let ret = unsafe {
            libc::waitid(
                libc::P_PID,
                pid as libc::id_t,
                &mut info,
                libc::WEXITED | libc::WNOWAIT,
            )
        };
        assert!(
            ret == 0 || std::io::Error::last_os_error().raw_os_error() == Some(libc::ECHILD),
            "waitid(WNOWAIT) failed: {}",
            std::io::Error::last_os_error(),
        );
    }

    /// The reap_zombies backstop reaps a PTY child before collect_exit_status
    /// runs; collect_exit_status must still report the child's real code (42),
    /// not UNKNOWN (which the client renders as a bogus exit 1).
    #[test]
    fn collect_exit_status_survives_backstop_reap() {
        let pid = super::fork_child();
        assert!(pid >= 0, "fork failed");
        if pid == 0 {
            unsafe { libc::_exit(42) };
        }

        // The backstop parks statuses only for registered PTY children.
        super::register_pty_pid(pid);
        wait_until_zombie(pid);
        reap_zombies();

        let handle = PtyHandle {
            master_fd: -1,
            child_pid: pid,
        };
        assert_eq!(collect_exit_status(&handle), 42);
    }

    /// Fork a session leader that forks a child of its own, both parked in
    /// `pause()`.  Returns (leader, grandchild).  Mirrors the shape that
    /// matters in practice: a shell with a running command under it.
    fn fork_leader_with_child() -> (libc::pid_t, libc::pid_t) {
        fork_leader_with_child_ignoring(&[])
    }

    /// As [`fork_leader_with_child`], with `signals` set to `SIG_IGN` before
    /// the inner fork so the grandchild inherits the disposition too — the
    /// shape `trap "" HUP` leaves behind, and the reason a hangup needs
    /// escalating.
    fn fork_leader_with_child_ignoring(signals: &[libc::c_int]) -> (libc::pid_t, libc::pid_t) {
        let mut fds = [0; 2];
        assert_eq!(unsafe { libc::pipe(fds.as_mut_ptr()) }, 0, "pipe failed");
        let leader = super::fork_child();
        assert!(leader >= 0, "fork failed");
        if leader == 0 {
            unsafe {
                libc::close(fds[0]);
                libc::setsid();
                for &sig in signals {
                    libc::signal(sig, libc::SIG_IGN);
                }
                let grandchild = libc::fork();
                if grandchild == 0 {
                    loop {
                        libc::pause();
                    }
                }
                // Hand the grandchild's pid back and park.
                let bytes = (grandchild as i32).to_le_bytes();
                libc::write(fds[1], bytes.as_ptr().cast(), 4);
                loop {
                    libc::pause();
                }
            }
        }
        unsafe { libc::close(fds[1]) };
        let mut buf = [0u8; 4];
        let n = unsafe { libc::read(fds[0], buf.as_mut_ptr().cast(), 4) };
        assert_eq!(n, 4, "did not receive grandchild pid");
        unsafe { libc::close(fds[0]) };
        (leader, i32::from_le_bytes(buf))
    }

    /// SIGKILL a forked group when the test ends, pass or fail.
    ///
    /// A failed assertion leaves the paused children holding the harness's
    /// captured stdout open, so without this a regression hangs the whole run
    /// instead of failing one test.
    struct KillGroupOnDrop(libc::pid_t);

    impl Drop for KillGroupOnDrop {
        fn drop(&mut self) {
            unsafe {
                libc::kill(-self.0, libc::SIGKILL);
                libc::waitpid(self.0, std::ptr::null_mut(), 0);
            }
        }
    }

    fn is_alive(pid: libc::pid_t) -> bool {
        // Signal 0 probes without delivering.  A zombie still answers, so
        // reap first at the call sites that care.
        unsafe { libc::kill(pid, 0) == 0 }
    }

    /// Poll until `pid` is unreachable.  The grandchild is not this process's
    /// child, so `waitid` answers ECHILD for it — once its parent dies it is
    /// reparented and reaped by the subreaper, and probing is the only thing
    /// left that works.
    fn wait_until_gone(pid: libc::pid_t) {
        for _ in 0..500 {
            if !is_alive(pid) {
                return;
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        panic!("pid {pid} still alive after 5s");
    }

    /// The bug this replaced: `kill(pid, sig)` reached the session leader and
    /// nothing else, so killing a shell left its children running.
    #[test]
    fn leader_only_kill_spares_the_child() {
        let (leader, grandchild) = fork_leader_with_child();
        let handle = PtyHandle {
            master_fd: -1,
            child_pid: leader,
        };

        super::kill_pty(&handle, libc::SIGKILL, false);
        wait_until_zombie(leader);
        assert!(
            is_alive(grandchild),
            "leader-only kill should not reach the child"
        );

        unsafe {
            libc::kill(grandchild, libc::SIGKILL);
            libc::waitpid(leader, std::ptr::null_mut(), 0);
        }
    }

    #[test]
    fn group_kill_reaches_the_child() {
        let (leader, grandchild) = fork_leader_with_child();
        let handle = PtyHandle {
            master_fd: -1,
            child_pid: leader,
        };

        super::kill_pty(&handle, libc::SIGKILL, true);
        wait_until_zombie(leader);
        unsafe {
            libc::waitpid(leader, std::ptr::null_mut(), 0);
        }
        wait_until_gone(grandchild);
    }

    /// The parent can receive a terminal signal request before the forked
    /// child has reached `setsid()`. Its future process group does not exist
    /// yet, so the group send must fall back to the leader itself.
    #[test]
    fn group_kill_reaches_the_leader_before_setsid() {
        let pid = super::fork_child();
        assert!(pid >= 0, "fork failed");
        if pid == 0 {
            unsafe {
                loop {
                    libc::pause();
                }
            }
        }
        assert_ne!(
            unsafe { libc::getpgid(pid) },
            pid,
            "child already leads a group"
        );
        let handle = PtyHandle {
            master_fd: -1,
            child_pid: pid,
        };

        super::kill_pty(&handle, libc::SIGKILL, true);
        let mut reaped = false;
        for _ in 0..500 {
            let result = unsafe { libc::waitpid(pid, std::ptr::null_mut(), libc::WNOHANG) };
            if result == pid {
                reaped = true;
                break;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        if !reaped {
            unsafe {
                libc::kill(pid, libc::SIGKILL);
                libc::waitpid(pid, std::ptr::null_mut(), 0);
            }
        }
        assert!(reaped, "group kill missed the pre-setsid child");
    }

    /// A signal that reaches a forked child before `execve` takes its
    /// default action. Until exec the child carries the server's handlers,
    /// and the server catches SIGTERM (its own shutdown): a SIGTERM that a
    /// client sent right after starting or restarting a terminal ran that
    /// handler in the child and was lost, and the program the child became
    /// kept running.
    #[test]
    fn a_signal_before_exec_takes_its_default_action() {
        extern "C" fn caught(_: libc::c_int) {}
        // Catch SIGTERM as the server does, for as long as the test runs.
        let mut action: libc::sigaction = unsafe { std::mem::zeroed() };
        action.sa_sigaction = caught as extern "C" fn(libc::c_int) as libc::sighandler_t;
        let mut previous: libc::sigaction = unsafe { std::mem::zeroed() };
        assert_eq!(
            unsafe { libc::sigaction(libc::SIGTERM, &action, &mut previous) },
            0
        );

        let pid = super::fork_child();
        assert!(pid >= 0, "fork failed");
        if pid == 0 {
            // Where a PTY child would still be setting up.
            unsafe {
                loop {
                    libc::pause();
                }
            }
        }
        unsafe { libc::kill(pid, libc::SIGTERM) };
        let mut status = 0;
        let mut reaped = false;
        for _ in 0..500 {
            if unsafe { libc::waitpid(pid, &mut status, libc::WNOHANG) } == pid {
                reaped = true;
                break;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        if !reaped {
            unsafe {
                libc::kill(pid, libc::SIGKILL);
                libc::waitpid(pid, &mut status, 0);
            }
        }
        unsafe { libc::sigaction(libc::SIGTERM, &previous, std::ptr::null_mut()) };
        assert!(
            reaped,
            "the child swallowed SIGTERM with the parent's handler"
        );
        assert!(
            libc::WIFSIGNALED(status) && libc::WTERMSIG(status) == libc::SIGTERM,
            "status {status:#x}"
        );
    }

    /// Exit detection must not depend on the master fd reaching EOF: a
    /// grandchild holding the slave open keeps a dead terminal marked
    /// running forever.  `poll_child_exited` answers from the child itself.
    #[test]
    fn poll_child_exited_reports_a_dead_child() {
        let pid = super::fork_child();
        assert!(pid >= 0, "fork failed");
        if pid == 0 {
            unsafe { libc::_exit(7) };
        }
        super::register_pty_pid(pid);
        let handle = PtyHandle {
            master_fd: -1,
            child_pid: pid,
        };

        wait_until_zombie(pid);
        assert!(super::poll_child_exited(&handle));
        // And the status it parked is still the one the caller gets.
        assert_eq!(collect_exit_status(&handle), 7);
    }

    #[test]
    fn poll_child_exited_is_false_while_the_child_runs() {
        let (leader, grandchild) = fork_leader_with_child();
        super::register_pty_pid(leader);
        let handle = PtyHandle {
            master_fd: -1,
            child_pid: leader,
        };

        assert!(!super::poll_child_exited(&handle));

        super::kill_pty(&handle, libc::SIGKILL, true);
        wait_until_zombie(leader);
        assert!(super::poll_child_exited(&handle));
        unsafe {
            libc::waitpid(leader, std::ptr::null_mut(), 0);
        }
        wait_until_gone(grandchild);
    }

    /// Terminal close hangs a live child up and never asks its status. It still
    /// has to be waited, or every close leaves a zombie for the life of the
    /// server and a terminal-cycling client marches to RLIMIT_NPROC.
    #[test]
    fn abandoned_children_are_still_reaped() {
        let pid = super::fork_child();
        assert!(pid >= 0, "fork failed");
        if pid == 0 {
            unsafe { libc::_exit(0) };
        }
        super::register_pty_pid(pid);
        let handle = PtyHandle {
            master_fd: -1,
            child_pid: pid,
        };

        // The close path: no status will ever be collected for this child.
        // The grace is far off, so this is the plain hangup-worked case.
        super::abandon_pty_pid(&handle, Instant::now() + Duration::from_secs(3600));
        wait_until_zombie(pid);
        reap_zombies();

        // Reaped, so no longer waitable — a still-zombie child would return
        // its pid here instead of -1.
        let ret = unsafe { libc::waitpid(pid, std::ptr::null_mut(), libc::WNOHANG) };
        assert_eq!(ret, -1, "child was left unreaped");

        // And the pending escalation went with it: the pid is the kernel's to
        // hand out again, so nothing may signal that group afterwards.
        assert!(
            !super::abandoned_pids().lock().unwrap().contains_key(&pid),
            "reaping left an armed escalation on a released pid"
        );
    }

    /// The terminal-close half was missing: SIGHUP is a request, and a child that
    /// ignores it — with a grandchild that inherited the disposition — has to
    /// be gone anyway once `TimeoutStopSec` elapses.
    #[test]
    fn hangup_escalates_to_a_group_sigkill() {
        let (leader, grandchild) = fork_leader_with_child_ignoring(&[libc::SIGHUP]);
        let _cleanup = KillGroupOnDrop(leader);
        super::register_pty_pid(leader);
        let handle = PtyHandle {
            master_fd: -1,
            child_pid: leader,
        };

        // What the close path does, with a grace that has already run out.
        let due = Instant::now();
        super::kill_pty(&handle, libc::SIGHUP, true);
        super::abandon_pty_pid(&handle, due);
        assert!(
            is_alive(leader),
            "a child ignoring SIGHUP should survive the hangup"
        );
        assert_eq!(
            super::abandoned_pids().lock().unwrap().get(&leader),
            Some(&Some(due)),
            "the escalation was not armed"
        );

        super::escalate_abandoned(due);
        // The grandchild inherited the ignored SIGHUP and is only reachable
        // through the group, so its death is what says the escalation reached
        // past the leader.  Asserting on the leader instead would race the
        // reaper: any concurrent `reap_zombies` may collect it first.
        wait_until_gone(grandchild);
        reap_zombies();
    }

    /// The grace is a grace: nothing may die before it elapses.
    #[test]
    fn an_undue_escalation_does_not_fire() {
        let (leader, grandchild) = fork_leader_with_child_ignoring(&[libc::SIGHUP]);
        let _cleanup = KillGroupOnDrop(leader);
        let handle = PtyHandle {
            master_fd: -1,
            child_pid: leader,
        };

        let due = Instant::now() + Duration::from_secs(3600);
        super::abandon_pty_pid(&handle, due);
        super::escalate_abandoned(Instant::now());
        assert!(is_alive(leader), "killed before the grace elapsed");
        assert_eq!(
            super::abandoned_pids().lock().unwrap().get(&leader),
            Some(&Some(due)),
            "an undue escalation should stay armed"
        );

        super::escalate_abandoned(due);
        wait_until_gone(grandchild);
        reap_zombies();
    }

    fn child_env_map(env: Vec<std::ffi::CString>) -> HashMap<String, String> {
        env.into_iter()
            .filter_map(|entry| {
                let entry = entry.into_string().ok()?;
                let (key, value) = entry.split_once('=')?;
                Some((key.to_string(), value.to_string()))
            })
            .collect()
    }

    fn overrides(pairs: &[(&str, &str)]) -> Vec<(String, String)> {
        pairs
            .iter()
            .map(|(k, v)| ((*k).to_string(), (*v).to_string()))
            .collect()
    }

    fn raw_child_env(env: Vec<CString>) -> HashMap<Vec<u8>, Vec<u8>> {
        env.into_iter()
            .filter_map(|entry| {
                let entry = entry.into_bytes();
                let split = entry.iter().position(|byte| *byte == b'=')?;
                Some((entry[..split].to_vec(), entry[split + 1..].to_vec()))
            })
            .collect()
    }

    #[test]
    fn native_empty_environment_is_exact_platform_bytes() {
        let entries = vec![
            (b"PATH".to_vec(), None),
            (b"YAS_EXACT".to_vec(), Some(vec![0xff, b'x'])),
        ];
        let session_env = crate::app_env::session_env(
            Some("/tmp/yas-test/wayland-7"),
            Some(":20"),
            Some("unix:path=/tmp/yas-test/bus"),
            Some("unix:/tmp/yas-test/pulse"),
            Some("/tmp/yas-test/pipewire-0"),
        );
        let env = raw_child_env(build_child_env(
            Some(&session_env),
            None,
            None,
            None,
            &[],
            &[],
            ChildEnvironmentBase::Empty,
            Some(&entries),
        ));
        assert_eq!(env.len(), 1);
        assert_eq!(env.get(b"YAS_EXACT".as_slice()), Some(&vec![0xff, b'x']));
        assert!(!env.contains_key(b"PATH".as_slice()));
        assert!(!env.contains_key(b"TERM".as_slice()));
    }

    #[test]
    fn native_server_environment_applies_remove_then_set() {
        let entries = vec![
            (b"PATH".to_vec(), None),
            (b"DISPLAY".to_vec(), None),
            (
                b"WAYLAND_DISPLAY".to_vec(),
                Some(b"wayland-explicit".to_vec()),
            ),
            (b"YAS_EXACT".to_vec(), Some(b"replacement".to_vec())),
        ];
        let session_env = crate::app_env::session_env(
            Some("/tmp/yas-test/wayland-7"),
            Some(":20"),
            Some("unix:path=/tmp/yas-test/bus"),
            Some("unix:/tmp/yas-test/pulse"),
            Some("/tmp/yas-test/pipewire-0"),
        );
        let env = raw_child_env(build_child_env(
            Some(&session_env),
            None,
            None,
            None,
            &[],
            &[],
            ChildEnvironmentBase::Server,
            Some(&entries),
        ));
        assert!(!env.contains_key(b"PATH".as_slice()));
        assert!(!env.contains_key(b"DISPLAY".as_slice()));
        assert_eq!(
            env.get(b"XDG_RUNTIME_DIR".as_slice()),
            Some(&b"/tmp/yas-test".to_vec())
        );
        assert_eq!(
            env.get(b"WAYLAND_DISPLAY".as_slice()),
            Some(&b"wayland-explicit".to_vec())
        );
        assert_eq!(
            env.get(b"DBUS_SESSION_BUS_ADDRESS".as_slice()),
            Some(&b"unix:path=/tmp/yas-test/bus".to_vec())
        );
        assert_eq!(
            env.get(b"PULSE_SERVER".as_slice()),
            Some(&b"unix:/tmp/yas-test/pulse".to_vec())
        );
        assert_eq!(
            env.get(b"PIPEWIRE_REMOTE".as_slice()),
            Some(&b"/tmp/yas-test/pipewire-0".to_vec())
        );
        assert_eq!(
            env.get(b"YAS_EXACT".as_slice()),
            Some(&b"replacement".to_vec())
        );
    }

    /// The client's entries are applied after every layer the server derives —
    /// the inherit filter, the terminal rewrites, the exported socket, and the
    /// session environment — so "explicit beats inherited" holds no matter
    /// which layer would otherwise have owned the key.
    #[test]
    fn child_env_overrides_beat_every_layer_the_server_derives() {
        let session_env =
            crate::app_env::session_env(Some("/tmp/yas-test/wayland-7"), None, None, None, None);
        let env = child_env_map(build_child_env(
            Some(&session_env),
            Some("/tmp/yas-test/ipc.sock"),
            None,
            None,
            &overrides(&[
                // A plain addition.
                ("YAS_PROBE", "hello"),
                // Beats the unconditional terminal rewrite.
                ("TERM", "dumb"),
                // Beats the exported socket.
                ("YAS_SOCK", "/somewhere/else.sock"),
                // Beats `session_env`'s compositor socket.
                ("WAYLAND_DISPLAY", "wayland-99"),
            ]),
            &[],
            ChildEnvironmentBase::Derived,
            None,
        ));
        assert_eq!(env.get("YAS_PROBE").map(String::as_str), Some("hello"));
        assert_eq!(env.get("TERM").map(String::as_str), Some("dumb"));
        assert_eq!(
            env.get("YAS_SOCK").map(String::as_str),
            Some("/somewhere/else.sock")
        );
        assert_eq!(
            env.get("WAYLAND_DISPLAY").map(String::as_str),
            Some("wayland-99")
        );
    }

    /// An override that changes where programs come from has to change where
    /// we look for them, or the terminal runs a different binary than the same
    /// command would in a shell.
    #[test]
    fn path_lookup_follows_the_child_environment() {
        let dir = std::env::temp_dir().join(format!("yas-path-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let program = dir.join("yas-test-probe");
        std::fs::write(&program, b"#!/bin/sh\n").unwrap();

        let env = build_child_env(
            None,
            None,
            None,
            None,
            &overrides(&[("PATH", dir.to_str().unwrap())]),
            &[],
            ChildEnvironmentBase::Derived,
            None,
        );
        assert_eq!(child_path(&env).as_deref(), dir.to_str());
        assert_eq!(
            resolve_in_path("yas-test-probe", child_path(&env).as_deref()),
            Some(program.clone())
        );
        // Without it the server's own PATH answers, and this is not on it.
        assert_eq!(resolve_in_path("yas-test-probe", None), None);

        std::fs::remove_dir_all(&dir).ok();
    }

    /// A NUL cannot survive `execve`. It used to reach a `CString::new().unwrap()`
    /// on the child's side of a `fork` in a multi-threaded process, where a
    /// panic is neither async-signal-safe nor recoverable.
    #[test]
    fn a_nul_in_an_argument_fails_before_the_fork() {
        let argv = ["echo", "a\0b"];
        assert!(
            plan_exec(
                &ChildSpec {
                    argv: Some(&argv),
                    ..Default::default()
                },
                "/bin/sh",
                "",
                &[],
            )
            .is_none()
        );
    }

    /// A program that does not exist is a failure to plan, not a fork that
    /// exits 1 with nothing said.
    #[test]
    fn an_unresolvable_program_fails_before_the_fork() {
        let argv = ["yas-definitely-not-a-program"];
        assert!(
            plan_exec(
                &ChildSpec {
                    argv: Some(&argv),
                    ..Default::default()
                },
                "/bin/sh",
                "",
                &[],
            )
            .is_none()
        );
    }

    #[test]
    fn child_env_enables_electron_wayland_when_compositor_is_available() {
        let env = child_env_map(session_child_env(
            Some("/tmp/yas-test/wayland-7"),
            None,
            None,
            None,
            None,
            None,
            None,
        ));

        assert_eq!(
            env.get("XDG_RUNTIME_DIR").map(String::as_str),
            Some("/tmp/yas-test")
        );
        assert_eq!(
            env.get("WAYLAND_DISPLAY").map(String::as_str),
            Some("wayland-7")
        );
        assert_eq!(env.get("NIXOS_OZONE_WL").map(String::as_str), Some("1"));
        assert_eq!(
            env.get("XDG_SESSION_TYPE").map(String::as_str),
            Some("wayland"),
        );
        // No XWayland stands behind the DISPLAY we drop, so every toolkit a
        // shell might launch has to be aimed at Wayland explicitly.
        assert_eq!(
            env.get("QT_QPA_PLATFORM").map(String::as_str),
            Some("wayland"),
        );
        assert_eq!(env.get("GDK_BACKEND").map(String::as_str), Some("wayland"),);
        assert_eq!(env.get("MOZ_ENABLE_WAYLAND").map(String::as_str), Some("1"));
        assert_eq!(
            env.get("ELECTRON_OZONE_PLATFORM_HINT").map(String::as_str),
            Some("wayland"),
        );
        assert_eq!(
            env.get("SDL_VIDEODRIVER").map(String::as_str),
            Some("wayland"),
        );
        assert!(!env.contains_key("DISPLAY"));
    }

    /// The host's DISPLAY is filtered out unconditionally; only a bridge in
    /// this session puts one back, and an X11 app started from a shell needs
    /// it to run at all.
    #[test]
    fn child_env_exports_display_only_for_a_bridged_session() {
        let env = child_env_map(session_child_env(
            Some("/tmp/yas-test/wayland-7"),
            Some(":20"),
            None,
            None,
            None,
            None,
            None,
        ));
        assert_eq!(env.get("DISPLAY").map(String::as_str), Some(":20"));
        assert_eq!(
            env.get("GDK_BACKEND").map(String::as_str),
            Some("wayland,x11")
        );

        // No compositor, no session to point at: DISPLAY stays gone even
        // when the host had one.
        let env = child_env_map(session_child_env(
            None,
            Some(":20"),
            None,
            None,
            None,
            None,
            None,
        ));
        assert!(!env.contains_key("DISPLAY"));
    }

    #[test]
    fn child_env_uses_the_compositor_scoped_session_bus() {
        let env = child_env_map(session_child_env(
            Some("/tmp/yas-test/wayland-7"),
            None,
            None,
            None,
            None,
            None,
            None,
        ));
        assert!(!env.contains_key("DBUS_SESSION_BUS_ADDRESS"));

        let env = child_env_map(session_child_env(
            Some("/tmp/yas-test/wayland-7"),
            None,
            Some("unix:path=/tmp/yas-test/desktop-bus"),
            None,
            None,
            None,
            None,
        ));
        assert_eq!(
            env.get("DBUS_SESSION_BUS_ADDRESS").map(String::as_str),
            Some("unix:path=/tmp/yas-test/desktop-bus")
        );
    }

    fn server_env(
        inherited: &[(&str, &str)],
        yas_sock: Option<&str>,
        own_sock: Option<&str>,
        path_dir: Option<&str>,
    ) -> HashMap<String, String> {
        let mut env = inherited
            .iter()
            .map(|(key, value)| (key.as_bytes().to_vec(), value.as_bytes().to_vec()))
            .collect();
        apply_server_yas_env(&mut env, yas_sock, own_sock, path_dir);
        env.into_iter()
            .map(|(key, value)| {
                (
                    String::from_utf8(key).unwrap(),
                    String::from_utf8(value).unwrap(),
                )
            })
            .collect()
    }

    #[test]
    fn server_env_drops_a_yas_sock_naming_another_server() {
        let env = server_env(
            &[("YAS_SOCK", "/run/other.sock")],
            None,
            Some("/run/own.sock"),
            None,
        );
        assert!(!env.contains_key("YAS_SOCK"));

        let env = server_env(
            &[("YAS_SOCK", "/run/own.sock")],
            None,
            Some("/run/own.sock"),
            None,
        );
        assert_eq!(
            env.get("YAS_SOCK").map(String::as_str),
            Some("/run/own.sock")
        );

        let env = server_env(
            &[("YAS_SOCK", "/run/other.sock")],
            Some("/run/own.sock"),
            Some("/run/own.sock"),
            None,
        );
        assert_eq!(
            env.get("YAS_SOCK").map(String::as_str),
            Some("/run/own.sock")
        );
    }

    #[test]
    fn server_env_appends_the_binary_dir_to_path_once() {
        let env = server_env(&[("PATH", "/usr/bin:/bin")], None, None, Some("/opt/yas"));
        assert_eq!(
            env.get("PATH").map(String::as_str),
            Some("/usr/bin:/bin:/opt/yas")
        );
        let env = server_env(&[("PATH", "/opt/yas:/bin")], None, None, Some("/opt/yas"));
        assert_eq!(env.get("PATH").map(String::as_str), Some("/opt/yas:/bin"));
        let env = server_env(&[], None, None, Some("/opt/yas"));
        assert_eq!(env.get("PATH").map(String::as_str), Some("/opt/yas"));
        let env = server_env(&[("PATH", "/bin")], None, None, None);
        assert_eq!(env.get("PATH").map(String::as_str), Some("/bin"));
    }

    #[test]
    fn child_env_exports_yas_sock_only_when_requested() {
        let env = child_env_map(session_child_env(None, None, None, None, None, None, None));
        assert!(!env.contains_key("YAS_SOCK"));

        let env = child_env_map(session_child_env(
            None,
            None,
            None,
            None,
            None,
            Some("/tmp/yas-test.sock"),
            None,
        ));
        assert_eq!(
            env.get("YAS_SOCK").map(String::as_str),
            Some("/tmp/yas-test.sock")
        );
    }

    #[test]
    fn child_env_appends_the_binary_dir_to_path_only_when_requested() {
        let inherited = std::env::var("PATH").unwrap_or_default();

        let env = child_env_map(session_child_env(None, None, None, None, None, None, None));
        assert_eq!(
            env.get("PATH").map(String::as_str),
            Some(inherited.as_str())
        );

        let env = child_env_map(session_child_env(
            None,
            None,
            None,
            None,
            None,
            None,
            Some("/tmp/yas test/bin"),
        ));
        assert_eq!(
            env.get("PATH").map(String::as_str),
            Some(format!("{inherited}:/tmp/yas test/bin").as_str())
        );
    }

    #[test]
    fn child_env_leaves_path_alone_when_the_binary_dir_is_already_on_it() {
        let inherited = std::env::var("PATH").unwrap_or_default();
        let already = inherited.split(':').next_back().unwrap_or_default();

        let env = child_env_map(session_child_env(
            None,
            None,
            None,
            None,
            None,
            None,
            Some(already),
        ));
        assert_eq!(
            env.get("PATH").map(String::as_str),
            Some(inherited.as_str())
        );
    }
}
