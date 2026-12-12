//! The broker's `probe` op: the host facts a sandboxed server can't see, read as the server's
//! `probeHost` and `findLauncher` (`packages/vm-firecracker/src`) read them on the host. Facts only:
//! the server makes every decision, with the same code it uses on the host.

use std::ffi::OsStr;
use std::io::Read;
use std::os::fd::{AsFd, AsRawFd, BorrowedFd, FromRawFd, OwnedFd};
use std::os::unix::fs::MetadataExt;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use crate::ids::{self, Range};
use crate::json;
use crate::probe::range_json;

/// How long the user manager check may take; `probe`'s worst case is this plus two
/// [`PROBE_TIMEOUT`]s.
pub const USER_MANAGER_TIMEOUT: Duration = Duration::from_secs(2);
/// As `PROBE_TIMEOUT` in `launcher.ts`.
pub const PROBE_TIMEOUT: Duration = Duration::from_secs(5);
/// A probe prints one short line; more than this is kept only in part.
const MAX_OUTPUT: usize = 64 * 1024;

/// How a run of `<launcher> probe` went, for the server to judge as `probeLauncher` does.
#[derive(Debug, PartialEq, Eq)]
pub enum Run {
    /// `code` is `None` when a signal ended it.
    Exited {
        code: Option<i32>,
        stdout: String,
    },
    TimedOut,
    Failed(String),
}

/// The root-installed launcher as `checkSystemLauncher` stats it (following symlinks).
#[derive(Debug, PartialEq, Eq)]
pub struct SystemLauncher {
    pub file: bool,
    pub uid: u32,
    /// Permission bits only.
    pub mode: u32,
    /// Run only while it is root's and not writable by group or others, as the server would.
    pub probe: Option<Run>,
}

/// One of `/etc/subuid` and `/etc/subgid`: the caller's range, and every line's range without its
/// owner, which is all the server's `freeSubidRange` reads. Empty when the file is missing or
/// unreadable.
#[derive(Debug, PartialEq, Eq)]
pub struct Subids {
    pub range: Option<Range>,
    pub ranges: Vec<Range>,
}

/// More than any real file holds; past it, the rest of the file is left unread.
const MAX_SUBID_FILE: u64 = 256 * 1024;

#[derive(Debug, PartialEq, Eq)]
pub struct Report {
    /// The user can open `/dev/kvm` read-write (`access(2)`, as `probeHost`'s check).
    pub kvm: bool,
    /// The broker authenticated to the user manager and got an answer within
    /// [`USER_MANAGER_TIMEOUT`].
    pub user_manager: bool,
    pub subuid: Subids,
    pub subgid: Subids,
    /// The launcher beside the broker (the Flatpak's `/app` copy).
    pub app_launcher: Run,
    /// `None` while it is missing.
    pub system_launcher: Option<SystemLauncher>,
}

impl Run {
    fn json(&self) -> String {
        match self {
            Run::Exited { code, stdout } => format!(
                "{{\"type\":\"exited\",\"code\":{},\"stdout\":{}}}",
                code.map_or("null".into(), |code| code.to_string()),
                json::string(stdout)
            ),
            Run::TimedOut => "{\"type\":\"timedOut\"}".into(),
            Run::Failed(message) => format!(
                "{{\"type\":\"failed\",\"message\":{}}}",
                json::string(message)
            ),
        }
    }
}

impl Report {
    /// The reply line: `{"type":"host",…}`.
    pub fn json(&self) -> String {
        let mut all: Vec<Range> = [&self.subuid.ranges[..], &self.subgid.ranges[..]].concat();
        all.sort_by_key(|range| (range.start, range.count));
        all.dedup();
        let ranges: Vec<String> = all
            .into_iter()
            .map(|range| range_json(Some(range)))
            .collect();
        let system = self
            .system_launcher
            .as_ref()
            .map_or("null".into(), |system| {
                format!(
                    "{{\"file\":{},\"uid\":{},\"mode\":{},\"probe\":{}}}",
                    system.file,
                    system.uid,
                    system.mode,
                    system.probe.as_ref().map_or("null".into(), Run::json)
                )
            });
        format!(
            "{{\"type\":\"host\",\"kvm\":{},\"userManager\":{},\"subuid\":{},\"subgid\":{},\"subidRanges\":[{}],\"appLauncher\":{},\"systemLauncher\":{}}}",
            self.kvm,
            self.user_manager,
            range_json(self.subuid.range),
            range_json(self.subgid.range),
            ranges.join(","),
            self.app_launcher.json(),
            system
        )
    }
}

