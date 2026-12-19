//! `gateway.json` (design §4): the gateway's devices, pairing links, settings and keys. Pure
//! in-memory operations with an explicit `now`; [`file`] persists and imports.

pub mod file;

use aws_lc_rs::rand::{SecureRandom, SystemRandom};
use f10_rtc_crypto::{PAIRING_PSK_ID, PairingPsk, kid, pairing_psk};
use serde::{Deserialize, Serialize};

use crate::scopes;
use crate::signaling::frames::{b64url_decode, b64url_encode};
use crate::signaling::keys::{EnvironmentKeys, PrivateKeyJwks, raw_public_keys};
use crate::signaling::pairing_link::{self, normalize_service_url, stun_url_problem};
use crate::signaling::payload::{
    PublicKeys, device_label, is_base64url, is_kid, is_topic_prefix, js_trim, mailbox_topic,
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
pub const DEFAULT_STUN_URL: &str = "stun:stun.f10code.app:443";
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
}

impl Subject {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Device => "device",
            Self::Desktop => "desktop",
            Self::Cli => "cli",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    pub remote_enabled: bool,
    pub ntfy_url: String,
    pub ntfy_token: String,
    pub topic_prefix: String,
    pub web_app_url: String,
    pub stun_url: String,
    pub hooks_listen: String,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            remote_enabled: false,
            ntfy_url: String::new(),
            ntfy_token: String::new(),
            topic_prefix: String::new(),
            web_app_url: String::new(),
            stun_url: DEFAULT_STUN_URL.into(),
            hooks_listen: String::new(),
        }
    }
}

impl Settings {
    fn is_valid(&self) -> bool {
        (self.ntfy_url.is_empty() || normalize_service_url(&self.ntfy_url).is_some())
            && (self.web_app_url.is_empty() || normalize_service_url(&self.web_app_url).is_some())
            && (self.topic_prefix.is_empty() || is_topic_prefix(&self.topic_prefix))
            && (self.stun_url.is_empty() || stun_url_problem(&self.stun_url).is_none())
            && (self.hooks_listen.is_empty() || pairing_link::is_hooks_listen(&self.hooks_listen))
            && is_ntfy_token(&self.ntfy_token)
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
    /// The random part of the device mailbox topic (128 bits, base64url, as `RtcMailboxId`).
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
}

impl Device {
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
            && raw_public_keys(&keys).is_some_and(|(sig, _)| kid(&sig) == self.kid)
            && is_base64url(&self.mailbox, 22)
            && labels_ok(self.label.as_deref())
            && scopes_ok(&self.scopes)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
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
            && scopes_ok(&self.scopes)
    }
}

fn labels_ok(label: Option<&str>) -> bool {
    label.is_none_or(|label| device_label(label).as_deref() == Some(label))
}

