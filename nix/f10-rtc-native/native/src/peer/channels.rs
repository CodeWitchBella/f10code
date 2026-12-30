//! The channels a peer carries, messages str0m's SCTP buffer has not taken yet, and the exact
//! buffered amount.
//!
//! Per channel one `AtomicU64` (in `Shared`) is the single source of truth for `bufferedAmount`:
//! bytes `send` accepted that have not yet left str0m's buffer (queued command + overflow + str0m's
//! own buffer). Only `send`'s `fetch_add` and the reactor's `fetch_sub` touch it; nothing stores it.

use std::collections::VecDeque;
use std::sync::atomic::{AtomicU64, Ordering};

use str0m::channel::ChannelId;
use str0m::{Rtc, RtcError};

use super::{CHAN_AUTH, CHAN_HTTP, CHAN_RPC};

/// Messages str0m hasn't taken, per channel, past which the peer fails. JS pauses at 1 MiB
/// buffered, so only a sender ignoring backpressure gets here.
pub(crate) const MAX_OVERFLOW: u64 = 16 * 1024 * 1024;
pub(crate) use f10_rtc_core::SCTP_MAX_BUFFERED;
/// A buffered amount past this can only end in an overflow, so `send` fails the peer at once
/// instead of growing the command queue.
pub(crate) const MAX_BUFFERED: u64 = MAX_OVERFLOW + SCTP_MAX_BUFFERED as u64;

/// The reactor's side of one channel's buffered amount.
#[derive(Default)]
pub(crate) struct Accounting {
    /// Our bytes written into str0m that have not left it yet.
    in_str0m: u64,
    pub(crate) threshold: u64,
}

impl Accounting {
    pub(crate) fn wrote(&mut self, n: u64) {
        self.in_str0m += n;
    }

    /// Accounts for what left str0m's buffer, given its amount now: the counter before the
    /// `fetch_sub`, the bytes subtracted, and whether that crossed from above the threshold to at or
    /// below it (fire `BufferedLow`).
    pub(crate) fn settle(&mut self, counter: &AtomicU64, current: u64) -> Option<Released> {
        // str0m's amount also counts its own DCEP messages, so at most `current` of it is ours: a
        // release is never early, only late until those leave too. No state survives a settle.
        let left = self.in_str0m.saturating_sub(current);
        if left == 0 {
            return None;
        }
        self.in_str0m -= left;
        let prev = counter.fetch_sub(left, Ordering::AcqRel);
        debug_assert!(prev >= left, "buffered amount underflow: {prev} < {left}");
        Some(Released {
            prev,
            left,
            low: prev > self.threshold && prev - left <= self.threshold,
        })
    }
}

#[derive(Debug)]
// `prev`/`left` are what the race test checks the crossing against.
#[cfg_attr(not(test), allow(dead_code))]
pub(crate) struct Released {
    pub(crate) prev: u64,
    pub(crate) left: u64,
    pub(crate) low: bool,
}

#[derive(Default)]
pub(crate) struct Chan {
    pub(crate) id: Option<ChannelId>,
    pub(crate) open: bool,
    pub(crate) closed: bool,
    /// Accepted by `send`, refused so far by `Channel::write` (its buffer is full).
    pub(crate) overflow: VecDeque<(bool, Vec<u8>)>,
    pub(crate) overflow_bytes: u64,
    pub(crate) acct: Accounting,
}

impl Chan {
    /// Queues a message; false if that takes the overflow past `MAX_OVERFLOW`.
    pub(crate) fn queue(&mut self, binary: bool, data: Vec<u8>) -> bool {
        self.overflow_bytes += data.len() as u64;
        self.overflow.push_back((binary, data));
        self.overflow_bytes <= MAX_OVERFLOW
    }
}

#[derive(Default)]
pub(crate) struct Channels {
    pub(crate) rpc: Chan,
    pub(crate) http: Chan,
    pub(crate) auth: Chan,
}

impl Channels {
    /// `chan` must be one of the peer's channel ids (callers check it).
    pub(crate) fn get(&mut self, chan: u8) -> &mut Chan {
        match chan {
            CHAN_RPC => &mut self.rpc,
            CHAN_HTTP => &mut self.http,
            _ => &mut self.auth,
        }
    }

