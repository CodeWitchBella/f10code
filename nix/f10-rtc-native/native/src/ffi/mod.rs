//! The C ABI. Every entry catches unwinds (the crate builds with `panic = "unwind"`) and returns
//! `F10_ERR_PANIC` instead of unwinding into C++; a peer whose entry panicked fails. Handles are
//! opaque u64s from a table, never pointers.

use std::collections::HashMap;
use std::ffi::{CStr, c_char, c_void};
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

mod bridge;
mod crypto;

pub use bridge::*;
pub use crypto::*;

use crate::peer::{
    CandidateType, FailReason, PathEnd, Peer, PeerError, PeerEvent, PeerOptions, SelectedPath,
};

pub const F10_OK: i32 = 0;
pub const F10_ERR_PANIC: i32 = -1;
pub const F10_ERR_INVALID: i32 = -2;
pub const F10_ERR_NO_PEER: i32 = -3;
pub const F10_ERR_CLOSED: i32 = -4;
pub const F10_ERR_NOT_OPEN: i32 = -5;
pub const F10_ERR_TOO_BIG: i32 = -6;
pub const F10_ERR_STATE: i32 = -7;
pub const F10_ERR_ANSWER: i32 = -8;
pub const F10_ERR_IO: i32 = -9;
/// A crypto operation failed: a bad key, signature input or ciphertext. Deliberately unspecific.
pub const F10_ERR_CRYPTO: i32 = -10;
/// No key slot with that handle.
pub const F10_ERR_NO_KEYS: i32 = -11;
/// Too many key slots or bridge secrets are live.
pub const F10_ERR_FULL: i32 = -12;
/// No bridge request (or secret) with that id: it ended, was cancelled, or the bridge stopped.
pub const F10_ERR_NO_REQUEST: i32 = -13;

pub const F10_EVENT_GATHER: u8 = 1;
pub const F10_EVENT_CHANNEL_OPEN: u8 = 2;
pub const F10_EVENT_MESSAGE: u8 = 3;
/// The channel's buffered amount fell from above its low threshold to at or below it.
pub const F10_EVENT_BUFFERED_LOW: u8 = 4;
pub const F10_EVENT_CHANNEL_CLOSED: u8 = 5;
pub const F10_EVENT_FAILED: u8 = 6;
pub const F10_EVENT_CLOSED: u8 = 7;

pub const F10_FLAG_SRFLX: u8 = 1;
pub const F10_FLAG_COMPLETE: u8 = 2;
pub const F10_FLAG_BINARY: u8 = 4;

pub const F10_CHAN_RPC: u8 = 1;
pub const F10_CHAN_HTTP: u8 = 2;
/// "f10-auth": access management with the environment's gateway (text, JSON per message).
pub const F10_CHAN_AUTH: u8 = 3;
/// The largest message `f10_peer_send` takes, and the largest the other side may send.
pub const F10_MAX_MESSAGE: usize = 262_144;

pub const F10_FAIL_ICE: u8 = 1;
pub const F10_FAIL_DTLS: u8 = 2;
pub const F10_FAIL_SCTP: u8 = 3;
pub const F10_FAIL_REMOTE_CLOSED: u8 = 4;
pub const F10_FAIL_PANIC: u8 = 5;
pub const F10_FAIL_ANSWER: u8 = 6;
pub const F10_FAIL_INTERNAL: u8 = 7;
/// More than 16 MiB queued on one channel in front of the SCTP buffer.
pub const F10_FAIL_OVERFLOW: u8 = 8;

pub const F10_CANDIDATE_HOST: u8 = 1;
pub const F10_CANDIDATE_SRFLX: u8 = 2;
pub const F10_CANDIDATE_PRFLX: u8 = 3;
pub const F10_CANDIDATE_RELAY: u8 = 4;

