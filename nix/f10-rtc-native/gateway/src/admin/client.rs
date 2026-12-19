//! The subcommands' side of the admin socket: one request, one response.

use std::io::{self, Read, Write};
use std::os::unix::net::UnixStream;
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
    /// The socket is served by another user: never trust its answers.
    Impostor {
        uid: u32,
    },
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
            Self::Impostor { uid } => write!(
                f,
                "the admin socket is held by another user (uid {uid}), not by F10; refusing to use it"
            ),
        }
    }
}

/// Sends `request` to the gateway running with state dir `state`; its `result` on success.
pub fn request(state: &Path, request: &Value) -> Result<Value, ClientError> {
    request_as(state, request, super::server::euid())
}

/// `uid` is the one the server must have (tests pretend to be another user).
fn request_as(state: &Path, request: &Value, uid: u32) -> Result<Value, ClientError> {
    let path = super::socket_path(state);
    let mut stream = UnixStream::connect(&path).map_err(|error| match error.kind() {
        io::ErrorKind::ConnectionRefused | io::ErrorKind::NotFound => ClientError::NotRunning,
        _ => ClientError::Io(error),
    })?;
    let server = super::server::peer_cred(&stream).map_err(ClientError::Io)?;
    if server.uid != uid {
        return Err(ClientError::Impostor { uid: server.uid });
    }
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

#[cfg(test)]
mod tests {
    use std::os::unix::fs::PermissionsExt;
    use std::os::unix::net::UnixListener;
    use std::path::PathBuf;
    use std::time::Instant;

    use serde_json::json;

    use super::super::server::{AdminServer, euid};
    use super::*;

    /// A fresh `0700` state dir under `$TMPDIR`.
    fn state_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("f10-admin-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).unwrap();
        dir
    }

    /// Serves `server` until `client` is done, answering every request with `"pong"`.
    fn serve<T>(server: &mut AdminServer, client: std::thread::JoinHandle<T>) -> T {
        while !client.is_finished() {
            let mut fds: Vec<libc::pollfd> = server
                .poll_fds()
                .into_iter()
                .map(|(fd, events)| libc::pollfd {
                    fd,
                    events,
                    revents: 0,
                })
                .collect();
            // SAFETY: a valid pollfd array of its own length.
            unsafe { libc::poll(fds.as_mut_ptr(), fds.len() as libc::nfds_t, 20) };
            for fd in fds.iter().filter(|p| p.revents != 0).map(|p| p.fd) {
                for (conn, _) in server.ready(fd, Instant::now()) {
                    server.respond(conn, &json!({ "ok": true, "result": "pong" }));
                }
            }
        }
        client.join().unwrap()
    }

    /// Round 8 (S6 review F1): a socket served by another uid gets no request, and the CLI says
    /// why. (One uid can't run two; the client is told to expect another.)
    #[test]
    fn an_impostor_listening_first_is_refused() {
        let dir = state_dir("impostor");
        let impostor = UnixListener::bind(super::super::socket_path(&dir)).unwrap();
        let result = request_as(&dir, &json!({ "op": "status" }), euid() + 1);
        assert!(
            matches!(result, Err(ClientError::Impostor { uid }) if uid == euid()),
            "{result:?}"
        );
        let (mut conn, _) = impostor.accept().unwrap();
        let mut sent = Vec::new();
        conn.read_to_end(&mut sent).unwrap();
        assert!(sent.is_empty(), "nothing was sent to it");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// The server's `SO_PEERCRED` check over a real socket: our uid is served; a server that
    /// expects another uid closes without a word.
    #[test]
    fn the_server_checks_the_peer_uid() {
        let dir = state_dir("peer-uid");
        // The client runs in this process: a gateway pid outside its ancestry.
        let mut server = AdminServer::bind_serving(&dir, euid(), u32::MAX).unwrap();
        let client = {
            let dir = dir.clone();
            std::thread::spawn(move || request(&dir, &json!({ "op": "status" })))
        };
        assert_eq!(serve(&mut server, client).unwrap(), json!("pong"));
        drop(server);
        assert!(!super::super::socket_path(&dir).exists(), "removed on drop");

        let mut server = AdminServer::bind_serving(&dir, euid() + 1, u32::MAX).unwrap();
        let client = {
            let dir = dir.clone();
            std::thread::spawn(move || request(&dir, &json!({ "op": "status" })))
        };
        // Closed unanswered: an empty answer, or a reset if the request was still unread.
        let result = serve(&mut server, client);
        assert!(
            matches!(result, Err(ClientError::Protocol | ClientError::Io(_))),
            "{result:?}"
        );
        drop(server);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// The gateway refuses to start without its socket (an unsafe dir, something in its place,
    /// another listener), and clears a stale socket of its own.
    #[test]
    fn bind_refuses_what_it_cant_trust() {
        let dir = state_dir("bind");
        let path = super::super::socket_path(&dir);
        assert!(matches!(
            request(&dir, &json!({ "op": "status" })),
            Err(ClientError::NotRunning)
        ));

        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o750)).unwrap();
        let error = AdminServer::bind(&dir).err().unwrap();
        assert!(error.to_string().contains("mode 0700"), "{error}");
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).unwrap();

        std::fs::write(&path, b"").unwrap();
        let error = AdminServer::bind(&dir).err().unwrap();
        assert!(
            error.to_string().contains("other than our socket"),
            "{error}"
        );
        std::fs::remove_file(&path).unwrap();

        let squatter = UnixListener::bind(&path).unwrap();
        let error = AdminServer::bind(&dir).err().unwrap();
        assert_eq!(error.kind(), io::ErrorKind::AddrInUse, "{error}");
        assert!(path.exists(), "a live socket is left alone");
        drop(squatter);

        // The squatter's file is now stale: nobody listens, so it's cleared.
        assert!(matches!(
            request(&dir, &json!({ "op": "status" })),
            Err(ClientError::NotRunning)
        ));
        drop(AdminServer::bind(&dir).unwrap());

        let long = dir.join("x".repeat(120));
        std::fs::create_dir_all(&long).unwrap();
        std::fs::set_permissions(&long, std::fs::Permissions::from_mode(0o700)).unwrap();
        let error = AdminServer::bind(&long).err().unwrap();
        assert!(error.to_string().contains("admin.sock"), "{error}");
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
