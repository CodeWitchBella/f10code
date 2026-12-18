//! 1,000 peers created, gathered (sockets bound), offered and closed leave no thread or fd behind.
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

/// Counts once they match `target` (or stop changing), within 2 s: a just-joined thread stays
/// listed in /proc briefly after `join` returns.
fn settled(target: Option<(usize, usize)>) -> (usize, usize) {
    let deadline = Instant::now() + Duration::from_secs(2);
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
    let before = settled(None);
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
    assert_eq!(settled(Some(before)), before);
}
