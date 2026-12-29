//! pasta for Node's outbound-only network (design §9.2 step 5).

use std::ffi::OsString;
use std::io;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use super::probe::PASTA;

/// The address Node's `resolv.conf` names; pasta answers it with the host's resolver (the host
/// stubs on 127.0.0.53 are out of the namespace's reach, r2 §2).
pub const DNS_FORWARD: &str = "169.254.1.1";

/// pasta's argv to attach to `pid`'s user and net namespaces.
///
/// - `-t none -u none` are mandatory: pasta's default forwards every port Node binds to every
///   host address, the LAN included (r2 §2, V).
/// - `-T auto` lets Node reach host-loopback services (round 1); `-U none`: no UDP from it.
/// - `--no-map-gw`: the gateway address is not host loopback.
/// - `stopper`: who ends pasta. [`Stopper::Gateway`] (`--no-netns-quit`) where SELinux runs:
///   Fedora's `pasta_t` can't watch `/proc/PID/ns`, so the gateway stops pasta by its PID.
///   [`Stopper::Netns`] elsewhere: pasta quits when Node's namespace goes, because Ubuntu's
///   AppArmor profile for pasta takes signals from unconfined processes only (S14, V).
pub fn argv(pid: u32, dns_host: Option<&str>, pid_file: &Path, stopper: Stopper) -> Vec<OsString> {
    let mut out: Vec<OsString> = [
        "--config-net",
        "-t",
        "none",
        "-u",
        "none",
        "-T",
        "auto",
        "-U",
        "none",
        "--no-map-gw",
        "--dns-forward",
        DNS_FORWARD,
    ]
    .into_iter()
    .map(OsString::from)
    .collect();
    if let Some(host) = dns_host {
        out.extend(["--dns-host".into(), host.into()]);
    }
    if stopper == Stopper::Gateway {
        out.push("--no-netns-quit".into());
    }
    out.extend([
        "-q".into(),
        "-P".into(),
        pid_file.as_os_str().to_owned(),
        pid.to_string().into(),
    ]);
    out
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Stopper {
    Gateway,
    Netns,
}

impl Stopper {
    pub fn for_host() -> Self {
        if Path::new("/sys/fs/selinux/enforce").exists() {
            Stopper::Gateway
        } else {
            Stopper::Netns
        }
    }
}

/// The host's first resolver, for pasta to forward to (loopback stubs included: pasta runs on
/// the host side).
pub fn host_resolver(resolv_conf: &str) -> Option<String> {
    resolv_conf.lines().find_map(|line| {
        let mut words = line.split_whitespace();
        (words.next() == Some("nameserver"))
            .then(|| words.next())
            .flatten()
            .filter(|addr| addr.parse::<std::net::IpAddr>().is_ok())
            .map(str::to_owned)
    })
}

/// A running pasta, stopped (SIGTERM through its pidfd) when dropped: Node exited, or its start
/// failed.
#[derive(Debug)]
pub struct Pasta {
    pidfd: OwnedFd,
    pid: i32,
    pid_file: PathBuf,
    stopper: Stopper,
}

impl Pasta {
    pub fn pid(&self) -> i32 {
        self.pid
    }
}

impl Drop for Pasta {
    fn drop(&mut self) {
        if self.stopper == Stopper::Gateway {
            terminate(&self.pidfd);
        }
        let _ = std::fs::remove_file(&self.pid_file);
    }
}

fn pidfd_open(pid: i32) -> io::Result<OwnedFd> {
    // SAFETY: pidfd_open takes a pid and flags; the result is checked.
    let fd = unsafe { libc::syscall(libc::SYS_pidfd_open, pid as libc::c_long, 0) };
    if fd < 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: a fresh descriptor nobody else owns.
    Ok(unsafe { OwnedFd::from_raw_fd(fd as RawFd) })
}

/// How long pasta may take to configure the namespace: `spawn()` (and so the event loop) waits
/// for it.
const START_TIMEOUT_MS: libc::c_int = 10_000;

/// Runs pasta against `pid` and waits until it has configured the namespace and gone to the
/// background (its foreground process exits then, after writing the pid file).
pub fn start(
    pid: u32,
    dns_host: Option<&str>,
    pid_file: &Path,
    stopper: Stopper,
) -> io::Result<Pasta> {
    stop_stale(pid_file);
    let args = argv(pid, dns_host, pid_file, stopper);
    let mut child = Command::new(PASTA)
        .args(&args)
        .stdin(Stdio::null())
        .spawn()?;
    // A hung pasta must not hold the event loop (S14 review F9).
    let exited = pidfd_open(child.id() as i32).and_then(|fd| wait_readable(&fd, START_TIMEOUT_MS));
    if !matches!(exited, Ok(true)) {
        let _ = child.kill();
        let _ = child.wait();
        return Err(io::Error::other("pasta did not start within 10 s"));
    }
    let status = child.wait()?;
    if !status.success() {
        // pasta writes to the gateway's stderr.
        return Err(io::Error::other(format!(
            "pasta could not set up the server's network ({status}); any message of its own is above"
        )));
    }
    let (pasta_pid, pidfd) = open_pasta(pid_file, &args)?;
    Ok(Pasta {
        pidfd,
        pid: pasta_pid,
        pid_file: pid_file.to_owned(),
        stopper,
    })
}

/// True when `fd` became readable (a pidfd: the process exited) within `timeout_ms`.
fn wait_readable(fd: &OwnedFd, timeout_ms: libc::c_int) -> io::Result<bool> {
    let mut poll = libc::pollfd {
        fd: fd.as_raw_fd(),
        events: libc::POLLIN,
        revents: 0,
    };
    loop {
        // SAFETY: one valid pollfd.
        match unsafe { libc::poll(&mut poll, 1, timeout_ms) } {
            n if n > 0 => return Ok(true),
            0 => return Ok(false),
            _ => {
                let error = io::Error::last_os_error();
                if error.kind() != io::ErrorKind::Interrupted {
                    return Err(error);
                }
            }
        }
    }
}

/// The pid in pasta's pid file: a small regular file of ours, never read through a symlink.
fn read_pid_file(pid_file: &Path) -> io::Result<i32> {
    use std::io::Read as _;
    use std::os::unix::fs::{MetadataExt, OpenOptionsExt};

    let mut file = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC)
        .open(pid_file)?;
    let meta = file.metadata()?;
    // SAFETY: geteuid has no preconditions.
    if !meta.is_file() || meta.uid() != unsafe { libc::geteuid() } || meta.len() > 32 {
        return Err(io::Error::other("pasta's pid file is not pasta's"));
    }
    let mut text = String::new();
    file.read_to_string(&mut text)?;
    text.trim()
        .parse()
        .ok()
        .filter(|pid: &i32| *pid > 1)
        .ok_or_else(|| io::Error::other("pasta wrote no pid"))
}

