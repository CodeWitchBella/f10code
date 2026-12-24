//! Test harness: the native peer driven through its C ABI and an in-process str0m answerer.
#![allow(dead_code)]

pub mod answerer;

use std::ffi::{CStr, CString, c_char, c_void};
use std::sync::Mutex;
use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender, channel};
use std::time::{Duration, Instant};

use f10_rtc_native::*;

#[derive(Debug, Clone, PartialEq)]
pub enum Ev {
    Gather {
        flags: u8,
    },
    Open(u8),
    Low(u8),
    Msg {
        chan: u8,
        binary: bool,
        data: Vec<u8>,
    },
    ChanClosed(u8),
    Failed(u8),
    Closed,
}

struct Ctx {
    tx: Mutex<Sender<Ev>>,
    /// When set, messages are counted here instead of queued.
    count: Mutex<Option<(u64, u64)>>,
}

unsafe extern "C" fn on_event(ctx: *mut c_void, ev: *const F10Event) {
    let ctx = unsafe { &*(ctx as *const Ctx) };
    let ev = unsafe { &*ev };
    let event = match ev.kind {
        F10_EVENT_GATHER => Ev::Gather { flags: ev.flags },
        F10_EVENT_CHANNEL_OPEN => Ev::Open(ev.chan),
        F10_EVENT_BUFFERED_LOW => Ev::Low(ev.chan),
        F10_EVENT_MESSAGE => {
            if let Some((bytes, messages)) = ctx.count.lock().unwrap().as_mut() {
                *bytes += ev.len as u64;
                *messages += 1;
                return;
            }
            let data = unsafe { std::slice::from_raw_parts(ev.data, ev.len) }.to_vec();
            Ev::Msg {
                chan: ev.chan,
                binary: ev.flags & F10_FLAG_BINARY != 0,
                data,
            }
        }
        F10_EVENT_CHANNEL_CLOSED => Ev::ChanClosed(ev.chan),
        F10_EVENT_FAILED => Ev::Failed(ev.reason),
        F10_EVENT_CLOSED => Ev::Closed,
        k => panic!("unknown event kind {k}"),
    };
    let _ = ctx.tx.lock().unwrap().send(event);
}

pub unsafe extern "C" fn on_sdp(ctx: *mut c_void, status: i32, sdp: *const c_char, len: usize) {
    let tx = unsafe { Box::from_raw(ctx as *mut Sender<Result<String, i32>>) };
    let result =
        if status == F10_OK {
            Ok(String::from_utf8(
                unsafe { std::slice::from_raw_parts(sdp.cast::<u8>(), len) }.to_vec(),
            )
            .unwrap())
        } else {
            Err(status)
        };
    let _ = tx.send(result);
}

/// One end of the selected pair: (F10_CANDIDATE_*, "ip:port").
pub type End = (u8, String);

unsafe extern "C" fn on_path(ctx: *mut c_void, status: i32, path: *const F10Path) {
    let tx = unsafe { Box::from_raw(ctx as *mut Sender<Result<Option<(End, End)>, i32>>) };
    let end = |e: &F10PathEnd| {
        let ip = unsafe { CStr::from_ptr(e.ip.as_ptr()) }.to_str().unwrap();
        let addr = if ip.contains(':') {
            format!("[{ip}]:{}", e.port)
        } else {
            format!("{ip}:{}", e.port)
        };
        (e.kind, addr)
    };
    let result = if status != F10_OK {
        Err(status)
    } else if path.is_null() {
        Ok(None)
    } else {
        let p = unsafe { &*path };
        Ok(Some((end(&p.local), end(&p.remote))))
    };
    let _ = tx.send(result);
}

pub struct Native {
    pub handle: u64,
    rx: Receiver<Ev>,
    ctx: *mut Ctx,
    pub seen: Vec<Ev>,
}

unsafe impl Send for Native {}

pub const WAIT: Duration = Duration::from_secs(15);

impl Native {
    pub fn new() -> Native {
        Native::with_stun(None)
    }

    pub fn with_stun(stun: Option<&str>) -> Native {
        Native::create(stun, true)
    }

    /// The shipped constructor: no loopback addresses.
    pub fn without_loopback() -> Native {
        Native::create(None, false)
    }

    fn create(stun: Option<&str>, loopback: bool) -> Native {
        let (tx, rx) = channel();
        let stun = stun.map(|s| CString::new(s).unwrap());
        let stun_ptr = stun.as_ref().map_or(std::ptr::null(), |s| s.as_ptr());
        let ctx = Box::into_raw(Box::new(Ctx {
            tx: Mutex::new(tx),
            count: Mutex::new(None),
        }));
        let mut handle = 0;
        let rc = unsafe {
            if loopback {
                f10_test_peer_new_loopback(stun_ptr, Some(on_event), ctx.cast(), &mut handle)
            } else {
                f10_peer_new(stun_ptr, Some(on_event), ctx.cast(), &mut handle)
            }
        };
        assert_eq!(rc, F10_OK);
        Native {
            handle,
            rx,
            ctx,
            seen: Vec::new(),
        }
    }

    /// Gathers and returns the offer SDP.
    pub fn offer(&mut self) -> String {
        assert_eq!(f10_peer_start_gathering(self.handle), F10_OK);
        self.expect(|e| matches!(e, Ev::Gather { flags } if flags & F10_FLAG_COMPLETE != 0));
        self.finish_offer().expect("offer")
    }