fn scopes_ok(held: &[String]) -> bool {
    !held.is_empty() && scopes::normalize(held).as_deref() == Some(held)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Imported {
    /// Node's key file the environment keys came from (deleted after the first write).
    pub keys_from: String,
    pub at: u64,
}

/// The file's JSON. Unknown fields are refused: a newer gateway's state this one cannot
/// represent is treated as corrupt rather than half-read.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StateData {
    pub v: u32,
    /// Pinned from Node's first HELLO; never changed after.
    pub environment_id: String,
    pub keys: PrivateKeyJwks,
    pub imported: Option<Imported>,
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
    Version,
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
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Mailbox {
    pub topic: String,
    pub kind: MailboxKind,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PairError {
    /// Spent, revoked or expired since the offer opened.
    LinkGone,
    /// A device with these keys already exists.
    DuplicateKeys,
    Keys,
    Random,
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

fn new_mailbox_id() -> Option<String> {
    random_bytes::<16>().map(|bytes| b64url_encode(&bytes))
}

impl State {
    /// A fresh state for `environment_id` with these keys and default settings.
    pub fn new(
        environment_id: &str,
        keys: EnvironmentKeys,
        imported: Option<Imported>,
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
                imported,
                reset_at,
                settings: Settings::default(),
                devices: Vec::new(),
                pairing_links: Vec::new(),
            },
            keys,
        })
    }

    /// Checks a decoded file: version, keys (`d·G`), and every record.
    pub fn from_data(data: StateData) -> Result<Self, InvalidState> {
        if data.v != STATE_VERSION {
            return Err(InvalidState::Version);
        }
        let keys = EnvironmentKeys::from_jwks(&data.keys).map_err(|_| InvalidState::Keys)?;
        let records_ok = !js_trim(&data.environment_id).is_empty()
            && data.environment_id == js_trim(&data.environment_id)
            && data.settings.is_valid()
            && data.devices.iter().all(Device::is_valid)
            && data.pairing_links.iter().all(PairingLink::is_valid);
        if !records_ok {
            return Err(InvalidState::Record);
        }
        Ok(Self { data, keys })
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

    /// A paired non-desktop device reads a mailbox under the prefix, so it can't change.
    pub fn topic_prefix_locked(&self, now_ms: u64) -> bool {
        self.live_devices(now_ms)
            .any(|device| device.subject != Subject::Desktop)
    }

    /// The desktop bootstrap (DECISIONS round 5): while no device is paired or every live device
    /// is a desktop device.
    pub fn bootstrap_allowed(&self, now_ms: u64) -> bool {
        self.live_devices(now_ms)
            .all(|device| device.subject == Subject::Desktop)
    }

    /// Mailboxes the ntfy subscription reads: open non-desktop links, live and revoked-in-window
    /// non-desktop devices. None without a configured prefix.
    pub fn mailboxes(&self, now_ms: u64) -> Vec<Mailbox> {
        let prefix = &self.data.settings.topic_prefix;
        if prefix.is_empty() {
            return Vec::new();
        }
        let links = self
            .open_links(now_ms)
            .filter(|link| link.subject != Subject::Desktop)
            .map(|link| Mailbox {
                topic: mailbox_topic(prefix, &link.mailbox),
                kind: MailboxKind::Pairing {
                    link_id: link.id.clone(),
                },
            });
        let devices = self
            .data
            .devices
            .iter()
            .filter(|device| device.subject != Subject::Desktop)
            .filter_map(|device| {
                let session_id = device.session_id.clone();
                let kind = if device.is_live(now_ms) {
                    MailboxKind::Device { session_id }
                } else if device.answers_revoked(now_ms) {
                    MailboxKind::Revoked { session_id }
                } else {
                    return None;
                };
                Some(Mailbox {
                    topic: mailbox_topic(prefix, &device.mailbox),
                    kind,
                })
            });
        links.chain(devices).collect()
    }

    /// What `topic` means now, for a frame that arrived on it (ntfy or the parent fd).
    pub fn mailbox(&self, topic: &str, now_ms: u64) -> Option<MailboxKind> {
        let id = topic.strip_prefix(&format!("f10-in-{}-", self.topic_prefix()))?;
        if let Some(link) = self.open_links(now_ms).find(|link| link.mailbox == id) {
            return Some(MailboxKind::Pairing {
                link_id: link.id.clone(),
            });
        }
        let device = self
            .data
            .devices
            .iter()
            .find(|device| device.mailbox == id)?;
        let session_id = device.session_id.clone();
        if device.is_live(now_ms) {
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
        };
        self.data.pairing_links.push(link.clone());
        Some((link, code))
    }

    pub fn revoke_link(&mut self, id: &str) -> bool {
        let before = self.data.pairing_links.len();
        self.data.pairing_links.retain(|link| link.id != id);
        before != self.data.pairing_links.len()
    }

    /// Spends `link_id` and creates the device it pairs. Called only once the answer is sealed,
    /// so a failure before leaves the link usable.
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
        let (sig, _) = raw_public_keys(keys).ok_or(PairError::Keys)?;
        let device_kid = kid(&sig);
        if self
            .data
            .devices
            .iter()
            .any(|device| device.kid == device_kid)
        {
            return Err(PairError::DuplicateKeys);
        }
        let device = Device {
            session_id: new_uuid().ok_or(PairError::Random)?,
            kid: device_kid,
            sig: keys.sig.clone(),
            kem: keys.kem.clone(),
            mailbox: new_mailbox_id().ok_or(PairError::Random)?,
            subject: link.subject,
            label: offer_label.and_then(device_label).or(link.label),
            scopes: link.scopes,
            created_at: now_ms,
            expires_at: now_ms.saturating_add(DEVICE_TTL_MS),
            last_connected_at: Some(now_ms),
            revoked_at: None,
            created_by: link.created_by,
        };
        self.revoke_link(link_id);
        self.data.devices.push(device.clone());
        Ok(device)
    }

    /// A verified reconnect from a live device whose stored keys equal `keys`: extends it.
    pub fn resume(&mut self, session_id: &str, keys: &PublicKeys, now_ms: u64) -> Option<Device> {
        let device = self
            .data
            .devices
            .iter_mut()
            .find(|device| device.session_id == session_id && device.is_live(now_ms))
            .filter(|device| device.sig == keys.sig && device.kem == keys.kem)?;
        device.expires_at = now_ms.saturating_add(DEVICE_TTL_MS);
        device.last_connected_at = Some(now_ms);
        Some(device.clone())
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

    /// Revokes every live device but `keep`; returns their session ids.
    pub fn revoke_others(&mut self, keep: Option<&str>, now_ms: u64) -> Vec<String> {
        let mut revoked = Vec::new();
        for device in &mut self.data.devices {
            if device.is_live(now_ms) && Some(device.session_id.as_str()) != keep {
                device.revoked_at = Some(now_ms);
                revoked.push(device.session_id.clone());
            }
        }
        revoked
    }

    /// `label` must already be a valid device label.
    pub fn rename(&mut self, session_id: &str, label: String, now_ms: u64) -> bool {
        match self
            .data
            .devices
            .iter_mut()
            .find(|device| device.session_id == session_id && device.is_live(now_ms))
        {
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

    pub const NOW: u64 = 1_800_000_000_000;
    pub const ENV: &str = "6f1a9c2e-3b4d-4e5f-8a7b-0c1d2e3f4a5b";

    pub fn state() -> State {
        State::new(ENV, EnvironmentKeys::generate().unwrap(), None, None).unwrap()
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
            state.mailbox(&topic, NOW),
            Some(MailboxKind::Pairing {
                link_id: link.id.clone()
            })
        );
        let keys = client_keys();
        let device = state
            .pair_device(&link.id, &keys, Some(" Pixel "), NOW)
            .unwrap();
        assert_eq!(device.label.as_deref(), Some("Pixel"));
        assert_eq!(device.scopes, vec!["orchestration:read".to_owned()]);
        assert_eq!(
            state.pair_device(&link.id, &client_keys(), None, NOW),
            Err(PairError::LinkGone)
        );
        assert_eq!(state.mailbox(&topic, NOW), None);
        let device_topic = mailbox_topic("test", &device.mailbox);
        assert_eq!(
            state.mailbox(&device_topic, NOW),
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
            state.mailbox(&topic, NOW + 3_000),
            Some(MailboxKind::Revoked {
                session_id: device.session_id.clone()
            })
        );
        // Retention ends at the device's expiry when that is sooner.
        let ends = NOW + 1_000 + DEVICE_TTL_MS;
        assert!(state.mailbox(&topic, ends - 1).is_some());
        assert_eq!(state.mailbox(&topic, ends), None);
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
            state.mailboxes(NOW).is_empty(),
            "desktop devices are never subscribed"
        );
        let phone = paired(&mut state, Subject::Device, &["orchestration:read"]);
        assert!(!state.bootstrap_allowed(NOW));
        assert_eq!(state.mailboxes(NOW).len(), 1);
        assert_eq!(
            state.revoke_others(Some(&desktop.session_id), NOW),
            vec![phone.session_id]
        );
        assert!(state.bootstrap_allowed(NOW));
    }

    #[test]
    fn invalid_records_are_refused() {
        let mut state = state();
        let device = paired(&mut state, Subject::Device, &["orchestration:read"]);
        let good = state.data.clone();
        assert!(State::from_data(good.clone()).is_ok());
        let mut bad = good.clone();
        bad.devices[0].kid = "rtc1:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA".into();
        assert_eq!(State::from_data(bad).err(), Some(InvalidState::Record));
        let mut bad = good.clone();
        bad.devices[0].scopes = vec!["review:write".into()];
        assert_eq!(State::from_data(bad).err(), Some(InvalidState::Record));
        let mut bad = good.clone();
        bad.devices[0].label = Some("a\u{202E}b".into());
        assert_eq!(State::from_data(bad).err(), Some(InvalidState::Record));
        let mut bad = good.clone();
        bad.v = 2;
        assert_eq!(State::from_data(bad).err(), Some(InvalidState::Version));
        let mut bad = good;
        bad.keys.sig.d = bad.keys.kem.d.clone();
        assert_eq!(State::from_data(bad).err(), Some(InvalidState::Keys));
        let _ = device;
    }
}
