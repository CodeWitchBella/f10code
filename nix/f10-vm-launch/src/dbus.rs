//! Just enough D-Bus to drive the systemd user manager over its private socket, as
//! `packages/vm-firecracker/src/systemdUnits.ts` does: no bus daemon, so no `Hello` and no match
//! rules (the manager sends every signal once subscribed). Blocking, one connection at a time.

use std::collections::VecDeque;
use std::ffi::OsStr;
use std::io::{self, Read, Write};
use std::os::fd::{AsRawFd, BorrowedFd};
use std::os::unix::net::UnixStream;
use std::time::{Duration, Instant};

const METHOD_CALL: u8 = 1;
const METHOD_RETURN: u8 = 2;
const ERROR: u8 = 3;
const SIGNAL: u8 = 4;

const FIELD_PATH: u8 = 1;
const FIELD_INTERFACE: u8 = 2;
const FIELD_MEMBER: u8 = 3;
const FIELD_ERROR_NAME: u8 = 4;
const FIELD_REPLY_SERIAL: u8 = 5;
const FIELD_DESTINATION: u8 = 6;
const FIELD_SIGNATURE: u8 = 8;

/// The spec's limit; systemd's replies are far smaller.
const MAX_MESSAGE: usize = 1 << 27;
/// Values nest at most this deep (the spec allows 64; systemd's properties use a few).
const MAX_DEPTH: usize = 32;

#[derive(Clone, Debug, PartialEq)]
pub enum Value {
    Byte(u8),
    Bool(bool),
    Int16(i16),
    Uint16(u16),
    Int32(i32),
    Uint32(u32),
    Int64(i64),
    Uint64(u64),
    Double(f64),
    /// Strings, object paths and signatures.
    Str(String),
    Fd(u32),
    Array(Vec<Value>),
    Struct(Vec<Value>),
    Entry(Box<Value>, Box<Value>),
    Variant(Box<Value>),
}

impl Value {
    pub fn str(&self) -> Option<&str> {
        match self {
            Value::Str(text) => Some(text),
            Value::Variant(inner) => inner.str(),
            _ => None,
        }
    }

    /// Any whole number, as systemd's properties are `u`, `i` or `t`.
    pub fn number(&self) -> Option<i64> {
        match self {
            Value::Byte(n) => Some((*n).into()),
            Value::Int16(n) => Some((*n).into()),
            Value::Uint16(n) => Some((*n).into()),
            Value::Int32(n) => Some((*n).into()),
            Value::Uint32(n) => Some((*n).into()),
            Value::Int64(n) => Some(*n),
            Value::Uint64(n) => i64::try_from(*n).ok(),
            Value::Variant(inner) => inner.number(),
            _ => None,
        }
    }

    /// An `a{sv}`'s entries.
    pub fn dict(&self) -> Vec<(&str, &Value)> {
        let Value::Array(items) = self else {
            return Vec::new();
        };
        items
            .iter()
            .filter_map(|item| match item {
                Value::Entry(key, value) => Some((key.str()?, value.as_ref())),
                _ => None,
            })
            .collect()
    }
}

#[derive(Debug)]
pub struct Message {
    pub kind: u8,
    pub reply_serial: Option<u32>,
    pub path: Option<String>,
    pub interface: Option<String>,
    pub member: Option<String>,
    pub error_name: Option<String>,
    pub body: Vec<Value>,
}

impl Message {
    pub fn is_signal(&self, interface: &str, member: &str) -> bool {
        self.kind == SIGNAL
            && self.interface.as_deref() == Some(interface)
            && self.member.as_deref() == Some(member)
    }
}

// ---- Writing ----

/// Marshals values in little-endian order, aligned from the start of the message.
#[derive(Default)]
pub struct Writer {
    pub bytes: Vec<u8>,
}

impl Writer {
    fn align(&mut self, to: usize) {
        while !self.bytes.len().is_multiple_of(to) {
            self.bytes.push(0);
        }
    }

    pub fn byte(&mut self, value: u8) {
        self.bytes.push(value);
    }

    pub fn bool(&mut self, value: bool) {
        self.u32(value.into());
    }

    pub fn u32(&mut self, value: u32) {
        self.align(4);
        self.bytes.extend_from_slice(&value.to_le_bytes());
    }