    pub fn finish_offer(&mut self) -> Result<String, i32> {
        let (tx, rx) = channel::<Result<String, i32>>();
        let ctx = Box::into_raw(Box::new(tx));
        let rc = unsafe { f10_peer_finish_offer(self.handle, Some(on_sdp), ctx.cast()) };
        if rc != F10_OK {
            drop(unsafe { Box::from_raw(ctx) });
            return Err(rc);
        }
        rx.recv_timeout(WAIT).expect("offer callback")
    }

    pub fn accept(&self, sdp: &str) -> i32 {
        unsafe { f10_peer_accept_answer(self.handle, sdp.as_ptr().cast(), sdp.len()) }
    }

    pub fn send(&self, chan: u8, binary: bool, data: &[u8]) -> i32 {
        unsafe { f10_peer_send(self.handle, chan, binary as u8, data.as_ptr(), data.len()) }
    }

    pub fn buffered(&self, chan: u8) -> u64 {
        f10_peer_buffered(self.handle, chan)
    }

    pub fn selected_path(&self) -> Result<Option<(End, End)>, i32> {
        let (tx, rx) = channel::<Result<Option<(End, End)>, i32>>();
        let ctx = Box::into_raw(Box::new(tx));
        let rc = unsafe { f10_peer_selected_path(self.handle, Some(on_path), ctx.cast()) };
        if rc != F10_OK {
            drop(unsafe { Box::from_raw(ctx) });
            return Err(rc);
        }
        rx.recv_timeout(WAIT).expect("path callback")
    }

    /// Polls `selected_path` until the first stats tick reports a pair.
    pub fn wait_path(&self) -> (End, End) {
        let deadline = Instant::now() + WAIT;
        loop {
            if let Some(p) = self.selected_path().expect("path") {
                return p;
            }
            assert!(Instant::now() < deadline, "no selected pair");
            std::thread::sleep(Duration::from_millis(100));
        }
    }

    pub fn count_messages(&self, on: bool) {
        *unsafe { &*self.ctx }.count.lock().unwrap() = if on { Some((0, 0)) } else { None };
    }

    pub fn counted(&self) -> (u64, u64) {
        unsafe { &*self.ctx }
            .count
            .lock()
            .unwrap()
            .unwrap_or((0, 0))
    }

    pub fn next(&mut self, timeout: Duration) -> Option<Ev> {
        match self.rx.recv_timeout(timeout) {
            Ok(e) => {
                self.seen.push(e.clone());
                Some(e)
            }
            Err(RecvTimeoutError::Timeout) => None,
            Err(RecvTimeoutError::Disconnected) => None,
        }
    }

    /// The first event matching `pred` within `WAIT`; panics (listing what came) otherwise.
    pub fn expect(&mut self, pred: impl Fn(&Ev) -> bool) -> Ev {
        let deadline = Instant::now() + WAIT;
        while let Some(left) = deadline.checked_duration_since(Instant::now()) {
            match self.next(left) {
                Some(e) if pred(&e) => return e,
                Some(_) => {}
                None => break,
            }
        }
        panic!(
            "event not seen; got {:?}",
            self.seen.iter().map(short).collect::<Vec<_>>()
        );
    }

    /// Waits for `Closed` and returns every event since creation.
    pub fn until_closed(&mut self) -> Vec<Ev> {
        if !self.seen.contains(&Ev::Closed) {
            self.expect(|e| *e == Ev::Closed);
        }
        self.seen.clone()
    }
}

fn short(e: &Ev) -> String {
    match e {
        Ev::Msg { chan, binary, data } => {
            format!("Msg(chan {chan}, binary {binary}, {} bytes)", data.len())
        }
        e => format!("{e:?}"),
    }
}

impl Drop for Native {
    fn drop(&mut self) {
        f10_peer_close(self.handle);
        let deadline = Instant::now() + WAIT;
        let closed = self.seen.contains(&Ev::Closed)
            || std::iter::from_fn(|| {
                let left = deadline.checked_duration_since(Instant::now())?;
                self.rx.recv_timeout(left).ok()
            })
            .any(|e| e == Ev::Closed);
        f10_peer_free(self.handle);
        // The context may go only once `Closed` was delivered (free need not join); if it never
        // came, leaking it beats a use-after-free.
        if closed {
            drop(unsafe { Box::from_raw(self.ctx) });
        }
    }
}

/// Flips one hex digit of the fingerprint.
pub fn tamper_fingerprint(sdp: &str) -> String {
    let key = "a=fingerprint:sha-256 ";
    let i = sdp.find(key).expect("fingerprint") + key.len();
    let mut b = sdp.as_bytes().to_vec();
    b[i] = if b[i] == b'0' { b'1' } else { b'0' };
    String::from_utf8(b).unwrap()
}

pub fn setup_of(sdp: &str) -> &str {
    sdp.lines()
        .find_map(|l| l.trim_end().strip_prefix("a=setup:"))
        .expect("a=setup")
}

/// The DTLS role the answerer should take, by what its answer says.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum AnswerSetup {
    /// The answerer is the DTLS client and the phone the server.
    Active,
    /// The phone is the DTLS client.
    Passive,
}
