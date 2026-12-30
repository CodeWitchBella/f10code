//! A panic in a peer's reactor or in a C entry fails that peer only; the process and other peers
//! carry on.

mod common;

use std::ffi::c_void;
use std::sync::mpsc::{Sender, channel};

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

/// Requests queued in the same batch as whatever ends the reactor are still answered, once.
fn requests_behind(end: impl Fn(u64)) {
    for _ in 0..50 {
        let mut peer = Native::new();
        end(peer.handle);
        let (offer_tx, offer_rx) = channel::<Result<String, i32>>();
        let offer_ctx = Box::into_raw(Box::new(offer_tx));
        let offer_rc =
            unsafe { f10_peer_finish_offer(peer.handle, Some(on_sdp), offer_ctx.cast()) };
        let (path_tx, path_rx) = channel::<i32>();
        let path_ctx = Box::into_raw(Box::new(path_tx));
        let path_rc =
            unsafe { f10_peer_selected_path(peer.handle, Some(on_path_status), path_ctx.cast()) };
        peer.until_closed();
        if offer_rc == F10_OK {
            assert_eq!(offer_rx.recv_timeout(WAIT), Ok(Err(F10_ERR_CLOSED)));
            assert!(offer_rx.try_recv().is_err());
        } else {
            drop(unsafe { Box::from_raw(offer_ctx) });
        }
        if path_rc == F10_OK {
            assert_eq!(path_rx.recv_timeout(WAIT), Ok(F10_ERR_CLOSED));
        } else {
            drop(unsafe { Box::from_raw(path_ctx) });
        }
    }
}

unsafe extern "C" fn on_path_status(ctx: *mut c_void, status: i32, _path: *const F10Path) {
    let tx = unsafe { Box::from_raw(ctx as *mut Sender<i32>) };
    let _ = tx.send(status);
}

#[test]
fn requests_behind_a_close_are_answered() {
    requests_behind(|h| assert_eq!(f10_peer_close(h), F10_OK));
}

#[test]
fn requests_behind_a_reactor_panic_are_answered() {
    requests_behind(|h| assert_eq!(f10_test_peer_panic(h, 0), F10_OK));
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
        unsafe { f10_peer_send(a.handle, 4, 0, std::ptr::null(), 0) },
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
    assert_eq!(f10_peer_open_channel(a.handle, 4), F10_ERR_INVALID);
    for chan in [F10_CHAN_HTTP, F10_CHAN_AUTH] {
        assert_eq!(f10_peer_open_channel(a.handle, chan), F10_ERR_NOT_OPEN);
    }
    assert_eq!(a.accept("v=0\r\n"), F10_ERR_STATE);
    f10_peer_free(u64::MAX);
}
