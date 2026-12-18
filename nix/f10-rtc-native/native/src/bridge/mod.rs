//! The loopback bridge (design §4.2): an HTTP/1.1 listener on 127.0.0.1 that lets the phone's
//! native loaders (images, video, WebViews) read an environment's assets over the RTC "http"
//! channel. Rust checks and frames; the embedder's JS executor fetches. Each request goes to the
//! handler as `Request`; the embedder answers with `respond`, then one `chunk` per `Pull` until
//! `end`. A `Cancel` means Rust is done with the request (client gone, no body wanted, timeout,
//! pause) and nothing more is accepted for it.
//!
//! The port stays bound until the bridge drops (for the embedder: the process). Pausing closes
//! connections and refuses new ones instead of unbinding: a freed port could be taken by another
//! app, which would then receive the secret URLs our loaders still hold.
//!
//! Any app on the phone can reach loopback, so every request needs a registered 128-bit secret as
//! its first path segment, the exact `Host`, GET or HEAD and a read-only path; refusals never reach
//! the handler. Nothing here logs: paths and secrets must never leave the process.

pub mod http1;

use std::collections::HashMap;
use std::io::{ErrorKind, Read, Write};
use std::net::{Ipv4Addr, Shutdown, SocketAddr, TcpListener, TcpStream};
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender, channel};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use http1::{Head, MAX_HEAD, Method};

/// Native loaders keep many sockets alive; past this the accept thread waits (clients queue in the
/// kernel's backlog) and closes the longest-idle keep-alive connection, never answering 503.
pub const MAX_CONNECTIONS: usize = 16;
/// First byte to end of head, and between requests on a kept-alive connection.
pub const HEAD_TIMEOUT: Duration = Duration::from_secs(5);
/// How long Rust waits for the embedder's answer or next chunk before giving up on a request.
pub const ANSWER_TIMEOUT: Duration = Duration::from_secs(60);
/// A larger `chunk` is refused; the executor's DATA frames are 64 KiB.
pub const MAX_CHUNK: usize = 1024 * 1024;
const MAX_SECRETS: usize = 1024;
const MAX_SCOPE: usize = 512;
/// 16 random bytes, base64url without padding.
pub const SECRET_LEN: usize = 22;
const POLL: Duration = Duration::from_millis(100);
/// What renders (agent HTML) run under, as the desktop's f10render protocol: an opaque origin.
const RENDER_CSP: &str = "sandbox allow-scripts allow-forms allow-popups allow-downloads";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    /// An environment's read-only routes.
    Env = 1,
    /// One HTML render grant; the embedder maps its paths under the grant.
    Render = 2,
}

#[derive(Debug, PartialEq, Eq)]
pub enum BridgeError {
    Invalid,
    Full,
    NoRequest,
    State,
    TooBig,
}

struct Registration {
    secret: [u8; SECRET_LEN],
    kind: Kind,
    scope: Arc<str>,
}

/// The secrets the bridge answers to. They outlive a stop/start (loaders keep their URLs while
/// the app is foreground again) and die with the process, so they rotate per launch.
#[derive(Default)]
pub struct Registry {
    entries: Mutex<Vec<Registration>>,
}

impl Registry {
    /// A new secret for `kind`; requests under it carry `scope` (an environment id, or the
    /// embedder's key for a render grant).
    pub fn register(&self, kind: Kind, scope: &str) -> Result<String, BridgeError> {
        if scope.is_empty() || scope.len() > MAX_SCOPE {
            return Err(BridgeError::Invalid);
        }
        let mut raw = [0u8; 16];
        aws_lc_rs::rand::fill(&mut raw).map_err(|_| BridgeError::Invalid)?;
        let secret = f10_rtc_crypto::base64url(&raw);
        let mut entries = lock(&self.entries);
        if entries.len() >= MAX_SECRETS {
            return Err(BridgeError::Full);
        }
        let mut bytes = [0u8; SECRET_LEN];
        bytes.copy_from_slice(secret.as_bytes());
        entries.push(Registration {
            secret: bytes,
            kind,
            scope: scope.into(),
        });
        Ok(secret)
    }

