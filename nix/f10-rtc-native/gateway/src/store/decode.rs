//! Reading `gateway.json` back (design §4.1). Only a file that isn't a state at all, or whose
//! keys fail `d·G`, is corrupt (moved aside, fresh keys). A file from a newer gateway is refused,
//! never reset: resetting would rotate the keys and lock every paired device out over a version
//! skew. A single record that no longer checks out is dropped with a warning; the keys stay.

use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::{Map, Value};

use super::{Device, Imported, PairingLink, STATE_VERSION, Settings, State, StateData};
use crate::signaling::keys::EnvironmentKeys;
use crate::signaling::payload::js_trim;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Undecodable {
    /// Not JSON, not the state's shape, an unusable environment id, or keys failing `d·G`.
    Corrupt,
    /// A later `v`, or a field this gateway doesn't know (what it is, never its value).
    Newer(String),
}

pub struct Decoded {
    pub state: State,
    /// Records dropped or settings fields reset, for a status warning. They are gone from
    /// `state`, so the next write leaves them out.
    pub dropped: Vec<String>,
}

/// The first key of `original` (objects, recursively) that `known` lacks, as a dotted path.
fn unknown_key(original: &Value, known: &Value) -> Option<String> {
    let (Value::Object(original), Value::Object(known)) = (original, known) else {
        return None;
    };
    original
        .iter()
        .find_map(|(key, value)| match known.get(key) {
            None => Some(key.clone()),
            Some(known) => unknown_key(value, known).map(|inner| format!("{key}.{inner}")),
        })
}

/// `value` as a `T`: `Ok(None)` when it doesn't decode, `Newer` when it has a field `T` lacks.
fn record<T: DeserializeOwned + Serialize>(
    value: Value,
    path: &str,
) -> Result<Option<T>, Undecodable> {
    let Ok(decoded) = serde_json::from_value::<T>(value.clone()) else {
        return Ok(None);
    };
    let known = serde_json::to_value(&decoded).map_err(|_| Undecodable::Corrupt)?;
    match unknown_key(&value, &known) {
        Some(key) => Err(Undecodable::Newer(format!("unknown field {path}.{key}"))),
        None => Ok(Some(decoded)),
    }
}

fn take_array(top: &mut Map<String, Value>, key: &str) -> Result<Vec<Value>, Undecodable> {
    match top.remove(key) {
        Some(Value::Array(items)) => Ok(items),
        _ => Err(Undecodable::Corrupt),
    }
}

impl State {
    pub fn decode(bytes: &[u8]) -> Result<Decoded, Undecodable> {
        let Ok(Value::Object(mut top)) = serde_json::from_slice::<Value>(bytes) else {
            return Err(Undecodable::Corrupt);
        };
        match top.get("v").and_then(Value::as_u64) {
            Some(v) if v == u64::from(STATE_VERSION) => {}
            Some(v) if v > u64::from(STATE_VERSION) => {
                return Err(Undecodable::Newer(format!("state version {v}")));
            }
            _ => return Err(Undecodable::Corrupt),
        }
        let devices = take_array(&mut top, "devices")?;
        let links = take_array(&mut top, "pairingLinks")?;
        let settings = top.remove("settings");
        let imported = top.remove("imported").filter(|value| !value.is_null());
        // The rest is the head; records go back in one by one below.
        let head = Value::Object(top);
        let mut probe = head.clone();
        probe["settings"] = serde_json::to_value(Settings::default()).unwrap_or_default();
        probe["imported"] = Value::Null;
        probe["devices"] = Value::Array(Vec::new());
        probe["pairingLinks"] = Value::Array(Vec::new());
        let mut data: StateData =
            serde_json::from_value(probe).map_err(|_| Undecodable::Corrupt)?;
        let known = serde_json::to_value(&data).map_err(|_| Undecodable::Corrupt)?;
        if let Some(key) = unknown_key(&head, &known) {
            return Err(Undecodable::Newer(format!("unknown field {key}")));
        }
        let keys = EnvironmentKeys::from_jwks(&data.keys).map_err(|_| Undecodable::Corrupt)?;
        if js_trim(&data.environment_id).is_empty()
            || data.environment_id != js_trim(&data.environment_id)
        {
            return Err(Undecodable::Corrupt);
        }

        let mut dropped = Vec::new();
        data.settings = match settings.map(|value| record::<Settings>(value, "settings")) {
            Some(Ok(Some(mut settings))) => {
                for field in settings.sanitize() {
                    dropped.push(format!("settings.{field} was invalid and was cleared"));
                }
                settings
            }
            Some(Err(newer)) => return Err(newer),
            _ => {
                dropped.push("settings were unreadable and were reset".into());
                Settings::default()
            }
        };
        data.imported = match imported.map(|value| record::<Imported>(value, "imported")) {
            None => None,
            Some(Ok(Some(imported))) => Some(imported),
            Some(Ok(None)) => {
                dropped.push("the key import record was unreadable and was dropped".into());
                None
            }
            Some(Err(newer)) => return Err(newer),
        };
        for (index, value) in devices.into_iter().enumerate() {
            match record::<Device>(value, &format!("devices[{index}]"))? {
                Some(device) if device.is_valid() => data.devices.push(device),
                Some(device) => dropped.push(format!(
                    "device {} was invalid and was dropped",
                    device.session_id
                )),
                None => dropped.push(format!("device #{index} was unreadable and was dropped")),
            }
        }
        for (index, value) in links.into_iter().enumerate() {
            match record::<PairingLink>(value, &format!("pairingLinks[{index}]"))? {
                Some(link) if link.is_valid() => data.pairing_links.push(link),
                Some(link) => dropped.push(format!(
                    "pairing link {} was invalid and was dropped",
                    link.id
                )),
                None => dropped.push(format!(
                    "pairing link #{index} was unreadable and was dropped"
                )),
            }
        }
        Ok(Decoded {
            state: State { data, keys },
            dropped,
        })
    }
}
