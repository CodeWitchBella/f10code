//! Channel rules (design §3.3, r5 P5/P6): exact labels `rpc`/`http`/`f10-auth`, one of each, no
//! subprotocol, reliable and ordered; none on a pairing peer. 256 KiB messages pass, larger ones
//! end the peer; `f10-auth` messages are capped at 16 KiB. Idle (only inbound rpc counts), rpc
//! close and send overflow.

mod common;

use std::time::{Duration, Instant};

use common::*;
use f10_gateway::peers::peer::{IDLE_TIMEOUT, MAX_AUTH_MESSAGE, MAX_OVERFLOW};
use f10_gateway::peers::{Chan, CloseReason, PeerEvent, PeerOptions, Reach, SendError};
use f10_rtc_core::{MAX_MESSAGE, SCTP_MAX_BUFFERED};
use str0m::channel::Reliability;

fn local() -> ClientOpts {
    ClientOpts::new("127.0.0.1".parse().unwrap())
}

fn connected() -> (Gw, Client) {
    let (gw, client, open) = connect(local(), options(Reach::Local));
    assert!(open, "{:?} / {:?}", gw.events, client.events);
    (gw, client)
}

/// P6: label tricks never reach Node; only the first of each kind opens.
#[test]
fn only_exact_labels_one_of_each() {
    let (mut gw, mut client) = connected();
    let reliable = Reliability::Reliable;
    let ids: Vec<_> = [
        ("F10-AUTH", "", true, reliable),
        ("f10-auth ", "", true, reliable),
        ("rpc", "", true, reliable),
        ("rpc2", "", true, reliable),
        ("f10-auth", "x", true, reliable),
        ("f10-auth", "", false, reliable),
        (
            "f10-auth",
            "",
            true,
            Reliability::MaxRetransmits { retransmits: 0 },
        ),
        (
            "f10-auth",
            "",
            true,
            Reliability::MaxPacketLifetime { lifetime: 100 },
        ),
        ("f10-auth", "", true, reliable),
        ("f10-auth", "", true, reliable),
        ("http", "", true, reliable),
    ]
    .into_iter()
    .map(|(label, protocol, ordered, reliability)| {
        client.open_with(label, protocol, ordered, reliability)
    })
    .collect();
    // Only the exact, reliable f10-auth (index 8) and http (10) are kept; the gateway closes the rest.
    let refused: Vec<_> = [0, 1, 2, 3, 4, 5, 6, 7, 9].map(|i| ids[i]).into();
    let closed = |c: &Client| -> Vec<_> {
        c.events
            .iter()
            .filter_map(|e| match e {
                CEv::Close(id) => Some(*id),
                _ => None,
            })
            .collect()
    };
    assert!(
        pump(&mut gw, &mut client, WINDOW, |g, c| closed(c).len() == 9
            && g.opened().len() == 3),
        "{:?} / {:?}",
        gw.opened(),
        client.events
    );
    pump(&mut gw, &mut client, Duration::from_millis(200), |_, _| {
        false
    });
    let got = closed(&client);
    assert!(got.len() == refused.len() && refused.iter().all(|id| got.contains(id)));
    assert_eq!(gw.opened(), [Chan::Rpc, Chan::Auth, Chan::Http]);
    assert!(client.send(ids[8], true, b"auth"));
    assert!(pump(&mut gw, &mut client, WINDOW, |g, _| !g
        .messages(Chan::Auth)
        .is_empty()));
    assert_eq!(gw.ended(), None);
}

