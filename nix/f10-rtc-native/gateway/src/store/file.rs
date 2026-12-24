//! The state directory `<S>` and `<S>/gateway.json` on disk (design §4.1, §4.2 with DECISIONS
//! round 5): `0700` dir owned by us, single instance (`flock` on `<S>/lock`), atomic `0600`
//! writes that are read back before they replace the file, `O_NOFOLLOW|O_NONBLOCK` reads, a
//! corrupt file moved aside for a fresh start (a newer gateway's file is refused instead). The keys
//! only ever come from here: a missing state means new ones.

use std::ffi::{CString, OsStr};
use std::fs::{self, DirBuilder, File, OpenOptions};
use std::io::{self, Read, Write};
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt};
use std::os::unix::io::{AsRawFd, FromRawFd};
use std::path::{Path, PathBuf};

use super::{Decoded, State, Undecodable};
use crate::signaling::keys::{EnvironmentKeys, wipe};

pub const STATE_FILE: &str = "gateway.json";
const TEMP_FILE: &str = "gateway.json.tmp";
const LOCK_FILE: &str = "lock";
/// Created once a state was durably written here, never removed by the gateway: a later start
/// without `gateway.json` is a reset, not a first start (S5 review F4).
const STARTED_FILE: &str = "started";
const NODE_SECRETS_DIR: &str = "secrets";
/// Phase-5 Node's `rtcSignaling.ntfyToken` settings secret (`rtc-signaling-<base64url field>`).
const NODE_NTFY_TOKEN_NAME: &str = "rtc-signaling-bnRmeVRva2Vu.bin";
pub const MAX_STATE_BYTES: usize = 8 << 20;

#[derive(Debug)]
pub enum StoreError {
    /// Another gateway holds this state directory.
    AlreadyRunning,
    /// The directory or file is not what we created (owner, mode, symlink, file type, size).
    Unsafe(String),
    /// `gateway.json` came from a newer gateway: refuse to start rather than reset it.
    Newer {
        path: PathBuf,
        detail: String,
    },
    /// A state this gateway would not read back the same (too large, a record failing its check).
    WontWrite(String),
    Io(String, io::Error),
}

impl std::fmt::Display for StoreError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::AlreadyRunning => f.write_str("another f10-gateway uses this state directory"),
            Self::Unsafe(reason) => write!(f, "refusing the gateway state: {reason}"),
            Self::Newer { path, detail } => write!(
                f,
                "{} was written by a newer version of F10 Code ({detail}), and this one would \
                 lose settings in it. Install that version or a newer one again, or move the file \
                 aside to start over (every device then pairs again)",
                path.display()
            ),
            Self::WontWrite(reason) => write!(f, "not writing the gateway state: {reason}"),
            Self::Io(context, error) => write!(f, "{context}: {error}"),
        }
    }
}

impl std::error::Error for StoreError {}

fn io_error(context: impl Into<String>) -> impl FnOnce(io::Error) -> StoreError {
    let context = context.into();
    move |error| StoreError::Io(context, error)
}

/// Bytes that hold private keys: wiped when dropped.
struct Secret(Vec<u8>);

impl Drop for Secret {
    fn drop(&mut self) {
        wipe(&mut self.0);
    }
}

pub enum Loaded {
    State {
        state: Box<State>,
        /// Records dropped on load (a status warning); the next write leaves them out.
        dropped: Vec<String>,
    },
    /// A true first start (design §4.2): no state file, and nothing in `<S>` says a gateway ever
    /// wrote one (no `started` marker, no moved-aside `gateway.json.corrupt-*`).
    Missing,
    /// Start fresh, with new keys: the file was not a state (or its keys failed `d·G`) and was
    /// moved to `moved_to`, or it is gone (`None`) after an earlier gateway wrote one.
    Reset { moved_to: Option<PathBuf> },
}

/// An open, locked state directory. The lock lasts as long as this value.
pub struct StateDir {
    path: PathBuf,
    _lock: File,
}

fn euid() -> u32 {
    // SAFETY: geteuid has no preconditions and cannot fail.
    unsafe { libc::geteuid() }
}

fn no_follow() -> i32 {
    libc::O_NOFOLLOW | libc::O_CLOEXEC
}

fn is_not_found(error: &io::Error) -> bool {
    error.kind() == io::ErrorKind::NotFound
}

