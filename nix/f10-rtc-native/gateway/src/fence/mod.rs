//! Fencing Node off from the gateway's state, its own listeners and the gateway's sockets
//! (design §9). Servers refuse to start without the full fence (DECISIONS round 5); Flatpak's
//! Landlock profile is its full fence; only `run --dev` runs Node unfenced.
//!
//! Servers, per Node start (§9.2): the gateway forks; the child unshares user, net and mount
//! namespaces, maps the user's own ids, mounts (pins, hidden state, read-only unit dir,
//! `resolv.conf`) and tells the gateway its PID; a gateway thread attaches pasta to it and says
//! "go"; the child then takes the link on fd 8, closes everything else, restricts itself with
//! the Landlock scopes, drops every capability and execs Node.

pub mod flatpak;
pub mod landlock;
pub mod namespaces;
pub mod pasta;
pub mod probe;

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
    maps: IdMaps,
    mounts: Vec<RawMount>,
    dns_host: Option<String>,
    pid_file: PathBuf,
    stopper: pasta::Stopper,
}

struct Sandbox {
    rules: Vec<(PathBuf, flatpak::Grant)>,
    abi: i32,
}

enum Kind {
    Server(Arc<Server>),
    Flatpak(Box<Sandbox>),
    None,
}

pub struct Fence {
    kind: Kind,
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

/// The gateway's own runtime dir, `$XDG_RUNTIME_DIR/f10-gateway/<hash of the state dir>`, 0700:
/// pasta's pid file and Node's `resolv.conf` (Fedora's `pasta_t` may write only under
/// `/run/user`).
fn runtime_dir(
    env: &dyn Fn(&str) -> Option<std::ffi::OsString>,
    state: &Path,
) -> Result<PathBuf, String> {
    let base = match env("XDG_RUNTIME_DIR").map(PathBuf::from) {
        Some(dir) if dir.is_absolute() => dir,
        // SAFETY: getuid has no preconditions.
        _ => PathBuf::from(format!("/run/user/{}", unsafe { libc::getuid() })),
    };
    if !base.is_dir() {
        return Err(format!(
            "{} is missing: start F10 from a login session or as a systemd user service",
            base.display()
        ));
    }
    let dir = base.join("f10-gateway").join(format!(
        "{:016x}",
        fnv1a(state.as_os_str().as_encoded_bytes())
    ));
    std::fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&dir)
        .map_err(|e| format!("{}: {e}", dir.display()))?;
    std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700))
        .map_err(|e| format!("{}: {e}", dir.display()))?;
    Ok(dir)
}

fn fnv1a(bytes: &[u8]) -> u64 {
    bytes.iter().fold(0xcbf2_9ce4_8422_2325, |hash, b| {
        (hash ^ u64::from(*b)).wrapping_mul(0x0100_0000_01b3)
    })
}

/// A symlink between `home` and a protected path can be swapped by Node (the link lives in a
/// directory Node writes); pins hold the real directories only. Logged, not refused ("against
/// bugs only"): dotfile managers link `~/.config`.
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

fn server(req: &Request) -> Result<Server, String> {
    let home = canonical(&home_of(req.env)?)?;
    let state = canonical(req.state)?;
    let unit_dir = crate::service::unit_dir(req.env).map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&unit_dir).map_err(|e| format!("{}: {e}", unit_dir.display()))?;
    for (raw, what) in [(req.state, "state"), (unit_dir.as_path(), "unit")] {
        for link in linked_ancestors(&home_of(req.env)?, raw) {
            crate::run::event_loop::log(format!(
                "fence: {} is a symbolic link; Node could swap it and so replace the gateway's {what} dir",
                link.display()
            ));
        }
    }
    let unit_dir = canonical(&unit_dir)?;
    let mut read_only = vec![unit_dir];

    // The gateway binary: hidden with the state (`<state>/bin`, the archive), root's (`.deb`), or
    // else bound read-only where it is.
    let exe = std::env::current_exe()
        .and_then(std::fs::canonicalize)
        .map_err(|e| format!("could not find this executable: {e}"))?;
    let exe_dir = exe.parent().unwrap_or(Path::new("/")).to_owned();
    if exe_dir == Path::new(crate::service::DEB_DIR) {
        probe::root_owned(&exe_dir, &["f10-gateway", "t3"])?;
    } else if !exe.starts_with(&state) && probe::root_owned(&exe_dir, &[]).is_err() {
        if home.starts_with(&exe_dir) {
            return Err(format!(
                "f10-gateway runs from {}, which holds the home directory; Node can't be kept from \
                 replacing it. Install F10 again (curl -fsSL https://f10code.app/install.sh | sh)",
                exe_dir.display()
            ));
        }
        read_only.push(exe_dir);
    }

    let dir = runtime_dir(req.env, &state)?;
    let resolv = dir.join("resolv.conf");
    std::fs::write(&resolv, format!("nameserver {}\n", pasta::DNS_FORWARD))
        .map_err(|e| format!("{}: {e}", resolv.display()))?;
    let host_resolv = Path::new("/etc/resolv.conf");
    let resolv_bind = host_resolv
        .exists()
        .then(|| (resolv, host_resolv.to_owned()));
    let dns_host = std::fs::read_to_string(host_resolv)
        .ok()
        .and_then(|text| pasta::host_resolver(&text));

    let mounts = namespaces::plan(&home, &[state], &read_only, resolv_bind);
    Ok(Server {
        maps: IdMaps::current(),
        mounts: namespaces::compile(&mounts).map_err(|e| format!("planning mounts: {e}"))?,
        dns_host,
        pid_file: dir.join("pasta.pid"),
        stopper: pasta::Stopper::for_host(),
    })
}

