//! The environment's two P-384 key pairs (ES384 signing, HPKE KEM), and the private JWK form
//! they are stored in (`RtcPrivateKeyJwks` in protocol.ts: Node's key file and `gateway.json`).

use f10_rtc_crypto::{KemKey, PUBLIC_KEY_LEN, SCALAR_LEN, SigningKey, kid};
use serde::{Deserialize, Serialize};

use super::frames::{b64url_decode, b64url_encode};
use super::payload::PublicKeys;

/// Overwrites `bytes` in a way the optimizer keeps (best effort: a buffer that grew was copied, and
/// the old copy is not reached). The crate's dependency set has no `zeroize`.
pub fn wipe(bytes: &mut [u8]) {
    for byte in bytes.iter_mut() {
        // SAFETY: `byte` is a valid, aligned, exclusive reference.
        unsafe { std::ptr::write_volatile(byte, 0) };
    }
    std::sync::atomic::compiler_fence(std::sync::atomic::Ordering::SeqCst);
}

/// [`wipe`] for a secret held as text (a private scalar, a pairing code).
pub fn wipe_string(value: &mut String) {
    let mut bytes = std::mem::take(value).into_bytes();
    wipe(&mut bytes);
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PrivateJwk {
    pub kty: String,
    pub crv: String,
    pub x: String,
    pub y: String,
    pub d: String,
}

impl Drop for PrivateJwk {
    fn drop(&mut self) {
        wipe_string(&mut self.d);
    }
}

impl std::fmt::Debug for PrivateJwk {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("PrivateJwk(..)")
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PrivateKeyJwks {
    pub sig: PrivateJwk,
    pub kem: PrivateJwk,
}

pub struct EnvironmentKeys {
    pub sig: SigningKey,
    pub kem: KemKey,
    pub public: PublicKeys,
    pub sig_public: [u8; PUBLIC_KEY_LEN],
    pub kem_public: [u8; PUBLIC_KEY_LEN],
    pub kid: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct KeyError;

impl std::fmt::Display for KeyError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("invalid environment keys")
    }
}

impl std::error::Error for KeyError {}

/// The scalar of a P-384 private JWK whose `d·G` is `(x, y)`, or an error.
fn checked_scalar(jwk: &PrivateJwk) -> Result<(Vec<u8>, [u8; PUBLIC_KEY_LEN]), KeyError> {
    if jwk.kty != "EC" || jwk.crv != "P-384" {
        return Err(KeyError);
    }
    let decode = |value: &str| {
        b64url_decode(value)
            .filter(|bytes| bytes.len() == SCALAR_LEN)
            .ok_or(KeyError)
    };
    let (x, y, d) = (decode(&jwk.x)?, decode(&jwk.y)?, decode(&jwk.d)?);
    let public = KemKey::from_scalar(&d)
        .and_then(|key| key.public_key())
        .map_err(|_| KeyError)?;
    if public[0] != 0x04 || public[1..1 + SCALAR_LEN] != x[..] || public[1 + SCALAR_LEN..] != y[..]
    {
        return Err(KeyError);
    }
    Ok((d, public))
}

fn jwk_of(scalar: &[u8], public: &[u8; PUBLIC_KEY_LEN]) -> PrivateJwk {
    PrivateJwk {
        kty: "EC".into(),
        crv: "P-384".into(),
        x: b64url_encode(&public[1..1 + SCALAR_LEN]),
        y: b64url_encode(&public[1 + SCALAR_LEN..]),
        d: b64url_encode(scalar),
    }
}

impl EnvironmentKeys {
    pub fn generate() -> Result<Self, KeyError> {
        let sig = SigningKey::generate().map_err(|_| KeyError)?;
        let kem = KemKey::generate().map_err(|_| KeyError)?;
        Self::from_parts(sig, kem)
    }

    /// Both keys, each checked `d·G = (x, y)`.
    pub fn from_jwks(jwks: &PrivateKeyJwks) -> Result<Self, KeyError> {
        let (sig_d, _) = checked_scalar(&jwks.sig)?;
        let (kem_d, _) = checked_scalar(&jwks.kem)?;
        let sig = SigningKey::from_scalar(&sig_d).map_err(|_| KeyError)?;
        let kem = KemKey::from_scalar(&kem_d).map_err(|_| KeyError)?;
        Self::from_parts(sig, kem)
    }

    fn from_parts(sig: SigningKey, kem: KemKey) -> Result<Self, KeyError> {
        let sig_public = sig.public_key();
        let kem_public = kem.public_key().map_err(|_| KeyError)?;
        Ok(Self {
            public: PublicKeys {
                sig: b64url_encode(&sig_public),
                kem: b64url_encode(&kem_public),
            },
            kid: kid(&sig_public),
            sig,
            kem,
            sig_public,
            kem_public,
        })
    }

    pub fn to_jwks(&self) -> Result<PrivateKeyJwks, KeyError> {
        let sig = self.sig.scalar().map_err(|_| KeyError)?;
        let kem = self.kem.scalar().map_err(|_| KeyError)?;
        Ok(PrivateKeyJwks {
            sig: jwk_of(&sig[..], &self.sig_public),
            kem: jwk_of(&kem[..], &self.kem_public),
        })
    }
}

/// [`raw_public_keys`] that are also points on P-384 (aws-lc's SEC1 parse checks the curve).
pub fn checked_public_keys(
    keys: &PublicKeys,
) -> Option<([u8; PUBLIC_KEY_LEN], [u8; PUBLIC_KEY_LEN])> {
    use aws_lc_rs::agreement::{ECDH_P384, ParsedPublicKey, UnparsedPublicKey};
    let (sig, kem) = raw_public_keys(keys)?;
    let on_curve = |point: &[u8]| {
        ParsedPublicKey::try_from(&UnparsedPublicKey::new(&ECDH_P384, point)).is_ok()
    };
    (on_curve(&sig) && on_curve(&kem)).then_some((sig, kem))
}

/// A peer's keys as raw points, from their base64url form; `None` unless both are 97-byte
/// uncompressed encodings (curve membership is checked where they are used).
pub fn raw_public_keys(keys: &PublicKeys) -> Option<([u8; PUBLIC_KEY_LEN], [u8; PUBLIC_KEY_LEN])> {
    let raw = |value: &str| -> Option<[u8; PUBLIC_KEY_LEN]> {
        b64url_decode(value)?
            .try_into()
            .ok()
            .filter(|point: &[u8; PUBLIC_KEY_LEN]| point[0] == 0x04)
    };
    Some((raw(&keys.sig)?, raw(&keys.kem)?))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn jwks_round_trip_and_mismatch_is_refused() {
        let keys = EnvironmentKeys::generate().unwrap();
        let jwks = keys.to_jwks().unwrap();
        let again = EnvironmentKeys::from_jwks(&jwks).unwrap();
        assert_eq!(again.public, keys.public);
        assert_eq!(again.kid, keys.kid);

        let other = EnvironmentKeys::generate().unwrap().to_jwks().unwrap();
        let mut swapped = jwks.clone();
        swapped.sig.d = other.sig.d.clone();
        assert!(EnvironmentKeys::from_jwks(&swapped).is_err());
        let mut wrong_y = jwks.clone();
        wrong_y.kem.y = other.kem.y.clone();
        assert!(EnvironmentKeys::from_jwks(&wrong_y).is_err());
        let mut wrong_curve = jwks;
        wrong_curve.sig.crv = "P-256".into();
        assert!(EnvironmentKeys::from_jwks(&wrong_curve).is_err());
    }

    #[test]
    fn checked_public_keys_refuse_points_off_the_curve() {
        let keys = EnvironmentKeys::generate().unwrap();
        assert!(checked_public_keys(&keys.public).is_some());
        let mut off = keys.kem_public;
        off[PUBLIC_KEY_LEN - 1] ^= 1;
        let bad = PublicKeys {
            sig: keys.public.sig.clone(),
            kem: b64url_encode(&off),
        };
        assert!(raw_public_keys(&bad).is_some());
        assert!(checked_public_keys(&bad).is_none());
    }

    #[test]
    fn wipe_string_clears_the_text() {
        let mut secret = String::from("ABCD-EFGH-JKMN");
        wipe_string(&mut secret);
        assert!(secret.is_empty());
    }
}