/// P5: a pairing peer carries no channels, and ends after its short lifetime.
#[test]
fn pairing_peer_carries_no_channels() {
    let mut client = Client::new(local());
    let options = PeerOptions {
        pairing: true,
        ..options(Reach::Local)
    };
    let mut gw = Gw::new(&client.offer, options);
    let answer = gw.answer();
    client.accept(&answer);
    assert!(pump(&mut gw, &mut client, WINDOW, |_, c| c.closes() >= 1));
    client.open("f10-auth", "", true);
    assert!(pump(&mut gw, &mut client, WINDOW, |_, c| c.closes() >= 2));
    assert!(gw.opened().is_empty(), "{:?}", gw.events);
    let ended = expire(&mut gw, f10_gateway::peers::peer::PAIRING_LIFETIME).unwrap();
    assert_eq!(ended.reason, CloseReason::PairingEnded);
}

#[test]
fn max_message_passes_both_ways() {
    let (mut gw, mut client) = connected();
    let big = vec![7u8; MAX_MESSAGE];
    let rpc = client.rpc;
    assert!(client.send(rpc, true, &big));
    assert!(pump(&mut gw, &mut client, WINDOW, |_, c| !c
        .received(rpc)
        .is_empty()));
    assert_eq!(gw.messages(Chan::Rpc), std::slice::from_ref(&big));
    assert_eq!(client.received(rpc), [big]);
    assert_eq!(
        gw.peer.send(
            Chan::Rpc,
            true,
            &vec![0; MAX_MESSAGE + 1],
            std::time::Instant::now()
        ),
        Err(SendError::TooLarge)
    );
}

/// A client that ignores the advertised 256 KiB limit ends the peer; nothing reaches Node.
#[test]
fn larger_message_ends_the_peer() {
    let mut client = Client::new(local());
    let mut gw = Gw::new(&client.offer, options(Reach::Local));
    let answer = gw.answer();
    assert!(answer.contains(&format!("a=max-message-size:{MAX_MESSAGE}")));
    // The client believes the gateway takes 1 MiB.
    client.accept(&answer.replace(
        &format!("a=max-message-size:{MAX_MESSAGE}"),
        "a=max-message-size:1048576",
    ));
    assert!(pump(&mut gw, &mut client, WINDOW, |g, _| g
        .opened()
        .contains(&Chan::Rpc)));
    let rpc = client.rpc;
    assert!(client.send(rpc, true, &vec![1u8; MAX_MESSAGE + 1]));
    assert!(
        pump(&mut gw, &mut client, WINDOW, |g, _| g.ended().is_some()),
        "{:?}",
        gw.events
    );
    assert!(gw.messages(Chan::Rpc).is_empty());
    assert!(gw.events.contains(&PeerEvent::ChannelClosed(Chan::Rpc)));
}

/// A guest gets `http`, whose life is the peer's; asking for `rpc` or `f10-auth` ends it, however
/// the channel is formed and whether or not `http` came first.
#[test]
fn a_guest_gets_only_http() {
    let guest = |first_channel| {
        let opts = ClientOpts {
            first_channel,
            ..local()
        };
        let options = PeerOptions {
            guest: true,
            ..options(Reach::Local)
        };
        connect(opts, options)
    };
    for first in ["rpc", "f10-auth"] {
        let (gw, _client, open) = guest(first);
        assert!(!open && gw.opened().is_empty(), "{:?}", gw.events);
        assert_eq!(gw.ended().unwrap().reason, CloseReason::GuestChannel);
    }
    for (label, protocol) in [("rpc", ""), ("f10-auth", ""), ("rpc", "x")] {
        let (mut gw, mut client, open) = guest("http");
        assert!(open, "{:?} / {:?}", gw.events, client.events);
        client.open(label, protocol, true);
        assert!(pump(&mut gw, &mut client, WINDOW, |g, _| g
            .ended()
            .is_some()));
        assert_eq!(gw.ended().unwrap().reason, CloseReason::GuestChannel);
        assert_eq!(gw.opened(), [Chan::Http]);
    }

    let (mut gw, mut client, _) = guest("http");
    let opened = Instant::now();
    let http = client.rpc;
    std::thread::sleep(Duration::from_millis(300));
    assert!(client.send(http, true, b"GET"));
    assert!(pump(&mut gw, &mut client, WINDOW, |_, c| {
        c.received(http).len() == 1
    }));
    // Nothing pings on `http`: what arrived since the open keeps the peer, then its absence ends it.
    gw.peer
        .timeout(opened + IDLE_TIMEOUT + Duration::from_millis(100));
    while let Some(e) = gw.peer.poll_event() {
        gw.events.push(e);
    }
    assert_ne!(
        gw.ended().map(|e| e.reason),
        Some(CloseReason::Idle),
        "{:?}",
        gw.events
    );
    let (mut gw, _client, _) = guest("http");
    let ended = expire(&mut gw, IDLE_TIMEOUT).unwrap();
    assert_eq!(ended.reason, CloseReason::Idle);
}

