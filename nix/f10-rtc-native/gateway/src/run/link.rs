//! The gateway ↔ Node link on fd 8 (design §5.2, §5.3): `u32 BE len | u8 type | u32 BE chan |
//! payload`. Node may only narrow: what it sends is HELLO, INFO, DATA, CLOSE, REVOKE,
//! REVOKE_OTHERS, REVOKE_GUEST, REVOKE_GUEST_LINK and STAGE_UPDATE, and nothing it sends creates,
//! restores or widens a session. Everything else from Node is a fault (the gateway closes the link
//! and restarts Node). The Node codec (`apps/server/src/gateway/linkFrames.ts`) tests against the same `tests/fixtures/link-frames.json`.

use std::collections::{HashMap, HashSet, VecDeque};

use serde::{Deserialize, Serialize};

/// The link protocol versions this gateway speaks, as `[min, max]`. An update can leave either end
/// a release behind the other, so a new version keeps the last one: 2 only adds NARROWED,
/// 3 only guests (`Identity.guest`, GUESTS, REVOKE_GUEST, REVOKE_GUEST_LINK).
/// HELLO and STAGE_UPDATE never change: with them a Node stages the gateway that ends a mismatch.
pub const PROTOCOL: [u32; 2] = [1, 3];

pub const T_HELLO: u8 = 0x01;
pub const T_OPEN: u8 = 0x02;
pub const T_DATA_TEXT: u8 = 0x03;
pub const T_DATA_BIN: u8 = 0x04;
pub const T_CLOSE: u8 = 0x05;
pub const T_CREDIT: u8 = 0x06;
pub const T_SESSIONS: u8 = 0x07;
pub const T_SESSION: u8 = 0x08;
pub const T_REVOKED: u8 = 0x09;
pub const T_STATUS: u8 = 0x0a;
pub const T_NARROWED: u8 = 0x0b;
pub const T_STAGE_RESULT: u8 = 0x0c;
pub const T_GUESTS: u8 = 0x0d;
pub const T_INFO: u8 = 0x10;
pub const T_REVOKE: u8 = 0x11;
pub const T_REVOKE_OTHERS: u8 = 0x12;
pub const T_STAGE_UPDATE: u8 = 0x13;
pub const T_REVOKE_GUEST: u8 = 0x14;
pub const T_REVOKE_GUEST_LINK: u8 = 0x15;

pub const HEADER: usize = 9;
/// Bytes after the length field (type, chan and payload) at most.
pub const MAX_FRAME_LENGTH: usize = 1024 * 1024;
/// One SCTP message: what a data channel carries.
pub const MAX_DATA: usize = f10_rtc_core::MAX_MESSAGE;
const MAX_NAME_CHARS: usize = crate::signaling::payload::ENVIRONMENT_NAME_MAX_LENGTH;
const MAX_VERSION_CHARS: usize = 64;
const MAX_ID_CHARS: usize = 128;
/// Bytes of non-DATA frames queued toward Node (REVOKED, SESSIONS, CREDIT, OPEN, ...). Past it
/// Node isn't reading its link: a fault (DATA has its per-chan caps, design §3.3).
pub const CONTROL_QUEUE_CAP: usize = 16 << 20;
/// DATA queued toward Node over all channels. Room for several at their own cap; a client that
/// fills a channel, disconnects and comes back can't pile up more.
pub const DATA_QUEUE_CAP: usize = 64 << 20;

/// Who a channel belongs to (times in epoch ms). `local` marks a session whose offer came over the
/// desktop's parent fd.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Identity {
    pub session_id: String,
    pub subject: String,
    pub label: String,
    pub scopes: Vec<String>,
    pub kid: String,
    pub issued_at: u64,
    pub expires_at: u64,
    pub local: bool,
    /// The share id of a guest, whose scopes are always empty: a Node that doesn't know the field
    /// closes a channel without scopes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub guest: Option<String>,
}

