//! The signed description of a release, and the keys that may sign one.

use base64::Engine as _;
use base64::prelude::BASE64_STANDARD;
use f10_rtc_crypto::composite;
use serde::Deserialize;

use super::Refusal;

/// Part of what is signed, so a signature made for this can't serve another purpose.
pub const CONTEXT: &[u8] = b"f10-gateway-release/v1";
pub const PRODUCT: &str = "f10-gateway";
pub const MANIFEST_FILE: &str = "gateway-release.json";
pub const SIGNATURE_FILE: &str = "gateway-release.json.sig";
pub const MAX_MANIFEST: usize = 64 * 1024;
/// Debug builds, which the tests install, are ten times as large.
pub const MAX_PROGRAM: usize = if cfg!(debug_assertions) {
    512 << 20
} else {
    64 << 20
};
/// The published build of this gateway, also when a test builds it for another C library.
pub const TARGET: &str = if cfg!(target_arch = "aarch64") {
    "aarch64-unknown-linux-musl"
} else {
    "x86_64-unknown-linux-musl"
};

#[cfg(not(feature = "test-trust"))]
const KEYS: &str = include_str!("release-keys.txt");
#[cfg(feature = "test-trust")]
const KEYS: &str = include_str!("test-keys.txt");

/// The public keys a release may be signed by; one signature is enough.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TrustRoot(Vec<Vec<u8>>);

impl TrustRoot {
    pub fn compiled_in() -> Self {
        Self::parse(KEYS).unwrap_or(Self(Vec::new()))
    }

    /// Lines of a name and a public key in base64; `#` starts a comment.
    pub fn parse(text: &str) -> Option<Self> {
        text.lines()
            .filter(|line| !line.is_empty() && !line.starts_with('#'))
            .map(|line| {
                let (_name, key) = line.split_once(' ')?;
                let key = BASE64_STANDARD.decode(key).ok()?;
                (key.len() == composite::PUBLIC_KEY_LEN).then_some(key)
            })
            .collect::<Option<_>>()
            .map(Self)
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    fn verify(&self, manifest: &[u8], signature: &[u8]) -> bool {
        self.0
            .iter()
            .any(|key| composite::verify(key, manifest, CONTEXT, signature))
    }
}

/// Unknown fields are ignored, so a later release may say more to later gateways. What an old
/// gateway must not misread needs another `v`.
#[derive(Deserialize)]
struct Manifest {
    product: String,
    version: String,
    seq: u64,
    files: Vec<ManifestFile>,
}

#[derive(Deserialize)]
struct ManifestFile {
    target: String,
    sha256: String,
    size: usize,
}

/// This gateway's part of a release whose signature verified.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Release {
    pub version: String,
    /// The release commit's time in Unix seconds: a rebuild of an old commit is not newer.
    pub seq: u64,
    pub sha256: String,
    pub size: usize,
}

pub fn verify(trust: &TrustRoot, manifest: &[u8], signature: &[u8]) -> Result<Release, Refusal> {
    verify_for(TARGET, trust, manifest, signature)
}

/// Nothing is parsed before the signature verified.
pub fn verify_for(
    target: &str,
    trust: &TrustRoot,
    manifest: &[u8],
    signature: &[u8],
) -> Result<Release, Refusal> {
    if trust.is_empty() {
        return Err(Refusal::NoKey);
    }
    if !trust.verify(manifest, signature) {
        return Err(Refusal::Signature);
    }
    let json = |_| Refusal::Manifest("not JSON");
    let value: serde_json::Value = serde_json::from_slice(manifest).map_err(json)?;
    if value["v"] != 1 {
        return Err(Refusal::Manifest("an unknown format"));
    }
    let manifest: Manifest =
        serde_json::from_value(value).map_err(|_| Refusal::Manifest("a field is missing"))?;
    if manifest.product != PRODUCT {
        return Err(Refusal::Manifest("another product"));
    }
    if Version::parse(&manifest.version).is_none() {
        return Err(Refusal::Manifest("not a release version"));
    }
    let file = manifest
        .files
        .into_iter()
        .find(|file| file.target == target)
        .ok_or(Refusal::Target)?;
    let lower_hex = |b: u8| matches!(b, b'0'..=b'9' | b'a'..=b'f');
    if file.sha256.len() != 64 || !file.sha256.bytes().all(lower_hex) {
        return Err(Refusal::Manifest("not a SHA-256"));
    }
    if !(1..=MAX_PROGRAM).contains(&file.size) {
        return Err(Refusal::Manifest("the size"));
    }
    Ok(Release {
        version: manifest.version,
        seq: manifest.seq,
        sha256: file.sha256,
        size: file.size,
    })
}

/// An F10 release: `X.Y.Z-f10.N` (Stable) or `X.Y.Z-nightly.YYYYMMDD.N`. Only this exact form may
/// name a folder or enter a command.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Version {
    base: [u32; 3],
    /// The date of a nightly.
    nightly: Option<u32>,
    build: u32,
}

