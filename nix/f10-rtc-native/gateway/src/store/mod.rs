//! `gateway.json` (design §4): the gateway's devices, pairing links, settings and keys. Pure
//! in-memory operations with an explicit `now`; [`file`] persists.

mod decode;
pub mod file;

pub use decode::{Decoded, Undecodable};

use std::collections::{BTreeMap, BTreeSet};

use aws_lc_rs::rand::{SecureRandom, SystemRandom};
use f10_rtc_crypto::{PAIRING_PSK_ID, PairingPsk, kid, pairing_psk};
use serde::{Deserialize, Serialize};

use crate::scopes;
use crate::signaling::checks::replacement_verifies;
use crate::signaling::frames::{b64url_decode, b64url_encode};
use crate::signaling::keys::{EnvironmentKeys, PrivateKeyJwks, checked_public_keys};
use crate::signaling::pairing_link::{self, normalize_service_url, stun_url_problem};
use crate::signaling::payload::{
    PreviousPairing, PublicKeys, device_label, is_base64url, is_kid, is_topic_prefix, js_trim,
    mailbox_topic,
};

pub const STATE_VERSION: u32 = 1;
const DAY_MS: u64 = 24 * 60 * 60 * 1000;
/// A pairing or reconnect extends a device by this much (the window a DPoP renewal uses).
pub const DEVICE_TTL_MS: u64 = 30 * DAY_MS;
/// A revoked device's mailbox is still read this long (or until its expiry, if sooner) so its
/// offers get a "revoked" refusal; then it is pruned.
pub const REVOKED_RETENTION_MS: u64 = 30 * DAY_MS;
/// Open pairing links at once (`busy` beyond it): each is a mailbox in the subscription URL.
pub const MAX_OPEN_PAIRING_LINKS: usize = 16;
/// Guest links are counted apart, so neither kind can use up the other's room.
pub const MAX_OPEN_GUEST_LINKS: usize = 16;
/// Every guest access ends this long after its link was made, whatever happens to it meanwhile.
pub const GUEST_TTL_MS: u64 = DAY_MS;
/// Live browsers per guest.
pub const MAX_GUEST_BROWSERS: usize = 8;
/// Guest browsers over all guests, those removed but not yet expired included: a guest whose link is
/// closed still has a mailbox in the one subscription URL that devices are reached through too.
pub const MAX_GUEST_BROWSERS_TOTAL: usize = 64;
pub const DEFAULT_STUN_URL: &str = "stun:stun.f10code.app:443";
/// The F10 team's open ntfy (anonymous ACLs, no token). Normalized, as a saved URL is.
pub const DEFAULT_NTFY_URL: &str = "https://ntfy.f10code.app/";
/// Mailbox topics need a prefix; with none set (desktop-only installs) this one fills in. Such
/// topics are never subscribed: only a configured prefix matches the ntfy ACL.
pub const LOCAL_TOPIC_PREFIX: &str = "local";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Subject {
    /// A remote device (web, phone, another desktop): reconnects over its ntfy mailbox.
    Device,
    /// This machine's desktop window: dials only over the parent fd, never over ntfy.
    Desktop,
    /// Paired from `f10-gateway pair` (host CLI, SSH).
    Cli,
    /// A browser that opened a guest link: holds no scopes and gets only the `http` channel. An
    /// older gateway doesn't know the name, so it drops the record and keeps the others.
    Guest,
}

impl Subject {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Device => "device",
            Self::Desktop => "desktop",
            Self::Cli => "cli",
            Self::Guest => "guest",
        }
    }
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    pub remote_enabled: bool,
    pub ntfy_url: String,
    pub ntfy_token: String,
    pub topic_prefix: String,
    pub web_app_url: String,
    pub stun_url: String,
    pub hooks_listen: String,
    /// The address senders use, in front of the listener; empty: the listener's own.
    pub hooks_public_url: String,
}

impl std::fmt::Debug for Settings {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Settings")
            .field("remote_enabled", &self.remote_enabled)
            .field("ntfy_url", &self.ntfy_url)
            .field("ntfy_token_set", &!self.ntfy_token.is_empty())
            .field("topic_prefix", &self.topic_prefix)
            .field("web_app_url", &self.web_app_url)
            .field("stun_url", &self.stun_url)
            .field("hooks_listen", &self.hooks_listen)
            .field("hooks_public_url", &self.hooks_public_url)
            .finish()
    }
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            remote_enabled: false,
            ntfy_url: DEFAULT_NTFY_URL.into(),
            ntfy_token: String::new(),
            topic_prefix: String::new(),
            web_app_url: String::new(),
            stun_url: DEFAULT_STUN_URL.into(),
            hooks_listen: String::new(),
            hooks_public_url: String::new(),
        }
    }
}

impl Settings {
    /// Clears each field that fails its check (an invalid STUN URL counts as none, as in the
    /// spec); returns their names.
    fn sanitize(&mut self) -> Vec<&'static str> {
        let mut cleared = Vec::new();
        let mut check = |name: &'static str, field: &mut String, ok: fn(&str) -> bool| {
            if !field.is_empty() && !ok(field) {
                field.clear();
                cleared.push(name);
            }
        };
        check("ntfyUrl", &mut self.ntfy_url, |v| {
            normalize_service_url(v).is_some()
        });
        check("webAppUrl", &mut self.web_app_url, |v| {
            normalize_service_url(v).is_some()
        });
        check("topicPrefix", &mut self.topic_prefix, is_topic_prefix);
        check("stunUrl", &mut self.stun_url, |v| {
            stun_url_problem(v).is_none()
        });
        check(
            "hooksListen",
            &mut self.hooks_listen,
            pairing_link::is_hooks_listen,
        );
        check("hooksPublicUrl", &mut self.hooks_public_url, |v| {
            normalize_service_url(v).is_some()
        });
        check("ntfyToken", &mut self.ntfy_token, is_ntfy_token);
        cleared
    }

    /// Everything a pairing link and a device mailbox need.
    pub fn remote_ready(&self) -> bool {
        self.remote_enabled
            && !self.ntfy_url.is_empty()
            && !self.topic_prefix.is_empty()
            && !self.web_app_url.is_empty()
    }
}

