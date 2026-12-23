//! Fencing Node off from the gateway's state, its own listeners and the gateway's sockets
//! (design §9). Servers refuse to start without the full fence (DECISIONS round 5); Flatpak's
//! Landlock and seccomp profile is its full fence; only `run --dev` runs Node unfenced.
//!
//! Servers, per Node start (§9.2): the gateway forks; the child unshares user, net and mount
//! namespaces, maps the user's own ids, mounts (pins, hidden state, read-only systemd unit dirs
//! and gateway runtime dir, `resolv.conf`) and tells the gateway its PID; a gateway thread attaches pasta to it and says
//! "go"; the child then takes the link on fd 8, closes everything else, restricts itself with
//! the Landlock scopes, drops every capability, re-enters its working directory by path and execs
//! Node.

pub mod flatpak;
pub mod landlock;
pub mod namespaces;
pub mod pasta;
pub mod probe;
mod runtime;
pub mod seccomp;

use std::ffi::CString;
use std::io;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};
use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::thread::JoinHandle;

use namespaces::{IdMaps, RawMount};
use pasta::Pasta;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Level {
    Full,
    Flatpak,
    None,
}

impl Level {
    pub fn as_str(self) -> &'static str {
        match self {
            Level::Full => "full",
            Level::Flatpak => "flatpak",
            Level::None => "none",
        }
    }
}

/// What the gateway was started with that the fence needs.
pub struct Request<'a> {
    pub dev: bool,
    pub state: &'a Path,
    pub node_state: &'a Path,
    pub env: &'a dyn Fn(&str) -> Option<std::ffi::OsString>,
}

struct Server {
    warnings: Vec<String>,
    maps: IdMaps,
    mounts: Vec<RawMount>,
    dns_host: Option<String>,
    pid_file: PathBuf,
    stopper: pasta::Stopper,
    /// Removed when the gateway stops.
    _runtime: runtime::RuntimeDir,
}

struct Sandbox {
    rules: Vec<(PathBuf, flatpak::Grant)>,
    abi: i32,
    warnings: Vec<String>,
    /// Node's `$XDG_RUNTIME_DIR`; None when the sandbox has none, or it couldn't be made.
    node_runtime: Option<PathBuf>,
}

/// Node's own folder in Flatpak's `$XDG_RUNTIME_DIR` (flatpak.rs).
const NODE_RUNTIME_DIR: &str = "f10-node";

/// The host VM broker's socket folder in `$XDG_RUNTIME_DIR/app/<app id>/`: keep it in step with
/// `SOCKET_DIR` in `nix/f10-vm-launch/src/setup.rs`.
const BROKER_DIR: &str = "f10-vm-broker";

/// Where Flatpak mounts the app's shared runtime folder in the sandbox. `$XDG_RUNTIME_DIR/app`
/// is a symlink to it, which the gateway never goes through. On the host the same folder is `$XDG_RUNTIME_DIR/app/<app id>` (`%t`
/// in the broker's socket unit).
const FLATPAK_APP_DIRS: &str = "/run/flatpak/app";

/// Makes the broker's socket folder (`0700`) so its connect rule exists before the broker is
/// installed. Anything there but a plain folder of ours (say a symlink planted by the window)
/// gets no rule; [`flatpak::ruleset`] checks again on every Node start.
fn broker_dir(app_dirs: &Path, info: &str) -> Result<PathBuf, String> {
    let app_id = flatpak::app_id(info).ok_or("/.flatpak-info names no app id")?;
    let dir = app_dirs.join(app_id).join(BROKER_DIR);
    match std::fs::DirBuilder::new().mode(0o700).create(&dir) {
        Err(error) if error.kind() != io::ErrorKind::AlreadyExists => {
            return Err(format!("{}: {error}", dir.display()));
        }
        _ => {}
    }
    flatpak::own_dir(&dir).map_err(|error| format!("{}: {error}", dir.display()))?;
    Ok(dir)
}

enum Kind {
    Server(Arc<Server>),
    Flatpak(Box<Sandbox>),
    None,
}

pub struct Fence {
    kind: Kind,
}

/// What [`Fence::setup`] probes.
struct Host<'a> {
    flatpak: bool,
    landlock_abi: &'a dyn Fn() -> i32,
    server: &'a dyn Fn() -> probe::Probe,
}

/// Steps for the gateway itself, whatever the level: no core dumps, no same-uid
/// `/proc/<gateway>/{mem,environ,root}` or ptrace (r2 §6). No `PR_SET_NO_NEW_PRIVS` here: it is
/// inherited by pasta, and Fedora's SELinux then keeps pasta out of its `pasta_t` confinement
/// (S14, V); Node's child sets it before Landlock.
pub fn harden_gateway() {
    // SAFETY: prctl with integer arguments.
    unsafe { libc::prctl(libc::PR_SET_DUMPABLE, 0) };
}

fn home_of(env: &dyn Fn(&str) -> Option<std::ffi::OsString>) -> Result<PathBuf, String> {
    env("HOME")
        .map(PathBuf::from)
        .filter(|home| home.is_absolute())
        .ok_or_else(|| "HOME is not set to an absolute path".to_owned())
}

fn canonical(path: &Path) -> Result<PathBuf, String> {
    std::fs::canonicalize(path).map_err(|e| format!("{}: {e}", path.display()))
}

/// `$XDG_RUNTIME_DIR`, else `/run/user/<uid>`.
fn runtime_base(env: &dyn Fn(&str) -> Option<std::ffi::OsString>) -> PathBuf {
    match env("XDG_RUNTIME_DIR").map(PathBuf::from) {
        Some(dir) if dir.is_absolute() => dir,
        // SAFETY: getuid has no preconditions.
        _ => PathBuf::from(format!("/run/user/{}", unsafe { libc::getuid() })),
    }
}

