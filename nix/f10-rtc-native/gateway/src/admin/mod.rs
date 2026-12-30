//! Admin socket (design §7.1, DECISIONS-phase6 round 8): `pair`, `devices`, `revoke`, `config`,
//! `status` from a host terminal. A pathname Unix socket in the `0700` state dir; per connection
//! the admin token (a line), then one JSON request (a line, at most 16 KiB), one JSON response,
//! then close. Both ends check the other's `SO_PEERCRED` uid ([`server`], [`client`]).
//!
//! The token (DECISIONS-phase6 round 10) is what keeps Node out: the server fence's mount
//! namespace hides `<S>`, and Flatpak's Landlock read rules do at every ABI, but before ABI 9
//! Landlock can't stop a `connect()` to the socket (S14 review F1). Whoever can read `<S>` may
//! administer the gateway; nobody else can, whatever process tree it is in.
//!
//! The ops are pure functions over the store here; the run loop applies their outcomes (saves,
//! closes revoked sessions' peers, tells Node, resubscribes ntfy).

pub mod client;
pub mod server;

use std::path::{Path, PathBuf};

use serde_json::{Map, Value, json};

use crate::auth_ops::{self, AuthError, Ctx, ErrorCode, Outcome, Reply};
use crate::cli::json::StatusJson;
use crate::policy::Policy;
use crate::scopes;
use crate::store::{State, Subject};

/// Requests and responses at most this large.
pub const MAX_MESSAGE: usize = 16 * 1024;
/// The admin `pair` default (as `pairing.create`'s).
pub const DEFAULT_PAIR_TTL_SECONDS: u64 = auth_ops::DEFAULT_PAIRING_TTL_MINUTES * 60;
pub const MAX_PAIR_TTL_SECONDS: u64 = auth_ops::MAX_PAIRING_TTL_MINUTES * 60;

/// The admin socket inside the state dir.
pub fn socket_path(state: &Path) -> PathBuf {
    state.join(SOCKET_FILE)
}

/// Runs `open` with a path to the admin socket that fits a socket address, which holds 107 bytes:
/// a longer one goes through a descriptor of the state dir. Only `open` may use it.
fn with_socket_path<T>(
    state: &Path,
    open: impl FnOnce(&Path) -> std::io::Result<T>,
) -> std::io::Result<T> {
    use std::os::fd::AsRawFd as _;
    use std::os::unix::fs::OpenOptionsExt as _;

    let path = socket_path(state);
    if std::os::unix::net::SocketAddr::from_pathname(&path).is_ok() {
        return open(&path);
    }
    let dir = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_PATH | libc::O_DIRECTORY | libc::O_CLOEXEC)
        .open(state)?;
    open(
        &Path::new("/proc/self/fd")
            .join(dir.as_raw_fd().to_string())
            .join(SOCKET_FILE),
    )
}

pub const SOCKET_FILE: &str = "admin.sock";
/// The admin token, written fresh at every start.
pub const TOKEN_FILE: &str = "admin.token";
/// Random bytes in a token; the file holds them hex-encoded.
const TOKEN_BYTES: usize = 32;

/// `<S>/admin.token`: [`TOKEN_BYTES`] from the kernel's RNG, hex, `0600`. Written to a fresh
/// `O_EXCL|O_NOFOLLOW` file and renamed over the old one (a rename replaces a planted symlink,
/// never its target). The state lock is held, so nothing else of ours writes here.
pub fn write_token(state: &Path) -> std::io::Result<Vec<u8>> {
    use std::io::Write as _;
    use std::os::unix::fs::OpenOptionsExt;

    let mut raw = [0u8; TOKEN_BYTES];
    let mut filled = 0;
    while filled < raw.len() {
        // SAFETY: getrandom writes at most the rest of a live buffer.
        let n =
            unsafe { libc::getrandom(raw[filled..].as_mut_ptr().cast(), raw.len() - filled, 0) };
        if n < 0 {
            let error = std::io::Error::last_os_error();
            if error.kind() != std::io::ErrorKind::Interrupted {
                return Err(error);
            }
            continue;
        }
        filled += n as usize;
    }
    let token: Vec<u8> = raw
        .iter()
        .flat_map(|b| format!("{b:02x}").into_bytes())
        .collect();
    let temp = state.join(format!(".{TOKEN_FILE}.tmp"));
    let _ = std::fs::remove_file(&temp);
    let result = (|| {
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
            .open(&temp)?;
        file.write_all(&token)?;
        file.sync_all()?;
        std::fs::rename(&temp, state.join(TOKEN_FILE))
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&temp);
    }
    result.map(|()| token)
}

