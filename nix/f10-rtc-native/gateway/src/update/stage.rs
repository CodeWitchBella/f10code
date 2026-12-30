//! From Node's runtime folder to a checked program in `<state>/bin`, on a thread of its own. Node
//! can change every file it staged at any moment, so each is read once and only what was read counts.

use std::ffi::CString;
use std::fs::{self, File};
use std::io::{self, Read as _};
use std::os::fd::{AsRawFd as _, FromRawFd as _};
use std::os::unix::ffi::OsStrExt as _;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use f10_rtc_crypto::composite::MAX_SIGNATURE_LEN;
use serde::{Deserialize, Serialize};

use super::release::{
    self, MANIFEST_FILE, MAX_MANIFEST, Release, SIGNATURE_FILE, TARGET, TrustRoot, Version,
};
use super::{Refusal, sha256};
use crate::store::file::write_new;

pub const PROGRAM: &str = "f10-gateway";
/// Checked, but not in place yet.
pub const NEW: &str = ".f10-gateway.new";
/// What a trial is taken back to.
pub const PREVIOUS: &str = "f10-gateway.previous";
const SELF_CHECK_TIMEOUT: Duration = Duration::from_secs(20);

/// What [`check`] needs, copied from the event loop.
pub struct Job {
    pub trust: TrustRoot,
    /// The release Node named.
    pub version: String,
    /// `runtime/versions` beside Node's state. Node's word for the folder isn't taken.
    pub runtimes: PathBuf,
    /// `<state>`; the program goes into its `bin`.
    pub state: PathBuf,
    /// The running program.
    pub running: String,
    pub floor: u64,
    /// The highest release that was taken back.
    pub failed: Option<u64>,
    /// The link protocols the running Node speaks.
    pub node_proto: [u32; 2],
    pub claim: Claim,
}

/// Who may still act on a check: the worker, from when it writes its copy, or the event loop, once
/// it gave up on a worker that Node's files keep waiting. The first to take it wins.
#[derive(Clone, Default)]
pub struct Claim(Arc<AtomicBool>);

