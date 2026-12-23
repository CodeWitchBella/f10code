//! The systemd user unit that starts this gateway, which then runs Node's service launcher fenced
//! as its child (design §9.5). Rendered and written here, never by Node: `f10 service …` on a
//! packaged Linux install execs `f10-gateway service …`, and nothing here ever runs Node code.
//!
//! The unit names a gateway Node can never write: the `.deb`'s root-owned copy, or for the archive
//! `<state>/bin/f10-gateway`, which only the installer (`f10-install.sh`, from a host terminal) and
//! the gateway itself, from a signed release (`update/`), write. The fence hides `<state>` from Node, so an
//! update that swaps that file in place keeps the unit as it is.

use std::ffi::{OsStr, OsString};
use std::fmt;
use std::fs;
use std::io::{self, Write as _};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::process::Command;

use crate::update::release::Version;

/// `BOOT_SERVICE_NAME` (packages/shared/src/distribution.ts) + `.service`.
pub const UNIT_FILE: &str = "f10code.service";
/// Where the `f10code-server` package puts `f10-gateway` and `t3` (root-owned; its AppArmor
/// profile is tied to this path, design §9.4).
pub const DEB_DIR: &str = "/usr/lib/f10code-server";
/// The launcher argument `ExecStart` ends with on an archive install.
const LAUNCHER_ARG: &str = "__service-launcher";
/// The `.deb`'s unit runs the server itself: apt updates it, so there is no runtime for Node's
/// service launcher to pick or trial-update (it would look in `<home>/runtime/versions`).
const SERVE_ARG: &str = "serve";

/// The launcher exits with this after its server child ends, instead of starting the next child
/// on the same link: a link carries one Node, so the gateway restarts the launcher at once (no
/// backoff) on a fresh socketpair, and the launcher picks up from its durable service state.
/// Mirrors `GATEWAY_RELINK_EXIT_CODE` in apps/server/src/serviceLauncher.ts.
pub const RELINK_EXIT_CODE: i32 = 76;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Action {
    Install,
    Uninstall,
    Restart,
    Status,
}

#[derive(Debug, PartialEq, Eq)]
pub struct ServiceError(pub String);

impl fmt::Display for ServiceError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

fn fail<T>(message: impl Into<String>) -> Result<T, ServiceError> {
    Err(ServiceError(message.into()))
}

fn io_fail(step: &str, path: &Path, error: io::Error) -> ServiceError {
    ServiceError(format!("{step} {}: {error}", path.display()))
}

/// Everything the unit names.
#[derive(Debug, PartialEq, Eq)]
pub struct UnitPlan {
    pub gateway: PathBuf,
    pub state: PathBuf,
    pub node_state: PathBuf,
    pub home: PathBuf,
    /// `t3`, run as `t3 <node_arg>`.
    pub launcher: PathBuf,
    /// [`LAUNCHER_ARG`], or [`SERVE_ARG`] for the `.deb`.
    pub node_arg: &'static str,
    pub install_bin_dir: Option<PathBuf>,
}

/// The shell command that installs server `version` with its gateway (`installerCommand` in
/// packages/shared/src/distribution.ts). Node names the version, so only the exact form of an F10
/// release (`X.Y.Z-f10.N`, `X.Y.Z-nightly.YYYYMMDD.N`) enters it; otherwise none is named. `None`
/// when that could bring back a gateway older than this one, whose release is `own`: Node can cause
/// the message that prints this.
pub fn installer_command(version: &str, own: Option<&Version>) -> Option<String> {
    let version_is = Version::parse(version);
    if let Some(own) = own
        && !version_is
            .as_ref()
            .is_some_and(|v| v == own || own.older_than(v))
    {
        return None;
    }
    let pin = if version_is.is_some() {
        format!("T3CODE_VERSION={version} ")
    } else {
        String::new()
    };
    Some(format!(
        "curl -fsSL https://dl.f10code.app/install.sh | {pin}sh"
    ))
}

/// The gateway the unit runs: beside the running one when that is the `.deb`'s, else the copy
/// the installer keeps in `<state>/bin`. Never the running binary otherwise: it may sit in a
/// runtime dir Node writes (`~/.f10/runtime/versions/<V>`).
pub fn unit_gateway(current_exe: &Path, state: &Path) -> PathBuf {
    if current_exe.parent() == Some(Path::new(DEB_DIR)) {
        current_exe.to_owned()
    } else {
        installed_gateway(state)
    }
}

