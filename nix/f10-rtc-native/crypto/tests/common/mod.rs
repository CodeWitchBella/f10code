#![allow(dead_code)]

use f10_rtc_crypto::hpke::{self, Psk};
use f10_rtc_crypto::{verify, Error, KemKey, SigningKey, PUBLIC_KEY_LEN, SIGNATURE_LEN};

pub fn unhex(text: &str) -> Vec<u8> {
    assert!(text.len().is_multiple_of(2), "odd hex length");
    (0..text.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&text[i..i + 2], 16).expect("hex"))
        .collect()
}

pub fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

pub fn fixture(name: &str) -> serde_json::Value {
    let path = format!("{}/tests/{name}", env!("CARGO_MANIFEST_DIR"));
    serde_json::from_str(&std::fs::read_to_string(path).expect("fixture")).expect("fixture json")
}

pub fn field(value: &serde_json::Value, key: &str) -> Vec<u8> {
    unhex(
        value[key]
            .as_str()
            .unwrap_or_else(|| panic!("missing {key}")),
    )
}

// Frame format of protocol.ts (`sealImpl`/`openImpl`): 0x01 ‖ enc ‖ HPKE(sig ‖ payload), where sig
// is ES384 over info ‖ 0x00 ‖ payload. protocol.ts owns it; this copy only proves compatibility.
const FRAME_SEALED: u8 = 0x01;

pub fn message_info(environment_id: &str, typ: &str) -> Vec<u8> {
    let direction = if typ.ends_with("offer") { "c2e" } else { "e2c" };
    format!("f10-rtc/v1\0{environment_id}\0{typ}\0{direction}").into_bytes()
}

pub fn seal_frame(
    sender: &SigningKey,
    recipient_kem: &[u8],
    info: &[u8],
    psk: Option<Psk<'_>>,
    payload: &[u8],
) -> Vec<u8> {
    let signature = sender.sign(&[info, &[0], payload].concat()).unwrap();
    let (enc, ct) = hpke::seal(
        recipient_kem,
        info,
        psk,
        &[&signature[..], payload].concat(),
    )
    .unwrap();
    [&[FRAME_SEALED][..], &enc, &ct].concat()
}

pub fn open_frame(
    recipient: &KemKey,
    signer: &[u8],
    info: &[u8],
    psk: Option<Psk<'_>>,
    frame: &[u8],
) -> Result<Vec<u8>, Error> {
    if frame.first() != Some(&FRAME_SEALED) || frame.len() <= 1 + PUBLIC_KEY_LEN + SIGNATURE_LEN {
        return Err(Error);
    }
    let (enc, ct) = frame[1..].split_at(PUBLIC_KEY_LEN);
    let plaintext = hpke::open(recipient, enc, info, psk, ct)?;
    let (signature, payload) = plaintext.split_at(SIGNATURE_LEN);
    if !verify(signer, &[info, &[0], payload].concat(), signature) {
        return Err(Error);
    }
    Ok(payload.to_vec())
}
