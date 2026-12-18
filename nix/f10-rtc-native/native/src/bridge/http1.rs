//! The little HTTP/1.1 the bridge speaks: one request head in, a response head out. Strict on
//! purpose: anything unusual is a refusal, never a guess.

/// Native loaders send a few hundred bytes; a larger head is refused (431).
pub const MAX_HEAD: usize = 8 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Method {
    Get = 1,
    Head = 2,
}

/// A header that must appear at most once appeared more often.
#[derive(Debug, PartialEq, Eq)]
pub struct Duplicate;

/// A request head that parsed, before any of the bridge's checks.
#[derive(Debug, Default)]
pub struct Head<'a> {
    pub method: &'a str,
    pub target: &'a str,
    pub http11: bool,
    pub headers: Vec<(&'a str, &'a str)>,
}

impl<'a> Head<'a> {
    /// The value of the only header called `name`; `Err` when there are several.
    pub fn one(&self, name: &str) -> Result<Option<&'a str>, Duplicate> {
        let mut found = self
            .headers
            .iter()
            .filter(|(n, _)| n.eq_ignore_ascii_case(name));
        let first = found.next().map(|(_, v)| *v);
        if found.next().is_some() {
            return Err(Duplicate);
        }
        Ok(first)
    }

    pub fn has(&self, name: &str) -> bool {
        self.headers
            .iter()
            .any(|(n, _)| n.eq_ignore_ascii_case(name))
    }

    /// Whether the client asked to close after this response (or can't keep alive: HTTP/1.0).
    pub fn wants_close(&self) -> bool {
        !self.http11
            || self
                .headers
                .iter()
                .filter(|(n, _)| n.eq_ignore_ascii_case("connection"))
                .flat_map(|(_, v)| v.split(','))
                .any(|t| t.trim().eq_ignore_ascii_case("close"))
    }
}

/// Where the head ends (after `\r\n\r\n`) in `buf`, if it does.
pub fn head_end(buf: &[u8]) -> Option<usize> {
    buf.windows(4).position(|w| w == b"\r\n\r\n").map(|i| i + 4)
}

fn is_tchar(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b"!#$%&'*+-.^_`|~".contains(&b)
}

pub fn is_token(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(is_tchar)
}

/// Visible ASCII, space and tab: no control characters, no obs-text.
pub fn is_field_value(s: &str) -> bool {
    s.bytes().all(|b| b == b'\t' || (0x20..0x7f).contains(&b))
}

/// Parses `head` (ending in the blank line). `None` for anything malformed: bare CR or LF, folded
/// lines, non-token names, control characters in values, an unknown HTTP version.
pub fn parse(head: &[u8]) -> Option<Head<'_>> {
    let text = std::str::from_utf8(head).ok()?;
    let text = text.strip_suffix("\r\n\r\n")?;
    let mut lines = text.split("\r\n");
    let request_line = lines.next()?;
    if request_line.contains(['\r', '\n']) {
        return None;
    }
    let mut parts = request_line.split(' ');
    let (method, target, version) = (parts.next()?, parts.next()?, parts.next()?);
    if parts.next().is_some() || !is_token(method) || target.is_empty() {
        return None;
    }
    let http11 = match version {
        "HTTP/1.1" => true,
        "HTTP/1.0" => false,
        _ => return None,
    };
    let mut headers = Vec::new();
    for line in lines {
        if line.contains(['\r', '\n']) {
            return None;
        }
        let (name, value) = line.split_once(':')?;
        if !is_token(name) {
            return None;
        }
        let value = value.trim_matches([' ', '\t']);
        if !is_field_value(value) {
            return None;
        }
        headers.push((name, value));
    }
    Some(Head {
        method,
        target,
        http11,
        headers,
    })
}

/// Why a request path can't be forwarded. Every refusal answers the same 404.
fn is_path_char(b: u8, in_query: bool) -> bool {
    // RFC 3986 unreserved, sub-delims, `:`, `@`, `/`, `?` and `%` (checked below). URL parsing
    // escapes `'` in a query, so it is refused there ("Isabella's.png" is a fine file name).
    b.is_ascii_alphanumeric() || b"-._~!$&()*+,;=:@/?%".contains(&b) || (b == b'\'' && !in_query)
}

/// Whether `rest` (path and query after the secret, as received) may be forwarded: at least as
/// strict as `isLoopbackReadPath` in packages/shared/src/rtc/loopback.ts, which JS applies again.
/// Refuses `//`, dot segments, percent-encoded `/` `\` `.` and control characters, malformed
/// escapes, fragments and any character URL parsing would rewrite.
pub fn is_forwardable_path(rest: &str) -> bool {
    if !rest.starts_with('/') || rest.contains("//") {
        return false;
    }
    let bytes = rest.as_bytes();
    let mut i = 0;
    let mut in_query = false;
    while i < bytes.len() {
        let b = bytes[i];
        if !is_path_char(b, in_query) {
            return false;
        }
        in_query |= b == b'?';
        if b == b'%' {
            let hex = |b: u8| (b as char).to_digit(16);
            let (Some(hi), Some(lo)) = (
                bytes.get(i + 1).copied().and_then(hex),
                bytes.get(i + 2).copied().and_then(hex),
            ) else {
                return false;
            };
            let decoded = (hi * 16 + lo) as u8;
            if matches!(decoded, b'/' | b'\\' | b'.' | 0x7f) || decoded < 0x20 {
                return false;
            }
            i += 3;
            continue;
        }
        i += 1;
    }
    let path = rest.split_once('?').map_or(rest, |(p, _)| p);
    !path
        .split('/')
        .any(|segment| segment == "." || segment == "..")
}