    /// Forgets every secret, as when a new embedder runtime replaces the one that held them.
    pub fn clear(&self) {
        lock(&self.entries).clear();
    }

    pub fn unregister(&self, secret: &str) -> bool {
        let mut entries = lock(&self.entries);
        let before = entries.len();
        entries.retain(|r| !ct_eq(&r.secret, secret.as_bytes()));
        entries.len() != before
    }

    /// Compares against every secret in constant time per byte, so timing tells nothing about how
    /// much of a guess was right.
    fn find(&self, candidate: &[u8]) -> Option<(Kind, Arc<str>)> {
        if candidate.len() != SECRET_LEN {
            return None;
        }
        let mut found = None;
        for r in lock(&self.entries).iter() {
            if ct_eq(&r.secret, candidate) {
                found = Some((r.kind, r.scope.clone()));
            }
        }
        found
    }
}

fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// A request that passed every check. Strings are valid only during the handler call.
pub struct Request<'a> {
    pub id: u64,
    pub method: Method,
    pub kind: Kind,
    pub scope: &'a str,
    /// Path and query after the secret, percent-encoded as received; starts with `/`.
    pub path: &'a str,
    pub range: Option<&'a str>,
    pub if_none_match: Option<&'a str>,
    pub if_modified_since: Option<&'a str>,
    pub accept: Option<&'a str>,
}

pub enum BridgeEvent<'a> {
    Request(&'a Request<'a>),
    /// Send the next body chunk (or `end`).
    Pull(u64),
    Cancel(u64),
}

