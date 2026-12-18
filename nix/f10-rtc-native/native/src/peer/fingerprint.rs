//! The answer must carry the remote certificate's fingerprint as exactly one sha-256 line. str0m
//! then verifies the DTLS certificate against it. Verification is never turned off:
//! tests/guards.rs fails if this crate's source names str0m's switch for it.

/// Whether `sdp` has exactly one `a=fingerprint:` line and it is a well-formed sha-256 one.
pub(crate) fn answer_fingerprint_ok(sdp: &str) -> bool {
    let mut lines = sdp
        .lines()
        .map(str::trim_end)
        .filter(|l| l.starts_with("a=fingerprint:"));
    let (Some(line), None) = (lines.next(), lines.next()) else {
        return false;
    };
    let mut parts = line["a=fingerprint:".len()..].split_whitespace();
    let (Some(alg), Some(value), None) = (parts.next(), parts.next(), parts.next()) else {
        return false;
    };
    let bytes: Vec<&str> = value.split(':').collect();
    let well_formed = bytes.len() == 32
        && bytes
            .iter()
            .all(|b| b.len() == 2 && b.bytes().all(|c| c.is_ascii_hexdigit()));
    alg.eq_ignore_ascii_case("sha-256") && well_formed
}

#[cfg(test)]
mod tests {
    use super::*;

    const FP: &str = "AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89";

    #[test]
    fn requires_one_sha256_fingerprint() {
        let ok = format!(
            "v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=fingerprint:sha-256 {FP}\r\n"
        );
        assert!(answer_fingerprint_ok(&ok));
        assert!(answer_fingerprint_ok(&ok.replace("sha-256", "SHA-256")));
        assert!(!answer_fingerprint_ok("v=0\r\n"));
        assert!(!answer_fingerprint_ok(&ok.replace("sha-256", "sha-1")));
        assert!(!answer_fingerprint_ok(&format!(
            "{ok}a=fingerprint:sha-256 {FP}\r\n"
        )));
        assert!(!answer_fingerprint_ok(&format!(
            "{ok}a=fingerprint:sha-1 AB:CD\r\n"
        )));
        assert!(!answer_fingerprint_ok(&ok.replace(":89\r\n", "\r\n")));
        assert!(!answer_fingerprint_ok(
            &ok.replace("AB:CD:EF:01", "AB:CD:EF:0G")
        ));
        assert!(!answer_fingerprint_ok(
            &ok.replace(FP, &format!("{FP} extra"))
        ));
    }
}
