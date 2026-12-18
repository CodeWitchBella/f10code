//! The per-peer thread: poll(2) over the wake pipe and the host sockets, str0m driven to
//! quiescence after every input. Each iteration runs under `catch_unwind`; after a panic the `Rtc`
//! is dropped, never reused.

use std::io::ErrorKind;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use aws_lc_rs::rand::{SecureRandom, SystemRandom};
use str0m::change::{SdpAnswer, SdpPendingOffer};
use str0m::channel::{ChannelConfig, Reliability};
use str0m::config::DtlsVersion;
use str0m::net::{Protocol, Receive};
use str0m::{
    Candidate, Event, IceConnectionState, IceCreds, Input, Output, Rtc, RtcConfig, RtcError,
};

use super::channels::Channels;
use super::gather::{self, HostSocket};
use super::{
    CHAN_HTTP, CHAN_RPC, Cmd, EventSink, FailReason, MAX_MESSAGE, PeerEvent, PeerOptions, Shared,
};
use crate::net::{ifaddrs, sys};

/// str0m has no "failed" ICE state; a pair that stays disconnected this long fails the peer.
const ICE_DISCONNECTED_LIMIT: Duration = Duration::from_secs(5);
/// Above JS's 1 MiB pause line, so `Channel::write` refuses only in a real overflow.
const SCTP_MAX_BUFFERED: usize = 2 * 1024 * 1024;
/// Datagrams read per socket per wake.
const RECV_BATCH: usize = 64;
const RECV_BUFFER: usize = 4096;
/// Bounds the poll timeout so a far-off str0m timeout still re-checks the clock.
const MAX_WAIT: Duration = Duration::from_secs(1);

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
    pending: Option<SdpPendingOffer>,
    chans: Channels,
    next_timeout: Instant,
    disconnected_since: Option<Instant>,
    closing: bool,
    fds: Vec<i32>,
    ready: Vec<bool>,
    buf: Vec<u8>,
}

fn run(shared: Arc<Shared>, options: PeerOptions, mut sink: EventSink) {
    let built = catch_unwind(AssertUnwindSafe(build_rtc));
    let rtc = match built {
        Ok(Ok(rtc)) => rtc,
        Ok(Err(_)) => return end(&shared, &mut sink, Some(FailReason::Internal), &[]),
        Err(_) => return end(&shared, &mut sink, Some(FailReason::Panic), &[]),
    };
    let mut reactor = Reactor {
        shared: shared.clone(),
        options,
        sink,
        rtc,
        sockets: Vec::new(),
        pending: None,
        chans: Channels::default(),
        next_timeout: Instant::now(),
        disconnected_since: None,
        closing: false,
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
    let open: Vec<u8> = [CHAN_RPC, CHAN_HTTP]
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
        ..
    } = reactor;
    let _ = catch_unwind(AssertUnwindSafe(move || {
        drop((rtc, sockets, pending, chans))
    }));
    end(&shared, &mut sink, failure, &open);
}

