//! 1,000 peers created, gathered (sockets bound), offered and closed leave no thread or fd behind.
//! Alone in its binary so other tests' threads don't disturb the counts.

mod common;

use common::*;
use f10_rtc_native::*;

fn count(dir: &str) -> usize {
    std::fs::read_dir(dir).unwrap().count()
}

#[test]
fn no_thread_or_fd_leak_over_1000_peers() {
    // Warm up lazily-initialised globals (the handle table, aws-lc) before counting.
    drop(Native::new().offer());
    let (threads, fds) = (count("/proc/self/task"), count("/proc/self/fd"));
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
    assert_eq!(
        (count("/proc/self/task"), count("/proc/self/fd")),
        (threads, fds)
    );
}
