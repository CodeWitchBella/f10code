//! One connection runs one guest process as the leader of its own session. Signals reach the whole
//! session. A connection that drops before the process's exit was sent ends the session, unless
//! the session is detachable: then its process keeps running, its output is kept, and the host
//! reattaches by its id. A restore drops every connection, so this is how a process outlives a
//! hibernation. A detachable session nobody reattaches within `reap_after` is ended.

use crate::clock;
use crate::frame::{self, Frame};
use serde::Deserialize;
use std::collections::{BTreeMap, HashMap, VecDeque};
use std::fs::File;
use std::io::{self, Read, Write};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::os::unix::net::UnixStream;
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, LazyLock, Mutex, MutexGuard};
use std::thread;
use std::time::Duration;

const CHUNK: usize = 64 * 1024;
const DISCONNECT_GRACE: Duration = Duration::from_secs(1);
// A PTY's background processes can hold it open after the shell exits; ssh stopped reading too.
const PTY_DRAIN: Duration = Duration::from_millis(200);
const TTY_GID: u32 = 5;
// Output the host may not have received when its connection dropped: at most what the socket
// buffers held, since a pump blocks while the host isn't reading.
const KEPT_OUTPUT: usize = 4 << 20;

#[derive(Clone, Copy)]
pub struct Identity {
    pub uid: u32,
    pub gid: u32,
}

#[derive(Deserialize)]
struct Open {
    command: Vec<String>,
    #[serde(default)]
    env: BTreeMap<String, String>,
    cwd: String,
    pty: Option<Size>,
    #[serde(default)]
    detachable: bool,
}

#[derive(Deserialize)]
struct Attach {
    session: u32,
    /// Output bytes the host has received of each stream.
    stdout: u64,
    stderr: u64,
}

#[derive(Deserialize, Clone, Copy)]
struct Size {
    cols: u16,
    rows: u16,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn send(stream: &mut UnixStream, kind: u8, payload: &[u8]) -> io::Result<()> {
    frame::write_frame(stream, kind, payload)
}

static NEXT_CONNECTION: AtomicU64 = AtomicU64::new(1);
/// Detachable sessions by id, until their exit reaches the host or they are reaped.
static DETACHABLE: LazyLock<Mutex<HashMap<u32, Arc<Session>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// One stream's output: how much the process wrote, and the tail a reattach may resend.
#[derive(Default)]
struct Kept {
    total: u64,
    tail: VecDeque<u8>,
}

struct Output {
    /// The connection the host reads from, with its id; none while detached.
    connection: Option<(u64, UnixStream)>,
    kept: [Kept; 2],
    exit: Option<[u8; 5]>,
    /// Reaper ticks spent detached.
    detached_for: u32,
}

struct Input {
    stdin: Option<Box<dyn Write + Send>>,
    received: u64,
}

struct Session {
    id: u32,
    detachable: bool,
    master: Option<Arc<File>>,
    exited: AtomicBool,
    /// The host asked to end it: its next disconnect ends the session even when detachable.
    ending: AtomicBool,
    output: Mutex<Output>,
    input: Mutex<Input>,
}

impl Session {
    /// Sends output to the attached connection and keeps it for a reattach. A failed send
    /// detaches: the connection is gone, and its reader ends the session or leaves it detached.
    fn emit(&self, stream: usize, payload: &[u8]) {
        let mut output = lock(&self.output);
        if self.detachable {
            let kept = &mut output.kept[stream];
            kept.total += payload.len() as u64;
            kept.tail.extend(payload);
            let excess = kept.tail.len().saturating_sub(KEPT_OUTPUT);
            kept.tail.drain(..excess);
        }
        let kind = if stream == 0 {
            frame::STDOUT
        } else {
            frame::STDERR
        };
        if let Some((_, connection)) = output.connection.as_mut()
            && send(connection, kind, payload).is_err()
        {
            output.connection = None;
        }
    }

    fn finish(&self, payload: [u8; 5]) {
        let mut output = lock(&self.output);
        output.exit = Some(payload);
        self.exited.store(true, Ordering::SeqCst);
        if let Some((_, mut connection)) = output.connection.take()
            && send(&mut connection, frame::EXIT, &payload).is_ok()
        {
            lock(&DETACHABLE).remove(&self.id);
        }
    }