/// Called on bridge threads, several at once; must only enqueue, and must not call `stop` or
/// `pause`.
pub type Handler = Arc<dyn Fn(BridgeEvent<'_>) + Send + Sync>;

enum Answer {
    Head {
        status: u16,
        headers: Vec<(String, String)>,
    },
    Chunk(Vec<u8>),
    End {
        error: bool,
    },
    Stop,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum State {
    AwaitHead,
    Body { pulled: bool },
}

struct Pending {
    tx: Sender<Answer>,
    state: State,
}

struct Conn {
    stream: TcpStream,
    idle_since: Option<Instant>,
}

#[derive(Default)]
struct Conns {
    live: HashMap<u64, Conn>,
    next: u64,
}

struct Shared {
    registry: Arc<Registry>,
    handler: Mutex<Handler>,
    host: String,
    stopping: AtomicBool,
    /// Connections are closed unread and no request reaches the handler.
    paused: AtomicBool,
    conns: Mutex<Conns>,
    freed: Condvar,
    requests: Mutex<HashMap<u64, Pending>>,
}

impl Shared {
    fn emit(&self, event: BridgeEvent<'_>) {
        let handler = lock(&self.handler).clone();
        handler(event);
    }
}

/// Request ids never repeat within the process, so a late answer for a request of a stopped
/// bridge can't land on a new one.
static NEXT_REQUEST: AtomicU64 = AtomicU64::new(1);

pub struct Bridge {
    shared: Arc<Shared>,
    port: u16,
    accept: Option<JoinHandle<()>>,
}

impl Bridge {
    /// Listens on `127.0.0.1:port` (or a free port when it's 0 or taken).
    pub fn start(registry: Arc<Registry>, handler: Handler, port: u16) -> std::io::Result<Bridge> {
        let bind = |port| TcpListener::bind(SocketAddr::from((Ipv4Addr::LOCALHOST, port)));
        let listener = match bind(port) {
            Ok(l) => l,
            Err(_) if port != 0 => bind(0)?,
            Err(e) => return Err(e),
        };
        let port = listener.local_addr()?.port();
        let shared = Arc::new(Shared {
            registry,
            handler: Mutex::new(handler),
            host: format!("127.0.0.1:{port}"),
            stopping: AtomicBool::new(false),
            paused: AtomicBool::new(false),
            conns: Mutex::default(),
            freed: Condvar::new(),
            requests: Mutex::default(),
        });
        let accept = {
            let shared = shared.clone();
            std::thread::Builder::new()
                .name("f10-bridge".into())
                .spawn(move || accept_loop(&shared, listener))?
        };
        Ok(Bridge {
            shared,
            port,
            accept: Some(accept),
        })
    }

    pub fn port(&self) -> u16 {
        self.port
    }

    /// The response head for `req`: `status` 200–599 and `headers` as `name: value` lines
    /// separated by CRLF. Framing and connection headers are the bridge's and are dropped.
    pub fn respond(&self, req: u64, status: u16, headers: &str) -> Result<(), BridgeError> {
        if !(200..=599).contains(&status) {
            return Err(BridgeError::Invalid);
        }
        let headers = parse_response_headers(headers).ok_or(BridgeError::Invalid)?;
        let mut requests = lock(&self.shared.requests);
        let pending = requests.get_mut(&req).ok_or(BridgeError::NoRequest)?;
        if pending.state != State::AwaitHead {
            return Err(BridgeError::State);
        }
        pending.state = State::Body { pulled: false };
        let _ = pending.tx.send(Answer::Head { status, headers });
        Ok(())
    }

    /// The next body bytes, answering one `Pull`.
    pub fn chunk(&self, req: u64, data: &[u8]) -> Result<(), BridgeError> {
        if data.len() > MAX_CHUNK {
            return Err(BridgeError::TooBig);
        }
        let mut requests = lock(&self.shared.requests);
        let pending = requests.get_mut(&req).ok_or(BridgeError::NoRequest)?;
        if pending.state != (State::Body { pulled: true }) {
            return Err(BridgeError::State);
        }
        pending.state = State::Body { pulled: false };
        let _ = pending.tx.send(Answer::Chunk(data.to_vec()));
        Ok(())
    }

    /// Ends `req`: the body is complete, or (`error`) the response breaks off. Before `respond`
    /// the client gets 502.
    pub fn end(&self, req: u64, error: bool) -> Result<(), BridgeError> {
        let pending = lock(&self.shared.requests)
            .remove(&req)
            .ok_or(BridgeError::NoRequest)?;
        let _ = pending.tx.send(Answer::End { error });
        Ok(())
    }

    /// Stops serving without giving up the port: closes every connection, and later ones are
    /// closed unread until `resume`. `Cancel` for each open request is delivered before this
    /// returns, and no handler call follows it until `resume`.
    pub fn pause(&self) {
        let shared = &self.shared;
        shared.paused.store(true, Ordering::SeqCst);
        // Under the locks the accept loop and `handle` check `paused` under, so whatever they let
        // in before is shut down here.
        for conn in lock(&shared.conns).live.values() {
            let _ = conn.stream.shutdown(Shutdown::Both);
        }
        for pending in lock(&shared.requests).values() {
            let _ = pending.tx.send(Answer::Stop);
        }
        shared.freed.notify_all();
        let mut conns = lock(&shared.conns);
        while !conns.live.is_empty() {
            conns = shared.freed.wait(conns).unwrap_or_else(|e| e.into_inner());
        }
    }

    /// Serves again, with `handler` from now on.
    pub fn resume(&self, handler: Handler) {
        *lock(&self.shared.handler) = handler;
        self.shared.paused.store(false, Ordering::SeqCst);
    }

    /// Closes the listener and every connection; `Cancel` for each open request is delivered
    /// before this returns, and no handler call follows it.
    pub fn stop(mut self) {
        self.shutdown();
    }

    fn shutdown(&mut self) {
        let Some(accept) = self.accept.take() else {
            return;
        };
        let shared = &self.shared;
        shared.stopping.store(true, Ordering::SeqCst);
        for conn in lock(&shared.conns).live.values() {
            let _ = conn.stream.shutdown(Shutdown::Both);
        }
        for pending in lock(&shared.requests).values() {
            let _ = pending.tx.send(Answer::Stop);
        }
        shared.freed.notify_all();
        // Wakes a blocking accept; the loop sees `stopping` and exits.
        let _ = TcpStream::connect_timeout(
            &SocketAddr::from((Ipv4Addr::LOCALHOST, self.port)),
            Duration::from_secs(1),
        );
        let _ = accept.join();
    }
}

impl Drop for Bridge {
    fn drop(&mut self) {
        self.shutdown();
    }
}

fn accept_loop(shared: &Arc<Shared>, listener: TcpListener) {
    let mut threads: Vec<JoinHandle<()>> = Vec::new();
    loop {
        let Ok((stream, _)) = listener.accept() else {
            if shared.stopping.load(Ordering::SeqCst) {
                break;
            }
            // EMFILE and friends: back off rather than spin.
            std::thread::sleep(POLL);
            continue;
        };
        if shared.stopping.load(Ordering::SeqCst) {
            break;
        }
        if shared.paused.load(Ordering::SeqCst) {
            let _ = stream.shutdown(Shutdown::Both);
            continue;
        }
        // The accepted client waits, unread, like those still in the backlog, until a slot frees.
        let mut conns = lock(&shared.conns);
        while conns.live.len() >= MAX_CONNECTIONS
            && !shared.stopping.load(Ordering::SeqCst)
            && !shared.paused.load(Ordering::SeqCst)
        {
            if let Some(idle) = conns
                .live
                .values()
                .filter_map(|c| c.idle_since.map(|t| (t, c)))
                .min_by_key(|(t, _)| *t)
                .map(|(_, c)| c)
            {
                let _ = idle.stream.shutdown(Shutdown::Both);
            }
            conns = shared
                .freed
                .wait_timeout(conns, POLL)
                .unwrap_or_else(|e| e.into_inner())
                .0;
        }
        if shared.stopping.load(Ordering::SeqCst) {
            break;
        }
        // Checked under the lock `pause` shuts connections down under.
        if shared.paused.load(Ordering::SeqCst) {
            drop(conns);
            let _ = stream.shutdown(Shutdown::Both);
            continue;
        }
        let Ok(handle) = stream.try_clone() else {
            continue;
        };
        let id = conns.next;
        conns.next += 1;
        conns.live.insert(
            id,
            Conn {
                stream: handle,
                idle_since: None,
            },
        );
        drop(conns);
        threads.retain(|t| !t.is_finished());
        let shared2 = shared.clone();
        let spawned = std::thread::Builder::new()
            .name("f10-bridge-conn".into())
            .spawn(move || {
                let _release = Release(&shared2, id);
                // A panic closes this connection only; never print what it carried.
                let _ = catch_unwind(AssertUnwindSafe(|| {
                    Connection::new(&shared2, id, stream).serve()
                }));
            });
        match spawned {
            Ok(t) => threads.push(t),
            Err(_) => {
                lock(&shared.conns).live.remove(&id);
            }
        }
    }
    drop(listener);
    for t in threads {
        let _ = t.join();
    }
}

/// Frees the connection's slot however its thread ends.
struct Release<'a>(&'a Shared, u64);

impl Drop for Release<'_> {
    fn drop(&mut self) {
        lock(&self.0.conns).live.remove(&self.1);
        self.0.freed.notify_all();
    }
}

