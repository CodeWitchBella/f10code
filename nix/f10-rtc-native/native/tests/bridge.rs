//! The loopback bridge against raw sockets and curl (design §7.1, §7.5): every refusal, keep-alive
//! and its limits, streaming with backpressure, cancellation, and the C ABI.

use std::ffi::{CStr, CString, c_char, c_void};
use std::io::{ErrorKind, Read, Write};
use std::net::{Shutdown, TcpStream};
use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender, channel};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use f10_rtc_native::bridge::{Bridge, BridgeEvent, Handler, Kind, Registry};

#[derive(Debug, Clone, PartialEq)]
enum Ev {
    Request {
        id: u64,
        head: bool,
        kind: Kind,
        scope: String,
        path: String,
        range: Option<String>,
        if_none_match: Option<String>,
        accept: Option<String>,
    },
    Pull(u64),
    Cancel(u64),
}

struct World {
    bridge: Arc<Bridge>,
    registry: Arc<Registry>,
    rx: Receiver<Ev>,
    env: String,
}

/// Held around every bind, every fork and across stop→restart, so nothing in a parallel test
/// holds or takes the port a restart expects back.
static BIND: Mutex<()> = Mutex::new(());

fn bind_lock() -> std::sync::MutexGuard<'static, ()> {
    BIND.lock().unwrap_or_else(|e| e.into_inner())
}

fn start() -> World {
    start_at(0)
}

/// A bridge on a port below the kernel's ephemeral range, which no client socket takes.
fn start_fixed() -> World {
    let base = 20_000 + (std::process::id() % 5_000) as u16;
    (0..200)
        .map(|i| start_at(base + i))
        .find(|w| w.port() < 32_768)
        .expect("a free port below 32768")
}

fn start_at(port: u16) -> World {
    let (tx, rx) = channel();
    let tx = Mutex::new(tx);
    let handler: Handler = Arc::new(move |event: BridgeEvent<'_>| {
        let ev = match event {
            BridgeEvent::Request(r) => Ev::Request {
                id: r.id,
                head: r.method == f10_rtc_native::bridge::http1::Method::Head,
                kind: r.kind,
                scope: r.scope.into(),
                path: r.path.into(),
                range: r.range.map(Into::into),
                if_none_match: r.if_none_match.map(Into::into),
                accept: r.accept.map(Into::into),
            },
            BridgeEvent::Pull(id) => Ev::Pull(id),
            BridgeEvent::Cancel(id) => Ev::Cancel(id),
        };
        let _ = tx.lock().unwrap().send(ev);
    });
    let registry = Arc::new(Registry::default());
    let env = registry.register(Kind::Env, "env-1").unwrap();
    let bridge = Arc::new({
        let _bind = bind_lock();
        Bridge::start(registry.clone(), handler, port).unwrap()
    });
    World {
        bridge,
        registry,
        rx,
        env,
    }
}

impl World {
    fn port(&self) -> u16 {
        self.bridge.port()
    }

    fn host(&self) -> String {
        format!("127.0.0.1:{}", self.port())
    }

    fn connect(&self) -> TcpStream {
        let s = TcpStream::connect(("127.0.0.1", self.port())).unwrap();
        s.set_read_timeout(Some(Duration::from_secs(15))).unwrap();
        s
    }

    fn get(&self, path: &str) -> String {
        format!(
            "GET /{}{path} HTTP/1.1\r\nHost: {}\r\n\r\n",
            self.env,
            self.host()
        )
    }

    fn next(&self) -> Ev {
        self.rx
            .recv_timeout(Duration::from_secs(10))
            .expect("an event")
    }

    fn none_within(&self, d: Duration) {
        match self.rx.recv_timeout(d) {
            Err(RecvTimeoutError::Timeout) => {}
            other => panic!("unexpected event {other:?}"),
        }
    }

    /// Answers the next request with `body` (Content-Length unless `chunked`), chunked by `step`.
    fn serve(&self, status: u16, extra: &str, body: &[u8], chunked: bool, step: usize) -> Ev {
        let request = self.next();
        let Ev::Request { id, head, .. } = request.clone() else {
            panic!("expected a request, got {request:?}");
        };
        let mut headers = format!("Content-Type: application/octet-stream\r\n{extra}");
        if !chunked {
            headers.push_str(&format!("Content-Length: {}\r\n", body.len()));
        }
        self.bridge.respond(id, status, &headers).unwrap();
        if head {
            assert_eq!(self.next(), Ev::Cancel(id));
            return request;
        }
        for part in body.chunks(step.max(1)) {
            assert_eq!(self.next(), Ev::Pull(id));
            self.bridge.chunk(id, part).unwrap();
        }
        assert_eq!(self.next(), Ev::Pull(id));
        self.bridge.end(id, false).unwrap();
        request
    }
}

