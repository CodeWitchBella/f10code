//! Offers in, sealed answers out (design §3.2), over ntfy or the parent fd: the same open/verify/
//! replay/caps path for both; only the parent fd makes `local` sessions. Ported from Node's
//! `RtcSignaling` (handlePairOffer, handleOffer, handleRevokedOffer). Only a frame that opens and
//! verifies can lead to a publish.

use std::time::Instant;

use f10_rtc_crypto::PairingPsk;
use serde_json::Value;

use super::event_loop::{
    Gateway, Held, MAILBOX_OPEN_TIMEOUT, OfferCtx, PeerEntry, PeerKind, Reply, now_ms,
};
use super::output::log;
use crate::peers::candidates::{self, Limit};
use crate::peers::{Peer, PeerOptions, Reach};
use crate::signaling::checks;
use crate::signaling::frames::{MAX_PAYLOAD_BYTES, b64url_encode};
use crate::signaling::payload::{
    AnswerPayload, ENVIRONMENT_NAME_MAX_LENGTH, MessageType, OfferPayload, PublicKeys, ServerInfo,
    js_trim, mailbox_topic, utf16_len,
};
use crate::signaling::replay::Signer;
use crate::store::{Device, FrameSource, MailboxKind, Subject, random_bytes};

const ORCHESTRATION_PROTOCOL_PARAM: &str = "orchestrationProtocol";
const MAX_QUERY_NAME: usize = 32;
const MAX_QUERY: usize = 1024;

/// What happened to an offer.
enum Outcome {
    Dropped(&'static str),
    /// A sealed refusal for the offer's reply topic.
    Refused {
        reply: String,
        frame: Vec<u8>,
    },
    Peer(u32),
}

fn decode_component(value: &str) -> String {
    let bytes = value.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'+' => out.push(b' '),
            b'%' if i + 2 < bytes.len() => {
                let hex = |b: u8| (b as char).to_digit(16);
                match (hex(bytes[i + 1]), hex(bytes[i + 2])) {
                    (Some(high), Some(low)) => {
                        out.push((high * 16 + low) as u8);
                        i += 2;
                    }
                    _ => out.push(b'%'),
                }
            }
            byte => out.push(byte),
        }
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// `URLSearchParams(query).get(name)`.
fn query_value(query: &str, name: &str) -> Option<String> {
    let query = query.strip_prefix('?').unwrap_or(query);
    query
        .split('&')
        .filter(|part| !part.is_empty())
        .find_map(|part| {
            let (key, value) = part.split_once('=').unwrap_or((part, ""));
            (decode_component(key) == name).then(|| decode_component(value))
        })
}

/// The client speaks the orchestration protocol Node reported.
pub(super) fn compatible_query(query: &str, op: i64) -> bool {
    query_value(query, ORCHESTRATION_PROTOCOL_PARAM).as_deref() == Some(op.to_string().as_str())
}

/// The OPEN `query`: parameters whose raw name is `[A-Za-z0-9_-]{1,32}`, at most 1 KiB; Node
/// keeps only the ones `/ws` reads.
pub(super) fn open_query(query: &str) -> Option<String> {
    let query = query.strip_prefix('?').unwrap_or(query);
    let kept: Vec<&str> = query
        .split('&')
        .filter(|part| {
            let name = part.split('=').next().unwrap_or("");
            (1..=MAX_QUERY_NAME).contains(&name.len())
                && name
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        })
        .collect();
    let joined = kept.join("&");
    (!joined.is_empty() && joined.len() <= MAX_QUERY).then_some(joined)
}

fn nonce() -> Option<String> {
    random_bytes::<16>().map(|bytes| b64url_encode(&bytes))
}

/// The environment's display name for pair-answers: Node's, else the host name.
fn display_name(node_name: &str) -> Option<String> {
    let mut name = js_trim(node_name).to_owned();
    if name.is_empty() {
        let mut buf = [0u8; 256];
        // SAFETY: a valid buffer of the given length; gethostname NUL-terminates within it.
        if unsafe { libc::gethostname(buf.as_mut_ptr().cast(), buf.len()) } == 0 {
            let end = buf.iter().position(|&b| b == 0).unwrap_or(buf.len());
            name = String::from_utf8_lossy(&buf[..end]).trim().to_owned();
        }
    }
    while utf16_len(&name) > ENVIRONMENT_NAME_MAX_LENGTH {
        name.pop();
    }
    let name = js_trim(&name).to_owned();
    (!name.is_empty()).then_some(name)
}

impl Gateway {
    pub(super) fn ntfy_signal(&mut self, topic: &str, frame: &[u8], now: Instant) {
        match self.offer(FrameSource::Ntfy, topic, frame, now) {
            Outcome::Dropped(reason) => log(format!("dropped an offer: {reason}")),
            Outcome::Refused { reply, frame } => self.publish(&reply, &frame),
            Outcome::Peer(id) => {
                if let Some(entry) = self.peers.get_mut(&id) {
                    entry.reply = Some(Reply::Ntfy {
                        topic: entry.offer.reply.clone(),
                    });
                }
                self.drive(id, now);
            }
        }
    }

