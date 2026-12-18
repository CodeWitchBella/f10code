//! The loopback bridge's C ABI: one bridge per process (see `crate::bridge`), bound on the first
//! start and never unbound, so its port and the URLs under it stay ours.

use std::ffi::{CStr, c_char, c_void};
use std::sync::{Arc, Mutex, OnceLock};

use super::{
    F10_ERR_FULL, F10_ERR_INVALID, F10_ERR_IO, F10_ERR_NO_REQUEST, F10_ERR_STATE, F10_ERR_TOO_BIG,
    F10_OK, bytes, guard,
};
use crate::bridge::http1::Method;
use crate::bridge::{Bridge, BridgeError, BridgeEvent, Handler, Kind, Registry, SECRET_LEN};

pub const F10_BRIDGE_REQUEST: u8 = 1;
pub const F10_BRIDGE_PULL: u8 = 2;
pub const F10_BRIDGE_CANCEL: u8 = 3;
pub const F10_BRIDGE_GET: u8 = 1;
pub const F10_BRIDGE_HEAD: u8 = 2;
pub const F10_BRIDGE_KIND_ENV: u8 = 1;
pub const F10_BRIDGE_KIND_RENDER: u8 = 2;
/// A secret's characters plus the NUL `f10_bridge_register` writes.
pub const F10_BRIDGE_SECRET_BUF: usize = 23;

const _: () = {
    assert!(F10_BRIDGE_SECRET_BUF == SECRET_LEN + 1);
    assert!(F10_BRIDGE_GET == Method::Get as u8 && F10_BRIDGE_HEAD == Method::Head as u8);
    assert!(F10_BRIDGE_KIND_ENV == Kind::Env as u8 && F10_BRIDGE_KIND_RENDER == Kind::Render as u8);
};

/// UTF-8 text valid only during the callback; `ptr` is null when absent. Not NUL-terminated.
#[repr(C)]
pub struct F10Str {
    pub ptr: *const c_char,
    pub len: usize,
}

impl F10Str {
    fn of(s: Option<&str>) -> F10Str {
        match s {
            Some(s) => F10Str {
                ptr: s.as_ptr().cast(),
                len: s.len(),
            },
            None => F10Str {
                ptr: std::ptr::null(),
                len: 0,
            },
        }
    }
}

/// `F10_BRIDGE_REQUEST` carries everything; `PULL` and `CANCEL` only `kind` and `req`.
#[repr(C)]
pub struct F10BridgeEvent {
    /// `F10_BRIDGE_REQUEST`, `F10_BRIDGE_PULL` or `F10_BRIDGE_CANCEL`.
    pub kind: u8,
    /// `F10_BRIDGE_GET` or `F10_BRIDGE_HEAD`.
    pub method: u8,
    /// `F10_BRIDGE_KIND_*` of the secret the request came under.
    pub secret_kind: u8,
    pub req: u64,
    /// The scope given to `f10_bridge_register` (an environment id or a render grant's key).
    pub scope: F10Str,
    /// Path and query after the secret, percent-encoded as received; starts with `/`.
    pub path: F10Str,
    pub range: F10Str,
    pub if_none_match: F10Str,
    pub if_modified_since: F10Str,
    pub accept: F10Str,
}

/// Called on bridge threads, possibly several at once: copy what you keep, only enqueue, and
/// never call `f10_bridge_stop` from it.
pub type F10BridgeCb = Option<unsafe extern "C" fn(ctx: *mut c_void, ev: *const F10BridgeEvent)>;

fn registry() -> &'static Arc<Registry> {
    static REGISTRY: OnceLock<Arc<Registry>> = OnceLock::new();
    REGISTRY.get_or_init(Default::default)
}

static BRIDGE: Mutex<Option<Arc<Bridge>>> = Mutex::new(None);

fn current() -> Option<Arc<Bridge>> {
    BRIDGE.lock().unwrap_or_else(|e| e.into_inner()).clone()
}

fn bridge_code(e: BridgeError) -> i32 {
    match e {
        BridgeError::Invalid => F10_ERR_INVALID,
        BridgeError::Full => F10_ERR_FULL,
        BridgeError::NoRequest => F10_ERR_NO_REQUEST,
        BridgeError::State => F10_ERR_STATE,
        BridgeError::TooBig => F10_ERR_TOO_BIG,
    }
}