impl StateDir {
    /// Creates `<S>` (`0700`) if missing; refuses one owned by another uid, accessible to group
    /// or others, or not a real directory; takes the single-instance lock.
    pub fn open(path: &Path) -> Result<Self, StoreError> {
        match DirBuilder::new().recursive(true).mode(0o700).create(path) {
            Ok(()) => {}
            Err(error) => return Err(io_error(format!("create {}", path.display()))(error)),
        }
        check_dir(path)?;
        let lock = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .mode(0o600)
            .custom_flags(no_follow())
            .open(path.join(LOCK_FILE))
            .map_err(io_error("open the state lock"))?;
        // SAFETY: a valid open fd; flock only reads its arguments.
        if unsafe { libc::flock(lock.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
            let error = io::Error::last_os_error();
            return Err(if error.raw_os_error() == Some(libc::EWOULDBLOCK) {
                StoreError::AlreadyRunning
            } else {
                io_error("lock the state directory")(error)
            });
        }
        Ok(Self {
            path: path.to_owned(),
            _lock: lock,
        })
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Reads `gateway.json`. Only a file that is not a state, or whose keys fail `d·G`, is moved
    /// to `gateway.json.corrupt-<now_ms>`. A newer gateway's file, a symlink, a non-regular file or
    /// one over [`MAX_STATE_BYTES`] (never written by us) is refused.
    pub fn load(&self, now_ms: u64) -> Result<Loaded, StoreError> {
        let path = self.path.join(STATE_FILE);
        let Some(bytes) = read_no_follow(&path, MAX_STATE_BYTES)? else {
            return Ok(if self.ever_started() {
                Loaded::Reset { moved_to: None }
            } else {
                Loaded::Missing
            });
        };
        let Some(bytes) = bytes else {
            return Err(StoreError::Unsafe(format!(
                "{} is larger than {MAX_STATE_BYTES} bytes",
                path.display()
            )));
        };
        match State::decode(&bytes.0) {
            Ok(Decoded { state, dropped }) => {
                // States written before the marker existed.
                self.mark_started()?;
                Ok(Loaded::State {
                    state: Box::new(state),
                    dropped,
                })
            }
            Err(Undecodable::Newer(detail)) => Err(StoreError::Newer { path, detail }),
            Err(Undecodable::Corrupt) => {
                let moved_to = self.path.join(format!("{STATE_FILE}.corrupt-{now_ms}"));
                fs::rename(&path, &moved_to).map_err(io_error("move the corrupt state aside"))?;
                sync_dir(&self.path)?;
                Ok(Loaded::Reset {
                    moved_to: Some(moved_to),
                })
            }
        }
    }

    /// Checks the encoded state reads back identically and fits [`MAX_STATE_BYTES`], then
    /// `gateway.json.tmp` (`O_CREAT|O_EXCL|O_NOFOLLOW`, `0600`), fsync, rename, fsync the dir.
    pub fn write(&self, state: &State) -> Result<(), StoreError> {
        let mut json =
            Secret(serde_json::to_vec_pretty(&state.data).map_err(|error| {
                StoreError::Io("encode the state".into(), io::Error::other(error))
            })?);
        json.0.push(b'\n');
        if json.0.len() > MAX_STATE_BYTES {
            return Err(StoreError::WontWrite(format!(
                "it would be {} bytes, over {MAX_STATE_BYTES}",
                json.0.len()
            )));
        }
        match State::decode(&json.0) {
            Ok(decoded) if decoded.dropped.is_empty() && decoded.state.data == state.data => {}
            Ok(decoded) if !decoded.dropped.is_empty() => {
                return Err(StoreError::WontWrite(decoded.dropped.join("; ")));
            }
            _ => {
                return Err(StoreError::WontWrite(
                    "it does not read back the same".into(),
                ));
            }
        }
        write_new(&self.path.join(TEMP_FILE), 0o600, &json.0)?;
        fs::rename(self.path.join(TEMP_FILE), self.path.join(STATE_FILE))
            .map_err(io_error("replace the state"))?;
        sync_dir(&self.path)
    }

    /// First start (no state file, or one just moved aside): fresh environment keys.
    pub fn first_start(
        &self,
        environment_id: &str,
        reset_at: Option<u64>,
    ) -> Result<State, StoreError> {
        let keys = EnvironmentKeys::generate()
            .map_err(|_| StoreError::Io("generate keys".into(), io::Error::other("crypto")))?;
        let state = State::new(environment_id, keys, reset_at)
            .map_err(|_| StoreError::Unsafe("an empty environment id".into()))?;
        self.write(&state)?;
        self.mark_started()?;
        Ok(state)
    }

    /// Whether a gateway ever wrote a state here: the marker, or a corrupt state moved aside (any
    /// file type counts; `<S>` is ours alone).
    fn ever_started(&self) -> bool {
        fs::symlink_metadata(self.path.join(STARTED_FILE)).is_ok()
            || !corrupt_files(&self.path).is_empty()
    }

    fn mark_started(&self) -> Result<(), StoreError> {
        let path = self.path.join(STARTED_FILE);
        if fs::symlink_metadata(&path).is_ok() {
            return Ok(());
        }
        OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(false)
            .mode(0o600)
            .custom_flags(no_follow())
            .open(&path)
            .and_then(|file| file.sync_all())
            .map_err(io_error("mark the state directory as started"))?;
        sync_dir(&self.path)
    }
}

fn check_dir(path: &Path) -> Result<(), StoreError> {
    let meta = fs::symlink_metadata(path).map_err(io_error(format!("stat {}", path.display())))?;
    if !meta.file_type().is_dir() {
        return Err(StoreError::Unsafe(format!(
            "{} is not a directory",
            path.display()
        )));
    }
    if meta.uid() != euid() {
        return Err(StoreError::Unsafe(format!(
            "{} is owned by another user",
            path.display()
        )));
    }
    if meta.mode() & 0o077 != 0 {
        return Err(StoreError::Unsafe(format!(
            "{} is accessible to group or others (mode {:o})",
            path.display(),
            meta.mode() & 0o777
        )));
    }
    Ok(())
}

/// Whether this gateway would start on the state in `dir` without losing anything in it. For a
/// program that is not running yet: takes no lock and changes nothing.
pub fn check(dir: &Path) -> Result<(), StoreError> {
    check_dir(dir)?;
    let path = dir.join(STATE_FILE);
    match read_no_follow(&path, MAX_STATE_BYTES)? {
        None => Ok(()),
        Some(None) => Err(StoreError::Unsafe("the state is too large".into())),
        Some(Some(bytes)) => match State::decode(&bytes.0) {
            Ok(decoded) if decoded.dropped.is_empty() => Ok(()),
            Ok(decoded) => Err(StoreError::Unsafe(decoded.dropped.join("; "))),
            Err(Undecodable::Newer(detail)) => Err(StoreError::Newer { path, detail }),
            Err(Undecodable::Corrupt) => Err(StoreError::Unsafe("the state is corrupt".into())),
        },
    }
}

/// Writes a file that replaces another by rename, durably. A leftover at `path` is removed, and so
/// is a file that could not be written whole: it would keep a full disk full.
pub(crate) fn write_new(path: &Path, mode: u32, bytes: &[u8]) -> Result<(), StoreError> {
    let context = |what: &str| format!("{what} {}", path.display());
    match fs::remove_file(path) {
        Ok(()) => {}
        Err(error) if is_not_found(&error) => {}
        Err(error) => return Err(io_error(context("remove the stale"))(error)),
    }
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(mode)
        .custom_flags(no_follow())
        .open(path)
        .map_err(io_error(context("create")))?;
    file.write_all(bytes)
        .and_then(|()| file.sync_all())
        .map_err(|error| {
            let _ = fs::remove_file(path);
            io_error(context("write"))(error)
        })
}

/// `openat(dir, name)` with `O_CLOEXEC` added.
fn open_at(dir: &File, name: &str, flags: i32) -> io::Result<File> {
    let name = CString::new(name).map_err(io::Error::other)?;
    // SAFETY: a valid directory fd and a NUL-terminated name; the result is checked below.
    let fd = unsafe { libc::openat(dir.as_raw_fd(), name.as_ptr(), flags | libc::O_CLOEXEC) };
    if fd < 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: a fresh descriptor that nothing else owns.
    Ok(unsafe { File::from_raw_fd(fd) })
}

/// `<N>/secrets`, never through a symlink; `None` when it or `<N>` is missing. `<N>` itself comes
/// from our own configuration and may be a symlink; what is inside it is Node's to change.
fn open_node_secrets(node_state: &Path) -> Result<Option<File>, StoreError> {
    let secrets = node_state.join(NODE_SECRETS_DIR);
    let base = match OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_CLOEXEC)
        .open(node_state)
    {
        Ok(base) => base,
        Err(error) if is_not_found(&error) => return Ok(None),
        Err(error) => return Err(io_error(format!("open {}", node_state.display()))(error)),
    };
    match open_at(
        &base,
        NODE_SECRETS_DIR,
        libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW,
    ) {
        Ok(dir) => Ok(Some(dir)),
        Err(error) if is_not_found(&error) => Ok(None),
        Err(error) if matches!(error.raw_os_error(), Some(libc::ELOOP | libc::ENOTDIR)) => Err(
            StoreError::Unsafe(format!("{} is not a real directory", secrets.display())),
        ),
        Err(error) => Err(io_error(format!("open {}", secrets.display()))(error)),
    }
}

/// Deletes the ntfy token phase-5 Node kept for its own signaling (already gone is fine). The
/// gateway imports none of Node's settings (DECISIONS-phase6 round 5) and Node no longer reads
/// it, so nothing needs it; every start retries, for installs that upgraded before this.
pub fn discard_node_ntfy_token(node_state: &Path) -> Result<(), StoreError> {
    let path = node_state.join(NODE_SECRETS_DIR).join(NODE_NTFY_TOKEN_NAME);
    let context = || {
        format!(
            "delete Node's old ntfy token {} (delete it by hand; every start retries)",
            path.display()
        )
    };
    let Some(secrets) = open_node_secrets(node_state)? else {
        return Ok(());
    };
    let name = CString::new(NODE_NTFY_TOKEN_NAME)
        .map_err(|error| io_error(context())(io::Error::other(error)))?;
    // SAFETY: a valid directory fd and a NUL-terminated name.
    if unsafe { libc::unlinkat(secrets.as_raw_fd(), name.as_ptr(), 0) } != 0 {
        let error = io::Error::last_os_error();
        if is_not_found(&error) {
            return Ok(());
        }
        return Err(io_error(context())(error));
    }
    secrets.sync_all().map_err(io_error(context()))
}

/// `Ok(None)` when missing; `Ok(Some(None))` when larger than `max`. A symlink or anything but a
/// regular file is unsafe; `O_NONBLOCK` keeps a FIFO from blocking the open.
fn read_no_follow(path: &Path, max: usize) -> Result<Option<Option<Secret>>, StoreError> {
    let file = match OpenOptions::new()
        .read(true)
        .custom_flags(no_follow() | libc::O_NONBLOCK)
        .open(path)
    {
        Ok(file) => file,
        Err(error) if is_not_found(&error) => return Ok(None),
        Err(error) if error.raw_os_error() == Some(libc::ELOOP) => {
            return Err(StoreError::Unsafe(format!(
                "{} is a symlink",
                path.display()
            )));
        }
        Err(error) => return Err(io_error(format!("open {}", path.display()))(error)),
    };
    read_regular(file, path, max).map(Some)
}

/// The content of an open regular file, `None` when larger than `max`.
fn read_regular(mut file: File, path: &Path, max: usize) -> Result<Option<Secret>, StoreError> {
    let meta = file
        .metadata()
        .map_err(io_error(format!("stat {}", path.display())))?;
    if !meta.file_type().is_file() {
        return Err(StoreError::Unsafe(format!(
            "{} is not a regular file",
            path.display()
        )));
    }
    if meta.len() > max as u64 {
        return Ok(None);
    }
    let mut bytes = Secret(Vec::with_capacity(meta.len() as usize));
    Read::by_ref(&mut file)
        .take(max as u64 + 1)
        .read_to_end(&mut bytes.0)
        .map_err(io_error(format!("read {}", path.display())))?;
    Ok((bytes.0.len() <= max).then_some(bytes))
}

pub(crate) fn sync_dir(path: &Path) -> Result<(), StoreError> {
    File::open(path)
        .and_then(|dir| dir.sync_all())
        .map_err(io_error(format!("sync {}", path.display())))
}

/// File names in `<S>` other than ours (for tests and diagnostics).
pub fn corrupt_files(dir: &Path) -> Vec<PathBuf> {
    fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| {
            path.file_name()
                .and_then(OsStr::to_str)
                .is_some_and(|name| name.starts_with(&format!("{STATE_FILE}.corrupt-")))
        })
        .collect()
}
