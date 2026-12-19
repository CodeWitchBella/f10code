//! The state directory `<S>` and `<S>/gateway.json` on disk (design §4.1, §4.2 with DECISIONS
//! round 5): `0700` dir owned by us, single instance (`flock` on `<S>/lock`), atomic `0600`
//! writes, `O_NOFOLLOW` reads, a corrupt file moved aside for a fresh start, and the one-time
//! import of the environment keys from Node's key file (deleted once the state is durable).

use std::ffi::OsStr;
use std::fs::{self, DirBuilder, File, OpenOptions};
use std::io::{self, Read, Write};
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt};
use std::os::unix::io::AsRawFd;
use std::path::{Path, PathBuf};

use super::{Imported, State, StateData};
use crate::signaling::keys::{EnvironmentKeys, PrivateKeyJwks};

pub const STATE_FILE: &str = "gateway.json";
const TEMP_FILE: &str = "gateway.json.tmp";
const LOCK_FILE: &str = "lock";
/// Node's environment keys (`RtcPrivateKeyJwks` JSON in its secret store), relative to `<N>`.
pub const NODE_KEY_FILE: &str = "secrets/rtc-environment-p384-keys.bin";
const MAX_STATE_BYTES: u64 = 8 << 20;
const MAX_KEY_FILE_BYTES: u64 = 64 << 10;

#[derive(Debug)]
pub enum StoreError {
    /// Another gateway holds this state directory.
    AlreadyRunning,
    /// The directory or file is not what we created (owner, mode, symlink, file type).
    Unsafe(String),
    Io(String, io::Error),
}

impl std::fmt::Display for StoreError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::AlreadyRunning => f.write_str("another f10-gateway uses this state directory"),
            Self::Unsafe(reason) => write!(f, "refusing the gateway state: {reason}"),
            Self::Io(context, error) => write!(f, "{context}: {error}"),
        }
    }
}

impl std::error::Error for StoreError {}

fn io_error(context: impl Into<String>) -> impl FnOnce(io::Error) -> StoreError {
    let context = context.into();
    move |error| StoreError::Io(context, error)
}

pub enum Loaded {
    State(Box<State>),
    /// No state file: first start (design §4.2).
    Missing,
    /// The file was unreadable as a state and was moved to `moved_to`; start fresh.
    Reset {
        moved_to: PathBuf,
    },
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

    /// Reads `gateway.json`. A file that doesn't decode or check out is moved to
    /// `gateway.json.corrupt-<now_ms>`; a symlink or non-regular file is refused instead.
    pub fn load(&self, now_ms: u64) -> Result<Loaded, StoreError> {
        let path = self.path.join(STATE_FILE);
        let Some(bytes) = read_no_follow(&path, MAX_STATE_BYTES)? else {
            return Ok(Loaded::Missing);
        };
        let state = bytes
            .as_deref()
            .and_then(|bytes| serde_json::from_slice::<StateData>(bytes).ok())
            .and_then(|data| State::from_data(data).ok());
        match state {
            Some(state) => Ok(Loaded::State(Box::new(state))),
            None => {
                let moved_to = self.path.join(format!("{STATE_FILE}.corrupt-{now_ms}"));
                fs::rename(&path, &moved_to).map_err(io_error("move the corrupt state aside"))?;
                sync_dir(&self.path)?;
                Ok(Loaded::Reset { moved_to })
            }
        }
    }

    /// `gateway.json.tmp` (`O_CREAT|O_EXCL|O_NOFOLLOW`, `0600`), fsync, rename, fsync the dir.
    pub fn write(&self, state: &State) -> Result<(), StoreError> {
        let mut json = serde_json::to_vec_pretty(&state.data)
            .map_err(|error| StoreError::Io("encode the state".into(), io::Error::other(error)))?;
        json.push(b'\n');
        let temp = self.path.join(TEMP_FILE);
        match fs::remove_file(&temp) {
            Ok(()) => {}
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(io_error("remove a stale temporary state")(error)),
        }
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .custom_flags(no_follow())
            .open(&temp)
            .map_err(io_error("create the temporary state"))?;
        file.write_all(&json)
            .and_then(|()| file.sync_all())
            .map_err(io_error("write the temporary state"))?;
        drop(file);
        fs::rename(&temp, self.path.join(STATE_FILE)).map_err(io_error("replace the state"))?;
        sync_dir(&self.path)
    }

    /// First start (no state file, or one just moved aside): the environment keys from Node's key
    /// file when it holds a valid pair (`d·G` checked), else fresh ones. Settings and devices are
    /// not imported. Node's key file is deleted once the new state is durable, so a downgraded
    /// Node regenerates keys and fails closed instead of reviving devices the gateway never knew.
    pub fn first_start(
        &self,
        node_state: &Path,
        environment_id: &str,
        reset_at: Option<u64>,
        now_ms: u64,
    ) -> Result<State, StoreError> {
        let key_path = node_state.join(NODE_KEY_FILE);
        let node_keys = read_no_follow(&key_path, MAX_KEY_FILE_BYTES).unwrap_or(None);
        let imported = node_keys
            .as_ref()
            .and_then(Option::as_deref)
            .and_then(|bytes| serde_json::from_slice::<PrivateKeyJwks>(bytes).ok())
            .and_then(|jwks| EnvironmentKeys::from_jwks(&jwks).ok());
        let (keys, imported) = match imported {
            Some(keys) => (
                keys,
                Some(Imported {
                    keys_from: key_path.display().to_string(),
                    at: now_ms,
                }),
            ),
            None => (
                EnvironmentKeys::generate().map_err(|_| {
                    StoreError::Io("generate keys".into(), io::Error::other("crypto"))
                })?,
                None,
            ),
        };
        let state = State::new(environment_id, keys, imported, reset_at)
            .map_err(|_| StoreError::Unsafe("an empty environment id".into()))?;
        self.write(&state)?;
        if node_keys.is_some() {
            match fs::remove_file(&key_path) {
                Ok(()) => {}
                Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                Err(error) => return Err(io_error("delete Node's key file")(error)),
            }
            if let Some(parent) = key_path.parent() {
                sync_dir(parent)?;
            }
        }
        Ok(state)
    }
}

/// `Ok(None)` when missing; `Ok(Some(None))` when present but not a readable regular file of at
/// most `max` bytes (treated as corrupt); a symlink is unsafe.
fn read_no_follow(path: &Path, max: u64) -> Result<Option<Option<Vec<u8>>>, StoreError> {
    let mut file = match OpenOptions::new()
        .read(true)
        .custom_flags(no_follow())
        .open(path)
    {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) if error.raw_os_error() == Some(libc::ELOOP) => {
            return Err(StoreError::Unsafe(format!(
                "{} is a symlink",
                path.display()
            )));
        }
        Err(error) => return Err(io_error(format!("open {}", path.display()))(error)),
    };
    let meta = file
        .metadata()
        .map_err(io_error(format!("stat {}", path.display())))?;
    if !meta.file_type().is_file() {
        return Err(StoreError::Unsafe(format!(
            "{} is not a regular file",
            path.display()
        )));
    }
    if meta.len() > max {
        return Ok(Some(None));
    }
    let mut bytes = Vec::with_capacity(meta.len() as usize);
    Read::by_ref(&mut file)
        .take(max + 1)
        .read_to_end(&mut bytes)
        .map_err(io_error(format!("read {}", path.display())))?;
    Ok(Some((bytes.len() as u64 <= max).then_some(bytes)))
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
