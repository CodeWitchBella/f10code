//! Hand-rolled argv parsing (no clap): `f10-gateway <command> [flags]`. Usage errors exit 2.

pub mod admin;
pub mod json;

use std::ffi::{OsStr, OsString};
use std::os::fd::RawFd;
use std::path::PathBuf;
use std::time::Duration;

use crate::store::is_share_id;

pub const USAGE: &str = "\
usage: f10-gateway <command> [flags]

  run --link-fd N --state DIR --node-state DIR [--parent-fd N] [--pass-fd N,N]
      [--bootstrap-fd N] -- NODE ARGS...
  pair [--ttl 30m] [--label L] [--scopes a,b] [--json]
  devices [--json]
  revoke ID
  config get
  config set KEY VALUE | config set KEY --stdin
  status [--json]
  service install -- T3 __service-launcher | service uninstall | service restart | service status
  --version

Every command but --version takes --state DIR.";

#[derive(Debug, PartialEq, Eq)]
pub enum Command {
    Run(RunArgs),
    Pair {
        state: Option<PathBuf>,
        ttl: Option<Duration>,
        label: Option<String>,
        scopes: Option<Vec<String>>,
        json: bool,
    },
    Devices {
        state: Option<PathBuf>,
        json: bool,
    },
    Revoke {
        state: Option<PathBuf>,
        id: String,
    },
    ConfigGet {
        state: Option<PathBuf>,
    },
    ConfigSet {
        state: Option<PathBuf>,
        key: String,
        /// `None` = read the value from stdin (`--stdin`), so a token never sits in argv.
        value: Option<String>,
    },
    Status {
        state: Option<PathBuf>,
        json: bool,
    },
    ServiceInstall {
        state: Option<PathBuf>,
        command: Vec<OsString>,
    },
    ServiceUninstall {
        state: Option<PathBuf>,
    },
    ServiceRestart {
        state: Option<PathBuf>,
    },
    ServiceStatus {
        state: Option<PathBuf>,
    },
    /// What the running gateway asks of a new one before it installs it.
    SelfCheck {
        state: PathBuf,
    },
    Version,
    Help,
}

#[derive(Debug, PartialEq, Eq)]
pub struct RunArgs {
    pub link_fd: RawFd,
    pub parent_fd: Option<RawFd>,
    pub pass_fds: Vec<RawFd>,
    /// Read once at startup; every Node gets a copy on the same number.
    pub bootstrap_fd: Option<RawFd>,
    pub state: PathBuf,
    pub node_state: PathBuf,
    /// No fence; Node keeps its loopback port and direct auth (design §12).
    #[cfg(feature = "dev")]
    pub dev: bool,
    /// Node's argv, after `--`; never empty.
    pub node: Vec<OsString>,
}

#[derive(Debug, PartialEq, Eq)]
pub struct UsageError(pub String);

/// Config keys whose value is a secret: only `--stdin` sets them, so they never sit in argv
/// (`/proc/<pid>/cmdline`, shell history).
const SECRET_KEYS: &[&str] = &["ntfy-token"];

/// The longest pairing link, as `f10-auth` caps it (10080 minutes).
const MAX_TTL: Duration = Duration::from_secs(7 * 24 * 3600);

impl std::fmt::Display for UsageError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

fn err<T>(message: impl Into<String>) -> Result<T, UsageError> {
    Err(UsageError(message.into()))
}