/// `<state>/bin/f10-gateway`: the archive install's gateway (`update/` replaces it in place).
pub fn installed_gateway(state: &Path) -> PathBuf {
    state.join("bin").join("f10-gateway")
}

/// The default state dir: `$T3CODE_HOME/gateway`, else `~/.f10/gateway`.
pub fn default_state(env: impl Fn(&str) -> Option<OsString>) -> Result<PathBuf, ServiceError> {
    let absolute = |name| env(name).map(PathBuf::from).filter(|p| p.is_absolute());
    match (absolute("T3CODE_HOME"), absolute("HOME")) {
        (Some(home), _) => Ok(home.join("gateway")),
        (None, Some(home)) => Ok(home.join(".f10").join("gateway")),
        (None, None) => fail("HOME is not set; pass --state"),
    }
}

/// `$XDG_CONFIG_HOME/systemd/user`, else `~/.config/systemd/user` (as Node's default; the server
/// fence makes this directory read-only to Node).
pub fn unit_dir(env: impl Fn(&str) -> Option<OsString>) -> Result<PathBuf, ServiceError> {
    let absolute = |name| env(name).map(PathBuf::from).filter(|p| p.is_absolute());
    match (absolute("XDG_CONFIG_HOME"), absolute("HOME")) {
        (Some(config), _) => Ok(config.join("systemd").join("user")),
        (None, Some(home)) => Ok(home.join(".config").join("systemd").join("user")),
        (None, None) => fail("HOME is not set"),
    }
}

/// Checks the `install` inputs and derives the rest: `<home>` is the state dir's parent, Node's
/// state is `<home>/userdata` (Node's `deriveServerPaths`).
pub fn plan(
    gateway: PathBuf,
    state: &Path,
    command: &[OsString],
    install_bin_dir: Option<OsString>,
) -> Result<UnitPlan, ServiceError> {
    let deb_t3 = Path::new(DEB_DIR).join("t3");
    let deb = gateway.parent() == Some(Path::new(DEB_DIR));
    let (launcher, node_arg) = match command {
        [t3, arg] if deb && arg == SERVE_ARG && Path::new(t3) == deb_t3 => (deb_t3, SERVE_ARG),
        [launcher, arg] if !deb && arg == LAUNCHER_ARG && Path::new(launcher).is_absolute() => {
            (PathBuf::from(launcher), LAUNCHER_ARG)
        }
        _ if deb => {
            return fail(format!(
                "the package's service takes `-- {} {SERVE_ARG}`",
                deb_t3.display()
            ));
        }
        _ => {
            return fail(format!(
                "service install takes `-- /ABSOLUTE/t3 {LAUNCHER_ARG}`"
            ));
        }
    };
    if !state.is_absolute() || state.file_name() != Some(OsStr::new("gateway")) {
        return fail(format!(
            "--state must be an absolute directory named `gateway` in F10's home, not {}",
            state.display()
        ));
    }
    let Some(home) = state.parent() else {
        return fail("--state has no parent directory");
    };
    let node_state = home.join("userdata");
    let plan = UnitPlan {
        gateway,
        state: state.to_owned(),
        home: home.to_owned(),
        node_state,
        launcher,
        node_arg,
        install_bin_dir: install_bin_dir
            .map(PathBuf::from)
            .filter(|dir| dir.is_absolute()),
    };
    for path in [&plan.gateway, &plan.state, &plan.node_state, &plan.launcher]
        .into_iter()
        .chain(plan.install_bin_dir.as_ref())
    {
        if !systemd_safe(path) {
            return fail(format!(
                "systemd cannot start a service from {} (a quote, backslash or control character)",
                path.display()
            ));
        }
    }
    Ok(plan)
}

