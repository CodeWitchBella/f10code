//! The native peer (DTLS 1.3 only) against a str0m answerer with the gateway's config, in both DTLS
//! roles: it connects, a tampered fingerprint is refused, and a 1.2-only answerer is refused.

mod common;

use common::answerer::*;
use common::*;
use f10_rtc_native::*;
use std::time::{Duration, Instant};

use str0m::IceConnectionState;
use str0m::config::DtlsVersion;

fn connects(version: DtlsVersion, setup: AnswerSetup, expect_version: &str) {
    let mut native = Native::new();
    let answerer = Answerer::start(&native.offer(), version, setup);
    assert_eq!(
        setup_of(&answerer.answer),
        if setup == AnswerSetup::Active {
            "active"
        } else {
            "passive"
        }
    );
    assert_eq!(native.accept(&answerer.answer), F10_OK);
    native.expect(|e| *e == Ev::Open(F10_CHAN_RPC));
    let connected = answerer
        .expect(|e| matches!(e, AEv::Connected(_)), WAIT)
        .expect("answerer connected");
    assert_eq!(connected, AEv::Connected(expect_version.into()));
    assert_eq!(f10_peer_open_channel(native.handle, F10_CHAN_HTTP), F10_OK);
    native.expect(|e| *e == Ev::Open(F10_CHAN_HTTP));
    assert_eq!(f10_peer_open_channel(native.handle, F10_CHAN_AUTH), F10_OK);
    native.expect(|e| *e == Ev::Open(F10_CHAN_AUTH));
    assert_eq!(
        f10_peer_open_channel(native.handle, F10_CHAN_AUTH),
        F10_ERR_STATE
    );
    assert_eq!(
        answerer.expect(|e| *e == AEv::Open("f10-auth".into()), WAIT),
        Some(AEv::Open("f10-auth".into()))
    );
    for chan in [F10_CHAN_RPC, F10_CHAN_HTTP, F10_CHAN_AUTH] {
        assert_eq!(native.send(chan, true, b"ping"), F10_OK);
        native.expect(|e| {
            *e == Ev::Msg {
                chan,
                binary: true,
                data: b"ping".to_vec(),
            }
        });
    }
    // Text arrives UTF-8 decoded with U+FFFD for an invalid sequence, as in a browser.
    assert_eq!(native.send(F10_CHAN_RPC, false, b"a\xffb"), F10_OK);
    native.expect(|e| {
        *e == Ev::Msg {
            chan: F10_CHAN_RPC,
            binary: false,
            data: "a\u{FFFD}b".into(),
        }
    });
}

#[test]
fn dtls13_answerer_active() {
    connects(DtlsVersion::Dtls13, AnswerSetup::Active, "Some(DTLS1_3)");
}

#[test]
fn dtls13_answerer_passive() {
    connects(DtlsVersion::Dtls13, AnswerSetup::Passive, "Some(DTLS1_3)");
}

/// A 1.2-only peer never completes a handshake with the 1.3-only phone (r1 §2: each side would time
/// out after ~30 s). ICE connects, so it is DTLS that fails: nothing opens on either side within a
/// window far longer than a loopback 1.3 connect takes.
fn refuses_dtls12(setup: AnswerSetup) -> (Native, Answerer) {
    let mut native = Native::new();
    let answerer = Answerer::start(&native.offer(), DtlsVersion::Dtls12, setup);
    assert_eq!(native.accept(&answerer.answer), F10_OK);
    let events = answerer.collect(std::time::Duration::from_secs(3));
    assert!(
        events.iter().any(|e| matches!(
            e,
            AEv::Ice(IceConnectionState::Connected | IceConnectionState::Completed)
        )),
        "{setup:?}: ICE never connected: {events:?}"
    );
    assert!(
        !events
            .iter()
            .any(|e| matches!(e, AEv::Connected(_) | AEv::Open(_) | AEv::Data(..))),
        "{setup:?}: {events:?}"
    );
    (native, answerer)
}

fn refused_without_open(mut native: Native, setup: AnswerSetup) -> Vec<Ev> {
    let events = native.until_closed();
    assert!(
        !events
            .iter()
            .any(|e| matches!(e, Ev::Open(_) | Ev::Msg { .. })),
        "{setup:?}: {events:?}"
    );
    events
}

fn refused_closed(setup: AnswerSetup) {
    let (native, _answerer) = refuses_dtls12(setup);
    f10_peer_close(native.handle);
    refused_without_open(native, setup);
}

/// Both sides' dimpl gives up after ~30 s. The answerer reports a DTLS error; the phone fails on
/// its own handshake timeout, or on ICE when the answerer went quiet first.
fn refused_fails_dtls(setup: AnswerSetup) {
    let (mut native, answerer) = refuses_dtls12(setup);
    let error = answerer.expect(|e| matches!(e, AEv::Error(_)), Duration::from_secs(60));
    assert!(
        matches!(&error, Some(AEv::Error(e)) if e.starts_with("DTLS error")),
        "{setup:?}: {error:?}"
    );
    let deadline = Instant::now() + Duration::from_secs(30);
    while !native.seen.contains(&Ev::Closed) {
        let left = deadline
            .checked_duration_since(Instant::now())
            .expect("the phone did not give up");
        native.next(left);
    }
    let events = refused_without_open(native, setup);
    assert!(
        events.contains(&Ev::Failed(F10_FAIL_DTLS)) || events.contains(&Ev::Failed(F10_FAIL_ICE)),
        "{setup:?}: {events:?}"
    );
}

#[test]
fn dtls12_only_answerer_refused_active() {
    refused_closed(AnswerSetup::Active);
}

#[test]
fn dtls12_only_answerer_refused_passive() {
    refused_closed(AnswerSetup::Passive);
}

#[test]
#[ignore = "waits for dimpl's ~30 s handshake timeout"]
fn dtls12_only_answerer_fails_dtls_active() {
    refused_fails_dtls(AnswerSetup::Active);
}

#[test]
#[ignore = "waits for dimpl's ~30 s handshake timeout"]
fn dtls12_only_answerer_fails_dtls_passive() {
    refused_fails_dtls(AnswerSetup::Passive);
}

fn refuses_tampered(version: DtlsVersion, setup: AnswerSetup) {
    let mut native = Native::new();
    let answerer = Answerer::start(&native.offer(), version, setup);
    assert_eq!(native.accept(&tamper_fingerprint(&answerer.answer)), F10_OK);
    let events = native.until_closed();
    assert!(
        events.contains(&Ev::Failed(F10_FAIL_DTLS)),
        "{version:?} {setup:?}: {events:?}"
    );
    assert!(
        !events
            .iter()
            .any(|e| matches!(e, Ev::Open(_) | Ev::Msg { .. })),
        "{events:?}"
    );
    assert!(
        answerer
            .expect(
                |e| matches!(e, AEv::Open(_) | AEv::Data(..)),
                std::time::Duration::from_millis(300)
            )
            .is_none()
    );
}

#[test]
fn tampered_dtls13_phone_server() {
    refuses_tampered(DtlsVersion::Dtls13, AnswerSetup::Active);
}

#[test]
fn tampered_dtls13_phone_client() {
    refuses_tampered(DtlsVersion::Dtls13, AnswerSetup::Passive);
}
