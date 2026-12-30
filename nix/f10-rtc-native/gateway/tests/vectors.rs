//! Shared fixtures with protocol.ts (`packages/shared/src/rtc/gatewayFixtures.test.ts`): the
//! gateway opens TS-sealed offers (`signaling-ts.json`) and seals the answers TS opens
//! (`signaling-rust.json`, written with `F10_WRITE_GATEWAY_FIXTURES=1`, TS fixture first).

use f10_gateway::signaling::checks::{
    open_answer, open_offer, open_pair_offer, replacement_verifies, seal_answer,
};
use f10_gateway::signaling::frames::{Reason, decode_body, encode_body};
use f10_gateway::signaling::keys::{EnvironmentKeys, PrivateKeyJwks};
use f10_gateway::signaling::pairing_link::{
    LinkFragment, StunProblem, compress_point, format_link, is_host_port, normalize_service_url,
    stun_url_problem,
};
use f10_gateway::signaling::payload::{
    AnswerPayload, MessageType, PreviousPairing, ServerInfo, device_label,
};
use f10_gateway::signaling::replay::ReplayWindow;
use f10_rtc_crypto::pairing_psk;
use serde_json::{Value, json};

const SDP: &str = "v=0\r\no=- 1 1 IN IP4 0.0.0.0\r\ns=-\r\nt=0 0\r\n";

fn fixture_path(name: &str) -> String {
    format!("{}/tests/fixtures/{name}", env!("CARGO_MANIFEST_DIR"))
}

fn read(name: &str) -> Value {
    serde_json::from_str(&std::fs::read_to_string(fixture_path(name)).expect("fixture"))
        .expect("json")
}

fn keys(value: &Value) -> EnvironmentKeys {
    let jwks: PrivateKeyJwks = serde_json::from_value(value.clone()).expect("jwks");
    EnvironmentKeys::from_jwks(&jwks).expect("keys")
}

fn frame(value: &Value) -> Vec<u8> {
    decode_body(value.as_str().expect("body")).expect("base64url body")
}

struct Ts {
    env: String,
    now: u64,
    code: String,
    environment: EnvironmentKeys,
    client: EnvironmentKeys,
    json: Value,
}

fn ts() -> Ts {
    let json = read("signaling-ts.json");
    Ts {
        env: json["env"].as_str().unwrap().to_owned(),
        now: json["now"].as_u64().unwrap(),
        code: json["code"].as_str().unwrap().to_owned(),
        environment: keys(&json["keys"]["environment"]),
        client: keys(&json["keys"]["client"]),
        json,
    }
}

