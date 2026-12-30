//! RFC 9180 single-shot HPKE (sequence 0 only), mode_base and mode_psk, AES-256-GCM.
//!
//! Generic over the DHKEM curve and HKDF hash so the official vectors (which have no P-384 suite)
//! run through the same code as the product suite, DHKEM(P-384, HKDF-SHA384)/HKDF-SHA384/AES-256-GCM.

use aws_lc_rs::aead::{Aad, LessSafeKey, Nonce, UnboundKey, AES_256_GCM, NONCE_LEN};
use aws_lc_rs::agreement::{self, PrivateKey, UnparsedPublicKey};
use aws_lc_rs::hmac;
use zeroize::Zeroizing;

use crate::{is_uncompressed_point, Error, KemKey};

const AEAD_ID: u16 = 0x0002;
const AEAD_KEY_LEN: usize = 32;
const MODE_BASE: u8 = 0x00;
const MODE_PSK: u8 = 0x01;

pub struct Suite {
    kem_id: u16,
    kdf_id: u16,
    curve: &'static agreement::Algorithm,
    hmac: hmac::Algorithm,
    n_secret: usize,
    n_enc: usize,
}

/// The product suite (0x0011, 0x0002, 0x0002), as `CipherSuite` in protocol.ts.
pub const P384_SHA384_AES256GCM: Suite = Suite {
    kem_id: 0x0011,
    kdf_id: 0x0002,
    curve: &agreement::ECDH_P384,
    hmac: hmac::HMAC_SHA384,
    n_secret: 48,
    n_enc: 97,
};

#[cfg(feature = "test-vectors")]
pub const P256_SHA256_AES256GCM: Suite = Suite {
    kem_id: 0x0010,
    kdf_id: 0x0001,
    curve: &agreement::ECDH_P256,
    hmac: hmac::HMAC_SHA256,
    n_secret: 32,
    n_enc: 65,
};

#[cfg(feature = "test-vectors")]
pub const P521_SHA512_AES256GCM: Suite = Suite {
    kem_id: 0x0012,
    kdf_id: 0x0003,
    curve: &agreement::ECDH_P521,
    hmac: hmac::HMAC_SHA512,
    n_secret: 64,
    n_enc: 133,
};

/// RFC 9180 mode_psk inputs. Both must be non-empty.
#[derive(Clone, Copy)]
pub struct Psk<'a> {
    pub key: &'a [u8],
    pub id: &'a [u8],
}

/// Seals `plaintext` to `recipient` (uncompressed P-384 point) with empty AAD; returns `(enc, ct)`.
pub fn seal(
    recipient: &[u8],
    info: &[u8],
    psk: Option<Psk<'_>>,
    plaintext: &[u8],
) -> Result<(Vec<u8>, Vec<u8>), Error> {
    let suite = &P384_SHA384_AES256GCM;
    suite.seal(
        PrivateKey::generate(suite.curve)?,
        recipient,
        info,
        psk,
        b"",
        plaintext,
    )
}

/// Opens a [`seal`] (or `@hpke/core` `CipherSuite.seal`) output with empty AAD.
pub fn open(
    key: &KemKey,
    enc: &[u8],
    info: &[u8],
    psk: Option<Psk<'_>>,
    ciphertext: &[u8],
) -> Result<Vec<u8>, Error> {
    P384_SHA384_AES256GCM.open(&key.0, enc, info, psk, b"", ciphertext)
}

/// Vector hooks: a fixed ephemeral scalar, AAD and the non-product suites. Never in shipped builds.
#[cfg(feature = "test-vectors")]
pub mod test_vectors {
    use super::*;

    #[allow(clippy::too_many_arguments)]
    pub fn seal_with_ephemeral(
        suite: &Suite,
        ephemeral_scalar: &[u8],
        recipient: &[u8],
        info: &[u8],
        psk: Option<Psk<'_>>,
        aad: &[u8],
        plaintext: &[u8],
    ) -> Result<(Vec<u8>, Vec<u8>), Error> {
        let ephemeral = PrivateKey::from_private_key(suite.curve, ephemeral_scalar)?;
        suite.seal(ephemeral, recipient, info, psk, aad, plaintext)
    }

    pub fn open_with_scalar(
        suite: &Suite,
        recipient_scalar: &[u8],
        enc: &[u8],
        info: &[u8],
        psk: Option<Psk<'_>>,
        aad: &[u8],
        ciphertext: &[u8],
    ) -> Result<Vec<u8>, Error> {
        let recipient = PrivateKey::from_private_key(suite.curve, recipient_scalar)?;
        suite.open(&recipient, enc, info, psk, aad, ciphertext)
    }
}

struct Context {
    key: Zeroizing<Vec<u8>>,
    base_nonce: [u8; NONCE_LEN],
}

impl Suite {
    fn kem_suite_id(&self) -> [u8; 5] {
        let [hi, lo] = self.kem_id.to_be_bytes();
        [b'K', b'E', b'M', hi, lo]
    }

    fn hpke_suite_id(&self) -> [u8; 10] {
        let [k0, k1] = self.kem_id.to_be_bytes();
        let [d0, d1] = self.kdf_id.to_be_bytes();
        let [a0, a1] = AEAD_ID.to_be_bytes();
        [b'H', b'P', b'K', b'E', k0, k1, d0, d1, a0, a1]
    }

    fn labeled_extract(
        &self,
        suite_id: &[u8],
        salt: &[u8],
        label: &[u8],
        ikm: &[u8],
    ) -> Zeroizing<Vec<u8>> {
        // An empty HMAC key equals the RFC's all-zero salt of hash length (keys are zero-padded).
        let mut context = hmac::Context::with_key(&hmac::Key::new(self.hmac, salt));
        for part in [b"HPKE-v1".as_slice(), suite_id, label, ikm] {
            context.update(part);
        }
        Zeroizing::new(context.sign().as_ref().to_vec())
    }