    pub(super) fn local_signal(&mut self, request: Value, topic: &str, frame: &[u8], now: Instant) {
        match self.offer(FrameSource::Local, topic, frame, now) {
            Outcome::Dropped(reason) => {
                log(format!("dropped a local offer: {reason}"));
                if let Some(parent) = self.parent.as_mut() {
                    parent.answer(&request, None);
                }
            }
            Outcome::Refused { frame, .. } => {
                if let Some(parent) = self.parent.as_mut() {
                    parent.answer(&request, Some(&frame));
                }
            }
            Outcome::Peer(id) => {
                if let Some(entry) = self.peers.get_mut(&id) {
                    entry.reply = Some(Reply::Local { id: request });
                }
                self.local_waits
                    .insert(id, now + crate::signaling::local::SIGNAL_TIMEOUT);
                self.drive(id, now);
            }
        }
    }

    fn refusal(
        &self,
        typ: MessageType,
        offer_nonce: &str,
        recipient: &PublicKeys,
        psk: Option<&PairingPsk>,
        error: &str,
    ) -> Option<Vec<u8>> {
        let state = self.state.as_ref()?;
        let payload = AnswerPayload {
            v: 1,
            typ: typ.as_str().into(),
            env: state.environment_id().into(),
            kid: state.keys.kid.clone(),
            iat: now_ms(),
            nonce: nonce()?,
            re: offer_nonce.to_owned(),
            srv: self.srv(),
            sdp: String::new(),
            stun: None,
            keys: None,
            mb: None,
            name: None,
            error: Some(error.into()),
        };
        checks::seal_answer(&payload, &state.keys, recipient, psk).ok()
    }

    fn srv(&self) -> ServerInfo {
        ServerInfo {
            op: self.node_op,
            sv: self.node_server.clone(),
        }
    }

