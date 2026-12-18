//! Key slots: a device's P-384 signing and HPKE recipient keys live here, in process memory, behind
//! a u32 handle. Private scalars leave only as the vault blob, which the native embedder writes to
//! the platform key store and never hands to JS.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use f10_rtc_crypto::{KemKey, PUBLIC_KEY_LEN, SCALAR_LEN, SigningKey};
use zeroize::Zeroizing;

/// `version(1) ‖ signing scalar(48) ‖ KEM scalar(48)`.
pub const BLOB_LEN: usize = 1 + 2 * SCALAR_LEN;
const BLOB_VERSION: u8 = 1;
/// A leaked handle per JS object would need thousands of pairings; past this something is wrong.
const MAX_SLOTS: usize = 1024;

pub struct KeyPair {
    pub sig: SigningKey,
    pub kem: KemKey,
}

#[derive(Debug, PartialEq, Eq)]
pub enum KeyError {
    Crypto,
    Full,
}

impl From<f10_rtc_crypto::Error> for KeyError {
    fn from(_: f10_rtc_crypto::Error) -> Self {
        KeyError::Crypto
    }
}

impl KeyPair {
    pub fn generate() -> Result<Self, KeyError> {
        Ok(Self {
            sig: SigningKey::generate()?,
            kem: KemKey::generate()?,
        })
    }

    pub fn from_blob(blob: &[u8]) -> Result<Self, KeyError> {
        if blob.len() != BLOB_LEN || blob[0] != BLOB_VERSION {
            return Err(KeyError::Crypto);
        }
        Ok(Self {
            sig: SigningKey::from_scalar(&blob[1..1 + SCALAR_LEN])?,
            kem: KemKey::from_scalar(&blob[1 + SCALAR_LEN..])?,
        })
    }

    pub fn blob(&self) -> Result<Zeroizing<[u8; BLOB_LEN]>, KeyError> {
        let mut out = Zeroizing::new([0u8; BLOB_LEN]);
        out[0] = BLOB_VERSION;
        out[1..1 + SCALAR_LEN].copy_from_slice(self.sig.scalar()?.as_ref());
        out[1 + SCALAR_LEN..].copy_from_slice(self.kem.scalar()?.as_ref());
        Ok(out)
    }

    pub fn public_keys(&self) -> Result<([u8; PUBLIC_KEY_LEN], [u8; PUBLIC_KEY_LEN]), KeyError> {
        Ok((self.sig.public_key(), self.kem.public_key()?))
    }
}

fn slots() -> &'static Mutex<HashMap<u32, Arc<KeyPair>>> {
    static SLOTS: OnceLock<Mutex<HashMap<u32, Arc<KeyPair>>>> = OnceLock::new();
    SLOTS.get_or_init(Default::default)
}

static NEXT_SLOT: AtomicU32 = AtomicU32::new(1);

pub fn insert(keys: KeyPair) -> Result<u32, KeyError> {
    let mut slots = slots().lock().unwrap_or_else(|e| e.into_inner());
    if slots.len() >= MAX_SLOTS {
        return Err(KeyError::Full);
    }
    // Never 0, never a live slot, even after the counter wraps.
    let slot = loop {
        let slot = NEXT_SLOT.fetch_add(1, Ordering::Relaxed);
        if slot != 0 && !slots.contains_key(&slot) {
            break slot;
        }
    };
    slots.insert(slot, Arc::new(keys));
    Ok(slot)
}

pub fn get(slot: u32) -> Option<Arc<KeyPair>> {
    slots()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(&slot)
        .cloned()
}

/// The keys go once no operation holds them (aws-lc frees and cleanses its key memory).
pub fn remove(slot: u32) -> bool {
    slots()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(&slot)
        .is_some()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn blob_round_trips_to_the_same_public_keys() {
        let keys = KeyPair::generate().unwrap();
        let blob = keys.blob().unwrap();
        assert_eq!(blob[0], 1);
        let again = KeyPair::from_blob(blob.as_ref()).unwrap();
        assert_eq!(keys.public_keys().unwrap(), again.public_keys().unwrap());
    }

    #[test]
    fn refuses_other_blobs() {
        let blob = KeyPair::generate().unwrap().blob().unwrap();
        let mut other = *blob;
        other[0] = 2;
        assert!(KeyPair::from_blob(&other).is_err());
        assert!(KeyPair::from_blob(&blob[..BLOB_LEN - 1]).is_err());
        // A zero scalar is no key.
        let mut zero = [0u8; BLOB_LEN];
        zero[0] = 1;
        assert!(KeyPair::from_blob(&zero).is_err());
    }

    #[test]
    fn slots_are_distinct_and_freed() {
        let a = insert(KeyPair::generate().unwrap()).unwrap();
        let b = insert(KeyPair::generate().unwrap()).unwrap();
        assert_ne!(a, b);
        assert!(get(a).is_some());
        assert!(remove(a));
        assert!(get(a).is_none());
        assert!(!remove(a));
        assert!(remove(b));
    }
}
