//! Resolves the STUN server's name off the event loop: every 5 minutes and whenever the setting
//! changes. The loop answers with the cached addresses, so an offer never waits for DNS.

use std::net::{SocketAddr, ToSocketAddrs};
use std::sync::mpsc::{self, RecvTimeoutError, Sender};
use std::time::Duration;

use f10_rtc_core::stun;

pub const REFRESH: Duration = Duration::from_secs(5 * 60);

/// Handle to the `dns` thread.
pub struct Dns {
    tx: Sender<String>,
}

/// What a STUN URL resolved to: unicast, non-loopback addresses only (the product refuses loopback
/// STUN), at most 4.
pub fn resolve(url: &str) -> Vec<SocketAddr> {
    let Some((host, port)) = stun::parse_url(url) else {
        return Vec::new();
    };
    let host = host.trim_start_matches('[').trim_end_matches(']');
    let mut addrs: Vec<SocketAddr> = (host, port)
        .to_socket_addrs()
        .map(|found| found.collect())
        .unwrap_or_default();
    addrs.retain(|a| {
        let ip = a.ip();
        !ip.is_loopback() && !ip.is_unspecified() && !ip.is_multicast()
    });
    addrs.dedup();
    addrs.truncate(4);
    addrs
}

impl Dns {
    /// `send(url, addrs)` hears each resolution; the thread ends when it returns false or the
    /// handle is dropped.
    pub fn spawn(
        send: impl Fn(String, Vec<SocketAddr>) -> bool + Send + 'static,
    ) -> std::io::Result<Dns> {
        let (tx, rx) = mpsc::channel::<String>();
        std::thread::Builder::new()
            .name("dns".into())
            .spawn(move || {
                let mut current: Option<String> = None;
                loop {
                    match rx.recv_timeout(REFRESH) {
                        Ok(url) => current = Some(url),
                        Err(RecvTimeoutError::Timeout) => {}
                        Err(RecvTimeoutError::Disconnected) => return,
                    }
                    // Several settings changes at once: only the last one matters.
                    while let Ok(url) = rx.try_recv() {
                        current = Some(url);
                    }
                    let Some(url) = current.clone() else {
                        continue;
                    };
                    let addrs = if url.is_empty() {
                        Vec::new()
                    } else {
                        resolve(&url)
                    };
                    if !send(url, addrs) {
                        return;
                    }
                }
            })?;
        Ok(Dns { tx })
    }

    /// Resolves `url` now (and from then on every [`REFRESH`]); `""` = no STUN.
    pub fn set(&self, url: &str) {
        let _ = self.tx.send(url.to_owned());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn literals_resolve_and_loopback_is_refused() {
        assert_eq!(
            resolve("stun:192.0.2.7:3478"),
            ["192.0.2.7:3478".parse::<SocketAddr>().unwrap()]
        );
        assert_eq!(
            resolve("stun:[2001:db8::1]"),
            ["[2001:db8::1]:3478".parse::<SocketAddr>().unwrap()]
        );
        assert!(resolve("stun:127.0.0.1:3478").is_empty());
        assert!(resolve("stun:[::1]:3478").is_empty());
        assert!(resolve("turn:192.0.2.7").is_empty());
    }

    #[test]
    fn thread_resolves_on_set() {
        let (tx, rx) = mpsc::channel();
        let dns = Dns::spawn(move |url, addrs| tx.send((url, addrs)).is_ok()).unwrap();
        dns.set("stun:192.0.2.9:1");
        let (url, addrs) = rx.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(url, "stun:192.0.2.9:1");
        assert_eq!(addrs, ["192.0.2.9:1".parse::<SocketAddr>().unwrap()]);
    }
}