/// One guest whose link is open or that has a live browser.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GuestEntry {
    pub share_id: String,
    pub link_open: bool,
    pub expires_at: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionEntry {
    #[serde(flatten)]
    pub identity: Identity,
    pub connected: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GatewayHello {
    /// The lowest version, and all that Node knew to read before `proto_max` came.
    pub proto: u32,
    pub proto_max: u32,
    pub gateway: String,
    pub environment_id: Option<String>,
    pub dev: bool,
    pub fence: String,
    /// Whether this gateway installs what Node stages. One from before STAGE_UPDATE doesn't know
    /// that frame, so Node sends it only where this is true.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub takes_updates: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Open {
    pub peer: u32,
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub query: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub identity: Option<Identity>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Status {
    pub remote: String,
    pub fence: String,
    pub warnings: Vec<String>,
    /// Present while the webhook listener is open.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub webhooks: Option<HooksAddress>,
}

/// What a hook's path is appended to: the user's public address, or else the listener's own.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HooksAddress {
    pub url: String,
    pub public: bool,
}

/// A frame the gateway sends.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ToNode {
    Hello(GatewayHello),
    Open {
        chan: u32,
        open: Open,
    },
    Data {
        chan: u32,
        binary: bool,
        data: Vec<u8>,
    },
    Close {
        chan: u32,
        reason: Option<String>,
    },
    ClosePeer {
        peer: u32,
        reason: Option<String>,
    },
    Credit {
        chan: u32,
        bytes: u32,
    },
    Sessions(Vec<SessionEntry>),
    Session(Identity),
    Revoked {
        session_id: String,
    },
    Status(Status),
    /// Every guest there is, after SESSIONS and on every change: one that is missing has ended.
    /// Protocol 3; an older Node gets none.
    Guests(Vec<GuestEntry>),
    /// Answers each REVOKE, REVOKE_OTHERS, REVOKE_GUEST and REVOKE_GUEST_LINK, in order: applied,
    /// and whether it is on disk. Protocol 2; an older Node gets none.
    Narrowed {
        saved: bool,
    },
    /// Answers STAGE_UPDATE, so only the Node that sent it sees it.
    StageResult {
        version: String,
        outcome: StageOutcome,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "result", rename_all = "camelCase")]
pub enum StageOutcome {
    /// The running gateway is the one in this release.
    Current,
    /// The gateway stops Node and continues as the new one.
    Installing,
    /// `reason`: `Refusal::code`.
    Refused { reason: String },
}

pub fn frame(kind: u8, chan: u32, payload: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(HEADER + payload.len());
    out.extend_from_slice(&((HEADER - 4 + payload.len()) as u32).to_be_bytes());
    out.push(kind);
    out.extend_from_slice(&chan.to_be_bytes());
    out.extend_from_slice(payload);
    out
}

fn json_frame(kind: u8, chan: u32, value: &impl Serialize) -> Vec<u8> {
    // Our own plain structs: serializing them cannot fail.
    frame(kind, chan, &serde_json::to_vec(value).unwrap_or_default())
}

#[derive(Serialize)]
struct CloseBody<'a> {
    #[serde(skip_serializing_if = "Option::is_none")]
    peer: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    reason: Option<&'a str>,
}

#[derive(Serialize)]
struct SessionsBody<'a> {
    sessions: &'a [SessionEntry],
}

#[derive(Serialize)]
struct GuestsBody<'a> {
    guests: &'a [GuestEntry],
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RevokedBody<'a> {
    session_id: &'a str,
}

#[derive(Serialize)]
struct NarrowedBody {
    saved: bool,
}

#[derive(Serialize)]
struct StageResultBody<'a> {
    version: &'a str,
    #[serde(flatten)]
    outcome: &'a StageOutcome,
}

