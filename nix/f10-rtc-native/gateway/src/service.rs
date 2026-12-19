//! The systemd user unit: install, uninstall, status (design §9.5).
//!
//! The unit is rendered in one place, Node's `t3 service` (`apps/server/src/cloud/bootService.ts`),
//! which names this gateway in `ExecStart` on packaged Linux and also owns the runtime, the
//! service state and their locks. These subcommands run that from the host terminal with the
//! T3 home this gateway's state belongs to (`<home>/gateway`). Inside the fence the unit
//! directory is read-only to Node, and Node refuses an install from inside the service.

use std::ffi::OsString;
use std::io;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::Command;

/// The `t3 service` subcommand a `f10-gateway service` subcommand maps to.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Action {
    Install,
    Uninstall,
    Status,
}

impl Action {
    fn as_str(self) -> &'static str {
        match self {
            Action::Install => "install",
            Action::Uninstall => "uninstall",
            Action::Status => "status",
        }
    }
}

/// The T3 home a gateway state directory belongs to: state is `<home>/gateway`.
pub fn home_of(state: &Path) -> Option<&Path> {
    if state.file_name()? != "gateway" {
        return None;
    }
    state.parent()
}

/// `t3 service <action> --base-dir <home>`, as argv after the program.
pub fn node_service_args(action: Action, home: &Path) -> Vec<OsString> {
    vec![
        "service".into(),
        action.as_str().into(),
        "--base-dir".into(),
        home.as_os_str().to_owned(),
    ]
}

/// The server executable: the install command's first word, else the `t3` beside this gateway.
pub fn server_executable(install_command: &[String], gateway: &Path) -> Option<PathBuf> {
    match install_command.first() {
        Some(program) => Some(PathBuf::from(program)),
        None => Some(gateway.parent()?.join("t3")),
    }
}

/// Replaces this process with `t3 service <action>`; returns only on failure.
pub fn exec(action: Action, state: &Path, install_command: &[String]) -> io::Error {
    let Some(home) = home_of(state) else {
        return io::Error::new(
            io::ErrorKind::InvalidInput,
            "the service needs a state directory named `gateway` inside the T3 home",
        );
    };
    let gateway = match std::env::current_exe() {
        Ok(path) => path,
        Err(error) => return error,
    };
    let Some(server) = server_executable(install_command, &gateway) else {
        return io::Error::new(io::ErrorKind::NotFound, "no t3 beside f10-gateway");
    };
    Command::new(server)
        .args(node_service_args(action, home))
        .exec()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_to_node_service_for_the_state_home() {
        let state = Path::new("/home/u/.f10/gateway");
        assert_eq!(home_of(state), Some(Path::new("/home/u/.f10")));
        assert_eq!(
            node_service_args(Action::Install, home_of(state).unwrap()),
            ["service", "install", "--base-dir", "/home/u/.f10"].map(OsString::from)
        );
    }

    #[test]
    fn refuses_a_state_dir_outside_a_home() {
        assert_eq!(home_of(Path::new("/var/lib/elsewhere")), None);
        assert_eq!(home_of(Path::new("/")), None);
    }

    #[test]
    fn runs_the_install_commands_server_else_the_sibling() {
        let gateway = Path::new("/home/u/.f10/runtime/versions/1.2.3/f10-gateway");
        assert_eq!(
            server_executable(&["/v/t3".into(), "__service-launcher".into()], gateway),
            Some(PathBuf::from("/v/t3"))
        );
        assert_eq!(
            server_executable(&[], gateway),
            Some(PathBuf::from("/home/u/.f10/runtime/versions/1.2.3/t3"))
        );
    }
}