/// A line's start and count as `freeSubidRange` reads them: the second and third fields, digits.
fn any_range(line: &str) -> Option<Range> {
    let mut fields = line.trim().split(':').skip(1);
    let mut number = || {
        let field = fields.next()?;
        let digits =
            !field.is_empty() && field.len() <= 15 && field.bytes().all(|b| b.is_ascii_digit());
        digits.then(|| field.parse().ok()).flatten()
    };
    Some(Range {
        start: number()?,
        count: number()?,
    })
}

/// The first [`MAX_SUBID_FILE`] bytes of `path`, whole lines only.
fn read_bounded(path: &str) -> Option<String> {
    let mut bytes = Vec::new();
    std::fs::File::open(path)
        .ok()?
        .take(MAX_SUBID_FILE + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    if bytes.len() as u64 > MAX_SUBID_FILE {
        bytes.truncate(MAX_SUBID_FILE as usize);
        bytes.truncate(
            bytes
                .iter()
                .rposition(|byte| *byte == b'\n')
                .map_or(0, |end| end + 1),
        );
    }
    Some(String::from_utf8_lossy(&bytes).into_owned())
}

/// The caller's line in `path`, matched as `caller_ranges` matches, and every line's range.
pub fn read_subids(path: &str, name: Option<&str>, uid: u32) -> Subids {
    let Some(content) = read_bounded(path) else {
        return Subids {
            range: None,
            ranges: Vec::new(),
        };
    };
    Subids {
        range: ids::subordinate_range(&content, name, uid),
        ranges: content.lines().filter_map(any_range).collect(),
    }
}

/// Waits until `fd` is readable (or hung up), or `deadline` passes.
fn wait_readable(fd: BorrowedFd, deadline: Instant) -> bool {
    loop {
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return false;
        }
        let mut poll = libc::pollfd {
            fd: fd.as_raw_fd(),
            events: libc::POLLIN,
            revents: 0,
        };
        let millis = i32::try_from(left.as_millis()).unwrap_or(i32::MAX).max(1);
        match unsafe { libc::poll(&mut poll, 1, millis) } {
            0 => {}
            -1 if std::io::Error::last_os_error().kind() == std::io::ErrorKind::Interrupted => {}
            -1 => return false,
            _ => return true,
        }
    }
}

fn pidfd_open(pid: u32) -> Option<OwnedFd> {
    let fd = unsafe { libc::syscall(libc::SYS_pidfd_open, pid as libc::pid_t, 0) };
    (fd >= 0).then(|| unsafe { OwnedFd::from_raw_fd(fd as i32) })
}

/// Runs `program` with `args` and an empty environment (`PATH` aside), as `probeLauncher` does,
/// and kills it if it hasn't exited within `timeout`.
pub fn run(program: &OsStr, args: &[&str], timeout: Duration) -> Run {
    let deadline = Instant::now() + timeout;
    let spawned = Command::new(program)
        .args(args)
        .env_clear()
        .env("PATH", "/usr/bin:/bin")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn();
    let mut child = match spawned {
        Ok(child) => child,
        Err(error) => return Run::Failed(error.to_string()),
    };
    let pidfd = pidfd_open(child.id());
    let mut stdout = child.stdout.take().expect("stdout is piped");
    let mut output = Vec::new();
    let mut finished = || {
        let mut chunk = [0u8; 4096];
        loop {
            if !wait_readable(stdout.as_fd(), deadline) {
                return false;
            }
            match stdout.read(&mut chunk) {
                Ok(0) => break,
                Ok(read) => {
                    let room = MAX_OUTPUT.saturating_sub(output.len());
                    output.extend_from_slice(&chunk[..read.min(room)]);
                }
                Err(error) if error.kind() == std::io::ErrorKind::Interrupted => {}
                Err(_) => break,
            }
        }
        // Without a pidfd (Linux before 5.3) the wait below blocks.
        pidfd
            .as_ref()
            .is_none_or(|pidfd| wait_readable(pidfd.as_fd(), deadline))
    };
    if !finished() {
        let _ = child.kill();
        let _ = child.wait();
        return Run::TimedOut;
    }
    match child.wait() {
        Ok(status) => Run::Exited {
            code: status.code(),
            stdout: String::from_utf8_lossy(&output).into_owned(),
        },
        Err(error) => Run::Failed(error.to_string()),
    }
}