fn with_bridge(body: impl FnOnce(&Bridge) -> Result<(), BridgeError>) -> i32 {
    guard(|| match current() {
        Some(b) => body(&b).map_or_else(bridge_code, |()| F10_OK),
        None => F10_ERR_NO_REQUEST,
    })
}

struct SharedCtx(*mut c_void);
// SAFETY: the embedder promises its context may be used from several bridge threads at once.
unsafe impl Send for SharedCtx {}
unsafe impl Sync for SharedCtx {}

fn handler(
    cb: unsafe extern "C" fn(*mut c_void, *const F10BridgeEvent),
    ctx: SharedCtx,
) -> Handler {
    Arc::new(move |event: BridgeEvent<'_>| {
        let ctx = &ctx;
        let (kind, req) = match &event {
            BridgeEvent::Request(r) => (F10_BRIDGE_REQUEST, r.id),
            BridgeEvent::Pull(id) => (F10_BRIDGE_PULL, *id),
            BridgeEvent::Cancel(id) => (F10_BRIDGE_CANCEL, *id),
        };
        let r = match &event {
            BridgeEvent::Request(r) => Some(*r),
            _ => None,
        };
        let ev = F10BridgeEvent {
            kind,
            method: r.map_or(0, |r| r.method as u8),
            secret_kind: r.map_or(0, |r| r.kind as u8),
            req,
            scope: F10Str::of(r.map(|r| r.scope)),
            path: F10Str::of(r.map(|r| r.path)),
            range: F10Str::of(r.and_then(|r| r.range)),
            if_none_match: F10Str::of(r.and_then(|r| r.if_none_match)),
            if_modified_since: F10Str::of(r.and_then(|r| r.if_modified_since)),
            accept: F10Str::of(r.and_then(|r| r.accept)),
        };
        // SAFETY: the embedder's callback, with the context it registered.
        unsafe { cb(ctx.0, &ev) };
    })
}

/// Serves on 127.0.0.1 with this callback from now on and writes the port. The first call binds a
/// free port; later ones (after `f10_bridge_stop`, or from a new runtime taking over) resume on
/// the same port.
///
/// # Safety
/// `port` must be writable; `ctx` must stay valid, and usable from any thread, for the rest of
/// the process (a callback replaced while a request is in flight may still be called once).
#[unsafe(no_mangle)]
pub unsafe extern "C" fn f10_bridge_start(
    cb: F10BridgeCb,
    ctx: *mut c_void,
    port: *mut u16,
) -> i32 {
    guard(|| {
        let Some(cb) = cb else {
            return F10_ERR_INVALID;
        };
        if port.is_null() {
            return F10_ERR_INVALID;
        }
        let handler = handler(cb, SharedCtx(ctx));
        let mut bridge = BRIDGE.lock().unwrap_or_else(|e| e.into_inner());
        let bound = match bridge.as_ref() {
            Some(b) => {
                b.resume(handler);
                b.port()
            }
            None => match Bridge::start(registry().clone(), handler, 0) {
                Ok(b) => {
                    let bound = b.port();
                    *bridge = Some(Arc::new(b));
                    bound
                }
                Err(_) => return F10_ERR_IO,
            },
        };
        // SAFETY: checked non-null; the caller provides a writable u16.
        unsafe { *port = bound };
        F10_OK
    })
}

/// Stops serving: closes every connection, and later ones are closed unread until the next
/// `f10_bridge_start`. The port stays bound, so no other app can take it and receive the URLs
/// loaders still hold. `F10_BRIDGE_CANCEL` for each open request is delivered before it returns
/// and no callback follows. Blocks briefly while connection threads exit. Secrets stay
/// registered.
#[unsafe(no_mangle)]
pub extern "C" fn f10_bridge_stop() -> i32 {
    guard(|| {
        if let Some(b) = current() {
            b.pause();
        }
        F10_OK
    })
}

/// Forgets every secret, for a new runtime whose predecessor's secrets nothing will unregister.
#[unsafe(no_mangle)]
pub extern "C" fn f10_bridge_unregister_all() -> i32 {
    guard(|| {
        registry().clear();
        F10_OK
    })
}

