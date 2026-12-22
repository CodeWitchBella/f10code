//! Whose delivery goes on to Node. A path Node took a delivery on holds a valid token, so its
//! sender is no stranger and gets a budget and places of its own; everyone else shares small ones.
//! What a sender can learn from the difference is what a delivery with that token shows anyway.

use std::collections::VecDeque;
use std::hash::{BuildHasher, RandomState};
use std::time::Instant;

/// Each is one hook's current path, so only a holder of many tokens gets near this.
const MAX_KNOWN: usize = 1024;
const SIZE_UNIT: usize = 64 * 1024;

struct Budget {
    burst: f64,
    per_second: f64,
    left: f64,
    at: Instant,
}

impl Budget {
    fn new(burst: f64, per_second: f64, now: Instant) -> Self {
        Self {
            burst,
            per_second,
            left: burst,
            at: now,
        }
    }

    fn take(&mut self, cost: f64, now: Instant) -> bool {
        let gained = now.saturating_duration_since(self.at).as_secs_f64() * self.per_second;
        self.left = (self.left + gained).min(self.burst);
        self.at = now;
        let ok = self.left >= cost;
        if ok {
            self.left -= cost;
        }
        ok
    }
}

pub struct Admission {
    /// Keyed at random for each listener, so nobody outside can aim for a collision. No path is kept.
    hasher: RandomState,
    /// Least recently used first.
    known: VecDeque<u64>,
    known_budget: Budget,
    stranger_budget: Budget,
}

impl Admission {
    pub fn new(now: Instant) -> Self {
        Self {
            hasher: RandomState::new(),
            known: VecDeque::new(),
            known_budget: Budget::new(100.0, 10.0, now),
            stranger_budget: Budget::new(20.0, 10.0, now),
        }
    }

    pub fn key(&self, path: &str) -> u64 {
        self.hasher.hash_one(path)
    }

    pub fn knows(&self, key: u64) -> bool {
        self.known.contains(&key)
    }

    /// Whether a request with `body` bytes may go on. A known sender pays for size too. A stranger
    /// pays the same for any size, or cheap requests would keep out a hook's first large delivery.
    pub fn take(&mut self, known: bool, body: usize, now: Instant) -> bool {
        if known {
            let cost = 1.0 + (body / SIZE_UNIT) as f64;
            self.known_budget.take(cost, now)
        } else {
            self.stranger_budget.take(1.0, now)
        }
    }

    /// Learns from Node's answer. Node checks the token before all but three of its answers: 404,
    /// the policy's 403 and errors of its own. A stranger can cause those, so they teach nothing,
    /// and a 404 means that the hook or its token is gone.
    pub fn learn(&mut self, key: u64, status: u16) {
        if status == 403 || status >= 500 {
            return;
        }
        self.known.retain(|&known| known != key);
        if status == 404 {
            return;
        }
        if self.known.len() == MAX_KNOWN {
            self.known.pop_front();
        }
        self.known.push_back(key);
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::*;

    #[test]
    fn budgets_are_separate_and_refill() {
        let start = Instant::now();
        let mut admission = Admission::new(start);
        let count = |admission: &mut Admission, known, body, now| {
            (0..1000)
                .take_while(|_| admission.take(known, body, now))
                .count()
        };
        // A stranger's requests cost the same at any size, and leave the known budget alone.
        assert_eq!(count(&mut admission, false, 1 << 20, start), 20);
        assert_eq!(count(&mut admission, true, 0, start), 100);
        let later = start + Duration::from_secs(1);
        assert_eq!(count(&mut admission, false, 0, later), 10);
        // Ten a second, but a 1 MiB body costs seventeen.
        assert!(!admission.take(true, 1 << 20, later));
        assert_eq!(count(&mut admission, true, 9 * SIZE_UNIT, later), 1);
    }

    #[test]
    fn only_a_valid_token_makes_a_path_known() {
        let mut admission = Admission::new(Instant::now());
        let (hook, other) = (
            admission.key("/api/hooks/a/t"),
            admission.key("/api/hooks/a/u"),
        );
        for status in [404, 403, 500, 502, 503, 504] {
            admission.learn(hook, status);
            assert!(!admission.knows(hook), "{status}");
        }
        for status in [202, 400, 401, 409, 410, 429] {
            admission.learn(hook, status);
            assert!(admission.knows(hook) && !admission.knows(other), "{status}");
            admission.learn(hook, 503);
            assert!(admission.knows(hook));
            admission.learn(hook, 404);
            assert!(!admission.knows(hook));
        }
        // At the bound the least recently used one goes.
        admission.learn(hook, 202);
        admission.learn(other, 202);
        admission.learn(hook, 202);
        for i in 0..MAX_KNOWN - 1 {
            admission.learn(admission.key(&i.to_string()), 202);
        }
        assert!(admission.knows(hook) && !admission.knows(other));
        assert_eq!(admission.known.len(), MAX_KNOWN);
    }
}