    fn all(&mut self) -> [(u8, &mut Chan); 3] {
        [
            (CHAN_RPC, &mut self.rpc),
            (CHAN_HTTP, &mut self.http),
            (CHAN_AUTH, &mut self.auth),
        ]
    }

    pub(crate) fn by_id(&self, id: ChannelId) -> Option<u8> {
        [
            (CHAN_RPC, &self.rpc),
            (CHAN_HTTP, &self.http),
            (CHAN_AUTH, &self.auth),
        ]
        .into_iter()
        .find_map(|(n, c)| (c.id == Some(id)).then_some(n))
    }

    /// Writes queued messages into str0m while it accepts them. Reports whether any was written.
    pub(crate) fn flush(&mut self, rtc: &mut Rtc) -> Result<bool, RtcError> {
        let mut wrote = false;
        for (_, chan) in self.all() {
            let Some(id) = chan.id.filter(|_| chan.open && !chan.closed) else {
                continue;
            };
            while let Some((binary, data)) = chan.overflow.front() {
                let Some(mut channel) = rtc.channel(id) else {
                    break;
                };
                if !channel.write(*binary, data)? {
                    break;
                }
                let n = data.len() as u64;
                chan.overflow_bytes -= n;
                chan.acct.wrote(n);
                chan.overflow.pop_front();
                wrote = true;
            }
        }
        Ok(wrote)
    }

