//! Parent-fd protocol for the desktop window (design §8.2): Electron main relays the renderer's
//! sealed offers and bootstrap requests; it never opens a frame. Frames are `u32 BE len | JSON`,
//! at most 16 KiB, at most 20 requests per 10 s (more get `busy`). Only offers that arrive here
//! make `local` sessions (loopback only, design §3.3).

use std::collections::VecDeque;
use std::io::{self, Read, Write};
use std::os::fd::{AsRawFd, RawFd};
use std::os::unix::net::UnixStream;
use std::time::{Duration, Instant};

use serde::Deserialize;
use serde_json::{Value, json};

use super::frames;

pub const MAX_FRAME: usize = 16 * 1024;
const RATE_WINDOW: Duration = Duration::from_secs(10);
const RATE_LIMIT: usize = 20;
/// The answer to a `signal` is `null` after this long, as ntfy drops silently.
pub const SIGNAL_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_ID_BYTES: usize = 128;

#[derive(Debug, Clone, PartialEq)]
pub enum Request {
    /// A sealed signaling frame for mailbox `topic`.
    Signal {
        id: Value,
        topic: String,
        frame: Vec<u8>,
    },
    Bootstrap {
        id: Value,
        label: Option<String>,
    },
}

#[derive(Deserialize)]
struct Raw {
    id: Value,
    op: String,
    topic: Option<String>,
    body: Option<String>,
    label: Option<String>,
}

/// The parent socket (fd 9 on the desktop). Main is trusted to relay, not to be well formed: a
/// request it garbles gets `invalid`; a frame over the cap ends the connection (no resync).
pub struct ParentLink {
    socket: UnixStream,
    inbox: Vec<u8>,
    outbox: VecDeque<u8>,
    recent: VecDeque<Instant>,
}

/// The parent closed its end, or broke the framing.
#[derive(Debug)]
pub struct Closed;

fn id_ok(id: &Value) -> bool {
    match id {
        Value::Number(_) => true,
        Value::String(s) => s.len() <= MAX_ID_BYTES,
        _ => false,
    }
}

impl ParentLink {
    pub fn new(socket: UnixStream) -> io::Result<Self> {
        socket.set_nonblocking(true)?;
        Ok(Self {
            socket,
            inbox: Vec::new(),
            outbox: VecDeque::new(),
            recent: VecDeque::new(),
        })
    }

    pub fn fd(&self) -> RawFd {
        self.socket.as_raw_fd()
    }

    pub fn wants_write(&self) -> bool {
        !self.outbox.is_empty()
    }

    /// Reads what arrived; answers `busy` and `invalid` itself and returns the requests to serve.
    pub fn read(&mut self, now: Instant) -> Result<Vec<Request>, Closed> {
        let mut buf = [0u8; 8192];
        loop {
            match self.socket.read(&mut buf) {
                Ok(0) => return Err(Closed),
                Ok(n) => {
                    self.inbox.extend_from_slice(&buf[..n]);
                    if self.inbox.len() > 4 * (4 + MAX_FRAME) {
                        break;
                    }
                }
                Err(e) if e.kind() == io::ErrorKind::WouldBlock => break,
                Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
                Err(_) => return Err(Closed),
            }
        }
        let mut requests = Vec::new();
        while let Some(len) = self.inbox.get(..4) {
            let len = u32::from_be_bytes([len[0], len[1], len[2], len[3]]) as usize;
            if len > MAX_FRAME {
                return Err(Closed);
            }
            if self.inbox.len() < 4 + len {
                break;
            }
            let body: Vec<u8> = self.inbox.drain(..4 + len).skip(4).collect();
            if let Some(request) = self.request(&body, now) {
                requests.push(request);
            }
        }
        Ok(requests)
    }

    fn request(&mut self, body: &[u8], now: Instant) -> Option<Request> {
        let raw: Option<Raw> = serde_json::from_slice(body).ok();
        let Some(raw) = raw.filter(|raw| id_ok(&raw.id)) else {
            self.send(&json!({ "id": Value::Null, "error": "invalid" }));
            return None;
        };
        while self
            .recent
            .front()
            .is_some_and(|at| now.saturating_duration_since(*at) >= RATE_WINDOW)
        {
            self.recent.pop_front();
        }
        if self.recent.len() >= RATE_LIMIT {
            self.send(&json!({ "id": raw.id, "error": "busy" }));
            return None;
        }
        self.recent.push_back(now);
        match raw.op.as_str() {
            "signal" => {
                let frame = raw.body.as_deref().and_then(frames::decode_body);
                match (raw.topic, frame) {
                    (Some(topic), Some(frame)) => Some(Request::Signal {
                        id: raw.id,
                        topic,
                        frame,
                    }),
                    _ => {
                        self.send(&json!({ "id": raw.id, "error": "invalid" }));
                        None
                    }
                }
            }
            "bootstrap" => Some(Request::Bootstrap {
                id: raw.id,
                label: raw.label,
            }),
            _ => {
                self.send(&json!({ "id": raw.id, "error": "unknown_op" }));
                None
            }
        }
    }