impl ToNode {
    pub fn encode(&self) -> Vec<u8> {
        match self {
            Self::Hello(hello) => json_frame(T_HELLO, 0, hello),
            Self::Open { chan, open } => json_frame(T_OPEN, *chan, open),
            Self::Data { chan, binary, data } => {
                frame(if *binary { T_DATA_BIN } else { T_DATA_TEXT }, *chan, data)
            }
            Self::Close { chan, reason } => json_frame(
                T_CLOSE,
                *chan,
                &CloseBody {
                    peer: None,
                    reason: reason.as_deref(),
                },
            ),
            Self::ClosePeer { peer, reason } => json_frame(
                T_CLOSE,
                0,
                &CloseBody {
                    peer: Some(*peer),
                    reason: reason.as_deref(),
                },
            ),
            Self::Credit { chan, bytes } => frame(T_CREDIT, *chan, &bytes.to_be_bytes()),
            Self::Sessions(sessions) => json_frame(T_SESSIONS, 0, &SessionsBody { sessions }),
            Self::Guests(guests) => json_frame(T_GUESTS, 0, &GuestsBody { guests }),
            Self::Session(identity) => json_frame(T_SESSION, 0, identity),
            Self::Revoked { session_id } => json_frame(T_REVOKED, 0, &RevokedBody { session_id }),
            Self::Status(status) => json_frame(T_STATUS, 0, status),
            Self::Narrowed { saved } => json_frame(T_NARROWED, 0, &NarrowedBody { saved: *saved }),
            Self::StageResult { version, outcome } => {
                json_frame(T_STAGE_RESULT, 0, &StageResultBody { version, outcome })
            }
        }
    }
}

/// Node's HELLO. `compatible` is false when its `proto` range doesn't overlap [`PROTOCOL`]: the
/// gateway then opens nothing, and Node keeps running for the CLI (design deltas §5.3).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NodeHello {
    pub proto: [u32; 2],
    pub server: String,
    pub op: i64,
    pub environment_id: String,
    pub name: String,
    pub compatible: bool,
}

/// Updates that grant nothing; a field Node leaves out keeps its value. An `environmentId` in it is ignored.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct NodeInfo {
    pub name: Option<String>,
    pub server: Option<String>,
    pub op: Option<i64>,
    /// Node is stopping and saves its VMs first: an ordinary stop waits longer for it.
    pub saving: bool,
}

/// A frame from Node, checked against the link's state.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FromNode {
    Hello(NodeHello),
    Info(NodeInfo),
    Data {
        chan: u32,
        binary: bool,
        data: Vec<u8>,
    },
    Close {
        chan: u32,
    },
    Revoke {
        session_id: String,
    },
    RevokeOthers {
        keep_session_id: String,
    },
    /// Its link and every browser. An id the gateway doesn't know changes nothing.
    RevokeGuest {
        share_id: String,
    },
    RevokeGuestLink {
        share_id: String,
    },
    /// A signed gateway release is in Node's runtime folder of this version.
    StageUpdate {
        version: String,
    },
}

/// Why Node's link broke its protocol. Each closes the link and restarts Node.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Fault {
    /// A length outside header..1 MiB, or a frame the link's end truncated.
    FrameLength,
    UnknownType(u8),
    /// A gateway-to-Node type sent by Node.
    GatewayType(u8),
    /// A control payload that isn't the expected JSON, DATA_TEXT that isn't UTF-8, DATA over 256 KiB.
    Payload(u8),
    /// Anything before HELLO, or a second HELLO.
    Order(u8),
    /// DATA or CLOSE on chan 0 or a chan the gateway never issued.
    Channel(u32),
    /// Non-DATA frames past [`CONTROL_QUEUE_CAP`]: Node isn't reading.
    Overflow,
    /// No HELLO within [`HELLO_TIMEOUT`] of Node's start.
    NoHello,
}

/// How long a started Node has to say HELLO before it counts as hung and is restarted.
pub const HELLO_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(60);

impl Fault {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::FrameLength => "frame_length",
            Self::UnknownType(_) => "unknown_type",
            Self::GatewayType(_) => "gateway_type",
            Self::Payload(_) => "payload",
            Self::Order(_) => "order",
            Self::Channel(_) => "channel",
            Self::Overflow => "overflow",
            Self::NoHello => "no_hello",
        }
    }
}

impl std::fmt::Display for Fault {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Splits the byte stream into frames. A length outside the header..cap range is a fault as soon
/// as its four bytes arrive, before the rest of the frame is buffered.
#[derive(Default)]
pub struct Reader {
    buf: Vec<u8>,
    start: usize,
}

pub struct RawFrame {
    pub kind: u8,
    pub chan: u32,
    pub payload: Vec<u8>,
}

impl Reader {
    pub fn push(&mut self, bytes: &[u8]) {
        if self.start > 0 && self.start == self.buf.len() {
            self.buf.clear();
            self.start = 0;
        }
        self.buf.extend_from_slice(bytes);
    }

