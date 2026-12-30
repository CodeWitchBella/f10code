//! The command line, checked strictly: argv may come from anyone who can run the launcher.

use std::ffi::{OsStr, OsString};
use std::os::unix::ffi::OsStrExt;

#[derive(Debug, PartialEq, Eq)]
pub struct Isolated {
    pub slot: u64,
    pub slot_dir: OsString,
    pub firecracker: OsString,
    pub bwrap: OsString,
    pub writable_setup: bool,
}

#[derive(Debug, PartialEq, Eq)]
pub struct Contained {
    pub slot_dir: OsString,
    pub firecracker: OsString,
    pub writable_setup: bool,
}

#[derive(Debug, PartialEq, Eq)]
pub struct Broker {
    pub vm_dir: OsString,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SlotOp {
    Allocate,
    Release,
}

#[derive(Debug, PartialEq, Eq)]
pub struct Slot {
    pub op: SlotOp,
    pub map: OsString,
    pub slots_dir: OsString,
    pub vm: String,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Command {
    Probe,
    Broker(Broker),
    /// `broker install`: the broker's units and uninstall script (setup.rs).
    BrokerInstall,
    Slot(Slot),
    Isolated(Isolated),
    Contained(Contained),
    Confine {
        writable_setup: bool,
    },
}

/// An absolute path with no empty, `.` or `..` component, so it names one place on its face.
fn absolute_path(flag: &str, value: &OsStr) -> Result<OsString, String> {
    let bytes = value.as_bytes();
    let normal = bytes.first() == Some(&b'/')
        && bytes.len() < libc::PATH_MAX as usize
        && bytes[1..]
            .split(|byte| *byte == b'/')
            .all(|part| !part.is_empty() && part != b"." && part != b"..");
    if normal {
        Ok(value.to_owned())
    } else {
        Err(format!(
            "{flag} takes an absolute path without empty, . or .. components"
        ))
    }
}

fn slot(value: &OsStr) -> Result<u64, String> {
    let bytes = value.as_bytes();
    if bytes.is_empty() || bytes.len() > 9 || !bytes.iter().all(u8::is_ascii_digit) {
        return Err("--slot takes a decimal slot number".into());
    }
    Ok(bytes
        .iter()
        .fold(0, |n, digit| n * 10 + u64::from(digit - b'0')))
}

/// Flags each subcommand takes: `true` for those that take a value.
const ISOLATED: &[(&str, bool)] = &[
    ("--slot", true),
    ("--slot-dir", true),
    ("--firecracker", true),
    ("--bwrap", true),
    ("--writable-setup", false),
];
const CONTAINED: &[(&str, bool)] = &[
    ("--slot-dir", true),
    ("--firecracker", true),
    ("--writable-setup", false),
];
const CONFINE: &[(&str, bool)] = &[("--writable-setup", false)];
const BROKER: &[(&str, bool)] = &[("--vm-dir", true)];
const SLOT: &[(&str, bool)] = &[("--map", true), ("--slots-dir", true), ("--vm", true)];

/// Each flag at most once, each value as the next argument; nothing else.
fn flags<'a>(
    allowed: &[(&'static str, bool)],
    args: &'a [OsString],
) -> Result<Vec<(&'static str, Option<&'a OsStr>)>, String> {
    let mut seen: Vec<(&'static str, Option<&'a OsStr>)> = Vec::new();
    let mut rest = args.iter();
    while let Some(arg) = rest.next() {
        let Some(&(flag, takes_value)) = allowed.iter().find(|(name, _)| OsStr::new(name) == arg)
        else {
            return Err(format!("unexpected argument {}", arg.to_string_lossy()));
        };
        if seen.iter().any(|(name, _)| *name == flag) {
            return Err(format!("{flag} given twice"));
        }
        let value = if takes_value {
            Some(
                rest.next()
                    .ok_or_else(|| format!("{flag} needs a value"))?
                    .as_os_str(),
            )
        } else {
            None
        };
        seen.push((flag, value));
    }
    Ok(seen)
}

fn required<'a>(seen: &[(&str, Option<&'a OsStr>)], flag: &str) -> Result<&'a OsStr, String> {
    seen.iter()
        .find_map(|(name, value)| (*name == flag).then_some(*value).flatten())
        .ok_or_else(|| format!("{flag} is required"))
}

fn present(seen: &[(&str, Option<&OsStr>)], flag: &str) -> bool {
    seen.iter().any(|(name, _)| *name == flag)
}

