//! The admin socket's listener, polled by the run loop. It lives in the `0700` state dir, so
//! only our uid can reach it; every connection's `SO_PEERCRED` uid must equal ours all the same.
//! Then the connection's first line must be the admin token ([`super::write_token`]): a peer
//! that can't read `<S>` is closed without a word, whatever its process tree (S14 review F1).
//! A same-uid process inside Node's process tree (an agent's terminal) is refused too, best
//! effort: unfenced (dev, `none`) this only keeps an agent from minting credentials by accident
//! (r5 P11). A process that connects without the token holds one of [`MAX_CONNECTIONS`] slots
//! for [`TOKEN_TIMEOUT`]; with it, for [`REQUEST_TIMEOUT`].

use std::collections::HashMap;
use std::io::{self, Read, Write};
use std::os::fd::{AsRawFd, RawFd};
use std::os::unix::fs::{FileTypeExt, MetadataExt};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use super::MAX_MESSAGE;

/// A connection that sends no token line by then is dropped (DECISIONS round 12): the CLI sends it
/// at once, and a silent peer that can't read `<S>` must not keep the host CLI in the backlog.
pub(super) const TOKEN_TIMEOUT: Duration = Duration::from_millis(500);
/// After the token, a connection that sends no full request by then is dropped.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(5);
/// Connections served at once; more wait in the backlog.
const MAX_CONNECTIONS: usize = 16;
/// How far up `/proc/<pid>/stat` parents are followed.
const MAX_ANCESTRY: usize = 128;

/// `SO_PEERCRED` of a connection.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PeerCred {
    /// 0 when the peer is in a PID namespace we can't see (another Flatpak instance).
    pub pid: u32,
    pub uid: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Refusal {
    /// Closed without a word.
    OtherUser,
    /// Answered with why.
    InsideEnvironment,
}

/// Who may talk to the admin socket: our uid, and not from inside the gateway's own process tree
/// (Node and everything it runs). `parent_of` reads a process's parent pid.
pub fn check_peer(
    cred: PeerCred,
    our_uid: u32,
    gateway_pid: u32,
    parent_of: impl Fn(u32) -> Option<u32>,
) -> Result<(), Refusal> {
    if cred.uid != our_uid {
        return Err(Refusal::OtherUser);
    }
    let mut pid = cred.pid;
    for _ in 0..MAX_ANCESTRY {
        if pid <= 1 {
            return Ok(());
        }
        if pid == gateway_pid {
            return Err(Refusal::InsideEnvironment);
        }
        match parent_of(pid) {
            Some(parent) => pid = parent,
            None => return Ok(()),
        }
    }
    Ok(())
}

/// The parent pid from `/proc/<pid>/stat` (after the last `)`, which ends the command name).
pub fn proc_parent(pid: u32) -> Option<u32> {
    let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    let rest = &stat[stat.rfind(')')? + 1..];
    rest.split_ascii_whitespace().nth(1)?.parse().ok()
}

pub fn peer_cred(stream: &UnixStream) -> io::Result<PeerCred> {
    let mut cred = libc::ucred {
        pid: 0,
        uid: 0,
        gid: 0,
    };
    let mut len = std::mem::size_of::<libc::ucred>() as libc::socklen_t;
    // SAFETY: a valid ucred buffer and its length for SO_PEERCRED.
    let rc = unsafe {
        libc::getsockopt(
            stream.as_raw_fd(),
            libc::SOL_SOCKET,
            libc::SO_PEERCRED,
            (&mut cred as *mut libc::ucred).cast(),
            &mut len,
        )
    };
    if rc != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(PeerCred {
        pid: u32::try_from(cred.pid).unwrap_or(0),
        uid: cred.uid,
    })
}

pub(super) fn euid() -> u32 {
    // SAFETY: geteuid has no preconditions.
    unsafe { libc::geteuid() }
}

struct Conn {
    stream: UnixStream,
    inbox: Vec<u8>,
    outbox: Vec<u8>,
    /// The token line matched.
    authed: bool,
    /// A request was handed out; nothing more is read.
    taken: bool,
    /// The peer may not use the socket: its request (read first, so closing never resets the
    /// connection under the answer) gets this.
    refused: Option<Value>,
    deadline: Instant,
}

