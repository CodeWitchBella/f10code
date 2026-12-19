//! `0x01`+enc+ct signaling frames, `info` strings, sign-then-seal and open (design §1.2, §3.2).
//! Byte-compatible with `packages/shared/src/rtc/protocol.ts`; the shared fixtures prove it.

use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use f10_rtc_crypto::hpke::{self, Psk};
use f10_rtc_crypto::{KemKey, PairingPsk, SIGNATURE_LEN, SigningKey};

use super::payload::MessageType;

const RTC_PROTOCOL: &str = "f10-rtc/v1";
/// ntfy refuses larger bodies with `message-size-limit: 4K`; 16 B of margin.
pub const NTFY_MAX_BODY_BYTES: usize = 4_079;
/// The largest frame a body of `NTFY_MAX_BODY_BYTES` base64url characters decodes to.
pub const MAX_FRAME_BYTES: usize = NTFY_MAX_BODY_BYTES * 3 / 4;
/// Every frame is sealed; the tag leaves room for a later frame kind (a new KEM).
pub const FRAME_SEALED: u8 = 0x01;
pub const ENC_BYTES: usize = 97;
const AEAD_TAG_BYTES: usize = 16;
/// The largest payload JSON whose sealed frame still fits one ntfy body.
pub const MAX_PAYLOAD_BYTES: usize =
    MAX_FRAME_BYTES - 1 - ENC_BYTES - AEAD_TAG_BYTES - SIGNATURE_LEN;

/// Why a message was refused, as `RtcMessageError.reason` in protocol.ts. Logged, never sent.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Reason {
    /// Not a sealed message for this recipient, context and secret (nothing was learned).
    Unopened,
    Malformed,
    Envelope,
    Kid,
    Signature,
    Stale,
    Keys,
    Replay,
    ReplayWindowFull,
    Oversized,
}

impl Reason {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Unopened => "unopened",
            Self::Malformed => "malformed",
            Self::Envelope => "envelope",
            Self::Kid => "kid",
            Self::Signature => "signature",
            Self::Stale => "stale",
            Self::Keys => "keys",
            Self::Replay => "replay",
            Self::ReplayWindowFull => "replay_window_full",
            Self::Oversized => "oversized",
        }
    }
}

impl std::fmt::Display for Reason {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "RTC message rejected: {}", self.as_str())
    }
}

impl std::error::Error for Reason {}

/// HPKE `info`: `"f10-rtc/v1\0" + environmentId + "\0" + typ + "\0" + dir`.
pub fn message_info(environment_id: &str, typ: MessageType) -> Vec<u8> {
    format!(
        "{RTC_PROTOCOL}\0{environment_id}\0{}\0{}",
        typ.as_str(),
        typ.direction()
    )
    .into_bytes()
}

/// ntfy bodies are base64url text: non-UTF-8 bodies would turn into attachments, which are off.
pub fn encode_body(frame: &[u8]) -> Result<String, Reason> {
    let body = URL_SAFE_NO_PAD.encode(frame);
    if body.len() > NTFY_MAX_BODY_BYTES {
        return Err(Reason::Oversized);
    }
    Ok(body)
}

pub fn decode_body(body: &str) -> Option<Vec<u8>> {
    if body.len() > NTFY_MAX_BODY_BYTES {
        return None;
    }
    URL_SAFE_NO_PAD
        .decode(body)
        .ok()
        .filter(|frame| !frame.is_empty())
}

pub fn b64url_decode(value: &str) -> Option<Vec<u8>> {
    URL_SAFE_NO_PAD.decode(value).ok()
}

pub fn b64url_encode(bytes: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(bytes)
}

fn psk_of(psk: Option<&PairingPsk>) -> Option<Psk<'_>> {
    psk.map(|psk| Psk {
        key: &psk.key[..],
        id: psk.id,
    })
}

/// Pairing messages need the PSK; the others must not be sealed with one.
fn psk_matches(typ: MessageType, psk: Option<&PairingPsk>) -> Result<(), Reason> {
    if typ.is_pairing() == psk.is_some() {
        Ok(())
    } else {
        Err(Reason::Malformed)
    }
}