/// Reads one response: status, head text and body (Content-Length, chunked or until close).
fn read_response(s: &mut TcpStream) -> (u16, String, Vec<u8>) {
    let mut buf = Vec::new();
    let mut byte = [0u8; 1];
    while !buf.ends_with(b"\r\n\r\n") {
        let n = s.read(&mut byte).expect("response head");
        assert_eq!(n, 1, "closed before a response head");
        buf.push(byte[0]);
    }
    let head = String::from_utf8(buf).unwrap();
    let status = head[9..12].parse().unwrap();
    let header = |name: &str| {
        head.lines()
            .find_map(|l| {
                l.split_once(':')
                    .filter(|(n, _)| n.eq_ignore_ascii_case(name))
            })
            .map(|(_, v)| v.trim().to_owned())
    };
    let mut body = Vec::new();
    if head.starts_with("HTTP/1.1 304") || header("x-test-head").is_some() {
        return (status, head, body);
    }
    if let Some(len) = header("content-length") {
        body.resize(len.parse().unwrap(), 0);
        s.read_exact(&mut body).unwrap();
    } else if header("transfer-encoding").as_deref() == Some("chunked") {
        loop {
            let mut line = Vec::new();
            while !line.ends_with(b"\r\n") {
                s.read_exact(&mut byte).unwrap();
                line.push(byte[0]);
            }
            let n =
                usize::from_str_radix(std::str::from_utf8(&line[..line.len() - 2]).unwrap(), 16)
                    .unwrap();
            let mut part = vec![0; n + 2];
            s.read_exact(&mut part).unwrap();
            if n == 0 {
                break;
            }
            body.extend_from_slice(&part[..n]);
        }
    } else {
        s.read_to_end(&mut body).unwrap();
    }
    (status, head, body)
}

fn closed(s: &mut TcpStream) -> bool {
    let mut b = [0u8; 1];
    matches!(s.read(&mut b), Ok(0))
        || matches!(s.read(&mut b), Err(e) if e.kind() == ErrorKind::ConnectionReset)
}

/// Like `closed`, without waiting for a server that keeps the connection.
fn closed_now(s: &mut TcpStream) -> bool {
    s.set_read_timeout(Some(Duration::from_millis(100)))
        .unwrap();
    let gone = closed(s);
    s.set_read_timeout(Some(Duration::from_secs(15))).unwrap();
    gone
}

/// A refusal: the status, no handler call, `Referrer-Policy`, and the connection closed.
fn refused(w: &World, raw: &[u8], status: u16) {
    let mut s = w.connect();
    s.write_all(raw).unwrap();
    let (got, head, _) = read_response(&mut s);
    assert_eq!(got, status, "{:?}", String::from_utf8_lossy(raw));
    assert!(head.contains("Referrer-Policy: no-referrer\r\n"));
    assert!(closed(&mut s));
    w.none_within(Duration::from_millis(50));
}

#[test]
fn serves_a_get_and_keeps_the_connection() {
    let w = start();
    let mut s = w.connect();
    let req = format!(
        "GET /{}/api/assets/t/a.png?sig=1 HTTP/1.1\r\nHost: {}\r\nRange: bytes=10-\r\n\
         Accept: image/*\r\nIf-None-Match: \"e\"\r\nCookie: secret=1\r\nAuthorization: Bearer x\r\n\
         Origin: http://evil\r\n\r\n",
        w.env,
        w.host()
    );
    s.write_all(req.as_bytes()).unwrap();
    let ev = w.serve(
        206,
        "Content-Range: bytes 10-14/15\r\nSet-Cookie: kept-by-js-policy=1\r\n",
        b"hello",
        false,
        2,
    );
    assert_eq!(
        ev,
        Ev::Request {
            id: match ev {
                Ev::Request { id, .. } => id,
                _ => unreachable!(),
            },
            head: false,
            kind: Kind::Env,
            scope: "env-1".into(),
            path: "/api/assets/t/a.png?sig=1".into(),
            range: Some("bytes=10-".into()),
            if_none_match: Some("\"e\"".into()),
            accept: Some("image/*".into()),
        }
    );
    let (status, head, body) = read_response(&mut s);
    assert_eq!(status, 206);
    assert_eq!(body, b"hello");
    assert!(head.contains("Content-Range: bytes 10-14/15\r\n"));
    assert!(head.contains("Referrer-Policy: no-referrer\r\n"));
    assert!(head.contains("X-Content-Type-Options: nosniff\r\n"));
    assert!(head.contains("Connection: keep-alive\r\n"));
    assert!(!head.contains("Content-Security-Policy"));
    // Same connection, chunked this time.
    s.write_all(w.get("/api/assets/t/b").as_bytes()).unwrap();
    w.serve(200, "", &[7u8; 100_000], true, 30_000);
    let (status, head, body) = read_response(&mut s);
    assert_eq!(status, 200);
    assert!(head.contains("Transfer-Encoding: chunked\r\n"));
    assert_eq!(body, vec![7u8; 100_000]);
    // The executor can't evaluate If-Range, so its Range goes too: the whole file, never a splice.
    s.write_all(
        format!(
            "GET /{}/api/assets/t/c HTTP/1.1\r\nHost: {}\r\nRange: bytes=5-\r\nIf-Range: \"old\"\r\n\r\n",
            w.env,
            w.host()
        )
        .as_bytes(),
    )
    .unwrap();
    let Ev::Request { range, .. } = w.serve(200, "", b"whole", false, 5) else {
        unreachable!()
    };
    assert_eq!(range, None);
    assert_eq!(read_response(&mut s).2, b"whole");
}