/// Flatpak's hidden dirs: the gateway's state and Electron's user data
/// (`$XDG_CONFIG_HOME/<DESKTOP_USER_DATA_NAME>`).
fn sandbox(req: &Request, abi: i32) -> Result<Sandbox, String> {
    let home = home_of(req.env)?;
    let xdg = |name: &str| {
        (req.env)(name)
            .map(PathBuf::from)
            .filter(|p| p.is_absolute())
    };
    let mut hidden = vec![canonical(req.state)?];
    if let Some(config) = xdg("XDG_CONFIG_HOME") {
        hidden.push(config.join("f10code"));
    }
    let info = std::fs::read_to_string(probe::FLATPAK_INFO).unwrap_or_default();
    let inputs = flatpak::Inputs {
        node_base: req.node_state.parent().unwrap_or(req.node_state).to_owned(),
        cache: xdg("XDG_CACHE_HOME"),
        runtime_dir: xdg("XDG_RUNTIME_DIR"),
        granted: flatpak::granted_filesystems(&info, &home),
        hidden,
        home,
    };
    let rules = flatpak::rules(&inputs, &flatpak::list_dir);
    Ok(Sandbox { rules, abi })
}

/// Debug builds only (compiled out of release): the gateway's integration tests run Node
/// unfenced with this set to `1`, as in the nix sandbox, which has no `/usr/bin/pasta`.
pub const TEST_UNFENCED_ENV: &str = "F10_GATEWAY_TEST_UNFENCED";

fn test_unfenced(env: &dyn Fn(&str) -> Option<std::ffi::OsString>) -> bool {
    cfg!(debug_assertions) && env(TEST_UNFENCED_ENV).is_some_and(|v| v == "1")
}

impl Fence {
    /// Probes the host and plans the fence, or says why it can't be built.
    pub fn setup(req: &Request) -> Result<Self, String> {
        if req.dev || test_unfenced(req.env) {
            return Ok(Self { kind: Kind::None });
        }
        if probe::in_flatpak() {
            let abi = probe::landlock_abi();
            let refusals = probe::flatpak_refusals(abi);
            if !refusals.is_empty() {
                return Err(refusal(&refusals));
            }
            return Ok(Self {
                kind: Kind::Flatpak(Box::new(sandbox(req, abi)?)),
            });
        }
        let refusals = probe::server_refusals(&probe::probe());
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

    pub fn level(&self) -> Level {
        match self.kind {
            Kind::Server(_) => Level::Full,
            Kind::Flatpak(_) => Level::Flatpak,
            Kind::None => Level::None,
        }
    }

    /// Everything one Node start needs, built before the fork.
    pub fn prepare(&self) -> io::Result<Prepared> {
        let none = || ChildSteps {
            server: None,
            ready: -1,
            go: -1,
            ruleset: None,
            bounding: false,
        };
        match &self.kind {
            Kind::None => Ok(Prepared {
                child: none(),
                keep: Vec::new(),
                attach: None,
            }),
            Kind::Flatpak(sandbox) => {
                let ruleset = flatpak::ruleset(&sandbox.rules, sandbox.abi)?;
                Ok(Prepared {
                    child: ChildSteps {
                        ruleset: Some(ruleset.as_raw_fd()),
                        ..none()
                    },
                    keep: vec![ruleset],
                    attach: None,
                })
            }
            Kind::Server(server) => {
                let ruleset = landlock::scopes_ruleset()?;
                let (ready_r, ready_w) = pipe()?;
                let (go_r, go_w) = pipe()?;
                let dns = server.dns_host.clone();
                let pid_file = server.pid_file.clone();
                let stopper = server.stopper;
                let child = ChildSteps {
                    server: Some(Arc::clone(server)),
                    ready: ready_w.as_raw_fd(),
                    go: go_r.as_raw_fd(),
                    ruleset: Some(ruleset.as_raw_fd()),
                    bounding: true,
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

fn refusal(reasons: &[String]) -> String {
    format!(
        "Node can't be fenced on this host, so the server won't start: {}",
        reasons.join("; ")
    )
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
    ruleset: Option<RawFd>,
    bounding: bool,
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

    /// In the child, last before exec: no_new_privs, the Landlock ruleset, no capabilities.
    pub fn seal(&self) -> io::Result<()> {
        landlock::restrict_self(self.ruleset)?;
        landlock::drop_capabilities(self.bounding)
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