pub struct AdminServer {
    listener: UnixListener,
    path: PathBuf,
    conns: HashMap<RawFd, Conn>,
    pid: u32,
    uid: u32,
    token: Vec<u8>,
}

impl AdminServer {
    /// Writes a fresh `<S>/admin.token` and listens on `<S>/admin.sock`. Refuses a state dir that
    /// isn't ours and `0700`, and a file in the socket's place that is not a stale socket of ours
    /// (one nobody listens on).
    pub fn bind(state: &Path) -> io::Result<Self> {
        Self::bind_serving(state, euid(), std::process::id())
    }

    /// `uid` is the one peers must have and `pid` the gateway's (tests pretend to be another user
    /// and run their client in-process).
    pub(super) fn bind_serving(state: &Path, uid: u32, pid: u32) -> io::Result<Self> {
        let path = super::socket_path(state);
        let context =
            |error: io::Error| io::Error::new(error.kind(), format!("{}: {error}", path.display()));
        prepare(state, &path).map_err(context)?;
        let token = super::write_token(state).map_err(|error| {
            io::Error::new(
                error.kind(),
                format!("{}: {error}", state.join(super::TOKEN_FILE).display()),
            )
        })?;
        let listener =
            super::with_socket_path(state, |path| UnixListener::bind(path)).map_err(context)?;
        listener.set_nonblocking(true).map_err(context)?;
        Ok(Self {
            listener,
            path,
            conns: HashMap::new(),
            pid,
            uid,
            token,
        })
    }

    /// Descriptors to poll and their events.
    pub fn poll_fds(&self) -> Vec<(RawFd, libc::c_short)> {
        let mut fds = Vec::with_capacity(self.conns.len() + 1);
        if self.conns.len() < MAX_CONNECTIONS {
            fds.push((self.listener.as_raw_fd(), libc::POLLIN));
        }
        for (&fd, conn) in &self.conns {
            let mut events = 0;
            if !conn.taken {
                events |= libc::POLLIN;
            }
            if !conn.outbox.is_empty() {
                events |= libc::POLLOUT;
            }
            fds.push((fd, events));
        }
        fds
    }

    pub fn next_wake(&self) -> Option<Instant> {
        self.conns.values().map(|c| c.deadline).min()
    }

    /// Drops connections past their deadline. One without its token yet gets a last read first:
    /// a slow run-loop pass must not reset a CLI whose token is already buffered. Returns the
    /// requests that read completes, as [`Self::ready`] does.
    pub fn tick(&mut self, now: Instant) -> Vec<(RawFd, Value)> {
        let late: Vec<RawFd> = self
            .conns
            .iter()
            .filter(|(_, conn)| now >= conn.deadline && !conn.authed && !conn.taken)
            .map(|(&fd, _)| fd)
            .collect();
        let mut requests = Vec::new();
        for fd in late {
            requests.extend(self.read(fd, now));
        }
        self.conns.retain(|_, conn| now < conn.deadline);
        requests
    }

    /// `fd` is ready: accepts, reads or writes. Returns the requests that are now complete, by
    /// connection.
    pub fn ready(&mut self, fd: RawFd, now: Instant) -> Vec<(RawFd, Value)> {
        if fd == self.listener.as_raw_fd() {
            self.accept(now);
            return Vec::new();
        }
        self.read(fd, now)
    }

