//! `pair`, `devices`, `revoke`, `config`, `status`: ask the running gateway over its admin socket
//! and print the answer (`--json`: exactly `json::{PairJson, StatusJson}` or the access snapshot).

use std::io::{Read, Write};
use std::path::PathBuf;
use std::process::ExitCode;

use serde_json::{Value, json};

use super::Command;
use super::json::{PairJson, StatusJson};
use crate::admin::client::{self, ClientError};
use crate::admin::{CONFIG_KEYS, MAX_MESSAGE};
use crate::run::output::complain;

/// Runs an admin subcommand; `None` when `command` isn't one.
pub fn run(command: &Command) -> Option<ExitCode> {
    let outcome = match command {
        Command::Pair {
            state,
            ttl,
            label,
            scopes,
            json,
        } => with_state(state).and_then(|state| {
            let request = json!({
                "op": "pair",
                "ttlSeconds": ttl.map(|ttl| ttl.as_secs()),
                "label": label,
                "scopes": scopes,
            });
            let result = ask(&state, &request)?;
            let pair: PairJson = decode(result)?;
            Ok(if *json {
                to_line(&pair)
            } else {
                format!(
                    "Pairing link: {}\nExpires: {}\nOpen it on the device to pair (shown once).\n",
                    pair.url, pair.expires_at
                )
            })
        }),
        Command::Devices { state, json } => with_state(state).and_then(|state| {
            let result = ask(&state, &json!({ "op": "devices" }))?;
            Ok(if *json {
                format!("{result}\n")
            } else {
                devices_text(&result)
            })
        }),
        Command::Revoke { state, id } => with_state(state).and_then(|state| {
            let result = ask(&state, &json!({ "op": "revoke", "id": id }))?;
            Ok(match result["revoked"].as_str() {
                Some("device") => format!("Revoked device {id}.\n"),
                _ => format!("Revoked pairing link {id}.\n"),
            })
        }),
        Command::ConfigGet { state } => with_state(state).and_then(|state| {
            let result = ask(&state, &json!({ "op": "config.get" }))?;
            Ok(config_text(&result))
        }),
        Command::ConfigSet { state, key, value } => with_state(state).and_then(|state| {
            let value = match value {
                Some(value) => value.clone(),
                None => read_stdin()?,
            };
            let request = json!({ "op": "config.set", "key": key, "value": value });
            let result = ask(&state, &request)?;
            Ok(config_text(&result))
        }),
        Command::Status { state, json } => with_state(state).and_then(|state| {
            let result = ask(&state, &json!({ "op": "status" }))?;
            let status: StatusJson = decode(result)?;
            Ok(if *json {
                to_line(&status)
            } else {
                status_text(&status)
            })
        }),
        _ => return None,
    };
    Some(match outcome {
        Ok(text) => {
            let mut out = std::io::stdout().lock();
            if out
                .write_all(text.as_bytes())
                .and_then(|()| out.flush())
                .is_err()
            {
                return Some(ExitCode::FAILURE);
            }
            ExitCode::SUCCESS
        }
        Err(message) => {
            complain(&format!("f10-gateway: {message}\n"));
            ExitCode::FAILURE
        }
    })
}

fn with_state(state: &Option<PathBuf>) -> Result<PathBuf, String> {
    match state {
        Some(state) => Ok(state.clone()),
        None => {
            crate::service::default_state(|name| std::env::var_os(name)).map_err(|e| e.to_string())
        }
    }
}

fn ask(state: &std::path::Path, request: &Value) -> Result<Value, String> {
    client::request(state, request).map_err(|error| match error {
        ClientError::NotRunning => format!(
            "F10 is not running (no gateway for {}); start it, or pass --state",
            state.display()
        ),
        other => other.to_string(),
    })
}

fn decode<T: serde::de::DeserializeOwned>(value: Value) -> Result<T, String> {
    serde_json::from_value(value).map_err(|_| "the gateway's answer was not understood".into())
}

