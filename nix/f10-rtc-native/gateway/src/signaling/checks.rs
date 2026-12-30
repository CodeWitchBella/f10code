//! Open-and-check and sign-and-seal for typed payloads, in the order of protocol.ts `openVerified`:
//! size; open under this environment, type, direction (and PSK); a known signer's signature
//! before parsing; decode; `typ`/`env`; `kid`; a pair-offer's own signature; |now − iat| ≤ 60 s;
//! a pair-answer names the pinned keys. Replay and `re` are the caller's.

use f10_rtc_crypto::{KemKey, PairingPsk, SigningKey, kid};
use serde::Serialize;

use super::frames::{self, Reason, b64url_decode};
use super::keys::{EnvironmentKeys, raw_public_keys};
use super::payload::{AnswerPayload, MessageType, OfferPayload, PreviousPairing, PublicKeys};

/// Largest |now − iat| an opened message may have.
pub const MAX_SKEW_MS: u64 = 60_000;

fn decode_json<T: serde::de::DeserializeOwned>(bytes: &[u8]) -> Result<T, Reason> {
    let text = std::str::from_utf8(bytes).map_err(|_| Reason::Malformed)?;
    serde_json::from_str(text).map_err(|_| Reason::Malformed)
}

fn fresh(iat: u64, now_ms: u64) -> bool {
    iat.abs_diff(now_ms) <= MAX_SKEW_MS
}

fn envelope(typ: &str, env: &str, want: MessageType, environment_id: &str) -> Result<(), Reason> {
    if typ == want.as_str() && env == environment_id {
        Ok(())
    } else {
        Err(Reason::Envelope)
    }
}

/// A `pair-offer` on a pairing mailbox, sealed with that link's PSK. Its own keys sign it.
pub fn open_pair_offer(
    frame: &[u8],
    environment_id: &str,
    keys: &EnvironmentKeys,
    psk: &PairingPsk,
    now_ms: u64,
) -> Result<OfferPayload, Reason> {
    let typ = MessageType::PairOffer;
    let opened = frames::open(frame, environment_id, typ, &keys.kem, Some(psk))?;
    let raw: OfferPayload = decode_json(&opened.payload)?;
    envelope(&raw.typ, &raw.env, typ, environment_id)?;
    let offer = raw.validated(typ).ok_or(Reason::Malformed)?;
    let signer = offer.keys.as_ref().ok_or(Reason::Malformed)?;
    let (sig, _) = raw_public_keys(signer).ok_or(Reason::Malformed)?;
    if offer.kid != kid(&sig) {
        return Err(Reason::Kid);
    }
    if !opened.verify(&sig) {
        return Err(Reason::Signature);
    }
    if !fresh(offer.iat, now_ms) {
        return Err(Reason::Stale);
    }
    Ok(offer)
}

const REPLACE_LABEL: &str = "f10-rtc-replace/v1";

/// What a device's old key signs to be replaced by the key `new_kid`: a label no frame signature
/// starts with, the environment by id and by key (another host can claim the id), and the new key.
pub fn replacement_message(environment_id: &str, environment_kid: &str, new_kid: &str) -> Vec<u8> {
    format!("{REPLACE_LABEL}\0{environment_id}\0{environment_kid}\0{new_kid}").into_bytes()
}

/// Whether `previous` was signed by `signer`, the stored keys of the device it names, for exactly
/// this environment and new key.
pub fn replacement_verifies(
    previous: &PreviousPairing,
    environment_id: &str,
    environment_kid: &str,
    new_kid: &str,
    signer: &PublicKeys,
) -> bool {
    let Some((sig, _)) = raw_public_keys(signer) else {
        return false;
    };
    previous.kid == kid(&sig)
        && b64url_decode(&previous.sig).is_some_and(|signature| {
            f10_rtc_crypto::verify(
                &sig,
                &replacement_message(environment_id, environment_kid, new_kid),
                &signature,
            )
        })
}

/// A reconnect `offer` on a device mailbox, signed by that device's stored keys.
pub fn open_offer(
    frame: &[u8],
    environment_id: &str,
    keys: &EnvironmentKeys,
    signer: &PublicKeys,
    now_ms: u64,
) -> Result<OfferPayload, Reason> {
    let opened = frames::open(frame, environment_id, MessageType::Offer, &keys.kem, None)?;
    check_offer(&opened, environment_id, signer, now_ms)
}

