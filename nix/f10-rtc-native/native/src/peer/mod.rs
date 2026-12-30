//! A WebRTC data-channel peer (the offering side), driven by its own reactor thread.

mod channels;
pub(crate) mod path;
mod reactor;

use std::collections::VecDeque;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicBool, AtomicU8, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;

use crate::net::sys::WakePipe;

use f10_rtc_core::sdp_checks::fingerprint_ok;
pub use path::{CandidateType, PathEnd, SelectedPath};

/// Channel ids, as the sidecar numbers them.
pub const CHAN_RPC: u8 = 1;
pub const CHAN_HTTP: u8 = 2;
pub const CHAN_AUTH: u8 = 3;

/// The label of each channel this side opens after "rpc"; any other id is refused.
pub(crate) fn later_channel_label(chan: u8) -> Option<&'static str> {
    match chan {
        CHAN_HTTP => Some("http"),
        CHAN_AUTH => Some("f10-auth"),
        _ => None,
    }
}

fn is_channel(chan: u8) -> bool {
    matches!(chan, CHAN_RPC | CHAN_HTTP | CHAN_AUTH)
}

pub use f10_rtc_core::MAX_MESSAGE;

/// Why a peer failed. Values are the C ABI's `F10_FAIL_*`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
pub enum FailReason {
    /// ICE stayed disconnected for 5 s.
    Ice = 1,
    /// DTLS failed, including a certificate that doesn't match the answer's fingerprint.
    Dtls = 2,
    Sctp = 3,
    /// The other side closed the connection.
    RemoteClosed = 4,
    /// A panic in the reactor or in a C entry for this peer.
    Panic = 5,
    /// The answer was refused (no sha-256 fingerprint, or str0m rejected it).
    Answer = 6,
    Internal = 7,
    /// More than 16 MiB queued on a channel in front of str0m (a sender ignoring backpressure).
    Overflow = 8,
}

pub enum PeerEvent<'a> {
    /// Gathering progress: one `srflx` per server-reflexive candidate added, then one `complete`.
    Gather {
        srflx: bool,
        complete: bool,
    },
    ChannelOpen(u8),
    /// The channel's buffered amount fell from above its low threshold to at or below it.
    BufferedLow(u8),
    Message {
        chan: u8,
        binary: bool,
        data: &'a [u8],
    },
    ChannelClosed(u8),
    /// At most once, before the closing events.
    Failed(FailReason),
    /// The last event; the reactor thread is exiting.
    Closed,
}