enum Framing {
    None,
    Length(u64),
    Chunked,
    UntilClose,
}

struct Connection<'a> {
    shared: &'a Shared,
    id: u64,
    stream: TcpStream,
    buf: Vec<u8>,
}

/// What a request left the connection fit for.
enum After {
    KeepAlive,
    Close,
}

impl<'a> Connection<'a> {
    fn new(shared: &'a Shared, id: u64, stream: TcpStream) -> Self {
        let _ = stream.set_nodelay(true);
        Connection {
            shared,
            id,
            stream,
            buf: Vec::new(),
        }
    }

    fn set_idle(&self, idle: bool) {
        if let Some(conn) = lock(&self.shared.conns).live.get_mut(&self.id) {
            conn.idle_since = idle.then(Instant::now);
        }
    }

    fn serve(mut self) {
        let mut first = true;
        loop {
            if !first {
                self.set_idle(true);
            }
            first = false;
            let head_len = match self.read_head() {
                Ok(n) => n,
                Err(Some(status)) => {
                    self.set_idle(false);
                    let _ = self.refuse(status);
                    return;
                }
                Err(None) => return,
            };
            self.set_idle(false);
            let head_bytes: Vec<u8> = self.buf.drain(..head_len).collect();
            let after = match http1::parse(&head_bytes) {
                Some(head) => self.handle(&head),
                None => self.refuse(400),
            };
            if matches!(after, After::Close)
                || self.shared.stopping.load(Ordering::SeqCst)
                || self.shared.paused.load(Ordering::SeqCst)
            {
                return;
            }
        }
    }

