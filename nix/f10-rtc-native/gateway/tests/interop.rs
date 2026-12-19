//! A str0m offerer (the phone's config: DTLS 1.3, actpass) opens `rpc` on a gateway peer in both
//! session kinds, and the gateway's channels carry data both ways with credits. Plus an ignored
//! interop test against a real browser (a non-dimpl DTLS 1.3 stack, review s1 finding 6).

mod common;

use common::*;
use f10_gateway::peers::{Chan, PeerEvent, Reach};

fn opens_rpc(reach: Reach, test: &str) {
    let Some(ip) = client_ip(reach, test) else {
        return;
    };
    let (mut gw, mut client, open) = connect(ClientOpts::new(ip), options(reach));
    assert!(
        open,
        "rpc never opened: {:?} / {:?}",
        gw.events, client.events
    );
    assert!(
        client
            .events
            .contains(&CEv::Connected("Some(DTLS1_3)".into())),
        "{:?}",
        client.events
    );
    assert!(gw.ice_connected());

    let rpc = client.rpc;
    assert!(client.send(rpc, true, b"ping"));
    assert!(client.send(rpc, false, b"text"));
    let http = client.open("http", "", true);
    let auth = client.open("f10-auth", "", true);
    assert!(pump(&mut gw, &mut client, WINDOW, |g, _| g.opened().len() == 3));
    assert!(client.send(http, true, b"GET"));
    assert!(client.send(auth, true, b"{}"));
    assert!(pump(&mut gw, &mut client, WINDOW, |_, c| {
        c.received(rpc).len() == 2 && c.received(http).len() == 1 && c.received(auth).len() == 1
    }));
    assert_eq!(gw.opened(), [Chan::Rpc, Chan::Http, Chan::Auth]);
    assert_eq!(gw.messages(Chan::Rpc), [b"ping".to_vec(), b"text".to_vec()]);
    assert!(gw.events.contains(&PeerEvent::Message {
        chan: Chan::Rpc,
        binary: false,
        data: b"text".to_vec()
    }));
    assert_eq!(client.received(rpc), [b"ping".to_vec(), b"text".to_vec()]);

    // Every echoed byte is credited once it leaves str0m's buffer.
    let credited: u64 = gw
        .events
        .iter()
        .filter_map(|e| match e {
            PeerEvent::Credit {
                chan: Chan::Rpc,
                bytes,
            } => Some(*bytes),
            _ => None,
        })
        .sum();
    assert_eq!(credited, 8);
    assert_eq!(gw.ended(), None);
}

#[test]
fn local_session_opens_rpc() {
    opens_rpc(Reach::Local, "local_session_opens_rpc");
}

#[test]
fn remote_session_opens_rpc() {
    opens_rpc(Reach::Remote, "remote_session_opens_rpc");
}

/// Headless Chromium or Firefox offers `rpc` to a local-session gateway peer over loopback, as the
/// desktop window will: DTLS 1.3 with a BoringSSL or NSS client.
///
/// Run: `cargo test -p f10-gateway --test interop -- --ignored browser`, with
/// `F10_TEST_BROWSER=/usr/bin/chromium-browser` (default) or `F10_TEST_BROWSER=/usr/bin/firefox`.
/// `F10_TEST_SESSION=local|remote` picks the session (default: local for Chromium, which gets
/// the desktop's loopback switches; remote over the LAN address for Firefox).
/// The profile lives under cargo's target tmp dir; the browser is stopped by its captured PID.
#[test]
#[ignore = "needs a local Chromium or Firefox"]
fn browser_dtls13_interop() {
    browser::run();
}

mod browser {
    use std::io::{BufRead, BufReader, Read, Write};
    use std::net::{TcpListener, TcpStream};
    use std::os::fd::AsRawFd;
    use std::process::{Command, Stdio};
    use std::time::{Duration, Instant};

    use f10_gateway::peers::{Chan, Peer, PeerEvent, Reach};
    use f10_rtc_core::net::sys;

    const PAGE: &str = r#"<!doctype html><meta charset=utf-8><title>gw</title><script>
(async () => {
  const report = async (pc, body) => {
    try { (await pc.getStats()).forEach((r) => { if (r.type === 'transport') body.tlsVersion = r.tlsVersion; }); } catch (e) {}
    body.ua = navigator.userAgent;
    await fetch('/result', { method: 'POST', body: JSON.stringify(body) });
  };
  const pc = new RTCPeerConnection();
  const dc = pc.createDataChannel('rpc');
  const timer = setTimeout(() => report(pc, { ok: false, reason: 'timeout', state: pc.connectionState }), 15000);
  dc.onopen = () => dc.send('ping');
  dc.onmessage = (m) => { clearTimeout(timer); report(pc, { ok: m.data === 'ping' }); };
  await pc.setLocalDescription();
  await new Promise((r) => { pc.onicegatheringstatechange = () => pc.iceGatheringState === 'complete' && r(); setTimeout(r, 2000); });
  const res = await fetch('/offer', { method: 'POST', body: pc.localDescription.sdp });
  if (!res.ok) return report(pc, { ok: false, reason: await res.text() });
  await pc.setRemoteDescription({ type: 'answer', sdp: await res.text() });
})();
</script>"#;

