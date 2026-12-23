//! The Flatpak profile: Landlock, and [`super::seccomp`] for the sockets it doesn't cover, since the
//! sandbox has no user namespaces (design §9.3). It is Flatpak's full fence (round 5).
//!
//! Landlock grants, it can't deny, so "everything but the gateway's state" is spelled as rules
//! on every sibling along the way to each hidden directory, and none on that directory or its
//! ancestors (r2 §1). The sandbox's writable set is small, so that stays a handful of rules.
//! Node can't create entries directly in those ancestors (`$HOME`, `~/.var/app/<id>`).
//!
//! The app's own folders (`~/.var/app/<id>`, the persisted `~/.local`) are the other way round: an
//! allowlist ([`Inputs::own`]). Electron's main process runs unfenced and reads much of what is in
//! there (glibc's `.ld.so` cache, NSS databases, GPU driver and font caches, desktop entries), and
//! any library update can add another, so a folder nobody listed is not Node's, whenever it appears.
//!
//! What Node writes in the sandbox:
//! - its base dir `$XDG_DATA_HOME/f10` (state, logs, cloned projects, VM slots, worktrees);
//! - the in-app Claude Code install, its settings and caches ([`OWN_DIRS`]);
//! - `/tmp`, `/var/tmp` (which is `$XDG_CACHE_HOME/tmp`), `/dev/{null,tty,pts,shm,…}`;
//! - a runtime dir of its own inside `$XDG_RUNTIME_DIR` (`child_env`: the host-CLI and VM
//!   sockets). Not that dir itself: its `wayland-0`, `bus` and `app` are links main goes through,
//!   and whoever may replace them can pose as the compositor to it;
//! - the project folders the user granted (`/.flatpak-info`, and whatever else Flatpak mounted in
//!   `$HOME`), read-only ones staying read-only.
//!
//! It also reads `/.flatpak-info` itself, and connects to the host VM broker's socket, in its own
//! folder of the app's shared runtime dir, `/run/flatpak/app/<id>/f10-vm-broker`. That rule is
//! connect only, so Node can't bind, unlink or rename anything there on any kernel. From Landlock
//! ABI 9 it is also the only place in that runtime dir Node can connect to (Electron's
//! single-instance socket sits beside it); below ABI 9 the kernel doesn't restrict connect, a
//! gap accepted until ABI 9 is required. Its `TMPDIR` is the sandbox's `/tmp` (`child_env`), as
//! the wrapper's (that runtime dir) is read-only to it.
//!
//! Hidden: the gateway's state (`~/.var/app/<id>/gateway`, a sibling of `data/`), Electron's
//! user data (`$XDG_CONFIG_HOME/f10code`: the window's device keys and service-worker cache,
//! r5 N11), the per-app glibc cache `~/.var/app/<id>/.ld.so` (Flatpak writes it host-side and
//! reuses it by checksum name, so a planted cache would be a library-load foothold into main) and
//! the user's `~/.ssh/known_hosts`, which says what machines they use.

use std::ffi::CString;
use std::io;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::os::unix::ffi::OsStrExt;
use std::path::{Path, PathBuf};

use landlock::{
    ABI, Access, AccessFs, AccessNet, BitFlags, CompatLevel, Compatible, NetPort, PathBeneath,
    PathFd, Ruleset, RulesetAttr, RulesetCreatedAttr, Scope,
};

use super::landlock::{landlock_error, ruleset_fd};

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Grant {
    /// Read, list and execute.
    Read,
    /// Everything on files under it.
    Write,
    /// Read, write and ioctl on a device node (or the devices under a dir).
    Device,
    /// Only connecting to the Unix sockets under it (`LANDLOCK_ACCESS_FS_RESOLVE_UNIX`, ABI 9;
    /// below that the kernel doesn't restrict connect, and the rule is left out).
    Connect,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Dir,
    File,
    /// Never followed: what it points at gets no rule from here.
    Other,
}

/// Which of Flatpak's folders an [`OWN_DIRS`] entry is in.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Base {
    Data,
    Config,
    Cache,
    Local,
}