impl Version {
    pub fn parse(text: &str) -> Option<Self> {
        let number = |s: &str| {
            ((1..=9).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_digit()))
                .then(|| s.parse().ok())
                .flatten()
        };
        let (base, track) = text.split_once('-')?;
        let base: Vec<u32> = base.split('.').map(number).collect::<Option<_>>()?;
        let (nightly, build) = match *track.split('.').collect::<Vec<_>>() {
            ["f10", build] => (None, number(build)?),
            ["nightly", date, build] if date.len() == 8 => (Some(number(date)?), number(build)?),
            _ => return None,
        };
        Some(Self {
            base: base.try_into().ok()?,
            nightly,
            build,
        })
    }

    /// Older for certain: a nightly and a Stable compare by their `X.Y.Z` only.
    pub fn older_than(&self, other: &Self) -> bool {
        if self.nightly.is_some() == other.nightly.is_some() {
            (self.base, self.nightly, self.build) < (other.base, other.nightly, other.build)
        } else {
            self.base < other.base
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::update::testkit::{key, manifest, sign};
    use serde_json::json;

    #[test]
    fn the_shipped_keys_parse() {
        assert!(TrustRoot::parse(include_str!("release-keys.txt")).is_some());
        assert_eq!(
            TrustRoot::parse(include_str!("test-keys.txt")),
            Some(TrustRoot(vec![key().public_key()]))
        );
        assert_eq!(TrustRoot::parse("ci AAAA"), None);
    }

    #[test]
    fn without_a_key_nothing_verifies() {
        let bytes = manifest(7, b"program");
        let none = TrustRoot(Vec::new());
        assert_eq!(verify(&none, &bytes, &sign(&bytes)), Err(Refusal::NoKey));
    }

    #[test]
    fn a_listed_key_signs_and_no_other() {
        let bytes = manifest(7, b"program");
        let backup =
            composite::SigningKey::from_private_key(&composite::SigningKey::generate().unwrap())
                .unwrap();
        let ours = TrustRoot(vec![key().public_key()]);
        let release = verify(&ours, &bytes, &sign(&bytes)).unwrap();
        assert_eq!((release.seq, release.size), (7, 7));
        let theirs = backup.sign(&bytes, CONTEXT).unwrap();
        assert_eq!(verify(&ours, &bytes, &theirs), Err(Refusal::Signature));
        let both = TrustRoot(vec![key().public_key(), backup.public_key()]);
        assert_eq!(verify(&both, &bytes, &theirs).unwrap(), release);
        // Signed by a trusted key for something else.
        let other = key().sign(&bytes, b"f10-something/v1").unwrap();
        assert_eq!(verify(&ours, &bytes, &other), Err(Refusal::Signature));
        assert_eq!(verify(&ours, &bytes, b""), Err(Refusal::Signature));
    }

    #[test]
    fn a_signed_manifest_must_be_for_this_gateway() {
        let trust = TrustRoot(vec![key().public_key()]);
        let good: serde_json::Value = serde_json::from_slice(&manifest(7, b"program")).unwrap();
        let check = |pointer: &str, value: serde_json::Value| {
            let mut manifest = good.clone();
            *manifest.pointer_mut(pointer).unwrap() = value;
            let bytes = manifest.to_string().into_bytes();
            verify(&trust, &bytes, &sign(&bytes)).map(|release| release.seq)
        };
        assert_eq!(check("/seq", json!(8)), Ok(8));
        assert_eq!(check("/v", json!(2)).unwrap_err().code(), "manifest");
        assert_eq!(
            check("/product", json!("t3")).unwrap_err().code(),
            "manifest"
        );
        assert_eq!(
            check("/version", json!("1.2.3")).unwrap_err().code(),
            "manifest"
        );
        assert_eq!(check("/seq", json!(-1)).unwrap_err().code(), "manifest");
        assert_eq!(check("/files", json!([])), Err(Refusal::Target));
        let other = json!("riscv64gc-unknown-linux-musl");
        assert_eq!(check("/files/0/target", other), Err(Refusal::Target));
        for size in [0, MAX_PROGRAM + 1] {
            let refused = check("/files/0/size", json!(size));
            assert_eq!(refused.unwrap_err().code(), "manifest");
        }
        let hash = check("/files/0/sha256", json!("AB".repeat(32)));
        assert_eq!(hash.unwrap_err().code(), "manifest");
        assert_eq!(
            verify(&trust, b"no", &sign(b"no")),
            Err(Refusal::Manifest("not JSON"))
        );
    }

    #[test]
    fn versions() {
        let version = |text| Version::parse(text);
        for bad in [
            "",
            "0.1.0",
            "../x",
            "0.1.0-f10.1/..",
            "0.1-f10.1",
            "0.1.0.0-f10.1",
            "0.1.0-f10.",
            "0.1.0-f10.1\n",
            "0.1.0-nightly.2027.1",
            "0.1.0-f10.1234567890",
        ] {
            assert_eq!(version(bad), None, "{bad:?}");
        }
        let older = |a, b| version(a).unwrap().older_than(&version(b).unwrap());
        assert!(older("0.1.9-f10.9", "0.1.10-f10.1"));
        assert!(older(
            "0.1.0-nightly.20270101.9",
            "0.1.0-nightly.20270102.1"
        ));
        assert!(!older(
            "0.1.0-nightly.20270102.1",
            "0.1.0-nightly.20270102.1"
        ));
        assert!(older("0.1.0-nightly.20270102.1", "0.1.1-f10.1"));
        assert!(!older("0.1.0-f10.1", "0.1.0-nightly.20270102.1"));
        assert!(!older("0.1.0-nightly.20270102.1", "0.1.0-f10.999"));
    }
}