// The header carries literals (cbindgen can't evaluate paths), so they are checked here.
const _: () = {
    assert!(F10_CHAN_RPC == crate::peer::CHAN_RPC && F10_CHAN_HTTP == crate::peer::CHAN_HTTP);
    assert!(F10_CHAN_AUTH == crate::peer::CHAN_AUTH);
    assert!(F10_MAX_MESSAGE == crate::peer::MAX_MESSAGE);
    assert!(F10_FAIL_ICE == FailReason::Ice as u8 && F10_FAIL_DTLS == FailReason::Dtls as u8);
    assert!(F10_FAIL_SCTP == FailReason::Sctp as u8);
    assert!(F10_FAIL_REMOTE_CLOSED == FailReason::RemoteClosed as u8);
    assert!(
        F10_FAIL_PANIC == FailReason::Panic as u8 && F10_FAIL_ANSWER == FailReason::Answer as u8
    );
    assert!(F10_FAIL_INTERNAL == FailReason::Internal as u8);
    assert!(F10_FAIL_OVERFLOW == FailReason::Overflow as u8);
    assert!(F10_CANDIDATE_HOST == CandidateType::Host as u8);
    assert!(F10_CANDIDATE_SRFLX == CandidateType::Srflx as u8);
    assert!(F10_CANDIDATE_PRFLX == CandidateType::Prflx as u8);
    assert!(F10_CANDIDATE_RELAY == CandidateType::Relay as u8);
};

/// A peer event. `data`/`len` (a message's bytes) are valid only during the callback. A text
/// message is valid UTF-8 (invalid sequences arrive as U+FFFD, as in a browser).
#[repr(C)]
pub struct F10Event {
    /// `F10_EVENT_*`.
    pub kind: u8,
    /// `F10_CHAN_*`, or 0 for peer-wide events.
    pub chan: u8,
    /// `F10_FLAG_*`.
    pub flags: u8,
    /// `F10_FAIL_*` for `F10_EVENT_FAILED`, else 0.
    pub reason: u8,
    pub data: *const u8,
    pub len: usize,
}

/// Called on the peer's thread; must copy what it keeps and must not call `f10_peer_free`. After
/// `F10_EVENT_CLOSED` it is never called again for that peer. Inbound messages are not paced: the
/// callback should only enqueue, and the embedder bounds that queue (closing the peer past it).
pub type F10EventCb = Option<unsafe extern "C" fn(ctx: *mut c_void, ev: *const F10Event)>;

/// The offer: `status` 0 with the SDP (valid only during the call), or a negative `F10_ERR_*`.
pub type F10SdpCb =
    Option<unsafe extern "C" fn(ctx: *mut c_void, status: i32, sdp: *const c_char, len: usize)>;

/// One end of the selected candidate pair.
#[repr(C)]
pub struct F10PathEnd {
    /// `F10_CANDIDATE_*`.
    pub kind: u8,
    pub port: u16,
    /// The IP address as text, NUL-terminated.
    pub ip: [c_char; 46],
}

#[repr(C)]
pub struct F10Path {
    pub local: F10PathEnd,
    pub remote: F10PathEnd,
}

/// The selected pair: `status` 0 with `path` (valid only during the call; null before the first
/// stats tick after connecting), or a negative `F10_ERR_*` when the peer ended.
pub type F10PathCb =
    Option<unsafe extern "C" fn(ctx: *mut c_void, status: i32, path: *const F10Path)>;

fn path_end(end: &PathEnd) -> F10PathEnd {
    let mut ip = [0 as c_char; 46];
    // At most 45 characters (an IPv4-mapped IPv6 address), so the NUL always fits.
    for (dst, b) in ip
        .iter_mut()
        .zip(end.addr.ip().to_string().bytes().take(45))
    {
        *dst = b as c_char;
    }
    F10PathEnd {
        kind: end.kind as u8,
        port: end.addr.port(),
        ip,
    }
}

fn c_path(path: &SelectedPath) -> F10Path {
    F10Path {
        local: path_end(&path.local),
        remote: path_end(&path.remote),
    }
}

struct Ctx(*mut c_void);
// SAFETY: the embedder promises its callback context may be used from the peer thread.
unsafe impl Send for Ctx {}

fn peers() -> &'static Mutex<HashMap<u64, Arc<Peer>>> {
    static PEERS: OnceLock<Mutex<HashMap<u64, Arc<Peer>>>> = OnceLock::new();
    PEERS.get_or_init(Default::default)
}

static NEXT_PEER: AtomicU64 = AtomicU64::new(1);

fn lookup(handle: u64) -> Option<Arc<Peer>> {
    peers()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(&handle)
        .cloned()
}

fn guard(body: impl FnOnce() -> i32) -> i32 {
    catch_unwind(AssertUnwindSafe(body)).unwrap_or(F10_ERR_PANIC)
}

