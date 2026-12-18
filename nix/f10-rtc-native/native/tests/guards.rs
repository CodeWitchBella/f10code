//! Source guards. str0m verifies the DTLS certificate against the answer's fingerprint unless told
//! not to; nothing in this crate may name that switch. (Spelled in two parts so this file passes.)
//! Only this crate's sources are scanned; a dependency bump is reviewed by hand.

use std::path::Path;

fn sources(dir: &Path, out: &mut Vec<(String, String)>) {
    for entry in std::fs::read_dir(dir).unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() {
            sources(&path, out);
        } else if path.extension().is_some_and(|e| e == "rs" || e == "toml") {
            out.push((
                path.display().to_string(),
                std::fs::read_to_string(&path).unwrap(),
            ));
        }
    }
}

#[test]
fn fingerprint_verification_is_never_switched_off() {
    let forbidden = concat!("set_fingerprint", "_verification");
    let root = Path::new(env!("CARGO_MANIFEST_DIR"));
    let mut files = Vec::new();
    for dir in ["src", "tests"] {
        sources(&root.join(dir), &mut files);
    }
    assert!(files.len() > 5);
    let hits: Vec<_> = files
        .iter()
        .filter(|(_, text)| text.contains(forbidden))
        .map(|(p, _)| p)
        .collect();
    assert!(hits.is_empty(), "{forbidden} in {hits:?}");
}