/// Reads `<S>/admin.token`: a regular file of ours, `0600` or tighter, never through a symlink.
pub fn read_token(state: &Path) -> std::io::Result<Vec<u8>> {
    use std::io::Read as _;
    use std::os::unix::fs::{MetadataExt, OpenOptionsExt};

    let path = state.join(TOKEN_FILE);
    let mut file = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC)
        .open(&path)?;
    let meta = file.metadata()?;
    if !meta.is_file()
        || meta.uid() != server::euid()
        || meta.mode() & 0o077 != 0
        || meta.len() != (TOKEN_BYTES * 2) as u64
    {
        return Err(std::io::Error::new(
            std::io::ErrorKind::PermissionDenied,
            format!("{} is not the gateway's token", path.display()),
        ));
    }
    let mut token = Vec::with_capacity(TOKEN_BYTES * 2);
    file.read_to_end(&mut token)?;
    Ok(token)
}

/// Compares in time that depends on the lengths only.
pub(crate) fn same_token(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let diff = a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y));
    std::hint::black_box(diff) == 0
}

/// `config set` keys (kebab-case, as typed in a terminal) → `RtcGatewaySettingsPatch` fields.
pub const CONFIG_KEYS: &[(&str, &str)] = &[
    ("remote-enabled", "remoteEnabled"),
    ("ntfy-url", "ntfyUrl"),
    ("ntfy-token", "ntfyToken"),
    ("topic-prefix", "topicPrefix"),
    ("web-app-url", "webAppUrl"),
    ("stun-url", "stunUrl"),
    ("hooks-listen", "hooksListen"),
    ("hooks-public-url", "hooksPublicUrl"),
];

/// What the run loop does after an op.
#[derive(Debug, PartialEq)]
pub struct AdminOutcome {
    /// `{ok: true, result}` or `{ok: false, error}`.
    pub response: Value,
    /// Persist the state, notify subscribers, resync ntfy.
    pub changed: bool,
    /// Device sessions revoked: close their peers, tell Node.
    pub revoked: Vec<String>,
    /// The answer promises something is on disk ([`not_saved`] otherwise).
    pub writes: bool,
    /// A pairing link this request made: withdrawn when it can't be saved.
    pub created_link: Option<String>,
}

/// The answer when the state could not be written.
pub fn not_saved(created_link: bool, error: &str) -> Value {
    let detail = if created_link {
        format!("the pairing link could not be saved, so it was not created: {error}")
    } else {
        format!(
            "this is in effect now, but could not be saved, so a restart may undo it: {error}. F10 \
             keeps trying; `f10-gateway status` warns until it is saved"
        )
    };
    let error = AuthError {
        code: ErrorCode::StateUnsaved,
        detail: Some(detail),
    };
    json!({ "ok": false, "error": error.to_json() })
}

impl AdminOutcome {
    fn ok(result: Value) -> Self {
        Self {
            response: json!({ "ok": true, "result": result }),
            changed: false,
            revoked: Vec::new(),
            writes: false,
            created_link: None,
        }
    }

    fn error(error: &AuthError) -> Self {
        Self {
            response: json!({ "ok": false, "error": error.to_json() }),
            changed: false,
            revoked: Vec::new(),
            writes: false,
            created_link: None,
        }
    }
}

fn invalid(detail: &str) -> AuthError {
    AuthError {
        code: ErrorCode::Invalid,
        detail: Some(detail.to_owned()),
    }
}

/// Runs one admin request. `state` is `None` until Node's first HELLO pins the environment.
pub fn dispatch(
    request: &Value,
    state: Option<&mut State>,
    policy: &Policy,
    now_ms: u64,
    connected: &dyn Fn(&str) -> bool,
    status: StatusJson,
) -> AdminOutcome {
    let Some(Value::String(op)) = request.get("op") else {
        return AdminOutcome::error(&invalid("op"));
    };
    if op == "status" {
        return AdminOutcome::ok(serde_json::to_value(status).unwrap_or(Value::Null));
    }
    let Some(state) = state else {
        return AdminOutcome::error(&AuthError {
            code: ErrorCode::Unavailable,
            detail: Some("F10 is still starting; try again in a moment".into()),
        });
    };
    let result = match op.as_str() {
        "pair" => pair(request, state, policy, now_ms),
        "devices" => Ok(AdminOutcome::ok(auth_ops::access_snapshot(
            &Ctx {
                state,
                policy,
                now_ms,
                connected,
                takes_guests: false,
            },
            None,
        ))),
        "revoke" => revoke(request, state, now_ms),
        "config.get" => Ok(AdminOutcome::ok(auth_ops::settings_json(state, now_ms))),
        "config.set" => config_set(request, state, policy, now_ms, connected),
        _ => Err(AuthError::new(ErrorCode::UnknownOp)),
    };
    result.unwrap_or_else(|error| AdminOutcome::error(&error))
}