/// It ends up in an `Authorization` header: printable ASCII without spaces, bounded.
pub fn is_ntfy_token(value: &str) -> bool {
    value.len() <= 512 && value.bytes().all(|b| b.is_ascii_graphic())
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Device {
    pub session_id: String,
    pub kid: String,
    /// Uncompressed points, base64url: a reconnect must be signed by exactly these.
    pub sig: String,
    pub kem: String,
    /// The random part of the device mailbox topic (128 bits, base64url, as `RtcMailboxId`). All
    /// browsers of a guest have their link's: one that joins then needs no new ntfy subscription.
    pub mailbox: String,
    pub subject: Subject,
    pub label: Option<String>,
    pub scopes: Vec<String>,
    pub created_at: u64,
    pub expires_at: u64,
    pub last_connected_at: Option<u64>,
    pub revoked_at: Option<u64>,
    /// The session that made the link, `admin` or `bootstrap`.
    pub created_by: String,
    /// The guest (share id) a [`Subject::Guest`] belongs to. Left out of every other record: an
    /// older gateway doesn't start on a field it doesn't know.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub guest: Option<String>,
}

impl Device {
    pub fn is_guest(&self) -> bool {
        self.subject == Subject::Guest
    }

    pub fn is_live(&self, now_ms: u64) -> bool {
        self.revoked_at.is_none() && self.expires_at > now_ms
    }

    pub fn keys(&self) -> PublicKeys {
        PublicKeys {
            sig: self.sig.clone(),
            kem: self.kem.clone(),
        }
    }

    /// Revoked, not yet expired, within the retention: its offers get a "revoked" refusal.
    pub fn answers_revoked(&self, now_ms: u64) -> bool {
        self.revoked_at
            .is_some_and(|at| now_ms < at.saturating_add(REVOKED_RETENTION_MS).min(self.expires_at))
    }

    fn is_valid(&self) -> bool {
        let keys = self.keys();
        is_uuid(&self.session_id)
            && is_kid(&self.kid)
            && checked_public_keys(&keys).is_some_and(|(sig, _)| kid(&sig) == self.kid)
            && is_base64url(&self.mailbox, 22)
            && labels_ok(self.label.as_deref())
            && self.grant_ok()
            && guest_expiry_ok(self.subject, self.created_at, self.expires_at)
    }

    /// See [`grant_ok`].
    pub fn grant_ok(&self) -> bool {
        grant_ok(self.subject, self.guest.as_deref(), &self.scopes)
    }
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairingLink {
    pub id: String,
    /// SHA-384("f10-rtc-psk/v1\0" ‖ code), base64url: the code itself is never stored.
    pub psk: String,
    pub mailbox: String,
    pub subject: Subject,
    pub label: Option<String>,
    pub scopes: Vec<String>,
    pub created_at: u64,
    pub expires_at: u64,
    pub created_by: String,
    /// As [`Device::guest`].
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub guest: Option<String>,
}

impl std::fmt::Debug for PairingLink {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PairingLink")
            .field("id", &self.id)
            .field("mailbox", &self.mailbox)
            .field("subject", &self.subject)
            .field("label", &self.label)
            .field("scopes", &self.scopes)
            .field("created_at", &self.created_at)
            .field("expires_at", &self.expires_at)
            .field("created_by", &self.created_by)
            .field("guest", &self.guest)
            .finish_non_exhaustive()
    }
}

impl PairingLink {
    pub fn pairing_psk(&self) -> Option<PairingPsk> {
        let bytes = b64url_decode(&self.psk).filter(|bytes| bytes.len() == 48)?;
        // The crypto crate builds the zeroizing key buffer; its content is replaced right away.
        let mut psk = pairing_psk("");
        psk.key.copy_from_slice(&bytes);
        debug_assert_eq!(psk.id, PAIRING_PSK_ID);
        Some(psk)
    }

    pub fn is_open(&self, now_ms: u64) -> bool {
        self.expires_at > now_ms
    }

    fn is_valid(&self) -> bool {
        is_uuid(&self.id)
            && is_base64url(&self.psk, 64)
            && is_base64url(&self.mailbox, 22)
            && labels_ok(self.label.as_deref())
            && grant_ok(self.subject, self.guest.as_deref(), &self.scopes)
            && guest_expiry_ok(self.subject, self.created_at, self.expires_at)
    }
}

/// A share id: 128 random bits, base64url.
pub fn is_share_id(value: &str) -> bool {
    is_base64url(value, 22)
}

/// Guests hold no scopes and name their share; everything else holds scopes and names none.
fn grant_ok(subject: Subject, guest: Option<&str>, scopes: &[String]) -> bool {
    if subject == Subject::Guest {
        guest.is_some_and(is_share_id) && scopes.is_empty()
    } else {
        guest.is_none() && scopes_ok(scopes)
    }
}

fn guest_expiry_ok(subject: Subject, created_at: u64, expires_at: u64) -> bool {
    subject != Subject::Guest || expires_at <= created_at.saturating_add(GUEST_TTL_MS)
}

fn labels_ok(label: Option<&str>) -> bool {
    label.is_none_or(|label| device_label(label).as_deref() == Some(label))
}

fn scopes_ok(held: &[String]) -> bool {
    !held.is_empty() && scopes::normalize(held).as_deref() == Some(held)
}

/// The file's JSON, read back by [`State::decode`] (a field it doesn't know means a newer
/// gateway wrote the file: refused, not half-read). `Debug` shows no secret: the private keys,
/// the ntfy token and the link PSKs have redacting `Debug`s.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StateData {
    pub v: u32,
    /// Pinned from Node's first HELLO; never changed after.
    pub environment_id: String,
    pub keys: PrivateKeyJwks,
    /// When a corrupt state file was moved aside and this one started fresh (a status warning).
    pub reset_at: Option<u64>,
    pub settings: Settings,
    pub devices: Vec<Device>,
    pub pairing_links: Vec<PairingLink>,
}

pub struct State {
    pub data: StateData,
    pub keys: EnvironmentKeys,
}

impl std::fmt::Debug for State {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("State")
            .field("environment_id", &self.data.environment_id)
            .field("devices", &self.data.devices.len())
            .field("pairing_links", &self.data.pairing_links.len())
            .finish_non_exhaustive()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InvalidState {
    Keys,
    Record,
}

/// What a mailbox topic means to the environment.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MailboxKind {
    /// Only sealed pair-offers for this link are read.
    Pairing {
        link_id: String,
    },
    Device {
        session_id: String,
    },
    /// A revoked device in its retention window: a verified offer gets "revoked".
    Revoked {
        session_id: String,
    },
    /// A guest's, for its link and all its browsers: which of them sent a frame is only known once
    /// it opens.
    Guest {
        share_id: String,
    },
}

/// Where a signaling frame came from.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FrameSource {
    Ntfy,
    /// The parent fd (the desktop window on this machine).
    Local,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PairError {
    /// Spent, revoked or expired since the offer opened.
    LinkGone,
    /// A device with these keys already exists.
    DuplicateKeys,
    /// [`State::guest_full`].
    GuestFull,
    Keys,
    Random,
}

/// One guest: its link, while open, and the browsers that got in through it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GuestShare<'a> {
    pub share_id: &'a str,
    pub link_open: bool,
    pub expires_at: u64,
    /// The live ones.
    pub browsers: Vec<&'a Device>,
}

impl GuestShare<'_> {
    /// When its link was made; the link itself may be gone.
    pub fn created_at(&self) -> u64 {
        self.expires_at.saturating_sub(GUEST_TTL_MS)
    }
}

/// What a revoke of several things at once did.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct Revoked {
    pub sessions: Vec<String>,
    /// Also when only a link went.
    pub changed: bool,
}

pub fn random_bytes<const N: usize>() -> Option<[u8; N]> {
    let mut bytes = [0u8; N];
    SystemRandom::new().fill(&mut bytes).ok()?;
    Some(bytes)
}

/// A random (v4) UUID, lower case.
pub fn new_uuid() -> Option<String> {
    let mut bytes = random_bytes::<16>()?;
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let hex: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
    Some(format!(
        "{}-{}-{}-{}-{}",
        &hex[0..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..32]
    ))
}

pub fn is_uuid(value: &str) -> bool {
    value.len() == 36
        && value.bytes().enumerate().all(|(index, b)| match index {
            8 | 13 | 18 | 23 => b == b'-',
            _ => b.is_ascii_digit() || (b'a'..=b'f').contains(&b),
        })
}

/// `new_mailbox_id`: 16 bytes, base64url without padding.
const MAILBOX_ID_LEN: usize = 22;

fn new_mailbox_id() -> Option<String> {
    random_bytes::<16>().map(|bytes| b64url_encode(&bytes))
}

/// The mailbox id of a local topic, whatever prefix the window paired under: desktops don't lock
/// the prefix, and a window keeps the topic it was given until it pairs again.
fn local_mailbox_id(topic: &str) -> Option<&str> {
    let rest = topic.strip_prefix("f10-in-")?;
    let split = rest.len().checked_sub(MAILBOX_ID_LEN)?;
    if split < 2 || !rest.is_char_boundary(split) || rest.as_bytes()[split - 1] != b'-' {
        return None;
    }
    Some(&rest[split..])
}

