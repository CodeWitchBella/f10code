//! One str0m `Rtc` per peer, built only through `f10_rtc_core::{f10_rtc_config, build}`, on its own
//! UDP sockets. The event loop (run/) polls [`Peer::fds`] and calls in; every call runs under
//! `catch_unwind`, and after a panic the `Rtc` is dropped, never reused (design §3.1, §3.3).
//!
//! Success is the `rpc` channel opening, never `Event::Connected`: a DTLS client reports Connected
//! before the server has checked its certificate (r1 §2). A guest has only `http`, so that is its
//! success and its end.

use std::collections::VecDeque;
use std::io::ErrorKind;
use std::net::SocketAddr;
use std::os::fd::{AsRawFd, RawFd};
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::time::{Duration, Instant};

use f10_rtc_core::MAX_MESSAGE;
use f10_rtc_core::gather::HostSocket;
use f10_rtc_core::stun::{Demux, StunClient};
use str0m::change::SdpOffer;
use str0m::channel::{ChannelId, Reliability};
use str0m::net::{Protocol, Receive};
use str0m::{Candidate, Event, IceConnectionState, Input, Output, Rtc, RtcError};

use super::candidates::{self, Limit, MAX_REMOTE_CANDIDATES, Reach};
use super::offer_checks::{self, OfferRefusal};
use super::sockets;

/// A peer whose `rpc` channel has not opened by then is dropped (`RtcPeers` CONNECT_TIMEOUT).
pub const CONNECT_TIMEOUT: Duration = Duration::from_secs(20);
/// A pairing peer carries no channels; the client never even applies its answer (spec, Pairing).
pub const PAIRING_LIFETIME: Duration = Duration::from_secs(15);
/// No inbound `rpc` data for this long closes the peer (the client pings every 10 s). Nothing pings
/// on `http`, so for a guest it is no packet at all: a browser that is there keeps sending ICE
/// checks.
pub const IDLE_TIMEOUT: Duration = Duration::from_secs(60);
/// Largest inbound `f10-auth` message.
pub const MAX_AUTH_MESSAGE: usize = 16 * 1024;
/// Node's messages str0m has not taken yet, per channel, past which a send fails: Node pauses on
/// CREDIT at half of it or less, and closes a channel itself before this (`MAX_UNCREDITED_BYTES`).
pub const MAX_OVERFLOW: u64 = 2 * 1024 * 1024;
/// A local session writes on only while str0m holds less than this. Chromium's UDP receive buffer
/// takes about 100 KB and loopback has no pacing: a larger burst overflows it, and sctp-proto often
/// recovers from that only after its 1 s timeout. Remote sessions need the full window for their
/// round trips.
const LOCAL_UNACKED: u64 = 24 * 1024;
/// What a channel of a local session may hold in str0m however much the others do, so its small
/// messages don't wait for theirs. Larger ones take turns: one per channel on top of
/// [`LOCAL_UNACKED`] overflows that buffer again.
const LOCAL_ALWAYS: u64 = 8 * 1024;
/// Datagrams read per socket per wake (phase 5).
const RECV_BATCH: usize = 64;
/// The largest UDP payload, so `recv_from` never truncates a datagram silently (clients send ~1200).
const RECV_BUFFER: usize = 64 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Chan {
    Rpc,
    Http,
    Auth,
}

impl Chan {
    pub const ALL: [Chan; 3] = [Chan::Rpc, Chan::Http, Chan::Auth];

    pub fn label(self) -> &'static str {
        match self {
            Chan::Rpc => "rpc",
            Chan::Http => "http",
            Chan::Auth => "f10-auth",
        }
    }

    /// Exact labels only: `F10-AUTH` or `f10-auth ` are other channels (r5 P6).
    pub fn from_label(label: &str) -> Option<Chan> {
        Chan::ALL.into_iter().find(|c| c.label() == label)
    }

    fn index(self) -> usize {
        self as usize
    }
}

