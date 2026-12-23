//! The gateway replaces itself: an archive install (`<state>/bin/f10-gateway`, no parent), a
//! paired device over an ntfy stub, and the stub Node staging releases.

use std::net::IpAddr;
use std::os::unix::fs::PermissionsExt;

use f10_gateway::update::{release, sha256};

use super::ntfy_stub::NtfyStub;
use super::*;

/// A paired device that signals over ntfy, as a phone does.
pub struct Device {
    keys: EnvironmentKeys,
    env: PublicKeys,
    mailbox: String,
    ip: IpAddr,
}

impl Device {
    fn exchange(
        stub: &NtfyStub,
        (typ, answer): (MessageType, MessageType),
        topic: &str,
        payload: &OfferPayload,
        (keys, env): (&EnvironmentKeys, &PublicKeys),
        psk: Option<&f10_rtc_crypto::PairingPsk>,
    ) -> AnswerPayload {
        let frame =
            checks::seal_payload(ENV_ID, typ, payload, &keys.kid, &keys.sig, env, psk).unwrap();
        stub.publish(topic, &encode_body(&frame).unwrap());
        let body = decode_body(&stub.wait_post(&payload.reply, Duration::from_secs(20))).unwrap();
        let answer =
            checks::open_answer(&body, ENV_ID, answer, &keys.kem, env, psk, now_ms()).unwrap();
        assert!(answer.error.is_none(), "{answer:?}");
        answer
    }

    pub fn pair(stub: &NtfyStub, env: PublicKeys, code: &str, mailbox: &str, ip: IpAddr) -> Self {
        let keys = EnvironmentKeys::generate().unwrap();
        let client = Client::new(ClientOpts::new(ip));
        let answer = Self::exchange(
            stub,
            (MessageType::PairOffer, MessageType::PairAnswer),
            mailbox,
            &offer_payload(&keys, MessageType::PairOffer, &client.offer),
            (&keys, &env),
            Some(&pairing_psk(code)),
        );
        Self {
            mailbox: answer.mb.unwrap(),
            keys,
            env,
            ip,
        }
    }

    pub fn connect(&self, stub: &NtfyStub) -> Client {
        let mut client = Client::new(ClientOpts::new(self.ip));
        let answer = Self::exchange(
            stub,
            (MessageType::Offer, MessageType::Answer),
            &self.mailbox,
            &offer_payload(&self.keys, MessageType::Offer, &client.offer),
            (&self.keys, &self.env),
            None,
        );
        client.accept(&answer.sdp);
        assert!(
            common::pump_client(&mut client, Duration::from_secs(10), |c| c.opened("rpc")),
            "rpc never opened: {:?}",
            client.events
        );
        client
    }
}

#[allow(dead_code)]
#[path = "../../src/update/testkit.rs"]
mod testkit;

/// An archive install in `dir` running `program`, with remote access over the stub.
struct Install {
    dir: PathBuf,
    stub: NtfyStub,
    link: (String, String),
}