    #[cfg(test)]
    pub fn u64(&mut self, value: u64) {
        self.align(8);
        self.bytes.extend_from_slice(&value.to_le_bytes());
    }

    /// A string or object path.
    pub fn str(&mut self, value: &str) {
        self.bytes_string(value.as_bytes());
    }

    /// A string from bytes, which must be UTF-8 for the peer to take it.
    pub fn bytes_string(&mut self, value: &[u8]) {
        self.u32(value.len() as u32);
        self.bytes.extend_from_slice(value);
        self.bytes.push(0);
    }

    pub fn signature(&mut self, value: &str) {
        self.bytes.push(value.len() as u8);
        self.bytes.extend_from_slice(value.as_bytes());
        self.bytes.push(0);
    }

    /// An array whose elements align to `element_alignment`; `fill` writes them.
    pub fn array(&mut self, element_alignment: usize, fill: impl FnOnce(&mut Writer)) {
        self.u32(0);
        let length_at = self.bytes.len() - 4;
        self.align(element_alignment);
        let start = self.bytes.len();
        fill(self);
        let length = (self.bytes.len() - start) as u32;
        self.bytes[length_at..length_at + 4].copy_from_slice(&length.to_le_bytes());
    }

    /// A struct or dict entry's start; its fields follow.
    pub fn open_struct(&mut self) {
        self.align(8);
    }

    pub fn strings(&mut self, values: &[&[u8]]) {
        self.array(4, |w| values.iter().for_each(|value| w.bytes_string(value)));
    }
}

/// A method call's bytes: header, padding, body.
pub fn method_call(
    serial: u32,
    path: &str,
    interface: &str,
    member: &str,
    signature: &str,
    body: &[u8],
) -> Vec<u8> {
    let mut w = Writer::default();
    w.byte(b'l');
    w.byte(METHOD_CALL);
    w.byte(0);
    w.byte(1);
    w.u32(body.len() as u32);
    w.u32(serial);
    let field = |w: &mut Writer, code: u8, kind: &str, value: &str| {
        w.open_struct();
        w.byte(code);
        w.signature(kind);
        if kind == "g" {
            w.signature(value);
        } else {
            w.str(value);
        }
    };
    w.array(8, |w| {
        field(w, FIELD_PATH, "o", path);
        field(w, FIELD_INTERFACE, "s", interface);
        field(w, FIELD_MEMBER, "s", member);
        field(w, FIELD_DESTINATION, "s", "org.freedesktop.systemd1");
        if !signature.is_empty() {
            field(w, FIELD_SIGNATURE, "g", signature);
        }
    });
    w.align(8);
    w.bytes.extend_from_slice(body);
    w.bytes
}

// ---- Reading ----

struct Reader<'a> {
    bytes: &'a [u8],
    at: usize,
    big_endian: bool,
}

fn bad(what: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, format!("D-Bus: {what}"))
}

/// The end of the single complete type starting at `signature[0]`.
fn type_end(signature: &[u8]) -> io::Result<usize> {
    match signature.first() {
        Some(b'a') => Ok(1 + type_end(&signature[1..])?),
        Some(open @ (b'(' | b'{')) => {
            let close = if *open == b'(' { b')' } else { b'}' };
            let mut at = 1;
            while signature.get(at) != Some(&close) {
                if at >= signature.len() {
                    return Err(bad("unbalanced signature"));
                }
                at += type_end(&signature[at..])?;
            }
            Ok(at + 1)
        }
        Some(_) => Ok(1),
        None => Err(bad("empty signature")),
    }
}

fn alignment(code: u8) -> usize {
    match code {
        b'y' | b'g' | b'v' => 1,
        b'n' | b'q' => 2,
        b'x' | b't' | b'd' | b'(' | b'{' => 8,
        _ => 4,
    }
}