#[test]
fn head_and_bodiless_statuses_send_no_body() {
    let w = start();
    let mut s = w.connect();
    let req = format!(
        "HEAD /{}/api/assets/x HTTP/1.1\r\nHost: {}\r\n\r\n",
        w.env,
        w.host()
    );
    s.write_all(req.as_bytes()).unwrap();
    w.serve(200, "X-Test-Head: 1\r\n", &[0; 42], false, 42);
    let (status, head, _) = read_response(&mut s);
    assert_eq!(status, 200);
    assert!(head.contains("Content-Length: 42\r\n"));
    s.write_all(w.get("/api/assets/x").as_bytes()).unwrap();
    let Ev::Request { id, .. } = w.next() else {
        panic!()
    };
    w.bridge.respond(id, 304, "ETag: \"e\"\r\n").unwrap();
    assert_eq!(w.next(), Ev::Cancel(id));
    let (status, _, body) = read_response(&mut s);
    assert_eq!((status, body.len()), (304, 0));
}

#[test]
fn refuses_before_the_handler() {
    let w = start();
    let host = w.host();
    let env = w.env.clone();
    let port = w.port();
    let cases: Vec<(String, u16)> = vec![
        // DNS rebinding and friends: only the exact Host.
        (
            format!("GET /{env}/api/assets/x HTTP/1.1\r\nHost: localhost:{port}\r\n\r\n"),
            421,
        ),
        (
            format!("GET /{env}/api/assets/x HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n"),
            421,
        ),
        (
            format!("GET /{env}/api/assets/x HTTP/1.1\r\nHost: evil.example\r\n\r\n"),
            421,
        ),
        (format!("GET /{env}/api/assets/x HTTP/1.1\r\n\r\n"), 421),
        (
            format!("GET /{env}/api/assets/x HTTP/1.1\r\nHost: {host}\r\nHost: {host}\r\n\r\n"),
            421,
        ),
        (
            format!("GET http://{host}/{env}/api/assets/x HTTP/1.1\r\nHost: {host}\r\n\r\n"),
            404,
        ),
        // Methods and bodies.
        (
            format!(
                "POST /{env}/api/assets/x HTTP/1.1\r\nHost: {host}\r\nContent-Length: 0\r\n\r\n"
            ),
            405,
        ),
        (
            format!("OPTIONS /{env}/api/assets/x HTTP/1.1\r\nHost: {host}\r\n\r\n"),
            405,
        ),
        (
            format!("PUT /{env}/api/assets/x HTTP/1.1\r\nHost: {host}\r\n\r\n"),
            405,
        ),
        (
            format!(
                "GET /{env}/api/assets/x HTTP/1.1\r\nHost: {host}\r\nContent-Length: 5\r\n\r\nhello"
            ),
            400,
        ),
        (
            format!(
                "GET /{env}/api/assets/x HTTP/1.1\r\nHost: {host}\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n"
            ),
            400,
        ),
        // Secrets.
        (
            format!("GET /api/assets/x HTTP/1.1\r\nHost: {host}\r\n\r\n"),
            404,
        ),
        (
            format!("GET /AAAAAAAAAAAAAAAAAAAAAA/api/assets/x HTTP/1.1\r\nHost: {host}\r\n\r\n"),
            404,
        ),
        (
            format!(
                "GET /{}/api/assets/x HTTP/1.1\r\nHost: {host}\r\n\r\n",
                &env[..21]
            ),
            404,
        ),
        (format!("GET /{env} HTTP/1.1\r\nHost: {host}\r\n\r\n"), 404),
        (format!("GET /{env}/ HTTP/1.1\r\nHost: {host}\r\n\r\n"), 404),
        // Paths: traversal, encoded separators, routes outside the read-only allowlist.
        (
            format!(
                "GET /{env}/api/assets/../orchestration/dispatch HTTP/1.1\r\nHost: {host}\r\n\r\n"
            ),
            404,
        ),
        (
            format!("GET /{env}/api/assets/%2e%2e/orchestration HTTP/1.1\r\nHost: {host}\r\n\r\n"),
            404,
        ),
        (
            format!(
                "GET /{env}/api/assets/x%2f..%2forchestration HTTP/1.1\r\nHost: {host}\r\n\r\n"
            ),
            404,
        ),
        (
            format!("GET /{env}/api/assets/x%5c HTTP/1.1\r\nHost: {host}\r\n\r\n"),
            404,
        ),
        (
            format!("GET /{env}/api/assets//x HTTP/1.1\r\nHost: {host}\r\n\r\n"),
            404,
        ),
        (
            format!("GET /{env}//api/assets/x HTTP/1.1\r\nHost: {host}\r\n\r\n"),
            404,
        ),
        (
            format!("GET /{env}/api/assets/x%00 HTTP/1.1\r\nHost: {host}\r\n\r\n"),
            404,
        ),
        (
            format!("GET /{env}/api/orchestration/dispatch HTTP/1.1\r\nHost: {host}\r\n\r\n"),
            404,
        ),
        (
            format!("GET /{env}/api/auth/session HTTP/1.1\r\nHost: {host}\r\n\r\n"),
            404,
        ),
        (
            format!("GET /{env}/ws HTTP/1.1\r\nHost: {host}\r\n\r\n"),
            404,
        ),
        (
            format!("GET /{env}/api/voice/synthesis/audio HTTP/1.1\r\nHost: {host}\r\n\r\n"),
            404,
        ),
        // Malformed heads.
        (
            format!("GET /{env}/api/assets/x HTTP/1.1\nHost: {host}\r\n\r\n"),
            400,
        ),
        (
            format!("GET /{env}/api/assets/x HTTP/1.1\r\nHost: {host}\r\n X: folded\r\n\r\n"),
            400,
        ),
        (
            format!("GET /{env}/api/assets/x HTTP/2.0\r\nHost: {host}\r\n\r\n"),
            400,
        ),
        (
            format!(
                "GET /{env}/api/assets/x HTTP/1.1\r\nHost: {host}\r\nRange: a\r\nRange: b\r\n\r\n"
            ),
            400,
        ),
        (
            format!(
                "GET /{env}/api/assets/x HTTP/1.1\r\nHost: {host}\r\nX: {}\r\n\r\n",
                "a".repeat(9000)
            ),
            431,
        ),
    ];
    for (raw, status) in cases {
        refused(&w, raw.as_bytes(), status);
    }
    // An unregistered secret is gone at once.
    let other = w.registry.register(Kind::Env, "env-2").unwrap();
    assert!(w.registry.unregister(&other));
    refused(
        &w,
        format!("GET /{other}/api/assets/x HTTP/1.1\r\nHost: {host}\r\n\r\n").as_bytes(),
        404,
    );
}

