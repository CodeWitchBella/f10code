//! Peers: str0m connections, their sockets and candidates, and the channels rpc/http/f10-auth
//! (design §3.3).

pub mod candidates;
pub mod offer_checks;
pub mod peer;
pub mod sockets;

pub use candidates::Reach;
pub use offer_checks::OfferRefusal;
pub use peer::{Chan, CloseReason, Ended, Peer, PeerEvent, PeerOptions, PeerStats, SendError};