/// `dir` exists as a real directory of ours with mode 0700: created if missing, refused if it is
/// a symlink or someone else's.
pub(crate) fn private_dir(dir: &Path) -> Result<(), String> {
    use std::os::unix::fs::MetadataExt;

    let fail = |e: &dyn std::fmt::Display| format!("{}: {e}", dir.display());
    match std::fs::DirBuilder::new().mode(0o700).create(dir) {
        Ok(()) => {}
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
        Err(error) => return Err(fail(&error)),
    }
    let meta = std::fs::symlink_metadata(dir).map_err(|e| fail(&e))?;
    // SAFETY: geteuid has no preconditions.
    if !meta.file_type().is_dir() || meta.uid() != unsafe { libc::geteuid() } {
        return Err(fail(&"not a directory of ours; remove it"));
    }
    if meta.mode() & 0o077 != 0 {
        std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))
            .map_err(|e| fail(&e))?;
    }
    Ok(())
}

/// A fresh file at `path` (whatever was there removed, never followed).
fn write_no_follow(path: &Path, contents: &[u8]) -> io::Result<()> {
    use std::io::Write as _;
    use std::os::unix::fs::OpenOptionsExt;

    match std::fs::remove_file(path) {
        Err(error) if error.kind() != io::ErrorKind::NotFound => return Err(error),
        _ => {}
    }
    std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
        .open(path)?
        .write_all(contents)
}

fn fnv1a(bytes: &[u8]) -> u64 {
    bytes.iter().fold(0xcbf2_9ce4_8422_2325, |hash, b| {
        (hash ^ u64::from(*b)).wrapping_mul(0x0100_0000_01b3)
    })
}

/// A symlink between `home` and a protected path can be swapped by Node (the link lives in a
/// directory Node writes); pins and read-only mounts hold the real directories only. Not
/// refused (dotfile managers link `~/.config`): logged, and shown as a status warning
/// ([`LINKED_WARNING`]).
fn linked_ancestors(home: &Path, path: &Path) -> Vec<PathBuf> {
    namespaces::ancestors_to_pin(home, path)
        .into_iter()
        .chain([path.to_owned()])
        .filter(|dir| {
            dir.symlink_metadata()
                .is_ok_and(|m| m.file_type().is_symlink())
        })
        .collect()
}

/// The status warning for [`linked_ancestors`] (the gateway log names the links).
pub const LINKED_WARNING: &str = "fence_linked_dir";

/// Every directory systemd's user manager reads units and drop-ins from that a user can write
/// (systemd.unit(5)): `~/.config/systemd` whole (`user/`, `user.control/`, `user.conf.d/`), for
/// both `$XDG_CONFIG_HOME` and `~/.config` when they differ (a shell's value may not be the user
/// manager's), the same for `~/.local/share/systemd/user`, and `$XDG_RUNTIME_DIR/systemd`. All
/// read-only to Node (S14 review F4); as named, not resolved.
pub fn systemd_dirs(
    env: &dyn Fn(&str) -> Option<std::ffi::OsString>,
) -> Result<Vec<PathBuf>, String> {
    let home = home_of(env)?;
    let xdg = |name: &str| env(name).map(PathBuf::from).filter(|p| p.is_absolute());
    let mut out = Vec::new();
    for config in [xdg("XDG_CONFIG_HOME"), Some(home.join(".config"))]
        .into_iter()
        .flatten()
    {
        out.push(config.join("systemd"));
    }
    for data in [xdg("XDG_DATA_HOME"), Some(home.join(".local/share"))]
        .into_iter()
        .flatten()
    {
        out.push(data.join("systemd/user"));
    }
    out.push(runtime_base(env).join("systemd"));
    out.dedup();
    Ok(out)
}

/// The links Node could swap to redirect systemd's unit dirs (also for `service status`).
pub fn linked_unit_dirs(env: &dyn Fn(&str) -> Option<std::ffi::OsString>) -> Vec<PathBuf> {
    let (Ok(home), Ok(dirs)) = (home_of(env), systemd_dirs(env)) else {
        return Vec::new();
    };
    let mut out: Vec<PathBuf> = dirs
        .iter()
        .flat_map(|dir| linked_ancestors(&home, dir))
        .collect();
    out.sort();
    out.dedup();
    out
}

/// DECISIONS round 10 (S14 review F5): `--state` must be the resolved path. A symlink in it
/// lives in a directory Node may write, so Node could point the next start at a state it
/// planted; `service install` writes the resolved path.
pub fn check_state_path(state: &Path) -> Result<(), String> {
    let real = resolved(state)?;
    if real != state {
        return Err(format!(
            "--state {} goes through a symbolic link or is relative; pass the real path {}",
            state.display(),
            real.display()
        ));
    }
    Ok(())
}

/// `paths` without any that sits inside another (one read-only mount covers it).
fn outermost(paths: &[PathBuf]) -> Vec<PathBuf> {
    let mut sorted = paths.to_vec();
    sorted.sort_by_key(|p| p.components().count());
    let mut out: Vec<PathBuf> = Vec::new();
    for path in sorted {
        if !out.iter().any(|kept| path.starts_with(kept)) {
            out.push(path);
        }
    }
    out
}

