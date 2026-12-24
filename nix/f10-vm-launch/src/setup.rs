//! The broker's setup on the host: `broker install` writes its user units and the uninstall
//! script, and the broker's `remove-setup` op (or the script, once the Flatpak is gone) takes them
//! and the VM folder away again.
//!
//! Install runs from a Flatpak's deploy folder on the host, as the user:
//!   "$(flatpak info --show-location <app id>//<branch>)/files/libexec/f10-vm/f10-vm-launch" broker install
//! It reads the app id from that path and points the service at the branch's `active` link, so
//! Flatpak updates update the broker; running it again (from either branch) rewrites everything.
//! The units, the script and the VM folder's record (the service's `--vm-dir`) sit outside every
//! sandbox grant: the sandbox can't change what the broker runs or what it deletes.

use std::ffi::{CStr, OsStr};
use std::io;
use std::os::fd::{AsFd, AsRawFd, BorrowedFd, OwnedFd};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::time::Instant;

use crate::dbus::{self, Connection, Value};
use crate::{failure, sys, Failure, EXIT_SYSTEM, EXIT_USAGE};

pub const SOCKET_UNIT: &str = "f10code-vm-broker.socket";
/// Named off `f10-vm-*`, so stopping every VM unit never stops the broker.
pub const SERVICE_UNIT: &str = "f10code-vm-broker@.service";
/// The broker's own folder in `$XDG_RUNTIME_DIR/app/<app id>/`, which Flatpak shares into the
/// sandbox at the same path. The gateway's Flatpak fence lets Node connect to sockets in this
/// folder only, not to the rest of the app's runtime folder (Electron's single-instance socket):
/// keep the name in step with `BROKER_DIR` in `nix/f10-rtc-native/gateway/src/fence/mod.rs`.
pub const SOCKET_DIR: &str = "f10-vm-broker";
pub const SOCKET_NAME: &str = "broker.sock";
/// The launcher's place in the Flatpak's files (`/app`), beside the pinned Firecracker and bwrap.
const LAUNCHER_IN_FILES: &str = "libexec/f10-vm/f10-vm-launch";
/// Every running VM's watch holds a connection (a broker process) for as long as it runs; this is
/// well above the VMs one host can run at once, plus requests in flight. systemd's default is 64.
const MAX_CONNECTIONS: u32 = 512;

/// Where the units and the uninstall script go: from the environment, as the user manager reads
/// units from `$XDG_CONFIG_HOME/systemd/user`; the script's place is fixed so docs can name it.
pub struct Paths {
    pub units_dir: PathBuf,
    pub script: PathBuf,
}

fn absolute_env(name: &str) -> Option<PathBuf> {
    std::env::var_os(name)
        .filter(|value| value.as_bytes().first() == Some(&b'/'))
        .map(PathBuf::from)
}

fn home() -> Result<PathBuf, Failure> {
    absolute_env("HOME").ok_or_else(|| failure(EXIT_SYSTEM, "HOME is not set"))
}

impl Paths {
    pub fn under(home: &Path, config: Option<PathBuf>) -> Paths {
        Paths {
            units_dir: config
                .unwrap_or_else(|| home.join(".config"))
                .join("systemd/user"),
            script: home.join(".local/share/f10code-vm/uninstall"),
        }
    }

    pub fn from_env() -> Result<Paths, Failure> {
        Ok(Paths::under(&home()?, absolute_env("XDG_CONFIG_HOME")))
    }

    fn socket(&self) -> PathBuf {
        self.units_dir.join(SOCKET_UNIT)
    }

    fn service(&self) -> PathBuf {
        self.units_dir.join(SERVICE_UNIT)
    }

    fn enabled_link(&self) -> PathBuf {
        self.units_dir
            .join("sockets.target.wants")
            .join(SOCKET_UNIT)
    }
}

/// The Flatpak install a launcher binary belongs to, read off its deploy path
/// `<installation>/app/<app id>/<arch>/<branch>/<commit>/files/libexec/f10-vm/f10-vm-launch`.
#[derive(Debug, PartialEq, Eq)]
pub struct Deploy {
    pub app_id: String,
    pub branch: String,
    /// The same binary through the branch's `active` link, which updates repoint.
    pub active_launcher: PathBuf,
}

fn plain_name(value: &str) -> bool {
    !value.is_empty()
        && value != "."
        && value != ".."
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"._-".contains(&byte))
}

pub fn deploy_of(exe: &Path) -> Result<Deploy, String> {
    let not_deploy = || {
        format!(
            "{} is not in a Flatpak's deploy folder: run the install command from `flatpak info --show-location`",
            exe.display()
        )
    };
    let text = exe.to_str().ok_or_else(not_deploy)?;
    let commit_dir = text
        .strip_suffix(LAUNCHER_IN_FILES)
        .and_then(|rest| rest.strip_suffix("/files/"))
        .ok_or_else(not_deploy)?;
    let parts: Vec<&str> = commit_dir.rsplitn(6, '/').collect();
    let [_commit, branch, _arch, app_id, "app", installation] = parts.as_slice() else {
        return Err(not_deploy());
    };
    if !plain_name(app_id) || !plain_name(branch) || installation.is_empty() {
        return Err(not_deploy());
    }
    let branch_dir = &commit_dir[..commit_dir.rfind('/').unwrap_or(0)];
    Ok(Deploy {
        app_id: (*app_id).to_owned(),
        branch: (*branch).to_owned(),
        active_launcher: PathBuf::from(format!("{branch_dir}/active/files/{LAUNCHER_IN_FILES}")),
    })
}

/// The F10 home's `vm/` in the app's data, `~/.var/app/<app id>/data/f10/vm` (the sandboxed
/// server's `$XDG_DATA_HOME/f10`), with no symlink in it as far as the app folder: the broker
/// opens it through none, and symlinks up to there are the user's own (a moved `~/.var`, a
/// `/home` link), which the sandbox can't change.
pub fn vm_dir_of(home: &Path, app_id: &str) -> Result<PathBuf, Failure> {
    let app_dir = home.join(".var/app").join(app_id);
    for known in app_dir.ancestors() {
        if let Ok(real) = std::fs::canonicalize(known) {
            let rest = app_dir.strip_prefix(known).unwrap_or(Path::new(""));
            return Ok(real.join(rest).join("data/f10/vm"));
        }
    }
    Err(failure(
        EXIT_SYSTEM,
        format!("{} is missing", home.display()),
    ))
}

