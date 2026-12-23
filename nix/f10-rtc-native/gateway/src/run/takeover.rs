//! How the gateway becomes another program in place: same PID, same arguments. A foreground
//! `f10 serve` has nothing that would start it again, and systemd counts neither a restart nor a
//! failure this way.

use std::ffi::{OsStr, OsString};
use std::fs;
use std::io;
use std::os::fd::{AsRawFd as _, FromRawFd as _, OwnedFd};
use std::os::unix::process::CommandExt as _;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant};

use super::output::log;
use super::supervisor::set_nofile;
use crate::service::UNIT_FILE;
use crate::update::record::Updates;

/// Why [`super::event_loop::Gateway::run`] returned.
pub enum Stopped {
    Exit,
    /// Node is stopped and the state is saved: continue as [`Updates::program`].
    TakenOver(Updates),
}

/// What the gateway changed about its own process, to put back before another one takes over.
pub(super) struct Inherited {
    pub nofile_soft: Option<libc::rlim_t>,
    pub sigttou: libc::sighandler_t,
}

/// Runs `program` in this process with the arguments it was started with. Returns only a failure.
/// Every descriptor but stdio is close-on-exec, so the state lock is released with them.
pub(super) fn exec(program: &Path, inherited: &Inherited) -> io::Error {
    if let Some(soft) = inherited.nofile_soft {
        set_nofile(soft);
    }
    // Handled signals go back to their default by themselves, ignored ones don't.
    // SAFETY: puts back the disposition this process started with.
    unsafe { libc::signal(libc::SIGTTOU, inherited.sigttou) };
    let mut args = std::env::args_os();
    let name = args.next().unwrap_or_else(|| program.into());
    let args: Vec<OsString> = args.collect();
    // A child being spawned holds a copy of every descriptor until its own exec, and a program
    // still open for writing can't run.
    for _ in 0..50 {
        let error = Command::new(program).arg0(&name).args(&args).exec();
        if error.raw_os_error() != Some(libc::ETXTBSY) {
            return error;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    log("the program is still open for writing");
    io::Error::from_raw_os_error(libc::ETXTBSY)
}

const END_TIME: Duration = Duration::from_secs(2);

/// Ends what the old Node left running in F10's own service, as a restart of the service would: it
/// would otherwise keep the old gateway's fence. A foreground gateway shares its cgroup with the
/// user's terminal, so there it ends nothing.
pub(super) fn end_old_server() {
    let Some(service) = own_service() else {
        return;
    };
    let ours = std::process::id() as libc::pid_t;
    let root = Path::new("/sys/fs/cgroup").join(service.strip_prefix("/").unwrap_or(&service));
    let deadline = Instant::now() + END_TIME;
    loop {
        let mut left = Vec::new();
        members(&root, &mut left);
        // 0 stands for a process of another PID namespace, and would mean our own group.
        left.retain(|&pid| pid > 1 && pid != ours);
        if left.is_empty() {
            return;
        }
        if Instant::now() >= deadline {
            log(format!(
                "{} processes of the old server don't end; restart the service to be rid of them",
                left.len()
            ));
            return;
        }
        for pid in left {
            end(pid, &service);
        }
        std::thread::sleep(Duration::from_millis(5));
    }
}

/// The cgroup of `f10code.service` when systemd started this process as that.
fn own_service() -> Option<PathBuf> {
    let started = std::env::var_os("SYSTEMD_EXEC_PID")?;
    if started != *OsStr::new(&std::process::id().to_string()) {
        return None;
    }
    cgroup_of("self").filter(|path| path.file_name() == Some(OsStr::new(UNIT_FILE)))
}

fn cgroup_of(process: &str) -> Option<PathBuf> {
    let text = fs::read_to_string(format!("/proc/{process}/cgroup")).ok()?;
    let path = text.lines().find_map(|line| line.strip_prefix("0::"))?;
    Some(path.into())
}

fn members(cgroup: &Path, out: &mut Vec<libc::pid_t>) {
    let procs = fs::read_to_string(cgroup.join("cgroup.procs")).unwrap_or_default();
    out.extend(procs.lines().filter_map(|pid| pid.parse::<i32>().ok()));
    for entry in fs::read_dir(cgroup).into_iter().flatten().flatten() {
        if entry.file_type().is_ok_and(|kind| kind.is_dir()) {
            members(&entry.path(), out);
        }
    }
}

fn end(pid: libc::pid_t, service: &Path) {
    // SAFETY: pidfd_open takes a pid and flags; the result is checked.
    let fd = unsafe { libc::syscall(libc::SYS_pidfd_open, pid, 0) } as libc::c_int;
    if fd < 0 {
        return;
    }
    // SAFETY: a fresh descriptor that nothing else owns.
    let process = unsafe { OwnedFd::from_raw_fd(fd) };
    // The PID may be another process's by now; from here on it can't change.
    if !cgroup_of(&pid.to_string()).is_some_and(|path| path.starts_with(service)) {
        return;
    }
    let (info, flags) = (std::ptr::null::<libc::siginfo_t>(), 0);
    // SAFETY: a valid pidfd; a null siginfo is allowed.
    unsafe {
        libc::syscall(
            libc::SYS_pidfd_send_signal,
            process.as_raw_fd(),
            libc::SIGKILL,
            info,
            flags,
        )
    };
}