#[test]
fn opens_ts_sealed_pair_offer_and_offer() {
    let ts = ts();
    let psk = pairing_psk(&ts.code);
    let pair_offer = frame(&ts.json["frames"]["pairOffer"]);
    let offer =
        open_pair_offer(&pair_offer, &ts.env, &ts.environment, &psk, ts.now).expect("pair-offer");
    assert_eq!(offer.keys.as_ref(), Some(&ts.client.public));
    assert_eq!(offer.kid, ts.client.kid);
    assert_eq!(offer.label.as_deref(), Some("Pixel 9"));
    assert_eq!(offer.query, "orchestrationProtocol=3&clientSurface=web");
    let old = keys(&ts.json["previousClient"]);
    let prev: PreviousPairing = serde_json::from_value(offer.prev.unwrap()).expect("prev");
    assert_eq!(prev.kid, old.kid);
    assert!(replacement_verifies(
        &prev,
        &ts.env,
        &ts.environment.kid,
        &ts.client.kid,
        &old.public
    ));

    let reconnect = frame(&ts.json["frames"]["offer"]);
    let opened = open_offer(
        &reconnect,
        &ts.env,
        &ts.environment,
        &ts.client.public,
        ts.now,
    )
    .expect("offer");
    assert_eq!(opened.kid, ts.client.kid);
    assert_eq!(opened.sdp, SDP);

    // Every spec check, on the TS frames.
    let other = EnvironmentKeys::generate().unwrap();
    let wrong_code = pairing_psk("23456789ABCE");
    assert_eq!(
        open_pair_offer(&pair_offer, &ts.env, &ts.environment, &wrong_code, ts.now).err(),
        Some(Reason::Unopened)
    );
    assert_eq!(
        open_pair_offer(&pair_offer, "another-env", &ts.environment, &psk, ts.now).err(),
        Some(Reason::Unopened)
    );
    assert_eq!(
        open_pair_offer(&pair_offer, &ts.env, &other, &psk, ts.now).err(),
        Some(Reason::Unopened)
    );
    assert_eq!(
        open_pair_offer(&pair_offer, &ts.env, &ts.environment, &psk, ts.now + 60_001).err(),
        Some(Reason::Stale)
    );
    assert_eq!(
        open_pair_offer(&pair_offer, &ts.env, &ts.environment, &psk, ts.now - 60_001).err(),
        Some(Reason::Stale)
    );
    // Offer opened as the other type or direction-mismatched: the info binds both.
    assert_eq!(
        open_offer(
            &pair_offer,
            &ts.env,
            &ts.environment,
            &ts.client.public,
            ts.now
        )
        .err(),
        Some(Reason::Unopened)
    );
    assert_eq!(
        open_pair_offer(&reconnect, &ts.env, &ts.environment, &psk, ts.now).err(),
        Some(Reason::Unopened)
    );
    assert_eq!(
        open_offer(&reconnect, &ts.env, &ts.environment, &other.public, ts.now).err(),
        Some(Reason::Signature)
    );
    let mut tampered = reconnect.clone();
    *tampered.last_mut().unwrap() ^= 1;
    assert_eq!(
        open_offer(
            &tampered,
            &ts.env,
            &ts.environment,
            &ts.client.public,
            ts.now
        )
        .err(),
        Some(Reason::Unopened)
    );

    // Replays are refused; a full window refuses instead of evicting.
    let mut window = ReplayWindow::default();
    window
        .accept(&opened.kid, &opened.nonce, opened.iat, ts.now)
        .unwrap();
    assert_eq!(
        window.accept(&opened.kid, &opened.nonce, opened.iat, ts.now),
        Err(Reason::Replay)
    );
    let mut full = ReplayWindow::new(1, 64);
    full.accept("someone", "n", ts.now, ts.now).unwrap();
    assert_eq!(
        full.accept(&offer.kid, &offer.nonce, offer.iat, ts.now),
        Err(Reason::ReplayWindowFull)
    );
}

#[test]
fn formats_the_same_link_as_ts() {
    let ts = ts();
    let link = &ts.json["link"];
    let fragment: LinkFragment = serde_json::from_value(link["fragment"].clone()).unwrap();
    assert_eq!(
        fragment.sig,
        compress_point(&ts.environment.sig_public).unwrap()
    );
    assert_eq!(
        fragment.kem,
        compress_point(&ts.environment.kem_public).unwrap()
    );
    assert_eq!(
        format_link(link["webAppUrl"].as_str().unwrap(), &fragment).as_deref(),
        link["url"].as_str()
    );
}

const LABELS: &[&str] = &[
    "Pixel 9",
    "  padded\u{A0}",
    "\u{3000}ideographic space\u{FEFF}",
    "tab\tinside",
    "line\nbreak",
    "nel\u{85}",
    "soft\u{AD}hyphen",
    "arabic\u{600}",
    "arabic\u{605}",
    "\u{61C}",
    "\u{6DD}x",
    "\u{70F}x",
    "\u{890}x",
    "\u{8E2}x",
    "mongolian\u{180E}",
    "zero\u{200B}width",
    "rlm\u{200F}",
    "bidi\u{202A}",
    "bidi\u{202E}",
    "word\u{2060}joiner",
    "\u{2064}x",
    "\u{2066}x",
    "\u{206F}x",
    "bom\u{FEFF}inside",
    "\u{FFF9}x",
    "\u{FFFB}x",
    "\u{110BD}x",
    "\u{110CD}x",
    "\u{13430}x",
    "\u{1343F}x",
    "\u{1BCA0}x",
    "\u{1BCA3}x",
    "\u{1D173}x",
    "\u{1D17A}x",
    "tag\u{E0001}",
    "tag\u{E0020}",
    "tag\u{E007F}",
    "\u{E0080}variation",
    "👩\u{200D}💻",
    "👩💻 split",
    "Žluťoučký kůň",
    "",
    "   ",
    "\u{2028}",
];

