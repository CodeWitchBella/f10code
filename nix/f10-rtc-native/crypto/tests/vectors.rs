//! P-384 vectors against protocol.ts + @hpke/core (vectors.json, from gen-vectors.mjs), the `hpke`
//! crate as an independent oracle, and Rust-produced items for `gen-vectors.mjs --check`.
mod common;

use common::{field, fixture, hex, message_info, open_frame, seal_frame, unhex};
use f10_rtc_crypto::hpke::test_vectors::seal_with_ephemeral;
use f10_rtc_crypto::hpke::{self, Psk, P384_SHA384_AES256GCM};
use f10_rtc_crypto::{kid, pairing_psk, verify, KemKey, SigningKey, PAIRING_PSK_ID};
use serde_json::{json, Value};

struct Party {
    sig: SigningKey,
    kem: KemKey,
    sig_public: Vec<u8>,
    kem_public: Vec<u8>,
}

fn parties(vectors: &Value) -> Vec<Party> {
    vectors["parties"]
        .as_array()
        .unwrap()
        .iter()
        .map(|p| {
            let party = Party {
                sig: SigningKey::from_scalar(&field(p, "sigScalar")).unwrap(),
                kem: KemKey::from_scalar(&field(p, "kemScalar")).unwrap(),
                sig_public: field(p, "sigPublic"),
                kem_public: field(p, "kemPublic"),
            };
            assert_eq!(party.sig.public_key().to_vec(), party.sig_public);
            assert_eq!(party.kem.public_key().unwrap().to_vec(), party.kem_public);
            assert_eq!(party.sig.scalar().unwrap().to_vec(), field(p, "sigScalar"));
            assert_eq!(party.kem.scalar().unwrap().to_vec(), field(p, "kemScalar"));
            assert_eq!(kid(&party.sig_public), p["kid"].as_str().unwrap());
            party
        })
        .collect()
}

fn pairing(vectors: &Value) -> (Vec<u8>, Vec<u8>) {
    let code = vectors["pairingCode"].as_str().unwrap();
    let psk = pairing_psk(code);
    assert_eq!(psk.key.to_vec(), field(&vectors["pairingPsk"], "key"));
    assert_eq!(psk.id, field(&vectors["pairingPsk"], "id"));
    (psk.key.to_vec(), psk.id.to_vec())
}

#[test]
fn kid_and_psk_match_protocol_test_pins() {
    // The values pinned in packages/shared/src/rtc/protocol.test.ts (VECTOR).
    let sig = unhex("04deb7b8cb206c26d14b51d450b871752520332c86e4e6064af05783b1994744bf4114a6b1a8294cea5afcc04df0c9bf60af626a5b2b983ef3c85c0e09694b0a657b888a08edd3f54881c85f993b6b9160f8f11e1f35dbfa15e1b782600daf0994");
    assert_eq!(
        kid(&sig),
        "rtc1:6ZNf0itB_djHj-ucBm1y7UPvO2QjwcskGsCZJbUROLM"
    );
    assert_eq!(
        hex(&pairing_psk("23456789ABCD").key[..]),
        "d8ac0ea214ff87756f843e7c8ad282efe894b90cc7f24702efa47e65000b13ed553e05a2aa6a377a642de1a8b8915832"
    );
    assert_eq!(PAIRING_PSK_ID, b"f10-pairing/v1");
}

#[test]
fn es384_signatures_from_webcrypto_verify() {
    let vectors = fixture("vectors.json");
    let parties = parties(&vectors);
    for s in vectors["signatures"].as_array().unwrap() {
        let signer = &parties[s["signer"].as_u64().unwrap() as usize];
        let (message, signature) = (field(s, "message"), field(s, "signature"));
        assert!(verify(&signer.sig_public, &message, &signature));

        let mut bad = signature.clone();
        bad[95] ^= 1;
        assert!(!verify(&signer.sig_public, &message, &bad));
        assert!(!verify(
            &signer.sig_public,
            &[message.as_slice(), b"x"].concat(),
            &signature
        ));
        assert!(!verify(
            &parties[1 - s["signer"].as_u64().unwrap() as usize].sig_public,
            &message,
            &signature
        ));
        assert!(!verify(&signer.sig_public, &message, &signature[..95]));
        // Compressed and SPKI encodings of the same key are not the wire format.
        let mut compressed = signer.sig_public[..49].to_vec();
        compressed[0] = 2 + (signer.sig_public[96] & 1);
        assert!(!verify(&compressed, &message, &signature));
    }
}

