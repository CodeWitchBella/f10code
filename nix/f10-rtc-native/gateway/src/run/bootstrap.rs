//! The desktop's startup configuration for Node (`--bootstrap-fd`). The desktop writes it once, so
//! the gateway keeps it and hands every Node it starts a copy of its own; without one a restarted
//! Node would come up as a plain web server on the default home. It may hold credentials: it stays
//! in this process's memory (not dumpable) and is never logged.

use std::io::{self, Read, Write};
use std::net::Shutdown;
use std::os::fd::{AsRawFd, OwnedFd, RawFd};
use std::os::unix::net::UnixStream;
use std::time::{Duration, Instant};

/// Fits a socket's buffer, so a copy is written whole before Node exists.
const MAX_BYTES: usize = 64 * 1024;
/// Only a desktop that never writes gets this far, not a busy computer.
const READ_TIMEOUT: Duration = Duration::from_secs(30);

pub struct Bootstrap {
    /// Where Node finds it. The gateway holds the number, so no other descriptor lands there.
    fd: OwnedFd,
    line: Vec<u8>,
}

impl Bootstrap {
    /// Reads the one line from `fd`, then has `reserve` close it and hold its number.
    pub fn read(fd: RawFd, reserve: impl Fn(RawFd) -> io::Result<OwnedFd>) -> io::Result<Self> {
        let line = read_line(fd, Instant::now() + READ_TIMEOUT)?;
        Ok(Self {
            fd: reserve(fd)?,
            line,
        })
    }

    pub fn fd(&self) -> RawFd {
        self.fd.as_raw_fd()
    }

    /// The end of a new socket pair that holds one copy and then EOF.
    pub fn copy(&self) -> io::Result<UnixStream> {
        let (mut ours, theirs) = UnixStream::pair()?;
        ours.set_nonblocking(true)?;
        ours.write_all(&self.line)?;
        ours.shutdown(Shutdown::Write)?;
        Ok(theirs)
    }
}

fn read_line(fd: RawFd, deadline: Instant) -> io::Result<Vec<u8>> {
    // SAFETY: borrowed for these reads; ManuallyDrop leaves closing it to the caller.
    let mut file = std::mem::ManuallyDrop::new(unsafe {
        <std::fs::File as std::os::fd::FromRawFd>::from_raw_fd(fd)
    });
    let mut line = Vec::new();
    let mut buf = [0u8; 4096];
    loop {
        let left = deadline.saturating_duration_since(Instant::now());
        let mut poll = libc::pollfd {
            fd,
            events: libc::POLLIN,
            revents: 0,
        };
        // SAFETY: one valid pollfd.
        let ready = unsafe { libc::poll(&mut poll, 1, left.as_millis() as libc::c_int) };
        if ready == 0 {
            return Err(io::Error::new(io::ErrorKind::TimedOut, "nothing arrived"));
        }
        let read = if ready < 0 {
            Err(io::Error::last_os_error())
        } else {
            file.read(&mut buf)
        };
        let n = match read {
            Ok(n) => n,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e),
        };
        if n == 0 {
            return Err(io::Error::new(
                io::ErrorKind::UnexpectedEof,
                "it ended before a full line",
            ));
        }
        let end = buf[..n].iter().position(|&byte| byte == b'\n');
        line.extend_from_slice(&buf[..end.map_or(n, |at| at + 1)]);
        if line.len() > MAX_BYTES {
            return Err(io::Error::new(io::ErrorKind::InvalidData, "it is too long"));
        }
        if end.is_some() {
            return Ok(line);
        }
    }
}
