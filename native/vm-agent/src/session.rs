//! One connection runs one guest process as the leader of its own session. Signals reach the whole
//! session; a connection that drops before the process's exit was sent ends the session.

use crate::frame::{self, Frame};
use serde::Deserialize;
use std::collections::BTreeMap;
use std::fs::File;
use std::io::{self, Read, Write};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::os::unix::net::UnixStream;
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

const CHUNK: usize = 64 * 1024;
const DISCONNECT_GRACE: Duration = Duration::from_secs(1);
// A PTY's background processes can hold it open after the shell exits; ssh stopped reading too.
const PTY_DRAIN: Duration = Duration::from_millis(200);
const TTY_GID: u32 = 5;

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
}

#[derive(Deserialize, Clone, Copy)]
struct Size {
    cols: u16,
    rows: u16,
}

type Writer = Arc<Mutex<UnixStream>>;

fn send(writer: &Writer, kind: u8, payload: &[u8]) -> io::Result<()> {
    let mut stream = writer
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    frame::write_frame(&mut *stream, kind, payload)
}

pub fn serve(stream: UnixStream, identity: Option<Identity>) -> io::Result<()> {
    let mut reader = stream.try_clone()?;
    let writer: Writer = Arc::new(Mutex::new(stream));
    let Some(first) = frame::read_frame(&mut reader)? else {
        return Ok(());
    };
    match first.kind {
        frame::PING => send(&writer, frame::PONG, frame::PROTOCOL_VERSION.as_bytes()),
        frame::OPEN => match serde_json::from_slice::<Open>(&first.payload) {
            Ok(open) if !open.command.is_empty() => run(open, identity, reader, writer),
            _ => send(&writer, frame::ERROR, b"invalid open request"),
        },
        _ => send(&writer, frame::ERROR, b"expected open or ping"),
    }
}

enum Io {
    Pipes,
    Pty { master: Arc<File> },
}

fn run(
    open: Open,
    identity: Option<Identity>,
    mut reader: UnixStream,
    writer: Writer,
) -> io::Result<()> {
    if !Path::new(&open.cwd).is_dir() {
        let message = format!("cd: {}: No such directory\n", open.cwd);
        send(&writer, frame::STDERR, message.as_bytes())?;
        return send(&writer, frame::EXIT, &exit_payload(1, 0));
    }
    let mut command = Command::new(&open.command[0]);
    command
        .args(&open.command[1..])
        .env_clear()
        .envs(&open.env)
        .current_dir(&open.cwd);
    if let Some(identity) = identity {
        // As root, std drops supplementary groups before setgid/setuid.
        command.uid(identity.uid).gid(identity.gid);
    }
    let pty = open.pty.is_some();
    let (io_kind, slave) = match open.pty {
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
            (
                Io::Pty {
                    master: Arc::new(File::from(master)),
                },
                Some(slave),
            )
        }
        None => {
            command
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
            (Io::Pipes, None)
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
            send(&writer, frame::STDERR, message.as_bytes())?;
            return send(&writer, frame::EXIT, &exit_payload(code, 0));
        }
    };
    drop(slave);
    let session = child.id() as i32;
    send(&writer, frame::STARTED, &(session as u32).to_be_bytes())?;

    let exited = Arc::new(AtomicBool::new(false));
    let mut stdin: Option<Box<dyn Write + Send>> = match &io_kind {
        Io::Pipes => child
            .stdin
            .take()
            .map(|pipe| Box::new(pipe) as Box<dyn Write + Send>),
        Io::Pty { master } => Some(Box::new(master.try_clone()?)),
    };
    let master = match &io_kind {
        Io::Pty { master } => Some(master.clone()),
        Io::Pipes => None,
    };
    let streams = child_streams(&mut child, &io_kind)?;
    spawn_waiter(child, streams, pty, writer.clone(), exited.clone());

    while let Ok(Some(frame)) = frame::read_frame(&mut reader) {
        // A closed stdin (the process stopped reading) only ends further input.
        if handle(&frame, &mut stdin, master.as_deref(), session).is_err()
            && frame.kind == frame::STDIN
        {
            stdin = None;
        }
    }
    drop(stdin);
    if !exited.load(Ordering::SeqCst) {
        signal_session(session, libc::SIGHUP);
        thread::sleep(DISCONNECT_GRACE);
        if !exited.load(Ordering::SeqCst) {
            signal_session(session, libc::SIGKILL);
        }
    }
    Ok(())
}

fn handle(
    frame: &Frame,
    stdin: &mut Option<Box<dyn Write + Send>>,
    master: Option<&File>,
    session: i32,
) -> io::Result<()> {
    match frame.kind {
        frame::STDIN => {
            if let Some(input) = stdin.as_mut() {
                input.write_all(&frame.payload)?;
                input.flush()?;
            }
        }
        frame::STDIN_END => *stdin = None,
        frame::RESIZE => {
            if let (Some(master), [c0, c1, r0, r1]) = (master, frame.payload.as_slice()) {
                set_size(
                    master.as_raw_fd(),
                    Size {
                        cols: u16::from_be_bytes([*c0, *c1]),
                        rows: u16::from_be_bytes([*r0, *r1]),
                    },
                )?;
            }
        }
        frame::SIGNAL => {
            if let Some(signal) = parse_signal(&frame.payload) {
                signal_session(session, signal);
            }
        }
        _ => {}
    }
    Ok(())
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

struct Streams {
    out: Vec<(u8, Box<dyn Read + Send>)>,
}

fn child_streams(child: &mut Child, io_kind: &Io) -> io::Result<Streams> {
    let mut out: Vec<(u8, Box<dyn Read + Send>)> = Vec::new();
    match io_kind {
        Io::Pipes => {
            if let Some(stdout) = child.stdout.take() {
                out.push((frame::STDOUT, Box::new(stdout)));
            }
            if let Some(stderr) = child.stderr.take() {
                out.push((frame::STDERR, Box::new(stderr)));
            }
        }
        Io::Pty { master } => out.push((frame::STDOUT, Box::new(master.try_clone()?))),
    }
    Ok(Streams { out })
}

fn spawn_waiter(
    mut child: Child,
    streams: Streams,
    pty: bool,
    writer: Writer,
    exited: Arc<AtomicBool>,
) {
    let (done_sender, done) = mpsc::channel::<()>();
    let pumps: Vec<_> = streams
        .out
        .into_iter()
        .map(|(kind, mut source)| {
            let writer = writer.clone();
            let done_sender = done_sender.clone();
            thread::spawn(move || {
                let mut buffer = vec![0u8; CHUNK];
                loop {
                    match source.read(&mut buffer) {
                        Ok(0) => break,
                        Ok(n) => {
                            if send(&writer, kind, &buffer[..n]).is_err() {
                                break;
                            }
                        }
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
        exited.store(true, Ordering::SeqCst);
        let _ = send(&writer, frame::EXIT, &exit_payload(code, signal));
        let stream = writer
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let _ = stream.shutdown(std::net::Shutdown::Both);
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
