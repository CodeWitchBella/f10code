//! Source guards. str0m verifies the DTLS certificate against the answer's fingerprint unless told
//! not to; nothing here or in core may name that switch. (Spelled in two parts so this file passes.)
//! The DTLS 1.3 and constructor grep lives in nix/flake.nix. A dependency bump is reviewed by hand.

use std::path::Path;

fn sources(dirs: &[&str]) -> Vec<(String, String)> {
    fn walk(dir: &Path, out: &mut Vec<(String, String)>) {
        for entry in std::fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                walk(&path, out);
            } else if path.extension().is_some_and(|e| e == "rs" || e == "toml") {
                out.push((
                    path.display().to_string(),
                    std::fs::read_to_string(&path).unwrap(),
                ));
            }
        }
    }
    let root = Path::new(env!("CARGO_MANIFEST_DIR"));
    let mut files = Vec::new();
    for dir in dirs {
        walk(&root.join(dir), &mut files);
    }
    assert!(files.len() > 5);
    files
}

fn hits(dirs: &[&str], forbidden: &[&str]) -> Vec<String> {
    sources(dirs)
        .into_iter()
        .flat_map(|(p, text)| {
            forbidden
                .iter()
                .filter(|f| text.contains(*f))
                .map(|f| format!("{f} in {p}"))
                .collect::<Vec<_>>()
        })
        .collect()
}

#[test]
fn fingerprint_verification_is_never_switched_off() {
    let forbidden = [concat!("set_fingerprint", "_verification")];
    let found = hits(&["src", "tests", "../core/src"], &forbidden);
    assert!(found.is_empty(), "{found:?}");
}

/// The bridge sees secrets and paths, the peer sees addresses: nothing here or in core prints or
/// logs. (str0m's `tracing` stays silent without a subscriber, and nothing here installs one.)
#[test]
fn nothing_prints_or_logs() {
    let forbidden = [
        concat!("print", "ln!"),
        concat!("eprint", "!"),
        concat!("print", "!("),
        concat!("dbg", "!"),
        concat!("log", "::"),
        concat!("tracing", "::"),
        concat!("tracing_", "subscriber"),
    ];
    let found = hits(&["src", "../core/src"], &forbidden);
    assert!(found.is_empty(), "{found:?}");
}