const SERVICE_URLS: &[&str] = &[
    "https://ntfy.example.org",
    "https://NTFY.Example.org:443/a/",
    "https://ntfy.example.org:8443/x/y",
    "https://ntfy.example.org/a%20b",
    "http://localhost:8080",
    "http://127.0.0.1",
    "http://127.10.0.1:1/",
    "http://[::1]:3000/x",
    "HTTP://LOCALHOST",
    "http://example.org",
    "https://user@example.org",
    "https://example.org/?q",
    "https://example.org/#f",
    "https://example.org/a/../b",
    "https://example.org:0443",
    "https://127.1",
    "https://[2001:db8::1]/",
    "https://xn--bcher-kva.example",
    "https://bücher.example",
    "ftp://example.org",
    "https://example.org:65536",
    "https://example.org:443",
];

const STUN_URLS: &[&str] = &[
    "stun:stun.f10code.app:443",
    "stun:stun.example.org",
    "stun:192.0.2.1:3478",
    "stun:[2001:db8::1]:3478",
    "stun:[2001:db8::1]",
    "stun:127.0.0.1",
    "stun:localhost",
    "stun:a.localhost",
    "stun:0.0.0.0",
    "stun:[::1]",
    "stun:[::]",
    "stun:[::ffff:127.0.0.1]",
    "stun:[::ffff:0.0.0.0]",
    "stun:010.0.0.1",
    "stun:256.0.0.1",
    "stun:10.1",
    "stun:0x7f000001",
    "stun:host:0",
    "stun:host:65536",
    "stun:host:01",
    "stuns:host",
    "stun:user@host",
    "stun:host?transport=udp",
    "stun:[fe80::1%eth0]",
    "stun:-bad.example",
    "stun:",
    "turn:host",
];

const HOST_PORTS: &[&str] = &[
    "127.0.0.1:8787",
    "[::1]:8787",
    "0.0.0.0:80",
    "hooks.example.org:443",
    "127.0.0.1",
    "127.0.0.1:0",
    "127.0.0.1:65536",
    "[::1]",
    ":8080",
    "host:08",
    "a b:80",
];

fn stun_problem(input: &str) -> Value {
    match stun_url_problem(input) {
        None => Value::Null,
        Some(StunProblem::Format) => json!("format"),
        Some(StunProblem::Local) => json!("local"),
    }
}

