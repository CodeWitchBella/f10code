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
            // SAFETY: pidfd_send_signal on a pidfd we own; it can't hit a reused PID.
            unsafe {
                libc::syscall(
                    libc::SYS_pidfd_send_signal,
                    self.pidfd.as_raw_fd(),
                    libc::SIGTERM,
                    std::ptr::null::<libc::siginfo_t>(),
                    0,
                )
            };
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

/// Runs pasta against `pid` and waits until it has configured the namespace and gone to the
/// background (its foreground process exits then, after writing the pid file).
pub fn start(
    pid: u32,
    dns_host: Option<&str>,
    pid_file: &Path,
    stopper: Stopper,
) -> io::Result<Pasta> {
    let _ = std::fs::remove_file(pid_file);
    let status = Command::new(PASTA)
        .args(argv(pid, dns_host, pid_file, stopper))
        .stdin(Stdio::null())
        .status()?;
    if !status.success() {
        return Err(io::Error::other(format!("pasta failed ({status})")));
    }
    let text = std::fs::read_to_string(pid_file)?;
    let pasta_pid: i32 = text
        .trim()
        .parse()
        .map_err(|_| io::Error::other("pasta wrote no pid"))?;
    Ok(Pasta {
        pidfd: pidfd_open(pasta_pid)?,
        pid: pasta_pid,
        pid_file: pid_file.to_owned(),
        stopper,
    })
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