impl Reader<'_> {
    fn align(&mut self, to: usize) -> io::Result<()> {
        let aligned = self.at.div_ceil(to) * to;
        if aligned > self.bytes.len() {
            return Err(bad("truncated"));
        }
        self.at = aligned;
        Ok(())
    }

    fn take(&mut self, count: usize) -> io::Result<&[u8]> {
        let end = self.at.checked_add(count).ok_or_else(|| bad("truncated"))?;
        let slice = self
            .bytes
            .get(self.at..end)
            .ok_or_else(|| bad("truncated"))?;
        self.at = end;
        Ok(slice)
    }

    fn fixed<const N: usize>(&mut self) -> io::Result<[u8; N]> {
        self.align(N)?;
        let mut bytes: [u8; N] = self.take(N)?.try_into().expect("N bytes");
        if self.big_endian {
            bytes.reverse();
        }
        Ok(bytes)
    }

    fn u32(&mut self) -> io::Result<u32> {
        Ok(u32::from_le_bytes(self.fixed()?))
    }

    fn text(&mut self, length: usize) -> io::Result<String> {
        let text = std::str::from_utf8(self.take(length)?)
            .map_err(|_| bad("a string is not UTF-8"))?
            .to_owned();
        if self.take(1)? != [0] {
            return Err(bad("a string lacks its NUL"));
        }
        Ok(text)
    }

    fn signature(&mut self) -> io::Result<String> {
        let length = self.take(1)?[0] as usize;
        self.text(length)
    }

    /// One value of the single complete type `signature`.
    fn value(&mut self, signature: &[u8], depth: usize) -> io::Result<Value> {
        if depth > MAX_DEPTH {
            return Err(bad("values nest too deep"));
        }
        let code = *signature.first().ok_or_else(|| bad("empty signature"))?;
        Ok(match code {
            b'y' => Value::Byte(self.take(1)?[0]),
            b'b' => Value::Bool(self.u32()? != 0),
            b'n' => Value::Int16(i16::from_le_bytes(self.fixed()?)),
            b'q' => Value::Uint16(u16::from_le_bytes(self.fixed()?)),
            b'i' => Value::Int32(i32::from_le_bytes(self.fixed()?)),
            b'u' => Value::Uint32(self.u32()?),
            b'h' => Value::Fd(self.u32()?),
            b'x' => Value::Int64(i64::from_le_bytes(self.fixed()?)),
            b't' => Value::Uint64(u64::from_le_bytes(self.fixed()?)),
            b'd' => Value::Double(f64::from_le_bytes(self.fixed()?)),
            b's' | b'o' => {
                let length = self.u32()? as usize;
                Value::Str(self.text(length)?)
            }
            b'g' => Value::Str(self.signature()?),
            b'v' => {
                let inner = self.signature()?;
                if inner.is_empty() || type_end(inner.as_bytes())? != inner.len() {
                    return Err(bad("a variant holds more than one type"));
                }
                Value::Variant(Box::new(self.value(inner.as_bytes(), depth + 1)?))
            }
            b'a' => {
                let length = self.u32()? as usize;
                let element = &signature[1..1 + type_end(&signature[1..])?];
                self.align(alignment(element[0]))?;
                let end = self
                    .at
                    .checked_add(length)
                    .ok_or_else(|| bad("truncated"))?;
                if end > self.bytes.len() {
                    return Err(bad("truncated"));
                }
                let mut items = Vec::new();
                while self.at < end {
                    items.push(self.value(element, depth + 1)?);
                }
                if self.at != end {
                    return Err(bad("an array's length is off"));
                }
                Value::Array(items)
            }
            b'(' | b'{' => {
                self.align(8)?;
                let inner = &signature[1..type_end(signature)? - 1];
                let mut fields = Vec::new();
                let mut at = 0;
                while at < inner.len() {
                    let end = at + type_end(&inner[at..])?;
                    fields.push(self.value(&inner[at..end], depth + 1)?);
                    at = end;
                }
                if code == b'{' {
                    let [key, value]: [Value; 2] = fields
                        .try_into()
                        .map_err(|_| bad("a dict entry is not a pair"))?;
                    Value::Entry(Box::new(key), Box::new(value))
                } else {
                    Value::Struct(fields)
                }
            }
            _ => return Err(bad("unknown type code")),
        })
    }

    /// Values of every complete type in `signature`, one after another.
    fn values(&mut self, signature: &[u8]) -> io::Result<Vec<Value>> {
        let mut values = Vec::new();
        let mut at = 0;
        while at < signature.len() {
            let end = at + type_end(&signature[at..])?;
            values.push(self.value(&signature[at..end], 0)?);
            at = end;
        }
        Ok(values)
    }
}

