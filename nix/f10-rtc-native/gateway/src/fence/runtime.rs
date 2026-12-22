//! The gateway's runtime dir, `$XDG_RUNTIME_DIR/f10-gateway/<hash of the state dir>`, 0700:
//! pasta's pid file and Node's `resolv.conf` (Fedora's `pasta_t` may write only under
//! `/run/user`). Read-only in Node's namespace (S14 review F3).
//!
//! A running gateway holds `flock` on its `lock` file and removes the dir when it exits. A dir
//! left by a crash is reused by the next gateway for the same state dir; one whose state dir is
//! gone is removed by the next gateway to start. Removal renames the dir away while holding its
//! lock, and an owner checks after locking that its lock file is still linked, so a gateway
//! starting meanwhile makes a fresh dir instead of losing it.

use std::ffi::OsStr;
use std::fs::File;
use std::io;
use std::os::fd::AsRawFd;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use super::{pasta, private_dir, write_no_follow};

const LOCK: &str = "lock";
/// The state dir this runtime dir belongs to.
const STATE: &str = "state";
const PID_FILE: &str = "pasta.pid";
/// A sweep holds a lock for microseconds. Anything longer is a stray holder (Node can open the
/// read-only lock file and `flock` it), and the dir is replaced instead of waited on, stopping
/// the pasta a dead gateway left in it.
const LOCK_WAIT: Duration = Duration::from_secs(2);

#[derive(Debug)]
pub(super) struct RuntimeDir {
    path: PathBuf,
    _lock: File,
}

impl RuntimeDir {
    /// Claims the runtime dir for `state` (resolved) under `base`, after removing dead gateways'
    /// dirs whose state dir is gone.
    pub(super) fn claim(base: &Path, state: &Path) -> Result<Self, String> {
        if !base.is_dir() {
            return Err(format!(
                "{} is missing: start F10 from a login session or as a systemd user service",
                base.display()
            ));
        }
        let top = base.join("f10-gateway");
        private_dir(&top)?;
        let name = format!(
            "{:016x}",
            super::fnv1a(state.as_os_str().as_encoded_bytes())
        );
        sweep(&top, &name);
        let path = top.join(&name);
        let fail = |e: &dyn std::fmt::Display| format!("{}: {e}", path.display());
        for _ in 0..3 {
            private_dir(&path)?;
            let Some(lock) = lock(&path).map_err(|e| fail(&e))? else {
                continue;
            };
            let state_file = path.join(STATE);
            write_no_follow(&state_file, state.as_os_str().as_bytes())
                .map_err(|e| format!("{}: {e}", state_file.display()))?;
            return Ok(Self { path, _lock: lock });
        }
        Err(fail(
            &"removed by another gateway as it started; start again",
        ))
    }

