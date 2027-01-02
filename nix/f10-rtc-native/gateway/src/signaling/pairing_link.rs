//! Pairing links (`https://<web app>/pair#token=…&env=…&sig=…&kem=…&nt=…&mb=…`), guest links (the
//! same with `/guest` and `&g=<share id>`, so no client takes one for a pairing link), pairing
//! codes, compressed points, and the URL rules of `packages/contracts/src/rtc.ts` for the URLs the
//! gateway stores. Same output as `formatRtcPairingLink` (the shared fixtures check it).

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

use aws_lc_rs::rand::{SecureRandom, SystemRandom};
use f10_rtc_crypto::PUBLIC_KEY_LEN;

use super::frames::b64url_encode;
use super::keys::wipe_string;
use super::payload::{is_mailbox_topic, js_trim};
use crate::store::is_share_id;

pub const PAIRING_CODE_ALPHABET: &[u8] = b"23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
pub const PAIRING_CODE_LENGTH: usize = 12;

/// A fresh 60-bit code in the issued format. The alphabet has 32 symbols, so `byte % 32` is
/// unbiased.
pub fn generate_code() -> Option<String> {
    let mut bytes = [0u8; PAIRING_CODE_LENGTH];
    SystemRandom::new().fill(&mut bytes).ok()?;
    Some(
        bytes
            .iter()
            .map(|byte| char::from(PAIRING_CODE_ALPHABET[usize::from(*byte) % 32]))
            .collect(),
    )
}

/// The issued form of a code (people type `XXXX-XXXX-XXXX`), or `None` if it isn't one.
pub fn canonical_code(code: &str) -> Option<String> {
    let compact: String = code
        .chars()
        .filter(|c| !c.is_whitespace() && *c != '-')
        .flat_map(char::to_uppercase)
        .collect();
    (compact.len() == PAIRING_CODE_LENGTH
        && compact.bytes().all(|b| PAIRING_CODE_ALPHABET.contains(&b)))
    .then_some(compact)
}

/// `0x04 ‖ x ‖ y` → `0x02|0x03 ‖ x` (the caller's own, valid keys).
pub fn compress_point(raw: &[u8; PUBLIC_KEY_LEN]) -> Option<String> {
    if raw[0] != 0x04 {
        return None;
    }
    let mut out = [0u8; 49];
    out[0] = if raw[PUBLIC_KEY_LEN - 1] & 1 == 1 {
        0x03
    } else {
        0x02
    };
    out[1..].copy_from_slice(&raw[1..49]);
    Some(b64url_encode(&out))
}

/// The fragment of a pairing link, in link order. `token` is the pairing code: wiped on drop,
/// never in `Debug`.
#[derive(Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct LinkFragment {
    pub token: String,
    pub env: String,
    pub sig: String,
    pub kem: String,
    pub nt: String,
    pub mb: String,
    /// The share id, in a guest link.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub g: Option<String>,
}

impl Drop for LinkFragment {
    fn drop(&mut self) {
        wipe_string(&mut self.token);
    }
}

impl std::fmt::Debug for LinkFragment {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("LinkFragment")
            .field("env", &self.env)
            .field("nt", &self.nt)
            .field("mb", &self.mb)
            .field("g", &self.g)
            .finish_non_exhaustive()
    }
}

