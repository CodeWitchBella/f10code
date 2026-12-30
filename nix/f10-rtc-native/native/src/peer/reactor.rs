//! The per-peer thread: poll(2) over the wake pipe and the host sockets, str0m driven to
//! quiescence after every input. Each iteration runs under `catch_unwind`; after a panic the `Rtc`
//! is dropped, never reused.

use std::borrow::Cow;
use std::collections::VecDeque;
use std::io::ErrorKind;
use std::net::{IpAddr, SocketAddr, ToSocketAddrs};
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use f10_rtc_core::gather::{self, HostSocket};
use f10_rtc_core::stun::{self, Demux, StunClient};
use str0m::change::{SdpAnswer, SdpPendingOffer};
use str0m::channel::{ChannelConfig, Reliability};
use str0m::net::{Protocol, Receive};
use str0m::{Candidate, Event, IceConnectionState, Input, Output, Rtc, RtcError};

use super::channels::{Channels, MAX_OVERFLOW};
use super::path::{self, CandidateType};
use super::{
    CHAN_AUTH, CHAN_HTTP, CHAN_RPC, Cmd, EventSink, FailReason, PeerEvent, PeerOptions, Shared,
    later_channel_label,
};
use crate::net::{ifaddrs, sys};

/// str0m has no "failed" ICE state; a pair that stays disconnected this long fails the peer.
const ICE_DISCONNECTED_LIMIT: Duration = Duration::from_secs(5);
/// Datagrams read per socket per wake.
const RECV_BATCH: usize = 64;
const RECV_BUFFER: usize = 4096;
/// Bounds the poll timeout so a far-off str0m timeout still re-checks the clock.
const MAX_WAIT: Duration = Duration::from_secs(1);
/// str0m reports the selected pair only in its periodic peer stats.
const STATS_INTERVAL: Duration = Duration::from_secs(1);

pub(super) fn spawn(
    shared: Arc<Shared>,
    options: PeerOptions,
    sink: EventSink,
) -> std::io::Result<JoinHandle<()>> {
    std::thread::Builder::new()
        .name("f10-rtc-peer".into())
        .spawn(move || run(shared, options, sink))
}

enum Flow {
    Continue,
    Stop,
}

struct Reactor {
    shared: Arc<Shared>,
    options: PeerOptions,
    sink: EventSink,
    rtc: Rtc,
    sockets: Vec<HostSocket>,
    /// Local addresses that left the host; their candidates are invalidated. The sockets stay (so
    /// socket indices never shift) but str0m no longer sends from them.
    gone: Vec<SocketAddr>,
    /// Server-reflexive candidates and their base, to invalidate with it.
    srflx: Vec<(Candidate, SocketAddr)>,
    pending: Option<SdpPendingOffer>,
    chans: Channels,
    next_timeout: Instant,
    disconnected_since: Option<Instant>,
    closing: bool,
    /// Set when gathering starts and kept: its mappings type the selected path.
    stun: Option<StunClient>,
    gather_done: bool,
    /// (local, remote) of the last selected pair str0m reported.
    selected: Option<(SocketAddr, SocketAddr)>,
    remote_candidates: Vec<(SocketAddr, CandidateType)>,
    /// Commands taken from the queue and not yet applied; `end` answers those left when the
    /// reactor stops partway through a batch.
    batch: VecDeque<Cmd>,
    fds: Vec<i32>,
    ready: Vec<bool>,
    buf: Vec<u8>,
}

