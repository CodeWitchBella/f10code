//! User, net and mount namespaces for Node on servers (design §9.2 steps 3, 4 and 6).
//!
//! Everything the forked child uses is built before the fork: between fork and exec it makes
//! raw syscalls on these buffers only, since the gateway is multi-threaded by then.

use std::ffi::CString;
use std::io;
use std::os::unix::ffi::OsStrExt;
use std::path::{Path, PathBuf};

/// The `setgroups`, `uid_map` and `gid_map` contents: the user's own ids, not root (r2 §2).
pub struct IdMaps {
    uid: CString,
    gid: CString,
}

impl IdMaps {
    pub fn current() -> Self {
        // SAFETY: getuid/getgid have no preconditions.
        let (uid, gid) = unsafe { (libc::getuid(), libc::getgid()) };
        Self {
            uid: CString::new(format!("{uid} {uid} 1")).expect("digits"),
            gid: CString::new(format!("{gid} {gid} 1")).expect("digits"),
        }
    }
}

fn write_file(path: &std::ffi::CStr, contents: &std::ffi::CStr) -> io::Result<()> {
    // SAFETY: open/write/close on NUL-terminated buffers.
    unsafe {
        let fd = libc::open(path.as_ptr(), libc::O_WRONLY | libc::O_CLOEXEC);
        if fd < 0 {
            return Err(io::Error::last_os_error());
        }
        let bytes = contents.to_bytes();
        let written = libc::write(fd, bytes.as_ptr().cast(), bytes.len());
        let error = io::Error::last_os_error();
        libc::close(fd);
        if written != bytes.len() as isize {
            return Err(error);
        }
    }
    Ok(())
}

/// After `unshare(CLONE_NEWUSER)`: the process maps itself (needs `PR_SET_DUMPABLE` 1, or
/// `/proc/self` is root's). `setgroups` must say `deny` before an unprivileged `gid_map`.
pub fn write_id_maps(maps: &IdMaps) -> io::Result<()> {
    write_file(c"/proc/self/setgroups", c"deny")?;
    write_file(c"/proc/self/uid_map", &maps.uid)?;
    write_file(c"/proc/self/gid_map", &maps.gid)
}

/// One mount in Node's namespace, in order.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Mount {
    /// Nothing propagates back to the host.
    Private,
    /// A directory bound onto itself: a mount point can't be renamed (EBUSY), so Node can't
    /// move a protected path's ancestor aside and plant a new one (S13 H1).
    Pin(PathBuf),
    /// A mode 000 tmpfs: the gateway's state, keys and installed binary are gone for Node.
    Hide(PathBuf),
    /// Read-only bind onto itself.
    ReadOnly(PathBuf),
    /// A file bound over another (the generated `resolv.conf`).
    File { source: PathBuf, target: PathBuf },
}

/// The directories strictly between the base (`home` when `path` is under it, else `/`) and
/// `path`, outermost first.
pub fn ancestors_to_pin(home: &Path, path: &Path) -> Vec<PathBuf> {
    let base = if path.starts_with(home) && path != home {
        home
    } else {
        Path::new("/")
    };
    let mut out: Vec<PathBuf> = path
        .ancestors()
        .skip(1)
        .take_while(|dir| *dir != base && dir.starts_with(base))
        .map(Path::to_owned)
        .collect();
    out.reverse();
    out
}

/// The mount sequence for Node: private root, pins (shallowest first, so a later pin or mount
/// never hides an earlier one), then the hidden and read-only paths, then `resolv.conf`.
pub fn plan(
    home: &Path,
    hidden: &[PathBuf],
    read_only: &[PathBuf],
    resolv: Option<(PathBuf, PathBuf)>,
) -> Vec<Mount> {
    let protected: Vec<&PathBuf> = hidden.iter().chain(read_only).collect();
    let mut pins: Vec<PathBuf> = protected
        .iter()
        .flat_map(|path| ancestors_to_pin(home, path))
        .filter(|dir| !protected.contains(&dir))
        .collect();
    pins.sort_by(|a, b| {
        (a.components().count(), a.as_os_str()).cmp(&(b.components().count(), b.as_os_str()))
    });
    pins.dedup();
    let mut out = vec![Mount::Private];
    out.extend(pins.into_iter().map(Mount::Pin));
    out.extend(hidden.iter().cloned().map(Mount::Hide));
    out.extend(read_only.iter().cloned().map(Mount::ReadOnly));
    if let Some((source, target)) = resolv {
        out.push(Mount::File { source, target });
    }
    out
}

fn cstring(path: &Path) -> io::Result<CString> {
    CString::new(path.as_os_str().as_bytes())
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "a path with a NUL byte"))
}

/// The kernel's `MNT_RELATIME` in `statvfs` (musl's libc crate leaves it out).
const ST_RELATIME: libc::c_ulong = 0x1000;

/// The mount flags a user namespace may not clear on a bind of `path` (they are locked).
fn locked_flags(path: &Path) -> io::Result<libc::c_ulong> {
    let c = cstring(path)?;
    // SAFETY: statvfs into a zeroed buffer.
    let mut st: libc::statvfs = unsafe { std::mem::zeroed() };
    // SAFETY: as above.
    if unsafe { libc::statvfs(c.as_ptr(), &mut st) } != 0 {
        return Err(io::Error::last_os_error());
    }
    let map = [
        (libc::ST_NOSUID, libc::MS_NOSUID),
        (libc::ST_NODEV, libc::MS_NODEV),
        (libc::ST_NOEXEC, libc::MS_NOEXEC),
        (libc::ST_NOATIME, libc::MS_NOATIME),
        (libc::ST_NODIRATIME, libc::MS_NODIRATIME),
        (ST_RELATIME, libc::MS_RELATIME),
    ];
    Ok(map
        .iter()
        .filter(|(st_flag, _)| st.f_flag & st_flag != 0)
        .fold(0, |acc, (_, ms)| acc | ms))
}