/// Node's folders among the app's own, besides its base dir. The gateway makes them before the
/// fence, since a rule needs a folder to sit on. Main must not trust anything in the writable ones.
pub const OWN_DIRS: [(Base, &str, Grant); 7] = [
    (Base::Data, "claude", Grant::Write),
    (Base::Config, "claude", Grant::Write),
    (Base::Cache, "claude", Grant::Write),
    (Base::Local, "bin", Grant::Write),
    (Base::Local, "share/claude", Grant::Write),
    (Base::Local, "state/claude", Grant::Write),
    // The user's own git settings: git stops with an error on a config it may not read.
    (Base::Config, "git", Grant::Read),
];

pub struct Inputs {
    pub home: PathBuf,
    /// Node's base dir (the parent of `--node-state`), its runtime dir and [`OWN_DIRS`].
    pub own: Vec<(PathBuf, Grant)>,
    /// Where only `own` gets rules: the app's folder, `~/.local` and `$XDG_RUNTIME_DIR`.
    pub allowlisted: Vec<PathBuf>,
    /// The gateway's state dir, Electron's user data, the `.ld.so` cache, the user's `known_hosts`.
    pub hidden: Vec<PathBuf>,
    /// `/.flatpak-info` `filesystems=`.
    pub granted: Vec<(PathBuf, bool)>,
    /// The VM broker's socket folder, made by the gateway before the fence.
    pub broker_dir: Option<PathBuf>,
}

const SYSTEM_READ: [&str; 9] = [
    "/app", "/usr", "/etc", "/proc", "/sys", "/run", "/dev", "/bin", "/lib",
];
const DEVICES: [&str; 9] = [
    "/dev/null",
    "/dev/zero",
    "/dev/full",
    "/dev/random",
    "/dev/urandom",
    "/dev/tty",
    "/dev/ptmx",
    "/dev/pts",
    "/dev/shm",
];

fn inside(path: &Path, dir: &Path) -> bool {
    path.starts_with(dir)
}

/// Rules for `root` and everything under it except `hidden` paths: `root` itself when no hidden
/// path is under it; else its entries, recursing toward each hidden path (never into it).
fn minus(
    root: &Path,
    grant: Grant,
    hidden: &[PathBuf],
    list: &dyn Fn(&Path) -> Vec<(PathBuf, Kind)>,
    out: &mut Vec<(PathBuf, Grant)>,
) {
    if hidden.iter().any(|h| inside(root, h)) {
        return;
    }
    if !hidden.iter().any(|h| inside(h, root)) {
        out.push((root.to_owned(), grant));
        return;
    }
    for (entry, kind) in list(root) {
        match kind {
            Kind::Dir => minus(&entry, grant, hidden, list, out),
            Kind::File if !hidden.contains(&entry) => out.push((entry, grant)),
            _ => {}
        }
    }
}

/// `/var` and Flatpak's second names in it for the app's own folders. A rule holds for the folder
/// whatever its name, so one here would reach what is hidden under `~/.var/app/<id>`.
fn over_app_alias(path: &Path) -> bool {
    path == Path::new("/var")
        || ["/var/config", "/var/data", "/var/cache"]
            .iter()
            .any(|dir| inside(path, Path::new(dir)))
}

/// The whole rule set, as paths. `list` lists a directory's entries with their kind (symlinks
/// not followed).
pub fn rules(
    inputs: &Inputs,
    list: &dyn Fn(&Path) -> Vec<(PathBuf, Kind)>,
) -> Vec<(PathBuf, Grant)> {
    let hidden = &inputs.hidden;
    let mut out = Vec::new();
    for dir in SYSTEM_READ {
        minus(Path::new(dir), Grant::Read, hidden, list, &mut out);
    }
    for dev in DEVICES {
        out.push((PathBuf::from(dev), Grant::Device));
    }
    minus(
        Path::new(super::probe::FLATPAK_INFO),
        Grant::Read,
        hidden,
        list,
        &mut out,
    );
    if let Some(dir) = &inputs.broker_dir {
        minus(dir, Grant::Connect, hidden, list, &mut out);
    }
    for (dir, grant) in &inputs.own {
        minus(dir, *grant, hidden, list, &mut out);
    }
    let kept_out: Vec<PathBuf> = hidden.iter().chain(&inputs.allowlisted).cloned().collect();
    let shared = [
        Some(inputs.home.clone()),
        Some(PathBuf::from("/tmp")),
        Some(PathBuf::from("/var/tmp")),
    ];
    for dir in shared.into_iter().flatten() {
        minus(&dir, Grant::Write, &kept_out, list, &mut out);
    }
    for (path, write) in &inputs.granted {
        if over_app_alias(path) {
            continue;
        }
        let grant = if *write { Grant::Write } else { Grant::Read };
        minus(path, grant, &kept_out, list, &mut out);
    }
    out.sort();
    out.dedup();
    out
}

