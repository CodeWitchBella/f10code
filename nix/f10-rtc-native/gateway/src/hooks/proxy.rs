//! A delivery on the link. On a `hook` channel (OPEN without an identity) the gateway sends one
//! DATA_TEXT head and the body as DATA_BIN; Node answers the same way, then CLOSE. What Node
//! answers goes to an outside sender, so only known headers with plain values pass.

use std::time::Instant;

use serde::Deserialize;
use serde_json::json;

use super::listener::{Answer, Delivery};

const MAX_ANSWER: usize = 64 * 1024;
/// What `webhookRoute.ts` sets.
const ANSWER_HEADERS: [&str; 4] = ["content-type", "retry-after", "allow", "x-t3-hook-outcome"];

/// The head Node's `GatewayHookChannel.ts` reads; `bodyBytes` of DATA_BIN follow.
pub fn head_json(delivery: &Delivery) -> String {
    let head = &delivery.head;
    json!({
        "method": head.method,
        "path": head.path,
        "query": head.query,
        "headers": head.headers,
        "bodyBytes": delivery.body.len(),
    })
    .to_string()
}

#[derive(Deserialize)]
struct Head {
    status: u16,
    headers: Vec<(String, String)>,
}

/// A delivery Node has, until its answer is complete.
pub struct Pending {
    pub ticket: u64,
    pub deadline: Instant,
    head: Option<Head>,
    body: Vec<u8>,
    broken: bool,
}

impl Pending {
    pub fn new(ticket: u64, deadline: Instant) -> Self {
        Self {
            ticket,
            deadline,
            head: None,
            body: Vec::new(),
            broken: false,
        }
    }

    /// DATA from Node: the head once, then the body.
    pub fn receive(&mut self, binary: bool, data: &[u8]) {
        if binary && self.head.is_some() && self.body.len() + data.len() <= MAX_ANSWER {
            self.body.extend_from_slice(data);
        } else if !binary && self.head.is_none() {
            self.head = serde_json::from_slice(data).ok().filter(|head: &Head| {
                (200..600).contains(&head.status) && head.headers.iter().all(|(_, v)| plain(v))
            });
            self.broken |= self.head.is_none();
        } else {
            self.broken = true;
        }
    }

    /// Node closed the channel.
    pub fn finish(self) -> Answer {
        match self.head {
            Some(mut head) if !self.broken => {
                head.headers
                    .retain(|(name, _)| ANSWER_HEADERS.contains(&name.as_str()));
                Answer {
                    status: head.status,
                    headers: head.headers,
                    body: self.body,
                }
            }
            // An older Node closes hook channels without a word.
            _ => Answer::error(502, "bad_gateway"),
        }
    }
}

/// Printable ASCII, so an answer can't grow headers of its own.
fn plain(value: &str) -> bool {
    value.len() <= 256 && value.bytes().all(|b| (0x20..0x7f).contains(&b))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn answer(frames: &[(bool, &[u8])]) -> Answer {
        let mut pending = Pending::new(1, Instant::now());
        for (binary, data) in frames {
            pending.receive(*binary, data);
        }
        pending.finish()
    }

    #[test]
    fn node_answers_pass_with_known_headers_only() {
        let head = br#"{"status":429,"headers":[["retry-after","60"],["set-cookie","a=b"],["allow","GET"]]}"#;
        let got = answer(&[(false, head), (true, b"{\"error\":"), (true, b"1}")]);
        assert_eq!(got.status, 429);
        assert_eq!(
            got.headers,
            [
                ("retry-after".to_owned(), "60".to_owned()),
                ("allow".to_owned(), "GET".to_owned())
            ]
        );
        assert_eq!(got.body, b"{\"error\":1}");
    }

    #[test]
    fn broken_node_answers_are_a_502() {
        let ok: &[u8] = br#"{"status":202,"headers":[]}"#;
        let split: &[u8] = br#"{"status":202,"headers":[["allow","GET\r\nset-cookie: a=b"]]}"#;
        let info: &[u8] = br#"{"status":101,"headers":[]}"#;
        let big = vec![0; MAX_ANSWER + 1];
        let cases: [&[(bool, &[u8])]; 7] = [
            &[],
            &[(true, b"x")],
            &[(false, b"{")],
            &[(false, split)],
            &[(false, info)],
            &[(false, ok), (false, ok)],
            &[(false, ok), (true, &big)],
        ];
        for frames in cases {
            assert_eq!(answer(frames).status, 502);
        }
    }
}
