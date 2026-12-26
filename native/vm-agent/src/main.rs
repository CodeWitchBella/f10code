//! T3 Code's guest agent: runs commands and terminals in a VM thread's guest for the host, over
//! vsock. systemd starts it as root; each process it runs is switched to the guest user.
//!
//! Usage: t3-vm-agent (--vsock-port <port> | --unix <path>) [--uid <uid> --gid <gid>]
//!   [--reap-after <seconds>]
//! `--unix` and `--reap-after` exist for host tests.

mod clock;
mod frame;
mod session;

use session::Identity;
use std::io;
use std::os::fd::FromRawFd;
use std::os::unix::net::{UnixListener, UnixStream};
use std::thread;

const VMADDR_CID_ANY: u32 = u32::MAX;
const VMADDR_CID_HOST: u32 = 2;

enum Listen {
    Vsock(u32),
    Unix(String),
}

/// A restore reattaches within a second; one not back by then never will be.
const REAP_AFTER: u32 = 30;

struct Options {
    listen: Listen,
    identity: Option<Identity>,
    reap_after: u32,
}

fn parse_options(mut args: impl Iterator<Item = String>) -> Result<Options, String> {
    let (mut listen, mut uid, mut gid) = (None, None, None);
    let mut reap_after = REAP_AFTER;
    while let Some(flag) = args.next() {
        let value = args.next().ok_or_else(|| format!("{flag} needs a value"))?;
        let number = || {
            value
                .parse::<u32>()
                .map_err(|_| format!("{flag}: not a number"))
        };
        match flag.as_str() {
            "--vsock-port" => listen = Some(Listen::Vsock(number()?)),
            "--unix" => listen = Some(Listen::Unix(value)),
            "--uid" => uid = Some(number()?),
            "--gid" => gid = Some(number()?),
            "--reap-after" => reap_after = number()?,
            _ => return Err(format!("unknown option {flag}")),
        }
    }
    let identity = match (uid, gid) {
        (Some(uid), Some(gid)) => Some(Identity { uid, gid }),
        (None, None) => None,
        _ => return Err("--uid and --gid go together".into()),
    };
    Ok(Options {
        listen: listen.ok_or("--vsock-port or --unix is required")?,
        identity,
        reap_after,
    })
}

fn main() {
    let options = match parse_options(std::env::args().skip(1)) {
        Ok(options) => options,
        Err(message) => {
            eprintln!("t3-vm-agent: {message}");
            std::process::exit(2);
        }
    };
    if options.identity.is_some()
        && let Err(error) = session::protect_from_oom()
    {
        eprintln!("t3-vm-agent: oom score: {error}");
    }
    session::spawn_reaper(options.reap_after);
    let result = match options.listen {
        Listen::Vsock(port) => serve_vsock(port, options.identity),
        Listen::Unix(path) => serve_unix(&path, options.identity),
    };
    if let Err(error) = result {
        eprintln!("t3-vm-agent: {error}");
        std::process::exit(1);
    }
}

fn spawn_session(stream: UnixStream, identity: Option<Identity>) {
    thread::spawn(move || {
        if let Err(error) = session::serve(stream, identity) {
            eprintln!("t3-vm-agent: connection: {error}");
        }
    });
}

/// One line on stdout once connections are accepted; tests wait for it.
fn announce_ready() {
    println!("ready");
}

fn serve_unix(path: &str, identity: Option<Identity>) -> io::Result<()> {
    let _ = std::fs::remove_file(path);
    let listener = UnixListener::bind(path)?;
    announce_ready();
    for stream in listener.incoming() {
        spawn_session(stream?, identity);
    }
    Ok(())
}

fn serve_vsock(port: u32, identity: Option<Identity>) -> io::Result<()> {
    // SAFETY: plain socket calls; every descriptor is owned once created.
    unsafe {
        let listener = libc::socket(libc::AF_VSOCK, libc::SOCK_STREAM | libc::SOCK_CLOEXEC, 0);
        if listener < 0 {
            return Err(io::Error::last_os_error());
        }
        let mut address: libc::sockaddr_vm = std::mem::zeroed();
        address.svm_family = libc::AF_VSOCK as libc::sa_family_t;
        address.svm_port = port;
        address.svm_cid = VMADDR_CID_ANY;
        let length = std::mem::size_of::<libc::sockaddr_vm>() as libc::socklen_t;
        if libc::bind(listener, (&raw const address).cast(), length) < 0
            || libc::listen(listener, 64) < 0
        {
            return Err(io::Error::last_os_error());
        }
        announce_ready();
        clock::spawn_restore_watch();
        loop {
            let mut peer: libc::sockaddr_vm = std::mem::zeroed();
            let mut peer_length = length;
            let connection = libc::accept4(
                listener,
                (&raw mut peer).cast(),
                &mut peer_length,
                libc::SOCK_CLOEXEC,
            );
            if connection < 0 {
                let error = io::Error::last_os_error();
                if error.kind() == io::ErrorKind::Interrupted {
                    continue;
                }
                return Err(error);
            }
            let stream = UnixStream::from_raw_fd(connection);
            // The agent runs as root: only the host may reach it, never a guest process over loopback.
            if peer.svm_cid != VMADDR_CID_HOST {
                drop(stream);
                continue;
            }
            spawn_session(stream, identity);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(args: &[&str]) -> Result<Options, String> {
        parse_options(args.iter().map(|arg| arg.to_string()))
    }

    #[test]
    fn parses_options() {
        let options = parse(&["--vsock-port", "1024", "--uid", "1000", "--gid", "1000"]).unwrap();
        assert!(matches!(options.listen, Listen::Vsock(1024)));
        assert!(
            options
                .identity
                .is_some_and(|identity| identity.uid == 1000)
        );
        assert!(parse(&["--uid", "1000"]).is_err());
        assert!(parse(&["--unix", "/tmp/a", "--uid", "1"]).is_err());
    }
}