/// The launcher at `path`, `None` when it can't be stat'ed; probed only while it is root's and
/// not writable by group or others.
pub fn system_launcher(path: &str, timeout: Duration) -> Option<SystemLauncher> {
    let metadata = std::fs::metadata(path).ok()?;
    let mode = metadata.mode() & 0o7777;
    let root_only = metadata.is_file() && metadata.uid() == 0 && mode & 0o022 == 0;
    Some(SystemLauncher {
        file: metadata.is_file(),
        uid: metadata.uid(),
        mode,
        probe: root_only.then(|| run(OsStr::new(path), &["probe"], timeout)),
    })
}

/// Whether the caller can open `path` read-write.
pub fn read_writable(path: &std::ffi::CStr) -> bool {
    unsafe { libc::access(path.as_ptr(), libc::R_OK | libc::W_OK) == 0 }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    const PROBE: &str = r#"{"landlockAbi":9,"version":"0.1.0"}"#;

    #[test]
    fn encodes_every_fact() {
        let report = Report {
            kvm: true,
            user_manager: false,
            subuid: Subids {
                range: Some(Range {
                    start: 524288,
                    count: 65536,
                }),
                ranges: vec![
                    Range {
                        start: 524288,
                        count: 65536,
                    },
                    Range {
                        start: 100000,
                        count: 65536,
                    },
                ],
            },
            subgid: Subids {
                range: None,
                ranges: vec![Range {
                    start: 524288,
                    count: 65536,
                }],
            },
            app_launcher: Run::Exited {
                code: Some(0),
                stdout: format!("{PROBE}\n"),
            },
            system_launcher: Some(SystemLauncher {
                file: true,
                uid: 0,
                mode: 0o755,
                probe: Some(Run::TimedOut),
            }),
        };
        assert_eq!(
            report.json(),
            concat!(
                r#"{"type":"host","kvm":true,"userManager":false,"#,
                r#""subuid":{"start":524288,"count":65536},"subgid":null,"#,
                r#""subidRanges":[{"start":100000,"count":65536},{"start":524288,"count":65536}],"#,
                r#""appLauncher":{"type":"exited","code":0,"stdout":"{\"landlockAbi\":9,\"version\":\"0.1.0\"}\n"},"#,
                r#""systemLauncher":{"file":true,"uid":0,"mode":493,"probe":{"type":"timedOut"}}}"#
            )
        );
        let others = Report {
            app_launcher: Run::Failed("No such file or directory (os error 2)".into()),
            system_launcher: None,
            ..report
        };
        assert!(others.json().ends_with(
            r#""appLauncher":{"type":"failed","message":"No such file or directory (os error 2)"},"systemLauncher":null}"#
        ));
        let killed = Run::Exited {
            code: None,
            stdout: String::new(),
        };
        assert_eq!(
            killed.json(),
            r#"{"type":"exited","code":null,"stdout":""}"#
        );
    }

    /// A scratch folder, removed when dropped.
    struct Scratch(std::path::PathBuf);

    impl Scratch {
        fn new(name: &str) -> Scratch {
            let dir = std::env::temp_dir()
                .join(format!("f10-host-probe-test-{name}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            Scratch(dir)
        }

        fn file(&self, name: &str, content: &str) -> String {
            let path = self.0.join(name);
            std::fs::write(&path, content).unwrap();
            path.to_str().unwrap().into()
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn reads_the_callers_range_and_every_range_without_owners() {
        let scratch = Scratch::new("subids");
        let other = Range {
            start: 100000,
            count: 65536,
        };
        let mine = Range {
            start: 165536,
            count: 65536,
        };
        // As `freeSubidRange`: owners ignored, malformed lines skipped, extra fields allowed.
        let content = "other:100000:65536\nme:165536:65536\n# x:1:a\n  :7:8:9 \n\n";
        let path = scratch.file("subuid", content);
        let seven = Range { start: 7, count: 8 };
        assert_eq!(
            read_subids(&path, Some("me"), 1000),
            Subids {
                range: Some(mine),
                ranges: vec![other, mine, seven],
            }
        );
        // A file with no line for the caller still gives the server the taken ranges.
        assert_eq!(read_subids(&path, Some("nobody-here"), 1000).range, None);
    }

    #[test]
    fn reads_a_huge_subid_file_only_in_part() {
        let scratch = Scratch::new("huge");
        let line = "someone:100000:65536\n";
        let lines = MAX_SUBID_FILE as usize / line.len() + 10;
        let path = scratch.file(
            "subuid",
            &format!("{}me:1000000:65536\n", line.repeat(lines)),
        );
        let subids = read_subids(&path, Some("me"), 1000);
        assert_eq!(subids.range, None);
        assert_eq!(subids.ranges.len(), MAX_SUBID_FILE as usize / line.len());
        assert!(subids.ranges.iter().all(|range| range.count == 65536));
    }

    #[test]
    fn missing_or_unreadable_subid_files_give_nothing() {
        let none = Subids {
            range: None,
            ranges: Vec::new(),
        };
        let scratch = Scratch::new("unreadable");
        let missing = scratch.0.join("missing");
        assert_eq!(
            read_subids(missing.to_str().unwrap(), Some("me"), 1000),
            none
        );

        let path = scratch.file("subgid", "me:165536:65536\n");
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o000)).unwrap();
        // root reads it anyway.
        if unsafe { libc::geteuid() } != 0 {
            assert_eq!(read_subids(&path, Some("me"), 1000), none);
        }
    }

    #[test]
    fn runs_with_an_empty_environment_and_reports_the_exit() {
        let ran = run(
            OsStr::new("/bin/sh"),
            &["-c", "printf '%s|%s' \"$PATH\" \"$HOME\"; exit 3"],
            PROBE_TIMEOUT,
        );
        assert_eq!(
            ran,
            Run::Exited {
                code: Some(3),
                stdout: "/usr/bin:/bin|".into(),
            }
        );
    }

    #[test]
    fn kills_a_run_that_takes_too_long() {
        // Shell builtins only: Nix's build sandbox has no `sleep` on the run's PATH.
        let started = Instant::now();
        let ran = run(
            OsStr::new("/bin/sh"),
            &["-c", "while :; do :; done"],
            Duration::from_millis(200),
        );
        assert_eq!(ran, Run::TimedOut);
        assert!(started.elapsed() < Duration::from_secs(5));
        // Stdout closed early doesn't let it outlive the deadline either.
        let ran = run(
            OsStr::new("/bin/sh"),
            &["-c", "exec >&-; while :; do :; done"],
            Duration::from_millis(200),
        );
        assert_eq!(ran, Run::TimedOut);
    }

    #[test]
    fn a_launcher_that_cannot_run_is_a_failure() {
        assert!(matches!(
            run(
                OsStr::new("/nonexistent/f10-vm-launch"),
                &["probe"],
                PROBE_TIMEOUT
            ),
            Run::Failed(_)
        ));
    }

    #[test]
    fn probes_the_system_launcher_only_while_it_is_roots_alone() {
        let scratch = Scratch::new("system");
        assert_eq!(
            system_launcher(scratch.0.join("missing").to_str().unwrap(), PROBE_TIMEOUT),
            None
        );
        let path = scratch.file("f10-vm-launch", "#!/bin/sh\necho hi\n");
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o775)).unwrap();
        let uid = unsafe { libc::getuid() };
        assert_eq!(
            system_launcher(&path, PROBE_TIMEOUT),
            Some(SystemLauncher {
                file: true,
                uid,
                mode: 0o775,
                probe: None,
            })
        );
        let folder = system_launcher(scratch.0.to_str().unwrap(), PROBE_TIMEOUT).unwrap();
        assert!(!folder.file && folder.probe.is_none());
    }

    #[test]
    fn probes_a_root_owned_launcher() {
        // `true probe` reads no file. Nix's build sandbox has no /usr/bin/true, nor root.
        let Some(system) = system_launcher("/usr/bin/true", PROBE_TIMEOUT) else {
            return;
        };
        if system.uid != 0 {
            return;
        }
        assert!(system.file);
        assert_eq!(
            system.probe,
            Some(Run::Exited {
                code: Some(0),
                stdout: String::new(),
            })
        );
    }
}
