//! The exact buffered amount over a real association: a send is counted before `f10_peer_send`
//! returns, the amount drains to 0 with one `BufferedLow`, and more than 16 MiB queued in front of
//! str0m fails the peer. The answerer is paused so nothing is acknowledged while counting.

mod common;

use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};

use common::answerer::*;
use common::*;
use f10_rtc_native::*;
use str0m::config::DtlsVersion;

fn connected() -> (Native, Answerer) {
    let mut native = Native::new();
    let answerer = Answerer::start(&native.offer(), DtlsVersion::Dtls13, AnswerSetup::Active);
    assert_eq!(native.accept(&answerer.answer), F10_OK);
    native.expect(|e| *e == Ev::Open(F10_CHAN_RPC));
    (native, answerer)
}

#[test]
fn counts_each_send_synchronously_and_drains_to_zero() {
    let (mut native, answerer) = connected();
    assert_eq!(native.buffered(F10_CHAN_RPC), 0);
    assert_eq!(f10_peer_buffered(native.handle, 9), 0);
    assert_eq!(f10_peer_buffered(u64::MAX, F10_CHAN_RPC), 0);
    assert_eq!(
        f10_peer_set_low_threshold(native.handle, 9, 0),
        F10_ERR_INVALID
    );
    assert_eq!(
        f10_peer_set_low_threshold(native.handle, F10_CHAN_RPC, 1024 * 1024),
        F10_OK
    );
    answerer.paused.store(true, Ordering::Relaxed);
    // Past str0m's 2 MiB buffer, so the overflow queue is counted too.
    const PART: usize = 64 * 1024;
    let part = vec![1u8; PART];
    let mut total = 0u64;
    for _ in 0..48 {
        assert_eq!(native.send(F10_CHAN_RPC, true, &part), F10_OK);
        total += PART as u64;
        assert_eq!(native.buffered(F10_CHAN_RPC), total);
    }
    // An empty message is refused and counts nothing.
    assert_eq!(native.send(F10_CHAN_RPC, false, b""), F10_ERR_INVALID);
    assert_eq!(native.buffered(F10_CHAN_RPC), total);
    std::thread::sleep(Duration::from_millis(300));
    assert_eq!(native.buffered(F10_CHAN_RPC), total, "nothing acknowledged");
    assert!(!native.seen.iter().any(|e| matches!(e, Ev::Low(_))));

    answerer.paused.store(false, Ordering::Relaxed);
    native.expect(|e| *e == Ev::Low(F10_CHAN_RPC));
    assert!(native.buffered(F10_CHAN_RPC) <= 1024 * 1024);
    let deadline = Instant::now() + WAIT;
    while native.buffered(F10_CHAN_RPC) != 0 {
        assert!(Instant::now() < deadline, "never drained");
        std::thread::sleep(Duration::from_millis(5));
    }
    // Exactly one crossing, so exactly one event.
    std::thread::sleep(Duration::from_millis(200));
    while native.next(Duration::from_millis(50)).is_some() {}
    let lows = native
        .seen
        .iter()
        .filter(|e| **e == Ev::Low(F10_CHAN_RPC))
        .count();
    assert_eq!(lows, 1);
}

#[test]
fn more_than_16_mib_queued_fails_the_peer() {
    let (mut native, answerer) = connected();
    answerer.paused.store(true, Ordering::Relaxed);
    let part = vec![2u8; 256 * 1024];
    // 2 MiB fit in str0m, 16 MiB in the overflow; the next message is one too many.
    let mut refused = None;
    for i in 0..(18 * 4 + 8) {
        let rc = native.send(F10_CHAN_RPC, true, &part);
        if rc != F10_OK {
            refused = Some((i, rc));
            break;
        }
    }
    let events = native.until_closed();
    assert!(
        events.contains(&Ev::Failed(F10_FAIL_OVERFLOW)),
        "{events:?}"
    );
    if let Some((i, rc)) = refused {
        // `send` itself refuses the message that would end in an overflow anyway.
        assert!(i >= 18 * 4, "refused after {i} messages");
        assert_eq!(rc, F10_ERR_CLOSED);
    }
    assert_eq!(native.send(F10_CHAN_RPC, true, b"x"), F10_ERR_CLOSED);
}

/// An empty send is refused before it reaches str0m, whose stream would stall on it, so the
/// messages after it still arrive.
#[test]
fn empty_message_is_refused_and_the_stream_keeps_flowing() {
    let (native, answerer) = connected();
    for binary in [false, true] {
        assert_eq!(native.send(F10_CHAN_RPC, binary, b""), F10_ERR_INVALID);
        assert_eq!(
            unsafe {
                f10_peer_send(
                    native.handle,
                    F10_CHAN_RPC,
                    binary as u8,
                    std::ptr::null(),
                    0,
                )
            },
            F10_ERR_INVALID
        );
    }
    assert_eq!(native.buffered(F10_CHAN_RPC), 0);
    assert_eq!(native.send(F10_CHAN_RPC, false, b"after"), F10_OK);
    let got = answerer.expect(|e| matches!(e, AEv::Data(..)), WAIT);
    assert!(
        matches!(&got, Some(AEv::Data(label, data)) if label == "rpc" && data == b"after"),
        "{got:?}"
    );
}
