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
const DAY_MS: u64 = 24 * HOUR_MS;
const REPLIES_OVERALL: usize = 30;
const OVERALL_PERIOD_MS: u64 = HOUR_MS;

/// A revoked device's verified offer gets a "revoked" refusal so it stops dialing. Each costs an
/// ntfy publish from the budget live devices reconnect with: at most 3 per device in 24 h and 30
/// per hour overall, in memory. A guest's browser has the first cap only: its publishes come out of
/// [`GuestPublishBudget`], so removed guests can't use up what removed devices are told with.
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
            times.retain(|time| now_ms.saturating_sub(*time) < DAY_MS);
            !times.is_empty()
        });
    }

    /// Whether `device` could get a reply now, without spending one. Checked before the nonce is
    /// recorded, so a device past its cap adds nothing to the replay window.
    pub fn available(&mut self, device: &str, guest: bool, now_ms: u64) -> bool {
        self.prune(now_ms);
        self.per_device.get(device).map_or(0, Vec::len) < REPLIES_PER_DEVICE
            && (guest || self.overall.len() < REPLIES_OVERALL)
    }

    /// Spends one reply for `device`, or returns false when its or the overall cap is reached.
    pub fn take(&mut self, device: &str, guest: bool, now_ms: u64) -> bool {
        if !self.available(device, guest, now_ms) {
            return false;
        }
        self.per_device
            .entry(device.to_owned())
            .or_default()
            .push(now_ms);
        if !guest {
            self.overall.push(now_ms);
        }
        true
    }
}

/// A burst, then one each `every_ms`, and at most `per_day` in any 24 h.
struct Rate {
    burst: u64,
    every_ms: u64,
    per_day: usize,
}

/// Every answer or refusal to a guest is an ntfy publish from the budget devices reconnect with, and
/// a guest link is held by anyone it was passed on to. So guests get a part of the smallest limits
/// F10 documents for a computer without a token (docs/user/remote-access-encrypted.md and
/// docs/operations/08_f10-ntfy.md): 30 requests, then one every 10 s, and 500 messages a day.
const GUESTS: Rate = Rate {
    burst: 12,
    every_ms: 30_000,
    per_day: 200,
};
const GUEST_SHARE: Rate = Rate {
    burst: 10,
    every_ms: 60_000,
    per_day: 120,
};
/// One browser: it joins and connects at once, with two tries to spare, and can't keep the others
/// of its guest out.
const GUEST_BROWSER: Rate = Rate {
    burst: 4,
    every_ms: 120_000,
    per_day: 40,
};

#[derive(Default)]
struct Spent {
    /// When the whole burst is there again.
    whole_at: u64,
    /// In the last 24 h.
    times: Vec<u64>,
}

impl Spent {
    fn allows(&self, rate: &Rate, now_ms: u64) -> bool {
        self.whole_at.saturating_sub(now_ms) <= (rate.burst - 1) * rate.every_ms
            && self.times.iter().filter(|t| recent(**t, now_ms)).count() < rate.per_day
    }

    fn take(&mut self, rate: &Rate, now_ms: u64) {
        self.whole_at = self.whole_at.max(now_ms) + rate.every_ms;
        self.times.retain(|time| recent(*time, now_ms));
        self.times.push(now_ms);
    }

    fn is_over(&self, now_ms: u64) -> bool {
        !self.times.iter().any(|time| recent(*time, now_ms))
    }
}

fn recent(time: u64, now_ms: u64) -> bool {
    now_ms.saturating_sub(time) < DAY_MS
}

/// Whose publish it is. While a link is open its holder can make up keys, so only the share bounds
/// those; a browser that got in is told apart by its own.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GuestBrowser {
    pub share_id: String,
    pub kid: String,
}

/// What ntfy publishes guests may cause: answers and every refusal, `revoked` included. In memory.
#[derive(Default)]
pub struct GuestPublishBudget {
    overall: Spent,
    /// By share, each with its browsers by kid. A share is here only after a publish, so there are
    /// never more than [`GUESTS`] allows a day.
    shares: HashMap<String, (Spent, HashMap<String, Spent>)>,
}

