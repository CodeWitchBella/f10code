//! The Landlock domain Firecracker runs in, from the slot directory's fixed layout
//! (`IN_DIRECTORY` in packages/vm-firecracker/src/FirecrackerVmRuntime.ts).

use std::ffi::CStr;
use std::os::fd::{AsFd, BorrowedFd, OwnedFd};

use landlock::{
    make_bitflags, Access, AccessFs, AccessNet, BitFlags, PathBeneath, Ruleset, RulesetAttr,
    RulesetCreatedAttr, RulesetStatus, Scope, ABI,
};

use crate::sys;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Grant {
    /// Boot links, layer and setup images: store files other VMs link too.
    Read,
    /// Its disk and logs.
    ReadWrite,
    /// `hibernation/`: snapshot files, made and rewritten.
    Snapshots,
    /// `run/`: bind its sockets, and connect to those there.
    Sockets,
}

/// What Firecracker gets in the slot directory, by name; anything else there it can't reach.
pub fn layout(writable_setup: bool) -> [(&'static CStr, Grant); 13] {
    [
        (c"vmlinux", Grant::Read),
        (c"rootfs.ext4", Grant::Read),
        (c"agent.sqfs", Grant::Read),
        (c"claude.sqfs", Grant::Read),
        (c"user-config.sqfs", Grant::Read),
        (c"layer.sqfs", Grant::Read),
        // A setup build's output is the build's own; otherwise it is the store's.
        (
            c"setup.img",
            if writable_setup {
                Grant::ReadWrite
            } else {
                Grant::Read
            },
        ),
        (c"home.img", Grant::Read),
        (c"data.ext4", Grant::ReadWrite),
        (c"firecracker.log", Grant::ReadWrite),
        (c"serial.log", Grant::ReadWrite),
        (c"hibernation", Grant::Snapshots),
        (c"run", Grant::Sockets),
    ]
}

fn rights(grant: Grant) -> BitFlags<AccessFs> {
    match grant {
        Grant::Read => AccessFs::ReadFile.into(),
        Grant::ReadWrite => make_bitflags!(AccessFs::{ReadFile | WriteFile | Truncate}),
        Grant::Snapshots => {
            make_bitflags!(AccessFs::{ReadFile | ReadDir | WriteFile | Truncate | MakeReg})
        }
        Grant::Sockets => make_bitflags!(AccessFs::{MakeSock | ResolveUnix}),
    }
}

fn is_directory(grant: Grant) -> bool {
    matches!(grant, Grant::Snapshots | Grant::Sockets)
}

/// Opens `name` in `dir` for a rule, if it is there as the kind of file `kind` says. A link or
/// anything else gets no rule, so what it points to stays out of reach.
fn rule_target(
    dir: Option<BorrowedFd>,
    name: &CStr,
    kind: libc::mode_t,
) -> Result<Option<OwnedFd>, String> {
    let fd = match sys::openat(dir, name, libc::O_PATH | libc::O_NOFOLLOW) {
        Ok(fd) => fd,
        Err(error) if error.raw_os_error() == Some(libc::ENOENT) => return Ok(None),
        Err(error) => return Err(format!("{}: {error}", name.to_string_lossy())),
    };
    let stat =
        sys::fstat(fd.as_fd()).map_err(|error| format!("{}: {error}", name.to_string_lossy()))?;
    Ok(sys::is_type(&stat, kind).then_some(fd))
}

/// Confines this process, and what it execs, to running `firecracker` on the slot directory
/// `work` and `/dev/kvm`: no other file, no TCP or UDP, no signal or abstract socket out of the
/// domain. Sets no_new_privs. Refuses rather than run without Landlock.
pub fn restrict(
    work: BorrowedFd,
    firecracker: BorrowedFd,
    writable_setup: bool,
) -> Result<i32, String> {
    let abi = sys::landlock_abi();
    if abi < 1 {
        return Err(
            "Landlock is unavailable or disabled, refusing to run Firecracker unconfined".into(),
        );
    }
    let mut grants: Vec<(OwnedFd, BitFlags<AccessFs>)> = Vec::new();
    for (name, grant) in layout(writable_setup) {
        let kind = if is_directory(grant) {
            libc::S_IFDIR
        } else {
            libc::S_IFREG
        };
        if let Some(fd) = rule_target(Some(work), name, kind)? {
            grants.push((fd, rights(grant)));
        }
    }
    let kvm = rule_target(None, c"/dev/kvm", libc::S_IFCHR)?.ok_or("/dev/kvm is missing")?;
    grants.push((
        kvm,
        make_bitflags!(AccessFs::{ReadFile | WriteFile | IoctlDev}),
    ));

    let landlock = |error: landlock::RulesetError| format!("Landlock: {error}");
    let status = Ruleset::default()
        .handle_access(AccessFs::from_all(ABI::V10))
        .map_err(landlock)?
        .handle_access(AccessNet::from_all(ABI::V10))
        .map_err(landlock)?
        .scope(Scope::AbstractUnixSocket | Scope::Signal)
        .map_err(landlock)?
        .create()
        .map_err(landlock)?
        .add_rules(
            grants
                .iter()
                .map(|(fd, access)| Ok(PathBeneath::new(fd, *access))),
        )
        .map_err(landlock)?
        .add_rule(PathBeneath::new(
            firecracker,
            make_bitflags!(AccessFs::{ReadFile | Execute}),
        ))
        .map_err(landlock)?
        .restrict_self()
        .map_err(landlock)?;
    if status.ruleset == RulesetStatus::NotEnforced || !status.no_new_privs {
        return Err("Landlock did not apply, refusing to run Firecracker unconfined".into());
    }
    Ok(abi)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_disk_logs_and_snapshots_are_writable() {
        for (name, grant) in layout(false) {
            let writable = rights(grant)
                .intersects(make_bitflags!(AccessFs::{WriteFile | Truncate | MakeReg | MakeSock}));
            let expected = matches!(
                name.to_bytes(),
                b"data.ext4" | b"firecracker.log" | b"serial.log" | b"hibernation" | b"run"
            );
            assert_eq!(writable, expected, "{name:?}");
        }
        let setup = |writable| {
            layout(writable)
                .into_iter()
                .find(|(n, _)| *n == c"setup.img")
                .unwrap()
                .1
        };
        assert_eq!(setup(false), Grant::Read);
        assert_eq!(setup(true), Grant::ReadWrite);
    }

    #[test]
    fn run_takes_sockets_only() {
        assert_eq!(
            rights(Grant::Sockets),
            make_bitflags!(AccessFs::{MakeSock | ResolveUnix})
        );
        // Nothing can be removed or renamed anywhere, so no socket or boot link can be swapped.
        for (_, grant) in layout(true) {
            assert!(!rights(grant).intersects(make_bitflags!(AccessFs::{
                RemoveFile | RemoveDir | Refer | MakeSym | Execute
            })));
        }
    }
}