/// `0x01 ‖ enc ‖ HPKE(ES384(info ‖ 0x00 ‖ payload) ‖ payload)`.
pub fn seal(
    environment_id: &str,
    typ: MessageType,
    payload_json: &[u8],
    sender: &SigningKey,
    recipient_kem: &[u8],
    psk: Option<&PairingPsk>,
) -> Result<Vec<u8>, Reason> {
    psk_matches(typ, psk)?;
    let info = message_info(environment_id, typ);
    let signature = sender
        .sign(&[&info[..], &[0], payload_json].concat())
        .map_err(|_| Reason::Keys)?;
    let (enc, ct) = hpke::seal(
        recipient_kem,
        &info,
        psk_of(psk),
        &[&signature[..], payload_json].concat(),
    )
    .map_err(|_| Reason::Keys)?;
    let frame = [&[FRAME_SEALED][..], &enc, &ct].concat();
    if frame.len() > MAX_FRAME_BYTES {
        return Err(Reason::Oversized);
    }
    Ok(frame)
}

/// An opened frame: the signature is not checked yet.
pub struct Opened {
    pub info: Vec<u8>,
    pub signature: Vec<u8>,
    pub payload: Vec<u8>,
}

impl Opened {
    pub fn verify(&self, signer_sig_key: &[u8]) -> bool {
        f10_rtc_crypto::verify(
            signer_sig_key,
            &[&self.info[..], &[0], &self.payload].concat(),
            &self.signature,
        )
    }
}

/// Size, tag and HPKE open under this environment, type, direction (and pairing PSK).
pub fn open(
    frame: &[u8],
    environment_id: &str,
    typ: MessageType,
    recipient: &KemKey,
    psk: Option<&PairingPsk>,
) -> Result<Opened, Reason> {
    if frame.len() > MAX_FRAME_BYTES {
        return Err(Reason::Oversized);
    }
    if frame[..].first() != Some(&FRAME_SEALED) || frame.len() <= 1 + ENC_BYTES + SIGNATURE_LEN {
        return Err(Reason::Unopened);
    }
    psk_matches(typ, psk)?;
    let info = message_info(environment_id, typ);
    let mut plain = hpke::open(
        recipient,
        &frame[1..1 + ENC_BYTES],
        &info,
        psk_of(psk),
        &frame[1 + ENC_BYTES..],
    )
    .map_err(|_| Reason::Unopened)?;
    if plain.len() < SIGNATURE_LEN {
        return Err(Reason::Malformed);
    }
    let payload = plain.split_off(SIGNATURE_LEN);
    Ok(Opened {
        info,
        signature: plain,
        payload,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sizes_match_protocol_ts() {
        assert_eq!(MAX_FRAME_BYTES, 3_059);
        assert_eq!(MAX_PAYLOAD_BYTES, 2_849);
    }

    #[test]
    fn info_binds_type_and_direction() {
        assert_eq!(
            message_info("env", MessageType::PairAnswer),
            b"f10-rtc/v1\0env\0pair-answer\0e2c"
        );
        assert_eq!(
            message_info("env", MessageType::Offer),
            b"f10-rtc/v1\0env\0offer\0c2e"
        );
    }

    #[test]
    fn bodies() {
        assert_eq!(decode_body(""), None);
        assert_eq!(decode_body("AQ"), Some(vec![1]));
        assert_eq!(decode_body("AQ=="), None);
        assert_eq!(decode_body("A+"), None);
        assert_eq!(decode_body(&"A".repeat(NTFY_MAX_BODY_BYTES + 1)), None);
        assert_eq!(
            encode_body(&[0; MAX_FRAME_BYTES]).map(|b| b.len()),
            Ok(4_079)
        );
        assert_eq!(
            encode_body(&[0; MAX_FRAME_BYTES + 1]),
            Err(Reason::Oversized)
        );
    }
}