/// The whole length of the message `bytes` starts with, once its fixed header is there.
fn message_length(bytes: &[u8]) -> io::Result<Option<usize>> {
    if bytes.len() < 16 {
        return Ok(None);
    }
    let big_endian = match bytes[0] {
        b'l' => false,
        b'B' => true,
        _ => return Err(bad("unknown byte order")),
    };
    let word = |at: usize| {
        let mut word: [u8; 4] = bytes[at..at + 4].try_into().expect("4 bytes");
        if big_endian {
            word.reverse();
        }
        u32::from_le_bytes(word) as usize
    };
    let body = word(4);
    let fields = word(12);
    let length = (16 + fields).div_ceil(8) * 8 + body;
    if length > MAX_MESSAGE {
        return Err(bad("message too long"));
    }
    Ok(Some(length))
}

pub fn parse_message(bytes: &[u8]) -> io::Result<Message> {
    let big_endian = bytes.first() == Some(&b'B');
    let mut reader = Reader {
        bytes,
        at: 0,
        big_endian,
    };
    reader.take(1)?;
    let kind = reader.take(1)?[0];
    reader.take(2)?;
    let _body_length = reader.u32()?;
    let _serial = reader.u32()?;
    let Value::Array(fields) = reader.value(b"a(yv)", 0)? else {
        unreachable!("an array signature reads an array")
    };
    let mut message = Message {
        kind,
        reply_serial: None,
        path: None,
        interface: None,
        member: None,
        error_name: None,
        body: Vec::new(),
    };
    let mut signature = String::new();
    for field in fields {
        let Value::Struct(pair) = field else { continue };
        let [Value::Byte(code), value] = pair.as_slice() else {
            continue;
        };
        let text = value.str().map(str::to_owned);
        match *code {
            FIELD_PATH => message.path = text,
            FIELD_INTERFACE => message.interface = text,
            FIELD_MEMBER => message.member = text,
            FIELD_ERROR_NAME => message.error_name = text,
            FIELD_REPLY_SERIAL => message.reply_serial = value.number().map(|n| n as u32),
            FIELD_SIGNATURE => signature = text.unwrap_or_default(),
            _ => {}
        }
    }
    reader.align(8)?;
    message.body = reader.values(signature.as_bytes())?;
    if reader.at != bytes.len() {
        return Err(bad("the body is longer than its signature"));
    }
    Ok(message)
}

// ---- The connection ----

#[derive(Debug)]
pub enum BusError {
    /// The manager can't be reached, or the connection broke.
    Connect(String),
    /// The call failed: its D-Bus error name, if any, and the error's text.
    Call {
        dbus_error: Option<String>,
        message: String,
    },
    /// The peer on the other socket the caller watches hung up, or sent something.
    Interrupted,
}

/// How long a method's reply may take: systemd answers in milliseconds.
const CALL_TIMEOUT: Duration = Duration::from_secs(10);
const PING_INTERVAL: Duration = Duration::from_millis(100);

fn timed_out() -> BusError {
    BusError::Call {
        dbus_error: None,
        message: format!("no reply within {}s", CALL_TIMEOUT.as_secs()),
    }
}

pub struct Connection {
    stream: UnixStream,
    buffer: Vec<u8>,
    serial: u32,
    /// Signals read while waiting for a reply, in order.
    pending: VecDeque<Message>,
}

fn connect_error(error: io::Error) -> BusError {
    BusError::Connect(error.to_string())
}

/// The ASCII hex of the uid's decimal digits, as SASL EXTERNAL takes it.
fn external_identity(uid: u32) -> String {
    uid.to_string()
        .bytes()
        .map(|b| format!("{b:02x}"))
        .collect()
}

impl Connection {
    /// Connects to `socket` and authenticates as this process's uid.
    pub fn open(socket: &OsStr) -> Result<Connection, BusError> {
        Self::open_within(socket, CALL_TIMEOUT)
    }

    /// As [`Connection::open`], giving up once `timeout` has passed; later calls get the usual
    /// timeout.
    pub fn open_within(socket: &OsStr, timeout: Duration) -> Result<Connection, BusError> {
        let deadline = Instant::now() + timeout;
        let stream = UnixStream::connect(socket).map_err(|error| {
            BusError::Connect(format!(
                "{}: {error}",
                std::path::Path::new(socket).display()
            ))
        })?;
        stream
            .set_read_timeout(Some(timeout))
            .map_err(connect_error)?;
        let mut connection = Connection {
            stream,
            buffer: Vec::new(),
            serial: 0,
            pending: VecDeque::new(),
        };
        let uid = unsafe { libc::getuid() };
        let auth = format!("\0AUTH EXTERNAL {}\r\n", external_identity(uid));
        connection
            .stream
            .write_all(auth.as_bytes())
            .map_err(connect_error)?;
        let line = connection.read_line()?;
        if !line.starts_with(b"OK ") {
            return Err(BusError::Connect(format!(
                "the manager refused authentication: {}",
                String::from_utf8_lossy(&line)
            )));
        }
        connection
            .stream
            .write_all(b"BEGIN\r\n")
            .map_err(connect_error)?;
        connection.ready(deadline)?;
        connection
            .stream
            .set_read_timeout(Some(CALL_TIMEOUT))
            .map_err(connect_error)?;
        Ok(connection)
    }

