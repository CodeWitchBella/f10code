//! RFC 10073 `id-MLDSA87-ECDSA-P384-SHA512` (OID 1.3.6.1.5.5.7.6.49): a release signature that
//! holds as long as either ML-DSA-87 or ECDSA P-384 does.

use aws_lc_rs::encoding::AsBigEndian;
use aws_lc_rs::rand::{self, SystemRandom};
use aws_lc_rs::signature::{
    EcdsaKeyPair, KeyPair, ParsedPublicKey, PqdsaKeyPair, PqdsaVerifier, UnparsedPublicKey,
    ECDSA_P384_SHA384_ASN1, ECDSA_P384_SHA384_ASN1_SIGNING, ML_DSA_87, ML_DSA_87_SIGNING,
};

use aws_lc_rs::digest;
use zeroize::Zeroizing;

use crate::{is_uncompressed_point, Error, SCALAR_LEN};

const PREFIX: &[u8] = b"CompositeAlgorithmSignatures2025";
const LABEL: &[u8] = b"COMPSIG-MLDSA87-ECDSA-P384-SHA512";
const MLDSA_PUBLIC_LEN: usize = 2592;
const MLDSA_SIGNATURE_LEN: usize = 4627;
const SEED_LEN: usize = 32;
/// `ECPrivateKey` (RFC 5915) for secp384r1 around the scalar, without the public key.
const EC_PREFIX: [u8; 7] = [0x30, 0x3e, 0x02, 0x01, 0x01, 0x04, 0x30];
const EC_SUFFIX: [u8; 9] = [0xa0, 0x07, 0x06, 0x05, 0x2b, 0x81, 0x04, 0x00, 0x22];

pub const PUBLIC_KEY_LEN: usize = MLDSA_PUBLIC_LEN + crate::PUBLIC_KEY_LEN;
pub const PRIVATE_KEY_LEN: usize = SEED_LEN + EC_PREFIX.len() + SCALAR_LEN + EC_SUFFIX.len();
/// The ECDSA half is DER, so shorter ones happen.
pub const MAX_SIGNATURE_LEN: usize = MLDSA_SIGNATURE_LEN + 104;

/// What both halves sign. `context` is at most 255 bytes.
fn representative(message: &[u8], context: &[u8]) -> Result<Vec<u8>, Error> {
    let length = u8::try_from(context.len()).map_err(|_| Error)?;
    let hash = digest::digest(&digest::SHA512, message);
    Ok([PREFIX, LABEL, &[length], context, hash.as_ref()].concat())
}

/// Whether both halves verify; any malformed input is just `false`.
pub fn verify(public_key: &[u8], message: &[u8], context: &[u8], signature: &[u8]) -> bool {
    if public_key.len() != PUBLIC_KEY_LEN || signature.len() > MAX_SIGNATURE_LEN {
        return false;
    }
    let (mldsa_key, ec_key) = public_key.split_at(MLDSA_PUBLIC_LEN);
    let Some((mldsa, ecdsa)) = signature.split_at_checked(MLDSA_SIGNATURE_LEN) else {
        return false;
    };
    let Ok(signed) = representative(message, context) else {
        return false;
    };
    let mldsa_ok = ParsedPublicKey::new(&ML_DSA_87, mldsa_key).is_ok_and(|key| {
        PqdsaVerifier::new(&key)
            .is_ok_and(|key| key.verify_with_context(&signed, LABEL, mldsa).is_ok())
    });
    mldsa_ok
        && is_uncompressed_point(ec_key, crate::PUBLIC_KEY_LEN)
        && UnparsedPublicKey::new(&ECDSA_P384_SHA384_ASN1, ec_key)
            .verify(&signed, ecdsa)
            .is_ok()
}

pub struct SigningKey {
    mldsa: PqdsaKeyPair,
    ecdsa: EcdsaKeyPair,
}

impl SigningKey {
    /// A new private key, as the RFC encodes it: seed ‖ `ECPrivateKey`.
    pub fn generate() -> Result<Zeroizing<Vec<u8>>, Error> {
        let mut out = Zeroizing::new(vec![0; SEED_LEN]);
        rand::fill(&mut out)?;
        let ecdsa = EcdsaKeyPair::generate(&ECDSA_P384_SHA384_ASN1_SIGNING)?;
        // Reserved first: growing would leave a copy behind.
        out.reserve_exact(PRIVATE_KEY_LEN - SEED_LEN);
        out.extend_from_slice(&EC_PREFIX);
        out.extend_from_slice(ecdsa.private_key().as_be_bytes()?.as_ref());
        out.extend_from_slice(&EC_SUFFIX);
        Ok(out)
    }

    pub fn from_private_key(bytes: &[u8]) -> Result<Self, Error> {
        if bytes.len() != PRIVATE_KEY_LEN {
            return Err(Error);
        }
        let (seed, ec) = bytes.split_at(SEED_LEN);
        Ok(Self {
            mldsa: PqdsaKeyPair::from_seed(&ML_DSA_87_SIGNING, seed)?,
            ecdsa: EcdsaKeyPair::from_private_key_der(&ECDSA_P384_SHA384_ASN1_SIGNING, ec)?,
        })
    }

    pub fn public_key(&self) -> Vec<u8> {
        [
            self.mldsa.public_key().as_ref(),
            self.ecdsa.public_key().as_ref(),
        ]
        .concat()
    }

    pub fn sign(&self, message: &[u8], context: &[u8]) -> Result<Vec<u8>, Error> {
        let signed = representative(message, context)?;
        let mut out = vec![0; MLDSA_SIGNATURE_LEN];
        self.mldsa.sign_with_context(&signed, LABEL, &mut out)?;
        out.extend_from_slice(self.ecdsa.sign(&SystemRandom::new(), &signed)?.as_ref());
        Ok(out)
    }
}
