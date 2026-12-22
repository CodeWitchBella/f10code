//! The webhook listener's thread: accepts, reads one request per connection, hands it over, writes
//! the answer. Everything a sender can use up is capped: connections, time per phase, bytes, and
//! how many requests a second go on to Node.

use std::io::{self, ErrorKind, Read, Write};
use std::net::{Shutdown, SocketAddr, TcpListener, TcpStream};
use std::os::fd::{AsRawFd, RawFd};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use f10_rtc_core::net::sys::WakePipe;

use super::http1::{self, Head, MAX_BODY, Reject};

/// More wait in the kernel's backlog.
pub const MAX_CONNECTIONS: usize = 8;
const HEAD_TIMEOUT: Duration = Duration::from_secs(10);
const BODY_TIMEOUT: Duration = Duration::from_secs(30);
/// How long the run loop gives Node to answer a delivery.
pub const ANSWER_TIMEOUT: Duration = Duration::from_secs(30);
const WRITE_TIMEOUT: Duration = Duration::from_secs(10);
/// After the answer the rest of the request is read and dropped for this long: closing with
/// unread bytes resets the connection, and the sender could lose the answer.
const LINGER: Duration = Duration::from_secs(1);
const READ_CHUNK: usize = 64 * 1024;
/// Requests that go on to Node, over all hooks: a burst, then this many a second. A request costs
/// one, plus one per 64 KiB of body. Node also limits each hook, but only after reading it.
const BURST: f64 = 100.0;
const PER_SECOND: f64 = 10.0;

/// One request for Node. No `Debug`: the path holds the hook's token.
pub struct Delivery {
    pub ticket: u64,
    pub head: Head,
    pub body: Vec<u8>,
}

#[derive(Debug, PartialEq, Eq)]
pub struct Answer {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

impl Answer {
    /// One of the gateway's own, in the shape of Node's errors.
    pub fn error(status: u16, code: &str) -> Self {
        let mut headers = vec![("content-type".to_owned(), "application/json".to_owned())];
        if matches!(status, 429 | 503) {
            headers.push(("retry-after".into(), "10".into()));
        }
        if status == 405 {
            headers.push(("allow".into(), http1::METHODS.join(", ")));
        }
        Self {
            status,
            headers,
            body: format!("{{\"error\":\"{code}\"}}").into_bytes(),
        }
    }

    fn encode(&self, with_body: bool) -> Vec<u8> {
        let body: &[u8] = if with_body { &self.body } else { b"" };
        let mut out = format!("HTTP/1.1 {} {}\r\n", self.status, reason(self.status));
        for (name, value) in &self.headers {
            out.push_str(&format!("{name}: {value}\r\n"));
        }
        out.push_str(&format!(
            "content-length: {}\r\ncache-control: no-store\r\nx-content-type-options: nosniff\r\n\
             connection: close\r\n\r\n",
            body.len()
        ));
        let mut out = out.into_bytes();
        out.extend_from_slice(body);
        out
    }
}

fn reason(status: u16) -> &'static str {
    match status {
        200 => "OK",
        202 => "Accepted",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        408 => "Request Timeout",
        409 => "Conflict",
        410 => "Gone",
        411 => "Length Required",
        413 => "Content Too Large",
        417 => "Expectation Failed",
        429 => "Too Many Requests",
        431 => "Request Header Fields Too Large",
        500 => "Internal Server Error",
        502 => "Bad Gateway",
        503 => "Service Unavailable",
        504 => "Gateway Timeout",
        505 => "HTTP Version Not Supported",
        // The reason phrase means nothing to a client; the space before it must be there.
        _ => "",
    }
}

/// A listening socket and its thread; dropping it closes both and every connection.
pub struct Listener {
    address: String,
    answers: Sender<(u64, Answer)>,
    wake: Arc<WakePipe>,
    stop: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
}

impl Listener {
    /// Listens on a `hooksListen` value. `deliver` runs on the thread and must not block; false
    /// means the run loop can't take the delivery now.
    pub fn start(
        address: &str,
        deliver: impl Fn(Delivery) -> bool + Send + 'static,
    ) -> io::Result<Self> {
        let socket: SocketAddr = address
            .replace("localhost:", "127.0.0.1:")
            .parse()
            .map_err(|_| io::Error::from(ErrorKind::InvalidInput))?;
        let listener = TcpListener::bind(socket)?;
        listener.set_nonblocking(true)?;
        let wake = Arc::new(WakePipe::new()?);
        let stop = Arc::new(AtomicBool::new(false));
        let (answers, answered) = mpsc::channel();
        let server = Server {
            listener,
            wake: wake.clone(),
            stop: stop.clone(),
            answered,
            deliver,
            conns: Vec::new(),
            accept_at: None,
            budget: Budget::new(Instant::now()),
        };
        let thread = std::thread::Builder::new()
            .name("hooks".into())
            .spawn(move || server.run())?;
        Ok(Self {
            address: address.to_owned(),
            answers,
            wake,
            stop,
            thread: Some(thread),
        })
    }

