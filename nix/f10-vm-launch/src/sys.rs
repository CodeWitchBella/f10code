//! Thin wrappers over the system calls the launcher makes, each returning `io::Result`.

use std::ffi::{CStr, CString, OsStr};
use std::io;
use std::os::fd::{AsFd, AsRawFd, BorrowedFd, FromRawFd, OwnedFd, RawFd};
use std::os::unix::ffi::OsStrExt;

use crate::sha256::Sha256;

fn check(result: libc::c_long) -> io::Result<libc::c_long> {
    if result < 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(result)
    }
}

pub fn cstring(bytes: &[u8]) -> io::Result<CString> {
    CString::new(bytes).map_err(|_| io::Error::from_raw_os_error(libc::EINVAL))
}

/// Opens the folder `path` one component at a time, none followed if it is a symlink, so a
/// symlink anywhere fails it (ENOTDIR). Not openat2's RESOLVE_NO_SYMLINKS: systemd's
/// RestrictSUIDSGID=, in the VM unit's sandbox, makes openat2 fail with ENOSYS.
pub fn open_directory_no_symlinks(path: &OsStr) -> io::Result<OwnedFd> {
    let flags = libc::O_PATH | libc::O_DIRECTORY | libc::O_NOFOLLOW;
    let mut dir = openat(None, c"/", flags)?;
    for part in path
        .as_bytes()
        .split(|byte| *byte == b'/')
        .filter(|part| !part.is_empty())
    {
        dir = openat(Some(dir.as_fd()), &cstring(part)?, flags)?;
    }
    Ok(dir)
}

/// A file it creates gets mode 0644.
pub fn openat(dir: Option<BorrowedFd>, path: &CStr, flags: libc::c_int) -> io::Result<OwnedFd> {
    let dir = dir.map_or(libc::AT_FDCWD, |fd| fd.as_raw_fd());
    let mode: libc::c_uint = 0o644;
    let fd =
        check(unsafe { libc::openat(dir, path.as_ptr(), flags | libc::O_CLOEXEC, mode) }.into())?;
    Ok(unsafe { OwnedFd::from_raw_fd(fd as RawFd) })
}

pub fn fstat(fd: BorrowedFd) -> io::Result<libc::stat> {
    let mut stat: libc::stat = unsafe { std::mem::zeroed() };
    check(unsafe { libc::fstat(fd.as_raw_fd(), &mut stat) }.into())?;
    Ok(stat)
}

pub fn is_type(stat: &libc::stat, kind: libc::mode_t) -> bool {
    stat.st_mode & libc::S_IFMT == kind
}

/// The file's whole content, read from offset 0 whatever the file offset is.
pub fn sha256(fd: BorrowedFd) -> io::Result<String> {
    let mut hash = Sha256::new();
    let mut buffer = vec![0u8; 1 << 16];
    let mut offset: libc::off_t = 0;
    loop {
        let read = check(unsafe {
            libc::pread(
                fd.as_raw_fd(),
                buffer.as_mut_ptr().cast(),
                buffer.len(),
                offset,
            )
        } as libc::c_long)?;
        if read == 0 {
            return Ok(hash.hex());
        }
        hash.update(&buffer[..read as usize]);
        offset += read as libc::off_t;
    }
}

pub fn mount(
    source: Option<&CStr>,
    target: &CStr,
    fstype: Option<&CStr>,
    flags: libc::c_ulong,
    data: Option<&CStr>,
) -> io::Result<()> {
    let ptr = |value: Option<&CStr>| value.map_or(std::ptr::null(), CStr::as_ptr);
    check(
        unsafe {
            libc::mount(
                ptr(source),
                target.as_ptr(),
                ptr(fstype),
                flags,
                ptr(data).cast(),
            )
        }
        .into(),
    )?;
    Ok(())
}

