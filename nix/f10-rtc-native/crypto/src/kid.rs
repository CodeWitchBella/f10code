use aws_lc_rs::digest::{digest, Context, SHA256, SHA384};
use zeroize::Zeroizing;

const KID_LABEL: &[u8] = b"f10-rtc-kid/v1\0";
const PSK_LABEL: &[u8] = b"f10-rtc-psk/v1\0";
pub const PAIRING_PSK_ID: &[u8] = b"f10-pairing/v1";

/// `rtc1:` + base64url(SHA-256("f10-rtc-kid/v1\0" ‖ uncompressed signing public key)), as
/// `keyId` in protocol.ts.
pub fn kid(sig_public_key: &[u8]) -> String {
    let mut context = Context::new(&SHA256);
    context.update(KID_LABEL);
    context.update(sig_public_key);
    format!("rtc1:{}", base64url(context.finish().as_ref()))
}

/// The HPKE PSK for pairing messages: SHA-384("f10-rtc-psk/v1\0" ‖ code), id `f10-pairing/v1`.
/// `code` is the canonical code (no dashes, upper case), as protocol.ts's `pairingPsk` receives it.
pub struct PairingPsk {
    pub key: Zeroizing<[u8; 48]>,
    pub id: &'static [u8],
}

pub fn pairing_psk(code: &str) -> PairingPsk {
    let input = Zeroizing::new([PSK_LABEL, code.as_bytes()].concat());
    let mut key = Zeroizing::new([0u8; 48]);
    key.copy_from_slice(digest(&SHA384, &input).as_ref());
    PairingPsk {
        key,
        id: PAIRING_PSK_ID,
    }
}

/// Base64url without padding.
pub fn base64url(bytes: &[u8]) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let n = chunk
            .iter()
            .enumerate()
            .fold(0u32, |n, (i, b)| n | u32::from(*b) << (16 - 8 * i));
        for i in 0..=chunk.len() {
            out.push(char::from(ALPHABET[(n >> (18 - 6 * i) & 63) as usize]));
        }
    }
    out
}
