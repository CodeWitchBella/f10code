//! The crypto and network-fingerprint C ABI: what the Nitro module and its key vaults call.

use f10_rtc_crypto::hpke::{self, Psk};
use f10_rtc_crypto::{KemKey, SigningKey};
use f10_rtc_native::*;

fn generate() -> u32 {
    let mut slot = 0;
    assert_eq!(unsafe { f10_keys_generate(&mut slot) }, F10_OK);
    assert_ne!(slot, 0);
    slot
}

fn publics(slot: u32) -> ([u8; 97], [u8; 97]) {
    let (mut sig, mut kem) = ([0u8; 97], [0u8; 97]);
    assert_eq!(
        unsafe { f10_keys_public(slot, sig.as_mut_ptr(), kem.as_mut_ptr()) },
        F10_OK
    );
    (sig, kem)
}

fn take(b: F10Bytes) -> Vec<u8> {
    let v = unsafe { std::slice::from_raw_parts(b.ptr, b.len) }.to_vec();
    f10_bytes_free(b);
    v
}

fn empty() -> F10Bytes {
    F10Bytes {
        ptr: std::ptr::null_mut(),
        len: 0,
    }
}

fn sign(slot: u32, msg: &[u8]) -> Result<[u8; 96], i32> {
    let mut sig = [0u8; 96];
    match unsafe { f10_sign(slot, msg.as_ptr(), msg.len(), sig.as_mut_ptr()) } {
        F10_OK => Ok(sig),
        code => Err(code),
    }
}

fn verify(public: &[u8; 97], msg: &[u8], sig: &[u8; 96]) -> i32 {
    unsafe { f10_verify(public.as_ptr(), msg.as_ptr(), msg.len(), sig.as_ptr()) }
}

fn seal(
    kem: &[u8; 97],
    info: &[u8],
    psk: &[u8],
    psk_id: &[u8],
    pt: &[u8],
) -> Result<(Vec<u8>, Vec<u8>), i32> {
    let mut enc = [0u8; 97];
    let mut ct = empty();
    let code = unsafe {
        f10_hpke_seal(
            kem.as_ptr(),
            info.as_ptr(),
            info.len(),
            psk.as_ptr(),
            psk.len(),
            psk_id.as_ptr(),
            psk_id.len(),
            pt.as_ptr(),
            pt.len(),
            enc.as_mut_ptr(),
            &mut ct,
        )
    };
    if code != F10_OK {
        return Err(code);
    }
    Ok((enc.to_vec(), take(ct)))
}

fn open(
    slot: u32,
    enc: &[u8],
    info: &[u8],
    psk: &[u8],
    psk_id: &[u8],
    ct: &[u8],
) -> Result<Vec<u8>, i32> {
    let mut pt = empty();
    let code = unsafe {
        f10_hpke_open(
            slot,
            enc.as_ptr(),
            info.as_ptr(),
            info.len(),
            psk.as_ptr(),
            psk.len(),
            psk_id.as_ptr(),
            psk_id.len(),
            ct.as_ptr(),
            ct.len(),
            &mut pt,
        )
    };
    if code != F10_OK {
        return Err(code);
    }
    Ok(take(pt))
}

#[test]
fn signs_and_verifies_against_the_crypto_crate() {
    let slot = generate();
    let (sig_pub, _) = publics(slot);
    assert_eq!(sig_pub[0], 4);
    let sig = sign(slot, b"pair-answer").unwrap();
    assert_eq!(verify(&sig_pub, b"pair-answer", &sig), 1);
    assert!(f10_rtc_crypto::verify(&sig_pub, b"pair-answer", &sig));
    assert_eq!(verify(&sig_pub, b"pair-answeR", &sig), 0);
    let mut bad = sig;
    bad[5] ^= 1;
    assert_eq!(verify(&sig_pub, b"pair-answer", &bad), 0);
    // A signature by the crate verifies through the ABI.
    let other = SigningKey::generate().unwrap();
    let theirs = other.sign(b"m").unwrap();
    assert_eq!(verify(&other.public_key(), b"m", &theirs), 1);
    // Malformed public key: just 0.
    let mut compressed = other.public_key();
    compressed[0] = 2;
    assert_eq!(verify(&compressed, b"m", &theirs), 0);
    f10_keys_free(slot);
}