#[test]
fn oversized_auth_message_ends_the_peer() {
    let (mut gw, mut client) = connected();
    let auth = client.open("f10-auth", "", true);
    assert!(pump(&mut gw, &mut client, WINDOW, |g, _| g
        .opened()
        .contains(&Chan::Auth)));
    assert!(client.send(auth, true, &vec![b'{'; MAX_AUTH_MESSAGE]));
    assert!(pump(&mut gw, &mut client, WINDOW, |g, _| !g
        .messages(Chan::Auth)
        .is_empty()));
    assert!(client.send(auth, true, &vec![b'{'; MAX_AUTH_MESSAGE + 1]));
    assert!(pump(&mut gw, &mut client, WINDOW, |g, _| g
        .ended()
        .is_some()));
    assert_eq!(gw.ended().unwrap().reason, CloseReason::AuthMessageTooLarge);
    assert_eq!(gw.messages(Chan::Auth).len(), 1);
}

#[test]
fn idle_rpc_ends_the_peer() {
    let (mut gw, _client) = connected();
    let ended = expire(&mut gw, IDLE_TIMEOUT).unwrap();
    assert_eq!(ended.reason, CloseReason::Idle);
    // Open channels are reported closed before the end.
    let n = gw.events.len();
    assert_eq!(gw.events[n - 2], PeerEvent::ChannelClosed(Chan::Rpc));
}

/// Design §3.3: only inbound `rpc` keeps a peer alive; traffic on `http` and `f10-auth` does not.
#[test]
fn only_inbound_rpc_resets_idle() {
    for rpc_traffic in [false, true] {
        let (mut gw, mut client) = connected();
        // At or after the rpc open, the latest the idle clock can have started without traffic.
        let opened = Instant::now();
        let auth = client.open("f10-auth", "", true);
        let http = client.open("http", "", true);
        assert!(pump(&mut gw, &mut client, WINDOW, |g, _| g.opened().len() == 3));
        std::thread::sleep(Duration::from_millis(300));
        assert!(client.send(auth, true, b"{}"));
        assert!(client.send(http, true, b"GET"));
        if rpc_traffic {
            assert!(client.send(client.rpc, true, b"ping"));
        }
        let want = if rpc_traffic { 3 } else { 2 };
        assert!(pump(&mut gw, &mut client, WINDOW, |g, _| {
            Chan::ALL
                .iter()
                .map(|c| g.messages(*c).len())
                .sum::<usize>()
                == want
        }));
        // Past the idle deadline counted from the open, short of one counted from the traffic.
        gw.peer
            .timeout(opened + IDLE_TIMEOUT + Duration::from_millis(100));
        while let Some(e) = gw.peer.poll_event() {
            gw.events.push(e);
        }
        let reason = gw.ended().map(|e| e.reason);
        if rpc_traffic {
            assert_ne!(reason, Some(CloseReason::Idle), "{:?}", gw.events);
        } else {
            assert_eq!(reason, Some(CloseReason::Idle), "{:?}", gw.events);
        }
    }
}

