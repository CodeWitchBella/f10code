//! The webhook listener's thread: accepts, reads one request per connection, hands it over, writes
//! the answer. Everything a sender can use up is capped: connections, time per phase, bytes, and
//! how many requests a second go on to Node. Requests with a finished head wait for one of a few
//! places; until then a connection costs little, and the oldest goes when a new one needs room.

use std::io::{self, ErrorKind, Read, Write};
use std::net::{Shutdown, SocketAddr, TcpListener, TcpStream};
use std::os::fd::{AsRawFd, RawFd};
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, OnceLock};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use f10_rtc_core::net::sys::WakePipe;

use super::admission::{Admission, STRANGERS_PER_SECOND};
use super::http1::{self, Head, MAX_BODY, MAX_HEAD, Reject};
use crate::run::event_loop::log;

/// Requests whose body is being read or that wait for Node: up to `MAX_BODY` each.
pub const PLACES: usize = 8;
/// How many of them one known path may hold, or all strangers together.
const PLACES_EACH: usize = PLACES / 2;
/// How many requests of one known path keep their connection while they wait for a place and new
/// ones need room.
const QUEUED_EACH: usize = 32;
/// Every other connection buffers no more than a head, 16 KiB and twice that while it grows, so
/// all of them stay under 4 MiB, half of what the places may hold. More wait in the kernel's backlog.
const MAX_CONNECTIONS: usize = 128 + PLACES;
/// New connections taken in one pass, so those already here are read in between.
const ACCEPT_BATCH: usize = 16;
const HEAD_TIMEOUT: Duration = Duration::from_secs(10);
/// For a request with a finished head to get a place. GitHub waits ten seconds in all.
const PLACE_TIMEOUT: Duration = Duration::from_secs(10);
const BODY_TIMEOUT: Duration = Duration::from_secs(30);
/// A body that falls this far behind `BODY_RATE` gives up its place to a request that needs one.
const STRANGER_GRACE: Duration = Duration::from_millis(300);
// Or strangers who stall keep all of their places, and no hook's first delivery gets one.
const _: () = assert!(
    STRANGER_GRACE.as_millis() * (STRANGERS_PER_SECOND as u128) < 1000 * PLACES_EACH as u128
);
const KNOWN_GRACE: Duration = Duration::from_secs(3);
/// Half a megabit a second.
const BODY_RATE: usize = 64 * 1024;
/// How long the run loop gives Node to answer a delivery.
pub const ANSWER_TIMEOUT: Duration = Duration::from_secs(30);
const WRITE_TIMEOUT: Duration = Duration::from_secs(10);
/// After the answer the rest of the request is read and dropped for this long: closing with
/// unread bytes resets the connection, and the sender could lose the answer.
const LINGER: Duration = Duration::from_secs(1);
const READ_CHUNK: usize = 64 * 1024;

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
    ended: Arc<OnceLock<String>>,
    thread: Option<JoinHandle<Option<Admission>>>,
}

impl Listener {
    /// Listens on a `hooksListen` value. `deliver` runs on the thread and must not block; false
    /// means the run loop can't take the delivery now. `ended` runs when the thread dies by itself.
    /// `memory` is what `stop` returned; it stays there if this fails.
    pub fn start(
        address: &str,
        memory: &mut Option<Admission>,
        deliver: impl Fn(Delivery) -> bool + Send + 'static,
        ended: impl FnOnce() + Send + 'static,
    ) -> io::Result<Self> {
        let socket: SocketAddr = address
            .replace("localhost:", "127.0.0.1:")
            .parse()
            .map_err(|_| io::Error::from(ErrorKind::InvalidInput))?;
        let listener = TcpListener::bind(socket)?;
        listener.set_nonblocking(true)?;
        let wake = Arc::new(WakePipe::new()?);
        let stop = Arc::new(AtomicBool::new(false));
        let died = Arc::new(OnceLock::new());
        let (answers, answered) = mpsc::channel();
        let mut server = Server {
            listener,
            wake: wake.clone(),
            stop: stop.clone(),
            answered,
            deliver,
            conns: Vec::new(),
            accept_at: None,
            admission: memory
                .take()
                .unwrap_or_else(|| Admission::new(Instant::now())),
        };
        let thread = std::thread::Builder::new().name("hooks".into()).spawn({
            let reason = died.clone();
            move || {
                let result = catch_unwind(AssertUnwindSafe(|| server.run()));
                let why = match result {
                    Ok(Ok(())) => return Some(server.admission),
                    Ok(Err(error)) => error.to_string(),
                    Err(_) => "panic".to_owned(),
                };
                drop(server);
                let _ = reason.set(why);
                ended();
                None
            }
        })?;
        Ok(Self {
            address: address.to_owned(),
            answers,
            wake,
            stop,
            ended: died,
            thread: Some(thread),
        })
    }