    fn read_line(&mut self) -> Result<Vec<u8>, BusError> {
        loop {
            if let Some(end) = self.buffer.windows(2).position(|pair| pair == b"\r\n") {
                let line = self.buffer[..end].to_vec();
                self.buffer.drain(..end + 2);
                return Ok(line);
            }
            if self.buffer.len() > 4096 {
                return Err(BusError::Connect("authentication line too long".into()));
            }
            self.fill()?;
        }
    }

    fn fill(&mut self) -> Result<(), BusError> {
        let mut chunk = [0u8; 8192];
        match self.stream.read(&mut chunk) {
            Ok(0) => Err(BusError::Connect(
                "the manager closed the connection".into(),
            )),
            Ok(read) => {
                self.buffer.extend_from_slice(&chunk[..read]);
                Ok(())
            }
            Err(error)
                if matches!(
                    error.kind(),
                    io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut
                ) =>
            {
                Err(timed_out())
            }
            Err(error) if error.kind() == io::ErrorKind::Interrupted => Ok(()),
            Err(error) => Err(connect_error(error)),
        }
    }

    fn buffered_message(&mut self) -> Result<Option<Message>, BusError> {
        let malformed = |error: io::Error| BusError::Connect(error.to_string());
        let Some(length) = message_length(&self.buffer).map_err(malformed)? else {
            return Ok(None);
        };
        if self.buffer.len() < length {
            return Ok(None);
        }
        let message = parse_message(&self.buffer[..length]).map_err(malformed)?;
        self.buffer.drain(..length);
        Ok(Some(message))
    }

    /// Waits until the bus has data (true) or the deadline passes (false), or fails with
    /// `Interrupted` once `watched` is hung up or broken. Its data and a half-close don't count,
    /// so neither abandons a job.
    fn wait(
        &self,
        watched: Option<BorrowedFd>,
        deadline: Option<Instant>,
    ) -> Result<bool, BusError> {
        loop {
            let mut fds = vec![libc::pollfd {
                fd: self.stream.as_raw_fd(),
                events: libc::POLLIN,
                revents: 0,
            }];
            if let Some(fd) = watched {
                fds.push(libc::pollfd {
                    fd: fd.as_raw_fd(),
                    // POLLHUP and POLLERR are always reported.
                    events: 0,
                    revents: 0,
                });
            }
            let timeout = deadline.map_or(-1, |deadline| {
                deadline
                    .saturating_duration_since(Instant::now())
                    .as_millis()
                    .min(i32::MAX as u128) as i32
            });
            let ready = unsafe { libc::poll(fds.as_mut_ptr(), fds.len() as _, timeout) };
            if ready < 0 {
                let error = io::Error::last_os_error();
                if error.kind() == io::ErrorKind::Interrupted {
                    continue;
                }
                return Err(connect_error(error));
            }
            if fds.get(1).is_some_and(|fd| fd.revents != 0) {
                return Err(BusError::Interrupted);
            }
            if fds[0].revents != 0 {
                return Ok(true);
            }
            if ready == 0 {
                return Ok(false);
            }
        }
    }

    /// The next message, or none once the deadline passes.
    fn next_message(
        &mut self,
        watched: Option<BorrowedFd>,
        deadline: Option<Instant>,
    ) -> Result<Option<Message>, BusError> {
        loop {
            if let Some(message) = self.buffered_message()? {
                return Ok(Some(message));
            }
            if !self.wait(watched, deadline)? {
                return Ok(None);
            }
            self.fill()?;
        }
    }