#[test]
fn render_grants_reach_any_clean_path_under_a_forced_sandbox() {
    let w = start();
    let grant = w.registry.register(Kind::Render, "env-1\0tok").unwrap();
    let mut s = w.connect();
    let req = format!(
        "GET /{grant}/index.html HTTP/1.1\r\nHost: {}\r\n\r\n",
        w.host()
    );
    s.write_all(req.as_bytes()).unwrap();
    let ev = w.serve(
        200,
        "Content-Security-Policy: default-src *\r\n",
        b"<p>x</p>",
        false,
        64,
    );
    let Ev::Request {
        kind, scope, path, ..
    } = ev
    else {
        panic!()
    };
    assert_eq!(
        (kind, scope.as_str(), path.as_str()),
        (Kind::Render, "env-1\0tok", "/index.html")
    );
    let (_, head, _) = read_response(&mut s);
    assert!(head.contains(
        "Content-Security-Policy: sandbox allow-scripts allow-forms allow-popups allow-downloads\r\n"
    ));
    // The grant can't climb out of its prefix.
    refused(
        &w,
        format!(
            "GET /{grant}/../{}/api/assets/x HTTP/1.1\r\nHost: {}\r\n\r\n",
            w.env,
            w.host()
        )
        .as_bytes(),
        404,
    );
}