/// [`plan`] for `install`: the state dir created (the `.deb` installs no `~/.f10/gateway`) and
/// resolved (the unit names the real path, since `run` refuses a `--state` through a symlink,
/// S14 review F5), and the gateway it names installed.
pub fn install_plan(
    exe: &Path,
    state: &Path,
    command: &[OsString],
    install_bin_dir: Option<OsString>,
) -> Result<UnitPlan, ServiceError> {
    if let Some(parent) = state.parent() {
        fs::create_dir_all(parent).map_err(|e| io_fail("creating", parent, e))?;
    }
    crate::fence::private_dir(state).map_err(ServiceError)?;
    let state = fs::canonicalize(state).map_err(|e| io_fail("resolving", state, e))?;
    let gateway = unit_gateway(exe, &state);
    match fs::metadata(&gateway) {
        Ok(meta) if meta.is_file() && meta.permissions().mode() & 0o111 != 0 => {}
        _ => {
            return fail(format!(
                "f10-gateway is not installed at {}. Run the F10 installer \
                 (curl -fsSL https://dl.f10code.app/install.sh | sh), then this again.",
                gateway.display()
            ));
        }
    }
    plan(gateway, &state, command, install_bin_dir)
}

/// systemd refuses quotes, backslashes and control characters in an executable even quoted;
/// the same rule for every path keeps quoting to whitespace only.
fn systemd_safe(path: &Path) -> bool {
    let bytes = path.as_os_str().as_bytes();
    std::str::from_utf8(bytes).is_ok()
        && !bytes
            .iter()
            .any(|&b| b < 0x20 || b == 0x7f || matches!(b, b'"' | b'\'' | b'\\'))
}

/// As Node's `quoteSystemdValue`: `%` doubled, quoted when it has whitespace. Only called on
/// [`systemd_safe`] paths.
fn quote(path: &Path) -> String {
    quoted(path.to_string_lossy().replace('%', "%%"))
}

/// As Node's `quoteSystemdExecArgument`: [`quote`] with `$` doubled too, since `ExecStart`
/// expands `$VAR` and `${VAR}` (systemd.service(5)).
fn quote_exec(path: &Path) -> String {
    quoted(path.to_string_lossy().replace('%', "%%").replace('$', "$$"))
}

fn quoted(text: String) -> String {
    if text.chars().any(char::is_whitespace) {
        format!("\"{text}\"")
    } else {
        text
    }
}

/// `ExecStart`'s argv: the gateway runs the launcher (the `.deb`: the server) as Node with the
/// link on fd 8.
pub fn exec_start(plan: &UnitPlan) -> Vec<&Path> {
    vec![
        &plan.gateway,
        Path::new("run"),
        Path::new("--link-fd"),
        Path::new("8"),
        Path::new("--state"),
        &plan.state,
        Path::new("--node-state"),
        &plan.node_state,
        Path::new("--"),
        &plan.launcher,
        Path::new(plan.node_arg),
    ]
}

/// The unit. Node's status, the launcher and `selfUpdate.ts` read `T3CODE_HOME`, the unit env,
/// and `ExecStart` back (apps/server/src/cloud/serviceProtocol.ts).
pub fn render(plan: &UnitPlan) -> String {
    let exec_start: Vec<String> = exec_start(plan).into_iter().map(quote_exec).collect();
    let mut lines = vec![
        "[Unit]".to_owned(),
        "Description=F10 Code server".to_owned(),
        "StartLimitIntervalSec=300".to_owned(),
        "StartLimitBurst=5".to_owned(),
        String::new(),
        "[Service]".to_owned(),
        "Type=simple".to_owned(),
        "WorkingDirectory=%h".to_owned(),
        format!("Environment=T3CODE_HOME={}", quote(&plan.home)),
    ];
    if let Some(dir) = &plan.install_bin_dir {
        lines.push(format!("Environment=T3CODE_INSTALL_BIN_DIR={}", quote(dir)));
    }
    lines.extend([
        format!("Environment=T3_BOOT_SERVICE_UNIT={UNIT_FILE}"),
        format!("ExecStart={}", exec_start.join(" ")),
        // SIGTERM to the gateway, which stops Node, then pasta; systemd SIGKILLs the cgroup after
        // TimeoutStopSec.
        "KillMode=mixed".to_owned(),
        // Past the gateway's SAVE_GRACE; a distribution or admin may default to less.
        "TimeoutStopSec=45".to_owned(),
        // Agents share this cgroup; OOMPolicy=stop would stop the unit when one is OOM-killed.
        "OOMPolicy=continue".to_owned(),
        "Restart=always".to_owned(),
        "RestartSec=5".to_owned(),
        "CPUWeight=1000".to_owned(),
        "IOWeight=1000".to_owned(),
        "MemoryLow=1536M".to_owned(),
        "OOMScoreAdjust=100".to_owned(),
        // Never a file under `<home>`: systemd opens it outside the fence and follows a symlink
        // Node may have put there.
        "StandardOutput=journal".to_owned(),
        "StandardError=journal".to_owned(),
        String::new(),
        "[Install]".to_owned(),
        "WantedBy=default.target".to_owned(),
        String::new(),
    ]);
    lines.join("\n")
}