impl GuestPublishBudget {
    /// Whether `browser` could be answered now, without spending. Checked before its nonce is
    /// recorded, so what is over the budget adds nothing to the replay window.
    pub fn available(&self, browser: &GuestBrowser, now_ms: u64) -> bool {
        let share = self.shares.get(&browser.share_id);
        self.overall.allows(&GUESTS, now_ms)
            && share.is_none_or(|(share, browsers)| {
                share.allows(&GUEST_SHARE, now_ms)
                    && browsers
                        .get(&browser.kid)
                        .is_none_or(|browser| browser.allows(&GUEST_BROWSER, now_ms))
            })
    }

    /// Spends one publish; called only for a frame that goes out.
    pub fn take(&mut self, browser: &GuestBrowser, now_ms: u64) {
        self.shares.retain(|_, (share, _)| !share.is_over(now_ms));
        self.overall.take(&GUESTS, now_ms);
        let (share, browsers) = self.shares.entry(browser.share_id.clone()).or_default();
        share.take(&GUEST_SHARE, now_ms);
        browsers
            .entry(browser.kid.clone())
            .or_default()
            .take(&GUEST_BROWSER, now_ms);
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
            assert!(budget.take("a", false, NOW));
        }
        assert!(!budget.take("a", false, NOW + 1));
        assert!(!budget.take("a", false, NOW + DAY_MS - 1));
        assert!(budget.take("a", false, NOW + DAY_MS));

        let mut budget = RevokedReplyBudget::default();
        for index in 0..30 {
            assert!(budget.take(&format!("d{index}"), false, NOW));
        }
        assert!(!budget.available("fresh", false, NOW + 1));
        // Removed guests are held to their own caps, and leave these alone.
        for _ in 0..3 {
            assert!(budget.take("guest", true, NOW + 1));
        }
        assert!(!budget.take("guest", true, NOW + 1));
        for index in 0..30 {
            assert!(budget.take(&format!("e{index}"), false, NOW + HOUR_MS));
        }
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
    }

    #[test]
    fn guests_get_a_part_of_the_smallest_ntfy_budget() {
        let mut budget = GuestPublishBudget::default();
        // How many of `tries` publishes `share`'s browser `kid` gets.
        let mut publishes = |share: &str, kid: &str, tries: usize, now| {
            let browser = GuestBrowser {
                share_id: share.into(),
                kid: kid.into(),
            };
            (0..tries)
                .filter(|_| {
                    let ok = budget.available(&browser, now);
                    if ok {
                        budget.take(&browser, now);
                    }
                    ok
                })
                .count()
        };
        // One browser leaves room for the others of its guest, one guest for the others.
        assert_eq!(publishes("a", "a1", 50, NOW), 4);
        assert_eq!(publishes("a", "a2", 50, NOW), 4);
        assert_eq!(publishes("a", "a3", 50, NOW), 2);
        assert_eq!(publishes("b", "b1", 50, NOW), 2);
        assert_eq!(publishes("c", "c1", 50, NOW + 29_999), 0);
        assert_eq!(publishes("c", "c1", 50, NOW + 30_000), 1);

        // A day of trying without pause, with new keys each time.
        let day = |shares: &[&str]| {
            let mut budget = GuestPublishBudget::default();
            let mut sent = 0;
            for step in 0..DAY_MS / 10_000 {
                let now = NOW + step * 10_000;
                for share in shares {
                    let browser = GuestBrowser {
                        share_id: (*share).into(),
                        kid: step.to_string(),
                    };
                    if budget.available(&browser, now) {
                        budget.take(&browser, now);
                        sent += 1;
                    }
                }
            }
            sent
        };
        assert_eq!(day(&["a"]), 120);
        assert_eq!(day(&["a", "b", "c"]), 200);
        // And no more than the day's share comes back with the next one.
        assert_eq!(publishes("a", "a1", 50, NOW + 2 * DAY_MS), 4);
    }
}
