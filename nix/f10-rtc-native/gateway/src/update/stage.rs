//! From Node's runtime folder to a checked program in `<state>/bin`, on a thread of its own. Node
//! can change every file it staged at any moment, so each is read once and only what was read counts.

use std::fs::{self, OpenOptions};
use std::io::{self, Read as _};
use std::os::unix::fs::OpenOptionsExt as _;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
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
}

#[derive(Debug, PartialEq, Eq)]
pub enum Checked {
    /// The running program is this release's.
    Same(Release),
    /// `<state>/bin/.f10-gateway.new` is this release's, and works here.
    Ready(Release),
}

pub fn check(job: &Job) -> Result<Checked, Refusal> {
    let release = open_release(job)?;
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
    let staged = job.runtimes.join(&job.version).join(PROGRAM);
    // One byte more than signed shows a longer file.
    let program = read_staged(&staged, release.size + 1)?;
    if program.len() != release.size || sha256(&program) != release.sha256 {
        return Err(Refusal::Hash);
    }
    let new = job.state.join("bin").join(NEW);
    write_new(&new, 0o500, &program).map_err(|error| Refusal::Io(error.to_string()))?;
    let outcome = self_check(&new, &job.state, job.node_proto);
    if outcome.is_err() {
        let _ = fs::remove_file(&new);
    }
    outcome.map(|()| Checked::Ready(release))
}

fn open_release(job: &Job) -> Result<Release, Refusal> {
    if job.trust.is_empty() {
        return Err(Refusal::NoKey);
    }
    // Also keeps the name from leaving the folder.
    if Version::parse(&job.version).is_none() {
        return Err(Refusal::Version);
    }
    read_release(&job.trust, &job.runtimes.join(&job.version)).and_then(|release| {
        if release.version == job.version {
            Ok(release)
        } else {
            Err(Refusal::Manifest("another version"))
        }
    })
}

/// The verified release described in `dir`.
pub fn read_release(trust: &TrustRoot, dir: &Path) -> Result<Release, Refusal> {
    let manifest = read_staged(&dir.join(MANIFEST_FILE), MAX_MANIFEST)?;
    let signature = read_staged(&dir.join(SIGNATURE_FILE), MAX_SIGNATURE_LEN + 1)?;
    release::verify(trust, &manifest, &signature)
}

/// At most `max` bytes of a regular file. O_NONBLOCK: a FIFO must not hold the thread.
fn read_staged(path: &Path, max: usize) -> Result<Vec<u8>, Refusal> {
    let unreadable = |error: io::Error| match error.kind() {
        io::ErrorKind::NotFound => Refusal::Missing,
        _ => Refusal::Io(format!("{}: {error}", path.display())),
    };
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
        .map_err(unreadable)?;
    let meta = file.metadata().map_err(unreadable)?;
    if !meta.is_file() {
        return Err(Refusal::Io(format!("{}: not a file", path.display())));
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
            panic!("{:?}", check(&job));
        };
        assert_eq!((release.seq, release.version), (7, version(7)));
        assert_eq!(fs::read(new(&job)).unwrap(), good);
        let mode = fs::metadata(new(&job)).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o500);
        // The running program needs no copy, however old its release is.
        let same = Job {
            running: sha256(&good),
            floor: 99,
            ..job
        };
        fs::remove_file(new(&same)).unwrap();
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
        fs::remove_file(new(&job)).unwrap();
        for version in ["../state", "0.2.0", "", "/etc", "0.2.0-f10.1/../x"] {
            let job = Job {
                version: version.into(),
                trust: trust(),
                runtimes: job.runtimes.clone(),
                state: job.state.clone(),
                running: String::new(),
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
        let job = job("files");
        let good = program("");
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
        let broken = |job: &Job, program: &[u8]| {
            stage(job, 7, program, program);
            refused(job)
        };
        assert_eq!(broken(&job, b"\x7fELF"), "self_check");
        assert_eq!(broken(&job, b"#!/bin/sh\nexit 1\n"), "self_check");
        assert_eq!(broken(&job, b"#!/bin/sh\necho hi\n"), "self_check");
        let other = String::from_utf8(program("")).unwrap().replace(TARGET, "x");
        assert_eq!(broken(&job, other.as_bytes()), "self_check");
        job.node_proto = [4, 5];
        assert_eq!(broken(&job, &program("")), "incompatible");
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

        // While it is read, in place and by rename.
        let good = program(&format!("# {}", "x".repeat(4 << 20)));
        let evil = vec![b'#'; good.len()];
        stage(&job, 7, &good, &good);
        let stop = std::sync::atomic::AtomicBool::new(false);
        let (mut ready, mut refused) = (0, 0);
        std::thread::scope(|scope| {
            scope.spawn(|| {
                while !stop.load(std::sync::atomic::Ordering::Relaxed) {
                    let _ = fs::write(&path, &evil);
                    let _ = fs::write(&path, &good);
                    let _ = fs::write(path.with_extension("tmp"), &evil);
                    let _ = fs::rename(path.with_extension("tmp"), &path);
                    let _ = fs::write(path.with_extension("tmp"), &good);
                    let _ = fs::rename(path.with_extension("tmp"), &path);
                    std::thread::sleep(Duration::from_millis(1));
                }
            });
            for _ in 0..60 {
                match check(&job) {
                    Ok(_) => {
                        ready += 1;
                        assert!(fs::read(new(&job)).unwrap() == good);
                    }
                    Err(refusal) => {
                        refused += 1;
                        assert_eq!(refusal, Refusal::Hash);
                    }
                }
            }
            stop.store(true, std::sync::atomic::Ordering::Relaxed);
        });
        println!("{ready} times the signed program, {refused} times refused");
    }
}