/// `/.flatpak-info` `[Application] name=`, when it is a plain app id.
pub fn app_id(info: &str) -> Option<&str> {
    let mut section = "";
    for line in info.lines().map(str::trim) {
        if line.starts_with('[') {
            section = line;
        } else if section == "[Application]"
            && let Some(name) = line.strip_prefix("name=")
        {
            let plain = !name.is_empty()
                && !name.starts_with('.')
                && name
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b));
            return plain.then_some(name);
        }
    }
    None
}

/// `/.flatpak-info` `[Context] filesystems=`: absolute and `~/` paths (the app offers only
/// those, `docs/user/flatpak.md#projects`), `:ro` read-only. Negations and named locations
/// (`home`, `host`, `xdg-…`) give no rule.
pub fn granted_filesystems(info: &str, home: &Path) -> Vec<(PathBuf, bool)> {
    let mut section = "";
    let mut out = Vec::new();
    for line in info.lines().map(str::trim) {
        if line.starts_with('[') {
            section = line;
            continue;
        }
        let Some(value) = line.strip_prefix("filesystems=") else {
            continue;
        };
        if section != "[Context]" {
            continue;
        }
        for entry in value
            .split(';')
            .filter(|e| !e.is_empty() && !e.starts_with('!'))
        {
            let (path, mode) = entry.rsplit_once(':').unwrap_or((entry, "rw"));
            let write = mode != "ro";
            let path = if let Some(rest) = path.strip_prefix("~/") {
                home.join(rest)
            } else if path.starts_with('/') {
                PathBuf::from(path)
            } else {
                continue;
            };
            out.push((path, write));
        }
    }
    out
}

fn rights(grant: Grant, abi: ABI, dir: bool) -> BitFlags<AccessFs> {
    let all = if dir {
        AccessFs::from_all(abi)
    } else {
        AccessFs::from_file(abi)
    };
    match grant {
        Grant::Read => AccessFs::from_read(abi) & all,
        Grant::Write => all,
        Grant::Device => {
            (AccessFs::from_read(abi) | AccessFs::WriteFile | AccessFs::IoctlDev) & all
        }
        Grant::Connect => all & AccessFs::ResolveUnix,
    }
}

/// The real directory listing, for [`rules`].
pub fn list_dir(dir: &Path) -> Vec<(PathBuf, Kind)> {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    entries
        .flatten()
        .map(|entry| {
            let kind = match entry.file_type() {
                Ok(t) if t.is_dir() => Kind::Dir,
                Ok(t) if t.is_file() => Kind::File,
                _ => Kind::Other,
            };
            (entry.path(), kind)
        })
        .collect()
}