/// `pid`'s command line. Fedora's `pasta_t` keeps `/proc/<pasta>/exe` unreadable (S14 fix, V),
/// so pasta is recognised by its argv: [`PASTA`] and the arguments it was started with. Only
/// pasta and the gateway write the pid file (Node sees its dir read-only).
fn command_line(pid: i32) -> Vec<Vec<u8>> {
    let cmdline = std::fs::read(format!("/proc/{pid}/cmdline")).unwrap_or_default();
    let mut words: Vec<Vec<u8>> = cmdline.split(|&b| b == 0).map(<[u8]>::to_vec).collect();
    if words.last().is_some_and(Vec::is_empty) {
        words.pop();
    }
    words
}

/// `pid` is a system pasta started with `args`: the one for this pid file and this Node, not
/// whatever process a pid file names.
fn is_our_pasta(pid: i32, args: &[OsString]) -> bool {
    let words = command_line(pid);
    words.first().is_some_and(|argv0| argv0 == PASTA.as_bytes())
        && words.len() == args.len() + 1
        && words[1..]
            .iter()
            .zip(args)
            .all(|(a, b)| a == b.as_encoded_bytes())
}

fn signal(pidfd: &OwnedFd, signal: libc::c_int) -> bool {
    // SAFETY: pidfd_send_signal on a pidfd we own; it can't hit a reused PID.
    unsafe {
        libc::syscall(
            libc::SYS_pidfd_send_signal,
            pidfd.as_raw_fd(),
            signal,
            std::ptr::null::<libc::siginfo_t>(),
            0,
        ) == 0
    }
}

fn alive(pidfd: &OwnedFd) -> bool {
    signal(pidfd, 0)
}

fn terminate(pidfd: &OwnedFd) {
    signal(pidfd, libc::SIGTERM);
}

/// pasta by its pid file: a pidfd, then the process checked against `args` while the pidfd
/// holds it alive, so the PID can't have been reused in between (S14 review F3).
fn open_pasta(pid_file: &Path, args: &[OsString]) -> io::Result<(i32, OwnedFd)> {
    let pid = read_pid_file(pid_file)?;
    let pidfd = pidfd_open(pid)?;
    if !is_our_pasta(pid, args) || !alive(&pidfd) {
        return Err(io::Error::other(format!(
            "the process in {} is not the pasta just started",
            pid_file.display()
        )));
    }
    Ok((pid, pidfd))
}