#[test]
fn rpc_close_ends_the_peer_either_side() {
    let (mut gw, mut client) = connected();
    gw.peer.close_channel(Chan::Rpc, std::time::Instant::now());
    while let Some(e) = gw.peer.poll_event() {
        gw.events.push(e);
    }
    // Over at once, not once the client has heard: this is how a revoke in Node arrives.
    assert_eq!(gw.ended().unwrap().reason, CloseReason::RpcClosed);
    assert!(gw.peer.fds().is_empty());
    // The client still hears it, long before ICE would give up on a silent gateway (~5 s).
    assert!(
        pump_client(&mut client, WINDOW, |c| !c.rtc.is_alive()),
        "the client was never told: {:?}",
        client.events
    );

    let (mut gw2, mut client2) = connected();
    let rpc = client2.rpc;
    client2.rtc.direct_api().close_data_channel(rpc);
    client2.send(rpc, true, b"");
    assert!(pump(&mut gw2, &mut client2, WINDOW, |g, _| g
        .ended()
        .is_some()));
    assert_eq!(gw2.ended().unwrap().reason, CloseReason::RpcClosed);
}

/// Node sending past CREDIT: what str0m takes (its 2 MiB buffer, or in a local session one message
/// at a time) plus 2 MiB of overflow, then `Overflow` for every further message, none of them queued;
/// the channel stays open and delivers what it took, and another channel doesn't wait for it.
#[test]
fn send_overflow_is_reported() {
    // Remote first: in a network namespace of its own, that brings loopback up too.
    for reach in [Reach::Remote, Reach::Local] {
        let Some(ip) = client_ip(reach, "send_overflow_is_reported") else {
            return;
        };
        let (mut gw, mut client, open) = connect(ClientOpts::new(ip), options(reach));
        assert!(open, "{:?} / {:?}", gw.events, client.events);
        let auth = client.open("f10-auth", "", true);
        assert!(pump(&mut gw, &mut client, WINDOW, |g, _| g
            .opened()
            .contains(&Chan::Auth)));
        let msg = vec![0u8; MAX_MESSAGE];
        let now = Instant::now();
        let mut sent = 0;
        let err = loop {
            match gw.peer.send(Chan::Rpc, true, &msg, now) {
                Ok(()) => sent += 1,
                Err(e) => break e,
            }
            assert!(sent < 64, "never overflowed");
        };
        assert_eq!(err, SendError::Overflow);
        let in_str0m = match reach {
            Reach::Local => 1,
            // str0m refuses a write that would pass its 2 MiB, so it holds one message less.
            Reach::Remote => SCTP_MAX_BUFFERED / MAX_MESSAGE - 1,
        };
        let held = MAX_OVERFLOW as usize / MAX_MESSAGE + in_str0m;
        assert_eq!(sent, held, "{reach:?}");
        for _ in 0..8 {
            assert_eq!(
                gw.peer.send(Chan::Rpc, true, &msg, now),
                Err(SendError::Overflow)
            );
        }
        assert_eq!(
            gw.peer.send(Chan::Http, true, b"x", now),
            Err(SendError::NotOpen)
        );
        for _ in 0..20 {
            assert_eq!(gw.peer.send(Chan::Auth, true, b"x", now), Ok(()));
        }
        assert_eq!(gw.peer.send(Chan::Auth, true, &msg, now), Ok(()));
        let rpc = client.rpc;
        assert!(pump(
            &mut gw,
            &mut client,
            Duration::from_secs(10),
            |_, c| c.received(auth).len() == 21
        ));
        if reach == Reach::Local {
            assert!(client.received(rpc).len() < held, "f10-auth waited for rpc");
        }
        assert!(pump(
            &mut gw,
            &mut client,
            Duration::from_secs(10),
            |_, c| c.received(rpc).len() == held
        ));
        pump(&mut gw, &mut client, Duration::from_millis(300), |_, _| {
            false
        });
        assert_eq!(client.received(rpc).len(), held);
        assert_eq!(gw.ended(), None);
        assert_eq!(
            gw.peer.send(Chan::Rpc, true, b"again", Instant::now()),
            Ok(())
        );
    }
}
