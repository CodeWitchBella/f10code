//! Hand-rolled argv parsing (no clap): `f10-gateway <command> [flags]`. Usage errors exit 2.

use std::ffi::{OsStr, OsString};
use std::os::fd::RawFd;
use std::path::PathBuf;
use std::time::Duration;

pub const USAGE: &str = "\
usage: f10-gateway <command> [flags]

  run --link-fd N --state DIR --node-state DIR [--parent-fd N] [--pass-fd N,N] -- NODE ARGS...
  pair [--ttl 30m] [--label L] [--scopes a,b] [--json]
  devices [--json]
  revoke ID
  config get
  config set KEY VALUE | config set KEY --stdin
  status [--json]
  service install -- T3 ARGS... | service uninstall | service status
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
    ServiceStatus {
        state: Option<PathBuf>,
    },
    Version,
    Help,
}

#[derive(Debug, PartialEq, Eq)]
pub struct RunArgs {
    pub link_fd: RawFd,
    pub parent_fd: Option<RawFd>,
    pub pass_fds: Vec<RawFd>,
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
                    "--state" => state = Some(args.path(&flag)?),
                    "--ttl" => ttl = Some(parse_ttl(&args.value(&flag)?)?),
                    "--label" => label = Some(args.value(&flag)?),
                    "--scopes" => scopes = Some(split_list(&args.value(&flag)?)),
                    "--json" => json = true,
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
                    "--state" => state = Some(args.path(&flag)?),
                    "--json" => json = true,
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
                    "--state" => state = Some(args.path(&arg)?),
                    _ if arg.starts_with('-') => return unknown(&arg),
                    _ => positional.push(arg),
                }
            }
            match <[String; 1]>::try_from(positional) {
                Ok([id]) => Ok(Command::Revoke { state, id }),
                Err(_) => err("revoke takes one ID"),
            }
        }
        "config" => parse_config(args),
        "service" => parse_service(args),
        _ => err(format!("unknown command {command}")),
    }
}

fn parse_run(mut args: Args) -> Result<RunArgs, UsageError> {
    let (mut link_fd, mut parent_fd, mut pass_fds, mut state, mut node_state) =
        (None, None, Vec::new(), None, None);
    #[cfg(feature = "dev")]
    let mut dev = false;
    loop {
        let Some(flag) = args.next_str()? else {
            return err("run needs `-- NODE ARGS...`");
        };
        match flag.as_str() {
            "--" => break,
            "--link-fd" => link_fd = Some(parse_fd(&args.value(&flag)?)?),
            "--parent-fd" => parent_fd = Some(parse_fd(&args.value(&flag)?)?),
            "--pass-fd" => {
                pass_fds = split_list(&args.value(&flag)?)
                    .iter()
                    .map(|fd| parse_fd(fd))
                    .collect::<Result<_, _>>()?
            }
            "--state" => state = Some(args.path(&flag)?),
            "--node-state" => node_state = Some(args.path(&flag)?),
            #[cfg(feature = "dev")]
            "--dev" => dev = true,
            _ => return unknown(&flag),
        }
    }
    let node: Vec<OsString> = args.0.collect();
    if node.is_empty() {
        return err("run needs a Node command after `--`");
    }
    Ok(RunArgs {
        link_fd: link_fd.map_or_else(|| err("run needs --link-fd"), Ok)?,
        parent_fd,
        pass_fds,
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
            "--state" => state = Some(args.path(&arg)?),
            "--stdin" => stdin = true,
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
        return err("usage: service install|uninstall|status");
    };
    let mut state = None;
    let mut command = None;
    while let Some(flag) = args.next_str()? {
        match flag.as_str() {
            "--state" => state = Some(args.path(&flag)?),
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
        ("install", _) => err("service install needs `-- T3 ARGS...`"),
        ("uninstall", None) => Ok(Command::ServiceUninstall { state }),
        ("status", None) => Ok(Command::ServiceStatus { state }),
        _ => err("usage: service install|uninstall|status"),
    }
}

/// `30s`, `30m`, `2h` or `7d`.
fn parse_ttl(text: &str) -> Result<Duration, UsageError> {
    let invalid = || UsageError(format!("invalid --ttl {text} (use e.g. 30m, 2h, 7d)"));
    let unit = match text.chars().last() {
        Some('s') => 1,
        Some('m') => 60,
        Some('h') => 3600,
        Some('d') => 86400,
        _ => return Err(invalid()),
    };
    let count: u64 = text[..text.len() - 1].parse().map_err(|_| invalid())?;
    match count.checked_mul(unit) {
        Some(seconds) if seconds > 0 => Ok(Duration::from_secs(seconds)),
        _ => Err(invalid()),
    }
}

fn parse_fd(text: &str) -> Result<RawFd, UsageError> {
    match text.parse::<RawFd>() {
        Ok(fd) if fd >= 0 => Ok(fd),
        _ => err(format!("invalid file descriptor {text}")),
    }
}

fn split_list(text: &str) -> Vec<String> {
    text.split(',')
        .filter(|item| !item.is_empty())
        .map(str::to_owned)
        .collect()
}

fn unknown<T>(flag: &str) -> Result<T, UsageError> {
    err(format!("unknown flag {flag}"))
}

struct Args(std::vec::IntoIter<OsString>);

impl Args {
    fn next_str(&mut self) -> Result<Option<String>, UsageError> {
        self.0.next().map(utf8).transpose()
    }

    fn value(&mut self, flag: &str) -> Result<String, UsageError> {
        self.next_str()?
            .map_or_else(|| err(format!("{flag} needs a value")), Ok)
    }

    fn path(&mut self, flag: &str) -> Result<PathBuf, UsageError> {
        self.0
            .next()
            .map(PathBuf::from)
            .map_or_else(|| err(format!("{flag} needs a value")), Ok)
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
            &["--parent-fd", "9", "--pass-fd", "3,4,5,6,7"],
            &["--", "/app/server/t3", "--bootstrap-fd", "3"],
        ]
        .concat();
        let Ok(Command::Run(run)) = parse_str(&args) else {
            panic!("{:?}", parse_str(&args));
        };
        assert_eq!(run.link_fd, 8);
        assert_eq!(run.parent_fd, Some(9));
        assert_eq!(run.pass_fds, [3, 4, 5, 6, 7]);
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
}