#[test]
fn hpke_matches_hpke_core_with_fixed_ephemeral_and_opens_its_seals() {
    let vectors = fixture("vectors.json");
    let parties = parties(&vectors);
    let (psk_key, psk_id) = pairing(&vectors);
    for v in vectors["hpke"].as_array().unwrap() {
        let recipient = &parties[v["recipient"].as_u64().unwrap() as usize];
        let psk = (v["mode"] == "psk").then_some(Psk {
            key: &psk_key,
            id: &psk_id,
        });
        let (info, pt, enc, ct) = (
            field(v, "info"),
            field(v, "plaintext"),
            field(v, "enc"),
            field(v, "ct"),
        );

        let (our_enc, our_ct) = seal_with_ephemeral(
            &P384_SHA384_AES256GCM,
            &field(v, "ephemeralScalar"),
            &recipient.kem_public,
            &info,
            psk,
            b"",
            &pt,
        )
        .unwrap();
        assert_eq!(hex(&our_enc), hex(&enc));
        assert_eq!(hex(&our_ct), hex(&ct));

        assert_eq!(
            hpke::open(&recipient.kem, &enc, &info, psk, &ct).unwrap(),
            pt
        );

        // Negatives: flipped ct, wrong info, wrong/missing/unexpected psk, wrong recipient, bad enc.
        let mut flipped = ct.clone();
        flipped[ct.len() - 1] ^= 1;
        assert!(hpke::open(&recipient.kem, &enc, &info, psk, &flipped).is_err());
        assert!(hpke::open(
            &recipient.kem,
            &enc,
            &[info.as_slice(), b"\0"].concat(),
            psk,
            &ct
        )
        .is_err());
        let other_code = pairing_psk("Z3456789ABCD");
        let wrong = Some(Psk {
            key: &other_code.key[..],
            id: other_code.id,
        });
        assert!(hpke::open(
            &recipient.kem,
            &enc,
            &info,
            if psk.is_some() { wrong } else { None },
            &flipped
        )
        .is_err());
        if psk.is_some() {
            assert!(hpke::open(&recipient.kem, &enc, &info, wrong, &ct).is_err());
            assert!(hpke::open(&recipient.kem, &enc, &info, None, &ct).is_err());
        } else {
            assert!(hpke::open(
                &recipient.kem,
                &enc,
                &info,
                Some(Psk {
                    key: &psk_key,
                    id: &psk_id
                }),
                &ct
            )
            .is_err());
        }
        let other = &parties[1 - v["recipient"].as_u64().unwrap() as usize];
        assert!(hpke::open(&other.kem, &enc, &info, psk, &ct).is_err());
        let mut off_curve = enc.clone();
        off_curve[96] ^= 1;
        assert!(hpke::open(&recipient.kem, &off_curve, &info, psk, &ct).is_err());
        assert!(hpke::open(&recipient.kem, &enc[..49], &info, psk, &ct).is_err());
        assert!(hpke::open(&recipient.kem, &[0u8; 97], &info, psk, &ct).is_err());
        assert!(hpke::open(&recipient.kem, &enc, &info, psk, &ct[..15]).is_err());
        // A PSK needs both parts (RFC 9180 VerifyPSKInputs).
        assert!(hpke::seal(
            &recipient.kem_public,
            &info,
            Some(Psk {
                key: &psk_key,
                id: b""
            }),
            &pt
        )
        .is_err());
        assert!(hpke::seal(
            &recipient.kem_public,
            &info,
            Some(Psk {
                key: b"",
                id: &psk_id
            }),
            &pt
        )
        .is_err());
    }
}