fn server(req: &Request) -> Result<Server, String> {
    let home = canonical(&home_of(req.env)?)?;
    let state = canonical(req.state)?;
    // Decided in the child ([`enter_dir`]), which can't log.
    if std::env::current_dir().is_ok_and(|dir| dir.starts_with(&state)) {
        crate::run::event_loop::log(
            "fence: started inside the gateway's state folder, which Node can't enter: Node starts in /",
        );
    }
    let mut read_only = Vec::new();
    for dir in systemd_dirs(req.env)? {
        std::fs::create_dir_all(&dir).map_err(|e| format!("{}: {e}", dir.display()))?;
        read_only.push(canonical(&dir)?);
    }
    let linked = linked_unit_dirs(req.env);
    for link in &linked {
        crate::run::event_loop::log(format!(
            "fence: {} is a symbolic link; Node could swap it and so plant a systemd unit",
            link.display()
        ));
    }

    // The gateway binary: hidden with the state (`<state>/bin`, the archive), root's (`.deb`), or
    // else bound read-only where it is.
    let exe = std::env::current_exe()
        .and_then(std::fs::canonicalize)
        .map_err(|e| format!("could not find this executable: {e}"))?;
    let exe_dir = exe.parent().unwrap_or(Path::new("/")).to_owned();
    if exe_dir == Path::new(crate::service::DEB_DIR) {
        probe::root_owned(&exe_dir, &["f10-gateway", "t3"])?;
    } else if !exe.starts_with(&state)
        && probe::root_owned(
            &exe_dir,
            &[&exe.file_name().unwrap_or_default().to_string_lossy()],
        )
        .is_err()
    {
        if home.starts_with(&exe_dir) {
            return Err(format!(
                "f10-gateway runs from {}, which holds the home directory; Node can't be kept from \
                 replacing it. Install F10 again (curl -fsSL https://f10code.app/install.sh | sh)",
                exe_dir.display()
            ));
        }
        read_only.push(exe_dir);
    }

    let runtime = canonical(&runtime_base(req.env))?;
    let runtime_dir = runtime::RuntimeDir::claim(&runtime, &state)?;
    let dir = runtime_dir.path().to_owned();
    read_only.push(runtime.join("f10-gateway"));
    let resolv = dir.join("resolv.conf");
    write_no_follow(
        &resolv,
        format!("nameserver {}\n", pasta::DNS_FORWARD).as_bytes(),
    )
    .map_err(|e| format!("{}: {e}", resolv.display()))?;
    let host_resolv = Path::new("/etc/resolv.conf");
    let resolv_bind = host_resolv
        .exists()
        .then(|| (resolv, host_resolv.to_owned()));
    let dns_host = std::fs::read_to_string(host_resolv)
        .ok()
        .and_then(|text| pasta::host_resolver(&text));

    let mounts = namespaces::plan(&home, &[state], &outermost(&read_only), resolv_bind);
    Ok(Server {
        warnings: if linked.is_empty() {
            Vec::new()
        } else {
            vec![LINKED_WARNING.to_owned()]
        },
        maps: IdMaps::current(),
        mounts: namespaces::compile(&mounts).map_err(|e| format!("planning mounts: {e}"))?,
        dns_host,
        pid_file: dir.join("pasta.pid"),
        stopper: pasta::Stopper::for_host(),
        _runtime: runtime_dir,
    })
}

/// `path` with every symlink resolved: the longest existing ancestor canonicalized, the missing
/// rest appended. Landlock rules follow inodes, so the rule set must compare resolved paths
/// (S14 review F2: a `$HOME` behind a symlink otherwise got a rule over the gateway's state).
fn resolved(path: &Path) -> Result<PathBuf, String> {
    let mut rest = Vec::new();
    let mut at = path;
    loop {
        match std::fs::canonicalize(at) {
            Ok(real) => return Ok(rest.iter().rev().fold(real, |acc, name| acc.join(name))),
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                let (Some(parent), Some(name)) = (at.parent(), at.file_name()) else {
                    return Err(format!("{}: {error}", path.display()));
                };
                rest.push(name.to_owned());
                at = parent;
            }
            Err(error) => return Err(format!("{}: {error}", path.display())),
        }
    }
}

/// Makes `dir` under `base` (`0700`), refusing a symlink or someone else's folder on the way.
fn make_own_dir(base: &Path, dir: &Path) -> Result<PathBuf, String> {
    let mut at = base.to_owned();
    for name in dir.components() {
        at.push(name);
        let made = std::fs::DirBuilder::new().mode(0o700).create(&at);
        if let Err(error) = made
            && error.kind() != io::ErrorKind::AlreadyExists
        {
            return Err(format!("{}: {error}", at.display()));
        }
        flatpak::own_dir(&at).map_err(|error| format!("{}: {error}", at.display()))?;
    }
    Ok(at)
}