/// Parses argv without the program name.
pub fn parse(args: impl IntoIterator<Item = OsString>) -> Result<Command, UsageError> {
    let mut args = Args(args.into_iter().collect::<Vec<_>>().into_iter());
    let Some(command) = args.next_str()? else {
        return Ok(Command::Help);
    };
    match command.as_str() {
        "--version" | "version" => args.end().map(|()| Command::Version),
        "--help" | "-h" | "help" => Ok(Command::Help),
        "run" => parse_run(args).map(Command::Run),
        "pair" => {
            let (mut state, mut ttl, mut label, mut scopes, mut json) =
                (None, None, None, None, false);
            while let Some(flag) = args.next_str()? {
                match flag.as_str() {
                    "--state" => once(&mut state, &flag, args.path(&flag)?)?,
                    "--ttl" => once(&mut ttl, &flag, parse_ttl(&args.value(&flag)?)?)?,
                    "--label" => once(&mut label, &flag, args.value(&flag)?)?,
                    "--scopes" => {
                        once(&mut scopes, &flag, split_list(&flag, &args.value(&flag)?)?)?
                    }
                    "--json" => switch(&mut json, &flag)?,
                    _ => return unknown(&flag),
                }
            }
            Ok(Command::Pair {
                state,
                ttl,
                label,
                scopes,
                json,
            })
        }
        "devices" | "status" => {
            let (mut state, mut json) = (None, false);
            while let Some(flag) = args.next_str()? {
                match flag.as_str() {
                    "--state" => once(&mut state, &flag, args.path(&flag)?)?,
                    "--json" => switch(&mut json, &flag)?,
                    _ => return unknown(&flag),
                }
            }
            Ok(if command == "devices" {
                Command::Devices { state, json }
            } else {
                Command::Status { state, json }
            })
        }
        "revoke" => {
            let mut state = None;
            let mut positional = Vec::new();
            while let Some(arg) = args.next_str()? {
                match arg.as_str() {
                    "--state" => once(&mut state, &arg, args.path(&arg)?)?,
                    // A guest's id is random base64url, so it may start with a dash.
                    _ if arg.starts_with('-') && !is_share_id(&arg) => return unknown(&arg),
                    _ => positional.push(arg),
                }
            }
            match <[String; 1]>::try_from(positional) {
                Ok([id]) => Ok(Command::Revoke { state, id }),
                Err(_) => err("revoke takes one ID"),
            }
        }
        "self-check" => {
            let mut state = None;
            while let Some(flag) = args.next_str()? {
                match flag.as_str() {
                    "--state" => once(&mut state, &flag, args.path(&flag)?)?,
                    _ => return unknown(&flag),
                }
            }
            match state {
                Some(state) => Ok(Command::SelfCheck { state }),
                None => err("self-check needs --state"),
            }
        }
        "config" => parse_config(args),
        "service" => parse_service(args),
        _ => err(format!("unknown command {command}")),
    }
}

fn parse_run(mut args: Args) -> Result<RunArgs, UsageError> {
    let (mut link_fd, mut parent_fd, mut pass_fds, mut bootstrap_fd, mut state, mut node_state) =
        (None, None, None, None, None, None);
    #[cfg(feature = "dev")]
    let mut dev = false;
    loop {
        let Some(flag) = args.next_str()? else {
            return err("run needs `-- NODE ARGS...`");
        };
        match flag.as_str() {
            "--" => break,
            "--link-fd" => once(&mut link_fd, &flag, parse_fd(&args.value(&flag)?)?)?,
            "--parent-fd" => once(&mut parent_fd, &flag, parse_fd(&args.value(&flag)?)?)?,
            "--bootstrap-fd" => once(&mut bootstrap_fd, &flag, parse_fd(&args.value(&flag)?)?)?,
            "--pass-fd" => {
                let fds = split_list(&flag, &args.value(&flag)?)?
                    .iter()
                    .map(|fd| parse_fd(fd))
                    .collect::<Result<Vec<_>, _>>()?;
                once(&mut pass_fds, &flag, fds)?;
            }
            "--state" => once(&mut state, &flag, args.path(&flag)?)?,
            "--node-state" => once(&mut node_state, &flag, args.path(&flag)?)?,
            #[cfg(feature = "dev")]
            "--dev" => switch(&mut dev, &flag)?,
            _ => return unknown(&flag),
        }
    }
    let node: Vec<OsString> = args.0.collect();
    if node.is_empty() {
        return err("run needs a Node command after `--`");
    }
    let link_fd = link_fd.map_or_else(|| err("run needs --link-fd"), Ok)?;
    let pass_fds = pass_fds.unwrap_or_default();
    let mut fds: Vec<RawFd> = [link_fd]
        .into_iter()
        .chain(parent_fd)
        .chain(bootstrap_fd)
        .chain(pass_fds.iter().copied())
        .collect();
    fds.sort_unstable();
    if fds.windows(2).any(|pair| pair[0] == pair[1]) {
        return err(
            "--link-fd, --parent-fd, --bootstrap-fd and --pass-fd must name different descriptors",
        );
    }
    Ok(RunArgs {
        link_fd,
        parent_fd,
        pass_fds,
        bootstrap_fd,
        state: state.map_or_else(|| err("run needs --state"), Ok)?,
        node_state: node_state.map_or_else(|| err("run needs --node-state"), Ok)?,
        #[cfg(feature = "dev")]
        dev,
        node,
    })
}