/// `pair {ttlSeconds?, label?, scopes?}`: a `cli` link, all scopes by default.
fn pair(
    request: &Value,
    state: &mut State,
    policy: &Policy,
    now_ms: u64,
) -> Result<AdminOutcome, AuthError> {
    let label = match request.get("label") {
        None | Some(Value::Null) => None,
        Some(Value::String(label)) => Some(
            crate::signaling::payload::device_label(label).ok_or_else(|| {
                invalid("label: 1–80 characters, no control or format characters")
            })?,
        ),
        Some(_) => return Err(invalid("label")),
    };
    let scopes = match request.get("scopes") {
        None | Some(Value::Null) => scopes::all_grant_scopes(),
        Some(Value::Array(values)) => {
            let names = values
                .iter()
                .map(|v| v.as_str().map(str::to_owned))
                .collect::<Option<Vec<_>>>()
                .ok_or_else(|| invalid("scopes"))?;
            if names.is_empty() {
                return Err(invalid("scopes must not be empty"));
            }
            scopes::normalize(&names).ok_or_else(|| {
                invalid(&format!(
                    "unknown scope; known: {}",
                    scopes::GRANT_SCOPES.join(",")
                ))
            })?
        }
        Some(_) => return Err(invalid("scopes")),
    };
    let ttl_seconds = match request.get("ttlSeconds") {
        None | Some(Value::Null) => DEFAULT_PAIR_TTL_SECONDS,
        Some(value) => value
            .as_u64()
            .filter(|s| (1..=MAX_PAIR_TTL_SECONDS).contains(s))
            .ok_or_else(|| invalid("ttlSeconds: 1–604800"))?,
    };
    let created = auth_ops::create_pairing_link(
        state,
        policy,
        auth_ops::NewLink {
            subject: Subject::Cli,
            label,
            scopes,
            ttl_ms: ttl_seconds * 1000,
            created_by: "admin",
        },
        now_ms,
    )?;
    Ok(AdminOutcome {
        changed: true,
        writes: true,
        created_link: Some(created.link.id.clone()),
        ..AdminOutcome::ok(created.to_json())
    })
}

/// `revoke {id}`: a device session, a pairing link or a guest. Revoking a device again is fine: the first
/// time may not have been saved.
fn revoke(request: &Value, state: &mut State, now_ms: u64) -> Result<AdminOutcome, AuthError> {
    let id = request
        .get("id")
        .and_then(Value::as_str)
        .map(crate::signaling::payload::js_trim)
        .filter(|id| !id.is_empty())
        .ok_or_else(|| invalid("id"))?;
    let changed = state.revoke(id, now_ms);
    if changed || state.device(id).is_some_and(|d| d.revoked_at.is_some()) {
        return Ok(AdminOutcome {
            changed,
            writes: true,
            revoked: vec![id.to_owned()],
            ..AdminOutcome::ok(json!({ "revoked": "device" }))
        });
    }
    if state.revoke_link(id) {
        return Ok(AdminOutcome {
            changed: true,
            writes: true,
            ..AdminOutcome::ok(json!({ "revoked": "pairingLink" }))
        });
    }
    let guest = state.revoke_guest(id, now_ms);
    if guest.changed {
        return Ok(AdminOutcome {
            changed: true,
            writes: true,
            revoked: guest.sessions,
            ..AdminOutcome::ok(json!({ "revoked": "guest" }))
        });
    }
    // A link whose removal isn't saved yet is unknown here already.
    Ok(AdminOutcome {
        writes: true,
        ..AdminOutcome::error(&invalid(
            "no live device, open pairing link or guest has this id",
        ))
    })
}

