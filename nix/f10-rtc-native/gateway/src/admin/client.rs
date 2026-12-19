//! The subcommands' side of the admin socket: one request, one response.

use std::io::{self, Read, Write};
use std::os::linux::net::SocketAddrExt;
use std::os::unix::net::{SocketAddr, UnixStream};
use std::path::Path;
use std::time::Duration;

use serde_json::Value;

use super::MAX_MESSAGE;

const TIMEOUT: Duration = Duration::from_secs(10);
/// Responses carry a device list; far more than any real one.
const MAX_RESPONSE: u64 = 4 << 20;

#[derive(Debug)]
pub enum ClientError {
    /// No gateway listens for this state dir.
    NotRunning,
    Io(io::Error),
    /// The gateway answered `{ok: false, error}`.
    Refused {
        code: String,
        detail: Option<String>,
    },
    Protocol,
}

impl std::fmt::Display for ClientError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::NotRunning => f.write_str("F10 is not running"),
            Self::Io(error) => write!(f, "talking to the gateway failed: {error}"),
            Self::Refused {
                code,
                detail: Some(detail),
            } => write!(f, "{detail} ({code})"),
            Self::Refused { code, detail: None } => write!(f, "refused ({code})"),
            Self::Protocol => f.write_str("the gateway's answer was not understood"),
        }
    }
}

/// Sends `request` to the gateway running with state dir `state`; its `result` on success.
pub fn request(state: &Path, request: &Value) -> Result<Value, ClientError> {
    let name = super::socket_name(state).map_err(|_| ClientError::NotRunning)?;
    let addr = SocketAddr::from_abstract_name(name).map_err(ClientError::Io)?;
    let mut stream = UnixStream::connect_addr(&addr).map_err(|error| match error.kind() {
        io::ErrorKind::ConnectionRefused | io::ErrorKind::NotFound => ClientError::NotRunning,
        _ => ClientError::Io(error),
    })?;
    stream
        .set_read_timeout(Some(TIMEOUT))
        .map_err(ClientError::Io)?;
    stream
        .set_write_timeout(Some(TIMEOUT))
        .map_err(ClientError::Io)?;
    let mut line = request.to_string().into_bytes();
    line.push(b'\n');
    if line.len() > MAX_MESSAGE {
        return Err(ClientError::Refused {
            code: "invalid".into(),
            detail: Some("request too large".into()),
        });
    }
    stream.write_all(&line).map_err(ClientError::Io)?;
    let mut text = Vec::new();
    (&mut stream)
        .take(MAX_RESPONSE)
        .read_to_end(&mut text)
        .map_err(ClientError::Io)?;
    let response: Value = serde_json::from_slice(&text).map_err(|_| ClientError::Protocol)?;
    match response.get("ok") {
        Some(Value::Bool(true)) => Ok(response.get("result").cloned().unwrap_or(Value::Null)),
        Some(Value::Bool(false)) => Err(ClientError::Refused {
            code: response["error"]["code"]
                .as_str()
                .unwrap_or("unavailable")
                .to_owned(),
            detail: response["error"]["detail"].as_str().map(str::to_owned),
        }),
        _ => Err(ClientError::Protocol),
    }
}