#[test]
fn hpke_in_both_modes_interoperates_with_the_crypto_crate() {
    let slot = generate();
    let (_, kem_pub) = publics(slot);
    // Base mode, sealed by the ABI, opened by the ABI.
    let (enc, ct) = seal(&kem_pub, b"info", b"", b"", b"hello").unwrap();
    assert_eq!(enc.len(), 97);
    assert_eq!(open(slot, &enc, b"info", b"", b"", &ct).unwrap(), b"hello");
    // PSK mode, sealed by the crate, opened by the ABI.
    let psk = f10_rtc_crypto::pairing_psk("ABCDEF123456");
    let (enc, ct) = hpke::seal(
        &kem_pub,
        b"pair",
        Some(Psk {
            key: psk.key.as_ref(),
            id: psk.id,
        }),
        b"secret",
    )
    .unwrap();
    assert_eq!(
        open(slot, &enc, b"pair", psk.key.as_ref(), psk.id, &ct).unwrap(),
        b"secret"
    );
    // Wrong PSK, info, ciphertext, or base mode: one opaque error.
    assert_eq!(
        open(slot, &enc, b"pair", &[1; 48], psk.id, &ct),
        Err(F10_ERR_CRYPTO)
    );
    assert_eq!(
        open(slot, &enc, b"pai", psk.key.as_ref(), psk.id, &ct),
        Err(F10_ERR_CRYPTO)
    );
    assert_eq!(
        open(slot, &enc, b"pair", b"", b"", &ct),
        Err(F10_ERR_CRYPTO)
    );
    let mut flipped = ct.clone();
    flipped[0] ^= 1;
    assert_eq!(
        open(slot, &enc, b"pair", psk.key.as_ref(), psk.id, &flipped),
        Err(F10_ERR_CRYPTO)
    );
    let mut off_curve = enc.clone();
    off_curve[60] ^= 1;
    assert_eq!(
        open(slot, &off_curve, b"pair", psk.key.as_ref(), psk.id, &ct),
        Err(F10_ERR_CRYPTO)
    );
    // Half a PSK is a caller bug.
    assert_eq!(
        seal(&kem_pub, b"i", b"k", b"", b"x").unwrap_err(),
        F10_ERR_INVALID
    );
    assert_eq!(
        open(slot, &enc, b"pair", b"", psk.id, &ct),
        Err(F10_ERR_INVALID)
    );
    // Sealed by the ABI to the crate's key, opened by the crate.
    let theirs = KemKey::generate().unwrap();
    let (enc, ct) = seal(&theirs.public_key().unwrap(), b"i", b"", b"", b"to them").unwrap();
    assert_eq!(
        hpke::open(&theirs, &enc, b"i", None, &ct).unwrap(),
        b"to them"
    );
    // A bad recipient key.
    let mut bad = kem_pub;
    bad[0] = 3;
    assert_eq!(
        seal(&bad, b"i", b"", b"", b"x").unwrap_err(),
        F10_ERR_CRYPTO
    );
    f10_keys_free(slot);
}