    fn end(&self) {
        if self.exited.load(Ordering::SeqCst) {
            return;
        }
        signal_session(self.id as i32, libc::SIGHUP);
        thread::sleep(DISCONNECT_GRACE);
        if !self.exited.load(Ordering::SeqCst) {
            signal_session(self.id as i32, libc::SIGKILL);
        }
    }
}

pub fn serve(stream: UnixStream, identity: Option<Identity>) -> io::Result<()> {
    let mut reader = stream.try_clone()?;
    let mut writer = stream;
    let Some(first) = frame::read_frame(&mut reader)? else {
        return Ok(());
    };
    // A request to reboot is answered by hanging up.
    let mut rest = (first.kind != frame::SHUTDOWN)
        .then(|| reader.try_clone())
        .transpose()?;
    let served = match first.kind {
        frame::PING => {
            // Only in a guest: a host test must not set the clock of the machine it runs on.
            if identity.is_some()
                && let Ok(host_time) = first.payload.as_slice().try_into()
            {
                clock::follow_ping(u64::from_be_bytes(host_time));
            }
            send(&mut writer, frame::PONG, frame::PROTOCOL_VERSION.as_bytes())
        }
        frame::OPEN => match serde_json::from_slice::<Open>(&first.payload) {
            Ok(open) if !open.command.is_empty() => run(open, identity, reader, writer),
            _ => send(&mut writer, frame::ERROR, b"invalid open request"),
        },
        frame::ATTACH => match serde_json::from_slice::<Attach>(&first.payload) {
            Ok(request) => attach(request, reader, writer),
            Err(_) => send(&mut writer, frame::ERROR, b"invalid attach request"),
        },
        frame::SHUTDOWN => shut_down(&mut writer),
        _ => send(
            &mut writer,
            frame::ERROR,
            b"expected open, attach, ping or shutdown",
        ),
    };
    // The host hangs up first: input it sends as a quick command ends would fail on a closed
    // connection, and take the exit it hasn't read yet with it.
    if let Some(rest) = rest.as_mut() {
        let _ = io::copy(rest, &mut io::sink());
    }
    served
}

/// SIGINT to systemd is what the kernel sends it on Ctrl-Alt-Del, which starts reboot.target.
/// Firecracker has no keyboard to send that with on aarch64.
fn shut_down(writer: &mut UnixStream) -> io::Result<()> {
    // SAFETY: a plain system call.
    if unsafe { libc::kill(1, libc::SIGINT) } < 0 {
        return send(
            writer,
            frame::ERROR,
            io::Error::last_os_error().to_string().as_bytes(),
        );
    }
    Ok(())
}

/// The kernel takes any other process before the agent when the guest runs out of memory: without
/// the agent, the host can't reach the VM any more.
pub fn protect_from_oom() -> io::Result<()> {
    std::fs::write("/proc/self/oom_score_adj", "-1000")
}

/// Undoes `protect_from_oom` for a forked child. Only root can make the kernel forget the lower
/// score, so before it becomes the guest user. Async-signal-safe.
unsafe fn clear_oom_score() -> io::Result<()> {
    let path = c"/proc/self/oom_score_adj";
    let file = unsafe { libc::open(path.as_ptr(), libc::O_WRONLY | libc::O_CLOEXEC) };
    if file < 0 {
        return Err(io::Error::last_os_error());
    }
    let written = unsafe { libc::write(file, c"0".as_ptr().cast(), 1) };
    let error = io::Error::last_os_error();
    unsafe { libc::close(file) };
    if written == 1 { Ok(()) } else { Err(error) }
}

fn run(
    open: Open,
    identity: Option<Identity>,
    reader: UnixStream,
    mut writer: UnixStream,
) -> io::Result<()> {
    if !Path::new(&open.cwd).is_dir() {
        let message = format!("cd: {}: No such directory\n", open.cwd);
        send(&mut writer, frame::STDERR, message.as_bytes())?;
        return send(&mut writer, frame::EXIT, &exit_payload(1, 0));
    }
    let mut command = Command::new(&open.command[0]);
    command
        .args(&open.command[1..])
        .env_clear()
        .envs(&open.env)
        .current_dir(&open.cwd);
    let pty = open.pty.is_some();
    let (master, slave) = match open.pty {
        Some(size) => {
            let (master, slave) = open_pty(size, identity)?;
            for stdio in 0..3 {
                let duplicate = slave.try_clone()?;
                match stdio {
                    0 => command.stdin(Stdio::from(duplicate)),
                    1 => command.stdout(Stdio::from(duplicate)),
                    _ => command.stderr(Stdio::from(duplicate)),
                };
            }
            (Some(Arc::new(File::from(master))), Some(slave))
        }
        None => {
            command
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
            (None, None)
        }
    };
    // SAFETY: only async-signal-safe calls between fork and exec.
    unsafe {
        command.pre_exec(move || {
            if libc::setsid() < 0 {
                return Err(io::Error::last_os_error());
            }
            if pty && libc::ioctl(0, libc::TIOCSCTTY, 0) < 0 {
                return Err(io::Error::last_os_error());
            }
            if let Some(identity) = identity {
                clear_oom_score()?;
                if libc::setgroups(0, std::ptr::null()) < 0
                    || libc::setgid(identity.gid) < 0
                    || libc::setuid(identity.uid) < 0
                {
                    return Err(io::Error::last_os_error());
                }
            }
            Ok(())
        });
    }
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) => {
            let code = if error.kind() == io::ErrorKind::PermissionDenied {
                126
            } else {
                127
            };
            let message = format!("{}: {}\n", open.command[0], error);
            send(&mut writer, frame::STDERR, message.as_bytes())?;
            return send(&mut writer, frame::EXIT, &exit_payload(code, 0));
        }
    };
    drop(slave);
    let id = child.id();
    let stdin: Option<Box<dyn Write + Send>> = match &master {
        Some(master) => Some(Box::new(master.try_clone()?)),
        None => child
            .stdin
            .take()
            .map(|pipe| Box::new(pipe) as Box<dyn Write + Send>),
    };
    let streams = child_streams(&mut child, master.as_ref())?;
    let connection_id = NEXT_CONNECTION.fetch_add(1, Ordering::SeqCst);
    let session = Arc::new(Session {
        id,
        detachable: open.detachable,
        master,
        exited: AtomicBool::new(false),
        ending: AtomicBool::new(false),
        output: Mutex::new(Output {
            connection: Some((connection_id, writer)),
            kept: Default::default(),
            exit: None,
            detached_for: 0,
        }),
        input: Mutex::new(Input { stdin, received: 0 }),
    });
    {
        // Under the output lock, so STARTED precedes the first output.
        let mut output = lock(&session.output);
        if let Some((_, connection)) = output.connection.as_mut() {
            send(connection, frame::STARTED, &id.to_be_bytes())?;
        }
    }
    if session.detachable {
        lock(&DETACHABLE).insert(id, session.clone());
    }
    spawn_waiter(child, streams, pty, session.clone());
    read_input(&session, reader, connection_id);
    Ok(())
}