/// Flatpak's hidden paths: the gateway's state, Electron's user data
/// (`$XDG_CONFIG_HOME/<DESKTOP_USER_DATA_NAME>`), the per-app glibc cache `<app-dir>/.ld.so`, and
/// the user's `~/.ssh/known_hosts`, which the manifest grants for the desktop's SSH pairing only.
/// Of the app's other folders Node gets [`flatpak::OWN_DIRS`] and its base dir. Every input is
/// [`resolved`] first, and the result is checked: no rule may sit on a hidden path or above one.
fn sandbox(req: &Request, abi: i32, info: &str) -> Result<Sandbox, String> {
    let home = resolved(&home_of(req.env)?)?;
    let xdg = |name: &str| {
        (req.env)(name)
            .map(PathBuf::from)
            .filter(|p| p.is_absolute())
            .map(|p| resolved(&p))
            .transpose()
    };
    // Flatpak sets all three; without them the app's folder can't be told from the user's home.
    let app_folder = |name: &str| xdg(name)?.ok_or_else(|| format!("{name} is not set"));
    let config = app_folder("XDG_CONFIG_HOME")?;
    let data = app_folder("XDG_DATA_HOME")?;
    let cache = app_folder("XDG_CACHE_HOME")?;
    let local = home.join(".local");
    let app_dir = config.parent().unwrap_or(&config).to_owned();
    let hidden = vec![
        resolved(req.state)?,
        resolved(&config.join("f10code"))?,
        resolved(&app_dir.join(".ld.so"))?,
        resolved(&home.join(".ssh/known_hosts"))?,
    ];
    let node_base = resolved(req.node_state.parent().unwrap_or(req.node_state))?;
    if let Some(wider) = [&home, &app_dir, &config, &data, &cache, &local]
        .into_iter()
        .find(|dir| dir.starts_with(&node_base))
    {
        return Err(format!(
            "--node-state would give Node {}, which holds {}",
            node_base.display(),
            wider.display()
        ));
    }
    std::fs::create_dir_all(&node_base).map_err(|e| format!("{}: {e}", node_base.display()))?;
    let mut warnings = Vec::new();
    let mut own = vec![(node_base, flatpak::Grant::Write)];
    for (base, dir, grant) in flatpak::OWN_DIRS {
        let base = match base {
            flatpak::Base::Data => &data,
            flatpak::Base::Config => &config,
            flatpak::Base::Cache => &cache,
            flatpak::Base::Local => &local,
        };
        // One that can't be made (a link the user put there, say) costs what uses it, not the start.
        match std::fs::create_dir_all(base)
            .map_err(|e| format!("{}: {e}", base.display()))
            .and_then(|()| make_own_dir(base, Path::new(dir)))
        {
            Ok(dir) => own.push((dir, grant)),
            Err(why) => crate::run::event_loop::log(format!("fence: no access for Node: {why}")),
        }
    }
    let granted = flatpak::granted_filesystems(info, &home)
        .into_iter()
        .map(|(path, write)| Ok((resolved(&path)?, write)))
        .collect::<Result<_, String>>()?;
    let runtime_dir = xdg("XDG_RUNTIME_DIR")?;
    let node_runtime = runtime_dir
        .as_deref()
        .map(|base| make_own_dir(base, Path::new(NODE_RUNTIME_DIR)))
        .transpose()
        .unwrap_or_else(|why| {
            warnings.push(format!("VM threads can't run: {why}"));
            None
        });
    own.extend(
        node_runtime
            .iter()
            .map(|dir| (dir.clone(), flatpak::Grant::Write)),
    );
    // Below Landlock ABI 9 connect isn't restricted (accepted until ABI 9 is required), so Node
    // reaches the broker without the rule and a missing one isn't worth a warning.
    let broker_dir = broker_dir(Path::new(FLATPAK_APP_DIRS), info)
        .map_err(|why| {
            if abi >= 9 {
                warnings.push(format!("VM threads can't reach the host VM broker: {why}"));
            }
        })
        .ok();
    let inputs = flatpak::Inputs {
        own,
        allowlisted: [app_dir, local].into_iter().chain(runtime_dir).collect(),
        granted,
        hidden,
        home,
        broker_dir,
    };
    let rules = flatpak::rules(&inputs, &flatpak::list_dir);
    for (path, _) in &rules {
        let real = resolved(path)?;
        if let Some(hidden) = inputs
            .hidden
            .iter()
            .find(|h| h.starts_with(&real) || real.starts_with(h))
        {
            return Err(format!(
                "the Flatpak fence would give Node {} and with it {}",
                real.display(),
                hidden.display()
            ));
        }
    }
    Ok(Sandbox {
        rules,
        abi,
        warnings,
        node_runtime,
    })
}

/// Debug builds only (compiled out of release): the gateway's integration tests run Node
/// unfenced with this set to `1`, as in the nix sandbox, which has no `/usr/bin/pasta`.
pub const TEST_UNFENCED_ENV: &str = "F10_GATEWAY_TEST_UNFENCED";

fn test_unfenced(env: &dyn Fn(&str) -> Option<std::ffi::OsString>) -> bool {
    cfg!(debug_assertions) && env(TEST_UNFENCED_ENV).is_some_and(|v| v == "1")
}

/// Whether this start is fenced at all (not `--dev`, not the debug-only test hatch).
pub fn enforced(dev: bool, env: &dyn Fn(&str) -> Option<std::ffi::OsString>) -> bool {
    !(dev || test_unfenced(env))
}

impl Fence {
    /// Probes the host and plans the fence, or says why it can't be built.
    pub fn setup(req: &Request) -> Result<Self, String> {
        Self::setup_with(
            req,
            &Host {
                flatpak: probe::in_flatpak(),
                landlock_abi: &probe::landlock_abi,
                server: &probe::probe,
            },
        )
    }

    /// [`Self::setup`] on a given host: any refusal is an `Err`, never [`Level::None`].
    fn setup_with(req: &Request, host: &Host) -> Result<Self, String> {
        if !enforced(req.dev, req.env) {
            return Ok(Self { kind: Kind::None });
        }
        if host.flatpak {
            let abi = (host.landlock_abi)();
            let refusals = probe::flatpak_refusals(abi);
            if !refusals.is_empty() {
                return Err(refusal(&refusals));
            }
            let info = std::fs::read_to_string(probe::FLATPAK_INFO).unwrap_or_default();
            return Ok(Self {
                kind: Kind::Flatpak(Box::new(sandbox(req, abi, &info)?)),
            });
        }
        let refusals = probe::server_refusals(&(host.server)());
        if !refusals.is_empty() {
            return Err(refusal(&refusals));
        }
        Ok(Self {
            kind: Kind::Server(Arc::new(server(req)?)),
        })
    }

    /// No fence (tests, `--dev`).
    pub fn none() -> Self {
        Self { kind: Kind::None }
    }

    /// Status warnings about a fence that is built but has a gap worth knowing about.
    pub fn warnings(&self) -> Vec<String> {
        match &self.kind {
            Kind::Server(server) => server.warnings.clone(),
            Kind::Flatpak(sandbox) => sandbox.warnings.clone(),
            _ => Vec::new(),
        }
    }

    /// Environment Node gets on top of the gateway's: in Flatpak its `TMPDIR` is the sandbox's own
    /// `/tmp`, since the wrapper's (the app's shared runtime dir) is read-only to it, and its
    /// `XDG_RUNTIME_DIR` the one folder it may write in the window's.
    pub fn child_env(&self) -> Vec<(&'static str, &Path)> {
        match &self.kind {
            Kind::Flatpak(sandbox) => std::iter::once(("TMPDIR", Path::new("/tmp")))
                .chain(
                    sandbox
                        .node_runtime
                        .as_deref()
                        .map(|dir| ("XDG_RUNTIME_DIR", dir)),
                )
                .collect(),
            _ => Vec::new(),
        }
    }