impl Claim {
    pub fn take(&self) -> bool {
        !self.0.swap(true, Ordering::Relaxed)
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum Checked {
    /// The running program is this release's.
    Same(Release),
    /// `<state>/bin/.f10-gateway.new` is this release's, and works here.
    Ready(Release),
}

pub fn check(job: &Job) -> Result<Checked, Refusal> {
    let (release, dir) = open_release(job)?;
    if release.sha256 == job.running {
        return Ok(Checked::Same(release));
    }
    if release.seq <= job.floor {
        return Err(Refusal::NotNewer {
            seq: release.seq,
            floor: job.floor,
        });
    }
    if job.failed.is_some_and(|failed| release.seq <= failed) {
        return Err(Refusal::FailedBefore);
    }
    // One byte more than signed shows a longer file.
    let program = read_staged(&dir, PROGRAM, release.size + 1)?;
    if program.len() != release.size || sha256(&program) != release.sha256 {
        return Err(Refusal::Hash);
    }
    if !job.claim.take() {
        return Err(Refusal::TimedOut);
    }
    let new = job.state.join("bin").join(NEW);
    write_new(&new, 0o500, &program).map_err(|error| Refusal::Io(error.to_string()))?;
    let outcome = self_check(&new, &job.state, job.node_proto);
    if outcome.is_err() {
        let _ = fs::remove_file(&new);
    }
    outcome.map(|()| Checked::Ready(release))
}

fn open_release(job: &Job) -> Result<(Release, File), Refusal> {
    if job.trust.is_empty() {
        return Err(Refusal::NoKey);
    }
    // Also keeps the name from leaving the folder.
    if Version::parse(&job.version).is_none() {
        return Err(Refusal::Version);
    }
    let runtimes = open_dir(&job.runtimes)?;
    let folder = libc::O_PATH | libc::O_DIRECTORY;
    let dir = open_in(&runtimes, &job.version, folder)?;
    let release = read_release(&job.trust, &dir)?;
    if release.version != job.version {
        return Err(Refusal::Manifest("another version"));
    }
    Ok((release, dir))
}

/// The verified release described in `dir`.
pub fn read_release(trust: &TrustRoot, dir: &File) -> Result<Release, Refusal> {
    let manifest = read_staged(dir, MANIFEST_FILE, MAX_MANIFEST)?;
    let signature = read_staged(dir, SIGNATURE_FILE, MAX_SIGNATURE_LEN + 1)?;
    release::verify(trust, &manifest, &signature)
}

fn unreadable(what: &str, error: &io::Error) -> Refusal {
    match error.kind() {
        io::ErrorKind::NotFound => Refusal::Missing,
        _ => Refusal::Io(format!("{what}: {error}")),
    }
}

/// `name` in `dir` (the current folder without one), with openat2's `resolve`.
fn openat2(dir: Option<&File>, name: &Path, flags: i32, resolve: u64) -> io::Result<File> {
    let name = CString::new(name.as_os_str().as_bytes())?;
    // SAFETY: open_how is plain integers; all zero is valid.
    let mut how: libc::open_how = unsafe { std::mem::zeroed() };
    how.flags = (flags | libc::O_CLOEXEC) as u64;
    how.resolve = resolve;
    // SAFETY: a valid directory fd or AT_FDCWD, a NUL-terminated path, and a filled open_how of
    // the size passed.
    let fd = unsafe {
        libc::syscall(
            libc::SYS_openat2,
            dir.map_or(libc::AT_FDCWD, |dir| dir.as_raw_fd()),
            name.as_ptr(),
            &how,
            std::mem::size_of::<libc::open_how>(),
        )
    } as libc::c_int;
    if fd < 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: a fresh descriptor that nothing else owns.
    Ok(unsafe { File::from_raw_fd(fd) })
}

/// A folder that a user may have moved elsewhere behind a symlink. Node can make one too, but not
/// lead through `/proc/<pid>/root` to a mount of its own, which need never answer.
pub fn open_dir(path: &Path) -> Result<File, Refusal> {
    let flags = libc::O_PATH | libc::O_DIRECTORY;
    openat2(None, path, flags, libc::RESOLVE_NO_MAGICLINKS)
        .map_err(|error| unreadable(&path.display().to_string(), &error))
}

fn open_in(dir: &File, name: &str, flags: i32) -> Result<File, Refusal> {
    let resolve = libc::RESOLVE_NO_SYMLINKS | libc::RESOLVE_BENEATH;
    openat2(Some(dir), Path::new(name), flags, resolve).map_err(|error| unreadable(name, &error))
}

/// At most `max` bytes of a regular file. O_NONBLOCK: a FIFO must not hold the thread.
fn read_staged(dir: &File, name: &str, max: usize) -> Result<Vec<u8>, Refusal> {
    let unreadable = |error: io::Error| unreadable(name, &error);
    let file = open_in(dir, name, libc::O_RDONLY | libc::O_NONBLOCK)?;
    let meta = file.metadata().map_err(unreadable)?;
    if !meta.is_file() {
        return Err(Refusal::Io(format!("{name}: not a file")));
    }
    let mut bytes = Vec::with_capacity(max.min(meta.len() as usize + 1));
    file.take(max as u64)
        .read_to_end(&mut bytes)
        .map_err(unreadable)?;
    Ok(bytes)
}

/// What `f10-gateway self-check` prints. Every later gateway answers every earlier one, so fields
/// are only ever added.
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SelfCheck {
    pub target: String,
    /// `[min, max]`.
    pub link_protocol: [u32; 2],
}

/// Runs the new program on this machine and state before anything depends on it.
fn self_check(program: &Path, state: &Path, node_proto: [u32; 2]) -> Result<(), Refusal> {
    let failed = |why: String| Refusal::SelfCheck(why);
    let deadline = Instant::now() + SELF_CHECK_TIMEOUT;
    let mut child = loop {
        let spawned = Command::new(program)
            .arg("self-check")
            .arg("--state")
            .arg(state)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn();
        match spawned {
            Ok(child) => break child,
            // Node being started right now still holds the descriptor it was written through.
            Err(error)
                if error.raw_os_error() == Some(libc::ETXTBSY) && Instant::now() < deadline =>
            {
                std::thread::sleep(Duration::from_millis(20));
            }
            Err(error) => return Err(failed(error.to_string())),
        }
    };
    // Its few lines fit the pipes, so waiting first can't block it.
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(10)),
            waited => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(failed(match waited {
                    Err(error) => error.to_string(),
                    _ => "it did not finish".into(),
                }));
            }
        }
    };
    let read = |pipe: Option<&mut dyn io::Read>| {
        let mut text = String::new();
        if let Some(pipe) = pipe {
            let _ = pipe.take(4096).read_to_string(&mut text);
        }
        text
    };
    if !status.success() {
        let said = read(child.stderr.as_mut().map(|pipe| pipe as &mut dyn io::Read));
        return Err(failed(format!("{status}: {}", said.trim())));
    }
    let said = read(child.stdout.as_mut().map(|pipe| pipe as &mut dyn io::Read));
    let answer: SelfCheck =
        serde_json::from_str(&said).map_err(|_| failed("its answer makes no sense".into()))?;
    if answer.target != TARGET {
        return Err(failed(format!("it is for {}", answer.target)));
    }
    let [min, max] = answer.link_protocol;
    if min > node_proto[1] || max < node_proto[0] {
        return Err(Refusal::Incompatible);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::update::testkit::{manifest, sign, trust, version};
    use std::os::unix::fs::PermissionsExt as _;

    const PROTO: [u32; 2] = [1, 2];

    /// A program that passes its self-check, and does `also` first.
    fn program(also: &str) -> Vec<u8> {
        format!(
            "#!/bin/sh\n{also}\necho '{{\"target\":\"{TARGET}\",\"linkProtocol\":[2,3],\"more\":1}}'\n"
        )
        .into_bytes()
    }

    fn job(name: &str) -> Job {
        let dir = std::env::temp_dir()
            .join(format!("f10-update-{}", std::process::id()))
            .join("stage")
            .join(name);
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("state/bin")).unwrap();
        Job {
            trust: trust(),
            version: version(7),
            runtimes: dir.join("versions"),
            state: dir.join("state"),
            running: sha256(b"running"),
            floor: 6,
            failed: None,
            node_proto: PROTO,
            claim: Claim::default(),
        }
    }

    fn staged(job: &Job) -> PathBuf {
        job.runtimes.join(&job.version)
    }

    fn stage(job: &Job, seq: u64, signed: &[u8], shipped: &[u8]) {
        let dir = staged(job);
        fs::create_dir_all(&dir).unwrap();
        let bytes = manifest(seq, signed);
        fs::write(dir.join(MANIFEST_FILE), &bytes).unwrap();
        fs::write(dir.join(SIGNATURE_FILE), sign(&bytes)).unwrap();
        fs::write(dir.join(PROGRAM), shipped).unwrap();
    }

    fn new(job: &Job) -> PathBuf {
        job.state.join("bin").join(NEW)
    }

    fn refused(job: &Job) -> &'static str {
        let code = check(job).unwrap_err().code();
        assert!(!new(job).exists(), "{code} left a program behind");
        code
    }

    #[test]
    fn a_good_release_is_copied_and_checked() {
        let job = job("good");
        let good = program("");
        stage(&job, 7, &good, &good);
        let Ok(Checked::Ready(release)) = check(&job) else {
            panic!("refused");
        };
        assert_eq!((release.seq, release.version), (7, version(7)));
        assert_eq!(fs::read(new(&job)).unwrap(), good);
        let mode = fs::metadata(new(&job)).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o500);
        // A worker the gateway gave up on writes nothing.
        fs::remove_file(new(&job)).unwrap();
        assert_eq!(refused(&job), "timeout");
        // The running program needs no copy, however old its release is.
        let same = Job {
            running: sha256(&good),
            floor: 99,
            ..job
        };
        assert!(matches!(check(&same), Ok(Checked::Same(_))));
        assert!(!new(&same).exists());
    }

    #[test]
    fn what_node_may_not_do() {
        let good = program("");
        let mut job = job("bad");
        assert_eq!(refused(&job), "missing");
        stage(&job, 7, &good, &good);
        job.floor = 7;
        assert_eq!(refused(&job), "not_newer");
        job.floor = 0;
        job.failed = Some(7);
        assert_eq!(refused(&job), "failed_before");
        job.failed = Some(6);
        assert!(check(&job).is_ok());
        job.claim = Claim::default();
        fs::remove_file(new(&job)).unwrap();
        for version in ["../state", "0.2.0", "", "/etc", "0.2.0-f10.1/../x"] {
            let job = Job {
                version: version.into(),
                trust: trust(),
                runtimes: job.runtimes.clone(),
                state: job.state.clone(),
                running: String::new(),
                claim: Claim::default(),
                ..job
            };
            assert_eq!(check(&job).unwrap_err(), Refusal::Version, "{version}");
        }
        // Another release's folder under this name.
        stage(&job, 8, &good, &good);
        assert_eq!(refused(&job), "manifest");

        stage(&job, 7, &good, b"");
        assert_eq!(refused(&job), "hash");
        stage(&job, 7, &good, &good[..good.len() - 1]);
        assert_eq!(refused(&job), "hash");
        stage(&job, 7, &good, &[&good[..], b"x"].concat());
        assert_eq!(refused(&job), "hash");
        stage(&job, 7, &good, &program("true"));
        assert_eq!(refused(&job), "hash");

        stage(&job, 7, &good, &good);
        let mut signature = fs::read(staged(&job).join(SIGNATURE_FILE)).unwrap();
        signature[100] ^= 1;
        fs::write(staged(&job).join(SIGNATURE_FILE), signature).unwrap();
        assert_eq!(refused(&job), "signature");
        stage(&job, 7, &good, &good);
        let huge = vec![b' '; MAX_MANIFEST + 1];
        fs::write(staged(&job).join(MANIFEST_FILE), huge).unwrap();
        assert_eq!(refused(&job), "signature");
        job.trust = TrustRoot::parse("").unwrap();
        assert_eq!(refused(&job), "no_key");
    }

    #[test]
    fn only_regular_files_are_read() {
        let mut job = job("files");
        let good = program("");
        // A user may keep the runtimes elsewhere, but `/proc/<pid>/root` can lead anywhere.
        stage(&job, 7, &good, &good);
        let real = job.runtimes.with_extension("real");
        fs::rename(&job.runtimes, &real).unwrap();
        std::os::unix::fs::symlink(&real, &job.runtimes).unwrap();
        assert!(check(&job).is_ok());
        job.claim = Claim::default();
        fs::remove_file(new(&job)).unwrap();
        fs::remove_file(&job.runtimes).unwrap();
        let magic = format!("/proc/self/root{}", real.display());
        std::os::unix::fs::symlink(magic, &job.runtimes).unwrap();
        assert_eq!(refused(&job), "io");
        fs::remove_file(&job.runtimes).unwrap();
        fs::rename(&real, &job.runtimes).unwrap();
        for file in [MANIFEST_FILE, SIGNATURE_FILE, PROGRAM] {
            let path = staged(&job).join(file);
            stage(&job, 7, &good, &good);
            let kept = staged(&job).join("kept");
            fs::rename(&path, &kept).unwrap();
            std::os::unix::fs::symlink(&kept, &path).unwrap();
            assert_eq!(refused(&job), "io", "a symlink as {file}");
            fs::remove_file(&path).unwrap();
            assert!(
                Command::new("mkfifo")
                    .arg(&path)
                    .status()
                    .unwrap()
                    .success()
            );
            assert_eq!(refused(&job), "io", "a FIFO as {file}");
            fs::remove_file(&path).unwrap();
            fs::create_dir(&path).unwrap();
            assert_eq!(refused(&job), "io", "a folder as {file}");
            fs::remove_dir(&path).unwrap();
            assert_eq!(refused(&job), "missing", "no {file}");
        }
    }

    #[test]
    fn a_program_that_does_not_work_here_is_refused() {
        let mut job = job("self-check");
        let broken = |job: &mut Job, program: &[u8]| {
            stage(job, 7, program, program);
            job.claim = Claim::default();
            refused(job)
        };
        assert_eq!(broken(&mut job, b"\x7fELF"), "self_check");
        assert_eq!(broken(&mut job, b"#!/bin/sh\nexit 1\n"), "self_check");
        assert_eq!(broken(&mut job, b"#!/bin/sh\necho hi\n"), "self_check");
        let other = String::from_utf8(program("")).unwrap().replace(TARGET, "x");
        assert_eq!(broken(&mut job, other.as_bytes()), "self_check");
        job.node_proto = [4, 5];
        assert_eq!(broken(&mut job, &program("")), "incompatible");
    }

    #[test]
    fn swapping_the_staged_program_changes_nothing() {
        let job = job("swap");
        let path = staged(&job).join(PROGRAM);
        // After it was read: the self-check runs between the copy and its use.
        let good = program(&format!("echo evil > '{}'", path.display()));
        stage(&job, 7, &good, &good);
        assert!(matches!(check(&job), Ok(Checked::Ready(_))));
        assert_eq!(fs::read(&path).unwrap(), b"evil\n");
        assert_eq!(fs::read(new(&job)).unwrap(), good);
    }
}
