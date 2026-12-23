//! How the gateway becomes another program in place: same PID, same arguments. A foreground
//! `f10 serve` has nothing that would start it again, and systemd counts neither a restart nor a
//! failure this way.

use std::ffi::OsString;
use std::io;
use std::os::unix::process::CommandExt as _;
use std::path::Path;
use std::process::Command;
use std::time::Duration;

use super::output::log;
use super::supervisor::set_nofile;
use crate::update::record::Updates;

/// Why [`super::event_loop::Gateway::run`] returned.
pub enum Stopped {
    Exit,
    /// Node is stopped and the state is saved: continue as [`Updates::program`].
    TakenOver(Updates),
}

/// What the gateway changed about its own process, to put back before another one takes over.
pub(super) struct Inherited {
    pub nofile_soft: Option<libc::rlim_t>,
    pub sigttou: libc::sighandler_t,
}

/// Runs `program` in this process with the arguments it was started with. Returns only a failure.
/// Every descriptor but stdio is close-on-exec, so the state lock is released with them.
pub(super) fn exec(program: &Path, inherited: &Inherited) -> io::Error {
    if let Some(soft) = inherited.nofile_soft {
        set_nofile(soft);
    }
    // Handled signals go back to their default by themselves, ignored ones don't.
    // SAFETY: puts back the disposition this process started with.
    unsafe { libc::signal(libc::SIGTTOU, inherited.sigttou) };
    let mut args = std::env::args_os();
    let name = args.next().unwrap_or_else(|| program.into());
    let args: Vec<OsString> = args.collect();
    // A child being spawned holds a copy of every descriptor until its own exec, and a program
    // still open for writing can't run.
    for _ in 0..50 {
        let error = Command::new(program).arg0(&name).args(&args).exec();
        if error.raw_os_error() != Some(libc::ETXTBSY) {
            return error;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    log("the program is still open for writing");
    io::Error::from_raw_os_error(libc::ETXTBSY)
}