    /// The answer to a `signal`: the sealed answer, or `null` (dropped or timed out).
    pub fn answer(&mut self, id: &Value, frame: Option<&[u8]>) {
        let body = frame.and_then(|frame| frames::encode_body(frame).ok());
        self.send(&json!({ "id": id, "body": body }));
    }

    pub fn send(&mut self, value: &Value) {
        let bytes = serde_json::to_vec(value).unwrap_or_default();
        if bytes.len() > MAX_FRAME {
            return;
        }
        self.outbox.extend((bytes.len() as u32).to_be_bytes());
        self.outbox.extend(bytes);
    }

    pub fn flush(&mut self) -> Result<(), Closed> {
        while !self.outbox.is_empty() {
            let (front, _) = self.outbox.as_slices();
            match self.socket.write(front) {
                Ok(0) => return Err(Closed),
                Ok(n) => {
                    self.outbox.drain(..n);
                }
                Err(e) if e.kind() == io::ErrorKind::WouldBlock => return Ok(()),
                Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
                Err(_) => return Err(Closed),
            }
        }
        Ok(())
    }
}

/// Main's side of the protocol, for tests and tools: one request out, frames back.
pub fn encode(value: &Value) -> Vec<u8> {
    let bytes = serde_json::to_vec(value).unwrap_or_default();
    [(bytes.len() as u32).to_be_bytes().to_vec(), bytes].concat()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pair() -> (ParentLink, UnixStream) {
        let (a, b) = UnixStream::pair().unwrap();
        (ParentLink::new(a).unwrap(), b)
    }

    fn replies(main: &mut UnixStream) -> Vec<Value> {
        main.set_nonblocking(true).unwrap();
        let mut bytes = Vec::new();
        let _ = main.read_to_end(&mut bytes);
        let mut out = Vec::new();
        let mut rest = &bytes[..];
        while rest.len() >= 4 {
            let len = u32::from_be_bytes(rest[..4].try_into().unwrap()) as usize;
            out.push(serde_json::from_slice(&rest[4..4 + len]).unwrap());
            rest = &rest[4 + len..];
        }
        out
    }

    #[test]
    fn signal_and_bootstrap_requests() {
        let (mut gw, mut main) = pair();
        let body = frames::encode_body(&[1, 2, 3]).unwrap();
        main.write_all(&encode(
            &json!({"id": 1, "op": "signal", "topic": "t", "body": body}),
        ))
        .unwrap();
        main.write_all(&encode(
            &json!({"id": "b", "op": "bootstrap", "label": "Desk"}),
        ))
        .unwrap();
        let requests = gw.read(Instant::now()).unwrap();
        assert_eq!(
            requests,
            [
                Request::Signal {
                    id: json!(1),
                    topic: "t".into(),
                    frame: vec![1, 2, 3]
                },
                Request::Bootstrap {
                    id: json!("b"),
                    label: Some("Desk".into())
                }
            ]
        );
        gw.answer(&json!(1), None);
        gw.flush().unwrap();
        assert_eq!(replies(&mut main), [json!({"id": 1, "body": null})]);
    }

    #[test]
    fn rate_limit_and_bad_requests() {
        let (mut gw, mut main) = pair();
        let now = Instant::now();
        for i in 0..21 {
            main.write_all(&encode(&json!({"id": i, "op": "bootstrap"})))
                .unwrap();
        }
        main.write_all(&encode(&json!({"id": 99, "op": "nope"})))
            .unwrap();
        main.write_all(&encode(&json!({"id": [1], "op": "signal"})))
            .unwrap();
        assert_eq!(gw.read(now).unwrap().len(), 20);
        gw.flush().unwrap();
        assert_eq!(
            replies(&mut main),
            [
                json!({"id": 20, "error": "busy"}),
                json!({"id": 99, "error": "busy"}),
                json!({"id": null, "error": "invalid"}),
            ]
        );
        // Ten seconds later there is room again.
        main.write_all(&encode(&json!({"id": 1, "op": "signal", "topic": "t"})))
            .unwrap();
        assert!(gw.read(now + RATE_WINDOW).unwrap().is_empty());
        gw.flush().unwrap();
        assert_eq!(replies(&mut main), [json!({"id": 1, "error": "invalid"})]);
    }

    #[test]
    fn oversized_frame_or_eof_closes() {
        let (mut gw, mut main) = pair();
        main.write_all(&((MAX_FRAME + 1) as u32).to_be_bytes())
            .unwrap();
        assert!(gw.read(Instant::now()).is_err());
        let (mut gw, main) = pair();
        drop(main);
        assert!(gw.read(Instant::now()).is_err());
    }
}