    fn offer(&mut self, source: FrameSource, topic: &str, frame: &[u8], now: Instant) -> Outcome {
        let wall = now_ms();
        if self.shutdown {
            return Outcome::Dropped("stopping");
        }
        if !self.node_ready() {
            return Outcome::Dropped("Node is not ready");
        }
        let Some(state) = self.state.as_ref() else {
            return Outcome::Dropped("no state");
        };
        if source == FrameSource::Ntfy
            && !(self.policy.remote_clients && state.settings().remote_enabled)
        {
            return Outcome::Dropped("remote access is off");
        }
        let Some(mailbox) = state.mailbox(topic, source, wall) else {
            return Outcome::Dropped("mailbox no longer read");
        };
        let reach = match source {
            FrameSource::Local => Reach::Local,
            FrameSource::Ntfy => Reach::Remote,
        };
        let env = state.environment_id().to_owned();
        match mailbox {
            MailboxKind::Pairing { link_id } => {
                let Some(link) = state.link(&link_id) else {
                    return Outcome::Dropped("link gone");
                };
                // The managed policy leaves only the desktop bootstrap (P14).
                if !self.policy.remote_clients && link.subject != Subject::Desktop {
                    return Outcome::Dropped("policy");
                }
                let share = link.guest.clone();
                let Some(psk) = link.pairing_psk() else {
                    return Outcome::Dropped("link");
                };
                let offer = match checks::open_pair_offer(frame, &env, &state.keys, &psk, wall) {
                    Ok(offer) => offer,
                    Err(reason) => return Outcome::Dropped(reason.as_str()),
                };
                let Some(keys) = offer.keys.clone() else {
                    return Outcome::Dropped("malformed");
                };
                let guest = share.is_some();
                if let Some(share) = &share
                    && let Err(reason) = self.guest_offer(share, wall)
                {
                    return Outcome::Dropped(reason);
                }
                // Held from before the nonce is recorded: a busy environment leaves the link usable.
                if !self.fd_room() || !self.slots.reserve_pending(None, guest) {
                    return Outcome::Dropped("busy");
                }
                let signer = Signer::Pairing { link_id: &link_id };
                if let Err(reason) = self.replay.accept(signer, &offer.nonce, offer.iat, wall) {
                    self.slots.release_pending(guest);
                    return Outcome::Dropped(reason.as_str());
                }
                if let Some(share) = &share {
                    self.guest_offers.take(share, wall);
                }
                let full = share.is_some_and(|share| {
                    self.state
                        .as_ref()
                        .is_none_or(|s| s.guest_full(&share, wall))
                });
                let error = if !compatible_query(&offer.query, self.node_op) {
                    Some("orchestration_protocol_incompatible")
                } else if full {
                    Some("guest_full")
                } else {
                    None
                };
                if let Some(error) = error {
                    self.slots.release_pending(guest);
                    let refused = self.refusal(
                        MessageType::PairAnswer,
                        &offer.nonce,
                        &keys,
                        Some(&psk),
                        error,
                    );
                    return refused_to(offer.reply, refused);
                }
                let kind = PeerKind::Pairing { link_id };
                self.build_peer(kind, guest, offer, keys, reach, now)
            }
            MailboxKind::Device { session_id } => {
                let Some(device) = state.device(&session_id) else {
                    return Outcome::Dropped("device gone");
                };
                let (keys, kid) = (device.keys(), device.kid.clone());
                let share = device.guest.clone();
                let guest = share.is_some();
                let offer = match checks::open_offer(frame, &env, &state.keys, &keys, wall) {
                    Ok(offer) => offer,
                    Err(reason) => return Outcome::Dropped(reason.as_str()),
                };
                if offer.kid != kid {
                    return Outcome::Dropped("kid");
                }
                if let Some(share) = &share
                    && let Err(reason) = self.guest_offer(share, wall)
                {
                    return Outcome::Dropped(reason);
                }
                if !self.fd_room() || !self.slots.reserve_pending(Some(&session_id), guest) {
                    return Outcome::Dropped("busy");
                }
                if let Err(reason) =
                    self.replay
                        .accept(Signer::Device { kid: &kid }, &offer.nonce, offer.iat, wall)
                {
                    self.slots.release_pending(guest);
                    return Outcome::Dropped(reason.as_str());
                }
                if let Some(share) = &share {
                    self.guest_offers.take(share, wall);
                }
                if !compatible_query(&offer.query, self.node_op) {
                    self.slots.release_pending(guest);
                    let refused = self.refusal(
                        MessageType::Answer,
                        &offer.nonce,
                        &keys,
                        None,
                        "orchestration_protocol_incompatible",
                    );
                    return refused_to(offer.reply, refused);
                }
                // Resumed before the peer is built: a session that just ended builds none.
                if self
                    .state
                    .as_mut()
                    .and_then(|s| s.resume(&session_id, &keys, wall))
                    .is_none()
                {
                    self.slots.release_pending(guest);
                    return Outcome::Dropped("session not live");
                }
                self.mark_dirty();
                self.session_changed(&session_id);
                let kind = PeerKind::Session { session_id };
                self.build_peer(kind, guest, offer, keys, reach, now)
            }
            MailboxKind::Revoked { session_id } => {
                let Some(device) = state.device(&session_id) else {
                    return Outcome::Dropped("device gone");
                };
                let (keys, kid) = (device.keys(), device.kid.clone());
                let offer = match checks::open_offer(frame, &env, &state.keys, &keys, wall) {
                    Ok(offer) => offer,
                    Err(reason) => return Outcome::Dropped(reason.as_str()),
                };
                if offer.kid != kid {
                    return Outcome::Dropped("kid");
                }
                // Checked before the nonce is recorded: a device past its cap adds nothing to the
                // window.
                if !self.revoked_replies.available(&kid, wall) {
                    return Outcome::Dropped("revoked reply cap");
                }
                if let Err(reason) =
                    self.replay
                        .accept(Signer::Device { kid: &kid }, &offer.nonce, offer.iat, wall)
                {
                    return Outcome::Dropped(reason.as_str());
                }
                if !self.revoked_replies.take(&kid, wall) {
                    return Outcome::Dropped("revoked reply cap");
                }
                let refused =
                    self.refusal(MessageType::Answer, &offer.nonce, &keys, None, "revoked");
                refused_to(offer.reply, refused)
            }
        }
    }