    /// The next complete frame, `Ok(None)` until one has fully arrived.
    pub fn next_frame(&mut self) -> Result<Option<RawFrame>, Fault> {
        let rest = &self.buf[self.start..];
        let Some(len) = rest.get(..4) else {
            return Ok(None);
        };
        let len = u32::from_be_bytes([len[0], len[1], len[2], len[3]]) as usize;
        if !(HEADER - 4..=MAX_FRAME_LENGTH).contains(&len) {
            return Err(Fault::FrameLength);
        }
        if rest.len() < 4 + len {
            if self.start > 0 {
                self.buf.drain(..self.start);
                self.start = 0;
            }
            return Ok(None);
        }
        let kind = rest[4];
        let chan = u32::from_be_bytes([rest[5], rest[6], rest[7], rest[8]]);
        let payload = rest[HEADER..4 + len].to_vec();
        self.start += 4 + len;
        Ok(Some(RawFrame {
            kind,
            chan,
            payload,
        }))
    }

    /// Bytes of a frame that has not fully arrived: the link ending now truncated it.
    pub fn pending(&self) -> usize {
        self.buf.len() - self.start
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct HelloBody {
    proto: [u32; 2],
    server: String,
    op: i64,
    environment_id: String,
    name: String,
}

#[derive(Deserialize)]
struct InfoBody {
    name: Option<String>,
    server: Option<String>,
    op: Option<i64>,
    #[serde(default)]
    saving: bool,
}

#[derive(Deserialize)]
struct CloseFromNode {
    #[serde(rename = "reason")]
    _reason: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RevokeBody {
    session_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RevokeGuestBody {
    share_id: String,
}

#[derive(Deserialize)]
struct StageUpdateBody {
    version: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RevokeOthersBody {
    keep_session_id: String,
}

fn control<T: serde::de::DeserializeOwned>(kind: u8, payload: &[u8]) -> Result<T, Fault> {
    let text = std::str::from_utf8(payload).map_err(|_| Fault::Payload(kind))?;
    serde_json::from_str(text).map_err(|_| Fault::Payload(kind))
}

fn clamp(value: String, max: usize) -> String {
    match value.char_indices().nth(max) {
        Some((at, _)) => value[..at].to_owned(),
        None => value,
    }
}

fn text_ok(value: &str, max: usize) -> bool {
    value.chars().count() <= max && !value.chars().any(char::is_control)
}

/// A session id from Node: as HELLO's environment id, non-empty and at most 128 characters.
fn id_ok(value: &str) -> bool {
    !value.is_empty() && text_ok(value, MAX_ID_CHARS)
}

/// Node's display name: hidden characters (`\p{Cc}`, `\p{Cf}`, the label rule of design §6.1)
/// removed, then clamped. It ends up in the signed pair-answer a client shows.
fn display_name(value: String) -> String {
    let visible: String = value
        .chars()
        .filter(|&c| !crate::signaling::payload::is_hidden_character(c))
        .collect();
    clamp(visible, MAX_NAME_CHARS)
}

/// The link's state on the gateway side: whether Node said HELLO, and which chans the gateway
/// issued and closed. Chan ids are issued only here, monotonically from 1.
#[derive(Default)]
pub struct LinkState {
    hello: Option<NodeHello>,
    last_issued: u32,
    open: HashSet<u32>,
}

impl LinkState {
    pub fn hello(&self) -> Option<&NodeHello> {
        self.hello.as_ref()
    }

    /// HELLO received and its protocol overlaps ours: channels may be opened.
    pub fn ready(&self) -> bool {
        self.hello.as_ref().is_some_and(|hello| hello.compatible)
    }

    /// Node knows [`ToNode::Narrowed`].
    pub fn takes_narrowed(&self) -> bool {
        self.hello.as_ref().is_some_and(|hello| hello.proto[1] >= 2)
    }

    /// Node serves guests; below protocol 3 the gateway opens nothing for one.
    pub fn takes_guests(&self) -> bool {
        self.ready() && self.hello.as_ref().is_some_and(|hello| hello.proto[1] >= 3)
    }

    pub fn issue(&mut self) -> u32 {
        self.last_issued += 1;
        self.open.insert(self.last_issued);
        self.last_issued
    }

    /// The gateway closed `chan` (or saw it close): later DATA for it is a race, dropped.
    pub fn closed(&mut self, chan: u32) {
        self.open.remove(&chan);
    }

    pub fn is_open(&self, chan: u32) -> bool {
        self.open.contains(&chan)
    }

    fn chan(&self, chan: u32) -> Result<bool, Fault> {
        if chan == 0 || chan > self.last_issued {
            return Err(Fault::Channel(chan));
        }
        Ok(self.open.contains(&chan))
    }

    /// Checks one frame from Node. `Ok(None)` = drop it silently (DATA or CLOSE racing a close).
    pub fn receive(&mut self, raw: RawFrame) -> Result<Option<FromNode>, Fault> {
        let RawFrame {
            kind,
            chan,
            payload,
        } = raw;
        match kind {
            T_HELLO | T_INFO | T_DATA_TEXT | T_DATA_BIN | T_CLOSE | T_REVOKE | T_REVOKE_OTHERS
            | T_REVOKE_GUEST | T_REVOKE_GUEST_LINK | T_STAGE_UPDATE => {}
            T_OPEN | T_CREDIT | T_SESSIONS | T_SESSION | T_REVOKED | T_STATUS | T_NARROWED
            | T_STAGE_RESULT | T_GUESTS => {
                return Err(Fault::GatewayType(kind));
            }
            _ => return Err(Fault::UnknownType(kind)),
        }
        if kind == T_HELLO {
            if self.hello.is_some() {
                return Err(Fault::Order(kind));
            }
            let body: HelloBody = control(kind, &payload)?;
            let environment_id = body.environment_id.trim().to_owned();
            if chan != 0
                || environment_id.is_empty()
                || !text_ok(&environment_id, MAX_ID_CHARS)
                || !text_ok(&body.server, MAX_VERSION_CHARS)
            {
                return Err(Fault::Payload(kind));
            }
            let [min, max] = body.proto;
            let hello = NodeHello {
                proto: body.proto,
                server: body.server,
                op: body.op,
                environment_id,
                name: display_name(body.name),
                compatible: min <= max && min <= PROTOCOL[1] && max >= PROTOCOL[0],
            };
            self.hello = Some(hello.clone());
            return Ok(Some(FromNode::Hello(hello)));
        }
        if self.hello.is_none() {
            return Err(Fault::Order(kind));
        }
        match kind {
            T_INFO => {
                let body: InfoBody = control(kind, &payload)?;
                if chan != 0
                    || body
                        .server
                        .as_deref()
                        .is_some_and(|s| !text_ok(s, MAX_VERSION_CHARS))
                {
                    return Err(Fault::Payload(kind));
                }
                Ok(Some(FromNode::Info(NodeInfo {
                    name: body.name.map(display_name),
                    server: body.server,
                    op: body.op,
                    saving: body.saving,
                })))
            }
            T_DATA_TEXT | T_DATA_BIN => {
                if payload.len() > MAX_DATA
                    || (kind == T_DATA_TEXT && std::str::from_utf8(&payload).is_err())
                {
                    return Err(Fault::Payload(kind));
                }
                if !self.chan(chan)? {
                    return Ok(None);
                }
                Ok(Some(FromNode::Data {
                    chan,
                    binary: kind == T_DATA_BIN,
                    data: payload,
                }))
            }
            T_CLOSE => {
                let _: CloseFromNode = control(kind, &payload)?;
                if !self.chan(chan)? {
                    return Ok(None);
                }
                self.open.remove(&chan);
                Ok(Some(FromNode::Close { chan }))
            }
            T_REVOKE => {
                let body: RevokeBody = control(kind, &payload)?;
                if chan != 0 || !id_ok(&body.session_id) {
                    return Err(Fault::Payload(kind));
                }
                Ok(Some(FromNode::Revoke {
                    session_id: body.session_id,
                }))
            }
            T_REVOKE_OTHERS => {
                let body: RevokeOthersBody = control(kind, &payload)?;
                if chan != 0 || !id_ok(&body.keep_session_id) {
                    return Err(Fault::Payload(kind));
                }
                Ok(Some(FromNode::RevokeOthers {
                    keep_session_id: body.keep_session_id,
                }))
            }
            T_REVOKE_GUEST | T_REVOKE_GUEST_LINK => {
                let RevokeGuestBody { share_id } = control(kind, &payload)?;
                if chan != 0 || !id_ok(&share_id) {
                    return Err(Fault::Payload(kind));
                }
                Ok(Some(if kind == T_REVOKE_GUEST {
                    FromNode::RevokeGuest { share_id }
                } else {
                    FromNode::RevokeGuestLink { share_id }
                }))
            }
            _ => {
                let body: StageUpdateBody = control(kind, &payload)?;
                if chan != 0 || !text_ok(&body.version, MAX_VERSION_CHARS) {
                    return Err(Fault::Payload(kind));
                }
                Ok(Some(FromNode::StageUpdate {
                    version: body.version,
                }))
            }
        }
    }
}

/// Frames waiting for the link socket, with what each chan has queued in DATA: the inbound cap
/// toward Node (8 MiB `rpc`, 16 MiB `http`, design §3.3) is checked against it, and all of it
/// against [`DATA_QUEUE_CAP`]. Everything else shares [`CONTROL_QUEUE_CAP`].
#[derive(Default)]
pub struct Outbox {
    /// Each frame with its chan, `None` for a non-DATA frame (counted in `control`).
    frames: VecDeque<(Option<u32>, Vec<u8>)>,
    /// Bytes of the front frame already written.
    written: usize,
    queued: HashMap<u32, usize>,
    data: usize,
    /// Chans the gateway closed: what they sent last still goes to Node, while there is room.
    closed: HashSet<u32>,
    control: usize,
    overflowed: bool,
}

/// `len` bytes of DATA for `chan` left the queue.
fn sent(queued: &mut HashMap<u32, usize>, data: &mut usize, chan: u32, len: usize) {
    *data -= len;
    if let Some(q) = queued.get_mut(&chan) {
        *q -= len;
        if *q == 0 {
            queued.remove(&chan);
        }
    }
}

impl Outbox {
    /// Queues a frame. Once non-DATA frames pass [`CONTROL_QUEUE_CAP`] nothing more is queued
    /// and [`Outbox::overflowed`] says so: the caller faults Node.
    pub fn push(&mut self, message: &ToNode) {
        if self.overflowed {
            return;
        }
        let bytes = message.encode();
        let chan = match message {
            ToNode::Data { chan, .. } => {
                *self.queued.entry(*chan).or_default() += bytes.len();
                self.data += bytes.len();
                Some(*chan)
            }
            _ => {
                if let ToNode::Close { chan, .. } = message
                    && self.queued.contains_key(chan)
                {
                    self.closed.insert(*chan);
                }
                if self.control + bytes.len() > CONTROL_QUEUE_CAP {
                    self.overflowed = true;
                    return;
                }
                self.control += bytes.len();
                None
            }
        };
        self.frames.push_back((chan, bytes));
    }

    /// Whether `len` more bytes of DATA fit, dropping what closed channels still have queued if
    /// that makes the room.
    pub fn has_room(&mut self, len: usize) -> bool {
        if self.data + len > DATA_QUEUE_CAP && !self.closed.is_empty() {
            let closed = std::mem::take(&mut self.closed);
            // Half a frame would make the rest of the link unreadable.
            let mut started = self.written > 0;
            self.frames.retain(|(chan, bytes)| {
                let keep =
                    std::mem::take(&mut started) || !chan.is_some_and(|c| closed.contains(&c));
                if !keep && let Some(chan) = chan {
                    sent(&mut self.queued, &mut self.data, *chan, bytes.len());
                }
                keep
            });
        }
        self.data + len <= DATA_QUEUE_CAP
    }

    /// Node let non-DATA frames pile up past [`CONTROL_QUEUE_CAP`].
    pub fn overflowed(&self) -> bool {
        self.overflowed
    }

    pub fn queued(&self, chan: u32) -> usize {
        self.queued.get(&chan).copied().unwrap_or(0)
    }

    pub fn is_empty(&self) -> bool {
        self.frames.is_empty()
    }

    /// Writes what the socket takes; `Err` when the link is gone.
    pub fn flush(
        &mut self,
        mut write: impl FnMut(&[u8]) -> std::io::Result<usize>,
    ) -> std::io::Result<()> {
        while let Some((chan, bytes)) = self.frames.front() {
            match write(&bytes[self.written..]) {
                Ok(0) => return Err(std::io::ErrorKind::WriteZero.into()),
                Ok(n) => {
                    self.written += n;
                    if self.written == bytes.len() {
                        let (chan, len) = (*chan, bytes.len());
                        match chan {
                            Some(chan) => {
                                sent(&mut self.queued, &mut self.data, chan, len);
                                if !self.queued.contains_key(&chan) {
                                    self.closed.remove(&chan);
                                }
                            }
                            None => self.control -= len,
                        }
                        self.frames.pop_front();
                        self.written = 0;
                    }
                }
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => return Ok(()),
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
                Err(e) => return Err(e),
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hello() -> Vec<u8> {
        frame(
            T_HELLO,
            0,
            br#"{"proto":[2,2],"server":"0.6.0","op":2,"environmentId":"env-1","name":"Box"}"#,
        )
    }

    fn feed(state: &mut LinkState, bytes: &[u8]) -> Result<Vec<FromNode>, Fault> {
        let mut reader = Reader::default();
        reader.push(bytes);
        let mut out = Vec::new();
        while let Some(raw) = reader.next_frame()? {
            out.extend(state.receive(raw)?);
        }
        Ok(out)
    }

    #[test]
    fn reader_splits_across_chunks_and_faults_early_on_length() {
        let mut reader = Reader::default();
        let bytes = [hello(), frame(T_INFO, 0, b"{}")].concat();
        for chunk in bytes.chunks(7) {
            reader.push(chunk);
        }
        assert_eq!(reader.next_frame().unwrap().unwrap().kind, T_HELLO);
        assert_eq!(reader.next_frame().unwrap().unwrap().kind, T_INFO);
        assert!(reader.next_frame().unwrap().is_none());
        assert_eq!(reader.pending(), 0);

        let mut reader = Reader::default();
        reader.push(&(MAX_FRAME_LENGTH as u32 + 1).to_be_bytes());
        assert_eq!(reader.next_frame().err(), Some(Fault::FrameLength));
        let mut reader = Reader::default();
        reader.push(&4u32.to_be_bytes());
        assert_eq!(reader.next_frame().err(), Some(Fault::FrameLength));
    }

    #[test]
    fn chans_are_issued_and_checked() {
        let mut state = LinkState::default();
        feed(&mut state, &hello()).unwrap();
        let chan = state.issue();
        assert_eq!(chan, 1);
        let data = frame(T_DATA_BIN, 1, b"x");
        assert_eq!(feed(&mut state, &data).unwrap().len(), 1);
        assert_eq!(
            feed(&mut state, &frame(T_DATA_BIN, 2, b"x")).err(),
            Some(Fault::Channel(2))
        );
        state.closed(1);
        assert!(feed(&mut state, &data).unwrap().is_empty());
        assert_eq!(
            feed(&mut state, &frame(T_CLOSE, 0, b"{}")).err(),
            Some(Fault::Channel(0))
        );
    }

    #[test]
    fn revoke_ids_are_checked_like_hello_ids() {
        for id in [String::new(), "x".repeat(129), "a\nb".into()] {
            let mut state = LinkState::default();
            feed(&mut state, &hello()).unwrap();
            let body = serde_json::json!({ "sessionId": id }).to_string();
            assert_eq!(
                feed(&mut state, &frame(T_REVOKE, 0, body.as_bytes())).err(),
                Some(Fault::Payload(T_REVOKE)),
                "{id:?}"
            );
            let body = serde_json::json!({ "keepSessionId": id }).to_string();
            assert_eq!(
                feed(&mut state, &frame(T_REVOKE_OTHERS, 0, body.as_bytes())).err(),
                Some(Fault::Payload(T_REVOKE_OTHERS)),
            );
        }
    }

    #[test]
    fn node_names_lose_hidden_characters() {
        let mut state = LinkState::default();
        let hello = br#"{"proto":[2,2],"server":"1","op":2,"environmentId":"e","name":"Bo\u202ex\u001b[31m\u200b!"}"#;
        let frames = feed(&mut state, &frame(T_HELLO, 0, hello)).unwrap();
        let [FromNode::Hello(hello)] = &frames[..] else {
            panic!("{frames:?}")
        };
        assert_eq!(hello.name, "Box[31m!");
        let info = frame(T_INFO, 0, br#"{"name":"\u2066A\u2069"}"#);
        let frames = feed(&mut state, &info).unwrap();
        assert_eq!(
            frames,
            [FromNode::Info(NodeInfo {
                name: Some("A".into()),
                ..NodeInfo::default()
            })]
        );
    }

    #[test]
    fn control_frames_past_the_cap_overflow() {
        let mut outbox = Outbox::default();
        let revoked = ToNode::Revoked {
            session_id: "s".repeat(100),
        };
        let each = revoked.encode().len();
        for _ in 0..CONTROL_QUEUE_CAP / each {
            outbox.push(&revoked);
        }
        assert!(!outbox.overflowed());
        outbox.push(&revoked);
        assert!(outbox.overflowed());
        // DATA has its own per-chan caps.
        let mut outbox = Outbox::default();
        for _ in 0..80 {
            outbox.push(&ToNode::Data {
                chan: 1,
                binary: true,
                data: vec![0; 256 << 10],
            });
        }
        assert!(!outbox.overflowed());
    }

    /// Audit K5: a client that fills a channel, disconnects and comes back, while Node reads
    /// nothing.
    #[test]
    fn closed_channels_make_room_and_the_rest_is_bounded() {
        let data = |chan| ToNode::Data {
            chan,
            binary: true,
            data: vec![chan as u8; MAX_DATA],
        };
        let len = data(1).encode().len();
        let mut outbox = Outbox::default();
        for chan in 1..=100 {
            for _ in 0..16 {
                if outbox.has_room(len) {
                    outbox.push(&data(chan));
                }
            }
            if chan == 1 {
                // Half of the first frame is out: it has to be finished.
                let mut first = true;
                outbox
                    .flush(|bytes| {
                        if std::mem::take(&mut first) {
                            Ok(bytes.len() / 2)
                        } else {
                            Err(std::io::ErrorKind::WouldBlock.into())
                        }
                    })
                    .unwrap();
            }
            if chan < 100 {
                outbox.push(&ToNode::Close { chan, reason: None });
            }
            assert!(outbox.data <= DATA_QUEUE_CAP);
        }
        assert_eq!(
            outbox.queued(100),
            16 * len,
            "the live channel lost nothing"
        );
        assert_eq!(outbox.queued(1), len);

        // Nothing closed: live channels are bounded together.
        while outbox.has_room(len) {
            outbox.push(&data(200));
        }
        assert_eq!(outbox.queued(100), 16 * len);

        let mut wire = Vec::new();
        outbox
            .flush(|bytes| {
                wire.extend_from_slice(bytes);
                Ok(bytes.len())
            })
            .unwrap();
        assert!(outbox.is_empty() && outbox.data == 0 && outbox.queued.is_empty());
        let rest = data(1).encode().split_off(len / 2);
        assert!(wire.starts_with(&rest));
        let mut reader = Reader::default();
        reader.push(&wire[rest.len()..]);
        while reader.next_frame().unwrap().is_some() {}
    }

    #[test]
    fn outbox_counts_queued_bytes_per_chan() {
        let mut outbox = Outbox::default();
        outbox.push(&ToNode::Data {
            chan: 3,
            binary: true,
            data: vec![0; 100],
        });
        assert_eq!(outbox.queued(3), 109);
        let mut sink = Vec::new();
        outbox
            .flush(|bytes| {
                let n = bytes.len().min(50);
                sink.extend_from_slice(&bytes[..n]);
                Ok(n)
            })
            .unwrap();
        assert!(outbox.is_empty());
        assert_eq!(outbox.queued(3), 0);
        assert_eq!(sink.len(), 109);
    }
}
