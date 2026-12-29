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
    let mut stream =
        super::with_socket_path(state, |path| UnixStream::connect(path)).map_err(|error| {
            match error.kind() {
                io::ErrorKind::ConnectionRefused | io::ErrorKind::NotFound => {
                    ClientError::NotRunning
                }
                _ => ClientError::Io(error),
            }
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
    // The socket answers whoever can read `<S>`; this read is what the gateway checks.
    let mut token = super::read_token(state).map_err(|error| {
        ClientError::Io(io::Error::new(
            error.kind(),
            format!(
                "reading {}: {error}",
                state.join(super::TOKEN_FILE).display()
            ),
        ))
    })?;
    token.push(b'\n');
    let mut line = request.to_string().into_bytes();
    line.push(b'\n');
    if line.len() > MAX_MESSAGE {
        return Err(ClientError::Refused {
            code: "invalid".into(),
            detail: Some("request too large".into()),
        });
    }
    token.extend_from_slice(&line);
    stream.write_all(&token).map_err(ClientError::Io)?;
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

    use super::super::server::{AdminServer, TOKEN_TIMEOUT, euid};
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
            let mut requests = server.tick(Instant::now());
            for fd in fds.iter().filter(|p| p.revents != 0).map(|p| p.fd) {
                requests.extend(server.ready(fd, Instant::now()));
            }
            for (conn, _) in requests {
                server.respond(conn, &json!({ "ok": true, "result": "pong" }));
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

    /// Sends `bytes` raw and returns everything the server sent back before closing.
    fn raw_exchange(dir: &Path, bytes: Vec<u8>) -> Vec<u8> {
        let mut stream = UnixStream::connect(super::super::socket_path(dir)).unwrap();
        stream.set_read_timeout(Some(TIMEOUT)).unwrap();
        // The server may close before reading everything.
        let _ = stream.write_all(&bytes);
        let _ = stream.shutdown(std::net::Shutdown::Write);
        let mut out = Vec::new();
        let _ = stream.read_to_end(&mut out);
        out
    }

    /// Round 10 (S14 review F1): no token, a wrong one, or one sent late gets nothing; the CLI's
    /// token gets an answer. The file is ours, `0600`, fresh per start.
    #[test]
    fn the_admin_token_is_required() {
        let dir = state_dir("token");
        let mut server = AdminServer::bind_serving(&dir, euid(), u32::MAX).unwrap();
        let token = super::super::read_token(&dir).unwrap();
        let meta = std::fs::symlink_metadata(dir.join(super::super::TOKEN_FILE)).unwrap();
        assert_eq!(meta.permissions().mode() & 0o777, 0o600);
        assert_eq!(token.len(), 64);
        let mut wrong = token.clone();
        wrong[0] = if wrong[0] == b'0' { b'1' } else { b'0' };
        let request = b"{\"op\":\"status\"}\n".to_vec();
        let with = |prefix: &[u8]| [prefix, &request].concat();
        let cases = vec![
            request.clone(),
            with(b"\n"),
            with(&[&wrong[..], b"\n"].concat()),
            with(&[&token[..63], b"\n"].concat()),
            [&request[..], &token, b"\n"].concat(),
            token.clone(),
            with(&[&token[..], b"\n"].concat()),
        ];
        let stale = with(&[&token[..], b"\n"].concat());
        let client = {
            let dir = dir.clone();
            std::thread::spawn(move || {
                cases
                    .into_iter()
                    .map(|bytes| raw_exchange(&dir, bytes))
                    .collect::<Vec<_>>()
            })
        };
        let answers = serve(&mut server, client);
        for (i, answer) in answers[..6].iter().enumerate() {
            assert!(answer.is_empty(), "case {i}: {answer:?}");
        }
        assert_eq!(answers[6], b"{\"ok\":true,\"result\":\"pong\"}\n");

        // A new start, a new token: the old one is refused.
        drop(server);
        assert!(
            !dir.join(super::super::TOKEN_FILE).exists(),
            "removed on drop"
        );
        let mut server = AdminServer::bind_serving(&dir, euid(), u32::MAX).unwrap();
        assert_ne!(super::super::read_token(&dir).unwrap(), token);
        let client = {
            let dir = dir.clone();
            std::thread::spawn(move || raw_exchange(&dir, stale))
        };
        assert!(serve(&mut server, client).is_empty());
        drop(server);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// Round 12: a peer that sends no token is closed within about 500 ms; once the token is in,
    /// the request may follow later.
    #[test]
    fn a_silent_connection_is_closed_quickly() {
        let dir = state_dir("silent");
        let mut server = AdminServer::bind_serving(&dir, euid(), u32::MAX).unwrap();
        let token = super::super::read_token(&dir).unwrap();
        let client = {
            let dir = dir.clone();
            std::thread::spawn(move || {
                let started = Instant::now();
                let mut silent = UnixStream::connect(super::super::socket_path(&dir)).unwrap();
                silent.set_read_timeout(Some(TIMEOUT)).unwrap();
                let mut out = Vec::new();
                let _ = silent.read_to_end(&mut out);
                let closed_after = started.elapsed();

                let mut slow = UnixStream::connect(super::super::socket_path(&dir)).unwrap();
                slow.set_read_timeout(Some(TIMEOUT)).unwrap();
                let _ = slow.write_all(&[&token[..], b"\n"].concat());
                std::thread::sleep(Duration::from_secs(1));
                let _ = slow.write_all(b"{\"op\":\"status\"}\n");
                let mut answer = Vec::new();
                let _ = slow.read_to_end(&mut answer);
                (out, closed_after, answer)
            })
        };
        let (out, closed_after, answer) = serve(&mut server, client);
        assert!(out.is_empty());
        assert!(
            closed_after < Duration::from_millis(900),
            "{closed_after:?}"
        );
        assert_eq!(answer, b"{\"ok\":true,\"result\":\"pong\"}\n");
        drop(server);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// Review F2: a run-loop pass slower than the token limit doesn't reset a CLI whose token and
    /// request were already in the socket when it was accepted.
    #[test]
    fn a_slow_pass_keeps_a_buffered_token() {
        let dir = state_dir("slow-pass");
        let mut server = AdminServer::bind_serving(&dir, euid(), u32::MAX).unwrap();
        let client = {
            let dir = dir.clone();
            std::thread::spawn(move || request(&dir, &json!({ "op": "status" })))
        };
        let (listener, _) = server.poll_fds()[0];
        let mut fd = libc::pollfd {
            fd: listener,
            events: libc::POLLIN,
            revents: 0,
        };
        // SAFETY: one valid pollfd.
        unsafe { libc::poll(&mut fd, 1, 5_000) };
        assert!(server.ready(listener, Instant::now()).is_empty());
        std::thread::sleep(TOKEN_TIMEOUT + Duration::from_millis(100));
        let requests = server.tick(Instant::now());
        assert_eq!(requests.len(), 1);
        assert_eq!(requests[0].1, json!({ "op": "status" }));
        server.respond(requests[0].0, &json!({ "ok": true, "result": "pong" }));
        assert_eq!(serve(&mut server, client).unwrap(), json!("pong"));
        drop(server);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// The token is read safely: never through a symlink, never a file another mode would leak.
    #[test]
    fn the_client_reads_only_our_token_file() {
        let dir = state_dir("token-file");
        let path = dir.join(super::super::TOKEN_FILE);
        assert!(super::super::read_token(&dir).is_err(), "missing");
        let token = super::super::write_token(&dir).unwrap();
        assert_eq!(super::super::read_token(&dir).unwrap(), token);
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o640)).unwrap();
        assert!(super::super::read_token(&dir).is_err(), "group-readable");
        std::fs::remove_file(&path).unwrap();
        std::fs::write(dir.join("elsewhere"), &token).unwrap();
        std::fs::set_permissions(
            dir.join("elsewhere"),
            std::fs::Permissions::from_mode(0o600),
        )
        .unwrap();
        std::os::unix::fs::symlink(dir.join("elsewhere"), &path).unwrap();
        assert!(super::super::read_token(&dir).is_err(), "symlink");
        // Writing replaces the planted link, never its target.
        let fresh = super::super::write_token(&dir).unwrap();
        assert_eq!(std::fs::read(dir.join("elsewhere")).unwrap(), token);
        assert_eq!(super::super::read_token(&dir).unwrap(), fresh);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// S14 review F1: a process that left the gateway's tree (double fork, reparented to a
    /// subreaper or init) passes the ancestry check; only the token keeps it out. The orphan
    /// with the token proves the ancestry check is not what refuses the one without.
    #[test]
    fn an_orphaned_descendant_without_the_token_is_refused() {
        let dir = state_dir("orphan");
        // This test process plays the gateway: the orphans start as its grandchildren.
        let mut server = AdminServer::bind_serving(&dir, euid(), std::process::id()).unwrap();
        let token = super::super::read_token(&dir).unwrap();
        let request = b"{\"op\":\"status\"}\n".to_vec();
        let client = {
            let path = super::super::socket_path(&dir);
            std::thread::spawn(move || {
                [
                    orphan_exchange(&path, &[b"\n", &request[..]].concat()),
                    orphan_exchange(&path, &[&token[..], b"\n", &request].concat()),
                ]
            })
        };
        let [without, with] = serve(&mut server, client);
        assert!(without.is_empty(), "{without:?}");
        assert_eq!(with, b"{\"ok\":true,\"result\":\"pong\"}\n");
        drop(server);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// Forks, forks again and lets the middle process exit; the grandchild sends `bytes` to the
    /// socket at `path` and hands back the answer through a pipe. Raw syscalls only after fork.
    fn orphan_exchange(path: &Path, bytes: &[u8]) -> Vec<u8> {
        use std::os::fd::FromRawFd;
        use std::os::unix::ffi::OsStrExt;

        // SAFETY: zeroed sockaddr_un, filled with a path shorter than sun_path.
        let mut addr: libc::sockaddr_un = unsafe { std::mem::zeroed() };
        addr.sun_family = libc::AF_UNIX as libc::sa_family_t;
        for (dst, src) in addr.sun_path.iter_mut().zip(path.as_os_str().as_bytes()) {
            *dst = *src as libc::c_char;
        }
        let mut fds = [0; 2];
        // SAFETY: pipe2 fills two descriptors.
        assert_eq!(unsafe { libc::pipe2(fds.as_mut_ptr(), libc::O_CLOEXEC) }, 0);
        let [read_end, write_end] = fds;
        // SAFETY: between fork and _exit only async-signal-safe syscalls on prebuilt buffers.
        let pid = unsafe { libc::fork() };
        assert!(pid >= 0);
        if pid == 0 {
            unsafe {
                let middle = libc::getpid();
                if libc::fork() != 0 {
                    libc::_exit(0);
                }
                // The grandchild: wait until the middle process is gone and we are reparented.
                while libc::getppid() == middle {
                    libc::sched_yield();
                }
                let fd = libc::socket(libc::AF_UNIX, libc::SOCK_STREAM, 0);
                if libc::connect(
                    fd,
                    (&addr as *const libc::sockaddr_un).cast(),
                    std::mem::size_of::<libc::sockaddr_un>() as libc::socklen_t,
                ) != 0
                {
                    libc::_exit(1);
                }
                libc::write(fd, bytes.as_ptr().cast(), bytes.len());
                libc::shutdown(fd, libc::SHUT_WR);
                let mut buf = [0u8; 256];
                loop {
                    let n = libc::read(fd, buf.as_mut_ptr().cast(), buf.len());
                    if n <= 0 {
                        break;
                    }
                    libc::write(write_end, buf.as_ptr().cast(), n as usize);
                }
                libc::_exit(0);
            }
        }
        // SAFETY: closing our copy of the write end; reaping the middle process.
        unsafe {
            libc::close(write_end);
            libc::waitpid(pid, std::ptr::null_mut(), 0);
        }
        // SAFETY: the read end is ours alone.
        let mut pipe = unsafe { std::fs::File::from_raw_fd(read_end) };
        let mut out = Vec::new();
        pipe.read_to_end(&mut out).unwrap();
        out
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
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// A socket address holds 107 bytes, and a home folder's path can be longer.
    #[test]
    fn a_state_dir_can_have_a_long_path() {
        let dir = state_dir(&"x".repeat(150));
        let mut server = AdminServer::bind_serving(&dir, euid(), u32::MAX).unwrap();
        let socket = super::super::socket_path(&dir);
        assert!(socket.exists());
        let error = AdminServer::bind(&dir).err().unwrap();
        assert_eq!(error.kind(), io::ErrorKind::AddrInUse, "{error}");
        let client = {
            let dir = dir.clone();
            std::thread::spawn(move || request(&dir, &json!({ "op": "status" })))
        };
        assert_eq!(serve(&mut server, client).unwrap(), json!("pong"));
        drop(server);
        assert!(!socket.exists(), "removed on drop");
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