    /// Reads one head into `buf`; its length, or the status to refuse with (`None`: just close).
    fn read_head(&mut self) -> Result<usize, Option<u16>> {
        let mut deadline = Instant::now() + HEAD_TIMEOUT;
        let mut started = !self.buf.is_empty();
        loop {
            if let Some(end) = http1::head_end(&self.buf) {
                return if end > MAX_HEAD {
                    Err(Some(431))
                } else {
                    Ok(end)
                };
            }
            if self.buf.len() > MAX_HEAD {
                return Err(Some(431));
            }
            let now = Instant::now();
            if now >= deadline {
                return Err(started.then_some(408));
            }
            let _ = self.stream.set_read_timeout(Some(deadline - now));
            let mut chunk = [0u8; 2048];
            match self.stream.read(&mut chunk) {
                Ok(0) => return Err(None),
                Ok(n) => {
                    if !started {
                        started = true;
                        deadline = Instant::now() + HEAD_TIMEOUT;
                    }
                    self.buf.extend_from_slice(&chunk[..n]);
                }
                Err(e) if e.kind() == ErrorKind::Interrupted => {}
                Err(e) if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => {
                    return Err(started.then_some(408));
                }
                Err(_) => return Err(None),
            }
        }
    }

    fn refuse(&mut self, status: u16) -> After {
        let allow = if status == 405 {
            "Allow: GET, HEAD\r\n"
        } else {
            ""
        };
        let head = format!(
            "HTTP/1.1 {status} {}\r\nContent-Length: 0\r\nCache-Control: no-store\r\n\
             Referrer-Policy: no-referrer\r\nX-Content-Type-Options: nosniff\r\n{allow}\
             Connection: close\r\n\r\n",
            http1::reason(status)
        );
        let _ = self.stream.write_all(head.as_bytes());
        After::Close
    }

    /// The checks of design §4.2, in order; a request that passes goes to the handler.
    fn handle(&mut self, head: &Head<'_>) -> After {
        if head.one("host") != Ok(Some(self.shared.host.as_str())) {
            return self.refuse(421);
        }
        let method = match head.method {
            "GET" => Method::Get,
            "HEAD" => Method::Head,
            _ => return self.refuse(405),
        };
        let body = head.has("transfer-encoding")
            || match head.one("content-length") {
                Ok(None) => false,
                Ok(Some(v)) => v != "0",
                Err(http1::Duplicate) => true,
            };
        if body {
            return self.refuse(400);
        }
        let Some((secret, rest)) = head
            .target
            .strip_prefix('/')
            .and_then(|t| t.split_at_checked(SECRET_LEN))
        else {
            return self.refuse(404);
        };
        let Some((kind, scope)) = self.shared.registry.find(secret.as_bytes()) else {
            return self.refuse(404);
        };
        if !http1::is_forwardable_path(rest)
            || (kind == Kind::Env && !http1::is_env_read_path(rest))
        {
            return self.refuse(404);
        }
        let (Ok(range), Ok(if_none_match), Ok(if_modified_since), Ok(accept)) = (
            head.one("range"),
            head.one("if-none-match"),
            head.one("if-modified-since"),
            head.one("accept"),
        ) else {
            return self.refuse(400);
        };
        // The embedder can't evaluate If-Range, so a range of a file that changed since would be
        // spliced onto the old bytes; the whole file is always right.
        let range = range.filter(|_| !head.has("if-range"));
        let id = NEXT_REQUEST.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = channel();
        {
            let mut requests = lock(&self.shared.requests);
            // Checked under the lock `pause` cancels open requests under.
            if self.shared.paused.load(Ordering::SeqCst) {
                return After::Close;
            }
            requests.insert(
                id,
                Pending {
                    tx,
                    state: State::AwaitHead,
                },
            );
        }
        self.shared.emit(BridgeEvent::Request(&Request {
            id,
            method,
            kind,
            scope: &scope,
            path: rest,
            range,
            if_none_match,
            if_modified_since,
            accept,
        }));
        let after = self.exchange(id, &rx, method, kind, head);
        // The embedder hears `Cancel` unless it ended the request itself.
        if lock(&self.shared.requests).remove(&id).is_some() {
            self.shared.emit(BridgeEvent::Cancel(id));
        }
        after
    }

