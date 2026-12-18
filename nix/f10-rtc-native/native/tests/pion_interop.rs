//! The native peer against the Pion sidecar (nix/f10-rtc-peer), the production answerer. DTLS
//! `Auto` negotiates 1.2 with it (pion/dtls v3 is 1.2-only). Set F10_RTC_PEER to the sidecar binary.

mod common;

use std::time::{Duration, Instant};

use common::sidecar::*;
use common::*;
use f10_rtc_native::*;

fn connect(setup: AnswerSetup) -> Option<(Native, Sidecar)> {
    let mut sidecar = Sidecar::spawn(&sidecar::binary()?);
    let mut native = Native::new();
    let offer = native.offer();
    assert_eq!(setup_of(&offer), "actpass");
    let answer = sidecar.answer(&offer, setup);
    assert_eq!(
        setup_of(&answer),
        if setup == AnswerSetup::Active {
            "active"
        } else {
            "passive"
        }
    );
    assert_eq!(native.accept(&answer), F10_OK);
    native.expect(|e| *e == Ev::Open(F10_CHAN_RPC));
    assert_eq!(sidecar.expect(WAIT).t, T_OPEN);
    // "http" is opened in-band once "rpc" is up; the sidecar adopts it by label.
    assert_eq!(f10_peer_open_channel(native.handle, F10_CHAN_HTTP), F10_OK);
    native.expect(|e| *e == Ev::Open(F10_CHAN_HTTP));
    let open = sidecar.expect(WAIT);
    assert_eq!((open.t, open.ch), (T_OPEN, F10_CHAN_HTTP));
    Some((native, sidecar))
}

/// Pion gets the offer without candidates, as when the phone's host addresses are behind a NAT the
/// environment can't reach (the emulator), so it learns the phone's address only from the phone's
/// checks: ICE starts only if the phone read the candidates in Pion's untrimmed answer.
#[test]
fn connects_when_pion_cannot_reach_the_offered_candidates() {
    let Some(path) = sidecar::binary() else {
        return;
    };
    let mut sidecar = Sidecar::spawn(&path);
    let mut native = Native::new();
    let offer: String = native
        .offer()
        .split_inclusive('\n')
        .filter(|l| !l.starts_with("a=candidate:"))
        .collect();
    let answer = sidecar.answer(&offer, AnswerSetup::Active);
    // Pion writes `ufrag` before `generation`; str0m 0.26 parses only the other order.
    assert!(
        answer.lines().any(|l| l.starts_with("a=candidate:")
            && l.contains(" ufrag ")
            && l.contains(" generation ")),
        "{answer}"
    );
    assert_eq!(native.accept(&answer), F10_OK);
    native.expect(|e| *e == Ev::Open(F10_CHAN_RPC));
    assert_eq!(sidecar.expect(WAIT).t, T_OPEN);
}

fn round_trip(native: &mut Native, sidecar: &mut Sidecar) {
    for chan in [F10_CHAN_RPC, F10_CHAN_HTTP] {
        assert_eq!(native.send(chan, false, b"hello"), F10_OK);
        let f = sidecar.expect(WAIT);
        assert_eq!(
            (f.t, f.ch, f.payload.as_slice()),
            (T_MSG_STR, chan, &b"hello"[..])
        );
        assert_eq!(native.send(chan, true, &[0, 1, 2]), F10_OK);
        let f = sidecar.expect(WAIT);
        assert_eq!(
            (f.t, f.ch, f.payload.as_slice()),
            (T_MSG_BIN, chan, &[0u8, 1, 2][..])
        );
        sidecar.write(T_SEND_STR, chan, b"back");
        native.expect(|e| {
            *e == Ev::Msg {
                chan,
                binary: false,
                data: b"back".to_vec(),
            }
        });
        sidecar.write(T_SEND_BIN, chan, &[9, 8]);
        native.expect(|e| {
            *e == Ev::Msg {
                chan,
                binary: true,
                data: vec![9, 8],
            }
        });
        // Pion sends empty messages as RFC 8831 says (PPID 56/57, one 0 byte); they arrive empty.
        for (t, binary) in [(T_SEND_STR, false), (T_SEND_BIN, true)] {
            sidecar.write(t, chan, b"");
            native.expect(|e| {
                *e == Ev::Msg {
                    chan,
                    binary,
                    data: Vec::new(),
                }
            });
        }
    }
}

#[test]
fn connects_with_pion_answering_active() {
    let Some((mut native, mut sidecar)) = connect(AnswerSetup::Active) else {
        return;
    };
    round_trip(&mut native, &mut sidecar);
    assert_eq!(f10_peer_close(native.handle), F10_OK);
    let events = native.until_closed();
    assert!(
        !events.iter().any(|e| matches!(e, Ev::Failed(_))),
        "{events:?}"
    );
    let tail: Vec<_> = events.iter().rev().take(3).cloned().collect();
    assert_eq!(tail[0], Ev::Closed);
    assert!(
        tail[1..].contains(&Ev::ChanClosed(F10_CHAN_RPC))
            && tail[1..].contains(&Ev::ChanClosed(F10_CHAN_HTTP))
    );
    // The sidecar sees the DTLS close_notify / SCTP shutdown and ends the peer.
    let deadline = Instant::now() + WAIT;
    loop {
        let f = sidecar.expect(deadline - Instant::now());
        if f.t == T_CLOSED && f.ch == 0 {
            break;
        }
    }
    assert_eq!(native.send(F10_CHAN_RPC, false, b"late"), F10_ERR_CLOSED);
}