/// Runs `body` on the peer; a panic in it fails that peer.
fn with_peer(handle: u64, body: impl FnOnce(&Peer) -> Result<(), PeerError>) -> i32 {
    guard(|| {
        let Some(peer) = lookup(handle) else {
            return F10_ERR_NO_PEER;
        };
        match catch_unwind(AssertUnwindSafe(|| body(&peer))) {
            Ok(Ok(())) => F10_OK,
            Ok(Err(e)) => code_of(e),
            Err(_) => {
                peer.fail(FailReason::Panic);
                F10_ERR_PANIC
            }
        }
    })
}

fn code_of(e: PeerError) -> i32 {
    match e {
        PeerError::Closed => F10_ERR_CLOSED,
        PeerError::BadChannel | PeerError::Empty => F10_ERR_INVALID,
        PeerError::NotOpen => F10_ERR_NOT_OPEN,
        PeerError::TooBig => F10_ERR_TOO_BIG,
        PeerError::State => F10_ERR_STATE,
        PeerError::Answer => F10_ERR_ANSWER,
        PeerError::Io => F10_ERR_IO,
    }
}

/// # Safety
/// `ptr` must be valid for `len` bytes (or `len` 0).
unsafe fn bytes<'a>(ptr: *const u8, len: usize) -> Option<&'a [u8]> {
    if len == 0 {
        return Some(&[]);
    }
    if ptr.is_null() {
        return None;
    }
    // SAFETY: the caller promises `ptr` is valid for `len` bytes.
    Some(unsafe { std::slice::from_raw_parts(ptr, len) })
}

fn new_peer(options: PeerOptions, cb: F10EventCb, ctx: *mut c_void, out: *mut u64) -> i32 {
    guard(|| {
        let Some(cb) = cb else {
            return F10_ERR_INVALID;
        };
        if out.is_null() {
            return F10_ERR_INVALID;
        }
        let ctx = Ctx(ctx);
        let sink = Box::new(move |event: PeerEvent<'_>| {
            let ctx = &ctx;
            let mut ev = F10Event {
                kind: 0,
                chan: 0,
                flags: 0,
                reason: 0,
                data: std::ptr::null(),
                len: 0,
            };
            match event {
                PeerEvent::Gather { srflx, complete } => {
                    ev.kind = F10_EVENT_GATHER;
                    ev.flags = if srflx { F10_FLAG_SRFLX } else { 0 }
                        | if complete { F10_FLAG_COMPLETE } else { 0 };
                }
                PeerEvent::ChannelOpen(chan) => (ev.kind, ev.chan) = (F10_EVENT_CHANNEL_OPEN, chan),
                PeerEvent::BufferedLow(chan) => (ev.kind, ev.chan) = (F10_EVENT_BUFFERED_LOW, chan),
                PeerEvent::Message { chan, binary, data } => {
                    (ev.kind, ev.chan) = (F10_EVENT_MESSAGE, chan);
                    ev.flags = if binary { F10_FLAG_BINARY } else { 0 };
                    (ev.data, ev.len) = (data.as_ptr(), data.len());
                }
                PeerEvent::ChannelClosed(chan) => {
                    (ev.kind, ev.chan) = (F10_EVENT_CHANNEL_CLOSED, chan)
                }
                PeerEvent::Failed(reason) => {
                    (ev.kind, ev.reason) = (F10_EVENT_FAILED, reason as u8)
                }
                PeerEvent::Closed => ev.kind = F10_EVENT_CLOSED,
            }
            // SAFETY: the embedder's callback, with the context it registered.
            unsafe { cb(ctx.0, &ev) };
        });
        match Peer::new(options, sink) {
            Ok(peer) => {
                let handle = NEXT_PEER.fetch_add(1, Ordering::Relaxed);
                peers()
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .insert(handle, Arc::new(peer));
                // SAFETY: checked non-null; the caller provides a writable u64.
                unsafe { *out = handle };
                F10_OK
            }
            Err(e) => code_of(e),
        }
    })
}

/// # Safety
/// `url` is null or a NUL-terminated string.
unsafe fn stun_option(url: *const c_char) -> Result<Option<String>, i32> {
    if url.is_null() {
        return Ok(None);
    }
    // SAFETY: the caller promises a NUL-terminated string.
    let url = unsafe { CStr::from_ptr(url) };
    url.to_str()
        .map(|u| Some(u.to_owned()))
        .map_err(|_| F10_ERR_INVALID)
}