fn run(shared: Arc<Shared>, options: PeerOptions, mut sink: EventSink) {
    let built = catch_unwind(AssertUnwindSafe(build_rtc));
    let rtc = match built {
        Ok(Ok(rtc)) => rtc,
        Ok(Err(_)) => return end(&shared, &mut sink, Some(FailReason::Internal), &[], []),
        Err(_) => return end(&shared, &mut sink, Some(FailReason::Panic), &[], []),
    };
    let mut reactor = Reactor {
        shared: shared.clone(),
        options,
        sink,
        rtc,
        sockets: Vec::new(),
        gone: Vec::new(),
        srflx: Vec::new(),
        pending: None,
        chans: Channels::default(),
        next_timeout: Instant::now(),
        disconnected_since: None,
        closing: false,
        stun: None,
        gather_done: false,
        selected: None,
        remote_candidates: Vec::new(),
        batch: VecDeque::new(),
        fds: Vec::new(),
        ready: Vec::new(),
        buf: vec![0; RECV_BUFFER],
    };
    let failure = loop {
        match catch_unwind(AssertUnwindSafe(|| reactor.iteration())) {
            Ok(Ok(Flow::Continue)) => {}
            Ok(Ok(Flow::Stop)) => break None,
            Ok(Err(reason)) => break Some(reason),
            Err(_) => break Some(FailReason::Panic),
        }
    };
    let open: Vec<u8> = [CHAN_RPC, CHAN_HTTP, CHAN_AUTH]
        .into_iter()
        .filter(|&c| {
            let chan = reactor.chans.get(c);
            chan.open && !chan.closed
        })
        .collect();
    // Drops the Rtc and closes the sockets before the last event; a str0m destructor that panics
    // after an earlier panic must not skip `Closed`.
    let Reactor {
        mut sink,
        rtc,
        sockets,
        pending,
        chans,
        batch,
        ..
    } = reactor;
    let _ = catch_unwind(AssertUnwindSafe(move || {
        drop((rtc, sockets, pending, chans))
    }));
    end(&shared, &mut sink, failure, &open, batch);
}

/// Emits the closing events and marks the peer ended. Offer and path requests nobody applied (left
/// in `batch` or still queued) are answered with an error; other commands are dropped.
fn end(
    shared: &Shared,
    sink: &mut EventSink,
    failure: Option<FailReason>,
    open: &[u8],
    batch: impl IntoIterator<Item = Cmd>,
) {
    let queued = shared.end();
    shared.open.store(0, Ordering::Release);
    let reason = failure.unwrap_or(FailReason::Internal);
    // The sink is the embedder's code; a panic there must not escape the thread either.
    let _ = catch_unwind(AssertUnwindSafe(|| {
        for cmd in batch.into_iter().chain(queued) {
            match cmd {
                Cmd::FinishOffer(reply) => reply(Err(reason)),
                Cmd::SelectedPath(reply) => reply(Err(reason)),
                _ => {}
            }
        }
        if let Some(reason) = failure {
            sink(PeerEvent::Failed(reason));
        }
        for &chan in open {
            sink(PeerEvent::ChannelClosed(chan));
        }
        sink(PeerEvent::Closed);
    }));
}

fn build_rtc() -> Result<Rtc, f10_rtc_core::ConfigError> {
    let config = f10_rtc_core::f10_rtc_config()?.set_stats_interval(Some(STATS_INTERVAL));
    f10_rtc_core::build(config, Instant::now())
}

fn fail_of(err: &RtcError) -> FailReason {
    match err {
        RtcError::Dtls(_) | RtcError::RemoteSdp(_) => FailReason::Dtls,
        RtcError::Sctp(_) => FailReason::Sctp,
        RtcError::Ice(_) => FailReason::Ice,
        _ => FailReason::Internal,
    }
}

impl Reactor {
    fn iteration(&mut self) -> Result<Flow, FailReason> {
        let now = Instant::now();
        let mut deadline = self.next_timeout.min(now + MAX_WAIT);
        if let Some(since) = self.disconnected_since {
            deadline = deadline.min(since + ICE_DISCONNECTED_LIMIT);
        }
        if let Some(at) = self.stun.as_ref().and_then(StunClient::next_wake) {
            deadline = deadline.min(at);
        }
        self.fds.clear();
        self.fds.push(self.shared.wake.read_fd());
        self.fds.extend(
            self.sockets
                .iter()
                .map(|s| std::os::fd::AsRawFd::as_raw_fd(&s.socket)),
        );
        sys::poll_readable(
            &self.fds,
            &mut self.ready,
            deadline.saturating_duration_since(now),
        )
        .map_err(|_| FailReason::Internal)?;
        if self.ready[0] {
            self.shared.wake.drain();
        }

        self.shared.take_cmds(&mut self.batch);
        while let Some(cmd) = self.batch.pop_front() {
            if let Flow::Stop = self.apply(cmd)? {
                return Ok(Flow::Stop);
            }
            self.drain()?;
        }

        for i in 0..self.sockets.len() {
            if self.ready.get(i + 1).copied().unwrap_or(false) {
                self.receive(i)?;
            }
        }

        if let Some(stun) = self.stun.as_mut() {
            let sends = stun.tick(Instant::now());
            self.send_stun(sends);
        }
        self.report_gathered();

        self.rtc
            .handle_input(Input::Timeout(Instant::now()))
            .map_err(|e| fail_of(&e))?;
        self.drain()?;
        while self.chans.flush(&mut self.rtc).map_err(|e| fail_of(&e))? {
            self.drain()?;
        }

        if let Some(since) = self.disconnected_since
            && since.elapsed() >= ICE_DISCONNECTED_LIMIT
        {
            return Err(FailReason::Ice);
        }
        if !self.rtc.is_alive() {
            return if self.closing {
                Ok(Flow::Stop)
            } else {
                Err(FailReason::RemoteClosed)
            };
        }
        Ok(Flow::Continue)
    }

