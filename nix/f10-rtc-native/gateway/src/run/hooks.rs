//! The run loop's side of webhooks: when the listener runs, and each delivery's channel to Node.

use std::collections::HashMap;
use std::io;
use std::time::{Duration, Instant};

use super::event_loop::{Gateway, Msg};
use super::link::{self, HooksAddress, Open, ToNode};
use super::output::log;
use crate::cli::json::WebhooksJson;
use crate::hooks::TEST_DIE_ENV;
use crate::hooks::admission::Admission;
use crate::hooks::listener::{ANSWER_TIMEOUT, Answer, Delivery, Listener, PLACES};
use crate::hooks::proxy::{self, Pending};

/// Hook channels belong to no peer; peers count from 1.
const NO_PEER: u32 = 0;
/// A listener that died twice within this waits for the next minute's retry.
const RESTART_ONCE_IN: Duration = Duration::from_secs(60);

#[derive(Default)]
pub(super) struct Hooks {
    listener: Option<Listener>,
    /// What the last listener knew of its senders.
    memory: Option<Admission>,
    /// Why the listener couldn't start, retried once a minute.
    error: Option<&'static str>,
    /// When the listener's thread last died by itself.
    died: Option<Instant>,
    pending: HashMap<u32, Pending>,
    /// Channels whose request may still wait for Node to read it, answered or not.
    unread: Vec<u32>,
}

impl Hooks {
    pub fn next_wake(&self) -> Option<Instant> {
        self.pending.values().map(|p| p.deadline).min()
    }

    /// DATA for a hook channel; false when `chan` isn't one.
    pub fn receive(&mut self, chan: u32, binary: bool, data: &[u8]) -> bool {
        let pending = self.pending.get_mut(&chan);
        let known = pending.is_some();
        if let Some(pending) = pending {
            pending.receive(binary, data);
        }
        known
    }

    /// Node closed `chan`: its answer is complete. False when `chan` isn't a hook channel.
    pub fn closed(&mut self, chan: u32) -> bool {
        let Some(pending) = self.pending.remove(&chan) else {
            return false;
        };
        let ticket = pending.ticket;
        self.answer(ticket, pending.finish());
        true
    }

    /// The link is gone, and with it every answer.
    pub fn link_lost(&mut self) {
        self.unread.clear();
        for (_, pending) in std::mem::take(&mut self.pending) {
            self.answer(pending.ticket, Answer::error(503, "unavailable"));
        }
    }

    fn answer(&self, ticket: u64, answer: Answer) {
        if let Some(listener) = &self.listener {
            listener.answer(ticket, answer);
        }
    }
}

impl Gateway {
    /// Closes the port and every connection, and tells Node to stop working on their deliveries.
    pub(super) fn stop_hooks(&mut self) {
        if let Some(mut listener) = self.hooks.listener.take() {
            self.hooks.memory = listener.stop();
        }
        for (chan, _) in std::mem::take(&mut self.hooks.pending) {
            self.close_hook(chan);
        }
    }

    fn close_hook(&mut self, chan: u32) {
        if let Some(link) = self.link.as_mut() {
            link.state.closed(chan);
            link.send(&ToNode::Close { chan, reason: None });
        }
    }

    /// Replaces a listener whose thread died.
    pub(super) fn revive_hooks(&mut self, now: Instant) {
        let Some(why) = self.hooks.listener.as_ref().and_then(Listener::ended) else {
            return;
        };
        log(format!("webhooks: the listener died: {why}"));
        self.stop_hooks();
        let last = self.hooks.died.replace(now);
        if last.is_some_and(|at| now < at + RESTART_ONCE_IN) {
            self.hooks.error = Some("failed");
        } else {
            self.sync_hooks();
        }
    }