/// Binds: port 0 only, for TCP and, from ABI 10, UDP (below that any UDP port binds). So Node's
/// `127.0.0.1:0` listeners work and no port outside `net.ipv4.ip_local_port_range` can be had;
/// one inside it can, on any address, by asking the kernel until it comes up (round 5 accepts
/// port-0 listeners). [`super::seccomp`] refuses what would get around this: other protocols'
/// sockets and the option that picks the port. Connect is not handled. Plus the signal and
/// abstract-socket scopes: the admin socket shares this netns.
pub fn ruleset(rules: &[(PathBuf, Grant)], abi_number: i32) -> io::Result<OwnedFd> {
    let abi = ABI::from(abi_number);
    let mut net = BitFlags::from(AccessNet::BindTcp);
    if abi_number >= 10 {
        net |= AccessNet::BindUdp;
    }
    let mut created = Ruleset::default()
        .set_compatibility(CompatLevel::HardRequirement)
        .handle_access(AccessFs::from_all(abi))
        .map_err(landlock_error)?
        .handle_access(net)
        .map_err(landlock_error)?
        .scope(Scope::Signal | Scope::AbstractUnixSocket)
        .map_err(landlock_error)?
        .create()
        .map_err(landlock_error)?
        .add_rule(NetPort::new(0, net))
        .map_err(landlock_error)?;
    for (path, grant) in rules {
        let connect = *grant == Grant::Connect;
        let access = rights(*grant, abi, connect || path.is_dir());
        if access.is_empty() {
            continue;
        }
        let added = if connect {
            match own_dir(path) {
                Ok(fd) => created.add_rule(PathBeneath::new(fd, access)),
                Err(error) => {
                    crate::run::event_loop::log(format!(
                        "fence: no connect rule on {}: {error}",
                        path.display()
                    ));
                    continue;
                }
            }
        } else if *grant == Grant::Write {
            // The paths are resolved; a link here appeared since, and isn't followed. One at the end
            // opens as itself, and a folder's rights on it would fail the whole ruleset.
            let Ok(fd) = open_plain(path, 0) else {
                continue;
            };
            let access = match file_type(&fd)? {
                libc::S_IFLNK => continue,
                kind => rights(*grant, abi, kind == libc::S_IFDIR),
            };
            created.add_rule(PathBeneath::new(fd, access))
        } else {
            let Ok(fd) = PathFd::new(path) else {
                continue;
            };
            created.add_rule(PathBeneath::new(fd, access))
        };
        created = added.map_err(landlock_error)?;
    }
    ruleset_fd(created)
}

/// A connect rule's folder, opened on every Node start without following a symlink anywhere
/// on the way and checked to be a folder of this user's: one swapped for a symlink after the
/// gateway made it (to the app runtime dir, say) would otherwise hand Node its other sockets.
pub fn own_dir(path: &Path) -> io::Result<OwnedFd> {
    let fd = open_plain(path, libc::O_DIRECTORY)?;
    // SAFETY: fstat into a zeroed stat buffer.
    let mut stat: libc::stat = unsafe { std::mem::zeroed() };
    if unsafe { libc::fstat(fd.as_raw_fd(), &mut stat) } != 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: geteuid has no preconditions.
    let ours = stat.st_uid == unsafe { libc::geteuid() };
    if stat.st_mode & libc::S_IFMT != libc::S_IFDIR || !ours {
        return Err(io::Error::other("not a folder of this user's"));
    }
    Ok(fd)
}

fn file_type(fd: &OwnedFd) -> io::Result<libc::mode_t> {
    // SAFETY: fstat into a zeroed stat buffer.
    let mut stat: libc::stat = unsafe { std::mem::zeroed() };
    if unsafe { libc::fstat(fd.as_raw_fd(), &mut stat) } != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(stat.st_mode & libc::S_IFMT)
}

/// `path` as an `O_PATH` descriptor, refusing a symlink on the way; one at the end only with
/// `O_DIRECTORY`.
fn open_plain(path: &Path, extra: libc::c_int) -> io::Result<OwnedFd> {
    let name = CString::new(path.as_os_str().as_bytes())?;
    let flags = libc::O_PATH | libc::O_NOFOLLOW | libc::O_CLOEXEC | extra;
    // SAFETY: open_how is plain integers; all zero is valid.
    let mut how: libc::open_how = unsafe { std::mem::zeroed() };
    how.flags = flags as u64;
    how.resolve = libc::RESOLVE_NO_SYMLINKS;
    // SAFETY: openat2 with a NUL-terminated path and a filled open_how of the size passed.
    let fd = unsafe {
        libc::syscall(
            libc::SYS_openat2,
            libc::AT_FDCWD,
            name.as_ptr(),
            &how,
            std::mem::size_of::<libc::open_how>(),
        )
    } as libc::c_int;
    // Every Landlock kernel has openat2; failing it means no rule, never a weaker open.
    if fd < 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: fd was just opened and is owned by nothing else.
    Ok(unsafe { OwnedFd::from_raw_fd(fd) })
}

