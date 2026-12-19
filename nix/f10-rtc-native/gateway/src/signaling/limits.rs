//! Signaling caps (spec "Reconnecting", ported from Node's `RtcSignaling`): pending peers, peers
//! per session, and the "revoked" reply budget. The offer candidate re-rank (≤12 remote
//! candidates) lives with the SDP code in `peers::candidates`.

use std::collections::HashMap;

/// Peers being built at once (pairing and reconnect); more offers are dropped as busy.
pub const MAX_PENDING_PEERS: usize = 16;
/// Live peers per device session.
pub const MAX_PEERS_PER_SESSION: usize = 8;

const HOUR_MS: u64 = 60 * 60 * 1000;
const REPLIES_PER_DEVICE: usize = 3;
const DEVICE_PERIOD_MS: u64 = 24 * HOUR_MS;
const REPLIES_OVERALL: usize = 30;
const OVERALL_PERIOD_MS: u64 = HOUR_MS;

/// A revoked device's verified offer gets a "revoked" refusal so it stops dialing. Each costs an
/// ntfy publish from the budget live devices reconnect with: at most 3 per device in 24 h and 30
/// per hour overall, in memory.
#[derive(Default)]
pub struct RevokedReplyBudget {
    per_device: HashMap<String, Vec<u64>>,
    overall: Vec<u64>,
}

impl RevokedReplyBudget {
    fn prune(&mut self, now_ms: u64) {
        self.overall
            .retain(|time| now_ms.saturating_sub(*time) < OVERALL_PERIOD_MS);
        self.per_device.retain(|_, times| {
            times.retain(|time| now_ms.saturating_sub(*time) < DEVICE_PERIOD_MS);
            !times.is_empty()
        });
    }

    /// Whether `device` could get a reply now, without spending one. Checked before the nonce is
    /// recorded, so a device past its cap adds nothing to the replay window.
    pub fn available(&mut self, device: &str, now_ms: u64) -> bool {
        self.prune(now_ms);
        self.per_device.get(device).map_or(0, Vec::len) < REPLIES_PER_DEVICE
            && self.overall.len() < REPLIES_OVERALL
    }

    /// Spends one reply for `device`, or returns false when its or the overall cap is reached.
    pub fn take(&mut self, device: &str, now_ms: u64) -> bool {
        if !self.available(device, now_ms) {
            return false;
        }
        self.per_device
            .entry(device.to_owned())
            .or_default()
            .push(now_ms);
        self.overall.push(now_ms);
        true
    }
}

/// Counts peers being built and live peers per session; a reservation is released by its owner.
#[derive(Default)]
pub struct PeerSlots {
    pending: usize,
    per_session: HashMap<String, usize>,
}

impl PeerSlots {
    /// A slot for a peer being built, or `false` (drop the offer as busy).
    pub fn reserve_pending(&mut self, session: Option<&str>) -> bool {
        if self.pending >= MAX_PENDING_PEERS
            || session.is_some_and(|s| self.live(s) >= MAX_PEERS_PER_SESSION)
        {
            return false;
        }
        self.pending += 1;
        true
    }

    pub fn release_pending(&mut self) {
        self.pending = self.pending.saturating_sub(1);
    }

    /// A built peer joins its session; `false` when the session filled up meanwhile.
    pub fn attach(&mut self, session: &str) -> bool {
        let count = self.per_session.entry(session.to_owned()).or_insert(0);
        if *count >= MAX_PEERS_PER_SESSION {
            return false;
        }
        *count += 1;
        true
    }

    pub fn detach(&mut self, session: &str) {
        if let Some(count) = self.per_session.get_mut(session) {
            *count -= 1;
            if *count == 0 {
                self.per_session.remove(session);
            }
        }
    }

    pub fn live(&self, session: &str) -> usize {
        self.per_session.get(session).copied().unwrap_or(0)
    }

    pub fn pending(&self) -> usize {
        self.pending
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: u64 = 1_800_000_000_000;

    #[test]
    fn revoked_replies_per_device_and_overall() {
        let mut budget = RevokedReplyBudget::default();
        for _ in 0..3 {
            assert!(budget.take("a", NOW));
        }
        assert!(!budget.take("a", NOW + 1));
        assert!(!budget.take("a", NOW + DEVICE_PERIOD_MS - 1));
        assert!(budget.take("a", NOW + DEVICE_PERIOD_MS));

        let mut budget = RevokedReplyBudget::default();
        for index in 0..30 {
            assert!(budget.take(&format!("d{index}"), NOW));
        }
        assert!(!budget.available("fresh", NOW + 1));
        assert!(budget.take("fresh", NOW + HOUR_MS));
    }

    #[test]
    fn peer_slots() {
        let mut slots = PeerSlots::default();
        for _ in 0..MAX_PENDING_PEERS {
            assert!(slots.reserve_pending(None));
        }
        assert!(!slots.reserve_pending(None));
        slots.release_pending();
        assert!(slots.reserve_pending(Some("s")));
        for _ in 0..MAX_PEERS_PER_SESSION {
            assert!(slots.attach("s"));
        }
        assert!(!slots.attach("s"));
        slots.release_pending();
        assert!(!slots.reserve_pending(Some("s")));
        slots.detach("s");
        assert!(slots.reserve_pending(Some("s")));
    }
}
