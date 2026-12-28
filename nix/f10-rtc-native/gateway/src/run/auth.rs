//! The run loop's side of `f10-auth` and the admin socket: requests go to `auth_ops`/`admin`
//! (pure over the store), and their outcomes are applied here: persist, close revoked sessions'
//! peers and tell Node, resubscribe ntfy, push `access`/`status` events. Node never sees any of it.

use std::os::fd::RawFd;
use std::time::{Duration, Instant};

use serde_json::Value;

use super::event_loop::{Gateway, Msg, PeerKind, Subscription, now_ms};
use super::output::log;
use crate::auth_channel::{self, Incoming, Kind};
use crate::auth_ops::{self, AuthError, Ctx, ErrorCode, Outcome, Reply};
use crate::auth_probe::{self, ProbeError};
use crate::cli::json::{LastFailure, StatusJson};
use crate::peers::Chan;
use crate::store::{State, Subject};

/// How often subscribed channels are checked for changes nothing announced (a peer came or went,
/// a session expired, ntfy reconnected). Changes made through `f10-auth` or the admin socket go
/// out at once.
pub const EVENT_CHECK: Duration = Duration::from_secs(1);

impl Gateway {
    /// One `f10-auth` message from peer `id`. Only session peers carry channels (pairing peers
    /// never open one, r5 P5); every request re-reads the caller's session from the store.
    pub fn auth_message(&mut self, id: u32, binary: bool, data: &[u8], now: Instant) {
        let Some(PeerKind::Session { session_id }) = self
            .peers
            .get(&id)
            .filter(|e| e.guest.is_none())
            .map(|e| &e.kind)
        else {
            return;
        };
        let session_id = session_id.clone();
        let incoming = self.auth.entry(id).or_default().parse(binary, data);
        let (rid, op, args) = match incoming {
            Incoming::Close => {
                log(format!(
                    "peer {id}: unreadable f10-auth message; closing it"
                ));
                self.close_auth(id, now);
                return;
            }
            Incoming::Reply(text) => {
                self.auth_send(id, &text, now);
                return;
            }
            Incoming::Request { id: rid, op, args } => (rid, op, args),
        };
        let wall = now_ms();
        let connected = connected_sessions(self);
        let takes_guests = self.takes_guests();
        let Some(state) = self.state.as_mut() else {
            let error = AuthError::new(ErrorCode::Unavailable);
            self.auth_send(id, &auth_channel::error(rid, &error), now);
            return;
        };
        let mut ctx = Ctx {
            state,
            policy: &self.policy,
            now_ms: wall,
            connected: &|s: &str| connected.iter().any(|c| c == s),
            takes_guests,
        };
        let result = auth_ops::dispatch(&session_id, &op, args.as_ref(), &mut ctx);
        let outcome = match result {
            Ok(outcome) => outcome,
            Err(error) => {
                self.auth_send(id, &auth_channel::error(rid, &error), now);
                // Revoked or expired while the channel was open: it closes with its peer.
                if self
                    .state
                    .as_ref()
                    .is_some_and(|s| s.live_device(&session_id, wall).is_none())
                {
                    self.close_peer(id, now);
                }
                return;
            }
        };
        let Outcome {
            reply,
            changed,
            revoked,
            revoke_others: _,
            created_link,
        } = outcome;
        if auth_ops::writes(&op) && !self.persist(changed) {
            if let Some(link) = created_link {
                self.withdraw_link(&link);
            }
            let error = AuthError::new(ErrorCode::StateUnsaved);
            self.auth_send(id, &auth_channel::error(rid, &error), now);
            self.apply(changed, &revoked, now);
            return;
        }
        match reply {
            Reply::Result(result) => self.auth_send(id, &auth_channel::ok(rid, &result), now),
            Reply::SubscribeAccess(snapshot) => {
                if let Some(channel) = self.auth.get_mut(&id) {
                    channel.subscribe(Kind::Access, &snapshot);
                }
                self.auth_send(id, &auth_channel::ok(rid, &snapshot), now);
            }
            Reply::SubscribeStatus => {
                let status = self.status_value();
                if let Some(channel) = self.auth.get_mut(&id) {
                    channel.subscribe(Kind::Status, &status);
                }
                self.auth_send(id, &auth_channel::ok(rid, &status), now);
            }
            Reply::SettingsTest => self.settings_test(id, rid, now),
        }
        // After the save and the reply: a revoke may close the caller's own peer.
        self.apply(changed, &revoked, now);
    }

    /// Closes revoked sessions (store already marked), resyncs ntfy (a new link's mailbox, new
    /// settings), and pushes events; also for a change that could not be saved.
    pub(super) fn apply(&mut self, changed: bool, revoked: &[String], now: Instant) {
        if changed {
            self.close_sessions(revoked, now);
            self.settings_changed();
        }
        self.auth_events(now);
    }