impl State {
    /// A fresh state for `environment_id` with these keys and default settings.
    pub fn new(
        environment_id: &str,
        keys: EnvironmentKeys,
        reset_at: Option<u64>,
    ) -> Result<Self, InvalidState> {
        let environment_id = js_trim(environment_id);
        if environment_id.is_empty() {
            return Err(InvalidState::Record);
        }
        Ok(Self {
            data: StateData {
                v: STATE_VERSION,
                environment_id: environment_id.to_owned(),
                keys: keys.to_jwks().map_err(|_| InvalidState::Keys)?,
                reset_at,
                settings: Settings::default(),
                devices: Vec::new(),
                pairing_links: Vec::new(),
            },
            keys,
        })
    }

    pub fn environment_id(&self) -> &str {
        &self.data.environment_id
    }

    pub fn settings(&self) -> &Settings {
        &self.data.settings
    }

    /// The configured prefix, or [`LOCAL_TOPIC_PREFIX`].
    pub fn topic_prefix(&self) -> &str {
        match self.data.settings.topic_prefix.as_str() {
            "" => LOCAL_TOPIC_PREFIX,
            prefix => prefix,
        }
    }

    pub fn device(&self, session_id: &str) -> Option<&Device> {
        self.data
            .devices
            .iter()
            .find(|device| device.session_id == session_id)
    }

    pub fn live_device(&self, session_id: &str, now_ms: u64) -> Option<&Device> {
        self.device(session_id)
            .filter(|device| device.is_live(now_ms))
    }

    pub fn live_devices(&self, now_ms: u64) -> impl Iterator<Item = &Device> {
        self.data
            .devices
            .iter()
            .filter(move |device| device.is_live(now_ms))
    }

    pub fn open_links(&self, now_ms: u64) -> impl Iterator<Item = &PairingLink> {
        self.data
            .pairing_links
            .iter()
            .filter(move |link| link.is_open(now_ms))
    }

    pub fn link(&self, id: &str) -> Option<&PairingLink> {
        self.data.pairing_links.iter().find(|link| link.id == id)
    }

    /// A paired non-desktop device or an open non-desktop link reads a mailbox under the prefix
    /// (the link's `mb` already carries it), so it can't change. Revoked devices don't lock it:
    /// after a change they get no "revoked" refusal, only silence.
    pub fn topic_prefix_locked(&self, now_ms: u64) -> bool {
        self.live_devices(now_ms)
            .any(|device| device.subject != Subject::Desktop)
            || self
                .open_links(now_ms)
                .any(|link| link.subject != Subject::Desktop)
    }

    /// The desktop bootstrap (DECISIONS round 5): while no device is paired or every live device
    /// is a desktop device. A guest is no device.
    pub fn bootstrap_allowed(&self, now_ms: u64) -> bool {
        self.live_devices(now_ms)
            .all(|device| matches!(device.subject, Subject::Desktop | Subject::Guest))
    }

