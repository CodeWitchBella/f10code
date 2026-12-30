//! Signaling crypto for F10 Code's encrypted remote access, byte-compatible with
//! `packages/shared/src/rtc/protocol.ts` (WebCrypto + `@hpke/core`): P-384 ES384 and ECDH, and
//! RFC 9180 single-shot HPKE (DHKEM(P-384, HKDF-SHA384), HKDF-SHA384, AES-256-GCM) in base and
//! PSK mode. aws-lc-rs has no HPKE, so `hpke` composes it from aws-lc-rs primitives.
#![forbid(unsafe_code)]

#[cfg(feature = "composite")]
pub mod composite;
mod ecdh;
mod ecdsa;
pub mod hpke;
mod kid;

pub use ecdh::KemKey;
pub use ecdsa::{verify, SigningKey};
pub use kid::{base64url, kid, pairing_psk, PairingPsk, PAIRING_PSK_ID};

/// Uncompressed SEC1 point (`0x04 ‖ x ‖ y`), the only public key encoding accepted.
pub const PUBLIC_KEY_LEN: usize = 97;
pub const SCALAR_LEN: usize = 48;
/// IEEE P1363 `r ‖ s`, what WebCrypto's ECDSA produces.
pub const SIGNATURE_LEN: usize = 96;

/// Deliberately opaque: callers only learn that an operation failed, never why.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Error;

impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("RTC crypto operation failed")
    }
}

impl std::error::Error for Error {}

impl From<aws_lc_rs::error::Unspecified> for Error {
    fn from(_: aws_lc_rs::error::Unspecified) -> Self {
        Error
    }
}

impl From<aws_lc_rs::error::KeyRejected> for Error {
    fn from(_: aws_lc_rs::error::KeyRejected) -> Self {
        Error
    }
}

/// aws-lc also parses compressed points and SPKI DER; the wire format allows only uncompressed.
pub(crate) fn is_uncompressed_point(bytes: &[u8], len: usize) -> bool {
    bytes.len() == len && bytes[0] == 0x04
}
