//! Local ICE credentials from aws-lc's CSPRNG. str0m would draw them from fastrand, but the pwd keys
//! MESSAGE-INTEGRITY (ufrag 24 bits+, pwd 128 bits+ per RFC 8445 §5.3: 8 and 24 chars × 6 bits).

use aws_lc_rs::error::Unspecified;
use aws_lc_rs::rand::{SecureRandom, SystemRandom};
use str0m::IceCreds;

pub fn random() -> Result<IceCreds, Unspecified> {
    let rng = SystemRandom::new();
    Ok(IceCreds {
        ufrag: token(&rng, 8)?,
        pass: token(&rng, 24)?,
    })
}

fn token(rng: &SystemRandom, len: usize) -> Result<String, Unspecified> {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut bytes = vec![0u8; len];
    rng.fill(&mut bytes)?;
    Ok(bytes
        .iter()
        .map(|b| ALPHABET[(b & 63) as usize] as char)
        .collect())
}

#[cfg(test)]
mod tests {
    #[test]
    fn fresh_credentials_of_the_rfc_lengths() {
        let (a, b) = (super::random().unwrap(), super::random().unwrap());
        assert_eq!((a.ufrag.len(), a.pass.len()), (8, 24));
        assert_ne!(a.pass, b.pass);
    }
}