#[test]
fn connects_with_pion_answering_passive() {
    let Some((mut native, mut sidecar)) = connect(AnswerSetup::Passive) else {
        return;
    };
    round_trip(&mut native, &mut sidecar);
}

#[test]
fn moves_64_mib_each_way_in_64_kib_messages() {
    let Some((mut native, mut sidecar)) = connect(AnswerSetup::Active) else {
        return;
    };
    const TOTAL: usize = 64 * 1024 * 1024;
    const PART: usize = 64 * 1024;
    // Like JS: pause above 1 MiB buffered, resume on BufferedLow at 256 KiB.
    const PAUSE: u64 = 1024 * 1024;
    const LOW: u64 = 256 * 1024;
    let part = vec![b'x'; PART];
    assert_eq!(
        f10_peer_set_low_threshold(native.handle, F10_CHAN_RPC, LOW),
        F10_OK
    );
    native.count_messages(true);
    let start = Instant::now();
    let mut pauses = 0;
    for _ in 0..TOTAL / PART {
        sidecar.write(T_SEND_BIN, F10_CHAN_RPC, &part);
        let before = native.buffered(F10_CHAN_RPC);
        assert_eq!(native.send(F10_CHAN_RPC, true, &part), F10_OK);
        assert!(native.buffered(F10_CHAN_RPC) <= before + PART as u64);
        if native.buffered(F10_CHAN_RPC) > PAUSE {
            pauses += 1;
            // A dip below LOW while still sending fires too; that event may be the one seen here.
            while native.buffered(F10_CHAN_RPC) > PAUSE {
                native.expect(|e| *e == Ev::Low(F10_CHAN_RPC));
            }
        }
    }
    assert!(pauses > 0);
    let mut got = 0usize;
    let deadline = Instant::now() + Duration::from_secs(120);
    while got < TOTAL {
        let f = sidecar.expect(deadline - Instant::now());
        assert_eq!((f.t, f.ch), (T_MSG_BIN, F10_CHAN_RPC));
        assert_eq!(f.payload.len(), PART);
        got += f.payload.len();
    }
    while native.counted().0 < TOTAL as u64 {
        assert!(
            Instant::now() < deadline,
            "native received {:?}",
            native.counted()
        );
        std::thread::sleep(Duration::from_millis(5));
    }
    assert_eq!(native.counted(), (TOTAL as u64, (TOTAL / PART) as u64));
    let deadline = Instant::now() + WAIT;
    while native.buffered(F10_CHAN_RPC) != 0 {
        assert!(Instant::now() < deadline, "buffered never drained");
        std::thread::sleep(Duration::from_millis(5));
    }
    eprintln!(
        "64 MiB each way (concurrently) in {} ms",
        start.elapsed().as_millis()
    );
}

#[test]
fn carries_256_kib_messages_and_refuses_larger_locally() {
    let Some((mut native, mut sidecar)) = connect(AnswerSetup::Active) else {
        return;
    };
    let max = vec![7u8; 256 * 1024];
    assert_eq!(native.send(F10_CHAN_HTTP, true, &max), F10_OK);
    let f = sidecar.expect(WAIT);
    assert_eq!(
        (f.t, f.ch, f.payload.len()),
        (T_MSG_BIN, F10_CHAN_HTTP, max.len())
    );
    let over = vec![7u8; 256 * 1024 + 1];
    assert_eq!(native.send(F10_CHAN_HTTP, true, &over), F10_ERR_TOO_BIG);
    sidecar.write(T_SEND_BIN, F10_CHAN_RPC, &max);
    native.expect(|e| matches!(e, Ev::Msg { chan: 1, data, .. } if data.len() == max.len()));
    // Still usable afterwards.
    round_trip(&mut native, &mut sidecar);
}

fn refuses_tampered_answer(setup: AnswerSetup) {
    let Some(path) = sidecar::binary() else {
        return;
    };
    let mut sidecar = Sidecar::spawn(&path);
    let mut native = Native::new();
    let answer = sidecar.answer(&native.offer(), setup);
    assert_eq!(native.accept(&tamper_fingerprint(&answer)), F10_OK);
    let events = native.until_closed();
    assert!(events.contains(&Ev::Failed(F10_FAIL_DTLS)), "{events:?}");
    assert!(
        !events
            .iter()
            .any(|e| matches!(e, Ev::Open(_) | Ev::Msg { .. })),
        "{events:?}"
    );
    // Pion never sees a channel either.
    while let Some(f) = sidecar.next(Duration::from_millis(500)) {
        assert_ne!(f.t, T_OPEN);
    }
}

#[test]
fn refuses_a_tampered_fingerprint_as_dtls_server() {
    refuses_tampered_answer(AnswerSetup::Active);
}

#[test]
fn refuses_a_tampered_fingerprint_as_dtls_client() {
    refuses_tampered_answer(AnswerSetup::Passive);
}

#[test]
fn refuses_a_sha1_only_answer_before_str0m() {
    let Some(path) = sidecar::binary() else {
        return;
    };
    let mut sidecar = Sidecar::spawn(&path);
    let mut native = Native::new();
    let answer = sidecar.answer(&native.offer(), AnswerSetup::Active);
    let sha1 = answer
        .lines()
        .map(|l| {
            if l.starts_with("a=fingerprint:") {
                "a=fingerprint:sha-1 00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33"
            } else {
                l
            }
        })
        .collect::<Vec<_>>()
        .join("\r\n");
    assert_eq!(native.accept(&sha1), F10_ERR_ANSWER);
    let events = native.until_closed();
    assert!(events.contains(&Ev::Failed(F10_FAIL_ANSWER)), "{events:?}");
    assert!(!events.iter().any(|e| matches!(e, Ev::Open(_))));
}
