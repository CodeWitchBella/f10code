//! Signaling crypto by key slot (design §2.3, §3.1). Private keys cross this ABI only as the vault
//! blob (`f10_keys_export_blob`/`f10_keys_import_blob`), which only the embedder's platform key
//! store may see.

use f10_rtc_crypto::hpke::{self, Psk};
use f10_rtc_crypto::{PUBLIC_KEY_LEN, SIGNATURE_LEN};
use zeroize::Zeroize;

use super::{F10_ERR_CRYPTO, F10_ERR_FULL, F10_ERR_INVALID, F10_ERR_NO_KEYS, F10_OK, bytes, guard};
use crate::keys::{self, BLOB_LEN, KeyError, KeyPair};
use crate::net::fingerprint;

pub const F10_KEY_BLOB_LEN: usize = 97;
pub const F10_PUBLIC_KEY_LEN: usize = 97;
pub const F10_SIGNATURE_LEN: usize = 96;
pub const F10_DIGEST_SHA256: u8 = 1;
pub const F10_DIGEST_SHA384: u8 = 2;

const _: () = {
    assert!(F10_KEY_BLOB_LEN == BLOB_LEN);
    assert!(F10_PUBLIC_KEY_LEN == PUBLIC_KEY_LEN && F10_SIGNATURE_LEN == SIGNATURE_LEN);
};

/// Bytes Rust allocated for the caller, freed (and zeroed) by `f10_bytes_free`.
#[repr(C)]
pub struct F10Bytes {
    pub ptr: *mut u8,
    pub len: usize,
}

fn key_code(e: KeyError) -> i32 {
    match e {
        KeyError::Crypto => F10_ERR_CRYPTO,
        KeyError::Full => F10_ERR_FULL,
    }
}

fn give(out: *mut F10Bytes, data: Vec<u8>) {
    let boxed = data.into_boxed_slice();
    let len = boxed.len();
    let ptr = Box::into_raw(boxed).cast::<u8>();
    // SAFETY: the caller checked `out` is non-null and writable.
    unsafe { *out = F10Bytes { ptr, len } };
}

/// # Safety
/// `out` must be valid for writing `N` bytes, or null (then `F10_ERR_INVALID`).
unsafe fn write_out<const N: usize>(out: *mut u8, data: &[u8; N]) -> i32 {
    if out.is_null() {
        return F10_ERR_INVALID;
    }
    // SAFETY: the caller promises `out` holds `N` bytes.
    unsafe { std::ptr::copy_nonoverlapping(data.as_ptr(), out, N) };
    F10_OK
}

/// Base mode with both empty, PSK mode with both non-empty.
fn psk<'a>(key: &'a [u8], id: &'a [u8]) -> Result<Option<Psk<'a>>, i32> {
    match (key.is_empty(), id.is_empty()) {
        (true, true) => Ok(None),
        (false, false) => Ok(Some(Psk { key, id })),
        _ => Err(F10_ERR_INVALID),
    }
}

/// Generates a signing and an HPKE key pair into a new slot of process memory.
///
/// # Safety
/// `slot` must be writable.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn f10_keys_generate(slot: *mut u32) -> i32 {
    guard(|| {
        if slot.is_null() {
            return F10_ERR_INVALID;
        }
        match KeyPair::generate().and_then(keys::insert) {
            // SAFETY: checked non-null; the caller provides a writable u32.
            Ok(s) => unsafe {
                *slot = s;
                F10_OK
            },
            Err(e) => key_code(e),
        }
    })
}

/// The slot's public keys, each an uncompressed P-384 point.
///
/// # Safety
/// `sig_pub` and `kem_pub` must each be writable for 97 bytes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn f10_keys_public(slot: u32, sig_pub: *mut u8, kem_pub: *mut u8) -> i32 {
    guard(|| {
        let Some(keys) = keys::get(slot) else {
            return F10_ERR_NO_KEYS;
        };
        match keys.public_keys() {
            Ok((sig, kem)) => {
                // SAFETY: forwarded caller promise.
                let code = unsafe { write_out(sig_pub, &sig) };
                if code != F10_OK {
                    return code;
                }
                // SAFETY: forwarded caller promise.
                unsafe { write_out(kem_pub, &kem) }
            }
            Err(e) => key_code(e),
        }
    })
}

