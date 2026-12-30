//! `f10-release-sign` from the outside, as the release workflow and a person with the keys use it.

use std::fs;
use std::io::Write as _;
use std::os::unix::fs::PermissionsExt as _;
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::{SystemTime, UNIX_EPOCH};

fn run(dir: &Path, args: &[&str], key: &str) -> (bool, String) {
    let mut child = Command::new(env!("CARGO_BIN_EXE_f10-release-sign"))
        .args(args)
        .current_dir(dir)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    // It may refuse before it reads the key.
    let _ = child.stdin.take().unwrap().write_all(key.as_bytes());
    let output = child.wait_with_output().unwrap();
    let text = [output.stdout, output.stderr].concat();
    (output.status.success(), String::from_utf8(text).unwrap())
}

#[test]
fn keys_sign_what_a_gateway_accepts_and_nothing_else() {
    let dir = std::env::temp_dir().join(format!("f10-release-sign-{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    let (ok, text) = run(&dir, &["keygen", "--out", "keys", "ci", "backup"], "");
    assert!(ok, "{text}");
    let mode = |path: &str| fs::metadata(dir.join(path)).unwrap().permissions().mode() & 0o777;
    assert_eq!(
        [mode("keys"), mode("keys/ci.key"), mode("keys/backup.key")],
        [0o700, 0o600, 0o600]
    );
    assert!(!run(&dir, &["keygen", "--out", "keys", "ci"], "").0);
    let ci = fs::read_to_string(dir.join("keys/ci.key")).unwrap();
    let backup = fs::read_to_string(dir.join("keys/backup.key")).unwrap();
    let keys = ["--keys", "keys/release-keys.txt"];
    let check = |key: &str| run(&dir, &["check", keys[0], keys[1]], key);
    assert_eq!(check(&ci), (true, "ci\n".into()));
    assert_eq!(check(&format!("{backup}\n")), (true, "backup\n".into()));
    assert!(!check("AAAA").0);

    let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap();
    let seq = now.as_secs();
    let files = ["x86_64", "aarch64"]
        .map(|arch| format!("{arch}-unknown-linux-musl:{}:1000", "ab".repeat(32)));
    let call = |command: &str, seq: u64, files: &[&str], extra: &[&str], key: &str| {
        let seq = seq.to_string();
        let mut args = vec![command, keys[0], keys[1], "--seq", &seq];
        args.extend(["--version", "0.2.0-f10.1"]);
        for file in files {
            args.extend(["--file", file]);
        }
        args.extend(extra);
        run(&dir, &args, key)
    };
    let both = [files[0].as_str(), files[1].as_str()];
    fs::create_dir(dir.join("out")).unwrap();
    let out = ["--out", "out"];
    // Nothing is written for a release that would be refused or that locks later ones out.
    assert!(!call("sign", seq + 2 * 86400, &both, &out, &ci).0);
    let after = (seq + 1).to_string();
    assert!(
        !call(
            "sign",
            seq,
            &both,
            &["--out", "out", "--after", &after],
            &ci
        )
        .0
    );
    assert!(!call("sign", seq, &["x86_64-unknown-linux-musl:AB:1"], &out, &ci).0);
    assert!(!call("sign", seq, &[], &out, &ci).0);
    assert_eq!(fs::read_dir(dir.join("out")).unwrap().count(), 0);

    let (ok, text) = call("sign", seq, &both, &out, &ci);
    assert!(ok && text == "signed 0.2.0-f10.1 with ci\n", "{text}");
    let verify = |seq, files: &[&str]| call("verify", seq, files, &["--dir", "out"], "").0;
    assert!(verify(seq, &both));
    assert!(!verify(seq + 1, &both));
    assert!(!verify(seq, &[&files[0].replace(":1000", ":1001")]));
    // Never over an existing release.
    assert!(!call("sign", seq, &both, &out, &ci).0);
    let mut signature = fs::read(dir.join("out/gateway-release.json.sig")).unwrap();
    signature[100] ^= 1;
    fs::write(dir.join("out/gateway-release.json.sig"), signature).unwrap();
    assert!(!verify(seq, &both));
    let _ = fs::remove_dir_all(&dir);
}
