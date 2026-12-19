//! dimpl #212: losing the last datagram of the gateway's DTLS server flight must not stall the
//! handshake (it retransmits). On dimpl 0.9 the flight is one datagram; after the bump with PQ key
//! exchange it is two (S21 re-runs this), and the client drops whichever is last.

mod common;

use common::*;
use f10_gateway::peers::Reach;

#[test]
fn lost_last_server_flight_datagram_still_connects() {
    let mut opts = ClientOpts::new("127.0.0.1".parse().unwrap());
    opts.drop_last_server_flight = true;
    let (gw, client, open) = connect(opts, options(Reach::Local));
    assert!(open, "{:?} / {:?}", gw.events, client.events);
    assert_eq!(client.lost_flight_datagrams, 1);
    assert!(
        client
            .events
            .contains(&CEv::Connected("Some(DTLS1_3)".into()))
    );
}
