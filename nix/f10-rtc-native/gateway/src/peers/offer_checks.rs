//! Checks on an offer before str0m sees it (design §3.3): the client must leave the DTLS role to
//! the gateway (`a=setup:actpass`, so only dimpl's 1.3 server path is reachable) and pin its
//! certificate with exactly one sha-256 fingerprint, which str0m then enforces.

use f10_rtc_core::sdp_checks;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OfferRefusal {
    /// `a=setup` missing, repeated, or not `actpass`.
    Setup,
    /// Not exactly one well-formed `a=fingerprint:sha-256` line.
    Fingerprint,
    /// str0m could not parse the offer, or refused it.
    Sdp,
    /// str0m's answer would make the gateway the DTLS client.
    Role,
    /// No address to gather a candidate on.
    NoAddress,
    /// Building the `Rtc` failed (CSPRNG) or panicked.
    Internal,
}

pub fn check_offer(sdp: &str) -> Result<(), OfferRefusal> {
    if sdp_checks::setup(sdp) != Some("actpass") {
        return Err(OfferRefusal::Setup);
    }
    if !sdp_checks::fingerprint_ok(sdp) {
        return Err(OfferRefusal::Fingerprint);
    }
    Ok(())
}

/// The gateway's answer must say `passive`: the gateway is the DTLS server.
pub fn check_answer(sdp: &str) -> Result<(), OfferRefusal> {
    match sdp_checks::setup(sdp) {
        Some("passive") => Ok(()),
        _ => Err(OfferRefusal::Role),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const FP: &str = "AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89";

    fn offer(setup: &str, fingerprint: &str) -> String {
        format!(
            "v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n{fingerprint}a=setup:{setup}\r\n"
        )
    }

    #[test]
    fn only_actpass_with_one_sha256_fingerprint() {
        let fp = format!("a=fingerprint:sha-256 {FP}\r\n");
        assert_eq!(check_offer(&offer("actpass", &fp)), Ok(()));
        for setup in ["passive", "active", "holdconn", "ACTPASS"] {
            assert_eq!(
                check_offer(&offer(setup, &fp)),
                Err(OfferRefusal::Setup),
                "{setup}"
            );
        }
        let twice = format!("{}a=setup:actpass\r\n", offer("actpass", &fp));
        assert_eq!(check_offer(&twice), Err(OfferRefusal::Setup));
        assert_eq!(check_offer("v=0\r\n"), Err(OfferRefusal::Setup));
        assert_eq!(
            check_offer(&offer("actpass", "")),
            Err(OfferRefusal::Fingerprint)
        );
        let sha1 =
            "a=fingerprint:sha-1 AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89:AB:CD:EF:01\r\n";
        assert_eq!(
            check_offer(&offer("actpass", sha1)),
            Err(OfferRefusal::Fingerprint)
        );
        let both = format!("{fp}{sha1}");
        assert_eq!(
            check_offer(&offer("actpass", &both)),
            Err(OfferRefusal::Fingerprint)
        );
    }

    #[test]
    fn answer_must_be_passive() {
        assert_eq!(check_answer("a=setup:passive\r\n"), Ok(()));
        assert_eq!(check_answer("a=setup:active\r\n"), Err(OfferRefusal::Role));
        assert_eq!(check_answer("v=0\r\n"), Err(OfferRefusal::Role));
    }
}
