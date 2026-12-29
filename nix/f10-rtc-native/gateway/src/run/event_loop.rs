//! The event loop (design §3.1): one thread polls every peer's UDP sockets, the link to Node, the
//! desktop's parent fd, Node's pidfd, a wake pipe the worker threads (ntfy, dns) write, and a
//! signal pipe. Signaling crypto, the store and the replay windows live here, single owner.
//! `f10-auth` and the admin socket are served from `run/auth.rs`.

use std::collections::{HashMap, HashSet, VecDeque};
use std::io::{self, Read, Write};
use std::net::SocketAddr;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};
use std::os::unix::net::UnixStream;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicI32, Ordering};
use std::sync::mpsc::{self, Receiver, SyncSender, TrySendError};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use f10_rtc_core::net::sys::WakePipe;
use serde_json::{Value, json};

use super::hooks::Hooks;
use super::link::{
    self, FromNode, GatewayHello, GuestEntry, Identity, LinkState, NodeHello, Open, Outbox, Reader,
    SessionEntry, Status, ToNode,
};
use super::output::log;
use super::program::Program;
use super::stun_dns::Dns;
use super::supervisor::{NodeCommand, Supervisor};
use super::takeover::Stopped;
use super::updates::{TakeOver, UpdateState};
use crate::admin::server::AdminServer;
use crate::auth_channel::AuthChannel;
use crate::auth_probe::ProbeError;
use crate::hooks::listener::Delivery;
use crate::peers::{Chan, Peer, PeerEvent};
use crate::policy::{Policy, Source};
use crate::signaling::limits::{GuestBrowser, GuestPublishBudget, PeerSlots, RevokedReplyBudget};
use crate::signaling::local::{ParentLink, Request};
use crate::signaling::ntfy::{Category, Failure, Ntfy, Publisher, SubEvent, SubStop};
use crate::signaling::payload::PublicKeys;
use crate::signaling::replay::ReplayWindows;
use crate::store::file::StateDir;
use crate::store::{Device, Settings, State};
use crate::update::Refusal;
use crate::update::record::Updates;
use crate::update::stage::Checked;

/// Peers hold at most this many UDP sockets (`core::gather`'s cap).
pub const SOCKETS_PER_PEER: usize = 16;
/// Descriptors kept free of peers: link, parent, pidfd, pipes, state files, ntfy connections.
const FD_RESERVE: usize = 64;
/// Inbound bytes queued toward Node per channel before the peer is closed (design §3.3).
pub const RPC_INBOUND_CAP: usize = 8 << 20;
pub const HTTP_INBOUND_CAP: usize = 16 << 20;
const FLUSH_INTERVAL: Duration = Duration::from_secs(3600);
/// How soon a failed write of the state is tried again.
const SAVE_RETRY: Duration = Duration::from_secs(10);
const HOUSEKEEPING: Duration = Duration::from_secs(60);
/// With this set in a debug build, housekeeping runs every second.
pub const TEST_FAST_HOUSEKEEPING_ENV: &str = "F10_GATEWAY_TEST_FAST_HOUSEKEEPING";
/// A pair-answer waits this long for the new device mailbox to be read (the client reconnects
/// there at once, and an ntfy server may keep nothing for later subscribers).
pub const MAILBOX_OPEN_TIMEOUT: Duration = Duration::from_secs(15);
/// Longer than a device waits between tries (`RETRY_MAX_DELAY_MS` in client-runtime's
/// supervisor.ts), so one that keeps failing keeps the status from flapping.
const REFUSED_FOR: Duration = Duration::from_secs(6 * 60);
const SEEN_FRAME_IDS: usize = 512;
const LINK_READ_BUDGET: usize = 4 << 20;

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64)
}

/// Messages from worker threads.
pub(super) enum Msg {
    Sub {
        generation: u64,
        event: SubEvent,
    },
    Published {
        to: Ntfy,
        result: Result<(), Failure>,
    },
    Dns {
        url: String,
        addrs: Vec<SocketAddr>,
    },
    /// `settings.test` finished for request `id` on peer `peer`'s `f10-auth` channel.
    Probe {
        peer: u32,
        id: u64,
        result: Result<Value, ProbeError>,
    },
    /// A request for a webhook, from the `hooks` thread.
    Hook(Delivery),
    /// A worker checked the release Node staged.
    Staged {
        check: u64,
        version: String,
        outcome: Result<Checked, Refusal>,
    },
}

/// Where a peer's sealed answer goes.
pub(super) enum Reply {
    Ntfy { topic: String },
    Local { id: Value },
}

pub(super) enum PeerKind {
    /// A pair-offer for this link; the peer carries no channels.
    Pairing {
        link_id: String,
    },
    Session {
        session_id: String,
    },
}

/// What sealing the answer needs from the offer.
pub(super) struct OfferCtx {
    pub nonce: String,
    pub recipient: PublicKeys,
    pub label: Option<String>,
    pub prev: Option<Value>,
    pub query: String,
    /// The offer's reply topic (ntfy).
    pub reply: String,
}

pub(super) struct PeerEntry {
    pub peer: Peer,
    pub kind: PeerKind,
    /// The offer came over the parent fd (design §3.3; S4 review F9).
    pub local: bool,
    /// The guest's browser it pairs or carries. Kept here: the store may have dropped the record
    /// before the peer has ended.
    pub guest: Option<GuestBrowser>,
    pub offer: OfferCtx,
    /// Until the answer goes out.
    pub reply: Option<Reply>,
    pub pending: bool,
    pub attached: bool,
    /// Link chans of `rpc` and `http` once opened toward Node.
    pub chans: [Option<u32>; 2],
    pub rpc_open: bool,
    pub http_waiting: bool,
}

/// A pair-answer held until its device mailbox is read.
pub(super) struct Held {
    pub peer: u32,
    /// The new device's mailbox, which must be read first.
    pub mailbox: String,
    /// The offer's reply topic.
    pub reply: String,
    pub frame: Vec<u8>,
    pub deadline: Instant,
}

pub(super) struct NodeLink {
    socket: UnixStream,
    reader: Reader,
    pub state: LinkState,
    outbox: Outbox,
    /// HELLO is due by then.
    hello_by: Instant,
    /// How many STAGE_UPDATE came.
    pub staged: u32,
    /// The last GUESTS sent on this link.
    guests: Option<Vec<GuestEntry>>,
}

impl NodeLink {
    fn new(socket: UnixStream, now: Instant) -> Self {
        Self {
            socket,
            reader: Reader::default(),
            state: LinkState::default(),
            outbox: Outbox::default(),
            hello_by: now + link::HELLO_TIMEOUT,
            staged: 0,
            guests: None,
        }
    }

    pub fn send(&mut self, message: &ToNode) {
        self.outbox.push(message);
    }

