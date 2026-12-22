//! The state directory `<S>` and `<S>/gateway.json` on disk (design §4.1, §4.2 with DECISIONS
//! round 5): `0700` dir owned by us, single instance (`flock` on `<S>/lock`), atomic `0600`
//! writes that are read back before they replace the file, `O_NOFOLLOW|O_NONBLOCK` reads, a
//! corrupt file moved aside for a fresh start (a newer gateway's file is refused instead), and the
//! one-time import of the environment keys from Node's key file, deleted once the state is
//! durable and retried at every start until it is gone.

use std::ffi::{CString, OsStr};
use std::fs::{self, DirBuilder, File, OpenOptions};
use std::io::{self, Read, Write};
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt};
use std::os::unix::io::{AsRawFd, FromRawFd};
use std::path::{Path, PathBuf};

use super::{Decoded, Imported, State, Undecodable};
use crate::signaling::keys::{EnvironmentKeys, PrivateKeyJwks, wipe};

pub const STATE_FILE: &str = "gateway.json";
const TEMP_FILE: &str = "gateway.json.tmp";
const LOCK_FILE: &str = "lock";
/// Created once a state was durably written here, never removed by the gateway: a later start
/// without `gateway.json` is a reset, not a first start (S5 review F4).
const STARTED_FILE: &str = "started";
const NODE_SECRETS_DIR: &str = "secrets";
const NODE_KEY_NAME: &str = "rtc-environment-p384-keys.bin";
/// Phase-5 Node's `rtcSignaling.ntfyToken` settings secret (`rtc-signaling-<base64url field>`).
const NODE_NTFY_TOKEN_NAME: &str = "rtc-signaling-bnRmeVRva2Vu.bin";
/// Node's environment keys (`RtcPrivateKeyJwks` JSON in its secret store), relative to `<N>`.
pub const NODE_KEY_FILE: &str = "secrets/rtc-environment-p384-keys.bin";
pub const MAX_STATE_BYTES: usize = 8 << 20;
const MAX_KEY_FILE_BYTES: usize = 64 << 10;

#[derive(Debug)]
pub enum StoreError {
    /// Another gateway holds this state directory.
    AlreadyRunning,
    /// The directory or file is not what we created (owner, mode, symlink, file type, size).
    Unsafe(String),
    /// `gateway.json` came from a newer gateway: refuse to start rather than reset it.
    Newer(String),
    /// A state this gateway would not read back the same (too large, a record failing its check).
    WontWrite(String),
    Io(String, io::Error),
}

impl std::fmt::Display for StoreError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::AlreadyRunning => f.write_str("another f10-gateway uses this state directory"),
            Self::Unsafe(reason) => write!(f, "refusing the gateway state: {reason}"),
            Self::Newer(detail) => write!(
                f,
                "{STATE_FILE} was written by a newer f10-gateway ({detail}); refusing to start \
                 rather than reset it. Run that version again, or move the file aside to start \
                 over (every device then pairs again)"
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
    /// wrote one (no `started` marker, no moved-aside `gateway.json.corrupt-*`). Only this start
    /// may import Node's key file.
    Missing,
    /// Start fresh, with new keys and never Node's key file: the file was not a state (or its
    /// keys failed `d·G`) and was moved to `moved_to`, or it is gone (`None`) after an earlier
    /// gateway wrote one. Node can write its key file, so after the first import any copy there
    /// is Node's.
    Reset { moved_to: Option<PathBuf> },
}

/// Node's key file as read before Node starts (design §4.2): the import happens at first start,
/// after HELLO pins the environment id.
pub enum NodeKeys {
    Missing,
    /// Present; `Some` when it holds a key pair that passes `d·G`. Deleted either way.
    Found(Option<Box<EnvironmentKeys>>),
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
        let meta =
            fs::symlink_metadata(path).map_err(io_error(format!("stat {}", path.display())))?;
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
    /// one over [`MAX_STATE_BYTES`] (never written by us) is refused. A pending delete of Node's
    /// key file is retried first; failing it refuses the start.
    pub fn load(&self, node_state: &Path, now_ms: u64) -> Result<Loaded, StoreError> {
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
            Ok(Decoded { mut state, dropped }) => {
                if state.data.node_key_file_pending {
                    self.finish_key_import(&mut state, node_state)?;
                }
                // States written before the marker existed.
                self.mark_started()?;
                Ok(Loaded::State {
                    state: Box::new(state),
                    dropped,
                })
            }
            Err(Undecodable::Newer(detail)) => Err(StoreError::Newer(detail)),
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
        let temp = self.path.join(TEMP_FILE);
        match fs::remove_file(&temp) {
            Ok(()) => {}
            Err(error) if is_not_found(&error) => {}
            Err(error) => return Err(io_error("remove a stale temporary state")(error)),
        }
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .custom_flags(no_follow())
            .open(&temp)
            .map_err(io_error("create the temporary state"))?;
        file.write_all(&json.0)
            .and_then(|()| file.sync_all())
            .map_err(io_error("write the temporary state"))?;
        drop(file);
        fs::rename(&temp, self.path.join(STATE_FILE)).map_err(io_error("replace the state"))?;
        sync_dir(&self.path)
    }

