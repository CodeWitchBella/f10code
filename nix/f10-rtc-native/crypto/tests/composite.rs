//! RFC 10073 Appendix E's own vectors, and every way a signature can be nearly right.

use f10_rtc_crypto::composite::{
    verify, SigningKey, MAX_SIGNATURE_LEN, PRIVATE_KEY_LEN, PUBLIC_KEY_LEN,
};

const MLDSA_SIGNATURE: usize = 4627;
const CTX: &[u8] = b"f10-test/v1";

struct Vector {
    m: Vec<u8>,
    ctx: Vec<u8>,
    pk: Vec<u8>,
    sk: Vec<u8>,
    s: Vec<u8>,
    s_with_context: Vec<u8>,
}

fn vector() -> Vector {
    let json: serde_json::Value =
        serde_json::from_str(include_str!("rfc10073-vectors.json")).unwrap();
    let field = |name: &str| base64_decode(json[name].as_str().unwrap());
    Vector {
        m: field("m"),
        ctx: field("ctx"),
        pk: field("pk"),
        sk: field("sk"),
        s: field("s"),
        s_with_context: field("sWithContext"),
    }
}

fn base64_decode(text: &str) -> Vec<u8> {
    let value = |c: u8| match c {
        b'A'..=b'Z' => c - b'A',
        b'a'..=b'z' => c - b'a' + 26,
        b'0'..=b'9' => c - b'0' + 52,
        b'+' => 62,
        b'/' => 63,
        _ => panic!("not base64"),
    };
    let digits: Vec<u8> = text.trim_end_matches('=').bytes().map(value).collect();
    digits
        .chunks(4)
        .flat_map(|chunk| {
            let bits = chunk
                .iter()
                .fold(0u32, |bits, &digit| bits << 6 | u32::from(digit))
                << (6 * (4 - chunk.len()));
            bits.to_be_bytes()[1..chunk.len()].to_vec()
        })
        .collect()
}

#[test]
fn the_rfcs_vectors() {
    let v = vector();
    assert!(verify(&v.pk, &v.m, b"", &v.s));
    assert!(verify(&v.pk, &v.m, &v.ctx, &v.s_with_context));
    assert!(!verify(&v.pk, &v.m, &v.ctx, &v.s), "another context");
    assert!(!verify(&v.pk, b"x", b"", &v.s), "another message");
    let key = SigningKey::from_private_key(&v.sk).unwrap();
    assert_eq!(key.public_key(), v.pk);
    assert!(verify(&v.pk, &v.m, CTX, &key.sign(&v.m, CTX).unwrap()));
}

#[test]
fn both_halves_must_hold() {
    let v = vector();
    let private = SigningKey::generate().unwrap();
    let other = SigningKey::from_private_key(&private).unwrap();
    let theirs = other.sign(&v.m, b"").unwrap();
    assert!(verify(&other.public_key(), &v.m, b"", &theirs));
    let (ours, foreign) = (
        v.s.split_at(MLDSA_SIGNATURE),
        theirs.split_at(MLDSA_SIGNATURE),
    );
    let refused = |what: &str, signature: Vec<u8>| {
        assert!(!verify(&v.pk, &v.m, b"", &signature), "{what}");
    };
    refused("only ECDSA is ours", [foreign.0, ours.1].concat());
    refused("only ML-DSA is ours", [ours.0, foreign.1].concat());
    for at in [0, MLDSA_SIGNATURE - 1, MLDSA_SIGNATURE + 10, v.s.len() - 1] {
        let mut signature = v.s.clone();
        signature[at] ^= 1;
        refused("one bit", signature);
    }
    for length in [0, 1, MLDSA_SIGNATURE, v.s.len() - 1] {
        refused("truncated", v.s[..length].to_vec());
    }
    refused("extended", [&v.s[..], &[0]].concat());
    refused("too long", vec![0; MAX_SIGNATURE_LEN + 1]);
    let mixed = [&v.pk[..2592], &other.public_key()[2592..]].concat();
    assert!(!verify(&mixed, &v.m, b"", &v.s), "a key of two others");
    assert!(!verify(&v.pk[1..], &v.m, b"", &v.s));
    assert!(!verify(&[], &v.m, b"", &v.s));
}

#[test]
fn a_private_key_is_encoded_as_the_rfc_says() {
    let private = SigningKey::generate().unwrap();
    assert_eq!((private.len(), PUBLIC_KEY_LEN), (PRIVATE_KEY_LEN, 2689));
    let vector = vector().sk;
    // Seed, then an ECPrivateKey that differs only in the scalar.
    assert_eq!(private[32..39], vector[32..39]);
    assert_eq!(private[87..], vector[87..]);
    assert_ne!(private[..], SigningKey::generate().unwrap()[..]);
    assert!(SigningKey::from_private_key(&private[1..]).is_err());
}

#[test]
fn a_context_is_at_most_255_bytes() {
    let key = SigningKey::from_private_key(&vector().sk).unwrap();
    assert!(key.sign(b"m", &[0; 255]).is_ok());
    assert!(key.sign(b"m", &[0; 256]).is_err());
}