/// A path as one systemd unit-file word: quoted, with `%` and `$` escaped.
fn unit_word(path: &Path) -> Result<String, Failure> {
    let text = path
        .to_str()
        .filter(|text| {
            !text
                .chars()
                .any(|c| c.is_control() || c == '"' || c == '\\')
        })
        .ok_or_else(|| {
            failure(
                EXIT_USAGE,
                format!("{} has a character a unit file can't hold", path.display()),
            )
        })?;
    Ok(format!(
        "\"{}\"",
        text.replace('%', "%%").replace('$', "$$")
    ))
}

/// A path as one `sh` word.
fn sh_word(path: &Path) -> String {
    let text = String::from_utf8_lossy(path.as_os_str().as_bytes());
    format!("'{}'", text.replace('\'', r"'\''"))
}

pub fn socket_unit(app_id: &str) -> String {
    format!(
        "# Written by `f10-vm-launch broker install`; its uninstall script removes it.
[Unit]
Description=F10 Code VM broker socket

[Socket]
ListenStream=%t/app/{app_id}/{SOCKET_DIR}/{SOCKET_NAME}
SocketMode=0600
DirectoryMode=0700
Accept=yes
MaxConnections={MAX_CONNECTIONS}
RemoveOnStop=yes

[Install]
WantedBy=sockets.target
"
    )
}

pub fn service_unit(launcher: &Path, vm_dir: &Path) -> Result<String, Failure> {
    Ok(format!(
        "# Written by `f10-vm-launch broker install`; its uninstall script removes it.
# Keep it unhardened (no RestrictNamespaces=, PrivateDevices=, ProtectSystem=, NoNewPrivileges=):
# the broker's `probe` reports what this process may do as what the VM units may do.
[Unit]
Description=F10 Code VM broker
CollectMode=inactive-or-failed

[Service]
ExecStart={} broker --vm-dir {}
",
        unit_word(launcher)?,
        unit_word(vm_dir)?
    ))
}

