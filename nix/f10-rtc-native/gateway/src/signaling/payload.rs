//! Signaling payload JSON (serde), with the field rules of `packages/contracts/src/rtc.ts`.
//! Unknown fields are ignored, as Effect Schema structs ignore excess properties on decode.

use serde::{Deserialize, Serialize};

use super::frames::NTFY_MAX_BODY_BYTES;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MessageType {
    PairOffer,
    Offer,
    PairAnswer,
    Answer,
}

impl MessageType {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::PairOffer => "pair-offer",
            Self::Offer => "offer",
            Self::PairAnswer => "pair-answer",
            Self::Answer => "answer",
        }
    }

    pub fn direction(self) -> &'static str {
        match self {
            Self::PairOffer | Self::Offer => "c2e",
            Self::PairAnswer | Self::Answer => "e2c",
        }
    }

    /// Pairing messages are sealed in HPKE PSK mode with the pairing code; the others never are.
    pub fn is_pairing(self) -> bool {
        matches!(self, Self::PairOffer | Self::PairAnswer)
    }
}

/// Uncompressed P-384 points (97 bytes), base64url (130 characters).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PublicKeys {
    pub sig: String,
    pub kem: String,
}

impl PublicKeys {
    pub fn is_well_formed(&self) -> bool {
        is_base64url(&self.sig, 130) && is_base64url(&self.kem, 130)
    }
}

/// `srv`: orchestration protocol and server version, from Node's HELLO/INFO.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ServerInfo {
    pub op: i64,
    pub sv: String,
}

/// A `pair-offer` or an `offer`, as decoded after the HPKE open.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OfferPayload {
    pub v: u64,
    pub typ: String,
    pub env: String,
    pub kid: String,
    pub iat: u64,
    pub nonce: String,
    pub sdp: String,
    pub reply: String,
    pub query: String,
    /// Pair-offers only (an offer's are ignored, as excess properties are in TS).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub keys: Option<PublicKeys>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    /// Pair-offers only: [`PreviousPairing`], kept unread so that one of any shape still pairs.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prev: Option<serde_json::Value>,
}

/// The pairing a pair-offer replaces: the device's old key id, and that key's signature over
/// [`super::checks::replacement_message`].
#[derive(Debug, Deserialize)]
pub struct PreviousPairing {
    pub kid: String,
    pub sig: String,
}

/// An accepted `answer`/`pair-answer`, or a refusal (`sdp: ""` and `error`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AnswerPayload {
    pub v: u64,
    pub typ: String,
    pub env: String,
    pub kid: String,
    pub iat: u64,
    pub nonce: String,
    pub re: String,
    pub srv: ServerInfo,
    pub sdp: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stun: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub keys: Option<PublicKeys>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mb: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;
pub const ENVIRONMENT_NAME_MAX_LENGTH: usize = 120;
pub const DEVICE_LABEL_MAX_LENGTH: usize = 80;
const QUERY_MAX_LENGTH: usize = 1_024;
const ANSWERED_STUN_MAX_LENGTH: usize = 300;

fn common_ok(v: u64, env: &str, kid: &str, iat: u64, nonce: &str) -> bool {
    v == 1
        && !js_trim(env).is_empty()
        && is_kid(kid)
        && iat <= MAX_SAFE_INTEGER
        && is_base64url(nonce, 22)
}

fn sdp_ok(sdp: &str) -> bool {
    !sdp.is_empty() && utf16_len(sdp) <= NTFY_MAX_BODY_BYTES
}

impl OfferPayload {
    /// The `RtcPairOffer`/`RtcOffer` schema for `typ`: the normalized payload, or `None`.
    pub fn validated(mut self, typ: MessageType) -> Option<Self> {
        let pairing = match typ {
            MessageType::PairOffer => true,
            MessageType::Offer => false,
            _ => return None,
        };
        if !common_ok(self.v, &self.env, &self.kid, self.iat, &self.nonce)
            || !sdp_ok(&self.sdp)
            || !is_reply_topic(&self.reply)
            || utf16_len(&self.query) > QUERY_MAX_LENGTH
        {
            return None;
        }
        self.env = js_trim(&self.env).to_owned();
        if pairing {
            if !self.keys.as_ref()?.is_well_formed() {
                return None;
            }
            self.label = match self.label {
                Some(label) => Some(device_label(&label)?),
                None => None,
            };
        } else {
            self.keys = None;
            self.label = None;
            self.prev = None;
        }
        Some(self)
    }
}