/// Writes `contents` to `path` through a synced temp file and a rename, so a crash leaves the
/// old unit or the new one.
fn write_atomically(path: &Path, contents: &str) -> Result<(), ServiceError> {
    let dir = path.parent().unwrap_or(Path::new("/"));
    fs::create_dir_all(dir).map_err(|e| io_fail("creating", dir, e))?;
    let temp = dir.join(format!(".{UNIT_FILE}.{}", std::process::id()));
    let result = (|| {
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW)
            .open(&temp)?;
        file.write_all(contents.as_bytes())?;
        file.sync_all()?;
        fs::rename(&temp, path)?;
        fs::File::open(dir)?.sync_all()
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temp);
    }
    result.map_err(|e| io_fail("writing", path, e))
}

/// `systemctl --user ARGS`; without a login session nothing sets `XDG_RUNTIME_DIR`, so `--user`
/// could not find the user manager.
fn systemctl(args: &[&str]) -> Result<std::process::Output, ServiceError> {
    let mut command = Command::new("systemctl");
    command.arg("--user").args(args);
    if std::env::var_os("XDG_RUNTIME_DIR").is_none() {
        // SAFETY: getuid has no preconditions and cannot fail.
        command.env(
            "XDG_RUNTIME_DIR",
            format!("/run/user/{}", unsafe { libc::getuid() }),
        );
    }
    command
        .output()
        .map_err(|e| ServiceError(format!("could not run systemctl: {e}")))
}

fn systemctl_ok(step: &str, args: &[&str]) -> Result<(), ServiceError> {
    let out = systemctl(args)?;
    if out.status.success() {
        return Ok(());
    }
    fail(format!(
        "{step} failed ({}): {}",
        out.status,
        String::from_utf8_lossy(&out.stderr).trim()
    ))
}

fn require_user() -> Result<(), ServiceError> {
    // SAFETY: geteuid has no preconditions and cannot fail.
    if unsafe { libc::geteuid() } == 0 {
        return fail("the F10 service is per user: run this as your own user, not root");
    }
    Ok(())
}

/// Runs `f10-gateway service <action>`; `command` is install's `-- T3 __service-launcher` (the
/// `.deb`: `-- /usr/lib/f10code-server/t3 serve`).
pub fn run(
    action: Action,
    state: Option<PathBuf>,
    command: &[OsString],
) -> Result<String, ServiceError> {
    require_user()?;
    let env = |name: &str| std::env::var_os(name);
    let state = match state {
        Some(state) => state,
        None => default_state(env)?,
    };
    let unit_path = unit_dir(env)?.join(UNIT_FILE);
    match action {
        Action::Install => {
            let exe = std::env::current_exe()
                .and_then(fs::canonicalize)
                .map_err(|e| ServiceError(format!("could not find this executable: {e}")))?;
            let plan = install_plan(&exe, &state, command, env("T3CODE_INSTALL_BIN_DIR"))?;
            write_atomically(&unit_path, &render(&plan))?;
            systemctl_ok("reloading systemd user units", &["daemon-reload"])?;
            systemctl_ok("enabling the service", &["enable", UNIT_FILE])?;
            Ok(format!("Installed {}\n", unit_path.display()))
        }
        Action::Restart => {
            // Once StartLimitBurst trips, systemd refuses every start until this clears.
            let _ = systemctl(&["reset-failed", UNIT_FILE]);
            systemctl_ok("restarting the service", &["restart", UNIT_FILE])?;
            Ok(String::new())
        }
        Action::Uninstall => {
            if !unit_path.exists() {
                return Ok("The F10 service is not installed.\n".to_owned());
            }
            systemctl_ok("stopping the service", &["disable", "--now", UNIT_FILE])?;
            fs::remove_file(&unit_path).map_err(|e| io_fail("removing", &unit_path, e))?;
            systemctl_ok("reloading systemd user units", &["daemon-reload"])?;
            Ok(format!("Removed {}\n", unit_path.display()))
        }
        Action::Status => {
            if !unit_path.exists() {
                return Ok(format!("not installed ({})\n", unit_path.display()));
            }
            let active = systemctl(&["is-active", UNIT_FILE])?;
            let mut out = format!(
                "installed ({}), {}\n",
                unit_path.display(),
                String::from_utf8_lossy(&active.stdout).trim()
            );
            out.push_str(&linked_warning(&crate::fence::linked_unit_dirs(&env)));
            Ok(out)
        }
    }
}