    /// Settles every channel against str0m's buffered amounts; returns the channels whose
    /// `BufferedLow` fires.
    pub(crate) fn settle(&mut self, rtc: &mut Rtc, counters: &[AtomicU64; 4]) -> [bool; 4] {
        let mut fired = [false; 4];
        for (n, chan) in self.all() {
            // Stateless, so skipping a channel with nothing of ours in str0m loses nothing.
            if chan.acct.in_str0m == 0 {
                continue;
            }
            let current = chan
                .id
                .and_then(|id| rtc.channel(id))
                .map_or(0, |mut c| c.buffered_amount() as u64);
            fired[n as usize] = chan
                .acct
                .settle(&counters[n as usize], current)
                .is_some_and(|r| r.low);
        }
        fired
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;
    use std::sync::mpsc::channel;

    struct XorShift(u64);
    impl XorShift {
        fn next(&mut self) -> u64 {
            self.0 ^= self.0 << 13;
            self.0 ^= self.0 >> 7;
            self.0 ^= self.0 << 17;
            self.0
        }
    }

    /// 10^5 sends of random sizes from one thread racing a reactor thread that writes them into a
    /// fake str0m buffer (FIFO of message sizes, refusing past a cap) and releases random amounts.
    /// Like JS, the sender pauses above 1 MiB until the amount is back at the threshold, so the
    /// crossings happen whatever the scheduling.
    #[test]
    fn send_and_drain_race_stays_exact() {
        const SENDS: usize = 100_000;
        const CAP: u64 = 2 * 1024 * 1024;
        const THRESHOLD: u64 = 256 * 1024;
        let counter = Arc::new(AtomicU64::new(0));
        let (tx, rx) = channel::<u64>();

        let sender = {
            let counter = counter.clone();
            std::thread::spawn(move || {
                let mut rng = XorShift(0x9E37_79B9_7F4A_7C15);
                for _ in 0..SENDS {
                    let len = match rng.next() % 10 {
                        0 => 1,
                        1 => 256 * 1024,
                        _ => rng.next() % 70_000,
                    };
                    let before = counter.fetch_add(len, Ordering::AcqRel);
                    tx.send(len).unwrap();
                    if before + len > 1024 * 1024 {
                        while counter.load(Ordering::Acquire) > THRESHOLD {
                            std::thread::yield_now();
                        }
                    }
                }
            })
        };

        let mut rng = XorShift(0xD1B5_4A32_D192_ED03);
        let mut acct = Accounting {
            threshold: THRESHOLD,
            ..Default::default()
        };
        let mut overflow: VecDeque<u64> = VecDeque::new();
        // Bytes str0m holds, ours and (at the start) a DCEP message of its own.
        let mut str0m: u64 = 12;
        let mut dcep: u64 = 12;
        let mut fired = 0usize;
        let mut crossings = 0usize;
        let mut received = 0usize;
        let mut settle = |acct: &mut Accounting, str0m: u64| {
            if let Some(r) = acct.settle(&counter, str0m) {
                assert!(r.prev >= r.left, "underflow: {r:?}");
                let crossed = r.prev > THRESHOLD && r.prev - r.left <= THRESHOLD;
                assert_eq!(r.low, crossed, "{r:?}");
                crossings += crossed as usize;
                fired += r.low as usize;
            }
        };
        loop {
            while let Ok(len) = rx.try_recv() {
                overflow.push_back(len);
                received += 1;
            }
            while let Some(&len) = overflow.front() {
                if str0m + len > CAP {
                    break;
                }
                str0m += len;
                acct.wrote(len);
                overflow.pop_front();
            }
            // FIFO: str0m's own message leaves first.
            let release = rng.next() % (str0m + 1);
            str0m -= release;
            dcep = dcep.saturating_sub(release);
            settle(&mut acct, str0m);
            assert!(acct.in_str0m >= str0m - dcep, "released early");
            if received == SENDS && overflow.is_empty() {
                str0m = 0;
                settle(&mut acct, str0m);
                break;
            }
        }
        sender.join().unwrap();
        assert_eq!(
            counter.load(Ordering::Acquire),
            0,
            "ends at 0 after a full drain"
        );
        assert_eq!(acct.in_str0m, 0);
        drop(settle);
        assert!(crossings > 100, "the pauses produce crossings: {crossings}");
        assert_eq!(fired, crossings);
    }

    #[test]
    fn fires_exactly_on_the_crossing() {
        let counter = AtomicU64::new(0);
        let mut acct = Accounting {
            threshold: 100,
            ..Default::default()
        };
        counter.fetch_add(300, Ordering::AcqRel);
        acct.wrote(300);
        assert!(
            !acct.settle(&counter, 250).unwrap().low,
            "300 → 250: still above"
        );
        assert!(
            acct.settle(&counter, 100).unwrap().low,
            "250 → 100: crossed (≤)"
        );
        assert!(!acct.settle(&counter, 50).unwrap().low, "already below");
        assert!(acct.settle(&counter, 50).is_none(), "nothing left");
        counter.fetch_add(10, Ordering::AcqRel);
        acct.wrote(10);
        assert!(
            !acct.settle(&counter, 0).unwrap().low,
            "60 → 0 never was above 100"
        );
        assert_eq!(counter.load(Ordering::Acquire), 0);
        // Bytes still queued in front of str0m keep the counter above the line.
        counter.fetch_add(500, Ordering::AcqRel); // 400 queued, 100 written
        acct.wrote(100);
        assert!(!acct.settle(&counter, 0).unwrap().low, "500 → 400");
        assert_eq!(counter.load(Ordering::Acquire), 400);
    }

    #[test]
    fn str0m_bytes_of_its_own_never_release_ours_early() {
        let counter = AtomicU64::new(0);
        let mut acct = Accounting::default();
        // A 12-byte DCEP message still in str0m when we write 100: nothing of ours left yet.
        counter.fetch_add(100, Ordering::AcqRel);
        acct.wrote(100);
        assert!(acct.settle(&counter, 112).is_none());
        // The DCEP message left; ours is all there.
        assert!(acct.settle(&counter, 100).is_none());
        assert_eq!(acct.settle(&counter, 40).unwrap().left, 60);
        assert_eq!(acct.settle(&counter, 0).unwrap().left, 40);
        // DCEP bytes drained while none of ours were in str0m leave nothing stale behind.
        assert!(acct.settle(&counter, 12).is_none());
        assert!(acct.settle(&counter, 0).is_none());
        counter.fetch_add(50, Ordering::AcqRel);
        acct.wrote(50);
        assert!(acct.settle(&counter, 50).is_none());
        assert_eq!(counter.load(Ordering::Acquire), 50);
    }

    #[test]
    fn overflow_cap() {
        let mut chan = Chan::default();
        for _ in 0..64 {
            assert!(chan.queue(true, vec![0; 256 * 1024]));
        }
        assert_eq!(chan.overflow_bytes, MAX_OVERFLOW);
        assert!(!chan.queue(false, vec![0]));
    }
}