    /// First start (no state file, or one just moved aside): the environment keys from Node's key
    /// file when it held a valid pair, else fresh ones. Settings and devices are not imported.
    /// Node's key file is deleted once the new state is durable (and, should that fail, at every
    /// later start), so a downgraded Node regenerates keys and fails closed instead of reviving
    /// devices the gateway never knew.
    pub fn first_start(
        &self,
        node_keys: NodeKeys,
        node_state: &Path,
        environment_id: &str,
        reset_at: Option<u64>,
        now_ms: u64,
    ) -> Result<State, StoreError> {
        let found = matches!(node_keys, NodeKeys::Found(_));
        let (keys, imported) = match node_keys {
            NodeKeys::Found(Some(keys)) => (
                *keys,
                Some(Imported {
                    keys_from: node_state.join(NODE_KEY_FILE).display().to_string(),
                    at: now_ms,
                }),
            ),
            _ => (
                EnvironmentKeys::generate().map_err(|_| {
                    StoreError::Io("generate keys".into(), io::Error::other("crypto"))
                })?,
                None,
            ),
        };
        let mut state = State::new(environment_id, keys, imported, reset_at)
            .map_err(|_| StoreError::Unsafe("an empty environment id".into()))?;
        state.data.node_key_file_pending = found;
        self.write(&state)?;
        self.mark_started()?;
        if found {
            self.finish_key_import(&mut state, node_state)?;
        }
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

    fn finish_key_import(&self, state: &mut State, node_state: &Path) -> Result<(), StoreError> {
        delete_node_key_file(node_state)?;
        state.data.node_key_file_pending = false;
        self.write(state)
    }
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

/// Reads Node's key file; run before Node starts. Missing means no import; any other failure to
/// read it (a symlink, a FIFO, permissions) refuses the start rather than silently rotating the
/// keys. Content that doesn't hold a valid key pair gives `Found(None)`: fresh keys, file deleted.
pub fn read_node_keys(node_state: &Path) -> Result<NodeKeys, StoreError> {
    let path = node_state.join(NODE_KEY_FILE);
    let Some(secrets) = open_node_secrets(node_state)? else {
        return Ok(NodeKeys::Missing);
    };
    // O_NONBLOCK: a FIFO would otherwise block the open until a writer shows up.
    let file = match open_at(
        &secrets,
        NODE_KEY_NAME,
        libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_NONBLOCK,
    ) {
        Ok(file) => file,
        Err(error) if is_not_found(&error) => return Ok(NodeKeys::Missing),
        Err(error) if error.raw_os_error() == Some(libc::ELOOP) => {
            return Err(StoreError::Unsafe(format!(
                "{} is a symlink",
                path.display()
            )));
        }
        Err(error) => return Err(io_error(format!("open {}", path.display()))(error)),
    };
    let keys = read_regular(file, &path, MAX_KEY_FILE_BYTES)?.and_then(|bytes| {
        serde_json::from_slice::<PrivateKeyJwks>(&bytes.0)
            .ok()
            .and_then(|jwks| EnvironmentKeys::from_jwks(&jwks).ok())
            .map(Box::new)
    });
    Ok(NodeKeys::Found(keys))
}

/// After a reset: Node's key file is never imported, only deleted (already gone is fine).
pub fn discard_node_keys(node_state: &Path) -> Result<(), StoreError> {
    delete_node_key_file(node_state)
}

/// Unlinks Node's key file (already gone is fine) and syncs its directory.
fn delete_node_key_file(node_state: &Path) -> Result<(), StoreError> {
    delete_node_secret(node_state, NODE_KEY_NAME, "key file")
}

/// Deletes the ntfy token phase-5 Node kept for its own signaling (already gone is fine). The
/// gateway imports none of Node's settings (DECISIONS-phase6 round 5) and Node no longer reads
/// it, so nothing needs it; every start retries, for installs that upgraded before this.
pub fn discard_node_ntfy_token(node_state: &Path) -> Result<(), StoreError> {
    delete_node_secret(node_state, NODE_NTFY_TOKEN_NAME, "old ntfy token")
}

fn delete_node_secret(node_state: &Path, name: &str, what: &str) -> Result<(), StoreError> {
    let path = node_state.join(NODE_SECRETS_DIR).join(name);
    let context = || {
        format!(
            "delete Node's {what} {} (delete it by hand; every start retries)",
            path.display()
        )
    };
    let Some(secrets) = open_node_secrets(node_state)? else {
        return Ok(());
    };
    let name = CString::new(name).map_err(|error| io_error(context())(io::Error::other(error)))?;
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

fn sync_dir(path: &Path) -> Result<(), StoreError> {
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