    /// Guests whose link is open or that have a live browser, in a stable order.
    pub fn guests(&self, now_ms: u64) -> Vec<GuestShare<'_>> {
        let mut guests: BTreeMap<&str, GuestShare<'_>> = BTreeMap::new();
        let links = self
            .open_links(now_ms)
            .filter_map(|link| Some((link.guest.as_deref()?, link.expires_at, None)));
        let browsers = self
            .live_devices(now_ms)
            .filter_map(|device| Some((device.guest.as_deref()?, device.expires_at, Some(device))));
        for (share_id, expires_at, browser) in links.chain(browsers) {
            let guest = guests.entry(share_id).or_insert(GuestShare {
                share_id,
                link_open: false,
                expires_at,
                browsers: Vec::new(),
            });
            match browser {
                Some(device) => guest.browsers.push(device),
                None => guest.link_open = true,
            }
        }
        guests.into_values().collect()
    }

    /// Whether no other browser may join this guest: it has [`MAX_GUEST_BROWSERS`], or all guests
    /// together have [`MAX_GUEST_BROWSERS_TOTAL`].
    pub fn guest_full(&self, share_id: &str, now_ms: u64) -> bool {
        let browsers = || self.data.devices.iter().filter(|d| d.is_guest());
        browsers()
            .filter(|d| d.is_live(now_ms) && d.guest.as_deref() == Some(share_id))
            .count()
            >= MAX_GUEST_BROWSERS
            || browsers().filter(|d| d.expires_at > now_ms).count() >= MAX_GUEST_BROWSERS_TOTAL
    }

    /// A guest's link, while another browser can join with it.
    pub fn open_guest_link(&self, share_id: &str, now_ms: u64) -> Option<&PairingLink> {
        self.open_links(now_ms)
            .find(|link| link.guest.as_deref() == Some(share_id))
    }

    /// A browser of this guest by its key, removed ones included.
    pub fn guest_browser(&self, share_id: &str, kid: &str) -> Option<&Device> {
        self.data
            .devices
            .iter()
            .find(|device| device.kid == kid && device.guest.as_deref() == Some(share_id))
    }

    /// Topics the ntfy subscription reads, in order: open non-desktop links, live and
    /// revoked-in-window non-desktop devices. None without a configured prefix.
    pub fn mailbox_topics(&self, now_ms: u64) -> Vec<String> {
        let prefix = &self.data.settings.topic_prefix;
        if prefix.is_empty() {
            return Vec::new();
        }
        let links = self
            .open_links(now_ms)
            .filter(|link| link.subject != Subject::Desktop)
            .map(|link| &link.mailbox);
        let devices = self
            .data
            .devices
            .iter()
            .filter(|device| device.subject != Subject::Desktop)
            .filter(|device| device.is_live(now_ms) || device.answers_revoked(now_ms))
            .map(|device| &device.mailbox);
        let ids: BTreeSet<&String> = links.chain(devices).collect();
        ids.into_iter()
            .map(|id| mailbox_topic(prefix, id))
            .collect()
    }

    /// What `topic` means now, for a frame that arrived on it from `source`. Over ntfy only what
    /// [`State::mailbox_topics`] subscribes counts: never a desktop link or device, and nothing without
    /// a configured prefix (a hostile ntfy can put any topic in a stream message).
    pub fn mailbox(&self, topic: &str, source: FrameSource, now_ms: u64) -> Option<MailboxKind> {
        let ntfy = source == FrameSource::Ntfy;
        if ntfy && self.data.settings.topic_prefix.is_empty() {
            return None;
        }
        let id = if ntfy {
            topic.strip_prefix(&format!("f10-in-{}-", self.topic_prefix()))?
        } else {
            local_mailbox_id(topic)?
        };
        // Guests are remote only: the parent fd is this machine's window.
        let reachable = |subject: Subject| match subject {
            Subject::Desktop => !ntfy,
            Subject::Guest => ntfy,
            Subject::Device | Subject::Cli => true,
        };
        if let Some(link) = self
            .open_links(now_ms)
            .find(|link| link.mailbox == id && reachable(link.subject))
        {
            return Some(match &link.guest {
                Some(share_id) => MailboxKind::Guest {
                    share_id: share_id.clone(),
                },
                None => MailboxKind::Pairing {
                    link_id: link.id.clone(),
                },
            });
        }
        let device = self
            .data
            .devices
            .iter()
            .find(|device| device.mailbox == id && reachable(device.subject))?;
        let session_id = device.session_id.clone();
        if let Some(share_id) = &device.guest {
            // Its browsers all end at once, so any of them stands for the others.
            let read = device.is_live(now_ms) || device.answers_revoked(now_ms);
            read.then(|| MailboxKind::Guest {
                share_id: share_id.clone(),
            })
        } else if device.is_live(now_ms) {
            Some(MailboxKind::Device { session_id })
        } else if device.answers_revoked(now_ms) {
            Some(MailboxKind::Revoked { session_id })
        } else {
            None
        }
    }

    /// Drops spent and expired links, expired devices, and revoked devices past retention.
    pub fn prune(&mut self, now_ms: u64) -> bool {
        let before = (self.data.pairing_links.len(), self.data.devices.len());
        self.data.pairing_links.retain(|link| link.is_open(now_ms));
        self.data
            .devices
            .retain(|device| device.is_live(now_ms) || device.answers_revoked(now_ms));
        before != (self.data.pairing_links.len(), self.data.devices.len())
    }

    /// A new pairing link and its code (returned once, never stored). The caller checks scopes,
    /// policy and the open-link cap.
    pub fn create_link(
        &mut self,
        subject: Subject,
        label: Option<String>,
        scopes: Vec<String>,
        ttl_ms: u64,
        created_by: &str,
        now_ms: u64,
    ) -> Option<(PairingLink, String)> {
        let code = pairing_link::generate_code()?;
        let psk = pairing_psk(&code);
        let link = PairingLink {
            id: new_uuid()?,
            psk: b64url_encode(&psk.key[..]),
            mailbox: new_mailbox_id()?,
            subject,
            label,
            scopes,
            created_at: now_ms,
            expires_at: now_ms.saturating_add(ttl_ms),
            created_by: created_by.to_owned(),
            guest: None,
        };
        self.data.pairing_links.push(link.clone());
        Some((link, code))
    }

    /// The link of a new guest and its code (returned once, never stored). The caller checks
    /// policy and the open-link cap.
    pub fn create_guest_link(
        &mut self,
        created_by: &str,
        now_ms: u64,
    ) -> Option<(PairingLink, String)> {
        let share_id = b64url_encode(&random_bytes::<16>()?);
        let (mut link, code) = self.create_link(
            Subject::Guest,
            None,
            Vec::new(),
            GUEST_TTL_MS,
            created_by,
            now_ms,
        )?;
        link.guest = Some(share_id);
        // Pushed just now.
        *self.data.pairing_links.last_mut()? = link.clone();
        Some((link, code))
    }

    pub fn revoke_link(&mut self, id: &str) -> bool {
        let before = self.data.pairing_links.len();
        self.data.pairing_links.retain(|link| link.id != id);
        before != self.data.pairing_links.len()
    }

    /// Closes a guest's link: no other browser gets in, those already in stay.
    pub fn revoke_guest_link(&mut self, share_id: &str) -> bool {
        let before = self.data.pairing_links.len();
        self.data
            .pairing_links
            .retain(|link| link.guest.as_deref() != Some(share_id));
        before != self.data.pairing_links.len()
    }

    /// Removes a guest: its link and every browser.
    pub fn revoke_guest(&mut self, share_id: &str, now_ms: u64) -> Revoked {
        let link = self.revoke_guest_link(share_id);
        let sessions =
            self.revoke_where(now_ms, |device| device.guest.as_deref() == Some(share_id));
        Revoked {
            changed: link || !sessions.is_empty(),
            sessions,
        }
    }

    fn revoke_where(&mut self, now_ms: u64, which: impl Fn(&Device) -> bool) -> Vec<String> {
        let mut revoked = Vec::new();
        for device in &mut self.data.devices {
            if device.is_live(now_ms) && which(device) {
                device.revoked_at = Some(now_ms);
                revoked.push(device.session_id.clone());
            }
        }
        revoked
    }

    /// Spends `link_id` (a guest's stays open for its other browsers) and creates the device it
    /// pairs. Called only once the answer is sealed, so a failure before leaves the link usable.
    pub fn pair_device(
        &mut self,
        link_id: &str,
        keys: &PublicKeys,
        offer_label: Option<&str>,
        now_ms: u64,
    ) -> Result<Device, PairError> {
        let link = self
            .open_links(now_ms)
            .find(|link| link.id == link_id)
            .cloned()
            .ok_or(PairError::LinkGone)?;
        let (sig, _) = checked_public_keys(keys).ok_or(PairError::Keys)?;
        let device_kid = kid(&sig);
        if self
            .data
            .devices
            .iter()
            .any(|device| device.kid == device_kid)
        {
            return Err(PairError::DuplicateKeys);
        }
        if let Some(share_id) = &link.guest
            && self.guest_full(share_id, now_ms)
        {
            return Err(PairError::GuestFull);
        }
        let is_guest = link.subject == Subject::Guest;
        let device = Device {
            session_id: new_uuid().ok_or(PairError::Random)?,
            kid: device_kid,
            sig: keys.sig.clone(),
            kem: keys.kem.clone(),
            mailbox: if is_guest {
                link.mailbox
            } else {
                new_mailbox_id().ok_or(PairError::Random)?
            },
            subject: link.subject,
            // The creator's label wins; the device's own only fills in when the link has none
            // (spec: `f10 pair --rtc` sets no label "so the device's own label wins").
            // A guest names itself to Node, for its whole share.
            label: link
                .label
                .or_else(|| offer_label.filter(|_| !is_guest).and_then(device_label)),
            scopes: link.scopes,
            created_at: now_ms,
            expires_at: if is_guest {
                link.expires_at
            } else {
                now_ms.saturating_add(DEVICE_TTL_MS)
            },
            // Set when a channel opens (design §3.3), not at pairing.
            last_connected_at: None,
            revoked_at: None,
            created_by: link.created_by,
            guest: link.guest,
        };
        if !is_guest {
            self.revoke_link(link_id);
        }
        self.data.devices.push(device.clone());
        Ok(device)
    }

    /// Undoes [`Self::pair_device`]: the device was never told, and the link can be used again.
    /// A guest's link was never spent: adding it here would list it twice.
    pub fn unpair(&mut self, session_id: &str, link: PairingLink) {
        self.data.devices.retain(|d| d.session_id != session_id);
        if link.subject != Subject::Guest {
            self.data.pairing_links.push(link);
        }
    }

    /// A verified reconnect from a live device whose stored keys equal `keys`: extends it, except
    /// a guest.
    pub fn resume(&mut self, session_id: &str, keys: &PublicKeys, now_ms: u64) -> Option<Device> {
        let device = self
            .data
            .devices
            .iter_mut()
            .find(|device| device.session_id == session_id && device.is_live(now_ms))
            .filter(|device| device.sig == keys.sig && device.kem == keys.kem)?;
        if !device.is_guest() {
            device.expires_at = now_ms.saturating_add(DEVICE_TTL_MS);
        }
        Some(device.clone())
    }

    /// The live device a pair-offer proves it replaces (`previous`: a [`PreviousPairing`]), with
    /// the offer's verified `new_kid`. Never this machine's desktop window or a guest. The proof
    /// only gives up what the old key could: a device may always revoke itself.
    pub fn replaced_by(
        &self,
        previous: &serde_json::Value,
        new_kid: &str,
        now_ms: u64,
    ) -> Option<&Device> {
        let previous: PreviousPairing = serde_json::from_value(previous.clone()).ok()?;
        self.live_devices(now_ms)
            .find(|device| {
                device.kid == previous.kid
                    && !matches!(device.subject, Subject::Desktop | Subject::Guest)
            })
            .filter(|device| {
                replacement_verifies(
                    &previous,
                    self.environment_id(),
                    &self.keys.kid,
                    new_kid,
                    &device.keys(),
                )
            })
    }

    /// Marks a live device revoked. Never undone: nothing un-revokes.
    pub fn revoke(&mut self, session_id: &str, now_ms: u64) -> bool {
        match self
            .data
            .devices
            .iter_mut()
            .find(|device| device.session_id == session_id && device.is_live(now_ms))
        {
            Some(device) => {
                device.revoked_at = Some(now_ms);
                true
            }
            None => false,
        }
    }

    /// Revokes every live device but `keep`, and all guests with their links.
    pub fn revoke_others(&mut self, keep: Option<&str>, now_ms: u64) -> Revoked {
        let links = self.data.pairing_links.len();
        self.data
            .pairing_links
            .retain(|link| link.subject != Subject::Guest);
        let sessions = self.revoke_where(now_ms, |device| {
            device.is_guest() || Some(device.session_id.as_str()) != keep
        });
        Revoked {
            changed: links != self.data.pairing_links.len() || !sessions.is_empty(),
            sessions,
        }
    }

    /// `label` must already be a valid device label. Guests have none.
    pub fn rename(&mut self, session_id: &str, label: String, now_ms: u64) -> bool {
        match self.data.devices.iter_mut().find(|device| {
            device.session_id == session_id && device.is_live(now_ms) && !device.is_guest()
        }) {
            Some(device) => {
                device.label = Some(label);
                true
            }
            None => false,
        }
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use serde_json::json;

    pub const NOW: u64 = 1_800_000_000_000;
    pub const ENV: &str = "6f1a9c2e-3b4d-4e5f-8a7b-0c1d2e3f4a5b";

    pub fn state() -> State {
        State::new(ENV, EnvironmentKeys::generate().unwrap(), None).unwrap()
    }

    pub fn client_keys() -> PublicKeys {
        EnvironmentKeys::generate().unwrap().public
    }

    pub fn paired(state: &mut State, subject: Subject, scopes: &[&str]) -> Device {
        let scopes = scopes::normalize(scopes).unwrap();
        let (link, _) = state
            .create_link(subject, None, scopes, 600_000, "admin", NOW)
            .unwrap();
        state
            .pair_device(&link.id, &client_keys(), Some("Phone"), NOW)
            .unwrap()
    }

    #[test]
    fn only_the_old_keys_own_proof_replaces_a_device() {
        use crate::signaling::checks::replacement_message;

        let mut state = state();
        let pair = |state: &mut State, subject| {
            let keys = EnvironmentKeys::generate().unwrap();
            let scopes = scopes::normalize(&["orchestration:read"]).unwrap();
            let (link, _) = state
                .create_link(subject, None, scopes, 600_000, "admin", NOW)
                .unwrap();
            let device = state
                .pair_device(&link.id, &keys.public, None, NOW)
                .unwrap();
            (keys, device.session_id)
        };
        let (old, old_session) = pair(&mut state, Subject::Cli);
        let (other, _) = pair(&mut state, Subject::Device);
        let (desktop, _) = pair(&mut state, Subject::Desktop);
        let new_kid = EnvironmentKeys::generate().unwrap().kid;
        let new_kid = new_kid.as_str();
        let prev = |named: &EnvironmentKeys, signer: &EnvironmentKeys, message: &[u8]| json!({"kid": named.kid, "sig": b64url_encode(&signer.sig.sign(message).unwrap())});
        let env_kid = state.keys.kid.clone();
        let env_kid = env_kid.as_str();
        let message = replacement_message(ENV, env_kid, new_kid);
        let found = |state: &State, prev: &serde_json::Value, now| {
            state
                .replaced_by(prev, new_kid, now)
                .map(|device| device.session_id.clone())
        };

        let good = prev(&old, &old, &message);
        assert_eq!(found(&state, &good, NOW), Some(old_session.clone()));

        let mut tampered = good.clone();
        let sig = good["sig"].as_str().unwrap();
        let first = if sig.starts_with('A') { "B" } else { "A" };
        tampered["sig"] = json!(format!("{first}{}", &sig[1..]));
        let short = json!({"kid": old.kid, "sig": &sig[..64]});
        let frame_label = format!("f10-rtc/v1\0{ENV}\0{env_kid}\0{new_kid}");
        for (what, bad) in [
            ("tampered", tampered),
            ("short", short),
            ("names another device", prev(&other, &old, &message)),
            ("signed by another device", prev(&old, &other, &message)),
            (
                "another environment",
                prev(
                    &old,
                    &old,
                    &replacement_message("another-env", env_kid, new_kid),
                ),
            ),
            (
                "another new key",
                prev(&old, &old, &replacement_message(ENV, env_kid, &other.kid)),
            ),
            (
                "another host with this environment's id",
                prev(&old, &old, &replacement_message(ENV, &other.kid, new_kid)),
            ),
            (
                "no environment key",
                prev(
                    &old,
                    &old,
                    format!("f10-rtc-replace/v1\0{ENV}\0{new_kid}").as_bytes(),
                ),
            ),
            ("a frame's label", prev(&old, &old, frame_label.as_bytes())),
            (
                "no label",
                prev(
                    &old,
                    &old,
                    format!("{ENV}\0{env_kid}\0{new_kid}").as_bytes(),
                ),
            ),
            ("this machine's window", prev(&desktop, &desktop, &message)),
            ("no signature", json!({"kid": old.kid})),
            ("not an object", json!(7)),
        ] {
            assert_eq!(found(&state, &bad, NOW), None, "{what}");
        }

        assert_eq!(found(&state, &good, NOW + DEVICE_TTL_MS), None, "expired");
        state.revoke(&old_session, NOW);
        assert_eq!(found(&state, &good, NOW), None, "already revoked");
    }

    #[test]
    fn pairing_spends_the_link_once() {
        let mut state = state();
        state.data.settings.topic_prefix = "test".into();
        let scopes = scopes::normalize(&["orchestration:read"]).unwrap();
        let (link, code) = state
            .create_link(
                Subject::Device,
                Some("Link".into()),
                scopes,
                600_000,
                "admin",
                NOW,
            )
            .unwrap();
        assert_eq!(
            link.pairing_psk().unwrap().key[..],
            pairing_psk(&code).key[..]
        );
        let topic = mailbox_topic("test", &link.mailbox);
        assert_eq!(
            state.mailbox(&topic, FrameSource::Ntfy, NOW),
            Some(MailboxKind::Pairing {
                link_id: link.id.clone()
            })
        );
        let keys = client_keys();
        let device = state
            .pair_device(&link.id, &keys, Some(" Pixel "), NOW)
            .unwrap();
        assert_eq!(
            device.label.as_deref(),
            Some("Link"),
            "the creator's label wins"
        );
        assert_eq!(device.scopes, vec!["orchestration:read".to_owned()]);
        assert_eq!(
            state.pair_device(&link.id, &client_keys(), None, NOW),
            Err(PairError::LinkGone)
        );
        assert_eq!(state.mailbox(&topic, FrameSource::Ntfy, NOW), None);
        let device_topic = mailbox_topic("test", &device.mailbox);
        assert_eq!(
            state.mailbox(&device_topic, FrameSource::Ntfy, NOW),
            Some(MailboxKind::Device {
                session_id: device.session_id.clone()
            })
        );
        // The same keys can't pair twice.
        let (again, _) = state
            .create_link(
                Subject::Device,
                None,
                device.scopes.clone(),
                600_000,
                "admin",
                NOW,
            )
            .unwrap();
        assert_eq!(
            state.pair_device(&again.id, &keys, None, NOW),
            Err(PairError::DuplicateKeys)
        );
        // Expired links don't pair.
        let (old, _) = state
            .create_link(
                Subject::Device,
                None,
                device.scopes.clone(),
                1,
                "admin",
                NOW,
            )
            .unwrap();
        assert_eq!(
            state.pair_device(&old.id, &client_keys(), None, NOW + 1),
            Err(PairError::LinkGone)
        );
    }

    #[test]
    fn resume_revoke_and_retention() {
        let mut state = state();
        state.data.settings.topic_prefix = "test".into();
        let device = paired(&mut state, Subject::Device, &["orchestration:read"]);
        let keys = device.keys();
        assert!(
            state
                .resume(&device.session_id, &client_keys(), NOW)
                .is_none()
        );
        let resumed = state
            .resume(&device.session_id, &keys, NOW + 1_000)
            .unwrap();
        assert_eq!(resumed.expires_at, NOW + 1_000 + DEVICE_TTL_MS);
        // Only an open channel counts as connected (design §3.3), not pairing or an offer.
        assert_eq!(resumed.last_connected_at, None);
        assert!(state.topic_prefix_locked(NOW));
        assert!(!state.bootstrap_allowed(NOW));

        assert!(state.revoke(&device.session_id, NOW + 2_000));
        assert!(!state.revoke(&device.session_id, NOW + 2_000));
        assert!(
            state
                .resume(&device.session_id, &keys, NOW + 3_000)
                .is_none()
        );
        assert!(!state.topic_prefix_locked(NOW + 3_000));
        assert!(state.bootstrap_allowed(NOW + 3_000));
        let topic = mailbox_topic("test", &device.mailbox);
        assert_eq!(
            state.mailbox(&topic, FrameSource::Ntfy, NOW + 3_000),
            Some(MailboxKind::Revoked {
                session_id: device.session_id.clone()
            })
        );
        // Retention ends at the device's expiry when that is sooner.
        let ends = NOW + 1_000 + DEVICE_TTL_MS;
        assert!(state.mailbox(&topic, FrameSource::Ntfy, ends - 1).is_some());
        assert_eq!(state.mailbox(&topic, FrameSource::Ntfy, ends), None);
        assert!(state.prune(ends));
        assert!(state.device(&device.session_id).is_none());
    }

    #[test]
    fn bootstrap_rule_and_desktop_mailboxes() {
        let mut state = state();
        assert!(state.bootstrap_allowed(NOW));
        let desktop = paired(&mut state, Subject::Desktop, scopes::GRANT_SCOPES);
        assert!(state.bootstrap_allowed(NOW));
        assert!(!state.topic_prefix_locked(NOW));
        state.data.settings.topic_prefix = "test".into();
        assert!(
            state.mailbox_topics(NOW).is_empty(),
            "desktop devices are never subscribed"
        );
        let phone = paired(&mut state, Subject::Device, &["orchestration:read"]);
        assert!(!state.bootstrap_allowed(NOW));
        assert_eq!(state.mailbox_topics(NOW).len(), 1);
        assert_eq!(
            state.revoke_others(Some(&desktop.session_id), NOW).sessions,
            vec![phone.session_id]
        );
        assert!(state.bootstrap_allowed(NOW));
        guest(&mut state);
        assert!(state.bootstrap_allowed(NOW), "a guest is no device");
    }

    /// A guest link and the first browser in.
    fn guest(state: &mut State) -> (PairingLink, Device) {
        let (link, _) = state.create_guest_link("admin", NOW).unwrap();
        let browser = state
            .pair_device(&link.id, &client_keys(), Some("Phone"), NOW)
            .unwrap();
        (link, browser)
    }

    #[test]
    fn a_guest_link_lets_browsers_in_until_it_ends() {
        let mut state = state();
        state.data.settings.topic_prefix = "test".into();
        let (link, browser) = guest(&mut state);
        let share_id = link.guest.clone().unwrap();
        assert!(is_share_id(&share_id));
        assert_eq!(browser.guest.as_ref(), Some(&share_id));
        assert_eq!((&browser.scopes, &browser.label), (&Vec::new(), &None));

        // Joining later or coming back moves no end.
        let later = NOW + 60_000;
        let second = state
            .pair_device(&link.id, &client_keys(), None, later)
            .unwrap();
        let ends = NOW + GUEST_TTL_MS;
        assert_eq!((browser.expires_at, second.expires_at), (ends, ends));
        let resumed = state.resume(&browser.session_id, &browser.keys(), later);
        assert_eq!(resumed.unwrap().expires_at, ends);

        // An answer that never went out leaves one open link, not two.
        state.unpair(&second.session_id, link.clone());
        assert_eq!(state.data.pairing_links, std::slice::from_ref(&link));

        // One mailbox for all of it, which the parent fd never reaches.
        let topic = mailbox_topic("test", &link.mailbox);
        assert_eq!(state.mailbox_topics(NOW), std::slice::from_ref(&topic));
        let kind = MailboxKind::Guest {
            share_id: share_id.clone(),
        };
        assert_eq!(state.mailbox(&topic, FrameSource::Ntfy, NOW), Some(kind));
        assert_eq!(state.mailbox(&topic, FrameSource::Local, NOW), None);

        for _ in 1..MAX_GUEST_BROWSERS {
            assert!(!state.guest_full(&share_id, NOW));
            state
                .pair_device(&link.id, &client_keys(), None, NOW)
                .unwrap();
        }
        assert_eq!(
            state.pair_device(&link.id, &client_keys(), None, NOW),
            Err(PairError::GuestFull)
        );
        assert!(state.guests(ends).is_empty());
        assert!(state.prune(ends));
        assert!(state.data.devices.is_empty() && state.data.pairing_links.is_empty());
    }

    #[test]
    fn a_guest_and_its_link_are_revoked_apart_from_everything_else() {
        let mut state = state();
        let phone = paired(&mut state, Subject::Device, &["orchestration:read"]);
        let (link, browser) = guest(&mut state);
        let (other_link, other) = guest(&mut state);
        let share_id = link.guest.unwrap();

        // Its mailbox is read while a browser is in or a removed one may have to be told.
        state.data.settings.topic_prefix = "test".into();
        let topic = mailbox_topic("test", &link.mailbox);
        assert!(state.revoke_guest_link(&share_id));
        assert!(!state.revoke_guest_link(&share_id));
        assert!(state.mailbox_topics(NOW).contains(&topic));
        assert!(state.live_device(&browser.session_id, NOW).is_some());
        assert_eq!(
            state.pair_device(&link.id, &client_keys(), None, NOW),
            Err(PairError::LinkGone)
        );
        let guests = state.guests(NOW);
        assert_eq!(guests.len(), 2);
        assert!(
            guests
                .iter()
                .all(|g| g.link_open == (g.share_id != share_id))
        );

        let revoked = state.revoke_guest(&share_id, NOW);
        assert_eq!(revoked.sessions, [browser.session_id]);
        assert!(!state.revoke_guest(&share_id, NOW).changed);
        assert!(state.mailbox(&topic, FrameSource::Ntfy, NOW).is_some());
        assert!(state.mailbox_topics(NOW).contains(&topic));
        assert!(!state.mailbox_topics(NOW + GUEST_TTL_MS).contains(&topic));
        assert_eq!(state.data.pairing_links, [other_link]);

        // A caller that isn't a guest can't keep one, and a link alone is a change too.
        let revoked = state.revoke_others(Some(&phone.session_id), NOW);
        assert_eq!(revoked.sessions, [other.session_id]);
        assert!(state.guests(NOW).is_empty());
        state.create_guest_link("admin", NOW).unwrap();
        let revoked = state.revoke_others(Some(&phone.session_id), NOW);
        assert!(revoked.changed && revoked.sessions.is_empty());
        assert!(state.live_device(&phone.session_id, NOW).is_some());
    }

    #[test]
    fn every_guest_together_has_a_limit_that_removing_one_does_not_reset() {
        let mut state = state();
        for _ in 0..MAX_GUEST_BROWSERS_TOTAL {
            let (link, _) = guest(&mut state);
            state.revoke_guest(link.guest.as_deref().unwrap(), NOW);
        }
        let (link, _) = state.create_guest_link("admin", NOW).unwrap();
        assert!(state.guest_full(link.guest.as_deref().unwrap(), NOW));
    }

    fn encode(data: &impl Serialize) -> serde_json::Value {
        serde_json::to_value(data).unwrap()
    }

    fn decode(value: &serde_json::Value) -> Result<Decoded, Undecodable> {
        State::decode(&serde_json::to_vec(value).unwrap())
    }

    #[test]
    fn an_invalid_record_is_dropped_and_the_keys_stay() {
        let mut state = state();
        let kept = paired(&mut state, Subject::Device, &["orchestration:read"]);
        let doomed = paired(&mut state, Subject::Device, &["orchestration:read"]);
        let good = encode(&state.data);
        let decoded = decode(&good).unwrap();
        assert!(decoded.dropped.is_empty());
        assert_eq!(decoded.state.data, state.data);

        for (path, value) in [
            (
                "kid",
                json!("rtc1:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"),
            ),
            ("scopes", json!(["review:write"])),
            ("label", json!("a\u{202E}b")),
            ("createdAt", json!("yesterday")),
        ] {
            let mut bad = good.clone();
            bad["devices"][1][path] = value;
            let decoded = decode(&bad).unwrap();
            assert_eq!(decoded.dropped.len(), 1, "{path}");
            assert_eq!(decoded.state.keys.public, state.keys.public);
            assert_eq!(decoded.state.data.devices, vec![kept.clone()]);
        }
        let _ = doomed;

        let mut bad = good.clone();
        bad["settings"]["ntfyUrl"] = json!("ftp://example.org");
        bad["settings"]["topicPrefix"] = json!("ok");
        let decoded = decode(&bad).unwrap();
        assert_eq!(
            decoded.dropped,
            vec!["settings.ntfyUrl was invalid and was cleared".to_owned()]
        );
        assert_eq!(decoded.state.data.settings.topic_prefix, "ok");
        assert_eq!(decoded.state.data.devices.len(), 2);
    }

    /// What the gateway before guests reads a record with (`Device`, `PairingLink` and `Subject`
    /// as they were).
    mod before_guests {
        use serde::{Deserialize, Serialize};

        #[derive(Serialize, Deserialize)]
        #[serde(rename_all = "lowercase")]
        pub enum Subject {
            Device,
            Desktop,
            Cli,
        }

        #[derive(Serialize, Deserialize)]
        #[serde(rename_all = "camelCase")]
        pub struct Device {
            pub session_id: String,
            pub kid: String,
            pub sig: String,
            pub kem: String,
            pub mailbox: String,
            pub subject: Subject,
            pub label: Option<String>,
            pub scopes: Vec<String>,
            pub created_at: u64,
            pub expires_at: u64,
            pub last_connected_at: Option<u64>,
            pub revoked_at: Option<u64>,
            pub created_by: String,
        }

        #[derive(Serialize, Deserialize)]
        #[serde(rename_all = "camelCase")]
        pub struct PairingLink {
            pub id: String,
            pub psk: String,
            pub mailbox: String,
            pub subject: Subject,
            pub label: Option<String>,
            pub scopes: Vec<String>,
            pub created_at: u64,
            pub expires_at: u64,
            pub created_by: String,
        }
    }

    #[test]
    fn an_older_gateway_starts_without_the_guests() {
        let mut state = state();
        let phone = paired(&mut state, Subject::Device, &["orchestration:read"]);
        let scopes = phone.scopes.clone();
        let (link, _) = state
            .create_link(Subject::Device, None, scopes, 600_000, "admin", NOW)
            .unwrap();
        let (guest_link, browser) = guest(&mut state);

        // Ordinary records come back and serialize to the same bytes in the old shape.
        let json = serde_json::to_string(&phone).unwrap();
        let old: before_guests::Device = decode::record(encode(&phone), "").unwrap().unwrap();
        assert_eq!(serde_json::to_string(&old).unwrap(), json);
        let json = serde_json::to_string(&link).unwrap();
        let old: before_guests::PairingLink = decode::record(encode(&link), "").unwrap().unwrap();
        assert_eq!(serde_json::to_string(&old).unwrap(), json);
        // A guest's are dropped one by one; an unknown field in a known record would be `Err`.
        let old = decode::record::<before_guests::Device>(encode(&browser), "");
        assert!(old.unwrap().is_none());
        let old = decode::record::<before_guests::PairingLink>(encode(&guest_link), "");
        assert!(old.unwrap().is_none());

        let decoded = decode(&encode(&state.data)).unwrap();
        assert!(decoded.dropped.is_empty());
        assert_eq!(decoded.state.data, state.data);
    }

    #[test]
    fn only_guests_hold_no_scopes_and_only_guests_name_a_share() {
        let mut state = state();
        paired(&mut state, Subject::Device, &["orchestration:read"]);
        let (_, browser) = guest(&mut state);
        let good = encode(&state.data);
        for (what, index, path, value) in [
            ("a device without scopes", 0, "scopes", json!([])),
            ("a device with a share", 0, "guest", json!(browser.guest)),
            ("a guest as a device", 1, "subject", json!("device")),
            (
                "a guest with scopes",
                1,
                "scopes",
                json!(["orchestration:read"]),
            ),
            ("a guest with a bad share", 1, "guest", json!("short")),
            (
                "a guest past its day",
                1,
                "expiresAt",
                json!(NOW + GUEST_TTL_MS + 1),
            ),
        ] {
            let mut bad = good.clone();
            bad["devices"][index][path] = value;
            let decoded = decode(&bad).unwrap();
            assert_eq!(decoded.dropped.len(), 1, "{what}");
            assert_eq!(decoded.state.data.devices.len(), 1, "{what}");
        }
        for (path, value) in [
            ("subject", json!("device")),
            ("scopes", json!(["orchestration:read"])),
            ("expiresAt", json!(NOW + GUEST_TTL_MS + 1)),
        ] {
            let mut bad = good.clone();
            bad["pairingLinks"][0][path] = value;
            let decoded = decode(&bad).unwrap();
            assert!(decoded.state.data.pairing_links.is_empty(), "link {path}");
        }
    }

    #[test]
    fn a_newer_state_is_refused_not_reset() {
        let mut state = state();
        paired(&mut state, Subject::Device, &["orchestration:read"]);
        let good = encode(&state.data);
        let newer = |edit: &dyn Fn(&mut serde_json::Value)| {
            let mut value = good.clone();
            edit(&mut value);
            match decode(&value) {
                Err(Undecodable::Newer(detail)) => detail,
                Err(other) => panic!("{other:?}"),
                Ok(_) => panic!("accepted"),
            }
        };
        assert_eq!(newer(&|v| v["v"] = json!(2)), "state version 2");
        assert_eq!(newer(&|v| v["later"] = json!(1)), "unknown field later");
        assert_eq!(
            newer(&|v| v["keys"]["sig"]["alg"] = json!("ES384")),
            "unknown field keys.sig.alg"
        );
        assert_eq!(
            newer(&|v| v["settings"]["turnUrl"] = json!("turn:x")),
            "unknown field settings.turnUrl"
        );
        assert_eq!(
            newer(&|v| v["devices"][0]["platform"] = json!("ios")),
            "unknown field devices[0].platform"
        );
    }

    #[test]
    fn only_a_non_state_or_bad_keys_is_corrupt() {
        let state = state();
        let good = encode(&state.data);
        let corrupt =
            |value: serde_json::Value| matches!(decode(&value), Err(Undecodable::Corrupt));
        assert!(matches!(
            State::decode(b"not json"),
            Err(Undecodable::Corrupt)
        ));
        assert!(corrupt(json!({})));
        assert!(corrupt(json!([])));
        let mut bad = good.clone();
        bad["v"] = json!(0);
        assert!(corrupt(bad));
        let mut bad = good.clone();
        bad["keys"]["sig"]["d"] = good["keys"]["kem"]["d"].clone();
        assert!(corrupt(bad));
        let mut bad = good.clone();
        bad["environmentId"] = json!(" ");
        assert!(corrupt(bad));
        let mut bad = good.clone();
        bad["devices"] = json!({});
        assert!(corrupt(bad));
        // Optional parts left out still decode.
        let mut sparse = good;
        let top = sparse.as_object_mut().unwrap();
        top["settings"] = json!({ "topicPrefix": "abc" });
        let decoded = decode(&sparse).unwrap();
        assert!(decoded.dropped.is_empty());
        assert_eq!(decoded.state.data.settings.topic_prefix, "abc");
        assert_eq!(decoded.state.data.settings.stun_url, DEFAULT_STUN_URL);
        assert_eq!(decoded.state.data.settings.ntfy_url, DEFAULT_NTFY_URL);
        assert_eq!(
            normalize_service_url(DEFAULT_NTFY_URL).as_deref(),
            Some(DEFAULT_NTFY_URL)
        );
    }

    #[test]
    fn debug_shows_no_secret() {
        let mut state = state();
        state.data.settings.ntfy_token = "tk_secret_token".into();
        let (link, code) = state
            .create_link(
                Subject::Device,
                None,
                scopes::normalize(&["orchestration:read"]).unwrap(),
                600_000,
                "admin",
                NOW,
            )
            .unwrap();
        let text = format!("{:?} {:?}", state.data, link);
        for secret in [
            "tk_secret_token",
            link.psk.as_str(),
            state.data.keys.sig.d.as_str(),
            state.data.keys.kem.d.as_str(),
            code.as_str(),
        ] {
            assert!(!text.contains(secret), "{secret}");
        }
        assert!(text.contains("ntfy_token_set: true"));
    }

    #[test]
    fn an_open_link_locks_the_prefix() {
        let mut state = state();
        assert!(!state.topic_prefix_locked(NOW));
        let scopes = scopes::normalize(&["orchestration:read"]).unwrap();
        let (link, _) = state
            .create_link(
                Subject::Desktop,
                None,
                scopes.clone(),
                600_000,
                "bootstrap",
                NOW,
            )
            .unwrap();
        assert!(
            !state.topic_prefix_locked(NOW),
            "desktop links use no ntfy topic"
        );
        state.revoke_link(&link.id);
        let (link, _) = state
            .create_link(Subject::Device, None, scopes, 600_000, "admin", NOW)
            .unwrap();
        assert!(state.topic_prefix_locked(NOW));
        assert!(!state.topic_prefix_locked(link.expires_at));
        state.revoke_link(&link.id);
        assert!(!state.topic_prefix_locked(NOW));
    }

    #[test]
    fn the_link_label_wins_over_the_offer() {
        let mut state = state();
        let scopes = scopes::normalize(&["orchestration:read"]).unwrap();
        let (named, _) = state
            .create_link(
                Subject::Device,
                Some("Ana's phone".into()),
                scopes.clone(),
                600_000,
                "admin",
                NOW,
            )
            .unwrap();
        let device = state
            .pair_device(&named.id, &client_keys(), Some("Desktop"), NOW)
            .unwrap();
        assert_eq!(device.label.as_deref(), Some("Ana's phone"));
        let (unnamed, _) = state
            .create_link(Subject::Device, None, scopes, 600_000, "admin", NOW)
            .unwrap();
        let device = state
            .pair_device(&unnamed.id, &client_keys(), Some(" Pixel "), NOW)
            .unwrap();
        assert_eq!(device.label.as_deref(), Some("Pixel"));
    }

    #[test]
    fn pairing_refuses_a_point_off_the_curve() {
        let mut state = state();
        let scopes = scopes::normalize(&["orchestration:read"]).unwrap();
        let (link, _) = state
            .create_link(Subject::Device, None, scopes, 600_000, "admin", NOW)
            .unwrap();
        let keys = client_keys();
        let mut kem = b64url_decode(&keys.kem).unwrap();
        kem[96] ^= 1;
        let bad = PublicKeys {
            sig: keys.sig,
            kem: b64url_encode(&kem),
        };
        assert_eq!(
            state.pair_device(&link.id, &bad, None, NOW),
            Err(PairError::Keys)
        );
        assert!(state.link(&link.id).is_some(), "the link stays usable");
    }

    #[test]
    fn ntfy_frames_never_reach_desktop_mailboxes() {
        let mut state = state();
        let desktop = paired(&mut state, Subject::Desktop, scopes::GRANT_SCOPES);
        let remote = paired(&mut state, Subject::Device, &["orchestration:read"]);
        let scopes = scopes::normalize(&["orchestration:read"]).unwrap();
        let (bootstrap, _) = state
            .create_link(Subject::Desktop, None, scopes, 600_000, "bootstrap", NOW)
            .unwrap();
        let local = |id: &str| mailbox_topic(LOCAL_TOPIC_PREFIX, id);
        // No prefix configured: nothing over ntfy, the local transport still works.
        assert_eq!(
            state.mailbox(&local(&desktop.mailbox), FrameSource::Ntfy, NOW),
            None
        );
        for topic in [mailbox_topic("", &remote.mailbox), local(&remote.mailbox)] {
            assert_eq!(state.mailbox(&topic, FrameSource::Ntfy, NOW), None);
        }
        assert!(
            state
                .mailbox(&local(&desktop.mailbox), FrameSource::Local, NOW)
                .is_some()
        );
        assert!(
            state
                .mailbox(&local(&bootstrap.mailbox), FrameSource::Local, NOW)
                .is_some()
        );
        state.data.settings.topic_prefix = "test".into();
        let topic = |id: &str| mailbox_topic("test", id);
        for id in [&desktop.mailbox, &bootstrap.mailbox] {
            assert_eq!(state.mailbox(&topic(id), FrameSource::Ntfy, NOW), None);
            assert!(state.mailbox(&topic(id), FrameSource::Local, NOW).is_some());
            // Saving a prefix doesn't strand a window that paired under the old one.
            assert!(state.mailbox(&local(id), FrameSource::Local, NOW).is_some());
            assert_eq!(state.mailbox(&local(id), FrameSource::Ntfy, NOW), None);
        }
        // A remote device is reached over ntfy only under the configured prefix.
        assert!(matches!(
            state.mailbox(&topic(&remote.mailbox), FrameSource::Ntfy, NOW),
            Some(MailboxKind::Device { .. })
        ));
        for other in [
            local(&remote.mailbox),
            mailbox_topic("other", &remote.mailbox),
        ] {
            assert_eq!(state.mailbox(&other, FrameSource::Ntfy, NOW), None);
        }
        assert_eq!(state.mailbox("f10-in-x", FrameSource::Local, NOW), None);
    }
}