/// The read-only server routes an environment secret reaches: signed assets and the read-aloud
/// stream (with its signed query). Mirrors `isLoopbackReadPath`; keep the two in step.
pub fn is_env_read_path(rest: &str) -> bool {
    const ASSETS: &str = "/api/assets/";
    const SPEECH_AUDIO: &str = "/api/voice/synthesis/audio";
    let (path, query) = rest
        .split_once('?')
        .map_or((rest, None), |(p, q)| (p, Some(q)));
    path.starts_with(ASSETS) || (path == SPEECH_AUDIO && query.is_some_and(|q| !q.is_empty()))
}

pub fn reason(status: u16) -> &'static str {
    match status {
        200 => "OK",
        204 => "No Content",
        206 => "Partial Content",
        301 => "Moved Permanently",
        302 => "Found",
        304 => "Not Modified",
        307 => "Temporary Redirect",
        308 => "Permanent Redirect",
        400 => "Bad Request",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        408 => "Request Timeout",
        416 => "Range Not Satisfiable",
        421 => "Misdirected Request",
        431 => "Request Header Fields Too Large",
        500 => "Internal Server Error",
        502 => "Bad Gateway",
        503 => "Service Unavailable",
        504 => "Gateway Timeout",
        505 => "HTTP Version Not Supported",
        _ => "",
    }
}

/// Response headers the bridge owns: framing and connection management, and the ones it forces.
pub fn is_reserved_response_header(name: &str) -> bool {
    [
        "connection",
        "keep-alive",
        "proxy-connection",
        "transfer-encoding",
        "te",
        "trailer",
        "upgrade",
        "referrer-policy",
        "x-content-type-options",
    ]
    .iter()
    .any(|h| name.eq_ignore_ascii_case(h))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_a_loader_request() {
        let head = parse(
            b"GET /s/api/assets/x.png HTTP/1.1\r\nHost: 127.0.0.1:1\r\nRange: bytes=0-\r\n\r\n",
        )
        .unwrap();
        assert_eq!(head.method, "GET");
        assert_eq!(head.target, "/s/api/assets/x.png");
        assert!(head.http11 && !head.wants_close());
        assert_eq!(head.one("range"), Ok(Some("bytes=0-")));
        assert_eq!(head.one("accept"), Ok(None));
    }

    #[test]
    fn refuses_malformed_heads() {
        for head in [
            &b"GET / HTTP/1.1\nHost: x\r\n\r\n"[..],
            b"GET / HTTP/1.1\r\nHost: x\n\r\n\r\n",
            b"GET / HTTP/1.1\r\n Host: x\r\n\r\n",
            b"GET / HTTP/1.1\r\nHo st: x\r\n\r\n",
            b"GET / HTTP/1.1\r\nHost: x\x01\r\n\r\n",
            b"GET / HTTP/1.1\r\nHost: \xc3\xa9\r\n\r\n",
            b"GET  / HTTP/1.1\r\n\r\n",
            b"GET / HTTP/2\r\n\r\n",
            b"GET / HTTP/1.1 x\r\n\r\n",
            b"GET / HTTP/1.1\r\nHost\r\n\r\n",
        ] {
            assert!(parse(head).is_none(), "{:?}", String::from_utf8_lossy(head));
        }
    }

    #[test]
    fn connection_close_and_http10() {
        let close = parse(b"GET / HTTP/1.1\r\nConnection: keep-alive, Close\r\n\r\n").unwrap();
        assert!(close.wants_close());
        assert!(parse(b"GET / HTTP/1.0\r\n\r\n").unwrap().wants_close());
    }

    #[test]
    fn forwards_what_the_shared_rule_forwards() {
        for rest in [
            "/api/assets/abc123/image.png",
            "/api/assets/abc123/file%20name.png?sig=xyz&exp=1",
            "/api/assets/abc123/Isabella's%20screenshot.png?sig=xyz",
            "/api/voice/synthesis/audio?id=1&sig=xyz",
        ] {
            assert!(
                is_forwardable_path(rest) && is_env_read_path(rest),
                "{rest}"
            );
        }
    }

    #[test]
    fn refuses_what_the_shared_rule_refuses() {
        for rest in [
            "/api/assets/../orchestration/dispatch",
            "/api/assets/%2e%2e/orchestration/x",
            "/api/assets/.%2E/projects",
            "/api/assets/..\\orchestration/x",
            "/api/assets/./../orchestration/x",
            "/api/assets/..",
            "/api/assets/x%2forchestration",
            "/api/assets/x%5Corchestration",
            "/api/assets//orchestration/x",
            "/api/assets/x\n/orchestration",
            "/api/assets/x#/../../orchestration",
            "//evil.example/api/assets/x",
            "api/assets/x",
            "/api/assets/x%0a",
            "/api/assets/x%7F",
            "/api/assets/x%",
            "/api/assets/x%g0",
            "/api/assets/x y",
            "/api/assets/\u{e9}",
            "/api/assets/x?a='b'",
            "/api/assets/x\"",
            "/api/assets/x<y>",
        ] {
            assert!(!is_forwardable_path(rest), "{rest:?}");
        }
        for rest in [
            "/api/orchestration/dispatch",
            "/api/voice/synthesis/audio",
            "/api/voice/synthesis/audio?",
            "/api/voice/synthesis/audiox?id=1",
            "/api/assetsx/y",
            "/ws",
        ] {
            assert!(!is_env_read_path(rest), "{rest}");
        }
    }
}