/// The slot's private scalars as the 97-byte vault blob. For the platform key vault only: the
/// embedder writes it to the Keychain/Keystore-wrapped file and zeroes `out`; never pass it to JS.
///
/// # Safety
/// `out` must be writable for 97 bytes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn f10_keys_export_blob(slot: u32, out: *mut u8) -> i32 {
    guard(|| {
        let Some(keys) = keys::get(slot) else {
            return F10_ERR_NO_KEYS;
        };
        match keys.blob() {
            // SAFETY: forwarded caller promise.
            Ok(blob) => unsafe { write_out(out, &blob) },
            Err(e) => key_code(e),
        }
    })
}

/// Loads a vault blob into a new slot. A blob of another version or with an invalid scalar returns
/// `F10_ERR_CRYPTO`.
///
/// # Safety
/// `blob` must be valid for `len` bytes; `slot` must be writable.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn f10_keys_import_blob(blob: *const u8, len: usize, slot: *mut u32) -> i32 {
    guard(|| {
        // SAFETY: forwarded caller promise.
        let Some(blob) = (unsafe { bytes(blob, len) }) else {
            return F10_ERR_INVALID;
        };
        if slot.is_null() {
            return F10_ERR_INVALID;
        }
        match KeyPair::from_blob(blob).and_then(keys::insert) {
            // SAFETY: checked non-null; the caller provides a writable u32.
            Ok(s) => unsafe {
                *slot = s;
                F10_OK
            },
            Err(e) => key_code(e),
        }
    })
}

/// Drops the slot; an operation already running on it finishes first.
#[unsafe(no_mangle)]
pub extern "C" fn f10_keys_free(slot: u32) {
    guard(|| {
        keys::remove(slot);
        F10_OK
    });
}

/// ES384 over `msg`, IEEE P1363 (`r ‖ s`), as WebCrypto signs.
///
/// # Safety
/// `msg` must be valid for `len` bytes; `sig` writable for 96 bytes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn f10_sign(slot: u32, msg: *const u8, len: usize, sig: *mut u8) -> i32 {
    guard(|| {
        // SAFETY: forwarded caller promise.
        let Some(msg) = (unsafe { bytes(msg, len) }) else {
            return F10_ERR_INVALID;
        };
        let Some(keys) = keys::get(slot) else {
            return F10_ERR_NO_KEYS;
        };
        match keys.sig.sign(msg) {
            // SAFETY: forwarded caller promise.
            Ok(out) => unsafe { write_out(sig, &out) },
            Err(_) => F10_ERR_CRYPTO,
        }
    })
}

/// 1 when `sig` (P1363) is `pub_key`'s ES384 signature of `msg`, 0 when not (also for a malformed
/// key or signature).
///
/// # Safety
/// `pub_key` must be valid for 97 bytes, `msg` for `len`, `sig` for 96.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn f10_verify(
    pub_key: *const u8,
    msg: *const u8,
    len: usize,
    sig: *const u8,
) -> i32 {
    guard(|| {
        // SAFETY: forwarded caller promises.
        let (Some(pub_key), Some(msg), Some(sig)) = (unsafe {
            (
                bytes(pub_key, PUBLIC_KEY_LEN),
                bytes(msg, len),
                bytes(sig, SIGNATURE_LEN),
            )
        }) else {
            return F10_ERR_INVALID;
        };
        i32::from(f10_rtc_crypto::verify(pub_key, msg, sig))
    })
}

/// HPKE single-shot seal (DHKEM(P-384, HKDF-SHA384), HKDF-SHA384, AES-256-GCM, empty AAD) to
/// `kem_pub`: base mode when `psk` and `psk_id` are both empty, PSK mode when both are set.
/// Writes the 97-byte encapsulated key to `enc` and the ciphertext to `ct` (free it with
/// `f10_bytes_free`).
///
/// # Safety
/// `kem_pub` valid for 97 bytes; each `(ptr, len)` valid; `enc` writable for 97; `ct` writable.
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments)]
pub unsafe extern "C" fn f10_hpke_seal(
    kem_pub: *const u8,
    info: *const u8,
    info_len: usize,
    psk_key: *const u8,
    psk_len: usize,
    psk_id: *const u8,
    psk_id_len: usize,
    pt: *const u8,
    pt_len: usize,
    enc: *mut u8,
    ct: *mut F10Bytes,
) -> i32 {
    guard(|| {
        // SAFETY: forwarded caller promises.
        let (Some(kem_pub), Some(info), Some(psk_key), Some(psk_id), Some(pt)) = (unsafe {
            (
                bytes(kem_pub, PUBLIC_KEY_LEN),
                bytes(info, info_len),
                bytes(psk_key, psk_len),
                bytes(psk_id, psk_id_len),
                bytes(pt, pt_len),
            )
        }) else {
            return F10_ERR_INVALID;
        };
        if enc.is_null() || ct.is_null() {
            return F10_ERR_INVALID;
        }
        let psk = match psk(psk_key, psk_id) {
            Ok(psk) => psk,
            Err(code) => return code,
        };
        let Ok((sealed_enc, sealed)) = hpke::seal(kem_pub, info, psk, pt) else {
            return F10_ERR_CRYPTO;
        };
        let Ok(sealed_enc) = <[u8; PUBLIC_KEY_LEN]>::try_from(sealed_enc) else {
            return F10_ERR_CRYPTO;
        };
        // SAFETY: forwarded caller promise.
        unsafe { write_out(enc, &sealed_enc) };
        give(ct, sealed);
        F10_OK
    })
}