#[test]
fn the_17th_connection_waits_and_is_served_when_an_idle_one_closes() {
    let w = start();
    // 16 kept-alive connections, each idle after one response.
    let mut idle = Vec::new();
    for _ in 0..16 {
        let mut s = w.connect();
        s.write_all(w.get("/api/assets/x").as_bytes()).unwrap();
        w.serve(200, "", b"ok", false, 2);
        assert_eq!(read_response(&mut s).0, 200);
        idle.push(s);
    }
    let mut extra = w.connect();
    extra.write_all(w.get("/api/assets/y").as_bytes()).unwrap();
    w.serve(200, "", b"17", false, 2);
    let (status, _, body) = read_response(&mut extra);
    assert_eq!((status, body.as_slice()), (200, &b"17"[..]));
    // Exactly one idle connection made room.
    let evicted = idle.iter_mut().map(closed_now).filter(|&gone| gone).count();
    assert_eq!(evicted, 1);
}

#[test]
fn at_the_cap_with_none_idle_a_client_waits_in_the_backlog_not_503() {
    let w = start();
    // 16 connections mid-head: busy, not idle.
    let mut busy: Vec<TcpStream> = (0..16)
        .map(|_| {
            let mut s = w.connect();
            s.write_all(b"GET /").unwrap();
            s
        })
        .collect();
    std::thread::sleep(Duration::from_millis(200));
    let mut waiting = w.connect();
    waiting
        .write_all(w.get("/api/assets/z").as_bytes())
        .unwrap();
    w.none_within(Duration::from_millis(500));
    // One frees its slot; the waiting client is served, never refused.
    busy.pop().unwrap().shutdown(Shutdown::Both).unwrap();
    w.serve(200, "", b"served", false, 6);
    let (status, _, body) = read_response(&mut waiting);
    assert_eq!((status, body.as_slice()), (200, &b"served"[..]));
}

#[test]
fn slow_heads_and_idle_connections_are_cut_at_5_s() {
    let w = start();
    let mut slow = w.connect();
    slow.write_all(b"GET /").unwrap();
    let mut idle = w.connect();
    idle.write_all(w.get("/api/assets/x").as_bytes()).unwrap();
    w.serve(200, "", b"x", false, 1);
    read_response(&mut idle);
    let t = Instant::now();
    // The slow client trickles a byte a second; the deadline counts from its first byte.
    for _ in 0..3 {
        std::thread::sleep(Duration::from_secs(1));
        let _ = slow.write_all(b"a");
    }
    let (status, _, _) = read_response(&mut slow);
    assert_eq!(status, 408);
    assert!(closed(&mut slow));
    assert!(closed(&mut idle));
    let took = t.elapsed();
    assert!(
        took >= Duration::from_millis(4500) && took < Duration::from_secs(7),
        "{took:?}"
    );
}

#[test]
fn a_client_that_leaves_cancels_its_request() {
    let w = start();
    let mut s = w.connect();
    s.write_all(w.get("/api/assets/x").as_bytes()).unwrap();
    let Ev::Request { id, .. } = w.next() else {
        panic!()
    };
    drop(s);
    assert_eq!(w.next(), Ev::Cancel(id));
    assert!(w.bridge.respond(id, 200, "").is_err());
    // Mid-body, too.
    let mut s = w.connect();
    s.write_all(w.get("/api/assets/y").as_bytes()).unwrap();
    let Ev::Request { id, .. } = w.next() else {
        panic!()
    };
    w.bridge.respond(id, 200, "").unwrap();
    assert_eq!(w.next(), Ev::Pull(id));
    let mut head = [0u8; 16];
    s.read_exact(&mut head).unwrap();
    drop(s);
    assert_eq!(w.next(), Ev::Cancel(id));
}

#[test]
fn body_pulls_follow_the_socket() {
    let w = start();
    let mut s = w.connect();
    s.set_read_timeout(Some(Duration::from_secs(30))).unwrap();
    s.write_all(w.get("/api/assets/video").as_bytes()).unwrap();
    let Ev::Request { id, .. } = w.next() else {
        panic!()
    };
    w.bridge.respond(id, 200, "").unwrap();
    // The client reads nothing: pulls stop once the socket buffers are full.
    let chunk = vec![1u8; 64 * 1024];
    let mut sent = 0usize;
    loop {
        match w.rx.recv_timeout(Duration::from_millis(500)) {
            Ok(Ev::Pull(p)) if p == id => {
                w.bridge.chunk(id, &chunk).unwrap();
                sent += chunk.len();
            }
            Err(RecvTimeoutError::Timeout) => break,
            other => panic!("{other:?}"),
        }
        assert!(sent < 64 * 1024 * 1024, "no backpressure");
    }
    // One chunk per pull: a second unrequested chunk is refused.
    assert_eq!(
        w.bridge.chunk(id, b"x"),
        Err(f10_rtc_native::bridge::BridgeError::State)
    );
    // Reading drains it and pulls resume.
    let reader = std::thread::spawn(move || {
        let (_, _, body) = read_response(&mut s);
        body.len()
    });
    let mut more = 0;
    loop {
        match w.next() {
            Ev::Pull(_) if more < 4 => {
                w.bridge.chunk(id, &chunk).unwrap();
                sent += chunk.len();
                more += 1;
            }
            Ev::Pull(_) => {
                w.bridge.end(id, false).unwrap();
                break;
            }
            other => panic!("{other:?}"),
        }
    }
    assert_eq!(reader.join().unwrap(), sent);
}

