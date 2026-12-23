//! Signed self-update. Node fetches a release and names it on the link; it is assumed hostile, so
//! nothing it says or stages counts until [`release`] verified it. [`stage`] copies the program into
//! `<state>/bin`, which Node can't reach, [`record`] keeps what is installed and what is on trial,
//! and the event loop hands the process over.

use aws_lc_rs::digest::{Context, SHA256, digest};

pub mod record;
pub mod release;
pub mod stage;
#[cfg(test)]
pub(crate) mod testkit;

/// Why a staged release isn't installed. Node gets the code in STAGE_RESULT.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Refusal {
    /// No release key is compiled in: nothing can ever verify.
    NoKey,
    /// Something else updates this gateway: apt, the Flatpak, a developer.
    NotCovered,
    /// Another staged release is being checked, or this Node staged too many.
    Busy,
    Version,
    /// The release or its signature isn't in the runtime folder.
    Missing,
    Signature,
    Manifest(&'static str),
    /// The release has no program for this processor.
    Target,
    NotNewer {
        seq: u64,
        floor: u64,
    },
    /// This release was tried and taken back.
    FailedBefore,
    /// The staged program isn't the signed one.
    Hash,
    SelfCheck(String),
    /// The new gateway and the running Node share no link protocol.
    Incompatible,
    /// Node's files could not be read in time.
    TimedOut,
    Io(String),
}

impl Refusal {
    pub fn code(&self) -> &'static str {
        match self {
            Self::NoKey => "no_key",
            Self::NotCovered => "not_covered",
            Self::Busy => "busy",
            Self::Version => "version",
            Self::Missing => "missing",
            Self::Signature => "signature",
            Self::Manifest(_) => "manifest",
            Self::Target => "target",
            Self::NotNewer { .. } => "not_newer",
            Self::FailedBefore => "failed_before",
            Self::Hash => "hash",
            Self::SelfCheck(_) => "self_check",
            Self::Incompatible => "incompatible",
            Self::TimedOut => "timeout",
            Self::Io(_) => "io",
        }
    }

    /// Worth a warning to the user. The rest is a normal answer, or says that Node should fetch
    /// the release again.
    pub fn is_failure(&self) -> bool {
        matches!(
            self,
            Self::Signature
                | Self::Manifest(_)
                | Self::Target
                | Self::Hash
                | Self::SelfCheck(_)
                | Self::Incompatible
                | Self::TimedOut
                | Self::Io(_)
        )
    }
}

impl std::fmt::Display for Refusal {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::NoKey => f.write_str("this build trusts no release key"),
            Self::NotCovered => f.write_str("this install is updated another way"),
            Self::Busy => f.write_str("another release is being checked"),
            Self::Version => f.write_str("not a release version"),
            Self::Missing => f.write_str("the signed release is not there"),
            Self::Signature => f.write_str("the signature does not verify"),
            Self::Manifest(what) => write!(f, "invalid release: {what}"),
            Self::Target => f.write_str("it has no gateway for this processor"),
            Self::NotNewer { seq, floor } => {
                write!(f, "release {seq} is not newer than {floor}")
            }
            Self::FailedBefore => f.write_str("it was tried before and did not work"),
            Self::Hash => f.write_str("the program is not the signed one"),
            Self::SelfCheck(why) => write!(f, "the new gateway failed its check: {why}"),
            Self::Incompatible => f.write_str("the new gateway can't talk to the running server"),
            Self::TimedOut => f.write_str("the release could not be read in time"),
            Self::Io(why) => f.write_str(why),
        }
    }
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

pub fn sha256(bytes: &[u8]) -> String {
    hex(digest(&SHA256, bytes).as_ref())
}

fn sha256_of(mut file: std::fs::File) -> std::io::Result<String> {
    use std::io::Read as _;
    let mut context = Context::new(&SHA256);
    let mut buf = vec![0; 1 << 20];
    loop {
        match file.read(&mut buf)? {
            0 => return Ok(hex(context.finish().as_ref())),
            n => context.update(&buf[..n]),
        }
    }
}

/// What `f10-gateway self-check` prints, once it knows that this program works on `state`.
pub fn self_check(state: &std::path::Path) -> Result<String, String> {
    // It reads the environment's keys, and Node runs beside it.
    crate::fence::harden_gateway();
    if crate::fence::enforced(false, &|name| std::env::var_os(name)) {
        crate::fence::check_state_path(state)?;
    }
    crate::store::file::check(state).map_err(|error| error.to_string())?;
    serde_json::to_string(&stage::SelfCheck {
        target: release::TARGET.into(),
        link_protocol: crate::run::link::PROTOCOL,
    })
    .map_err(|error| error.to_string())
}

/// The version of this program, for `--version`.
pub fn installed_version() -> String {
    record::Updates::describe(release::TrustRoot::compiled_in()).version()
}