fn parse_config(mut args: Args) -> Result<Command, UsageError> {
    let mut state = None;
    let mut stdin = false;
    let mut positional = Vec::new();
    while let Some(arg) = args.next_str()? {
        match arg.as_str() {
            "--state" => once(&mut state, &arg, args.path(&arg)?)?,
            "--stdin" => switch(&mut stdin, &arg)?,
            _ if arg.starts_with('-') => return unknown(&arg),
            _ => positional.push(arg),
        }
    }
    let mut positional = positional.into_iter();
    match (positional.next().as_deref(), stdin) {
        (Some("get"), false) if positional.len() == 0 => Ok(Command::ConfigGet { state }),
        (Some("set"), _) => {
            let (key, value) = (positional.next(), positional.next());
            match (key, value, stdin, positional.next()) {
                (Some(key), Some(_), false, None) if SECRET_KEYS.contains(&key.as_str()) => {
                    err(format!(
                        "config set {key} reads the value from stdin: config set {key} --stdin"
                    ))
                }
                (Some(key), Some(value), false, None) => Ok(Command::ConfigSet {
                    state,
                    key,
                    value: Some(value),
                }),
                (Some(key), None, true, None) => Ok(Command::ConfigSet {
                    state,
                    key,
                    value: None,
                }),
                _ => err("usage: config set KEY VALUE | config set KEY --stdin"),
            }
        }
        _ => err("usage: config get | config set KEY VALUE | config set KEY --stdin"),
    }
}

fn parse_service(mut args: Args) -> Result<Command, UsageError> {
    let Some(action) = args.next_str()? else {
        return err("usage: service install|uninstall|restart|status");
    };
    let mut state = None;
    let mut command = None;
    while let Some(flag) = args.next_str()? {
        match flag.as_str() {
            "--state" => once(&mut state, &flag, args.path(&flag)?)?,
            "--" if action == "install" => {
                command = Some(args.0.by_ref().collect::<Vec<_>>());
            }
            _ => return unknown(&flag),
        }
    }
    match (action.as_str(), command) {
        ("install", Some(command)) if !command.is_empty() => {
            Ok(Command::ServiceInstall { state, command })
        }
        ("install", _) => err("service install needs `-- T3 __service-launcher`"),
        ("uninstall", None) => Ok(Command::ServiceUninstall { state }),
        ("restart", None) => Ok(Command::ServiceRestart { state }),
        ("status", None) => Ok(Command::ServiceStatus { state }),
        _ => err("usage: service install|uninstall|restart|status"),
    }
}