/// Opens an `f10_hpke_seal` (or `@hpke/core`) ciphertext with the slot's KEM key. Any failure
/// (wrong key, PSK, info, tampered bytes) is `F10_ERR_CRYPTO`. Free `pt` with `f10_bytes_free`.
///
/// # Safety
/// `enc` valid for 97 bytes; each `(ptr, len)` valid; `pt` writable.
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments)]
pub unsafe extern "C" fn f10_hpke_open(
    slot: u32,
    enc: *const u8,
    info: *const u8,
    info_len: usize,
    psk_key: *const u8,
    psk_len: usize,
    psk_id: *const u8,
    psk_id_len: usize,
    ct: *const u8,
    ct_len: usize,
    pt: *mut F10Bytes,
) -> i32 {
    guard(|| {
        // SAFETY: forwarded caller promises.
        let (Some(enc), Some(info), Some(psk_key), Some(psk_id), Some(ct)) = (unsafe {
            (
                bytes(enc, PUBLIC_KEY_LEN),
                bytes(info, info_len),
                bytes(psk_key, psk_len),
                bytes(psk_id, psk_id_len),
                bytes(ct, ct_len),
            )
        }) else {
            return F10_ERR_INVALID;
        };
        if pt.is_null() {
            return F10_ERR_INVALID;
        }
        let psk = match psk(psk_key, psk_id) {
            Ok(psk) => psk,
            Err(code) => return code,
        };
        let Some(keys) = keys::get(slot) else {
            return F10_ERR_NO_KEYS;
        };
        match hpke::open(&keys.kem, enc, info, psk, ct) {
            Ok(opened) => {
                give(pt, opened);
                F10_OK
            }
            Err(_) => F10_ERR_CRYPTO,
        }
    })
}

/// Zeroes and frees bytes Rust returned. A zeroed `F10Bytes` is fine.
#[unsafe(no_mangle)]
pub extern "C" fn f10_bytes_free(b: F10Bytes) {
    guard(|| {
        if !b.ptr.is_null() {
            // SAFETY: `ptr`/`len` came from `give`, which leaked a boxed slice of exactly `len`.
            let mut boxed =
                unsafe { Box::from_raw(std::ptr::slice_from_raw_parts_mut(b.ptr, b.len)) };
            boxed.zeroize();
        }
        F10_OK
    });
}

/// SHA-256 (`alg` 1, 32 bytes out) or SHA-384 (2, 48 bytes) of `data`.
///
/// # Safety
/// `data` must be valid for `len` bytes; `out` writable for the digest's length.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn f10_digest(alg: u8, data: *const u8, len: usize, out: *mut u8) -> i32 {
    guard(|| {
        use aws_lc_rs::digest::{SHA256, SHA384, digest};
        let algorithm = match alg {
            F10_DIGEST_SHA256 => &SHA256,
            F10_DIGEST_SHA384 => &SHA384,
            _ => return F10_ERR_INVALID,
        };
        // SAFETY: forwarded caller promise.
        let Some(data) = (unsafe { bytes(data, len) }) else {
            return F10_ERR_INVALID;
        };
        if out.is_null() {
            return F10_ERR_INVALID;
        }
        let d = digest(algorithm, data);
        // SAFETY: the caller promises `out` holds the digest's length.
        unsafe { std::ptr::copy_nonoverlapping(d.as_ref().as_ptr(), out, d.as_ref().len()) };
        F10_OK
    })
}

/// SHA-256 of the sorted addresses this device could gather host candidates on (the same filter,
/// uncapped). Equal values mean no network change worth a re-dial.
///
/// # Safety
/// `out` must be writable for 32 bytes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn f10_net_fingerprint(out: *mut u8) -> i32 {
    guard(|| match fingerprint::fingerprint() {
        // SAFETY: forwarded caller promise.
        Ok(fp) => unsafe { write_out(out, &fp) },
        Err(_) => super::F10_ERR_IO,
    })
}