/// `args` excludes argv[0].
pub fn parse(args: &[OsString]) -> Result<Command, String> {
    let (command, rest) = args.split_first().ok_or("a subcommand is required")?;
    match command.as_bytes() {
        b"probe" if rest.is_empty() => Ok(Command::Probe),
        b"probe" => Err("probe takes no arguments".into()),
        b"isolated" => {
            let seen = flags(ISOLATED, rest)?;
            Ok(Command::Isolated(Isolated {
                slot: slot(required(&seen, "--slot")?)?,
                slot_dir: absolute_path("--slot-dir", required(&seen, "--slot-dir")?)?,
                firecracker: absolute_path("--firecracker", required(&seen, "--firecracker")?)?,
                bwrap: absolute_path("--bwrap", required(&seen, "--bwrap")?)?,
                writable_setup: present(&seen, "--writable-setup"),
            }))
        }
        b"contained" => {
            let seen = flags(CONTAINED, rest)?;
            Ok(Command::Contained(Contained {
                slot_dir: absolute_path("--slot-dir", required(&seen, "--slot-dir")?)?,
                firecracker: absolute_path("--firecracker", required(&seen, "--firecracker")?)?,
                writable_setup: present(&seen, "--writable-setup"),
            }))
        }
        b"broker" if rest.first().map(|arg| arg.as_bytes()) == Some(b"install") => {
            if rest.len() > 1 {
                return Err("broker install takes no arguments".into());
            }
            Ok(Command::BrokerInstall)
        }
        b"broker" => {
            let seen = flags(BROKER, rest)?;
            Ok(Command::Broker(Broker {
                vm_dir: absolute_path("--vm-dir", required(&seen, "--vm-dir")?)?,
            }))
        }
        b"slot" => {
            let (op, rest) = rest.split_first().ok_or("slot takes allocate or release")?;
            let op = match op.as_bytes() {
                b"allocate" => SlotOp::Allocate,
                b"release" => SlotOp::Release,
                _ => return Err("slot takes allocate or release".into()),
            };
            let seen = flags(SLOT, rest)?;
            let vm = required(&seen, "--vm")?
                .to_str()
                .filter(|vm| crate::slots::is_vm_id(vm))
                .ok_or("--vm takes a VM id, 16 lowercase hex digits")?;
            Ok(Command::Slot(Slot {
                op,
                map: absolute_path("--map", required(&seen, "--map")?)?,
                slots_dir: absolute_path("--slots-dir", required(&seen, "--slots-dir")?)?,
                vm: vm.to_owned(),
            }))
        }
        b"confine" => {
            let seen = flags(CONFINE, rest)?;
            Ok(Command::Confine {
                writable_setup: present(&seen, "--writable-setup"),
            })
        }
        _ => Err(format!("unknown subcommand {}", command.to_string_lossy())),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::ffi::OsStringExt;

    fn args(list: &[&str]) -> Vec<OsString> {
        list.iter().map(OsString::from).collect()
    }

    fn isolated(extra: &[&str]) -> Result<Command, String> {
        let mut list = vec![
            "isolated",
            "--slot",
            "7",
            "--slot-dir",
            "/home/u/.f10/vm/slots/00007",
            "--firecracker",
            "/home/u/.f10/vm/images/x/firecracker",
            "--bwrap",
            "/home/u/.f10/vm/bwrap",
        ];
        list.extend_from_slice(extra);
        parse(&args(&list))
    }

    #[test]
    fn parses_every_subcommand() {
        assert_eq!(parse(&args(&["probe"])), Ok(Command::Probe));
        assert_eq!(
            isolated(&["--writable-setup"]),
            Ok(Command::Isolated(Isolated {
                slot: 7,
                slot_dir: "/home/u/.f10/vm/slots/00007".into(),
                firecracker: "/home/u/.f10/vm/images/x/firecracker".into(),
                bwrap: "/home/u/.f10/vm/bwrap".into(),
                writable_setup: true,
            }))
        );
        assert_eq!(
            parse(&args(&[
                "contained",
                "--firecracker",
                "/f",
                "--slot-dir",
                "/s"
            ])),
            Ok(Command::Contained(Contained {
                slot_dir: "/s".into(),
                firecracker: "/f".into(),
                writable_setup: false,
            }))
        );
        assert_eq!(
            parse(&args(&["broker", "--vm-dir", "/home/u/vm"])),
            Ok(Command::Broker(Broker {
                vm_dir: "/home/u/vm".into()
            }))
        );
        assert_eq!(
            parse(&args(&[
                "slot",
                "allocate",
                "--map",
                "/home/u/.local/state/f10-vm/isolated-slots",
                "--slots-dir",
                "/home/u/.f10/vm/slots",
                "--vm",
                "0123456789abcdef"
            ])),
            Ok(Command::Slot(Slot {
                op: SlotOp::Allocate,
                map: "/home/u/.local/state/f10-vm/isolated-slots".into(),
                slots_dir: "/home/u/.f10/vm/slots".into(),
                vm: "0123456789abcdef".into(),
            }))
        );
        assert!(matches!(
            parse(&args(&[
                "slot",
                "release",
                "--vm",
                "0123456789abcdef",
                "--slots-dir",
                "/s",
                "--map",
                "/m"
            ])),
            Ok(Command::Slot(Slot {
                op: SlotOp::Release,
                ..
            }))
        ));
        assert_eq!(
            parse(&args(&["confine"])),
            Ok(Command::Confine {
                writable_setup: false
            })
        );
    }

    #[test]
    fn slots_are_plain_decimal() {
        let with_slot = |value: &str| {
            parse(&args(&[
                "isolated",
                "--slot",
                value,
                "--slot-dir",
                "/s",
                "--firecracker",
                "/f",
                "--bwrap",
                "/b",
            ]))
        };
        assert!(matches!(
            with_slot("00012"),
            Ok(Command::Isolated(Isolated { slot: 12, .. }))
        ));
        for bad in ["", "-1", "+1", "1e3", "0x10", " 1", "1 ", "1234567890", "١"] {
            assert!(with_slot(bad).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn refuses_anything_unexpected() {
        assert!(parse(&[]).is_err());
        assert!(parse(&args(&["probe", "--json"])).is_err());
        assert!(parse(&args(&["sh", "-c", "id"])).is_err());
        assert!(isolated(&["--slot", "8"]).is_err(), "a repeated flag");
        assert!(isolated(&["--", "/bin/sh"]).is_err(), "a program to run");
        assert!(isolated(&["--bind", "/", "/"]).is_err(), "a mount");
        assert!(isolated(&["--slot-dir=/tmp"]).is_err(), "a joined value");
        assert!(
            parse(&args(&["isolated", "--slot", "1"])).is_err(),
            "missing flags"
        );
        assert!(parse(&args(&["contained", "--slot-dir", "/s", "--firecracker"])).is_err());
        assert!(parse(&args(&[
            "contained",
            "--slot-dir",
            "/s",
            "--firecracker",
            "/f",
            "--slot",
            "1"
        ]))
        .is_err());
        assert!(parse(&args(&["confine", "--slot-dir", "/"])).is_err());
        assert!(parse(&args(&["broker"])).is_err());
        assert!(parse(&args(&["broker", "--vm-dir", "vm"])).is_err());
        assert!(parse(&args(&["broker", "--vm-dir", "/vm", "--slot", "1"])).is_err());
        let slot = |op: &str, vm: &str, extra: &[&str]| {
            let mut list = vec![op, "--map", "/m", "--slots-dir", "/s", "--vm", vm];
            list.extend_from_slice(extra);
            list.insert(0, "slot");
            parse(&args(&list))
        };
        assert!(slot("allocate", "0123456789abcdef", &[]).is_ok());
        assert!(slot("list", "0123456789abcdef", &[]).is_err());
        for bad in ["0123456789ABCDEF", "0123456789abcde", "../../../etc", ""] {
            assert!(slot("allocate", bad, &[]).is_err(), "{bad:?}");
        }
        assert!(slot("allocate", "0123456789abcdef", &["--capacity", "9"]).is_err());
        assert!(parse(&args(&["slot"])).is_err());
        assert!(parse(&args(&[
            "slot",
            "allocate",
            "--map",
            "m",
            "--slots-dir",
            "/s",
            "--vm",
            "0123456789abcdef"
        ]))
        .is_err());
    }

    #[test]
    fn paths_must_be_absolute_and_normal() {
        let with_dir = |value: OsString| {
            parse(&[
                "contained".into(),
                "--slot-dir".into(),
                value,
                "--firecracker".into(),
                "/f".into(),
            ])
        };
        assert!(with_dir("/home/u/slot".into()).is_ok());
        assert!(with_dir(OsString::from_vec(b"/home/\xff/slot".to_vec())).is_ok());
        for bad in [
            "",
            "/",
            "relative/slot",
            "./slot",
            "/home//slot",
            "/home/u/",
            "/home/./slot",
            "/home/../etc",
            "/home/u/..",
        ] {
            assert!(with_dir(bad.into()).is_err(), "{bad:?}");
        }
        assert!(with_dir(format!("/{}", "a".repeat(5000)).into()).is_err());
    }

    #[test]
    fn broker_install_takes_no_arguments() {
        assert_eq!(
            parse(&args(&["broker", "install"])),
            Ok(Command::BrokerInstall)
        );
        assert!(parse(&args(&["broker", "install", "--vm-dir", "/x"])).is_err());
        assert_eq!(
            parse(&args(&["broker", "--vm-dir", "/x/vm"])),
            Ok(Command::Broker(Broker {
                vm_dir: "/x/vm".into()
            }))
        );
    }
}
