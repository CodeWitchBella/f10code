//! ntfy as a mailbox for sealed frames (port of `packages/shared/src/rtc/ntfyMailbox.ts`): one
//! subscriber thread per topic set (one JSON stream over every mailbox, keepalive watchdog,
//! capped exponential backoff) and one publisher thread. ntfy is untrusted: frames are sealed, a
//! frame on a topic we didn't subscribe is dropped, and nothing logged carries a topic, URL or
//! token. The `settings.test` ACL probe belongs to `f10-auth` (S6) and reuses [`Ntfy::agent`].

use std::collections::HashSet;
use std::io::Read;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::time::{Duration, Instant};

use serde::Deserialize;

use super::frames;

/// ntfy's keepalive is 45 s: a stream silent for longer than two of them is dead.
pub const KEEPALIVE_TIMEOUT: Duration = Duration::from_secs(100);
const OPEN_TIMEOUT: Duration = Duration::from_secs(15);
const PUBLISH_TIMEOUT: Duration = Duration::from_secs(10);
/// Far above any event a 4K body makes: an untrusted server must not grow a line without end.
const MAX_LINE: usize = 16 * 1024;
const MAX_RETRY_DELAY: Duration = Duration::from_secs(30);
/// How old an offer that ntfy kept may be when a subscription asks for it. A device waits 15 s for
/// its answer (`REPLY_TIMEOUT` in client-runtime's dialer.ts), and this leaves time to answer.
/// An older one would spend a pairing code or a guest's budget on a device that gave up. ntfy
/// compares this with its own clock.
const KEPT_OFFER_MAX_AGE: Duration = Duration::from_secs(12);
const STOP_CHECK: Duration = Duration::from_millis(200);

#[derive(Clone, PartialEq, Eq)]
pub struct Ntfy {
    /// A normalized service URL, without its trailing slash.
    pub base: String,
    /// Bearer token; empty = anonymous.
    pub token: String,
}

impl std::fmt::Debug for Ntfy {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Ntfy").finish_non_exhaustive()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Category {
    Unreachable,
    Unauthorized,
    Forbidden,
    RateLimited,
    Protocol,
}

