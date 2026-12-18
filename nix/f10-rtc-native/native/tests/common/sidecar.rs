//! The Pion sidecar (nix/f10-rtc-peer), the production answerer, over its frame pipe.

use std::io::{BufReader, Read, Write};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc::{Receiver, channel};
use std::time::{Duration, Instant};

use super::AnswerSetup;

pub const T_HELLO: u8 = 0;
pub const T_OFFER: u8 = 1;
pub const T_ANSWER: u8 = 2;
pub const T_SEND_STR: u8 = 3;
pub const T_SEND_BIN: u8 = 4;
pub const T_CLOSE: u8 = 5;
pub const T_ERROR: u8 = 9;
pub const T_OPEN: u8 = 10;
pub const T_MSG_STR: u8 = 11;
pub const T_MSG_BIN: u8 = 12;
pub const T_DRAINED: u8 = 13;
pub const T_CLOSED: u8 = 14;

pub const PEER: u32 = 1;

#[derive(Debug, Clone)]
pub struct Frame {
    pub t: u8,
    pub peer: u32,
    pub ch: u8,
    pub payload: Vec<u8>,
}

pub struct Sidecar {
    child: Child,
    stdin: ChildStdin,
    pub rx: Receiver<Frame>,
}

/// The sidecar binary from `F10_RTC_PEER` (`nix build ./nix#f10-rtc-peer`), or None to skip.
pub fn binary() -> Option<String> {
    let path = std::env::var("F10_RTC_PEER").ok();
    if path.is_none() {
        eprintln!("F10_RTC_PEER is unset: skipping the Pion interop test");
    }
    path
}

impl Sidecar {
    pub fn spawn(path: &str) -> Sidecar {
        let mut child = Command::new(path)
            .arg("--test-loopback")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .expect("spawn sidecar");
        let stdin = child.stdin.take().unwrap();
        let mut out = BufReader::new(child.stdout.take().unwrap());
        let (tx, rx) = channel();
        std::thread::spawn(move || {
            loop {
                let mut h = [0u8; 10];
                if out.read_exact(&mut h).is_err() {
                    break;
                }
                let n = u32::from_be_bytes(h[0..4].try_into().unwrap()) as usize;
                let mut payload = vec![0; n - 6];
                if out.read_exact(&mut payload).is_err() {
                    break;
                }
                let f = Frame {
                    t: h[4],
                    peer: u32::from_be_bytes(h[5..9].try_into().unwrap()),
                    ch: h[9],
                    payload,
                };
                if tx.send(f).is_err() {
                    break;
                }
            }
        });
        let mut s = Sidecar { child, stdin, rx };
        let hello = s.next(Duration::from_secs(10)).expect("HELLO");
        assert_eq!(hello.t, T_HELLO);
        s
    }

    pub fn write(&mut self, t: u8, ch: u8, payload: &[u8]) {
        let mut b = Vec::with_capacity(10 + payload.len());
        b.extend_from_slice(&((6 + payload.len()) as u32).to_be_bytes());
        b.push(t);
        b.extend_from_slice(&PEER.to_be_bytes());
        b.push(ch);
        b.extend_from_slice(payload);
        self.stdin.write_all(&b).unwrap();
    }

    pub fn next(&mut self, timeout: Duration) -> Option<Frame> {
        self.rx.recv_timeout(timeout).ok()
    }

    /// The next frame other than DRAINED.
    pub fn expect(&mut self, timeout: Duration) -> Frame {
        let deadline = Instant::now() + timeout;
        loop {
            let left = deadline
                .checked_duration_since(Instant::now())
                .expect("sidecar frame timed out");
            let f = self.next(left).expect("sidecar frame timed out");
            if f.t != T_DRAINED {
                return f;
            }
        }
    }

    /// Offers `sdp` and returns Pion's answer. `Passive` makes Pion the DTLS server by presenting
    /// the offer as `a=setup:active` (only Pion sees that; the phone still offered actpass).
    pub fn answer(&mut self, offer: &str, setup: AnswerSetup) -> String {
        let offer = match setup {
            AnswerSetup::Active => offer.to_owned(),
            AnswerSetup::Passive => offer.replace("a=setup:actpass", "a=setup:active"),
        };
        let mut payload = vec![1u8]; // offerNoMDNS
        payload.extend_from_slice(offer.as_bytes());
        self.write(T_OFFER, 0, &payload);
        let f = self.expect(Duration::from_secs(15));
        assert_eq!(f.t, T_ANSWER, "sidecar answered {f:?}");
        String::from_utf8(f.payload).unwrap()
    }
}

impl Drop for Sidecar {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}