    fn send(
        &mut self,
        path: &str,
        interface: &str,
        member: &str,
        signature: &str,
        body: &[u8],
    ) -> Result<u32, BusError> {
        self.serial += 1;
        let bytes = method_call(self.serial, path, interface, member, signature, body);
        self.stream.write_all(&bytes).map_err(connect_error)?;
        Ok(self.serial)
    }

    /// Pings until one is answered. systemd's server holds a message that reaches it in one read
    /// with `BEGIN` until more bytes arrive, so a lone first call could wait forever; each new
    /// ping is those bytes.
    fn ready(&mut self, deadline: Instant) -> Result<(), BusError> {
        while Instant::now() < deadline {
            self.send("/", "org.freedesktop.DBus.Peer", "Ping", "", &[])?;
            let retry = (Instant::now() + PING_INTERVAL).min(deadline);
            while let Some(message) = self.next_message(None, Some(retry))? {
                match message.kind {
                    METHOD_RETURN | ERROR => return Ok(()),
                    SIGNAL => self.pending.push_back(message),
                    _ => {}
                }
            }
        }
        Err(timed_out())
    }

    /// Calls a method on systemd's manager or a unit and returns its reply's body. Signals that
    /// arrive meanwhile are kept for `next_signal`.
    pub fn call(
        &mut self,
        path: &str,
        interface: &str,
        member: &str,
        signature: &str,
        body: &[u8],
    ) -> Result<Vec<Value>, BusError> {
        let serial = self.send(path, interface, member, signature, body)?;
        let deadline = Instant::now() + CALL_TIMEOUT;
        loop {
            let message = self
                .next_message(None, Some(deadline))?
                .ok_or_else(timed_out)?;
            match message.kind {
                METHOD_RETURN | ERROR if message.reply_serial == Some(serial) => {
                    if message.kind == METHOD_RETURN {
                        return Ok(message.body);
                    }
                    return Err(BusError::Call {
                        message: message
                            .body
                            .first()
                            .and_then(Value::str)
                            .unwrap_or_default()
                            .to_owned(),
                        dbus_error: message.error_name,
                    });
                }
                SIGNAL => self.pending.push_back(message),
                _ => {}
            }
        }
    }

    /// The next signal, waiting as long as it takes, or `Interrupted` once `watched` hangs up.
    pub fn next_signal(&mut self, watched: Option<BorrowedFd>) -> Result<Message, BusError> {
        if let Some(message) = self.pending.pop_front() {
            return Ok(message);
        }
        loop {
            let Some(message) = self.next_message(watched, None)? else {
                continue;
            };
            if message.kind == SIGNAL {
                return Ok(message);
            }
        }
    }
}