/// Creates a peer whose reactor thread delivers events to `cb`. `stun_url` is null or a validated
/// `stun:host[:port]` (UTF-8) for server-reflexive candidates; one that doesn't parse or resolve
/// costs only those candidates.
///
/// # Safety
/// `stun_url` must be null or NUL-terminated; `peer` must be writable; `ctx` must stay valid until
/// `F10_EVENT_CLOSED` has been delivered. Free it only after that event, not after
/// `f10_peer_free` returns: `f10_peer_free` does not wait for the thread while another call on the
/// same peer is still running.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn f10_peer_new(
    stun_url: *const c_char,
    cb: F10EventCb,
    ctx: *mut c_void,
    peer: *mut u64,
) -> i32 {
    guard(|| {
        // SAFETY: forwarded caller promise.
        match unsafe { stun_option(stun_url) } {
            Ok(stun) => new_peer(
                PeerOptions {
                    loopback: false,
                    stun,
                },
                cb,
                ctx,
                peer,
            ),
            Err(code) => code,
        }
    })
}

/// Like `f10_peer_new`, also gathering loopback addresses. Tests only.
///
/// # Safety
/// As `f10_peer_new`.
#[cfg(feature = "test-hooks")]
#[unsafe(no_mangle)]
pub unsafe extern "C" fn f10_test_peer_new_loopback(
    stun_url: *const c_char,
    cb: F10EventCb,
    ctx: *mut c_void,
    peer: *mut u64,
) -> i32 {
    guard(|| {
        // SAFETY: forwarded caller promise.
        match unsafe { stun_option(stun_url) } {
            Ok(stun) => new_peer(
                PeerOptions {
                    loopback: true,
                    stun,
                },
                cb,
                ctx,
                peer,
            ),
            Err(code) => code,
        }
    })
}

/// Binds the host sockets and queries the STUN server: `F10_EVENT_GATHER` with `F10_FLAG_SRFLX`
/// follows per server-reflexive candidate added, then one with `F10_FLAG_COMPLETE` (at once
/// without STUN, at the latest 1.5 s after this call).
#[unsafe(no_mangle)]
pub extern "C" fn f10_peer_start_gathering(peer: u64) -> i32 {
    with_peer(peer, |p| p.start_gathering())
}

/// Once per peer. The reactor answers through `cb` with the offer SDP (the "rpc" channel and the
/// candidates gathered so far).
///
/// # Safety
/// When this returns `F10_OK`, `cb` is called exactly once (also if the peer ends first) and `ctx`
/// must stay valid until then; otherwise `cb` is never called.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn f10_peer_finish_offer(peer: u64, cb: F10SdpCb, ctx: *mut c_void) -> i32 {
    let Some(cb) = cb else {
        return F10_ERR_INVALID;
    };
    let ctx = Ctx(ctx);
    with_peer(peer, move |p| {
        p.finish_offer(Box::new(move |result| {
            let ctx = &ctx;
            match result {
                // SAFETY: the embedder's callback, with the context it registered.
                Ok(sdp) => unsafe { cb(ctx.0, F10_OK, sdp.as_ptr().cast(), sdp.len()) },
                Err(_) => unsafe { cb(ctx.0, F10_ERR_CLOSED, std::ptr::null(), 0) },
            }
        }))
    })
}

/// Applies the answer (UTF-8, `len` bytes). One without exactly one `a=fingerprint:sha-256` line
/// returns `F10_ERR_ANSWER` and fails the peer.
///
/// # Safety
/// `sdp` must be valid for `len` bytes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn f10_peer_accept_answer(peer: u64, sdp: *const c_char, len: usize) -> i32 {
    // SAFETY: forwarded caller promise.
    let Some(sdp) = (unsafe { bytes(sdp.cast(), len) }).and_then(|b| std::str::from_utf8(b).ok())
    else {
        return F10_ERR_INVALID;
    };
    with_peer(peer, |p| p.accept_answer(sdp))
}

/// Opens "http" (`F10_CHAN_HTTP`) or "f10-auth" (`F10_CHAN_AUTH`), each once, after "rpc" is
/// open. Another `chan` returns `F10_ERR_INVALID`, a second call `F10_ERR_STATE`.
#[unsafe(no_mangle)]
pub extern "C" fn f10_peer_open_channel(peer: u64, chan: u8) -> i32 {
    with_peer(peer, |p| p.open_channel(chan))
}