#[cfg(test)]
mod tests {
    use super::*;

    const APP: &str = "/home/u/.var/app/app.f10code.F10Code";

    fn p(s: &str) -> PathBuf {
        PathBuf::from(s)
    }

    /// A sandbox like Flatpak's: `$HOME` a tmpfs with `.var` and the persisted `.local`.
    fn fake_list(dir: &Path) -> Vec<(PathBuf, Kind)> {
        let entries: &[(&str, Kind)] = match dir.to_str().unwrap() {
            "/home/u" => &[
                (".var", Kind::Dir),
                (".local", Kind::Dir),
                (".bashrc", Kind::File),
            ],
            "/home/u/.var" => &[("app", Kind::Dir)],
            "/home/u/.var/app" => &[("app.f10code.F10Code", Kind::Dir)],
            APP => &[
                ("data", Kind::Dir),
                ("config", Kind::Dir),
                ("cache", Kind::Dir),
                (".local", Kind::Dir),
                ("gateway", Kind::Dir),
                ("current", Kind::Other),
            ],
            "/home/u/.var/app/app.f10code.F10Code/config" => &[
                ("f10code", Kind::Dir),
                ("claude", Kind::Dir),
                ("pulse", Kind::Dir),
            ],
            _ => &[],
        };
        entries
            .iter()
            .map(|(name, kind)| (dir.join(name), *kind))
            .collect()
    }

    fn inputs() -> Inputs {
        Inputs {
            home: p("/home/u"),
            own: [
                ("data/f10", Grant::Write),
                ("config/claude", Grant::Write),
                (".local/bin", Grant::Write),
                ("config/git", Grant::Read),
            ]
            .map(|(dir, grant)| (p(&format!("{APP}/{dir}")), grant))
            .into_iter()
            .chain([(p("/run/user/1000/f10-node"), Grant::Write)])
            .collect(),
            allowlisted: vec![p(APP), p("/home/u/.local"), p("/run/user/1000")],
            hidden: vec![
                p(&format!("{APP}/gateway")),
                p(&format!("{APP}/config/f10code")),
            ],
            granted: vec![(p("/home/u/code/p"), true), (p("/home/u/docs"), false)],
            broker_dir: Some(p("/run/flatpak/app/app.f10code.F10Code/f10-vm-broker")),
        }
    }

    fn grant_of(rules: &[(PathBuf, Grant)], path: &str) -> Option<Grant> {
        rules
            .iter()
            .find(|(p, _)| p == Path::new(path))
            .map(|(_, g)| *g)
    }

    #[test]
    fn hidden_dirs_and_their_ancestors_get_no_rule() {
        let rules = rules(&inputs(), &fake_list);
        for (path, _) in &rules {
            for hidden in &inputs().hidden {
                assert!(!path.starts_with(hidden), "{path:?} is in {hidden:?}");
                assert!(!hidden.starts_with(path), "{path:?} contains {hidden:?}");
            }
        }
        // Rules follow inodes, so one on /var would reach /var/config (the app's config dir).
        assert!(
            !rules
                .iter()
                .any(|(p, _)| p == Path::new("/var") || p == Path::new("/"))
        );
        assert!(
            !rules.iter().any(|(p, _)| p.ends_with("current")),
            "symlinks not followed"
        );
    }

    #[test]
    fn what_node_writes_is_writable() {
        let rules = rules(&inputs(), &fake_list);
        for path in [
            &format!("{APP}/data/f10"),
            &format!("{APP}/.local/bin"),
            &format!("{APP}/config/claude"),
            "/home/u/.bashrc",
            "/tmp",
            "/var/tmp",
            "/run/user/1000/f10-node",
            "/home/u/code/p",
        ] {
            assert_eq!(grant_of(&rules, path), Some(Grant::Write), "{path}");
        }
        // Of the app's own folders only the listed ones, not what else is there at the start.
        for (path, _) in &rules {
            assert!(
                !(path.starts_with(APP) || path.starts_with("/home/u/.local"))
                    || inputs().own.iter().any(|(own, _)| own == path),
                "{path:?}"
            );
        }
        assert_eq!(
            grant_of(&rules, &format!("{APP}/config/git")),
            Some(Grant::Read)
        );
        assert_eq!(grant_of(&rules, "/home/u/docs"), Some(Grant::Read));
        assert_eq!(grant_of(&rules, "/app"), Some(Grant::Read));
        assert_eq!(grant_of(&rules, "/dev/pts"), Some(Grant::Device));
        assert_eq!(grant_of(&rules, "/.flatpak-info"), Some(Grant::Read));
    }

