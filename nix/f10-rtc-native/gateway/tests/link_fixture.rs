//! The link codec against the golden frames Node's codec also tests (`fixtures/link-frames.json`,
//! design §5.2): every gateway frame encodes to its bytes, every Node frame decodes to its JSON,
//! and every `invalid_n2g` vector gets the outcome it names.

use f10_gateway::run::link::{
    FromNode, GatewayHello, GuestEntry, Identity, LinkState, Open, Reader, SessionEntry, Status,
    T_CLOSE, T_CREDIT, T_DATA_BIN, T_DATA_TEXT, T_GUESTS, T_HELLO, T_NARROWED, T_OPEN,
    T_REVOKE_GUEST, T_REVOKE_GUEST_LINK, T_REVOKED, T_SESSION, T_SESSIONS, T_STAGE_RESULT,
    T_STATUS, ToNode,
};
use serde_json::{Value, json};

fn fixture() -> Value {
    serde_json::from_str(include_str!("fixtures/link-frames.json")).unwrap()
}

fn hex(value: &Value) -> Vec<u8> {
    let text = value.as_str().unwrap();
    (0..text.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&text[i..i + 2], 16).unwrap())
        .collect()
}

fn frame_bytes(case: &Value) -> Vec<u8> {
    let mut bytes = hex(&case["bytes"]);
    if let Some(zeros) = case.get("zeroPayload").and_then(Value::as_u64) {
        bytes.extend(std::iter::repeat_n(0, zeros as usize));
    }
    bytes
}

fn from<T: serde::de::DeserializeOwned>(value: &Value) -> T {
    serde_json::from_value(value.clone()).unwrap()
}

fn gateway_frame(case: &Value) -> ToNode {
    let chan = case["chan"].as_u64().unwrap() as u32;
    let json = &case["json"];
    match case["type"].as_u64().unwrap() as u8 {
        T_HELLO => ToNode::Hello(from::<GatewayHello>(json)),
        T_OPEN => ToNode::Open {
            chan,
            open: from::<Open>(json),
        },
        T_DATA_TEXT => ToNode::Data {
            chan,
            binary: false,
            data: case["text"].as_str().unwrap().as_bytes().to_vec(),
        },
        T_DATA_BIN => ToNode::Data {
            chan,
            binary: true,
            data: hex(&case["hex"]),
        },
        T_CLOSE if chan == 0 => ToNode::ClosePeer {
            peer: json["peer"].as_u64().unwrap() as u32,
            reason: json["reason"].as_str().map(str::to_owned),
        },
        T_CLOSE => ToNode::Close {
            chan,
            reason: json["reason"].as_str().map(str::to_owned),
        },
        T_CREDIT => ToNode::Credit {
            chan,
            bytes: case["u32"].as_u64().unwrap() as u32,
        },
        T_SESSIONS => ToNode::Sessions(from::<Vec<SessionEntry>>(&json["sessions"])),
        T_GUESTS => ToNode::Guests(from::<Vec<GuestEntry>>(&json["guests"])),
        T_SESSION => ToNode::Session(from::<Identity>(json)),
        T_REVOKED => ToNode::Revoked {
            session_id: json["sessionId"].as_str().unwrap().into(),
        },
        T_STATUS => ToNode::Status(from::<Status>(json)),
        T_NARROWED => ToNode::Narrowed {
            saved: json["saved"].as_bool().unwrap(),
        },
        T_STAGE_RESULT => ToNode::StageResult {
            version: json["version"].as_str().unwrap().into(),
            outcome: from(json),
        },
        other => panic!("unknown gateway frame type {other}"),
    }
}

/// Feeds `bytes` to a link in `state`: every frame it yields, or the fault.
fn receive(state: &mut LinkState, bytes: &[u8]) -> Result<Vec<FromNode>, String> {
    let mut reader = Reader::default();
    reader.push(bytes);
    let mut out = Vec::new();
    loop {
        match reader.next_frame() {
            Ok(Some(raw)) => match state.receive(raw) {
                Ok(frame) => out.extend(frame),
                Err(fault) => return Err(fault.to_string()),
            },
            Ok(None) => break,
            Err(fault) => return Err(fault.to_string()),
        }
    }
    if reader.pending() > 0 {
        return Err(format!("{} bytes left over", reader.pending()));
    }
    Ok(out)
}

fn greeted() -> LinkState {
    let mut state = LinkState::default();
    let hello = receive(&mut state, &hex(&fixture()["nodeHello"])).unwrap();
    assert!(matches!(&hello[..], [FromNode::Hello(h)] if h.compatible));
    state
}

#[test]
fn gateway_frames_encode_to_the_golden_bytes() {
    let fixture = fixture();
    let mut count = 0;
    for case in fixture["frames"].as_array().unwrap() {
        if case["dir"] != "g2n" {
            continue;
        }
        let encoded = gateway_frame(case).encode();
        assert_eq!(
            encoded,
            frame_bytes(case),
            "{}: {}",
            case["name"],
            String::from_utf8_lossy(&encoded)
        );
        count += 1;
    }
    assert!(count >= 14, "{count} gateway frames");
}