    fn apply(&mut self, cmd: Cmd) -> Result<Flow, FailReason> {
        match cmd {
            Cmd::StartGathering => {
                if self.stun.is_none() {
                    self.gather();
                    self.start_stun();
                    self.report_gathered();
                }
            }
            Cmd::StunResolved(servers) => {
                if let Some(stun) = self.stun.as_mut() {
                    let bases: Vec<SocketAddr> = self.sockets.iter().map(|s| s.local).collect();
                    let sends = stun.resolved(Instant::now(), &servers, &bases);
                    self.send_stun(sends);
                    self.report_gathered();
                }
            }
            Cmd::FinishOffer(reply) => {
                // Caught here, not by the iteration's catch_unwind, so the reply is still answered.
                let offer = catch_unwind(AssertUnwindSafe(|| self.offer()))
                    .unwrap_or(Err(FailReason::Panic));
                let failed = offer.as_ref().err().copied();
                reply(offer);
                if let Some(reason) = failed {
                    return Err(reason);
                }
            }
            Cmd::AcceptAnswer(sdp) => {
                let pending = self.pending.take().ok_or(FailReason::Answer)?;
                let answer = SdpAnswer::from_sdp_string(&path::normalize_candidates(&sdp))
                    .map_err(|_| FailReason::Answer)?;
                self.remote_candidates = path::sdp_candidates(&sdp);
                self.rtc
                    .sdp_api()
                    .accept_answer(pending, answer)
                    .map_err(|_| FailReason::Answer)?;
            }
            Cmd::Open(chan) => {
                let label = later_channel_label(chan).ok_or(FailReason::Internal)?;
                let id = self.rtc.direct_api().create_data_channel(ChannelConfig {
                    label: label.into(),
                    ordered: true,
                    reliability: Reliability::Reliable,
                    negotiated: None,
                    protocol: String::new(),
                });
                self.chans.get(chan).id = Some(id);
            }
            Cmd::Send { chan, binary, data } => {
                let c = self.chans.get(chan);
                // Commands are applied in a batch before the flush; flush before calling it an
                // overflow, so the cap counts only what str0m really refused.
                if c.open && !c.closed && !c.queue(binary, data) {
                    self.chans.flush(&mut self.rtc).map_err(|e| fail_of(&e))?;
                    if self.chans.get(chan).overflow_bytes > MAX_OVERFLOW {
                        return Err(FailReason::Overflow);
                    }
                }
            }
            Cmd::SetThreshold { chan, bytes } => self.chans.get(chan).acct.threshold = bytes,
            Cmd::SelectedPath(reply) => {
                let mappings = self.stun.as_ref().map_or(&[][..], |s| &s.mappings[..]);
                let typed = catch_unwind(AssertUnwindSafe(|| {
                    self.selected.map(|(local, remote)| {
                        path::type_pair(local, remote, mappings, &self.remote_candidates)
                    })
                }))
                .map_err(|_| FailReason::Panic);
                let failed = typed.is_err();
                reply(typed);
                if failed {
                    return Err(FailReason::Panic);
                }
            }
            Cmd::Close => {
                self.closing = true;
                let _ = self.rtc.close();
                let _ = self.drain();
                return Ok(Flow::Stop);
            }
            Cmd::Fail(reason) => return Err(reason),
            #[cfg(feature = "test-hooks")]
            Cmd::Panic => panic!("test hook: panic inside the reactor"),
        }
        Ok(Flow::Continue)
    }

    fn offer(&mut self) -> Result<String, FailReason> {
        let mut api = self.rtc.sdp_api();
        let id = api.add_channel_with_config(ChannelConfig {
            label: "rpc".into(),
            ordered: true,
            reliability: Reliability::Reliable,
            negotiated: None,
            protocol: String::new(),
        });
        let (offer, pending) = api.apply().ok_or(FailReason::Internal)?;
        self.chans.rpc.id = Some(id);
        self.pending = Some(pending);
        Ok(offer.to_sdp_string())
    }