    /// Waits for the embedder's next answer, watching for the client going away.
    fn wait(&self, rx: &Receiver<Answer>) -> Result<Answer, Option<u16>> {
        let deadline = Instant::now() + ANSWER_TIMEOUT;
        loop {
            match rx.recv_timeout(POLL) {
                Ok(Answer::Stop) | Err(RecvTimeoutError::Disconnected) => return Err(None),
                Ok(answer) => return Ok(answer),
                Err(RecvTimeoutError::Timeout) => {
                    if self.client_gone() {
                        return Err(None);
                    }
                    if Instant::now() >= deadline {
                        return Err(Some(504));
                    }
                }
            }
        }
    }

    fn client_gone(&self) -> bool {
        if self.stream.set_nonblocking(true).is_err() {
            return true;
        }
        let gone = match self.stream.peek(&mut [0u8; 1]) {
            Ok(0) => true,
            Ok(_) => false,
            Err(e) => e.kind() != ErrorKind::WouldBlock,
        };
        gone || self.stream.set_nonblocking(false).is_err()
    }

    fn exchange(
        &mut self,
        id: u64,
        rx: &Receiver<Answer>,
        method: Method,
        kind: Kind,
        head: &Head<'_>,
    ) -> After {
        let (status, headers) = match self.wait(rx) {
            Ok(Answer::Head { status, headers }) => (status, headers),
            Ok(_) => return self.refuse(502),
            Err(Some(status)) => return self.refuse(status),
            Err(None) => return After::Close,
        };
        let content_length = headers
            .iter()
            .find(|(n, _)| n.eq_ignore_ascii_case("content-length"))
            .map(|(_, v)| v.parse::<u64>().unwrap_or(0));
        let bodiless = method == Method::Head || status == 204 || status == 304;
        let framing = match (bodiless, content_length) {
            (true, _) => Framing::None,
            (false, Some(n)) => Framing::Length(n),
            (false, None) if head.http11 => Framing::Chunked,
            (false, None) => Framing::UntilClose,
        };
        let close = head.wants_close() || matches!(framing, Framing::UntilClose);
        let mut out = format!("HTTP/1.1 {status} {}\r\n", http1::reason(status));
        for (name, value) in &headers {
            if status == 204 && name.eq_ignore_ascii_case("content-length") {
                continue;
            }
            out.push_str(&format!("{name}: {value}\r\n"));
        }
        out.push_str("Referrer-Policy: no-referrer\r\nX-Content-Type-Options: nosniff\r\n");
        if kind == Kind::Render {
            out.push_str(&format!("Content-Security-Policy: {RENDER_CSP}\r\n"));
        }
        if matches!(framing, Framing::Chunked) {
            out.push_str("Transfer-Encoding: chunked\r\n");
        }
        out.push_str(if close {
            "Connection: close\r\n\r\n"
        } else {
            "Connection: keep-alive\r\n\r\n"
        });
        if self.stream.write_all(out.as_bytes()).is_err() {
            return After::Close;
        }
        let mut remaining = match framing {
            Framing::None => {
                return if close {
                    After::Close
                } else {
                    After::KeepAlive
                };
            }
            Framing::Length(n) => Some(n),
            Framing::Chunked | Framing::UntilClose => None,
        };
        loop {
            {
                let mut requests = lock(&self.shared.requests);
                if let Some(p) = requests.get_mut(&id) {
                    p.state = State::Body { pulled: true };
                }
            }
            self.shared.emit(BridgeEvent::Pull(id));
            match self.wait(rx) {
                Ok(Answer::Chunk(data)) => {
                    let data = match remaining.as_mut() {
                        Some(left) => {
                            let take = data.len().min(usize::try_from(*left).unwrap_or(usize::MAX));
                            *left -= take as u64;
                            if take < data.len() {
                                // More than Content-Length promised: send what fits, then close.
                                let _ = self.stream.write_all(&data[..take]);
                                return After::Close;
                            }
                            data
                        }
                        None => data,
                    };
                    if data.is_empty() {
                        continue;
                    }
                    let written = if matches!(framing, Framing::Chunked) {
                        self.stream
                            .write_all(format!("{:x}\r\n", data.len()).as_bytes())
                            .and_then(|()| self.stream.write_all(&data))
                            .and_then(|()| self.stream.write_all(b"\r\n"))
                    } else {
                        self.stream.write_all(&data)
                    };
                    if written.is_err() {
                        return After::Close;
                    }
                }
                Ok(Answer::End { error: false }) => {
                    return match framing {
                        Framing::Chunked
                            if self.stream.write_all(b"0\r\n\r\n").is_ok() && !close =>
                        {
                            After::KeepAlive
                        }
                        Framing::Length(_) if remaining == Some(0) && !close => After::KeepAlive,
                        _ => After::Close,
                    };
                }
                // A broken-off body: closing without the terminator tells the client.
                Ok(_) | Err(_) => return After::Close,
            }
        }
    }
}