/// Queues one message (1 byte to 256 KiB) on an open channel; `binary` 0 sends text. One that
/// takes the channel's buffered amount past 18 MiB fails the peer (`F10_FAIL_OVERFLOW`) and returns
/// `F10_ERR_CLOSED`. An empty message returns `F10_ERR_INVALID`: the SCTP stack can't send RFC
/// 8831's empty form, so the embedder must not send one (receiving one from a browser works).
///
/// # Safety
/// `data` must be valid for `len` bytes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn f10_peer_send(
    peer: u64,
    chan: u8,
    binary: u8,
    data: *const u8,
    len: usize,
) -> i32 {
    // SAFETY: forwarded caller promise.
    let Some(data) = (unsafe { bytes(data, len) }) else {
        return F10_ERR_INVALID;
    };
    with_peer(peer, |p| p.send(chan, binary != 0, data))
}

/// Bytes `f10_peer_send` accepted on `chan` that have not left the SCTP buffer yet. Includes a
/// message as soon as `f10_peer_send` returns. Like a browser's `bufferedAmount`, it doesn't reset
/// when the channel or peer closes. 0 for an unknown peer or channel.
#[unsafe(no_mangle)]
pub extern "C" fn f10_peer_buffered(peer: u64, chan: u8) -> u64 {
    catch_unwind(AssertUnwindSafe(|| {
        lookup(peer).map_or(0, |p| p.buffered(chan))
    }))
    .unwrap_or(0)
}

/// `F10_EVENT_BUFFERED_LOW` fires on `chan` when its buffered amount falls from above `bytes` to
/// at or below it (default 0). Applied asynchronously on the peer's thread: a crossing before then
/// is judged against the previous threshold.
#[unsafe(no_mangle)]
pub extern "C" fn f10_peer_set_low_threshold(peer: u64, chan: u8, bytes: u64) -> i32 {
    with_peer(peer, |p| p.set_low_threshold(chan, bytes))
}

/// The selected candidate pair with each end typed, through `cb` on the peer's thread (from the
/// stats str0m reports every second).
///
/// # Safety
/// When this returns `F10_OK`, `cb` is called exactly once (also if the peer ends first) and `ctx`
/// must stay valid until then; otherwise `cb` is never called.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn f10_peer_selected_path(peer: u64, cb: F10PathCb, ctx: *mut c_void) -> i32 {
    let Some(cb) = cb else {
        return F10_ERR_INVALID;
    };
    let ctx = Ctx(ctx);
    with_peer(peer, move |p| {
        p.selected_path(Box::new(move |result| {
            let ctx = &ctx;
            match result {
                Ok(Some(path)) => {
                    let path = c_path(&path);
                    // SAFETY: the embedder's callback, with the context it registered.
                    unsafe { cb(ctx.0, F10_OK, &path) }
                }
                Ok(None) => unsafe { cb(ctx.0, F10_OK, std::ptr::null()) },
                Err(_) => unsafe { cb(ctx.0, F10_ERR_CLOSED, std::ptr::null()) },
            }
        }))
    })
}

/// Asynchronous; `F10_EVENT_CHANNEL_CLOSED` per open channel and `F10_EVENT_CLOSED` follow.
#[unsafe(no_mangle)]
pub extern "C" fn f10_peer_close(peer: u64) -> i32 {
    with_peer(peer, |p| {
        p.close();
        Ok(())
    })
}

/// Closes the peer if needed and joins its thread, unless a call on the same peer is running on
/// another thread (that call's return joins). Blocks: never call it on the JS thread or from the
/// peer's own callback. The event `ctx` may be freed only once `F10_EVENT_CLOSED` was delivered.
/// A STUN server name still resolving keeps a detached thread (and two pipe fds) alive until
/// getaddrinfo returns.
#[unsafe(no_mangle)]
pub extern "C" fn f10_peer_free(peer: u64) {
    guard(|| {
        let removed = peers()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&peer);
        // Dropping the last reference joins; a concurrent entry holding a clone joins on its drop.
        drop(removed);
        F10_OK
    });
}

/// Panics inside the peer's reactor (`where_` 0) or inside this C entry (1). Tests only.
#[cfg(feature = "test-hooks")]
#[unsafe(no_mangle)]
pub extern "C" fn f10_test_peer_panic(peer: u64, where_: u8) -> i32 {
    with_peer(peer, |p| {
        if where_ == 0 {
            p.panic_in_reactor();
            Ok(())
        } else {
            panic!("test hook: panic inside a C entry")
        }
    })
}