    fn labeled_expand(
        &self,
        suite_id: &[u8],
        prk: &[u8],
        label: &[u8],
        info: &[u8],
        len: usize,
    ) -> Result<Zeroizing<Vec<u8>>, Error> {
        let hash_len = self.hmac.digest_algorithm().output_len();
        let len16 = u16::try_from(len).map_err(|_| Error)?;
        if len > 255 * hash_len {
            return Err(Error);
        }
        let key = hmac::Key::new(self.hmac, prk);
        let mut out = Zeroizing::new(Vec::with_capacity(len + hash_len));
        let mut previous = Zeroizing::new(Vec::new());
        for counter in 1..=len.div_ceil(hash_len) {
            let mut context = hmac::Context::with_key(&key);
            for part in [
                previous.as_slice(),
                &len16.to_be_bytes(),
                b"HPKE-v1",
                suite_id,
                label,
                info,
            ] {
                context.update(part);
            }
            context.update(&[counter as u8]);
            previous = Zeroizing::new(context.sign().as_ref().to_vec());
            out.extend_from_slice(&previous);
        }
        out.truncate(len);
        Ok(out)
    }

    fn dh(&self, private: &PrivateKey, public: &[u8]) -> Result<Zeroizing<Vec<u8>>, Error> {
        // aws-lc checks the point is on the curve; the length/prefix check refuses other encodings.
        if !is_uncompressed_point(public, self.n_enc) {
            return Err(Error);
        }
        agreement::agree(
            private,
            UnparsedPublicKey::new(self.curve, public),
            Error,
            |secret| Ok(Zeroizing::new(secret.to_vec())),
        )
    }

    fn extract_and_expand(
        &self,
        dh: &[u8],
        kem_context: &[u8],
    ) -> Result<Zeroizing<Vec<u8>>, Error> {
        let suite_id = self.kem_suite_id();
        let prk = self.labeled_extract(&suite_id, b"", b"eae_prk", dh);
        self.labeled_expand(
            &suite_id,
            &prk,
            b"shared_secret",
            kem_context,
            self.n_secret,
        )
    }

    fn key_schedule(
        &self,
        shared_secret: &[u8],
        info: &[u8],
        psk: Option<Psk<'_>>,
    ) -> Result<Context, Error> {
        let (mode, psk_key, psk_id) = match psk {
            Some(Psk { key, id }) if !key.is_empty() && !id.is_empty() => (MODE_PSK, key, id),
            Some(_) => return Err(Error),
            None => (MODE_BASE, &[][..], &[][..]),
        };
        let suite_id = self.hpke_suite_id();
        let psk_id_hash = self.labeled_extract(&suite_id, b"", b"psk_id_hash", psk_id);
        let info_hash = self.labeled_extract(&suite_id, b"", b"info_hash", info);
        let context = [&[mode][..], &psk_id_hash, &info_hash].concat();
        let secret = self.labeled_extract(&suite_id, shared_secret, b"secret", psk_key);
        let key = self.labeled_expand(&suite_id, &secret, b"key", &context, AEAD_KEY_LEN)?;
        let nonce = self.labeled_expand(&suite_id, &secret, b"base_nonce", &context, NONCE_LEN)?;
        let mut base_nonce = [0u8; NONCE_LEN];
        base_nonce.copy_from_slice(&nonce);
        Ok(Context { key, base_nonce })
    }

    fn aead(context: &Context) -> Result<LessSafeKey, Error> {
        Ok(LessSafeKey::new(UnboundKey::new(
            &AES_256_GCM,
            &context.key,
        )?))
    }

    fn seal(
        &self,
        ephemeral: PrivateKey,
        recipient: &[u8],
        info: &[u8],
        psk: Option<Psk<'_>>,
        aad: &[u8],
        plaintext: &[u8],
    ) -> Result<(Vec<u8>, Vec<u8>), Error> {
        let enc = ephemeral.compute_public_key()?.as_ref().to_vec();
        let dh = self.dh(&ephemeral, recipient)?;
        let shared_secret = self.extract_and_expand(&dh, &[enc.as_slice(), recipient].concat())?;
        let context = self.key_schedule(&shared_secret, info, psk)?;
        let mut ct = plaintext.to_vec();
        Self::aead(&context)?.seal_in_place_append_tag(
            Nonce::assume_unique_for_key(context.base_nonce),
            Aad::from(aad),
            &mut ct,
        )?;
        Ok((enc, ct))
    }

    fn open(
        &self,
        recipient: &PrivateKey,
        enc: &[u8],
        info: &[u8],
        psk: Option<Psk<'_>>,
        aad: &[u8],
        ciphertext: &[u8],
    ) -> Result<Vec<u8>, Error> {
        let dh = self.dh(recipient, enc)?;
        let recipient_public = recipient.compute_public_key()?;
        let kem_context = [enc, recipient_public.as_ref()].concat();
        let shared_secret = self.extract_and_expand(&dh, &kem_context)?;
        let context = self.key_schedule(&shared_secret, info, psk)?;
        let mut buffer = Zeroizing::new(ciphertext.to_vec());
        let len = Self::aead(&context)?
            .open_in_place(
                Nonce::assume_unique_for_key(context.base_nonce),
                Aad::from(aad),
                &mut buffer,
            )?
            .len();
        // A failed open drops (and so zeroes) the buffer: it may hold unauthenticated plaintext.
        let mut buffer = std::mem::take(&mut *buffer);
        buffer.truncate(len);
        Ok(buffer)
    }
}
