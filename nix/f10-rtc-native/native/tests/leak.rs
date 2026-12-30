//! 1,000 peers created, gathered (sockets bound), offered and closed leave no thread or fd behind;
//! nor do peers freed while their STUN name is still resolving, once the lookups return.
//! Alone in its binary so other tests' threads don't disturb the counts.

mod common;

use std::time::{Duration, Instant};

use common::*;
use f10_rtc_native::*;

fn count(dir: &str) -> usize {
    std::fs::read_dir(dir).unwrap().count()
}

fn counts() -> (usize, usize) {
    (count("/proc/self/task"), count("/proc/self/fd"))
}

/// Counts once they match `target` (or stop changing), within `wait`: a just-joined thread stays
/// listed in /proc briefly after `join` returns.
fn settled(target: Option<(usize, usize)>, wait: Duration) -> (usize, usize) {
    let deadline = Instant::now() + wait;
    let mut last = counts();
    loop {
        std::thread::sleep(Duration::from_millis(20));
        let now = counts();
        if target.map_or(now == last, |t| now == t) || Instant::now() >= deadline {
            return now;
        }
        last = now;
    }
}

#[test]
fn no_thread_or_fd_leak_over_1000_peers() {
    // Warm up lazily-initialised globals (the handle table, aws-lc) before counting.
    drop(Native::new().offer());
    let before = settled(None, Duration::from_secs(2));
    for i in 0..1000 {
        let mut peer = Native::new();
        if i % 2 == 0 {
            peer.offer();
        } else {
            assert_eq!(f10_peer_start_gathering(peer.handle), F10_OK);
        }
        if i % 3 == 0 {
            assert_eq!(f10_peer_close(peer.handle), F10_OK);
            peer.until_closed();
        }
        // Drop frees (closing if needed) and joins.
    }
    assert_eq!(settled(Some(before), Duration::from_secs(2)), before);

    // Freed at once: each detached lookup thread holds the wake pipe until getaddrinfo returns.
    for _ in 0..100 {
        let peer = Native::with_stun(Some("stun:f10-leak-test.invalid:3478"));
        assert_eq!(f10_peer_start_gathering(peer.handle), F10_OK);
        drop(peer);
    }
    assert_eq!(settled(Some(before), Duration::from_secs(30)), before);
}