#[test]
fn node_frames_decode_to_their_json() {
    let fixture = fixture();
    let mut state = LinkState::default();
    let mut issued = 0;
    for case in fixture["frames"].as_array().unwrap() {
        if case["dir"] != "n2g" {
            continue;
        }
        // DATA and CLOSE name chans the gateway issued before they arrive.
        let wanted = case["chan"].as_u64().unwrap() as u32;
        while issued < wanted {
            issued = state.issue();
        }
        let frames = receive(&mut state, &frame_bytes(case))
            .unwrap_or_else(|fault| panic!("{}: {fault}", case["name"]));
        let [frame] = &frames[..] else {
            panic!("{}: {frames:?}", case["name"]);
        };
        let json = &case["json"];
        let chan = case["chan"].as_u64().unwrap() as u32;
        match frame {
            FromNode::Hello(hello) => {
                assert_eq!(json!(hello.proto), json["proto"]);
                assert_eq!(hello.server, json["server"]);
                assert_eq!(hello.op, json["op"].as_i64().unwrap());
                assert_eq!(hello.environment_id, json["environmentId"]);
                assert_eq!(hello.name, json["name"]);
                assert!(hello.compatible);
            }
            FromNode::Info(info) => {
                assert_eq!(info.name.as_deref(), json["name"].as_str());
                assert_eq!(info.server.as_deref(), json["server"].as_str());
                assert_eq!(info.op, json["op"].as_i64());
                assert_eq!(info.saving, json["saving"] == true);
            }
            FromNode::Data {
                chan: c,
                binary,
                data,
            } => {
                assert_eq!(*c, chan);
                match case.get("text") {
                    Some(text) => {
                        assert!(!binary);
                        assert_eq!(data, text.as_str().unwrap().as_bytes());
                    }
                    None => {
                        assert!(binary);
                        assert_eq!(*data, hex(&case["hex"]));
                    }
                }
            }
            FromNode::Close { chan: c } => assert_eq!(*c, chan),
            FromNode::Revoke { session_id } => assert_eq!(session_id, &json["sessionId"]),
            FromNode::RevokeOthers { keep_session_id } => {
                assert_eq!(keep_session_id, &json["keepSessionId"])
            }
            FromNode::RevokeGuest { share_id } => {
                assert_eq!(case["type"], T_REVOKE_GUEST);
                assert_eq!(share_id, &json["shareId"]);
            }
            FromNode::RevokeGuestLink { share_id } => {
                assert_eq!(case["type"], T_REVOKE_GUEST_LINK);
                assert_eq!(share_id, &json["shareId"]);
            }
            FromNode::StageUpdate { version } => assert_eq!(version, &json["version"]),
        }
    }
}

#[test]
fn hostile_node_frames_get_the_outcome_they_name() {
    let fixture = fixture();
    let cases = fixture["invalid_n2g"].as_array().unwrap();
    assert!(cases.len() >= 21);
    for case in cases {
        let name = case["name"].as_str().unwrap();
        let mut state = if case["afterHello"] == true {
            greeted()
        } else {
            LinkState::default()
        };
        for chan in case["opened"].as_array().into_iter().flatten() {
            assert_eq!(u64::from(state.issue()), chan.as_u64().unwrap(), "{name}");
        }
        for chan in case["closed"].as_array().into_iter().flatten() {
            state.closed(chan.as_u64().unwrap() as u32);
        }
        let outcome = receive(&mut state, &frame_bytes(case));
        match case["expect"].as_str().unwrap() {
            "fault" => assert!(outcome.is_err(), "{name}: {outcome:?}"),
            "drop" => assert_eq!(outcome, Ok(Vec::new()), "{name}"),
            "apply" => {
                let frames = outcome.unwrap_or_else(|fault| panic!("{name}: {fault}"));
                match &frames[..] {
                    // Only the known fields: the extra scopes and expiry are nowhere.
                    [FromNode::Revoke { session_id }] => assert_eq!(session_id, "sess-phone"),
                    [FromNode::RevokeOthers { keep_session_id }] => {
                        assert_eq!(keep_session_id, "sess-phone")
                    }
                    [FromNode::RevokeGuest { share_id }] => {
                        assert_eq!(share_id, "q83vEjRWeJASNFZ4kBI0Vg")
                    }
                    [FromNode::StageUpdate { version }] => assert_eq!(version, "9.9.9"),
                    [FromNode::Info(info)] => assert_eq!(info.name.as_deref(), Some("Box")),
                    other => panic!("{name}: {other:?}"),
                }
            }
            "incompatible" => {
                let frames = outcome.unwrap_or_else(|fault| panic!("{name}: {fault}"));
                assert!(
                    matches!(&frames[..], [FromNode::Hello(h)] if !h.compatible),
                    "{name}: {frames:?}"
                );
                assert!(!state.ready(), "{name}: opens nothing");
            }
            other => panic!("{name}: unknown expectation {other}"),
        }
    }
}
