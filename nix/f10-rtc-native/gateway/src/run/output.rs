//! Where the gateway's log and Node's output go. Only threads write to the descriptors the gateway
//! was started with: whoever holds the other end may stop reading, close it, fill the disk, or
//! (when Node still shared them) make them non-blocking, and none of that may end or stall the
//! event loop. Node gets pipes of its own, copied to the same places.

use std::collections::VecDeque;
use std::io::{self, Read, Write};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};
use std::process::Stdio;
use std::sync::mpsc::{self, Receiver};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, OnceLock, PoisonError};
use std::time::{Duration, Instant};

use f10_rtc_core::net::sys::WakePipe;

/// Lines kept while stderr takes nothing; later ones are counted and dropped.
const QUEUED_LINES: usize = 1024;
/// How long an exit waits for what is still to be written.
const FLUSH_TIMEOUT: Duration = Duration::from_secs(1);

#[derive(Default)]
struct Lines {
    queue: VecDeque<String>,
    dropped: u64,
    writing: bool,
}

#[derive(Default)]
struct Log {
    lines: Mutex<Lines>,
    changed: Condvar,
}

/// Set once the thread that empties it runs.
static LOG: OnceLock<Log> = OnceLock::new();

impl Log {
    fn lines(&self) -> MutexGuard<'_, Lines> {
        self.lines.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn push(&self, line: String) {
        let mut lines = self.lines();
        if lines.queue.len() < QUEUED_LINES {
            lines.queue.push_back(line);
        } else {
            lines.dropped += 1;
        }
        self.changed.notify_all();
    }

    /// Writes every line as it comes, forever.
    fn write_to(&self, fd: RawFd) {
        let mut lines = self.lines();
        loop {
            let Some(line) = lines.queue.pop_front() else {
                lines.writing = false;
                self.changed.notify_all();
                lines = self
                    .changed
                    .wait(lines)
                    .unwrap_or_else(PoisonError::into_inner);
                continue;
            };
            lines.writing = true;
            // What was dropped came after everything still queued.
            let dropped = if lines.queue.is_empty() {
                std::mem::take(&mut lines.dropped)
            } else {
                0
            };
            drop(lines);
            write_all(fd, line.as_bytes());
            if dropped > 0 {
                let note =
                    format!("f10-gateway: {dropped} log lines were lost: no room for them\n");
                write_all(fd, note.as_bytes());
            }
            lines = self.lines();
        }
    }

    fn flush(&self, until: Instant) {
        let left = until.saturating_duration_since(Instant::now());
        drop(
            self.changed
                .wait_timeout_while(self.lines(), left, |l| l.writing || !l.queue.is_empty()),
        );
    }
}

/// One line for the gateway's log. Never blocks or fails once [`Output::start`] ran.
pub fn log(message: impl AsRef<str>) {
    let line = format!("f10-gateway: {}\n", message.as_ref());
    match LOG.get() {
        Some(log) => log.push(line),
        None => complain(&line),
    }
}

/// Writes to stderr, or doesn't: unlike `eprint!` it can't panic.
pub fn complain(text: &str) {
    let _ = io::stderr().lock().write_all(text.as_bytes());
}

/// Writes all of `bytes`, waiting where `fd` is non-blocking; false when it can't be written.
fn write_all(fd: RawFd, mut bytes: &[u8]) -> bool {
    while !bytes.is_empty() {
        // SAFETY: `bytes` is valid for its length.
        let n = unsafe { libc::write(fd, bytes.as_ptr().cast(), bytes.len()) };
        if n > 0 {
            bytes = &bytes[n as usize..];
            continue;
        }
        match io::Error::last_os_error().kind() {
            _ if n == 0 => return false,
            io::ErrorKind::Interrupted => {}
            io::ErrorKind::WouldBlock => wait(&mut [pollfd(fd, libc::POLLOUT)]),
            _ => return false,
        }
    }
    true
}

fn pollfd(fd: RawFd, events: libc::c_short) -> libc::pollfd {
    libc::pollfd {
        fd,
        events,
        revents: 0,
    }
}

fn wait(fds: &mut [libc::pollfd]) {
    // SAFETY: a valid array of `fds.len()` pollfd structs. An error means the caller tries again.
    unsafe { libc::poll(fds.as_mut_ptr(), fds.len() as libc::nfds_t, -1) };
}

