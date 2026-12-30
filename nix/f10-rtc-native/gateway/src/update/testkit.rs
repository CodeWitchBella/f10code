//! Releases signed with RFC 10073's public test key.

use base64::Engine as _;
use base64::prelude::BASE64_STANDARD;
use f10_rtc_crypto::composite::SigningKey;
use serde_json::json;

use super::release::{CONTEXT, PRODUCT, TARGET, TrustRoot};

pub fn key() -> SigningKey {
    let vectors: serde_json::Value =
        serde_json::from_str(include_str!("../../../crypto/tests/rfc10073-vectors.json")).unwrap();
    let private = BASE64_STANDARD.decode(vectors["sk"].as_str().unwrap());
    SigningKey::from_private_key(&private.unwrap()).unwrap()
}

pub fn trust() -> TrustRoot {
    TrustRoot::parse(include_str!("test-keys.txt")).unwrap()
}

pub fn version(seq: u64) -> String {
    format!("0.2.0-nightly.20270101.{seq}")
}

pub fn manifest(seq: u64, program: &[u8]) -> Vec<u8> {
    json!({
        "v": 1, "product": PRODUCT, "version": version(seq), "seq": seq, "later": true,
        "files": [{"target": TARGET, "sha256": super::sha256(program), "size": program.len()}],
    })
    .to_string()
    .into_bytes()
}

pub fn sign(manifest: &[u8]) -> Vec<u8> {
    key().sign(manifest, CONTEXT).unwrap()
}