impl Category {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Unreachable => "unreachable",
            Self::Unauthorized => "unauthorized",
            Self::Forbidden => "forbidden",
            Self::RateLimited => "rate_limited",
            Self::Protocol => "protocol",
        }
    }

    fn of(status: u16) -> Self {
        match status {
            401 => Self::Unauthorized,
            403 => Self::Forbidden,
            429 => Self::RateLimited,
            _ => Self::Protocol,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Failure {
    pub category: Category,
    pub status: Option<u16>,
}

impl Failure {
    fn new(category: Category) -> Self {
        Self {
            category,
            status: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SubEvent {
    /// The stream is open: a reply published from now on can't be missed.
    Open,
    Frame {
        topic: String,
        id: String,
        frame: Vec<u8>,
    },
    /// The stream failed; the next attempt starts after `delay`.
    Retrying { failure: Failure, delay: Duration },
}

#[derive(Deserialize)]
struct Event {
    id: String,
    event: String,
    topic: Option<String>,
    message: Option<String>,
}

impl Ntfy {
    /// `base_url` must already be a normalized service URL.
    pub fn new(base_url: &str, token: &str) -> Self {
        Self {
            base: base_url.trim_end_matches('/').to_owned(),
            token: token.to_owned(),
        }
    }

    /// No redirects (ntfy is untrusted), no status-as-error, rustls with webpki roots.
    pub fn agent(per_read: Option<Duration>, global: Option<Duration>) -> ureq::Agent {
        ureq::Agent::config_builder()
            .max_redirects(0)
            .http_status_as_error(false)
            .user_agent("f10-gateway")
            .timeout_connect(Some(OPEN_TIMEOUT))
            .timeout_recv_response(Some(OPEN_TIMEOUT))
            .timeout_per_read(per_read)
            .timeout_global(global)
            .build()
            .into()
    }

    fn authorization(&self) -> Option<String> {
        (!self.token.is_empty()).then(|| format!("Bearer {}", self.token))
    }

    /// Publishes one body (an answer or a test); ntfy keeps it for nobody and forwards it to no
    /// push provider.
    pub fn publish(&self, agent: &ureq::Agent, topic: &str, body: &str) -> Result<(), Failure> {
        let mut request = agent
            .post(format!("{}/{topic}?cache=no&firebase=no", self.base))
            .content_type("text/plain");
        if let Some(auth) = self.authorization() {
            request = request.header("Authorization", auth);
        }
        match request.send(body) {
            Ok(response) if response.status().is_success() => Ok(()),
            Ok(response) => {
                let status = response.status().as_u16();
                Err(Failure {
                    category: Category::of(status),
                    status: Some(status),
                })
            }
            Err(_) => Err(Failure::new(Category::Unreachable)),
        }
    }

    /// One stream until it fails or `stop` is set; `on_event` gets Open, then frames.
    fn stream(
        &self,
        agent: &ureq::Agent,
        topics: &[String],
        stop: &AtomicBool,
        on_event: &mut dyn FnMut(SubEvent) -> bool,
    ) -> Result<(), Failure> {
        let mut request = agent.get(format!(
            "{}/{}/json?since={}s",
            self.base,
            topics.join(","),
            KEPT_OFFER_MAX_AGE.as_secs()
        ));
        if let Some(auth) = self.authorization() {
            request = request.header("Authorization", auth);
        }
        let response = request
            .call()
            .map_err(|_| Failure::new(Category::Unreachable))?;
        let status = response.status().as_u16();
        if !response.status().is_success() {
            return Err(Failure {
                category: Category::of(status),
                status: Some(status),
            });
        }
        let subscribed: HashSet<&str> = topics.iter().map(String::as_str).collect();
        let mut reader = response.into_body().into_reader();
        let mut line = Vec::new();
        let mut buf = [0u8; 4096];
        let mut opened = false;
        loop {
            if stop.load(Ordering::Relaxed) {
                return Ok(());
            }
            let n = reader
                .read(&mut buf)
                .map_err(|_| Failure::new(Category::Unreachable))?;
            if n == 0 {
                return Err(Failure::new(Category::Unreachable));
            }
            for &byte in &buf[..n] {
                if byte != b'\n' {
                    if line.len() >= MAX_LINE {
                        return Err(Failure::new(Category::Protocol));
                    }
                    line.push(byte);
                    continue;
                }
                let event: Option<Event> = serde_json::from_slice(&line).ok();
                line.clear();
                let Some(event) = event else {
                    continue;
                };
                if !opened {
                    if event.event != "open" {
                        return Err(Failure::new(Category::Protocol));
                    }
                    opened = true;
                    if !on_event(SubEvent::Open) {
                        return Ok(());
                    }
                    continue;
                }
                let frame = match (event.event.as_str(), event.topic, event.message) {
                    ("message", Some(topic), Some(message))
                        if subscribed.contains(topic.as_str()) =>
                    {
                        frames::decode_body(&message).map(|frame| SubEvent::Frame {
                            topic,
                            id: event.id,
                            frame,
                        })
                    }
                    _ => None,
                };
                if let Some(frame) = frame
                    && !on_event(frame)
                {
                    return Ok(());
                }
            }
        }
    }
}

fn retry_delay(attempt: u32) -> Duration {
    Duration::from_secs(1 << attempt.min(5)).min(MAX_RETRY_DELAY)
}

/// Stops a subscriber: its thread ends and its connection closes now, not at the next read.
pub struct SubStop {
    flag: Arc<AtomicBool>,
    agent: ureq::Agent,
}

impl SubStop {
    pub fn stop(&self) {
        self.flag.store(true, Ordering::Relaxed);
        // Interrupts the blocked body read (ureq closes the pool's connections).
        self.agent.clone().shutdown();
    }
}

/// A subscriber thread over `topics`, reconnecting forever until stopped or `send` returns false
/// (the receiver is gone).
pub fn subscribe(
    ntfy: Ntfy,
    topics: Vec<String>,
    send: impl Fn(SubEvent) -> bool + Send + 'static,
) -> std::io::Result<SubStop> {
    let stop = Arc::new(AtomicBool::new(false));
    let agent = Ntfy::agent(Some(KEEPALIVE_TIMEOUT), None);
    let handle = SubStop {
        flag: stop.clone(),
        agent: agent.clone(),
    };
    std::thread::Builder::new()
        .name("ntfy-sub".into())
        .spawn(move || {
            let mut attempt = 0;
            while !stop.load(Ordering::Relaxed) {
                let mut alive = true;
                let mut opened = None;
                let result = ntfy.stream(&agent, &topics, &stop, &mut |event| {
                    if event == SubEvent::Open {
                        opened = Some(Instant::now());
                    }
                    alive = send(event);
                    alive
                });
                if !alive || stop.load(Ordering::Relaxed) {
                    return;
                }
                let failure = result.err().unwrap_or(Failure::new(Category::Unreachable));
                // ntfy can fail right after `open`, when it reads what it kept: that is no success.
                if opened.is_some_and(|at| at.elapsed() >= MAX_RETRY_DELAY) {
                    attempt = 0;
                }
                let delay = retry_delay(attempt);
                attempt += 1;
                if !send(SubEvent::Retrying { failure, delay }) {
                    return;
                }
                let mut waited = Duration::ZERO;
                while waited < delay && !stop.load(Ordering::Relaxed) {
                    std::thread::sleep(STOP_CHECK);
                    waited += STOP_CHECK;
                }
            }
        })?;
    Ok(handle)
}

/// The publisher thread: bodies queue here and go out in order.
pub struct Publisher {
    tx: Sender<(Ntfy, String, String)>,
}

impl Publisher {
    /// `report` hears how each publish went (never the topic or body), and to which server.
    pub fn spawn(
        report: impl Fn(Ntfy, Result<(), Failure>) + Send + 'static,
    ) -> std::io::Result<Self> {
        let (tx, rx): (_, Receiver<(Ntfy, String, String)>) = mpsc::channel();
        std::thread::Builder::new()
            .name("ntfy-pub".into())
            .spawn(move || {
                let agent = Ntfy::agent(None, Some(PUBLISH_TIMEOUT));
                for (ntfy, topic, body) in rx {
                    let result = ntfy.publish(&agent, &topic, &body);
                    report(ntfy, result);
                }
            })?;
        Ok(Self { tx })
    }

    pub fn publish(&self, ntfy: &Ntfy, topic: &str, frame: &[u8]) {
        if let Ok(body) = frames::encode_body(frame) {
            let _ = self.tx.send((ntfy.clone(), topic.to_owned(), body));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader, Write};
    use std::net::TcpListener;

    /// A one-connection HTTP server that answers with `response` and returns the request head.
    fn serve_once(response: Vec<u8>) -> (String, std::thread::JoinHandle<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let handle = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut head = String::new();
            loop {
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                if line == "\r\n" || line.is_empty() {
                    break;
                }
                head.push_str(&line);
            }
            stream.write_all(&response).unwrap();
            head
        });
        (url, handle)
    }

    fn chunked(lines: &[&str]) -> Vec<u8> {
        let mut out = b"HTTP/1.1 200 OK\r\nContent-Type: application/x-ndjson\r\nTransfer-Encoding: chunked\r\n\r\n".to_vec();
        for line in lines {
            let chunk = format!("{line}\n");
            out.extend(format!("{:x}\r\n{chunk}\r\n", chunk.len()).bytes());
        }
        out.extend(b"0\r\n\r\n");
        out
    }

    #[test]
    fn stream_opens_then_yields_subscribed_frames_only() {
        let body = frames::encode_body(&[9, 9]).unwrap();
        let (url, server) = serve_once(chunked(&[
            r#"{"id":"o","event":"open","topic":"a"}"#,
            r#"{"id":"k","event":"keepalive"}"#,
            &format!(r#"{{"id":"1","event":"message","topic":"a","message":"{body}"}}"#),
            &format!(r#"{{"id":"2","event":"message","topic":"zz","message":"{body}"}}"#),
            r#"{"id":"3","event":"message","topic":"a","message":"!!"}"#,
        ]));
        let ntfy = Ntfy::new(&format!("{url}/"), "tk_x");
        let mut events = Vec::new();
        let result = ntfy.stream(
            &Ntfy::agent(Some(Duration::from_secs(5)), None),
            &["a".into(), "b".into()],
            &AtomicBool::new(false),
            &mut |e| {
                events.push(e);
                true
            },
        );
        assert_eq!(
            result.err().map(|f| f.category),
            Some(Category::Unreachable)
        );
        assert_eq!(
            events,
            [
                SubEvent::Open,
                SubEvent::Frame {
                    topic: "a".into(),
                    id: "1".into(),
                    frame: vec![9, 9]
                }
            ]
        );
        let head = server.join().unwrap();
        assert!(
            head.starts_with("GET /a,b/json?since=12s HTTP/1.1"),
            "{head}"
        );
        assert!(
            head.contains("authorization: Bearer tk_x")
                || head.contains("Authorization: Bearer tk_x")
        );
    }

    #[test]
    fn statuses_map_to_categories_and_first_event_must_be_open() {
        for (status, category) in [
            (401, Category::Unauthorized),
            (403, Category::Forbidden),
            (429, Category::RateLimited),
            (500, Category::Protocol),
        ] {
            let (url, _server) = serve_once(
                format!("HTTP/1.1 {status} X\r\nContent-Length: 0\r\n\r\n").into_bytes(),
            );
            let result = Ntfy::new(&url, "").stream(
                &Ntfy::agent(Some(Duration::from_secs(5)), None),
                &["a".into()],
                &AtomicBool::new(false),
                &mut |_| true,
            );
            assert_eq!(
                result,
                Err(Failure {
                    category,
                    status: Some(status)
                })
            );
        }
        let (url, _server) = serve_once(chunked(&[r#"{"id":"1","event":"message","topic":"a"}"#]));
        let result = Ntfy::new(&url, "").stream(
            &Ntfy::agent(Some(Duration::from_secs(5)), None),
            &["a".into()],
            &AtomicBool::new(false),
            &mut |_| true,
        );
        assert_eq!(result, Err(Failure::new(Category::Protocol)));
    }

    #[test]
    fn overlong_line_is_a_protocol_failure() {
        let long = r#"{"id":"o","event":"open"}"#;
        let junk = "x".repeat(MAX_LINE + 1);
        let (url, _server) = serve_once(chunked(&[long, &junk]));
        let result = Ntfy::new(&url, "").stream(
            &Ntfy::agent(Some(Duration::from_secs(5)), None),
            &["a".into()],
            &AtomicBool::new(false),
            &mut |_| true,
        );
        assert_eq!(result, Err(Failure::new(Category::Protocol)));
    }

    #[test]
    fn publish_posts_without_cache() {
        let (url, server) = serve_once(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n".to_vec());
        let ntfy = Ntfy::new(&url, "tk_y");
        ntfy.publish(
            &Ntfy::agent(None, Some(PUBLISH_TIMEOUT)),
            "f10-reply-x",
            "abc",
        )
        .unwrap();
        let head = server.join().unwrap();
        assert!(
            head.starts_with("POST /f10-reply-x?cache=no&firebase=no HTTP/1.1"),
            "{head}"
        );
    }

    /// A replaced subscription lets go of its connection at once, not at the next keepalive.
    #[test]
    fn stop_closes_the_connection_promptly() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let (opened_tx, opened) = mpsc::channel();
        let sub = subscribe(Ntfy::new(&url, ""), vec!["a".into()], move |event| {
            let _ = opened_tx.send(event);
            true
        })
        .unwrap();
        let (mut stream, _) = listener.accept().unwrap();
        let mut head = [0u8; 1024];
        let _ = std::io::Read::read(&mut stream, &mut head).unwrap();
        // An open stream that then stays silent, as ntfy between keepalives.
        let line = "{\"id\":\"o\",\"event\":\"open\",\"topic\":\"a\"}\n";
        let response = format!(
            "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n{:x}\r\n{line}\r\n",
            line.len()
        );
        stream.write_all(response.as_bytes()).unwrap();
        assert_eq!(
            opened.recv_timeout(Duration::from_secs(5)).unwrap(),
            SubEvent::Open
        );
        sub.stop();
        stream
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let started = Instant::now();
        let read = std::io::Read::read(&mut stream, &mut [0u8; 64]);
        let closed = match &read {
            Ok(n) => *n == 0,
            Err(e) => !matches!(
                e.kind(),
                std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
            ),
        };
        assert!(closed, "{read:?}");
        assert!(started.elapsed() < Duration::from_secs(2));
    }

    #[test]
    fn backoff_caps_at_30_s() {
        assert_eq!(retry_delay(0), Duration::from_secs(1));
        assert_eq!(retry_delay(4), Duration::from_secs(16));
        assert_eq!(retry_delay(9), MAX_RETRY_DELAY);
    }
}