/// Resends what the host missed, then carries the session on this connection.
fn attach(request: Attach, reader: UnixStream, mut writer: UnixStream) -> io::Result<()> {
    let Some(session) = lock(&DETACHABLE).get(&request.session).cloned() else {
        return send(&mut writer, frame::ERROR, b"unknown session");
    };
    let connection_id = NEXT_CONNECTION.fetch_add(1, Ordering::SeqCst);
    {
        let mut output = lock(&session.output);
        let offsets = [request.stdout, request.stderr];
        let missed = |stream: usize| {
            let kept = &output.kept[stream];
            let start = kept.total - kept.tail.len() as u64;
            (offsets[stream] >= start && offsets[stream] <= kept.total)
                .then(|| (offsets[stream] - start) as usize)
        };
        let (Some(stdout_from), Some(stderr_from)) = (missed(0), missed(1)) else {
            return send(&mut writer, frame::ERROR, b"output lost");
        };
        let received = lock(&session.input).received;
        send(&mut writer, frame::ATTACHED, &received.to_be_bytes())?;
        for (stream, from, kind) in [
            (0, stdout_from, frame::STDOUT),
            (1, stderr_from, frame::STDERR),
        ] {
            let missing: Vec<u8> = output.kept[stream].tail.range(from..).copied().collect();
            for chunk in missing.chunks(frame::MAX_PAYLOAD) {
                send(&mut writer, kind, chunk)?;
            }
        }
        if let Some(payload) = output.exit {
            send(&mut writer, frame::EXIT, &payload)?;
            lock(&DETACHABLE).remove(&session.id);
            return Ok(());
        }
        // The previous connection, if the host never saw it drop, stops getting output.
        output.connection = Some((connection_id, writer));
        output.detached_for = 0;
    }
    read_input(&session, reader, connection_id);
    Ok(())
}

