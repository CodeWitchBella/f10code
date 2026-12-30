//! A phone whose address leaves the host (Wi-Fi gone) moves its sends to its other address at once,
//! instead of sending on the dead pair until str0m's checks time out (~23 s, p1 §2.2).

mod common;

use std::net::IpAddr;
use std::process::Command;
use std::time::{Duration, Instant};

use common::answerer::*;
use common::*;
use f10_rtc_native::*;
use str0m::config::DtlsVersion;

const IN_NETNS: &str = "F10_TEST_IN_NETNS";
const TEST: &str = "address_leaving_the_phone_moves_the_session";

fn ip(args: &str) {
    let ok = Command::new("ip").args(args.split(' ')).status();
    assert!(ok.is_ok_and(|s| s.success()), "ip {args}");
}

/// Runs this test again alone under `unshare -rn` (dummy interfaces need a network namespace);
/// true when the caller is that run. Without user namespaces it prints SKIP, and
/// `F10_REQUIRE_REMOTE_TESTS=1` turns the skip into a failure.
fn in_netns() -> bool {
    if std::env::var_os(IN_NETNS).is_some() {
        return true;
    }
    let userns = Command::new("unshare")
        .args(["-rn", "ip", "link"])
        .output()
        .is_ok_and(|o| o.status.success());
    if !userns {
        assert!(
            std::env::var("F10_REQUIRE_REMOTE_TESTS").as_deref() != Ok("1"),
            "{TEST}: no `unshare -rn` and `ip`, and F10_REQUIRE_REMOTE_TESTS=1"
        );
        eprintln!("SKIP {TEST}: no `unshare -rn` and `ip` for a network namespace");
        return false;
    }
    let out = Command::new("unshare")
        .args(["-rn", "--"])
        .arg(std::env::current_exe().unwrap())
        .args(["--exact", TEST, "--nocapture", "--test-threads=1"])
        .env(IN_NETNS, "1")
        .output()
        .unwrap();
    let stdout = String::from_utf8_lossy(&out.stdout);
    eprintln!("{stdout}{}", String::from_utf8_lossy(&out.stderr));
    assert!(
        out.status.success(),
        "{TEST} failed in its network namespace"
    );
    assert!(stdout.contains("1 passed"), "{TEST} did not run");
    false
}

#[test]
fn address_leaving_the_phone_moves_the_session() {
    if !in_netns() {
        return;
    }
    ip("link set lo up");
    for (dev, addr) in [("wifi0", "10.98.0.1/24"), ("cell0", "10.97.0.1/24")] {
        ip(&format!("link add {dev} type dummy"));
        ip(&format!("addr add {addr} dev {dev}"));
        ip(&format!("link set {dev} up"));
    }
    let mut native = Native::without_loopback();
    // On loopback, which the shipped peer never gathers, so both its pairs lead here.
    let gateway: IpAddr = "127.0.0.1".parse().unwrap();
    let answerer = Answerer::start_on(
        &native.offer(),
        DtlsVersion::Dtls13,
        AnswerSetup::Passive,
        gateway,
    );
    assert_eq!(native.accept(&answerer.answer), F10_OK);
    native.expect(|e| *e == Ev::Open(F10_CHAN_RPC));
    let ((_, before), _) = native.wait_path();
    let dev = if before.starts_with("10.98.") {
        "wifi0"
    } else {
        assert!(before.starts_with("10.97."), "{before}");
        "cell0"
    };

    ip(&format!("link del {dev}"));
    let start = Instant::now();
    let after = loop {
        let ((_, local), _) = native.wait_path();
        if local != before {
            break local;
        }
        assert!(
            start.elapsed() < Duration::from_secs(5),
            "still on the dead pair {before}"
        );
        std::thread::sleep(Duration::from_millis(100));
    };
    eprintln!("moved from {before} to {after} after {:?}", start.elapsed());
    // The phone sends on the new pair at once. Its echo comes back only once the answerer, the
    // controlled side, gives up the old pair (~23 s plus SCTP backoff, ~32 s measured): that lag
    // is the other side's, as for the gateway.
    assert!(
        !native.seen.iter().any(|e| matches!(e, Ev::Failed(_))),
        "{:?}",
        native.seen
    );
}
