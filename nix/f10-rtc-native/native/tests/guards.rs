//! Source guards. str0m verifies the DTLS certificate against the answer's fingerprint unless told
//! not to, and speaks DTLS 1.3 only through `f10_rtc_core::{f10_rtc_config, build}`. nix/flake.nix
//! runs the same grep and clippy.toml bans the setters; this copy also runs under a plain `cargo test`.
//! (Forbidden names are spelled in parts so this file passes.) A dependency bump is reviewed by hand.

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

fn shipped(dirs: &[&str]) -> Vec<(String, String)> {
    let root = Path::new(env!("CARGO_MANIFEST_DIR"));
    let mut files = Vec::new();
    for dir in dirs {
        sources(&root.join(dir), &mut files);
    }
    assert!(files.len() > 5);
    files
}

fn hits(dirs: &[&str], forbidden: &[&str]) -> Vec<String> {
    find(shipped(dirs), forbidden)
}

fn find(files: Vec<(String, String)>, forbidden: &[&str]) -> Vec<String> {
    files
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
    let found = hits(
        &["src", "tests", "../core/src", "../crypto/src"],
        &forbidden,
    );
    assert!(found.is_empty(), "{found:?}");
}

/// Shipped sources only: the downgrade tests build a 1.2 answerer on purpose.
#[test]
fn dtls13_only_and_no_test_exports() {
    let forbidden = [
        concat!("DtlsVersion::", "Dtls12"),
        concat!("DtlsVersion::", "Auto"),
        concat!("DtlsVersion::", "default()"),
        concat!("RtcConfig::", "default"),
        concat!("RtcConfig as ", "Default"),
        concat!("_internal_test", "_exports"),
        concat!("dangerously_set", "_rng_seed"),
    ];
    let found = hits(&["src", "../core/src", "../crypto/src"], &forbidden);
    assert!(found.is_empty(), "{found:?}");
}

/// Only core/src/config.rs configures or builds an `Rtc`, and nothing shipped lifts clippy.toml's
/// bans. This also covers code clippy never sees on the host (`cfg(target_os = "android")`).
#[test]
fn rtc_built_only_in_core_config() {
    const FORBID: &str = concat!("#![forbid(clippy::", "disallowed_methods)]");
    let forbidden = [
        concat!("Rtc::", "new"),
        concat!("Rtc::", "builder"),
        concat!("RtcConfig::", "new"),
        concat!("RtcConfig::", "build"),
        concat!("set_dtls", "_version"),
        concat!("set_crypto", "_provider"),
        concat!("disallowed", "_methods"),
        concat!("clippy::", "all"),
        concat!("clippy::", "style"),
        concat!("allow(", "warnings"),
    ];
    let mut files = shipped(&["src", "../core/src", "../crypto/src"]);
    files.retain(|(p, _)| !p.ends_with("core/src/config.rs"));
    for (p, text) in &mut files {
        if p.ends_with("native/src/lib.rs") {
            assert!(text.contains(FORBID), "{p} lost its forbid");
            *text = text.replace(FORBID, "");
        }
    }
    // `RtcConfig::build(self, now)` as a method call: the only `.build(` with arguments.
    let mut found: Vec<String> = files
        .iter()
        .filter(|(_, text)| {
            text.match_indices(".build(")
                .any(|(i, m)| !text[i + m.len()..].starts_with(')'))
        })
        .map(|(p, _)| format!(".build(..) in {p}"))
        .collect();
    found.extend(find(files, &forbidden));
    assert!(found.is_empty(), "{found:?}");
}

/// Canary: an unfulfilled `expect` fails clippy -D warnings, so this proves clippy.toml's str0m
/// bans reach this crate (a nested clippy.toml that dropped them would replace the workspace one).
#[test]
#[expect(
    clippy::disallowed_methods,
    reason = "canary: proves clippy.toml's str0m bans apply to this crate"
)]
fn clippy_bans_apply_here() {
    let _ = str0m::Rtc::new;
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