    /// Whether this still serves `address`.
    pub fn serves(&self, address: &str) -> bool {
        self.address == address && self.ended().is_none()
    }

    /// Why the thread died, if it did.
    pub fn ended(&self) -> Option<&str> {
        self.ended.get().map(String::as_str)
    }

    pub fn answer(&self, ticket: u64, answer: Answer) {
        // A dead thread has no connection to answer.
        let _ = self.answers.send((ticket, answer));
        self.wake.wake();
    }

    /// Closes everything and returns what the next listener should know, nothing if the thread
    /// died. Waits for the thread, which never blocks, so the port is free.
    pub fn stop(&mut self) -> Option<Admission> {
        self.stop.store(true, Ordering::Relaxed);
        self.wake.wake();
        self.thread.take()?.join().ok().flatten()
    }
}

impl Drop for Listener {
    fn drop(&mut self) {
        self.stop();
    }
}

enum Phase {
    /// Bytes already searched for the head's end.
    Head(usize),
    /// Waiting for a place; nothing is read meanwhile.
    Queued(Head),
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
    since: Instant,
    deadline: Instant,
    /// The path's key once the head is read, and whether Node took a delivery on it before.
    key: u64,
    known: bool,
    hook: String,
}

impl Conn {
    fn enter(&mut self, phase: Phase, now: Instant, timeout: Duration) {
        self.phase = phase;
        self.since = now;
        self.deadline = now + timeout;
    }

    fn has_place(&self) -> bool {
        matches!(self.phase, Phase::Body(_) | Phase::Waiting(_))
    }

    fn queued(&self) -> bool {
        matches!(self.phase, Phase::Queued(_))
    }

    /// Whether both count against the same limits: one known path, or any two strangers.
    fn shares_with(&self, other: &Self) -> bool {
        self.known == other.known && (!self.known || self.key == other.key)
    }

    /// Whether a new connection may take its room: anything but a request that is getting on.
    fn expendable(&self) -> bool {
        !self.has_place() && !(self.known && self.queued())
    }

    /// When a body that gets no more bytes must make way for a request that waits.
    fn yields_at(&self) -> Option<Instant> {
        let grace = if self.known {
            KNOWN_GRACE
        } else {
            STRANGER_GRACE
        };
        let earned = Duration::from_secs_f64(self.buf.len() as f64 / BODY_RATE as f64);
        matches!(self.phase, Phase::Body(_)).then(|| self.since + grace + earned)
    }

    /// Names a hook whose requests are cut off: Node never hears of those, so its log can't.
    fn log_limited(&self, admission: &mut Admission, now: Instant) {
        if self.known && admission.may_log(self.key, now) {
            log(format!(
                "webhooks: limiting hook {}: too many requests at once, or bodies that stall",
                self.hook
            ));
        }
    }

    fn answer(&mut self, answer: &Answer, now: Instant) {
        let head_only = self.buf.starts_with(b"HEAD ");
        self.buf = Vec::new();
        self.enter(
            Phase::Writing(answer.encode(!head_only), 0),
            now,
            WRITE_TIMEOUT,
        );
    }

