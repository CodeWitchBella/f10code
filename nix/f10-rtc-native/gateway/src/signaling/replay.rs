//! The replay window: remembers nonces until their message would be stale anyway. In memory by
//! decision (a restart reopens the 60 s window). When full it refuses rather than evicting, since
//! evicting would reopen a replay; each signer (`kid`) gets at most `per_kid` of it, so one paired
//! or revoked device can't fill it for the others. Port of `makeReplayWindow` in protocol.ts.

use std::collections::{HashMap, VecDeque};

use super::checks::MAX_SKEW_MS;
use super::frames::Reason;

pub const CAPACITY: usize = 10_000;
pub const PER_KID: usize = 64;

struct Entry {
    seq: u64,
    expires_at: u64,
    kid: String,
}

pub struct ReplayWindow {
    capacity: usize,
    per_kid: usize,
    seen: HashMap<String, Entry>,
    /// Insertion order; entries whose `seq` no longer matches `seen` were forgotten.
    order: VecDeque<(u64, String)>,
    count_by_kid: HashMap<String, usize>,
    next_seq: u64,
}

impl Default for ReplayWindow {
    fn default() -> Self {
        Self::new(CAPACITY, PER_KID)
    }
}

impl ReplayWindow {
    pub fn new(capacity: usize, per_kid: usize) -> Self {
        Self {
            capacity,
            per_kid,
            seen: HashMap::new(),
            order: VecDeque::new(),
            count_by_kid: HashMap::new(),
            next_seq: 0,
        }
    }

    pub fn len(&self) -> usize {
        self.seen.len()
    }

    pub fn is_empty(&self) -> bool {
        self.seen.is_empty()
    }

    fn forget(&mut self, nonce: &str) {
        let Some(entry) = self.seen.remove(nonce) else {
            return;
        };
        if let Some(count) = self.count_by_kid.get_mut(&entry.kid) {
            *count -= 1;
            if *count == 0 {
                self.count_by_kid.remove(&entry.kid);
            }
        }
    }

    /// Expiries aren't monotonic (iat may lead now), so an entry can outlive its expiry by up to
    /// the skew until those ahead of it expire: that only refuses sooner.
    fn prune(&mut self, now_ms: u64) {
        while let Some((seq, nonce)) = self.order.front() {
            match self.seen.get(nonce) {
                Some(entry) if entry.seq == *seq => {
                    if entry.expires_at >= now_ms {
                        return;
                    }
                    let nonce = nonce.clone();
                    self.forget(&nonce);
                }
                _ => {}
            }
            self.order.pop_front();
        }
    }

    /// Records the nonce of a message that passed the open checks, or refuses a replay.
    pub fn accept(&mut self, kid: &str, nonce: &str, iat: u64, now_ms: u64) -> Result<(), Reason> {
        if self
            .seen
            .get(nonce)
            .is_some_and(|entry| entry.expires_at >= now_ms)
        {
            return Err(Reason::Replay);
        }
        self.prune(now_ms);
        self.forget(nonce);
        let mine = self.count_by_kid.get(kid).copied().unwrap_or(0);
        if self.seen.len() >= self.capacity || mine >= self.per_kid {
            return Err(Reason::ReplayWindowFull);
        }
        let seq = self.next_seq;
        self.next_seq += 1;
        self.seen.insert(
            nonce.to_owned(),
            Entry {
                seq,
                expires_at: now_ms.max(iat) + MAX_SKEW_MS,
                kid: kid.to_owned(),
            },
        );
        self.order.push_back((seq, nonce.to_owned()));
        *self.count_by_kid.entry(kid.to_owned()).or_insert(0) += 1;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: u64 = 1_800_000_000_000;

    #[test]
    fn refuses_replays_until_stale() {
        let mut window = ReplayWindow::default();
        window.accept("a", "n1", NOW, NOW).unwrap();
        assert_eq!(window.accept("a", "n1", NOW, NOW + 1), Err(Reason::Replay));
        assert_eq!(
            window.accept("b", "n1", NOW, NOW + 60_000),
            Err(Reason::Replay)
        );
        // Past its expiry the nonce is forgotten (the open check refuses it as stale anyway).
        window.accept("a", "n1", NOW, NOW + 60_001).unwrap();
        assert_eq!(window.len(), 1);
    }

    #[test]
    fn full_window_refuses_instead_of_evicting() {
        let mut window = ReplayWindow::new(3, 64);
        for nonce in ["n1", "n2", "n3"] {
            window.accept(nonce, nonce, NOW, NOW).unwrap();
        }
        assert_eq!(
            window.accept("x", "n4", NOW, NOW),
            Err(Reason::ReplayWindowFull)
        );
        assert_eq!(window.accept("n1", "n1", NOW, NOW), Err(Reason::Replay));
        window.accept("x", "n4", NOW, NOW + 60_001).unwrap();
        assert_eq!(window.len(), 1);
    }

    #[test]
    fn full_default_window() {
        let mut window = ReplayWindow::default();
        for index in 0..CAPACITY {
            window
                .accept(
                    &format!("kid{}", index / PER_KID),
                    &format!("n{index}"),
                    NOW,
                    NOW,
                )
                .unwrap();
        }
        assert_eq!(
            window.accept("fresh", "one more", NOW, NOW),
            Err(Reason::ReplayWindowFull)
        );
    }

    #[test]
    fn per_kid_share() {
        let mut window = ReplayWindow::new(100, 2);
        window.accept("a", "n1", NOW, NOW).unwrap();
        window.accept("a", "n2", NOW, NOW).unwrap();
        assert_eq!(
            window.accept("a", "n3", NOW, NOW),
            Err(Reason::ReplayWindowFull)
        );
        window.accept("b", "n3", NOW, NOW).unwrap();
    }

    #[test]
    fn future_iat_extends_expiry() {
        let mut window = ReplayWindow::default();
        window.accept("a", "n1", NOW + 50_000, NOW).unwrap();
        assert_eq!(
            window.accept("a", "n1", NOW, NOW + 100_000),
            Err(Reason::Replay)
        );
    }
}
