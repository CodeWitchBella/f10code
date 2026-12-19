//! Signed self-update (design §13, DECISIONS-phase6 rounds 4–5): interfaces only; S22 implements
//! them. Node stages a release (`STAGE_UPDATE{version, dir}` on the link, refused until then); the
//! gateway verifies the signed manifest with the compiled-in trust root (RFC 10073
//! `id-MLDSA87-ECDSA-P384-SHA512`), hashes the staged binary, copies it into a version dir it owns,
//! and exits with a restart code systemd honours. Until then the gateway changes only through
//! `f10-install.sh`/apt from a host terminal.

use std::path::{Path, PathBuf};

/// The release signature scheme (RFC 10073).
pub const SIGNATURE_ALGORITHM: &str = "id-MLDSA87-ECDSA-P384-SHA512";

/// Compiled-in public keys a release manifest must be signed by (the CI key and an offline
/// backup). Empty until S22 adds them.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TrustRoot {
    pub algorithm: &'static str,
    /// Composite public keys, as RFC 10073 encodes them.
    pub keys: Vec<Vec<u8>>,
}

/// A manifest whose signature checked out and whose gateway binary matches it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedRelease {
    pub version: String,
    /// The rollback floor: Node-staged updates only raise it.
    pub seq: u64,
    /// The staged gateway binary that matched the manifest's sha256 and size.
    pub binary: PathBuf,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum UpdateError {
    /// S22 hasn't landed: nothing is verified or adopted.
    Unsupported,
    Manifest(String),
    Signature,
    /// `seq` at or below the stored floor.
    Rollback {
        seq: u64,
        floor: u64,
    },
    Hash,
    Io(String),
}

impl std::fmt::Display for UpdateError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Unsupported => f.write_str("signed gateway updates are not supported yet"),
            Self::Manifest(detail) => write!(f, "invalid release manifest: {detail}"),
            Self::Signature => f.write_str("the release signature does not verify"),
            Self::Rollback { seq, floor } => {
                write!(f, "release {seq} is not newer than the installed {floor}")
            }
            Self::Hash => f.write_str("the staged binary does not match the manifest"),
            Self::Io(detail) => write!(f, "{detail}"),
        }
    }
}

/// The compiled-in trust root (S22).
pub fn trust_root() -> TrustRoot {
    TrustRoot {
        algorithm: SIGNATURE_ALGORITHM,
        keys: Vec::new(),
    }
}

/// Reads the signed release manifest staged in `dir`, verifies it against `trust`, checks `seq`
/// against `floor`, and hashes the staged gateway binary.
pub fn verify_staged(
    _dir: &Path,
    _trust: &TrustRoot,
    _floor: u64,
) -> Result<VerifiedRelease, UpdateError> {
    Err(UpdateError::Unsupported)
}

/// Copies a verified binary into a fresh version dir the gateway owns, points the service unit at
/// it (`service.rs`), and returns; the caller raises the floor and exits with the restart code.
pub fn adopt(_release: VerifiedRelease, _state: &Path) -> Result<(), UpdateError> {
    Err(UpdateError::Unsupported)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nothing_is_adopted_yet() {
        let dir = Path::new(env!("CARGO_MANIFEST_DIR"));
        assert_eq!(
            verify_staged(dir, &trust_root(), 0),
            Err(UpdateError::Unsupported)
        );
        let release = VerifiedRelease {
            version: "0.0.0".into(),
            seq: 1,
            binary: dir.join("f10-gateway"),
        };
        assert_eq!(adopt(release, dir), Err(UpdateError::Unsupported));
    }
}