impl Install {
    fn new(name: &str, program: &[u8]) -> Self {
        let dir = PathBuf::from(env!("CARGO_TARGET_TMPDIR"))
            .join("run")
            .join(name);
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("userdata")).unwrap();
        let stub = NtfyStub::start();
        let link = ntfy::remote_state(&dir, &stub.url, "tk_stub");
        fs::create_dir(dir.join("gateway/bin")).unwrap();
        let path = dir.join("gateway/bin/f10-gateway");
        fs::write(&path, program).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
        Self { dir, stub, link }
    }

    #[cfg(feature = "test-trust")]
    fn program(&self) -> Vec<u8> {
        fs::read(self.dir.join("gateway/bin/f10-gateway")).unwrap()
    }

    #[cfg(feature = "test-trust")]
    fn record(&self) -> Value {
        serde_json::from_slice(&fs::read(self.dir.join("gateway/update.json")).unwrap()).unwrap()
    }

    /// What Node downloads: a signed release of `program`.
    fn publish(&self, seq: u64, program: &[u8]) -> String {
        let dir = self
            .dir
            .join("runtime/versions")
            .join(testkit::version(seq));
        fs::create_dir_all(&dir).unwrap();
        let manifest = testkit::manifest(seq, program);
        fs::write(dir.join(release::SIGNATURE_FILE), testkit::sign(&manifest)).unwrap();
        fs::write(dir.join(release::MANIFEST_FILE), manifest).unwrap();
        fs::write(dir.join("f10-gateway"), program).unwrap();
        testkit::version(seq)
    }

    fn start(&self, modes: &str) -> Gateway {
        let gw = Gateway::start_in(&self.dir, modes);
        gw.wait_stub(Duration::from_secs(20), |log| {
            log.last().is_some_and(|e| e["ev"] != "eof") && !log.is_empty()
        });
        gw
    }

    fn device(&self, gw: &Gateway, ip: IpAddr) -> Device {
        self.live(gw);
        Device::pair(&self.stub, gw.env_keys(), &self.link.0, &self.link.1, ip)
    }

    /// Offers get through: ntfy is subscribed and Node said HELLO.
    fn live(&self, gw: &Gateway) {
        let deadline = Instant::now() + Duration::from_secs(20);
        while !cli(gw, &["status", "--json"], None).1.contains(r#""live""#)
            || gw.frames(link::T_SESSIONS).is_empty()
        {
            assert!(Instant::now() < deadline, "never live: {}", gw.log());
            std::thread::sleep(Duration::from_millis(20));
        }
    }
}

/// This gateway in another release: a program may have anything after its end.
fn another(tail: &str) -> Vec<u8> {
    let mut program = fs::read(env!("CARGO_BIN_EXE_f10-gateway")).unwrap();
    program.extend_from_slice(tail.as_bytes());
    program
}

/// Has Node stage `version`, and waits for the gateway's `count`th answer.
fn stage(gw: &Gateway, client: &mut Client, version: &str, count: usize) -> Value {
    let rpc = client.rpc;
    client.send(rpc, false, format!("cmd:stage {version}").as_bytes());
    let answered = |log: &[Value]| {
        log.iter()
            .filter(|e| e["type"] == link::T_STAGE_RESULT)
            .count()
            >= count
    };
    let deadline = Instant::now() + Duration::from_secs(20);
    while !answered(&gw.stub()) {
        assert!(Instant::now() < deadline, "no answer: {}", gw.log());
        common::pump_client(client, Duration::from_millis(20), |_| false);
    }
    gw.frames(link::T_STAGE_RESULT)[count - 1]["json"].clone()
}

/// Has Node stage a release that is good. The gateway stops Node, which may not see the answer.
#[cfg(feature = "test-trust")]
fn install_from(gw: &Gateway, client: &mut Client, version: &str) {
    let rpc = client.rpc;
    client.send(rpc, false, format!("cmd:stage {version}").as_bytes());
    let installing = format!("installing gateway {version}");
    let deadline = Instant::now() + Duration::from_secs(20);
    while !gw.log().contains(&installing) {
        assert!(Instant::now() < deadline, "not installed: {}", gw.log());
        common::pump_client(client, Duration::from_millis(20), |_| false);
    }
}

#[cfg(feature = "test-trust")]
fn signal(gw: &Gateway, signal: libc::c_int) {
    // SAFETY: our own unreaped child.
    unsafe { libc::kill(gw.child.id() as libc::pid_t, signal) };
}

/// Only builds that trust the published test key can install anything here.
#[cfg(feature = "test-trust")]
mod signed {
    use super::*;