    /// Whether a guest's verified offer may be answered at all; [`GuestOfferBudget::take`] once its
    /// nonce is recorded.
    ///
    /// [`GuestOfferBudget::take`]: crate::signaling::limits::GuestOfferBudget::take
    fn guest_offer(&mut self, share: &str, wall: u64) -> Result<(), &'static str> {
        if !self.takes_guests() {
            return Err("the server is too old for guests");
        }
        if !self.guest_fd_room() {
            return Err("busy");
        }
        if !self.guest_offers.available(share, wall) {
            return Err("guest offer cap");
        }
        Ok(())
    }

    /// Answers with a new peer; the reservation passes to it (or is given back on a refusal).
    fn build_peer(
        &mut self,
        kind: PeerKind,
        guest: bool,
        offer: OfferPayload,
        recipient: PublicKeys,
        reach: Reach,
        now: Instant,
    ) -> Outcome {
        let options = PeerOptions {
            reach,
            pairing: matches!(kind, PeerKind::Pairing { .. }),
            guest,
            stun: match reach {
                Reach::Remote => self.stun_addrs.clone(),
                Reach::Local => Vec::new(),
            },
        };
        let peer = match Peer::answer(&offer.sdp, options, now) {
            Ok(peer) => peer,
            Err(refusal) => {
                self.slots.release_pending(guest);
                log(format!("refused an offer: {refusal:?}"));
                return Outcome::Dropped("offer refused");
            }
        };
        let id = self.add_peer(PeerEntry {
            peer,
            kind,
            local: reach == Reach::Local,
            guest,
            offer: OfferCtx {
                nonce: offer.nonce,
                recipient,
                label: offer.label,
                // A guest replaces no session.
                prev: offer.prev.filter(|_| !guest),
                query: offer.query,
                reply: offer.reply,
            },
            reply: None,
            pending: true,
            attached: false,
            chans: [None, None],
            rpc_open: false,
            http_waiting: false,
        });
        Outcome::Peer(id)
    }

