//! Signaling caps (spec "Reconnecting", ported from Node's `RtcSignaling`): pending peers, peers
//! per session, and the "revoked" reply budget. The offer candidate re-rank (≤12 remote
//! candidates) lives with the SDP code in `peers::candidates`.

use std::collections::HashMap;

/// Peers being built at once (pairing and reconnect); more offers are dropped as busy.
pub const MAX_PENDING_PEERS: usize = 16;
/// Live peers per device session.
pub const MAX_PEERS_PER_SESSION: usize = 8;
/// Of [`MAX_PENDING_PEERS`], how many guests may hold: anyone with a guest link can ask for one, and
/// the rest stay for devices.
pub const MAX_PENDING_GUEST_PEERS: usize = 4;
/// Live peers per guest browser (its tabs, and one that a reload left behind).
pub const MAX_PEERS_PER_GUEST_SESSION: usize = 4;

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

/// Guest offers answered, per guest and over all of them, in [`GUEST_PERIOD_MS`]. Every browser of
/// a guest can join and connect once within it.
const GUEST_OFFERS_PER_SHARE: usize = 16;
const GUEST_OFFERS_OVERALL: usize = 32;
const GUEST_PERIOD_MS: u64 = 5 * 60 * 1000;

/// An answer or refusal is an ntfy publish from the budget devices reconnect with (by default 60
/// requests, then one every 5 s), and a guest link is held by anyone it was passed on to. So guests
/// together get about half of it, and one guest half of that. In memory.
#[derive(Default)]
pub struct GuestOfferBudget {
    /// When, and for which guest.
    taken: Vec<(u64, String)>,
}

impl GuestOfferBudget {
    /// Whether an offer for `share` could be answered now, without spending. Checked before its
    /// nonce is recorded, so what is over the budget adds nothing to the replay window.
    pub fn available(&mut self, share: &str, now_ms: u64) -> bool {
        self.taken
            .retain(|(time, _)| now_ms.saturating_sub(*time) < GUEST_PERIOD_MS);
        self.taken.len() < GUEST_OFFERS_OVERALL
            && self.taken.iter().filter(|(_, s)| s == share).count() < GUEST_OFFERS_PER_SHARE
    }

    /// Spends one answer. A replayed offer must not get here: it would cost the guest its budget.
    pub fn take(&mut self, share: &str, now_ms: u64) {
        self.taken.push((now_ms, share.to_owned()));
    }
}

/// Counts peers being built and live peers per session; a reservation is released by its owner.
#[derive(Default)]
pub struct PeerSlots {
    /// Guests' included.
    pending: usize,
    pending_guests: usize,
    per_session: HashMap<String, usize>,
}

fn peers_per_session(guest: bool) -> usize {
    if guest {
        MAX_PEERS_PER_GUEST_SESSION
    } else {
        MAX_PEERS_PER_SESSION
    }
}

impl PeerSlots {
    /// A slot for a peer being built, or `false` (drop the offer as busy).
    pub fn reserve_pending(&mut self, session: Option<&str>, guest: bool) -> bool {
        if self.pending >= MAX_PENDING_PEERS
            || (guest && self.pending_guests >= MAX_PENDING_GUEST_PEERS)
            || session.is_some_and(|s| self.live(s) >= peers_per_session(guest))
        {
            return false;
        }
        self.pending += 1;
        self.pending_guests += usize::from(guest);
        true
    }

    /// `guest` as it was reserved.
    pub fn release_pending(&mut self, guest: bool) {
        self.pending = self.pending.saturating_sub(1);
        self.pending_guests = self.pending_guests.saturating_sub(usize::from(guest));
    }

    /// A built peer joins its session; `false` when the session filled up meanwhile.
    pub fn attach(&mut self, session: &str, guest: bool) -> bool {
        let count = self.per_session.entry(session.to_owned()).or_insert(0);
        if *count >= peers_per_session(guest) {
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
            assert!(slots.reserve_pending(None, false));
        }
        assert!(!slots.reserve_pending(None, false));
        slots.release_pending(false);
        assert!(slots.reserve_pending(Some("s"), false));
        for _ in 0..MAX_PEERS_PER_SESSION {
            assert!(slots.attach("s", false));
        }
        assert!(!slots.attach("s", false));
        slots.release_pending(false);
        assert!(!slots.reserve_pending(Some("s"), false));
        slots.detach("s");
        assert!(slots.reserve_pending(Some("s"), false));
    }

    /// Whoever holds guest links can fill what guests get, never what devices need.
    #[test]
    fn guests_leave_room_for_devices() {
        let mut slots = PeerSlots::default();
        for _ in 0..MAX_PENDING_GUEST_PEERS {
            assert!(slots.reserve_pending(None, true));
        }
        assert!(!slots.reserve_pending(None, true));
        for _ in MAX_PENDING_GUEST_PEERS..MAX_PENDING_PEERS {
            assert!(slots.reserve_pending(None, false));
        }
        slots.release_pending(false);
        assert!(!slots.reserve_pending(None, true));
        slots.release_pending(true);
        assert!(slots.reserve_pending(None, true));
        for _ in 0..MAX_PEERS_PER_GUEST_SESSION {
            assert!(slots.attach("g", true));
        }
        assert!(!slots.attach("g", true));

        let mut offers = GuestOfferBudget::default();
        let mut answered = |share: &str, now| {
            let ok = offers.available(share, now);
            if ok {
                offers.take(share, now);
            }
            ok
        };
        for _ in 0..GUEST_OFFERS_PER_SHARE {
            assert!(answered("a", NOW));
        }
        assert!(!answered("a", NOW + GUEST_PERIOD_MS - 1));
        // More guests don't add up past the overall cap.
        let others = (0..GUEST_OFFERS_OVERALL)
            .filter(|i| answered(&format!("s{i}"), NOW))
            .count();
        assert_eq!(others, GUEST_OFFERS_OVERALL - GUEST_OFFERS_PER_SHARE);
        assert!(answered("a", NOW + GUEST_PERIOD_MS));
    }
}
