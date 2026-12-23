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
/// journald keeps 10,000 lines of a service in 30 s by default and drops the rest, whoever wrote
/// them. Node gets this many of them for each of stdout and stderr, so the gateway's always fit.
const NODE_LINES: u32 = 2_000;
const NODE_LINES_WINDOW: Duration = Duration::from_secs(30);
/// journald cuts a longer line into several (`LineMax`, 48 KiB by default).
const LONG_LINE: usize = 16 * 1024;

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
    fn write_to(&self, to: &Place) {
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
            to.write_line(&line);
            if dropped > 0 {
                let note =
                    format!("f10-gateway: {dropped} log lines were lost: no room for them\n");
                to.write_line(&note);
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
            io::ErrorKind::WouldBlock => wait(&mut [pollfd(fd, libc::POLLOUT)], None),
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

fn wait(fds: &mut [libc::pollfd], timeout: Option<Duration>) {
    let timeout = timeout.map_or(-1, |t| t.as_millis() as libc::c_int + 1);
    // SAFETY: a valid array of `fds.len()` pollfd structs. An error means the caller tries again.
    unsafe { libc::poll(fds.as_mut_ptr(), fds.len() as libc::nfds_t, timeout) };
}

#[derive(Clone, Copy, PartialEq)]
enum Kind {
    Terminal,
    Journal,
    Other,
}

/// A descriptor the gateway was started with, which both its log and Node's output may go to.
struct Place {
    fd: RawFd,
    kind: Kind,
    /// The last byte written wasn't a line's end. Held while writing, and one for both
    /// descriptors when they are the same file.
    mid_line: Arc<Mutex<bool>>,
}

impl Place {
    /// Stdout and stderr.
    fn both() -> [Self; 2] {
        let file = |fd| {
            // SAFETY: fstat writes the zeroed struct it is given; a closed descriptor fails.
            unsafe {
                let mut stat: libc::stat = std::mem::zeroed();
                (libc::fstat(fd, &mut stat) == 0).then_some((stat.st_dev, stat.st_ino))
            }
        };
        // Set by systemd for whatever it connects to the journal (systemd.exec(5)).
        let journal = std::env::var("JOURNAL_STREAM").ok();
        let place = |fd: RawFd| Self {
            fd,
            // SAFETY: a plain query of a descriptor.
            kind: if unsafe { libc::isatty(fd) } == 1 {
                Kind::Terminal
            } else if file(fd).is_some_and(|(dev, ino)| journal == Some(format!("{dev}:{ino}"))) {
                Kind::Journal
            } else {
                Kind::Other
            },
            mid_line: Arc::default(),
        };
        let out = place(libc::STDOUT_FILENO);
        let mut err = place(libc::STDERR_FILENO);
        if file(out.fd) == file(err.fd) {
            err.mid_line = out.mid_line.clone();
        }
        [out, err]
    }

    fn lock(&self) -> MutexGuard<'_, bool> {
        self.mid_line.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// One of the gateway's own lines, on a line of its own.
    fn write_line(&self, line: &str) {
        let mut mid_line = self.lock();
        if std::mem::take(&mut *mid_line) {
            write_all(self.fd, format!("\n{line}").as_bytes());
        } else {
            write_all(self.fd, line.as_bytes());
        }
    }

    /// Whatever Node wrote.
    fn write(&self, bytes: &[u8]) {
        if let Some(last) = bytes.last() {
            let mut mid_line = self.lock();
            write_all(self.fd, bytes);
            *mid_line = *last != b'\n';
        }
    }
}

/// How much of Node's output still goes to the journal.
struct Allowance {
    until: Instant,
    left: u32,
    /// Bytes of the current line.
    line: usize,
    /// Everything is thrown away until the next window, and then up to a line's end.
    dropping: bool,
    dropped: u64,
}

impl Allowance {
    fn new(now: Instant) -> Self {
        Self {
            until: now + NODE_LINES_WINDOW,
            left: NODE_LINES,
            line: 0,
            dropping: false,
            dropped: 0,
        }
    }

    /// The part of `bytes` to write.
    fn take<'a>(&mut self, mut bytes: &'a [u8]) -> &'a [u8] {
        if self.dropping {
            let end = bytes.iter().position(|&b| b == b'\n');
            let Some(end) = end.filter(|_| self.left > 0) else {
                self.drop(bytes);
                return &[];
            };
            self.drop(&bytes[..=end]);
            self.dropping = false;
            bytes = &bytes[end + 1..];
        }
        for (at, &byte) in bytes.iter().enumerate() {
            self.line += 1;
            // journald ends a line at a NUL too.
            if matches!(byte, b'\n' | 0) || self.line == LONG_LINE {
                self.line = 0;
                self.left -= 1;
                if self.left == 0 {
                    self.dropping = true;
                    let (kept, rest) = bytes.split_at(at + 1);
                    self.drop(rest);
                    return kept;
                }
            }
        }
        bytes
    }

    fn drop(&mut self, bytes: &[u8]) {
        self.dropped += bytes.iter().filter(|&&b| b == b'\n').count() as u64;
    }

    /// Starts the next window once this one is over, and says what the last one lost.
    fn renew(&mut self, now: Instant) {
        if now >= self.until {
            self.until = now + NODE_LINES_WINDOW;
            self.left = NODE_LINES;
            self.note();
        }
    }

    fn note(&mut self) {
        let dropped = std::mem::take(&mut self.dropped);
        if dropped > 0 {
            log(format!(
                "{dropped} lines of the server's output were left out: more than {NODE_LINES} in \
                 {} seconds",
                NODE_LINES_WINDOW.as_secs()
            ));
        }
    }
}