/// `30s`, `30m`, `2h` or `7d`: more than zero, at most [`MAX_TTL`].
fn parse_ttl(text: &str) -> Result<Duration, UsageError> {
    let invalid = || {
        UsageError(format!(
            "invalid --ttl {text} (use e.g. 30m, 2h, 7d; at most 7d)"
        ))
    };
    let (unit, count) = match text.chars().last() {
        Some('s') => (1, &text[..text.len() - 1]),
        Some('m') => (60, &text[..text.len() - 1]),
        Some('h') => (3600, &text[..text.len() - 1]),
        Some('d') => (86400, &text[..text.len() - 1]),
        _ => return Err(invalid()),
    };
    if count.is_empty() || !count.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err(invalid());
    }
    let count: u64 = count.parse().map_err(|_| invalid())?;
    match count.checked_mul(unit).map(Duration::from_secs) {
        Some(ttl) if !ttl.is_zero() && ttl <= MAX_TTL => Ok(ttl),
        _ => Err(invalid()),
    }
}

/// 0–2 are stdio: framing the link onto stdout, or closing over stdin, would be silent damage.
fn parse_fd(text: &str) -> Result<RawFd, UsageError> {
    match text.parse::<RawFd>() {
        Ok(fd) if fd >= 3 && text.bytes().all(|byte| byte.is_ascii_digit()) => Ok(fd),
        _ => err(format!(
            "invalid file descriptor {text} (must be 3 or more)"
        )),
    }
}

/// A non-empty comma-separated list without empty items.
fn split_list(flag: &str, text: &str) -> Result<Vec<String>, UsageError> {
    let items: Vec<String> = text.split(',').map(str::to_owned).collect();
    if items.iter().any(String::is_empty) {
        return err(format!(
            "{flag} takes a comma-separated list without empty items"
        ));
    }
    Ok(items)
}

fn once<T>(slot: &mut Option<T>, flag: &str, value: T) -> Result<(), UsageError> {
    match slot.replace(value) {
        None => Ok(()),
        Some(_) => err(format!("{flag} given twice")),
    }
}

fn switch(set: &mut bool, flag: &str) -> Result<(), UsageError> {
    match std::mem::replace(set, true) {
        false => Ok(()),
        true => err(format!("{flag} given twice")),
    }
}

fn unknown<T>(flag: &str) -> Result<T, UsageError> {
    err(format!("unknown flag {flag}"))
}

struct Args(std::vec::IntoIter<OsString>);

impl Args {
    fn next_str(&mut self) -> Result<Option<String>, UsageError> {
        self.0.next().map(utf8).transpose()
    }

    /// A flag's value; one that starts with `-` is refused rather than taken, so a missing value
    /// can't swallow the next flag (`pair --label --json`).
    fn value(&mut self, flag: &str) -> Result<String, UsageError> {
        match self.next_str()? {
            Some(value) if !value.starts_with('-') => Ok(value),
            _ => err(format!("{flag} needs a value")),
        }
    }

    fn path(&mut self, flag: &str) -> Result<PathBuf, UsageError> {
        match self.0.next() {
            Some(path) if !path.as_encoded_bytes().starts_with(b"-") => Ok(PathBuf::from(path)),
            _ => err(format!("{flag} needs a value")),
        }
    }

    fn end(&mut self) -> Result<(), UsageError> {
        match self.next_str()? {
            None => Ok(()),
            Some(extra) => err(format!("unexpected argument {extra}")),
        }
    }
}

