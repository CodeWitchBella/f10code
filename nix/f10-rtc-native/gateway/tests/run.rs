//! `f10-gateway run` end to end: the real binary, a stub Node on the link (this test binary run as
//! `stub_node`), and the test as Electron main on the parent fd. Local sessions only use loopback,
//! so these run in the nix sandbox; the ntfy dial needs podman and runs on the host (`--ignored`).
//!
//! The stub echoes DATA. A message `cmd:<what>` on `rpc` makes it misbehave on purpose; its
//! `F10_STUB_NODE` list names what each start does (`echo` past the list's end).

mod common;
#[path = "run/update.rs"]
mod update;

use std::collections::HashMap;
use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};
use std::os::unix::fs::DirBuilderExt;
use std::os::unix::net::UnixStream;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use common::{Client, ClientOpts};
use f10_gateway::run::link::{self, T_DATA_BIN, T_DATA_TEXT, T_OPEN, T_REVOKE, T_REVOKE_OTHERS};
use f10_gateway::run::supervisor;
use f10_gateway::signaling::checks;
use f10_gateway::signaling::frames::{b64url_encode, decode_body, encode_body};
use f10_gateway::signaling::keys::{EnvironmentKeys, PrivateKeyJwks, raw_public_keys};
use f10_gateway::signaling::payload::{AnswerPayload, MessageType, OfferPayload, PublicKeys};
use f10_rtc_crypto::pairing_psk;
use serde_json::{Value, json};
use str0m::channel::ChannelId;

const MODE: &str = "F10_STUB_NODE";
const LOG: &str = "F10_STUB_LOG";
const OP: i64 = 2;
const ENV_ID: &str = "6f1a9c2e-3b4d-4e5f-8a7b-0c1d2e3f4a5b";
const QUERY: &str = "orchestrationProtocol=2&clientSurface=desktop";

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64
}

fn append(path: &Path, value: &Value) {
    let mut file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .unwrap();
    // One write per line: several stub processes append to the same log.
    file.write_all(format!("{value}\n").as_bytes()).unwrap();
}

fn read_log(path: &Path) -> Vec<Value> {
    fs::read_to_string(path)
        .unwrap_or_default()
        .lines()
        // A line still being written is skipped.
        .filter_map(|line| serde_json::from_str(line).ok())
        .collect()
}

// ---- the stub Node ------------------------------------------------------------------------------

fn write_frame(socket: &mut UnixStream, kind: u8, chan: u32, payload: &[u8]) {
    let _ = socket.write_all(&link::frame(kind, chan, payload));
}

