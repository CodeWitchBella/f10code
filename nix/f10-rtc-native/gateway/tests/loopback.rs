//! Session reach (p1 §3): a local (parent-fd) session lives on loopback only both ways and drops
//! datagrams from any other source; a remote (ntfy) session never uses loopback, whatever the offer
//! names. Runs the remote cases in a network namespace when the host has no LAN address.

mod common;

use std::net::{IpAddr, SocketAddr, UdpSocket};
use std::time::Duration;

use common::*;
use f10_gateway::peers::{Chan, Reach};

/// A listener the offer names as a candidate: the gateway must never send it a check.
fn decoy(ip: IpAddr) -> (UdpSocket, SocketAddr) {
    let s = UdpSocket::bind(SocketAddr::new(ip, 0)).unwrap();
    s.set_nonblocking(true).unwrap();
    let addr = s.local_addr().unwrap();
    (s, addr)
}

fn untouched(s: &UdpSocket) -> bool {
    s.recv_from(&mut [0; 2048]).is_err()
}

#[test]
fn local_session_is_loopback_only() {
    let Some(lan) = remote_ip("local_session_is_loopback_only", false) else {
        return;
    };
    let mut client = Client::new(ClientOpts::new("127.0.0.1".parse().unwrap()));
    let (decoy, decoy_addr) = decoy(lan);
    let offer = with_candidate(&client.offer, decoy_addr);
    let mut gw = Gw::new(&offer, options(Reach::Local));
    let answer = gw.answer();
    let ours = gateway_addrs(&answer);
    assert!(!ours.is_empty());
    assert!(ours.iter().all(|a| a.ip().is_loopback()), "{answer}");
    client.accept(&answer);
    assert!(pump(&mut gw, &mut client, WINDOW, |g, _| g
        .opened()
        .contains(&Chan::Rpc)));

    // A LAN-bound socket reaches the gateway's 127.0.0.1 socket through `lo` with its LAN source.
    let stranger = UdpSocket::bind(SocketAddr::new(lan, 0)).unwrap();
    let v4 = ours.iter().find(|a| a.is_ipv4()).unwrap();
    for _ in 0..3 {
        stranger.send_to(&[22, 0xfe, 0xfd, 0, 0], v4).unwrap();
    }
    let rpc = client.rpc;
    assert!(client.send(rpc, true, b"x"));
    assert!(pump(&mut gw, &mut client, WINDOW, |g, c| {
        g.peer.stats().dropped_source == 3 && !c.received(rpc).is_empty()
    }));
    assert_eq!(gw.peer.stats().dropped_unverified, 0);
    assert!(
        untouched(&decoy),
        "a check went to a non-loopback candidate"
    );
}

#[test]
fn remote_session_never_uses_loopback() {
    let Some(ip) = client_ip(Reach::Remote, "remote_session_never_uses_loopback") else {
        return;
    };
    let mut client = Client::new(ClientOpts::new(ip));
    let (decoy4, addr4) = decoy("127.0.0.1".parse().unwrap());
    let (decoy6, addr6) = decoy("::1".parse().unwrap());
    let offer = with_candidate(&with_candidate(&client.offer, addr4), addr6);
    let mut gw = Gw::new(&offer, options(Reach::Remote));
    let answer = gw.answer();
    let ours = gateway_addrs(&answer);
    assert!(!ours.is_empty());
    assert!(ours.iter().all(|a| !a.ip().is_loopback()), "{answer}");
    client.accept(&answer);
    assert!(pump(&mut gw, &mut client, WINDOW, |g, _| g
        .opened()
        .contains(&Chan::Rpc)));

    // A loopback source reaching the gateway's LAN socket is dropped before anything else.
    let local = UdpSocket::bind("127.0.0.1:0").unwrap();
    let target = ours.iter().find(|a| a.ip() == ip).unwrap();
    for _ in 0..3 {
        local.send_to(&[22, 0xfe, 0xfd, 0, 0], target).unwrap();
    }
    let rpc = client.rpc;
    assert!(client.send(rpc, true, b"x"));
    assert!(pump(&mut gw, &mut client, WINDOW, |g, c| {
        g.peer.stats().dropped_source == 3 && !c.received(rpc).is_empty()
    }));
    pump(&mut gw, &mut client, Duration::from_millis(200), |_, _| {
        false
    });
    assert!(
        untouched(&decoy4) && untouched(&decoy6),
        "a check went to loopback"
    );
}

/// An interface going away mid-session (Wi-Fi drops): the gateway's next send from the vanished
/// address fails and the address no longer binds, so its socket and candidates are dropped within
/// a consent-check interval, and the peer lives on. (How soon data flows again is up to the
/// controlling client renominating: Chromium ~4 s, p1 §2.2; a str0m client ~23 s.) Always runs
/// in a network namespace of its own, where it can delete an interface.
#[test]
fn address_leaving_the_host_is_invalidated() {
    use std::time::Instant;

    let Some(client_ip) = remote_ip("address_leaving_the_host_is_invalidated", true) else {
        return;
    };
    let (mut gw, mut client, open) = connect(ClientOpts::new(client_ip), options(Reach::Remote));
    assert!(open, "{:?} / {:?}", gw.events, client.events);
    assert_eq!(gateway_addrs(&gw.answer()).len(), 2);

    assert_eq!(gw.peer.fds().len(), 2);
    ip(&format!("link del {NETNS_GATEWAY_DEV}"));
    let start = Instant::now();
    assert!(pump(
        &mut gw,
        &mut client,
        Duration::from_secs(5),
        |g, _| { g.peer.stats().invalidated == 1 }
    ));
    eprintln!("invalidated after {:?}", start.elapsed());
    assert_eq!(gw.peer.fds().len(), 1);
    assert_eq!(gw.peer.stats().invalidated, 1, "{:?}", gw.peer.stats());
    assert_eq!(gw.ended(), None);
}