    fn request(stream: &mut TcpStream) -> (String, String) {
        let mut r = BufReader::new(stream.try_clone().unwrap());
        let mut line = String::new();
        r.read_line(&mut line).unwrap();
        let mut len = 0;
        loop {
            let mut h = String::new();
            if r.read_line(&mut h).unwrap() == 0 || h.trim().is_empty() {
                break;
            }
            if let Some(v) = h.to_ascii_lowercase().strip_prefix("content-length:") {
                len = v.trim().parse().unwrap();
            }
        }
        let mut body = vec![0; len];
        r.read_exact(&mut body).unwrap();
        let path = line.split_whitespace().nth(1).unwrap_or("/").to_owned();
        (path, String::from_utf8_lossy(&body).into_owned())
    }

    fn respond(stream: &mut TcpStream, code: &str, body: &str) {
        let _ = write!(
            stream,
            "HTTP/1.1 {code}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
    }

    pub fn run() {
        let browser =
            std::env::var("F10_TEST_BROWSER").unwrap_or("/usr/bin/chromium-browser".into());
        let firefox = browser.contains("firefox");
        // Firefox gathers no loopback candidate, so it dials a remote session on the LAN address.
        let session = std::env::var("F10_TEST_SESSION")
            .unwrap_or(if firefox { "remote" } else { "local" }.into());
        let reach = if session == "remote" {
            Reach::Remote
        } else {
            Reach::Local
        };
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let url = format!("http://{}/", listener.local_addr().unwrap());
        let profile = std::path::Path::new(env!("CARGO_TARGET_TMPDIR"))
            .join(format!("browser-profile-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&profile);
        std::fs::create_dir_all(&profile).unwrap();
        let mut cmd = Command::new(&browser);
        if firefox {
            // Plain host candidates: the gateway drops mDNS names.
            std::fs::write(
                profile.join("user.js"),
                "user_pref(\"media.peerconnection.ice.obfuscate_host_addresses\", false);\n",
            )
            .unwrap();
            cmd.args(["--headless", "--no-remote", "--profile"])
                .arg(&profile);
        } else {
            cmd.args([
                "--headless=new",
                "--allow-loopback-in-peer-connection",
                "--disable-features=WebRtcHideLocalIpsWithMdns",
                "--no-first-run",
            ])
            .arg(format!("--user-data-dir={}", profile.display()));
        }
        let mut child = cmd
            .arg(&url)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("start the browser");

        let mut peer: Option<Peer> = None;
        let mut events = Vec::new();
        let mut result = None;
        let mut ready = Vec::new();
        let deadline = Instant::now() + Duration::from_secs(40);
        while result.is_none() && Instant::now() < deadline {
            if let Ok((mut s, _)) = listener.accept() {
                s.set_nonblocking(false).unwrap();
                let (path, body) = request(&mut s);
                if path == "/offer" {
                    match Peer::answer(&body, super::options(reach), Instant::now()) {
                        Ok(mut p) => {
                            let answer = loop {
                                if let Some(PeerEvent::Answer(a)) = p.poll_event() {
                                    break a;
                                }
                            };
                            respond(&mut s, "200 OK", &answer);
                            peer = Some(p);
                        }
                        Err(e) => respond(&mut s, "500 Refused", &format!("{e:?}")),
                    }
                } else if path == "/result" {
                    respond(&mut s, "200 OK", "");
                    result = Some(body);
                } else {
                    respond(&mut s, "200 OK", PAGE);
                }
            }
            let Some(p) = peer.as_mut() else {
                std::thread::sleep(Duration::from_millis(10));
                continue;
            };
            let fds = p.fds();
            let mut all = fds.clone();
            all.push(listener.as_raw_fd());
            sys::poll_readable(&all, &mut ready, Duration::from_millis(10)).unwrap();
            let now = Instant::now();
            for (fd, r) in fds.iter().zip(&ready) {
                if *r {
                    p.readable(*fd, now);
                }
            }
            if p.next_wake().is_some_and(|w| now >= w) {
                p.timeout(now);
            }
            while let Some(e) = p.poll_event() {
                if let PeerEvent::Message { chan, binary, data } = &e {
                    let _ = p.send(*chan, *binary, data, now);
                }
                events.push(e);
            }
        }
        let _ = child.kill();
        let _ = child.wait();
        let _ = std::fs::remove_dir_all(&profile);
        let result = result.expect("no result from the page");
        eprintln!("browser result ({session} session): {result}");
        assert!(result.contains("\"ok\":true"), "{result} / {events:?}");
        assert!(events.contains(&PeerEvent::ChannelOpen(Chan::Rpc)));
        // Chromium reports the version; Firefox's stats may leave it out.
        if result.contains("tlsVersion") {
            assert!(result.contains("\"tlsVersion\":\"FEFC\""), "{result}");
        }
    }
}