    fn read(&mut self, fd: RawFd, now: Instant) -> Vec<(RawFd, Value)> {
        let mut requests = Vec::new();
        let Some(conn) = self.conns.get_mut(&fd) else {
            return requests;
        };
        let mut drop_it = false;
        if !conn.taken {
            let mut buf = [0u8; 4096];
            let mut eof = false;
            loop {
                match conn.stream.read(&mut buf) {
                    Ok(0) => {
                        eof = true;
                        break;
                    }
                    Ok(n) => {
                        conn.inbox.extend_from_slice(&buf[..n]);
                        let lines = conn.inbox.iter().filter(|&&b| b == b'\n').count();
                        if conn.inbox.len() > MAX_MESSAGE || lines > usize::from(!conn.authed) {
                            break;
                        }
                    }
                    Err(e) if e.kind() == io::ErrorKind::WouldBlock => break,
                    Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
                    Err(_) => {
                        drop_it = true;
                        break;
                    }
                }
            }
            if !conn.authed {
                match conn.inbox.iter().position(|&b| b == b'\n') {
                    Some(end) if super::same_token(&conn.inbox[..end], &self.token) => {
                        conn.authed = true;
                        conn.deadline = now + REQUEST_TIMEOUT;
                        conn.inbox.drain(..=end);
                    }
                    // A wrong token, or none: closed without a word.
                    Some(_) => drop_it = true,
                    None if eof || conn.inbox.len() > MAX_MESSAGE => drop_it = true,
                    None => {}
                }
            }
            // A line, or everything up to the end of the stream.
            let end = conn
                .inbox
                .iter()
                .position(|&b| b == b'\n')
                .or((eof && !conn.inbox.is_empty()).then_some(conn.inbox.len()));
            if drop_it || (eof && end.is_none()) {
                drop_it = true;
            } else if !conn.authed {
                // Still waiting for the token line.
            } else if end.unwrap_or(conn.inbox.len()) > MAX_MESSAGE {
                conn.taken = true;
                queue(conn, &error("invalid", "request too large"));
            } else if let Some(end) = end {
                conn.taken = true;
                match (
                    conn.refused.take(),
                    serde_json::from_slice::<Value>(&conn.inbox[..end]),
                ) {
                    (Some(refusal), _) => queue(conn, &refusal),
                    (None, Ok(value @ Value::Object(_))) => requests.push((fd, value)),
                    _ => queue(conn, &error("invalid", "not a JSON object")),
                }
            }
        }
        if !drop_it && !conn.outbox.is_empty() {
            drop_it = flush(conn);
        }
        if drop_it {
            self.conns.remove(&fd);
        }
        requests
    }

    /// Answers a request handed out by [`Self::ready`]; the connection closes once it is written.
    pub fn respond(&mut self, fd: RawFd, response: &Value) {
        let Some(conn) = self.conns.get_mut(&fd) else {
            return;
        };
        queue(conn, response);
        if flush(conn) {
            self.conns.remove(&fd);
        }
    }

    fn accept(&mut self, now: Instant) {
        while self.conns.len() < MAX_CONNECTIONS {
            let stream = match self.listener.accept() {
                Ok((stream, _)) => stream,
                Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                Err(_) => return,
            };
            let Ok(cred) = peer_cred(&stream) else {
                continue;
            };
            let mut conn = Conn {
                stream,
                inbox: Vec::new(),
                outbox: Vec::new(),
                authed: false,
                taken: false,
                refused: None,
                deadline: now + TOKEN_TIMEOUT,
            };
            match check_peer(cred, self.uid, self.pid, proc_parent) {
                Ok(()) => {}
                Err(Refusal::OtherUser) => {
                    crate::run::output::log(format!(
                        "admin socket: refused a connection from uid {}",
                        cred.uid
                    ));
                    continue;
                }
                Err(Refusal::InsideEnvironment) => {
                    conn.refused = Some(error(
                        "forbidden",
                        "run this from a terminal outside the environment's sandbox (agents can't pair devices)",
                    ));
                }
            }
            if conn.stream.set_nonblocking(true).is_err() {
                continue;
            }
            self.conns.insert(conn.stream.as_raw_fd(), conn);
        }
    }
}

impl Drop for AdminServer {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
        if let Some(state) = self.path.parent() {
            let _ = std::fs::remove_file(state.join(super::TOKEN_FILE));
        }
    }
}