    fn auth_send(&mut self, id: u32, text: &str, now: Instant) {
        let Some(entry) = self.peers.get_mut(&id) else {
            return;
        };
        // Our messages are small; a full queue means the client stopped reading.
        if let Err(error) = entry.peer.send(Chan::Auth, false, text.as_bytes(), now)
            && error != crate::peers::SendError::NotOpen
        {
            entry.peer.close_channel(Chan::Auth, now);
        }
        self.drive(id, now);
    }

    fn close_auth(&mut self, id: u32, now: Instant) {
        self.auth.remove(&id);
        if let Some(entry) = self.peers.get_mut(&id) {
            entry.peer.close_channel(Chan::Auth, now);
        }
        self.drive(id, now);
    }

    /// `settings.test`: one run at a time, on its own thread (five to seven ntfy requests).
    fn settings_test(&mut self, id: u32, rid: u64, now: Instant) {
        let config = self.state.as_ref().and_then(|state| {
            let s = state.settings();
            (!s.ntfy_url.is_empty() && !s.topic_prefix.is_empty()).then(|| {
                (
                    crate::signaling::ntfy::Ntfy::new(&s.ntfy_url, &s.ntfy_token),
                    s.topic_prefix.clone(),
                )
            })
        });
        let Some((ntfy, prefix)) = config else {
            let error = AuthError {
                code: ErrorCode::Unavailable,
                detail: Some("set the ntfy URL and topic prefix first".into()),
            };
            self.auth_send(id, &auth_channel::error(rid, &error), now);
            return;
        };
        if self.probe.is_some() {
            let error = AuthError::new(ErrorCode::Busy);
            self.auth_send(id, &auth_channel::error(rid, &error), now);
            return;
        }
        let live = self.ntfy.config.as_ref() == Some(&ntfy)
            && self.ntfy.status == Subscription::Live
            && !self.ntfy.open_topics.is_empty();
        let (tx, wake) = (self.tx.clone(), self.wake.clone());
        let spawned = std::thread::Builder::new()
            .name("ntfy-test".into())
            .spawn(move || {
                let result = auth_probe::run(&ntfy, &prefix, live);
                if result.as_ref().is_ok_and(auth_probe::takes_replies) {
                    let _ = tx.send(Msg::Published {
                        to: ntfy,
                        result: Ok(()),
                    });
                }
                let _ = tx.send(Msg::Probe {
                    peer: id,
                    id: rid,
                    result,
                });
                wake.wake();
            });
        match spawned {
            Ok(_) => self.probe = Some(id),
            Err(_) => {
                let error = AuthError::new(ErrorCode::Unavailable);
                self.auth_send(id, &auth_channel::error(rid, &error), now);
            }
        }
    }

    pub(super) fn probe_done(
        &mut self,
        peer: u32,
        rid: u64,
        result: Result<Value, ProbeError>,
        now: Instant,
    ) {
        self.probe = None;
        let text = match result {
            Ok(result) => auth_channel::ok(rid, &result),
            Err(ProbeError::RateLimited) => auth_channel::error(
                rid,
                &AuthError {
                    code: ErrorCode::Unavailable,
                    detail: Some("rate_limited".into()),
                },
            ),
            Err(ProbeError::Random) => {
                auth_channel::error(rid, &AuthError::new(ErrorCode::Unavailable))
            }
        };
        self.auth_send(peer, &text, now);
    }

    /// Sends `access` and `status` events to subscribed channels whose view changed.
    pub(super) fn auth_events(&mut self, now: Instant) {
        self.auth_check_at = now + EVENT_CHECK;
        if self.auth.is_empty() {
            return;
        }
        let wall = now_ms();
        let connected = connected_sessions(self);
        let takes_guests = self.takes_guests();
        let status = self
            .auth
            .values()
            .any(|c| c.subscribed(Kind::Status))
            .then(|| self.status_value());
        let mut sends = Vec::new();
        for (&id, channel) in &mut self.auth {
            if channel.subscribed(Kind::Access)
                && let (Some(state), Some(PeerKind::Session { session_id })) =
                    (self.state.as_mut(), self.peers.get(&id).map(|e| &e.kind))
            {
                let ctx = Ctx {
                    state,
                    policy: &self.policy,
                    now_ms: wall,
                    connected: &|s: &str| connected.iter().any(|c| c == s),
                    takes_guests,
                };
                let snapshot = auth_ops::access_snapshot(&ctx, Some(session_id));
                if let Some(event) = channel.event(Kind::Access, &snapshot) {
                    sends.push((id, event));
                }
            }
            if let Some(status) = &status
                && let Some(event) = channel.event(Kind::Status, status)
            {
                sends.push((id, event));
            }
        }
        for (id, text) in sends {
            self.auth_send(id, &text, now);
        }
    }

    pub(super) fn auth_tick(&mut self, now: Instant) {
        if now >= self.auth_check_at {
            self.auth_events(now);
        }
    }

    /// When [`Self::auth_tick`] has work.
    pub(super) fn auth_wake(&self) -> Option<Instant> {
        (!self.auth.is_empty()).then_some(self.auth_check_at)
    }

