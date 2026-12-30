//! The managed policy file (`managedPolicyFile.ts`): the gateway reads only `limits.clients`,
//! `limits.webhookTasks` and `limits.updates.mode`. A missing file is no policy; a file it can't
//! read or make sense of denies remote clients, webhooks and updates (fail closed). So does one with
//! `remote`: only Node downloads the policy that points at, and what Node says can't loosen a limit.
//! Node validates the whole document itself and refuses to start on a bad one.

use std::io::{self, Read};
use std::path::Path;

use crate::signaling::payload::js_trim;

pub const POLICY_PATH: &str = "/etc/t3code/policy.json";
const MAX_POLICY_BYTES: u64 = 1 << 20;
const CLIENTS: &[&str] = &["desktop", "local-browser", "remote"];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Source {
    None,
    Valid,
    /// Unreadable or not a policy this gateway understands: remote and webhooks denied.
    Invalid,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Policy {
    pub source: Source,
    /// Pairing links (except the desktop bootstrap) and ntfy offers.
    pub remote_clients: bool,
    /// The webhook listener (`hooksListen`).
    pub webhook_tasks: bool,
    /// Installing the gateway of a server's release.
    pub updates: bool,
    pub organization: Option<String>,
}

impl Policy {
    pub fn none() -> Self {
        Self {
            source: Source::None,
            remote_clients: true,
            webhook_tasks: true,
            updates: true,
            organization: None,
        }
    }

    fn invalid() -> Self {
        Self {
            source: Source::Invalid,
            remote_clients: false,
            webhook_tasks: false,
            updates: false,
            organization: None,
        }
    }

    pub fn load(path: &Path) -> Self {
        let read = std::fs::File::open(path).and_then(|file| {
            let mut text = String::new();
            file.take(MAX_POLICY_BYTES + 1).read_to_string(&mut text)?;
            Ok(text)
        });
        match read {
            Ok(text) if text.len() as u64 <= MAX_POLICY_BYTES => Self::parse(&text),
            Ok(_) => Self::invalid(),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Self::none(),
            Err(_) => Self::invalid(),
        }
    }

    pub fn parse(text: &str) -> Self {
        Self::parse_value(serde_json::from_str(text).ok()).unwrap_or_else(Self::invalid)
    }

    fn parse_value(value: Option<serde_json::Value>) -> Option<Self> {
        let document = value?;
        let document = document.as_object()?;
        if document.get("schemaVersion")?.as_u64()? != 1 {
            return None;
        }
        let organization = js_trim(document.get("organization")?.as_str()?);
        if organization.is_empty() {
            return None;
        }
        if document.contains_key("remote") {
            return None;
        }
        let mut policy = Self {
            source: Source::Valid,
            organization: Some(organization.to_owned()),
            ..Self::none()
        };
        let Some(limits) = document.get("limits") else {
            return Some(policy);
        };
        let limits = limits.as_object()?;
        if let Some(clients) = limits.get("clients") {
            let clients = clients.as_array()?;
            if clients.is_empty() {
                return None;
            }
            let names = clients
                .iter()
                .map(|client| client.as_str().filter(|name| CLIENTS.contains(name)))
                .collect::<Option<Vec<_>>>()?;
            policy.remote_clients = names.contains(&"remote");
        }
        if let Some(webhooks) = limits.get("webhookTasks") {
            policy.webhook_tasks = webhooks.as_bool()?;
        }
        if let Some(updates) = limits.get("updates") {
            policy.updates = match updates.as_object()?.get("mode")?.as_str()? {
                "auto" => true,
                "off" => false,
                _ => return None,
            };
        }
        Some(policy)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn missing_file_is_no_policy() {
        let policy = Policy::load(Path::new("/nonexistent/f10-gateway/policy.json"));
        assert_eq!(policy, Policy::none());
        assert!(policy.remote_clients && policy.webhook_tasks);
    }

    #[test]
    fn limits() {
        let policy = Policy::parse(
            r#"{"schemaVersion":1,"organization":"Example","limits":{"clients":["desktop"],"webhookTasks":false,"updates":{"mode":"off"}}}"#,
        );
        assert_eq!(policy.source, Source::Valid);
        assert!(!policy.remote_clients && !policy.webhook_tasks && !policy.updates);
        let policy = Policy::parse(
            r#"{"schemaVersion":1,"organization":"Example","limits":{"clients":["desktop","remote"],"updates":{"mode":"auto"}}}"#,
        );
        assert!(policy.remote_clients && policy.webhook_tasks && policy.updates);
        let policy = Policy::parse(r#"{"schemaVersion":1,"organization":"Example","settings":{}}"#);
        assert!(policy.remote_clients && policy.source == Source::Valid);
    }

    #[test]
    fn unparsable_denies_remote() {
        for text in [
            "",
            "{",
            "[]",
            r#"{"organization":"Example"}"#,
            r#"{"schemaVersion":2,"organization":"Example"}"#,
            r#"{"schemaVersion":1,"organization":"  "}"#,
            // JS `trim` drops U+FEFF too (Rust's `trim` doesn't), as Node's reader does.
            "{\"schemaVersion\":1,\"organization\":\"\u{FEFF}\"}",
            r#"{"schemaVersion":1,"organization":"E","limits":[]}"#,
            r#"{"schemaVersion":1,"organization":"E","limits":{"clients":[]}}"#,
            r#"{"schemaVersion":1,"organization":"E","limits":{"clients":["remote","phone"]}}"#,
            r#"{"schemaVersion":1,"organization":"E","limits":{"clients":"remote"}}"#,
            r#"{"schemaVersion":1,"organization":"E","limits":{"webhookTasks":"yes"}}"#,
            r#"{"schemaVersion":1,"organization":"E","limits":{"updates":{"mode":"never"}}}"#,
            // The limits are in a policy only Node downloads.
            r#"{"schemaVersion":1,"organization":"E","remote":{"url":"https://e.example/p","publicKeys":["k"]}}"#,
            r#"{"schemaVersion":1,"organization":"E","remote":{"url":"https://e.example/p","publicKeys":["k"],"required":false}}"#,
            r#"{"schemaVersion":1,"organization":"E","remote":null}"#,
        ] {
            let policy = Policy::parse(text);
            assert_eq!(policy.source, Source::Invalid, "{text}");
            assert!(!policy.remote_clients && !policy.webhook_tasks, "{text}");
            assert!(!policy.updates, "{text}");
        }
    }

    #[test]
    fn unreadable_denies_remote() {
        // A directory can be opened but not read as text.
        let policy = Policy::load(Path::new("/"));
        assert_eq!(policy.source, Source::Invalid);
        assert!(!policy.remote_clients);
    }
}