/// Seals the gateway's answers for TS; also checks a committed fixture still opens in Rust.
#[test]
fn rust_fixture() {
    let path = fixture_path("signaling-rust.json");
    if std::env::var("F10_WRITE_GATEWAY_FIXTURES").as_deref() != Ok("1") {
        let fixture = read("signaling-rust.json");
        let env = fixture["env"].as_str().unwrap();
        let now = fixture["now"].as_u64().unwrap();
        let environment = keys(&fixture["keys"]["environment"]);
        let client = keys(&fixture["keys"]["client"]);
        let psk = pairing_psk(fixture["code"].as_str().unwrap());
        let pair = open_answer(
            &frame(&fixture["frames"]["pairAnswer"]),
            env,
            MessageType::PairAnswer,
            &client.kem,
            &environment.public,
            Some(&psk),
            now,
        );
        assert_eq!(pair.unwrap().name.as_deref(), Some("Žluťoučký server"));
        let revoked = open_answer(
            &frame(&fixture["frames"]["revoked"]),
            env,
            MessageType::Answer,
            &client.kem,
            &environment.public,
            None,
            now,
        );
        assert_eq!(revoked.unwrap().error.as_deref(), Some("revoked"));
        return;
    }
    let ts = ts();
    let psk = pairing_psk(&ts.code);
    let offer = open_pair_offer(
        &frame(&ts.json["frames"]["pairOffer"]),
        &ts.env,
        &ts.environment,
        &psk,
        ts.now,
    )
    .unwrap();
    let base = AnswerPayload {
        v: 1,
        typ: "pair-answer".into(),
        env: ts.env.clone(),
        kid: ts.environment.kid.clone(),
        iat: ts.now,
        nonce: "R_wg58fhOhP7_iJjkdXT6g".into(),
        re: offer.nonce.clone(),
        srv: ServerInfo {
            op: 3,
            sv: "0.6.0".into(),
        },
        sdp: SDP.into(),
        stun: Some("stun:stun.example.org:3478".into()),
        keys: Some(ts.environment.public.clone()),
        mb: Some("f10-in-test-AbCdEfGhIjKlMnOpQrStUv".into()),
        name: Some("Žluťoučký server".into()),
        error: None,
    };
    let refusal = |typ: &str, error: &str| AnswerPayload {
        typ: typ.into(),
        nonce: "SR_wg58fhOhP7_iJjkdXT6".into(),
        sdp: String::new(),
        stun: None,
        keys: None,
        mb: None,
        name: None,
        error: Some(error.into()),
        ..base.clone()
    };
    let answer = AnswerPayload {
        typ: "answer".into(),
        keys: None,
        mb: None,
        name: None,
        stun: None,
        ..base.clone()
    };
    let seal = |payload: &AnswerPayload, pairing: bool| {
        let frame = seal_answer(
            payload,
            &ts.environment,
            &ts.client.public,
            pairing.then_some(&psk),
        )
        .unwrap();
        encode_body(&frame).unwrap()
    };
    let fragment = LinkFragment {
        token: ts.code.clone(),
        env: ts.env.clone(),
        sig: compress_point(&ts.environment.sig_public).unwrap(),
        kem: compress_point(&ts.environment.kem_public).unwrap(),
        nt: normalize_service_url("https://ntfy.example.org").unwrap(),
        mb: "f10-in-test-AbCdEfGhIjKlMnOpQrStUv".into(),
        g: None,
    };
    let mut guest = fragment.clone();
    guest.g = Some("q83vEjRWeJASNFZ4kBI0Vg".into());
    let web_app_url = normalize_service_url("https://Example.org:443/f10").unwrap();
    let fixture = json!({
        "about": "Written by gateway/tests/vectors.rs (F10_WRITE_GATEWAY_FIXTURES=1); read by packages/shared/src/rtc/gatewayFixtures.test.ts.",
        "env": ts.env,
        "now": ts.now,
        "code": ts.code,
        "keys": ts.json["keys"],
        "offerNonce": offer.nonce,
        "frames": {
            "pairAnswer": seal(&base, true),
            "pairRefusal": seal(&refusal("pair-answer", "orchestration_protocol_incompatible"), true),
            "answer": seal(&answer, false),
            "revoked": seal(&refusal("answer", "revoked"), false),
        },
        "link": {
            "webAppUrl": web_app_url,
            "fragment": fragment,
            "url": format_link(&web_app_url, &fragment).unwrap(),
        },
        "guestLink": {
            "shareId": guest.g,
            "url": format_link(&web_app_url, &guest).unwrap(),
        },
        "labels": LABELS.iter().map(|input| json!({ "input": input, "label": device_label(input) })).collect::<Vec<_>>(),
        "serviceUrls": SERVICE_URLS.iter().map(|input| json!({ "input": input, "href": normalize_service_url(input) })).collect::<Vec<_>>(),
        "stunUrls": STUN_URLS.iter().map(|input| json!({ "input": input, "problem": stun_problem(input) })).collect::<Vec<_>>(),
        "hostPorts": HOST_PORTS.iter().map(|input| json!({ "input": input, "ok": is_host_port(input) })).collect::<Vec<_>>(),
    });
    std::fs::write(
        &path,
        format!("{}\n", serde_json::to_string_pretty(&fixture).unwrap()),
    )
    .unwrap();
}
