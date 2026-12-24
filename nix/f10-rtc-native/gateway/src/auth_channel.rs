//! The `f10-auth` data channel's framing (design §6.1, contracts `rtcAuth.ts`): one JSON text
//! message per data-channel message, requests with strictly increasing ids, one response each,
//! and events for at most one subscription per kind. The ops themselves are `auth_ops`'; the run
//! loop owns the channels and applies outcomes.
//!
//! What the client can't match to a request (binary, not UTF-8, not JSON, no positive integer
//! `id`) closes the channel, as the client does with an unreadable gateway message. Anything else
//! is answered: `duplicate_id` for an id that doesn't increase, `invalid` for a wrong `v` or a
//! non-string `op`, `unknown_op` for an op this gateway doesn't know (the channel survives, so a
//! newer client keeps working). Unknown request fields are ignored. Messages over 16 KiB never get
//! here: the peer closes on them (`peers::MAX_AUTH_MESSAGE`).

use serde_json::{Value, json};

use crate::auth_ops::{AuthError, ErrorCode};

/// The largest integer JavaScript represents exactly (`PositiveInt` on the client).
const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;

/// The subscriptions `f10-auth` has, each answered with a result, then events of its kind.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Access,
    Status,
}

impl Kind {
    fn as_str(self) -> &'static str {
        match self {
            Kind::Access => "access",
            Kind::Status => "status",
        }
    }
}

/// One channel's state. A subscription remembers the payload it last sent, so an event goes out
/// only when something changed.
#[derive(Debug, Default)]
pub struct AuthChannel {
    last_id: u64,
    seq: u64,
    access: Option<Value>,
    status: Option<Value>,
}

/// What an incoming message asks for.
#[derive(Debug, PartialEq)]
pub enum Incoming {
    Request {
        id: u64,
        op: String,
        args: Option<Value>,
    },
    /// Answer this (an error response) and keep the channel.
    Reply(String),
    /// Unreadable: close the channel.
    Close,
}

impl AuthChannel {
    pub fn parse(&mut self, binary: bool, data: &[u8]) -> Incoming {
        if binary {
            return Incoming::Close;
        }
        let Ok(Value::Object(mut message)) = serde_json::from_slice::<Value>(data) else {
            return Incoming::Close;
        };
        let Some(id) = message
            .get("id")
            .and_then(Value::as_u64)
            .filter(|id| (1..=MAX_SAFE_INTEGER).contains(id))
        else {
            return Incoming::Close;
        };
        if id <= self.last_id {
            return Incoming::Reply(error(id, &AuthError::new(ErrorCode::DuplicateId)));
        }
        self.last_id = id;
        if message.get("v") != Some(&json!(1)) {
            return Incoming::Reply(error(id, &invalid("v")));
        }
        let Some(Value::String(op)) = message.remove("op") else {
            return Incoming::Reply(error(id, &invalid("op")));
        };
        Incoming::Request {
            id,
            op,
            args: message.remove("args"),
        }
    }

    /// Starts (or restarts) a subscription with `payload` as its result; repeating it answers a
    /// fresh snapshot and never doubles the events.
    pub fn subscribe(&mut self, kind: Kind, payload: &Value) {
        *self.slot(kind) = Some(payload.clone());
    }

    pub fn subscribed(&self, kind: Kind) -> bool {
        match kind {
            Kind::Access => self.access.is_some(),
            Kind::Status => self.status.is_some(),
        }
    }

    /// The event to send when `current` differs from what the subscription last sent.
    pub fn event(&mut self, kind: Kind, current: &Value) -> Option<String> {
        let slot = match kind {
            Kind::Access => &mut self.access,
            Kind::Status => &mut self.status,
        };
        let last = slot.as_mut()?;
        if last == current {
            return None;
        }
        *last = current.clone();
        self.seq += 1;
        let payload = match kind {
            // `AuthAccessStreamEvent`: always a whole snapshot; the lists are short.
            Kind::Access => {
                json!({ "version": 1, "revision": self.seq, "type": "snapshot", "payload": current })
            }
            Kind::Status => current.clone(),
        };
        Some(
            json!({ "v": 1, "ev": kind.as_str(), "seq": self.seq, "payload": payload }).to_string(),
        )
    }

    fn slot(&mut self, kind: Kind) -> &mut Option<Value> {
        match kind {
            Kind::Access => &mut self.access,
            Kind::Status => &mut self.status,
        }
    }
}

fn invalid(detail: &str) -> AuthError {
    AuthError {
        code: ErrorCode::Invalid,
        detail: Some(detail.to_owned()),
    }
}