/// Emits the closing events and marks the peer ended. Pending commands are dropped (an unanswered
/// offer request learns of it through `Failed`/`Closed`).
fn end(shared: &Shared, sink: &mut EventSink, failure: Option<FailReason>, open: &[u8]) {
    shared.ended.store(true, Ordering::Release);
    shared.open.store(0, Ordering::Release);
    let pending = shared.take_cmds();
    // The sink is the embedder's code; a panic there must not escape the thread either.
    let _ = catch_unwind(AssertUnwindSafe(|| {
        for cmd in pending {
            if let Cmd::FinishOffer(reply) = cmd {
                reply(Err(failure.unwrap_or(FailReason::Internal)));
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

fn random_token(rng: &SystemRandom, len: usize) -> Result<String, ()> {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut bytes = vec![0u8; len];
    rng.fill(&mut bytes).map_err(|_| ())?;
    Ok(bytes
        .iter()
        .map(|b| ALPHABET[(b & 63) as usize] as char)
        .collect())
}

fn build_rtc() -> Result<Rtc, ()> {
    // str0m would draw ICE credentials from fastrand; the pwd keys MESSAGE-INTEGRITY, so it comes
    // from aws-lc's CSPRNG (ufrag 24 bits+, pwd 128 bits+ per RFC 8445 §5.3: 8 and 24 chars × 6 bits).
    let rng = SystemRandom::new();
    let creds = IceCreds {
        ufrag: random_token(&rng, 8)?,
        pass: random_token(&rng, 24)?,
    };
    let config = RtcConfig::new()
        .set_crypto_provider(Arc::new(str0m::crypto::from_feature_flags()))
        // Phase 6 flips this to Dtls13 together with the gateway; until then Pion (DTLS 1.2 only)
        // negotiates 1.2 through Auto.
        .set_dtls_version(DtlsVersion::Auto)
        .set_ice_lite(false)
        .set_sctp_max_message_size(MAX_MESSAGE as u32)
        .set_sctp_max_buffered_amount(SCTP_MAX_BUFFERED)
        .set_local_ice_credentials(creds);
    Ok(config.build(Instant::now()))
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

        for cmd in self.shared.take_cmds() {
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
                if self.sockets.is_empty() {
                    self.gather();
                }
                (self.sink)(PeerEvent::Gather {
                    srflx: false,
                    complete: true,
                });
            }
            Cmd::FinishOffer(reply) => {
                let mut api = self.rtc.sdp_api();
                let id = api.add_channel_with_config(ChannelConfig {
                    label: "rpc".into(),
                    ordered: true,
                    reliability: Reliability::Reliable,
                    negotiated: None,
                    protocol: String::new(),
                });
                match api.apply() {
                    Some((offer, pending)) => {
                        self.chans.rpc.id = Some(id);
                        self.pending = Some(pending);
                        reply(Ok(offer.to_sdp_string()));
                    }
                    None => {
                        reply(Err(FailReason::Internal));
                        return Err(FailReason::Internal);
                    }
                }
            }
            Cmd::AcceptAnswer(sdp) => {
                let pending = self.pending.take().ok_or(FailReason::Answer)?;
                let answer = SdpAnswer::from_sdp_string(&sdp).map_err(|_| FailReason::Answer)?;
                self.rtc
                    .sdp_api()
                    .accept_answer(pending, answer)
                    .map_err(|_| FailReason::Answer)?;
            }
            Cmd::OpenHttp => {
                let id = self.rtc.direct_api().create_data_channel(ChannelConfig {
                    label: "http".into(),
                    ordered: true,
                    reliability: Reliability::Reliable,
                    negotiated: None,
                    protocol: String::new(),
                });
                self.chans.http.id = Some(id);
            }
            Cmd::Send { chan, binary, data } => {
                let c = self.chans.get(chan);
                if c.open && !c.closed {
                    c.overflow.push_back((binary, data));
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

    fn gather(&mut self) {
        let interfaces = ifaddrs::interfaces().unwrap_or_default();
        let addrs = gather::usable_addresses(&interfaces, self.options.loopback);
        for socket in gather::bind_all(&addrs) {
            if let Ok(candidate) = Candidate::host(socket.local, "udp")
                && self.rtc.add_local_candidate(candidate).is_some()
            {
                self.sockets.push(socket);
            }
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
                    return Ok(());
                }
                Output::Transmit(t) => {
                    if let Some(s) = self.sockets.iter().find(|s| s.local == t.source) {
                        // A full socket buffer drops the datagram; SCTP retransmits.
                        let _ = s.socket.send_to(&t.contents, t.destination);
                    }
                }
                Output::Event(e) => self.on_event(e)?,
            }
        }
    }

    fn on_event(&mut self, event: Event) -> Result<(), FailReason> {
        match event {
            Event::IceConnectionStateChange(state) => {
                self.disconnected_since = match state {
                    IceConnectionState::Disconnected => {
                        self.disconnected_since.or(Some(Instant::now()))
                    }
                    _ => None,
                };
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
                // Only the two channels this side creates are carried.
                None => self.rtc.direct_api().close_data_channel(id),
            },
            Event::ChannelData(d) => {
                if let Some(chan) = self.chans.by_id(d.id)
                    && !self.chans.get(chan).closed
                {
                    (self.sink)(PeerEvent::Message {
                        chan,
                        binary: d.binary,
                        data: &d.data,
                    });
                }
            }
            Event::ChannelClose(id) => {
                if let Some(chan) = self.chans.by_id(id) {
                    let c = self.chans.get(chan);
                    // Also a channel the other side refused before it opened.
                    if !c.closed {
                        c.closed = true;
                        c.overflow.clear();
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
