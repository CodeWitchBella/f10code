//! Whether the gateway's own program was replaced while it ran. The installer and apt put a new one
//! in place, but the running gateway stays the old one until something starts it again.

use std::ffi::OsStr;
use std::fs::{self, Metadata};
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::path::{Path, PathBuf};

/// The file this process runs, and where it started from. The unit names a place Node can't write
/// (`service.rs`), so Node can't make it look replaced.
pub struct Program {
    path: PathBuf,
    file: (u64, u64),
}

fn id(meta: &Metadata) -> (u64, u64) {
    (meta.dev(), meta.ino())
}

impl Program {
    /// None unless systemd itself started this process: it starts the unit again after an exit,
    /// and anywhere else an exit just ends the server. systemd names the process it started, since
    /// everything below it inherits the environment. None as well if the file is replaced already,
    /// so a gateway that was just started never exits over this.
    pub fn started_by_systemd() -> Option<Self> {
        let started = std::env::var_os("SYSTEMD_EXEC_PID")?;
        if started != *OsStr::new(&std::process::id().to_string()) {
            return None;
        }
        Self::at(&std::env::current_exe().ok()?, Path::new("/proc/self/exe"))
    }

    pub(super) fn at(path: &Path, running: &Path) -> Option<Self> {
        let program = Self {
            path: path.to_owned(),
            // The running program keeps its inode, so no later file can get the same number.
            file: id(&fs::metadata(running).ok()?),
        };
        let current = id(&fs::metadata(path).ok()?) == program.file;
        current.then_some(program)
    }

    /// Another executable is there now. A missing one is not: systemd couldn't start it.
    pub fn replaced(&self) -> bool {
        fs::metadata(&self.path).is_ok_and(|meta| {
            meta.is_file() && meta.permissions().mode() & 0o111 != 0 && id(&meta) != self.file
        })
    }
}