/// Registers a new random 128-bit secret (`kind` `F10_BRIDGE_KIND_*`) whose requests carry
/// `scope` (UTF-8, NUL-terminated, at most 512 bytes) and writes it, NUL-terminated, to
/// `secret_out`. URLs are `http://127.0.0.1:<port>/<secret>/<path>`. Never log the secret.
///
/// # Safety
/// `scope` must be NUL-terminated; `secret_out` writable for 23 bytes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn f10_bridge_register(
    kind: u8,
    scope: *const c_char,
    secret_out: *mut c_char,
) -> i32 {
    guard(|| {
        let kind = match kind {
            F10_BRIDGE_KIND_ENV => Kind::Env,
            F10_BRIDGE_KIND_RENDER => Kind::Render,
            _ => return F10_ERR_INVALID,
        };
        if scope.is_null() || secret_out.is_null() {
            return F10_ERR_INVALID;
        }
        // SAFETY: the caller promises a NUL-terminated string.
        let Ok(scope) = (unsafe { CStr::from_ptr(scope) }).to_str() else {
            return F10_ERR_INVALID;
        };
        match registry().register(kind, scope) {
            Ok(secret) => {
                let mut out = [0 as c_char; F10_BRIDGE_SECRET_BUF];
                for (dst, b) in out.iter_mut().zip(secret.bytes()) {
                    *dst = b as c_char;
                }
                // SAFETY: the caller promises 23 writable bytes.
                unsafe { std::ptr::copy_nonoverlapping(out.as_ptr(), secret_out, out.len()) };
                F10_OK
            }
            Err(e) => bridge_code(e),
        }
    })
}

/// Forgets a secret: later requests under it get 404; ones in flight finish.
///
/// # Safety
/// `secret` must be NUL-terminated.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn f10_bridge_unregister(secret: *const c_char) -> i32 {
    guard(|| {
        if secret.is_null() {
            return F10_ERR_INVALID;
        }
        // SAFETY: the caller promises a NUL-terminated string.
        let secret = unsafe { CStr::from_ptr(secret) };
        match secret.to_str() {
            Ok(s) if registry().unregister(s) => F10_OK,
            Ok(_) => F10_ERR_NO_REQUEST,
            Err(_) => F10_ERR_INVALID,
        }
    })
}

/// Answers a request with its status (200–599) and headers (`name: value` lines, CRLF-separated,
/// `len` bytes). The bridge owns framing, connection and referrer headers and drops the
/// embedder's; a render grant's responses also get the sandbox CSP. A body follows through
/// `F10_BRIDGE_PULL`/`f10_bridge_chunk`, unless the request was HEAD or the status has none
/// (then `F10_BRIDGE_CANCEL` follows).
///
/// # Safety
/// `headers` must be valid for `len` bytes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn f10_bridge_respond(
    req: u64,
    status: u16,
    headers: *const c_char,
    len: usize,
) -> i32 {
    // SAFETY: forwarded caller promise.
    let Some(headers) =
        (unsafe { bytes(headers.cast(), len) }).and_then(|b| std::str::from_utf8(b).ok())
    else {
        return F10_ERR_INVALID;
    };
    with_bridge(|b| b.respond(req, status, headers))
}

/// Answers one `F10_BRIDGE_PULL` with the next body bytes (at most 1 MiB); the bridge pulls again
/// once they are written to the socket.
///
/// # Safety
/// `data` must be valid for `len` bytes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn f10_bridge_chunk(req: u64, data: *const u8, len: usize) -> i32 {
    // SAFETY: forwarded caller promise.
    let Some(data) = (unsafe { bytes(data, len) }) else {
        return F10_ERR_INVALID;
    };
    with_bridge(|b| b.chunk(req, data))
}

/// Ends a request: the body is complete, or with `error` non-zero it breaks off (before
/// `f10_bridge_respond`, the client gets 502). No `F10_BRIDGE_CANCEL` follows.
#[unsafe(no_mangle)]
pub extern "C" fn f10_bridge_end(req: u64, error: u8) -> i32 {
    with_bridge(|b| b.end(req, error != 0))
}
