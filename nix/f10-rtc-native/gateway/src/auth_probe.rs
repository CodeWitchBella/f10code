//! `f10-auth` `settings.test` (port of the server's `signalingChecks.ts`): checks an ntfy server
//! against what end-to-end encrypted signaling relies on (the ACLs, the body limit) and whether it
//! keeps a message for a later reader, which it may or may not. ntfy's config is not trusted; its
//! behaviour is tested. ntfy's per-IP budget is shared with the environment's own signaling, so the
//! run uses two fresh topics and seven requests (five without a token), and stops at the first 429.
//! Runs on its own thread; nothing it logs carries a topic, URL or token.

use std::io::Read;
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use crate::signaling::frames::{NTFY_MAX_BODY_BYTES, b64url_encode, encode_body};
use crate::signaling::ntfy::Ntfy;
use crate::signaling::payload::mailbox_topic;
use crate::store::random_bytes;

const REQUEST_TIMEOUT: Duration = Duration::from_secs(10);
const DELIVERY_TIMEOUT: Duration = Duration::from_secs(5);
/// A sealed frame tag plus a few bytes: what a check publishes.
const PROBE_FRAME: &[u8] = &[0x01, 0x66, 0x31, 0x30];
const CHECK_IDS: &[&str] = &[
    "reach",
    "env-subscribe",
    "anon-publish-mailbox",
    "anon-read-reply",
    "env-publish-reply",
    "anon-read-mailbox-denied",
    "anon-publish-reply-denied",
    "body-limit",
];
/// Without a token the environment reads mailboxes and writes replies as anyone (an open server
/// such as F10's), so these checks would only report what that mode needs.
const TOKEN_ONLY_CHECK_IDS: &[&str] = &["anon-read-mailbox-denied", "anon-publish-reply-denied"];

/// The run stopped at a 429 (or could not make topics).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProbeError {
    RateLimited,
    Random,
}

fn is_ok(status: Option<u16>) -> bool {
    status.is_some_and(|s| (200..300).contains(&s))
}

fn is_denied(status: Option<u16>) -> bool {
    matches!(status, Some(401 | 403))
}

fn guard(status: Option<u16>) -> Result<Option<u16>, ProbeError> {
    match status {
        Some(429) => Err(ProbeError::RateLimited),
        other => Ok(other),
    }
}

struct Checks(Vec<Value>);

impl Checks {
    fn add(&mut self, id: &str, ok: bool, status: Option<u16>, derived: Option<&str>) {
        let mut check = json!({ "id": id, "ok": ok });
        if let Some(status) = status {
            check["httpStatus"] = json!(status);
        }
        if let Some(derived) = derived {
            check["derivedFrom"] = json!(derived);
        }
        self.0.push(check);
    }
}

/// `RtcTestSignalingResult`. `live` = the environment's own subscription is open with `ntfy`.
pub fn run(ntfy: &Ntfy, topic_prefix: &str, live: bool) -> Result<Value, ProbeError> {
    let agent = Ntfy::agent(None, Some(REQUEST_TIMEOUT));
    let id = || random_bytes::<16>().map(|bytes| b64url_encode(&bytes));
    let mailbox = mailbox_topic(topic_prefix, &id().ok_or(ProbeError::Random)?);
    let reply = format!("f10-reply-{}", id().ok_or(ProbeError::Random)?);
    let base = &ntfy.base;
    let anonymous = Ntfy::new(base, "");
    let bearer = (!ntfy.token.is_empty()).then(|| format!("Bearer {}", ntfy.token));
    let mut checks = Checks(Vec::new());

    // Anyone may write to a mailbox. Like an offer this one may be kept, so the environment's poll
    // below sees whether the server does.
    let anon_publish = status_of(
        agent
            .post(format!("{base}/{mailbox}"))
            .header("Firebase", "no")
            .content_type("text/plain")
            .send("f10-signaling-check"),
    );
    guard(anon_publish)?;
    if anon_publish.is_none() {
        // Unreachable: every other check would only fail the same way.
        for id in CHECK_IDS
            .iter()
            .filter(|id| bearer.is_some() || !TOKEN_ONLY_CHECK_IDS.contains(id))
        {
            checks.add(id, false, None, None);
        }
        return Ok(json!({ "checks": checks.0 }));
    }
    checks.add("reach", true, None, Some("other-check"));
    checks.add(
        "anon-publish-mailbox",
        is_ok(anon_publish),
        anon_publish,
        None,
    );

    // The environment reads its mailboxes, and what was published before if the server keeps it.
    let mut poll = agent.get(format!("{base}/{mailbox}/json?poll=1&since=all"));
    if let Some(bearer) = &bearer {
        poll = poll.header("Authorization", bearer);
    }
    let (poll_status, kept) = match poll.call() {
        Ok(response) => {
            let status = response.status().as_u16();
            let mut body = String::new();
            let _ = response
                .into_body()
                .into_reader()
                .take(1 << 20)
                .read_to_string(&mut body);
            let kept = body
                .lines()
                .any(|line| line.contains("\"event\":\"message\""));
            (Some(status), kept)
        }
        Err(_) => (None, false),
    };
    guard(poll_status)?;
    if live {
        checks.add("env-subscribe", true, None, Some("live-subscription"));
    } else {
        checks.add(
            "env-subscribe",
            is_ok(poll_status),
            poll_status,
            Some("other-check"),
        );
    }

    // The client reads its reply topic while the environment writes to it.
    let delivery = reply_delivery(base, &reply, ntfy, &agent)?;
    checks.add(
        "anon-read-reply",
        delivery.subscribed,
        (!delivery.subscribed)
            .then_some(delivery.subscribe_status)
            .flatten(),
        None,
    );
    checks.add(
        "env-publish-reply",
        delivery.subscribed && delivery.published && delivery.arrived,
        delivery
            .subscribed
            .then_some(delivery.publish_status)
            .flatten(),
        None,
    );

    // Nobody else may read a mailbox or write a reply.
    if bearer.is_some() {
        let read_mailbox = status_of(agent.get(format!("{base}/{mailbox}/json?poll=1")).call());
        guard(read_mailbox)?;
        checks.add(
            "anon-read-mailbox-denied",
            is_denied(read_mailbox),
            read_mailbox,
            None,
        );
        let write_reply = publish_status(&anonymous, &agent, &reply);
        guard(write_reply)?;
        checks.add(
            "anon-publish-reply-denied",
            is_denied(write_reply),
            write_reply,
            None,
        );
    }

    // A body above the limit must be refused, not turned into an attachment.
    let oversized = status_of(
        agent
            .post(format!("{base}/{mailbox}"))
            .header("Cache", "no")
            .header("Firebase", "no")
            .content_type("text/plain")
            .send("A".repeat(NTFY_MAX_BODY_BYTES + 128)),
    );
    guard(oversized)?;
    // ntfy answers 400 when attachments are off and 413 above the request limit.
    checks.add(
        "body-limit",
        matches!(oversized, Some(400 | 413)),
        oversized,
        None,
    );

    // Not a fault when it doesn't: the app says what is slower then.
    if is_ok(poll_status) {
        checks.add("retention", kept, None, Some("other-check"));
    }
    Ok(json!({ "checks": checks.0 }))
}

