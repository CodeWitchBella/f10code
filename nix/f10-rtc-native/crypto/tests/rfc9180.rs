//! Official RFC 9180 vectors (CFRG test-vectors.json subset): DHKEM(P-256)/HKDF-SHA256 and
//! DHKEM(P-521)/HKDF-SHA512 with AES-256-GCM, modes base and psk. No official P-384 suite exists;
//! these run the same generic code as the product suite.
mod common;

use common::{field, fixture};
use f10_rtc_crypto::hpke::test_vectors::{open_with_scalar, seal_with_ephemeral};
use f10_rtc_crypto::hpke::{Psk, Suite, P256_SHA256_AES256GCM, P521_SHA512_AES256GCM};

fn suite(kem_id: u64) -> &'static Suite {
    match kem_id {
        0x10 => &P256_SHA256_AES256GCM,
        0x12 => &P521_SHA512_AES256GCM,
        other => panic!("unexpected kem {other}"),
    }
}

#[test]
fn official_vectors_seal_and_open() {
    let vectors = fixture("rfc9180-vectors.json");
    let vectors = vectors["vectors"].as_array().unwrap();
    let mut seen = Vec::new();
    for v in vectors {
        let suite = suite(v["kem_id"].as_u64().unwrap());
        let mode = v["mode"].as_u64().unwrap();
        seen.push((
            v["kem_id"].as_u64().unwrap(),
            v["kdf_id"].as_u64().unwrap(),
            v["aead_id"].as_u64().unwrap(),
            mode,
        ));
        let (psk_key, psk_id) = if mode == 1 {
            (field(v, "psk"), field(v, "psk_id"))
        } else {
            (vec![], vec![])
        };
        let psk = (mode == 1).then_some(Psk {
            key: &psk_key,
            id: &psk_id,
        });
        let encryption = &v["encryptions"][0];
        let (info, aad, pt, ct) = (
            field(v, "info"),
            field(encryption, "aad"),
            field(encryption, "pt"),
            field(encryption, "ct"),
        );

        let (enc, sealed) = seal_with_ephemeral(
            suite,
            &field(v, "skEm"),
            &field(v, "pkRm"),
            &info,
            psk,
            &aad,
            &pt,
        )
        .unwrap();
        assert_eq!(enc, field(v, "enc"), "enc for {:?}", seen.last());
        assert_eq!(sealed, ct, "ct for {:?}", seen.last());
        // seq 0 encrypts under base_nonce itself.
        assert_eq!(field(encryption, "nonce"), field(v, "base_nonce"));

        let opened =
            open_with_scalar(suite, &field(v, "skRm"), &enc, &info, psk, &aad, &ct).unwrap();
        assert_eq!(opened, pt);

        let mut flipped = ct.clone();
        flipped[0] ^= 1;
        assert!(
            open_with_scalar(suite, &field(v, "skRm"), &enc, &info, psk, &aad, &flipped).is_err()
        );
        if mode == 1 {
            let wrong = Psk {
                key: &psk_id,
                id: &psk_id,
            };
            assert!(open_with_scalar(
                suite,
                &field(v, "skRm"),
                &enc,
                &info,
                Some(wrong),
                &aad,
                &ct
            )
            .is_err());
            assert!(
                open_with_scalar(suite, &field(v, "skRm"), &enc, &info, None, &aad, &ct).is_err()
            );
        }
    }
    seen.sort_unstable();
    assert_eq!(
        seen,
        [(16, 1, 2, 0), (16, 1, 2, 1), (18, 3, 2, 0), (18, 3, 2, 1)]
    );
}
