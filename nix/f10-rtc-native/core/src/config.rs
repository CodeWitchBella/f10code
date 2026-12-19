//! The one place str0m's DTLS, crypto backend and fingerprint settings are made, and the one place
//! an `Rtc` is built, for the phone and the gateway alike. Every other `RtcConfig`/`Rtc`
//! constructor, `RtcConfig::build` included, is a disallowed method (nix/f10-rtc-native/clippy.toml),
//! and nix/flake.nix greps for what clippy can't see.

use std::sync::Arc;
use std::time::Instant;

use str0m::config::DtlsVersion;
use str0m::{Rtc, RtcConfig};

/// The largest message either side sends or accepts.
pub const MAX_MESSAGE: usize = 256 * 1024;
/// str0m's SCTP send buffer per channel. Above JS's 1 MiB pause line, so `Channel::write` refuses
/// only in a real overflow.
pub const SCTP_MAX_BUFFERED: usize = 2 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConfigError {
    /// The CSPRNG failed to produce ICE credentials.
    Random,
    /// The config is not DTLS 1.3 only with fingerprint verification on (e.g. str0m's `Default`).
    Insecure,
}

/// DTLS 1.3 only (dimpl over aws-lc-rs), with str0m's default fingerprint verification left on.
/// Callers may add settings that don't touch security (stats interval) and then [`build`].
#[expect(
    clippy::disallowed_methods,
    reason = "the one place str0m's DTLS/crypto/fingerprint config is set"
)]
pub fn f10_rtc_config() -> Result<RtcConfig, ConfigError> {
    let creds = crate::ice_creds::random().map_err(|_| ConfigError::Random)?;
    Ok(RtcConfig::new()
        .set_crypto_provider(Arc::new(str0m::crypto::from_feature_flags()))
        .set_dtls_version(DtlsVersion::Dtls13)
        .set_ice_lite(false)
        .set_sctp_max_message_size(MAX_MESSAGE as u32)
        .set_sctp_max_buffered_amount(SCTP_MAX_BUFFERED)
        .set_local_ice_credentials(creds))
}

/// Builds an `Rtc`, refusing any config that is not DTLS 1.3 only with fingerprint verification
/// on: a config from `Default` (DTLS 1.2) can't get past here.
#[expect(
    clippy::disallowed_methods,
    reason = "the one place an Rtc is built, after the DTLS 1.3 and fingerprint checks"
)]
pub fn build(config: RtcConfig, now: Instant) -> Result<Rtc, ConfigError> {
    if config.dtls_version() != DtlsVersion::Dtls13 || !config.fingerprint_verification() {
        return Err(ConfigError::Insecure);
    }
    Ok(config.build(now))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dtls13_only_with_fingerprint_verification() {
        let config = f10_rtc_config().unwrap();
        assert_eq!(config.dtls_version(), DtlsVersion::Dtls13);
        assert!(config.fingerprint_verification());
        assert!(!config.ice_lite());
        assert!(build(config, Instant::now()).is_ok());
    }

    #[test]
    fn build_refuses_str0m_defaults() {
        let defaults: RtcConfig = Default::default();
        assert_eq!(
            build(defaults, Instant::now()).err(),
            Some(ConfigError::Insecure)
        );
    }
}