    /// Whether this still serves `address`.
    pub fn serves(&self, address: &str) -> bool {
        self.address == address && self.thread.as_ref().is_some_and(|t| !t.is_finished())
    }

    pub fn answer(&self, ticket: u64, answer: Answer) {
        // A dead thread has no connection to answer.
        let _ = self.answers.send((ticket, answer));
        self.wake.wake();
    }
}

impl Drop for Listener {
    /// Waits for the thread, which never blocks, so the port is free for the next listener.
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        self.wake.wake();
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

struct Budget {
    left: f64,
    at: Instant,
}

impl Budget {
    fn new(now: Instant) -> Self {
        Self {
            left: BURST,
            at: now,
        }
    }

    fn take(&mut self, body: usize, now: Instant) -> bool {
        let gained = now.saturating_duration_since(self.at).as_secs_f64() * PER_SECOND;
        self.left = (self.left + gained).min(BURST);
        self.at = now;
        let cost = 1.0 + (body / READ_CHUNK) as f64;
        let ok = self.left >= cost;
        if ok {
            self.left -= cost;
        }
        ok
    }
}

enum Phase {
    /// Bytes already searched for the head's end.
    Head(usize),
    Body(Head),
    /// Handed over; nothing is read meanwhile.
    Waiting(u64),
    Writing(Vec<u8>, usize),
    Closing,
}

struct Conn {
    stream: TcpStream,
    buf: Vec<u8>,
    phase: Phase,
    deadline: Instant,
}

impl Conn {
    fn answer(&mut self, answer: &Answer, now: Instant) {
        let head_only = self.buf.starts_with(b"HEAD ");
        self.buf = Vec::new();
        self.phase = Phase::Writing(answer.encode(!head_only), 0);
        self.deadline = now + WRITE_TIMEOUT;
    }

    fn events(&self) -> Option<libc::c_short> {
        match self.phase {
            Phase::Head(_) | Phase::Body(_) | Phase::Closing => Some(libc::POLLIN),
            Phase::Writing(..) => Some(libc::POLLOUT),
            // Not polled: a sender that hung up would report it on every pass.
            Phase::Waiting(_) => None,
        }
    }

    /// Whether the connection goes on.
    fn write(&mut self, now: Instant) -> bool {
        let Phase::Writing(out, at) = &mut self.phase else {
            return true;
        };
        while *at < out.len() {
            match self.stream.write(&out[*at..]) {
                Ok(0) => return false,
                Ok(n) => *at += n,
                Err(e) if e.kind() == ErrorKind::WouldBlock => return true,
                Err(e) if e.kind() == ErrorKind::Interrupted => {}
                Err(_) => return false,
            }
        }
        self.phase = Phase::Closing;
        self.deadline = now + LINGER;
        self.stream.shutdown(Shutdown::Write).is_ok()
    }
}

struct Server<F> {
    listener: TcpListener,
    wake: Arc<WakePipe>,
    stop: Arc<AtomicBool>,
    answered: Receiver<(u64, Answer)>,
    deliver: F,
    conns: Vec<Conn>,
    /// Accepting again after an error such as no free descriptors.
    accept_at: Option<Instant>,
    budget: Budget,
}

impl<F: Fn(Delivery) -> bool> Server<F> {
    fn run(mut self) {
        while !self.stop.load(Ordering::Relaxed) {
            let now = Instant::now();
            self.expire(now);
            let mut fds = vec![pollfd(self.wake.read_fd(), libc::POLLIN)];
            let accepting =
                self.conns.len() < MAX_CONNECTIONS && self.accept_at.is_none_or(|at| now >= at);
            if accepting {
                fds.push(pollfd(self.listener.as_raw_fd(), libc::POLLIN));
            }
            for conn in &self.conns {
                if let Some(events) = conn.events() {
                    fds.push(pollfd(conn.stream.as_raw_fd(), events));
                }
            }
            let timeout = self
                .conns
                .iter()
                .map(|conn| conn.deadline)
                .chain(self.accept_at.filter(|_| !accepting))
                .min()
                .map_or(-1, |at| {
                    at.saturating_duration_since(now)
                        .as_micros()
                        .div_ceil(1000)
                        .min(60_000) as libc::c_int
                });
            // SAFETY: a valid array of `fds.len()` pollfd structs.
            let n = unsafe { libc::poll(fds.as_mut_ptr(), fds.len() as libc::nfds_t, timeout) };
            if n < 0 {
                if io::Error::last_os_error().kind() == ErrorKind::Interrupted {
                    continue;
                }
                return;
            }
            let now = Instant::now();
            let ready: Vec<RawFd> = fds
                .iter()
                .filter(|fd| fd.revents != 0)
                .map(|fd| fd.fd)
                .collect();
            if ready.contains(&self.wake.read_fd()) {
                self.wake.drain();
                while let Ok((ticket, answer)) = self.answered.try_recv() {
                    self.answer(ticket, &answer, now);
                }
            }
            for i in (0..self.conns.len()).rev() {
                if ready.contains(&self.conns[i].stream.as_raw_fd()) && !self.step(i, now) {
                    self.conns.swap_remove(i);
                }
            }
            // Last, so a connection accepted now can't take the number of one just closed.
            if ready.contains(&self.listener.as_raw_fd()) {
                self.accept(now);
            }
        }
    }