    pub(super) fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for RuntimeDir {
    fn drop(&mut self) {
        pasta::stop_stale(&self.path.join(PID_FILE));
        remove(&self.path);
    }
}

/// The dir's lock, held: `None` when the dir was removed or replaced while waiting for it.
fn lock(dir: &Path) -> io::Result<Option<File>> {
    let path = dir.join(LOCK);
    let file = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
        .open(&path)?;
    let deadline = Instant::now() + LOCK_WAIT;
    while !try_lock(&file)? {
        if Instant::now() >= deadline {
            // The state dir's lock means no live gateway owns this dir, so a pasta its pid file
            // names was left by a dead one (only gateways write it; Node sees it read-only).
            pasta::stop_stale(&dir.join(PID_FILE));
            remove(dir);
            return Ok(None);
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    Ok(still_linked(&file, &path).then_some(file))
}

fn try_lock(file: &File) -> io::Result<bool> {
    // SAFETY: a valid open fd; flock only reads its arguments.
    if unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } == 0 {
        return Ok(true);
    }
    let error = io::Error::last_os_error();
    match error.raw_os_error() {
        Some(libc::EWOULDBLOCK) | Some(libc::EINTR) => Ok(false),
        _ => Err(error),
    }
}

fn still_linked(file: &File, path: &Path) -> bool {
    match (file.metadata(), std::fs::symlink_metadata(path)) {
        (Ok(open), Ok(named)) => open.dev() == named.dev() && open.ino() == named.ino(),
        _ => false,
    }
}

/// Renames `dir` out of the way (a gateway that opens it later makes a fresh one), then deletes
/// it.
fn remove(dir: &Path) {
    let (Some(parent), Some(name)) = (dir.parent(), dir.file_name()) else {
        return;
    };
    let mut gone = OsStr::new(".").to_owned();
    gone.push(name);
    gone.push(format!(".{}.gone", std::process::id()));
    let gone = parent.join(gone);
    if std::fs::rename(dir, &gone).is_ok() {
        let _ = std::fs::remove_dir_all(&gone);
    }
}

/// Removes every other gateway's dir whose state dir no longer exists and whose lock nobody
/// holds, stopping a pasta it left. Dirs without a `state` file (older gateways) are left for
/// the next login, which empties `$XDG_RUNTIME_DIR`.
fn sweep(top: &Path, own: &str) {
    let Ok(entries) = std::fs::read_dir(top) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if name == own || name.len() != 16 || !name.bytes().all(|b| b.is_ascii_hexdigit()) {
            continue;
        }
        let dir = entry.path();
        let Some(state) = read_state(&dir.join(STATE)) else {
            continue;
        };
        if std::fs::symlink_metadata(&state).is_ok() {
            continue;
        }
        let path = dir.join(LOCK);
        let Ok(file) = std::fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
            .open(&path)
        else {
            continue;
        };
        if try_lock(&file).unwrap_or(false) && still_linked(&file, &path) {
            pasta::stop_stale(&dir.join(PID_FILE));
            remove(&dir);
        }
    }
}

fn read_state(path: &Path) -> Option<PathBuf> {
    use std::io::Read as _;

    let mut file = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC)
        .open(path)
        .ok()?;
    let meta = file.metadata().ok()?;
    if !meta.is_file() || meta.len() > 4096 {
        return None;
    }
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes).ok()?;
    let state = PathBuf::from(OsStr::from_bytes(&bytes));
    state.is_absolute().then_some(state)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A crashed gateway's dir goes once its state dir is gone, never while a gateway holds it
    /// or its state dir exists; a gateway's own dir goes when it stops.
    #[test]
    fn dead_gateways_dirs_are_removed_live_ones_kept() {
        let base = super::super::tests::scratch("runtime");
        let top = base.join("f10-gateway");
        let state = |name: &str| {
            let dir = base.join(name);
            std::fs::create_dir_all(&dir).unwrap();
            dir
        };
        let crashed = |name: &str, state: &Path| {
            let dir = top.join(name);
            std::fs::create_dir_all(&dir).unwrap();
            std::fs::write(dir.join(LOCK), "").unwrap();
            std::fs::write(dir.join(STATE), state.as_os_str().as_bytes()).unwrap();
            dir
        };
        let live = RuntimeDir::claim(&base, &state("live")).unwrap();
        let kept = crashed("00000000000000aa", &state("kept"));
        let gone = crashed("00000000000000bb", &base.join("deleted"));
        let older = top.join("00000000000000cc");
        std::fs::create_dir(&older).unwrap();

        let other = RuntimeDir::claim(&base, &state("other")).unwrap();
        assert!(live.path().join(STATE).exists(), "held");
        assert!(kept.join(STATE).exists(), "its state dir is still there");
        assert!(older.exists(), "an older gateway's, without a state file");
        assert!(!gone.exists(), "dead, and its state dir is gone");

        let other_path = other.path().to_owned();
        drop(other);
        assert!(!other_path.exists(), "removed on exit");
        drop(live);
        assert_eq!(std::fs::read_dir(&top).unwrap().count(), 2);
        std::fs::remove_dir_all(&base).unwrap();
    }
}