pub fn ok(id: u64, result: &Value) -> String {
    json!({ "v": 1, "id": id, "ok": true, "result": result }).to_string()
}

pub fn error(id: u64, error: &AuthError) -> String {
    json!({ "v": 1, "id": id, "ok": false, "error": error.to_json() }).to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(channel: &mut AuthChannel, text: &str) -> Incoming {
        channel.parse(false, text.as_bytes())
    }

    fn reply_code(incoming: Incoming) -> String {
        let Incoming::Reply(text) = incoming else {
            panic!("{incoming:?}");
        };
        let value: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(value["ok"], json!(false));
        value["error"]["code"].as_str().unwrap().to_owned()
    }

    /// P7: unreadable messages close; readable mistakes are answered and the channel survives.
    #[test]
    fn p7_unreadable_closes_and_mistakes_are_answered() {
        let mut channel = AuthChannel::default();
        assert_eq!(channel.parse(true, b"{\"v\":1,\"id\":1}"), Incoming::Close);
        assert_eq!(channel.parse(false, &[0xff, 0xfe]), Incoming::Close);
        for text in [
            "",
            "[]",
            "nope",
            r#"{"v":1,"op":"settings.get"}"#,
            r#"{"v":1,"id":0,"op":"settings.get"}"#,
            r#"{"v":1,"id":-1,"op":"settings.get"}"#,
            r#"{"v":1,"id":1.5,"op":"settings.get"}"#,
            r#"{"v":1,"id":"1","op":"settings.get"}"#,
            r#"{"v":1,"id":9007199254740992,"op":"settings.get"}"#,
        ] {
            assert_eq!(parse(&mut channel, text), Incoming::Close, "{text}");
        }
        let deep = format!(
            r#"{{"v":1,"id":1,"op":"settings.get","args":{}{}}}"#,
            "[".repeat(10_000),
            "]".repeat(10_000)
        );
        assert_eq!(parse(&mut channel, &deep), Incoming::Close);

        assert_eq!(
            parse(
                &mut channel,
                r#"{"v":1,"id":3,"op":"settings.get","extra":true}"#
            ),
            Incoming::Request {
                id: 3,
                op: "settings.get".into(),
                args: None
            }
        );
        // Reused and decreasing ids.
        assert_eq!(
            reply_code(parse(&mut channel, r#"{"v":1,"id":3,"op":"settings.get"}"#)),
            "duplicate_id"
        );
        assert_eq!(
            reply_code(parse(&mut channel, r#"{"v":1,"id":2,"op":"settings.get"}"#)),
            "duplicate_id"
        );
        assert_eq!(
            reply_code(parse(&mut channel, r#"{"v":2,"id":4,"op":"settings.get"}"#)),
            "invalid"
        );
        assert_eq!(
            reply_code(parse(&mut channel, r#"{"v":1,"id":5,"op":7}"#)),
            "invalid"
        );
        assert_eq!(
            parse(
                &mut channel,
                r#"{"v":1,"id":6,"op":"future.op","args":{"a":1}}"#
            ),
            Incoming::Request {
                id: 6,
                op: "future.op".into(),
                args: Some(json!({"a": 1}))
            }
        );
    }

    /// One subscription per kind: a repeat replaces it, events go out only on change, each once.
    #[test]
    fn one_subscription_per_kind() {
        let mut channel = AuthChannel::default();
        assert_eq!(channel.event(Kind::Access, &json!({"a": 1})), None);
        channel.subscribe(Kind::Access, &json!({"a": 1}));
        assert_eq!(channel.event(Kind::Access, &json!({"a": 1})), None);
        let event: Value =
            serde_json::from_str(&channel.event(Kind::Access, &json!({"a": 2})).unwrap()).unwrap();
        assert_eq!(event["ev"], "access");
        assert_eq!(event["seq"], 1);
        assert_eq!(event["payload"]["type"], "snapshot");
        assert_eq!(event["payload"]["payload"], json!({"a": 2}));
        channel.subscribe(Kind::Access, &json!({"a": 3}));
        assert_eq!(channel.event(Kind::Access, &json!({"a": 3})), None);
        assert!(!channel.subscribed(Kind::Status));
        channel.subscribe(Kind::Status, &json!({"s": 1}));
        let event: Value =
            serde_json::from_str(&channel.event(Kind::Status, &json!({"s": 2})).unwrap()).unwrap();
        assert_eq!(event["ev"], "status");
        assert_eq!(event["seq"], 2);
        assert_eq!(event["payload"], json!({"s": 2}));
    }
}