    fn gather(&mut self) {
        let interfaces = ifaddrs::interfaces().unwrap_or_default();
        let addrs = gather::usable_addresses(&interfaces, self.options.loopback);
        for socket in gather::bind_all(&addrs, gather::RECEIVE_BUFFER) {
            if let Ok(candidate) = Candidate::host(socket.local, "udp")
                && self.rtc.add_local_candidate(candidate).is_some()
            {
                self.sockets.push(socket);
            }
        }
    }

    /// Starts the STUN client: a literal server address is used at once, a name resolves on a
    /// helper thread (a slow resolver must not block the reactor) that reports back as a command.
    fn start_stun(&mut self) {
        let now = Instant::now();
        let target = self.options.stun.as_deref().and_then(stun::parse_url);
        let Some((host, port)) = target.filter(|_| !self.sockets.is_empty()) else {
            self.stun = Some(StunClient::new(now, false));
            return;
        };
        let mut client = StunClient::new(now, true);
        if let Ok(ip) = host.parse::<IpAddr>() {
            let bases: Vec<SocketAddr> = self.sockets.iter().map(|s| s.local).collect();
            let sends = client.resolved(now, &[SocketAddr::new(ip, port)], &bases);
            self.stun = Some(client);
            self.send_stun(sends);
            return;
        }
        let shared = self.shared.clone();
        // Detached: a hung getaddrinfo keeps only this thread and `Shared` alive until it returns;
        // a peer that ended meanwhile refuses the command.
        let spawned = std::thread::Builder::new()
            .name("f10-rtc-stun-dns".into())
            .spawn(move || {
                let servers = (host.as_str(), port)
                    .to_socket_addrs()
                    .map(|a| a.collect())
                    .unwrap_or_default();
                let _ = shared.push(Cmd::StunResolved(servers));
            });
        if spawned.is_err() {
            client.resolved(now, &[], &[]);
        }
        self.stun = Some(client);
    }

    fn send_stun(&self, sends: Vec<stun::Send>) {
        for s in sends {
            // A lost request is retransmitted; a refused one costs only that srflx.
            let _ = self.sockets[s.socket].socket.send_to(&s.bytes, s.server);
        }
    }

    /// Emits `Gather { complete }` once, when the STUN client is done.
    fn report_gathered(&mut self) {
        if !self.gather_done && self.stun.as_ref().is_some_and(StunClient::is_complete) {
            self.gather_done = true;
            (self.sink)(PeerEvent::Gather {
                srflx: false,
                complete: true,
            });
        }
    }

    fn receive(&mut self, i: usize) -> Result<(), FailReason> {
        for _ in 0..RECV_BATCH {
            let (n, source) = match self.sockets[i].socket.recv_from(&mut self.buf) {
                Ok(r) => r,
                Err(e)
                    if e.kind() == ErrorKind::WouldBlock || e.kind() == ErrorKind::Interrupted =>
                {
                    break;
                }
                // ICMP errors (ECONNREFUSED) and the like surface here; ICE copes with lost paths.
                Err(_) => break,
            };
            if let Some(stun) = self.stun.as_mut() {
                match stun.demux(Instant::now(), i, source, &self.buf[..n]) {
                    Demux::NotOurs => {}
                    Demux::Consumed => {
                        self.report_gathered();
                        continue;
                    }
                    Demux::Srflx { mapped, base } => {
                        if let Ok(c) = Candidate::server_reflexive(mapped, base, "udp")
                            && self.rtc.add_local_candidate(c.clone()).is_some()
                        {
                            self.srflx.push((c, base));
                            (self.sink)(PeerEvent::Gather {
                                srflx: true,
                                complete: false,
                            });
                        }
                        self.report_gathered();
                        continue;
                    }
                }
            }
            let Ok(contents) = self.buf[..n].try_into() else {
                continue;
            };
            let input = Input::Receive(
                Instant::now(),
                Receive {
                    proto: Protocol::Udp,
                    source,
                    destination: self.sockets[i].local,
                    contents,
                },
            );
            if self.rtc.accepts(&input) {
                self.rtc.handle_input(input).map_err(|e| fail_of(&e))?;
                self.drain()?;
            }
        }
        Ok(())
    }