pub type EventSink = Box<dyn FnMut(PeerEvent<'_>) + Send>;
pub type OfferReply = Box<dyn FnOnce(Result<String, FailReason>) + Send>;
/// The typed selected pair (None before the first stats tick after connecting), or the peer ended.
pub type PathReply = Box<dyn FnOnce(Result<Option<SelectedPath>, FailReason>) + Send>;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PeerError {
    /// The peer has ended (failed or closed).
    Closed,
    BadChannel,
    /// An empty message: str0m 0.26 can't send one (no PPID 56/57 with a 0 byte; its stream would
    /// stall), so `send` refuses it.
    Empty,
    /// The channel isn't open.
    NotOpen,
    TooBig,
    /// Called twice, or out of order.
    State,
    /// The answer has no single sha-256 fingerprint; the peer has failed.
    Answer,
    Io,
}

#[derive(Clone, Default)]
pub struct PeerOptions {
    /// Gather loopback addresses too (tests on a host without another usable address).
    pub loopback: bool,
    /// A `stun:host[:port]` URL for server-reflexive candidates. One that doesn't parse or resolve
    /// costs only the srflx candidates.
    pub stun: Option<String>,
}

pub(crate) enum Cmd {
    StartGathering,
    FinishOffer(OfferReply),
    AcceptAnswer(String),
    /// Opens "http" or "f10-auth" (`later_channel_label`).
    Open(u8),
    Send {
        chan: u8,
        binary: bool,
        data: Vec<u8>,
    },
    SetThreshold {
        chan: u8,
        bytes: u64,
    },
    SelectedPath(PathReply),
    /// The STUN server's addresses (empty if the name didn't resolve).
    StunResolved(Vec<SocketAddr>),
    Close,
    Fail(FailReason),
    #[cfg(feature = "test-hooks")]
    Panic,
}

pub(crate) struct Shared {
    cmds: Mutex<VecDeque<Cmd>>,
    wake: WakePipe,
    /// Bit `1 << chan` per open channel.
    open: AtomicU8,
    ended: AtomicBool,
    offer_requested: AtomicBool,
    answered: AtomicBool,
    /// Bit `1 << chan` per channel `open_channel` was called for.
    requested: AtomicU8,
    /// The exact buffered amount per channel id (index 0 unused); see `channels.rs`.
    buffered: [AtomicU64; 4],
}

impl Shared {
    fn push(&self, cmd: Cmd) -> Result<(), PeerError> {
        {
            // `ended` is checked under the lock `end` sets it under, so a command is either
            // refused or seen by the reactor (a reply callback is never lost).
            let mut cmds = self.cmds.lock().unwrap_or_else(|e| e.into_inner());
            if self.ended.load(Ordering::Acquire) {
                return Err(PeerError::Closed);
            }
            cmds.push_back(cmd);
        }
        self.wake.wake();
        Ok(())
    }

    /// Moves the queued commands to the end of `into`.
    pub(crate) fn take_cmds(&self, into: &mut VecDeque<Cmd>) {
        into.append(&mut self.cmds.lock().unwrap_or_else(|e| e.into_inner()));
    }

    /// Marks the peer ended and returns the commands nobody will apply.
    pub(crate) fn end(&self) -> VecDeque<Cmd> {
        let mut cmds = self.cmds.lock().unwrap_or_else(|e| e.into_inner());
        self.ended.store(true, Ordering::Release);
        std::mem::take(&mut *cmds)
    }
}

pub struct Peer {
    shared: Arc<Shared>,
    thread: Option<JoinHandle<()>>,
}

impl Peer {
    pub fn new(options: PeerOptions, sink: EventSink) -> Result<Peer, PeerError> {
        let shared = Arc::new(Shared {
            cmds: Mutex::new(VecDeque::new()),
            wake: WakePipe::new().map_err(|_| PeerError::Io)?,
            open: AtomicU8::new(0),
            ended: AtomicBool::new(false),
            offer_requested: AtomicBool::new(false),
            answered: AtomicBool::new(false),
            requested: AtomicU8::new(0),
            buffered: Default::default(),
        });
        let thread = reactor::spawn(shared.clone(), options, sink).map_err(|_| PeerError::Io)?;
        Ok(Peer {
            shared,
            thread: Some(thread),
        })
    }

    pub fn start_gathering(&self) -> Result<(), PeerError> {
        self.shared.push(Cmd::StartGathering)
    }

    /// The offer SDP with the candidates gathered so far, through `reply` on the reactor thread.
    pub fn finish_offer(&self, reply: OfferReply) -> Result<(), PeerError> {
        if self.shared.offer_requested.swap(true, Ordering::AcqRel) {
            return Err(PeerError::State);
        }
        self.shared.push(Cmd::FinishOffer(reply))
    }

    /// Applies the answer. One without exactly one sha-256 fingerprint fails the peer before str0m
    /// sees it.
    pub fn accept_answer(&self, sdp: &str) -> Result<(), PeerError> {
        if !self.shared.offer_requested.load(Ordering::Acquire)
            || self.shared.answered.swap(true, Ordering::AcqRel)
        {
            return Err(PeerError::State);
        }
        if !fingerprint_ok(sdp) {
            self.shared.push(Cmd::Fail(FailReason::Answer))?;
            return Err(PeerError::Answer);
        }
        self.shared.push(Cmd::AcceptAnswer(sdp.to_owned()))
    }

    /// Opens "http" or "f10-auth" (in-band DCEP, no renegotiation), each once. "rpc" is part of
    /// the offer.
    pub fn open_channel(&self, chan: u8) -> Result<(), PeerError> {
        if later_channel_label(chan).is_none() {
            return Err(PeerError::BadChannel);
        }
        if self.shared.open.load(Ordering::Acquire) & (1 << CHAN_RPC) == 0 {
            return Err(PeerError::NotOpen);
        }
        if self.shared.requested.fetch_or(1 << chan, Ordering::AcqRel) & (1 << chan) != 0 {
            return Err(PeerError::State);
        }
        self.shared.push(Cmd::Open(chan))
    }

    pub fn send(&self, chan: u8, binary: bool, data: &[u8]) -> Result<(), PeerError> {
        if !is_channel(chan) {
            return Err(PeerError::BadChannel);
        }
        if data.is_empty() {
            return Err(PeerError::Empty);
        }
        if data.len() > MAX_MESSAGE {
            return Err(PeerError::TooBig);
        }
        if self.shared.ended.load(Ordering::Acquire) {
            return Err(PeerError::Closed);
        }
        if self.shared.open.load(Ordering::Acquire) & (1 << chan) == 0 {
            return Err(PeerError::NotOpen);
        }
        // Before queueing, so a read right after `send` already includes it.
        let len = data.len() as u64;
        let prev = self.shared.buffered[chan as usize].fetch_add(len, Ordering::AcqRel);
        if prev + len > channels::MAX_BUFFERED {
            self.shared.buffered[chan as usize].fetch_sub(len, Ordering::AcqRel);
            self.fail(FailReason::Overflow);
            return Err(PeerError::Closed);
        }
        let pushed = self.shared.push(Cmd::Send {
            chan,
            binary,
            data: data.to_vec(),
        });
        if pushed.is_err() {
            // Never queued, so the reactor will never subtract it.
            self.shared.buffered[chan as usize].fetch_sub(len, Ordering::AcqRel);
        }
        pushed
    }

    /// Bytes `send` accepted on `chan` that have not left str0m's buffer yet (0 for a bad channel).
    pub fn buffered(&self, chan: u8) -> u64 {
        if is_channel(chan) {
            self.shared.buffered[chan as usize].load(Ordering::Acquire)
        } else {
            0
        }
    }

    /// `BufferedLow` fires when the buffered amount falls from above `bytes` to at or below it.
    pub fn set_low_threshold(&self, chan: u8, bytes: u64) -> Result<(), PeerError> {
        if !is_channel(chan) {
            return Err(PeerError::BadChannel);
        }
        self.shared.push(Cmd::SetThreshold { chan, bytes })
    }

    /// The typed selected candidate pair, through `reply` on the reactor thread.
    pub fn selected_path(&self, reply: PathReply) -> Result<(), PeerError> {
        self.shared.push(Cmd::SelectedPath(reply))
    }

    /// Asynchronous: the closing events follow on the reactor thread. Closing an ended peer is a
    /// no-op.
    pub fn close(&self) {
        let _ = self.shared.push(Cmd::Close);
    }

    /// Fails the peer from outside the reactor (a C entry for it panicked).
    pub(crate) fn fail(&self, reason: FailReason) {
        let _ = self.shared.push(Cmd::Fail(reason));
    }

    #[cfg(feature = "test-hooks")]
    pub fn panic_in_reactor(&self) {
        let _ = self.shared.push(Cmd::Panic);
    }
}

impl Drop for Peer {
    /// Closes the peer and joins its thread. Never call this from the event sink.
    fn drop(&mut self) {
        self.close();
        if let Some(thread) = self.thread.take()
            && thread.thread().id() != std::thread::current().id()
        {
            let _ = thread.join();
        }
    }
}