/// Whether a run showed that ntfy takes the environment's answers and delivers them.
pub fn takes_replies(result: &Value) -> bool {
    result["checks"].as_array().is_some_and(|checks| {
        checks
            .iter()
            .any(|check| check["id"] == "env-publish-reply" && check["ok"] == true)
    })
}

fn status_of(result: Result<ureq::http::Response<ureq::Body>, ureq::Error>) -> Option<u16> {
    result.ok().map(|response| response.status().as_u16())
}

/// The status of publishing the probe frame; `None` when no answer came.
fn publish_status(ntfy: &Ntfy, agent: &ureq::Agent, topic: &str) -> Option<u16> {
    let body = encode_body(PROBE_FRAME).ok()?;
    match ntfy.publish(agent, topic, &body) {
        Ok(()) => Some(200),
        Err(failure) => failure.status,
    }
}

struct Delivery {
    subscribed: bool,
    subscribe_status: Option<u16>,
    published: bool,
    publish_status: Option<u16>,
    arrived: bool,
}

/// Anonymous subscribe to `reply`, the environment publishes there, the frame must arrive.
fn reply_delivery(
    base: &str,
    reply: &str,
    env: &Ntfy,
    agent: &ureq::Agent,
) -> Result<Delivery, ProbeError> {
    let mut delivery = Delivery {
        subscribed: false,
        subscribe_status: None,
        published: false,
        publish_status: None,
        arrived: false,
    };
    let stream_agent = Ntfy::agent(
        Some(DELIVERY_TIMEOUT),
        Some(REQUEST_TIMEOUT + DELIVERY_TIMEOUT),
    );
    let response = match stream_agent.get(format!("{base}/{reply}/json")).call() {
        Ok(response) => response,
        Err(_) => return Ok(delivery),
    };
    let status = response.status().as_u16();
    if !response.status().is_success() {
        guard(Some(status))?;
        delivery.subscribe_status = Some(status);
        return Ok(delivery);
    }
    let mut lines = Lines::new(response.into_body().into_reader());
    // ntfy opens every stream with an `open` event: from then on a publish can't be missed.
    if !lines
        .next(Instant::now() + DELIVERY_TIMEOUT)
        .is_some_and(|line| line.contains("\"event\":\"open\""))
    {
        delivery.subscribe_status = Some(status);
        return Ok(delivery);
    }
    delivery.subscribed = true;
    let published = publish_status(env, agent, reply);
    guard(published)?;
    delivery.published = is_ok(published);
    delivery.publish_status = (!delivery.published).then_some(published).flatten();
    let deadline = Instant::now() + DELIVERY_TIMEOUT;
    while let Some(line) = lines.next(deadline) {
        if line.contains("\"event\":\"message\"") {
            delivery.arrived = true;
            break;
        }
    }
    Ok(delivery)
}

/// Newline-separated lines of a stream, each at most 16 KiB (an untrusted server).
struct Lines<R> {
    reader: R,
    buf: Vec<u8>,
}

impl<R: Read> Lines<R> {
    fn new(reader: R) -> Self {
        Self {
            reader,
            buf: Vec::new(),
        }
    }

    /// The next line, or `None` at the end, on an error or past `deadline` (the agent's per-read
    /// timeout bounds each read).
    fn next(&mut self, deadline: Instant) -> Option<String> {
        let mut chunk = [0u8; 4096];
        loop {
            if let Some(end) = self.buf.iter().position(|&b| b == b'\n') {
                let line: Vec<u8> = self.buf.drain(..=end).collect();
                return Some(String::from_utf8_lossy(&line).into_owned());
            }
            if Instant::now() >= deadline || self.buf.len() > 16 * 1024 {
                return None;
            }
            match self.reader.read(&mut chunk) {
                Ok(0) | Err(_) => return None,
                Ok(n) => self.buf.extend_from_slice(&chunk[..n]),
            }
        }
    }
}