    /// DATA bytes for `chan` that Node hasn't read yet.
    pub fn queued(&self, chan: u32) -> usize {
        self.outbox.queued(chan)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum Subscription {
    Off,
    /// Nothing to read (no mailbox yet), or connecting.
    Idle,
    Connecting,
    Live,
    Retrying(Failure),
}

pub(super) struct NtfyState {
    pub config: Option<Ntfy>,
    pub topics: Vec<String>,
    pub generation: u64,
    pub stop: Option<SubStop>,
    /// The stream of `generation` is open.
    open: bool,
    /// The open stream being replaced, until the newest one opens: ntfy may refuse that one for
    /// longer than devices wait, so until then this is what they are heard on.
    previous: Option<(u64, SubStop)>,
    pub status: Subscription,
    /// The last answer didn't go out, so no device can connect however well the subscription
    /// does. Cleared by the next one that does; see also [`NtfyState::forget_refused`].
    refused: Option<(Failure, Instant)>,
    pub open_topics: HashSet<String>,
    seen: VecDeque<String>,
    seen_set: HashSet<String>,
}

impl NtfyState {
    /// Why no device can connect through ntfy, as far as the last request each way shows.
    pub fn failure(&self) -> Option<Failure> {
        match &self.status {
            Subscription::Retrying(failure) => Some(*failure),
            Subscription::Live => self.refused.map(|(failure, _)| failure),
            Subscription::Off | Subscription::Idle | Subscription::Connecting => None,
        }
    }

    /// Nothing is sent just to ask again, so a refusal that passes by itself ends after a while.
    /// Refused access needs someone to change it, and stays until ntfy takes an answer.
    fn forget_refused(&mut self, now: Instant) {
        self.refused = self.refused.take_if(|(failure, at)| {
            matches!(
                failure.category,
                Category::Unauthorized | Category::Forbidden
            ) || now.saturating_duration_since(*at) < REFUSED_FOR
        });
    }
}

/// A failed write of the state.
pub(super) struct Unsaved {
    pub error: String,
    retry_at: Instant,
}

pub struct Startup {
    pub state: Option<State>,
    pub reset_at: Option<u64>,
    pub warnings: Vec<String>,
    pub node: NodeCommand,
    pub parent: Option<UnixStream>,
    pub policy: Policy,
    pub dev: bool,
    pub fence: &'static str,
    pub fd_limit: usize,
    /// Only where exiting starts the gateway again.
    pub program: Option<Program>,
    pub updates: Updates,
    /// Where Node keeps the versions it downloaded.
    pub runtimes: PathBuf,
    /// Last, as in `Gateway`: if `Gateway::new` fails, `node` (its fence holds the runtime dir)
    /// must drop before the state lock is released.
    pub dir: StateDir,
}

#[cfg(test)]
impl Startup {
    /// Starts no process: Node's command doesn't exist.
    pub(super) fn for_test(dir: StateDir, state: State, policy: Policy) -> Self {
        Self {
            updates: Updates::none(),
            runtimes: PathBuf::new(),
            dir,
            state: Some(state),
            reset_at: None,
            warnings: Vec::new(),
            node: NodeCommand {
                argv: vec!["/nonexistent".into()],
                link_fd: 8,
                pass_fds: Vec::new(),
                bootstrap: None,
                nofile_soft: None,
                fence: crate::fence::Fence::none(),
                output: None,
            },
            parent: None,
            policy,
            dev: false,
            fence: "none",
            fd_limit: 1024,
            program: None,
        }
    }
}

pub struct Gateway {
    pub(super) state: Option<State>,
    pub(super) reset_at: Option<u64>,
    pub(super) warnings: Vec<String>,
    pub(super) environment_mismatch: bool,
    dirty: bool,
    /// The last write failed: what is in memory isn't on disk.
    pub(super) unsaved: Option<Unsaved>,
    last_flush: Instant,
    next_housekeeping: Instant,
    housekeeping_every: Duration,
    /// Wall-clock ms; a field so tests can make it tick.
    clock: fn() -> u64,
    pub(super) policy: Policy,
    dev: bool,
    fence: &'static str,
    program: Option<Program>,
    pub(super) update: UpdateState,

    pub(super) sup: Supervisor,
    pub(super) link: Option<NodeLink>,
    pub(super) node_name: String,
    pub(super) node_server: String,
    pub(super) node_op: i64,

    pub(super) peers: HashMap<u32, PeerEntry>,
    next_peer: u32,
    chans: HashMap<u32, (u32, Chan)>,
    pub(super) slots: PeerSlots,
    pub(super) replay: ReplayWindows,
    pub(super) revoked_replies: RevokedReplyBudget,
    pub(super) guest_publishes: GuestPublishBudget,
    /// New session → the session it revokes when it first connects. In memory only: an older
    /// gateway refuses a state file with a field it doesn't know, so this can't be stored. A
    /// restart in between leaves the old session until it expires.
    pub(super) replaces: HashMap<String, String>,
    fd_budget: usize,

    pub(super) parent: Option<ParentLink>,
    pub(super) local_waits: HashMap<u32, Instant>,
    pub(super) held: Vec<Held>,

    pub(super) ntfy: NtfyState,
    publisher: Option<Publisher>,
    dns: Option<Dns>,
    stun_url: String,
    pub(super) stun_addrs: Vec<SocketAddr>,
    pub(super) tx: SyncSender<Msg>,
    rx: Receiver<Msg>,
    pub(super) wake: Arc<WakePipe>,

    /// `f10-auth` channels by peer; the admin socket; the peer running `settings.test`.
    pub(super) auth: HashMap<u32, AuthChannel>,
    pub(super) auth_check_at: Instant,
    pub(super) admin: Option<AdminServer>,
    pub(super) probe: Option<u32>,
    pub(super) hooks: Hooks,
    /// Installed when the loop starts.
    signals: Option<SignalPipe>,
    pub(super) shutdown: bool,
    reported_saving: bool,
    /// The first signal that asked for the stop ([`SignalPipe::drain`]).
    asked_at: Option<Instant>,
    /// Which program continues once Node has stopped; a stop signal still wins.
    pub(super) handing_over: Option<TakeOver>,
    /// Why the gateway refuses to serve; `run` returns it as an error (a non-zero exit).
    fatal: Option<String>,
    last_status: Option<(Status, bool)>,
    /// Last, so its lock is released after `sup` has stopped pasta and removed the runtime dir:
    /// a gateway starting for the same state dir meanwhile could otherwise lose both to it.
    pub(super) dir: StateDir,
}

/// Signals this close to the first are the same request: Ctrl+C reaches the gateway from the
/// terminal and again from whatever started it.
const REPEAT_AFTER: Duration = Duration::from_secs(1);

const STOP_SIGNALS: [libc::c_int; 3] = [libc::SIGTERM, libc::SIGINT, libc::SIGHUP];

static SIGNAL_FD: AtomicI32 = AtomicI32::new(-1);
/// The desktop's PID when it started the gateway, else 0.
static ASKING_PID: AtomicI32 = AtomicI32::new(0);

extern "C" fn on_signal(signal: libc::c_int, info: *mut libc::siginfo_t, _: *mut libc::c_void) {
    let fd = SIGNAL_FD.load(Ordering::Relaxed);
    if fd >= 0 {
        // SAFETY: SA_SIGINFO passes a valid siginfo_t, and every signal here has a sender.
        let sender = unsafe { (*info).si_pid() };
        let from = ASKING_PID.load(Ordering::Relaxed);
        let byte = u8::from(signal != libc::SIGHUP && (from == 0 || sender == from));
        // SAFETY: write(2) is async-signal-safe; a full pipe already wakes the loop.
        unsafe { libc::write(fd, (&byte as *const u8).cast(), 1) };
    }
}

/// SIGTERM, SIGINT and SIGHUP become a byte on a pipe the loop polls: 1 when it counts as asking,
/// so that asking again kills Node, else 0. A logout signals the desktop's gateway from systemd,
/// from the desktop, and again when the display goes, so only the desktop's own signals count
/// there; a hangup never does. Handlers (not a blocked
/// mask) so Node inherits nothing: exec resets handled signals to their default.
struct SignalPipe {
    read: OwnedFd,
}

impl SignalPipe {
    fn install(from_parent: bool) -> io::Result<Self> {
        let mut fds = [0 as libc::c_int; 2];
        // SAFETY: a valid two-element buffer.
        if unsafe { libc::pipe2(fds.as_mut_ptr(), libc::O_CLOEXEC | libc::O_NONBLOCK) } != 0 {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: fresh descriptors we own; the write end lives as long as the process.
        let read = unsafe { OwnedFd::from_raw_fd(fds[0]) };
        if from_parent {
            // SAFETY: getppid has no preconditions.
            ASKING_PID.store(unsafe { libc::getppid() }, Ordering::Relaxed);
        }
        SIGNAL_FD.store(fds[1], Ordering::Relaxed);
        for sig in STOP_SIGNALS {
            // SAFETY: a zeroed sigaction with a valid handler and an empty mask.
            unsafe {
                let mut action: libc::sigaction = std::mem::zeroed();
                action.sa_sigaction = on_signal as *const () as usize;
                action.sa_flags = libc::SA_RESTART | libc::SA_SIGINFO;
                libc::sigemptyset(&mut action.sa_mask);
                if libc::sigaction(sig, &action, std::ptr::null_mut()) != 0 {
                    return Err(io::Error::last_os_error());
                }
            }
        }
        Ok(Self { read })
    }

    fn fd(&self) -> RawFd {
        self.read.as_raw_fd()
    }

    /// Whether any signal since the last call counts as asking for the stop.
    fn drain(&self) -> bool {
        let mut asked = false;
        while let Some(byte) = self.next() {
            asked |= byte == 1;
        }
        asked
    }

    /// Whether any signal came since the last [`Self::drain`].
    fn came(&self) -> bool {
        self.next().is_some()
    }

    fn next(&self) -> Option<u8> {
        let mut byte = 0u8;
        // SAFETY: reads one byte into a valid buffer from our own non-blocking pipe.
        let n = unsafe { libc::read(self.read.as_raw_fd(), (&raw mut byte).cast(), 1) };
        (n == 1).then_some(byte)
    }
}

impl Gateway {
    pub fn new(startup: Startup) -> io::Result<Self> {
        let (tx, rx) = mpsc::sync_channel(1024);
        let wake = Arc::new(WakePipe::new()?);
        let dns = {
            let (tx, wake) = (tx.clone(), wake.clone());
            Dns::spawn(move |url, addrs| {
                let ok = tx.send(Msg::Dns { url, addrs }).is_ok();
                wake.wake();
                ok
            })?
        };
        let publisher = {
            let (tx, wake) = (tx.clone(), wake.clone());
            Publisher::spawn(move |to, result| {
                if tx.try_send(Msg::Published { to, result }).is_ok() {
                    wake.wake();
                }
            })?
        };
        let parent = startup.parent.map(ParentLink::new).transpose()?;
        let admin = AdminServer::bind(startup.dir.path()).map_err(|error| {
            io::Error::new(
                error.kind(),
                format!("can't create the admin socket {error}"),
            )
        })?;
        let now = Instant::now();
        let mut gateway = Self {
            dir: startup.dir,
            state: startup.state,
            reset_at: startup.reset_at,
            warnings: startup.warnings,
            environment_mismatch: false,
            dirty: false,
            unsaved: None,
            last_flush: now,
            next_housekeeping: now,
            housekeeping_every: if cfg!(debug_assertions)
                && std::env::var_os(TEST_FAST_HOUSEKEEPING_ENV).is_some()
            {
                Duration::from_secs(1)
            } else {
                HOUSEKEEPING
            },
            clock: now_ms,
            update: UpdateState::new(
                startup.updates,
                startup.runtimes,
                startup.policy.updates,
                now,
            ),
            policy: startup.policy,
            dev: startup.dev,
            fence: startup.fence,
            program: startup.program,
            sup: Supervisor::new(startup.node),
            link: None,
            node_name: String::new(),
            node_server: String::new(),
            node_op: 0,
            peers: HashMap::new(),
            next_peer: 0,
            chans: HashMap::new(),
            slots: PeerSlots::default(),
            replay: ReplayWindows::default(),
            revoked_replies: RevokedReplyBudget::default(),
            guest_publishes: GuestPublishBudget::default(),
            replaces: HashMap::new(),
            fd_budget: startup.fd_limit.saturating_sub(FD_RESERVE),
            parent,
            local_waits: HashMap::new(),
            held: Vec::new(),
            ntfy: NtfyState {
                config: None,
                topics: Vec::new(),
                generation: 0,
                stop: None,
                open: false,
                previous: None,
                status: Subscription::Off,
                refused: None,
                open_topics: HashSet::new(),
                seen: VecDeque::new(),
                seen_set: HashSet::new(),
            },
            publisher: Some(publisher),
            dns: Some(dns),
            stun_url: String::new(),
            stun_addrs: Vec::new(),
            tx,
            rx,
            wake,
            signals: None,
            shutdown: false,
            reported_saving: false,
            asked_at: None,
            handing_over: None,
            fatal: None,
            last_status: None,
            auth: HashMap::new(),
            auth_check_at: now,
            admin: Some(admin),
            probe: None,
            hooks: Hooks::default(),
        };
        gateway.settings_changed();
        Ok(gateway)
    }

    /// Runs until a signal, the parent closing, a fatal error or a successor; Node is stopped
    /// first.
    pub fn run(mut self) -> io::Result<Stopped> {
        let signals = SignalPipe::install(self.parent.is_some())?;
        let signal_fd = signals.fd();
        self.signals = Some(signals);
        let mut shutdown_at: Option<Instant> = None;
        let mut pollfds: Vec<libc::pollfd> = Vec::new();
        let mut owners: Vec<Owner> = Vec::new();
        loop {
            let now = Instant::now();
            if self.shutdown && shutdown_at.is_none() {
                shutdown_at = Some(now);
                self.begin_shutdown(now);
            }
            if self.shutdown && !self.sup.is_running() {
                if self.fatal.is_none()
                    && let Some(next) = self.handing_over.take()
                {
                    if !self.take_over(next, now) {
                        shutdown_at = None;
                        self.carry_on(now);
                        continue;
                    }
                    return Ok(if self.stop_asked() {
                        Stopped::Exit
                    } else {
                        Stopped::TakenOver(self.update.updates)
                    });
                }
                if self.state.is_some() && !self.save() {
                    log(
                        "stopping with changes that are not saved; they may be undone at the next start",
                    );
                }
                if let Some(error) = self.fatal.take() {
                    return Err(io::Error::other(error));
                }
                return Ok(Stopped::Exit);
            }
            self.timers(now);
            self.auth_tick(now);
            if !self.shutdown && self.sup.due(now) {
                self.start_node(now);
            }
            self.flush_io();
            self.emit_status();
            self.emit_guests();

            pollfds.clear();
            owners.clear();
            let mut add = |fd: RawFd, events: libc::c_short, owner: Owner| {
                pollfds.push(libc::pollfd {
                    fd,
                    events,
                    revents: 0,
                });
                owners.push(owner);
            };
            add(signal_fd, libc::POLLIN, Owner::Signal);
            add(self.wake.read_fd(), libc::POLLIN, Owner::Wake);
            if let Some(link) = &self.link {
                let out = if link.outbox.is_empty() {
                    0
                } else {
                    libc::POLLOUT
                };
                add(link.socket.as_raw_fd(), libc::POLLIN | out, Owner::Link);
            }
            if let Some(parent) = &self.parent {
                let out = if parent.wants_write() {
                    libc::POLLOUT
                } else {
                    0
                };
                add(parent.fd(), libc::POLLIN | out, Owner::Parent);
            }
            if let Some(fd) = self.sup.exit_fd() {
                add(fd, libc::POLLIN, Owner::NodeExit);
            }
            if let Some(admin) = &self.admin {
                for (fd, events) in admin.poll_fds() {
                    add(fd, events, Owner::Admin);
                }
            }
            for (&id, entry) in &self.peers {
                for fd in entry.peer.fds() {
                    add(fd, libc::POLLIN, Owner::Peer(id));
                }
            }
            let wake_at = self.next_wake(now);
            let timeout = wake_at.map_or(-1, |at| {
                at.saturating_duration_since(now)
                    .as_micros()
                    .div_ceil(1000)
                    .min(60_000) as libc::c_int
            });
            // SAFETY: a valid array of `pollfds.len()` pollfd structs.
            let n =
                unsafe { libc::poll(pollfds.as_mut_ptr(), pollfds.len() as libc::nfds_t, timeout) };
            if n < 0 {
                let error = io::Error::last_os_error();
                if error.kind() == io::ErrorKind::Interrupted {
                    continue;
                }
                return Err(error);
            }
            let now = Instant::now();
            let ready: Vec<(Owner, RawFd)> = pollfds
                .iter()
                .zip(&owners)
                .filter(|(p, _)| p.revents != 0)
                .map(|(p, o)| (*o, p.fd))
                .collect();
            for (owner, fd) in ready {
                match owner {
                    Owner::Signal => self.signalled(now),
                    Owner::Wake => {
                        self.wake.drain();
                        self.worker_messages(now);
                        self.revive_hooks(now);
                    }
                    Owner::Link => self.read_link(now),
                    Owner::Parent => self.read_parent(now),
                    Owner::NodeExit => self.reap_node(now),
                    Owner::Admin => self.admin_ready(fd, now),
                    Owner::Peer(id) => {
                        if let Some(entry) = self.peers.get_mut(&id) {
                            entry.peer.readable(fd, now);
                        }
                        self.drive(id, now);
                    }
                }
            }
            // Without a pidfd, and for exits that race the poll.
            self.reap_node(now);
        }
    }

    /// Stops Node and everything else, then lets another program continue in this process.
    pub(super) fn hand_over(&mut self, next: TakeOver) {
        self.handing_over = Some(next);
        self.shutdown = true;
    }

    /// The other program can't take over: serves again, with a new Node.
    fn carry_on(&mut self, now: Instant) {
        self.shutdown = false;
        self.reported_saving = false;
        self.sup.start_now(now);
        self.ntfy.config = None;
        self.settings_changed();
    }

    /// Whether everything in memory is on disk now.
    pub(super) fn saved(&mut self) -> bool {
        self.state.is_none() || self.save()
    }

    /// Whether a stop signal came in. From here on one ends the process by itself: a handler that
    /// ran just before the exec would be forgotten with this program.
    fn stop_asked(&self) -> bool {
        for signal in STOP_SIGNALS {
            // SAFETY: sets a default disposition.
            unsafe { libc::signal(signal, libc::SIG_DFL) };
        }
        self.signals.as_ref().is_some_and(SignalPipe::came)
    }

    fn begin_shutdown(&mut self, now: Instant) {
        self.sup.stop(now);
        self.stop_hooks();
        let ids: Vec<u32> = self.peers.keys().copied().collect();
        for id in ids {
            self.close_peer(id, now);
        }
        self.stop_subscription();
        self.report_saving();
        if self.parent.is_some() {
            // Already stopping: the desktop dying now must not count as its second signal.
            // SAFETY: prctl with integer arguments.
            unsafe { libc::prctl(libc::PR_SET_PDEATHSIG, 0 as libc::c_ulong) };
        }
    }

    /// Says once why a stop takes longer, and how to end it where Ctrl+C does.
    fn report_saving(&mut self) {
        if self.reported_saving || !self.sup.is_saving() {
            return;
        }
        self.reported_saving = true;
        // SAFETY: plain queries of a descriptor and our own process group.
        let in_terminal = unsafe { libc::tcgetpgrp(libc::STDERR_FILENO) == libc::getpgrp() };
        log(if in_terminal && self.parent.is_none() {
            "saving VMs; press Ctrl+C again to give up on them"
        } else {
            "saving VMs"
        });
    }

    /// A stop signal. The first asks Node to stop; a repeated one ends the wait for it.
    fn signalled(&mut self, now: Instant) {
        let asked = self.signals.as_ref().is_some_and(SignalPipe::drain);
        if !self.shutdown || self.handing_over.take().is_some() {
            log("stopping");
            self.shutdown = true;
        }
        if !asked {
            return;
        }
        match self.asked_at {
            None => self.asked_at = Some(now),
            Some(at) if now.saturating_duration_since(at) < REPEAT_AFTER => {}
            Some(_) => {
                if self.sup.kill() {
                    log("asked to stop again: killing Node");
                }
            }
        }
    }

    // ---- timers -------------------------------------------------------------------------------

    fn next_wake(&self, now: Instant) -> Option<Instant> {
        let mut at = self.next_housekeeping.max(now);
        let mut take = |t: Option<Instant>| {
            if let Some(t) = t {
                at = at.min(t);
            }
        };
        take(self.sup.next_wake());
        take(self.unsaved.as_ref().map(|u| u.retry_at));
        for entry in self.peers.values() {
            take(entry.peer.next_wake());
        }
        for deadline in self.local_waits.values() {
            take(Some(*deadline));
        }
        for held in &self.held {
            take(Some(held.deadline));
        }
        take(self.next_expiry(now));
        take(self.admin.as_ref().and_then(AdminServer::next_wake));
        take(self.auth_wake());
        take(self.hooks.next_wake());
        take(self.update.next_wake());
        take(
            self.link
                .as_ref()
                .filter(|l| l.state.hello().is_none())
                .map(|l| l.hello_by),
        );
        Some(at)
    }

    /// When the soonest session with a live peer expires.
    fn next_expiry(&self, now: Instant) -> Option<Instant> {
        let state = self.state.as_ref()?;
        let wall = (self.clock)();
        self.peers
            .values()
            .filter_map(|entry| match &entry.kind {
                PeerKind::Session { session_id } => state.device(session_id),
                PeerKind::Pairing { .. } => None,
            })
            .map(|device| now + Duration::from_millis(device.expires_at.saturating_sub(wall)))
            .min()
    }

    fn timers(&mut self, now: Instant) {
        self.sup.tick(now);
        if self.unsaved.as_ref().is_some_and(|u| now >= u.retry_at) {
            let _ = self.save();
        }
        let requests = self
            .admin
            .as_mut()
            .map(|admin| admin.tick(now))
            .unwrap_or_default();
        self.admin_answer(requests, now);
        let due: Vec<u32> = self
            .peers
            .iter()
            .filter(|(_, e)| e.peer.next_wake().is_some_and(|w| now >= w))
            .map(|(id, _)| *id)
            .collect();
        for id in due {
            if let Some(entry) = self.peers.get_mut(&id) {
                entry.peer.timeout(now);
            }
            self.drive(id, now);
        }
        let expired: Vec<u32> = self
            .local_waits
            .iter()
            .filter(|(_, deadline)| now >= **deadline)
            .map(|(id, _)| *id)
            .collect();
        for id in expired {
            self.local_waits.remove(&id);
            if let Some(Reply::Local { id: request }) =
                self.peers.get_mut(&id).and_then(|e| e.reply.take())
            {
                if let Some(parent) = self.parent.as_mut() {
                    parent.answer(&request, None);
                }
                self.close_peer(id, now);
            }
        }
        let held = std::mem::take(&mut self.held);
        for held in held {
            if now >= held.deadline || self.ntfy.open_topics.contains(&held.mailbox) {
                self.send_held(held);
            } else {
                self.held.push(held);
            }
        }
        if self
            .link
            .as_ref()
            .is_some_and(|l| l.state.hello().is_none() && now >= l.hello_by)
        {
            self.link_fault(link::Fault::NoHello, now);
        }
        self.expire_hooks(now);
        self.update_timers(now);
        // Once a minute, or when a session with a live peer just expired.
        if now >= self.next_housekeeping || self.next_expiry(now).is_some_and(|at| at <= now) {
            self.next_housekeeping = now + self.housekeeping_every;
            self.housekeeping(now);
            self.sync_hooks();
        }
    }

    /// Prunes the store, closes peers whose session ended, flushes coalesced writes.
    fn housekeeping(&mut self, now: Instant) {
        self.ntfy.forget_refused(now);
        let wall = (self.clock)();
        let Some(state) = self.state.as_mut() else {
            return;
        };
        let pruned = state.prune(wall);
        self.replaces
            .retain(|session_id, _| state.live_device(session_id, wall).is_some());
        let ended: Vec<u32> = self
            .peers
            .iter()
            .filter(|(_, e)| match &e.kind {
                PeerKind::Session { session_id } => state.live_device(session_id, wall).is_none(),
                PeerKind::Pairing { .. } => false,
            })
            .map(|(id, _)| *id)
            .collect();
        for id in ended {
            self.close_peer(id, now);
        }
        let flush = self.dirty && now.saturating_duration_since(self.last_flush) >= FLUSH_INTERVAL;
        // Nobody asked for these: a failure shows in the status.
        if pruned || flush {
            let _ = self.save();
        }
        if pruned {
            self.sync_ntfy();
        }
    }

    // ---- store --------------------------------------------------------------------------------

    /// Writes the state now. A failure is logged once, shown in the status and retried every
    /// [`SAVE_RETRY`]; whoever asked for the change must hear that it isn't saved.
    #[must_use]
    pub(super) fn save(&mut self) -> bool {
        let Some(state) = self.state.as_ref() else {
            return false;
        };
        self.last_flush = Instant::now();
        match self.dir.write(state) {
            Ok(()) => {
                self.dirty = false;
                if self.unsaved.take().is_some() {
                    log("the state is saved again");
                }
                true
            }
            Err(error) => {
                let error = error.to_string();
                if self.unsaved.as_ref().is_none_or(|u| u.error != error) {
                    log(format!("could not write the state: {error}"));
                }
                self.dirty = true;
                self.unsaved = Some(Unsaved {
                    error,
                    retry_at: self.last_flush + SAVE_RETRY,
                });
                false
            }
        }
    }

    /// Saves what a request that writes did. One that changed nothing while an earlier write is
    /// still owed saves too: asking again must not be answered as if that were on disk.
    #[must_use]
    pub(super) fn persist(&mut self, changed: bool) -> bool {
        if changed || self.unsaved.is_some() {
            self.save()
        } else {
            true
        }
    }

    /// A change worth keeping but not worth an fsync now (`lastConnectedAt`, resume extensions).
    pub(super) fn mark_dirty(&mut self) {
        self.dirty = true;
    }

    /// A new link nobody can be given: it was not saved.
    pub(super) fn withdraw_link(&mut self, id: &str) {
        if let Some(state) = self.state.as_mut() {
            state.revoke_link(id);
        }
    }

    // ---- Node ---------------------------------------------------------------------------------

    pub(super) fn start_node(&mut self, now: Instant) {
        match self.sup.start(now) {
            Ok(socket) => {
                let mut link = NodeLink::new(socket, now);
                link.send(&ToNode::Hello(GatewayHello {
                    proto: link::PROTOCOL[0],
                    proto_max: link::PROTOCOL[1],
                    gateway: self.update.updates.version(),
                    environment_id: self.state.as_ref().map(|s| s.environment_id().to_owned()),
                    dev: self.dev,
                    fence: self.fence.to_owned(),
                    takes_updates: self.update.refuses().is_none(),
                }));
                self.link = Some(link);
                log(format!(
                    "started Node (pid {})",
                    self.sup.pid().unwrap_or(0)
                ));
            }
            Err(error) => {
                log(format!("could not start Node: {error}"));
                // Counted as a quick death: retried with backoff.
                self.sup.failed_start(now);
            }
        }
    }

    fn reap_node(&mut self, now: Instant) {
        if let Some(status) = self.sup.reap(now) {
            log(format!("Node exited ({status})"));
            self.drop_link(now);
            if self.sup.crash_loop() {
                log("Node keeps crashing (node_crash_loop)");
            }
        }
    }

    /// Node broke the link protocol: close the link, stop Node; the supervisor restarts it.
    pub(super) fn link_fault(&mut self, fault: link::Fault, now: Instant) {
        log(format!(
            "Node broke the link protocol ({fault}); restarting it"
        ));
        self.drop_link(now);
        self.sup.stop_faulty(now);
    }

    /// The link is gone: every Node-side channel closes with it.
    fn drop_link(&mut self, now: Instant) {
        if self.link.take().is_none() {
            return;
        }
        let ids: Vec<u32> = self
            .peers
            .iter()
            .filter(|(_, e)| e.chans.iter().any(Option::is_some))
            .map(|(id, _)| *id)
            .collect();
        for id in ids {
            self.close_peer(id, now);
        }
        self.chans.clear();
        self.hooks.link_lost();
        self.sup.link_closed(now);
        self.sync_ntfy();
    }

    fn read_link(&mut self, now: Instant) {
        let mut frames = Vec::new();
        let mut fault = None;
        let mut closed = false;
        if let Some(link) = self.link.as_mut() {
            let mut buf = vec![0u8; 64 * 1024];
            let mut budget = LINK_READ_BUDGET;
            while budget > 0 && fault.is_none() && !closed {
                match link.socket.read(&mut buf) {
                    Ok(0) => closed = true,
                    Ok(n) => {
                        link.reader.push(&buf[..n]);
                        budget = budget.saturating_sub(n);
                    }
                    Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                    Err(e) if e.kind() == io::ErrorKind::WouldBlock => budget = 0,
                    Err(_) => closed = true,
                }
                loop {
                    match link.reader.next_frame().and_then(|raw| match raw {
                        Some(raw) => link.state.receive(raw).map(Some),
                        None => Ok(None),
                    }) {
                        Ok(Some(Some(frame))) => frames.push(frame),
                        Ok(Some(None)) => {}
                        Ok(None) => break,
                        Err(f) => {
                            fault = Some(f);
                            break;
                        }
                    }
                }
            }
            if closed && fault.is_none() && link.reader.pending() > 0 {
                fault = Some(link::Fault::FrameLength);
            }
        }
        // Frames before the fault were valid: a REVOKE among them still counts.
        for frame in frames {
            self.node_frame(frame, now);
        }
        if let Some(fault) = fault {
            self.link_fault(fault, now);
        } else if closed {
            log("Node closed the link");
            self.drop_link(now);
        }
    }

    fn node_frame(&mut self, frame: FromNode, now: Instant) {
        match frame {
            FromNode::Hello(hello) => self.node_hello(hello, now),
            FromNode::Info(info) => {
                if let Some(name) = info.name {
                    self.node_name = name;
                }
                if let Some(server) = info.server {
                    self.node_server = server;
                }
                if let Some(op) = info.op {
                    self.node_op = op;
                }
                if info.saving {
                    self.sup.saving();
                    self.report_saving();
                }
            }
            FromNode::Data { chan, binary, data } => {
                if self.hooks.receive(chan, binary, &data) {
                    return;
                }
                let Some(&(id, kind)) = self.chans.get(&chan) else {
                    return;
                };
                let Some(entry) = self.peers.get_mut(&id) else {
                    return;
                };
                match entry.peer.send(kind, binary, &data, now) {
                    Ok(()) | Err(crate::peers::SendError::NotOpen) => {}
                    // A client that acknowledges nothing can fill its queue, so this ends its
                    // channel, never Node and with it every session.
                    Err(error) => {
                        log(format!(
                            "a message from Node can't be sent ({error:?}); closing that session's {} channel",
                            kind.label()
                        ));
                        entry.peer.close_channel(kind, now);
                    }
                }
                self.drive(id, now);
            }
            FromNode::Close { chan } => {
                if self.hooks.closed(chan) {
                    return;
                }
                let Some((id, kind)) = self.chans.remove(&chan) else {
                    return;
                };
                if let Some(entry) = self.peers.get_mut(&id) {
                    entry.chans[slot(kind)] = None;
                    entry.peer.close_channel(kind, now);
                }
                self.drive(id, now);
            }
            FromNode::Revoke { session_id } => {
                let wall = (self.clock)();
                let changed = self
                    .state
                    .as_mut()
                    .is_some_and(|s| s.revoke(&session_id, wall));
                self.narrowed(changed, &[session_id], now);
            }
            FromNode::RevokeOthers { keep_session_id } => {
                let wall = (self.clock)();
                let revoked = self
                    .state
                    .as_mut()
                    .map(|s| s.revoke_others(Some(&keep_session_id), wall))
                    .unwrap_or_default();
                self.narrowed(revoked.changed, &revoked.sessions, now);
            }
            FromNode::RevokeGuest { share_id } => {
                let wall = (self.clock)();
                let revoked = self
                    .state
                    .as_mut()
                    .map(|s| s.revoke_guest(&share_id, wall))
                    .unwrap_or_default();
                self.narrowed(revoked.changed, &revoked.sessions, now);
            }
            FromNode::RevokeGuestLink { share_id } => {
                let changed = self
                    .state
                    .as_mut()
                    .is_some_and(|s| s.revoke_guest_link(&share_id));
                self.narrowed(changed, &[], now);
            }
            FromNode::StageUpdate { version } => self.stage(version),
        }
    }

    /// Saves what Node's REVOKE, REVOKE_OTHERS, REVOKE_GUEST or REVOKE_GUEST_LINK did, applies it
    /// whether or not that worked, and answers NARROWED.
    fn narrowed(&mut self, changed: bool, sessions: &[String], now: Instant) {
        // Without a change only the retry's timer writes: Node can't make the gateway write on.
        let saved = if changed {
            self.save()
        } else {
            self.unsaved.is_none()
        };
        self.close_sessions(sessions, now);
        if changed {
            // A closed guest link's mailbox.
            self.sync_ntfy();
        }
        self.emit_guests();
        if let Some(link) = self.link.as_mut().filter(|l| l.state.takes_narrowed()) {
            link.send(&ToNode::Narrowed { saved });
        }
    }

    /// Cuts off sessions the store already revoked (Node, f10-auth or admin): their peers close,
    /// then Node hears REVOKED for each stored session, whether or not it was live (Node's view
    /// catches up). An id the store doesn't know gets none: Node never heard of it from us.
    pub(super) fn close_sessions(&mut self, sessions: &[String], now: Instant) {
        let known: Vec<&String> = sessions
            .iter()
            .filter(|id| self.state.as_ref().is_some_and(|s| s.device(id).is_some()))
            .collect();
        let ids: Vec<u32> = self
            .peers
            .iter()
            .filter(|(_, e)| matches!(&e.kind, PeerKind::Session { session_id } if known.contains(&session_id)))
            .map(|(id, _)| *id)
            .collect();
        for id in ids {
            self.close_peer(id, now);
        }
        if let Some(link) = self.link.as_mut() {
            for session_id in known {
                link.send(&ToNode::Revoked {
                    session_id: session_id.clone(),
                });
            }
        }
    }

    fn node_hello(&mut self, hello: NodeHello, now: Instant) {
        let NodeHello {
            server,
            op,
            environment_id,
            name,
            compatible,
            proto,
        } = hello;
        self.node_server = if server.trim().is_empty() {
            "0".into()
        } else {
            server
        };
        self.node_op = op;
        self.node_name = name;
        if !compatible {
            // Node chooses when it says this, so nothing unsaved may be lost by it.
            if self.program.as_ref().is_some_and(Program::replaced) && self.saved() {
                log(
                    "Node speaks another link protocol, and this gateway's program was replaced \
                     since it started: stopping, so that systemd starts the new one",
                );
                self.shutdown = true;
                return;
            }
            let fix = match crate::service::installer_command(
                &self.node_server,
                self.update.updates.release().as_ref(),
            ) {
                Some(command) => format!(
                    "If you installed with install.sh, run `{command}` on the host. Then restart \
                     the server: `f10 service install` and `f10 service restart`, or stop and \
                     start `f10 serve` if you run it yourself. If you installed the \
                     f10code-server package, only restart the server. In the Flatpak, restart \
                     F10 Code."
                ),
                None => "Keep this gateway unless you know that the server's is newer. `f10 \
                         status` on the host says what you can do. After an update of the \
                         f10code-server package, restart the server; in the Flatpak, restart \
                         F10 Code."
                    .to_owned(),
            };
            log(format!(
                "Node speaks link protocol {}-{}, this gateway {}-{} (node_incompatible), so no \
                 device can connect. {fix}",
                proto[0],
                proto[1],
                link::PROTOCOL[0],
                link::PROTOCOL[1],
            ));
            return;
        }
        match &self.state {
            Some(state) => {
                self.environment_mismatch = state.environment_id() != environment_id;
                if self.environment_mismatch {
                    log("Node's environment id differs from the pinned one (environment_mismatch)");
                }
            }
            None => {
                match self.dir.first_start(&environment_id, self.reset_at) {
                    Ok(state) => {
                        log("first start: environment pinned");
                        self.state = Some(state);
                        self.settings_changed();
                    }
                    Err(error) => {
                        // The state could not be written: refuse to serve, as at startup.
                        log(format!("first start failed: {error}"));
                        self.fatal = Some(format!("first start failed: {error}"));
                        self.shutdown = true;
                        return;
                    }
                }
            }
        }
        let sessions = self.sessions_snapshot();
        if let Some(link) = self.link.as_mut() {
            link.send(&ToNode::Sessions(sessions));
        }
        self.emit_guests();
        self.last_status = None;
        self.update_works(now);
        self.sync_ntfy();
    }

    pub(super) fn identity(device: &Device, local: bool) -> Identity {
        Identity {
            session_id: device.session_id.clone(),
            subject: device.subject.as_str().to_owned(),
            label: device.label.clone().unwrap_or_default(),
            scopes: device.scopes.clone(),
            kid: device.kid.clone(),
            issued_at: device.created_at,
            expires_at: device.expires_at,
            local,
            guest: device.guest.clone(),
        }
    }

    /// Tells Node which guests there are, if that changed since it last heard.
    pub(super) fn emit_guests(&mut self) {
        let Some(link) = self.link.as_mut().filter(|l| l.state.takes_guests()) else {
            return;
        };
        let guests: Vec<GuestEntry> = self
            .state
            .as_ref()
            .map(|state| state.guests((self.clock)()))
            .unwrap_or_default()
            .into_iter()
            .map(|guest| GuestEntry {
                share_id: guest.share_id.to_owned(),
                link_open: guest.link_open,
                expires_at: guest.expires_at,
            })
            .collect();
        if link.guests.as_ref() != Some(&guests) {
            link.send(&ToNode::Guests(guests.clone()));
            link.guests = Some(guests);
        }
    }

    pub(super) fn takes_guests(&self) -> bool {
        self.link.as_ref().is_some_and(|l| l.state.takes_guests())
    }

    /// Guests are left out here and in SESSION: Node hears of one's session with its OPEN.
    fn sessions_snapshot(&self) -> Vec<SessionEntry> {
        let Some(state) = self.state.as_ref() else {
            return Vec::new();
        };
        let connected: HashSet<&str> = self
            .peers
            .values()
            .filter(|e| e.attached)
            .filter_map(|e| match &e.kind {
                PeerKind::Session { session_id } => Some(session_id.as_str()),
                PeerKind::Pairing { .. } => None,
            })
            .collect();
        state
            .live_devices(now_ms())
            .filter(|d| !d.scopes.is_empty())
            .map(|d| SessionEntry {
                identity: Self::identity(d, false),
                connected: connected.contains(d.session_id.as_str()),
            })
            .collect()
    }

    /// Upserts a session in Node's view (paired, extended, renamed). Never a guest's.
    pub(super) fn session_changed(&mut self, session_id: &str) {
        let Some(device) = self
            .state
            .as_ref()
            .and_then(|s| s.live_device(session_id, now_ms()))
            .filter(|device| !device.is_guest())
        else {
            return;
        };
        let identity = Self::identity(device, false);
        if let Some(link) = self.link.as_mut().filter(|l| l.state.ready()) {
            link.send(&ToNode::Session(identity));
        }
    }

    pub(super) fn node_ready(&self) -> bool {
        self.link.as_ref().is_some_and(|l| l.state.ready())
    }

    /// A compatible Node said HELLO, on a link nobody reads.
    #[cfg(test)]
    pub(super) fn node_ready_for_test(&mut self, environment_id: &str) {
        self.node_for_test(environment_id, link::PROTOCOL);
    }

    #[cfg(test)]
    pub(super) fn node_for_test(&mut self, environment_id: &str, proto: [u32; 2]) {
        let (ours, _node) = UnixStream::pair().unwrap();
        let mut link = NodeLink::new(ours, Instant::now());
        let hello = json!({
            "proto": proto, "server": "0", "op": 2, "environmentId": environment_id, "name": "Test"
        });
        let raw = link::RawFrame {
            kind: link::T_HELLO,
            chan: 0,
            payload: hello.to_string().into_bytes(),
        };
        let Ok(Some(FromNode::Hello(hello))) = link.state.receive(raw) else {
            panic!("HELLO refused");
        };
        self.link = Some(link);
        self.node_hello(hello, Instant::now());
    }

    // ---- peers --------------------------------------------------------------------------------

    /// Whether another peer fits the descriptor budget.
    pub(super) fn fd_room(&self) -> bool {
        let used: usize = self.peers.values().map(|e| e.peer.fds().len()).sum();
        used + SOCKETS_PER_PEER <= self.fd_budget
    }

    /// Whether another guest's peer fits: guests get at most a quarter of the descriptors.
    pub(super) fn guest_fd_room(&self) -> bool {
        let guests = self.peers.values().filter(|e| e.guest.is_some());
        let used: usize = guests.map(|e| e.peer.fds().len()).sum();
        used + SOCKETS_PER_PEER <= self.fd_budget / 4 && self.fd_room()
    }

    pub(super) fn add_peer(&mut self, entry: PeerEntry) -> u32 {
        self.next_peer = self.next_peer.wrapping_add(1).max(1);
        let id = self.next_peer;
        self.peers.insert(id, entry);
        id
    }

    pub(super) fn close_peer(&mut self, id: u32, now: Instant) {
        if let Some(entry) = self.peers.get_mut(&id) {
            entry.peer.close(now);
        }
        self.drive(id, now);
    }

    /// Handles everything a peer has to say until it is quiet.
    pub(super) fn drive(&mut self, id: u32, now: Instant) {
        loop {
            let Some(event) = self.peers.get_mut(&id).and_then(|e| e.peer.poll_event()) else {
                return;
            };
            match event {
                PeerEvent::Answer(sdp) => self.answer_ready(id, sdp, now),
                PeerEvent::IceConnected => {}
                PeerEvent::ChannelOpen(chan) => self.channel_open(id, chan, now),
                PeerEvent::Message { chan, binary, data } => match chan {
                    Chan::Auth => self.auth_message(id, binary, &data, now),
                    _ => self.message(id, chan, binary, data, now),
                },
                PeerEvent::ChannelClosed(chan) => {
                    let Some(entry) = self.peers.get_mut(&id) else {
                        continue;
                    };
                    if chan == Chan::Http {
                        entry.http_waiting = false;
                    }
                    if chan == Chan::Auth {
                        self.auth.remove(&id);
                        continue;
                    }
                    if let Some(link_chan) = entry.chans[slot(chan)].take() {
                        self.close_link_chan(link_chan);
                    }
                }
                PeerEvent::Credit { chan, bytes } => {
                    let Some(link_chan) = self
                        .peers
                        .get(&id)
                        .and_then(|e| e.chans.get(slot(chan)).copied().flatten())
                    else {
                        continue;
                    };
                    if chan == Chan::Auth {
                        continue;
                    }
                    if let Some(link) = self.link.as_mut() {
                        let mut left = bytes;
                        while left > 0 {
                            let part = left.min(u64::from(u32::MAX));
                            link.send(&ToNode::Credit {
                                chan: link_chan,
                                bytes: part as u32,
                            });
                            left -= part;
                        }
                    }
                }
                PeerEvent::Ended(ended) => {
                    let Some(entry) = self.peers.remove(&id) else {
                        return;
                    };
                    self.auth.remove(&id);
                    if entry.pending {
                        self.slots.release_pending(entry.guest.is_some());
                    }
                    if entry.attached
                        && let PeerKind::Session { session_id } = &entry.kind
                    {
                        self.slots.detach(session_id);
                    }
                    for link_chan in entry.chans.into_iter().flatten() {
                        self.close_link_chan(link_chan);
                    }
                    if let Some(Reply::Local { id: request }) = entry.reply {
                        self.local_waits.remove(&id);
                        if let Some(parent) = self.parent.as_mut() {
                            parent.answer(&request, None);
                        }
                    }
                    self.held.retain(|h| h.peer != id);
                    log(format!(
                        "peer {id} ended: {:?} (ice {}, dtls {})",
                        ended.reason, ended.ice_connected, ended.dtls_connected
                    ));
                    return;
                }
            }
        }
    }

    /// A peer's channel is gone: Node hears it.
    fn close_link_chan(&mut self, chan: u32) {
        self.chans.remove(&chan);
        if let Some(link) = self.link.as_mut() {
            link.state.closed(chan);
            link.send(&ToNode::Close { chan, reason: None });
        }
    }

    fn channel_open(&mut self, id: u32, chan: Chan, now: Instant) {
        let guest = self.peers.get(&id).is_some_and(|e| e.guest.is_some());
        match chan {
            Chan::Http if guest => self.main_open(id, Chan::Http, now),
            // The peer ends itself before it says this; a second line.
            _ if guest => self.close_peer(id, now),
            Chan::Rpc => self.main_open(id, Chan::Rpc, now),
            Chan::Http => {
                let Some(entry) = self.peers.get_mut(&id) else {
                    return;
                };
                if entry.rpc_open {
                    self.open_toward_node(id, Chan::Http, now);
                } else {
                    entry.http_waiting = true;
                }
            }
            // Served by `run/auth.rs` as requests arrive.
            Chan::Auth => {}
        }
    }

    /// The peer's success (`rpc` opened, or a guest's `http`): it now counts as one of its session's
    /// peers, and Node gets OPEN with the session's identity (never for a revoked, expired or
    /// empty-scope session, or without a compatible Node).
    fn main_open(&mut self, id: u32, main: Chan, now: Instant) {
        let wall = now_ms();
        let Some(entry) = self.peers.get_mut(&id) else {
            return;
        };
        let PeerKind::Session { session_id } = &entry.kind else {
            return;
        };
        let session_id = session_id.clone();
        let guest = entry.guest.is_some();
        if entry.pending {
            entry.pending = false;
            self.slots.release_pending(guest);
        }
        let live = self
            .state
            .as_ref()
            .and_then(|s| openable(s, &session_id, wall))
            .is_some();
        if !live || !self.node_ready() || !self.slots.attach(&session_id, guest) {
            self.close_peer(id, now);
            return;
        }
        if let Some(entry) = self.peers.get_mut(&id) {
            entry.attached = true;
            entry.rpc_open = main == Chan::Rpc;
        }
        if let Some(device) = self.state.as_mut().and_then(|s| {
            s.data
                .devices
                .iter_mut()
                .find(|d| d.session_id == session_id)
        }) {
            device.last_connected_at = Some(wall);
        }
        self.mark_dirty();
        self.open_toward_node(id, main, now);
        if self.peers.get(&id).is_some_and(|e| e.http_waiting) {
            self.open_toward_node(id, Chan::Http, now);
        }
        // Node wasn't told of a peer that just closed, so that wasn't a first connection.
        if self.peers.contains_key(&id) {
            self.end_replaced(&session_id, now);
        }
    }

    /// Revokes the session `session_id` replaces, now that it works. Never sooner: pairing proves
    /// only that some host relayed this offer, while an open `rpc` channel proves the device got
    /// this gateway's own answer. With it go sessions that never connected: ones it replaces in
    /// turn, and earlier tries to replace the same one. A later try may be the one the client kept.
    fn end_replaced(&mut self, session_id: &str, now: Instant) {
        let wall = now_ms();
        let Some(first) = self.replaces.remove(session_id) else {
            return;
        };
        let mut ended = vec![first];
        let mut next = 0;
        while let Some(old) = ended.get(next).cloned() {
            next += 1;
            ended.extend(self.replaces.remove(&old));
            let tries = self.earlier_tries(session_id, &old);
            self.replaces.retain(|id, _| !tries.contains(id));
            ended.extend(tries);
        }
        ended.retain(|old| {
            let revoked = self.state.as_mut().is_some_and(|s| s.revoke(old, wall));
            if revoked {
                log(format!("revoked {old}: replaced by {session_id}"));
            }
            revoked
        });
        if !ended.is_empty() {
            // A failed write is retried and shown in the status; the sessions end either way.
            let _ = self.save();
            self.apply(true, &ended, now);
        }
    }

    /// Sessions paired before `session_id` to replace `old` too, which never connected.
    fn earlier_tries(&self, session_id: &str, old: &str) -> Vec<String> {
        let devices = self.state.as_ref().map_or(&[][..], |s| &s.data.devices);
        let Some(connected) = devices.iter().find(|d| d.session_id == session_id) else {
            return Vec::new();
        };
        devices
            .iter()
            .filter(|d| self.replaces.get(&d.session_id).is_some_and(|r| r == old))
            .filter(|d| d.last_connected_at.is_none() && d.created_at < connected.created_at)
            .map(|d| d.session_id.clone())
            .collect()
    }

    fn open_toward_node(&mut self, id: u32, chan: Chan, now: Instant) {
        let wall = now_ms();
        let Some(entry) = self.peers.get_mut(&id) else {
            return;
        };
        entry.http_waiting = false;
        let PeerKind::Session { session_id } = &entry.kind else {
            return;
        };
        let Some(device) = self
            .state
            .as_ref()
            .and_then(|s| openable(s, session_id, wall))
        else {
            self.close_peer(id, now);
            return;
        };
        // Neither the peer nor the store alone decides what a guest gets.
        let guest = device.is_guest();
        if guest != entry.guest.is_some() || (guest && (chan != Chan::Http || entry.local)) {
            self.close_peer(id, now);
            return;
        }
        let identity = Self::identity(device, entry.local);
        let serves = |l: &&mut NodeLink| {
            if guest {
                l.state.takes_guests()
            } else {
                l.state.ready()
            }
        };
        let Some(link) = self.link.as_mut().filter(serves) else {
            self.close_peer(id, now);
            return;
        };
        if chan == Chan::Rpc || guest {
            log(format!(
                "peer {id} open: session {} ({}, local {}) scopes {}",
                identity.session_id,
                identity.subject,
                identity.local,
                identity.scopes.join(",")
            ));
        }
        let link_chan = link.state.issue();
        let query = (chan == Chan::Rpc)
            .then(|| super::offers::open_query(&entry.offer.query))
            .flatten();
        link.send(&ToNode::Open {
            chan: link_chan,
            open: Open {
                peer: id,
                kind: chan.label().to_owned(),
                query,
                identity: Some(identity),
            },
        });
        entry.chans[slot(chan)] = Some(link_chan);
        self.chans.insert(link_chan, (id, chan));
    }

    fn message(&mut self, id: u32, chan: Chan, binary: bool, data: Vec<u8>, now: Instant) {
        let Some(link_chan) = self.peers.get(&id).and_then(|e| e.chans[slot(chan)]) else {
            return;
        };
        let Some(link) = self.link.as_mut() else {
            return;
        };
        let cap = if chan == Chan::Rpc {
            RPC_INBOUND_CAP
        } else {
            HTTP_INBOUND_CAP
        };
        let len = link::HEADER + data.len();
        if link.outbox.queued(link_chan) + len > cap {
            log(format!(
                "peer {id}: Node is not reading {} (inbound cap); closing",
                chan.label()
            ));
            self.close_peer(id, now);
            return;
        }
        while self.link.as_mut().is_some_and(|l| !l.outbox.has_room(len)) {
            let most = self.most_queued(id, len).unwrap_or(id);
            log(format!(
                "peer {most}: Node is not reading, and most of what waits for it is this device's \
                 (total inbound cap); closing"
            ));
            self.close_peer(most, now);
            if most == id {
                return;
            }
        }
        if let Some(link) = self.link.as_mut() {
            link.send(&ToNode::Data {
                chan: link_chan,
                binary,
                data,
            });
        }
    }

    /// The peer with the most queued toward Node, of the session with the most: a device can't
    /// spread it over several peers to have another one closed. A guest with anything queued goes
    /// first: a link opened in many browsers must not cost a device its connection. `len` more from
    /// `sender` counts.
    fn most_queued(&self, sender: u32, len: usize) -> Option<u32> {
        let link = self.link.as_ref()?;
        let mut sessions: HashMap<&str, usize> = HashMap::new();
        let mut peers = Vec::new();
        for (&id, entry) in &self.peers {
            let PeerKind::Session { session_id } = &entry.kind else {
                continue;
            };
            let queued = entry
                .chans
                .iter()
                .flatten()
                .map(|&c| link.queued(c))
                .sum::<usize>();
            let queued = if id == sender { queued + len } else { queued };
            *sessions.entry(session_id).or_default() += queued;
            peers.push((session_id, entry.guest.is_some() && queued > 0, queued, id));
        }
        peers
            .into_iter()
            .max_by_key(|&(session, guest, queued, id)| {
                (guest, sessions[session.as_str()], queued, id)
            })
            .map(|(.., id)| id)
    }

    // ---- parent fd ----------------------------------------------------------------------------

    fn read_parent(&mut self, now: Instant) {
        let Some(parent) = self.parent.as_mut() else {
            return;
        };
        match parent.read(now) {
            Ok(requests) => {
                for request in requests {
                    match request {
                        Request::Signal { id, topic, frame } => {
                            self.local_signal(id, &topic, &frame, now)
                        }
                        Request::Bootstrap { id, label } => self.bootstrap(id, label.as_deref()),
                    }
                }
            }
            Err(_) => {
                log("the parent closed its socket; stopping");
                self.parent = None;
                self.shutdown = true;
            }
        }
    }

    /// The desktop window's one pairing (§7.4): the rule is `auth_ops::bootstrap_link`'s.
    fn bootstrap(&mut self, id: Value, label: Option<&str>) {
        let wall = now_ms();
        let created = self
            .state
            .as_mut()
            .map(|state| crate::auth_ops::bootstrap_link(state, label, wall));
        let reply = match created {
            Some(Ok(created)) => {
                if self.save() {
                    let f = &created.fragment;
                    let link = json!({ "env": f.env, "sig": f.sig, "kem": f.kem, "code": f.token, "mb": f.mb });
                    json!({ "id": id, "link": link })
                } else {
                    self.withdraw_link(&created.link.id);
                    json!({ "id": id, "error": "state_unsaved" })
                }
            }
            Some(Err(error)) if error.code == crate::auth_ops::ErrorCode::Forbidden => {
                json!({ "id": id, "error": "devices_exist" })
            }
            None | Some(Err(_)) => json!({ "id": id, "error": "not_ready" }),
        };
        if let Some(parent) = self.parent.as_mut() {
            parent.send(&reply);
        }
    }

    // ---- status -------------------------------------------------------------------------------

    /// What `STATUS`, the parent's status event and (S6) `f10-gateway status` / f10-auth report.
    pub fn status(&self) -> Status {
        let settings = self.state.as_ref().map(State::settings);
        let remote = match settings {
            _ if self.shutdown || !self.policy.remote_clients => "off",
            Some(s) if s.remote_enabled => {
                if !s.remote_ready() {
                    "unconfigured"
                } else {
                    match &self.ntfy.status {
                        _ if self.ntfy.failure().is_some() => "error",
                        Subscription::Connecting | Subscription::Off => "starting",
                        _ => "ready",
                    }
                }
            }
            _ => "off",
        };
        let mut warnings: Vec<String> = self.warnings.clone();
        if self.unsaved.is_some() {
            warnings.push("state_unsaved".into());
        }
        if super::auth::state_reset_pending(self.state.as_ref(), self.reset_at, now_ms()) {
            warnings.push("state_reset".into());
        }
        if self.environment_mismatch {
            warnings.push("environment_mismatch".into());
        }
        if self.sup.crash_loop() {
            warnings.push("node_crash_loop".into());
        }
        if self
            .link
            .as_ref()
            .is_some_and(|l| l.state.hello().is_some_and(|h| !h.compatible))
        {
            warnings.push("node_incompatible".into());
        }
        if self.policy.source == Source::Invalid {
            warnings.push("policy_invalid".into());
        }
        if let Some(failure) = self.ntfy.failure() {
            warnings.push(format!("ntfy_{}", failure.category.as_str()));
        }
        let update = self.update.warning(&self.node_server, Instant::now());
        warnings.extend(update.map(str::to_owned));
        Status {
            remote: remote.into(),
            fence: self.fence.into(),
            warnings,
            webhooks: self.hooks_address(),
        }
    }

    fn emit_status(&mut self) {
        let status = self.status();
        let ready = self.node_ready();
        if self.last_status.as_ref() == Some(&(status.clone(), ready)) {
            return;
        }
        self.last_status = Some((status.clone(), ready));
        if let Some(link) = self.link.as_mut().filter(|l| l.state.hello().is_some()) {
            link.send(&ToNode::Status(status.clone()));
        }
        if let Some(parent) = self.parent.as_mut() {
            parent.send(&json!({
                "ev": "status",
                "nodeReady": ready,
                "remote": status.remote,
                "fence": status.fence,
                "warnings": status.warnings,
            }));
        }
    }

    fn flush_io(&mut self) {
        let now = Instant::now();
        if self.link.as_ref().is_some_and(|l| l.outbox.overflowed()) {
            self.link_fault(link::Fault::Overflow, now);
        }
        let mut broken = false;
        if let Some(link) = self.link.as_mut() {
            let socket = &mut link.socket;
            broken = link.outbox.flush(|bytes| socket.write(bytes)).is_err();
        }
        if broken {
            log("the link to Node broke");
            self.drop_link(now);
        }
        if let Some(parent) = self.parent.as_mut()
            && parent.flush().is_err()
        {
            log("the parent closed its socket; stopping");
            self.parent = None;
            self.shutdown = true;
        }
    }

    // ---- settings, ntfy, dns ------------------------------------------------------------------

    /// Settings changed (S6: f10-auth `settings.update`, admin `config set`): resolve STUN again,
    /// resubscribe ntfy if its URL, token, prefix or mailboxes changed, move the webhook listener.
    pub fn settings_changed(&mut self) {
        let url = self
            .state
            .as_ref()
            .map(|s| stun_lookup_url(s.settings(), self.policy.remote_clients).to_owned())
            .unwrap_or_default();
        if url != self.stun_url {
            self.stun_url = url.clone();
            self.stun_addrs.clear();
            if let Some(dns) = &self.dns {
                dns.set(&url);
            }
        }
        self.sync_ntfy();
        self.sync_hooks();
    }

    /// Subscribes to the current mailbox set (a new subscription when it or the config changed;
    /// the old one keeps reading until the new one opens). Only while Node is ready: an offer that
    /// can't be answered yet stays on ntfy, and the next subscription asks for it.
    pub fn sync_ntfy(&mut self) {
        if self.shutdown {
            return;
        }
        let wall = now_ms();
        let desired = self.state.as_ref().and_then(|state| {
            let s = state.settings();
            let on = self.policy.remote_clients && s.remote_enabled && s.remote_ready();
            on.then(|| {
                let topics = state.mailbox_topics(wall);
                (Ntfy::new(&s.ntfy_url, &s.ntfy_token), topics)
            })
        });
        let Some((config, topics)) = desired else {
            self.stop_subscription();
            self.ntfy.config = None;
            self.ntfy.topics.clear();
            self.ntfy.refused = None;
            self.ntfy.status = Subscription::Off;
            return;
        };
        if !self.node_ready() {
            self.stop_subscription();
            self.ntfy.topics.clear();
            self.ntfy.status = Subscription::Connecting;
            return;
        }
        if self.ntfy.config.as_ref() == Some(&config)
            && self.ntfy.topics == topics
            && (self.ntfy.stop.is_some() || self.ntfy.status == Subscription::Idle)
        {
            return;
        }
        if self.ntfy.config.as_ref() != Some(&config) {
            self.stop_subscription();
            self.ntfy.refused = None;
        }
        self.ntfy.config = Some(config.clone());
        self.ntfy.topics = topics.clone();
        self.ntfy.generation += 1;
        if topics.is_empty() {
            self.stop_subscription();
            self.ntfy.status = Subscription::Idle;
            return;
        }
        if let Some(old) = self.ntfy.stop.take() {
            // One that never opened goes; a `previous` then still waits for a stream to open.
            if std::mem::take(&mut self.ntfy.open) {
                self.ntfy.previous = Some((self.ntfy.generation - 1, old));
            } else {
                old.stop();
            }
        }
        let generation = self.ntfy.generation;
        let (tx, wake) = (self.tx.clone(), self.wake.clone());
        let spawned = crate::signaling::ntfy::subscribe(config, topics, move |event| {
            let message = Msg::Sub { generation, event };
            let ok = match &message {
                Msg::Sub {
                    event: SubEvent::Frame { .. },
                    ..
                } => match tx.try_send(message) {
                    Ok(()) | Err(TrySendError::Full(_)) => true,
                    Err(TrySendError::Disconnected(_)) => false,
                },
                _ => tx.send(message).is_ok(),
            };
            wake.wake();
            ok
        });
        match spawned {
            Ok(stop) => {
                self.ntfy.stop = Some(stop);
                if self.ntfy.status != Subscription::Live {
                    self.ntfy.status = Subscription::Connecting;
                }
            }
            Err(error) => log(format!("could not start the ntfy subscriber: {error}")),
        }
    }

    fn stop_subscription(&mut self) {
        if let Some(stop) = self.ntfy.stop.take() {
            stop.stop();
        }
        if let Some((_, stop)) = self.ntfy.previous.take() {
            stop.stop();
        }
        self.ntfy.open = false;
        self.ntfy.open_topics.clear();
    }

    fn worker_messages(&mut self, now: Instant) {
        while let Ok(message) = self.rx.try_recv() {
            match message {
                Msg::Dns { url, addrs } => {
                    if url == self.stun_url {
                        self.stun_addrs = addrs;
                    }
                }
                Msg::Published { to, result } => self.published(&to, result, now),
                Msg::Sub { generation, event } => self.subscription_event(generation, event, now),
                Msg::Probe { peer, id, result } => self.probe_done(peer, id, result, now),
                Msg::Hook(delivery) => self.hook_delivery(delivery, now),
                Msg::Staged {
                    check,
                    version,
                    outcome,
                } => self.staged(check, version, outcome),
            }
        }
    }

    fn subscription_event(&mut self, generation: u64, event: SubEvent, now: Instant) {
        let current = generation == self.ntfy.generation;
        let previous = self
            .ntfy
            .previous
            .as_ref()
            .is_some_and(|(g, ..)| *g == generation);
        if !current && !previous {
            return;
        }
        match event {
            SubEvent::Open if current => {
                self.ntfy.open = true;
                self.ntfy.open_topics = self.ntfy.topics.iter().cloned().collect();
                self.ntfy.status = Subscription::Live;
                // It can be reached again.
                self.ntfy.refused = self
                    .ntfy
                    .refused
                    .take_if(|(failure, _)| failure.category != Category::Unreachable);
                if let Some((_, stop)) = self.ntfy.previous.take() {
                    stop.stop();
                }
                let held = std::mem::take(&mut self.held);
                for held in held {
                    if self.ntfy.open_topics.contains(&held.mailbox) {
                        self.send_held(held);
                    } else {
                        self.held.push(held);
                    }
                }
            }
            SubEvent::Retrying { failure, delay } if current => {
                log(format!(
                    "ntfy subscription failed ({}), retrying in {} s",
                    failure.category.as_str(),
                    delay.as_secs()
                ));
                self.ntfy.open = false;
                if self.ntfy.previous.is_none() {
                    self.ntfy.open_topics.clear();
                }
                self.ntfy.status = Subscription::Retrying(failure);
            }
            // The newest one is on its way: this one needn't try again.
            SubEvent::Retrying { .. } => {
                if let Some((_, stop)) = self.ntfy.previous.take() {
                    stop.stop();
                }
                self.ntfy.open_topics.clear();
                if self.ntfy.status == Subscription::Live {
                    self.ntfy.status = Subscription::Connecting;
                }
            }
            SubEvent::Frame { topic, id, frame } => {
                // Not remembered as seen: ntfy may still have it when Node is back.
                if !self.node_ready() {
                    return;
                }
                // Two subscriptions overlap while the mailbox set changes.
                if !self.ntfy.seen_set.insert(id.clone()) {
                    return;
                }
                self.ntfy.seen.push_back(id);
                if self.ntfy.seen.len() > SEEN_FRAME_IDS
                    && let Some(old) = self.ntfy.seen.pop_front()
                {
                    self.ntfy.seen_set.remove(&old);
                }
                self.ntfy_signal(&topic, &frame, now);
            }
            _ => {}
        }
    }

    /// ntfy took or refused an answer, or `settings.test` showed that it takes them.
    pub(super) fn published(&mut self, to: &Ntfy, result: Result<(), Failure>, now: Instant) {
        if let Err(failure) = result {
            log(format!(
                "ntfy publish failed: {}",
                failure.category.as_str()
            ));
        }
        // The outcome may be from before the settings changed.
        if self.ntfy.config.as_ref() == Some(to) {
            self.ntfy.refused = result.err().map(|failure| (failure, now));
        }
    }

    pub(super) fn publish(&self, topic: &str, frame: &[u8]) {
        if let (Some(publisher), Some(config)) = (&self.publisher, &self.ntfy.config) {
            publisher.publish(config, topic, frame);
        }
    }

    pub(super) fn send_held(&mut self, held: Held) {
        self.publish(&held.reply, &held.frame);
    }
}

#[derive(Debug, Clone, Copy)]
enum Owner {
    Signal,
    Wake,
    Link,
    Parent,
    NodeExit,
    Admin,
    Peer(u32),
}

/// The session Node may hear OPEN for: live (not revoked, not expired) and holding scopes
/// (design §5.2, r5 A6), or a guest's, which holds none.
fn openable<'a>(state: &'a State, session_id: &str, wall: u64) -> Option<&'a Device> {
    state
        .live_device(session_id, wall)
        .filter(|device| device.grant_ok())
}

pub(super) fn slot(chan: Chan) -> usize {
    match chan {
        Chan::Rpc => 0,
        _ => 1,
    }
}

/// The STUN server to keep resolved: none while remote access is off, so an unused default name
/// is never looked up.
fn stun_lookup_url(settings: &Settings, remote_clients: bool) -> &str {
    if remote_clients && settings.remote_ready() {
        &settings.stun_url
    } else {
        ""
    }
}

#[cfg(test)]
mod tests {
    use std::os::unix::fs::PermissionsExt;
    use std::sync::atomic::AtomicU64;