/// A pid file left by a gateway that died without stopping its pasta (SIGKILL or a crash
/// outside the systemd unit, Fedora's `--no-netns-quit`): that pasta is stopped now. Only a
/// pasta for this pid file, checked as in [`open_pasta`].
pub(super) fn stop_stale(pid_file: &Path) {
    if let Ok(pid) = read_pid_file(pid_file)
        && let Ok(pidfd) = pidfd_open(pid)
        && let words = command_line(pid)
        && words.first().is_some_and(|argv0| argv0 == PASTA.as_bytes())
        && words
            .iter()
            .any(|word| word == pid_file.as_os_str().as_encoded_bytes())
        && alive(&pidfd)
    {
        terminate(&pidfd);
    }
    let _ = std::fs::remove_file(pid_file);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn argv_never_forwards_into_the_namespace() {
        let args = argv(
            4242,
            Some("127.0.0.53"),
            Path::new("/run/user/1/f10-gateway/x/pasta.pid"),
            Stopper::Gateway,
        );
        let joined = args
            .iter()
            .map(|a| a.to_str().unwrap())
            .collect::<Vec<_>>()
            .join(" ");
        assert_eq!(
            joined,
            "--config-net -t none -u none -T auto -U none --no-map-gw \
             --dns-forward 169.254.1.1 --dns-host 127.0.0.53 --no-netns-quit -q \
             -P /run/user/1/f10-gateway/x/pasta.pid 4242"
        );
        let words: Vec<&str> = joined.split(' ').collect();
        let after = |flag: &str| words.iter().position(|w| *w == flag).map(|i| words[i + 1]);
        // Each inbound direction is off, explicitly (the defaults forward everything).
        assert_eq!(after("-t"), Some("none"));
        assert_eq!(after("-u"), Some("none"));
        assert_eq!(after("-U"), Some("none"));
        assert!(words.contains(&"--no-map-gw"));
        assert!(!words.iter().any(|w| w.starts_with("--map-host-loopback")));
        let netns = argv(1, None, Path::new("/p"), Stopper::Netns);
        assert!(!netns.contains(&OsString::from("--dns-host")));
        assert!(!netns.contains(&OsString::from("--no-netns-quit")));
        for flag in ["-t", "-u", "-U"] {
            let at = netns.iter().position(|a| a == flag).unwrap();
            assert_eq!(netns[at + 1], "none", "{flag}");
        }
    }

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("f10-pasta-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// S14 review F3: the pid file is read without following a symlink, and only a number.
    #[test]
    fn the_pid_file_is_read_safely() {
        let dir = scratch("pidfile");
        let file = dir.join("pasta.pid");
        std::fs::write(&file, "4242\n").unwrap();
        assert_eq!(read_pid_file(&file).unwrap(), 4242);
        for bad in ["", "x", "1", "-5"] {
            std::fs::write(&file, bad).unwrap();
            assert!(read_pid_file(&file).is_err(), "{bad:?}");
        }
        std::fs::remove_file(&file).unwrap();
        std::fs::write(dir.join("elsewhere"), "4242").unwrap();
        std::os::unix::fs::symlink(dir.join("elsewhere"), &file).unwrap();
        assert!(read_pid_file(&file).is_err(), "symlink");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// A pid file naming a process that isn't pasta (even one naming the file) gets no signal;
    /// the file is cleared either way.
    #[test]
    fn a_stale_pid_file_never_signals_another_process() {
        let dir = scratch("stale");
        let file = dir.join("pasta.pid");
        let mut other = Command::new("/bin/sh")
            .args(["-c", "read x", "sh"])
            .arg(&file)
            .stdin(Stdio::piped())
            .spawn()
            .unwrap();
        std::fs::write(&file, other.id().to_string()).unwrap();
        let args = argv(other.id(), None, &file, Stopper::Gateway);
        assert!(open_pasta(&file, &args).is_err());
        stop_stale(&file);
        assert!(!file.exists());
        assert!(other.try_wait().unwrap().is_none(), "still running");
        drop(other.stdin.take());
        let status = other.wait().unwrap();
        assert_eq!(
            std::os::unix::process::ExitStatusExt::signal(&status),
            None,
            "{status}"
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn host_resolver_is_the_first_nameserver() {
        assert_eq!(
            host_resolver("# x\nsearch lan\nnameserver 127.0.0.53\nnameserver 1.1.1.1\n"),
            Some("127.0.0.53".into())
        );
        assert_eq!(host_resolver("nameserver fe80::1%eth0\n"), None);
        assert_eq!(host_resolver("options edns0\n"), None);
    }
}
