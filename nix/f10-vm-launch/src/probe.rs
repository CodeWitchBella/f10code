//! `probe`: what this host allows, as one line of JSON for the server to pick a level by.

use std::ffi::CStr;
use std::os::unix::fs::MetadataExt;

use crate::ids::Range;
use crate::{
    caller_ranges, sys, BWRAP_SHA256, CONTAINED_LANDLOCK_ABI, FIRECRACKER_SHA256, NEWGIDMAP,
    NEWUIDMAP,
};

/// Whether this process can make a user namespace and hold capabilities in it: mounting needs
/// them, and AppArmor's userns restriction (Ubuntu) leaves the namespace but takes them away.
fn userns_works() -> bool {
    let child = || -> std::io::Result<()> {
        let (uid, gid) = unsafe { (libc::getuid(), libc::getgid()) };
        sys::result(unsafe { libc::unshare(libc::CLONE_NEWUSER | libc::CLONE_NEWNS) })?;
        sys::write_file(c"/proc/self/setgroups", b"deny")?;
        sys::write_file(c"/proc/self/uid_map", format!("0 {uid} 1").as_bytes())?;
        sys::write_file(c"/proc/self/gid_map", format!("0 {gid} 1").as_bytes())?;
        sys::mount(None, c"/", None, libc::MS_REC | libc::MS_PRIVATE, None)?;
        sys::mount(Some(c"tmpfs"), c"/tmp", Some(c"tmpfs"), 0, None)
    };
    match unsafe { libc::fork() } {
        -1 => false,
        0 => unsafe { libc::_exit(if child().is_ok() { 0 } else { 1 }) },
        pid => {
            let mut status = 0;
            let waited = unsafe { libc::waitpid(pid, &mut status, 0) };
            waited == pid && libc::WIFEXITED(status) && libc::WEXITSTATUS(status) == 0
        }
    }
}

fn sysctl(name: &str) -> Option<i64> {
    std::fs::read_to_string(format!("/proc/sys/{name}"))
        .ok()?
        .trim()
        .parse()
        .ok()
}

/// Whether the host lets any unprivileged process (systemd's user manager among them) make a
/// user namespace with capabilities, which a user unit's mount sandbox needs. Where it doesn't,
/// systemd drops that sandbox without a word.
pub fn unprivileged_userns_allowed() -> bool {
    sysctl("kernel/apparmor_restrict_unprivileged_userns").is_none_or(|value| value == 0)
        && sysctl("kernel/unprivileged_userns_clone").is_none_or(|value| value == 1)
        && sysctl("user/max_user_namespaces").is_some_and(|value| value > 0)
}

/// Shadow-utils' helper as installed: root's, and setuid or with file capabilities.
fn privileged_helper(path: &CStr) -> bool {
    let Ok(metadata) = std::fs::symlink_metadata(path.to_str().unwrap_or_default()) else {
        return false;
    };
    let file_caps = unsafe {
        libc::getxattr(
            path.as_ptr(),
            c"security.capability".as_ptr(),
            std::ptr::null_mut(),
            0,
        )
    };
    metadata.file_type().is_file()
        && metadata.uid() == 0
        && (metadata.mode() & libc::S_ISUID != 0 || file_caps > 0)
}

/// A uid with no groups can open it read-write, as Firecracker in `isolated` must.
fn kvm_open_to_all() -> bool {
    std::fs::metadata("/dev/kvm").is_ok_and(|metadata| {
        metadata.mode() & libc::S_IFMT == libc::S_IFCHR && metadata.mode() & 0o006 == 0o006
    })
}

fn pin_json(pin: Option<&str>) -> String {
    pin.map_or("null".into(), |sha256| format!("\"{sha256}\""))
}

pub fn range_json(range: Option<Range>) -> String {
    range.map_or("null".into(), |Range { start, count }| {
        format!("{{\"start\":{start},\"count\":{count}}}")
    })
}

pub fn run() -> i32 {
    let (subuid, subgid) = caller_ranges();
    let userns = userns_works();
    let abi = sys::landlock_abi();
    println!(
        "{{\"landlockAbi\":{},\"userns\":{},\"newuidmap\":{},\"subuid\":{},\"subgid\":{},\"kvm\":{},\"containedSandbox\":{},\"version\":\"{}\",\"firecrackerSha256\":{},\"bwrapSha256\":{}}}",
        abi,
        userns,
        privileged_helper(NEWUIDMAP) && privileged_helper(NEWGIDMAP),
        range_json(subuid),
        range_json(subgid),
        kvm_open_to_all(),
        userns && unprivileged_userns_allowed() && abi >= CONTAINED_LANDLOCK_ABI,
        env!("CARGO_PKG_VERSION"),
        pin_json(FIRECRACKER_SHA256),
        pin_json(BWRAP_SHA256),
    );
    0
}
