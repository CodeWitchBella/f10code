//! A strict HTTP/1.1 request reader for webhook deliveries (design §10). It reads hostile input in
//! the gateway process, so it knows one request shape and refuses everything else: the target is
//! matched on its raw bytes, nothing is decoded or normalised, and a body only ever has one
//! `Content-Length`.

/// Request line and headers together.
pub const MAX_HEAD: usize = 16 * 1024;
/// `WEBHOOK_MAX_BODY_BYTES` in Node.
pub const MAX_BODY: usize = 1024 * 1024;
const MAX_HEADERS: usize = 100;
const PREFIX: &[u8] = b"/api/hooks/";
/// `MAX_PATH_SEGMENT` in Node, whose router finds no route for a longer one.
const MAX_HOOK_ID: usize = 1024;
const MAX_TOKEN: usize = 256;
const MAX_QUERY: usize = 1024;
pub const METHODS: [&str; 4] = ["GET", "POST", "PUT", "PATCH"];

/// Why a request is refused, before Node hears of it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Reject {
    BadRequest,
    NotFound,
    Method,
    LengthRequired,
    BodyTooLarge,
    Expect,
    HeadTooLarge,
    Version,
}

impl Reject {
    /// Status and the `error` code in the answer's body.
    pub fn answer(self) -> (u16, &'static str) {
        match self {
            Self::BadRequest => (400, "bad_request"),
            Self::NotFound => (404, "not_found"),
            Self::Method => (405, "method_not_allowed"),
            Self::LengthRequired => (411, "content_length_required"),
            Self::BodyTooLarge => (413, "body_too_large"),
            Self::Expect => (417, "expectation_failed"),
            Self::HeadTooLarge => (431, "headers_too_large"),
            Self::Version => (505, "http_version_not_supported"),
        }
    }
}

/// A request head that matched the one public route. No `Debug`: the path holds the hook's token.
#[derive(Clone, PartialEq, Eq)]
pub struct Head {
    pub method: &'static str,
    /// `/api/hooks/<id>/<token>`, exactly as sent.
    pub path: String,
    pub query: String,
    /// Names in lower case; values as Latin-1, as Node's own HTTP parser reads them.
    pub headers: Vec<(String, String)>,
    pub body: usize,
}

impl Head {
    /// The part of the path that names the hook and is no secret.
    pub fn hook(&self) -> &str {
        self.path.split('/').nth(3).unwrap_or_default()
    }
}

/// The end of the head (after its blank line), looking only at bytes from `from` on. A line that
/// doesn't end in CRLF is refused as soon as it arrives.
pub fn head_end(buf: &[u8], from: usize) -> Result<Option<usize>, Reject> {
    for i in from..buf.len() {
        if buf[i] != b'\n' {
            continue;
        }
        if i == 0 || buf[i - 1] != b'\r' {
            return Err(Reject::BadRequest);
        }
        if i >= 3 && buf[i - 3] == b'\r' && buf[i - 2] == b'\n' {
            return if i < MAX_HEAD {
                Ok(Some(i + 1))
            } else {
                Err(Reject::HeadTooLarge)
            };
        }
    }
    if buf.len() >= MAX_HEAD {
        return Err(Reject::HeadTooLarge);
    }
    Ok(None)
}

/// Reads a whole head: what [`head_end`] delimited, blank line included.
pub fn parse(head: &[u8]) -> Result<Head, Reject> {
    let head = head.strip_suffix(b"\r\n\r\n").ok_or(Reject::BadRequest)?;
    let mut lines = Lines(Some(head));
    let request = lines.next().ok_or(Reject::BadRequest)?;
    let mut parts = request.split(|&b| b == b' ');
    let (Some(method), Some(target), Some(version), None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return Err(Reject::BadRequest);
    };
    if version != b"HTTP/1.1" {
        return Err(if version.starts_with(b"HTTP/") {
            Reject::Version
        } else {
            Reject::BadRequest
        });
    }
    let (path, query) = route(target)?;
    let method = METHODS
        .into_iter()
        .find(|known| known.as_bytes() == method)
        .ok_or(Reject::Method)?;

    let mut headers = Vec::new();
    let mut hosts = 0;
    let mut length = None;
    let mut connection = Vec::new();
    for (count, line) in lines.enumerate() {
        if count >= MAX_HEADERS {
            return Err(Reject::HeadTooLarge);
        }
        let (name, value) = field(line)?;
        match name.as_str() {
            "host" => hosts += 1,
            "transfer-encoding" => return Err(Reject::LengthRequired),
            "upgrade" | "http2-settings" => return Err(Reject::BadRequest),
            "expect" => return Err(Reject::Expect),
            "content-length" => {
                if length.is_some() {
                    return Err(Reject::BadRequest);
                }
                length = Some(content_length(&value)?);
            }
            "connection" => {
                connection.extend(value.split(',').map(|t| t.trim().to_ascii_lowercase()))
            }
            _ => headers.push((name, value)),
        }
    }
    if hosts != 1 || connection.iter().any(|token| token == "upgrade") {
        return Err(Reject::BadRequest);
    }
    let body = match (method, length) {
        // A GET delivery has nothing to carry a body to Node in.
        ("GET", Some(1..)) => return Err(Reject::BadRequest),
        ("GET", _) => 0,
        (_, Some(length)) if length > MAX_BODY => return Err(Reject::BodyTooLarge),
        (_, Some(length)) => length,
        (_, None) => return Err(Reject::LengthRequired),
    };
    headers.retain(|(name, _)| forwarded(name) && !connection.contains(name));
    Ok(Head {
        method,
        path,
        query,
        headers,
        body,
    })
}

