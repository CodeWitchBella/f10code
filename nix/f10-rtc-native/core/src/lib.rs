//! str0m setup shared by F10 Code's phone library (`native`) and the auth gateway: the one
//! `RtcConfig` constructor, host-candidate gathering, a STUN Binding client and SDP checks.

pub mod config;
pub mod gather;
pub mod ice_creds;
pub mod net;
pub mod sdp_checks;
pub mod stun;

pub use config::{ConfigError, MAX_MESSAGE, SCTP_MAX_BUFFERED, build, f10_rtc_config};