#[test]
fn embedder_mistakes_never_reach_the_client_as_valid_http() {
    let w = start();
    // Header injection is refused at respond.
    let mut s = w.connect();
    s.write_all(w.get("/api/assets/x").as_bytes()).unwrap();
    let Ev::Request { id, .. } = w.next() else {
        panic!()
    };
    for bad in [
        "X: a\r\nInjected",
        "X: a\nY: b",
        "Content-Length: 1\r\nContent-Length: 2",
    ] {
        assert!(w.bridge.respond(id, 200, bad).is_err(), "{bad:?}");
    }
    assert!(w.bridge.respond(id, 101, "").is_err());
    // Ending before a head is a 502.
    w.bridge.end(id, true).unwrap();
    assert_eq!(read_response(&mut s).0, 502);
    assert!(closed(&mut s));
    w.none_within(Duration::from_millis(50));
    // More bytes than Content-Length promised: truncated and closed.
    let mut s = w.connect();
    s.write_all(w.get("/api/assets/y").as_bytes()).unwrap();
    let Ev::Request { id, .. } = w.next() else {
        panic!()
    };
    w.bridge.respond(id, 200, "Content-Length: 3").unwrap();
    assert_eq!(w.next(), Ev::Pull(id));
    w.bridge.chunk(id, b"abcdef").unwrap();
    assert_eq!(w.next(), Ev::Cancel(id));
    let (_, _, body) = read_response(&mut s);
    assert_eq!(body, b"abc");
    assert!(closed(&mut s));
}

#[test]
fn http10_bodies_end_at_close() {
    let w = start();
    let mut s = w.connect();
    let req = format!(
        "GET /{}/api/assets/x HTTP/1.0\r\nHost: {}\r\n\r\n",
        w.env,
        w.host()
    );
    s.write_all(req.as_bytes()).unwrap();
    w.serve(200, "", b"old client", true, 3);
    let (status, head, body) = read_response(&mut s);
    assert_eq!((status, body.as_slice()), (200, &b"old client"[..]));
    assert!(head.contains("Connection: close\r\n") && !head.contains("chunked"));
}

#[test]
fn stop_cancels_open_requests_and_the_port_comes_back() {
    let w = start_fixed();
    let port = w.port();
    let mut s = w.connect();
    s.write_all(w.get("/api/assets/x").as_bytes()).unwrap();
    let Ev::Request { id, .. } = w.next() else {
        panic!()
    };
    let World {
        bridge,
        registry,
        rx,
        env,
    } = w;
    let _bind = bind_lock();
    let t = Instant::now();
    Arc::into_inner(bridge).unwrap().stop();
    assert!(t.elapsed() < Duration::from_secs(1), "{:?}", t.elapsed());
    assert_eq!(rx.try_recv(), Ok(Ev::Cancel(id)));
    assert!(closed(&mut s));
    assert!(TcpStream::connect(("127.0.0.1", port)).is_err());
    // Same registry, same port, same secret.
    let (tx, rx) = channel::<()>();
    let tx = Mutex::new(tx);
    let handler: Handler = Arc::new(move |_| {
        let _ = tx.lock().unwrap().send(());
    });
    let again = Bridge::start(registry, handler, port).unwrap();
    assert_eq!(again.port(), port);
    let mut s = TcpStream::connect(("127.0.0.1", port)).unwrap();
    s.write_all(
        format!("GET /{env}/api/assets/x HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n\r\n").as_bytes(),
    )
    .unwrap();
    rx.recv_timeout(Duration::from_secs(5)).unwrap();
}