/// S14 review F5: a symlink in the way to a systemd unit dir lives in a directory Node writes.
fn linked_warning(links: &[PathBuf]) -> String {
    links
        .iter()
        .map(|link| {
            format!(
                "warning: {} is a symbolic link; the fence can't keep Node from swapping it and \
                 planting a systemd unit. Replace it with a real directory.\n",
                link.display()
            )
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn os(args: &[&str]) -> Vec<OsString> {
        args.iter().map(OsString::from).collect()
    }

    fn sample(home: &str) -> UnitPlan {
        let state = Path::new(home).join("gateway");
        plan(
            installed_gateway(&state),
            &state,
            &os(&[&format!("{home}/runtime/versions/1.2.3/t3"), LAUNCHER_ARG]),
            None,
        )
        .unwrap()
    }

    #[test]
    fn installer_command_names_only_a_release_version() {
        for v in ["0.1.16-f10.900", "0.1.16-nightly.20261222.655"] {
            assert_eq!(
                installer_command(v, None),
                Some(format!(
                    "curl -fsSL https://dl.f10code.app/install.sh | T3CODE_VERSION={v} sh"
                ))
            );
        }
        for v in [
            "0",
            "0.1.16",
            "0.1.16-f10.900; reboot",
            "0.1.16-f10.$(reboot)",
            "0.1.16-f10.900\n",
            "0.1.16-nightly.2026.655",
        ] {
            assert_eq!(
                installer_command(v, None).as_deref(),
                Some("curl -fsSL https://dl.f10code.app/install.sh | sh")
            );
        }
        // The server names the version: it must not talk the user into an older gateway.
        let own = Version::parse("0.1.17-f10.900");
        let command = |version| installer_command(version, own.as_ref());
        // A nightly of the same X.Y.Z can't be compared, and the newest release can be older too.
        for v in ["0.1.17-f10.899", "0.1.17-nightly.20261222.950", "0"] {
            assert_eq!(command(v), None);
        }
        for v in ["0.1.17-f10.900", "0.1.18-nightly.20261222.950"] {
            assert!(command(v).unwrap().contains(v));
        }
    }

    #[test]
    fn archive_unit_runs_the_installed_gateway_never_a_runtime_copy() {
        let state = Path::new("/home/u/.f10/gateway");
        let runtime = Path::new("/home/u/.f10/runtime/versions/1.2.3/f10-gateway");
        assert_eq!(
            unit_gateway(runtime, state),
            Path::new("/home/u/.f10/gateway/bin/f10-gateway")
        );
        let deb = Path::new("/usr/lib/f10code-server/f10-gateway");
        assert_eq!(unit_gateway(deb, state), deb);
        // Only the package dir itself: a lookalike under it is an archive install.
        let nested = Path::new("/usr/lib/f10code-server/x/f10-gateway");
        assert_eq!(unit_gateway(nested, state), installed_gateway(state));
    }

    #[test]
    fn renders_the_gateway_exec_start_and_what_node_reads_back() {
        let unit = render(&sample("/home/u/.f10"));
        assert!(unit.contains(
            "\nExecStart=/home/u/.f10/gateway/bin/f10-gateway run --link-fd 8 \
             --state /home/u/.f10/gateway --node-state /home/u/.f10/userdata \
             -- /home/u/.f10/runtime/versions/1.2.3/t3 __service-launcher\n"
        ));
        assert!(unit.contains("\nEnvironment=T3CODE_HOME=/home/u/.f10\n"));
        assert!(unit.contains("\nEnvironment=T3_BOOT_SERVICE_UNIT=f10code.service\n"));
        // Any path outside ExecStart would be opened by systemd, not by the fenced Node.
        assert!(unit.contains("\nStandardOutput=journal\nStandardError=journal\n"));
        assert!(!unit.contains("append:"));
        assert!(unit.contains("\nKillMode=mixed\n"));
        assert!(unit.contains("\nTimeoutStopSec=45\n"));
    }

    #[test]
    fn deb_unit_runs_the_packaged_server_without_the_launcher() {
        let state = Path::new("/home/u/.f10/gateway");
        let gateway = Path::new(DEB_DIR).join("f10-gateway");
        let plan = |command: &[&str]| plan(gateway.clone(), state, &os(command), None);
        let unit = render(&plan(&["/usr/lib/f10code-server/t3", SERVE_ARG]).unwrap());
        assert!(unit.contains(
            "\nExecStart=/usr/lib/f10code-server/f10-gateway run --link-fd 8 \
             --state /home/u/.f10/gateway --node-state /home/u/.f10/userdata \
             -- /usr/lib/f10code-server/t3 serve\n"
        ));
        for command in [
            &["/usr/lib/f10code-server/t3", LAUNCHER_ARG][..],
            &["/home/u/.f10/runtime/versions/1.2.3/t3", SERVE_ARG],
            &["/usr/lib/f10code-server/t3", SERVE_ARG, "--extra"],
        ] {
            assert!(plan(command).is_err(), "{command:?}");
        }
    }

    #[test]
    fn quotes_whitespace_and_doubles_percent() {
        let unit = render(&sample("/home/u/my f10%"));
        assert!(
            unit.contains("\nEnvironment=T3CODE_HOME=\"/home/u/my f10%%\"\n"),
            "{unit}"
        );
        assert!(unit.contains("ExecStart=\"/home/u/my f10%%/gateway/bin/f10-gateway\" run"));
    }

    #[test]
    fn doubles_dollar_in_exec_start_only() {
        let unit = render(&sample("/home/a$b"));
        assert!(
            unit.contains("\nEnvironment=T3CODE_HOME=/home/a$b\n"),
            "{unit}"
        );
        assert!(
            unit.contains("\nExecStart=/home/a$$b/gateway/bin/f10-gateway run --link-fd 8 --state /home/a$$b/gateway "),
            "{unit}"
        );
    }

    #[test]
    fn refuses_what_systemd_cannot_run() {
        let state = Path::new("/home/u/.f10/gateway");
        let gateway = installed_gateway(state);
        let install =
            |state: &Path, command: &[&str]| plan(gateway.clone(), state, &os(command), None);
        let t3 = "/home/u/.f10/runtime/versions/1.2.3/t3";
        assert!(install(state, &[t3, LAUNCHER_ARG]).is_ok());
        for command in [
            &[t3][..],
            &[t3, "serve"],
            &[t3, LAUNCHER_ARG, "--extra"],
            &["t3", LAUNCHER_ARG],
            &["/a\"b/t3", LAUNCHER_ARG],
            &["/a\nb/t3", LAUNCHER_ARG],
        ] {
            assert!(install(state, command).is_err(), "{command:?}");
        }
        for state in [
            "relative/gateway",
            "/home/u/.f10/elsewhere",
            "/home/u/.f\\10/gateway",
        ] {
            assert!(
                install(Path::new(state), &[t3, LAUNCHER_ARG]).is_err(),
                "{state}"
            );
        }
    }

    #[test]
    fn defaults_follow_the_environment() {
        let env = |pairs: &'static [(&'static str, &'static str)]| {
            move |name: &str| {
                pairs
                    .iter()
                    .find(|(key, _)| *key == name)
                    .map(|(_, value)| OsString::from(value))
            }
        };
        assert_eq!(
            default_state(env(&[("HOME", "/home/u")])),
            Ok(PathBuf::from("/home/u/.f10/gateway"))
        );
        assert_eq!(
            default_state(env(&[("HOME", "/home/u"), ("T3CODE_HOME", "/srv/f10")])),
            Ok(PathBuf::from("/srv/f10/gateway"))
        );
        assert_eq!(
            unit_dir(env(&[("HOME", "/home/u"), ("XDG_CONFIG_HOME", "relative")])),
            Ok(PathBuf::from("/home/u/.config/systemd/user"))
        );
        assert_eq!(
            unit_dir(env(&[("HOME", "/home/u"), ("XDG_CONFIG_HOME", "/cfg")])),
            Ok(PathBuf::from("/cfg/systemd/user"))
        );
    }

    /// S14 review F5: `~/.f10` behind a symlink; the unit names the real state dir, which
    /// `run` accepts.
    #[test]
    fn install_names_the_resolved_state_dir() {
        let base = std::env::temp_dir().join(format!("f10-gateway-linked-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let real = base.join("data/f10");
        fs::create_dir_all(real.join("gateway/bin")).unwrap();
        let gateway = real.join("gateway/bin/f10-gateway");
        fs::write(&gateway, "").unwrap();
        fs::set_permissions(&gateway, fs::Permissions::from_mode(0o755)).unwrap();
        std::os::unix::fs::symlink(&real, base.join(".f10")).unwrap();
        let linked = base.join(".f10/gateway");
        let t3 = "/opt/t3";
        let plan = install_plan(
            Path::new("/somewhere/f10-gateway"),
            &linked,
            &os(&[t3, LAUNCHER_ARG]),
            None,
        )
        .unwrap();
        let real = fs::canonicalize(&real).unwrap();
        assert_eq!(plan.state, real.join("gateway"));
        assert_eq!(plan.gateway, real.join("gateway/bin/f10-gateway"));
        assert_eq!(plan.node_state, real.join("userdata"));
        assert!(crate::fence::check_state_path(&plan.state).is_ok());
        let refused = crate::fence::check_state_path(&linked).unwrap_err();
        assert!(refused.contains("symbolic link"), "{refused}");
        fs::remove_dir_all(&base).unwrap();
    }

    /// S17 review F3: after `apt install f10code-server` no `~/.f10/gateway` exists yet.
    #[test]
    fn install_creates_a_missing_state_dir_and_refuses_a_linked_one() {
        let base = std::env::temp_dir().join(format!("f10-gateway-fresh-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let deb_gateway = Path::new(DEB_DIR).join("f10-gateway");
        let command = os(&[&format!("{DEB_DIR}/t3"), SERVE_ARG]);
        let state = base.join("home/.f10/gateway");
        // Fails later on the missing `.deb` gateway, after the state dir step.
        let error = install_plan(&deb_gateway, &state, &command, None).unwrap_err();
        assert!(error.0.contains("is not installed"), "{error}");
        let meta = fs::symlink_metadata(&state).unwrap();
        assert!(meta.is_dir());
        assert_eq!(meta.permissions().mode() & 0o777, 0o700);

        // S17 fixes review N5: one that already exists, readable by others, is made private.
        let loose = base.join("home/.f10/loose");
        fs::create_dir(&loose).unwrap();
        fs::set_permissions(&loose, fs::Permissions::from_mode(0o755)).unwrap();
        let error = install_plan(&deb_gateway, &loose, &command, None).unwrap_err();
        assert!(error.0.contains("is not installed"), "{error}");
        let mode = fs::symlink_metadata(&loose).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o700);

        let elsewhere = base.join("elsewhere");
        fs::create_dir_all(&elsewhere).unwrap();
        let linked = base.join("home/.f10/linked");
        std::os::unix::fs::symlink(&elsewhere, &linked).unwrap();
        let error = install_plan(&deb_gateway, &linked, &command, None).unwrap_err();
        assert!(error.0.contains("not a directory of ours"), "{error}");
        fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn writes_the_unit_atomically() {
        let dir = std::env::temp_dir().join(format!("f10-gateway-unit-{}", std::process::id()));
        let path = dir.join("systemd/user").join(UNIT_FILE);
        write_atomically(&path, "one").unwrap();
        write_atomically(&path, "two").unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), "two");
        assert_eq!(
            fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600
        );
        assert_eq!(fs::read_dir(path.parent().unwrap()).unwrap().count(), 1);
        fs::remove_dir_all(dir).unwrap();
    }
}
