use aws_lc_rs::encoding::AsBigEndian;
use aws_lc_rs::rand::SystemRandom;
use aws_lc_rs::signature::{
    EcdsaKeyPair, KeyPair, UnparsedPublicKey, ECDSA_P384_SHA384_FIXED,
    ECDSA_P384_SHA384_FIXED_SIGNING,
};
use zeroize::Zeroizing;

use crate::{ecdh::public_key_of_scalar, is_uncompressed_point, Error};
use crate::{PUBLIC_KEY_LEN, SCALAR_LEN, SIGNATURE_LEN};

/// A P-384 ES384 signing key.
pub struct SigningKey(EcdsaKeyPair);

impl SigningKey {
    pub fn generate() -> Result<Self, Error> {
        Ok(Self(EcdsaKeyPair::generate(
            &ECDSA_P384_SHA384_FIXED_SIGNING,
        )?))
    }

    /// Imports a 48-byte big-endian scalar (what the key vault stores, and JWK `d`).
    pub fn from_scalar(scalar: &[u8]) -> Result<Self, Error> {
        if scalar.len() != SCALAR_LEN {
            return Err(Error);
        }
        let public = public_key_of_scalar(scalar)?;
        Ok(Self(EcdsaKeyPair::from_private_key_and_public_key(
            &ECDSA_P384_SHA384_FIXED_SIGNING,
            scalar,
            &public,
        )?))
    }

    pub fn scalar(&self) -> Result<Zeroizing<[u8; SCALAR_LEN]>, Error> {
        let bin = self.0.private_key().as_be_bytes()?;
        let mut out = Zeroizing::new([0u8; SCALAR_LEN]);
        out.copy_from_slice(bin.as_ref());
        Ok(out)
    }

    pub fn public_key(&self) -> [u8; PUBLIC_KEY_LEN] {
        let mut out = [0u8; PUBLIC_KEY_LEN];
        out.copy_from_slice(self.0.public_key().as_ref());
        out
    }

    /// ES384 over `message`, P1363-encoded.
    pub fn sign(&self, message: &[u8]) -> Result<[u8; SIGNATURE_LEN], Error> {
        let signature = self.0.sign(&SystemRandom::new(), message)?;
        let mut out = [0u8; SIGNATURE_LEN];
        out.copy_from_slice(signature.as_ref());
        Ok(out)
    }
}

/// Verifies a P1363 ES384 signature; any malformed input is just `false`.
pub fn verify(public_key: &[u8], message: &[u8], signature: &[u8]) -> bool {
    is_uncompressed_point(public_key, PUBLIC_KEY_LEN)
        && signature.len() == SIGNATURE_LEN
        && UnparsedPublicKey::new(&ECDSA_P384_SHA384_FIXED, public_key)
            .verify(message, signature)
            .is_ok()
}