/// Splits at CRLF. A lone CR stays in its line, where no rule accepts it.
struct Lines<'a>(Option<&'a [u8]>);

impl<'a> Iterator for Lines<'a> {
    type Item = &'a [u8];

    fn next(&mut self) -> Option<&'a [u8]> {
        let rest = self.0?;
        match rest.windows(2).position(|pair| pair == b"\r\n") {
            Some(at) => {
                self.0 = Some(&rest[at + 2..]);
                Some(&rest[..at])
            }
            None => self.0.take(),
        }
    }
}

/// The one public route, on the raw bytes: `/api/hooks/<id>/<token>[?<query>]`. Node puts
/// ids there as base64url, so no dot, `%`, `;` or empty segment ever needs to pass.
fn route(target: &[u8]) -> Result<(String, String), Reject> {
    if target.first() != Some(&b'/') {
        // Absolute form, authority form and `*`.
        return Err(Reject::BadRequest);
    }
    let (path, query) = match target.iter().position(|&b| b == b'?') {
        Some(at) => (&target[..at], &target[at + 1..]),
        None => (target, &target[..0]),
    };
    let rest = path.strip_prefix(PREFIX).ok_or(Reject::NotFound)?;
    let slash = rest
        .iter()
        .position(|&b| b == b'/')
        .ok_or(Reject::NotFound)?;
    let (id, token) = (&rest[..slash], &rest[slash + 1..]);
    let segment = |part: &[u8], max: usize| {
        (1..=max).contains(&part.len()) && part.iter().all(|&b| is_unreserved(b))
    };
    if !segment(id, MAX_HOOK_ID) || !segment(token, MAX_TOKEN) {
        return Err(Reject::NotFound);
    }
    if query.len() > MAX_QUERY
        || !query
            .iter()
            .all(|&b| is_unreserved(b) || matches!(b, b'.' | b'~' | b'=' | b'&' | b'%' | b'+'))
    {
        return Err(Reject::BadRequest);
    }
    Ok((ascii(path), ascii(query)))
}

fn is_unreserved(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-')
}

fn ascii(bytes: &[u8]) -> String {
    bytes.iter().map(|&b| char::from(b)).collect()
}

/// `name: value`. A folded line (leading space) and a space before the colon have no valid name.
fn field(line: &[u8]) -> Result<(String, String), Reject> {
    let colon = line
        .iter()
        .position(|&b| b == b':')
        .ok_or(Reject::BadRequest)?;
    let (name, value) = (&line[..colon], &line[colon + 1..]);
    let name_ok = !name.is_empty()
        && name
            .iter()
            .all(|&b| b.is_ascii_alphanumeric() || b"!#$%&'*+-.^_`|~".contains(&b));
    if !name_ok || value.iter().any(|&b| (b < 0x20 && b != b'\t') || b == 0x7f) {
        return Err(Reject::BadRequest);
    }
    // After the check above only spaces and tabs are left to trim.
    Ok((ascii(name).to_ascii_lowercase(), ascii(value.trim_ascii())))
}

fn content_length(value: &str) -> Result<usize, Reject> {
    if value.is_empty() || !value.bytes().all(|b| b.is_ascii_digit()) {
        return Err(Reject::BadRequest);
    }
    // All digits, so the only error left is a number that doesn't fit.
    value.parse().map_err(|_| Reject::BodyTooLarge)
}

