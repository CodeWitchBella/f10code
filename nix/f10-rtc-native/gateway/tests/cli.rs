//! The built binary, as packaging and the release smoke step call it.

use std::process::Command;

fn gateway(args: &[&str]) -> std::process::Output {
    Command::new(env!("CARGO_BIN_EXE_f10-gateway"))
        .args(args)
        .output()
        .unwrap()
}

#[test]
fn version_names_the_link_protocol() {
    let out = gateway(&["--version"]);
    assert!(out.status.success());
    let text = String::from_utf8(out.stdout).unwrap();
    assert!(text.starts_with("f10-gateway "), "{text}");
    assert!(text.contains("link protocol 2-2"), "{text}");
    // So the release smoke step and Node can tell a dev build (`run --dev`) without probing it.
    assert_eq!(text.contains("+dev"), cfg!(feature = "dev"), "{text}");
}

/// `--dev` drops the fence: a release build must not know the flag.
#[cfg(not(feature = "dev"))]
#[test]
fn release_refuses_run_dev() {
    let out = gateway(&[
        "run",
        "--dev",
        "--link-fd",
        "8",
        "--state",
        "s",
        "--node-state",
        "n",
        "--",
        "true",
    ]);
    assert_eq!(out.status.code(), Some(2));
    let text = String::from_utf8(out.stderr).unwrap();
    assert!(text.contains("unknown flag --dev"), "{text}");
}