/// Replaces the process with the program `fd` holds, with an empty environment. Returns only on
/// failure.
pub fn execveat(fd: BorrowedFd, argv: &[&CStr]) -> io::Error {
    let mut pointers: Vec<*const libc::c_char> = argv.iter().map(|arg| arg.as_ptr()).collect();
    pointers.push(std::ptr::null());
    let environment: [*const libc::c_char; 1] = [std::ptr::null()];
    unsafe {
        libc::syscall(
            libc::SYS_execveat,
            fd.as_raw_fd(),
            c"".as_ptr(),
            pointers.as_ptr(),
            environment.as_ptr(),
            libc::AT_EMPTY_PATH,
        )
    };
    io::Error::last_os_error()
}

/// Closes every descriptor from `first` up, or marks them close-on-exec.
pub fn close_from(first: u32, cloexec: bool) -> io::Result<()> {
    const CLOSE_RANGE_CLOEXEC: libc::c_uint = 1 << 2;
    let flags = if cloexec { CLOSE_RANGE_CLOEXEC } else { 0 };
    check(unsafe { libc::syscall(libc::SYS_close_range, first, libc::c_uint::MAX, flags) })?;
    Ok(())
}

pub fn set_cloexec(fd: RawFd, cloexec: bool) -> io::Result<()> {
    let flag = if cloexec { libc::FD_CLOEXEC } else { 0 };
    check(unsafe { libc::fcntl(fd, libc::F_SETFD, flag) }.into())?;
    Ok(())
}

pub fn dup2(from: RawFd, to: RawFd) -> io::Result<()> {
    check(unsafe { libc::dup2(from, to) }.into())?;
    Ok(())
}