    /// Starts, moves or stops the listener to match the settings and the managed policy, and
    /// retries one that couldn't start (a LAN address that isn't up yet).
    pub(super) fn sync_hooks(&mut self) {
        let wanted = self
            .state
            .as_ref()
            .map(|s| s.settings().hooks_listen.clone())
            .filter(|listen| !listen.is_empty() && self.policy.webhook_tasks && !self.shutdown);
        let Some(listen) = wanted else {
            if self.hooks.listener.is_some() {
                log("webhooks: the listener is off");
            }
            self.stop_hooks();
            self.hooks.error = None;
            return;
        };
        if self
            .hooks
            .listener
            .as_ref()
            .is_some_and(|l| l.serves(&listen))
        {
            return;
        }
        self.stop_hooks();
        let (tx, wake) = (self.tx.clone(), self.wake.clone());
        let ended = self.wake.clone();
        let can_die = std::env::var_os(TEST_DIE_ENV).is_some();
        let started = Listener::start(
            &listen,
            &mut self.hooks.memory,
            move |delivery| {
                if cfg!(debug_assertions) && can_die && delivery.head.path.ends_with("/die") {
                    panic!("a test asked for this");
                }
                let sent = tx.try_send(Msg::Hook(delivery)).is_ok();
                wake.wake();
                sent
            },
            move || ended.wake(),
        );
        let error = match started {
            Ok(listener) => {
                log(format!("webhooks: listening on {listen}"));
                self.hooks.listener = Some(listener);
                None
            }
            Err(error) => Some(match error.kind() {
                io::ErrorKind::AddrInUse => "in_use",
                io::ErrorKind::AddrNotAvailable => "no_address",
                _ => "failed",
            }),
        };
        if error != self.hooks.error
            && let Some(error) = error
        {
            log(format!("webhooks: can't listen on {listen} ({error})"));
        }
        self.hooks.error = error;
    }

    pub(super) fn hook_delivery(&mut self, delivery: Delivery, now: Instant) {
        let ticket = delivery.ticket;
        let hooks = &mut self.hooks;
        let Some(link) = self.link.as_mut().filter(|l| l.state.ready()) else {
            hooks.answer(ticket, Answer::error(503, "unavailable"));
            return;
        };
        hooks.unread.retain(|&chan| link.queued(chan) > 0);
        if hooks.unread.len() >= PLACES {
            hooks.answer(ticket, Answer::error(503, "unavailable"));
            return;
        }
        let chan = link.state.issue();
        link.send(&ToNode::Open {
            chan,
            open: Open {
                peer: NO_PEER,
                kind: "hook".into(),
                query: None,
                identity: None,
            },
        });
        link.send(&ToNode::Data {
            chan,
            binary: false,
            data: proxy::head_json(&delivery).into_bytes(),
        });
        for part in delivery.body.chunks(link::MAX_DATA) {
            link.send(&ToNode::Data {
                chan,
                binary: true,
                data: part.to_vec(),
            });
        }
        hooks.unread.push(chan);
        hooks
            .pending
            .insert(chan, Pending::new(ticket, now + ANSWER_TIMEOUT));
    }

    /// Answers deliveries Node took too long over.
    pub(super) fn expire_hooks(&mut self, now: Instant) {
        let late: Vec<u32> = self
            .hooks
            .pending
            .iter()
            .filter(|(_, pending)| now >= pending.deadline)
            .map(|(&chan, _)| chan)
            .collect();
        for chan in late {
            if let Some(pending) = self.hooks.pending.remove(&chan) {
                self.hooks
                    .answer(pending.ticket, Answer::error(504, "no_answer"));
            }
            self.close_hook(chan);
        }
    }

    /// Where senders reach the hooks, while the port is open.
    pub(super) fn hooks_address(&self) -> Option<HooksAddress> {
        self.hooks.listener.as_ref()?;
        let settings = self.state.as_ref()?.settings();
        let public = !settings.hooks_public_url.is_empty();
        let url = if public {
            settings.hooks_public_url.trim_end_matches('/').to_owned()
        } else {
            format!("http://{}", settings.hooks_listen)
        };
        Some(HooksAddress { url, public })
    }

    pub(super) fn webhooks_json(&self) -> WebhooksJson {
        let saved = self
            .state
            .as_ref()
            .is_some_and(|s| !s.settings().hooks_listen.is_empty());
        let state = match (saved, self.hooks.error) {
            _ if !self.policy.webhook_tasks => "blocked",
            (_, Some(_)) => "failed",
            (true, None) => "listening",
            (false, None) => "off",
        };
        WebhooksJson {
            state: state.into(),
            error: self.hooks.error.map(str::to_owned),
        }
    }
}