/// As [`open_offer`], on a mailbox that several devices share: `signer` finds the stored keys of the
/// sealed `kid`. That claim only picks the one signature that is checked, so a frame from someone
/// who isn't among them costs no more than any other.
pub fn open_offer_from(
    frame: &[u8],
    environment_id: &str,
    keys: &EnvironmentKeys,
    signer: impl FnOnce(&str) -> Option<PublicKeys>,
    now_ms: u64,
) -> Result<OfferPayload, Reason> {
    #[derive(serde::Deserialize)]
    struct Claim {
        kid: String,
    }
    let opened = frames::open(frame, environment_id, MessageType::Offer, &keys.kem, None)?;
    let claim: Claim = decode_json(&opened.payload)?;
    let signer = signer(&claim.kid).ok_or(Reason::Kid)?;
    check_offer(&opened, environment_id, &signer, now_ms)
}

fn check_offer(
    opened: &frames::Opened,
    environment_id: &str,
    signer: &PublicKeys,
    now_ms: u64,
) -> Result<OfferPayload, Reason> {
    let typ = MessageType::Offer;
    let (sig, _) = raw_public_keys(signer).ok_or(Reason::Kid)?;
    if !opened.verify(&sig) {
        return Err(Reason::Signature);
    }
    let raw: OfferPayload = decode_json(&opened.payload)?;
    envelope(&raw.typ, &raw.env, typ, environment_id)?;
    let offer = raw.validated(typ).ok_or(Reason::Malformed)?;
    if offer.kid != kid(&sig) {
        return Err(Reason::Kid);
    }
    if !fresh(offer.iat, now_ms) {
        return Err(Reason::Stale);
    }
    Ok(offer)
}

/// What a client does with an answer: Rust tests and offerers use it; the gateway never opens one.
pub fn open_answer(
    frame: &[u8],
    environment_id: &str,
    typ: MessageType,
    recipient: &KemKey,
    pinned: &PublicKeys,
    psk: Option<&PairingPsk>,
    now_ms: u64,
) -> Result<AnswerPayload, Reason> {
    let opened = frames::open(frame, environment_id, typ, recipient, psk)?;
    let (sig, _) = raw_public_keys(pinned).ok_or(Reason::Kid)?;
    if !opened.verify(&sig) {
        return Err(Reason::Signature);
    }
    let raw: AnswerPayload = decode_json(&opened.payload)?;
    envelope(&raw.typ, &raw.env, typ, environment_id)?;
    let answer = raw.validated(typ).ok_or(Reason::Malformed)?;
    if answer.kid != kid(&sig) {
        return Err(Reason::Kid);
    }
    if !fresh(answer.iat, now_ms) {
        return Err(Reason::Stale);
    }
    if typ == MessageType::PairAnswer
        && answer.error.is_none()
        && answer.keys.as_ref() != Some(pinned)
    {
        return Err(Reason::Keys);
    }
    Ok(answer)
}

/// Signs `payload` (whose `kid` must be the sender's) and seals it to `recipient`'s KEM key.
pub fn seal_payload<P: Serialize>(
    environment_id: &str,
    typ: MessageType,
    payload: &P,
    payload_kid: &str,
    sender: &SigningKey,
    recipient: &PublicKeys,
    psk: Option<&PairingPsk>,
) -> Result<Vec<u8>, Reason> {
    if payload_kid != kid(&sender.public_key()) {
        return Err(Reason::Kid);
    }
    let (_, kem) = raw_public_keys(recipient).ok_or(Reason::Keys)?;
    let json = serde_json::to_vec(payload).map_err(|_| Reason::Malformed)?;
    frames::seal(environment_id, typ, &json, sender, &kem, psk)
}