    #[test]
    fn a_signed_release_takes_over_and_the_device_comes_back() {
        let test = "update::signed::a_signed_release_takes_over_and_the_device_comes_back";
        let Some(ip) = common::remote_ip(test, true) else {
            return;
        };
        let (a, b) = (another("a"), another("b"));
        let install = Install::new("update", &a);
        let mut gw = install.start("echo");
        let device = install.device(&gw, ip);
        let mut client = device.connect(&install.stub);
        let hello = &gw.frames(link::T_HELLO)[0]["json"];
        assert_eq!(hello["takesUpdates"], true);

        let good = install.publish(7, &b);
        install_from(&gw, &mut client, &good);
        gw.wait_stub(Duration::from_secs(20), |log| {
            log.iter().filter(|e| e["type"] == link::T_SESSIONS).count() == 2
        });
        assert!(gw.alive(), "the same process continues");
        assert!(install.program() == b);
        let hello = &gw.frames(link::T_HELLO)[1]["json"];
        assert_eq!(hello["takesUpdates"], true);
        assert_eq!(hello["gateway"], good);
        let starts = gw.starts();
        assert_eq!(starts[0]["fds"], starts[1]["fds"], "Node inherits the same");
        gw.logged("works and stays", 1);
        assert_eq!(install.record()["floor"], 7);
        assert!(
            !install
                .dir
                .join("gateway/bin/f10-gateway.previous")
                .exists()
        );

        install.live(&gw);
        let mut client = device.connect(&install.stub);
        let rpc = client.rpc;
        assert!(echo(&mut client, rpc, "still paired"));
        let status = status_json(&gw);
        assert_eq!(status["gatewayVersion"], good);
        assert_eq!(status["warnings"], json!([]));

        let answered = gw.frames(link::T_STAGE_RESULT).len();
        let mut ask = |version: &str, n| stage(&gw, &mut client, version, answered + n);
        assert_eq!(ask(&good, 1), json!({"version": good, "result": "current"}));
        let replay = install.publish(3, &a);
        assert_eq!(ask(&replay, 2)["reason"], "not_newer");
        assert_eq!(status_json(&gw)["warnings"], json!([]), "a normal answer");
        let tampered = install.publish(9, &a);
        let file = install.dir.join("runtime/versions").join(&tampered);
        fs::write(file.join("f10-gateway"), &b).unwrap();
        assert_eq!(ask(&tampered, 3)["reason"], "hash");
        assert_eq!(status_json(&gw)["warnings"], json!(["update_failed"]));
        assert!(install.program() == b);

        // Node can neither flood the gateway nor end the devices' connections with it.
        for _ in 0..500 {
            client.send(rpc, false, format!("cmd:stage {tampered}").as_bytes());
        }
        assert!(echo(&mut client, rpc, "still here"));
        gw.wait_stub(Duration::from_secs(20), |log| {
            log.iter()
                .filter(|e| e["type"] == link::T_STAGE_RESULT)
                .count()
                == answered + 503
        });
        let busy = |e: &&Value| e["json"]["reason"] == "busy";
        assert!(gw.frames(link::T_STAGE_RESULT).iter().filter(busy).count() >= 495);
        signal(&gw, libc::SIGTERM);
        assert!(gw.child.wait().unwrap().success());
    }

    #[test]
    fn a_release_that_never_works_is_taken_back() {
        let test = "update::signed::a_release_that_never_works_is_taken_back";
        let Some(ip) = common::remote_ip(test, true) else {
            return;
        };
        let (a, b) = (another("a"), another("b"));
        let install = Install::new("update_bad", &a);
        // Every later Node hangs before HELLO.
        let modes = "echo,silent,silent,echo";
        let mut gw = install.start(modes);
        let mut client = install.device(&gw, ip).connect(&install.stub);
        let bad = install.publish(7, &b);
        install_from(&gw, &mut client, &bad);
        for starts in 2..=3 {
            gw.wait_stub(Duration::from_secs(20), |log| {
                log.iter().filter(|e| e["ev"] == "start").count() == starts
            });
            assert!(install.program() == b);
            assert_eq!(install.record()["trial"]["starts"], starts - 1);
            // Killed, and started again as systemd does.
            gw.child.kill().unwrap();
            gw.child.wait().unwrap();
            gw = install.start(modes);
        }
        gw.logged("going back to the previous one", 1);
        install.live(&gw);
        assert!(gw.alive());
        assert!(install.program() == a);
        assert_eq!(install.record()["failed"]["seq"], 7);
        assert_eq!(status_json(&gw)["warnings"], json!(["update_failed"]));
    }

