//! What the host supports, and why a server can't be fenced (design §9.1, DECISIONS round 5:
//! a server without the full fence refuses to start, naming what is missing).

use std::os::unix::fs::MetadataExt;
use std::path::Path;

use super::namespaces::{IdMaps, write_id_maps};

/// The only pasta the gateway runs: the distribution's, which keeps its SELinux/AppArmor
/// confinement (r2 Q5a). Never a bundled or `PATH` copy.
pub const PASTA: &str = "/usr/bin/pasta";
/// `LANDLOCK_SCOPE_SIGNAL` and `LANDLOCK_SCOPE_ABSTRACT_UNIX_SOCKET` (Linux 6.12).
pub const MIN_LANDLOCK_ABI: i32 = 6;
/// Present in every Flatpak sandbox, and only there.
pub const FLATPAK_INFO: &str = "/.flatpak-info";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Probe {
    /// `Err` names the step that failed.
    pub userns: Result<(), String>,
    pub pasta: bool,
    /// 0 when Landlock is missing or off.
    pub landlock_abi: i32,
}

/// Probes once per start: a forked child tries the namespaces and the id maps Node will get.
pub fn probe() -> Probe {
    Probe {
        userns: probe_userns(),
        pasta: is_executable(Path::new(PASTA)),
        landlock_abi: landlock_abi(),
    }
}

pub fn in_flatpak() -> bool {
    Path::new(FLATPAK_INFO).exists()
}

pub fn landlock_abi() -> i32 {
    const LANDLOCK_CREATE_RULESET_VERSION: libc::c_uint = 1;
    // SAFETY: the version query takes no ruleset and returns the ABI or -1.
    let abi = unsafe {
        libc::syscall(
            libc::SYS_landlock_create_ruleset,
            std::ptr::null::<libc::c_void>(),
            0usize,
            LANDLOCK_CREATE_RULESET_VERSION,
        )
    };
    abi.max(0) as i32
}

fn is_executable(path: &Path) -> bool {
    path.metadata()
        .is_ok_and(|meta| meta.is_file() && meta.mode() & 0o111 != 0)
}

const USERNS_STEPS: [&str; 4] = [
    "unshare(CLONE_NEWUSER|CLONE_NEWNET|CLONE_NEWNS)",
    "writing the uid/gid map",
    "making / private in the mount namespace",
    "forking the probe",
];

fn probe_userns() -> Result<(), String> {
    let maps = IdMaps::current();
    // SAFETY: the child makes raw syscalls only (no allocation) and leaves with _exit.
    let pid = unsafe { libc::fork() };
    if pid < 0 {
        return Err(format!(
            "{}: {}",
            USERNS_STEPS[3],
            std::io::Error::last_os_error()
        ));
    }
    if pid == 0 {
        // SAFETY: async-signal-safe syscalls on precomputed buffers, then _exit.
        unsafe {
            if libc::unshare(libc::CLONE_NEWUSER | libc::CLONE_NEWNET | libc::CLONE_NEWNS) != 0 {
                libc::_exit(10 + errno_code());
            }
            libc::prctl(libc::PR_SET_DUMPABLE, 1);
            if write_id_maps(&maps).is_err() {
                libc::_exit(100 + errno_code());
            }
            if libc::mount(
                std::ptr::null(),
                c"/".as_ptr(),
                std::ptr::null(),
                libc::MS_REC | libc::MS_PRIVATE,
                std::ptr::null(),
            ) != 0
            {
                libc::_exit(190 + errno_code().min(9));
            }
            libc::_exit(0);
        }
    }
    let mut status = 0;
    // SAFETY: reaping our own child.
    unsafe { libc::waitpid(pid, &mut status, 0) };
    if !libc::WIFEXITED(status) {
        return Err("the user namespace probe crashed".into());
    }
    match libc::WEXITSTATUS(status) {
        0 => Ok(()),
        code @ 10..=99 => Err(step_error(0, code - 10)),
        code @ 100..=189 => Err(step_error(1, code - 100)),
        code => Err(step_error(2, code - 190)),
    }
}

/// errno, squeezed into an exit code (EPERM 1, EACCES 13, ENOSPC 28, EINVAL 22 all fit).
fn errno_code() -> i32 {
    std::io::Error::last_os_error()
        .raw_os_error()
        .unwrap_or(0)
        .clamp(0, 79)
}

fn step_error(step: usize, errno: i32) -> String {
    format!(
        "{} failed: {}",
        USERNS_STEPS[step],
        std::io::Error::from_raw_os_error(errno)
    )
}