/// The running kernel's Landlock ABI, or 0 without Landlock.
pub fn landlock_abi() -> i32 {
    const LANDLOCK_CREATE_RULESET_VERSION: libc::c_uint = 1;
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

/// Unlinks every entry of `dir` but folders, so no stale socket is in the way of a new one.
pub fn remove_non_directories(dir: BorrowedFd) -> io::Result<()> {
    let listed = check(unsafe { libc::fcntl(dir.as_raw_fd(), libc::F_DUPFD_CLOEXEC, 0) }.into())?;
    let stream = unsafe { libc::fdopendir(listed as RawFd) };
    if stream.is_null() {
        let error = io::Error::last_os_error();
        unsafe { libc::close(listed as RawFd) };
        return Err(error);
    }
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
    for name in names {
        let mut stat: libc::stat = unsafe { std::mem::zeroed() };
        check(
            unsafe {
                libc::fstatat(
                    dir.as_raw_fd(),
                    name.as_ptr(),
                    &mut stat,
                    libc::AT_SYMLINK_NOFOLLOW,
                )
            }
            .into(),
        )?;
        if !is_type(&stat, libc::S_IFDIR) {
            check(unsafe { libc::unlinkat(dir.as_raw_fd(), name.as_ptr(), 0) }.into())?;
        }
    }
    Ok(())
}

/// Makes the folder `name` in `dir` unless something is there already.
pub fn ensure_directory(dir: BorrowedFd, name: &CStr, mode: libc::mode_t) -> io::Result<()> {
    match check(unsafe { libc::mkdirat(dir.as_raw_fd(), name.as_ptr(), mode) }.into()) {
        Err(error) if error.raw_os_error() == Some(libc::EEXIST) => Ok(()),
        result => result.map(drop),
    }
}

/// Makes the link `name` → `target` in `dir` unless something is there already.
pub fn ensure_symlink(dir: BorrowedFd, name: &CStr, target: &CStr) -> io::Result<()> {
    match check(unsafe { libc::symlinkat(target.as_ptr(), dir.as_raw_fd(), name.as_ptr()) }.into())
    {
        Err(error) if error.raw_os_error() == Some(libc::EEXIST) => Ok(()),
        result => result.map(drop),
    }
}

pub fn write_file(path: &CStr, content: &[u8]) -> io::Result<()> {
    let fd = openat(None, path, libc::O_WRONLY)?;
    let written =
        check(
            unsafe { libc::write(fd.as_raw_fd(), content.as_ptr().cast(), content.len()) }
                as libc::c_long,
        )?;
    if written as usize != content.len() {
        return Err(io::Error::from_raw_os_error(libc::EIO));
    }
    Ok(())
}

pub fn readlink(path: &CStr) -> io::Result<Vec<u8>> {
    let mut buffer = vec![0u8; libc::PATH_MAX as usize];
    let length =
        check(
            unsafe { libc::readlink(path.as_ptr(), buffer.as_mut_ptr().cast(), buffer.len()) }
                as libc::c_long,
        )? as usize;
    if length == buffer.len() {
        return Err(io::Error::from_raw_os_error(libc::ENAMETOOLONG));
    }
    buffer.truncate(length);
    Ok(buffer)
}

/// Empties the effective, permitted and inheritable capability sets.
pub fn clear_capabilities() -> io::Result<()> {
    #[repr(C)]
    struct Header {
        version: u32,
        pid: libc::c_int,
    }
    #[repr(C)]
    #[derive(Clone, Copy)]
    struct Data {
        effective: u32,
        permitted: u32,
        inheritable: u32,
    }
    const LINUX_CAPABILITY_VERSION_3: u32 = 0x2008_0522;
    let header = Header {
        version: LINUX_CAPABILITY_VERSION_3,
        pid: 0,
    };
    let data = [Data {
        effective: 0,
        permitted: 0,
        inheritable: 0,
    }; 2];
    check(unsafe { libc::syscall(libc::SYS_capset, &header as *const Header, data.as_ptr()) })?;
    Ok(())
}

/// Drops every capability from the bounding set; needs CAP_SETPCAP.
pub fn clear_bounding_set() -> io::Result<()> {
    for capability in 0.. {
        let result = unsafe { libc::prctl(libc::PR_CAPBSET_DROP, capability, 0, 0, 0) };
        if result < 0 {
            let error = io::Error::last_os_error();
            // Past the last capability this kernel knows.
            if error.raw_os_error() == Some(libc::EINVAL) && capability > 0 {
                return Ok(());
            }
            return Err(error);
        }
    }
    Ok(())
}

/// Replaces this process's session keyring with a new, empty one it owns.
pub fn join_new_session_keyring() -> io::Result<()> {
    const KEYCTL_JOIN_SESSION_KEYRING: libc::c_long = 1;
    check(unsafe {
        libc::syscall(
            libc::SYS_keyctl,
            KEYCTL_JOIN_SESSION_KEYRING,
            std::ptr::null::<libc::c_char>(),
        )
    })?;
    Ok(())
}

pub fn prctl(option: libc::c_int, value: libc::c_ulong) -> io::Result<()> {
    check(unsafe { libc::prctl(option, value, 0, 0, 0) }.into())?;
    Ok(())
}

pub fn result(value: libc::c_int) -> io::Result<()> {
    check(value.into()).map(drop)
}

extern "C" fn interrupt(_: libc::c_int) {}

/// Waits for an exclusive `flock` on `fd` for at most `seconds`, queued in the kernel rather than
/// polling, so a caller hammering the lock can't starve it. False on timeout. Leaves a no-op
/// SIGALRM handler (without SA_RESTART) behind; nothing else here uses SIGALRM.
pub fn flock_exclusive_within(fd: BorrowedFd, seconds: u32) -> io::Result<bool> {
    let mut action: libc::sigaction = unsafe { std::mem::zeroed() };
    action.sa_sigaction = interrupt as extern "C" fn(libc::c_int) as libc::sighandler_t;
    result(unsafe { libc::sigemptyset(&mut action.sa_mask) })?;
    result(unsafe { libc::sigaction(libc::SIGALRM, &action, std::ptr::null_mut()) })?;
    unsafe { libc::alarm(seconds) };
    let locked = unsafe { libc::flock(fd.as_raw_fd(), libc::LOCK_EX) };
    let error = io::Error::last_os_error();
    unsafe { libc::alarm(0) };
    match locked {
        0 => Ok(true),
        _ if error.raw_os_error() == Some(libc::EINTR) => Ok(false),
        _ => Err(error),
    }
}