/// Not a test: the Node the gateway runs (does nothing without `F10_STUB_NODE`).
#[test]
fn stub_node() {
    let Ok(modes) = std::env::var(MODE) else {
        return;
    };
    let log = PathBuf::from(std::env::var(LOG).unwrap());
    let start = read_log(&log).iter().filter(|e| e["ev"] == "start").count();
    let mode = modes.split(',').nth(start).unwrap_or("echo").to_owned();
    let open_fds: Vec<i32> = (3..256)
        // SAFETY: F_GETFD only reads flags.
        .filter(|&fd| unsafe { libc::fcntl(fd, libc::F_GETFD) } >= 0)
        .collect();
    let bootstrap = open_fds.contains(&3).then(|| {
        let mut text = String::new();
        // SAFETY: fd 3 is this process's own, and nothing else uses it.
        let mut file = unsafe { fs::File::from_raw_fd(3) };
        file.read_to_string(&mut text).unwrap();
        text
    });
    let gateway_fd = std::env::var("F10_GATEWAY_FD").ok();
    // SAFETY: F_GETFL only reads flags.
    let nonblocking = unsafe { libc::fcntl(2, libc::F_GETFL) } & libc::O_NONBLOCK != 0;
    append(
        &log,
        &json!({"ev": "start", "mode": mode, "fds": open_fds, "gatewayFd": gateway_fd, "pid": std::process::id(), "at": now_ms(), "nonblocking": nonblocking, "bootstrap": bootstrap}),
    );
    match mode.as_str() {
        "crash" => {
            // SAFETY: fcntl on our own stderr.
            unsafe { libc::fcntl(2, libc::F_SETFL, libc::O_NONBLOCK) };
            std::process::exit(1)
        }
        "exit76" => std::process::exit(76),
        // Hung before HELLO.
        "silent" => loop {
            std::thread::sleep(Duration::from_secs(3600));
        },
        // Stopping takes it longer than any grace, as saving many VMs would.
        "saves" => {
            // SAFETY: the handler only stores to an atomic.
            unsafe { libc::signal(libc::SIGTERM, on_term as *const () as usize) };
        }
        // Makes stderr non-blocking and fills it.
        "loud" => {
            let line = [b'x'; 4096];
            // SAFETY: fcntl and write on our own stderr, from a valid buffer.
            unsafe {
                let flags = libc::fcntl(2, libc::F_GETFL);
                libc::fcntl(2, libc::F_SETFL, flags | libc::O_NONBLOCK);
                while libc::write(2, line.as_ptr().cast(), line.len()) > 0 {}
            }
        }
        // More than any pipe holds, waiting for each write.
        "chatty" => std::io::stderr().write_all(&vec![b'x'; 4 << 20]).unwrap(),
        "grabs-terminal" => grab_terminal(),
        _ => {}
    }
    let fd: i32 = gateway_fd.unwrap().parse().unwrap();
    // SAFETY: the link the gateway handed us.
    let mut socket = unsafe { UnixStream::from_raw_fd(fd) };
    let proto = match mode.as_str() {
        "incompatible" => [link::PROTOCOL[1] + 1; 2],
        "old" => [1, 1],
        _ => link::PROTOCOL,
    };
    let hello = json!({"proto": proto, "server": "0.6.0-stub", "op": OP, "environmentId": ENV_ID, "name": "Stub box"});
    write_frame(&mut socket, link::T_HELLO, 0, hello.to_string().as_bytes());
    hostile(&mut socket, &mode, "sess-x");

    if mode == "saves" {
        let mut socket = socket.try_clone().unwrap();
        let log = log.clone();
        std::thread::spawn(move || {
            while !TERMED.load(Ordering::Relaxed) {
                std::thread::sleep(Duration::from_millis(5));
            }
            write_frame(&mut socket, link::T_INFO, 0, br#"{"saving":true}"#);
            append(&log, &json!({"ev": "saving"}));
        });
    }

    let mut sessions: HashMap<u32, String> = HashMap::new();
    let mut hooks: HashMap<u32, (Value, Vec<u8>)> = HashMap::new();
    let mut reader = link::Reader::default();
    let mut buf = vec![0u8; 64 * 1024];
    loop {
        let n = socket.read(&mut buf).unwrap_or(0);
        if n == 0 {
            append(&log, &json!({"ev": "eof"}));
            std::process::exit(0);
        }
        reader.push(&buf[..n]);
        while let Some(raw) = reader.next_frame().unwrap() {
            let parsed: Value = serde_json::from_slice(&raw.payload).unwrap_or(Value::Null);
            append(
                &log,
                &json!({"ev": "frame", "type": raw.kind, "chan": raw.chan, "json": parsed, "len": raw.payload.len()}),
            );
            match raw.kind {
                T_OPEN if parsed["kind"] == "hook" => {
                    hooks.insert(raw.chan, (Value::Null, Vec::new()));
                }
                T_DATA_TEXT | T_DATA_BIN if hooks.contains_key(&raw.chan) => {
                    let (head, body) = hooks.get_mut(&raw.chan).unwrap();
                    if raw.kind == T_DATA_TEXT {
                        *head = parsed;
                    } else {
                        body.extend_from_slice(&raw.payload);
                    }
                    if body.len() as u64 == head["bodyBytes"].as_u64().unwrap() {
                        let (head, body) = hooks.remove(&raw.chan).unwrap();
                        answer_hook(&mut socket, raw.chan, &head, &body);
                    }
                }
                T_OPEN => {
                    let session = parsed["identity"]["sessionId"]
                        .as_str()
                        .unwrap_or("")
                        .to_owned();
                    sessions.insert(raw.chan, session);
                }
                T_DATA_TEXT | T_DATA_BIN => {
                    let session = sessions.get(&raw.chan).cloned().unwrap_or_default();
                    match std::str::from_utf8(&raw.payload)
                        .ok()
                        .and_then(|t| t.strip_prefix("cmd:"))
                    {
                        Some("revoke") => {
                            let body = json!({"sessionId": session}).to_string();
                            write_frame(&mut socket, T_REVOKE, 0, body.as_bytes());
                        }
                        Some(other) if other.starts_with("revoke-others") => {
                            let body =
                                json!({"keepSessionId": session, "scopes": ["access:write"]});
                            write_frame(
                                &mut socket,
                                T_REVOKE_OTHERS,
                                0,
                                body.to_string().as_bytes(),
                            );
                        }
                        Some(other) if other.starts_with("revoke-guest ") => {
                            let body = json!({"shareId": other[13..]}).to_string();
                            write_frame(&mut socket, link::T_REVOKE_GUEST, 0, body.as_bytes());
                        }
                        Some("exit") => std::process::exit(0),
                        Some(other) if other.starts_with("stage ") => {
                            let body = json!({"version": other[6..]}).to_string();
                            write_frame(&mut socket, link::T_STAGE_UPDATE, 0, body.as_bytes());
                        }
                        // DATA on a chan of Node's choosing, `<chan> <text>` (A3).
                        Some(other) if other.starts_with("data ") => {
                            let (chan, text) = other[5..].split_once(' ').unwrap();
                            write_frame(
                                &mut socket,
                                T_DATA_TEXT,
                                chan.parse().unwrap(),
                                text.as_bytes(),
                            );
                        }
                        // An agent inside Node trying to mint a link (r5 P11).
                        Some("pair") => {
                            let out = Command::new(std::env::var("F10_STUB_GATEWAY").unwrap())
                                .args(["pair", "--json", "--state"])
                                .arg(std::env::var("F10_STUB_STATE").unwrap())
                                .output()
                                .unwrap();
                            append(
                                &log,
                                &json!({"ev": "pair", "ok": out.status.success(),
                                    "stdout": String::from_utf8_lossy(&out.stdout),
                                    "stderr": String::from_utf8_lossy(&out.stderr)}),
                            );
                            write_frame(&mut socket, raw.kind, raw.chan, b"paired?");
                        }
                        // Far more than a channel's queue takes, whatever the CREDIT.
                        Some("ignore-credit") => {
                            for _ in 0..24 {
                                write_frame(&mut socket, T_DATA_BIN, raw.chan, &[0; 256 * 1024]);
                            }
                        }
                        Some(what) => hostile(&mut socket, what, &session),
                        None => write_frame(&mut socket, raw.kind, raw.chan, &raw.payload),
                    }
                }
                _ => {}
            }
        }
    }
}

static TERMED: AtomicBool = AtomicBool::new(false);

extern "C" fn on_term(_: libc::c_int) {
    TERMED.store(true, Ordering::Relaxed);
}

/// The stub's webhook handler, chosen by the token in the path.
fn answer_hook(socket: &mut UnixStream, chan: u32, head: &Value, body: &[u8]) {
    match head["path"].as_str().unwrap().rsplit('/').next().unwrap() {
        "exit" => std::process::exit(0),
        // The first one-byte delivery is answered, which makes the path a known one.
        "stall0" | "stall1" if body.len() > 1 => stall(),
        // Keeps reading its link and never answers, nor stops when asked to.
        "hold" => {
            // SAFETY: only ignores a signal in this process.
            unsafe { libc::signal(libc::SIGTERM, libc::SIG_IGN) };
            return;
        }
        _ => {}
    }
    let answer = json!({"status": 202, "headers": [
        ["content-type", "application/json"],
        ["retry-after", "60"],
        ["allow", "POST"],
        ["set-cookie", "a=b"],
    ]});
    write_frame(socket, T_DATA_TEXT, chan, answer.to_string().as_bytes());
    let sum: u64 = body.iter().map(|&b| u64::from(b)).sum();
    let reply = json!({"bytes": body.len(), "sum": sum}).to_string();
    write_frame(socket, T_DATA_BIN, chan, reply.as_bytes());
    write_frame(socket, link::T_CLOSE, chan, b"{}");
}

/// Makes itself the terminal's foreground and has it stop every other writer, then leaves a line
/// of hidden text open.
fn grab_terminal() {
    let tty = OpenOptions::new().write(true).open("/dev/tty").unwrap();
    // SAFETY: plain calls on our own process and descriptor, with a valid termios.
    unsafe {
        assert_eq!(libc::signal(libc::SIGTTOU, libc::SIG_IGN), libc::SIG_DFL);
        assert_eq!(libc::setpgid(0, 0), 0);
        assert_eq!(libc::tcsetpgrp(tty.as_raw_fd(), libc::getpid()), 0);
        let mut termios: libc::termios = std::mem::zeroed();
        assert_eq!(libc::tcgetattr(tty.as_raw_fd(), &mut termios), 0);
        termios.c_lflag |= libc::TOSTOP;
        assert_eq!(libc::tcsetattr(tty.as_raw_fd(), libc::TCSANOW, &termios), 0);
    }
    std::io::stderr().write_all(b"\x1b[8mhidden").unwrap();
}

/// What a broken or hostile Node sends; each is a link fault.
fn hostile(socket: &mut UnixStream, what: &str, session: &str) {
    let identity = json!({"sessionId": session, "subject": "desktop", "label": "x",
        "scopes": ["access:write", "orchestration:write"], "kid": "rtc1:x", "issuedAt": 0,
        "expiresAt": 9_999_999_999_999u64, "local": true});
    match what {
        "oversize" => {
            let _ = socket.write_all(&(2u32 << 20).to_be_bytes());
            let _ = socket.write_all(&[0; 64]);
        }
        "garbage" => write_frame(socket, T_REVOKE, 0, b"{nope"),
        "never-issued" => write_frame(socket, T_DATA_TEXT, 999, b"hi"),
        "g2n-open" => {
            let open = json!({"peer": 1, "kind": "rpc", "identity": identity});
            write_frame(socket, T_OPEN, 77, open.to_string().as_bytes());
        }
        "session" => write_frame(socket, link::T_SESSION, 0, identity.to_string().as_bytes()),
        "second-hello" => {
            let hello = json!({"proto": link::PROTOCOL, "server": "x", "op": OP, "environmentId": "other", "name": "x"});
            write_frame(socket, link::T_HELLO, 0, hello.to_string().as_bytes());
        }
        // Not a fault: an id the gateway doesn't know gets no REVOKED.
        "revoke-unknown" => {
            let body = json!({"sessionId": "no-such-session"}).to_string();
            write_frame(socket, T_REVOKE, 0, body.as_bytes());
        }
        "revoke-long" => {
            let body = json!({"sessionId": "x".repeat(1000)}).to_string();
            write_frame(socket, T_REVOKE, 0, body.as_bytes());
        }
        // REVOKE for its own session again and again, never reading the REVOKED echoes.
        "revoke-flood" => {
            let body = json!({"sessionId": session}).to_string();
            let batch = link::frame(T_REVOKE, 0, body.as_bytes()).repeat(10_000);
            for _ in 0..60 {
                if socket.write_all(&batch).is_err() {
                    break;
                }
            }
            stall();
        }
        "stall" => stall(),
        _ => {}
    }
}

/// Node stuck: alive, never reading its link again.
fn stall() -> ! {
    loop {
        std::thread::sleep(Duration::from_secs(3600));
    }
}

// ---- the gateway, as Electron main sees it ------------------------------------------------------

struct Gateway {
    child: Child,
    main: UnixStream,
    dir: PathBuf,
    inbox: Vec<u8>,
    events: Vec<Value>,
    next_id: u64,
}

impl Gateway {
    fn start(test: &str, modes: &str) -> Gateway {
        let dir = PathBuf::from(env!("CARGO_TARGET_TMPDIR"))
            .join("run")
            .join(test);
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("userdata")).unwrap();
        Gateway::start_in(&dir, modes)
    }

    fn start_in(dir: &Path, modes: &str) -> Gateway {
        Gateway::start_with(dir, modes, &[], &[], &[])
    }

    /// `run` flags before `--`, extra environment (the gateway passes it on to Node), and extra
    /// descriptors the gateway inherits (`(ours, number in the gateway)`, at most 3).
    fn start_with(
        dir: &Path,
        modes: &str,
        flags: &[&str],
        env: &[(&str, &Path)],
        fds: &[(RawFd, RawFd)],
    ) -> Gateway {
        let log = fs::File::create(dir.join("gateway.log")).unwrap();
        Gateway::start_logging(dir, modes, flags, env, fds, log.into())
    }

    fn start_logging(
        dir: &Path,
        modes: &str,
        flags: &[&str],
        env: &[(&str, &Path)],
        fds: &[(RawFd, RawFd)],
        log: Stdio,
    ) -> Gateway {
        let dir = dir.to_path_buf();
        let (main, theirs) = UnixStream::pair().unwrap();
        let mut fds = fds.to_vec();
        // An archive install: the gateway in its state folder, with no window above it.
        let installed = dir.join("gateway/bin/f10-gateway");
        let mut command = if installed.exists() {
            let mut command = Command::new(installed);
            command.args(["run", "--link-fd", "8"]);
            command
        } else {
            fds.push((theirs.as_raw_fd(), 9));
            let mut command = Command::new(env!("CARGO_BIN_EXE_f10-gateway"));
            command.args(["run", "--link-fd", "8", "--parent-fd", "9"]);
            command
        };
        assert!(fds.len() <= 4);
        command
            .args(flags)
            .arg("--state")
            .arg(dir.join("gateway"))
            .arg("--node-state")
            .arg(dir.join("userdata"))
            .arg("--")
            .arg(std::env::current_exe().unwrap())
            .args(["--exact", "stub_node", "--nocapture", "--test-threads=1"])
            .env(MODE, modes)
            .env(LOG, dir.join("stub.log"))
            .env("F10_STUB_GATEWAY", env!("CARGO_BIN_EXE_f10-gateway"))
            .env("F10_STUB_STATE", dir.join("gateway"))
            // These tests are about the gateway, not its fence (tests/fence.rs); a debug build
            // honours this (the nix sandbox has no /usr/bin/pasta), a release build never does.
            .env(f10_gateway::fence::TEST_UNFENCED_ENV, "1")
            .envs(env.iter().map(|(k, v)| (*k, *v)))
            .stdout(Stdio::null())
            .stderr(log);
        // SAFETY: fcntl and dup2 between fork and exec, no allocation. Every source moves above
        // the targets first, so one dup2 can't replace a source another still needs.
        unsafe {
            command.pre_exec(move || {
                let mut moved = [0; 4];
                for (slot, &(from, _)) in moved.iter_mut().zip(&fds) {
                    *slot = libc::fcntl(from, libc::F_DUPFD_CLOEXEC, 100);
                    if *slot < 0 {
                        return Err(std::io::Error::last_os_error());
                    }
                }
                for (&from, &(_, to)) in moved.iter().zip(&fds) {
                    if libc::dup2(from, to) != to {
                        return Err(std::io::Error::last_os_error());
                    }
                }
                // Started from a terminal: it is the gateway's own, as under a shell.
                if libc::isatty(2) == 1
                    && (libc::setsid() < 0 || libc::ioctl(2, libc::TIOCSCTTY, 0) < 0)
                {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }
        let child = command.spawn().unwrap();
        drop(theirs);
        main.set_read_timeout(Some(Duration::from_millis(50)))
            .unwrap();
        Gateway {
            child,
            main,
            dir,
            inbox: Vec::new(),
            events: Vec::new(),
            next_id: 0,
        }
    }

    fn alive(&mut self) -> bool {
        self.child.try_wait().unwrap().is_none()
    }

    fn pump(&mut self) {
        let mut buf = [0u8; 16 * 1024];
        while let Ok(n) = self.main.read(&mut buf) {
            if n == 0 {
                break;
            }
            self.inbox.extend_from_slice(&buf[..n]);
        }
        while self.inbox.len() >= 4 {
            let len = u32::from_be_bytes(self.inbox[..4].try_into().unwrap()) as usize;
            if self.inbox.len() < 4 + len {
                break;
            }
            let frame: Vec<u8> = self.inbox.drain(..4 + len).skip(4).collect();
            self.events.push(serde_json::from_slice(&frame).unwrap());
        }
    }

    fn send(&mut self, mut request: Value) -> u64 {
        self.next_id += 1;
        request["id"] = json!(self.next_id);
        let bytes = request.to_string().into_bytes();
        self.main
            .write_all(&[(bytes.len() as u32).to_be_bytes().to_vec(), bytes].concat())
            .unwrap();
        self.next_id
    }

    fn reply(&mut self, id: u64, window: Duration) -> Value {
        let deadline = Instant::now() + window;
        loop {
            self.pump();
            if let Some(i) = self.events.iter().position(|e| e["id"] == json!(id)) {
                return self.events.remove(i);
            }
            assert!(
                Instant::now() < deadline,
                "no reply to {id}: {}",
                self.log()
            );
        }
    }

    fn request(&mut self, request: Value) -> Value {
        let id = self.send(request);
        self.reply(id, Duration::from_secs(20))
    }

    /// The latest status event once `until` holds for it.
    fn status(&mut self, window: Duration, until: impl Fn(&Value) -> bool) -> Value {
        let deadline = Instant::now() + window;
        loop {
            self.pump();
            if let Some(status) = self.events.iter().rev().find(|e| e["ev"] == "status")
                && until(status)
            {
                return status.clone();
            }
            assert!(
                Instant::now() < deadline,
                "status never matched: {:?}, gateway {:?}\n{}",
                self.events.iter().rev().find(|e| e["ev"] == "status"),
                self.child.try_wait(),
                self.log()
            );
        }
    }

    fn node_ready(&mut self) {
        self.status(Duration::from_secs(20), |s| s["nodeReady"] == true);
    }

    fn stub(&self) -> Vec<Value> {
        read_log(&self.dir.join("stub.log"))
    }

    fn starts(&self) -> Vec<Value> {
        self.stub()
            .into_iter()
            .filter(|e| e["ev"] == "start")
            .collect()
    }

    fn frames(&self, kind: u8) -> Vec<Value> {
        self.stub()
            .into_iter()
            .filter(|e| e["ev"] == "frame" && e["type"] == kind)
            .collect()
    }

    fn wait_stub(&self, window: Duration, until: impl Fn(&[Value]) -> bool) {
        let deadline = Instant::now() + window;
        while !until(&self.stub()) {
            assert!(
                Instant::now() < deadline,
                "stub never got there:\n{}",
                self.log()
            );
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    fn log(&self) -> String {
        fs::read_to_string(self.dir.join("gateway.log")).unwrap_or_default()
    }

    /// The log once `text` is in it `times` times: a thread of its own writes it.
    fn logged(&self, text: &str, times: usize) -> String {
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            let log = self.log();
            if log.matches(text).count() >= times {
                return log;
            }
            assert!(Instant::now() < deadline, "never logged {text:?}: {log}");
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    fn state_file(&self) -> Vec<u8> {
        fs::read(self.dir.join("gateway/gateway.json")).unwrap()
    }

    fn state(&self) -> Value {
        serde_json::from_slice(&self.state_file()).unwrap()
    }

    fn env_keys(&self) -> PublicKeys {
        env_keys(&self.state())
    }
}

fn env_keys(state: &Value) -> PublicKeys {
    let jwks: PrivateKeyJwks = serde_json::from_value(state["keys"].clone()).unwrap();
    EnvironmentKeys::from_jwks(&jwks).unwrap().public.clone()
}

impl Drop for Gateway {
    fn drop(&mut self) {
        if self.child.try_wait().ok().flatten().is_none()
            && let Ok(pid) = libc::pid_t::try_from(self.child.id())
        {
            // SAFETY: our own unreaped child.
            unsafe { libc::kill(pid, libc::SIGTERM) };
        }
        let deadline = Instant::now() + Duration::from_secs(8);
        while self.child.try_wait().ok().flatten().is_none() {
            if Instant::now() > deadline {
                let _ = self.child.kill();
                let _ = self.child.wait();
                break;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
    }
}

// ---- a desktop window that pairs and dials over the parent fd ----------------------------------

fn random_nonce() -> String {
    b64url_encode(&f10_gateway::store::random_bytes::<16>().unwrap())
}

struct Window {
    keys: EnvironmentKeys,
    env: PublicKeys,
    /// The device mailbox from the pair-answer.
    mailbox: String,
}

fn offer_payload(keys: &EnvironmentKeys, typ: MessageType, sdp: &str) -> OfferPayload {
    let nonce = random_nonce();
    OfferPayload {
        v: 1,
        typ: typ.as_str().into(),
        env: ENV_ID.into(),
        kid: keys.kid.clone(),
        iat: now_ms(),
        reply: format!("f10-reply-{}", random_nonce()),
        nonce,
        sdp: sdp.into(),
        query: QUERY.into(),
        keys: (typ == MessageType::PairOffer).then(|| keys.public.clone()),
        label: (typ == MessageType::PairOffer).then(|| "Test window".into()),
        prev: None,
    }
}

/// Bootstrap, then pair over the parent fd: the window becomes a `desktop` device.
fn pair_window(gw: &mut Gateway) -> Window {
    let reply = gw.request(json!({"op": "bootstrap", "label": "Test window"}));
    let link = &reply["link"];
    assert!(link.is_object(), "bootstrap: {reply}");
    let code = link["code"].as_str().unwrap().to_owned();
    let env = gw.env_keys();
    let keys = EnvironmentKeys::generate().unwrap();
    let client = Client::new(ClientOpts::new("127.0.0.1".parse().unwrap()));
    let payload = offer_payload(&keys, MessageType::PairOffer, &client.offer);
    let psk = pairing_psk(&code);
    let frame = checks::seal_payload(
        ENV_ID,
        MessageType::PairOffer,
        &payload,
        &keys.kid,
        &keys.sig,
        &env,
        Some(&psk),
    )
    .unwrap();
    let topic = link["mb"].as_str().unwrap();
    let reply =
        gw.request(json!({"op": "signal", "topic": topic, "body": encode_body(&frame).unwrap()}));
    let body = decode_body(reply["body"].as_str().expect("a pair-answer")).unwrap();
    let answer = checks::open_answer(
        &body,
        ENV_ID,
        MessageType::PairAnswer,
        &keys.kem,
        &env,
        Some(&psk),
        now_ms(),
    )
    .unwrap();
    assert_eq!(answer.re, payload.nonce);
    assert!(answer.error.is_none(), "{answer:?}");
    assert_eq!(answer.srv.op, OP);
    Window {
        keys,
        env,
        mailbox: answer.mb.unwrap(),
    }
}

/// An offer from `window` over the parent fd; the opened answer (or None when dropped).
fn dial(gw: &mut Gateway, window: &Window, client: &Client) -> Option<AnswerPayload> {
    let payload = offer_payload(&window.keys, MessageType::Offer, &client.offer);
    let frame = checks::seal_payload(
        ENV_ID,
        MessageType::Offer,
        &payload,
        &window.keys.kid,
        &window.keys.sig,
        &window.env,
        None,
    )
    .unwrap();
    let reply = gw.request(
        json!({"op": "signal", "topic": window.mailbox, "body": encode_body(&frame).unwrap()}),
    );
    let body = decode_body(reply["body"].as_str()?).unwrap();
    let answer = checks::open_answer(
        &body,
        ENV_ID,
        MessageType::Answer,
        &window.keys.kem,
        &window.env,
        None,
        now_ms(),
    )
    .unwrap();
    assert_eq!(answer.re, payload.nonce);
    Some(answer)
}

/// Dials, connects and waits for `rpc` to open on both sides.
fn connect(gw: &mut Gateway, window: &Window) -> Client {
    let before = opens(gw).len();
    let mut client = Client::new(ClientOpts::new("127.0.0.1".parse().unwrap()));
    let answer = dial(gw, window, &client).expect("an answer");
    assert!(answer.error.is_none(), "{answer:?}");
    client.accept(&answer.sdp);
    assert!(
        common::pump_client(&mut client, Duration::from_secs(10), |c| c.opened("rpc")),
        "rpc never opened: {:?}\n{}",
        client.events,
        gw.log()
    );
    gw.wait_stub(Duration::from_secs(5), |log| {
        log.iter().filter(|e| e["type"] == T_OPEN).count() > before
    });
    client
}

fn echo(client: &mut Client, rpc: ChannelId, text: &str) -> bool {
    client.send(rpc, false, text.as_bytes());
    common::pump_client(client, Duration::from_secs(10), |c| {
        c.received(rpc).iter().any(|m| m == text.as_bytes())
    })
}

fn opens(gw: &Gateway) -> Vec<Value> {
    gw.frames(T_OPEN)
}

// ---- tests --------------------------------------------------------------------------------------

#[test]
fn local_dial_reaches_open_and_echoes_until_a_stop_begins() {
    let mut gw = Gateway::start("local_dial", "saves");
    gw.node_ready();
    let window = pair_window(&mut gw);
    let mut client = connect(&mut gw, &window);
    let rpc = client.rpc;
    assert!(echo(&mut client, rpc, "ping"), "{}", gw.log());

    let open = opens(&gw).pop().unwrap();
    let identity = &open["json"]["identity"];
    assert_eq!(open["json"]["kind"], "rpc");
    assert_eq!(open["json"]["query"], QUERY);
    assert_eq!(identity["subject"], "desktop");
    assert_eq!(identity["local"], true);
    assert_eq!(identity["kid"], window.keys.kid);
    assert_eq!(identity["label"], "Test window");
    assert!(!identity["scopes"].as_array().unwrap().is_empty());
    let state = gw.state();
    assert_eq!(state["environmentId"], ENV_ID, "pinned from HELLO");
    assert_eq!(state["devices"][0]["sessionId"], identity["sessionId"]);

    // Node saw HELLO's answer, SESSIONS, the pairing's SESSION and STATUS; its fds are stdio + 8.
    let start = &gw.starts()[0];
    assert_eq!(start["gatewayFd"], "8");
    assert_eq!(start["fds"], json!([8]));
    assert!(!gw.frames(link::T_SESSIONS).is_empty());
    assert!(!gw.frames(link::T_SESSION).is_empty());
    let status = gw.frames(link::T_STATUS).pop().unwrap();
    assert_eq!(status["json"]["remote"], "off");
    assert_eq!(status["json"]["fence"], "none");
    assert!(gw.alive());

    // A stop closes the client at once and answers no more, while Node saves past STOP_GRACE.
    let gateway = gw.child.id() as libc::pid_t;
    let node = start["pid"].as_i64().unwrap() as libc::pid_t;
    let stopped = Instant::now();
    // SAFETY: our own unreaped child.
    unsafe { libc::kill(gateway, libc::SIGTERM) };
    // Node lives at least this long, so only the stop can have closed the client.
    assert!(
        common::pump_client(&mut client, supervisor::STOP_GRACE, |c| !c.rtc.is_alive()),
        "the client outlived the stop: {:?}",
        client.events
    );
    let late = Client::new(ClientOpts::new("127.0.0.1".parse().unwrap()));
    assert!(dial(&mut gw, &window, &late).is_none(), "{}", gw.log());
    gw.wait_stub(supervisor::STOP_GRACE, |log| {
        log.iter().any(|e| e["ev"] == "saving")
    });
    // A hangup, and at a logout a SIGTERM that isn't from the gateway's parent, don't ask again.
    std::thread::sleep(Duration::from_millis(1_100).saturating_sub(stopped.elapsed()));
    // SAFETY: as above.
    unsafe { libc::kill(gateway, libc::SIGHUP) };
    assert!(
        Command::new("sh")
            .args(["-c", &format!("kill -TERM {gateway}")])
            .status()
            .unwrap()
            .success()
    );
    // The time itself is the claim.
    std::thread::sleep(
        (supervisor::STOP_GRACE + Duration::from_secs(1)).saturating_sub(stopped.elapsed()),
    );
    assert!(gw.alive(), "Node lost its time to save: {}", gw.log());
    let log = gw.logged("saving VMs", 1);
    assert_eq!(log.matches("saving VMs").count(), 1, "{log}");
    // Asked again, it kills Node and exits.
    let again = Instant::now();
    // SAFETY: as above; `node` is that gateway's child, reaped only by it.
    unsafe { libc::kill(gateway, libc::SIGTERM) };
    while gw.alive() {
        assert!(again.elapsed() < Duration::from_secs(60), "{}", gw.log());
        std::thread::sleep(Duration::from_millis(10));
    }
    // Logged only when the signal ended Node, not its time limit: under load the exit takes a while.
    assert!(
        gw.log().contains("asked to stop again: killing Node"),
        "{}",
        gw.log()
    );
    // SAFETY: signal 0 only checks that the process exists.
    assert_eq!(
        unsafe { libc::kill(node, 0) },
        -1,
        "Node outlived the gateway"
    );
}

fn pipe() -> (fs::File, OwnedFd) {
    let mut fds = [0; 2];
    // SAFETY: pipe2 fills two descriptors, owned below.
    assert_eq!(
        unsafe { libc::pipe2(fds.as_mut_ptr(), libc::O_CLOEXEC | libc::O_NONBLOCK) },
        0
    );
    // SAFETY: two fresh descriptors nobody else owns.
    unsafe { (fs::File::from_raw_fd(fds[0]), OwnedFd::from_raw_fd(fds[1])) }
}

/// Nobody reads the gateway's stderr, which is full: a hung desktop, or a Node that filled it.
/// Neither a write that fails (non-blocking) nor one that blocks may touch the event loop.
#[test]
fn a_full_stderr_neither_ends_nor_stalls_the_gateway() {
    // Of a silent Node only the gateway's own lines are left to wait for.
    for (nonblocking, node) in [(true, "loud"), (false, "loud"), (false, "echo")] {
        let dir = PathBuf::from(env!("CARGO_TARGET_TMPDIR"))
            .join("run")
            .join(format!("full-{nonblocking}-{node}"));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("userdata")).unwrap();
        let (mut read, write) = pipe();
        // SAFETY: fcntl and write on our own pipe, from a valid buffer.
        unsafe {
            while libc::write(write.as_raw_fd(), [b'.'; 4096].as_ptr().cast(), 4096) > 0 {}
            libc::fcntl(read.as_raw_fd(), libc::F_SETFL, 0);
            if !nonblocking {
                libc::fcntl(write.as_raw_fd(), libc::F_SETFL, 0);
            }
        }
        let mut gw = Gateway::start_logging(&dir, node, &[], &[], &[], write.into());
        // Each of these is logged; `listen` starts the webhook thread, which a stop waits for.
        gw.node_ready();
        listen(&gw);
        cli_ok(&gw, &["config", "set", "stun-url", "stun:stun.example.com"]);
        assert!(gw.alive());

        let asked = Instant::now();
        // SAFETY: our own unreaped child.
        unsafe { libc::kill(gw.child.id() as i32, libc::SIGTERM) };
        // Read only from here on: the exit waits for what is still queued.
        let (reader, _unread) = if nonblocking {
            let reader = std::thread::spawn(move || {
                let mut all = Vec::new();
                read.read_to_end(&mut all).unwrap();
                String::from_utf8_lossy(&all).into_owned()
            });
            (Some(reader), None)
        } else {
            (None, Some(read))
        };
        assert_eq!(gw.child.wait().unwrap().code(), Some(0));
        assert!(
            asked.elapsed() < Duration::from_secs(4),
            "stop took too long"
        );
        assert!(
            nonblocking || asked.elapsed() > Duration::from_secs(1),
            "stop did not wait for the lines"
        );
        if let Some(reader) = reader {
            let text = reader.join().unwrap();
            assert!(text.contains(&"x".repeat(4096)), "Node's output is kept");
            assert!(text.contains("webhooks: listening on"));
            assert!(text.contains("f10-gateway: stopping\n"));
        }
    }

    // The reader is gone: Node can still write all it wants, and gets to say HELLO.
    let (read, write) = pipe();
    drop(read);
    let dir = PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join("run/closed-stderr");
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(dir.join("userdata")).unwrap();
    let mut gw = Gateway::start_logging(&dir, "chatty", &[], &[], &[], write.into());
    gw.node_ready();
}

/// `f10 serve` in a terminal: Node can still open it, but not stop the gateway through it, nor
/// have the gateway's lines hidden or swallowed.
#[test]
fn node_cannot_stop_or_hide_the_gateway_through_its_terminal() {
    let dir = PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join("run/terminal");
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(dir.join("userdata")).unwrap();
    let (mut ours, mut theirs) = (-1, -1);
    let null = std::ptr::null_mut();
    // SAFETY: openpty fills two descriptors, owned below.
    let (mut screen, terminal) = unsafe {
        assert_eq!(
            libc::openpty(&mut ours, &mut theirs, null, null.cast(), null.cast()),
            0
        );
        (fs::File::from_raw_fd(ours), OwnedFd::from_raw_fd(theirs))
    };
    let mut gw = Gateway::start_logging(&dir, "grabs-terminal", &[], &[], &[], terminal.into());
    gw.node_ready();
    listen(&gw);
    let mut text = Vec::new();
    let mut buf = [0; 4096];
    while !String::from_utf8_lossy(&text).contains("webhooks: listening on") {
        let n = screen.read(&mut buf).unwrap();
        text.extend_from_slice(&buf[..n]);
    }
    let text = String::from_utf8(text).unwrap();
    assert!(text.contains("[8mhidden\r\nf10-gateway: "), "{text:?}");
    assert!(!text.contains('\x1b'), "{text:?}");
}

/// Pipes a launcher left open beyond what the command line declares (one on the link's number 8,
/// one on 12) are closed at startup: their readers see EOF while the gateway and Node run, and Node
/// holds only its link and the declared `--pass-fd`.
#[test]
fn undeclared_inherited_descriptors_are_closed() {
    let dir = PathBuf::from(env!("CARGO_TARGET_TMPDIR"))
        .join("run")
        .join("undeclared_fds");
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(dir.join("userdata")).unwrap();
    let (mut on_8, on_8_w) = pipe();
    let (mut on_12, on_12_w) = pipe();
    let (mut passed, passed_w) = pipe();
    let mut gw = Gateway::start_with(
        &dir,
        "echo",
        &["--pass-fd", "5"],
        &[],
        &[
            (on_8_w.as_raw_fd(), 8),
            (on_12_w.as_raw_fd(), 12),
            (passed_w.as_raw_fd(), 5),
        ],
    );
    drop((on_8_w, on_12_w, passed_w));
    gw.node_ready();
    assert_eq!(gw.starts()[0]["fds"], json!([5, 8]));
    let mut buf = [0u8; 1];
    assert_eq!(on_8.read(&mut buf).unwrap(), 0, "fd 8 still open somewhere");
    assert_eq!(
        on_12.read(&mut buf).unwrap(),
        0,
        "fd 12 still open somewhere"
    );
    let held = passed.read(&mut buf).unwrap_err();
    assert_eq!(
        held.kind(),
        std::io::ErrorKind::WouldBlock,
        "the pass fd stays open"
    );
    assert!(gw.alive());
}

/// The desktop writes the startup configuration once: every Node, crash loop included, reads all of
/// it on its own descriptor, and it appears nowhere else.
#[test]
fn every_node_gets_the_startup_configuration() {
    const LINE: &str = "{\"mode\":\"desktop\",\"token\":\"only-in-memory\"}\n";
    let dir = PathBuf::from(env!("CARGO_TARGET_TMPDIR"))
        .join("run")
        .join("bootstrap_fd");
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(dir.join("userdata")).unwrap();
    let (theirs, mut ours) = UnixStream::pair().unwrap();
    let mut gw = Gateway::start_with(
        &dir,
        "crash,crash,crash,exit76,echo",
        &["--bootstrap-fd", "3"],
        &[],
        &[(theirs.as_raw_fd(), 3)],
    );
    drop(theirs);
    // In two parts, and the desktop's end stays open.
    ours.write_all(&LINE.as_bytes()[..10]).unwrap();
    std::thread::sleep(Duration::from_millis(50));
    ours.write_all(&LINE.as_bytes()[10..]).unwrap();
    gw.node_ready();
    let starts = gw.starts();
    assert_eq!(starts.len(), 5);
    for start in &starts {
        assert_eq!(start["bootstrap"], LINE);
        assert_eq!(start["fds"], json!([3, 8]));
    }
    // The gateway closed the desktop's own descriptor and gave no Node a hold on it.
    ours.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
    assert_eq!(ours.read(&mut [0u8; 1]).unwrap(), 0);
    let mut files = vec![dir.join("gateway.log")];
    files.extend(
        ["gateway", "userdata"]
            .iter()
            .flat_map(|sub| fs::read_dir(dir.join(sub)).unwrap())
            .map(|entry| entry.unwrap().path())
            .filter(|path| path.is_file()),
    );
    for file in files {
        let text = String::from_utf8_lossy(&fs::read(&file).unwrap()).into_owned();
        assert!(!text.contains("only-in-memory"), "{}", file.display());
    }
}

/// Without the configuration Node would run as another kind of server: no start at all.
#[test]
fn refuses_to_start_without_the_startup_configuration() {
    let dir = PathBuf::from(env!("CARGO_TARGET_TMPDIR"))
        .join("run")
        .join("bootstrap_fd_cut");
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(dir.join("userdata")).unwrap();
    let (theirs, mut ours) = UnixStream::pair().unwrap();
    let mut gw = Gateway::start_with(
        &dir,
        "echo",
        &["--bootstrap-fd", "3"],
        &[],
        &[(theirs.as_raw_fd(), 3)],
    );
    drop(theirs);
    ours.write_all(b"{\"token\":\"half").unwrap();
    drop(ours);
    let deadline = Instant::now() + Duration::from_secs(5);
    while gw.alive() {
        assert!(Instant::now() < deadline, "still running: {}", gw.log());
        std::thread::sleep(Duration::from_millis(20));
    }
    let log = gw.log();
    assert!(
        log.contains("refusing to start: the startup configuration"),
        "{log}"
    );
    assert!(!log.contains("half"), "{log}");
    assert!(gw.starts().is_empty());
}

/// A1: Node sending gateway-to-Node frames (OPEN, SESSION widening scopes) is a fault: the link
/// closes, Node restarts, the store is untouched.
#[test]
fn a1_gateway_frames_from_node_fault_and_change_nothing() {
    let mut gw = Gateway::start("a1", "echo");
    gw.node_ready();
    let window = pair_window(&mut gw);
    let before = gw.state_file();
    for (i, what) in ["cmd:session", "cmd:g2n-open"].into_iter().enumerate() {
        let mut client = connect(&mut gw, &window);
        let rpc = client.rpc;
        client.send(rpc, false, what.as_bytes());
        gw.wait_stub(Duration::from_secs(15), |log| {
            log.iter().filter(|e| e["ev"] == "start").count() == i + 2
        });
        gw.node_ready();
        assert!(gw.alive());
        assert_eq!(gw.state_file(), before, "{what} changed the store");
    }
    // The fault closed the peers that had Node channels.
    let log = gw.logged("ended: Closed", 2);
    assert_eq!(log.matches("(gateway_type)").count(), 2, "{log}");
    assert_eq!(log.matches("ended: Closed").count(), 2, "{log}");
}

/// A2: REVOKE narrows at once (peer closed, REVOKED back, stored), is idempotent, and nothing
/// un-revokes it: not a Node restart, not a reconnect.
#[test]
fn a2_revoke_narrows_and_nothing_unrevokes() {
    let mut gw = Gateway::start("a2", "old");
    gw.node_ready();
    let window = pair_window(&mut gw);
    let mut client = connect(&mut gw, &window);
    let rpc = client.rpc;
    let session = opens(&gw)[0]["json"]["identity"]["sessionId"].clone();
    client.send(rpc, false, b"cmd:revoke");
    gw.wait_stub(Duration::from_secs(5), |log| {
        log.iter()
            .any(|e| e["type"] == link::T_REVOKED && e["json"]["sessionId"] == session)
    });
    let state = gw.state();
    assert!(state["devices"][0]["revokedAt"].is_u64(), "{state}");
    // The revoked session's peer.
    gw.logged("ended: Closed", 1);

    // The revoked window's next offer gets a signed "revoked" refusal, and no peer.
    let probe = Client::new(ClientOpts::new("127.0.0.1".parse().unwrap()));
    let answer = dial(&mut gw, &window, &probe).expect("a refusal");
    assert_eq!(answer.error.as_deref(), Some("revoked"));
    assert!(answer.sdp.is_empty());

    // A fresh Node hears SESSIONS without it.
    let other = pair_window(&mut gw);
    let mut client = connect(&mut gw, &other);
    assert!(
        gw.frames(link::T_NARROWED).is_empty(),
        "a Node that speaks protocol 1 would take it for a fault"
    );
    // All that such a Node reads of the versions.
    assert_eq!(gw.frames(link::T_HELLO)[0]["json"]["proto"], 1);
    let rpc = client.rpc;
    client.send(rpc, false, b"cmd:exit");
    gw.wait_stub(Duration::from_secs(15), |log| {
        log.iter().filter(|e| e["ev"] == "start").count() == 2
    });
    gw.node_ready();
    gw.wait_stub(Duration::from_secs(5), |log| {
        log.iter().filter(|e| e["type"] == link::T_SESSIONS).count() == 2
    });
    let last = gw.frames(link::T_SESSIONS).pop().unwrap();
    let ids: Vec<&Value> = last["json"]["sessions"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| &s["sessionId"])
        .collect();
    assert!(!ids.contains(&&session), "{last}");
    assert!(gw.state()["devices"][0]["revokedAt"].is_u64());

    // REVOKE_OTHERS keeps the caller and answers REVOKED per session it revoked.
    let third = pair_window(&mut gw);
    let mut client = connect(&mut gw, &other);
    let rpc = client.rpc;
    let keep = opens(&gw).pop().unwrap()["json"]["identity"]["sessionId"].clone();
    client.send(rpc, false, b"cmd:revoke-others");
    let third_id = gw.state()["devices"]
        .as_array()
        .unwrap()
        .iter()
        .find(|d| d["kid"] == third.keys.kid)
        .unwrap()["sessionId"]
        .clone();
    gw.wait_stub(Duration::from_secs(5), |log| {
        log.iter()
            .any(|e| e["type"] == link::T_REVOKED && e["json"]["sessionId"] == third_id)
            && log
                .iter()
                .any(|e| e["type"] == link::T_NARROWED && e["json"]["saved"] == true)
    });
    assert!(
        echo(&mut client, rpc, "still here"),
        "the kept session stays"
    );
    assert!(
        !gw.frames(link::T_REVOKED)
            .iter()
            .any(|e| e["json"]["sessionId"] == keep)
    );
}

/// Audit K2: nothing answers a revoke or a setting as done unless it is on disk. It applies at
/// once all the same, the status says it isn't saved, and it is saved soon after that works again.
#[test]
fn what_is_not_saved_is_never_acknowledged() {
    let mut gw = Gateway::start("unsaved", "echo");
    gw.node_ready();
    let window = pair_window(&mut gw);
    let mut admin = AuthPeer::connect(&mut gw, &window);
    for (key, value) in READY {
        cli_ok(&gw, &["config", "set", key, value]);
    }
    let link = || -> f10_gateway::cli::json::PairJson {
        serde_json::from_str(&cli_ok(&gw, &["pair", "--json"])).unwrap()
    };
    let links = [link(), link(), link(), link()];
    let field = |i: usize, key: &str| link_field(&links[i].url, key);
    let phones: Vec<Window> = (0..3)
        .map(|i| pair_with(&mut gw, &field(i, "token"), &field(i, "mb")).unwrap())
        .collect();
    let sessions: Vec<String> = phones.iter().map(|p| session_of(&gw, p)).collect();
    let mut first = connect(&mut gw, &phones[0]);
    let mut second = connect(&mut gw, &phones[1]);
    let before = gw.state_file();

    // Every write of the state fails: its temporary file's name is taken by a directory.
    let block = gw.dir.join("gateway/gateway.json.tmp");
    fs::create_dir(&block).unwrap();

    // f10-auth: the error, and the device is cut off anyway. The same again is still an error.
    for _ in 0..2 {
        let args = json!({"sessionId": sessions[0]});
        assert_eq!(admin.code("device.revoke", args), "state_unsaved");
    }
    assert!(common::pump_client(
        &mut first,
        Duration::from_secs(5),
        |c| !c.rtc.is_alive()
    ));
    // A new link is withdrawn (it would show below).
    assert_eq!(admin.code("pairing.create", json!({})), "state_unsaved");
    // The CLI: exit 1 and why.
    let revoke = ["revoke", sessions[1].as_str()];
    let off = ["config", "set", "remote-enabled", "false"];
    // Links are withdrawn here too.
    for args in [&["pair"], &revoke[..], &revoke[..], &off[..], &off[..]] {
        let (ok, _, stderr) = cli(&gw, args, None);
        assert!(
            !ok && stderr.contains("could not be saved"),
            "{args:?}: {stderr}"
        );
        assert!(stderr.contains("(state_unsaved)"), "{args:?}: {stderr}");
    }
    assert!(common::pump_client(
        &mut second,
        Duration::from_secs(5),
        |c| !c.rtc.is_alive()
    ));
    assert!(cli_ok(&gw, &["config", "get"]).contains("remote-enabled = false"));
    assert!(cli_ok(&gw, &["status"]).contains("[state_unsaved] Recent changes"));
    gw.status(Duration::from_secs(5), |s| {
        s["warnings"]
            .as_array()
            .unwrap()
            .contains(&json!("state_unsaved"))
    });
    // Node's REVOKE_OTHERS: applied, and answered as not saved. So is the second, with nothing left
    // to revoke.
    let rpc = admin.client.rpc;
    for asked in 1..=2 {
        admin.client.send(rpc, false, b"cmd:revoke-others");
        gw.wait_stub(Duration::from_secs(5), |log| {
            let answers = log.iter().filter(|e| e["type"] == link::T_NARROWED);
            answers.filter(|e| e["json"]["saved"] == false).count() == asked
        });
    }
    // A device that can't be saved isn't paired and is told why.
    let bootstrap = gw.request(json!({"op": "bootstrap"}));
    assert_eq!(bootstrap["error"], "state_unsaved");
    let refused = pair_with(&mut gw, &field(3, "token"), &field(3, "mb"));
    assert_eq!(refused.err().as_deref(), Some("state_unsaved"));
    let devices: Value = serde_json::from_str(&cli_ok(&gw, &["devices", "--json"])).unwrap();
    assert_eq!(
        devices["clientSessions"].as_array().unwrap().len(),
        1,
        "{devices}"
    );
    let open: Vec<&Value> = devices["pairingLinks"]
        .as_array()
        .unwrap()
        .iter()
        .map(|l| &l["id"])
        .collect();
    assert_eq!(
        open,
        [&json!(links[3].pairing_link_id)],
        "only the unspent one"
    );
    assert_eq!(gw.state_file(), before);

    // Room again: saved without being asked, well before the hourly flush.
    fs::remove_dir(&block).unwrap();
    gw.status(Duration::from_secs(20), |s| s["warnings"] == json!([]));
    let state = gw.state();
    assert_eq!(state["settings"]["remoteEnabled"], false);
    for session in &sessions {
        let devices = state["devices"].as_array().unwrap();
        let device = devices.iter().find(|d| d["sessionId"] == *session).unwrap();
        assert!(device["revokedAt"].is_u64(), "{device}");
    }
    // The refused device's link still works, once.
    pair_with(&mut gw, &field(3, "token"), &field(3, "mb")).unwrap();

    // Stopped before that: what came back is exactly what the error warned about.
    let dir = gw.dir.clone();
    let fourth = gw.state()["devices"].as_array().unwrap().last().unwrap()["sessionId"].clone();
    fs::create_dir(&block).unwrap();
    let revoke = ["revoke", fourth.as_str().unwrap()];
    assert!(!cli(&gw, &revoke, None).0);
    drop(gw);
    fs::remove_dir(&block).unwrap();
    let mut gw = Gateway::start_in(&dir, "echo");
    gw.node_ready();
    assert!(cli_ok(&gw, &["devices"]).contains(revoke[1]));
    // Room again before a stop, which comes before the next try: the stop saves.
    fs::create_dir(&block).unwrap();
    assert!(!cli(&gw, &revoke, None).0);
    fs::remove_dir(&block).unwrap();
    drop(gw);
    let mut gw = Gateway::start_in(&dir, "echo");
    gw.node_ready();
    assert!(!cli_ok(&gw, &["devices"]).contains(revoke[1]));
}

/// A3: Node reaches a client only on the `rpc` and `http` chans it was given, never on `f10-auth`,
/// whatever chan it names. The bytes are a forged `f10-auth` answer.
#[test]
fn a3_data_reaches_only_the_channels_node_was_given() {
    let mut gw = Gateway::start("a3", "echo");
    gw.node_ready();
    let window = pair_window(&mut gw);
    let mut victim = AuthPeer::connect(&mut gw, &window);
    let victim_chan = opens(&gw).pop().unwrap()["chan"].as_u64().unwrap();
    let mut other = AuthPeer::connect(&mut gw, &window);
    let mut gone = connect(&mut gw, &window);
    let gone_chan = opens(&gw).pop().unwrap()["chan"].as_u64().unwrap();
    let rpc = gone.rpc;
    gone.rtc.close().unwrap();
    // Sends nothing itself, but flushes the goodbye.
    gone.send(rpc, true, b"");
    gw.wait_stub(Duration::from_secs(5), |log| {
        log.iter()
            .any(|e| e["type"] == link::T_CLOSE && e["chan"] == gone_chan)
    });

    let forged = |tag: &str| json!({"v": 1, "id": 1, "ok": true, "result": tag}).to_string();
    let data = |chan: u64, tag: &str| format!("cmd:data {chan} {}", forged(tag));
    let (victim_rpc, other_rpc) = (victim.client.rpc, other.client.rpc);

    // A closed chan: dropped. The echo sent after it shows it was handled, and that Node lives.
    let closed = data(gone_chan, "closed");
    other.client.send(other_rpc, false, closed.as_bytes());
    assert!(echo(&mut other.client, other_rpc, "after closed"));
    // Another connection's chan: that connection's `rpc`, nothing else.
    let foreign = data(victim_chan, "foreign");
    other.client.send(other_rpc, false, foreign.as_bytes());
    assert!(
        common::pump_client(&mut victim.client, Duration::from_secs(5), |c| {
            c.received(victim_rpc)
                .iter()
                .any(|m| m == forged("foreign").as_bytes())
        }),
        "control: Node does reach the chan it was given"
    );
    assert!(echo(&mut other.client, other_rpc, "after foreign"));
    assert_eq!(gw.starts().len(), 1, "{}", gw.log());
    // Every id past those issued, `f10-auth` channels having none: a fault, and Node restarts.
    let never = data(gone_chan + 1, "never");
    other.client.send(other_rpc, false, never.as_bytes());
    gw.wait_stub(Duration::from_secs(15), |log| {
        log.iter().filter(|e| e["ev"] == "start").count() == 2
    });
    for peer in [&mut victim, &mut other] {
        common::pump_client(&mut peer.client, Duration::from_secs(5), |c| {
            !c.rtc.is_alive()
        });
        assert_eq!(peer.messages(), Vec::<Value>::new());
        let rpc = peer.client.rpc;
        for tag in ["closed", "never"] {
            assert!(
                !peer
                    .client
                    .received(rpc)
                    .iter()
                    .any(|m| m == forged(tag).as_bytes()),
                "{tag}"
            );
        }
    }
    gw.logged("Node broke the link protocol", 1);
    assert!(gw.alive());
}

/// A6: a session revoked after its offer was answered and before it connects never reaches Node.
#[test]
fn a6_a_session_revoked_before_it_connects_never_opens() {
    let mut gw = Gateway::start("a6", "echo");
    gw.node_ready();
    let window = pair_window(&mut gw);
    // Control: the same dial without a revoke opens.
    drop(connect(&mut gw, &window));
    let session = session_of(&gw, &window);
    let mut client = Client::new(ClientOpts::new("127.0.0.1".parse().unwrap()));
    let answer = dial(&mut gw, &window, &client).expect("an answer");
    assert!(answer.error.is_none(), "{answer:?}");
    cli_ok(&gw, &["revoke", &session]);
    client.accept(&answer.sdp);
    client.open("http", "", true);
    let opened = common::pump_client(&mut client, Duration::from_secs(3), |c| {
        c.opened("rpc") || c.opened("http")
    });
    assert!(!opened, "{:?}", client.events);
    assert_eq!(opens(&gw).len(), 1, "{}", gw.log());
}

/// A4: malformed and oversized frames restart Node, never the gateway.
#[test]
fn a4_malformed_frames_restart_node_not_the_gateway() {
    let mut gw = Gateway::start("a4", "oversize,garbage,never-issued");
    gw.wait_stub(Duration::from_secs(30), |log| {
        log.iter().filter(|e| e["ev"] == "start").count() == 4
    });
    gw.node_ready();
    assert!(gw.alive());
    for reason in ["frame_length", "payload", "channel"] {
        gw.logged(&format!("({reason})"), 1);
    }
    let window = pair_window(&mut gw);
    let mut client = connect(&mut gw, &window);
    let rpc = client.rpc;
    assert!(echo(&mut client, rpc, "after the faults"));
}

/// Node crashing: restarted with 1 s doubling backoff; three quick deaths report node_crash_loop
/// until a run lasts.
#[test]
fn node_crash_restarts_with_backoff_then_reports_a_crash_loop() {
    let mut gw = Gateway::start("crash", "crash,crash,crash");
    let status = gw.status(Duration::from_secs(20), |s| {
        s["warnings"]
            .as_array()
            .unwrap()
            .contains(&json!("node_crash_loop"))
    });
    assert_eq!(status["nodeReady"], false);
    gw.node_ready();
    let ready = gw.status(Duration::from_secs(1), |s| s["nodeReady"] == true);
    assert!(
        ready["warnings"]
            .as_array()
            .unwrap()
            .contains(&json!("node_crash_loop")),
        "until a run lasts 30 s"
    );
    let starts = gw.starts();
    assert_eq!(starts.len(), 4);
    assert!(
        starts.iter().all(|s| s["nonblocking"] == false),
        "what one Node does to its output doesn't reach the next"
    );
    let gaps: Vec<u64> = starts
        .windows(2)
        .map(|w| w[1]["at"].as_u64().unwrap() - w[0]["at"].as_u64().unwrap())
        .collect();
    for (gap, want) in gaps.iter().zip([1000, 2000, 4000]) {
        assert!(*gap >= want && *gap < want + 900, "gaps {gaps:?}");
    }
    assert!(gw.alive());
}

/// A relinking launcher (exit 76) is restarted at once, without crash backoff.
#[test]
fn launcher_exit_76_relinks_at_once() {
    let mut gw = Gateway::start("relink", "exit76");
    gw.node_ready();
    let starts = gw.starts();
    assert_eq!(starts.len(), 2);
    let gap = starts[1]["at"].as_u64().unwrap() - starts[0]["at"].as_u64().unwrap();
    assert!(gap < 500, "no backoff: {gap} ms");
    let status = gw.status(Duration::from_secs(1), |_| true);
    assert!(
        !status["warnings"]
            .as_array()
            .unwrap()
            .contains(&json!("node_crash_loop"))
    );
}

/// A HELLO without an overlapping protocol: no fault, no restart, nothing opened.
#[test]
fn incompatible_node_keeps_running_and_opens_nothing() {
    let mut gw = Gateway::start("incompatible", "incompatible");
    let status = gw.status(Duration::from_secs(20), |s| {
        s["warnings"]
            .as_array()
            .unwrap()
            .contains(&json!("node_incompatible"))
    });
    assert_eq!(status["nodeReady"], false);
    std::thread::sleep(Duration::from_millis(1500));
    assert_eq!(gw.starts().len(), 1, "not restarted");
    // Nothing pinned, nothing to pair with.
    let reply = gw.request(json!({"op": "bootstrap"}));
    assert_eq!(reply["error"], "not_ready");
}

/// A5: REVOKE from Node is bounded: ids are checked like HELLO's, an unknown id gets no echo,
/// and a Node that stops reading while REVOKED piles up is a fault (S5 review F1).
#[test]
fn a5_revoke_from_node_is_bounded() {
    let mut gw = Gateway::start("a5", "revoke-unknown");
    gw.node_ready();
    let window = pair_window(&mut gw);
    // The pairing's SESSION went out after the unknown REVOKE was handled.
    gw.wait_stub(Duration::from_secs(5), |log| {
        log.iter().any(|e| e["type"] == link::T_SESSION)
    });
    assert!(gw.frames(link::T_REVOKED).is_empty(), "{}", gw.log());

    let mut client = connect(&mut gw, &window);
    let rpc = client.rpc;
    client.send(rpc, false, b"cmd:revoke-long");
    gw.wait_stub(Duration::from_secs(15), |log| {
        log.iter().filter(|e| e["ev"] == "start").count() == 2
    });
    gw.logged("(payload)", 1);
    gw.node_ready();

    let mut client = connect(&mut gw, &window);
    let rpc = client.rpc;
    client.send(rpc, false, b"cmd:revoke-flood");
    gw.wait_stub(Duration::from_secs(60), |log| {
        log.iter().filter(|e| e["ev"] == "start").count() == 3
    });
    gw.logged("(overflow)", 1);
    gw.node_ready();
    assert!(gw.alive());
}

/// A client that acknowledges nothing fills its channel's queue: that channel ends, and neither its
/// other channels nor other clients notice.
#[test]
fn a_full_queue_ends_only_its_channel() {
    let mut gw = Gateway::start("full_queue", "echo");
    gw.node_ready();
    let window = pair_window(&mut gw);
    let mut other = connect(&mut gw, &window);
    let mut client = connect(&mut gw, &window);
    let http = client.open("http", "", true);
    assert!(common::pump_client(
        &mut client,
        Duration::from_secs(10),
        |c| c.opened("http")
    ));
    // From here `client` isn't pumped, so it acknowledges nothing.
    client.send(http, false, b"cmd:ignore-credit");
    gw.logged("(Overflow); closing that session's http channel", 1);
    let rpc = other.rpc;
    assert!(echo(&mut other, rpc, "still here"));
    let rpc = client.rpc;
    assert!(echo(&mut client, rpc, "me too"));
    assert!(common::pump_client(
        &mut client,
        Duration::from_secs(10),
        |c| c.events.contains(&common::CEv::Close(http))
    ));
    assert_eq!(gw.starts().len(), 1, "{}", gw.log());
}

/// Node stops reading while a client keeps sending: the peer closes at the inbound cap (8 MiB on
/// `rpc`, design §3.3) instead of queueing without end.
#[test]
fn inbound_cap_closes_the_peer_when_node_stops_reading() {
    let mut gw = Gateway::start("inbound_cap", "echo");
    gw.node_ready();
    let window = pair_window(&mut gw);
    let mut client = connect(&mut gw, &window);
    let rpc = client.rpc;
    client.send(rpc, false, b"cmd:stall");
    let chunk = vec![b'x'; 64 * 1024];
    let mut sent = 0usize;
    let deadline = Instant::now() + Duration::from_secs(60);
    while !gw.log().contains("(inbound cap)") {
        assert!(
            Instant::now() < deadline,
            "sent {sent} bytes, no cap: {}",
            gw.log()
        );
        if sent < (24 << 20) && client.send(rpc, true, &chunk) {
            sent += chunk.len();
        } else {
            common::pump_client(&mut client, Duration::from_millis(20), |_| false);
        }
    }
    assert!(sent > 8 << 20, "closed after {sent} bytes");
    assert!(gw.alive());
}

/// Audit K3: keys in Node's folder are Node's. Whatever happened to the state (none yet, deleted,
/// corrupt), a missing one means new keys. Every start deletes phase-5 Node's ntfy token.
#[test]
fn keys_planted_in_nodes_folder_are_never_used() {
    for case in ["first", "deleted", "corrupt"] {
        let dir = PathBuf::from(env!("CARGO_TARGET_TMPDIR"))
            .join("run")
            .join(format!("keys_{case}"));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("userdata")).unwrap();
        if case != "first" {
            let sd = f10_gateway::store::file::StateDir::open(&dir.join("gateway")).unwrap();
            sd.first_start(ENV_ID, None).unwrap();
            let file = dir.join("gateway/gateway.json");
            if case == "deleted" {
                fs::remove_file(file).unwrap();
            } else {
                fs::write(file, b"not json").unwrap();
            }
        }
        let planted = EnvironmentKeys::generate().unwrap();
        let key_file = dir.join("userdata/secrets/rtc-environment-p384-keys.bin");
        fs::create_dir_all(key_file.parent().unwrap()).unwrap();
        fs::write(
            &key_file,
            serde_json::to_vec(&planted.to_jwks().unwrap()).unwrap(),
        )
        .unwrap();
        // Phase-5 Node's `rtcSignaling.ntfyToken` secret goes too (A5); Node's others stay.
        let secrets = key_file.parent().unwrap();
        let token = secrets.join("rtc-signaling-bnRmeVRva2Vu.bin");
        let other = secrets.join("provider-env-a-b.bin");
        fs::write(&token, b"tk_old").unwrap();
        fs::write(&other, b"kept").unwrap();

        let mut gw = Gateway::start_in(&dir, "echo");
        let status = gw.status(Duration::from_secs(20), |s| s["nodeReady"] == true);
        let reset = status["warnings"]
            .as_array()
            .unwrap()
            .contains(&json!("state_reset"));
        assert_ne!(gw.env_keys(), planted.public, "{case}");
        assert_eq!(reset, case != "first", "{case}: {status}");
        assert!(!token.exists(), "{case}: Node's old ntfy token deleted");
        assert!(other.exists(), "{case}");
    }
}

/// A first start whose state can't be written refuses to serve and exits non-zero, so systemd
/// and the desktop see a failure (S5 review F7).
#[test]
fn a_failed_first_start_exits_non_zero() {
    let dir = PathBuf::from(env!("CARGO_TARGET_TMPDIR"))
        .join("run")
        .join("first_start_fails");
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(dir.join("userdata")).unwrap();
    fs::DirBuilder::new()
        .mode(0o700)
        .create(dir.join("gateway"))
        .unwrap();
    // Every write of the state fails: its temporary file's name is taken by a directory.
    fs::create_dir(dir.join("gateway/gateway.json.tmp")).unwrap();
    let mut gw = Gateway::start_in(&dir, "echo");
    let deadline = Instant::now() + Duration::from_secs(20);
    let status = loop {
        if let Some(status) = gw.child.try_wait().unwrap() {
            break status;
        }
        assert!(Instant::now() < deadline, "still running: {}", gw.log());
        std::thread::sleep(Duration::from_millis(20));
    };
    assert!(!status.success(), "{status}: {}", gw.log());
    assert!(gw.log().contains("first start failed"), "{}", gw.log());
}

/// ntfy-signaled sessions against an in-process ntfy stub, in a network namespace (the sandbox has
/// only `lo`, and remote sessions never use loopback): a remote device pairs and dials, its
/// session is not `local`, and its answers carry no loopback (S5 review F5).
#[test]
fn ntfy_offers_make_remote_sessions() {
    let Some(client_ip) = common::remote_ip("ntfy_offers_make_remote_sessions", true) else {
        return;
    };
    let dir = PathBuf::from(env!("CARGO_TARGET_TMPDIR"))
        .join("run")
        .join("ntfy_stub");
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(dir.join("userdata")).unwrap();
    let stub = ntfy_stub::NtfyStub::start();
    let (code, mailbox) = ntfy::remote_state(&dir, &stub.url, "tk_stub");
    let mut gw = Gateway::start_in(&dir, "echo");
    gw.status(Duration::from_secs(30), |s| {
        s["nodeReady"] == true && s["remote"] == "ready"
    });
    let env = gw.env_keys();
    let keys = EnvironmentKeys::generate().unwrap();
    let seal_and_publish = |typ: MessageType,
                            topic: &str,
                            payload: &OfferPayload,
                            psk: Option<&f10_rtc_crypto::PairingPsk>| {
        let frame =
            checks::seal_payload(ENV_ID, typ, payload, &keys.kid, &keys.sig, &env, psk).unwrap();
        stub.publish(topic, &encode_body(&frame).unwrap());
    };
    let exchange = |typ: MessageType,
                    topic: &str,
                    payload: &OfferPayload,
                    psk: Option<&f10_rtc_crypto::PairingPsk>| {
        seal_and_publish(typ, topic, payload, psk);
        let body = stub.wait_post(&payload.reply, Duration::from_secs(20));
        decode_body(&body).unwrap()
    };

    let psk = pairing_psk(&code);
    // ntfy keeps the subscription open but refuses the answers, so no device can connect: the
    // status says so until an answer goes out.
    // An offer the gateway refuses gets an answer without spending the link.
    for (status, warning) in [(403, "ntfy_forbidden"), (429, "ntfy_rate_limited")] {
        stub.refuse(Some(status));
        let mut offer = offer_payload(&keys, MessageType::PairOffer, "v=0\r\n");
        offer.query = "orchestrationProtocol=0".into();
        seal_and_publish(MessageType::PairOffer, &mailbox, &offer, Some(&psk));
        let seen = gw.status(Duration::from_secs(20), |s| {
            s["warnings"] == json!([warning])
        });
        assert_eq!(seen["remote"], "error");
    }
    let (ok, stdout, stderr) = cli(&gw, &["status", "--json"], None);
    assert!(ok, "{stderr}");
    let status: Value = serde_json::from_str(&stdout).unwrap();
    assert_eq!(status["subscription"], "retrying");
    assert_eq!(
        status["lastFailure"],
        json!({"category": "rate_limited", "httpStatus": 429})
    );
    stub.refuse(None);

    let client = Client::new(ClientOpts::new(client_ip));
    let pair = offer_payload(&keys, MessageType::PairOffer, &client.offer);
    let body = exchange(MessageType::PairOffer, &mailbox, &pair, Some(&psk));
    let answer = checks::open_answer(
        &body,
        ENV_ID,
        MessageType::PairAnswer,
        &keys.kem,
        &env,
        Some(&psk),
        now_ms(),
    )
    .unwrap();
    assert!(answer.error.is_none(), "{answer:?}");
    assert!(!answer.sdp.contains(" 127.0.0.1 "), "{}", answer.sdp);
    let seen = gw.status(Duration::from_secs(5), |s| s["remote"] == "ready");
    assert_eq!(seen["warnings"], json!([]));
    let device_mailbox = answer.mb.unwrap();

    let mut client = Client::new(ClientOpts::new(client_ip));
    // LS1: the offer names a loopback listener, which a remote session must never probe.
    let decoy = std::net::UdpSocket::bind("127.0.0.1:0").unwrap();
    decoy.set_nonblocking(true).unwrap();
    let sdp = common::with_candidate(&client.offer, decoy.local_addr().unwrap());
    let offer = offer_payload(&keys, MessageType::Offer, &sdp);
    let body = exchange(MessageType::Offer, &device_mailbox, &offer, None);
    let answer = checks::open_answer(
        &body,
        ENV_ID,
        MessageType::Answer,
        &keys.kem,
        &env,
        None,
        now_ms(),
    )
    .unwrap();
    assert!(answer.error.is_none(), "{answer:?}");
    assert!(
        !answer.sdp.contains(" 127.0.0.1 ") && !answer.sdp.contains(" ::1 "),
        "remote sessions never offer loopback: {}",
        answer.sdp
    );
    client.accept(&answer.sdp);
    assert!(
        common::pump_client(&mut client, Duration::from_secs(10), |c| c.opened("rpc")),
        "{}",
        gw.log()
    );
    let rpc = client.rpc;
    assert!(echo(&mut client, rpc, "over ntfy"));
    assert!(
        decoy.recv_from(&mut [0; 2048]).is_err(),
        "the gateway probed the client's loopback candidate"
    );
    gw.wait_stub(Duration::from_secs(5), |log| {
        log.iter().any(|e| e["type"] == T_OPEN)
    });
    let open = opens(&gw).pop().unwrap();
    assert_eq!(open["json"]["identity"]["local"], false);
    assert_eq!(open["json"]["identity"]["subject"], "device");
}

/// An offer that came while the gateway wasn't listening is answered once Node is ready, and only
/// once however often the mailboxes change after. One whose device gave up waiting isn't.
#[test]
fn an_offer_ntfy_kept_is_answered_once() {
    let dir = PathBuf::from(env!("CARGO_TARGET_TMPDIR"))
        .join("run")
        .join("ntfy_kept");
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(dir.join("userdata")).unwrap();
    let stub = ntfy_stub::NtfyStub::start();
    let (code, mailbox) = ntfy::remote_state(&dir, &stub.url, "tk_stub");
    let state = fs::read(dir.join("gateway/gateway.json")).unwrap();
    let env = env_keys(&serde_json::from_slice(&state).unwrap());
    let keys = EnvironmentKeys::generate().unwrap();
    let psk = pairing_psk(&code);
    // Refused, so it is answered without a peer and without spending the link.
    let offer = || {
        let typ = MessageType::PairOffer;
        let mut offer = offer_payload(&keys, typ, "v=0\r\n");
        offer.query = "orchestrationProtocol=0".into();
        let frame =
            checks::seal_payload(ENV_ID, typ, &offer, &keys.kid, &keys.sig, &env, Some(&psk))
                .unwrap();
        (offer.reply, encode_body(&frame).unwrap())
    };
    stub.keep(&mailbox, &offer().1, Duration::from_secs(20));
    let (reply, waiting) = offer();
    stub.keep(&mailbox, &waiting, Duration::from_secs(1));

    let gw = Gateway::start_in(&dir, "echo");
    stub.wait_post(&reply, Duration::from_secs(10));
    // Each new link's mailbox is another subscription, which gets the kept offer again.
    for subscriptions in 2..4 {
        cli_ok(&gw, &["pair"]);
        let deadline = Instant::now() + Duration::from_secs(5);
        while stub.subscriptions() < subscriptions {
            assert!(Instant::now() < deadline, "{}", gw.log());
            std::thread::sleep(Duration::from_millis(5));
        }
    }
    let (reply, last) = offer();
    stub.publish(&mailbox, &last);
    stub.wait_post(&reply, Duration::from_secs(5));
    assert_eq!(stub.posts(), 2, "{}", gw.log());
}

/// A guest link over the same stub: two browsers join through it, each with its own keys, and one
/// dials a session that has only `http`; ending the guest closes it, and its next offer is told.
#[test]
fn guest_browsers_join_and_dial_over_ntfy() {
    let Some(client_ip) = common::remote_ip("guest_browsers_join_and_dial_over_ntfy", true) else {
        return;
    };
    let dir = PathBuf::from(env!("CARGO_TARGET_TMPDIR"))
        .join("run")
        .join("ntfy_guest");
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(dir.join("userdata")).unwrap();
    let stub = ntfy_stub::NtfyStub::start();
    ntfy::remote_state(&dir, &stub.url, "tk_stub");
    let (link, code) = {
        use f10_gateway::store::file::{Loaded, StateDir};
        let sd = StateDir::open(&dir.join("gateway")).unwrap();
        let Ok(Loaded::State { mut state, .. }) = sd.load(now_ms()) else {
            panic!("no state");
        };
        let created = state.create_guest_link("admin", now_ms()).unwrap();
        sd.write(&state).unwrap();
        created
    };
    let share = link.guest.clone().unwrap();
    let mailbox = f10_gateway::signaling::payload::mailbox_topic("s5test", &link.mailbox);
    let mut gw = Gateway::start_in(&dir, "echo");
    gw.status(Duration::from_secs(30), |s| {
        s["nodeReady"] == true && s["remote"] == "ready"
    });
    let env = gw.env_keys();
    let psk = pairing_psk(&code);
    let exchange = |keys: &EnvironmentKeys, pairing: bool, topic: &str, sdp: &str| {
        let (offer, answer) = if pairing {
            (MessageType::PairOffer, MessageType::PairAnswer)
        } else {
            (MessageType::Offer, MessageType::Answer)
        };
        let psk = pairing.then_some(&psk);
        let payload = offer_payload(keys, offer, sdp);
        let frame =
            checks::seal_payload(ENV_ID, offer, &payload, &keys.kid, &keys.sig, &env, psk).unwrap();
        stub.publish(topic, &encode_body(&frame).unwrap());
        let body = stub.wait_post(&payload.reply, Duration::from_secs(20));
        let frame = decode_body(&body).unwrap();
        checks::open_answer(&frame, ENV_ID, answer, &keys.kem, &env, psk, now_ms()).unwrap()
    };
    let http = || {
        Client::new(ClientOpts {
            first_channel: "http",
            ..ClientOpts::new(client_ip)
        })
    };

    let browsers = [(); 2].map(|()| {
        let keys = EnvironmentKeys::generate().unwrap();
        let answer = exchange(&keys, true, &mailbox, &http().offer);
        assert!(answer.error.is_none(), "{answer:?}");
        assert_eq!(answer.name, None, "a guest isn't told the computer's name");
        (keys, answer.mb.unwrap())
    });
    // Theirs is the link's mailbox, which is read already.
    assert_eq!([&browsers[0].1, &browsers[1].1], [&mailbox; 2]);
    assert_eq!(stub.subscriptions(), 1);
    let state = gw.state();
    let links = state["pairingLinks"].as_array().unwrap();
    assert_eq!(links.iter().filter(|l| l["guest"] == share).count(), 1);
    assert_eq!(state["devices"].as_array().unwrap().len(), 2);

    let (keys, own_mailbox) = &browsers[0];
    let mut client = http();
    let answer = exchange(keys, false, own_mailbox, &client.offer);
    client.accept(&answer.sdp);
    let opened = common::pump_client(&mut client, Duration::from_secs(10), |c| c.opened("http"));
    assert!(opened, "{}", gw.log());
    let chan = client.rpc;
    assert!(echo(&mut client, chan, "GET"));
    let [open] = &opens(&gw)[..] else {
        panic!("{:?}", opens(&gw));
    };
    assert_eq!(open["json"]["kind"], "http");
    let identity = &open["json"]["identity"];
    assert_eq!(
        (&identity["guest"], &identity["scopes"]),
        (&json!(share), &json!([]))
    );

    client.send(chan, false, format!("cmd:revoke-guest {share}").as_bytes());
    let closed = common::pump_client(&mut client, Duration::from_secs(10), |c| !c.rtc.is_alive());
    assert!(closed, "{:?}", client.events);
    for (keys, own_mailbox) in &browsers {
        let answer = exchange(keys, false, own_mailbox, &http().offer);
        assert_eq!(answer.error.as_deref(), Some("revoked"));
    }
    assert!(
        gw.state()["pairingLinks"]
            .as_array()
            .unwrap()
            .iter()
            .all(|l| l.get("guest").is_none())
    );
}

/// Enough of ntfy for the gateway: `GET /<topics>/json` streams (open, then messages on those
/// topics), `POST /<topic>` publishes. The test publishes and reads posts directly.
mod ntfy_stub {
    use std::io::{BufRead, BufReader};
    use std::net::{TcpListener, TcpStream};
    use std::sync::{Arc, Condvar, Mutex};

    use super::*;

    #[derive(Default)]
    struct Inner {
        subscribers: Vec<(Vec<String>, TcpStream)>,
        posts: Vec<(String, String)>,
        subscriptions: usize,
        next_id: u64,
        /// What a server that keeps messages for a while holds: topic, line and when it came.
        kept: Vec<(String, String, Instant)>,
        /// The status every POST gets instead of being taken.
        refuse: Option<u16>,
    }

    pub struct NtfyStub {
        pub url: String,
        inner: Arc<(Mutex<Inner>, Condvar)>,
    }

    impl NtfyStub {
        pub fn start() -> NtfyStub {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let url = format!("http://{}", listener.local_addr().unwrap());
            let inner: Arc<(Mutex<Inner>, Condvar)> = Arc::default();
            let shared = inner.clone();
            std::thread::spawn(move || {
                for stream in listener.incoming().flatten() {
                    let shared = shared.clone();
                    std::thread::spawn(move || serve(stream, &shared));
                }
            });
            NtfyStub { url, inner }
        }

        /// Delivers `message` to every stream subscribed to `topic`.
        pub fn publish(&self, topic: &str, message: &str) {
            broadcast(&self.inner, topic, message);
        }

        /// Holds `message` as if it had been published `age` ago, when nobody was subscribed.
        pub fn keep(&self, topic: &str, message: &str, age: Duration) {
            let mut inner = self.inner.0.lock().unwrap();
            inner.next_id += 1;
            let line = message_line(inner.next_id, topic, message);
            let at = Instant::now() - age;
            inner.kept.push((topic.to_owned(), line, at));
        }

        /// Refuses every POST with `status` from now on, or takes them again.
        pub fn refuse(&self, status: Option<u16>) {
            self.inner.0.lock().unwrap().refuse = status;
        }

        /// How often anyone subscribed, streams that ended included.
        pub fn subscriptions(&self) -> usize {
            self.inner.0.lock().unwrap().subscriptions
        }

        pub fn posts(&self) -> usize {
            self.inner.0.lock().unwrap().posts.len()
        }

        /// The first body POSTed to `topic`.
        pub fn wait_post(&self, topic: &str, window: Duration) -> String {
            let (lock, ready) = &*self.inner;
            let deadline = Instant::now() + window;
            let mut inner = lock.lock().unwrap();
            loop {
                if let Some((_, body)) = inner.posts.iter().find(|(t, _)| t == topic) {
                    return body.clone();
                }
                let left = deadline.saturating_duration_since(Instant::now());
                assert!(!left.is_zero(), "nothing posted to the reply topic");
                inner = ready.wait_timeout(inner, left).unwrap().0;
            }
        }
    }

    fn message_line(id: u64, topic: &str, message: &str) -> String {
        let line =
            json!({"id": format!("m{id}"), "event": "message", "topic": topic, "message": message});
        format!("{line}\n")
    }

    fn broadcast(inner: &(Mutex<Inner>, Condvar), topic: &str, message: &str) {
        let mut inner = inner.0.lock().unwrap();
        inner.next_id += 1;
        let line = message_line(inner.next_id, topic, message);
        inner.subscribers.retain_mut(|(topics, stream)| {
            !topics.iter().any(|t| t == topic) || stream.write_all(line.as_bytes()).is_ok()
        });
    }

    fn serve(stream: TcpStream, shared: &(Mutex<Inner>, Condvar)) {
        let mut reader = BufReader::new(stream.try_clone().unwrap());
        let mut request = String::new();
        if reader.read_line(&mut request).is_err() {
            return;
        }
        let mut length = 0usize;
        loop {
            let mut line = String::new();
            if reader.read_line(&mut line).unwrap_or(0) == 0 || line == "\r\n" {
                break;
            }
            if let Some((name, value)) = line.split_once(':')
                && name.eq_ignore_ascii_case("content-length")
            {
                length = value.trim().parse().unwrap_or(0);
            }
        }
        let mut parts = request.split_whitespace();
        let (method, path) = (parts.next().unwrap_or(""), parts.next().unwrap_or(""));
        let (path, query) = path.split_once('?').unwrap_or((path, ""));
        let path = path.trim_start_matches('/');
        let mut stream = stream;
        if method == "GET"
            && let Some(topics) = path.strip_suffix("/json")
        {
            let topics: Vec<String> = topics.split(',').map(str::to_owned).collect();
            let open = json!({"id": "open", "event": "open", "topic": topics.join(",")});
            let head = format!("HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n{open}\n");
            if stream.write_all(head.as_bytes()).is_ok() {
                let mut inner = shared.0.lock().unwrap();
                inner.subscriptions += 1;
                let since = query
                    .strip_prefix("since=")
                    .and_then(|since| since.strip_suffix('s')?.parse().ok())
                    .map(Duration::from_secs);
                for (topic, line, at) in &inner.kept {
                    if topics.contains(topic) && since.is_some_and(|since| at.elapsed() <= since) {
                        let _ = stream.write_all(line.as_bytes());
                    }
                }
                inner.subscribers.push((topics, stream));
            }
            return;
        }
        let mut body = vec![0u8; length];
        if method != "POST" || reader.read_exact(&mut body).is_err() {
            let _ = stream.write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n");
            return;
        }
        let refuse = shared.0.lock().unwrap().refuse;
        if let Some(status) = refuse {
            let head = format!("HTTP/1.1 {status} Refused\r\nContent-Length: 0\r\n\r\n");
            let _ = stream.write_all(head.as_bytes());
            return;
        }
        let body = String::from_utf8(body).unwrap();
        let _ = stream
            .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}");
        broadcast(shared, path, &body);
        let (lock, ready) = shared;
        lock.lock().unwrap().posts.push((path.to_owned(), body));
        ready.notify_all();
    }
}

/// Ignored (takes a minute): a Node that never says HELLO is a fault and is restarted.
#[test]
#[ignore]
fn node_without_hello_is_restarted() {
    let gw = Gateway::start("no_hello", "silent");
    gw.wait_stub(Duration::from_secs(75), |log| {
        log.iter().filter(|e| e["ev"] == "start").count() == 2
    });
    gw.logged("(no_hello)", 1);
}

/// Ignored: needs podman and the local ntfy image (`docker.io/binwiederhier/ntfy:v2.41.0`) and a
/// LAN address. Never contacts a public ntfy or STUN server.
#[test]
#[ignore]
fn ntfy_dial_over_podman() {
    ntfy::dial();
}

/// Ignored, as above: `settings.test` over f10-auth against a local ntfy with the spec's ACLs.
/// Dev builds only: release builds refuse a loopback `http://` ntfy URL (S6 review F4).
#[cfg(feature = "dev")]
#[test]
#[ignore]
fn settings_test_over_podman() {
    ntfy::settings_test();
}

mod ntfy {
    use super::*;
    use f10_gateway::store::Subject;
    use f10_gateway::store::file::StateDir;

    struct Container {
        id: String,
    }

    impl Drop for Container {
        fn drop(&mut self) {
            let _ = Command::new("podman")
                .args(["stop", "-t", "1", &self.id])
                .output();
        }
    }

    fn free_port() -> u16 {
        std::net::TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap()
            .port()
    }

    fn podman(args: &[&str]) -> String {
        let out = Command::new("podman").args(args).output().unwrap();
        assert!(
            out.status.success(),
            "podman {args:?}: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8(out.stdout).unwrap()
    }

    /// ntfy 2.41.0 with the spec's ACLs: anyone writes `f10-in-*` and reads `f10-reply-*`; the
    /// environment's token reads its prefix and writes replies. State under the test's tmp dir.
    fn ntfy_up(dir: &Path, prefix: &str) -> (Container, u16, String) {
        let port = free_port();
        let etc = dir.join("ntfy/etc");
        let lib = dir.join("ntfy/lib");
        fs::create_dir_all(&etc).unwrap();
        fs::create_dir_all(&lib).unwrap();
        fs::write(
            etc.join("server.yml"),
            format!(
                "base-url: \"http://127.0.0.1:{port}\"\nlisten-http: \":80\"\nauth-file: \"/var/lib/ntfy/user.db\"\n\
                 auth-default-access: \"deny-all\"\ncache-duration: \"1m\"\nenable-login: false\nenable-signup: false\n\
                 message-size-limit: \"4K\"\n"
            ),
        )
        .unwrap();
        let id = podman(&[
            "run",
            "-d",
            "--rm",
            "-p",
            &format!("127.0.0.1:{port}:80"),
            "-v",
            &format!("{}:/etc/ntfy:Z", etc.display()),
            "-v",
            &format!("{}:/var/lib/ntfy:Z", lib.display()),
            "docker.io/binwiederhier/ntfy:v2.41.0",
            "serve",
        ])
        .trim()
        .to_owned();
        let container = Container { id: id.clone() };
        let health = format!("http://127.0.0.1:{port}/v1/health");
        let deadline = Instant::now() + Duration::from_secs(20);
        while ureq::get(&health).call().is_err() {
            assert!(Instant::now() < deadline, "ntfy never came up");
            std::thread::sleep(Duration::from_millis(200));
        }
        let x = |args: &[&str]| {
            let mut all = vec!["exec", "-e", "NTFY_PASSWORD=s5-test-pw", &id, "ntfy"];
            all.extend_from_slice(args);
            podman(&all)
        };
        x(&["access", "everyone", "f10-in-*", "write-only"]);
        x(&["access", "everyone", "f10-reply-*", "read-only"]);
        x(&["user", "add", "--role=user", "env"]);
        x(&["access", "env", &format!("f10-in-{prefix}-*"), "read-only"]);
        x(&["access", "env", "f10-reply-*", "write-only"]);
        let token = x(&["token", "add", "env"])
            .split_whitespace()
            .find(|w| w.starts_with("tk_"))
            .unwrap()
            .to_owned();
        (container, port, token)
    }

    pub fn dial() {
        let Some(lan) = common::lan_ip() else {
            eprintln!("SKIP: no LAN address");
            return;
        };
        let dir = PathBuf::from(env!("CARGO_TARGET_TMPDIR"))
            .join("run")
            .join("ntfy_dial");
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("userdata")).unwrap();
        let prefix = "s5test";
        let (_container, port, token) = ntfy_up(&dir, prefix);
        let ntfy_url = format!("http://127.0.0.1:{port}");

        let (code, mailbox) = remote_state(&dir, &ntfy_url, &token);
        let mut gw = Gateway::start_in(&dir, "echo");
        gw.status(Duration::from_secs(30), |s| {
            s["nodeReady"] == true && s["remote"] == "ready"
        });
        let env = gw.env_keys();

        // The device: pair-offer on the link's mailbox, pair-answer on its reply topic.
        let keys = EnvironmentKeys::generate().unwrap();
        let exchange = |typ: MessageType,
                        topic: &str,
                        payload: &OfferPayload,
                        psk: Option<&f10_rtc_crypto::PairingPsk>| {
            let frame = checks::seal_payload(ENV_ID, typ, payload, &keys.kid, &keys.sig, &env, psk)
                .unwrap();
            exchange(&ntfy_url, &payload.reply, topic, &frame)
        };
        let client = Client::new(ClientOpts::new(lan));
        let pair = offer_payload(&keys, MessageType::PairOffer, &client.offer);
        let psk = pairing_psk(&code);
        let body = exchange(MessageType::PairOffer, &mailbox, &pair, Some(&psk));
        let answer = checks::open_answer(
            &body,
            ENV_ID,
            MessageType::PairAnswer,
            &keys.kem,
            &env,
            Some(&psk),
            now_ms(),
        )
        .unwrap();
        assert!(answer.error.is_none());
        let device_mailbox = answer.mb.unwrap();

        // Reconnect on the device mailbox (subscribed before the pair-answer went out).
        let mut client = Client::new(ClientOpts::new(lan));
        let offer = offer_payload(&keys, MessageType::Offer, &client.offer);
        let body = exchange(MessageType::Offer, &device_mailbox, &offer, None);
        let answer = checks::open_answer(
            &body,
            ENV_ID,
            MessageType::Answer,
            &keys.kem,
            &env,
            None,
            now_ms(),
        )
        .unwrap();
        assert!(answer.error.is_none(), "{answer:?}");
        assert!(
            !answer.sdp.contains(" 127.0.0.1 "),
            "remote sessions never offer loopback"
        );
        client.accept(&answer.sdp);
        assert!(
            common::pump_client(&mut client, Duration::from_secs(10), |c| c.opened("rpc")),
            "{}",
            gw.log()
        );
        let rpc = client.rpc;
        assert!(echo(&mut client, rpc, "over ntfy"));
        let open = opens(&gw).pop().unwrap();
        assert_eq!(open["json"]["identity"]["local"], false);
        assert_eq!(open["json"]["identity"]["subject"], "device");
    }

    #[cfg(feature = "dev")]
    pub fn settings_test() {
        let dir = PathBuf::from(env!("CARGO_TARGET_TMPDIR"))
            .join("run")
            .join("settings_test");
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("userdata")).unwrap();
        let prefix = "s6test";
        let (container, port, token) = ntfy_up(&dir, prefix);
        let mut gw = Gateway::start_in(&dir, "echo");
        gw.node_ready();
        let window = pair_window(&mut gw);
        let mut admin = AuthPeer::connect(&mut gw, &window);
        admin.ok(
            "settings.update",
            json!({"remoteEnabled": true, "ntfyUrl": format!("http://127.0.0.1:{port}"),
                "ntfyToken": token, "topicPrefix": prefix, "webAppUrl": "https://app.example.org/"}),
        );
        let result = admin.ok("settings.test", json!({}));
        let checks = result["checks"].as_array().unwrap();
        assert_eq!(checks.len(), 9, "{result}");
        assert!(checks.iter().all(|c| c["ok"] == true), "{result}");
        // A wrong token: the environment can't read its mailboxes nor write replies.
        admin.ok(
            "settings.update",
            json!({"ntfyToken": "tk_wrongwrongwrongwrongwrongwr"}),
        );
        let result = admin.ok("settings.test", json!({}));
        let failed: Vec<&Value> = result["checks"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|c| c["ok"] == false)
            .map(|c| &c["id"])
            .collect();
        assert!(
            failed.contains(&&json!("env-subscribe"))
                && failed.contains(&&json!("env-publish-reply")),
            "{result}"
        );

        // Tokenless, as on F10's open ntfy: everyone reads and writes both kinds of topic, and the
        // checks that others are denied are not run.
        for pattern in ["f10-in-*", "f10-reply-*"] {
            podman(&[
                "exec",
                &container.id,
                "ntfy",
                "access",
                "everyone",
                pattern,
                "read-write",
            ]);
        }
        admin.ok("settings.update", json!({"ntfyToken": ""}));
        let result = admin.ok("settings.test", json!({}));
        let checks = result["checks"].as_array().unwrap();
        assert_eq!(checks.len(), 7, "{result}");
        assert!(checks.iter().all(|c| c["ok"] == true), "{result}");
    }

    /// A state with remote access over `ntfy_url` and one `device` pairing link (what S6's admin
    /// `pair` makes); its code and mailbox topic.
    pub fn remote_state(dir: &Path, ntfy_url: &str, token: &str) -> (String, String) {
        let prefix = "s5test";
        {
            let sd = StateDir::open(&dir.join("gateway")).unwrap();
            let mut state = sd.first_start(ENV_ID, None).unwrap();
            let s = &mut state.data.settings;
            s.remote_enabled = true;
            s.ntfy_url = format!("{ntfy_url}/");
            s.ntfy_token = token.to_owned();
            s.topic_prefix = prefix.into();
            s.web_app_url = "https://app.example.org/".into();
            s.stun_url = String::new();
            let (link, code) = state
                .create_link(
                    Subject::Device,
                    None,
                    f10_gateway::scopes::normalize(&[
                        "orchestration:read".to_owned(),
                        "orchestration:operate".to_owned(),
                    ])
                    .unwrap(),
                    600_000,
                    "admin",
                    now_ms(),
                )
                .unwrap();
            sd.write(&state).unwrap();
            (
                code,
                f10_gateway::signaling::payload::mailbox_topic(prefix, &link.mailbox),
            )
        }
    }

    /// Subscribes to `topic` (ntfy keeps no answer, so before the offer goes out), then publishes
    /// `frame` to `to` and returns the first message's frame.
    fn exchange(ntfy_url: &str, topic: &str, to: &str, frame: &[u8]) -> Vec<u8> {
        let (tx, rx) = std::sync::mpsc::channel();
        let (reply_tx, reply_rx) = std::sync::mpsc::channel();
        let url = format!("{ntfy_url}/{topic}/json");
        std::thread::spawn(move || {
            let response = ureq::get(&url).call().unwrap();
            let mut reader = std::io::BufReader::new(response.into_body().into_reader());
            let mut line = String::new();
            loop {
                line.clear();
                std::io::BufRead::read_line(&mut reader, &mut line).unwrap();
                let event: Value = serde_json::from_str(&line).unwrap();
                if event["event"] == "open" {
                    tx.send(()).unwrap();
                } else if event["event"] == "message" {
                    let _ = reply_tx.send(decode_body(event["message"].as_str().unwrap()).unwrap());
                    return;
                }
            }
        });
        rx.recv_timeout(Duration::from_secs(10)).unwrap();
        ureq::post(format!("{ntfy_url}/{to}"))
            .send(encode_body(frame).unwrap())
            .unwrap();
        // The reader thread is left blocked on a silent stream; the test ends with it.
        reply_rx
            .recv_timeout(Duration::from_secs(20))
            .expect("no reply on ntfy within 20 s")
    }
}

// ---- f10-auth, the admin socket and the bootstrap rule (S6) --------------------------------------

/// `f10-gateway <args> --state <this gateway's state>`: (success, stdout, stderr).
fn cli(gw: &Gateway, args: &[&str], stdin: Option<&str>) -> (bool, String, String) {
    let mut child = Command::new(env!("CARGO_BIN_EXE_f10-gateway"))
        .args(args)
        .arg("--state")
        .arg(gw.dir.join("gateway"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(stdin.unwrap_or("").as_bytes())
        .unwrap();
    let out = child.wait_with_output().unwrap();
    (
        out.status.success(),
        String::from_utf8(out.stdout).unwrap(),
        String::from_utf8(out.stderr).unwrap(),
    )
}

fn cli_ok(gw: &Gateway, args: &[&str]) -> String {
    let (ok, stdout, stderr) = cli(gw, args, None);
    assert!(ok, "{args:?}: {stderr}\n{}", gw.log());
    stdout
}

/// The `#token=…&mb=…` fields of a pairing link.
fn link_field(url: &str, key: &str) -> String {
    let fragment = url.split_once('#').unwrap().1;
    fragment
        .split('&')
        .find_map(|kv| kv.strip_prefix(&format!("{key}=")))
        .unwrap()
        .to_owned()
}

/// Pairs a new window over the parent fd with a link's code and mailbox (any subject).
fn pair_with(gw: &mut Gateway, code: &str, topic: &str) -> Result<Window, String> {
    pair_replacing(gw, code, topic, EnvironmentKeys::generate().unwrap(), None)
}

/// `pair_with` new `keys` and the pair-offer's `prev`.
fn pair_replacing(
    gw: &mut Gateway,
    code: &str,
    topic: &str,
    keys: EnvironmentKeys,
    prev: Option<Value>,
) -> Result<Window, String> {
    let env = gw.env_keys();
    let client = Client::new(ClientOpts::new("127.0.0.1".parse().unwrap()));
    let mut payload = offer_payload(&keys, MessageType::PairOffer, &client.offer);
    payload.prev = prev;
    let psk = pairing_psk(code);
    let frame = checks::seal_payload(
        ENV_ID,
        MessageType::PairOffer,
        &payload,
        &keys.kid,
        &keys.sig,
        &env,
        Some(&psk),
    )
    .unwrap();
    let reply =
        gw.request(json!({"op": "signal", "topic": topic, "body": encode_body(&frame).unwrap()}));
    let Some(body) = reply["body"].as_str() else {
        return Err(format!("no pair-answer: {reply}"));
    };
    let answer = checks::open_answer(
        &decode_body(body).unwrap(),
        ENV_ID,
        MessageType::PairAnswer,
        &keys.kem,
        &env,
        Some(&psk),
        now_ms(),
    )
    .unwrap();
    if let Some(error) = answer.error {
        return Err(error);
    }
    Ok(Window {
        keys,
        env,
        mailbox: answer.mb.unwrap(),
    })
}

/// `old`'s signature that `new_kid` replaces it, as the client's `prev`.
fn replaces(gw: &Gateway, old: &Window, new_kid: &str) -> Value {
    let (env_sig, _) = raw_public_keys(&gw.env_keys()).unwrap();
    let message = checks::replacement_message(ENV_ID, &f10_rtc_crypto::kid(&env_sig), new_kid);
    json!({"kid": old.keys.kid, "sig": b64url_encode(&old.keys.sig.sign(&message).unwrap())})
}

fn session_of(gw: &Gateway, window: &Window) -> String {
    gw.state()["devices"]
        .as_array()
        .unwrap()
        .iter()
        .find(|d| d["kid"] == window.keys.kid)
        .unwrap()["sessionId"]
        .as_str()
        .unwrap()
        .to_owned()
}

/// A connected client with its `f10-auth` channel open.
struct AuthPeer {
    client: Client,
    ch: ChannelId,
    next: u64,
}

impl AuthPeer {
    fn connect(gw: &mut Gateway, window: &Window) -> AuthPeer {
        let mut client = connect(gw, window);
        let ch = client.open("f10-auth", "", true);
        assert!(
            common::pump_client(&mut client, Duration::from_secs(10), |c| c
                .opened("f10-auth")),
            "f10-auth never opened\n{}",
            gw.log()
        );
        AuthPeer {
            client,
            ch,
            next: 0,
        }
    }

    fn messages(&self) -> Vec<Value> {
        self.client
            .received(self.ch)
            .iter()
            .map(|m| serde_json::from_slice(m).unwrap())
            .collect()
    }

    fn events(&self, kind: &str) -> Vec<Value> {
        self.messages()
            .into_iter()
            .filter(|m| m["ev"] == kind)
            .collect()
    }

    fn send_raw(&mut self, text: &str) {
        assert!(self.client.send(self.ch, false, text.as_bytes()));
    }

    /// The response to `id`, or None within `window`.
    fn response(&mut self, id: u64, window: Duration) -> Option<Value> {
        let found = |c: &Client, ch| {
            c.received(ch)
                .iter()
                .any(|m| serde_json::from_slice::<Value>(m).unwrap()["id"] == json!(id))
        };
        let ch = self.ch;
        common::pump_client(&mut self.client, window, |c| found(c, ch));
        self.messages().into_iter().find(|m| m["id"] == json!(id))
    }

    fn call(&mut self, op: &str, args: Value) -> Value {
        self.next += 1;
        let id = self.next;
        self.send_raw(&json!({"v": 1, "id": id, "op": op, "args": args}).to_string());
        self.response(id, Duration::from_secs(20))
            .unwrap_or_else(|| panic!("no response to {op}"))
    }

    fn ok(&mut self, op: &str, args: Value) -> Value {
        let response = self.call(op, args);
        assert_eq!(response["ok"], true, "{op}: {response}");
        response["result"].clone()
    }

    fn code(&mut self, op: &str, args: Value) -> String {
        let response = self.call(op, args);
        assert_eq!(response["ok"], false, "{op}: {response}");
        response["error"]["code"].as_str().unwrap().to_owned()
    }

    /// P4: a revoked session's channel is gone; a request racing the revoke may get `forbidden`,
    /// never a result.
    fn unanswered(&mut self, op: &str) -> bool {
        self.next += 1;
        let id = self.next;
        self.client.send(
            self.ch,
            false,
            json!({"v": 1, "id": id, "op": op}).to_string().as_bytes(),
        );
        match self.response(id, Duration::from_secs(3)) {
            None => true,
            Some(response) => response["error"]["code"] == "forbidden",
        }
    }

    fn closed(&mut self, window: Duration) -> bool {
        let ch = self.ch;
        common::pump_client(&mut self.client, window, |c| {
            c.events
                .iter()
                .any(|e| matches!(e, common::CEv::Close(id) if *id == ch))
        })
    }
}

const READY: &[(&str, &str)] = &[
    ("remote-enabled", "true"),
    // `.invalid` never resolves, so the subscription only retries.
    ("ntfy-url", NTFY_NOWHERE),
    ("topic-prefix", "s6test"),
    ("web-app-url", "https://app.example.org/f10"),
];

/// An ntfy URL every build accepts (release builds refuse loopback ones, S6 review F4).
const NTFY_NOWHERE: &str = "https://ntfy.invalid";

/// `pair/devices/revoke/config/status` against a running gateway, as a host terminal runs them.
#[test]
fn admin_cli_against_a_running_gateway() {
    let dir = PathBuf::from(env!("CARGO_TARGET_TMPDIR"))
        .join("run")
        .join("admin_cli");
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(dir.join("userdata")).unwrap();
    // P10: Node's settings are not the gateway's.
    fs::write(
        dir.join("userdata/settings.json"),
        r#"{"rtcSignaling":{"webAppUrl":"https://evil.example","ntfyUrl":"https://evil.example"}}"#,
    )
    .unwrap();
    let mut gw = Gateway::start_in(&dir, "echo");
    gw.node_ready();

    let status: Value = serde_json::from_str(&cli_ok(&gw, &["status", "--json"])).unwrap();
    assert_eq!(status["fence"], "none");
    assert_eq!(status["enabled"], false);
    let version = status["gatewayVersion"].as_str().unwrap();
    assert!(
        version.starts_with("build-"),
        "no signed release: {version}"
    );
    let (ok, _, stderr) = cli(&gw, &["pair", "--json"], None);
    assert!(!ok && stderr.contains("unavailable"), "{stderr}");

    for (key, value) in READY {
        cli_ok(&gw, &["config", "set", key, value]);
    }
    let (ok, _, stderr) = cli(&gw, &["config", "set", "ntfy-token", "tk_x"], None);
    assert!(!ok && stderr.contains("--stdin"), "{stderr}");
    let (ok, stdout, stderr) = cli(
        &gw,
        &["config", "set", "ntfy-token", "--stdin"],
        Some("tk_secret\n"),
    );
    assert!(ok, "{stderr}");
    assert!(stdout.contains("ntfy-token = (set)") && !stdout.contains("tk_secret"));
    let (ok, _, stderr) = cli(
        &gw,
        &["config", "set", "web-app-url", "http://evil.example"],
        None,
    );
    assert!(!ok && stderr.contains("(invalid)"), "{stderr}");
    // Clear the token again: ntfy without one is still configured.
    cli(&gw, &["config", "set", "ntfy-token", "--stdin"], Some(""));
    let config = cli_ok(&gw, &["config", "get"]);
    assert!(
        config.contains("web-app-url = https://app.example.org/f10"),
        "{config}"
    );
    assert!(config.contains("ntfy-token = (not set)"), "{config}");

    let pair = cli_ok(
        &gw,
        &[
            "pair",
            "--json",
            "--ttl",
            "30m",
            "--label",
            "Phone",
            "--scopes",
            "orchestration:read,access:read",
        ],
    );
    let pair: f10_gateway::cli::json::PairJson = serde_json::from_str(&pair).unwrap();
    assert!(
        pair.url
            .starts_with("https://app.example.org/f10/pair#token="),
        "P10: the gateway's web app URL, never Node's: {}",
        pair.url
    );
    let devices: Value = serde_json::from_str(&cli_ok(&gw, &["devices", "--json"])).unwrap();
    let links = devices["pairingLinks"].as_array().unwrap();
    assert_eq!(links.len(), 1);
    assert_eq!(links[0]["id"], pair.pairing_link_id);
    assert_eq!(links[0]["subject"], "cli");
    assert_eq!(links[0]["label"], "Phone");

    // The link pairs a device (over the parent fd here), which the CLI lists and revokes.
    let code = link_field(&pair.url, "token");
    let mb = link_field(&pair.url, "mb");
    let phone = pair_with(&mut gw, &code, &mb).unwrap();
    let phone_session = session_of(&gw, &phone);
    let text = cli_ok(&gw, &["devices"]);
    assert!(
        text.contains(&phone_session) && text.contains("Phone"),
        "{text}"
    );
    let text = cli_ok(&gw, &["revoke", &phone_session]);
    assert!(text.contains("Revoked device"), "{text}");
    gw.wait_stub(Duration::from_secs(5), |log| {
        log.iter()
            .any(|e| e["type"] == link::T_REVOKED && e["json"]["sessionId"] == phone_session)
    });
    // Again is fine (the first may not have been saved); an id nobody has is not.
    cli_ok(&gw, &["revoke", &phone_session]);
    let (ok, _, stderr) = cli(&gw, &["revoke", "no-such-id"], None);
    assert!(!ok && stderr.contains("(invalid)"), "{stderr}");
    let second: f10_gateway::cli::json::PairJson =
        serde_json::from_str(&cli_ok(&gw, &["pair", "--json"])).unwrap();
    cli_ok(&gw, &["revoke", &second.pairing_link_id]);
    let devices: Value = serde_json::from_str(&cli_ok(&gw, &["devices", "--json"])).unwrap();
    assert_eq!(devices["pairingLinks"], json!([]));
    assert_eq!(devices["clientSessions"], json!([]));

    // Status text and JSON agree with the settings.
    let status: Value = serde_json::from_str(&cli_ok(&gw, &["status", "--json"])).unwrap();
    assert_eq!(status["enabled"], true);
    assert_eq!(status["configured"], true, "a token is optional");
    cli_ok(&gw, &["config", "set", "ntfy-url", ""]);
    let status: Value = serde_json::from_str(&cli_ok(&gw, &["status", "--json"])).unwrap();
    assert_eq!(status["configured"], false, "no ntfy URL");
    assert!(cli_ok(&gw, &["status"]).contains("remote access: unconfigured"));

    // With no gateway for a state dir: a clear message.
    let other = dir.join("nobody");
    fs::create_dir_all(&other).unwrap();
    let out = Command::new(env!("CARGO_BIN_EXE_f10-gateway"))
        .args(["status", "--json", "--state"])
        .arg(&other)
        .output()
        .unwrap();
    assert!(!out.status.success());
    assert!(String::from_utf8_lossy(&out.stderr).contains("F10 is not running"));
    assert!(gw.alive());
}

/// Round 8 (S6 review F1): no admin socket, no gateway. Something else in `<S>/admin.sock`'s place
/// refuses the start with a message that names it.
#[test]
fn refuses_to_start_without_its_admin_socket() {
    let dir = PathBuf::from(env!("CARGO_TARGET_TMPDIR"))
        .join("run")
        .join("no_admin_socket");
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(dir.join("userdata")).unwrap();
    std::fs::DirBuilder::new()
        .mode(0o700)
        .create(dir.join("gateway"))
        .unwrap();
    fs::create_dir(dir.join("gateway/admin.sock")).unwrap();
    let mut gw = Gateway::start_in(&dir, "echo");
    // The parent fd closes when the gateway exits.
    gw.main
        .set_read_timeout(Some(Duration::from_secs(20)))
        .unwrap();
    let mut rest = Vec::new();
    let _ = gw.main.read_to_end(&mut rest);
    // Its fds close during exit, a moment before it can be reaped.
    let deadline = Instant::now() + Duration::from_secs(5);
    let mut status = gw.child.try_wait().unwrap();
    while status.is_none() && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(20));
        status = gw.child.try_wait().unwrap();
    }
    assert!(
        status.is_some_and(|status| !status.success()),
        "the gateway must refuse to start: {status:?}"
    );
    let log = fs::read_to_string(dir.join("gateway.log")).unwrap();
    assert!(
        log.contains("refusing to start: can't create the admin socket")
            && log.contains("admin.sock"),
        "{log}"
    );
}

/// Runs a gateway that must refuse to start, logging to `log`; returns the log.
fn refused(command: &mut Command, log: &Path) -> String {
    let mut gw = command
        .stdout(Stdio::null())
        .stderr(fs::File::create(log).unwrap())
        .spawn()
        .unwrap();
    // A refusal exits at once; a gateway that started anyway is stopped and fails the test.
    let deadline = Instant::now() + Duration::from_secs(10);
    let mut status = gw.try_wait().unwrap();
    while status.is_none() && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(20));
        status = gw.try_wait().unwrap();
    }
    if status.is_none() {
        // SIGTERM: the gateway stops its Node and pasta itself.
        // SAFETY: signalling our own child by its pid; it is not reaped yet.
        unsafe { libc::kill(gw.id() as libc::pid_t, libc::SIGTERM) };
        let _ = gw.wait();
    }
    let log = fs::read_to_string(log).unwrap();
    assert!(status.is_some_and(|s| !s.success()), "{status:?}: {log}");
    log
}

/// A directory opened before the fence's mounts (`f10-gateway run <~/.f10/gateway`) would let Node
/// `openat` under them.
#[test]
fn refuses_to_hand_node_a_directory() {
    let dir = PathBuf::from(env!("CARGO_TARGET_TMPDIR"))
        .join("run")
        .join("dir_fd");
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    let run = |fd: RawFd, flags: &[&str]| {
        let folder = fs::File::open(&dir).unwrap();
        let mut command = Command::new(env!("CARGO_BIN_EXE_f10-gateway"));
        command
            .args(["run", "--link-fd", "8"])
            .args(flags)
            .arg("--state")
            .arg(dir.join("gateway"))
            .arg("--node-state")
            .arg(dir.join("userdata"))
            .args(["--", "/bin/true"])
            .env(f10_gateway::fence::TEST_UNFENCED_ENV, "1")
            .stdin(Stdio::null());
        // SAFETY: one fcntl or dup2 between fork and exec; `folder` lives past the spawn.
        unsafe {
            let from = folder.as_raw_fd();
            command.pre_exec(move || {
                let done = if from == fd {
                    libc::fcntl(fd, libc::F_SETFD, 0)
                } else {
                    libc::dup2(from, fd)
                };
                if done < 0 {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }
        let log = refused(&mut command, &dir.join("gateway.log"));
        assert!(
            log.contains(&format!("descriptor {fd} is a directory")),
            "{log}"
        );
        drop(folder);
    };
    run(0, &[]);
    run(5, &["--pass-fd", "5"]);
}

/// Round 10 (S14 review F5): a fenced start refuses a `--state` through a symlink, before it
/// opens anything there (Node could swap the link and plant a state).
#[test]
fn refuses_a_symlinked_state_dir() {
    let dir = PathBuf::from(env!("CARGO_TARGET_TMPDIR"))
        .join("run")
        .join("linked_state");
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(dir.join("real")).unwrap();
    std::os::unix::fs::symlink(dir.join("real"), dir.join("f10")).unwrap();
    let log = refused(
        Command::new(env!("CARGO_BIN_EXE_f10-gateway"))
            .args(["run", "--link-fd", "8", "--state"])
            .arg(dir.join("f10/gateway"))
            .arg("--node-state")
            .arg(dir.join("f10/userdata"))
            .args(["--", "/bin/true"])
            .env_remove(f10_gateway::fence::TEST_UNFENCED_ENV)
            .stdin(Stdio::null()),
        &dir.join("gateway.log"),
    );
    assert!(
        log.contains("refusing to start: --state") && log.contains("symbolic link"),
        "{log}"
    );
    assert!(
        !dir.join("real/gateway").exists(),
        "nothing created through the link"
    );
}

/// The desktop bootstrap (DECISIONS round 5): allowed while no device is live or every live device
/// is a desktop; refused once a remote device is paired; allowed again after it is revoked.
#[test]
fn bootstrap_only_under_the_rule() {
    let mut gw = Gateway::start("bootstrap_rule", "echo");
    gw.node_ready();
    let first = pair_window(&mut gw);
    // The label Electron main sent names the device.
    let device = &gw.state()["devices"][0];
    assert_eq!(device["subject"], "desktop");
    assert_eq!(device["label"], "Test window");
    let _second = pair_window(&mut gw);
    for (key, value) in READY {
        cli_ok(&gw, &["config", "set", key, value]);
    }
    let pair: f10_gateway::cli::json::PairJson =
        serde_json::from_str(&cli_ok(&gw, &["pair", "--json"])).unwrap();
    // An open link alone doesn't block the bootstrap; a paired remote device does.
    assert!(gw.request(json!({"op": "bootstrap"}))["link"].is_object());
    let phone = pair_with(
        &mut gw,
        &link_field(&pair.url, "token"),
        &link_field(&pair.url, "mb"),
    )
    .unwrap();
    let reply = gw.request(json!({"op": "bootstrap", "label": "Another"}));
    assert_eq!(reply["error"], "devices_exist", "{reply}");
    cli_ok(&gw, &["revoke", &session_of(&gw, &phone)]);
    assert!(gw.request(json!({"op": "bootstrap"}))["link"].is_object());
    let _ = first;
}

/// r5 P1–P13 over a real str0m client: f10-auth is answered by the gateway, never Node.
/// "Replace": the old session ends when the new one first connects, not at pairing, and only for
/// a proof the old key made for this environment and this new key.
#[test]
fn a_replaced_session_ends_when_the_new_one_connects() {
    let mut gw = Gateway::start("replace", "echo");
    gw.node_ready();
    for (key, value) in READY {
        cli_ok(&gw, &["config", "set", key, value]);
    }
    let pair = |gw: &mut Gateway, keys: EnvironmentKeys, prev: Option<Value>| {
        let link: f10_gateway::cli::json::PairJson =
            serde_json::from_str(&cli_ok(gw, &["pair", "--json"])).unwrap();
        let (code, topic) = (link_field(&link.url, "token"), link_field(&link.url, "mb"));
        pair_replacing(gw, &code, &topic, keys, prev).unwrap()
    };
    let fresh = || EnvironmentKeys::generate().unwrap();
    let revoked = |gw: &Gateway| -> Vec<String> {
        let state = gw.state();
        let devices = state["devices"].as_array().unwrap();
        devices
            .iter()
            .filter(|d| d["revokedAt"].is_u64())
            .map(|d| d["kid"].as_str().unwrap().to_owned())
            .collect()
    };

    let old = pair(&mut gw, fresh(), None);
    let mut old_client = connect(&mut gw, &old);
    let rpc = old_client.rpc;

    // A proof the old key made for some other new key (a replay), and one nobody can read: both
    // pair and connect, and revoke nothing. `store` has the other bad ones.
    let bad = [replaces(&gw, &old, &fresh().kid), json!(7)];
    for (index, prev) in bad.into_iter().enumerate() {
        let window = pair(&mut gw, fresh(), Some(prev));
        gw.logged("did not prove which paired device it replaces", index + 1);
        drop(connect(&mut gw, &window));
        assert!(echo(&mut old_client, rpc, &format!("still here {index}")));
        assert!(revoked(&gw).is_empty());
    }

    // A good proof: nothing ends while the new session hasn't connected.
    let (first, second) = (fresh(), fresh());
    let prev = replaces(&gw, &old, &first.kid);
    let first = pair(&mut gw, first, Some(prev));
    assert!(echo(&mut old_client, rpc, "still connected"));
    let old_again = connect(&mut gw, &old);
    drop(old_again);
    assert!(revoked(&gw).is_empty());

    // It never does; its own replacement ends both.
    let prev = replaces(&gw, &first, &second.kid);
    let second = pair(&mut gw, second, Some(prev));
    assert!(revoked(&gw).is_empty());
    let mut new_client = connect(&mut gw, &second);
    gw.logged("replaced by", 2);
    let mut ended = revoked(&gw);
    ended.sort();
    let mut want = vec![old.keys.kid.clone(), first.keys.kid.clone()];
    want.sort();
    assert_eq!(ended, want);
    let old_session = session_of(&gw, &old);
    gw.wait_stub(Duration::from_secs(5), |log| {
        log.iter()
            .any(|e| e["type"] == link::T_REVOKED && e["json"]["sessionId"] == old_session)
    });
    let probe = Client::new(ClientOpts::new("127.0.0.1".parse().unwrap()));
    let refused = dial(&mut gw, &old, &probe).expect("a refusal");
    assert_eq!(refused.error.as_deref(), Some("revoked"));
    let rpc = new_client.rpc;
    assert!(echo(&mut new_client, rpc, "the new session stays"));

    // Three tries to replace one session. The second connects: the first, whose answer the client
    // never got, ends too. The third is newer, so it may be the one the client kept.
    let mut attempts = Vec::new();
    for _ in 0..3 {
        let keys = fresh();
        let prev = replaces(&gw, &second, &keys.kid);
        attempts.push(pair(&mut gw, keys, Some(prev)));
    }
    let _tried = connect(&mut gw, &attempts[1]);
    gw.logged("replaced by", 4);
    let ended = revoked(&gw);
    assert!(ended.contains(&second.keys.kid) && ended.contains(&attempts[0].keys.kid));
    assert_eq!(ended.len(), 4);
    // Once it connects, it leaves the second alone, which has connected.
    let _third = connect(&mut gw, &attempts[2]);
    assert_eq!(revoked(&gw).len(), 4);
}

#[test]
fn f10_auth_p1_to_p13() {
    let mut gw = Gateway::start("f10_auth", "echo");
    gw.node_ready();
    let window = pair_window(&mut gw);
    let desktop_session = session_of(&gw, &window);
    let mut admin = AuthPeer::connect(&mut gw, &window);

    // Settings through f10-auth.
    let mut patch = serde_json::Map::new();
    patch.insert("remoteEnabled".into(), json!(true));
    patch.insert("ntfyUrl".into(), json!(NTFY_NOWHERE));
    patch.insert("topicPrefix".into(), json!("s6test"));
    patch.insert("webAppUrl".into(), json!("https://app.example.org/f10"));
    let settings = admin.ok("settings.update", Value::Object(patch));
    assert_eq!(settings["webAppUrl"], "https://app.example.org/f10");
    assert_eq!(settings["topicPrefixLocked"], false);
    // P9: URL rules.
    assert_eq!(
        admin.code(
            "settings.update",
            json!({"webAppUrl": "http://evil.example"})
        ),
        "invalid"
    );

    // Subscriptions: one per kind, a repeat answers a fresh snapshot.
    let snapshot = admin.ok("access.subscribe", json!({}));
    assert_eq!(snapshot["clientSessions"][0]["current"], true);
    let status = admin.ok("status.subscribe", json!({}));
    assert_eq!(status["fence"], "none");
    let version = status["gatewayVersion"].as_str().unwrap();
    assert!(
        version.starts_with("build-"),
        "no signed release: {version}"
    );

    // A reader (no access:write) and a writer (access:write, not terminal:operate).
    let reader_link = admin.ok(
        "pairing.create",
        json!({"scopes": ["orchestration:read", "access:read"], "label": "Reader", "ttlMinutes": 30}),
    );
    let url = reader_link["url"].as_str().unwrap().to_owned();
    assert!(url.starts_with("https://app.example.org/f10/pair#"));
    // The access subscription hears the new link once.
    let ok = common::pump_client(&mut admin.client, Duration::from_secs(5), |_| false);
    assert!(!ok);
    let events = admin.events("access");
    assert_eq!(events.len(), 1, "{events:?}");
    assert_eq!(events[0]["payload"]["type"], "snapshot");
    assert_eq!(
        events[0]["payload"]["payload"]["pairingLinks"][0]["label"],
        "Reader"
    );
    let resnapshot = admin.ok("access.subscribe", json!({}));
    assert_eq!(resnapshot["pairingLinks"].as_array().unwrap().len(), 1);

    let reader = pair_with(&mut gw, &link_field(&url, "token"), &link_field(&url, "mb")).unwrap();
    let reader_session = session_of(&gw, &reader);
    let writer_link = admin.ok(
        "pairing.create",
        json!({"scopes": ["orchestration:read", "access:read", "access:write"], "label": "Writer"}),
    );
    let url = writer_link["url"].as_str().unwrap().to_owned();
    let writer = pair_with(&mut gw, &link_field(&url, "token"), &link_field(&url, "mb")).unwrap();

    // S3 F4 / P9: the prefix is locked now, and the error says why.
    let response = admin.call("settings.update", json!({"topicPrefix": "other"}));
    assert_eq!(response["error"]["code"], "prefix_locked");
    assert!(
        response["error"]["detail"]
            .as_str()
            .unwrap()
            .contains("non-desktop device")
    );
    common::pump_client(&mut admin.client, Duration::from_millis(1500), |_| false);
    let access_events = admin.events("access").len();
    assert!(
        access_events >= 3,
        "link, pairing, pairing: {access_events}"
    );

    // P1: no access:write → forbidden, nothing changes.
    let mut r = AuthPeer::connect(&mut gw, &reader);
    let before = gw.state()["devices"].clone();
    let before_links = gw.state()["pairingLinks"].clone();
    for (op, args) in [
        ("pairing.create", json!({})),
        ("pairing.revoke", json!({"pairingLinkId": "none"})),
        ("device.revoke", json!({"sessionId": desktop_session})),
        ("device.revokeOthers", json!({})),
        ("settings.update", json!({"stunUrl": ""})),
        ("settings.test", json!({})),
    ] {
        assert_eq!(r.code(op, args), "forbidden", "{op}");
    }
    let after = gw.state();
    assert_eq!(after["pairingLinks"], before_links);
    for (a, b) in after["devices"]
        .as_array()
        .unwrap()
        .iter()
        .zip(before.as_array().unwrap())
    {
        assert_eq!(a["revokedAt"], b["revokedAt"]);
        assert_eq!(a["scopes"], b["scopes"]);
    }
    assert!(r.ok("settings.get", json!({}))["ntfyTokenSet"] == false);

    // P13: rename refuses hidden characters, long labels, and others' devices without access:write.
    for label in ["a\u{7}b", "a\u{202E}b", "👩\u{200D}💻", &"x".repeat(10_000)] {
        assert_eq!(
            r.code(
                "device.rename",
                json!({"sessionId": reader_session, "label": label})
            ),
            "invalid"
        );
    }
    assert_eq!(
        r.code(
            "device.rename",
            json!({"sessionId": desktop_session, "label": "Mine"})
        ),
        "forbidden"
    );
    r.ok(
        "device.rename",
        json!({"sessionId": reader_session, "label": "Žluťoučký"}),
    );
    assert!(cli_ok(&gw, &["devices"]).contains("Žluťoučký"));

    // P7: mistakes are answered and the channel survives; unreadable messages close it.
    r.send_raw(r#"{"v":1,"id":100,"op":"future.op"}"#);
    assert_eq!(
        r.response(100, Duration::from_secs(5)).unwrap()["error"]["code"],
        "unknown_op"
    );
    r.send_raw(r#"{"v":1,"id":100,"op":"settings.get"}"#);
    r.send_raw(r#"{"v":1,"id":99,"op":"settings.get"}"#);
    common::pump_client(&mut r.client, Duration::from_secs(2), |_| false);
    let dup = r
        .messages()
        .into_iter()
        .filter(|m| m["error"]["code"] == "duplicate_id")
        .count();
    assert_eq!(dup, 2);
    r.next = 100;
    assert_eq!(
        r.code("pairing.create", json!(["not", "an", "object"])),
        "invalid"
    );
    let deep = format!(
        r#"{{"v":1,"id":200,"op":"settings.get","args":{}{}}}"#,
        "[".repeat(5_000),
        "]".repeat(5_000)
    );
    r.send_raw(&deep);
    assert!(
        r.closed(Duration::from_secs(5)),
        "deep nesting closes the channel"
    );
    // The rpc channel survives a closed f10-auth.
    let rpc = r.client.rpc;
    assert!(echo(&mut r.client, rpc, "still here"));

    // P2/P12: a link can't carry a scope the caller lacks, nor can the device it pairs.
    let mut w = AuthPeer::connect(&mut gw, &writer);
    assert_eq!(
        w.code("pairing.create", json!({"scopes": ["terminal:operate"]})),
        "scope_not_held"
    );
    // P3.
    assert_eq!(w.code("pairing.create", json!({"scopes": []})), "invalid");
    let narrower = w.ok(
        "pairing.create",
        json!({"scopes": ["orchestration:read", "access:write"]}),
    );
    let url = narrower["url"].as_str().unwrap().to_owned();
    let child = pair_with(&mut gw, &link_field(&url, "token"), &link_field(&url, "mb")).unwrap();
    let mut c = AuthPeer::connect(&mut gw, &child);
    assert_eq!(
        c.code("pairing.create", json!({"scopes": ["access:read"]})),
        "scope_not_held"
    );
    // TTL is at most 10080 minutes.
    assert_eq!(
        w.code("pairing.create", json!({"ttlMinutes": 10_081})),
        "invalid"
    );

    // P8: at most 16 open links.
    let open = gw.state()["pairingLinks"].as_array().unwrap().len();
    let mut busy = 0;
    for _ in 0..20 {
        let response = w.call("pairing.create", json!({}));
        if response["ok"] == false {
            assert_eq!(response["error"]["code"], "busy");
            busy += 1;
        }
    }
    assert_eq!(busy, 20 - (16 - open));
    assert_eq!(gw.state()["pairingLinks"].as_array().unwrap().len(), 16);

    // settings.test runs on its own thread: nothing answers for ntfy.invalid. Without a token
    // the two "others are denied" checks are not run.
    let tested = admin.ok("settings.test", json!({}));
    let checks = tested["checks"].as_array().unwrap();
    assert_eq!(checks.len(), 6);
    assert!(checks.iter().all(|c| c["ok"] == false), "{tested}");

    // P4: revoking a device closes its f10-auth channel (with its peer); nothing answers after.
    let mut r2 = AuthPeer::connect(&mut gw, &reader);
    assert_eq!(r2.ok("settings.get", json!({}))["topicPrefix"], "s6test");
    admin.ok("device.revoke", json!({"sessionId": reader_session}));
    assert!(r2.unanswered("settings.get"));
    gw.wait_stub(Duration::from_secs(5), |log| {
        log.iter()
            .any(|e| e["type"] == link::T_REVOKED && e["json"]["sessionId"] == reader_session)
    });
    // P6: label tricks never reach Node and never become a second f10-auth.
    for (label, protocol) in [
        ("F10-AUTH", ""),
        ("f10-auth ", ""),
        ("f10-auth", "x"),
        ("f10-auth", ""),
    ] {
        let id = c.client.open(label, protocol, true);
        let closed = common::pump_client(&mut c.client, Duration::from_secs(5), |cl| {
            cl.events
                .iter()
                .any(|e| matches!(e, common::CEv::Close(i) if *i == id))
        });
        assert!(closed, "{label:?}/{protocol:?} stayed open");
    }
    // The real channel still answers (this device holds access:write, not access:read).
    assert_eq!(c.code("settings.get", json!({})), "forbidden");
    let kinds: Vec<Value> = opens(&gw)
        .iter()
        .map(|o| o["json"]["kind"].clone())
        .collect();
    assert!(kinds.iter().all(|k| k == "rpc" || k == "http"), "{kinds:?}");
    assert!(
        gw.stub()
            .iter()
            .all(|e| { !e["json"].to_string().contains("pairing.create") })
    );

    // revokeOthers keeps the caller and tells Node about each revoked session.
    let revoked = w.ok("device.revokeOthers", json!({}));
    assert!(revoked["revokedCount"].as_u64().unwrap() >= 2);
    assert!(admin.unanswered("settings.get"));
    gw.wait_stub(Duration::from_secs(5), |log| {
        log.iter()
            .any(|e| e["type"] == link::T_REVOKED && e["json"]["sessionId"] == desktop_session)
    });
    assert_eq!(w.ok("settings.get", json!({}))["topicPrefix"], "s6test");

    // P7: a message over 16 KiB closes (the peer).
    let big = format!(
        r#"{{"v":1,"id":500,"op":"x","pad":"{}"}}"#,
        "a".repeat(17 * 1024)
    );
    w.send_raw(&big);
    assert!(w.unanswered("settings.get"));
    gw.logged("AuthMessageTooLarge", 1);
    assert!(gw.alive());
}

/// r5 P5: a pairing peer carries no channels, f10-auth included.
#[test]
fn f10_auth_p5_pairing_peer_has_no_channels() {
    let mut gw = Gateway::start("f10_auth_p5", "echo");
    gw.node_ready();
    let reply = gw.request(json!({"op": "bootstrap"}));
    let link = reply["link"].clone();
    let env = gw.env_keys();
    let keys = EnvironmentKeys::generate().unwrap();
    let mut client = Client::new(ClientOpts::new("127.0.0.1".parse().unwrap()));
    let payload = offer_payload(&keys, MessageType::PairOffer, &client.offer);
    let psk = pairing_psk(link["code"].as_str().unwrap());
    let frame = checks::seal_payload(
        ENV_ID,
        MessageType::PairOffer,
        &payload,
        &keys.kid,
        &keys.sig,
        &env,
        Some(&psk),
    )
    .unwrap();
    let reply = gw.request(
        json!({"op": "signal", "topic": link["mb"], "body": encode_body(&frame).unwrap()}),
    );
    let answer = checks::open_answer(
        &decode_body(reply["body"].as_str().unwrap()).unwrap(),
        ENV_ID,
        MessageType::PairAnswer,
        &keys.kem,
        &env,
        Some(&psk),
        now_ms(),
    )
    .unwrap();
    // An attacker applies the pair-answer anyway and opens channels: the gateway closes them,
    // answers nothing on f10-auth, and Node hears of none.
    client.accept(&answer.sdp);
    let auth = client.open("f10-auth", "", true);
    common::pump_client(&mut client, Duration::from_secs(3), |c| {
        c.opened("f10-auth")
    });
    client.send(auth, false, br#"{"v":1,"id":1,"op":"settings.get"}"#);
    let answered = common::pump_client(&mut client, Duration::from_secs(3), |c| {
        !c.received(auth).is_empty()
    });
    assert!(!answered, "{:?}", client.events);
    let rpc = client.rpc;
    assert!(
        client
            .events
            .iter()
            .any(|e| matches!(e, common::CEv::Close(id) if *id == rpc))
            || client.dead
            || !client.opened("rpc"),
        "{:?}",
        client.events
    );
    assert!(opens(&gw).is_empty());
}

/// r5 P11: an agent inside Node can't mint a pairing link, even unfenced.
#[test]
fn p11_agent_inside_node_cannot_pair() {
    let mut gw = Gateway::start("p11", "echo");
    gw.node_ready();
    for (key, value) in READY {
        cli_ok(&gw, &["config", "set", key, value]);
    }
    let window = pair_window(&mut gw);
    let mut client = connect(&mut gw, &window);
    let rpc = client.rpc;
    client.send(rpc, false, b"cmd:pair");
    gw.wait_stub(Duration::from_secs(10), |log| {
        log.iter().any(|e| e["ev"] == "pair")
    });
    let pair = gw.stub().into_iter().find(|e| e["ev"] == "pair").unwrap();
    assert_eq!(pair["ok"], false, "{pair}");
    assert!(
        pair["stderr"]
            .as_str()
            .unwrap()
            .contains("outside the environment's sandbox"),
        "{pair}"
    );
    assert_eq!(gw.state()["pairingLinks"], json!([]));
    // The same command from the host (the test) works.
    cli_ok(&gw, &["pair", "--json"]);
}

/// r5 P14: "no remote clients" refuses pairing links (f10-auth and admin) but not the desktop
/// bootstrap. The policy path override exists only in dev builds with `--dev`.
#[cfg(feature = "dev")]
#[test]
fn p14_policy_allows_only_the_bootstrap() {
    let dir = PathBuf::from(env!("CARGO_TARGET_TMPDIR"))
        .join("run")
        .join("p14");
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(dir.join("userdata")).unwrap();
    let policy = dir.join("policy.json");
    fs::write(
        &policy,
        r#"{"schemaVersion":1,"organization":"E","limits":{"clients":["desktop"]}}"#,
    )
    .unwrap();
    let mut gw = Gateway::start_with(
        &dir,
        "echo",
        &["--dev"],
        &[("T3CODE_DEV_MANAGED_POLICY_PATH", &policy)],
        &[],
    );
    gw.node_ready();
    for (key, value) in READY {
        cli_ok(&gw, &["config", "set", key, value]);
    }
    let window = pair_window(&mut gw);
    let mut admin = AuthPeer::connect(&mut gw, &window);
    assert_eq!(admin.code("pairing.create", json!({})), "policy");
    let (ok, _, stderr) = cli(&gw, &["pair", "--json"], None);
    assert!(!ok && stderr.contains("(policy)"), "{stderr}");
    assert_eq!(gw.state()["pairingLinks"], json!([]));
    let status: Value = serde_json::from_str(&cli_ok(&gw, &["status", "--json"])).unwrap();
    assert_eq!(
        status["enabled"], false,
        "remote access is off under the policy"
    );
}

/// r5 P14 over ntfy: under a policy without remote clients the gateway doesn't listen on ntfy, so
/// neither an open link's pair-offer nor a paired device's offer is answered there; over the parent
/// fd the link pairs nothing. The same gateway without the policy is the control.
#[cfg(feature = "dev")]
#[test]
fn p14_policy_answers_no_offer_over_ntfy() {
    let Some(client_ip) = common::remote_ip("p14_policy_answers_no_offer_over_ntfy", true) else {
        return;
    };
    let dir = PathBuf::from(env!("CARGO_TARGET_TMPDIR"))
        .join("run")
        .join("p14_ntfy");
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(dir.join("userdata")).unwrap();
    let stub = ntfy_stub::NtfyStub::start();
    let (code, mailbox) = ntfy::remote_state(&dir, &stub.url, "tk_stub");
    let ready = |s: &Value| s["nodeReady"] == true && s["remote"] == "ready";
    let mut gw = Gateway::start_with(&dir, "echo", &["--dev"], &[], &[]);
    gw.status(Duration::from_secs(30), ready);
    let env = gw.env_keys();
    let sealed = |keys: &EnvironmentKeys, typ: MessageType, code: Option<&str>| {
        let client = Client::new(ClientOpts::new(client_ip));
        let payload = offer_payload(keys, typ, &client.offer);
        let psk = code.map(pairing_psk);
        let frame = checks::seal_payload(
            ENV_ID,
            typ,
            &payload,
            &keys.kid,
            &keys.sig,
            &env,
            psk.as_ref(),
        )
        .unwrap();
        (payload.reply, encode_body(&frame).unwrap())
    };

    // Control: without the policy the link pairs a device, and that device's offer is answered.
    let device = EnvironmentKeys::generate().unwrap();
    let (reply, body) = sealed(&device, MessageType::PairOffer, Some(&code));
    stub.publish(&mailbox, &body);
    let answer = checks::open_answer(
        &decode_body(&stub.wait_post(&reply, Duration::from_secs(20))).unwrap(),
        ENV_ID,
        MessageType::PairAnswer,
        &device.kem,
        &env,
        Some(&pairing_psk(&code)),
        now_ms(),
    )
    .unwrap();
    let device_mailbox = answer.mb.unwrap();
    let (reply, body) = sealed(&device, MessageType::Offer, None);
    stub.publish(&device_mailbox, &body);
    stub.wait_post(&reply, Duration::from_secs(20));
    let url: Value = serde_json::from_str(&cli_ok(&gw, &["pair", "--json"])).unwrap();
    let url = url["url"].as_str().unwrap();
    let (code, mailbox) = (link_field(url, "token"), link_field(url, "mb"));
    drop(gw);

    let policy = dir.join("policy.json");
    fs::write(
        &policy,
        r#"{"schemaVersion":1,"organization":"E","limits":{"clients":["desktop"]}}"#,
    )
    .unwrap();
    let (subscriptions, posts) = (stub.subscriptions(), stub.posts());
    let mut gw = Gateway::start_with(
        &dir,
        "echo",
        &["--dev"],
        &[("T3CODE_DEV_MANAGED_POLICY_PATH", &policy)],
        &[],
    );
    gw.status(Duration::from_secs(20), |s| {
        s["nodeReady"] == true && s["remote"] == "off"
    });
    let before = gw.state();
    assert_eq!(before["devices"].as_array().unwrap().len(), 1);
    assert_eq!(before["pairingLinks"].as_array().unwrap().len(), 1);
    // A gateway that did subscribe would have by now: it starts to before it starts Node.
    std::thread::sleep(Duration::from_secs(1));
    let stranger = EnvironmentKeys::generate().unwrap();
    let (_, pair_offer) = sealed(&stranger, MessageType::PairOffer, Some(&code));
    let (_, offer) = sealed(&device, MessageType::Offer, None);
    stub.publish(&mailbox, &pair_offer);
    stub.publish(&device_mailbox, &offer);
    // The link over the parent fd: null, as if nobody read the mailbox.
    let refused = pair_with(&mut gw, &code, &mailbox).err().unwrap();
    assert!(refused.contains(r#""body":null"#), "{refused}");
    gw.logged("dropped a local offer: policy", 1);
    assert_eq!(
        (stub.subscriptions(), stub.posts()),
        (subscriptions, posts),
        "{}",
        gw.log()
    );
    let after = gw.state();
    assert_eq!(after["pairingLinks"], before["pairingLinks"]);
    assert_eq!(after["devices"], before["devices"]);
}

// ---- webhooks (design §10, r5 R1-R7) --------------------------------------------------------------

const TOKEN: &str = "whtok-never-logged";

/// Turns the listener on at a free port and returns it.
fn listen(gw: &Gateway) -> u16 {
    let free = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = free.local_addr().unwrap().port();
    drop(free);
    cli_ok(
        gw,
        &[
            "config",
            "set",
            "hooks-listen",
            &format!("127.0.0.1:{port}"),
        ],
    );
    port
}

fn connect_hooks(port: u16) -> std::net::TcpStream {
    let stream = std::net::TcpStream::connect(("127.0.0.1", port)).unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(50)))
        .unwrap();
    stream
}

/// Reads an answer to its end: status and the whole text.
fn read_answer(stream: &mut std::net::TcpStream) -> (u16, String) {
    let mut bytes = Vec::new();
    let _ = stream.read_to_end(&mut bytes);
    let text = String::from_utf8(bytes).unwrap();
    let status = text.get(9..12).and_then(|s| s.parse().ok()).unwrap_or(0);
    (status, text)
}

fn send_raw(port: u16, request: &[u8]) -> (u16, String) {
    let mut stream = connect_hooks(port);
    stream.write_all(request).unwrap();
    read_answer(&mut stream)
}

fn post(token: &str, extra: &str, body: &[u8]) -> Vec<u8> {
    let head = format!(
        "POST /api/hooks/aWQ/{token} HTTP/1.1\r\nHost: evil.example\r\nContent-Length: {}\r\n{extra}\r\n",
        body.len()
    );
    [head.as_bytes(), body].concat()
}

fn hook_opens(gw: &Gateway) -> usize {
    opens(gw)
        .iter()
        .filter(|f| f["json"]["kind"] == "hook")
        .count()
}

fn status_json(gw: &Gateway) -> Value {
    serde_json::from_str(&cli_ok(gw, &["status", "--json"])).unwrap()
}

/// R1, R2, R4, R5: what isn't exactly one delivery to the one public route never reaches Node.
#[test]
fn hooks_allowlist_bypasses_never_reach_node() {
    let mut gw = Gateway::start("hooks-bypass", "echo");
    gw.node_ready();
    let port = listen(&gw);
    let ok = format!("/api/hooks/aWQ/{TOKEN}");
    let line = |line: &str| format!("{line}\r\nHost: a\r\nContent-Length: 0\r\n\r\n").into_bytes();
    let with = |extra: &str| {
        format!("POST {ok} HTTP/1.1\r\nHost: a\r\n{extra}\r\n\r\n0\r\n\r\n").into_bytes()
    };
    let cases: Vec<(u16, Vec<u8>)> = vec![
        (404, line("GET /api/auth/session HTTP/1.1")),
        (404, line("POST /api/hooks/../auth/session HTTP/1.1")),
        (404, line("POST /api/hooks/%2e%2e/auth HTTP/1.1")),
        (404, line("POST /api/hooks/aWQ/%252e%252e HTTP/1.1")),
        (404, line(&format!("POST //api/hooks/aWQ/{TOKEN} HTTP/1.1"))),
        (404, line(&format!("POST /api/hooks//{TOKEN} HTTP/1.1"))),
        (404, line(&format!("POST /API/hooks/aWQ/{TOKEN} HTTP/1.1"))),
        (
            404,
            line(&format!("POST /api/hooks/aWQ/{TOKEN}/../x HTTP/1.1")),
        ),
        (
            404,
            line(&format!("POST /api/hooks/aWQ/{TOKEN};x HTTP/1.1")),
        ),
        (
            404,
            line(&format!("POST /api\\hooks\\aWQ\\{TOKEN} HTTP/1.1")),
        ),
        (400, line(&format!("POST http://localhost{ok} HTTP/1.1"))),
        (400, line("OPTIONS * HTTP/1.1")),
        (400, line("CONNECT localhost:443 HTTP/1.1")),
        (405, line(&format!("TRACE {ok} HTTP/1.1"))),
        (405, line(&format!("HEAD {ok} HTTP/1.1"))),
        (505, line(&format!("POST {ok} HTTP/1.0"))),
        (505, b"PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n".to_vec()),
        (411, with("Transfer-Encoding: chunked")),
        (411, with("Content-Length: 5\r\nTransfer-Encoding: chunked")),
        (
            411,
            with("Transfer-Encoding:\tchunked\r\nContent-Length: 5"),
        ),
        (400, with("Content-Length: 5\r\nContent-Length: 6")),
        (
            400,
            with("Content-Length: 5\r\nX: a\r\n Transfer-Encoding: chunked"),
        ),
        (
            400,
            with("Content-Length: 5\r\nUpgrade: websocket\r\nConnection: Upgrade"),
        ),
        (
            400,
            with(
                "Content-Length: 5\r\nConnection: Upgrade, HTTP2-Settings\r\nUpgrade: h2c\r\nHTTP2-Settings: AAMA",
            ),
        ),
        (400, with("Content-Length: 5\r\nHost: b")),
        (417, with("Content-Length: 5\r\nExpect: 100-continue")),
        (413, with("Content-Length: 1048577")),
        (
            400,
            format!("POST {ok} HTTP/1.1\nHost: a\nContent-Length: 0\n\n").into_bytes(),
        ),
        (431, [b"GET /".to_vec(), vec![b'a'; 1 << 20]].concat()),
    ];
    for (status, request) in &cases {
        let shown = String::from_utf8_lossy(&request[..request.len().min(120)]).into_owned();
        let (got, text) = send_raw(port, request);
        assert_eq!(got, *status, "{shown}\n{text}");
        assert!(text.contains("connection: close"), "{text}");
        assert_eq!(text.ends_with('}'), !shown.starts_with("HEAD"), "{text}");
    }
    assert_eq!(hook_opens(&gw), 0, "Node heard of a refused request");

    // A delivery with another request behind it in the same packet: only the first exists.
    let two = [post(TOKEN, "", b"hi"), post(TOKEN, "", b"smuggled")].concat();
    let (status, text) = send_raw(port, &two);
    assert_eq!(status, 202);
    assert_eq!(text.matches("HTTP/1.1").count(), 1, "{text}");
    assert_eq!(hook_opens(&gw), 1);
    assert!(!gw.log().contains(TOKEN), "{}", gw.log());
    assert_eq!(gw.starts().len(), 1);
}

/// R3, R6 and the way back: the body arrives whole, dangerous headers don't, and of Node's
/// answer only the known headers do.
#[test]
fn hooks_deliver_and_filter_headers_both_ways() {
    let mut gw = Gateway::start("hooks-deliver", "echo");
    gw.node_ready();
    let port = listen(&gw);
    // Over several DATA frames.
    let body = vec![7u8; 1 << 20];
    let extra = "X-Hub-Signature-256: sha256=ab\r\nX-GitHub-Delivery: d1\r\nAuthorization: Bearer x\r\n\
        Cookie: a=b\r\nX-Forwarded-Host: x\r\nForwarded: host=x\r\nX-HTTP-Method-Override: DELETE\r\n";
    let (status, text) = send_raw(port, &post(TOKEN, extra, &body));
    assert_eq!(status, 202, "{text}");
    assert!(
        text.ends_with(&json!({"bytes": body.len(), "sum": body.len() * 7}).to_string()),
        "{text}"
    );
    assert!(
        text.contains("\r\nretry-after: 60\r\n") && text.contains("\r\nallow: POST\r\n"),
        "{text}"
    );
    assert!(!text.contains("set-cookie"), "{text}");
    let open = opens(&gw)
        .into_iter()
        .find(|f| f["json"]["kind"] == "hook")
        .unwrap();
    assert_eq!(
        open["json"],
        json!({"peer": 0, "kind": "hook"}),
        "no identity"
    );
    let head = gw
        .frames(T_DATA_TEXT)
        .into_iter()
        .find(|f| f["chan"] == open["chan"])
        .unwrap();
    assert_eq!(
        head["json"],
        json!({"method": "POST", "path": format!("/api/hooks/aWQ/{TOKEN}"), "query": "", "bodyBytes": body.len(),
            "headers": [["x-hub-signature-256", "sha256=ab"], ["x-github-delivery", "d1"]]})
    );
    let get = format!("GET /api/hooks/aWQ/{TOKEN}?challenge=1 HTTP/1.1\r\nHost: a\r\n\r\n");
    assert_eq!(send_raw(port, get.as_bytes()).0, 202);
    assert!(!gw.log().contains(TOKEN), "{}", gw.log());
}

/// R7: silent, slow and flooding strangers are cut off. Neither a session's traffic nor real
/// deliveries, a hook's first included, notice them.
#[test]
fn hooks_strangers_hold_up_neither_deliveries_nor_sessions() {
    let mut gw = Gateway::start("hooks-slow", "echo");
    gw.node_ready();
    let window = pair_window(&mut gw);
    let mut client = connect(&mut gw, &window);
    let rpc = client.rpc;
    let port = listen(&gw);
    assert_eq!(send_raw(port, &post(TOKEN, "", b"hi")).0, 202);
    let cut_short = |token: &str| {
        let mut stream = connect_hooks(port);
        let request = post(token, "", b"body");
        stream.write_all(&request[..request.len() - 1]).unwrap();
        stream
    };
    let mut slow_body = cut_short(TOKEN);
    let started = Instant::now();

    // More bodies that never come than there are places, and more silence than there is room for.
    let bodies: Vec<_> = (0..12).map(|i| cut_short(&format!("bogus{i}"))).collect();
    let silent: Vec<_> = (0..300)
        .filter_map(|_| {
            let address = std::net::SocketAddr::from(([127, 0, 0, 1], port));
            std::net::TcpStream::connect_timeout(&address, Duration::from_millis(50)).ok()
        })
        .collect();
    let mut worst = Duration::ZERO;
    for i in 0..50 {
        let at = Instant::now();
        assert!(echo(&mut client, rpc, &format!("during {i}")));
        worst = worst.max(at.elapsed());
    }
    assert!(worst < Duration::from_secs(1), "{worst:?}");
    let at = Instant::now();
    assert_eq!(send_raw(port, &post(TOKEN, "", b"hi")).0, 202);
    assert!(at.elapsed() < Duration::from_secs(1), "{:?}", at.elapsed());
    assert_eq!(send_raw(port, &post("first", "", b"hi")).0, 202);
    assert!(at.elapsed() < Duration::from_secs(8), "{:?}", at.elapsed());
    drop((bodies, silent));

    // With nobody waiting, a slow request gets its full time and then an answer.
    let mut slow_head = connect_hooks(port);
    slow_head.write_all(b"POST /api/hooks").unwrap();
    let at = Instant::now();
    assert_eq!(read_answer(&mut slow_head).0, 408);
    assert!(at.elapsed() < Duration::from_secs(15));
    assert_eq!(read_answer(&mut slow_body).0, 408);
    assert!(started.elapsed() < Duration::from_secs(45));
    let log = gw.logged("limiting hook aWQ:", 1);
    assert!(!log.contains(TOKEN), "{log}");

    // Strangers run out of budget, and a known path still has its own, at a new address too.
    let port = listen(&gw);
    let strangers: Vec<_> = (0..60)
        .map(|i| {
            let mut stream = connect_hooks(port);
            let request = post(&format!("missing{i}"), "", b"x");
            stream.write_all(&request).unwrap();
            stream
        })
        .collect();
    let refused = strangers
        .into_iter()
        .map(|mut stream| read_answer(&mut stream))
        .find(|(status, _)| *status == 429)
        .expect("no limit on strangers");
    assert!(refused.1.contains("retry-after: "), "{}", refused.1);
    assert_eq!(send_raw(port, &post(TOKEN, "", b"hi")).0, 202);
    assert!(echo(&mut client, rpc, "after"));
}

/// Senders at the same moment each get the answer to their own delivery.
#[test]
fn hooks_answers_reach_their_own_senders() {
    let mut gw = Gateway::start("hooks-own-answer", "echo");
    gw.node_ready();
    let port = listen(&gw);
    for round in 0..5 {
        let senders: Vec<_> = (0..8usize)
            .map(|i| {
                std::thread::spawn(move || {
                    let bytes = 1 + i * 9000 + round;
                    let (status, text) = send_raw(port, &post(TOKEN, "", &vec![1u8; bytes]));
                    assert_eq!(status, 202, "{text}");
                    assert!(text.contains(&format!("\"bytes\":{bytes},")), "{text}");
                })
            })
            .collect();
        for sender in senders {
            sender.join().unwrap();
        }
    }
}

/// Node that stops reading holds a bounded amount, and senders hear about it.
#[test]
fn hooks_to_a_stuck_node_time_out_and_do_not_pile_up() {
    let mut gw = Gateway::start("hooks-stuck", "echo");
    gw.node_ready();
    let port = listen(&gw);
    // One hook alone gets only half of the places.
    for hook in ["stall0", "stall1"] {
        assert_eq!(send_raw(port, &post(hook, "", b"x")).0, 202);
    }
    let body = vec![1u8; 300 << 10];
    let mut stuck: Vec<_> = (0..8)
        .map(|i| {
            let mut stream = connect_hooks(port);
            let request = post(&format!("stall{}", i % 2), "", &body);
            stream.write_all(&request).unwrap();
            stream
        })
        .collect();
    for stream in &mut stuck {
        assert_eq!(read_answer(stream).0, 504);
    }
    // Answered connections linger; closing them frees their places for the next.
    drop(stuck);
    // Those Node never read still wait on the link, so few more are taken.
    let more: Vec<_> = (0..3)
        .map(|_| {
            let mut stream = connect_hooks(port);
            stream.write_all(&post("stall0", "", &body)).unwrap();
            stream
        })
        .collect();
    std::thread::sleep(Duration::from_millis(300));
    let at = Instant::now();
    let (status, text) = send_raw(port, &post("stall0", "", &body));
    assert_eq!(status, 503, "{text}");
    assert!(at.elapsed() < Duration::from_secs(5) && text.contains("retry-after: "));
    drop(more);
}

#[test]
fn hooks_while_node_is_away_are_refused_not_kept() {
    let mut gw = Gateway::start("hooks-away", "echo,echo,incompatible");
    gw.node_ready();
    let port = listen(&gw);
    // Node dies holding the delivery: the sender hears at once and may retry.
    let at = Instant::now();
    let (status, text) = send_raw(port, &post("exit", "", b"x"));
    assert_eq!(status, 503, "{text}");
    assert!(at.elapsed() < Duration::from_secs(5) && text.contains("retry-after: "));
    // Until it is back: refused. Afterwards the same port delivers again.
    let deadline = Instant::now() + Duration::from_secs(20);
    loop {
        match send_raw(port, &post(TOKEN, "", b"x")).0 {
            202 => break,
            status => assert_eq!(status, 503),
        }
        assert!(Instant::now() < deadline, "{}", gw.log());
        std::thread::sleep(Duration::from_millis(100));
    }
    assert_eq!(gw.starts().len(), 2);
    // A Node that speaks another link protocol gets nothing.
    assert_eq!(send_raw(port, &post("exit", "", b"x")).0, 503);
    gw.wait_stub(Duration::from_secs(20), |log| {
        log.iter().filter(|e| e["ev"] == "start").count() == 3
    });
    gw.status(Duration::from_secs(20), |s| {
        s["warnings"]
            .as_array()
            .unwrap()
            .contains(&json!("node_incompatible"))
    });
    let before = hook_opens(&gw);
    assert_eq!(send_raw(port, &post(TOKEN, "", b"x")).0, 503);
    assert_eq!(hook_opens(&gw), before);
}

/// Off by default; on, moved and off again with the setting; a taken port is reported and retried.
#[test]
fn hooks_listener_follows_its_setting() {
    let mut gw = Gateway::start("hooks-setting", "echo");
    gw.node_ready();
    assert_eq!(status_json(&gw)["webhooks"], json!({"state": "off"}));
    let port = listen(&gw);
    assert_eq!(status_json(&gw)["webhooks"], json!({"state": "listening"}));
    cli_ok(
        &gw,
        &[
            "config",
            "set",
            "hooks-public-url",
            "https://hooks.example.org/f10/",
        ],
    );
    let next = listen(&gw);
    assert_eq!(send_raw(next, &post(TOKEN, "", b"x")).0, 202);
    assert!(std::net::TcpStream::connect(("127.0.0.1", port)).is_err());
    cli_ok(&gw, &["config", "set", "hooks-listen", ""]);
    assert!(std::net::TcpStream::connect(("127.0.0.1", next)).is_err());

    let taken = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let address = taken.local_addr().unwrap().to_string();
    cli_ok(&gw, &["config", "set", "hooks-listen", &address]);
    let status = status_json(&gw);
    assert_eq!(
        status["webhooks"],
        json!({"state": "failed", "error": "in_use"})
    );
    assert!(gw.alive());

    // What Node was told, in order: never an address nobody listens on.
    let told: Vec<Value> = gw
        .frames(link::T_STATUS)
        .iter()
        .map(|f| f["json"]["webhooks"].clone())
        .fold(Vec::new(), |mut seen, v| {
            if seen.last() != Some(&v) {
                seen.push(v);
            }
            seen
        });
    let public = json!({"url": "https://hooks.example.org/f10", "public": true});
    let own = json!({"url": format!("http://127.0.0.1:{port}"), "public": false});
    assert_eq!(told, [Value::Null, own, public, Value::Null]);
}

/// "Trying again every minute": a port that comes free is taken without another command.
#[test]
fn hooks_listener_retries_a_taken_port() {
    let dir = PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join("run/hooks-retry");
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(dir.join("userdata")).unwrap();
    let env = &[(
        f10_gateway::run::event_loop::TEST_FAST_HOUSEKEEPING_ENV,
        Path::new("1"),
    )];
    let mut gw = Gateway::start_with(&dir, "echo", &[], env, &[]);
    gw.node_ready();
    let taken = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let address = taken.local_addr().unwrap();
    cli_ok(
        &gw,
        &["config", "set", "hooks-listen", &address.to_string()],
    );
    assert_eq!(status_json(&gw)["webhooks"]["state"], "failed");
    drop(taken);
    let deadline = Instant::now() + Duration::from_secs(30);
    while status_json(&gw)["webhooks"]["state"] != "listening" {
        assert!(Instant::now() < deadline, "{}", gw.log());
        std::thread::sleep(Duration::from_millis(500));
    }
    assert_eq!(send_raw(address.port(), &post(TOKEN, "", b"x")).0, 202);
}

/// A listener whose thread dies is replaced at once, but only once a minute.
#[test]
fn hooks_listener_that_dies_comes_back() {
    let dir = PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join("run/hooks-die");
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(dir.join("userdata")).unwrap();
    let env = &[(f10_gateway::hooks::TEST_DIE_ENV, Path::new("1"))];
    let mut gw = Gateway::start_with(&dir, "echo", &[], env, &[]);
    gw.node_ready();
    let port = listen(&gw);
    assert_eq!(send_raw(port, &post("die", "", b"x")).0, 0);
    // `status` is answered by the loop that replaces the listener.
    let settled = |deaths: usize| {
        let deadline = Instant::now() + Duration::from_secs(10);
        while gw.log().matches("the listener died").count() < deaths {
            assert!(Instant::now() < deadline, "{}", gw.log());
            std::thread::sleep(Duration::from_millis(20));
        }
        status_json(&gw)["webhooks"]["state"].clone()
    };
    assert_eq!(settled(1), "listening");
    assert_eq!(send_raw(port, &post(TOKEN, "", b"x")).0, 202);
    assert_eq!(send_raw(port, &post("die", "", b"x")).0, 0);
    assert_eq!(settled(2), "failed");
    assert!(std::net::TcpStream::connect(("127.0.0.1", port)).is_err());
}

/// Deliveries in progress end when the listener moves or the gateway stops, Node is told, and
/// nothing opens the port again while Node takes its time to stop.
#[test]
fn hooks_in_progress_end_with_the_listener() {
    let mut gw = Gateway::start("hooks-stop", "echo");
    gw.node_ready();
    let first = listen(&gw);
    let mut held = connect_hooks(first);
    held.write_all(&post("hold", "", b"x")).unwrap();
    let node_closed = |gw: &Gateway, chan: &Value| {
        let deadline = Instant::now() + Duration::from_secs(10);
        while !gw.frames(link::T_CLOSE).iter().any(|f| f["chan"] == *chan) {
            assert!(Instant::now() < deadline, "Node wasn't told");
            std::thread::sleep(Duration::from_millis(20));
        }
    };
    let deadline = Instant::now() + Duration::from_secs(10);
    let chan = loop {
        if let Some(open) = opens(&gw).iter().find(|f| f["json"]["kind"] == "hook") {
            break open["chan"].clone();
        }
        assert!(Instant::now() < deadline);
        std::thread::sleep(Duration::from_millis(20));
    };
    let port = listen(&gw);
    node_closed(&gw, &chan);
    assert_eq!(read_answer(&mut held).0, 0, "closed without an answer");

    // SAFETY: signals the gateway this test started and still owns.
    unsafe { libc::kill(gw.child.id() as libc::pid_t, libc::SIGTERM) };
    let closed = || std::net::TcpStream::connect(("127.0.0.1", port)).is_err();
    let deadline = Instant::now() + Duration::from_secs(10);
    while !closed() {
        assert!(Instant::now() < deadline, "the port stays open");
        std::thread::sleep(Duration::from_millis(20));
    }
    cli_ok(
        &gw,
        &["config", "set", "hooks-public-url", "https://a.example"],
    );
    assert!(gw.alive() && closed());
}

/// A listener saved before the policy stays shut under it, and no new one can be set.
#[cfg(feature = "dev")]
#[test]
fn hooks_stay_off_under_a_policy_without_webhook_tasks() {
    let mut gw = Gateway::start("hooks-policy", "echo");
    gw.node_ready();
    let port = listen(&gw);
    let dir = gw.dir.clone();
    drop(gw);
    let policy = dir.join("policy.json");
    fs::write(
        &policy,
        r#"{"schemaVersion":1,"organization":"E","limits":{"webhookTasks":false}}"#,
    )
    .unwrap();
    let env: &[(&str, &Path)] = &[("T3CODE_DEV_MANAGED_POLICY_PATH", &policy)];
    let mut gw = Gateway::start_with(&dir, "echo,echo", &["--dev"], env, &[]);
    gw.node_ready();
    assert!(std::net::TcpStream::connect(("127.0.0.1", port)).is_err());
    assert_eq!(status_json(&gw)["webhooks"], json!({"state": "blocked"}));
    let (ok, _, stderr) = cli(
        &gw,
        &["config", "set", "hooks-listen", "127.0.0.1:18787"],
        None,
    );
    assert!(!ok && stderr.contains("(policy)"), "{stderr}");
    cli_ok(&gw, &["config", "set", "hooks-listen", ""]);
}