#[derive(Debug, Clone)]
pub struct PeerOptions {
    pub reach: Reach,
    /// A peer built from a pair-offer: it answers, then only waits out [`PAIRING_LIFETIME`].
    pub pairing: bool,
    /// Only `http` opens; `rpc` or `f10-auth` ends the peer.
    pub guest: bool,
    /// The STUN server's resolved addresses (remote sessions); empty gathers no srflx.
    pub stun: Vec<SocketAddr>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CloseReason {
    /// The offer passed the checks but str0m refused it, or the answer was not `passive`.
    Refused(OfferRefusal),
    /// `rpc` (a guest's `http`) never opened within [`CONNECT_TIMEOUT`].
    ConnectTimeout,
    /// A pairing peer's lifetime ended.
    PairingEnded,
    Idle,
    /// The `rpc` channel, or a guest's `http`, closed (either side).
    RpcClosed,
    /// A guest opened `rpc` or `f10-auth`.
    GuestChannel,
    /// An `f10-auth` message over [`MAX_AUTH_MESSAGE`].
    AuthMessageTooLarge,
    /// str0m failed: DTLS (incl. a fingerprint mismatch), SCTP (incl. a message over 256 KiB), ICE.
    Dtls,
    Sctp,
    Ice,
    Rtc,
    /// The other side closed the connection.
    RemoteClosed,
    /// [`Peer::close`].
    Closed,
    Panic,
}

/// How a peer ended, with what it reached: ICE connected but DTLS not is the shape of a client
/// without DTLS 1.3 (DECISIONS-phase6 "Guards").
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Ended {
    pub reason: CloseReason,
    pub ice_connected: bool,
    pub dtls_connected: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PeerEvent {
    /// str0m's answer (unfitted), once gathering is done; seal it after `candidates::filter`.
    Answer(String),
    IceConnected,
    /// `rpc` (a guest's `http`) opening is the peer's success.
    ChannelOpen(Chan),
    Message {
        chan: Chan,
        binary: bool,
        data: Vec<u8>,
    },
    ChannelClosed(Chan),
    /// Bytes of `chan` that left the gateway's buffers (the link's CREDIT).
    Credit {
        chan: Chan,
        bytes: u64,
    },
    /// The last event. Open channels are reported closed before it.
    Ended(Ended),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SendError {
    /// Not open (yet, or any more): a race with a close, not a fault.
    NotOpen,
    TooLarge,
    /// str0m would lose it and every later message on the channel, without an error.
    Empty,
    /// Past [`MAX_OVERFLOW`]: the client acknowledges too little and the sender ignored CREDIT.
    Overflow,
}

/// What the peer dropped; tests and diagnostics only.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct PeerStats {
    /// Datagrams from a source the session's reach refuses (loopback in a remote session, anything
    /// else in a local one).
    pub dropped_source: u64,
    /// Datagrams `Rtc::accepts` refused: never from an ICE-verified source, so never fed to dimpl.
    pub dropped_unverified: u64,
    /// Local candidates dropped because their address left the host.
    pub invalidated: u64,
}

#[derive(Default)]
struct Slot {
    id: Option<ChannelId>,
    /// Ever opened: at most one channel of each kind per peer.
    used: bool,
    closed: bool,
    overflow: VecDeque<(bool, Vec<u8>)>,
    overflow_bytes: u64,
    /// Our bytes written into str0m that have not left it.
    in_str0m: u64,
}

impl Slot {
    fn is_open(&self) -> bool {
        self.id.is_some() && !self.closed
    }
}

pub struct Peer {
    inner: Option<Inner>,
    events: VecDeque<PeerEvent>,
    stats: PeerStats,
}

struct Inner {
    options: PeerOptions,
    rtc: Rtc,
    sockets: Vec<HostSocket>,
    /// Until gathering is done; taken by `accept_offer`.
    offer: Option<SdpOffer>,
    stun: Option<StunClient>,
    /// srflx candidates and their base socket, to invalidate with it.
    srflx: Vec<(Candidate, SocketAddr)>,
    created: Instant,
    rtc_timeout: Instant,
    slots: [Slot; 3],
    /// The slot `flush` starts with.
    turn: usize,
    ice_connected: bool,
    dtls_connected: bool,
    /// Since the main channel opened.
    last_inbound: Option<Instant>,
    buf: Vec<u8>,
    #[cfg(test)]
    panic_next: bool,
}

type Events = VecDeque<PeerEvent>;
type Step = Result<(), CloseReason>;

fn reason_of(err: &RtcError) -> CloseReason {
    match err {
        RtcError::Dtls(_) | RtcError::RemoteSdp(_) => CloseReason::Dtls,
        RtcError::Sctp(_) => CloseReason::Sctp,
        RtcError::Ice(_) => CloseReason::Ice,
        _ => CloseReason::Rtc,
    }
}

impl Peer {
    /// Checks an offer and starts answering it. The answer comes as [`PeerEvent::Answer`] once
    /// gathering is done (at once without STUN).
    /// Pair-offers come from anyone holding a pairing link, so even parsing one runs under
    /// `catch_unwind`.
    pub fn answer(offer: &str, options: PeerOptions, now: Instant) -> Result<Peer, OfferRefusal> {
        let built = catch_unwind(AssertUnwindSafe(|| {
            #[cfg(test)]
            if tests::PANIC_IN_ANSWER.take() {
                panic!("test: panic while answering");
            }
            offer_checks::check_offer(offer)?;
            let filtered =
                candidates::filter(offer, Limit::Count(MAX_REMOTE_CANDIDATES), options.reach);
            let offer = SdpOffer::from_sdp_string(&filtered).map_err(|_| OfferRefusal::Sdp)?;
            Inner::new(offer, options, now)
        }));
        let inner = built.map_err(|_| OfferRefusal::Internal)??;
        let mut peer = Peer {
            inner: Some(inner),
            events: VecDeque::new(),
            stats: PeerStats::default(),
        };
        peer.with(now, |inner, events, _| inner.after_gather(events));
        Ok(peer)
    }

    /// The sockets to poll for reading; empty once ended.
    pub fn fds(&self) -> Vec<RawFd> {
        self.inner
            .as_ref()
            .map(|i| i.sockets.iter().map(|s| s.socket.as_raw_fd()).collect())
            .unwrap_or_default()
    }

    /// When [`Peer::timeout`] is next due; None once ended.
    pub fn next_wake(&self) -> Option<Instant> {
        let inner = self.inner.as_ref()?;
        let mut at = inner.rtc_timeout;
        if let Some(stun) = inner.stun.as_ref().and_then(StunClient::next_wake) {
            at = at.min(stun);
        }
        Some(at.min(inner.deadline()))
    }

    /// Reads what socket `fd` has (up to 64 datagrams).
    pub fn readable(&mut self, fd: RawFd, now: Instant) {
        self.with(now, |inner, events, stats| {
            match inner
                .sockets
                .iter()
                .position(|s| s.socket.as_raw_fd() == fd)
            {
                Some(i) => inner.receive(i, events, stats),
                None => Ok(()),
            }
        });
    }

    /// Drives timers: str0m's, STUN retransmits and the peer's deadlines.
    pub fn timeout(&mut self, now: Instant) {
        self.with(now, |inner, events, stats| {
            inner.timeout(now, events, stats)
        });
    }

    /// Queues a message on an open channel. One that would take the queue past [`MAX_OVERFLOW`] is
    /// refused, not queued.
    pub fn send(
        &mut self,
        chan: Chan,
        binary: bool,
        data: &[u8],
        now: Instant,
    ) -> Result<(), SendError> {
        if data.len() > MAX_MESSAGE {
            return Err(SendError::TooLarge);
        }
        if data.is_empty() {
            return Err(SendError::Empty);
        }
        let mut out = Err(SendError::NotOpen);
        self.with(now, |inner, events, stats| {
            let slot = &mut inner.slots[chan.index()];
            if !slot.is_open() {
                return Ok(());
            }
            if slot.overflow_bytes + data.len() as u64 > MAX_OVERFLOW {
                out = Err(SendError::Overflow);
                return Ok(());
            }
            slot.overflow_bytes += data.len() as u64;
            slot.overflow.push_back((binary, data.to_vec()));
            inner.flush(events, stats)?;
            out = Ok(());
            Ok(())
        });
        out
    }

    /// Closes one channel (Node closed its side). Closing `rpc`, or a guest's `http`, ends the
    /// peer.
    pub fn close_channel(&mut self, chan: Chan, now: Instant) {
        self.with(now, |inner, events, stats| {
            let slot = &mut inner.slots[chan.index()];
            let Some(id) = slot.id.filter(|_| !slot.closed) else {
                return Ok(());
            };
            if chan == inner.main() {
                inner.say_closed(events, stats);
                return Err(CloseReason::RpcClosed);
            }
            inner.rtc.direct_api().close_data_channel(id);
            inner.channel_closed(chan, events)?;
            inner.drain(events, stats)
        });
    }

    /// Ends the peer (revoke, expiry, shutdown).
    pub fn close(&mut self, now: Instant) {
        self.with(now, |inner, events, stats| {
            inner.say_closed(events, stats);
            Err(CloseReason::Closed)
        });
    }

    pub fn poll_event(&mut self) -> Option<PeerEvent> {
        self.events.pop_front()
    }

    pub fn is_ended(&self) -> bool {
        self.inner.is_none()
    }

    pub fn stats(&self) -> PeerStats {
        self.stats
    }

    /// Runs `f` on the live peer under `catch_unwind`; an error or a panic ends the peer.
    fn with(
        &mut self,
        now: Instant,
        f: impl FnOnce(&mut Inner, &mut Events, &mut PeerStats) -> Step,
    ) {
        let Some(inner) = self.inner.as_mut() else {
            return;
        };
        let (events, stats) = (&mut self.events, &mut self.stats);
        let result = catch_unwind(AssertUnwindSafe(|| {
            #[cfg(test)]
            if std::mem::take(&mut inner.panic_next) {
                panic!("test: panic inside the peer");
            }
            f(inner, events, stats)?;
            inner.check(now)
        }));
        let reason = match result {
            Ok(Ok(())) => return,
            Ok(Err(reason)) => reason,
            Err(_) => CloseReason::Panic,
        };
        self.end(reason);
    }

    fn end(&mut self, reason: CloseReason) {
        let Some(inner) = self.inner.take() else {
            return;
        };
        for chan in Chan::ALL {
            if inner.slots[chan.index()].is_open() {
                self.events.push_back(PeerEvent::ChannelClosed(chan));
            }
        }
        self.events.push_back(PeerEvent::Ended(Ended {
            reason,
            ice_connected: inner.ice_connected,
            dtls_connected: inner.dtls_connected,
        }));
        // A str0m destructor that panics after an earlier panic must not unwind into the loop.
        let _ = catch_unwind(AssertUnwindSafe(move || drop(inner)));
    }

    /// Answering a phone's offer on loopback, not connected.
    #[cfg(test)]
    pub(crate) fn for_test(now: Instant) -> Peer {
        Peer::answer(&tests::offer(), tests::local(), now).unwrap()
    }

    #[cfg(test)]
    fn panic_next_call(&mut self) {
        if let Some(inner) = self.inner.as_mut() {
            inner.panic_next = true;
        }
    }
}

impl Inner {
    fn new(offer: SdpOffer, options: PeerOptions, now: Instant) -> Result<Inner, OfferRefusal> {
        let config = f10_rtc_core::f10_rtc_config().map_err(|_| OfferRefusal::Internal)?;
        let mut rtc = f10_rtc_core::build(config, now).map_err(|_| OfferRefusal::Internal)?;
        let mut sockets = Vec::new();
        for socket in sockets::bind(options.reach) {
            if let Ok(c) = Candidate::host(socket.local, "udp")
                && rtc.add_local_candidate(c).is_some()
            {
                sockets.push(socket);
            }
        }
        if sockets.is_empty() {
            return Err(OfferRefusal::NoAddress);
        }
        let mut inner = Inner {
            rtc,
            sockets,
            offer: Some(offer),
            stun: None,
            srflx: Vec::new(),
            created: now,
            rtc_timeout: now,
            slots: Default::default(),
            turn: 0,
            ice_connected: false,
            dtls_connected: false,
            last_inbound: None,
            buf: vec![0; RECV_BUFFER],
            #[cfg(test)]
            panic_next: false,
            options,
        };
        if inner.options.reach == Reach::Remote && !inner.options.stun.is_empty() {
            let mut client = StunClient::new(now, true);
            let bases: Vec<SocketAddr> = inner.sockets.iter().map(|s| s.local).collect();
            let sends = client.resolved(now, &inner.options.stun, &bases);
            inner.send_stun(sends);
            inner.stun = Some(client);
        }
        Ok(inner)
    }

    /// Answers once gathering is done.
    fn after_gather(&mut self, events: &mut Events) -> Step {
        if self.stun.as_ref().is_some_and(|s| !s.is_complete()) {
            return Ok(());
        }
        let Some(offer) = self.offer.take() else {
            return Ok(());
        };
        let answer = self
            .rtc
            .sdp_api()
            .accept_offer(offer)
            .map_err(|_| CloseReason::Refused(OfferRefusal::Sdp))?
            .to_sdp_string();
        offer_checks::check_answer(&answer).map_err(CloseReason::Refused)?;
        events.push_back(PeerEvent::Answer(answer));
        Ok(())
    }

    /// The channel whose life is the peer's.
    fn main(&self) -> Chan {
        if self.options.guest {
            Chan::Http
        } else {
            Chan::Rpc
        }
    }

    fn deadline(&self) -> Instant {
        if self.options.pairing {
            return self.created + PAIRING_LIFETIME;
        }
        match self.last_inbound {
            Some(at) => at + IDLE_TIMEOUT,
            None => self.created + CONNECT_TIMEOUT,
        }
    }

    /// Tells the client the connection is over, for a peer about to end: sent once and never waited
    /// for, so the peer ends whether or not it arrives.
    fn say_closed(&mut self, events: &mut Events, stats: &mut PeerStats) {
        let _ = self.rtc.close();
        let _ = self.drain(events, stats);
    }

    fn check(&mut self, now: Instant) -> Step {
        if now >= self.deadline() {
            return Err(match (self.options.pairing, self.last_inbound) {
                (true, _) => CloseReason::PairingEnded,
                (false, Some(_)) => CloseReason::Idle,
                (false, None) => CloseReason::ConnectTimeout,
            });
        }
        if !self.rtc.is_alive() {
            return Err(CloseReason::RemoteClosed);
        }
        Ok(())
    }

    fn timeout(&mut self, now: Instant, events: &mut Events, stats: &mut PeerStats) -> Step {
        if let Some(stun) = self.stun.as_mut() {
            let sends = stun.tick(now);
            self.send_stun(sends);
            self.after_gather(events)?;
        }
        self.rtc
            .handle_input(Input::Timeout(now))
            .map_err(|e| reason_of(&e))?;
        self.drain(events, stats)?;
        self.flush(events, stats)
    }

    fn send_stun(&self, sends: Vec<f10_rtc_core::stun::Send>) {
        for s in sends {
            // A lost request is retransmitted; a refused one costs only that srflx.
            let _ = self.sockets[s.socket].socket.send_to(&s.bytes, s.server);
        }
    }

    fn receive(&mut self, i: usize, events: &mut Events, stats: &mut PeerStats) -> Step {
        for _ in 0..RECV_BATCH {
            let Some(socket) = self.sockets.get(i) else {
                return Ok(());
            };
            let local = socket.local;
            let (n, source) = match socket.socket.recv_from(&mut self.buf) {
                Ok(r) => r,
                Err(e) if e.kind() == ErrorKind::Interrupted => continue,
                // WouldBlock, or an ICMP error (ECONNREFUSED); ICE copes with lost paths.
                Err(_) => break,
            };
            let now = Instant::now();
            if !self.options.reach.allows(source.ip()) {
                stats.dropped_source += 1;
                continue;
            }
            if let Some(stun) = self.stun.as_mut() {
                match stun.demux(now, i, source, &self.buf[..n]) {
                    Demux::NotOurs => {}
                    Demux::Consumed => {
                        self.after_gather(events)?;
                        continue;
                    }
                    Demux::Srflx { mapped, base } => {
                        if self.offer.is_some()
                            && let Ok(c) = Candidate::server_reflexive(mapped, base, "udp")
                            && self.rtc.add_local_candidate(c.clone()).is_some()
                        {
                            self.srflx.push((c, base));
                        }
                        self.after_gather(events)?;
                        continue;
                    }
                }
            }
            if self.offer.is_some() {
                // Not answered yet: nobody can have our address.
                continue;
            }
            let Ok(contents) = self.buf[..n].try_into() else {
                continue;
            };
            let input = Input::Receive(
                now,
                Receive {
                    proto: Protocol::Udp,
                    source,
                    destination: local,
                    contents,
                },
            );
            // Only ICE-authenticated sources (holders of a signed offer's credentials) reach dimpl.
            if !self.rtc.accepts(&input) {
                stats.dropped_unverified += 1;
                continue;
            }
            if self.options.guest && self.last_inbound.is_some() {
                self.last_inbound = Some(now);
            }
            self.rtc.handle_input(input).map_err(|e| reason_of(&e))?;
            let invalidated = stats.invalidated;
            self.drain(events, stats)?;
            if stats.invalidated != invalidated {
                // Socket indices shifted: `i` may now name another socket.
                break;
            }
        }
        self.flush(events, stats)
    }

    /// Runs str0m until it only has a timeout left (str0m's drain rule).
    fn drain(&mut self, events: &mut Events, stats: &mut PeerStats) -> Step {
        loop {
            match self.rtc.poll_output().map_err(|e| reason_of(&e))? {
                Output::Timeout(t) => {
                    self.rtc_timeout = t;
                    self.settle(events);
                    return Ok(());
                }
                Output::Transmit(t) => {
                    let Some(i) = self.sockets.iter().position(|s| s.local == t.source) else {
                        continue;
                    };
                    // A full socket buffer drops the datagram; SCTP retransmits.
                    if let Err(e) = self.sockets[i].socket.send_to(&t.contents, t.destination)
                        && sockets::address_left(&e, t.source, sockets::bindable)
                    {
                        self.invalidate(i, stats);
                    }
                }
                Output::Event(e) => self.on_event(e, events)?,
            }
        }
    }

    /// Drops socket `i` and its candidates: its address left the host (Wi-Fi gone). Without this
    /// str0m keeps sending on the dead pair until its checks time out (~23 s, p1 §2.2).
    fn invalidate(&mut self, i: usize, stats: &mut PeerStats) {
        let socket = self.sockets.remove(i);
        let mut dead: Vec<Candidate> = Candidate::host(socket.local, "udp").into_iter().collect();
        dead.extend(
            self.srflx
                .iter()
                .filter(|(_, b)| *b == socket.local)
                .map(|(c, _)| c.clone()),
        );
        self.srflx.retain(|(_, b)| *b != socket.local);
        for c in &dead {
            self.rtc.direct_api().invalidate_candidate(c);
        }
        stats.invalidated += 1;
    }

    fn on_event(&mut self, event: Event, events: &mut Events) -> Step {
        match event {
            Event::IceConnectionStateChange(
                IceConnectionState::Connected | IceConnectionState::Completed,
            ) => {
                if !self.ice_connected {
                    self.ice_connected = true;
                    events.push_back(PeerEvent::IceConnected);
                }
            }
            Event::Connected => self.dtls_connected = true,
            Event::ChannelOpen(id, label) => self.channel_open(id, &label, events)?,
            Event::ChannelData(d) => {
                let Some(chan) = self.chan_of(d.id) else {
                    return Ok(());
                };
                match chan {
                    Chan::Auth if d.data.len() > MAX_AUTH_MESSAGE => {
                        return Err(CloseReason::AuthMessageTooLarge);
                    }
                    Chan::Rpc => self.last_inbound = Some(Instant::now()),
                    _ => {}
                }
                events.push_back(PeerEvent::Message {
                    chan,
                    binary: d.binary,
                    data: d.data,
                });
            }
            Event::ChannelClose(id) => {
                if let Some(chan) = self.chan_of(id) {
                    self.channel_closed(chan, events)?;
                }
            }
            _ => {}
        }
        Ok(())
    }

    /// Exact label, no subprotocol, reliable and ordered, one of each kind per peer; nothing on a
    /// pairing peer (r5 P5, P6). Anything else is closed and never reaches Node; `rpc` or
    /// `f10-auth` from a guest, however formed, ends the peer.
    fn channel_open(&mut self, id: ChannelId, label: &str, events: &mut Events) -> Step {
        if self.options.guest
            && !self.options.pairing
            && Chan::from_label(label).is_some_and(|c| c != Chan::Http)
        {
            return Err(CloseReason::GuestChannel);
        }
        let well_formed = self.rtc.channel(id).is_some_and(|c| {
            c.config().is_some_and(|c| {
                c.protocol.is_empty() && c.ordered && matches!(c.reliability, Reliability::Reliable)
            })
        });
        let chan = Chan::from_label(label).filter(|c| !self.slots[c.index()].used);
        let Some(chan) = chan.filter(|_| well_formed && !self.options.pairing) else {
            self.rtc.direct_api().close_data_channel(id);
            return Ok(());
        };
        let main = self.main();
        let slot = &mut self.slots[chan.index()];
        slot.id = Some(id);
        slot.used = true;
        if chan == main {
            self.last_inbound = Some(Instant::now());
        }
        events.push_back(PeerEvent::ChannelOpen(chan));
        Ok(())
    }

    fn channel_closed(&mut self, chan: Chan, events: &mut Events) -> Step {
        let main = self.main();
        let slot = &mut self.slots[chan.index()];
        if slot.closed {
            return Ok(());
        }
        slot.closed = true;
        slot.overflow.clear();
        slot.overflow_bytes = 0;
        events.push_back(PeerEvent::ChannelClosed(chan));
        if chan == main {
            return Err(CloseReason::RpcClosed);
        }
        Ok(())
    }

    fn chan_of(&self, id: ChannelId) -> Option<Chan> {
        Chan::ALL
            .into_iter()
            .find(|c| self.slots[c.index()].id == Some(id) && !self.slots[c.index()].closed)
    }

    /// Writes queued messages into str0m while it takes them, in a local session up to
    /// [`LOCAL_UNACKED`].
    fn flush(&mut self, events: &mut Events, stats: &mut PeerStats) -> Step {
        let limit = match self.options.reach {
            Reach::Local => LOCAL_UNACKED,
            Reach::Remote => u64::MAX,
        };
        let open = self.slots.iter().filter(|s| s.is_open());
        let mut unacked: u64 = open.map(|s| s.in_str0m).sum();
        let mut wrote = false;
        let turn = self.turn;
        for index in (0..3).map(|i| (turn + i) % 3) {
            let slot = &mut self.slots[index];
            let Some(id) = slot.id.filter(|_| !slot.closed) else {
                continue;
            };
            while let Some((binary, data)) = slot.overflow.front() {
                let n = data.len() as u64;
                let small = slot.in_str0m + n <= LOCAL_ALWAYS;
                if unacked >= limit && !small {
                    break;
                }
                let Some(mut channel) = self.rtc.channel(id) else {
                    break;
                };
                if !channel.write(*binary, data).map_err(|e| reason_of(&e))? {
                    break;
                }
                slot.overflow_bytes -= n;
                slot.in_str0m += n;
                unacked += n;
                if unacked >= limit && !small {
                    self.turn = (index + 1) % 3;
                }
                slot.overflow.pop_front();
                wrote = true;
            }
        }
        if wrote {
            self.drain(events, stats)
        } else {
            Ok(())
        }
    }

    /// Credits what left str0m's buffers since the last settle.
    fn settle(&mut self, events: &mut Events) {
        for chan in Chan::ALL {
            let slot = &mut self.slots[chan.index()];
            let Some(id) = slot.id.filter(|_| !slot.closed && slot.in_str0m > 0) else {
                continue;
            };
            let Some(mut channel) = self.rtc.channel(id) else {
                continue;
            };
            // str0m's amount also counts its own DCEP messages: a credit is never early, only late.
            let left = slot
                .in_str0m
                .saturating_sub(channel.buffered_amount() as u64);
            if left > 0 {
                slot.in_str0m -= left;
                events.push_back(PeerEvent::Credit { chan, bytes: left });
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

    thread_local! {
        pub(super) static PANIC_IN_ANSWER: Cell<bool> = const { Cell::new(false) };
    }

    pub(super) fn offer() -> String {
        let config = f10_rtc_core::f10_rtc_config().unwrap();
        let mut rtc = f10_rtc_core::build(config, Instant::now()).unwrap();
        let mut api = rtc.sdp_api();
        api.add_channel("rpc".into());
        let (offer, _) = api.apply().unwrap();
        offer.to_sdp_string()
    }

    pub(super) fn local() -> PeerOptions {
        PeerOptions {
            reach: Reach::Local,
            pairing: false,
            guest: false,
            stun: Vec::new(),
        }
    }

    #[test]
    fn answers_at_once_without_stun() {
        let now = Instant::now();
        let mut peer = Peer::answer(&offer(), local(), now).unwrap();
        let Some(PeerEvent::Answer(answer)) = peer.poll_event() else {
            panic!("no answer");
        };
        assert!(answer.contains("a=setup:passive"));
        assert!(!peer.fds().is_empty());
        assert!(peer.next_wake().unwrap() <= now + CONNECT_TIMEOUT);
    }

    #[test]
    fn a_panic_ends_only_that_peer() {
        let now = Instant::now();
        let mut a = Peer::answer(&offer(), local(), now).unwrap();
        let mut b = Peer::answer(&offer(), local(), now).unwrap();
        a.panic_next_call();
        a.timeout(now);
        b.timeout(now);
        assert!(a.is_ended() && a.fds().is_empty());
        let last = std::iter::from_fn(|| a.poll_event()).last();
        assert_eq!(
            last,
            Some(PeerEvent::Ended(Ended {
                reason: CloseReason::Panic,
                ice_connected: false,
                dtls_connected: false
            }))
        );
        // Calls after the panic are no-ops, never a reuse of the Rtc.
        a.timeout(now);
        assert_eq!(a.send(Chan::Rpc, true, b"x", now), Err(SendError::NotOpen));
        assert!(!b.is_ended());
    }

    #[test]
    fn a_panic_while_answering_is_internal() {
        PANIC_IN_ANSWER.set(true);
        assert_eq!(
            Peer::answer(&offer(), local(), Instant::now()).err(),
            Some(OfferRefusal::Internal)
        );
        assert!(Peer::answer(&offer(), local(), Instant::now()).is_ok());
    }

    #[test]
    fn deadlines_end_unconnected_and_pairing_peers() {
        let now = Instant::now();
        let mut peer = Peer::answer(&offer(), local(), now).unwrap();
        peer.timeout(now + CONNECT_TIMEOUT);
        let last = std::iter::from_fn(|| peer.poll_event()).last();
        assert!(
            matches!(last, Some(PeerEvent::Ended(e)) if e.reason == CloseReason::ConnectTimeout)
        );

        let pairing = PeerOptions {
            pairing: true,
            ..local()
        };
        let mut peer = Peer::answer(&offer(), pairing, now).unwrap();
        assert!(peer.next_wake().unwrap() <= now + PAIRING_LIFETIME);
        peer.timeout(now + PAIRING_LIFETIME);
        let last = std::iter::from_fn(|| peer.poll_event()).last();
        assert!(matches!(last, Some(PeerEvent::Ended(e)) if e.reason == CloseReason::PairingEnded));
    }

    #[test]
    fn refuses_before_str0m() {
        let now = Instant::now();
        let o = offer();
        let refused = |sdp: &str| Peer::answer(sdp, local(), now).err();
        assert_eq!(
            refused(&o.replace("a=setup:actpass", "a=setup:passive")),
            Some(OfferRefusal::Setup)
        );
        assert_eq!(
            refused(&o.replace("a=setup:actpass", "a=setup:active")),
            Some(OfferRefusal::Setup)
        );
        assert_eq!(
            refused(&o.replace("sha-256", "sha-1")),
            Some(OfferRefusal::Fingerprint)
        );
        let no_fp: String = o
            .split_inclusive('\n')
            .filter(|l| !l.starts_with("a=fingerprint:"))
            .collect();
        assert_eq!(refused(&no_fp), Some(OfferRefusal::Fingerprint));
        // str0m parses leniently; what it refuses at accept_offer ends the peer with no answer.
        let no_ice: String = o
            .split_inclusive('\n')
            .filter(|l| !l.starts_with("a=ice-"))
            .collect();
        match Peer::answer(&no_ice, local(), now) {
            Err(e) => assert_eq!(e, OfferRefusal::Sdp),
            Ok(mut peer) => {
                let events: Vec<_> = std::iter::from_fn(|| peer.poll_event()).collect();
                assert!(matches!(
                    events[..],
                    [PeerEvent::Ended(Ended {
                        reason: CloseReason::Refused(OfferRefusal::Sdp),
                        ..
                    })]
                ));
            }
        }
    }
}
