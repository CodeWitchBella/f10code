//! DTLS 1.3 only (DECISIONS-phase6 "Guards"): a DTLS-1.2-only client reaches ICE connected and
//! then fails at DTLS, in both session kinds; nothing opens. An `Auto` client (1.3 with a 1.2
//! fallback, like `["1.3","1.2"]`) negotiates 1.3. The gateway can't build a 1.2 or `Auto` peer.

mod common;

use std::time::Instant;

use common::*;
use f10_gateway::peers::peer::CONNECT_TIMEOUT;
use f10_gateway::peers::{CloseReason, Ended, Reach};
use str0m::config::DtlsVersion;

fn refuses_dtls12_client(reach: Reach, test: &str) {
    let Some(ip) = client_ip(reach, test) else {
        return;
    };
    let mut opts = ClientOpts::new(ip);
    opts.version = DtlsVersion::Dtls12;
    let mut client = Client::new(opts);
    let mut gw = Gw::new(&client.offer, options(reach));
    let answer = gw.answer();
    client.accept(&answer);
    assert!(
        pump(&mut gw, &mut client, WINDOW, |g, c| g.ice_connected()
            && c.ice_connected()),
        "ICE never connected: {:?} / {:?}",
        gw.events,
        client.events
    );
    // dimpl drops the 1.2 ClientHello without an alert (dimpl #187): DTLS never completes.
    pump(&mut gw, &mut client, WINDOW, |g, c| {
        c.dtls_connected() || !g.opened().is_empty() || g.ended().is_some()
    });
    assert!(!client.dtls_connected(), "{:?}", client.events);
    assert!(!client.opened("rpc"));
    assert!(gw.opened().is_empty(), "{:?}", gw.events);
    assert_eq!(gw.ended(), None);
    assert_eq!(
        expire(&mut gw, CONNECT_TIMEOUT),
        Some(Ended {
            reason: CloseReason::ConnectTimeout,
            ice_connected: true,
            dtls_connected: false
        })
    );
}

#[test]
fn dtls12_client_refused_in_a_local_session() {
    refuses_dtls12_client(Reach::Local, "dtls12_client_refused_in_a_local_session");
}

#[test]
fn dtls12_client_refused_in_a_remote_session() {
    refuses_dtls12_client(Reach::Remote, "dtls12_client_refused_in_a_remote_session");
}

#[test]
fn auto_client_negotiates_dtls13() {
    let mut opts = ClientOpts::new("127.0.0.1".parse().unwrap());
    opts.version = DtlsVersion::Auto;
    let (gw, client, open) = connect(opts, options(Reach::Local));
    assert!(open, "{:?} / {:?}", gw.events, client.events);
    assert!(
        client
            .events
            .contains(&CEv::Connected("Some(DTLS1_3)".into()))
    );
}

/// The one constructor refuses anything but DTLS 1.3 with fingerprint verification on.
#[test]
fn gateway_cannot_build_dtls12_or_auto() {
    for version in [DtlsVersion::Dtls12, DtlsVersion::Auto] {
        let config = f10_rtc_core::f10_rtc_config()
            .unwrap()
            .set_dtls_version(version);
        assert_eq!(
            f10_rtc_core::build(config, Instant::now()).err(),
            Some(f10_rtc_core::ConfigError::Insecure),
            "{version:?}"
        );
    }
}