/// systemd's object path for a unit (`bus_label_escape`): every byte but `[A-Za-z0-9]` (and a
/// leading digit) as `_xx`.
pub fn unit_object_path(name: &str) -> String {
    let mut path = String::from("/org/freedesktop/systemd1/unit/");
    for (index, byte) in name.bytes().enumerate() {
        if byte.is_ascii_alphabetic() || (index > 0 && byte.is_ascii_digit()) {
            path.push(byte as char);
        } else {
            path.push_str(&format!("_{byte:02x}"));
        }
    }
    path
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::fd::AsFd;

    #[test]
    fn only_a_real_hangup_interrupts_a_wait() {
        let (bus, _manager) = UnixStream::pair().unwrap();
        let connection = Connection {
            stream: bus,
            buffer: Vec::new(),
            serial: 0,
            pending: VecDeque::new(),
        };
        let (client, mut peer) = UnixStream::pair().unwrap();
        let soon = || Some(Instant::now() + Duration::from_millis(30));
        let waited = |c: &Connection| c.wait(Some(client.as_fd()), soon());
        peer.write_all(b"x").unwrap();
        assert!(matches!(waited(&connection), Ok(false)), "a stray byte");
        peer.shutdown(std::net::Shutdown::Write).unwrap();
        assert!(matches!(waited(&connection), Ok(false)), "a half-close");
        drop(peer);
        assert!(matches!(waited(&connection), Err(BusError::Interrupted)));
    }

    #[test]
    fn escapes_unit_paths_as_systemd_does() {
        assert_eq!(
            unit_object_path("f10-vm-abc.service"),
            "/org/freedesktop/systemd1/unit/f10_2dvm_2dabc_2eservice"
        );
        assert_eq!(
            unit_object_path("1a.service"),
            "/org/freedesktop/systemd1/unit/_31a_2eservice"
        );
    }

    #[test]
    fn the_sasl_identity_is_the_uids_digits_in_hex() {
        assert_eq!(external_identity(1000), "31303030");
        assert_eq!(external_identity(0), "30");
    }

    #[test]
    fn reads_back_what_it_writes() {
        let mut body = Writer::default();
        body.str("f10-vm-abc.service");
        body.str("fail");
        body.array(8, |w| {
            w.open_struct();
            w.str("UMask");
            w.signature("u");
            w.u32(0o007);
            w.open_struct();
            w.str("ExecStart");
            w.signature("a(sasb)");
            w.array(8, |w| {
                w.open_struct();
                w.str("/usr/bin/env");
                w.strings(&[b"env", b"-i"]);
                w.bool(false);
            });
        });
        body.array(8, |_| {});
        let bytes = method_call(
            7,
            "/org/freedesktop/systemd1",
            "org.freedesktop.systemd1.Manager",
            "StartTransientUnit",
            "ssa(sv)a(sa(sv))",
            &body.bytes,
        );
        assert_eq!(message_length(&bytes).unwrap(), Some(bytes.len()));
        let message = parse_message(&bytes).unwrap();
        assert_eq!(message.kind, METHOD_CALL);
        assert_eq!(message.member.as_deref(), Some("StartTransientUnit"));
        assert_eq!(message.body[0], Value::Str("f10-vm-abc.service".into()));
        let Value::Array(properties) = &message.body[2] else {
            panic!("{:?}", message.body[2])
        };
        assert_eq!(
            properties[0],
            Value::Struct(vec![
                Value::Str("UMask".into()),
                Value::Variant(Box::new(Value::Uint32(7)))
            ])
        );
        assert_eq!(
            properties[1],
            Value::Struct(vec![
                Value::Str("ExecStart".into()),
                Value::Variant(Box::new(Value::Array(vec![Value::Struct(vec![
                    Value::Str("/usr/bin/env".into()),
                    Value::Array(vec![Value::Str("env".into()), Value::Str("-i".into())]),
                    Value::Bool(false),
                ])])))
            ])
        );
        assert_eq!(message.body[3], Value::Array(vec![]));
    }

    /// A PropertiesChanged signal for a unit, with properties of types nothing here reads.
    fn properties_changed() -> Vec<u8> {
        let mut body = Writer::default();
        body.str("org.freedesktop.systemd1.Service");
        body.array(8, |w| {
            w.open_struct();
            w.str("MainPID");
            w.signature("u");
            w.u32(42);
            w.open_struct();
            w.str("ExecMainStartTimestamp");
            w.signature("t");
            w.u64(1_700_000_000);
            w.open_struct();
            w.str("ExecStart");
            w.signature("a(sasbttttuii)");
            w.array(8, |_| {});
            w.open_struct();
            w.str("Result");
            w.signature("s");
            w.str("success");
        });
        body.strings(&[]);
        let mut bytes = method_call(
            3,
            "/org/freedesktop/systemd1/unit/f10_2dvm_2dabc_2eservice",
            "org.freedesktop.DBus.Properties",
            "PropertiesChanged",
            "sa{sv}as",
            &body.bytes,
        );
        bytes[1] = SIGNAL;
        bytes
    }

    #[test]
    fn reads_signals_with_properties_of_any_type() {
        let message = parse_message(&properties_changed()).unwrap();
        assert!(message.is_signal("org.freedesktop.DBus.Properties", "PropertiesChanged"));
        let changed = message.body[1].dict();
        let names: Vec<_> = changed.iter().map(|(name, _)| *name).collect();
        assert_eq!(
            names,
            ["MainPID", "ExecMainStartTimestamp", "ExecStart", "Result"]
        );
        assert_eq!(changed[0].1.number(), Some(42));
        assert_eq!(changed[3].1.str(), Some("success"));
    }

    #[test]
    fn refuses_malformed_messages() {
        let whole = properties_changed();
        for cut in [20, whole.len() - 1] {
            assert!(parse_message(&whole[..cut]).is_err(), "cut at {cut}");
        }
        let mut wrong_order = whole.clone();
        wrong_order[0] = b'x';
        assert!(message_length(&wrong_order).is_err());
        assert!(type_end(b"(su").is_err());
        assert!(type_end(b"a").is_err());
    }
}