/// Works after `flatpak uninstall`: needs only `sh`, `systemctl` and coreutils.
pub fn uninstall_script(paths: &Paths, vm_dir: &Path) -> String {
    let vm_parent = vm_dir.parent().unwrap_or(Path::new("/"));
    format!(
        r#"#!/bin/sh
# Removes F10 Code's VM setup: the VMs of its Flatpak, their folder, and the VM broker.
# Written by `f10-vm-launch broker install`, rewritten on every install; removes itself.
set -u
vm_dir={vm_dir}
vm_parent={vm_parent}
units_dir={units_dir}
script={script}

# Stop the VMs whose slot folders are in this VM folder; other F10 Code installs' VMs stay.
systemctl --user show --property=Id --property=WorkingDirectory -- 'f10-vm-*.service' 2>/dev/null |
  {{ unit= dir=
    while IFS= read -r line || [ -n "$unit$dir" ]; do
      case $line in
        Id=*) unit=${{line#Id=}} ;;
        WorkingDirectory=*) dir=${{line#WorkingDirectory=}}; dir=${{dir#[-!]}} ;;
        *) case $dir in "$vm_dir"/slots/*) systemctl --user stop -- "$unit" ;; esac
           unit= dir= ;;
      esac
    done; }}

systemctl --user disable --now {socket_unit} 2>/dev/null
systemctl --user stop 'f10code-vm-broker@*.service' 2>/dev/null
rm -f -- "$units_dir/sockets.target.wants/{socket_unit}" "$units_dir/{socket_unit}" "$units_dir/{service_unit}"
systemctl --user daemon-reload
systemctl --user reset-failed 'f10code-vm-broker*' 2>/dev/null

# Only where no symlink leads elsewhere since install, removed from inside that folder so a link
# swapped in afterwards can't redirect it. rm never follows links when recursing (GNU, and uutils
# since 0.3); uutils enforces --one-file-system from 0.10 only, but a sandbox can't mount on the host.
( cd -P -- "$vm_parent" 2>/dev/null && [ "$(pwd)" = "$vm_parent" ] &&
  rm -rf --one-file-system -- "${{vm_dir##*/}}" "${{vm_dir##*/}}"{aside}* )

rm -f -- "$script"
rmdir -- "${{script%/*}}" 2>/dev/null
echo "F10 Code's VM setup is removed."
"#,
        vm_dir = sh_word(vm_dir),
        vm_parent = sh_word(vm_parent),
        units_dir = sh_word(&paths.units_dir),
        script = sh_word(&paths.script),
        socket_unit = SOCKET_UNIT,
        service_unit = SERVICE_UNIT,
        aside = ASIDE,
    )
}

/// Writes `content` by rename unless the file holds it already; whether it changed.
fn write_if_changed(path: &Path, content: &str, mode: u32) -> io::Result<bool> {
    if std::fs::read(path).is_ok_and(|old| old == content.as_bytes())
        && std::fs::symlink_metadata(path)
            .is_ok_and(|meta| meta.permissions().mode() & 0o7777 == mode)
    {
        return Ok(false);
    }
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let pending = path.with_extension(format!("{}.pending", std::process::id()));
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(mode)
        .open(&pending)?;
    io::Write::write_all(&mut file, content.as_bytes())?;
    file.set_permissions(std::fs::Permissions::from_mode(mode))?;
    drop(file);
    std::fs::rename(&pending, path)?;
    Ok(true)
}

/// Writes the units, enables the socket (its `sockets.target.wants` link) and the uninstall
/// script; whether the socket unit changed, which needs a restart to apply.
pub fn write_setup(paths: &Paths, deploy: &Deploy, vm_dir: &Path) -> Result<bool, Failure> {
    let system = |path: &Path| {
        let shown = path.display().to_string();
        move |error: io::Error| failure(EXIT_SYSTEM, format!("{shown}: {error}"))
    };
    // Every text first: a path a unit can't hold refuses before anything is written.
    let socket = socket_unit(&deploy.app_id);
    let service = service_unit(&deploy.active_launcher, vm_dir)?;
    let script = uninstall_script(paths, vm_dir);
    let socket_changed =
        write_if_changed(&paths.socket(), &socket, 0o644).map_err(system(&paths.socket()))?;
    write_if_changed(&paths.service(), &service, 0o644).map_err(system(&paths.service()))?;
    let link = paths.enabled_link();
    if std::fs::read_link(&link).ok().as_deref() != Some(paths.socket().as_path()) {
        let made = (|| {
            std::fs::create_dir_all(link.parent().unwrap_or(Path::new("/")))?;
            match std::fs::remove_file(&link) {
                Err(error) if error.kind() != io::ErrorKind::NotFound => return Err(error),
                _ => {}
            }
            std::os::unix::fs::symlink(paths.socket(), &link)
        })();
        made.map_err(system(&link))?;
    }
    write_if_changed(&paths.script, &script, 0o700).map_err(system(&paths.script))?;
    Ok(socket_changed)
}

/// Removes the units, their link and the uninstall script (and its folder, if left empty).
pub fn remove_setup_files(paths: &Paths) -> Result<(), Failure> {
    for path in [
        paths.enabled_link(),
        paths.socket(),
        paths.service(),
        paths.script.clone(),
    ] {
        match std::fs::remove_file(&path) {
            Err(error) if error.kind() != io::ErrorKind::NotFound => {
                return Err(failure(EXIT_SYSTEM, format!("{}: {error}", path.display())))
            }
            _ => {}
        }
    }
    // Their folders too once empty, as `systemctl disable` leaves no empty `.wants`.
    for dir in [paths.enabled_link().parent(), paths.script.parent()]
        .into_iter()
        .flatten()
    {
        let _ = std::fs::remove_dir(dir);
    }
    Ok(())
}

/// The folder's entries but `.` and `..`.
fn entry_names(dir: BorrowedFd) -> io::Result<Vec<std::ffi::CString>> {
    let listed = sys::openat(Some(dir), c".", libc::O_RDONLY | libc::O_DIRECTORY)?;
    let stream = unsafe { libc::fdopendir(listed.as_raw_fd()) };
    if stream.is_null() {
        return Err(io::Error::last_os_error());
    }
    std::mem::forget(listed);
    let mut names = Vec::new();
    loop {
        let entry = unsafe { libc::readdir(stream) };
        if entry.is_null() {
            break;
        }
        let name = unsafe { CStr::from_ptr((*entry).d_name.as_ptr()) };
        if name != c"." && name != c".." {
            names.push(name.to_owned());
        }
    }
    unsafe { libc::closedir(stream) };
    Ok(names)
}

/// What a folder being deleted is called, beside the VM folder: `vm.removing-<pid>-<n>`.
const ASIDE: &str = ".removing-";

fn remove_entry(dir: BorrowedFd, name: &CStr, flags: libc::c_int) -> io::Result<()> {
    match sys::result(unsafe { libc::unlinkat(dir.as_raw_fd(), name.as_ptr(), flags) }) {
        Err(error) if error.raw_os_error() == Some(libc::ENOENT) => Ok(()),
        other => other,
    }
}

/// Moves `name` in `from` to an unused `<prefix><n>` in `to`; false if it is gone.
fn move_aside(
    from: BorrowedFd,
    name: &CStr,
    to: BorrowedFd,
    prefix: &[u8],
    n: &mut u64,
) -> io::Result<bool> {
    loop {
        let target = sys::cstring(&[prefix, n.to_string().as_bytes()].concat())?;
        *n += 1;
        let moved = sys::result(unsafe {
            libc::renameat(
                from.as_raw_fd(),
                name.as_ptr(),
                to.as_raw_fd(),
                target.as_ptr(),
            )
        });
        match moved.map_err(|error| (error.raw_os_error(), error)) {
            Ok(()) => return Ok(true),
            Err((Some(libc::ENOENT), _)) => return Ok(false),
            Err((Some(libc::ENOTEMPTY | libc::EEXIST | libc::ENOTDIR | libc::EISDIR), _)) => {}
            Err((_, error)) => return Err(error),
        }
    }
}

/// `rm -rf --one-file-system` of `name` in `dir`: never follows a symlink, and refuses to go into
/// a folder on another file system (a mount), as the sandbox may make either. A folder's own
/// folders are moved up to `name` before it goes, so however deep the sandbox nested them, a few
/// descriptors do and nothing recurses. Gives up at `until`: the sandbox can add folders all along.
fn remove_tree(dir: BorrowedFd, name: &CStr, until: Instant) -> io::Result<()> {
    // None once it is gone: what is no folder goes at once.
    let open = |dir: BorrowedFd, name: &CStr| {
        let flags = libc::O_PATH | libc::O_DIRECTORY | libc::O_NOFOLLOW;
        match sys::openat(Some(dir), name, flags) {
            Ok(child) => Ok(Some(child)),
            Err(error) if error.raw_os_error() == Some(libc::ENOENT) => Ok(None),
            Err(error) if matches!(error.raw_os_error(), Some(libc::ENOTDIR | libc::ELOOP)) => {
                remove_entry(dir, name, 0).map(|()| None)
            }
            Err(error) => Err(error),
        }
    };
    let Some(top) = open(dir, name)? else {
        return Ok(());
    };
    let device = sys::fstat(top.as_fd())?.st_dev;
    let mut moved = 0;
    loop {
        let folders = entry_names(top.as_fd())?;
        if folders.is_empty() {
            return remove_entry(dir, name, libc::AT_REMOVEDIR);
        }
        for folder in folders {
            if Instant::now() >= until {
                return Err(io::Error::other(
                    "took too long to delete; something may still be adding to it",
                ));
            }
            let Some(child) = open(top.as_fd(), &folder)? else {
                continue;
            };
            if sys::fstat(child.as_fd())?.st_dev != device {
                return Err(io::Error::other(format!(
                    "{} is on another file system",
                    folder.to_string_lossy()
                )));
            }
            // Empty ones go even where nothing may be moved out of them.
            if remove_entry(top.as_fd(), &folder, libc::AT_REMOVEDIR).is_ok() {
                continue;
            }
            for entry in entry_names(child.as_fd())? {
                if remove_entry(child.as_fd(), &entry, 0).is_err()
                    && remove_entry(child.as_fd(), &entry, libc::AT_REMOVEDIR).is_err()
                {
                    move_aside(child.as_fd(), &entry, top.as_fd(), b"", &mut moved)?;
                }
            }
            remove_entry(top.as_fd(), &folder, libc::AT_REMOVEDIR)?;
        }
    }
}

/// The folder the VM folder is in, reached through no symlink (None if it is gone), and the VM
/// folder's name.
fn vm_dir_parent(vm_dir: &Path) -> Result<Option<(OwnedFd, &[u8])>, Failure> {
    let (Some(parent), Some(name)) = (vm_dir.parent(), vm_dir.file_name()) else {
        return Err(failure(EXIT_USAGE, "the VM folder has no parent"));
    };
    match sys::open_directory_no_symlinks(parent.as_os_str()) {
        Ok(parent) => Ok(Some((parent, name.as_bytes()))),
        Err(error) if error.raw_os_error() == Some(libc::ENOENT) => Ok(None),
        Err(error) => Err(vm_dir_failure(vm_dir)(error)),
    }
}

fn vm_dir_failure(vm_dir: &Path) -> impl Fn(io::Error) -> Failure + '_ {
    move |error| failure(EXIT_SYSTEM, format!("{}: {error}", vm_dir.display()))
}

/// Renames the broker's VM folder, for [`delete_set_aside`]; false if there is none. Quick
/// whatever the folder holds, so it is done under the slot map's lock.
pub fn set_vm_dir_aside(vm_dir: &Path) -> Result<bool, Failure> {
    let Some((parent, name)) = vm_dir_parent(vm_dir)? else {
        return Ok(false);
    };
    let prefix = [name, format!("{ASIDE}{}-", std::process::id()).as_bytes()].concat();
    sys::cstring(name)
        .and_then(|name| move_aside(parent.as_fd(), &name, parent.as_fd(), &prefix, &mut 0))
        .map_err(vm_dir_failure(vm_dir))
}

/// Deletes every VM folder set aside, also by a removal that failed.
pub fn delete_set_aside(vm_dir: &Path, until: Instant) -> Result<(), Failure> {
    let Some((parent, name)) = vm_dir_parent(vm_dir)? else {
        return Ok(());
    };
    let prefix = [name, ASIDE.as_bytes()].concat();
    entry_names(parent.as_fd())
        .and_then(|names| {
            names
                .iter()
                .filter(|name| name.to_bytes().starts_with(&prefix))
                .try_for_each(|name| remove_tree(parent.as_fd(), name, until))
        })
        .map_err(vm_dir_failure(vm_dir))
}

/// Runs a manager method that queues a job and waits for it; subscribed already.
pub fn run_job(bus: &mut Connection, method: &str, unit: &str) -> Result<(), Failure> {
    let refused = |error: dbus::BusError| {
        failure(
            EXIT_SYSTEM,
            format!("systemd's {method}: {}", bus_text(error)),
        )
    };
    let mut body = dbus::Writer::default();
    body.str(unit);
    body.str("replace");
    let reply = bus
        .call(MANAGER_PATH, MANAGER, method, "ss", &body.bytes)
        .map_err(refused)?;
    let job = reply
        .first()
        .and_then(Value::str)
        .unwrap_or_default()
        .to_owned();
    loop {
        let signal = bus.next_signal(None).map_err(refused)?;
        if !signal.is_signal(MANAGER, "JobRemoved") {
            continue;
        }
        if let [_, path, _, result] = signal.body.as_slice() {
            if path.str() == Some(&job) {
                return match result.str() {
                    Some("done") => Ok(()),
                    other => Err(failure(
                        EXIT_SYSTEM,
                        format!(
                            "systemd's {method} of {unit} ended with {}",
                            other.unwrap_or_default()
                        ),
                    )),
                };
            }
        }
    }
}

fn bus_text(error: dbus::BusError) -> String {
    match error {
        dbus::BusError::Connect(message) => message,
        dbus::BusError::Call {
            dbus_error,
            message,
        } => format!(
            "{}{message}",
            dbus_error.map_or(String::new(), |name| format!("{name}: "))
        ),
        dbus::BusError::Interrupted => "interrupted".into(),
    }
}

const MANAGER_PATH: &str = "/org/freedesktop/systemd1";
const MANAGER: &str = "org.freedesktop.systemd1.Manager";

/// Has the user manager reread its unit files.
pub fn reload(bus: &mut Connection) -> Result<(), Failure> {
    bus.call(MANAGER_PATH, MANAGER, "Reload", "", &[])
        .map(drop)
        .map_err(|error| {
            failure(
                EXIT_SYSTEM,
                format!("systemd's Reload: {}", bus_text(error)),
            )
        })
}

/// Whether `flatpak permission-show <app id>`'s tab-separated rows hold a choice on self-updates.
fn has_update_choice(rows: &str, app_id: &str) -> bool {
    rows.lines().any(|row| {
        let mut columns = row.split('\t');
        [columns.next(), columns.next(), columns.next()]
            == [Some("flatpak"), Some("updates"), Some(app_id)]
    })
}

/// Lets the app update itself through Flatpak's portal, unless the user already chose. The portal
/// would ask, but outside GNOME it may pick a dialog that can't open. The permission lives on the
/// host, and only from here: a sandbox that could write it could grant any app anything.
/// Whether this allowed it.
fn allow_updates(app_id: &str) -> Result<bool, String> {
    let flatpak = |args: &[&str]| {
        let output = std::process::Command::new("flatpak")
            .args(args)
            .stdin(std::process::Stdio::null())
            .output()
            .map_err(|error| format!("flatpak: {error}"))?;
        if output.status.success() {
            Ok(String::from_utf8_lossy(&output.stdout).into_owned())
        } else {
            Err(String::from_utf8_lossy(&output.stderr).trim().to_owned())
        }
    };
    if has_update_choice(&flatpak(&["permission-show", app_id])?, app_id) {
        return Ok(false);
    }
    flatpak(&["permission-set", "flatpak", "updates", app_id, "yes"]).map(|_| true)
}

/// `f10-vm-launch broker install`, on the host from a Flatpak's deploy folder.
pub fn install() -> Result<(), Failure> {
    if Path::new("/.flatpak-info").exists() {
        return Err(failure(
            EXIT_USAGE,
            "broker install runs on the host, not inside a Flatpak sandbox",
        ));
    }
    let exe = sys::readlink(c"/proc/self/exe")
        .map_err(|error| failure(EXIT_SYSTEM, format!("/proc/self/exe: {error}")))?;
    let exe = PathBuf::from(OsStr::from_bytes(&exe));
    let deploy = deploy_of(&exe).map_err(|message| failure(EXIT_USAGE, message))?;
    let same_file = |a: &Path, b: &Path| match (std::fs::metadata(a), std::fs::metadata(b)) {
        (Ok(a), Ok(b)) => {
            use std::os::unix::fs::MetadataExt;
            a.dev() == b.dev() && a.ino() == b.ino()
        }
        _ => false,
    };
    if !same_file(&exe, &deploy.active_launcher) {
        return Err(failure(
            EXIT_USAGE,
            format!(
                "{} is not the branch's active commit: run the install command `flatpak info --show-location {}//{}` gives",
                exe.display(),
                deploy.app_id,
                deploy.branch
            ),
        ));
    }
    let paths = Paths::from_env()?;
    let vm_dir = vm_dir_of(&home()?, &deploy.app_id)?;
    let socket_changed = write_setup(&paths, &deploy, &vm_dir)?;

    let socket = crate::broker::manager_socket()?;
    let mut bus = Connection::open(&socket).map_err(|error| {
        failure(
            EXIT_SYSTEM,
            format!("the systemd user manager: {}", bus_text(error)),
        )
    })?;
    bus.call(MANAGER_PATH, MANAGER, "Subscribe", "", &[])
        .map_err(|error| {
            failure(
                EXIT_SYSTEM,
                format!("systemd's Subscribe: {}", bus_text(error)),
            )
        })?;
    reload(&mut bus)?;
    // A running socket keeps its old listener until restarted; broker processes keep running.
    let method = if socket_changed {
        "RestartUnit"
    } else {
        "StartUnit"
    };
    run_job(&mut bus, method, SOCKET_UNIT)?;

    println!(
        "F10 Code's VM broker is installed for {}//{}.\n\
         VM folder: {}\n\
         To remove the VM setup, even after `flatpak uninstall`: {}",
        deploy.app_id,
        deploy.branch,
        vm_dir.display(),
        paths.script.display()
    );
    let app_id = &deploy.app_id;
    match allow_updates(app_id) {
        Ok(true) => println!(
            "F10 Code may now update itself from inside the app. To stop that: \
             flatpak permission-set flatpak updates {app_id} no"
        ),
        Ok(false) => {}
        // VMs work without it.
        Err(message) => eprintln!(
            "Couldn't allow F10 Code to update itself from inside the app ({message}). To allow it: \
             flatpak permission-set flatpak updates {app_id} yes"
        ),
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;
    use std::time::Duration;

    const EXE: &str = "/home/u/.local/share/flatpak/app/app.f10code.F10Code/x86_64/stable/0123abcd/files/libexec/f10-vm/f10-vm-launch";

    /// A scratch home, removed when dropped.
    struct Scratch(PathBuf);

    impl Scratch {
        fn new(name: &str) -> Scratch {
            let dir =
                std::env::temp_dir().join(format!("f10-setup-test-{name}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(dir.join("home")).unwrap();
            Scratch(std::fs::canonicalize(dir).unwrap())
        }

        fn home(&self) -> PathBuf {
            self.0.join("home")
        }

        fn paths(&self) -> Paths {
            Paths::under(&self.home(), None)
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn deploy() -> Deploy {
        deploy_of(Path::new(EXE)).unwrap()
    }

    #[test]
    fn reads_the_install_off_the_deploy_path() {
        assert_eq!(
            deploy(),
            Deploy {
                app_id: "app.f10code.F10Code".into(),
                branch: "stable".into(),
                active_launcher: "/home/u/.local/share/flatpak/app/app.f10code.F10Code/x86_64/stable/active/files/libexec/f10-vm/f10-vm-launch".into(),
            }
        );
        let system = "/var/lib/flatpak/app/app.f10code.F10Code/x86_64/nightly/fe/files/libexec/f10-vm/f10-vm-launch";
        assert_eq!(deploy_of(Path::new(system)).unwrap().branch, "nightly");
        for outside in [
            "/nix/store/abc-f10-vm-launch/bin/f10-vm-launch",
            "/usr/libexec/f10-vm/f10-vm-launch",
            "/app/libexec/f10-vm/f10-vm-launch",
            "/x/notapp/app.f10code.F10Code/x86_64/stable/c/files/libexec/f10-vm/f10-vm-launch",
            "/x/app/a b/x86_64/stable/c/files/libexec/f10-vm/f10-vm-launch",
            "/x/app/../x86_64/stable/c/files/libexec/f10-vm/f10-vm-launch",
        ] {
            assert!(deploy_of(Path::new(outside)).is_err(), "{outside}");
        }
    }

    #[test]
    fn the_units_run_the_active_launcher_on_the_apps_vm_folder() {
        let socket = socket_unit("app.f10code.F10Code");
        assert!(
            socket.contains("ListenStream=%t/app/app.f10code.F10Code/f10-vm-broker/broker.sock\n")
        );
        assert!(socket.contains("DirectoryMode=0700\n"));
        assert!(socket.contains("Accept=yes\n"));
        assert!(socket.contains("SocketMode=0600\n"));
        assert!(socket.contains("MaxConnections=512\n"));
        // Stopped or removed, no socket file is left for a server to connect to.
        assert!(socket.contains("RemoveOnStop=yes\n"));
        assert!(socket.contains("WantedBy=sockets.target\n"));

        let vm_dir = Path::new("/home/u/.var/app/app.f10code.F10Code/data/f10/vm");
        let service = service_unit(&deploy().active_launcher, vm_dir).unwrap();
        assert!(service.contains(
            "\nExecStart=\"/home/u/.local/share/flatpak/app/app.f10code.F10Code/x86_64/stable/active/files/libexec/f10-vm/f10-vm-launch\" broker --vm-dir \"/home/u/.var/app/app.f10code.F10Code/data/f10/vm\"\n"
        ));
        // Unhardened: the broker's probe describes its own process.
        for hardening in [
            "Restrict",
            "Private",
            "Protect",
            "NoNewPrivileges",
            "Capability",
        ] {
            assert!(!service.contains(&format!("\n{hardening}")), "{hardening}");
        }

        let odd = service_unit(Path::new("/h/50%/$HOME/x"), vm_dir).unwrap();
        assert!(odd.contains("ExecStart=\"/h/50%%/$$HOME/x\" broker"));
        for refused in ["/h/a\"b", "/h/a\\b", "/h/a\nExecStartPre=/bin/sh"] {
            assert_eq!(
                service_unit(Path::new(refused), vm_dir).map_err(|f| f.code),
                Err(EXIT_USAGE)
            );
        }
    }

    #[test]
    fn finds_the_vm_folder_without_symlinks_up_to_the_app_folder() {
        let scratch = Scratch::new("vm-dir");
        let home = scratch.home();
        let id = "app.f10code.F10Code";
        // The app never ran: no ~/.var yet.
        assert_eq!(
            vm_dir_of(&home, id).unwrap(),
            home.join(".var/app/app.f10code.F10Code/data/f10/vm")
        );
        // A moved ~/.var is the user's own link: resolved.
        std::fs::create_dir_all(scratch.0.join("disk/var/app").join(id)).unwrap();
        symlink(scratch.0.join("disk/var"), home.join(".var")).unwrap();
        assert_eq!(
            vm_dir_of(&home, id).unwrap(),
            scratch
                .0
                .join("disk/var/app/app.f10code.F10Code/data/f10/vm")
        );
        // Below the app folder is the sandbox's: left as is, for the broker to refuse.
        std::fs::create_dir_all(scratch.0.join("elsewhere")).unwrap();
        symlink(
            scratch.0.join("elsewhere"),
            scratch.0.join("disk/var/app").join(id).join("data"),
        )
        .unwrap();
        assert_eq!(
            vm_dir_of(&home, id).unwrap(),
            scratch
                .0
                .join("disk/var/app/app.f10code.F10Code/data/f10/vm")
        );
    }

    #[test]
    fn finds_only_this_apps_choice_on_updates() {
        let has = |rows| has_update_choice(rows, "app.f10code.F10Code");
        assert!(has("flatpak\tupdates\tapp.f10code.F10Code\tyes\t0x00\n"));
        assert!(has(
            "devices\tcamera\tapp.f10code.F10Code\tyes\t0x00\nflatpak\tupdates\tapp.f10code.F10Code\tno\t0x00\n"
        ));
        assert!(!has(""));
        assert!(!has("devices\tcamera\tapp.f10code.F10Code\tno\t0x00\n"));
        assert!(!has("flatpak\tupdates\tapp.f10code.F10CodeX\tno\t0x00\n"));
    }

    #[test]
    fn installs_and_reinstalls_the_same_files() {
        let scratch = Scratch::new("install");
        let paths = scratch.paths();
        let vm_dir = scratch
            .home()
            .join(".var/app/app.f10code.F10Code/data/f10/vm");
        assert!(write_setup(&paths, &deploy(), &vm_dir).unwrap());
        let units = scratch.home().join(".config/systemd/user");
        let read = |name: &str| std::fs::read_to_string(units.join(name)).unwrap();
        assert_eq!(read(SOCKET_UNIT), socket_unit("app.f10code.F10Code"));
        assert_eq!(
            read(SERVICE_UNIT),
            service_unit(&deploy().active_launcher, &vm_dir).unwrap()
        );
        assert_eq!(
            std::fs::read_link(units.join("sockets.target.wants").join(SOCKET_UNIT)).unwrap(),
            units.join(SOCKET_UNIT)
        );
        let script = scratch.home().join(".local/share/f10code-vm/uninstall");
        assert_eq!(
            std::fs::read_to_string(&script).unwrap(),
            uninstall_script(&paths, &vm_dir)
        );
        assert_eq!(
            std::fs::metadata(&script).unwrap().permissions().mode() & 0o7777,
            0o700
        );
        let snapshot = |paths: &Paths| {
            [paths.socket(), paths.service(), paths.script.clone()]
                .map(|path| std::fs::read(path).unwrap())
        };
        let before = snapshot(&paths);

        // Again: nothing changes, the socket needs no restart.
        assert!(!write_setup(&paths, &deploy(), &vm_dir).unwrap());
        assert_eq!(snapshot(&paths), before);

        // From the other branch: the service switches, the socket stays.
        let nightly = deploy_of(Path::new(&EXE.replace("/stable/", "/nightly/"))).unwrap();
        assert!(!write_setup(&paths, &nightly, &vm_dir).unwrap());
        assert!(read(SERVICE_UNIT).contains("/x86_64/nightly/active/files/"));
        assert_eq!(read(SOCKET_UNIT), socket_unit("app.f10code.F10Code"));

        // A changed socket (another app id) is reported, for a restart.
        let other = deploy_of(Path::new(
            &EXE.replace("app.f10code.F10Code", "cz.example.T"),
        ))
        .unwrap();
        assert!(write_setup(&paths, &other, &vm_dir).unwrap());

        remove_setup_files(&paths).unwrap();
        assert!(!paths.socket().exists() && !paths.service().exists());
        assert!(std::fs::symlink_metadata(paths.enabled_link()).is_err());
        assert!(!paths.script.parent().unwrap().exists());
        assert!(!paths.enabled_link().parent().unwrap().exists());
        assert!(paths.units_dir.exists());
        // Already gone: still fine.
        remove_setup_files(&paths).unwrap();
    }

    #[test]
    fn the_script_names_its_own_vm_folder_units_and_self() {
        let paths = Paths::under(Path::new("/home/o'neil"), Some("/cfg".into()));
        let vm_dir = Path::new("/home/o'neil/.var/app/app.f10code.F10Code/data/f10/vm");
        let script = uninstall_script(&paths, vm_dir);
        assert!(script.starts_with("#!/bin/sh\n"));
        assert!(script
            .contains("\nvm_dir='/home/o'\\''neil/.var/app/app.f10code.F10Code/data/f10/vm'\n"));
        assert!(script
            .contains("\nvm_parent='/home/o'\\''neil/.var/app/app.f10code.F10Code/data/f10'\n"));
        assert!(script.contains("\nunits_dir='/cfg/systemd/user'\n"));
        assert!(script.contains("\nscript='/home/o'\\''neil/.local/share/f10code-vm/uninstall'\n"));
        assert!(script.contains("systemctl --user disable --now f10code-vm-broker.socket"));
        assert!(script.contains("cd -P -- \"$vm_parent\""));
        assert!(script.contains("rm -rf --one-file-system -- \"${vm_dir##*/}\""));
        assert!(script.contains("rm -f -- \"$script\""));
    }

    /// The script, run with a fake `systemctl` on `PATH` that records its calls.
    #[test]
    fn the_script_stops_only_its_vms_and_removes_everything() {
        let scratch = Scratch::new("script");
        let paths = scratch.paths();
        let vm_dir = scratch
            .home()
            .join(".var/app/app.f10code.F10Code/data/f10/vm");
        std::fs::create_dir_all(vm_dir.join("slots/00000/run")).unwrap();
        std::fs::write(vm_dir.join("slots/00000/firecracker.log"), "").unwrap();
        let other_home = scratch.0.join("other/vm");
        std::fs::create_dir_all(&other_home).unwrap();
        write_setup(&paths, &deploy(), &vm_dir).unwrap();

        let bin = scratch.0.join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        let log = scratch.0.join("calls");
        let fake = format!(
            "#!/bin/sh\necho \"$*\" >> '{}'\ncase \"$*\" in *show*) printf 'Id=f10-vm-00000000000000aa.service\\nWorkingDirectory=!{}/slots/00000\\n\\nId=f10-vm-00000000000000cc.service\\nWorkingDirectory={}/slots/00001\\n\\nWorkingDirectory={}/slots/00003\\nId=f10-vm-00000000000000bb.service\\n' ;; esac\n",
            log.display(),
            vm_dir.display(),
            vm_dir.display(),
            other_home.display()
        );
        let systemctl = bin.join("systemctl");
        std::fs::write(&systemctl, fake).unwrap();
        std::fs::set_permissions(&systemctl, std::fs::Permissions::from_mode(0o755)).unwrap();

        let path = format!(
            "{}:{}",
            bin.display(),
            std::env::var("PATH").unwrap_or_default()
        );
        let output = std::process::Command::new("sh")
            .arg(&paths.script)
            .env("PATH", path)
            .output()
            .unwrap();
        assert!(output.status.success(), "{output:?}");

        let calls = std::fs::read_to_string(&log).unwrap();
        assert!(
            calls.contains("--user stop -- f10-vm-00000000000000aa.service\n"),
            "{calls}"
        );
        assert!(
            calls.contains("--user stop -- f10-vm-00000000000000cc.service\n"),
            "{calls}"
        );
        assert!(!calls.contains("00000000000000bb"), "{calls}");
        assert!(calls.contains("--user disable --now f10code-vm-broker.socket\n"));
        assert!(calls.contains("--user daemon-reload\n"));
        assert!(!vm_dir.exists());
        assert!(vm_dir.parent().unwrap().exists());
        assert!(other_home.exists());
        assert!(!paths.socket().exists() && !paths.service().exists());
        assert!(std::fs::symlink_metadata(paths.enabled_link()).is_err());
        assert!(!paths.script.exists());
    }

    #[test]
    fn the_script_keeps_a_vm_folder_reached_through_a_new_symlink() {
        let scratch = Scratch::new("script-link");
        let paths = scratch.paths();
        let app = scratch.home().join(".var/app/app.f10code.F10Code");
        let vm_dir = app.join("data/f10/vm");
        write_setup(&paths, &deploy(), &vm_dir).unwrap();
        // After install, the sandbox swapped its `data` for a link to the user's files.
        let victim = scratch.0.join("victim/f10/vm");
        std::fs::create_dir_all(&victim).unwrap();
        std::fs::create_dir_all(&app).unwrap();
        symlink(scratch.0.join("victim"), app.join("data")).unwrap();

        let bin = scratch.0.join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        std::fs::write(bin.join("systemctl"), "#!/bin/sh\n").unwrap();
        std::fs::set_permissions(
            bin.join("systemctl"),
            std::fs::Permissions::from_mode(0o755),
        )
        .unwrap();
        let output = std::process::Command::new("sh")
            .arg(&paths.script)
            .env(
                "PATH",
                format!(
                    "{}:{}",
                    bin.display(),
                    std::env::var("PATH").unwrap_or_default()
                ),
            )
            .output()
            .unwrap();
        assert!(output.status.success(), "{output:?}");
        assert!(victim.exists());
        assert!(!paths.script.exists());
    }

    /// The real `rm` on `PATH`.
    fn real_rm() -> PathBuf {
        std::env::var("PATH")
            .unwrap_or_default()
            .split(':')
            .map(|dir| Path::new(dir).join("rm"))
            .find(|path| path.is_file())
            .unwrap()
    }

    #[test]
    fn the_script_removes_from_inside_the_checked_folder() {
        let scratch = Scratch::new("script-race");
        let paths = scratch.paths();
        let app = scratch.home().join(".var/app/app.f10code.F10Code");
        let vm_dir = app.join("data/f10/vm");
        std::fs::create_dir_all(vm_dir.join("slots/00000")).unwrap();
        write_setup(&paths, &deploy(), &vm_dir).unwrap();
        let victim = scratch.0.join("victim");
        std::fs::create_dir_all(victim.join("f10/vm/keep")).unwrap();

        // A still-running sandbox swaps `data` for a link between the script's check and its rm.
        let bin = scratch.0.join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        std::fs::write(bin.join("systemctl"), "#!/bin/sh\n").unwrap();
        let rm = format!(
            "#!/bin/sh\ncase \"$*\" in *-rf*) mv '{app}/data' '{app}/data.moved'; ln -s '{victim}' '{app}/data' ;; esac\nexec '{real}' \"$@\"\n",
            app = app.display(),
            victim = victim.display(),
            real = real_rm().display()
        );
        std::fs::write(bin.join("rm"), rm).unwrap();
        for name in ["systemctl", "rm"] {
            std::fs::set_permissions(bin.join(name), std::fs::Permissions::from_mode(0o755))
                .unwrap();
        }
        let output = std::process::Command::new("sh")
            .arg(&paths.script)
            .env(
                "PATH",
                format!(
                    "{}:{}",
                    bin.display(),
                    std::env::var("PATH").unwrap_or_default()
                ),
            )
            .output()
            .unwrap();
        assert!(output.status.success(), "{output:?}");
        assert!(victim.join("f10/vm/keep").exists());
        assert!(!app.join("data.moved/f10/vm").exists());
        assert!(app.join("data.moved/f10").exists());
    }

    fn soon() -> Instant {
        Instant::now() + Duration::from_secs(60)
    }

    #[test]
    fn a_refused_path_writes_nothing() {
        let scratch = Scratch::new("refused");
        let paths = scratch.paths();
        let refused = write_setup(&paths, &deploy(), Path::new("/home/u\"/vm"));
        assert_eq!(refused.map_err(|f| f.code), Err(EXIT_USAGE));
        assert!(!paths.units_dir.exists());
        assert!(!paths.script.exists());
    }

    /// Audit K7: the sandbox nests folders deeper than there are descriptors for.
    #[test]
    fn removes_a_vm_folder_however_deep() {
        let scratch = Scratch::new("deep");
        let vm_dir = scratch.0.join("vm");
        std::fs::create_dir(&vm_dir).unwrap();
        let mut at = sys::open_directory_no_symlinks(vm_dir.as_os_str()).unwrap();
        for _ in 0..5_000 {
            sys::ensure_directory(at.as_fd(), c"d", 0o700).unwrap();
            sys::ensure_symlink(at.as_fd(), c"l", c"/").unwrap();
            at = sys::openat(Some(at.as_fd()), c"d", libc::O_PATH | libc::O_DIRECTORY).unwrap();
        }
        assert!(set_vm_dir_aside(&vm_dir).unwrap());
        // The sandbox may keep adding folders: it gives up, and the next removal goes on.
        let late = delete_set_aside(&vm_dir, Instant::now()).unwrap_err();
        assert!(late.message.contains("took too long"));
        delete_set_aside(&vm_dir, soon()).unwrap();
        assert_eq!(std::fs::read_dir(&scratch.0).unwrap().count(), 1, "home");
    }

    #[test]
    fn removes_the_vm_folder_without_following_symlinks() {
        let scratch = Scratch::new("remove");
        let vm_dir = scratch.0.join("data/f10/vm");
        let outside = scratch.0.join("outside");
        std::fs::create_dir_all(vm_dir.join("slots/00000/run")).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(outside.join("keep"), "").unwrap();
        std::fs::write(vm_dir.join("slots/00000/firecracker.log"), "").unwrap();
        std::fs::write(vm_dir.join("slots/00000/run/api.sock"), "").unwrap();
        std::fs::set_permissions(
            vm_dir.join("slots/00000/firecracker.log"),
            std::fs::Permissions::from_mode(0o400),
        )
        .unwrap();
        symlink(&outside, vm_dir.join("slots/00000/link")).unwrap();
        symlink(outside.join("keep"), vm_dir.join("file-link")).unwrap();

        let remove_vm_dir = |vm_dir: &Path| -> Result<(), Failure> {
            set_vm_dir_aside(vm_dir)?;
            assert!(std::fs::symlink_metadata(vm_dir).is_err());
            delete_set_aside(vm_dir, soon())
        };
        // Another removal got no further than this.
        let left = scratch.0.join("data/f10/vm.removing-1-0");
        std::fs::create_dir_all(left.join("0/0")).unwrap();
        remove_vm_dir(&vm_dir).unwrap();
        assert!(!left.exists());
        assert_eq!(
            std::fs::read_dir(vm_dir.parent().unwrap()).unwrap().count(),
            0
        );
        assert!(outside.join("keep").exists());
        // Gone already: nothing to do.
        remove_vm_dir(&vm_dir).unwrap();
        std::fs::remove_dir_all(scratch.0.join("data")).unwrap();
        remove_vm_dir(&vm_dir).unwrap();

        // A symlink on the way (made by the sandbox) refuses, and deletes nothing.
        std::fs::create_dir_all(outside.join("f10/vm")).unwrap();
        symlink(&outside, scratch.0.join("data")).unwrap();
        assert_eq!(remove_vm_dir(&vm_dir).map_err(|f| f.code), Err(EXIT_SYSTEM));
        assert!(outside.join("f10/vm").exists());

        // `vm` itself a symlink: only the link goes.
        std::fs::remove_file(scratch.0.join("data")).unwrap();
        std::fs::create_dir_all(scratch.0.join("data/f10")).unwrap();
        symlink(&outside, &vm_dir).unwrap();
        remove_vm_dir(&vm_dir).unwrap();
        assert!(std::fs::symlink_metadata(&vm_dir).is_err());
        assert!(outside.join("keep").exists());
    }
}