    /// The peer's answer SDP exists: pair (for a pair-offer), seal and send.
    pub(super) fn answer_ready(&mut self, id: u32, sdp: String, now: Instant) {
        let wall = now_ms();
        let srv = self.srv();
        let name = display_name(&self.node_name);
        let Some(entry) = self.peers.get(&id) else {
            return;
        };
        let Some(state) = self.state.as_mut() else {
            return;
        };
        if entry.reply.is_none() {
            return;
        }
        let reach = if entry.local {
            Reach::Local
        } else {
            Reach::Remote
        };
        let stun = state.settings().stun_url.clone();
        let mut payload = AnswerPayload {
            v: 1,
            typ: MessageType::Answer.as_str().into(),
            env: state.environment_id().into(),
            kid: state.keys.kid.clone(),
            iat: wall,
            nonce: nonce().unwrap_or_default(),
            re: entry.offer.nonce.clone(),
            srv,
            sdp: String::new(),
            stun: (reach == Reach::Remote && !stun.is_empty()).then_some(stun),
            keys: None,
            mb: None,
            name: None,
            error: None,
        };
        let recipient = entry.offer.recipient.clone();
        let (psk, paired) = match &entry.kind {
            PeerKind::Pairing { link_id } => {
                let link = state.link(link_id).cloned();
                let psk = link.as_ref().and_then(|link| link.pairing_psk());
                let device = psk.as_ref().and_then(|_| {
                    state
                        .pair_device(link_id, &recipient, entry.offer.label.as_deref(), wall)
                        .ok()
                });
                let (Some(link), Some(psk), Some(device)) = (link, psk, device) else {
                    log(format!("peer {id}: the pairing link is gone"));
                    self.close_peer(id, now);
                    return;
                };
                payload.typ = MessageType::PairAnswer.as_str().into();
                payload.keys = Some(state.keys.public.clone());
                payload.mb = Some(mailbox_topic(state.topic_prefix(), &device.mailbox));
                // Usually the computer's host name, which is none of a guest's business.
                payload.name = name.filter(|_| !device.is_guest());
                (Some(psk), Some((device, link)))
            }
            PeerKind::Session { .. } => (None, None),
        };
        let others = serde_json::to_string(&payload).map_or(usize::MAX, |json| json.len());
        payload.sdp = candidates::filter(
            &sdp,
            Limit::Bytes(MAX_PAYLOAD_BYTES.saturating_sub(others)),
            reach,
        );
        let sealed = checks::seal_answer(&payload, &state.keys, &recipient, psk.as_ref());
        let frame = match sealed {
            Ok(frame) => frame,
            Err(reason) => {
                log(format!(
                    "peer {id}: could not seal the answer ({})",
                    reason.as_str()
                ));
                if let Some((device, link)) = paired {
                    state.unpair(&device.session_id, link);
                }
                self.close_peer(id, now);
                return;
            }
        };
        if let Some((device, link)) = paired {
            // Durable before the device can use it; a failed write undoes the pairing and says so.
            if !self.save() {
                if let Some(state) = self.state.as_mut() {
                    state.unpair(&device.session_id, link);
                }
                log(format!(
                    "peer {id}: not paired, the device could not be saved"
                ));
                let refused = self.refusal(
                    MessageType::PairAnswer,
                    &payload.re,
                    &recipient,
                    psk.as_ref(),
                    "state_unsaved",
                );
                if let Some(frame) = refused {
                    self.deliver(id, &frame);
                }
                self.close_peer(id, now);
                return;
            }
            log(format!(
                "paired {} ({})",
                device.session_id,
                device.subject.as_str()
            ));
            self.session_changed(&device.session_id);
            self.expect_replacement(id, &device, wall);
            // Its mailbox is read from now on, however it paired (desktop mailboxes never are).
            if device.subject != Subject::Desktop {
                self.sync_ntfy(now);
            }
            let remote =
                !self.peers.get(&id).is_some_and(|e| e.local) && device.subject != Subject::Desktop;
            if remote {
                // The client reconnects on its mailbox at once; ntfy keeps nothing for later.
                if let (Some(mailbox), Some(entry)) = (payload.mb, self.peers.get_mut(&id))
                    && let Some(Reply::Ntfy { topic }) = entry.reply.take()
                {
                    let held = Held {
                        peer: id,
                        mailbox,
                        reply: topic,
                        frame,
                        deadline: now + MAILBOX_OPEN_TIMEOUT,
                    };
                    if self.ntfy.open_topics.contains(&held.mailbox) {
                        self.send_held(held);
                    } else {
                        self.held.push(held);
                    }
                }
                return;
            }
        }
        self.deliver(id, &frame);
    }

    /// Remembers which session the newly paired `device` replaces, if its offer proved one. It is
    /// revoked when `device` first connects ([`Gateway::end_replaced`]): an answer lost on the way
    /// leaves the client with its old keys, which must still work.
    fn expect_replacement(&mut self, id: u32, device: &Device, wall: u64) {
        let Some(previous) = self.peers.get(&id).and_then(|e| e.offer.prev.as_ref()) else {
            return;
        };
        let replaced = self
            .state
            .as_ref()
            .filter(|_| device.subject != Subject::Desktop)
            .and_then(|s| s.replaced_by(previous, &device.kid, wall))
            .map(|old| old.session_id.clone());
        match replaced {
            Some(old) => {
                self.replaces.insert(device.session_id.clone(), old);
            }
            None => log(format!(
                "{} did not prove which paired device it replaces; none will be revoked",
                device.session_id
            )),
        }
    }

    fn deliver(&mut self, id: u32, frame: &[u8]) {
        let Some(reply) = self.peers.get_mut(&id).and_then(|e| e.reply.take()) else {
            return;
        };
        match reply {
            Reply::Ntfy { topic } => self.publish(&topic, frame),
            Reply::Local { id: request } => {
                self.local_waits.remove(&id);
                if let Some(parent) = self.parent.as_mut() {
                    parent.answer(&request, Some(frame));
                }
            }
        }
    }
}