    #[test]
    fn node_connects_only_to_the_broker_in_the_app_runtime_dir() {
        let rules = rules(&inputs(), &fake_list);
        assert_eq!(
            grant_of(&rules, "/run/flatpak/app/app.f10code.F10Code/f10-vm-broker"),
            Some(Grant::Connect)
        );
        // Electron's SingletonSocket and app-control socket live in the app dir itself.
        for path in [
            "/run/flatpak",
            "/run/flatpak/app",
            "/run/flatpak/app/app.f10code.F10Code",
            "/run/user/1000/app",
            "/run/user/1000/bus",
        ] {
            assert_eq!(grant_of(&rules, path), None, "{path}");
        }
        assert_eq!(grant_of(&rules, "/run/user/1000"), None);
        assert_eq!(grant_of(&rules, "/run"), Some(Grant::Read));
        let connect = rights(Grant::Connect, ABI::V9, true);
        assert_eq!(connect, AccessFs::ResolveUnix);
        assert!(rights(Grant::Connect, ABI::V8, true).is_empty());
        assert!(!rights(Grant::Read, ABI::V9, true).contains(AccessFs::ResolveUnix));
    }

    #[test]
    fn a_grant_over_the_apps_own_folders_adds_nothing_there() {
        let mut input = inputs();
        let before = rules(&input, &fake_list);
        input.granted.extend([
            (p("/home/u"), true),
            (p(APP), true),
            (p(&format!("{APP}/data")), true),
            (p(&format!("{APP}/gateway/x")), true),
            (p("/var"), true),
            (p("/var/config/f10code"), true),
            (p("/var/data"), false),
        ]);
        assert_eq!(rules(&input, &fake_list), before);
    }

    #[test]
    fn parses_granted_filesystems() {
        let info = "[Application]\nname=app.f10code.F10Code\n\n[Context]\nshared=network;\n\
                    filesystems=/home/u/code/p;~/notes:ro;!/home/u/x;home;xdg-download;/srv/data:create;\n\
                    [Session Bus Policy]\nfilesystems=/never\n";
        assert_eq!(app_id(info), Some("app.f10code.F10Code"));
        assert_eq!(app_id("[Application]\nname=../x\n"), None);
        assert_eq!(app_id("[Context]\nname=a.b\n"), None);
        assert_eq!(
            granted_filesystems(info, Path::new("/home/u")),
            [
                (p("/home/u/code/p"), true),
                (p("/home/u/notes"), false),
                (p("/srv/data"), true)
            ]
        );
    }

    #[test]
    fn rights_per_grant() {
        let abi = ABI::V6;
        let read = rights(Grant::Read, abi, true);
        assert!(read.contains(AccessFs::ReadFile | AccessFs::ReadDir | AccessFs::Execute));
        assert!(!read.intersects(AccessFs::WriteFile | AccessFs::MakeReg | AccessFs::RemoveFile));
        assert_eq!(rights(Grant::Write, abi, true), AccessFs::from_all(abi));
        // Directory-only rights are invalid on a file rule.
        assert_eq!(rights(Grant::Write, abi, false), AccessFs::from_file(abi));
        assert!(
            rights(Grant::Device, abi, false).contains(AccessFs::IoctlDev | AccessFs::WriteFile)
        );
    }

    /// The ruleset builds on this kernel (it is not applied here).
    #[test]
    fn ruleset_builds() {
        let abi = super::super::probe::landlock_abi();
        if abi < super::super::probe::MIN_LANDLOCK_ABI {
            return;
        }
        let rules = rules(&inputs(), &fake_list);
        ruleset(&rules, abi).unwrap();
    }
}