    use super::*;
    use crate::signaling::keys::EnvironmentKeys;
    use crate::store::Subject;

    static TICK: AtomicU64 = AtomicU64::new(1_900_000_000_000);

    /// Every read is one millisecond later than the last.
    fn ticking() -> u64 {
        TICK.fetch_add(1, Ordering::Relaxed)
    }

    /// A connected peer of `device` with its `rpc` (a guest's `http`) channel open toward Node.
    fn connected(gateway: &mut Gateway, device: &Device, now: Instant) -> u32 {
        let id = dial(gateway, device, false, now);
        assert!(gateway.peers[&id].attached);
        id
    }

    fn dial(gateway: &mut Gateway, device: &Device, local: bool, now: Instant) -> u32 {
        let id = gateway.add_peer(PeerEntry {
            peer: Peer::for_test(now),
            kind: PeerKind::Session {
                session_id: device.session_id.clone(),
            },
            local,
            guest: device.guest.clone().map(|share_id| GuestBrowser {
                share_id,
                kid: device.kid.clone(),
                joining: false,
            }),
            offer: OfferCtx {
                nonce: String::new(),
                recipient: device.keys(),
                label: None,
                prev: None,
                query: String::new(),
                reply: String::new(),
            },
            reply: None,
            pending: false,
            attached: false,
            chans: [None, None],
            rpc_open: false,
            http_waiting: false,
        });
        let main = if device.is_guest() {
            Chan::Http
        } else {
            Chan::Rpc
        };
        gateway.channel_open(id, main, now);
        id
    }