#[test]
fn frames_from_protocol_ts_open_and_verify() {
    let vectors = fixture("vectors.json");
    let parties = parties(&vectors);
    let (psk_key, psk_id) = pairing(&vectors);
    for f in vectors["frames"].as_array().unwrap() {
        let typ = f["typ"].as_str().unwrap();
        let info = message_info(f["env"].as_str().unwrap(), typ);
        assert_eq!(info, field(f, "info"));
        let sender = &parties[f["sender"].as_u64().unwrap() as usize];
        let recipient = &parties[f["recipient"].as_u64().unwrap() as usize];
        let psk = f["pairingCode"].is_string().then_some(Psk {
            key: &psk_key,
            id: &psk_id,
        });
        let frame = field(f, "frame");

        let payload = open_frame(&recipient.kem, &sender.sig_public, &info, psk, &frame).unwrap();
        let payload: Value = serde_json::from_slice(&payload).unwrap();
        assert_eq!(payload, f["payload"]);
        assert_eq!(payload["kid"], kid(&sender.sig_public));

        let mut tampered = frame.clone();
        let last = tampered.len() - 1;
        tampered[last] ^= 1;
        assert!(open_frame(&recipient.kem, &sender.sig_public, &info, psk, &tampered).is_err());
        assert!(open_frame(&recipient.kem, &recipient.sig_public, &info, psk, &frame).is_err());
        assert!(open_frame(
            &recipient.kem,
            &sender.sig_public,
            &message_info("other-env", typ),
            psk,
            &frame
        )
        .is_err());
        assert!(open_frame(
            &recipient.kem,
            &sender.sig_public,
            &info,
            psk,
            &frame[..1 + 97 + 96]
        )
        .is_err());
        let mut retagged = frame.clone();
        retagged[0] = 0x00;
        assert!(open_frame(&recipient.kem, &sender.sig_public, &info, psk, &retagged).is_err());
        if psk.is_some() {
            assert!(open_frame(&recipient.kem, &sender.sig_public, &info, None, &frame).is_err());
        }
    }
}

#[test]
fn hpke_crate_oracle_agrees_both_ways() {
    use ::hpke::aead::AesGcm256;
    use ::hpke::kdf::HkdfSha384;
    use ::hpke::kem::DhP384HkdfSha384 as Kem;
    use ::hpke::{Deserializable, OpModeR, OpModeS, PskBundle, Serializable};
    type Private = <Kem as ::hpke::Kem>::PrivateKey;
    type Public = <Kem as ::hpke::Kem>::PublicKey;
    type Encapped = <Kem as ::hpke::Kem>::EncappedKey;

    let recipient = KemKey::generate().unwrap();
    let public = recipient.public_key().unwrap();
    let oracle_private = Private::from_bytes(&recipient.scalar().unwrap()[..]).unwrap();
    let oracle_public = Public::from_bytes(&public).unwrap();
    let psk = pairing_psk("23456789ABCD");
    let info = message_info("env", "pair-offer");
    for with_psk in [false, true] {
        let ours = with_psk.then_some(Psk {
            key: &psk.key[..],
            id: psk.id,
        });
        let bundle = || PskBundle::new(&psk.key[..], psk.id).unwrap();
        for plaintext in [&b""[..], b"hello", &[7u8; 3000]] {
            let (enc, ct) = hpke::seal(&public, &info, ours, plaintext).unwrap();
            let mode = if with_psk {
                OpModeR::Psk(bundle())
            } else {
                OpModeR::Base
            };
            let opened = ::hpke::single_shot_open::<AesGcm256, HkdfSha384, Kem>(
                &mode,
                &oracle_private,
                &Encapped::from_bytes(&enc).unwrap(),
                &info,
                &ct,
                b"",
            )
            .unwrap();
            assert_eq!(opened, plaintext);

            let mode = if with_psk {
                OpModeS::Psk(bundle())
            } else {
                OpModeS::Base
            };
            let (enc, ct) = ::hpke::single_shot_seal::<AesGcm256, HkdfSha384, Kem>(
                &mode,
                &oracle_public,
                &info,
                plaintext,
                b"",
            )
            .unwrap();
            assert_eq!(
                hpke::open(&recipient, &enc.to_bytes(), &info, ours, &ct).unwrap(),
                plaintext
            );
        }
    }
}