fn utf8(arg: OsString) -> Result<String, UsageError> {
    arg.into_string().map_err(|arg| {
        UsageError(format!(
            "argument is not UTF-8: {}",
            OsStr::new(&arg).display()
        ))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse_str(args: &[&str]) -> Result<Command, UsageError> {
        parse(args.iter().map(OsString::from))
    }

    const RUN: &[&str] = &[
        "run",
        "--link-fd",
        "8",
        "--state",
        "/s",
        "--node-state",
        "/n",
    ];

    #[test]
    fn run_takes_fds_states_and_node_argv() {
        let args = [
            RUN,
            &["--parent-fd", "9", "--pass-fd", "4,5,6,7"],
            &["--bootstrap-fd", "3"],
            &["--", "/app/server/t3", "--bootstrap-fd", "3"],
        ]
        .concat();
        let Ok(Command::Run(run)) = parse_str(&args) else {
            panic!("{:?}", parse_str(&args));
        };
        assert_eq!(run.link_fd, 8);
        assert_eq!(run.parent_fd, Some(9));
        assert_eq!(run.pass_fds, [4, 5, 6, 7]);
        assert_eq!(run.bootstrap_fd, Some(3));
        assert_eq!(run.state, PathBuf::from("/s"));
        assert_eq!(run.node_state, PathBuf::from("/n"));
        assert_eq!(run.node, ["/app/server/t3", "--bootstrap-fd", "3"]);
    }

    #[test]
    fn run_refuses_missing_pieces() {
        assert!(parse_str(RUN).is_err());
        assert!(parse_str(&[RUN, &["--"]].concat()).is_err());
        assert!(parse_str(&["run", "--state", "/s", "--node-state", "/n", "--", "t3"]).is_err());
        assert!(parse_str(&[RUN, &["--link-fd", "-1", "--", "t3"]].concat()).is_err());
    }

    #[cfg(not(feature = "dev"))]
    #[test]
    fn release_refuses_dev() {
        assert_eq!(
            parse_str(&[RUN, &["--dev", "--", "t3"]].concat()),
            Err(UsageError("unknown flag --dev".into()))
        );
    }

    #[cfg(feature = "dev")]
    #[test]
    fn dev_build_takes_dev() {
        let Ok(Command::Run(run)) = parse_str(&[RUN, &["--dev", "--", "t3"]].concat()) else {
            panic!();
        };
        assert!(run.dev);
    }

    #[test]
    fn admin_commands() {
        assert_eq!(
            parse_str(&["pair", "--ttl", "30m", "--scopes", "a,b", "--json"]),
            Ok(Command::Pair {
                state: None,
                ttl: Some(Duration::from_secs(1800)),
                label: None,
                scopes: Some(vec!["a".into(), "b".into()]),
                json: true,
            })
        );
        assert_eq!(
            parse_str(&["revoke", "--state", "/s", "abc"]),
            Ok(Command::Revoke {
                state: Some("/s".into()),
                id: "abc".into()
            })
        );
        assert_eq!(
            parse_str(&["revoke", "-_AAAAAAAAAAAAAAAAAAAA"]),
            Ok(Command::Revoke {
                state: None,
                id: "-_AAAAAAAAAAAAAAAAAAAA".into()
            })
        );
        assert_eq!(
            parse_str(&["config", "set", "ntfy-token", "--stdin"]),
            Ok(Command::ConfigSet {
                state: None,
                key: "ntfy-token".into(),
                value: None
            })
        );
        assert_eq!(
            parse_str(&["service", "install", "--", "/v/t3", "__service-launcher"]),
            Ok(Command::ServiceInstall {
                state: None,
                command: vec!["/v/t3".into(), "__service-launcher".into()]
            })
        );
        assert_eq!(
            parse_str(&["service", "restart"]),
            Ok(Command::ServiceRestart { state: None })
        );
        assert_eq!(parse_str(&["--version"]), Ok(Command::Version));
        assert!(parse_str(&["pair", "--ttl", "0m"]).is_err());
        assert!(parse_str(&["pair", "--ttl", "30"]).is_err());
        assert!(parse_str(&["revoke"]).is_err());
        assert!(parse_str(&["config", "set", "k"]).is_err());
        assert!(parse_str(&["config", "set", "k", "v", "--stdin"]).is_err());
        assert!(parse_str(&["service", "install"]).is_err());
        assert!(parse_str(&["devices", "--bogus"]).is_err());
        assert!(parse_str(&["bogus"]).is_err());
    }

    fn refused(args: &[&str]) -> String {
        match parse_str(args) {
            Err(UsageError(message)) => message,
            parsed => panic!("{args:?} parsed as {parsed:?}"),
        }
    }

    #[test]
    fn run_refuses_stdio_and_shared_fds() {
        let run = |fds: &[&str]| {
            refused(
                &[
                    &["run", "--state", "/s", "--node-state", "/n"],
                    fds,
                    &["--", "t3"],
                ]
                .concat(),
            )
        };
        for (fds, expected) in [
            (&["--link-fd", "1"][..], "invalid file descriptor 1"),
            (&["--link-fd", "+8"], "invalid file descriptor +8"),
            (
                &["--link-fd", "8", "--parent-fd", "2"],
                "invalid file descriptor 2",
            ),
            (
                &["--link-fd", "8", "--pass-fd", "0,3"],
                "invalid file descriptor 0",
            ),
            (
                &["--link-fd", "8", "--parent-fd", "8"],
                "different descriptors",
            ),
            (
                &["--link-fd", "8", "--pass-fd", "4,8"],
                "different descriptors",
            ),
            (
                &["--link-fd", "8", "--parent-fd", "4", "--pass-fd", "4"],
                "different descriptors",
            ),
            (
                &["--link-fd", "8", "--pass-fd", "4,4"],
                "different descriptors",
            ),
            (&["--link-fd", "8", "--pass-fd", ""], "without empty items"),
        ] {
            assert!(run(fds).contains(expected), "{fds:?}: {}", run(fds));
        }
    }

    #[test]
    fn refuses_repeated_flags() {
        for args in [
            &[RUN, &["--state", "/t", "--", "t3"]].concat()[..],
            &[RUN, &["--link-fd", "9", "--", "t3"]].concat(),
            &[RUN, &["--pass-fd", "3", "--pass-fd", "4", "--", "t3"]].concat(),
            &["pair", "--json", "--json"],
            &["pair", "--ttl", "1m", "--ttl", "2m"],
            &["pair", "--label", "a", "--label", "b"],
            &["devices", "--state", "/a", "--state", "/b"],
            &["revoke", "--state", "/a", "--state", "/b", "id"],
            &["config", "set", "k", "--stdin", "--stdin"],
            &["service", "status", "--state", "/a", "--state", "/b"],
        ] {
            assert!(
                refused(args).ends_with("given twice"),
                "{args:?}: {}",
                refused(args)
            );
        }
    }

    #[test]
    fn flag_values_are_not_flags() {
        assert_eq!(
            refused(&["pair", "--label", "--json"]),
            "--label needs a value"
        );
        assert_eq!(
            refused(&["pair", "--state", "--json"]),
            "--state needs a value"
        );
        assert_eq!(refused(&["pair", "--ttl"]), "--ttl needs a value");
        for scopes in ["", ",", "a,", "a,,b"] {
            assert!(refused(&["pair", "--scopes", scopes]).contains("without empty items"));
        }
    }

    #[test]
    fn ttl_is_positive_and_at_most_seven_days() {
        let ttl = |text: &str| match parse_str(&["pair", "--ttl", text]) {
            Ok(Command::Pair { ttl, .. }) => ttl,
            _ => None,
        };
        assert_eq!(ttl("30s"), Some(Duration::from_secs(30)));
        assert_eq!(ttl("7d"), Some(MAX_TTL));
        assert_eq!(ttl("10080m"), Some(MAX_TTL));
        assert_eq!(ttl("168h"), Some(MAX_TTL));
        for text in [
            "10081m",
            "8d",
            "604801s",
            "0s",
            "+30m",
            "30",
            "m",
            "1.5h",
            "99999999999999999999d",
            "30M",
            "3é",
            "é",
        ] {
            assert_eq!(ttl(text), None, "{text}");
        }
    }

    #[test]
    fn secrets_only_from_stdin() {
        assert!(refused(&["config", "set", "ntfy-token", "tk_secret"]).contains("--stdin"));
        assert_eq!(
            parse_str(&["config", "set", "ntfy-url", "https://ntfy.example"]),
            Ok(Command::ConfigSet {
                state: None,
                key: "ntfy-url".into(),
                value: Some("https://ntfy.example".into()),
            })
        );
    }
}