/// Applies the host's frames until its connection ends, then ends the session or detaches it.
fn read_input(session: &Session, mut reader: UnixStream, connection_id: u64) {
    while let Ok(Some(frame)) = frame::read_frame(&mut reader) {
        if frame.kind == frame::END {
            session.ending.store(true, Ordering::SeqCst);
            break;
        }
        handle(&frame, session);
    }
    let mut output = lock(&session.output);
    let current = output
        .connection
        .as_ref()
        .is_some_and(|(id, _)| *id == connection_id);
    if session.detachable && !session.ending.load(Ordering::SeqCst) {
        if current {
            output.connection = None;
            output.detached_for = 0;
        }
        return;
    }
    if current {
        output.connection = None;
    }
    drop(output);
    lock(&session.input).stdin = None;
    if session.detachable {
        lock(&DETACHABLE).remove(&session.id);
    }
    session.end();
}

fn handle(frame: &Frame, session: &Session) {
    match frame.kind {
        frame::STDIN => {
            let mut input = lock(&session.input);
            let written = input
                .stdin
                .as_mut()
                .map(|stdin| stdin.write_all(&frame.payload).and_then(|()| stdin.flush()));
            input.received += frame.payload.len() as u64;
            // A closed stdin (the process stopped reading) only ends further input.
            if matches!(written, Some(Err(_))) {
                input.stdin = None;
            }
        }
        frame::STDIN_END => lock(&session.input).stdin = None,
        frame::RESIZE => {
            if let (Some(master), [c0, c1, r0, r1]) =
                (session.master.as_deref(), frame.payload.as_slice())
            {
                let _ = set_size(
                    master.as_raw_fd(),
                    Size {
                        cols: u16::from_be_bytes([*c0, *c1]),
                        rows: u16::from_be_bytes([*r0, *r1]),
                    },
                );
            }
        }
        frame::SIGNAL => {
            if let Some(signal) = parse_signal(&frame.payload) {
                signal_session(session.id as i32, signal);
            }
        }
        _ => {}
    }
}

/// Ends detachable sessions left detached for `limit` ticks of one second each. Ticks, not clock
/// time, so the time a VM spent hibernated never counts.
pub fn spawn_reaper(limit: u32) {
    thread::spawn(move || {
        loop {
            thread::sleep(Duration::from_secs(1));
            let sessions: Vec<Arc<Session>> = lock(&DETACHABLE).values().cloned().collect();
            for session in sessions {
                let mut output = lock(&session.output);
                if output.connection.is_some() {
                    continue;
                }
                output.detached_for += 1;
                if output.detached_for < limit {
                    continue;
                }
                drop(output);
                lock(&DETACHABLE).remove(&session.id);
                lock(&session.input).stdin = None;
                thread::spawn(move || session.end());
            }
        }
    });
}

fn parse_signal(name: &[u8]) -> Option<i32> {
    match name {
        b"SIGTERM" => Some(libc::SIGTERM),
        b"SIGKILL" => Some(libc::SIGKILL),
        b"SIGINT" => Some(libc::SIGINT),
        b"SIGHUP" => Some(libc::SIGHUP),
        _ => None,
    }
}

type Source = (usize, Box<dyn Read + Send>);

fn child_streams(child: &mut Child, master: Option<&Arc<File>>) -> io::Result<Vec<Source>> {
    let mut out: Vec<Source> = Vec::new();
    match master {
        None => {
            if let Some(stdout) = child.stdout.take() {
                out.push((0, Box::new(stdout)));
            }
            if let Some(stderr) = child.stderr.take() {
                out.push((1, Box::new(stderr)));
            }
        }
        Some(master) => out.push((0, Box::new(master.try_clone()?))),
    }
    Ok(out)
}

