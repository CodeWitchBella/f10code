//! Channel rules (design §3.3, r5 P5/P6): exact labels `rpc`/`http`/`f10-auth`, one of each, no
//! subprotocol, reliable and ordered; none on a pairing peer. 256 KiB messages pass, larger ones
//! end the peer; `f10-auth` messages are capped at 16 KiB. Idle, rpc close and send overflow.

mod common;

use std::time::Duration;

use common::*;
use f10_gateway::peers::peer::{IDLE_TIMEOUT, MAX_AUTH_MESSAGE, MAX_OVERFLOW};
use f10_gateway::peers::{Chan, CloseReason, PeerEvent, PeerOptions, Reach, SendError};
use f10_rtc_core::{MAX_MESSAGE, SCTP_MAX_BUFFERED};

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
    let ids: Vec<_> = [
        ("F10-AUTH", "", true),
        ("f10-auth ", "", true),
        ("rpc", "", true),
        ("rpc2", "", true),
        ("f10-auth", "x", true),
        ("f10-auth", "", false),
        ("f10-auth", "", true),
        ("f10-auth", "", true),
        ("http", "", true),
    ]
    .into_iter()
    .map(|(label, protocol, ordered)| client.open(label, protocol, ordered))
    .collect();
    // Only the 7th (exact f10-auth) and the 9th (http) are kept; the gateway closes the rest.
    let refused: Vec<_> = [0, 1, 2, 3, 4, 5, 7].map(|i| ids[i]).into();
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
        pump(&mut gw, &mut client, WINDOW, |g, c| closed(c).len() == 7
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
    assert!(client.send(ids[6], true, b"auth"));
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

#[test]
fn rpc_close_ends_the_peer_either_side() {
    let (mut gw, client) = connected();
    gw.peer.close_channel(Chan::Rpc, std::time::Instant::now());
    while let Some(e) = gw.peer.poll_event() {
        gw.events.push(e);
    }
    assert_eq!(gw.ended().unwrap().reason, CloseReason::RpcClosed);

    let (mut gw2, mut client2) = connected();
    let rpc = client2.rpc;
    client2.rtc.direct_api().close_data_channel(rpc);
    client2.send(rpc, true, b"");
    assert!(pump(&mut gw2, &mut client2, WINDOW, |g, _| g
        .ended()
        .is_some()));
    assert_eq!(gw2.ended().unwrap().reason, CloseReason::RpcClosed);
    drop(client);
}

/// Node sending past CREDIT: str0m's 2 MiB buffer plus 2 MiB of overflow, then `Overflow`.
#[test]
fn send_overflow_is_reported() {
    let (mut gw, _client) = connected();
    let msg = vec![0u8; MAX_MESSAGE];
    let now = std::time::Instant::now();
    let mut sent = 0;
    let err = loop {
        match gw.peer.send(Chan::Rpc, true, &msg, now) {
            Ok(()) => sent += 1,
            Err(e) => break e,
        }
        assert!(sent < 64, "never overflowed");
    };
    assert_eq!(err, SendError::Overflow);
    // str0m refuses a write that would pass its 2 MiB, so it holds one message less than that.
    let held = (MAX_OVERFLOW + SCTP_MAX_BUFFERED as u64) as usize / MAX_MESSAGE - 1;
    assert_eq!(sent, held);
    assert_eq!(
        gw.peer.send(Chan::Http, true, b"x", now),
        Err(SendError::NotOpen)
    );
}
