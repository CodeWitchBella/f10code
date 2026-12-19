//! `f10-gateway run` end to end: the real binary, a stub Node on the link (this test binary run as
//! `stub_node`), and the test as Electron main on the parent fd. Local sessions only use loopback,
//! so these run in the nix sandbox; the ntfy dial needs podman and runs on the host (`--ignored`).
//!
//! The stub echoes DATA. A message `cmd:<what>` on `rpc` makes it misbehave on purpose; its
//! `F10_STUB_NODE` list names what each start does (`echo` past the list's end).

mod common;

use std::collections::HashMap;
use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::os::fd::{AsRawFd, FromRawFd};
use std::os::unix::net::UnixStream;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use common::{Client, ClientOpts};
use f10_gateway::run::link::{self, T_DATA_BIN, T_DATA_TEXT, T_OPEN, T_REVOKE, T_REVOKE_OTHERS};
use f10_gateway::signaling::checks;
use f10_gateway::signaling::frames::{b64url_encode, decode_body, encode_body};
use f10_gateway::signaling::keys::{EnvironmentKeys, PrivateKeyJwks};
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
    let gateway_fd = std::env::var("F10_GATEWAY_FD").ok();
    append(
        &log,
        &json!({"ev": "start", "mode": mode, "fds": open_fds, "gatewayFd": gateway_fd, "pid": std::process::id(), "at": now_ms()}),
    );
    match mode.as_str() {
        "crash" => std::process::exit(1),
        "exit76" => std::process::exit(76),
        _ => {}
    }
    let fd: i32 = gateway_fd.unwrap().parse().unwrap();
    // SAFETY: the link the gateway handed us.
    let mut socket = unsafe { UnixStream::from_raw_fd(fd) };
    let proto = if mode == "incompatible" {
        [2, 3]
    } else {
        [1, 1]
    };
    let hello = json!({"proto": proto, "server": "0.6.0-stub", "op": OP, "environmentId": ENV_ID, "name": "Stub box"});
    write_frame(&mut socket, link::T_HELLO, 0, hello.to_string().as_bytes());
    hostile(&mut socket, &mode, "sess-x");

    let mut sessions: HashMap<u32, String> = HashMap::new();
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
                        Some("exit") => std::process::exit(0),
                        Some(what) => hostile(&mut socket, what, &session),
                        None => write_frame(&mut socket, raw.kind, raw.chan, &raw.payload),
                    }
                }
                _ => {}
            }
        }
    }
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
            let hello = json!({"proto": [1, 1], "server": "x", "op": OP, "environmentId": "other", "name": "x"});
            write_frame(socket, link::T_HELLO, 0, hello.to_string().as_bytes());
        }
        _ => {}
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
        let dir = dir.to_path_buf();
        let (main, theirs) = UnixStream::pair().unwrap();
        let theirs_fd = theirs.as_raw_fd();
        let mut command = Command::new(env!("CARGO_BIN_EXE_f10-gateway"));
        command
            .args(["run", "--link-fd", "8", "--parent-fd", "9", "--state"])
            .arg(dir.join("gateway"))
            .arg("--node-state")
            .arg(dir.join("userdata"))
            .arg("--")
            .arg(std::env::current_exe().unwrap())
            .args(["--exact", "stub_node", "--nocapture", "--test-threads=1"])
            .env(MODE, modes)
            .env(LOG, dir.join("stub.log"))
            .stdout(Stdio::null())
            .stderr(fs::File::create(dir.join("gateway.log")).unwrap());
        // SAFETY: dup2 between fork and exec.
        unsafe {
            command.pre_exec(move || {
                // Already 9: dup2 is a no-op and would leave close-on-exec set.
                let ok = if theirs_fd == 9 {
                    libc::fcntl(9, libc::F_SETFD, 0) == 0
                } else {
                    libc::dup2(theirs_fd, 9) == 9
                };
                if ok {
                    Ok(())
                } else {
                    Err(std::io::Error::last_os_error())
                }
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
                "status never matched: {:?}\n{}",
                self.events.iter().rev().find(|e| e["ev"] == "status"),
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

    fn state_file(&self) -> Vec<u8> {
        fs::read(self.dir.join("gateway/gateway.json")).unwrap()
    }

    fn state(&self) -> Value {
        serde_json::from_slice(&self.state_file()).unwrap()
    }

    fn env_keys(&self) -> PublicKeys {
        let jwks: PrivateKeyJwks = serde_json::from_value(self.state()["keys"].clone()).unwrap();
        EnvironmentKeys::from_jwks(&jwks).unwrap().public.clone()
    }
}

impl Drop for Gateway {
    fn drop(&mut self) {
        if let Ok(pid) = libc::pid_t::try_from(self.child.id()) {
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
fn local_dial_reaches_open_with_the_identity_and_echoes() {
    let mut gw = Gateway::start("local_dial", "echo");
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
    let log = gw.log();
    assert_eq!(log.matches("(gateway_type)").count(), 2, "{log}");
    // The fault closed the peers that had Node channels.
    assert_eq!(log.matches("ended: Closed").count(), 2, "{log}");
}

/// A2: REVOKE narrows at once (peer closed, REVOKED back, stored), is idempotent, and nothing
/// un-revokes it: not a Node restart, not a reconnect.
#[test]
fn a2_revoke_narrows_and_nothing_unrevokes() {
    let mut gw = Gateway::start("a2", "echo");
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
    assert!(
        gw.log().contains("ended: Closed"),
        "the revoked session's peer closed"
    );

    // The revoked window's next offer gets a signed "revoked" refusal, and no peer.
    let probe = Client::new(ClientOpts::new("127.0.0.1".parse().unwrap()));
    let answer = dial(&mut gw, &window, &probe).expect("a refusal");
    assert_eq!(answer.error.as_deref(), Some("revoked"));
    assert!(answer.sdp.is_empty());

    // A fresh Node hears SESSIONS without it.
    let other = pair_window(&mut gw);
    let mut client = connect(&mut gw, &other);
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

/// A4: malformed and oversized frames restart Node, never the gateway.
#[test]
fn a4_malformed_frames_restart_node_not_the_gateway() {
    let mut gw = Gateway::start("a4", "oversize,garbage,never-issued");
    gw.wait_stub(Duration::from_secs(30), |log| {
        log.iter().filter(|e| e["ev"] == "start").count() == 4
    });
    gw.node_ready();
    assert!(gw.alive());
    let log = gw.log();
    for reason in ["frame_length", "payload", "channel"] {
        assert!(log.contains(&format!("({reason})")), "{reason}: {log}");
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

/// Ignored: needs podman and the local ntfy image (`docker.io/binwiederhier/ntfy:v2.38.4`) and a
/// LAN address. Never contacts a public ntfy or STUN server.
#[test]
#[ignore]
fn ntfy_dial_over_podman() {
    ntfy::dial();
}

mod ntfy {
    use super::*;
    use f10_gateway::store::Subject;
    use f10_gateway::store::file::{NodeKeys, StateDir};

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

    /// ntfy 2.38.4 with the spec's ACLs: anyone writes `f10-in-*` and reads `f10-reply-*`; the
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
                 auth-default-access: \"deny-all\"\ncache-duration: \"0\"\nenable-login: false\nenable-signup: false\n\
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
            "docker.io/binwiederhier/ntfy:v2.38.4",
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

        // A state with remote access configured and one pairing link (what S6's admin `pair` makes).
        let (code, mailbox) = {
            let sd = StateDir::open(&dir.join("gateway")).unwrap();
            let mut state = sd
                .first_start(
                    NodeKeys::Missing,
                    &dir.join("userdata"),
                    ENV_ID,
                    None,
                    now_ms(),
                )
                .unwrap();
            let s = &mut state.data.settings;
            s.remote_enabled = true;
            s.ntfy_url = format!("{ntfy_url}/");
            s.ntfy_token = token;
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
        };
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

    /// Subscribes to `topic` (ntfy keeps nothing, so before the offer goes out), then publishes
    /// `frame` to `to` and returns the first message's frame.
    fn exchange(ntfy_url: &str, topic: &str, to: &str, frame: &[u8]) -> Vec<u8> {
        let (tx, rx) = std::sync::mpsc::channel();
        let url = format!("{ntfy_url}/{topic}/json");
        let reply = std::thread::spawn(move || {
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
                    return decode_body(event["message"].as_str().unwrap()).unwrap();
                }
            }
        });
        rx.recv_timeout(Duration::from_secs(10)).unwrap();
        ureq::post(format!("{ntfy_url}/{to}"))
            .send(encode_body(frame).unwrap())
            .unwrap();
        reply.join().unwrap()
    }
}