    /// Everything queued toward Node: type and JSON.
    fn sent_to_node(gateway: &mut Gateway) -> Vec<(u8, Value)> {
        let mut bytes = Vec::new();
        let link = gateway.link.as_mut().unwrap();
        link.outbox
            .flush(|part| {
                bytes.extend_from_slice(part);
                Ok(part.len())
            })
            .unwrap();
        let mut reader = Reader::default();
        reader.push(&bytes);
        std::iter::from_fn(|| reader.next_frame().unwrap())
            .map(|raw| {
                let json = serde_json::from_slice(&raw.payload).unwrap_or_default();
                (raw.kind, json)
            })
            .collect()
    }

    /// Only a Node that says protocol 3 hears of a guest, as its own kind of frame, and only for
    /// `http` over the network.
    #[test]
    fn guests_reach_only_a_node_that_serves_them() {
        let root = std::env::temp_dir().join(format!("f10-gateway-guests-{}", std::process::id()));
        for proto in [[1, 2], [1, 3]] {
            let _ = std::fs::remove_dir_all(&root);
            let dir = StateDir::open(&root.join("gateway")).unwrap();
            let wall = now_ms();
            let mut state = dir.first_start("env-1", None).unwrap();
            let (link, _) = state.create_guest_link("admin", wall).unwrap();
            let share = link.guest.clone().unwrap();
            let keys = EnvironmentKeys::generate().unwrap();
            let browser = state
                .pair_device(&link.id, &keys.public, None, wall)
                .unwrap();
            let mut gateway = Gateway::new(Startup::for_test(dir, state, Policy::none())).unwrap();
            gateway.node_for_test("env-1", proto);
            let now = Instant::now();
            gateway.session_changed(&browser.session_id);
            let id = dial(&mut gateway, &browser, false, now);
            let kinds =
                |sent: &[(u8, Value)]| sent.iter().map(|(kind, _)| *kind).collect::<Vec<_>>();
            let sent = sent_to_node(&mut gateway);
            if proto[1] < 3 {
                assert!(!gateway.peers.contains_key(&id));
                for kind in [link::T_OPEN, link::T_GUESTS, link::T_SESSION] {
                    assert!(!kinds(&sent).contains(&kind), "{sent:?}");
                }
                drop(gateway);
                continue;
            }
            let of = |sent: &[(u8, Value)], kind| {
                let found: Vec<Value> = sent
                    .iter()
                    .filter(|(k, _)| *k == kind)
                    .map(|(_, json)| json.clone())
                    .collect();
                found
            };
            let [open] = &of(&sent, link::T_OPEN)[..] else {
                panic!("{sent:?}");
            };
            assert_eq!(open["kind"], "http");
            assert_eq!(open["identity"]["guest"], json!(share));
            assert_eq!(open["identity"]["scopes"], json!([]));
            let entry = |open: bool| json!({"guests": [{"shareId": share, "linkOpen": open, "expiresAt": link.expires_at}]});
            assert_eq!(of(&sent, link::T_GUESTS), [entry(true)]);
            assert!(!kinds(&sent).contains(&link::T_SESSION), "{sent:?}");
            for (_, sessions) in sent.iter().filter(|(kind, _)| *kind == link::T_SESSIONS) {
                assert_eq!(sessions["sessions"], json!([]));
            }

            // Another channel, or the same one over the parent fd, ends the peer.
            let rpc = dial(&mut gateway, &browser, false, now);
            gateway.channel_open(rpc, Chan::Rpc, now);
            let local = dial(&mut gateway, &browser, true, now);
            assert!(!gateway.peers.contains_key(&rpc) && !gateway.peers.contains_key(&local));
            assert!(gateway.peers.contains_key(&id));

            // Node may end the link, then the guest: GUESTS first, then the answer.
            sent_to_node(&mut gateway);
            let share_id = share.clone();
            gateway.node_frame(FromNode::RevokeGuestLink { share_id }, now);
            let sent = sent_to_node(&mut gateway);
            assert_eq!(kinds(&sent), [link::T_GUESTS, link::T_NARROWED]);
            assert_eq!(of(&sent, link::T_GUESTS), [entry(false)]);
            assert!(gateway.peers.contains_key(&id));
            let share_id = share.clone();
            gateway.node_frame(FromNode::RevokeGuest { share_id }, now);
            let sent = sent_to_node(&mut gateway);
            assert_eq!(of(&sent, link::T_GUESTS), [json!({"guests": []})]);
            assert_eq!(sent.last().unwrap().1, json!({"saved": true}));
            assert!(gateway.peers.is_empty());
            let file = std::fs::read(gateway.dir.path().join("gateway.json")).unwrap();
            let saved: Value = serde_json::from_slice(&file).unwrap();
            assert_eq!(saved["pairingLinks"], json!([]));
            assert!(saved["devices"][0]["revokedAt"].is_u64());
            drop(gateway);
        }
        let _ = std::fs::remove_dir_all(&root);
    }

