//! A panic in a peer's reactor or in a C entry fails that peer only; the process and other peers
//! carry on.

mod common;

use common::*;
use f10_rtc_native::*;

#[test]
fn reactor_panic_fails_only_that_peer() {
    let mut a = Native::new();
    let mut b = Native::new();
    assert_eq!(f10_peer_start_gathering(a.handle), F10_OK);
    assert_eq!(f10_test_peer_panic(a.handle, 0), F10_OK);
    let events = a.until_closed();
    assert!(events.contains(&Ev::Failed(F10_FAIL_PANIC)), "{events:?}");
    assert_eq!(f10_peer_start_gathering(a.handle), F10_ERR_CLOSED);
    // The other peer is untouched.
    assert!(b.offer().contains("a=fingerprint:sha-256"));
}

#[test]
fn entry_panic_returns_an_error_and_fails_the_peer() {
    let mut a = Native::new();
    let mut b = Native::new();
    assert_eq!(f10_test_peer_panic(a.handle, 1), F10_ERR_PANIC);
    let events = a.until_closed();
    assert_eq!(events, vec![Ev::Failed(F10_FAIL_PANIC), Ev::Closed]);
    assert!(b.offer().contains("a=fingerprint:sha-256"));
}

#[test]
fn an_offer_requested_from_a_failed_peer_is_answered() {
    let mut a = Native::new();
    assert_eq!(f10_test_peer_panic(a.handle, 0), F10_OK);
    a.until_closed();
    assert_eq!(a.finish_offer(), Err(F10_ERR_CLOSED));
}

#[test]
fn bad_arguments_are_refused() {
    let mut out = 0u64;
    assert_eq!(
        unsafe { f10_peer_new(std::ptr::null(), None, std::ptr::null_mut(), &mut out) },
        F10_ERR_INVALID
    );
    assert_eq!(f10_peer_start_gathering(u64::MAX), F10_ERR_NO_PEER);
    let a = Native::new();
    assert_eq!(
        unsafe { f10_peer_send(a.handle, 3, 0, std::ptr::null(), 0) },
        F10_ERR_INVALID
    );
    assert_eq!(
        unsafe { f10_peer_send(a.handle, 1, 0, std::ptr::null(), 4) },
        F10_ERR_INVALID
    );
    assert_eq!(a.send(F10_CHAN_RPC, false, b"x"), F10_ERR_NOT_OPEN);
    assert_eq!(
        f10_peer_open_channel(a.handle, F10_CHAN_RPC),
        F10_ERR_INVALID
    );
    assert_eq!(
        f10_peer_open_channel(a.handle, F10_CHAN_HTTP),
        F10_ERR_NOT_OPEN
    );
    assert_eq!(a.accept("v=0\r\n"), F10_ERR_STATE);
    f10_peer_free(u64::MAX);
}