fn to_line(value: &impl serde::Serialize) -> String {
    format!("{}\n", serde_json::to_string(value).unwrap_or_default())
}

/// A secret value from stdin (one line, trailing newline dropped), so it never sits in argv.
fn read_stdin() -> Result<String, String> {
    let mut text = String::new();
    std::io::stdin()
        .lock()
        .take(MAX_MESSAGE as u64)
        .read_to_string(&mut text)
        .map_err(|e| format!("reading stdin: {e}"))?;
    Ok(text.trim_end_matches(['\r', '\n']).to_owned())
}

/// Control and format characters out of what the gateway sends back (labels).
fn printable(text: &str) -> String {
    text.chars()
        .filter(|c| !crate::signaling::payload::is_hidden_character(*c))
        .collect()
}

fn devices_text(snapshot: &Value) -> String {
    let mut out = String::new();
    let empty = Vec::new();
    let sessions = snapshot["clientSessions"].as_array().unwrap_or(&empty);
    let links = snapshot["pairingLinks"].as_array().unwrap_or(&empty);
    if sessions.is_empty() {
        out.push_str("No paired devices.\n");
    } else {
        out.push_str("Devices:\n");
    }
    for session in sessions {
        let label = printable(session["client"]["label"].as_str().unwrap_or("(no name)"));
        out.push_str(&format!(
            "  {}  {label}  {}{}  last connected {}\n",
            session["sessionId"].as_str().unwrap_or(""),
            session["subject"].as_str().unwrap_or(""),
            if session["connected"] == true {
                ", connected"
            } else {
                ""
            },
            session["lastConnectedAt"].as_str().unwrap_or("never"),
        ));
    }
    if !links.is_empty() {
        out.push_str("Open pairing links:\n");
    }
    for link in links {
        out.push_str(&format!(
            "  {}  {}  expires {}\n",
            link["id"].as_str().unwrap_or(""),
            printable(link["label"].as_str().unwrap_or("(no name)")),
            link["expiresAt"].as_str().unwrap_or(""),
        ));
    }
    out
}

fn config_text(settings: &Value) -> String {
    let mut out = String::new();
    for (key, field) in CONFIG_KEYS {
        let value = match *field {
            "ntfyToken" => {
                if settings["ntfyTokenSet"] == true {
                    "(set)".to_owned()
                } else {
                    "(not set)".to_owned()
                }
            }
            "remoteEnabled" => settings[*field].as_bool().unwrap_or(false).to_string(),
            _ => printable(settings[*field].as_str().unwrap_or("")),
        };
        out.push_str(&format!("{key} = {value}\n"));
    }
    if settings["topicPrefixLocked"] == true {
        out.push_str("(topic-prefix is locked while non-desktop devices are paired or pairing links are open)\n");
    }
    out
}

fn status_text(status: &StatusJson) -> String {
    let remote = match (status.enabled, status.configured) {
        (false, _) => "off".to_owned(),
        (true, false) => "unconfigured".to_owned(),
        (true, true) => status.subscription.clone(),
    };
    let mut out = format!(
        "f10-gateway {}\nremote access: {remote}\nfence: {}\nmailboxes: {}, live channels: {}\n",
        status.gateway_version, status.fence, status.mailboxes, status.live_channels
    );
    if let Some(failure) = &status.last_failure {
        out.push_str(&format!(
            "last ntfy failure: {}{}\n",
            failure.category,
            failure
                .http_status
                .map(|s| format!(" (HTTP {s})"))
                .unwrap_or_default()
        ));
    }
    if let Some(webhooks) = &status.webhooks {
        out.push_str(&format!(
            "webhooks: {}{}\n",
            webhooks.state,
            webhooks
                .error
                .as_ref()
                .map(|e| format!(" ({e})"))
                .unwrap_or_default()
        ));
    }
    for warning in &status.warnings {
        let meaning = match warning.as_str() {
            "state_unsaved" => " (recent changes could not be saved, so a restart may undo them)",
            _ => "",
        };
        out.push_str(&format!("warning: {warning}{meaning}\n"));
    }
    out
}