    fn accept(&mut self, now: Instant) {
        self.accept_at = None;
        while self.conns.len() < MAX_CONNECTIONS {
            match self.listener.accept() {
                Ok((stream, _)) => {
                    if stream.set_nonblocking(true).is_ok() {
                        self.conns.push(Conn {
                            stream,
                            buf: Vec::new(),
                            phase: Phase::Head(0),
                            deadline: now + HEAD_TIMEOUT,
                        });
                    }
                }
                Err(e) if e.kind() == ErrorKind::WouldBlock => return,
                Err(e)
                    if matches!(
                        e.kind(),
                        ErrorKind::Interrupted | ErrorKind::ConnectionAborted
                    ) => {}
                Err(_) => {
                    self.accept_at = Some(now + Duration::from_secs(1));
                    return;
                }
            }
        }
    }

    /// A slow request is answered, a slow reader of the answer is dropped.
    fn expire(&mut self, now: Instant) {
        self.conns.retain_mut(|conn| {
            if now < conn.deadline {
                return true;
            }
            let (status, code) = match conn.phase {
                Phase::Head(_) | Phase::Body(_) => (408, "request_timeout"),
                Phase::Waiting(_) => (504, "no_answer"),
                Phase::Writing(..) | Phase::Closing => return false,
            };
            conn.answer(&Answer::error(status, code), now);
            true
        });
    }

    fn answer(&mut self, ticket: u64, answer: &Answer, now: Instant) {
        let waiting = self
            .conns
            .iter_mut()
            .find(|conn| matches!(conn.phase, Phase::Waiting(t) if t == ticket));
        if let Some(conn) = waiting {
            conn.answer(answer, now);
        }
    }

    /// Connection `i` is readable or writable; false when it is done.
    fn step(&mut self, i: usize, now: Instant) -> bool {
        let conn = &mut self.conns[i];
        if matches!(conn.phase, Phase::Writing(..)) {
            return conn.write(now);
        }
        let mut chunk = [0u8; READ_CHUNK];
        let read = match conn.stream.read(&mut chunk) {
            // The sender stopped early, or is done after its answer.
            Ok(0) => return false,
            Ok(n) => &chunk[..n],
            Err(e) if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::Interrupted) => {
                return true;
            }
            Err(_) => return false,
        };
        if matches!(conn.phase, Phase::Closing) {
            return true;
        }
        conn.buf.extend_from_slice(read);
        if let Err((status, code)) = self.advance(i, now) {
            self.conns[i].answer(&Answer::error(status, code), now);
        }
        true
    }

    /// Takes a request as far as its bytes go: head, body, then over to the run loop.
    fn advance(&mut self, i: usize, now: Instant) -> Result<(), (u16, &'static str)> {
        let conn = &mut self.conns[i];
        if let Phase::Head(searched) = conn.phase {
            let Some(end) = http1::head_end(&conn.buf, searched).map_err(Reject::answer)? else {
                conn.phase = Phase::Head(conn.buf.len());
                return Ok(());
            };
            let head = http1::parse(&conn.buf[..end]).map_err(Reject::answer)?;
            debug_assert!(head.body <= MAX_BODY);
            if !self.budget.take(head.body, now) {
                return Err((429, "rate_limited"));
            }
            conn.buf.drain(..end);
            conn.phase = Phase::Body(head);
            conn.deadline = now + BODY_TIMEOUT;
        }
        let Phase::Body(head) = &conn.phase else {
            return Ok(());
        };
        if conn.buf.len() < head.body {
            return Ok(());
        }
        static TICKET: AtomicU64 = AtomicU64::new(0);
        let ticket = TICKET.fetch_add(1, Ordering::Relaxed);
        let Phase::Body(head) = std::mem::replace(&mut conn.phase, Phase::Waiting(ticket)) else {
            return Ok(());
        };
        let mut body = std::mem::take(&mut conn.buf);
        // One request per connection: whatever follows it is never looked at.
        body.truncate(head.body);
        // The run loop answers a timeout itself; this covers one that never does.
        conn.deadline = now + ANSWER_TIMEOUT + Duration::from_secs(5);
        if (self.deliver)(Delivery { ticket, head, body }) {
            Ok(())
        } else {
            Err((503, "unavailable"))
        }
    }
}

fn pollfd(fd: RawFd, events: libc::c_short) -> libc::pollfd {
    libc::pollfd {
        fd,
        events,
        revents: 0,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_budget_refills_and_charges_for_size() {
        let start = Instant::now();
        let mut budget = Budget::new(start);
        for _ in 0..BURST as usize {
            assert!(budget.take(0, start));
        }
        assert!(!budget.take(0, start));
        let later = start + Duration::from_secs(1);
        // Ten requests a second, but a 1 MiB body costs seventeen.
        assert!(!budget.take(MAX_BODY, later));
        assert!(budget.take(9 * READ_CHUNK, later));
        assert!(!budget.take(0, later));
    }
}