    /// The new gateway reads the state from disk, where the device would still be allowed.
    #[test]
    fn an_update_never_brings_a_revoked_device_back() {
        let test = "update::signed::an_update_never_brings_a_revoked_device_back";
        let Some(ip) = common::remote_ip(test, true) else {
            return;
        };
        let install = Install::new("update_revoke", &another("a"));
        let gw = install.start("saves,echo");
        let mut client = install.device(&gw, ip).connect(&install.stub);
        let session = gw.state()["devices"][0]["sessionId"]
            .as_str()
            .unwrap()
            .to_owned();
        let good = install.publish(7, &another("b"));
        install_from(&gw, &mut client, &good);
        gw.logged("saving VMs", 1);
        // As a full disk would.
        let block = install.dir.join("gateway/gateway.json.tmp");
        fs::create_dir(&block).unwrap();
        assert!(!cli(&gw, &["revoke", &session], None).0);
        let node = gw.starts()[0]["pid"].as_i64().unwrap() as libc::pid_t;
        // SAFETY: the stub Node, still stopping.
        unsafe { libc::kill(node, libc::SIGKILL) };
        gw.wait_stub(Duration::from_secs(20), |log| {
            log.iter().filter(|e| e["type"] == link::T_SESSIONS).count() == 2
        });
        assert!(install.program() == another("a"));
        assert_eq!(
            status_json(&gw)["warnings"],
            json!(["state_unsaved", "update_failed"])
        );
        fs::remove_dir(&block).unwrap();
        gw.logged("the state is saved again", 1);
        assert!(!gw.state()["devices"][0]["revokedAt"].is_null());
        install.live(&gw);
    }

    #[test]
    fn a_stop_signal_wins_over_a_new_program() {
        let test = "update::signed::a_stop_signal_wins_over_a_new_program";
        let Some(ip) = common::remote_ip(test, true) else {
            return;
        };
        let install = Install::new("update_stop", &another("a"));
        let mut gw = install.start("saves,echo");
        let mut client = install.device(&gw, ip).connect(&install.stub);
        let good = install.publish(7, &another("b"));
        install_from(&gw, &mut client, &good);
        // This Node takes long to stop: a signal now is about the gateway, not the update.
        gw.logged("saving VMs", 1);
        signal(&gw, libc::SIGTERM);
        std::thread::sleep(Duration::from_millis(1100));
        signal(&gw, libc::SIGTERM);
        assert!(gw.child.wait().unwrap().success());
        assert!(!gw.log().contains("continuing as"));
        assert!(
            install.program() == another("a"),
            "nothing was installed yet"
        );
    }
}

/// Without a release key (every build until release-keys.txt lists one), or where something else
/// updates the gateway, a genuine release changes nothing and Node hears that it needn't try.
#[test]
fn installs_that_take_no_update() {
    let Some(ip) = common::remote_ip("update::installs_that_take_no_update", true) else {
        return;
    };
    let install = Install::new("update_refused", &another("a"));
    let archive = release::TrustRoot::compiled_in().is_empty();
    if !archive {
        fs::remove_dir_all(install.dir.join("gateway/bin")).unwrap();
    }
    let gw = install.start("echo");
    let mut client = install.device(&gw, ip).connect(&install.stub);
    assert_eq!(
        gw.frames(link::T_HELLO)[0]["json"]["takesUpdates"],
        Value::Null
    );
    let version = install.publish(7, &another("b"));
    let reason = if archive { "no_key" } else { "not_covered" };
    let answer = stage(&gw, &mut client, &version, 1);
    assert_eq!(
        answer,
        json!({"version": version, "result": "refused", "reason": reason})
    );
    let status = status_json(&gw);
    assert_eq!(status["warnings"], json!([]));
    let version = status["gatewayVersion"].as_str().unwrap();
    assert!(version.starts_with("build-"), "{version}");
    assert!(!gw.log().contains("updat"), "{}", gw.log());
    assert!(!install.dir.join("gateway/update.json").exists());
}