/// The environment's answer (accepted or refusal) to a verified offer.
pub fn seal_answer(
    answer: &AnswerPayload,
    keys: &EnvironmentKeys,
    recipient: &PublicKeys,
    psk: Option<&PairingPsk>,
) -> Result<Vec<u8>, Reason> {
    let typ = match answer.typ.as_str() {
        "pair-answer" => MessageType::PairAnswer,
        "answer" => MessageType::Answer,
        _ => return Err(Reason::Malformed),
    };
    seal_payload(
        &answer.env,
        typ,
        answer,
        &answer.kid,
        &keys.sig,
        recipient,
        psk,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::signaling::payload::ServerInfo;
    use f10_rtc_crypto::pairing_psk;

    const ENV: &str = "6f1a9c2e-3b4d-4e5f-8a7b-0c1d2e3f4a5b";
    const NOW: u64 = 1_800_000_000_000;
    const NONCE: &str = "AAAAAAAAAAAAAAAAAAAAAA";

    struct Client {
        keys: EnvironmentKeys,
    }

    fn offer(client: &Client, typ: MessageType) -> OfferPayload {
        OfferPayload {
            v: 1,
            typ: typ.as_str().into(),
            env: ENV.into(),
            kid: client.keys.kid.clone(),
            iat: NOW,
            nonce: NONCE.into(),
            sdp: "v=0\r\n".into(),
            reply: format!("f10-reply-{NONCE}"),
            query: String::new(),
            keys: (typ == MessageType::PairOffer).then(|| client.keys.public.clone()),
            label: None,
            prev: None,
        }
    }

    fn seal_offer(
        client: &Client,
        env: &EnvironmentKeys,
        typ: MessageType,
        payload: &OfferPayload,
        psk: Option<&PairingPsk>,
    ) -> Vec<u8> {
        seal_payload(
            ENV,
            typ,
            payload,
            &payload.kid,
            &client.keys.sig,
            &env.public,
            psk,
        )
        .unwrap()
    }

    #[test]
    fn every_check_refuses() {
        let env = EnvironmentKeys::generate().unwrap();
        let client = Client {
            keys: EnvironmentKeys::generate().unwrap(),
        };
        let other = Client {
            keys: EnvironmentKeys::generate().unwrap(),
        };
        let psk = pairing_psk("23456789ABCD");
        let wrong_psk = pairing_psk("23456789ABCE");

        let pair = offer(&client, MessageType::PairOffer);
        let frame = seal_offer(&client, &env, MessageType::PairOffer, &pair, Some(&psk));
        assert_eq!(open_pair_offer(&frame, ENV, &env, &psk, NOW).unwrap(), pair);
        // Wrong code, environment, recipient, type: nothing opens.
        assert_eq!(
            open_pair_offer(&frame, ENV, &env, &wrong_psk, NOW).err(),
            Some(Reason::Unopened)
        );
        assert_eq!(
            open_pair_offer(&frame, "other", &env, &psk, NOW).err(),
            Some(Reason::Unopened)
        );
        assert_eq!(
            open_pair_offer(&frame, ENV, &other.keys, &psk, NOW).err(),
            Some(Reason::Unopened)
        );
        assert_eq!(
            open_offer(&frame, ENV, &env, &client.keys.public, NOW).err(),
            Some(Reason::Unopened)
        );
        // Stale either way.
        assert_eq!(
            open_pair_offer(&frame, ENV, &env, &psk, NOW + 60_001).err(),
            Some(Reason::Stale)
        );
        assert_eq!(
            open_pair_offer(&frame, ENV, &env, &psk, NOW - 60_001).err(),
            Some(Reason::Stale)
        );
        assert!(open_pair_offer(&frame, ENV, &env, &psk, NOW + 60_000).is_ok());
        // Tampered byte anywhere after the tag.
        for index in [1, 50, 98, frame.len() - 1] {
            let mut bad = frame.clone();
            bad[index] ^= 1;
            assert_eq!(
                open_pair_offer(&bad, ENV, &env, &psk, NOW).err(),
                Some(Reason::Unopened)
            );
        }
        let mut bad_tag = frame.clone();
        bad_tag[0] = 0;
        assert_eq!(
            open_pair_offer(&bad_tag, ENV, &env, &psk, NOW).err(),
            Some(Reason::Unopened)
        );
        assert_eq!(
            open_pair_offer(&vec![1; frames::MAX_FRAME_BYTES + 1], ENV, &env, &psk, NOW).err(),
            Some(Reason::Oversized)
        );

        // A pair-offer carrying another client's keys: kid mismatch, then signature.
        let mut foreign = pair.clone();
        foreign.keys = Some(other.keys.public.clone());
        let frame = seal_offer(&client, &env, MessageType::PairOffer, &foreign, Some(&psk));
        assert_eq!(
            open_pair_offer(&frame, ENV, &env, &psk, NOW).err(),
            Some(Reason::Kid)
        );
        let mut forged = foreign.clone();
        forged.kid = other.keys.kid.clone();
        let json = serde_json::to_vec(&forged).unwrap();
        let frame = frames::seal(
            ENV,
            MessageType::PairOffer,
            &json,
            &client.keys.sig,
            &env.kem_public,
            Some(&psk),
        )
        .unwrap();
        assert_eq!(
            open_pair_offer(&frame, ENV, &env, &psk, NOW).err(),
            Some(Reason::Signature)
        );

        // Payload typ/env differ from the sealed context.
        let mut wrong_typ = pair.clone();
        wrong_typ.typ = "offer".into();
        let frame = seal_offer(
            &client,
            &env,
            MessageType::PairOffer,
            &wrong_typ,
            Some(&psk),
        );
        assert_eq!(
            open_pair_offer(&frame, ENV, &env, &psk, NOW).err(),
            Some(Reason::Envelope)
        );
        let mut wrong_env = pair.clone();
        wrong_env.env = "other".into();
        let frame = seal_offer(
            &client,
            &env,
            MessageType::PairOffer,
            &wrong_env,
            Some(&psk),
        );
        assert_eq!(
            open_pair_offer(&frame, ENV, &env, &psk, NOW).err(),
            Some(Reason::Envelope)
        );
        let mut bad_label = pair.clone();
        bad_label.label = Some("a\u{202E}b".into());
        let frame = seal_offer(
            &client,
            &env,
            MessageType::PairOffer,
            &bad_label,
            Some(&psk),
        );
        assert_eq!(
            open_pair_offer(&frame, ENV, &env, &psk, NOW).err(),
            Some(Reason::Malformed)
        );

        // Reconnect offers: only the stored keys verify.
        let reconnect = offer(&client, MessageType::Offer);
        let frame = seal_offer(&client, &env, MessageType::Offer, &reconnect, None);
        assert_eq!(
            open_offer(&frame, ENV, &env, &client.keys.public, NOW).unwrap(),
            reconnect
        );
        assert_eq!(
            open_offer(&frame, ENV, &env, &other.keys.public, NOW).err(),
            Some(Reason::Signature)
        );
        assert_eq!(
            open_offer(&frame, ENV, &env, &client.keys.public, NOW + 61_000).err(),
            Some(Reason::Stale)
        );
        // Signed by the device but naming another kid.
        let mut renamed = reconnect.clone();
        renamed.kid = other.keys.kid.clone();
        let json = serde_json::to_vec(&renamed).unwrap();
        let frame = frames::seal(
            ENV,
            MessageType::Offer,
            &json,
            &client.keys.sig,
            &env.kem_public,
            None,
        )
        .unwrap();
        assert_eq!(
            open_offer(&frame, ENV, &env, &client.keys.public, NOW).err(),
            Some(Reason::Kid)
        );
        // Non-JSON and non-UTF-8 payloads that verify.
        for payload in [&b"not json"[..], &[0xff, 0xfe][..]] {
            let frame = frames::seal(
                ENV,
                MessageType::Offer,
                payload,
                &client.keys.sig,
                &env.kem_public,
                None,
            )
            .unwrap();
            assert_eq!(
                open_offer(&frame, ENV, &env, &client.keys.public, NOW).err(),
                Some(Reason::Malformed)
            );
        }
        // PSK where there must be none, and none where there must be one.
        assert_eq!(
            frames::seal(
                ENV,
                MessageType::Offer,
                b"{}",
                &client.keys.sig,
                &env.kem_public,
                Some(&psk)
            )
            .err(),
            Some(Reason::Malformed)
        );
        assert_eq!(
            frames::seal(
                ENV,
                MessageType::PairOffer,
                b"{}",
                &client.keys.sig,
                &env.kem_public,
                None
            )
            .err(),
            Some(Reason::Malformed)
        );
        // The sender's kid must be the payload's.
        assert_eq!(
            seal_payload(
                ENV,
                MessageType::Offer,
                &renamed,
                &renamed.kid,
                &client.keys.sig,
                &env.public,
                None
            )
            .err(),
            Some(Reason::Kid)
        );
    }

    #[test]
    fn answers_round_trip() {
        let env = EnvironmentKeys::generate().unwrap();
        let client = EnvironmentKeys::generate().unwrap();
        let psk = pairing_psk("23456789ABCD");
        let answer = AnswerPayload {
            v: 1,
            typ: "pair-answer".into(),
            env: ENV.into(),
            kid: env.kid.clone(),
            iat: NOW,
            nonce: NONCE.into(),
            re: NONCE.into(),
            srv: ServerInfo {
                op: 3,
                sv: "0.0.1".into(),
            },
            sdp: "v=0\r\n".into(),
            stun: Some("stun:stun.example.org:3478".into()),
            keys: Some(env.public.clone()),
            mb: Some(format!("f10-in-test-{NONCE}")),
            name: Some("Laptop".into()),
            error: None,
        };
        let frame = seal_answer(&answer, &env, &client.public, Some(&psk)).unwrap();
        let opened = open_answer(
            &frame,
            ENV,
            MessageType::PairAnswer,
            &client.kem,
            &env.public,
            Some(&psk),
            NOW,
        );
        assert_eq!(opened.unwrap(), answer);
        let other = EnvironmentKeys::generate().unwrap();
        let mut wrong_keys = answer.clone();
        wrong_keys.keys = Some(other.public.clone());
        let frame = seal_answer(&wrong_keys, &env, &client.public, Some(&psk)).unwrap();
        let opened = open_answer(
            &frame,
            ENV,
            MessageType::PairAnswer,
            &client.kem,
            &env.public,
            Some(&psk),
            NOW,
        );
        assert_eq!(opened.err(), Some(Reason::Keys));
    }
}