/// `config.set {key, value}`: one settings field, with `settings.update`'s checks.
fn config_set(
    request: &Value,
    state: &mut State,
    policy: &Policy,
    now_ms: u64,
    connected: &dyn Fn(&str) -> bool,
) -> Result<AdminOutcome, AuthError> {
    let key = request.get("key").and_then(Value::as_str).unwrap_or("");
    let Some((_, field)) = CONFIG_KEYS.iter().find(|(name, _)| *name == key) else {
        let known: Vec<&str> = CONFIG_KEYS.iter().map(|(name, _)| *name).collect();
        return Err(invalid(&format!("key: one of {}", known.join(", "))));
    };
    let Some(Value::String(text)) = request.get("value") else {
        return Err(invalid("value"));
    };
    let value = if *field == "remoteEnabled" {
        match crate::signaling::payload::js_trim(text) {
            "true" | "on" | "1" => json!(true),
            "false" | "off" | "0" => json!(false),
            _ => return Err(invalid("remote-enabled: true or false")),
        }
    } else {
        json!(text)
    };
    let mut patch = Map::new();
    patch.insert((*field).to_owned(), value);
    let Outcome { reply, changed, .. } = auth_ops::settings_update(
        &patch,
        &mut Ctx {
            state,
            policy,
            now_ms,
            connected,
            takes_guests: false,
        },
    )?;
    let Reply::Result(settings) = reply else {
        return Err(AuthError::new(ErrorCode::Unavailable));
    };
    Ok(AdminOutcome {
        changed,
        writes: true,
        ..AdminOutcome::ok(settings)
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::tests::{NOW, paired, state};

    fn status() -> StatusJson {
        StatusJson {
            enabled: false,
            configured: false,
            subscription: "off".into(),
            last_failure: None,
            mailboxes: 0,
            live_channels: 0,
            fence: "none".into(),
            warnings: vec![],
            webhooks: None,
            gateway_version: "0.1.0".into(),
        }
    }

    fn run(state: &mut State, policy: &Policy, request: Value) -> AdminOutcome {
        dispatch(&request, Some(state), policy, NOW, &|_| false, status())
    }

    fn error_code(outcome: &AdminOutcome) -> &str {
        outcome.response["error"]["code"].as_str().unwrap_or("")
    }

    fn configure(state: &mut State) {
        for (key, value) in [
            ("remote-enabled", "true"),
            ("ntfy-url", "https://ntfy.example.org"),
            ("topic-prefix", "test"),
            ("web-app-url", "https://app.example.org/f10"),
        ] {
            let out = run(
                state,
                &Policy::none(),
                json!({"op": "config.set", "key": key, "value": value}),
            );
            assert_eq!(out.response["ok"], json!(true), "{key}: {}", out.response);
            assert!(out.changed);
        }
    }

    #[test]
    fn pair_devices_revoke_config() {
        let mut state = state();
        let policy = Policy::none();
        let out = run(&mut state, &policy, json!({"op": "pair"}));
        assert_eq!(error_code(&out), "unavailable", "remote access not set up");
        configure(&mut state);
        let out = run(
            &mut state,
            &policy,
            json!({"op": "pair", "ttlSeconds": 1800, "label": "Phone", "scopes": ["orchestration:read"]}),
        );
        assert!(out.changed, "{}", out.response);
        let result = &out.response["result"];
        assert!(
            result["url"]
                .as_str()
                .unwrap()
                .starts_with("https://app.example.org/f10/pair#token=")
        );
        let link = state.data.pairing_links.last().unwrap().clone();
        assert_eq!(link.subject, Subject::Cli);
        assert_eq!(link.scopes, ["orchestration:read"]);
        assert_eq!(link.expires_at, NOW + 1_800_000);
        assert_eq!(link.created_by, "admin");
        // All scopes by default.
        run(&mut state, &policy, json!({"op": "pair"}));
        assert_eq!(
            state.data.pairing_links.last().unwrap().scopes,
            scopes::all_grant_scopes()
        );
        for bad in [
            json!({"op": "pair", "scopes": []}),
            json!({"op": "pair", "scopes": ["root"]}),
            json!({"op": "pair", "ttlSeconds": 0}),
            json!({"op": "pair", "ttlSeconds": 604_801}),
            json!({"op": "pair", "label": "a\u{202E}b"}),
        ] {
            assert_eq!(
                error_code(&run(&mut state, &policy, bad.clone())),
                "invalid",
                "{bad}"
            );
        }

        let device = paired(&mut state, Subject::Device, &["orchestration:read"]);
        let out = run(&mut state, &policy, json!({"op": "devices"}));
        let sessions = out.response["result"]["clientSessions"].as_array().unwrap();
        assert_eq!(sessions.len(), 1);
        assert_eq!(sessions[0]["current"], json!(false));
        assert_eq!(
            out.response["result"]["pairingLinks"]
                .as_array()
                .unwrap()
                .len(),
            2
        );

        // Revoke a link, then a device; unknown ids are refused.
        let out = run(&mut state, &policy, json!({"op": "revoke", "id": link.id}));
        assert_eq!(out.response["result"]["revoked"], "pairingLink");
        assert!(out.revoked.is_empty());
        let out = run(
            &mut state,
            &policy,
            json!({"op": "revoke", "id": device.session_id}),
        );
        assert_eq!(out.response["result"]["revoked"], "device");
        assert_eq!(out.revoked, std::slice::from_ref(&device.session_id));
        let out = run(
            &mut state,
            &policy,
            json!({"op": "revoke", "id": device.session_id}),
        );
        // Again: the first may not have been saved.
        assert!(!out.changed && out.writes);
        assert_eq!(out.response["result"]["revoked"], "device");
        let out = run(&mut state, &policy, json!({"op": "revoke", "id": "nobody"}));
        assert_eq!(error_code(&out), "invalid");

        // config.get never shows the token.
        let out = run(
            &mut state,
            &policy,
            json!({"op": "config.set", "key": "ntfy-token", "value": "tk_secret"}),
        );
        assert_eq!(out.response["result"]["ntfyTokenSet"], json!(true));
        let out = run(&mut state, &policy, json!({"op": "config.get"}));
        assert!(!out.response.to_string().contains("tk_secret"));
        for bad in [
            json!({"op": "config.set", "key": "nope", "value": "x"}),
            json!({"op": "config.set", "key": "remote-enabled", "value": "maybe"}),
            json!({"op": "config.set", "key": "web-app-url", "value": "http://evil.example"}),
            json!({"op": "config.set", "key": "hooks-listen", "value": "0.0.0.0:8080"}),
            json!({"op": "config.set", "key": "stun-url"}),
        ] {
            assert_eq!(
                error_code(&run(&mut state, &policy, bad.clone())),
                "invalid",
                "{bad}"
            );
        }
        assert_eq!(
            error_code(&run(&mut state, &policy, json!({"op": "bogus"}))),
            "unknown_op"
        );
    }

    /// S3 review F4: the prefix is locked by open non-desktop links too, and the error says why.
    #[test]
    fn prefix_lock_says_why() {
        let mut state = state();
        let policy = Policy::none();
        configure(&mut state);
        let set_prefix = |state: &mut State| {
            run(
                state,
                &Policy::none(),
                json!({"op": "config.set", "key": "topic-prefix", "value": "other"}),
            )
        };
        run(&mut state, &policy, json!({"op": "pair"}));
        let out = set_prefix(&mut state);
        assert_eq!(error_code(&out), "prefix_locked");
        let detail = out.response["error"]["detail"].as_str().unwrap();
        assert!(detail.contains("pairing link is open"), "{detail}");
        let id = state.data.pairing_links[0].id.clone();
        run(&mut state, &policy, json!({"op": "revoke", "id": id}));
        assert_eq!(set_prefix(&mut state).response["ok"], json!(true));
        // A desktop device doesn't lock it; a remote one does.
        paired(&mut state, Subject::Desktop, &["access:write"]);
        assert_eq!(
            run(
                &mut state,
                &policy,
                json!({"op": "config.set", "key": "topic-prefix", "value": "third"})
            )
            .response["ok"],
            json!(true)
        );
        paired(&mut state, Subject::Cli, &["orchestration:read"]);
        assert_eq!(error_code(&set_prefix(&mut state)), "prefix_locked");
    }

    #[test]
    fn policy_refuses_admin_links() {
        let mut state = state();
        configure(&mut state);
        let no_remote = Policy::parse(
            r#"{"schemaVersion":1,"organization":"E","limits":{"clients":["desktop"]}}"#,
        );
        let out = run(&mut state, &no_remote, json!({"op": "pair"}));
        assert_eq!(error_code(&out), "policy");
        assert!(state.data.pairing_links.is_empty());
    }

    #[test]
    fn status_answers_before_the_first_hello() {
        let out = dispatch(
            &json!({"op": "status"}),
            None,
            &Policy::none(),
            NOW,
            &|_| false,
            status(),
        );
        assert_eq!(out.response["result"]["gatewayVersion"], "0.1.0");
        let out = dispatch(
            &json!({"op": "devices"}),
            None,
            &Policy::none(),
            NOW,
            &|_| false,
            status(),
        );
        assert_eq!(error_code(&out), "unavailable");
    }
}