    /// r5 A6: no OPEN for a session without scopes, even one the store never holds.
    #[test]
    fn sessions_without_scopes_never_open() {
        let keys = EnvironmentKeys::generate().unwrap();
        let mut state = State::new("env-1", keys, None).unwrap();
        let scopes = crate::scopes::normalize(&["orchestration:read".to_owned()]).unwrap();
        let (link, _) = state
            .create_link(Subject::Device, None, scopes, 60_000, "admin", 1)
            .unwrap();
        let device = EnvironmentKeys::generate().unwrap();
        let id = state
            .pair_device(&link.id, &device.public, None, 1)
            .unwrap()
            .session_id;
        assert!(openable(&state, &id, 2).is_some());
        state.data.devices[0].scopes.clear();
        assert!(openable(&state, &id, 2).is_none());
        state.data.devices[0].scopes = vec!["orchestration:read".into()];
        state.revoke(&id, 2);
        assert!(openable(&state, &id, 3).is_none());
    }

    /// S5 review F2: a REVOKE_OTHERS is on disk even when the clock moves during it.
    #[test]
    fn revoke_others_is_saved_however_the_clock_moves() {
        let root = std::env::temp_dir().join(format!("f10-gateway-revoke-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let dir = StateDir::open(&root.join("gateway")).unwrap();
        let now = TICK.load(Ordering::Relaxed);
        let mut state = dir.first_start("env-1", None).unwrap();
        let scopes = crate::scopes::normalize(&["orchestration:read".to_owned()]).unwrap();
        let mut sessions = Vec::new();
        for _ in 0..3 {
            let (link, _) = state
                .create_link(Subject::Device, None, scopes.clone(), 60_000, "admin", now)
                .unwrap();
            let keys = EnvironmentKeys::generate().unwrap();
            let device = state
                .pair_device(&link.id, &keys.public, None, now)
                .unwrap();
            sessions.push(device.session_id);
        }
        dir.write(&state).unwrap();
        let mut gateway = Gateway::new(Startup::for_test(dir, state, Policy::none())).unwrap();
        gateway.clock = ticking;
        gateway.node_frame(
            FromNode::RevokeOthers {
                keep_session_id: sessions[0].clone(),
            },
            Instant::now(),
        );
        // Read directly: reopening the dir would race other tests' forks for its lock.
        let file = std::fs::read(gateway.dir.path().join("gateway.json")).unwrap();
        let saved: Value = serde_json::from_slice(&file).unwrap();
        let revoked = |id: &str| {
            saved["devices"]
                .as_array()
                .unwrap()
                .iter()
                .find(|d| d["sessionId"] == id)
                .unwrap()["revokedAt"]
                .is_u64()
        };
        assert!(!revoked(&sessions[0]));
        assert!(revoked(&sessions[1]) && revoked(&sessions[2]));
        drop(gateway);
        let _ = std::fs::remove_dir_all(&root);
    }

    /// A connected device is closed the moment its session expires, not at the next housekeeping;
    /// another session's device stays.
    #[test]
    fn a_connected_device_is_closed_when_its_session_expires() {
        static CLOCK: AtomicU64 = AtomicU64::new(0);

        let root = std::env::temp_dir().join(format!("f10-gateway-expiry-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let dir = StateDir::open(&root.join("gateway")).unwrap();
        let wall = now_ms();
        let mut state = dir.first_start("env-1", None).unwrap();
        let scopes = crate::scopes::normalize(&["orchestration:read".to_owned()]).unwrap();
        let devices = [wall, wall + 60_000].map(|paired_at| {
            let (link, _) = state
                .create_link(Subject::Device, None, scopes.clone(), 1, "admin", paired_at)
                .unwrap();
            let keys = EnvironmentKeys::generate().unwrap();
            state
                .pair_device(&link.id, &keys.public, None, paired_at)
                .unwrap()
        });
        let mut gateway = Gateway::new(Startup::for_test(dir, state, Policy::none())).unwrap();
        gateway.clock = || CLOCK.load(Ordering::Relaxed);
        gateway.node_ready_for_test("env-1");
        // Every timer below runs at this instant, so only the wall clock can end a peer.
        let now = Instant::now();
        let [expiring, other] = devices
            .each_ref()
            .map(|device| connected(&mut gateway, device, now));

        CLOCK.store(devices[0].expires_at - 1, Ordering::Relaxed);
        gateway.timers(now);
        assert!(gateway.peers.contains_key(&expiring) && gateway.peers.contains_key(&other));

        CLOCK.store(devices[0].expires_at, Ordering::Relaxed);
        gateway.timers(now);
        assert!(!gateway.peers.contains_key(&expiring));
        assert!(gateway.peers.contains_key(&other));
        assert!(gateway.chans.values().all(|(peer, _)| *peer == other));
        drop(gateway);
        let _ = std::fs::remove_dir_all(&root);
    }

    /// Node reads nothing. One device fills the total over several connections: it pays, not the
    /// one that sends next.
    #[test]
    fn the_device_with_the_most_queued_makes_room() {
        let root = std::env::temp_dir().join(format!("f10-gateway-total-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let dir = StateDir::open(&root.join("gateway")).unwrap();
        let wall = now_ms();
        let mut state = dir.first_start("env-1", None).unwrap();
        let scopes = crate::scopes::normalize(&["orchestration:read".to_owned()]).unwrap();
        let [greedy, other] = [(); 2].map(|()| {
            let (link, _) = state
                .create_link(Subject::Device, None, scopes.clone(), 60_000, "admin", wall)
                .unwrap();
            let keys = EnvironmentKeys::generate().unwrap();
            state
                .pair_device(&link.id, &keys.public, None, wall)
                .unwrap()
        });
        let (link, _) = state.create_guest_link("admin", wall).unwrap();
        let keys = EnvironmentKeys::generate().unwrap();
        let guest = state
            .pair_device(&link.id, &keys.public, None, wall)
            .unwrap();
        let mut gateway = Gateway::new(Startup::for_test(dir, state, Policy::none())).unwrap();
        gateway.node_ready_for_test("env-1");
        let now = Instant::now();
        let part = vec![0; link::MAX_DATA - link::HEADER];
        let fill = |gateway: &mut Gateway, id: u32, parts: usize| {
            for _ in 0..parts {
                gateway.message(id, Chan::Rpc, true, part.clone(), now);
            }
        };
        let most = connected(&mut gateway, &other, now);
        fill(&mut gateway, most, 32);
        let greedy: Vec<u32> = (0..8)
            .map(|_| connected(&mut gateway, &greedy, now))
            .collect();
        for &id in &greedy {
            fill(&mut gateway, id, 28);
        }
        // Full now. One connection of the other device has more waiting than any greedy one.
        let next = connected(&mut gateway, &other, now);
        assert_eq!(gateway.peers.len(), 10);
        fill(&mut gateway, next, 1);
        let queued = |gateway: &Gateway| {
            let link = gateway.link.as_ref().unwrap();
            gateway.chans.keys().map(|&c| link.queued(c)).sum::<usize>()
        };
        assert!(gateway.peers.contains_key(&most) && gateway.peers.contains_key(&next));
        assert_eq!(gateway.peers.len(), 9);
        assert!(queued(&gateway) <= link::DATA_QUEUE_CAP);

        // A guest with anything queued goes before every device.
        let guest = connected(&mut gateway, &guest, now);
        gateway.message(guest, Chan::Http, true, vec![0; 64], now);
        assert_eq!(gateway.most_queued(most, part.len()), Some(guest));
        drop(gateway);
        let _ = std::fs::remove_dir_all(&root);
    }

    /// Only a gateway whose program was replaced leaves over Node's protocol, so the one that
    /// systemd starts next stays.
    #[test]
    fn an_incompatible_node_ends_only_a_replaced_gateway() {
        let root = std::env::temp_dir().join(format!("f10-gateway-program-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let dir = StateDir::open(&root.join("gateway")).unwrap();
        let state = dir.first_start("env-1", None).unwrap();
        let mut gateway = Gateway::new(Startup::for_test(dir, state, Policy::none())).unwrap();
        let hello = |compatible| {
            FromNode::Hello(NodeHello {
                proto: [9, 9],
                server: "1".into(),
                op: 2,
                environment_id: "env-1".into(),
                name: String::new(),
                compatible,
            })
        };
        let path = root.join("f10-gateway");
        let install = |mode| {
            let new = root.join("new");
            std::fs::write(&new, "x").unwrap();
            std::fs::set_permissions(&new, std::fs::Permissions::from_mode(mode)).unwrap();
            std::fs::rename(&new, &path).unwrap();
        };
        install(0o755);
        let running = root.join("running");
        std::fs::hard_link(&path, &running).unwrap();
        gateway.program = Program::at(&path, &running);
        assert!(gateway.program.is_some());
        for step in ["as started", "missing", "not executable"] {
            match step {
                "missing" => std::fs::remove_file(&path).unwrap(),
                "not executable" => install(0o644),
                _ => {}
            }
            gateway.node_frame(hello(false), Instant::now());
            assert!(!gateway.shutdown, "{step}");
        }
        install(0o755);
        assert!(Program::at(&path, &running).is_none(), "replaced already");
        gateway.node_frame(hello(true), Instant::now());
        assert!(!gateway.shutdown);
        gateway.node_frame(hello(false), Instant::now());
        assert!(gateway.shutdown);
        drop(gateway);
        let _ = std::fs::remove_dir_all(&root);
    }

    /// ntfy may keep nothing, so whatever happens to newer subscriptions, the open one is read
    /// until one of them opens.
    #[test]
    fn mailboxes_that_change_twice_are_never_unread() {
        use std::io::BufRead;
        use std::net::{TcpListener, TcpStream};

        let root = std::env::temp_dir().join(format!("f10-gateway-swap-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let dir = StateDir::open(&root.join("gateway")).unwrap();
        let ntfy = TcpListener::bind("127.0.0.1:0").unwrap();
        let mut state = dir.first_start("env-1", None).unwrap();
        let settings = &mut state.data.settings;
        settings.remote_enabled = true;
        settings.ntfy_url = format!("http://{}", ntfy.local_addr().unwrap());
        settings.topic_prefix = "test".into();
        settings.web_app_url = "http://localhost:1".into();
        settings.stun_url = String::new();
        let mut gateway = Gateway::new(Startup::for_test(dir, state, Policy::none())).unwrap();
        gateway.node_ready_for_test("env-1");

        // A subscription, not answered yet.
        let subscribed = || {
            let (stream, _) = ntfy.accept().unwrap();
            let mut request = std::io::BufReader::new(stream.try_clone().unwrap());
            let mut line = String::new();
            while line != "\r\n" {
                line.clear();
                assert_ne!(request.read_line(&mut line).unwrap(), 0);
            }
            stream
        };
        let change = |gateway: &mut Gateway| {
            let state = gateway.state.as_mut().unwrap();
            state.create_guest_link("admin", now_ms()).unwrap();
            gateway.sync_ntfy();
            subscribed()
        };
        let event = |mut stream: &TcpStream, id: &str, event: &str, topic: &str| {
            let line = json!({"id": id, "event": event, "topic": topic, "message": "AQ"});
            stream.write_all(format!("{line}\n").as_bytes()).unwrap();
        };
        let open = |mut stream: &TcpStream| {
            stream
                .write_all(b"HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n")
                .unwrap();
            event(stream, "open", "open", "");
        };
        let hear = |gateway: &mut Gateway| {
            let message = gateway.rx.recv_timeout(Duration::from_secs(10));
            let Ok(Msg::Sub { generation, event }) = message else {
                panic!("heard nothing");
            };
            gateway.subscription_event(generation, event, Instant::now());
        };

        let first = change(&mut gateway);
        open(&first);
        hear(&mut gateway);
        assert_eq!(gateway.ntfy.status, Subscription::Live);
        let topic = gateway.ntfy.topics[0].clone();

        let _second = change(&mut gateway);
        let mut third = change(&mut gateway);
        event(&first, "during-swap", "message", &topic);
        hear(&mut gateway);
        assert!(gateway.ntfy.seen_set.contains("during-swap"));

        third
            .write_all(
                b"HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
            )
            .unwrap();
        hear(&mut gateway);
        assert!(matches!(gateway.ntfy.status, Subscription::Retrying(_)));
        event(&first, "after-429", "message", &topic);
        hear(&mut gateway);
        assert!(gateway.ntfy.seen_set.contains("after-429"));

        let retry = subscribed();
        open(&retry);
        hear(&mut gateway);
        assert_eq!(gateway.ntfy.status, Subscription::Live);
        first
            .set_read_timeout(Some(Duration::from_secs(10)))
            .unwrap();
        let read = (&first).read(&mut [0; 16]);
        let ended = |error: &std::io::Error| error.kind() == io::ErrorKind::ConnectionReset;
        assert!(
            matches!(&read, Ok(0)) || read.as_ref().is_err_and(ended),
            "{read:?}"
        );
        drop(gateway);
        let _ = std::fs::remove_dir_all(&root);
    }

    /// Nothing asks ntfy again just for the status, so what passes by itself is forgotten, and
    /// refused access only once ntfy takes an answer.
    #[test]
    fn a_refused_answer_is_the_status_until_it_can_be_over() {
        let now = Instant::now();
        let refused = |category| Failure {
            category,
            status: None,
        };
        let root = std::env::temp_dir().join(format!("f10-gateway-refused-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let dir = StateDir::open(&root.join("gateway")).unwrap();
        let state = dir.first_start("env-1", None).unwrap();
        let mut gateway = Gateway::new(Startup::for_test(dir, state, Policy::none())).unwrap();
        let to = Ntfy::new("http://127.0.0.1:1", "");
        gateway.ntfy.config = Some(to.clone());
        gateway.ntfy.status = Subscription::Live;
        for (category, stays) in [(Category::RateLimited, false), (Category::Forbidden, true)] {
            gateway.published(&to, Err(refused(category)), now);
            gateway.ntfy.forget_refused(now + REFUSED_FOR / 2);
            assert_eq!(gateway.ntfy.failure(), Some(refused(category)));
            gateway.ntfy.forget_refused(now + REFUSED_FOR);
            assert_eq!(gateway.ntfy.failure().is_some(), stays);
        }
        // An outcome from before the settings changed says nothing about this server.
        gateway.published(&Ntfy::new("http://127.0.0.1:2", ""), Ok(()), now);
        assert!(gateway.ntfy.failure().is_some());
        gateway.published(&to, Ok(()), now);
        assert_eq!(gateway.ntfy.failure(), None);
        drop(gateway);
        let _ = std::fs::remove_dir_all(&root);
    }

    /// S15 review F7: no STUN lookups while remote access is off or not set up.
    #[test]
    fn stun_is_resolved_only_while_remote_is_on() {
        let mut s = Settings {
            remote_enabled: true,
            ntfy_url: "http://127.0.0.1:1".into(),
            topic_prefix: "dev".into(),
            web_app_url: "http://localhost:1".into(),
            stun_url: "stun:192.0.2.7:3478".into(),
            ..Settings::default()
        };
        assert_eq!(stun_lookup_url(&s, true), "stun:192.0.2.7:3478");
        assert_eq!(stun_lookup_url(&s, false), "");
        s.web_app_url.clear();
        assert_eq!(stun_lookup_url(&s, true), "");
        s.web_app_url = "http://localhost:1".into();
        s.remote_enabled = false;
        assert_eq!(stun_lookup_url(&s, true), "");
    }
}