/// Whether Node sees a sender's header. Credentials, forwarding claims, method overrides,
/// connection headers and F10's own names never pass; signature and event headers do.
fn forwarded(name: &str) -> bool {
    !(matches!(
        name,
        "authorization"
            | "cookie"
            | "forwarded"
            | "keep-alive"
            | "te"
            | "trailer"
            | "x-real-ip"
            | "x-http-method"
            | "x-http-method-override"
            | "x-method-override"
    ) || ["proxy-", "x-forwarded-", "t3-", "x-t3-"]
        .iter()
        .any(|prefix| name.starts_with(prefix)))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn read(request: &str) -> Result<Head, Reject> {
        read_bytes(request.as_bytes())
    }

    fn read_bytes(request: &[u8]) -> Result<Head, Reject> {
        let end = head_end(request, 0)?.expect("a whole head");
        parse(&request[..end])
    }

    fn target(target: &str) -> Option<Reject> {
        read(&format!(
            "POST {target} HTTP/1.1\r\nHost: a\r\nContent-Length: 0\r\n\r\n"
        ))
        .err()
    }

    /// A POST with `extra` header lines.
    fn with(extra: &str) -> Result<Head, Reject> {
        read(&format!(
            "POST /api/hooks/aWQ/tok HTTP/1.1\r\nHost: a\r\n{extra}\r\n"
        ))
    }

    /// r5 R1, R2: only the route itself, as raw bytes.
    #[test]
    fn only_the_hook_route_matches() {
        assert_eq!(target("/api/hooks/aWQ/tok"), None);
        assert_eq!(target("/api/hooks/aWQ/tok?a=1&b=%2e%2e"), None);
        for path in [
            "/",
            "/api/hooks",
            "/api/hooks/",
            "/api/hooks/aWQ",
            "/api/hooks/aWQ/",
            "/api/hooks//tok",
            "/api/hooks/aWQ/tok/",
            "/api/hooks/aWQ/tok/more",
            "//api/hooks/aWQ/tok",
            "/api//hooks/aWQ/tok",
            "/api/hooks/../auth/session",
            "/api/hooks/aWQ/..",
            "/api/hooks/./tok",
            "/api/hooks/../hooks/aWQ/tok",
            "/api/hooks/%2e%2e/auth",
            "/api/hooks/%252e%252e/auth",
            "/api/hooks/aWQ%2ftok/x",
            "/api/hooks/aWQ/tok%00",
            "/api/hooks/%c0%ae/tok",
            "/api/%68ooks/aWQ/tok",
            "/API/hooks/aWQ/tok",
            "/api/hooks\\aWQ\\tok",
            "/api/hooks/aWQ/tok;x",
            "/api/hooks;x/aWQ/tok",
            "/api/hooks/aWQ/tok#x",
            "/api/auth/session",
            "/ws",
        ] {
            assert_eq!(target(path), Some(Reject::NotFound), "{path}");
        }
        for path in [
            "http://x/api/hooks/aWQ/tok",
            "http://x/api/auth/session",
            "*",
            "x:443",
            "api/hooks/aWQ/tok",
            "/api/hooks/aWQ/tok?a=/x",
            "/api/hooks/aWQ/tok?a#b",
        ] {
            assert_eq!(target(path), Some(Reject::BadRequest), "{path}");
        }
        assert_eq!(
            target(&format!("/api/hooks/{}/tok", "a".repeat(MAX_HOOK_ID + 1))),
            Some(Reject::NotFound)
        );
    }

    #[test]
    fn request_lines_are_exact() {
        for (line, reject) in [
            ("post /api/hooks/a/t HTTP/1.1", Reject::Method),
            ("HEAD /api/hooks/a/t HTTP/1.1", Reject::Method),
            ("TRACE /api/hooks/a/t HTTP/1.1", Reject::Method),
            ("DELETE /api/hooks/a/t HTTP/1.1", Reject::Method),
            ("CONNECT x:443 HTTP/1.1", Reject::BadRequest),
            ("POST  /api/hooks/a/t HTTP/1.1", Reject::BadRequest),
            ("POST /api/hooks/a/t HTTP/1.1 ", Reject::BadRequest),
            ("POST\t/api/hooks/a/t HTTP/1.1", Reject::BadRequest),
            ("POST /api/hooks/a/t", Reject::BadRequest),
            ("POST /api/hooks/a/t HTTP/1.0", Reject::Version),
            ("PRI * HTTP/2.0", Reject::Version),
        ] {
            let got = read(&format!("{line}\r\nHost: a\r\nContent-Length: 0\r\n\r\n")).err();
            assert_eq!(got, Some(reject), "{line}");
        }
    }

    /// r5 R3, R6.
    #[test]
    fn credentials_and_forwarding_headers_are_dropped() {
        let head = with(
            "Content-Length: 2\r\nX-Hub-Signature-256: sha256=ab\r\nX-GitHub-Event: push\r\n\
             Authorization: Bearer x\r\nCookie: a=b\r\nForwarded: for=1\r\nX-Forwarded-For: 1\r\n\
             X-Real-IP: 1\r\nX-HTTP-Method-Override: DELETE\r\nx-t3-hook-outcome: x\r\nT3-Session: x\r\n\
             Proxy-Authorization: x\r\nTE: trailers\r\nConnection: close, X-Named\r\nX-Named: 1\r\n\
             X-Latin: \u{e9}\r\n",
        );
        let head = head.ok().unwrap();
        assert_eq!(head.body, 2);
        let names: Vec<&str> = head.headers.iter().map(|(n, _)| n.as_str()).collect();
        assert_eq!(names, ["x-hub-signature-256", "x-github-event", "x-latin"]);
        // The two UTF-8 bytes of é, each as one Latin-1 character.
        assert_eq!(head.headers[2].1, "\u{c3}\u{a9}");
    }

    /// r5 R4, R5: nothing that two parsers could read differently.
    #[test]
    fn ambiguous_requests_are_refused() {
        let cl = "Content-Length: 1\r\n";
        for (extra, reject) in [
            ("Transfer-Encoding: chunked\r\n", Reject::LengthRequired),
            (
                "Content-Length: 1\r\nTransfer-Encoding: chunked\r\n",
                Reject::LengthRequired,
            ),
            (
                "Transfer-Encoding: identity\r\nContent-Length: 1\r\n",
                Reject::LengthRequired,
            ),
            ("", Reject::LengthRequired),
            (
                "Content-Length: 1\r\nContent-Length: 1\r\n",
                Reject::BadRequest,
            ),
            ("Content-Length: 1, 1\r\n", Reject::BadRequest),
            ("Content-Length: +1\r\n", Reject::BadRequest),
            ("Content-Length: 0x1\r\n", Reject::BadRequest),
            ("Content-Length:\r\n", Reject::BadRequest),
            ("Content-Length: 1048577\r\n", Reject::BodyTooLarge),
            (
                "Content-Length: 99999999999999999999999\r\n",
                Reject::BodyTooLarge,
            ),
            ("Content-Length : 1\r\n", Reject::BadRequest),
            ("X-A: 1\r\n folded\r\n", Reject::BadRequest),
            (" X-A: 1\r\n", Reject::BadRequest),
            (": 1\r\n", Reject::BadRequest),
            ("X-A\r\n", Reject::BadRequest),
            ("X-A: a\rTransfer-Encoding: chunked\r\n", Reject::BadRequest),
            ("X-A:\r\r\n", Reject::BadRequest),
            ("X-A: a\0b\r\n", Reject::BadRequest),
            ("Host: b\r\n", Reject::BadRequest),
            ("Upgrade: h2c\r\n", Reject::BadRequest),
            ("HTTP2-Settings: AAMAAABk\r\n", Reject::BadRequest),
            ("Connection: keep-alive, Upgrade\r\n", Reject::BadRequest),
            ("Expect: 100-continue\r\n", Reject::Expect),
        ] {
            let extra = if extra.contains("ength") || extra.is_empty() || extra.contains("Transfer")
            {
                extra.to_owned()
            } else {
                format!("{cl}{extra}")
            };
            assert_eq!(with(&extra).err(), Some(reject), "{extra:?}");
        }
        assert_eq!(
            read("POST /api/hooks/a/t HTTP/1.1\r\nContent-Length: 0\r\n\r\n").err(),
            Some(Reject::BadRequest),
            "no Host"
        );
        assert_eq!(
            read("GET /api/hooks/a/t HTTP/1.1\r\nHost: a\r\nContent-Length: 1\r\n\r\n").err(),
            Some(Reject::BadRequest)
        );
        assert!(read("GET /api/hooks/a/t HTTP/1.1\r\nHost: a\r\n\r\n").is_ok());
    }

    #[test]
    fn heads_end_at_one_blank_line_within_the_cap() {
        let head = b"GET / HTTP/1.1\r\nHost: a\r\n\r\n";
        assert_eq!(head_end(head, 0), Ok(Some(head.len())));
        // Byte by byte, looking only at what is new.
        for i in 0..head.len() {
            let found = head_end(&head[..=i], i);
            assert_eq!(found, Ok((i + 1 == head.len()).then_some(i + 1)));
        }
        for bare in [
            "GET / HTTP/1.1\nHost: a\n\n",
            "\n",
            "GET / HTTP/1.1\r\nHost: a\n\r\n",
        ] {
            assert_eq!(head_end(bare.as_bytes(), 0), Err(Reject::BadRequest));
        }
        assert_eq!(
            head_end(&vec![b'a'; MAX_HEAD], 0),
            Err(Reject::HeadTooLarge)
        );
        let many = "X-A: 1\r\n".repeat(MAX_HEADERS);
        assert_eq!(with(&many).err(), Some(Reject::HeadTooLarge));
    }
}