/// `name: value` lines (CRLF-separated, an optional final CRLF). `None` when any line is not a
/// valid header or Content-Length isn't one number; the bridge's own headers are dropped.
fn parse_response_headers(text: &str) -> Option<Vec<(String, String)>> {
    let mut out = Vec::new();
    let mut length_seen = false;
    for line in text.strip_suffix("\r\n").unwrap_or(text).split("\r\n") {
        if line.is_empty() && text.is_empty() {
            continue;
        }
        let (name, value) = line.split_once(':')?;
        let value = value.trim_matches([' ', '\t']);
        if !http1::is_token(name) || !http1::is_field_value(value) {
            return None;
        }
        if name.eq_ignore_ascii_case("content-length") {
            if length_seen || value.is_empty() || !value.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            value.parse::<u64>().ok()?;
            length_seen = true;
        }
        if !http1::is_reserved_response_header(name) {
            out.push((name.to_owned(), value.to_owned()));
        }
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn response_headers_are_validated_and_filtered() {
        let parsed = parse_response_headers(
            "Content-Type: image/png\r\nContent-Length: 10\r\nConnection: close\r\n\
             Transfer-Encoding: chunked\r\nReferrer-Policy: unsafe-url\r\n",
        )
        .unwrap();
        assert_eq!(
            parsed,
            vec![
                ("Content-Type".into(), "image/png".into()),
                ("Content-Length".into(), "10".into())
            ]
        );
        assert_eq!(parse_response_headers(""), Some(vec![]));
        for bad in [
            "X: a\nInjected: b",
            "X: a\rb",
            "Bad Name: x",
            ": x",
            "NoColon",
            "Content-Length: 1\r\nContent-Length: 1",
            "Content-Length: -1",
            "Content-Length: 1x",
            "X: \u{e9}",
        ] {
            assert!(parse_response_headers(bad).is_none(), "{bad:?}");
        }
    }

    #[test]
    fn secrets_are_random_and_found_only_exactly() {
        let registry = Registry::default();
        let a = registry.register(Kind::Env, "env-a").unwrap();
        let b = registry.register(Kind::Render, "grant").unwrap();
        assert_eq!(a.len(), SECRET_LEN);
        assert_ne!(a, b);
        assert!(
            a.bytes()
                .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
        );
        assert_eq!(registry.find(a.as_bytes()).unwrap().0, Kind::Env);
        assert_eq!(&*registry.find(b.as_bytes()).unwrap().1, "grant");
        let mut near = a.clone().into_bytes();
        near[21] ^= 1;
        assert!(registry.find(&near).is_none());
        assert!(registry.find(&a.as_bytes()[..21]).is_none());
        assert!(registry.unregister(&a));
        assert!(registry.find(a.as_bytes()).is_none());
        assert!(registry.register(Kind::Env, "").is_err());
    }
}
