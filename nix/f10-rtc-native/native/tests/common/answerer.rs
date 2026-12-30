//! An in-process str0m answerer: the gateway's shape (`f10_rtc_config()`, DTLS 1.3 only), or the
//! same on another DTLS version for the downgrade tests.

use std::net::UdpSocket;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{Receiver, Sender, channel};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use str0m::change::SdpOffer;
use str0m::config::DtlsVersion;
use str0m::net::{Protocol, Receive};
use str0m::{Candidate, Event, IceConnectionState, Input, Output, Rtc, RtcConfig};

/// The downgrade tests' answerer: the gateway's config with another DTLS version, built past
/// `f10_rtc_core::build`'s refusal.
fn build_with_version(config: RtcConfig, version: DtlsVersion) -> Rtc {
    config.set_dtls_version(version).build(Instant::now())
}

use super::AnswerSetup;

#[derive(Debug, Clone, PartialEq)]
pub enum AEv {
    Ice(IceConnectionState),
    Open(String),
    /// The negotiated DTLS version, once connected ("Dtls12"/"Dtls13").
    Connected(String),
    Data(String, Vec<u8>),
    Error(String),
}

pub struct Answerer {
    pub answer: String,
    pub rx: Receiver<AEv>,
    stop: Arc<AtomicBool>,
    /// While set the answerer reads nothing (so nothing the native peer sent is acknowledged).
    pub paused: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
}

impl Answerer {
    /// Answers `offer`; echoes every message back on its channel.
    pub fn start(offer: &str, version: DtlsVersion, setup: AnswerSetup) -> Answerer {
        Answerer::start_on(offer, version, setup, "127.0.0.1".parse().unwrap())
    }

    /// As `start`, with its one host candidate on `ip`.
    pub fn start_on(
        offer: &str,
        version: DtlsVersion,
        setup: AnswerSetup,
        ip: std::net::IpAddr,
    ) -> Answerer {
        // str0m answers an actpass offer with passive; an offer it reads as passive makes it active.
        let offer = match setup {
            AnswerSetup::Passive => offer.to_owned(),
            AnswerSetup::Active => offer.replace("a=setup:actpass", "a=setup:passive"),
        };
        let config = f10_rtc_core::f10_rtc_config().unwrap();
        let mut rtc = match version {
            DtlsVersion::Dtls13 => f10_rtc_core::build(config, Instant::now()).unwrap(),
            other => build_with_version(config, other),
        };
        let socket = UdpSocket::bind((ip, 0)).unwrap();
        let local = socket.local_addr().unwrap();
        rtc.add_local_candidate(Candidate::host(local, "udp").unwrap())
            .unwrap();
        let answer = rtc
            .sdp_api()
            .accept_offer(SdpOffer::from_sdp_string(&offer).unwrap())
            .unwrap()
            .to_sdp_string();
        let (tx, rx) = channel();
        let stop = Arc::new(AtomicBool::new(false));
        let stop2 = stop.clone();
        let paused = Arc::new(AtomicBool::new(false));
        let paused2 = paused.clone();
        let thread = std::thread::spawn(move || run(rtc, socket, local, tx, stop2, paused2));
        Answerer {
            answer,
            rx,
            stop,
            paused,
            thread: Some(thread),
        }
    }

    pub fn expect(&self, pred: impl Fn(&AEv) -> bool, timeout: Duration) -> Option<AEv> {
        let deadline = Instant::now() + timeout;
        while let Some(left) = deadline.checked_duration_since(Instant::now()) {
            match self.rx.recv_timeout(left) {
                Ok(e) if pred(&e) => return Some(e),
                Ok(_) => {}
                Err(_) => return None,
            }
        }
        None
    }

    /// Every event within `window`.
    pub fn collect(&self, window: Duration) -> Vec<AEv> {
        let deadline = Instant::now() + window;
        let mut seen = Vec::new();
        while let Some(left) = deadline.checked_duration_since(Instant::now()) {
            match self.rx.recv_timeout(left) {
                Ok(e) => seen.push(e),
                Err(_) => break,
            }
        }
        seen
    }
}

impl Drop for Answerer {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

fn run(
    mut rtc: Rtc,
    socket: UdpSocket,
    local: std::net::SocketAddr,
    tx: Sender<AEv>,
    stop: Arc<AtomicBool>,
    paused: Arc<AtomicBool>,
) {
    let mut buf = vec![0u8; 4096];
    let mut reported = false;
    while !stop.load(Ordering::Relaxed) {
        if paused.load(Ordering::Relaxed) {
            std::thread::sleep(Duration::from_millis(5));
            continue;
        }
        let timeout = match rtc.poll_output() {
            Ok(Output::Timeout(t)) => t,
            Ok(Output::Transmit(t)) => {
                let _ = socket.send_to(&t.contents, t.destination);
                continue;
            }
            Ok(Output::Event(e)) => {
                match e {
                    Event::IceConnectionStateChange(state) => {
                        let _ = tx.send(AEv::Ice(state));
                    }
                    Event::ChannelOpen(_, label) => {
                        let _ = tx.send(AEv::Open(label));
                    }
                    Event::ChannelData(d) => {
                        let label = rtc
                            .channel(d.id)
                            .and_then(|c| c.config().map(|c| c.label.clone()))
                            .unwrap_or_default();
                        if let Some(mut ch) = rtc.channel(d.id) {
                            let _ = ch.write(d.binary, &d.data);
                        }
                        let _ = tx.send(AEv::Data(label, d.data));
                    }
                    Event::Connected if !reported => {
                        reported = true;
                        let v = rtc.direct_api().dtls_protocol_version();
                        let _ = tx.send(AEv::Connected(format!("{v:?}")));
                    }
                    _ => {}
                }
                continue;
            }
            Err(e) => {
                let _ = tx.send(AEv::Error(e.to_string()));
                return;
            }
        };
        let wait = timeout
            .saturating_duration_since(Instant::now())
            .min(Duration::from_millis(20));
        let input = if wait.is_zero() {
            Input::Timeout(Instant::now())
        } else {
            socket.set_read_timeout(Some(wait)).unwrap();
            match socket.recv_from(&mut buf) {
                Ok((n, source)) => Input::Receive(
                    Instant::now(),
                    Receive {
                        proto: Protocol::Udp,
                        source,
                        destination: local,
                        contents: buf[..n].try_into().unwrap(),
                    },
                ),
                Err(_) => Input::Timeout(Instant::now()),
            }
        };
        if let Err(e) = rtc.handle_input(input) {
            let _ = tx.send(AEv::Error(e.to_string()));
            return;
        }
    }
}