#[test]
fn keys_round_trip_and_refuse_bad_scalars() {
    let sig = SigningKey::generate().unwrap();
    let again = SigningKey::from_scalar(&sig.scalar().unwrap()[..]).unwrap();
    assert_eq!(sig.public_key(), again.public_key());
    assert!(verify(&sig.public_key(), b"m", &again.sign(b"m").unwrap()));
    assert!(SigningKey::from_scalar(&[0u8; 48]).is_err());
    assert!(SigningKey::from_scalar(&[1u8; 47]).is_err());
    assert!(SigningKey::from_scalar(&[0xffu8; 48]).is_err()); // ≥ group order
    assert!(KemKey::from_scalar(&[0u8; 48]).is_err());
    assert!(KemKey::from_scalar(&[0xffu8; 48]).is_err());
    let kem = KemKey::generate().unwrap();
    assert_eq!(
        KemKey::from_scalar(&kem.scalar().unwrap()[..])
            .unwrap()
            .public_key(),
        kem.public_key()
    );
}

/// Rust → JS: writes signatures, seals and frames for `gen-vectors.mjs --check`.
#[test]
fn write_rust_produced_items_for_js_check() {
    let vectors = fixture("vectors.json");
    let parties = parties(&vectors);
    let (psk_key, psk_id) = pairing(&vectors);
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64;

    let signatures: Vec<Value> = (0..2)
        .map(|i| {
            let message = format!("signed in rust {i}").into_bytes();
            let signature = parties[i].sig.sign(&message).unwrap();
            json!({ "signer": i, "message": hex(&message), "signature": hex(&signature) })
        })
        .collect();

    let mut seals = Vec::new();
    for (i, with_psk) in [false, true, false, true].into_iter().enumerate() {
        let recipient = &parties[i % 2];
        let info = message_info("env", "answer");
        let plaintext = format!("sealed in rust {i}").into_bytes();
        let psk = with_psk.then_some(Psk {
            key: &psk_key,
            id: &psk_id,
        });
        let (enc, ct) = hpke::seal(&recipient.kem_public, &info, psk, &plaintext).unwrap();
        seals.push(json!({
            "mode": if with_psk { "psk" } else { "base" }, "recipient": i % 2, "info": hex(&info),
            "plaintext": hex(&plaintext), "enc": hex(&enc), "ct": hex(&ct),
        }));
    }

    let mut frames = Vec::new();
    let mut forged = Vec::new();
    for f in vectors["frames"].as_array().unwrap() {
        let typ = f["typ"].as_str().unwrap();
        let env = f["env"].as_str().unwrap();
        let (from, to) = (
            f["sender"].as_u64().unwrap() as usize,
            f["recipient"].as_u64().unwrap() as usize,
        );
        let mut payload = f["payload"].clone();
        payload["iat"] = json!(now);
        let bytes = serde_json::to_vec(&payload).unwrap();
        let info = message_info(env, typ);
        let psk = f["pairingCode"].is_string().then_some(Psk {
            key: &psk_key,
            id: &psk_id,
        });
        let frame = seal_frame(
            &parties[from].sig,
            &parties[to].kem_public,
            &info,
            psk,
            &bytes,
        );
        frames.push(json!({
            "typ": typ, "env": env, "sender": from, "recipient": to, "pairingCode": f["pairingCode"],
            "nonce": payload["nonce"], "frame": hex(&frame),
        }));
        if psk.is_none() {
            let forged_frame = seal_frame(
                &parties[to].sig,
                &parties[to].kem_public,
                &info,
                None,
                &bytes,
            );
            forged.push(json!({ "typ": typ, "env": env, "sender": from, "recipient": to, "frame": hex(&forged_frame) }));
        }
    }

    let jwks: Vec<Value> = vectors["parties"]
        .as_array()
        .unwrap()
        .iter()
        .map(|p| p["jwks"].clone())
        .collect();
    let out = json!({
        "pairingCode": vectors["pairingCode"], "parties": jwks, "signatures": signatures,
        "hpke": seals, "frames": frames, "forgedFrames": forged,
    });
    let path = format!("{}/rust-produced.json", env!("CARGO_TARGET_TMPDIR"));
    std::fs::write(&path, serde_json::to_vec_pretty(&out).unwrap()).unwrap();
    println!("node nix/f10-rtc-native/crypto/tests/gen-vectors.mjs --check {path}");
}
