use aws_lc_rs::agreement::{PrivateKey, ECDH_P384};
use aws_lc_rs::encoding::{AsBigEndian, EcPrivateKeyBin};
use zeroize::Zeroizing;

use crate::{Error, PUBLIC_KEY_LEN, SCALAR_LEN};

/// A P-384 ECDH key: the HPKE recipient key.
pub struct KemKey(pub(crate) PrivateKey);

impl KemKey {
    pub fn generate() -> Result<Self, Error> {
        Ok(Self(PrivateKey::generate(&ECDH_P384)?))
    }

    /// Imports a 48-byte big-endian scalar (what the key vault stores, and JWK `d`).
    pub fn from_scalar(scalar: &[u8]) -> Result<Self, Error> {
        if scalar.len() != SCALAR_LEN {
            return Err(Error);
        }
        Ok(Self(PrivateKey::from_private_key(&ECDH_P384, scalar)?))
    }

    pub fn scalar(&self) -> Result<Zeroizing<[u8; SCALAR_LEN]>, Error> {
        let bin: EcPrivateKeyBin<'static> = self.0.as_be_bytes()?;
        let mut out = Zeroizing::new([0u8; SCALAR_LEN]);
        out.copy_from_slice(bin.as_ref());
        Ok(out)
    }

    pub fn public_key(&self) -> Result<[u8; PUBLIC_KEY_LEN], Error> {
        let public = self.0.compute_public_key()?;
        let mut out = [0u8; PUBLIC_KEY_LEN];
        out.copy_from_slice(public.as_ref());
        Ok(out)
    }
}

pub(crate) fn public_key_of_scalar(scalar: &[u8]) -> Result<[u8; PUBLIC_KEY_LEN], Error> {
    KemKey::from_scalar(scalar)?.public_key()
}