impl AnswerPayload {
    /// `RtcPairAnswer | RtcAnswerRefusal` (or `RtcAnswer | RtcAnswerRefusal`) for `typ`.
    pub fn validated(mut self, typ: MessageType) -> Option<Self> {
        let pairing = match typ {
            MessageType::PairAnswer => true,
            MessageType::Answer => false,
            _ => return None,
        };
        if !common_ok(self.v, &self.env, &self.kid, self.iat, &self.nonce)
            || !is_base64url(&self.re, 22)
            || js_trim(&self.srv.sv).is_empty()
            || self.srv.op.unsigned_abs() > MAX_SAFE_INTEGER
        {
            return None;
        }
        self.env = js_trim(&self.env).to_owned();
        // As the TS union: a non-empty `sdp` decodes as an accepted answer, `error` ignored. A
        // refusal needs a reason (stricter than TS, which takes `""`).
        if self.sdp.is_empty() {
            return self
                .error
                .as_deref()
                .is_some_and(|error| !js_trim(error).is_empty())
                .then_some(self);
        }
        self.error = None;
        if !sdp_ok(&self.sdp)
            || self
                .stun
                .as_ref()
                .is_some_and(|stun| utf16_len(stun) > ANSWERED_STUN_MAX_LENGTH)
        {
            return None;
        }
        if pairing {
            if !self.keys.as_ref()?.is_well_formed() || !is_mailbox_topic(self.mb.as_deref()?) {
                return None;
            }
            if let Some(name) = &self.name {
                let trimmed = js_trim(name);
                if trimmed.is_empty() || utf16_len(trimmed) > ENVIRONMENT_NAME_MAX_LENGTH {
                    return None;
                }
            }
        }
        Some(self)
    }
}

/// `RtcDeviceLabel`: trimmed, 1–80 UTF-16 units, no `\p{Cc}` or `\p{Cf}` (bidi overrides and
/// zero-width characters could make one device's label pass for another's).
pub fn device_label(value: &str) -> Option<String> {
    let trimmed = js_trim(value);
    (!trimmed.is_empty()
        && utf16_len(trimmed) <= DEVICE_LABEL_MAX_LENGTH
        && !trimmed.chars().any(is_hidden_character))
    .then(|| trimmed.to_owned())
}

/// `\p{Cc}` or `\p{Cf}` (Unicode 17, as Node 24's ICU).
pub fn is_hidden_character(c: char) -> bool {
    const FORMAT: &[(u32, u32)] = &[
        (0xAD, 0xAD),
        (0x600, 0x605),
        (0x61C, 0x61C),
        (0x6DD, 0x6DD),
        (0x70F, 0x70F),
        (0x890, 0x891),
        (0x8E2, 0x8E2),
        (0x180E, 0x180E),
        (0x200B, 0x200F),
        (0x202A, 0x202E),
        (0x2060, 0x2064),
        (0x2066, 0x206F),
        (0xFEFF, 0xFEFF),
        (0xFFF9, 0xFFFB),
        (0x110BD, 0x110BD),
        (0x110CD, 0x110CD),
        (0x13430, 0x1343F),
        (0x1BCA0, 0x1BCA3),
        (0x1D173, 0x1D17A),
        (0xE0001, 0xE0001),
        (0xE0020, 0xE007F),
    ];
    let code = u32::from(c);
    c.is_control() || FORMAT.iter().any(|(lo, hi)| (*lo..=*hi).contains(&code))
}

/// `String.prototype.trim`: JS WhiteSpace and LineTerminator, which differ from Rust's `trim`.
pub fn js_trim(value: &str) -> &str {
    fn js_space(c: char) -> bool {
        matches!(
            c,
            '\u{9}'..='\u{D}'
                | ' '
                | '\u{A0}'
                | '\u{1680}'
                | '\u{2000}'..='\u{200A}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202F}'
                | '\u{205F}'
                | '\u{3000}'
                | '\u{FEFF}'
        )
    }
    value.trim_matches(js_space)
}

/// JS `string.length`.
pub fn utf16_len(value: &str) -> usize {
    value.chars().map(char::len_utf16).sum()
}

pub fn is_base64url(value: &str, len: usize) -> bool {
    value.len() == len && is_base64url_chars(value)
}

