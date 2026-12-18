//! A WebRTC data-channel peer (the offering side), driven by its own reactor thread.

mod channels;
mod fingerprint;
pub(crate) mod gather;
mod reactor;

use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, AtomicU8, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;

use crate::net::sys::WakePipe;

use fingerprint::answer_fingerprint_ok;

/// Channel ids, as the sidecar numbers them.
pub const CHAN_RPC: u8 = 1;
pub const CHAN_HTTP: u8 = 2;

/// The largest message either side sends (the sidecar's and the server's limit).
pub const MAX_MESSAGE: usize = 256 * 1024;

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
}

pub enum PeerEvent<'a> {
    /// Gathering progress. 2a gathers host candidates only, so this is one `complete`.
    Gather {
        srflx: bool,
        complete: bool,
    },
    ChannelOpen(u8),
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

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PeerError {
    /// The peer has ended (failed or closed).
    Closed,
    BadChannel,
    /// The channel isn't open.
    NotOpen,
    TooBig,
    /// Called twice, or out of order.
    State,
    /// The answer has no single sha-256 fingerprint; the peer has failed.
    Answer,
    Io,
}

#[derive(Clone, Copy, Default)]
pub struct PeerOptions {
    /// Gather loopback addresses too (tests on a host without another usable address).
    pub loopback: bool,
}

pub(crate) enum Cmd {
    StartGathering,
    FinishOffer(OfferReply),
    AcceptAnswer(String),
    OpenHttp,
    Send {
        chan: u8,
        binary: bool,
        data: Vec<u8>,
    },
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
    http_requested: AtomicBool,
}

impl Shared {
    fn push(&self, cmd: Cmd) -> Result<(), PeerError> {
        if self.ended.load(Ordering::Acquire) {
            return Err(PeerError::Closed);
        }
        self.cmds
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .push_back(cmd);
        self.wake.wake();
        Ok(())
    }

    pub(crate) fn take_cmds(&self) -> VecDeque<Cmd> {
        std::mem::take(&mut *self.cmds.lock().unwrap_or_else(|e| e.into_inner()))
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
            http_requested: AtomicBool::new(false),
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
        if !answer_fingerprint_ok(sdp) {
            self.shared.push(Cmd::Fail(FailReason::Answer))?;
            return Err(PeerError::Answer);
        }
        self.shared.push(Cmd::AcceptAnswer(sdp.to_owned()))
    }

    /// Opens the "http" channel (in-band DCEP, no renegotiation). "rpc" is part of the offer.
    pub fn open_channel(&self, chan: u8) -> Result<(), PeerError> {
        if chan != CHAN_HTTP {
            return Err(PeerError::BadChannel);
        }
        if self.shared.open.load(Ordering::Acquire) & (1 << CHAN_RPC) == 0 {
            return Err(PeerError::NotOpen);
        }
        if self.shared.http_requested.swap(true, Ordering::AcqRel) {
            return Err(PeerError::State);
        }
        self.shared.push(Cmd::OpenHttp)
    }

    pub fn send(&self, chan: u8, binary: bool, data: &[u8]) -> Result<(), PeerError> {
        if chan != CHAN_RPC && chan != CHAN_HTTP {
            return Err(PeerError::BadChannel);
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
        self.shared.push(Cmd::Send {
            chan,
            binary,
            data: data.to_vec(),
        })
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