fn spawn_waiter(mut child: Child, streams: Vec<Source>, pty: bool, session: Arc<Session>) {
    let (done_sender, done) = mpsc::channel::<()>();
    let pumps: Vec<_> = streams
        .into_iter()
        .map(|(stream, mut source)| {
            let session = session.clone();
            let done_sender = done_sender.clone();
            thread::spawn(move || {
                let mut buffer = vec![0u8; CHUNK];
                loop {
                    match source.read(&mut buffer) {
                        Ok(0) => break,
                        Ok(n) => session.emit(stream, &buffer[..n]),
                        Err(error) if error.kind() == io::ErrorKind::Interrupted => {}
                        // A PTY master reads EIO once no process holds the terminal.
                        Err(_) => break,
                    }
                }
                let _ = done_sender.send(());
            })
        })
        .collect();
    drop(done_sender);
    let count = pumps.len();
    thread::spawn(move || {
        let status = child.wait();
        if pty {
            for _ in 0..count {
                if done.recv_timeout(PTY_DRAIN).is_err() {
                    break;
                }
            }
        } else {
            for pump in pumps {
                let _ = pump.join();
            }
        }
        let (code, signal) = match status {
            Ok(status) => match (status.code(), status.signal()) {
                (Some(code), _) => (code, 0),
                (None, Some(signal)) => (255, signal),
                _ => (255, 0),
            },
            Err(_) => (255, 0),
        };
        session.finish(exit_payload(code, signal));
    });
}

fn exit_payload(code: i32, signal: i32) -> [u8; 5] {
    let mut payload = [0u8; 5];
    payload[..4].copy_from_slice(&code.to_be_bytes());
    payload[4] = signal as u8;
    payload
}

fn open_pty(size: Size, identity: Option<Identity>) -> io::Result<(OwnedFd, File)> {
    let mut master = 0;
    let mut slave = 0;
    let winsize = winsize(size);
    // SAFETY: openpty writes two descriptors we then own.
    if unsafe {
        libc::openpty(
            &mut master,
            &mut slave,
            std::ptr::null_mut(),
            std::ptr::null(),
            &winsize,
        )
    } < 0
    {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: freshly opened, owned by nothing else.
    let (master, slave) = unsafe { (OwnedFd::from_raw_fd(master), File::from_raw_fd(slave)) };
    for fd in [master.as_raw_fd(), slave.as_raw_fd()] {
        // SAFETY: plain fcntl on descriptors we own.
        unsafe { libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC) };
    }
    if let Some(identity) = identity {
        // As sshd does: programs that reopen their terminal by name need to own it.
        // SAFETY: plain fchown/fchmod on a descriptor we own.
        unsafe {
            libc::fchown(slave.as_raw_fd(), identity.uid, TTY_GID);
            libc::fchmod(slave.as_raw_fd(), 0o620);
        }
    }
    Ok((master, slave))
}

fn winsize(size: Size) -> libc::winsize {
    libc::winsize {
        ws_row: size.rows,
        ws_col: size.cols,
        ws_xpixel: 0,
        ws_ypixel: 0,
    }
}

fn set_size(fd: i32, size: Size) -> io::Result<()> {
    let winsize = winsize(size);
    // SAFETY: TIOCSWINSZ reads one winsize.
    if unsafe { libc::ioctl(fd, libc::TIOCSWINSZ, &winsize) } < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

/// Signals every process whose session is `session`, as `pkill --session` did. Twice, so a
/// process forked during the first pass is reached too.
pub fn signal_session(session: i32, signal: i32) {
    for _ in 0..2 {
        let Ok(entries) = std::fs::read_dir("/proc") else {
            return;
        };
        for entry in entries.flatten() {
            let Some(pid) = entry
                .file_name()
                .to_str()
                .and_then(|name| name.parse::<i32>().ok())
            else {
                continue;
            };
            if session_of(pid) == Some(session) {
                // SAFETY: kill has no memory effects.
                unsafe { libc::kill(pid, signal) };
            }
        }
    }
}

fn session_of(pid: i32) -> Option<i32> {
    let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    // The command name may hold spaces and parentheses; fields resume after the last ')'.
    let rest = &stat[stat.rfind(')')? + 1..];
    rest.split_whitespace().nth(3)?.parse().ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_its_own_session() {
        let expected = unsafe { libc::getsid(0) };
        assert_eq!(session_of(std::process::id() as i32), Some(expected));
    }

    #[test]
    fn parses_only_known_signals() {
        assert_eq!(parse_signal(b"SIGKILL"), Some(libc::SIGKILL));
        assert_eq!(parse_signal(b"SIGSTOP"), None);
    }
}