pub fn is_base64url_chars(value: &str) -> bool {
    value
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// `rtc1:` + 43 base64url characters.
pub fn is_kid(value: &str) -> bool {
    value
        .strip_prefix("rtc1:")
        .is_some_and(|rest| is_base64url(rest, 43))
}

/// `f10-reply-` + 22 base64url characters.
pub fn is_reply_topic(value: &str) -> bool {
    value
        .strip_prefix("f10-reply-")
        .is_some_and(|rest| is_base64url(rest, 22))
}

/// `^[A-Za-z0-9_-]{1,32}$`.
pub fn is_topic_prefix(value: &str) -> bool {
    (1..=32).contains(&value.len()) && is_base64url_chars(value)
}

/// `f10-in-<prefix>-<22 base64url>`.
pub fn is_mailbox_topic(value: &str) -> bool {
    let Some(rest) = value.strip_prefix("f10-in-") else {
        return false;
    };
    rest.len() > 23
        && rest.is_char_boundary(rest.len() - 23)
        && rest[rest.len() - 23..].starts_with('-')
        && is_base64url(&rest[rest.len() - 22..], 22)
        && is_topic_prefix(&rest[..rest.len() - 23])
}

pub fn mailbox_topic(prefix: &str, mailbox_id: &str) -> String {
    format!("f10-in-{prefix}-{mailbox_id}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn labels() {
        assert_eq!(device_label("  Pixel 9 ").as_deref(), Some("Pixel 9"));
        assert_eq!(
            device_label("\u{3000}Žluťoučký\u{FEFF}").as_deref(),
            Some("Žluťoučký")
        );
        assert_eq!(device_label("   "), None);
        assert_eq!(device_label("a\u{200D}b"), None);
        assert_eq!(device_label("a\u{202E}b"), None);
        assert_eq!(device_label("a\u{7}b"), None);
        assert_eq!(device_label("a\u{85}b"), None);
        assert_eq!(device_label(&"x".repeat(80)).map(|l| l.len()), Some(80));
        assert_eq!(device_label(&"x".repeat(81)), None);
        // Astral characters count twice, as in JS.
        assert_eq!(
            device_label(&"😀".repeat(40)).map(|l| utf16_len(&l)),
            Some(80)
        );
        assert_eq!(device_label(&"😀".repeat(41)), None);
    }

    #[test]
    fn topics() {
        assert!(is_mailbox_topic("f10-in-test-AAAAAAAAAAAAAAAAAAAAAA"));
        assert!(is_mailbox_topic("f10-in-a-b-AAAAAAAAAAAAAAAAAAAAAA"));
        assert!(!is_mailbox_topic("f10-in--AAAAAAAAAAAAAAAAAAAAAA"));
        assert!(!is_mailbox_topic("f10-in-test-AAAAAAAAAAAAAAAAAAAAA"));
        assert!(!is_mailbox_topic(&format!(
            "f10-in-{}-AAAAAAAAAAAAAAAAAAAAAA",
            "p".repeat(33)
        )));
        assert!(!is_mailbox_topic("f10-in-tést-AAAAAAAAAAAAAAAAAAAAAA"));
        assert!(is_reply_topic("f10-reply-AAAAAAAAAAAAAAAAAAAAAA"));
        assert!(!is_reply_topic("f10-reply-AAAAAAAAAAAAAAAAAAAAA="));
        assert!(is_kid("rtc1:ckEjlpQFKaLJysSig2Bf3AD1vAymWJJ0T8tRL1IM5I8"));
    }

    #[test]
    fn a_refusal_needs_a_reason() {
        let refusal = |error: Option<&str>| AnswerPayload {
            v: 1,
            typ: "answer".into(),
            env: "env".into(),
            kid: "rtc1:ckEjlpQFKaLJysSig2Bf3AD1vAymWJJ0T8tRL1IM5I8".into(),
            iat: 1,
            nonce: "AAAAAAAAAAAAAAAAAAAAAA".into(),
            re: "AAAAAAAAAAAAAAAAAAAAAA".into(),
            srv: ServerInfo {
                op: 1,
                sv: "1".into(),
            },
            sdp: String::new(),
            stun: None,
            keys: None,
            mb: None,
            name: None,
            error: error.map(str::to_owned),
        };
        assert!(
            refusal(Some("revoked"))
                .validated(MessageType::Answer)
                .is_some()
        );
        for error in [None, Some(""), Some("  ")] {
            assert!(
                refusal(error).validated(MessageType::Answer).is_none(),
                "{error:?}"
            );
        }
    }
}