#[test]
fn pause_keeps_the_port_and_serves_nothing_until_resume() {
    let w = start();
    let port = w.port();
    let mut s = w.connect();
    s.write_all(w.get("/api/assets/x").as_bytes()).unwrap();
    let Ev::Request { id, .. } = w.next() else {
        panic!()
    };
    let t = Instant::now();
    w.bridge.pause();
    assert!(t.elapsed() < Duration::from_secs(1), "{:?}", t.elapsed());
    assert_eq!(w.rx.try_recv(), Ok(Ev::Cancel(id)));
    assert!(closed(&mut s));
    // Still ours: nothing else can bind it, and a client is closed unread with no handler call.
    assert!(std::net::TcpListener::bind(("127.0.0.1", port)).is_err());
    let mut s = w.connect();
    let _ = s.write_all(w.get("/api/assets/x").as_bytes());
    assert!(closed(&mut s));
    w.none_within(Duration::from_millis(200));
    // Resumed with a new handler: same port, same secret.
    let (tx, rx) = channel::<()>();
    let tx = Mutex::new(tx);
    w.bridge.resume(Arc::new(move |_| {
        let _ = tx.lock().unwrap().send(());
    }));
    let mut s = w.connect();
    s.write_all(w.get("/api/assets/x").as_bytes()).unwrap();
    rx.recv_timeout(Duration::from_secs(5)).unwrap();
}

/// The same checks as a native loader or another app would hit them, through curl.
#[test]
fn curl_sees_the_refusals_and_a_served_asset() {
    if std::process::Command::new("curl")
        .arg("--version")
        .output()
        .is_err()
    {
        eprintln!("curl is not on PATH: skipping");
        return;
    }
    let w = start();
    let base = format!("http://{}/{}", w.host(), w.env);
    let curl = |args: &[&str]| -> String {
        // A forked child holds every open fd until it execs, a listener another test just
        // stopped included.
        let _bind = bind_lock();
        let out = std::process::Command::new("curl")
            .args([
                "-sS",
                "--path-as-is",
                "-o",
                "/dev/null",
                "-D",
                "-",
                "--max-time",
                "10",
            ])
            .args(args)
            .output()
            .unwrap();
        String::from_utf8(out.stdout).unwrap()
    };
    let status = |head: &str| head.get(9..12).unwrap_or("").to_owned();
    let cases: Vec<(Vec<String>, &str)> = vec![
        (
            vec![
                format!("{base}/api/assets/x"),
                "-H".into(),
                "Host: attacker.example".into(),
            ],
            "421",
        ),
        (
            vec![format!(
                "http://localhost:{}/{}/api/assets/x",
                w.port(),
                w.env
            )],
            "421",
        ),
        (
            vec![
                format!("{base}/api/assets/x"),
                "-X".into(),
                "POST".into(),
                "-d".into(),
                "a".into(),
            ],
            "405",
        ),
        (
            vec![format!("{base}/api/assets/x"), "-X".into(), "DELETE".into()],
            "405",
        ),
        (vec![format!("http://{}/api/assets/x", w.host())], "404"),
        (
            vec![format!("{base}/api/assets/../orchestration/dispatch")],
            "404",
        ),
        (vec![format!("{base}/api/assets/%2E%2E/x")], "404"),
        (vec![format!("{base}/api/projects")], "404"),
    ];
    for (args, want) in cases {
        let args: Vec<&str> = args.iter().map(String::as_str).collect();
        let head = curl(&args);
        assert_eq!(status(&head), want, "{args:?}: {head}");
        assert!(
            head.to_ascii_lowercase()
                .contains("referrer-policy: no-referrer"),
            "{head}"
        );
    }
    w.none_within(Duration::from_millis(50));
    let url = format!("{base}/api/assets/t/a.bin");
    let fetch = std::thread::spawn(move || curl(&[&url, "-H", "Range: bytes=0-3"]));
    let ev = w.serve(206, "Content-Range: bytes 0-3/9\r\n", b"abcd", false, 2);
    let Ev::Request { range, .. } = ev else {
        panic!()
    };
    assert_eq!(range.as_deref(), Some("bytes=0-3"));
    let head = fetch.join().unwrap();
    assert_eq!(status(&head), "206", "{head}");
}

// The C ABI: one process-wide bridge, so a single test drives it.

struct CCtx(Mutex<Sender<(u8, u64, String)>>);

unsafe extern "C" fn on_bridge(ctx: *mut c_void, ev: *const f10_rtc_native::F10BridgeEvent) {
    let ctx = unsafe { &*(ctx as *const CCtx) };
    let ev = unsafe { &*ev };
    let path = if ev.path.ptr.is_null() {
        String::new()
    } else {
        let b = unsafe { std::slice::from_raw_parts(ev.path.ptr.cast::<u8>(), ev.path.len) };
        String::from_utf8(b.to_vec()).unwrap()
    };
    let _ = ctx.0.lock().unwrap().send((ev.kind, ev.req, path));
}