    fn events(&self) -> Option<libc::c_short> {
        match self.phase {
            Phase::Head(_) | Phase::Body(_) | Phase::Closing => Some(libc::POLLIN),
            Phase::Writing(..) => Some(libc::POLLOUT),
            // Not polled: a sender that hung up would report it on every pass.
            Phase::Queued(_) | Phase::Waiting(_) => None,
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
        self.enter(Phase::Closing, now, LINGER);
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
    admission: Admission,
}

impl<F: Fn(Delivery) -> bool> Server<F> {
    fn run(&mut self) -> io::Result<()> {
        while !self.stop.load(Ordering::Relaxed) {
            let now = Instant::now();
            self.expire(now);
            self.fill_places(now);
            let mut fds = vec![pollfd(self.wake.read_fd(), libc::POLLIN)];
            let accepting = self.accept_at.is_none_or(|at| now >= at);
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
                .chain(self.next_yield())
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
                let error = io::Error::last_os_error();
                if error.kind() == ErrorKind::Interrupted {
                    continue;
                }
                return Err(error);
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
        Ok(())
    }

    fn accept(&mut self, now: Instant) {
        self.accept_at = None;
        for _ in 0..ACCEPT_BATCH {
            match self.listener.accept() {
                Ok((stream, _)) => {
                    if stream.set_nonblocking(true).is_ok() && self.make_room(now) {
                        self.conns.push(Conn {
                            stream,
                            buf: Vec::new(),
                            phase: Phase::Head(0),
                            since: now,
                            deadline: now + HEAD_TIMEOUT,
                            key: 0,
                            known: false,
                            hook: String::new(),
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

    /// Drops a connection if all are taken: of a hook with too many waiting, or else the one that
    /// has gone longest without getting on.
    fn make_room(&mut self, now: Instant) -> bool {
        if self.conns.len() < MAX_CONNECTIONS {
            return true;
        }
        let hogs = |conn: &Conn| {
            let waiting = |c: &&Conn| c.queued() && c.shares_with(conn);
            conn.known && conn.queued() && self.conns.iter().filter(waiting).count() > QUEUED_EACH
        };
        let Some(i) = self.oldest(hogs).or_else(|| self.oldest(Conn::expendable)) else {
            return false;
        };
        self.conns
            .swap_remove(i)
            .log_limited(&mut self.admission, now);
        true
    }

    fn oldest(&self, matches: impl Fn(&Conn) -> bool) -> Option<usize> {
        (0..self.conns.len())
            .filter(|&i| matches(&self.conns[i]))
            .min_by_key(|&i| self.conns[i].since)
    }

    /// Whether queued request `i` can have a place now. If not, the body that would have to make
    /// way first and when, unless only Node's answers can free one.
    fn room_for(&self, i: usize) -> Result<(), Option<(Instant, usize)>> {
        let shares = |conn: &Conn| conn.shares_with(&self.conns[i]);
        let taken = self.conns.iter().filter(|conn| conn.has_place());
        let share_full = taken.clone().filter(|conn| shares(conn)).count() >= PLACES_EACH;
        if !share_full && taken.count() < PLACES {
            return Ok(());
        }
        let bodies = self.conns.iter().enumerate();
        Err(bodies
            .filter(|(_, conn)| !share_full || shares(conn))
            .filter_map(|(j, conn)| Some((conn.yields_at()?, j)))
            .min())
    }

    fn next_yield(&self) -> Option<Instant> {
        (0..self.conns.len())
            .filter(|&i| self.conns[i].queued())
            .filter_map(|i| self.room_for(i).err().flatten())
            .map(|(at, _)| at)
            .min()
    }

    /// Gives places to waiting requests, known senders first. One that can't have any yet doesn't
    /// hold up those behind it.
    fn fill_places(&mut self, now: Instant) {
        let mut waiting: Vec<usize> = (0..self.conns.len())
            .filter(|&i| self.conns[i].queued())
            .collect();
        waiting.sort_by_key(|&i| (!self.conns[i].known, self.conns[i].since));
        for i in waiting {
            match self.room_for(i) {
                Ok(()) => {}
                Err(Some((at, slow))) if now >= at => {
                    self.conns[slow].log_limited(&mut self.admission, now);
                    self.conns[slow].answer(&Answer::error(503, "unavailable"), now);
                }
                Err(_) => continue,
            }
            let conn = &mut self.conns[i];
            if let Phase::Queued(head) = std::mem::replace(&mut conn.phase, Phase::Closing) {
                conn.enter(Phase::Body(head), now, BODY_TIMEOUT);
            }
            if let Err((status, code)) = self.hand_over(i, now) {
                self.conns[i].answer(&Answer::error(status, code), now);
            }
        }
    }

    /// A slow request is answered, a slow reader of the answer is dropped.
    fn expire(&mut self, now: Instant) {
        self.conns.retain_mut(|conn| {
            if now < conn.deadline {
                return true;
            }
            if matches!(conn.phase, Phase::Body(_)) {
                conn.log_limited(&mut self.admission, now);
            }
            let (status, code) = match conn.phase {
                Phase::Head(_) | Phase::Body(_) => (408, "request_timeout"),
                Phase::Queued(_) => (503, "unavailable"),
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
            self.admission.learn(conn.key, answer.status, now);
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
        let room = match conn.phase {
            Phase::Head(_) => MAX_HEAD.saturating_sub(conn.buf.len()),
            _ => READ_CHUNK,
        };
        let read = match conn.stream.read(&mut chunk[..room]) {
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

    /// Takes a request as far as its bytes go: a head waits for a place, a whole body goes on.
    fn advance(&mut self, i: usize, now: Instant) -> Result<(), (u16, &'static str)> {
        let conn = &mut self.conns[i];
        if let Phase::Head(searched) = conn.phase {
            let Some(end) = http1::head_end(&conn.buf, searched).map_err(Reject::answer)? else {
                conn.phase = Phase::Head(conn.buf.len());
                return Ok(());
            };
            let head = http1::parse(&conn.buf[..end]).map_err(Reject::answer)?;
            debug_assert!(head.body <= MAX_BODY);
            conn.key = self.admission.key(&head.path);
            conn.known = self.admission.knows(conn.key);
            conn.hook = head.hook().to_owned();
            if !self.admission.take(conn.key, head.body, now) {
                conn.log_limited(&mut self.admission, now);
                return Err((429, "rate_limited"));
            }
            conn.buf.drain(..end);
            conn.enter(Phase::Queued(head), now, PLACE_TIMEOUT);
        }
        self.hand_over(i, now)
    }

    /// Passes a request with its whole body to the run loop.
    fn hand_over(&mut self, i: usize, now: Instant) -> Result<(), (u16, &'static str)> {
        let conn = &mut self.conns[i];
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

    /// A server whose connections are made up: phases and times are all its rules look at.
    fn server(now: Instant) -> Server<fn(Delivery) -> bool> {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        Server {
            listener,
            wake: Arc::new(WakePipe::new().unwrap()),
            stop: Arc::default(),
            answered: mpsc::channel().1,
            deliver: |_| true,
            conns: Vec::new(),
            accept_at: None,
            admission: Admission::new(now),
        }
    }

    fn head(body: usize) -> Head {
        let text =
            format!("POST /api/hooks/a/t HTTP/1.1\r\nHost: a\r\nContent-Length: {body}\r\n\r\n");
        http1::parse(text.as_bytes()).unwrap()
    }

    impl<F> Server<F> {
        fn add(&mut self, hook: Option<u64>, phase: Phase, since: Instant, timeout: Duration) {
            let _sender = TcpStream::connect(self.listener.local_addr().unwrap()).unwrap();
            let (stream, _) = self.listener.accept().unwrap();
            self.conns.push(Conn {
                stream,
                buf: Vec::new(),
                phase,
                since,
                deadline: since + timeout,
                key: hook.unwrap_or(self.conns.len() as u64 + 1000),
                known: hook.is_some(),
                hook: String::new(),
            });
        }

        fn queue(&mut self, hook: Option<u64>, count: usize, since: Instant) {
            for _ in 0..count {
                self.add(hook, Phase::Queued(head(9)), since, PLACE_TIMEOUT);
            }
        }

        fn places(&self, hook: Option<u64>) -> usize {
            let of_hook = |c: &&Conn| c.known == hook.is_some() && hook.is_none_or(|h| h == c.key);
            self.conns
                .iter()
                .filter(of_hook)
                .filter(|c| c.has_place())
                .count()
        }
    }

    const MS: Duration = Duration::from_millis(1);

    #[test]
    fn places_go_to_known_hooks_first_and_nobody_gets_them_all() {
        let start = Instant::now();
        let mut server = server(start);
        server.queue(None, 6, start);
        server.fill_places(start);
        assert_eq!(server.places(None), PLACES_EACH);

        // The strangers are older, but get what the hooks leave.
        server.conns.clear();
        server.queue(None, 6, start);
        server.queue(Some(1), 6, start + MS);
        server.queue(Some(2), 1, start + MS);
        server.fill_places(start + MS);
        let places = |server: &Server<_>| [None, Some(1), Some(2)].map(|who| server.places(who));
        assert_eq!(places(&server), [3, 4, 1]);

        // Every body stalls. A stranger makes way first, for another hook before a stranger.
        let yields = start + MS + STRANGER_GRACE;
        server.queue(Some(3), 1, start + 2 * MS);
        server.fill_places(yields - MS);
        assert_eq!(server.places(Some(3)), 0);
        assert_eq!(server.next_yield(), Some(yields));
        server.fill_places(yields);
        assert_eq!(server.places(Some(3)), 1);
        assert_eq!(places(&server), [2, 4, 1]);

        // The first hook's waiting requests take over its own places, and no others.
        let queued = |server: &Server<_>| {
            let of_first = |c: &&Conn| c.queued() && c.key == 1;
            server.conns.iter().filter(of_first).count()
        };
        assert_eq!(queued(&server), 2);
        server.fill_places(start + Duration::from_secs(5));
        assert_eq!((queued(&server), server.places(Some(1))), (0, 4));
    }

    #[test]
    fn a_body_that_keeps_coming_keeps_its_place() {
        let start = Instant::now();
        let mut server = server(start);
        server.queue(None, 5, start);
        server.fill_places(start);
        for conn in &mut server.conns[..PLACES_EACH] {
            conn.buf = vec![0; BODY_RATE];
        }
        server.fill_places(start + Duration::from_secs(1));
        assert!(server.conns[4].queued());
        server.fill_places(start + Duration::from_secs(1) + STRANGER_GRACE);
        assert!(!server.conns[4].queued());
    }

    #[test]
    fn a_full_house_drops_a_hog_then_strangers_but_no_other_hooks() {
        let start = Instant::now();
        let mut server = server(start);
        let of = |server: &Server<_>, key| server.conns.iter().filter(|c| c.key == key).count();
        server.queue(None, MAX_CONNECTIONS - 3 * QUEUED_EACH - 1, start);
        for hook in 1..=3 {
            server.queue(Some(hook), QUEUED_EACH, start);
        }
        server.queue(Some(1), 1, start + MS);
        assert!(server.make_room(start));
        assert_eq!(of(&server, 1), QUEUED_EACH);
        for hook in 4..4 + (MAX_CONNECTIONS - 3 * QUEUED_EACH - 1) as u64 {
            server.queue(Some(hook), 1, start);
            assert!(server.make_room(start));
        }
        assert!(server.conns.iter().all(|conn| conn.known));
        server.queue(Some(4), 1, start);
        assert!(!server.make_room(start));
        assert_eq!([1, 2, 3].map(|hook| of(&server, hook)), [QUEUED_EACH; 3]);
    }

    #[test]
    fn waiting_and_writing_end() {
        let start = Instant::now();
        let mut server = server(start);
        server.queue(Some(1), 1, start);
        server.expire(start + PLACE_TIMEOUT - MS);
        assert!(server.conns[0].queued());
        let answered = start + PLACE_TIMEOUT;
        server.expire(answered);
        let Phase::Writing(answer, _) = &server.conns[0].phase else {
            panic!("no answer");
        };
        assert!(answer.starts_with(b"HTTP/1.1 503"));
        server.add(None, Phase::Closing, answered, LINGER);
        server.expire(answered + LINGER);
        assert_eq!(server.conns.len(), 1);
        server.expire(answered + WRITE_TIMEOUT);
        assert!(server.conns.is_empty());
    }

    /// A dead thread is reported and doesn't count as serving.
    #[test]
    fn a_dead_thread_says_so() {
        let (tx, died) = mpsc::channel();
        let free = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = free.local_addr().unwrap().to_string();
        drop(free);
        let listener = Listener::start(
            &address,
            &mut None,
            |_| panic!("on purpose"),
            move || tx.send(()).unwrap(),
        )
        .unwrap();
        assert!(listener.serves(&address) && listener.ended().is_none());
        let mut sender = TcpStream::connect(&address).unwrap();
        sender
            .write_all(b"GET /api/hooks/a/t HTTP/1.1\r\nHost: a\r\n\r\n")
            .unwrap();
        died.recv_timeout(Duration::from_secs(10)).unwrap();
        assert!(!listener.serves(&address));
        assert_eq!(listener.ended(), Some("panic"));
    }
}