/// A [`Mount`] as raw `mount(2)` calls.
pub struct RawMount {
    source: Option<CString>,
    target: CString,
    fstype: Option<CString>,
    flags: libc::c_ulong,
    data: Option<CString>,
    /// Then remount read-only with these (locked) flags.
    remount_ro: Option<libc::c_ulong>,
}

pub fn compile(mounts: &[Mount]) -> io::Result<Vec<RawMount>> {
    let raw = |source: Option<&Path>, target: &Path, flags| -> io::Result<RawMount> {
        Ok(RawMount {
            source: source.map(cstring).transpose()?,
            target: cstring(target)?,
            fstype: None,
            flags,
            data: None,
            remount_ro: None,
        })
    };
    mounts
        .iter()
        .map(|mount| match mount {
            Mount::Private => raw(None, Path::new("/"), libc::MS_REC | libc::MS_PRIVATE),
            Mount::Pin(dir) => raw(Some(dir), dir, libc::MS_BIND | libc::MS_REC),
            Mount::Hide(dir) => Ok(RawMount {
                source: Some(CString::from(c"f10-gateway-hidden")),
                target: cstring(dir)?,
                fstype: Some(CString::from(c"tmpfs")),
                flags: libc::MS_NOSUID | libc::MS_NODEV | libc::MS_NOEXEC,
                data: Some(CString::from(c"size=4k,mode=000")),
                remount_ro: None,
            }),
            Mount::ReadOnly(dir) => Ok(RawMount {
                remount_ro: Some(locked_flags(dir)?),
                ..raw(Some(dir), dir, libc::MS_BIND | libc::MS_REC)?
            }),
            Mount::File { source, target } => raw(Some(source), target, libc::MS_BIND),
        })
        .collect()
}

fn ptr(c: &Option<CString>) -> *const libc::c_char {
    c.as_ref().map_or(std::ptr::null(), |c| c.as_ptr())
}

/// In the child, inside its mount namespace.
pub fn apply(mounts: &[RawMount]) -> io::Result<()> {
    for m in mounts {
        // SAFETY: mount(2) on prebuilt NUL-terminated buffers.
        unsafe {
            if libc::mount(
                ptr(&m.source),
                m.target.as_ptr(),
                ptr(&m.fstype),
                m.flags,
                ptr(&m.data).cast(),
            ) != 0
            {
                return Err(io::Error::last_os_error());
            }
            if let Some(locked) = m.remount_ro
                && libc::mount(
                    std::ptr::null(),
                    m.target.as_ptr(),
                    std::ptr::null(),
                    libc::MS_REMOUNT | libc::MS_BIND | libc::MS_RDONLY | locked,
                    std::ptr::null(),
                ) != 0
            {
                return Err(io::Error::last_os_error());
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn p(s: &str) -> PathBuf {
        PathBuf::from(s)
    }

    #[test]
    fn pins_every_dir_between_home_and_the_protected_path() {
        let home = p("/home/u");
        assert_eq!(
            ancestors_to_pin(&home, &p("/home/u/.config/systemd/user")),
            [p("/home/u/.config"), p("/home/u/.config/systemd")]
        );
        assert_eq!(
            ancestors_to_pin(&home, &p("/home/u/.f10/gateway")),
            [p("/home/u/.f10")]
        );
        // Outside home: from /, never / itself.
        assert_eq!(
            ancestors_to_pin(&home, &p("/srv/f10/gateway")),
            [p("/srv"), p("/srv/f10")]
        );
        assert!(ancestors_to_pin(&home, &p("/home/u/x")).is_empty());
    }

    #[test]
    fn plan_orders_pins_before_what_they_contain() {
        let mounts = plan(
            &p("/home/u"),
            &[p("/home/u/.f10/gateway")],
            &[p("/home/u/.config/systemd/user")],
            Some((
                p("/run/user/1/f10-gateway/x/resolv.conf"),
                p("/etc/resolv.conf"),
            )),
        );
        assert_eq!(
            mounts,
            [
                Mount::Private,
                Mount::Pin(p("/home/u/.config")),
                Mount::Pin(p("/home/u/.f10")),
                Mount::Pin(p("/home/u/.config/systemd")),
                Mount::Hide(p("/home/u/.f10/gateway")),
                Mount::ReadOnly(p("/home/u/.config/systemd/user")),
                Mount::File {
                    source: p("/run/user/1/f10-gateway/x/resolv.conf"),
                    target: p("/etc/resolv.conf")
                },
            ]
        );
    }

    #[test]
    fn shared_ancestors_are_pinned_once_and_a_protected_path_is_never_pinned() {
        let mounts = plan(
            &p("/home/u"),
            &[p("/home/u/a/b/gateway")],
            &[p("/home/u/a/b"), p("/home/u/a/c/d")],
            None,
        );
        let pins: Vec<_> = mounts
            .iter()
            .filter_map(|m| match m {
                Mount::Pin(dir) => Some(dir.clone()),
                _ => None,
            })
            .collect();
        assert_eq!(pins, [p("/home/u/a"), p("/home/u/a/c")]);
    }
}