    /// `RtcGatewayStatus` (= `f10-gateway status --json`, `cli/json.rs`).
    pub fn status_json(&self) -> StatusJson {
        let status = self.status();
        let settings = self.state.as_ref().map(|s| s.settings());
        let enabled = settings.is_some_and(|s| s.remote_enabled) && self.policy.remote_clients;
        let configured = settings.is_some_and(|s| s.remote_ready());
        let failure = self.ntfy.failure();
        let subscription = match &self.ntfy.status {
            _ if failure.is_some() => "retrying",
            Subscription::Off => "off",
            Subscription::Connecting => "connecting",
            _ => "live",
        };
        let last_failure = failure.map(|failure| LastFailure {
            category: failure.category.as_str().to_owned(),
            http_status: failure.status,
        });
        // Codes only: the details (which record was dropped) are in the log.
        let mut warnings: Vec<String> = Vec::new();
        for warning in status.warnings {
            let code = warning.split(':').next().unwrap_or("").trim().to_owned();
            if !code.is_empty() && !warnings.contains(&code) {
                warnings.push(code);
            }
        }
        StatusJson {
            enabled,
            configured,
            subscription: subscription.into(),
            last_failure,
            mailboxes: if self.ntfy.status == Subscription::Off {
                0
            } else {
                self.ntfy.topics.len() as u32
            },
            live_channels: self.peers.values().filter(|e| e.attached).count() as u32,
            fence: status.fence,
            warnings,
            webhooks: Some(self.webhooks_json()),
            gateway_version: self.update.updates.version(),
        }
    }

    fn status_value(&self) -> Value {
        serde_json::to_value(self.status_json()).unwrap_or(Value::Null)
    }

    /// An admin connection is ready.
    pub(super) fn admin_ready(&mut self, fd: RawFd, now: Instant) {
        let Some(admin) = self.admin.as_mut() else {
            return;
        };
        let requests = admin.ready(fd, now);
        self.admin_answer(requests, now);
    }

    pub(super) fn admin_answer(&mut self, requests: Vec<(RawFd, Value)>, now: Instant) {
        for (conn, request) in requests {
            let response = self.admin_request(&request, now);
            if let Some(admin) = self.admin.as_mut() {
                admin.respond(conn, &response);
            }
        }
    }

    fn admin_request(&mut self, request: &Value, now: Instant) -> Value {
        let status = self.status_json();
        let connected = connected_sessions(self);
        let mut outcome = crate::admin::dispatch(
            request,
            self.state.as_mut(),
            &self.policy,
            now_ms(),
            &|s: &str| connected.iter().any(|c| c == s),
            status,
        );
        if outcome.changed {
            let op = request["op"].as_str().unwrap_or("");
            log(format!("admin socket: {op}"));
        }
        if outcome.writes && !self.persist(outcome.changed) {
            if let Some(link) = &outcome.created_link {
                self.withdraw_link(link);
            }
            let error = self.unsaved.as_ref().map_or("", |u| u.error.as_str());
            outcome.response = crate::admin::not_saved(outcome.created_link.is_some(), error);
        }
        self.apply(outcome.changed, &outcome.revoked, now);
        outcome.response
    }
}

/// `state_reset` shows until a non-desktop device pairs after the reset (the fix the warning asks
/// for). A guest is no device, and a desktop's own re-bootstrap doesn't count: the phones it lost
/// would stay unexplained.
pub(super) fn state_reset_pending(
    state: Option<&State>,
    startup: Option<u64>,
    now_ms: u64,
) -> bool {
    let reset_at = state.map_or(startup, |s| s.data.reset_at);
    reset_at.is_some_and(|at| {
        !state.is_some_and(|s| {
            s.live_devices(now_ms).any(|d| {
                d.created_at >= at && !matches!(d.subject, Subject::Desktop | Subject::Guest)
            })
        })
    })
}

/// Sessions with an attached peer now.
fn connected_sessions(gateway: &Gateway) -> Vec<String> {
    gateway
        .peers
        .values()
        .filter(|e| e.attached)
        .filter_map(|e| match &e.kind {
            PeerKind::Session { session_id } => Some(session_id.clone()),
            PeerKind::Pairing { .. } => None,
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::state_reset_pending;
    use crate::store::Subject;
    use crate::store::tests::{NOW, paired, state};

    /// S6 review F6: only a non-desktop device paired after the reset clears the warning.
    #[test]
    fn state_reset_clears_on_a_remote_pairing_only() {
        assert!(!state_reset_pending(None, None, NOW));
        assert!(state_reset_pending(None, Some(NOW), NOW));
        let mut state = state();
        state.data.reset_at = Some(NOW);
        assert!(state_reset_pending(Some(&state), None, NOW));
        paired(&mut state, Subject::Desktop, &["access:write"]);
        assert!(
            state_reset_pending(Some(&state), None, NOW),
            "the desktop's re-bootstrap"
        );
        paired(&mut state, Subject::Device, &["orchestration:read"]);
        assert!(!state_reset_pending(Some(&state), None, NOW));
        // Devices paired before the reset don't count.
        state.data.reset_at = Some(NOW + 1);
        assert!(state_reset_pending(Some(&state), None, NOW));
    }
}
