//! Landlock rulesets and the last steps before Node's exec (design §9.2 step 7, §9.3).
//!
//! Rulesets are built in the gateway, before the fork (the crate allocates); the child only
//! calls `landlock_restrict_self` on the descriptor.

use std::io;
use std::os::fd::{OwnedFd, RawFd};

use landlock::{CompatLevel, Compatible, Ruleset, RulesetAttr, Scope};

pub(super) fn landlock_error(error: landlock::RulesetError) -> io::Error {
    io::Error::other(format!("Landlock: {error}"))
}

pub(super) fn ruleset_fd(created: landlock::RulesetCreated) -> io::Result<OwnedFd> {
    Option::<OwnedFd>::from(created).ok_or_else(|| io::Error::other("Landlock is not enforced"))
}

/// Servers: scopes only, no filesystem or network rules (those would break `$HOME` writes and
/// every dev server an agent starts, r2 §1). Signals and abstract sockets can't leave Node's
/// domain: no `kill` of the gateway or pasta, no admin socket.
pub fn scopes_ruleset() -> io::Result<OwnedFd> {
    let created = Ruleset::default()
        .set_compatibility(CompatLevel::HardRequirement)
        .scope(Scope::Signal | Scope::AbstractUnixSocket)
        .map_err(landlock_error)?
        .create()
        .map_err(landlock_error)?;
    ruleset_fd(created)
}

/// In the child: no_new_privs (Landlock needs it; setuid binaries stay inert for Node and
/// everything it runs), then the ruleset.
pub fn restrict_self(ruleset: Option<RawFd>) -> io::Result<()> {
    // SAFETY: prctl with integer arguments.
    if unsafe { libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) } != 0 {
        return Err(io::Error::last_os_error());
    }
    if let Some(fd) = ruleset {
        // SAFETY: a Landlock ruleset descriptor built before the fork.
        if unsafe { libc::syscall(libc::SYS_landlock_restrict_self, fd, 0) } != 0 {
            return Err(io::Error::last_os_error());
        }
    }
    Ok(())
}

#[repr(C)]
struct CapHeader {
    version: u32,
    pid: libc::c_int,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct CapData {
    effective: u32,
    permitted: u32,
    inheritable: u32,
}

const LINUX_CAPABILITY_VERSION_3: u32 = 0x2008_0522;

/// In the child, last: every capability gone. In Node's user namespace the bounding set too
/// (needs `CAP_SETPCAP` there); elsewhere the process has none to drop but the ambient and
/// inheritable sets are cleared anyway.
pub fn drop_capabilities(bounding: bool) -> io::Result<()> {
    if bounding {
        for cap in 0..64 {
            // SAFETY: prctl with integer arguments.
            if unsafe { libc::prctl(libc::PR_CAPBSET_DROP, cap, 0, 0, 0) } != 0 {
                let error = io::Error::last_os_error();
                if error.raw_os_error() == Some(libc::EINVAL) {
                    break;
                }
                return Err(error);
            }
        }
    }
    // SAFETY: prctl with integer arguments.
    if unsafe {
        libc::prctl(
            libc::PR_CAP_AMBIENT,
            libc::PR_CAP_AMBIENT_CLEAR_ALL,
            0,
            0,
            0,
        )
    } != 0
    {
        return Err(io::Error::last_os_error());
    }
    let header = CapHeader {
        version: LINUX_CAPABILITY_VERSION_3,
        pid: 0,
    };
    let data = [CapData {
        effective: 0,
        permitted: 0,
        inheritable: 0,
    }; 2];
    // SAFETY: capset with a v3 header and two data words.
    if unsafe { libc::syscall(libc::SYS_capset, &header, data.as_ptr()) } != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}