#[test]
fn c_abi_round_trip() {
    use f10_rtc_native::*;
    let (tx, rx) = channel();
    let ctx = Box::into_raw(Box::new(CCtx(Mutex::new(tx))));
    let mut port = 0u16;
    let bind = bind_lock();
    assert_eq!(
        unsafe { f10_bridge_start(Some(on_bridge), ctx.cast(), &mut port) },
        F10_OK
    );
    drop(bind);
    let mut again = 0u16;
    assert_eq!(
        unsafe { f10_bridge_start(Some(on_bridge), ctx.cast(), &mut again) },
        F10_OK
    );
    assert_eq!(port, again);
    let mut secret = [0 as c_char; F10_BRIDGE_SECRET_BUF];
    let scope = CString::new("env-c").unwrap();
    assert_eq!(
        unsafe { f10_bridge_register(F10_BRIDGE_KIND_ENV, scope.as_ptr(), secret.as_mut_ptr()) },
        F10_OK
    );
    let secret = unsafe { CStr::from_ptr(secret.as_ptr()) }
        .to_str()
        .unwrap()
        .to_owned();
    assert_eq!(secret.len(), 22);
    assert_eq!(
        unsafe { f10_bridge_register(9, scope.as_ptr(), [0; 23].as_mut_ptr()) },
        F10_ERR_INVALID
    );

    let mut s = TcpStream::connect(("127.0.0.1", port)).unwrap();
    s.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
    s.write_all(
        format!("GET /{secret}/api/assets/c HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n\r\n").as_bytes(),
    )
    .unwrap();
    let (kind, req, path) = rx.recv_timeout(Duration::from_secs(5)).unwrap();
    assert_eq!((kind, path.as_str()), (F10_BRIDGE_REQUEST, "/api/assets/c"));
    let headers = "Content-Type: text/plain\r\n";
    assert_eq!(
        unsafe { f10_bridge_respond(req, 200, headers.as_ptr().cast(), headers.len()) },
        F10_OK
    );
    assert_eq!(
        rx.recv_timeout(Duration::from_secs(5)).unwrap().0,
        F10_BRIDGE_PULL
    );
    assert_eq!(
        unsafe { f10_bridge_chunk(req, b"from c".as_ptr(), 6) },
        F10_OK
    );
    assert_eq!(
        rx.recv_timeout(Duration::from_secs(5)).unwrap().0,
        F10_BRIDGE_PULL
    );
    assert_eq!(f10_bridge_end(req, 0), F10_OK);
    assert_eq!(f10_bridge_end(req, 0), F10_ERR_NO_REQUEST);
    let (status, _, body) = read_response(&mut s);
    assert_eq!((status, body.as_slice()), (200, &b"from c"[..]));

    // Stop: the open request is cancelled before stop returns; the port and secret come back.
    s.write_all(
        format!("GET /{secret}/api/assets/d HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n\r\n").as_bytes(),
    )
    .unwrap();
    let (_, req, _) = rx.recv_timeout(Duration::from_secs(5)).unwrap();
    assert_eq!(f10_bridge_stop(), F10_OK);
    assert_eq!(
        rx.try_recv().unwrap(),
        (F10_BRIDGE_CANCEL, req, String::new())
    );
    assert_eq!(f10_bridge_end(req, 0), F10_ERR_NO_REQUEST);
    // Stopped, the port stays bound to us.
    assert!(std::net::TcpListener::bind(("127.0.0.1", port)).is_err());
    let mut port2 = 0u16;
    assert_eq!(
        unsafe { f10_bridge_start(Some(on_bridge), ctx.cast(), &mut port2) },
        F10_OK
    );
    assert_eq!(port2, port);
    let c_secret = CString::new(secret).unwrap();
    assert_eq!(unsafe { f10_bridge_unregister(c_secret.as_ptr()) }, F10_OK);
    assert_eq!(
        unsafe { f10_bridge_unregister(c_secret.as_ptr()) },
        F10_ERR_NO_REQUEST
    );
    // A new runtime forgets the old one's secrets.
    let mut fresh = [0 as c_char; F10_BRIDGE_SECRET_BUF];
    assert_eq!(
        unsafe { f10_bridge_register(F10_BRIDGE_KIND_ENV, scope.as_ptr(), fresh.as_mut_ptr()) },
        F10_OK
    );
    assert_eq!(f10_bridge_unregister_all(), F10_OK);
    assert_eq!(
        unsafe { f10_bridge_unregister(fresh.as_ptr()) },
        F10_ERR_NO_REQUEST
    );
    assert_eq!(f10_bridge_stop(), F10_OK);
    assert_eq!(f10_bridge_stop(), F10_OK);
    // The callback context must outlive the process-wide bridge.
    let _ = ctx;
}