#[test]
fn the_vault_blob_restores_the_same_keys() {
    let slot = generate();
    let (sig_pub, kem_pub) = publics(slot);
    let mut blob = [0u8; F10_KEY_BLOB_LEN];
    assert_eq!(
        unsafe { f10_keys_export_blob(slot, blob.as_mut_ptr()) },
        F10_OK
    );
    assert_eq!(blob[0], 1);
    let (enc, ct) = seal(&kem_pub, b"i", b"", b"", b"for the restored key").unwrap();
    f10_keys_free(slot);
    // A freed slot is gone.
    assert_eq!(sign(slot, b"m").unwrap_err(), F10_ERR_NO_KEYS);
    let mut restored = 0;
    assert_eq!(
        unsafe { f10_keys_import_blob(blob.as_ptr(), blob.len(), &mut restored) },
        F10_OK
    );
    assert_ne!(restored, slot);
    assert_eq!(publics(restored), (sig_pub, kem_pub));
    assert_eq!(
        open(restored, &enc, b"i", b"", b"", &ct).unwrap(),
        b"for the restored key"
    );
    let sig = sign(restored, b"m").unwrap();
    assert_eq!(verify(&sig_pub, b"m", &sig), 1);
    // Another version, a short blob, or a zero scalar: refused.
    let mut other = blob;
    other[0] = 2;
    let mut s = 0;
    assert_eq!(
        unsafe { f10_keys_import_blob(other.as_ptr(), 97, &mut s) },
        F10_ERR_CRYPTO
    );
    assert_eq!(
        unsafe { f10_keys_import_blob(blob.as_ptr(), 96, &mut s) },
        F10_ERR_CRYPTO
    );
    let mut zero = [0u8; 97];
    zero[0] = 1;
    assert_eq!(
        unsafe { f10_keys_import_blob(zero.as_ptr(), 97, &mut s) },
        F10_ERR_CRYPTO
    );
    f10_keys_free(restored);
}

#[test]
fn null_pointers_are_refused_not_followed() {
    assert_eq!(
        unsafe { f10_keys_generate(std::ptr::null_mut()) },
        F10_ERR_INVALID
    );
    let slot = generate();
    assert_eq!(
        unsafe { f10_keys_public(slot, std::ptr::null_mut(), std::ptr::null_mut()) },
        F10_ERR_INVALID
    );
    assert_eq!(
        unsafe { f10_sign(slot, std::ptr::null(), 3, [0u8; 96].as_mut_ptr()) },
        F10_ERR_INVALID
    );
    assert_eq!(
        unsafe { f10_sign(slot, b"m".as_ptr(), 1, std::ptr::null_mut()) },
        F10_ERR_INVALID
    );
    assert_eq!(
        unsafe { f10_verify(std::ptr::null(), b"m".as_ptr(), 1, [0u8; 96].as_ptr()) },
        F10_ERR_INVALID
    );
    assert_eq!(
        unsafe { f10_net_fingerprint(std::ptr::null_mut()) },
        F10_ERR_INVALID
    );
    f10_bytes_free(empty());
    f10_keys_free(slot);
    f10_keys_free(slot);
    f10_keys_free(0);
}

#[test]
fn digests_match_the_standard_vectors() {
    let mut out = [0u8; 48];
    assert_eq!(
        unsafe { f10_digest(F10_DIGEST_SHA256, b"abc".as_ptr(), 3, out.as_mut_ptr()) },
        F10_OK
    );
    assert_eq!(
        hex(&out[..32]),
        "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    );
    assert_eq!(
        unsafe { f10_digest(F10_DIGEST_SHA384, b"abc".as_ptr(), 3, out.as_mut_ptr()) },
        F10_OK
    );
    assert_eq!(
        hex(&out),
        "cb00753f45a35e8bb5a03d699ac65007272c32ab0eded1631a8b605a43ff5bed8086072ba1e7cc2358baeca134c825a7"
    );
    assert_eq!(
        unsafe { f10_digest(3, b"abc".as_ptr(), 3, out.as_mut_ptr()) },
        F10_ERR_INVALID
    );
}

#[test]
fn the_network_fingerprint_is_stable_while_nothing_changes() {
    let (mut a, mut b) = ([0u8; 32], [0u8; 32]);
    assert_eq!(unsafe { f10_net_fingerprint(a.as_mut_ptr()) }, F10_OK);
    assert_eq!(unsafe { f10_net_fingerprint(b.as_mut_ptr()) }, F10_OK);
    assert_eq!(a, b);
    assert_ne!(a, [0u8; 32]);
}

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}
