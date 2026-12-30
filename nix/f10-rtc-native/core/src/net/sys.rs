//! The reactor's two syscalls std lacks: a wake pipe and poll(2).

use std::io;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};
use std::time::Duration;

/// A self-pipe. Both ends live as long as this value, so a wake never writes to a pipe whose read
/// end is closed (which would raise SIGPIPE in the host app).
pub struct WakePipe {
    read: OwnedFd,
    write: OwnedFd,
}

impl WakePipe {
    pub fn new() -> io::Result<Self> {
        let mut fds = [0 as libc::c_int; 2];
        // SAFETY: `fds` is a valid two-element buffer.
        if unsafe { new_pipe(&mut fds) } != 0 {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: the pipe call returned two fresh descriptors we now own.
        let (read, write) = unsafe { (OwnedFd::from_raw_fd(fds[0]), OwnedFd::from_raw_fd(fds[1])) };
        #[cfg(not(any(target_os = "linux", target_os = "android")))]
        for fd in [&read, &write] {
            set_flags(fd.as_raw_fd())?;
        }
        Ok(WakePipe { read, write })
    }

    pub fn wake(&self) {
        let byte = 1u8;
        // SAFETY: writes one byte from a valid buffer. A full pipe (EAGAIN) already wakes.
        unsafe { libc::write(self.write.as_raw_fd(), (&byte as *const u8).cast(), 1) };
    }

    pub fn drain(&self) {
        let mut buf = [0u8; 64];
        loop {
            // SAFETY: reads into a valid buffer of the given length.
            let n =
                unsafe { libc::read(self.read.as_raw_fd(), buf.as_mut_ptr().cast(), buf.len()) };
            if n <= 0 {
                break;
            }
        }
    }

    pub fn read_fd(&self) -> RawFd {
        self.read.as_raw_fd()
    }
}

/// Close-on-exec from the start where pipe2 exists, so a fork+exec on another thread can't inherit
/// the descriptors.
#[cfg(any(target_os = "linux", target_os = "android"))]
unsafe fn new_pipe(fds: &mut [libc::c_int; 2]) -> libc::c_int {
    // SAFETY: `fds` is a valid two-element buffer.
    unsafe { libc::pipe2(fds.as_mut_ptr(), libc::O_CLOEXEC | libc::O_NONBLOCK) }
}

/// pipe2 is missing on Apple platforms, so the flags are set right after.
#[cfg(not(any(target_os = "linux", target_os = "android")))]
unsafe fn new_pipe(fds: &mut [libc::c_int; 2]) -> libc::c_int {
    // SAFETY: `fds` is a valid two-element buffer.
    unsafe { libc::pipe(fds.as_mut_ptr()) }
}

#[cfg(not(any(target_os = "linux", target_os = "android")))]
fn set_flags(fd: RawFd) -> io::Result<()> {
    // SAFETY: fcntl on a descriptor we own.
    unsafe {
        let fl = libc::fcntl(fd, libc::F_GETFL);
        let fd_fl = libc::fcntl(fd, libc::F_GETFD);
        if fl < 0
            || fd_fl < 0
            || libc::fcntl(fd, libc::F_SETFL, fl | libc::O_NONBLOCK) < 0
            || libc::fcntl(fd, libc::F_SETFD, fd_fl | libc::FD_CLOEXEC) < 0
        {
            return Err(io::Error::last_os_error());
        }
    }
    Ok(())
}

/// Waits until one of `fds` is readable or `timeout` passes; `ready[i]` tells which.
pub fn poll_readable(fds: &[RawFd], ready: &mut Vec<bool>, timeout: Duration) -> io::Result<()> {
    let mut pfds: Vec<libc::pollfd> = fds
        .iter()
        .map(|&fd| libc::pollfd {
            fd,
            events: libc::POLLIN,
            revents: 0,
        })
        .collect();
    // Round up so a sub-millisecond timer does not spin.
    let ms = timeout.as_micros().div_ceil(1000).min(i32::MAX as u128) as libc::c_int;
    // SAFETY: `pfds` is a valid array of `pfds.len()` pollfd structs.
    let n = unsafe { libc::poll(pfds.as_mut_ptr(), pfds.len() as libc::nfds_t, ms) };
    ready.clear();
    if n < 0 {
        let err = io::Error::last_os_error();
        if err.kind() == io::ErrorKind::Interrupted {
            ready.resize(fds.len(), false);
            return Ok(());
        }
        return Err(err);
    }
    ready.extend(pfds.iter().map(|p| p.revents != 0));
    Ok(())
}

/// Asks for a socket receive buffer of `bytes`; the kernel caps it at `net.core.rmem_max`.
pub fn set_receive_buffer(fd: RawFd, bytes: libc::c_int) {
    // SAFETY: setsockopt on a descriptor the caller owns, with a valid c_int.
    unsafe {
        libc::setsockopt(
            fd,
            libc::SOL_SOCKET,
            libc::SO_RCVBUF,
            (&bytes as *const libc::c_int).cast(),
            std::mem::size_of::<libc::c_int>() as libc::socklen_t,
        )
    };
}

/// The socket's receive buffer as the kernel reports it (Linux: twice the granted size).
pub fn receive_buffer(fd: RawFd) -> Option<libc::c_int> {
    let mut bytes: libc::c_int = 0;
    let mut len = std::mem::size_of::<libc::c_int>() as libc::socklen_t;
    // SAFETY: getsockopt on a descriptor the caller owns, into a valid c_int and its length.
    let ok = unsafe {
        libc::getsockopt(
            fd,
            libc::SOL_SOCKET,
            libc::SO_RCVBUF,
            (&mut bytes as *mut libc::c_int).cast(),
            &mut len,
        )
    } == 0;
    ok.then_some(bytes)
}