/// Removes what a terminal would obey instead of show: control characters but tabs and line ends.
#[derive(Default)]
struct Plain {
    /// The last byte was 0xC2, which begins U+0080 to U+009F and also printable characters.
    c2: bool,
}

impl Plain {
    fn clean(&mut self, bytes: &[u8]) -> Vec<u8> {
        let mut out = Vec::with_capacity(bytes.len() + 1);
        for &byte in bytes {
            if std::mem::take(&mut self.c2) {
                if matches!(byte, 0x80..=0x9f) {
                    continue;
                }
                out.push(0xc2);
            }
            match byte {
                0xc2 => self.c2 = true,
                b'\n' | b'\t' => out.push(byte),
                0..=0x1f | 0x7f => {}
                _ => out.push(byte),
            }
        }
        out
    }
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
    fn start(to: Place) -> io::Result<Self> {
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
                    copy(std::fs::File::from(read_end), &to, &stop);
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
fn copy(mut from: std::fs::File, to: &Place, stop: &WakePipe) {
    let mut buf = vec![0u8; 64 * 1024];
    let mut stopping = false;
    let mut plain = Plain::default();
    let mut allowance = Allowance::new(Instant::now());
    loop {
        allowance.renew(Instant::now());
        match from.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => match to.kind {
                Kind::Terminal => to.write(&plain.clean(&buf[..n])),
                Kind::Journal => to.write(allowance.take(&buf[..n])),
                Kind::Other => to.write(&buf[..n]),
            },
            Err(error) if error.kind() == io::ErrorKind::Interrupted => {}
            Err(error) if error.kind() == io::ErrorKind::WouldBlock && !stopping => {
                let mut fds = [
                    pollfd(from.as_raw_fd(), libc::POLLIN),
                    pollfd(stop.read_fd(), libc::POLLIN),
                ];
                let left = allowance.until.saturating_duration_since(Instant::now());
                wait(&mut fds, (allowance.dropped > 0).then_some(left));
                stopping = fds[1].revents != 0;
            }
            Err(_) => break,
        }
    }
    allowance.note();
}

/// The gateway's output threads. Dropping it (an exit or a panic) finishes it.
pub struct Output {
    out: Relay,
    err: Relay,
}

impl Output {
    /// From here on [`log`] only queues, and a panic's message goes the same way.
    pub fn start() -> io::Result<Self> {
        let [out, err] = Place::both();
        let log_to = Place {
            mid_line: err.mid_line.clone(),
            ..err
        };
        let output = Self {
            out: Relay::start(out)?,
            err: Relay::start(err)?,
        };
        std::thread::Builder::new()
            .name("log".into())
            .spawn(move || {
                LOG.get_or_init(Log::default).write_to(&log_to);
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

impl Output {
    /// Waits a moment for what is still to be written. No Node may be started after it.
    pub fn finish(&self) {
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

impl Drop for Output {
    fn drop(&mut self) {
        self.finish();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn place() -> (std::fs::File, Place) {
        let (read, write) = std::io::pipe().unwrap();
        let place = Place {
            fd: std::os::fd::IntoRawFd::into_raw_fd(write),
            kind: Kind::Other,
            mid_line: Arc::default(),
        };
        (OwnedFd::from(read).into(), place)
    }

    fn read_until(from: &mut std::fs::File, end: &str) -> String {
        let mut text = Vec::new();
        let mut buf = [0; 4096];
        while !text.ends_with(end.as_bytes()) {
            let n = from.read(&mut buf).unwrap();
            assert!(n > 0, "ended early: {}", String::from_utf8_lossy(&text));
            text.extend_from_slice(&buf[..n]);
        }
        String::from_utf8(text).unwrap()
    }

    #[test]
    fn own_lines_stand_alone_and_lost_ones_are_counted() {
        let (mut read, to) = place();
        to.write(b"\x1b[8mno line end");
        let log: &'static Log = Box::leak(Box::default());
        for line in 0..QUEUED_LINES + 3 {
            log.push(format!("line {line}\n"));
        }
        std::thread::spawn(move || log.write_to(&to));
        let text = read_until(&mut read, "no room for them\n");
        assert!(text.starts_with("\x1b[8mno line end\nline 0\nline 1\n"));
        assert!(
            text.ends_with("line 1023\nf10-gateway: 3 log lines were lost: no room for them\n")
        );
    }

    #[test]
    fn the_journal_gets_a_part_of_a_flood_and_whole_lines_again_after_it() {
        let now = Instant::now();
        let mut allowance = Allowance::new(now);
        let flood = b"x\n".repeat(NODE_LINES as usize + 500);
        assert_eq!(allowance.take(&flood).len(), NODE_LINES as usize * 2);
        assert_eq!(allowance.take(b"more\nhalf a"), b"");
        assert_eq!(allowance.dropped, 501);
        allowance.renew(now + NODE_LINES_WINDOW);
        assert_eq!(allowance.take(b" line\nnext\n"), b"next\n");
        // One endless line counts as many.
        let endless = vec![b'x'; LONG_LINE * NODE_LINES as usize * 2];
        assert!(allowance.take(&endless).len() < LONG_LINE * NODE_LINES as usize);
    }

    #[test]
    fn a_terminal_gets_nothing_to_obey() {
        let mut plain = Plain::default();
        let text = "a\x1b[8m\r\x07\tb\u{9b}8m\u{e9}\u{a0}\x7f\n";
        let cleaned: Vec<u8> = text.bytes().flat_map(|byte| plain.clean(&[byte])).collect();
        assert_eq!(cleaned, "a[8m\tb8m\u{e9}\u{a0}\n".as_bytes());
    }
}