    /// Runs str0m until it only has a timeout left.
    fn drain(&mut self) -> Result<(), FailReason> {
        loop {
            match self.rtc.poll_output().map_err(|e| fail_of(&e))? {
                Output::Timeout(t) => {
                    self.next_timeout = t;
                    let low = self.chans.settle(&mut self.rtc, &self.shared.buffered);
                    for chan in [CHAN_RPC, CHAN_HTTP, CHAN_AUTH] {
                        if low[chan as usize] {
                            (self.sink)(PeerEvent::BufferedLow(chan));
                        }
                    }
                    return Ok(());
                }
                Output::Transmit(t) => {
                    if let Some(s) = self.sockets.iter().find(|s| s.local == t.source) {
                        // A full socket buffer drops the datagram; SCTP retransmits.
                        if let Err(e) = s.socket.send_to(&t.contents, t.destination)
                            && !self.gone.contains(&t.source)
                            && gather::address_left(&e, t.source, gather::bindable)
                        {
                            self.invalidate(t.source);
                        }
                    }
                }
                Output::Event(e) => self.on_event(e)?,
            }
        }
    }

    /// Drops the candidates on `local`: its address left the host (Wi-Fi gone), so ICE moves to
    /// another pair now instead of after its checks time out.
    fn invalidate(&mut self, local: SocketAddr) {
        self.gone.push(local);
        let mut dead: Vec<Candidate> = Candidate::host(local, "udp").into_iter().collect();
        dead.extend(
            self.srflx
                .iter()
                .filter(|(_, base)| *base == local)
                .map(|(c, _)| c.clone()),
        );
        self.srflx.retain(|(_, base)| *base != local);
        for c in &dead {
            self.rtc.direct_api().invalidate_candidate(c);
        }
    }

    fn on_event(&mut self, event: Event) -> Result<(), FailReason> {
        match event {
            Event::IceConnectionStateChange(state) => {
                // Only a working pair clears it: a Disconnected <-> Checking flip keeps the clock.
                self.disconnected_since = match state {
                    IceConnectionState::Disconnected => {
                        self.disconnected_since.or(Some(Instant::now()))
                    }
                    IceConnectionState::Connected | IceConnectionState::Completed => None,
                    _ => self.disconnected_since,
                };
            }
            Event::PeerStats(stats) => {
                if let Some(pair) = stats.selected_candidate_pair {
                    self.selected = Some((pair.local.addr, pair.remote.addr));
                }
            }
            Event::ChannelOpen(id, _) => match self.chans.by_id(id) {
                Some(chan) => {
                    let c = self.chans.get(chan);
                    if !c.open {
                        c.open = true;
                        self.shared.open.fetch_or(1 << chan, Ordering::AcqRel);
                        (self.sink)(PeerEvent::ChannelOpen(chan));
                    }
                }
                // Only the channels this side creates are carried.
                None => self.rtc.direct_api().close_data_channel(id),
            },
            Event::ChannelData(d) => {
                if let Some(chan) = self.chans.by_id(d.id)
                    && !self.chans.get(chan).closed
                {
                    // A text message is UTF-8 decoded with U+FFFD for bad sequences, as a browser does.
                    let data = if d.binary {
                        Cow::Borrowed(&d.data[..])
                    } else {
                        match String::from_utf8_lossy(&d.data) {
                            Cow::Borrowed(s) => Cow::Borrowed(s.as_bytes()),
                            Cow::Owned(s) => Cow::Owned(s.into_bytes()),
                        }
                    };
                    (self.sink)(PeerEvent::Message {
                        chan,
                        binary: d.binary,
                        data: &data,
                    });
                }
            }
            Event::ChannelClose(id) => {
                if let Some(chan) = self.chans.by_id(id) {
                    let c = self.chans.get(chan);
                    // Also a channel the other side refused before it opened.
                    // The buffered amount keeps what never left (and later sends that raced the
                    // close): like a browser's `bufferedAmount`, it doesn't reset on close.
                    if !c.closed {
                        c.closed = true;
                        c.overflow.clear();
                        c.overflow_bytes = 0;
                        self.shared.open.fetch_and(!(1 << chan), Ordering::AcqRel);
                        (self.sink)(PeerEvent::ChannelClosed(chan));
                    }
                }
            }
            _ => {}
        }
        Ok(())
    }
}