const USERNS_FIX: &str = "On Ubuntu install the f10code-server package (its AppArmor profile lets \
     the gateway make them; if it is installed, load the profile with \
     sudo apparmor_parser -r /etc/apparmor.d/f10-gateway); elsewhere allow unprivileged user \
     namespaces (sysctl user.max_user_namespaces above 0, and kernel.unprivileged_userns_clone=1 \
     where it exists)";
const PASTA_FIX: &str = "install passt (Fedora: sudo dnf install passt; Ubuntu: sudo apt install \
     f10code-server, which depends on it, or sudo apt install passt)";

fn landlock_missing(abi: i32) -> String {
    let have = if abi == 0 {
        "Landlock is off or missing".to_owned()
    } else {
        format!("this kernel has Landlock ABI {abi}")
    };
    format!(
        "Landlock ABI {MIN_LANDLOCK_ABI} or newer is needed for the signal and abstract-socket scopes \
         and {have}: boot Linux 6.12 or newer with landlock in the lsm= list"
    )
}

/// Every reason the server fence can't be built, each with its fix; empty when it can.
pub fn server_refusals(probe: &Probe) -> Vec<String> {
    let mut out = Vec::new();
    if let Err(step) = &probe.userns {
        out.push(format!(
            "user namespaces are not available to f10-gateway ({step}). {USERNS_FIX}"
        ));
    }
    if !probe.pasta {
        out.push(format!("{PASTA} is missing: {PASTA_FIX}"));
    }
    if probe.landlock_abi < MIN_LANDLOCK_ABI {
        out.push(landlock_missing(probe.landlock_abi));
    }
    out
}

/// Flatpak: Landlock is the whole fence there (round 5).
pub fn flatpak_refusals(abi: i32) -> Vec<String> {
    if abi < MIN_LANDLOCK_ABI {
        vec![landlock_missing(abi)]
    } else {
        Vec::new()
    }
}

/// The `.deb`'s directory and binaries must be root's and writable by nobody else: that is all
/// that keeps Node from replacing the gateway there (design §9.4).
pub fn root_owned(dir: &Path, files: &[&str]) -> Result<(), String> {
    let check = |path: &Path| match path.symlink_metadata() {
        Ok(meta)
            if meta.uid() == 0 && meta.mode() & 0o022 == 0 && !meta.file_type().is_symlink() =>
        {
            Ok(())
        }
        Ok(_) => Err(format!(
            "{} must be owned by root and writable by nobody else; reinstall f10code-server",
            path.display()
        )),
        Err(error) => Err(format!("{}: {error}", path.display())),
    };
    check(dir)?;
    for file in files {
        check(&dir.join(file))?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ok() -> Probe {
        Probe {
            userns: Ok(()),
            pasta: true,
            landlock_abi: 8,
        }
    }

    #[test]
    fn a_full_host_has_no_refusal() {
        assert!(server_refusals(&ok()).is_empty());
    }

    #[test]
    fn each_missing_piece_is_named_with_its_fix() {
        let no_userns = Probe {
            userns: Err(step_error(1, libc::EPERM)),
            ..ok()
        };
        let [why] = &server_refusals(&no_userns)[..] else {
            panic!()
        };
        assert!(
            why.contains("user namespaces") && why.contains("uid/gid map"),
            "{why}"
        );
        assert!(why.contains("f10code-server") && why.contains("max_user_namespaces"));

        let no_pasta = Probe {
            pasta: false,
            ..ok()
        };
        let [why] = &server_refusals(&no_pasta)[..] else {
            panic!()
        };
        assert!(why.starts_with("/usr/bin/pasta is missing") && why.contains("install passt"));

        let old = Probe {
            landlock_abi: 5,
            ..ok()
        };
        let [why] = &server_refusals(&old)[..] else {
            panic!()
        };
        assert!(why.contains("ABI 6") && why.contains("ABI 5"), "{why}");
        let off = Probe {
            landlock_abi: 0,
            ..ok()
        };
        assert!(server_refusals(&off)[0].contains("off or missing"));

        let nothing = Probe {
            userns: Err("x".into()),
            pasta: false,
            landlock_abi: 0,
        };
        assert_eq!(server_refusals(&nothing).len(), 3, "all at once");
    }

    #[test]
    fn flatpak_needs_only_landlock() {
        assert!(flatpak_refusals(6).is_empty());
        assert_eq!(flatpak_refusals(5).len(), 1);
    }

    #[test]
    fn a_user_owned_dir_is_not_root_owned() {
        let dir = std::env::current_dir().unwrap();
        assert!(root_owned(&dir, &[]).is_err());
    }

    /// The probe runs on any Linux; on this host it says what the fence would.
    #[test]
    fn probe_answers() {
        let probe = probe();
        assert!(probe.landlock_abi >= 0);
        if let Err(step) = &probe.userns {
            assert!(USERNS_STEPS.iter().any(|s| step.contains(s)), "{step}");
        }
    }
}