/// `encodeURIComponent`, keeping `:` and `/` (legal in a fragment; smaller QR codes).
fn encode_value(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        let keep = byte.is_ascii_alphanumeric()
            || matches!(
                byte,
                b'-' | b'_' | b'.' | b'!' | b'~' | b'*' | b'\'' | b'(' | b')' | b':' | b'/'
            );
        if keep {
            out.push(char::from(byte));
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

/// `None` unless `web_app_url` passes [`normalize_service_url`] and the fragment is well formed.
pub fn format_link(web_app_url: &str, fragment: &LinkFragment) -> Option<String> {
    let base = normalize_service_url(web_app_url)?;
    if canonical_code(&fragment.token).as_deref() != Some(fragment.token.as_str())
        || js_trim(&fragment.env).is_empty()
        || fragment.env != js_trim(&fragment.env)
        || fragment.sig.len() != 66
        || fragment.kem.len() != 66
        || normalize_service_url(&fragment.nt).is_none()
        || !is_mailbox_topic(&fragment.mb)
        || fragment.g.as_deref().is_some_and(|g| !is_share_id(g))
    {
        return None;
    }
    let base = if base.ends_with('/') {
        base
    } else {
        format!("{base}/")
    };
    let mut fields = vec![
        ("token", &fragment.token),
        ("env", &fragment.env),
        ("sig", &fragment.sig),
        ("kem", &fragment.kem),
        ("nt", &fragment.nt),
        ("mb", &fragment.mb),
    ];
    fields.extend(fragment.g.as_ref().map(|g| ("g", g)));
    let query = fields
        .iter()
        .map(|(key, value)| format!("{key}={}", encode_value(value)))
        .collect::<Vec<_>>()
        .join("&");
    let page = if fragment.g.is_some() {
        "guest"
    } else {
        "pair"
    };
    Some(format!("{base}{page}#{query}"))
}

/// A full pairing link as the link without its code, and the code as `XXXX-XXXX-XXXX`: what people
/// see, so that a leaked link can't pair. `splitRtcPairingLink` does the same for the apps.
pub fn split_code(url: &str) -> Option<(String, String)> {
    let (base, fragment) = url.split_once('#')?;
    let (tokens, rest): (Vec<&str>, Vec<&str>) = fragment
        .split('&')
        .partition(|field| field.starts_with("token="));
    let [token] = tokens[..] else { return None };
    let code = canonical_code(token.strip_prefix("token=")?)?;
    let code = format!("{}-{}-{}", &code[..4], &code[4..8], &code[8..]);
    Some((format!("{base}#{}", rest.join("&")), code))
}

fn is_dns_label(label: &str) -> bool {
    let bytes = label.as_bytes();
    (1..=63).contains(&bytes.len())
        && bytes[0].is_ascii_alphanumeric()
        && bytes[bytes.len() - 1].is_ascii_alphanumeric()
        && bytes
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || *b == b'-')
}

/// A DNS name whose last label is not numeric (`10.1`, `0x7f000001` are IPv4 forms).
fn is_dns_name(host: &str) -> bool {
    let last = host.rsplit('.').next().unwrap_or("");
    let numeric = last.bytes().all(|b| b.is_ascii_digit())
        || last.split_at_checked(2).is_some_and(|(prefix, rest)| {
            prefix.eq_ignore_ascii_case("0x") && rest.bytes().all(|b| b.is_ascii_hexdigit())
        });
    host.len() <= 253 && host.split('.').all(is_dns_label) && !numeric
}

/// Dotted quad, no leading zeros (some resolvers read `010` as octal).
fn is_ipv4(host: &str) -> bool {
    let octets: Vec<&str> = host.split('.').collect();
    octets.len() == 4
        && octets.iter().all(|octet| {
            !octet.is_empty()
                && octet.len() <= 3
                && octet.bytes().all(|b| b.is_ascii_digit())
                && (octet.len() == 1 || !octet.starts_with('0'))
                && octet.parse::<u16>().is_ok_and(|value| value <= 255)
        })
}

/// A `[…]` IPv6 literal without a zone id.
fn bracketed_ipv6(host: &str) -> Option<Ipv6Addr> {
    let inner = host.strip_prefix('[')?.strip_suffix(']')?;
    if !inner.contains(':')
        || !inner
            .bytes()
            .all(|b| b.is_ascii_hexdigit() || b == b':' || b == b'.')
    {
        return None;
    }
    inner.parse().ok()
}

fn is_well_formed_host(host: &str) -> bool {
    if host.starts_with('[') {
        bracketed_ipv6(host).is_some()
    } else {
        is_ipv4(host) || is_dns_name(host)
    }
}

/// Loopback, unspecified or `localhost`: never a STUN server that can report a public address.
fn is_local_only_host(host: &str) -> bool {
    if let Some(ip) = bracketed_ipv6(host) {
        let mapped = ip.to_ipv4_mapped();
        return ip.is_unspecified()
            || ip.is_loopback()
            || mapped.is_some_and(|v4| v4.octets()[0] == 127 || v4 == Ipv4Addr::UNSPECIFIED);
    }
    let lower = host.to_ascii_lowercase();
    lower == "localhost"
        || lower.ends_with(".localhost")
        || lower == "0.0.0.0"
        || lower.starts_with("127.")
}

/// `(host, port)` from `host[:port]`, host a bracketed IPv6 literal or a name without `:`/`[`/`]`.
fn split_host_port(value: &str) -> Option<(&str, Option<&str>)> {
    if value.starts_with('[') {
        let end = value.find(']')?;
        let (host, rest) = value.split_at(end + 1);
        if !host[1..host.len() - 1]
            .bytes()
            .all(|b| b.is_ascii_hexdigit() || b == b':' || b == b'.')
        {
            return None;
        }
        return match rest {
            "" => Some((host, None)),
            _ => Some((host, Some(rest.strip_prefix(':')?))),
        };
    }
    let (host, port) = match value.split_once(':') {
        Some((host, port)) => (host, Some(port)),
        None => (value, None),
    };
    (!host.is_empty() && !host.contains(['[', ']', ':'])).then_some((host, port))
}

/// Port 1–65535 written `[1-9]\d{0,4}`.
fn parse_port(port: &str) -> Option<u16> {
    (!port.is_empty()
        && port.len() <= 5
        && !port.starts_with('0')
        && port.bytes().all(|b| b.is_ascii_digit()))
    .then(|| port.parse::<u16>().ok())
    .flatten()
    .filter(|port| *port > 0)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StunProblem {
    Format,
    Local,
}

/// `rtcStunUrlProblem`: `stun:<host>[:<port>]`, no `stuns:`, query, user info or zone id.
pub fn stun_url_problem(value: &str) -> Option<StunProblem> {
    let Some((host, port)) = value.strip_prefix("stun:").and_then(split_host_port) else {
        return Some(StunProblem::Format);
    };
    if port.is_some_and(|port| parse_port(port).is_none()) || !is_well_formed_host(host) {
        return Some(StunProblem::Format);
    }
    is_local_only_host(host).then_some(StunProblem::Local)
}

/// `isRtcHostPort`: `host:port`, port 1–65535.
pub fn is_host_port(value: &str) -> bool {
    matches!(split_host_port(value), Some((host, Some(port))) if parse_port(port).is_some() && is_well_formed_host(host))
}

/// The webhook listener address: `host:port` with an IP literal or `localhost` (a DNS name would
/// make the bind target depend on resolution), never a wildcard host or a privileged port. An
/// IPv4-mapped address is judged as IPv4: Linux binds `[::ffff:0.0.0.0]` to every IPv4 address.
pub fn is_hooks_listen(value: &str) -> bool {
    let Some((host, Some(port))) = split_host_port(value) else {
        return false;
    };
    let ip = if host == "localhost" {
        None
    } else if let Some(v6) = bracketed_ipv6(host) {
        Some(v6.to_ipv4_mapped().map_or(IpAddr::V6(v6), IpAddr::V4))
    } else if is_ipv4(host) {
        host.parse::<Ipv4Addr>().ok().map(IpAddr::V4)
    } else {
        return false;
    };
    ip.is_none_or(|ip| !ip.is_unspecified()) && parse_port(port).is_some_and(|port| port >= 1024)
}

fn path_ok(path: &str) -> bool {
    let mut bytes = path.bytes();
    while let Some(b) = bytes.next() {
        let ok = b.is_ascii_alphanumeric()
            || matches!(
                b,
                b'/' | b'-'
                    | b'.'
                    | b'_'
                    | b'~'
                    | b'!'
                    | b'$'
                    | b'&'
                    | b'\''
                    | b'('
                    | b')'
                    | b'*'
                    | b'+'
                    | b','
                    | b';'
                    | b'='
                    | b':'
                    | b'@'
            );
        if b == b'%' {
            let (Some(h), Some(l)) = (bytes.next(), bytes.next()) else {
                return false;
            };
            if !h.is_ascii_hexdigit() || !l.is_ascii_hexdigit() {
                return false;
            }
        } else if !ok {
            return false;
        }
    }
    // WHATWG resolves dot segments (and their %2e forms); refuse them instead.
    path.split('/').all(|segment| {
        let lower = segment.to_ascii_lowercase().replace("%2e", ".");
        lower != "." && lower != ".."
    })
}

/// An ntfy or web app URL as `isAllowedRtcServiceUrl` accepts it (`https:` anywhere, `http:` only
/// to loopback; no credentials, query or fragment), normalized to the WHATWG `href`. Stricter
/// than WHATWG on purpose: ASCII hosts only, no IPv6 literal but `[::1]`, no dot segments, no
/// leading-zero ports. `None` for anything else.
pub fn normalize_service_url(value: &str) -> Option<String> {
    if value.is_empty() || value.len() > 2_048 || !value.bytes().all(|b| b.is_ascii_graphic()) {
        return None;
    }
    let (scheme, rest) = value.split_once("://")?;
    let scheme = scheme.to_ascii_lowercase();
    if scheme != "https" && scheme != "http" {
        return None;
    }
    let (authority, path) = match rest.find('/') {
        Some(index) => rest.split_at(index),
        None => (rest, "/"),
    };
    if authority.contains(['@', '?', '#', '\\'])
        || path.contains(['?', '#', '\\'])
        || !path_ok(path)
    {
        return None;
    }
    let (host, port) = split_host_port(authority)?;
    let host = host.to_ascii_lowercase();
    let loopback =
        host == "localhost" || host == "[::1]" || (is_ipv4(&host) && host.starts_with("127."));
    let host_ok = if host.starts_with('[') {
        host == "[::1]"
    } else {
        is_ipv4(&host) || is_dns_name(&host)
    };
    if !host_ok || (scheme == "http" && !loopback) {
        return None;
    }
    let port = match port {
        None => None,
        Some(port) => {
            let port = parse_port(port)?;
            let default = if scheme == "https" { 443 } else { 80 };
            (port != default).then_some(port)
        }
    };
    let port = port.map(|port| format!(":{port}")).unwrap_or_default();
    Some(format!("{scheme}://{host}{port}{path}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn codes() {
        let code = generate_code().unwrap();
        assert_eq!(canonical_code(&code).as_deref(), Some(code.as_str()));
        assert_eq!(
            canonical_code("2345-6789-abcd").as_deref(),
            Some("23456789ABCD")
        );
        assert_eq!(canonical_code("23456789ABC1"), None);
        assert_eq!(canonical_code("23456789ABCDE"), None);
    }

    #[test]
    fn splits_the_code_from_the_link() {
        let (link, code) =
            split_code("https://f10.example/pair#token=23456789ABCD&env=e&mb=m").unwrap();
        assert_eq!(link, "https://f10.example/pair#env=e&mb=m");
        assert_eq!(code, "2345-6789-ABCD");
        assert_eq!(canonical_code(&code).as_deref(), Some("23456789ABCD"));
        for bad in [
            "#env=e",
            "#token=short&env=e",
            "#token=23456789ABCD&token=23456789ABCD",
            "",
        ] {
            assert_eq!(split_code(&format!("https://f10.example/pair{bad}")), None);
        }
    }

    #[test]
    fn service_urls() {
        let ok = |input: &str, href: &str| {
            assert_eq!(
                normalize_service_url(input).as_deref(),
                Some(href),
                "{input}"
            )
        };
        ok("https://ntfy.example.org", "https://ntfy.example.org/");
        ok(
            "HTTPS://NTFY.Example.org:443/a/",
            "https://ntfy.example.org/a/",
        );
        ok(
            "https://app.example.org:8443/f10",
            "https://app.example.org:8443/f10",
        );
        ok("http://localhost:8080", "http://localhost:8080/");
        ok("http://127.0.0.1/", "http://127.0.0.1/");
        ok("http://[::1]:3000/x", "http://[::1]:3000/x");
        for bad in [
            "http://example.org",
            "https://user@example.org",
            "https://example.org/?q",
            "https://example.org/#f",
            "https://example.org/a/../b",
            "https://example.org/%2E%2E/b",
            "https://example.org:0443",
            "https://127.1",
            "https://[2001:db8::1]/",
            "ftp://example.org",
            "https://exa mple.org",
            "https://ex%41mple.org",
            "https://",
            "",
        ] {
            assert_eq!(normalize_service_url(bad), None, "{bad}");
        }
    }

    #[test]
    fn stun_and_listen() {
        assert_eq!(stun_url_problem("stun:stun.f10code.app:443"), None);
        assert_eq!(stun_url_problem("stun:[2001:db8::1]:3478"), None);
        assert_eq!(stun_url_problem("stun:127.0.0.1"), Some(StunProblem::Local));
        assert_eq!(
            stun_url_problem("stun:[::ffff:127.0.0.1]"),
            Some(StunProblem::Local)
        );
        assert_eq!(stun_url_problem("stun:host:0"), Some(StunProblem::Format));
        assert_eq!(stun_url_problem("stuns:host"), Some(StunProblem::Format));
        // A device may send this; slicing it by bytes panicked.
        assert_eq!(stun_url_problem("stun:€x"), Some(StunProblem::Format));
        assert_eq!(stun_url_problem("stun:h.0x7f"), Some(StunProblem::Format));
        assert_eq!(
            stun_url_problem("stun:010.0.0.1"),
            Some(StunProblem::Format)
        );
        assert!(is_hooks_listen("127.0.0.1:8787"));
        assert!(is_hooks_listen("[::1]:8787"));
        assert!(!is_hooks_listen("0.0.0.0:8787"));
        assert!(!is_hooks_listen("[::]:8787"));
        assert!(!is_hooks_listen("127.0.0.1:80"));
        assert!(!is_hooks_listen("127.0.0.1"));
        assert!(is_hooks_listen("localhost:8787"));
        assert!(is_hooks_listen("192.168.1.20:8787"));
        assert!(is_hooks_listen("[::ffff:127.0.0.1]:8787"));
        for wildcard in [
            "[::ffff:0.0.0.0]:8787",
            "[::ffff:0:0]:8787",
            "[0:0:0:0:0:0:0:0]:8787",
            "[::0.0.0.0]:8787",
        ] {
            assert!(!is_hooks_listen(wildcard), "{wildcard}");
        }
        for name in [
            "hooks.example.org:8787",
            "LOCALHOST:8787",
            "app.localhost:8787",
            "0x7f000001:8787",
            "127.1:8787",
            "[fe80::1%eth0]:8787",
            "localhost:1023",
        ] {
            assert!(!is_hooks_listen(name), "{name}");
        }
    }
}