    pub fn level(&self) -> Level {
        match self.kind {
            Kind::Server(_) => Level::Full,
            Kind::Flatpak(_) => Level::Flatpak,
            Kind::None => Level::None,
        }
    }

    /// Everything one Node start needs, built before the fork. The child's descriptors are kept
    /// above `reserved` (the link fd and the pass-through fds), so `child_setup`'s `dup2` onto
    /// those can't replace one of them (S14 review F8).
    pub fn prepare(&self, reserved: RawFd) -> io::Result<Prepared> {
        let none = || ChildSteps {
            server: None,
            ready: -1,
            go: -1,
            gateway_ends: [-1, -1],
            ruleset: None,
            bounding: false,
            cwd: None,
            socket_filter: false,
        };
        match &self.kind {
            Kind::None => Ok(Prepared {
                child: none(),
                keep: Vec::new(),
                attach: None,
            }),
            Kind::Flatpak(sandbox) => {
                let ruleset = above(flatpak::ruleset(&sandbox.rules, sandbox.abi)?, reserved)?;
                Ok(Prepared {
                    child: ChildSteps {
                        ruleset: Some(ruleset.as_raw_fd()),
                        socket_filter: true,
                        ..none()
                    },
                    keep: vec![ruleset],
                    attach: None,
                })
            }
            Kind::Server(server) => {
                let ruleset = above(landlock::scopes_ruleset()?, reserved)?;
                let (ready_r, ready_w) = pipe()?;
                let (go_r, go_w) = pipe()?;
                let (ready_w, go_r) = (above(ready_w, reserved)?, above(go_r, reserved)?);
                let dns = server.dns_host.clone();
                let pid_file = server.pid_file.clone();
                let stopper = server.stopper;
                let child = ChildSteps {
                    server: Some(Arc::clone(server)),
                    ready: ready_w.as_raw_fd(),
                    go: go_r.as_raw_fd(),
                    gateway_ends: [ready_r.as_raw_fd(), go_w.as_raw_fd()],
                    ruleset: Some(ruleset.as_raw_fd()),
                    bounding: true,
                    cwd: Some(working_dir()),
                    socket_filter: false,
                };
                let attach = std::thread::Builder::new()
                    .name("fence-pasta".into())
                    .spawn(move || {
                        attach_pasta(ready_r, go_w, dns.as_deref(), &pid_file, stopper)
                    })?;
                Ok(Prepared {
                    child,
                    keep: vec![ruleset, ready_w, go_r],
                    attach: Some(attach),
                })
            }
        }
    }
}

/// The gateway's working directory, `/` when it has no path (deleted, say).
fn working_dir() -> CString {
    std::env::current_dir()
        .ok()
        .and_then(|dir| CString::new(dir.into_os_string().into_encoded_bytes()).ok())
        .unwrap_or_else(|| c"/".to_owned())
}