fn set_nonblocking(fd: RawFd, on: bool) -> io::Result<()> {
    // SAFETY: fcntl on a descriptor the caller owns.
    let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
    let wanted = if on {
        flags | libc::O_NONBLOCK
    } else {
        flags & !libc::O_NONBLOCK
    };
    // SAFETY: as above.
    if flags < 0 || unsafe { libc::fcntl(fd, libc::F_SETFL, wanted) } < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

/// A pipe Node writes to, and the thread that copies it to `to`. It outlives a Node: the gateway
/// keeps the write end for the next one.
struct Relay {
    node_end: OwnedFd,
    stop: Arc<WakePipe>,
    done: Receiver<()>,
}

impl Relay {
    fn start(to: RawFd) -> io::Result<Self> {
        let mut fds: [RawFd; 2] = [-1; 2];
        // SAFETY: `fds` has room for the two descriptors pipe2 writes.
        if unsafe { libc::pipe2(fds.as_mut_ptr(), libc::O_CLOEXEC) } < 0 {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: fresh descriptors that nothing else owns.
        let (read_end, node_end) =
            unsafe { (OwnedFd::from_raw_fd(fds[0]), OwnedFd::from_raw_fd(fds[1])) };
        set_nonblocking(read_end.as_raw_fd(), true)?;
        let stop = Arc::new(WakePipe::new()?);
        let (tx, done) = mpsc::channel();
        std::thread::Builder::new()
            .name("node-output".into())
            .spawn({
                let stop = stop.clone();
                move || {
                    copy(std::fs::File::from(read_end), to, &stop);
                    let _ = tx.send(());
                }
            })?;
        Ok(Self {
            node_end,
            stop,
            done,
        })
    }

    /// The write end for the next Node, blocking again whatever the last one made of it.
    fn stdio(&self) -> io::Result<Stdio> {
        let end = self.node_end.try_clone()?;
        set_nonblocking(end.as_raw_fd(), false)?;
        Ok(end.into())
    }
}

/// Copies until `stop` wakes and nothing is left. What `to` doesn't take is thrown away, so Node
/// never waits for a reader that is gone.
fn copy(mut from: std::fs::File, to: RawFd, stop: &WakePipe) {
    let mut buf = vec![0u8; 64 * 1024];
    let mut stopping = false;
    loop {
        match from.read(&mut buf) {
            Ok(0) => return,
            Ok(n) => {
                write_all(to, &buf[..n]);
            }
            Err(error) if error.kind() == io::ErrorKind::Interrupted => {}
            Err(error) if error.kind() == io::ErrorKind::WouldBlock && !stopping => {
                let mut fds = [
                    pollfd(from.as_raw_fd(), libc::POLLIN),
                    pollfd(stop.read_fd(), libc::POLLIN),
                ];
                wait(&mut fds);
                stopping = fds[1].revents != 0;
            }
            Err(_) => return,
        }
    }
}

/// The gateway's output threads. Dropping it (an exit or a panic) waits a moment for what is
/// still to be written.
pub struct Output {
    out: Relay,
    err: Relay,
}

impl Output {
    /// From here on [`log`] only queues, and a panic's message goes the same way.
    pub fn start() -> io::Result<Self> {
        let output = Self {
            out: Relay::start(libc::STDOUT_FILENO)?,
            err: Relay::start(libc::STDERR_FILENO)?,
        };
        std::thread::Builder::new().name("log".into()).spawn(|| {
            LOG.get_or_init(Log::default).write_to(libc::STDERR_FILENO);
        })?;
        LOG.get_or_init(Log::default);
        std::panic::set_hook(Box::new(|panic| log(panic.to_string())));
        Ok(output)
    }

    /// Stdin, stdout and stderr for a Node. It gets no terminal: a descriptor of one lets a
    /// program type into the shell the gateway was started from.
    pub fn node_stdio(&self) -> io::Result<[Stdio; 3]> {
        // SAFETY: a plain query of a descriptor.
        let stdin = if unsafe { libc::isatty(libc::STDIN_FILENO) } == 1 {
            Stdio::null()
        } else {
            Stdio::inherit()
        };
        Ok([stdin, self.out.stdio()?, self.err.stdio()?])
    }
}

impl Drop for Output {
    fn drop(&mut self) {
        let until = Instant::now() + FLUSH_TIMEOUT;
        self.out.stop.wake();
        self.err.stop.wake();
        for relay in [&self.out, &self.err] {
            let left = until.saturating_duration_since(Instant::now());
            let _ = relay.done.recv_timeout(left);
        }
        if let Some(log) = LOG.get() {
            log.flush(until);
        }
    }
}
