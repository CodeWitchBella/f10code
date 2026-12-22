//! Whose delivery goes on to Node. A path Node took a delivery on holds a valid token, so its
//! senders are no strangers and it gets a budget of its own; everyone else shares a small one.
//! What a sender can learn from the difference is what a delivery with that token shows anyway.

use std::collections::VecDeque;
use std::hash::{BuildHasher, RandomState};
use std::time::{Duration, Instant};

/// Each is one hook's current path, so only a holder of many tokens gets near this.
const MAX_KNOWN: usize = 1024;
const SIZE_UNIT: usize = 64 * 1024;
/// How many new requests of strangers go on each second once their burst is used up.
pub const STRANGERS_PER_SECOND: u32 = 10;
const LOG_ONCE_IN: Duration = Duration::from_secs(60);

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

struct Known {
    key: u64,
    budget: Budget,
    logged: Option<Instant>,
}

pub struct Admission {
    /// Keyed at random, so nobody outside can aim for a collision. No path is kept.
    hasher: RandomState,
    /// Least recently used first.
    known: VecDeque<Known>,
    strangers: Budget,
}

impl Admission {
    pub fn new(now: Instant) -> Self {
        Self {
            hasher: RandomState::new(),
            known: VecDeque::new(),
            strangers: Budget::new(20.0, f64::from(STRANGERS_PER_SECOND), now),
        }
    }

    pub fn key(&self, path: &str) -> u64 {
        self.hasher.hash_one(path)
    }

    pub fn knows(&self, key: u64) -> bool {
        self.known.iter().any(|known| known.key == key)
    }

    /// Whether a request with `body` bytes may go on. A known sender pays for size too. A stranger
    /// pays the same for any size, or cheap requests would keep out a hook's first large delivery.
    pub fn take(&mut self, key: u64, body: usize, now: Instant) -> bool {
        match self.known.iter_mut().find(|known| known.key == key) {
            Some(known) => known.budget.take(1.0 + (body / SIZE_UNIT) as f64, now),
            None => self.strangers.take(1.0, now),
        }
    }

    /// Learns from Node's answer. Only the statuses Node sends after it has checked the token make
    /// a path known; a 404 means that the hook or its token is gone.
    pub fn learn(&mut self, key: u64, status: u16, now: Instant) {
        if !matches!(status, 202 | 400 | 401 | 404 | 409 | 410 | 429) {
            return;
        }
        let at = self.known.iter().position(|known| known.key == key);
        let known = at.and_then(|at| self.known.remove(at));
        if status == 404 {
            return;
        }
        if self.known.len() == MAX_KNOWN {
            self.known.pop_front();
        }
        self.known.push_back(known.unwrap_or(Known {
            key,
            budget: Budget::new(100.0, 10.0, now),
            logged: None,
        }));
    }

    /// Whether to log now that a known path was limited.
    pub fn may_log(&mut self, key: u64, now: Instant) -> bool {
        let known = self.known.iter_mut().find(|known| known.key == key);
        known.is_some_and(|known| {
            let due = known.logged.is_none_or(|at| now >= at + LOG_ONCE_IN);
            if due {
                known.logged = Some(now);
            }
            due
        })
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
        let (stranger, hook, other) = (1, 2, 3);
        admission.learn(hook, 202, start);
        admission.learn(other, 202, start);
        let count = |admission: &mut Admission, key, body, now| {
            (0..1000)
                .take_while(|_| admission.take(key, body, now))
                .count()
        };
        // A stranger's requests cost the same at any size, and leave the hooks' budgets alone.
        assert_eq!(count(&mut admission, stranger, 1 << 20, start), 20);
        assert_eq!(count(&mut admission, hook, 0, start), 100);
        let later = start + Duration::from_secs(1);
        assert_eq!(count(&mut admission, stranger, 0, later), 10);
        // Ten a second, but a 1 MiB body costs seventeen.
        assert!(!admission.take(hook, 1 << 20, later));
        assert_eq!(count(&mut admission, hook, 9 * SIZE_UNIT, later), 1);
        assert_eq!(count(&mut admission, other, 0, later), 100);
    }

    #[test]
    fn only_a_valid_token_makes_a_path_known() {
        let now = Instant::now();
        let mut admission = Admission::new(now);
        let (hook, other) = (
            admission.key("/api/hooks/a/t"),
            admission.key("/api/hooks/a/u"),
        );
        for status in [404, 403, 405, 413, 500, 502, 503, 504] {
            admission.learn(hook, status, now);
            assert!(!admission.knows(hook), "{status}");
        }
        for status in [202, 400, 401, 409, 410, 429] {
            admission.learn(hook, status, now);
            assert!(admission.knows(hook) && !admission.knows(other), "{status}");
            admission.learn(hook, 503, now);
            assert!(admission.knows(hook));
            admission.learn(hook, 404, now);
            assert!(!admission.knows(hook));
        }
        // At the bound the least recently used one goes.
        admission.learn(hook, 202, now);
        admission.learn(other, 202, now);
        admission.learn(hook, 202, now);
        for i in 0..MAX_KNOWN - 1 {
            admission.learn(admission.key(&i.to_string()), 202, now);
        }
        assert!(admission.knows(hook) && !admission.knows(other));
        assert_eq!(admission.known.len(), MAX_KNOWN);
    }
}
