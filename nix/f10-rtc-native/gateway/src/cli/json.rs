//! What `pair --json` and `status --json` print, one JSON object on stdout. Node's host CLI
//! (`apps/server/src/cli/pair.ts`, `up.ts`) decodes them with the `f10-auth` result types
//! (`RtcCreatePairingLinkResult`, `RtcGatewayStatus` in packages/contracts), so both sides read
//! `tests/fixtures/cli-json.json`. The admin ops that fill them arrive with S6.

use serde::{Deserialize, Serialize};

#[derive(Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PairJson {
    pub pairing_link_id: String,
    /// With its code, for the programs that pair by themselves (SSH) or draw a QR code.
    pub url: String,
    /// RFC 3339, UTC.
    pub expires_at: String,
}

#[derive(Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LastFailure {
    pub category: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub http_status: Option<u16>,
}

#[derive(Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StatusJson {
    pub enabled: bool,
    pub configured: bool,
    /// `off|connecting|live|retrying|stopped`.
    pub subscription: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_failure: Option<LastFailure>,
    pub mailboxes: u32,
    pub live_channels: u32,
    /// `full|flatpak|none` (design §9.1).
    pub fence: String,
    pub warnings: Vec<String>,
    /// `None` only from a running gateway older than this CLI.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub webhooks: Option<WebhooksJson>,
    pub gateway_version: String,
}

/// The webhook listener.
#[derive(Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WebhooksJson {
    /// `off|listening|failed|blocked` (by the managed policy).
    pub state: String,
    /// With `failed`: `in_use|no_address|failed`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Deserialize)]
    struct Fixture {
        pair: serde_json::Value,
        status: serde_json::Value,
    }

    #[test]
    fn matches_the_shared_fixture() {
        let fixture: Fixture =
            serde_json::from_str(include_str!("../../tests/fixtures/cli-json.json")).unwrap();
        let pair: PairJson = serde_json::from_value(fixture.pair.clone()).unwrap();
        assert_eq!(serde_json::to_value(&pair).unwrap(), fixture.pair);
        let status: StatusJson = serde_json::from_value(fixture.status.clone()).unwrap();
        assert_eq!(status.fence, "flatpak");
        assert_eq!(serde_json::to_value(&status).unwrap(), fixture.status);
    }
}