fn refused_to(reply: String, frame: Option<Vec<u8>>) -> Outcome {
    match frame {
        Some(frame) => Outcome::Refused { reply, frame },
        None => Outcome::Dropped("could not seal a refusal"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn queries() {
        assert!(compatible_query(
            "orchestrationProtocol=2&clientSurface=web",
            2
        ));
        assert!(compatible_query("?a=1&orchestrationProtocol=%32", 2));
        assert!(!compatible_query("orchestrationProtocol=3", 2));
        assert!(!compatible_query("", 2));
        assert_eq!(
            open_query("orchestrationProtocol=2&bad name=x&a.b=1&ok_-9=%20").as_deref(),
            Some("orchestrationProtocol=2&ok_-9=%20")
        );
        assert_eq!(open_query("&&"), None);
        assert_eq!(open_query(&format!("{}=1", "x".repeat(33))), None);
    }

    #[test]
    fn percent_decoding_is_lenient() {
        assert_eq!(decode_component("a%2"), "a%2");
        assert_eq!(decode_component("a+b%41"), "a bA");
        assert_eq!(decode_component("%zz"), "%zz");
        assert_eq!(decode_component("%é1"), "%é1");
    }

    /// r5 P14, under the missing ntfy subscription: an offer from ntfy that got here anyway is
    /// dropped before its mailbox is looked up, whatever the settings say, and a device's pairing
    /// link pairs nothing over the parent fd either.
    #[test]
    fn a_policy_without_remote_clients_refuses_offers() {
        use f10_rtc_crypto::pairing_psk;

        use super::super::event_loop::Startup;
        use crate::policy::Policy;
        use crate::signaling::keys::EnvironmentKeys;
        use crate::store::file::StateDir;

        let desktop_only =
            r#"{"schemaVersion":1,"organization":"E","limits":{"clients":["desktop"]}}"#;
        let mut outcomes = Vec::new();
        for (name, policy) in [
            ("open", Policy::none()),
            ("desktop", Policy::parse(desktop_only)),
        ] {
            let root =
                std::env::temp_dir().join(format!("f10-gateway-p14-{name}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&root);
            let dir = StateDir::open(&root.join("gateway")).unwrap();
            let wall = now_ms();
            let mut state = dir.first_start("env-1", None).unwrap();
            let settings = &mut state.data.settings;
            settings.remote_enabled = true;
            settings.ntfy_url = "http://127.0.0.1:1".into();
            settings.topic_prefix = "test".into();
            settings.web_app_url = "http://localhost:1".into();
            settings.stun_url = String::new();
            let scopes = crate::scopes::normalize(&["orchestration:read".to_owned()]).unwrap();
            let mut link = || {
                state
                    .create_link(Subject::Device, None, scopes.clone(), 60_000, "admin", wall)
                    .unwrap()
            };
            let ((open, code), (spent, _)) = (link(), link());
            let keys = EnvironmentKeys::generate().unwrap();
            let device = state
                .pair_device(&spent.id, &keys.public, None, wall)
                .unwrap();
            let env = state.keys.public.clone();
            let mut gateway = Gateway::new(Startup::for_test(dir, state, policy)).unwrap();
            gateway.node_ready_for_test("env-1");
            // Only str0m would refuse this SDP, after every check here.
            let sealed = |typ: MessageType, code: Option<&str>| {
                let payload = OfferPayload {
                    v: 1,
                    typ: typ.as_str().into(),
                    env: "env-1".into(),
                    kid: keys.kid.clone(),
                    iat: now_ms(),
                    reply: format!("f10-reply-{}", nonce().unwrap()),
                    nonce: nonce().unwrap(),
                    sdp: "v=0".into(),
                    query: "orchestrationProtocol=2".into(),
                    keys: (typ == MessageType::PairOffer).then(|| keys.public.clone()),
                    label: None,
                    prev: None,
                };
                let psk = code.map(pairing_psk);
                checks::seal_payload(
                    "env-1",
                    typ,
                    &payload,
                    &keys.kid,
                    &keys.sig,
                    &env,
                    psk.as_ref(),
                )
                .unwrap()
            };
            let mut offer = |source, mailbox: &str, frame: Vec<u8>| {
                let topic = mailbox_topic("test", mailbox);
                match gateway.offer(source, &topic, &frame, Instant::now()) {
                    Outcome::Dropped(reason) => reason,
                    _ => "answered",
                }
            };
            outcomes.push([
                offer(
                    FrameSource::Ntfy,
                    &open.mailbox,
                    sealed(MessageType::PairOffer, Some(&code)),
                ),
                offer(
                    FrameSource::Ntfy,
                    &device.mailbox,
                    sealed(MessageType::Offer, None),
                ),
                offer(
                    FrameSource::Local,
                    &open.mailbox,
                    sealed(MessageType::PairOffer, Some(&code)),
                ),
            ]);
            drop(gateway);
            let _ = std::fs::remove_dir_all(&root);
        }
        assert_eq!(
            outcomes,
            [
                // Control: every check passed, up to str0m.
                ["offer refused"; 3],
                ["remote access is off", "remote access is off", "policy"],
            ]
        );
    }

    /// Without a Node that serves them a guest's offers go nowhere; a full guest is told so, and past
    /// its budget it is dropped before it costs anything.
    #[test]
    fn guest_offers() {
        use f10_rtc_crypto::pairing_psk;

        use super::super::event_loop::Startup;
        use crate::policy::Policy;
        use crate::signaling::keys::EnvironmentKeys;
        use crate::store::MAX_GUEST_BROWSERS;
        use crate::store::file::StateDir;

        let root = std::env::temp_dir().join(format!("f10-gateway-goffer-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let dir = StateDir::open(&root.join("gateway")).unwrap();
        let wall = now_ms();
        let mut state = dir.first_start("env-1", None).unwrap();
        let settings = &mut state.data.settings;
        settings.remote_enabled = true;
        settings.ntfy_url = "http://127.0.0.1:1".into();
        settings.topic_prefix = "test".into();
        settings.web_app_url = "http://localhost:1".into();
        settings.stun_url = String::new();
        let (link, code) = state.create_guest_link("admin", wall).unwrap();
        let env = state.keys.public.clone();
        let mut gateway = Gateway::new(Startup::for_test(dir, state, Policy::none())).unwrap();
        let keys = EnvironmentKeys::generate().unwrap();
        let psk = pairing_psk(&code);
        let offer = |gateway: &mut Gateway, source| {
            let payload = OfferPayload {
                v: 1,
                typ: MessageType::PairOffer.as_str().into(),
                env: "env-1".into(),
                kid: keys.kid.clone(),
                iat: now_ms(),
                reply: format!("f10-reply-{}", nonce().unwrap()),
                nonce: nonce().unwrap(),
                sdp: "v=0".into(),
                query: "orchestrationProtocol=2".into(),
                keys: Some(keys.public.clone()),
                label: None,
                prev: None,
            };
            let frame = checks::seal_payload(
                "env-1",
                MessageType::PairOffer,
                &payload,
                &keys.kid,
                &keys.sig,
                &env,
                Some(&psk),
            )
            .unwrap();
            let topic = mailbox_topic("test", &link.mailbox);
            match gateway.offer(source, &topic, &frame, Instant::now()) {
                Outcome::Dropped(reason) => reason.to_owned(),
                Outcome::Refused { frame, .. } => checks::open_answer(
                    &frame,
                    "env-1",
                    MessageType::PairAnswer,
                    &keys.kem,
                    &env,
                    Some(&psk),
                    now_ms(),
                )
                .unwrap()
                .error
                .unwrap(),
                Outcome::Peer(_) => "answered".into(),
            }
        };
        gateway.node_for_test("env-1", [1, 2]);
        assert_eq!(
            offer(&mut gateway, FrameSource::Ntfy),
            "the server is too old for guests"
        );
        gateway.node_ready_for_test("env-1");
        let local = offer(&mut gateway, FrameSource::Local);
        assert_eq!(local, offer_to_nobody(&mut gateway));
        // Every check passed, up to str0m.
        assert_eq!(offer(&mut gateway, FrameSource::Ntfy), "offer refused");
        for _ in 0..MAX_GUEST_BROWSERS {
            let keys = EnvironmentKeys::generate().unwrap();
            let state = gateway.state.as_mut().unwrap();
            state
                .pair_device(&link.id, &keys.public, None, wall)
                .unwrap();
        }
        for _ in 1..16 {
            assert_eq!(offer(&mut gateway, FrameSource::Ntfy), "guest_full");
        }
        assert_eq!(offer(&mut gateway, FrameSource::Ntfy), "guest offer cap");
        drop(gateway);
        let _ = std::fs::remove_dir_all(&root);
    }

    /// Why an offer for a mailbox that isn't there is dropped.
    fn offer_to_nobody(gateway: &mut Gateway) -> &'static str {
        let topic = mailbox_topic("test", &"A".repeat(22));
        match gateway.offer(FrameSource::Local, &topic, b"", Instant::now()) {
            Outcome::Dropped(reason) => reason,
            _ => panic!("answered"),
        }
    }

    /// A host with 16 addresses still pairs: its answer keeps the srflx candidate and as many
    /// addresses as fit one ntfy message.
    #[test]
    fn an_answer_with_16_addresses_fits_one_ntfy_message() {
        use str0m::Candidate;

        use super::super::event_loop::Startup;
        use crate::peers::PeerEvent;
        use crate::policy::Policy;
        use crate::signaling::frames::encode_body;
        use crate::signaling::keys::EnvironmentKeys;
        use crate::store::file::StateDir;

        let root = std::env::temp_dir().join(format!("f10-gateway-budget-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let dir = StateDir::open(&root.join("gateway")).unwrap();
        let wall = now_ms();
        let mut state = dir.first_start("env-1", None).unwrap();
        let scopes = crate::scopes::normalize(&["orchestration:read".to_owned()]).unwrap();
        let (link, _) = state
            .create_link(Subject::Device, None, scopes, 60_000, "admin", wall)
            .unwrap();
        let env = state.keys.public.clone();
        let device = EnvironmentKeys::generate().unwrap();
        let mut gateway = Gateway::new(Startup::for_test(dir, state, Policy::none())).unwrap();
        gateway.node_ready_for_test("env-1");

        let now = Instant::now();
        let mut peer = Peer::for_test(now);
        let Some(PeerEvent::Answer(mut sdp)) = peer.poll_event() else {
            panic!("no answer");
        };
        // As str0m writes them, without its `a=` and line end.
        let line = |candidate: Result<Candidate, _>| candidate.unwrap().to_sdp_string();
        for i in 0..16 {
            let address = format!("[2001:db8:85a3:10{i:02x}:8a2e:1370:7334:abcd]:50000");
            sdp.push_str(&format!(
                "a={}\r\n",
                line(Candidate::host(address.parse().unwrap(), "udp"))
            ));
        }
        let srflx = line(Candidate::server_reflexive(
            "203.0.113.7:50000".parse().unwrap(),
            "192.168.1.20:50000".parse().unwrap(),
            "udp",
        ));
        sdp.push_str(&format!("a={srflx}\r\n"));
        let nonce = nonce().unwrap();
        let id = gateway.add_peer(PeerEntry {
            peer,
            kind: PeerKind::Pairing {
                link_id: link.id.clone(),
            },
            local: false,
            guest: false,
            offer: OfferCtx {
                nonce: nonce.clone(),
                recipient: device.public.clone(),
                label: None,
                prev: None,
                query: String::new(),
                reply: "f10-reply".into(),
            },
            reply: Some(Reply::Ntfy {
                topic: "f10-reply".into(),
            }),
            pending: true,
            attached: false,
            chans: [None, None],
            rpc_open: false,
            http_waiting: false,
        });
        gateway.answer_ready(id, sdp, now);

        // Held until the new device's mailbox is read, so nothing is sent.
        let [held] = &gateway.held[..] else {
            panic!("no answer went out");
        };
        assert!(encode_body(&held.frame).is_ok());
        let answer = checks::open_answer(
            &held.frame,
            "env-1",
            MessageType::PairAnswer,
            &device.kem,
            &env,
            link.pairing_psk().as_ref(),
            now_ms(),
        )
        .unwrap();
        assert_eq!(answer.re, nonce);
        assert!(answer.sdp.contains(&srflx));
        let hosts = answer.sdp.matches(" typ host").count();
        assert!((1..16).contains(&hosts), "{hosts} addresses kept");
        drop(gateway);
        let _ = std::fs::remove_dir_all(&root);
    }
}