/// Checks `<S>` (ours, `0700`) and clears a stale socket at `path`. The state lock is held, so a
/// live listener there is not another gateway of ours.
fn prepare(state: &Path, path: &Path) -> io::Result<()> {
    let unsafe_file = |what: String| io::Error::new(io::ErrorKind::PermissionDenied, what);
    let dir = std::fs::symlink_metadata(state)?;
    if !dir.is_dir() || dir.uid() != euid() || dir.mode() & 0o077 != 0 {
        return Err(unsafe_file(format!(
            "{} must be a directory owned by uid {} with mode 0700",
            state.display(),
            euid()
        )));
    }
    let meta = match std::fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error),
    };
    if !meta.file_type().is_socket() || meta.uid() != euid() {
        return Err(unsafe_file(
            "something other than our socket is in its place; remove it".into(),
        ));
    }
    match super::with_socket_path(state, |path| UnixStream::connect(path)) {
        Ok(_) => Err(io::Error::new(
            io::ErrorKind::AddrInUse,
            "another process listens on it",
        )),
        Err(error) if error.kind() == io::ErrorKind::ConnectionRefused => {
            std::fs::remove_file(path)
        }
        Err(error) => Err(error),
    }
}

fn error(code: &str, detail: &str) -> Value {
    json!({ "ok": false, "error": { "code": code, "detail": detail } })
}

fn queue(conn: &mut Conn, response: &Value) {
    conn.outbox = format!("{response}\n").into_bytes();
}

/// Writes what the socket takes; true when the connection is done (written or broken).
fn flush(conn: &mut Conn) -> bool {
    while !conn.outbox.is_empty() {
        match conn.stream.write(&conn.outbox) {
            Ok(0) => return true,
            Ok(n) => {
                conn.outbox.drain(..n);
            }
            Err(e) if e.kind() == io::ErrorKind::WouldBlock => return false,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
            Err(_) => return true,
        }
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    const ME: u32 = 1000;
    const GATEWAY: u32 = 500;

    /// node 600 → terminal 700 → agent 800; host shell 300 → f10 900.
    fn parent_of(pid: u32) -> Option<u32> {
        match pid {
            600 => Some(GATEWAY),
            700 => Some(600),
            800 => Some(700),
            GATEWAY => Some(400),
            900 => Some(300),
            300 | 400 => Some(1),
            _ => None,
        }
    }

    /// A peer with another uid is refused, whatever its process.
    #[test]
    fn another_uid_is_refused() {
        for pid in [0, 900, 800] {
            assert_eq!(
                check_peer(PeerCred { pid, uid: 0 }, ME, GATEWAY, parent_of),
                Err(Refusal::OtherUser)
            );
            assert_eq!(
                check_peer(PeerCred { pid, uid: ME + 1 }, ME, GATEWAY, parent_of),
                Err(Refusal::OtherUser)
            );
        }
    }

    #[test]
    fn same_uid_outside_the_environment_is_served() {
        for pid in [900, 300, 0, 12345] {
            assert_eq!(
                check_peer(PeerCred { pid, uid: ME }, ME, GATEWAY, parent_of),
                Ok(())
            );
        }
    }

    /// r5 P11: Node and anything it runs can't mint credentials, even unfenced.
    #[test]
    fn inside_the_environment_is_refused() {
        for pid in [600, 700, 800] {
            assert_eq!(
                check_peer(PeerCred { pid, uid: ME }, ME, GATEWAY, parent_of),
                Err(Refusal::InsideEnvironment)
            );
        }
        // A parent loop can't spin forever.
        assert_eq!(
            check_peer(PeerCred { pid: 42, uid: ME }, ME, GATEWAY, Some),
            Ok(())
        );
    }

    #[test]
    fn proc_parent_reads_ours() {
        let ours = proc_parent(std::process::id()).unwrap();
        // SAFETY: getppid has no preconditions.
        assert_eq!(ours, unsafe { libc::getppid() } as u32);
    }

    /// The real socket: our own uid is served, through `peer_cred`.
    #[test]
    fn same_uid_socketpair_passes_the_check() {
        let (a, _b) = UnixStream::pair().unwrap();
        let cred = peer_cred(&a).unwrap();
        assert_eq!(cred.uid, euid());
        assert_eq!(cred.pid, std::process::id());
        assert_eq!(check_peer(cred, euid(), u32::MAX, proc_parent), Ok(()));
        // The test process seen from a "gateway" that is its own parent: refused.
        assert_eq!(
            check_peer(
                cred,
                euid(),
                proc_parent(std::process::id()).unwrap(),
                proc_parent
            ),
            Err(Refusal::InsideEnvironment)
        );
    }
}