/// In the child, without capabilities: a working directory inherited from before the mounts is
/// under them, so `.` would still reach the gateway's state and a writable unit dir. Entering it
/// again by path lands on the mounts; one Node may not enter (the hidden state) becomes `/`.
fn enter_dir(dir: &std::ffi::CStr) -> io::Result<()> {
    // SAFETY: chdir on NUL-terminated paths.
    if unsafe { libc::chdir(dir.as_ptr()) != 0 && libc::chdir(c"/".as_ptr()) != 0 } {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

fn refusal(reasons: &[String]) -> String {
    format!(
        "Node can't be fenced on this host, so the server won't start: {}",
        reasons.join("; ")
    )
}

/// `fd`, moved above `reserved` when it isn't (close-on-exec).
fn above(fd: OwnedFd, reserved: RawFd) -> io::Result<OwnedFd> {
    if fd.as_raw_fd() > reserved {
        return Ok(fd);
    }
    // SAFETY: F_DUPFD_CLOEXEC on a live descriptor; the copy is checked and owned below.
    let copy = unsafe { libc::fcntl(fd.as_raw_fd(), libc::F_DUPFD_CLOEXEC, reserved + 1) };
    if copy < 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: a fresh descriptor nobody else owns.
    Ok(unsafe { OwnedFd::from_raw_fd(copy) })
}

fn pipe() -> io::Result<(OwnedFd, OwnedFd)> {
    let mut fds = [0; 2];
    // SAFETY: pipe2 fills two descriptors.
    if unsafe { libc::pipe2(fds.as_mut_ptr(), libc::O_CLOEXEC) } != 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: two fresh descriptors nobody else owns.
    Ok(unsafe { (OwnedFd::from_raw_fd(fds[0]), OwnedFd::from_raw_fd(fds[1])) })
}

fn read_exact(fd: RawFd, buf: &mut [u8]) -> io::Result<()> {
    let mut done = 0;
    while done < buf.len() {
        // SAFETY: reading into the rest of a live buffer.
        let n = unsafe { libc::read(fd, buf[done..].as_mut_ptr().cast(), buf.len() - done) };
        match n {
            0 => return Err(io::Error::from_raw_os_error(libc::EPIPE)),
            n if n < 0 => {
                let error = io::Error::last_os_error();
                if error.raw_os_error() != Some(libc::EINTR) {
                    return Err(error);
                }
            }
            n => done += n as usize,
        }
    }
    Ok(())
}

fn write_all(fd: RawFd, buf: &[u8]) -> io::Result<()> {
    // SAFETY: a short pipe write (≤ PIPE_BUF) is atomic.
    if unsafe { libc::write(fd, buf.as_ptr().cast(), buf.len()) } != buf.len() as isize {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

/// The gateway thread: waits for the child's PID, attaches pasta, says go (1) or not (EOF).
fn attach_pasta(
    ready: OwnedFd,
    go: OwnedFd,
    dns_host: Option<&str>,
    pid_file: &Path,
    stopper: pasta::Stopper,
) -> io::Result<Pasta> {
    let mut pid = [0u8; 4];
    read_exact(ready.as_raw_fd(), &mut pid)?;
    let pasta = pasta::start(u32::from_ne_bytes(pid), dns_host, pid_file, stopper)?;
    write_all(go.as_raw_fd(), &[1])?;
    Ok(pasta)
}

/// One Node start's fence, gateway side: the child's descriptors (kept open until the spawn
/// returned) and the thread attaching pasta.
pub struct Prepared {
    child: ChildSteps,
    keep: Vec<OwnedFd>,
    attach: Option<JoinHandle<io::Result<Pasta>>>,
}

/// What the forked child runs: [`ChildSteps::enter`] first, [`ChildSteps::seal`] last.
#[derive(Clone)]
pub struct ChildSteps {
    server: Option<Arc<Server>>,
    ready: RawFd,
    go: RawFd,
    /// The gateway thread's pipe ends, closed first in the child: if pasta fails, the thread
    /// drops "go" unsent and the child must see EOF, not wait on its own copy.
    gateway_ends: [RawFd; 2],
    ruleset: Option<RawFd>,
    bounding: bool,
    /// Where Node starts, entered by path once the mounts are up.
    cwd: Option<CString>,
    /// [`seccomp`], Flatpak only.
    socket_filter: bool,
}

impl Prepared {
    pub fn child(&self) -> ChildSteps {
        self.child.clone()
    }

    /// In the gateway after the spawn (successful or not): pasta, which lives as long as this
    /// Node.
    pub fn finish(mut self) -> io::Result<Option<Pasta>> {
        // Our copies of the child's ends: closed, the thread sees EOF when the child failed
        // before it wrote its PID.
        self.keep.clear();
        match self.attach.take() {
            None => Ok(None),
            Some(thread) => thread
                .join()
                .map_err(|_| io::Error::other("the pasta thread panicked"))?
                .map(Some),
        }
    }
}

impl ChildSteps {
    /// In the child, first: the namespaces, id maps and mounts, then wait for pasta.
    pub fn enter(&self, parent: libc::pid_t) -> io::Result<()> {
        let Some(server) = &self.server else {
            return Ok(());
        };
        // SAFETY: raw syscalls on prebuilt buffers only (see namespaces.rs).
        unsafe {
            for fd in self.gateway_ends {
                libc::close(fd);
            }
            if libc::unshare(libc::CLONE_NEWUSER | libc::CLONE_NEWNET | libc::CLONE_NEWNS) != 0 {
                return Err(io::Error::last_os_error());
            }
            // Cleared by the credential change: the gateway's death kills the child from here.
            if libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL as libc::c_ulong) != 0 {
                return Err(io::Error::last_os_error());
            }
            if libc::getppid() != parent {
                return Err(io::Error::from_raw_os_error(libc::ESRCH));
            }
            // pasta opens /proc/<pid>/ns/*, and the id maps are written through /proc/self:
            // both need a dumpable process. Until exec this holds the gateway's memory image;
            // a process in any Landlock domain (an earlier Node's agents) can't ptrace it.
            libc::prctl(libc::PR_SET_DUMPABLE, 1);
        }
        namespaces::write_id_maps(&server.maps)?;
        namespaces::apply(&server.mounts)?;
        // SAFETY: getpid has no preconditions.
        let pid = unsafe { libc::getpid() };
        write_all(self.ready, &pid.to_ne_bytes())?;
        let mut go = [0u8];
        read_exact(self.go, &mut go)?;
        if go[0] != 1 {
            return Err(io::Error::from_raw_os_error(libc::ECONNABORTED));
        }
        Ok(())
    }

    /// In the child, last before exec: no_new_privs, the Landlock ruleset, the socket filter, no
    /// capabilities, the working directory.
    pub fn seal(&self) -> io::Result<()> {
        landlock::restrict_self(self.ruleset)?;
        if self.socket_filter {
            seccomp::install()?;
        }
        landlock::drop_capabilities(self.bounding)?;
        self.cwd.as_deref().map_or(Ok(()), enter_dir)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn levels_are_the_wire_values() {
        assert_eq!(
            [Level::Full, Level::Flatpak, Level::None].map(Level::as_str),
            ["full", "flatpak", "none"]
        );
    }

    #[test]
    fn dev_runs_unfenced() {
        let env = |_: &str| None;
        let fence = Fence::setup(&Request {
            dev: true,
            state: Path::new("/nonexistent/gateway"),
            node_state: Path::new("/nonexistent/userdata"),
            env: &env,
        })
        .unwrap();
        assert_eq!(fence.level(), Level::None);
    }

    /// S14 review F7: every refusal is an error, on servers and in Flatpak; nothing falls
    /// through to running Node unfenced.
    #[test]
    fn a_refusal_never_starts_unfenced() {
        let env = |name: &str| (name == "HOME").then(|| "/nonexistent".into());
        let req = Request {
            dev: false,
            state: Path::new("/nonexistent/gateway"),
            node_state: Path::new("/nonexistent/userdata"),
            env: &env,
        };
        let full = || probe::Probe {
            userns: Ok(()),
            pasta: true,
            landlock_abi: 8,
        };
        let refusing: [&dyn Fn() -> probe::Probe; 3] = [
            &|| probe::Probe {
                userns: Err("unshare".into()),
                ..full()
            },
            &|| probe::Probe {
                pasta: false,
                ..full()
            },
            &|| probe::Probe {
                landlock_abi: 5,
                ..full()
            },
        ];
        for server in refusing {
            let host = Host {
                flatpak: false,
                landlock_abi: &|| 8,
                server,
            };
            let error = Fence::setup_with(&req, &host).err().expect("refused");
            assert!(error.contains("won't start"), "{error}");
        }
        for abi in [0, 5] {
            let host = Host {
                flatpak: true,
                landlock_abi: &move || abi,
                server: &full,
            };
            let error = Fence::setup_with(&req, &host).err().expect("refused");
            assert!(error.contains("Landlock"), "{error}");
        }
    }

    #[test]
    fn child_descriptors_stay_above_the_reserved_ones() {
        let (low, _w) = pipe().unwrap();
        let raw = low.as_raw_fd();
        let moved = above(low, raw + 50).unwrap();
        assert!(moved.as_raw_fd() > raw + 50);
        let (kept, _w) = pipe().unwrap();
        let raw = kept.as_raw_fd();
        assert_eq!(above(kept, raw - 1).unwrap().as_raw_fd(), raw);
    }

    #[test]
    fn runtime_dir_hash_is_stable_per_state_dir() {
        assert_eq!(
            fnv1a(b"/home/u/.f10/gateway"),
            fnv1a(b"/home/u/.f10/gateway")
        );
        assert_ne!(
            fnv1a(b"/home/u/.f10/gateway"),
            fnv1a(b"/home/v/.f10/gateway")
        );
    }

    /// A fresh scratch dir under `$TMPDIR`, resolved.
    pub(super) fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("f10-fence-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::canonicalize(dir).unwrap()
    }

    /// S14 review F2: with `$HOME` (and every XDG dir under it) reached through a symlink, the
    /// rules are built on the real paths, so none covers the gateway's state or Electron's
    /// user data.
    #[test]
    fn flatpak_rules_resolve_a_symlinked_home() {
        let base = scratch("linkhome");
        let real = base.join("realhome");
        let app = real.join(".var/app/app.f10code.F10Code");
        for dir in [
            "gateway",
            "config/f10code",
            "config/claude",
            "data/f10/userdata",
            "cache",
            ".ld.so",
        ] {
            std::fs::create_dir_all(app.join(dir)).unwrap();
        }
        // Flatpak's per-app glibc cache, present before launch; the fence must not grant it.
        std::fs::write(app.join(".ld.so/cache"), "").unwrap();
        std::fs::create_dir_all(real.join("code/p")).unwrap();
        std::fs::create_dir(real.join(".ssh")).unwrap();
        std::fs::create_dir(base.join("run")).unwrap();
        std::fs::write(real.join(".ssh/known_hosts"), "").unwrap();
        std::os::unix::fs::symlink(&real, base.join("linkhome")).unwrap();
        let link = base.join("linkhome");
        let linked_app = link.join(".var/app/app.f10code.F10Code");
        let vars = [
            ("HOME", link.clone()),
            ("XDG_CONFIG_HOME", linked_app.join("config")),
            ("XDG_CACHE_HOME", linked_app.join("cache")),
            ("XDG_DATA_HOME", linked_app.join("data")),
            ("XDG_RUNTIME_DIR", base.join("run")),
        ];
        let env = move |name: &str| {
            vars.iter()
                .find(|(key, _)| *key == name)
                .map(|(_, value)| value.clone().into_os_string())
        };
        let state = linked_app.join("gateway");
        let node_state = linked_app.join("data/f10/userdata");
        let req = Request {
            dev: false,
            state: &state,
            node_state: &node_state,
            env: &env,
        };
        let info = format!(
            "[Context]\nfilesystems={}/code/p;~/.ssh/known_hosts:ro;\n",
            link.display()
        );
        let sandbox = sandbox(&req, 6, &info).unwrap();
        let hidden = [
            app.join("gateway"),
            app.join("config/f10code"),
            app.join(".ld.so"),
            real.join(".ssh/known_hosts"),
        ];
        for (path, _) in &sandbox.rules {
            assert!(!path.starts_with(&link), "{path:?} is not resolved");
            for h in &hidden {
                assert!(
                    !h.starts_with(path) && !path.starts_with(h),
                    "{path:?} covers {h:?}"
                );
            }
        }
        let grant = |path: &Path| {
            sandbox
                .rules
                .iter()
                .find(|(p, _)| p == path)
                .map(|(_, g)| *g)
        };
        assert_eq!(grant(&app.join("data")), None);
        assert_eq!(grant(&app.join("data/f10")), Some(flatpak::Grant::Write));
        assert_eq!(
            grant(&app.join("config/claude")),
            Some(flatpak::Grant::Write)
        );
        assert_eq!(grant(&real.join("code/p")), Some(flatpak::Grant::Write));
        assert_eq!(grant(&app.join(".ld.so")), None);
        assert_eq!(grant(&app.join(".ld.so/cache")), None);
        assert_eq!(
            grant(&app.join("config/git")),
            Some(flatpak::Grant::Read),
            "git stops on a config it may not read"
        );
        let runtime = base.join("run").join(NODE_RUNTIME_DIR);
        assert_eq!(grant(&runtime), Some(flatpak::Grant::Write));
        let fence = Fence {
            kind: Kind::Flatpak(Box::new(sandbox)),
        };
        assert!(
            fence
                .child_env()
                .contains(&("XDG_RUNTIME_DIR", runtime.as_path())),
            "Node can't write the one it inherits"
        );
        std::fs::remove_dir_all(&base).unwrap();
    }

    /// Under real Landlock, Node writes its own folders in the app's and nothing else there: not
    /// what main reads, whether it is there at the start (`data/pki`) or appears later
    /// (`data/vulkan`), nor through a link planted where one of its folders goes.
    #[ignore = "host fence: needs Landlock ABI 6 and /bin/sh"]
    #[test]
    fn flatpak_node_writes_only_its_own_app_folders() {
        use std::os::unix::process::CommandExt;

        let abi = probe::landlock_abi();
        if abi < probe::MIN_LANDLOCK_ABI {
            eprintln!("skipped: Landlock ABI {abi} < {}", probe::MIN_LANDLOCK_ABI);
            return;
        }
        // Not under /tmp, all of which is Node's.
        let base = PathBuf::from(std::env::var_os("HOME").unwrap())
            .join(format!(".cache/f10-fence-allowlist-{}", std::process::id()));
        let app = base.join(".var/app/app.f10code.F10Code");
        for dir in ["gateway", "config/f10code", "data/pki", "cache", ".ld.so"] {
            std::fs::create_dir_all(app.join(dir)).unwrap();
        }
        std::fs::create_dir(base.join("run")).unwrap();
        std::os::unix::fs::symlink(app.join("data/pki"), app.join("cache/claude")).unwrap();
        let env = |name: &str| {
            let dir = match name {
                "HOME" => base.clone(),
                "XDG_CONFIG_HOME" => app.join("config"),
                "XDG_DATA_HOME" => app.join("data"),
                "XDG_CACHE_HOME" => app.join("cache"),
                "XDG_RUNTIME_DIR" => base.join("run"),
                _ => return None,
            };
            Some(dir.into_os_string())
        };
        let request = |node_state: &Path| {
            let req = Request {
                dev: false,
                state: &app.join("gateway"),
                node_state,
                env: &env,
            };
            sandbox(&req, abi, "")
        };
        let rules = request(&app.join("data/f10/userdata")).unwrap().rules;
        // A link put there after the paths were resolved; `gateway` is checked below.
        let swapped = base.join(".local/share/claude");
        std::fs::remove_dir(&swapped).unwrap();
        std::os::unix::fs::symlink(app.join("gateway"), &swapped).unwrap();
        let ruleset = flatpak::ruleset(&rules, abi).unwrap();
        for dir in ["data/vulkan", "config/fontconfig", "cache/radv", "new"] {
            std::fs::create_dir_all(app.join(dir)).unwrap();
        }
        let fd = ruleset.as_raw_fd();
        let writable = |path: &str| {
            let mut sh = std::process::Command::new("/bin/sh");
            sh.args(["-c", "echo x > \"$0/planted\" || exit 7"])
                .arg(base.join(path))
                .stderr(std::process::Stdio::null());
            // SAFETY: restrict_self is a few raw syscalls on a live descriptor.
            unsafe { sh.pre_exec(move || landlock::restrict_self(Some(fd))) };
            match sh.status().unwrap().code() {
                Some(0) => true,
                Some(7) => false,
                other => panic!("sh under the fence: {other:?}"),
            }
        };
        let app_path = |dir: &str| format!(".var/app/app.f10code.F10Code/{dir}");
        for dir in ["data/f10", "data/claude", "config/claude"] {
            assert!(writable(&app_path(dir)), "{dir}");
        }
        assert!(writable(".local/bin") && writable(".local/state/claude"));
        assert!(writable("run/f10-node") && !writable("run"));
        for dir in [
            "",
            ".ld.so",
            "gateway",
            "config",
            "config/f10code",
            "config/git",
            "config/fontconfig",
            "data",
            "data/pki",
            "data/vulkan",
            "cache",
            "cache/claude",
            "cache/radv",
            "new",
        ] {
            assert!(!writable(&app_path(dir)), "{dir}");
        }
        assert!(!writable("") && !writable(".local") && !writable(".local/share"));
        // A base dir that holds main's folders is no base dir.
        assert!(request(&app.join("data/userdata")).is_err());
        std::fs::remove_dir_all(&base).unwrap();
    }

    /// The broker folder is made in Flatpak's app dir, and anything else in its place gets no rule.
    #[test]
    fn the_broker_dir_is_made_in_the_app_dir() {
        let base = scratch("brokerdir");
        let app = base.join("app.f10code.F10Code");
        std::fs::create_dir_all(&app).unwrap();
        let info = "[Application]\nname=app.f10code.F10Code\n";
        let dir = broker_dir(&base, info).unwrap();
        assert_eq!(dir, app.join(BROKER_DIR));
        let mode = std::fs::metadata(&dir).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o700);
        // Again, once it exists.
        assert_eq!(broker_dir(&base, info).unwrap(), dir);

        std::fs::remove_dir(&dir).unwrap();
        std::os::unix::fs::symlink(&app, &dir).unwrap();
        assert!(broker_dir(&base, info).is_err());
        assert!(flatpak::own_dir(&dir).is_err());
        // Nor through a symlink further up.
        std::fs::remove_file(&dir).unwrap();
        std::fs::create_dir(&dir).unwrap();
        std::os::unix::fs::symlink(&base, base.join("link")).unwrap();
        assert!(flatpak::own_dir(&base.join("link/app.f10code.F10Code").join(BROKER_DIR)).is_err());
        assert!(flatpak::own_dir(&dir).is_ok());
        assert!(broker_dir(&base, "[Application]\n").is_err());
        std::fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn resolved_keeps_the_missing_rest() {
        let base = scratch("resolved");
        std::os::unix::fs::symlink(&base, base.join("link")).unwrap();
        assert_eq!(
            resolved(&base.join("link/missing/deeper")).unwrap(),
            base.join("missing/deeper")
        );
        std::fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn mounts_name_the_unit_dir_read_only_and_hide_the_state() {
        let mounts = namespaces::plan(
            Path::new("/home/u"),
            &[PathBuf::from("/home/u/.f10/gateway")],
            &[PathBuf::from("/home/u/.config/systemd/user")],
            None,
        );
        assert!(mounts.contains(&namespaces::Mount::Hide("/home/u/.f10/gateway".into())));
        assert!(mounts.contains(&namespaces::Mount::ReadOnly(
            "/home/u/.config/systemd/user".into()
        )));
    }
}
