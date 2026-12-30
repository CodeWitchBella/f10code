//! `broker`: VM unit control for a sandboxed F10 Code server, one connection per socket
//! activation (`Accept=yes`). It does over its socket what `SystemdUnits`
//! (`packages/vm-firecracker/src/systemdUnits.ts`) does over the user manager's, for `f10-vm-*`
//! units only, and treats every request as hostile: the caller names a unit and a slot number,
//! never a path, program, argument or unit property.
//!
//! Wire format: JSON objects, one per line. The broker sends `hello` first; the client sends one
//! request with `protocol` (refused unless it is [`PROTOCOL`]) and `op`; the broker answers with
//! `done`, `units`, `unit` or `host` (`probe`), or for `watch` with `watching` and then events until the client
//! hangs up, or with `error` (a launcher-style `code`) and closes.
//!
//! Slots come from the user's slot map (slots.rs), which the sandbox can't see: `allocate`,
//! `release` and `slots` work it for the broker's own `vm/slots`, and `start` runs only the slot
//! the map gives that VM there, holding the map's lock until systemd has loaded the unit.
//! `grantVm`, `grantSnapshot` and `restrictRun` set that slot's ACLs for the VM's uid, which the
//! sandbox can't name, on descriptors opened beneath the slot folder (slot_acl.rs).

use std::ffi::{OsStr, OsString};
use std::io::{Read, Write};
use std::os::fd::{AsFd, FromRawFd, OwnedFd};
use std::os::unix::ffi::{OsStrExt, OsStringExt};
use std::os::unix::net::UnixStream;
use std::path::Path;
use std::time::{Duration, Instant};

use crate::args::Broker;
use crate::dbus::{self, BusError, Connection, Value};
use crate::slots::{self, SLOT_LIMIT};
use crate::{
    caller_ranges, failure, ids, open_slot_dir, sys, Failure, EXIT_IDS, EXIT_SYSTEM, EXIT_USAGE,
};
use crate::{host_probe, json, setup, slot_acl};

/// The one protocol this broker speaks; servers list the numbers they work with.
pub const PROTOCOL: u64 = 1;

/// The user manager couldn't be reached, or the connection broke (`SystemdConnectError`).
const EXIT_CONNECT: i32 = 73;
/// A method call failed (`SystemdCallError`).
const EXIT_CALL: i32 = 74;
/// A job ended other than `done` (`SystemdJobError`).
const EXIT_JOB: i32 = 75;
/// `start` of a slot the slot map doesn't give that VM in this home, or `watch` of a VM the map
/// doesn't place here.
const EXIT_NOT_ASSIGNED: i32 = 78;
/// The broker's home gets at most this fraction of the user's slots, so a compromised sandbox
/// filling its own can't leave host servers `full`; half of useradd's 65536 ids is 16384 VMs.
const BROKER_SHARE_DIVISOR: u64 = 2;

/// Root's launcher (Ubuntu's apt package), whose AppArmor profile grants user namespaces.
const SYSTEM_LAUNCHER: &str = "/usr/libexec/f10-vm/f10-vm-launch";
/// Firecracker's sockets keep their group bits, the ACL mask, so the user's entry they inherit
/// from run/'s default ACL takes effect.
const UMASK: u32 = 0o007;
const KEYRING_MODE: &str = "private";
const DESCRIPTION: &str = "F10 Code VM";
/// The start job fails when the binary can't be executed.
const UNIT_TYPE: &str = "exec";
const COLLECT_MODE: &str = "inactive-or-failed";
const UNIT_PATTERN: &str = "f10-vm-*";

const MANAGER_PATH: &str = "/org/freedesktop/systemd1";
const MANAGER: &str = "org.freedesktop.systemd1.Manager";
const UNIT: &str = "org.freedesktop.systemd1.Unit";
const SERVICE: &str = "org.freedesktop.systemd1.Service";
const PROPERTIES: &str = "org.freedesktop.DBus.Properties";
const NO_SUCH_UNIT: &str = "org.freedesktop.systemd1.NoSuchUnit";
const UNKNOWN_OBJECT: &str = "org.freedesktop.DBus.Error.UnknownObject";

/// Longest request line; a start is under 200 bytes.
const MAX_REQUEST: usize = 4096;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(10);
/// How often `remove-setup` deletes a VM folder that is there again.
const REMOVE_TRIES: u32 = 3;
/// How long it deletes for in all: the server can add to the folder as it goes.
const REMOVE_TIME: Duration = Duration::from_secs(300);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Launcher {
    /// The launcher beside the broker: the Flatpak's own copy.
    App,
    /// [`SYSTEM_LAUNCHER`].
    System,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Request {
    Start {
        unit: String,
        slot: u64,
        launcher: Launcher,
        writable_setup: bool,
    },
    Stop {
        unit: String,
        wait: bool,
    },
    List,
    Read {
        unit: String,
    },
    Watch {
        unit: String,
    },
    Allocate {
        unit: String,
    },
    Release {
        unit: String,
    },
    Slots,
    /// The host facts a sandboxed server can't see (`host_probe`).
    Probe,
    /// Stops this home's VMs, deletes the broker's own `vm/` and removes its units and the
    /// uninstall script (setup.rs). Takes nothing from the caller.
    RemoveSetup,
    /// `grantVm`, `grantSnapshot` or `restrictRun` (slot_acl.rs) in the slot the map gives the VM.
    SlotAcl {
        op: slot_acl::Op,
        unit: String,
        slot: u64,
        /// A setup build's: its output `setup.img` is granted too (grants only).
        writable_setup: bool,
    },
}

/// `f10-vm-<16 hex digits>.service`, as `vmUnitName` makes them.
fn unit_name(value: &str) -> Result<String, String> {
    let id = value
        .strip_prefix("f10-vm-")
        .and_then(|rest| rest.strip_suffix(".service"));
    match id {
        Some(id)
            if id.len() == 16
                && id
                    .bytes()
                    .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)) =>
        {
            Ok(value.to_owned())
        }
        _ => Err(format!(
            "{} is not an F10 Code VM unit name",
            json::string(value)
        )),
    }
}

/// One request line, checked strictly: every key known for its op, each once, nothing else.
pub fn parse_request(line: &[u8]) -> Result<Request, String> {
    let fields = json::parse_flat_object(line)?;
    let get = |key: &str| fields.iter().find(|(name, _)| name == key).map(|(_, v)| v);
    let string = |key: &str| match get(key) {
        Some(json::Value::String(value)) => Ok(value.as_str()),
        Some(_) => Err(format!("{key} must be a string")),
        None => Err(format!("{key} is required")),
    };
    let boolean = |key: &str| match get(key) {
        Some(json::Value::Bool(value)) => Ok(*value),
        Some(_) => Err(format!("{key} must be true or false")),
        None => Err(format!("{key} is required")),
    };
    match get("protocol") {
        Some(json::Value::Number(PROTOCOL)) => {}
        Some(json::Value::Number(other)) => {
            return Err(format!("protocol {other} is not this broker's, {PROTOCOL}"))
        }
        _ => return Err("protocol must be a number".into()),
    }
    let slot = || match get("slot") {
        Some(json::Value::Number(slot)) if *slot < SLOT_LIMIT => Ok(*slot),
        Some(_) => Err(format!("slot must be a number below {SLOT_LIMIT}")),
        None => Err("slot is required".to_owned()),
    };
    let op = string("op")?;
    let allowed: &[&str] = match op {
        "start" => &["unit", "slot", "launcher", "writableSetup"],
        "stop" => &["unit", "wait"],
        "list" | "probe" => &[],
        "read" | "watch" => &["unit"],
        "allocate" | "release" => &["unit"],
        "slots" | "remove-setup" => &[],
        "grantVm" | "grantSnapshot" => &["unit", "slot", "writableSetup"],
        "restrictRun" => &["unit", "slot"],
        _ => return Err(format!("unknown op {}", json::string(op))),
    };
    if let Some((key, _)) = fields
        .iter()
        .find(|(key, _)| key != "protocol" && key != "op" && !allowed.contains(&key.as_str()))
    {
        return Err(format!("{op} takes no {}", json::string(key)));
    }
    Ok(match op {
        "start" => Request::Start {
            unit: unit_name(string("unit")?)?,
            slot: slot()?,
            launcher: match string("launcher")? {
                "app" => Launcher::App,
                "system" => Launcher::System,
                other => return Err(format!("unknown launcher {}", json::string(other))),
            },
            writable_setup: boolean("writableSetup")?,
        },
        "stop" => Request::Stop {
            unit: unit_name(string("unit")?)?,
            wait: boolean("wait")?,
        },
        "list" => Request::List,
        "probe" => Request::Probe,
        "read" => Request::Read {
            unit: unit_name(string("unit")?)?,
        },
        "allocate" => Request::Allocate {
            unit: unit_name(string("unit")?)?,
        },
        "release" => Request::Release {
            unit: unit_name(string("unit")?)?,
        },
        "slots" => Request::Slots,
        "remove-setup" => Request::RemoveSetup,
        "watch" => Request::Watch {
            unit: unit_name(string("unit")?)?,
        },
        name => {
            let op = slot_acl::Op::parse(name)
                .ok_or_else(|| format!("unknown op {}", json::string(name)))?;
            Request::SlotAcl {
                op,
                unit: unit_name(string("unit")?)?,
                slot: slot()?,
                writable_setup: op != slot_acl::Op::RestrictRun && boolean("writableSetup")?,
            }
        }
    })
}

/// What the broker runs from: fixed by its install, never by a request.
pub struct Install {
    /// The F10 home's `vm/` folder, from the broker's own command line.
    pub vm_dir: OsString,
    /// The folder of the broker's own binary, which holds the pinned Firecracker and bwrap and,
    /// as the broker itself, the `/app` launcher.
    pub own_dir: OsString,
}

fn join(dir: &OsStr, name: &str) -> OsString {
    let mut path = dir.to_owned();
    path.push("/");
    path.push(name);
    path
}

impl Install {
    /// `<vm>/slots/<slot, 5 digits>`, as `formatSlot` names it.
    pub fn slot_dir(&self, slot: u64) -> OsString {
        join(&self.slots_dir(), &format!("{slot:05}"))
    }

    /// `<vm>/slots`, the home's `slotsDirectory` in the slot map.
    pub fn slots_dir(&self) -> OsString {
        join(&self.vm_dir, "slots")
    }

    fn launcher(&self, launcher: Launcher) -> OsString {
        match launcher {
            Launcher::App => join(&self.own_dir, "f10-vm-launch"),
            Launcher::System => SYSTEM_LAUNCHER.into(),
        }
    }

    /// The unit's ExecStart argv (after `/usr/bin/env`), as `FirecrackerVmRuntime.ts` builds it
    /// with `vmExecStart` and `launcherArguments`.
    pub fn exec_start(&self, launcher: Launcher, slot: u64, writable_setup: bool) -> Vec<OsString> {
        let mut argv: Vec<OsString> = vec![
            "env".into(),
            "-i".into(),
            self.launcher(launcher),
            "isolated".into(),
            "--slot".into(),
            slot.to_string().into(),
            "--slot-dir".into(),
            self.slot_dir(slot),
            "--firecracker".into(),
            join(&self.own_dir, "firecracker"),
            "--bwrap".into(),
            join(&self.own_dir, "bwrap"),
        ];
        if writable_setup {
            argv.push("--writable-setup".into());
        }
        argv
    }
}

/// StartTransientUnit's body: the unit, mode `fail`, its properties, no auxiliary units.
fn start_body(unit: &str, argv: &[OsString], working_directory: &OsStr) -> Vec<u8> {
    let mut w = dbus::Writer::default();
    w.str(unit);
    w.str("fail");
    w.array(8, |w| {
        let mut property = |name: &str, signature: &str, value: &dyn Fn(&mut dbus::Writer)| {
            w.open_struct();
            w.str(name);
            w.signature(signature);
            value(w);
        };
        property("Type", "s", &|w| w.str(UNIT_TYPE));
        property("ExecStart", "a(sasb)", &|w| {
            w.array(8, |w| {
                w.open_struct();
                w.str("/usr/bin/env");
                let args: Vec<&[u8]> = argv.iter().map(|arg| arg.as_bytes()).collect();
                w.strings(&args);
                w.bool(false);
            })
        });
        property("WorkingDirectory", "s", &|w| {
            w.bytes_string(working_directory.as_bytes())
        });
        property("CollectMode", "s", &|w| w.str(COLLECT_MODE));
        property("UMask", "u", &|w| w.u32(UMASK));
        property("KeyringMode", "s", &|w| w.str(KEYRING_MODE));
        property("Description", "s", &|w| w.str(DESCRIPTION));
    });
    w.array(8, |_| {});
    w.bytes
}

/// What a unit state reply carries: `UnitState` in `systemdUnits.ts`.
#[derive(Clone, Debug, Default, PartialEq)]
struct UnitState {
    main_pid: Option<i64>,
    active_state: Option<String>,
    result: Option<String>,
    exec_main_status: Option<i64>,
}

impl UnitState {
    fn from_properties(properties: &[(&str, &Value)]) -> UnitState {
        let mut state = UnitState::default();
        for (name, value) in properties {
            match *name {
                "MainPID" => state.main_pid = value.number(),
                "ActiveState" => state.active_state = value.str().map(str::to_owned),
                "Result" => state.result = value.str().map(str::to_owned),
                "ExecMainStatus" => state.exec_main_status = value.number(),
                _ => {}
            }
        }
        state
    }

    fn merge(&mut self, changes: UnitState) {
        self.main_pid = changes.main_pid.or(self.main_pid);
        self.active_state = changes.active_state.or(self.active_state.take());
        self.result = changes.result.or(self.result.take());
        self.exec_main_status = changes.exec_main_status.or(self.exec_main_status);
    }

    /// Unset fields as `fullState` fills them.
    fn json(&self) -> String {
        format!(
            "{{\"mainPid\":{},\"activeState\":{},\"result\":{},\"execMainStatus\":{}}}",
            self.main_pid.unwrap_or(0),
            json::string(self.active_state.as_deref().unwrap_or("inactive")),
            json::string(self.result.as_deref().unwrap_or("success")),
            self.exec_main_status.unwrap_or(0),
        )
    }
}

enum Refusal {
    Failure(Failure),
    Connect(String),
    Call {
        method: &'static str,
        dbus_error: Option<String>,
        message: String,
    },
    Job {
        method: &'static str,
        result: String,
    },
    /// The client hung up: nothing to reply to.
    Gone,
}

impl From<Failure> for Refusal {
    fn from(failure: Failure) -> Self {
        Refusal::Failure(failure)
    }
}

impl Refusal {
    fn code(&self) -> i32 {
        match self {
            Refusal::Failure(failure) => failure.code,
            Refusal::Connect(_) => EXIT_CONNECT,
            Refusal::Call { .. } => EXIT_CALL,
            Refusal::Job { .. } => EXIT_JOB,
            Refusal::Gone => 0,
        }
    }

    fn message(&self) -> String {
        match self {
            Refusal::Failure(failure) => failure.message.clone(),
            Refusal::Connect(message) => format!("the systemd user manager: {message}"),
            Refusal::Call {
                method,
                dbus_error,
                message,
            } => format!(
                "systemd's {method} failed: {}{message}",
                dbus_error
                    .as_ref()
                    .map_or(String::new(), |name| format!("{name}: "))
            ),
            Refusal::Job { method, result } => {
                format!("systemd's {method} job ended with {result}")
            }
            Refusal::Gone => "the client hung up".into(),
        }
    }

    fn reply(&self) -> String {
        let mut reply = format!(
            "{{\"type\":\"error\",\"code\":{},\"message\":{}",
            self.code(),
            json::string(&self.message())
        );
        match self {
            Refusal::Call {
                method, dbus_error, ..
            } => {
                reply.push_str(&format!(",\"method\":{}", json::string(method)));
                if let Some(name) = dbus_error {
                    reply.push_str(&format!(",\"dbusError\":{}", json::string(name)));
                }
            }
            Refusal::Job { method, result } => reply.push_str(&format!(
                ",\"method\":{},\"result\":{}",
                json::string(method),
                json::string(result)
            )),
            _ => {}
        }
        reply.push('}');
        reply
    }
}

fn bus_refusal(method: &'static str) -> impl Fn(BusError) -> Refusal {
    move |error| match error {
        BusError::Connect(message) => Refusal::Connect(message),
        BusError::Call {
            dbus_error,
            message,
        } => Refusal::Call {
            method,
            dbus_error,
            message,
        },
        BusError::Interrupted => Refusal::Gone,
    }
}

fn is_missing(refusal: &Refusal) -> bool {
    matches!(refusal, Refusal::Call { dbus_error: Some(name), .. }
        if name == NO_SUCH_UNIT || name == UNKNOWN_OBJECT)
}

struct Session {
    bus: Connection,
    client: UnixStream,
}

impl Session {
    fn send(&mut self, line: &str) -> Result<(), Refusal> {
        let mut bytes = line.as_bytes().to_vec();
        bytes.push(b'\n');
        self.client.write_all(&bytes).map_err(|_| Refusal::Gone)
    }

    fn call(
        &mut self,
        method: &'static str,
        path: &str,
        interface: &str,
        signature: &str,
        body: &[u8],
    ) -> Result<Vec<Value>, Refusal> {
        self.bus
            .call(path, interface, method, signature, body)
            .map_err(bus_refusal(method))
    }

    /// Runs a method that queues a job and waits for systemd to finish it, as `runJob` does.
    fn run_job(
        &mut self,
        method: &'static str,
        signature: &str,
        body: &[u8],
    ) -> Result<(), Refusal> {
        let reply = self.call(method, MANAGER_PATH, MANAGER, signature, body)?;
        let job = reply
            .first()
            .and_then(Value::str)
            .unwrap_or_default()
            .to_owned();
        loop {
            let signal = self
                .bus
                .next_signal(Some(self.client.as_fd()))
                .map_err(bus_refusal(method))?;
            if !signal.is_signal(MANAGER, "JobRemoved") {
                continue;
            }
            if let [_, path, _, result] = signal.body.as_slice() {
                if path.str() == Some(&job) {
                    return match result.str() {
                        Some("done") => Ok(()),
                        other => Err(Refusal::Job {
                            method,
                            result: other.unwrap_or_default().to_owned(),
                        }),
                    };
                }
            }
        }
    }

    fn read(&mut self, unit: &str) -> Result<Option<UnitState>, Refusal> {
        let mut name = dbus::Writer::default();
        name.str(unit);
        let read = |session: &mut Session| -> Result<UnitState, Refusal> {
            let reply = session.call("GetUnit", MANAGER_PATH, MANAGER, "s", &name.bytes)?;
            let path = reply
                .first()
                .and_then(Value::str)
                .unwrap_or_default()
                .to_owned();
            let mut state = UnitState::default();
            for interface in [SERVICE, UNIT] {
                let mut body = dbus::Writer::default();
                body.str(interface);
                let all = session.call("GetAll", &path, PROPERTIES, "s", &body.bytes)?;
                state.merge(UnitState::from_properties(
                    &all.first().map(Value::dict).unwrap_or_default(),
                ));
            }
            Ok(state)
        };
        match read(self) {
            Ok(state) => Ok(Some(state)),
            Err(refusal) if is_missing(&refusal) => Ok(None),
            Err(refusal) => Err(refusal),
        }
    }

    fn handle(&mut self, request: Request, install: &Install) -> Result<(), Refusal> {
        // Another home's VM (a host server's, on the same user manager) is out of sight: stopped
        // and unknown as far as this caller can tell.
        if let Request::Stop { unit, .. } | Request::Read { unit } | Request::Watch { unit } =
            &request
        {
            if !units_here(install)?.contains(unit) {
                return match request {
                    Request::Read { .. } => self.send("{\"type\":\"unit\",\"state\":null}"),
                    Request::Stop { .. } => self.send("{\"type\":\"done\"}"),
                    _ => Err(failure(
                        EXIT_NOT_ASSIGNED,
                        format!("the slot map gives {unit} no slot here"),
                    )
                    .into()),
                };
            }
        }
        match request {
            Request::Start {
                unit,
                slot,
                launcher,
                writable_setup,
            } => {
                vm_ids(slot)?;
                // Held until the unit is loaded, so a `release` can't free the slot meanwhile.
                let map_dir = slots::user_map_dir()?;
                let _lock = slots::lock(&map_dir)?;
                check_assigned(&slots::read(&map_dir)?, install, &unit, slot)?;
                let slot_dir = install.slot_dir(slot);
                open_slot_dir(&slot_dir, unsafe { libc::getuid() })?;
                let argv = install.exec_start(launcher, slot, writable_setup);
                let body = start_body(&unit, &argv, &slot_dir);
                self.run_job("StartTransientUnit", "ssa(sv)a(sa(sv))", &body)?;
                self.send("{\"type\":\"done\"}")
            }
            Request::Stop { unit, wait } => {
                let mut body = dbus::Writer::default();
                body.str(&unit);
                body.str(if wait {
                    "replace"
                } else {
                    "ignore-dependencies"
                });
                let stopped = if wait {
                    self.run_job("StopUnit", "ss", &body.bytes)
                } else {
                    self.call("StopUnit", MANAGER_PATH, MANAGER, "ss", &body.bytes)
                        .map(drop)
                };
                match stopped {
                    Err(refusal) if !is_missing(&refusal) => return Err(refusal),
                    _ => {}
                }
                self.send("{\"type\":\"done\"}")
            }
            Request::List => {
                let mut body = dbus::Writer::default();
                body.strings(&[]);
                body.strings(&[UNIT_PATTERN.as_bytes()]);
                let reply = self.call(
                    "ListUnitsByPatterns",
                    MANAGER_PATH,
                    MANAGER,
                    "asas",
                    &body.bytes,
                )?;
                let home = units_here(install)?;
                let units: Vec<String> = match reply.first() {
                    Some(Value::Array(rows)) => rows
                        .iter()
                        .filter_map(|row| match row {
                            Value::Struct(fields) => Some(fields.first()?.str()?)
                                .filter(|name| home.iter().any(|unit| unit == name))
                                .map(|name| {
                                    Some(format!(
                                        "{{\"name\":{},\"activeState\":{}}}",
                                        json::string(name),
                                        json::string(fields.get(3)?.str()?)
                                    ))
                                })?,
                            _ => None,
                        })
                        .collect(),
                    _ => Vec::new(),
                };
                self.send(&format!(
                    "{{\"type\":\"units\",\"units\":[{}]}}",
                    units.join(",")
                ))
            }
            Request::Read { unit } => {
                let state = self.read(&unit)?;
                self.send(&format!(
                    "{{\"type\":\"unit\",\"state\":{}}}",
                    state.map_or("null".into(), |state| state.json())
                ))
            }
            Request::Watch { unit } => self.watch(&unit),
            Request::Allocate { unit } => {
                let map_dir = slots::user_map_dir()?;
                let home = slots::SlotsDir::open(&install.slots_dir())?;
                let capacity = slots::capacity()?;
                let limits = slots::Limits {
                    share: Some(capacity / BROKER_SHARE_DIVISOR),
                    unloaded_units_only: true,
                };
                let slot = slots::allocate(
                    &map_dir,
                    &home,
                    vm_of(&unit),
                    capacity,
                    limits,
                    &mut |unit| !matches!(self.read(unit), Ok(None)),
                )?;
                self.send(&format!("{{\"type\":\"slot\",\"slot\":{slot}}}"))
            }
            Request::Release { unit } => {
                let map_dir = slots::user_map_dir()?;
                let home = slots::SlotsDir::open(&install.slots_dir())?;
                slots::release(&map_dir, &home, vm_of(&unit), &mut |unit| {
                    !matches!(self.read(unit), Ok(None))
                })?;
                self.send("{\"type\":\"done\"}")
            }
            Request::Slots => {
                let entries = slots::read(&slots::user_map_dir()?)?;
                let home = install.slots_dir();
                let listed: Vec<String> = entries
                    .iter()
                    .filter(|entry| {
                        OsStr::new(&entry.slots_dir) == home && slots::is_vm_id(&entry.vm)
                    })
                    .map(|entry| {
                        format!(
                            "{{\"unit\":{},\"slot\":{}}}",
                            json::string(&slots::unit_of(&entry.vm)),
                            entry.slot
                        )
                    })
                    .collect();
                self.send(&format!(
                    "{{\"type\":\"slots\",\"slots\":[{}]}}",
                    listed.join(",")
                ))
            }
            Request::RemoveSetup => {
                let map_dir = slots::user_map_dir()?;
                let vm_dir = std::path::Path::new(&install.vm_dir);
                let mut deleted = 0;
                let until = Instant::now() + REMOVE_TIME;
                loop {
                    // Held until the folder is out of the way and the map entries are gone: an
                    // allocate or start racing this waits, then finds no `vm/slots` (66) or no
                    // entry (78). Other homes wait for it too, so nothing is deleted under it.
                    let lock = slots::lock(&map_dir)?;
                    for unit in units_here(install)? {
                        let mut body = dbus::Writer::default();
                        body.str(&unit);
                        body.str("replace");
                        match self.run_job("StopUnit", "ss", &body.bytes) {
                            Err(refusal) if !is_missing(&refusal) => return Err(refusal),
                            _ => {}
                        }
                    }
                    let moved = setup::set_vm_dir_aside(vm_dir)?;
                    slots::forget_home(
                        &map_dir,
                        &lock,
                        &install.slots_dir().to_string_lossy(),
                        &mut |unit| !matches!(self.read(unit), Ok(None)),
                    )?;
                    if !moved && deleted > 0 {
                        // Last, so a removal that fails can be tried again.
                        setup::remove_setup_files(&setup::Paths::from_env()?)?;
                        break;
                    }
                    drop(lock);
                    // The server may have made the folder again meanwhile.
                    if deleted == REMOVE_TRIES {
                        return Err(failure(
                            EXIT_SYSTEM,
                            format!("{} keeps coming back", vm_dir.display()),
                        )
                        .into());
                    }
                    setup::delete_set_aside(vm_dir, until)?;
                    deleted += 1;
                }
                // Answered before the socket goes. Stopped before the reload, which would drop
                // its RemoveOnStop= with its file; this process outlives it (only After= on it).
                let replied = self.send("{\"type\":\"done\"}");
                setup::run_job(&mut self.bus, "StopUnit", setup::SOCKET_UNIT)?;
                setup::reload(&mut self.bus)?;
                replied
            }
            Request::SlotAcl {
                op,
                unit,
                slot,
                writable_setup,
            } => {
                set_slot_acl(
                    &slots::user_map_dir()?,
                    install,
                    op,
                    &unit,
                    slot,
                    writable_setup,
                )?;
                self.send("{\"type\":\"done\"}")
            }
            Request::Probe => unreachable!("run answers probe before connecting"),
        }
    }

    /// Follows the unit until the client hangs up, as `SystemdUnits.watch` reports it. A lost
    /// connection to systemd ends the watch with an error: the client reconnects and reads again.
    fn watch(&mut self, unit: &str) -> Result<(), Refusal> {
        let path = dbus::unit_object_path(unit);
        self.send("{\"type\":\"watching\"}")?;
        let mut seen = UnitState::default();
        loop {
            let signal = self
                .bus
                .next_signal(Some(self.client.as_fd()))
                .map_err(bus_refusal("watch"))?;
            if signal.is_signal(PROPERTIES, "PropertiesChanged")
                && signal.path.as_deref() == Some(&path)
            {
                let [interface, changed, ..] = signal.body.as_slice() else {
                    continue;
                };
                if !matches!(interface.str(), Some(UNIT | SERVICE)) {
                    continue;
                }
                let changes = UnitState::from_properties(&changed.dict());
                // systemd sends the Service properties first, then the Unit's with ActiveState.
                let report = changes.active_state.is_some();
                seen.merge(changes);
                if report {
                    let line = format!("{{\"type\":\"changed\",\"state\":{}}}", seen.json());
                    self.send(&line)?;
                }
            } else if signal.is_signal(MANAGER, "UnitRemoved")
                && signal.body.get(1).and_then(Value::str) == Some(&path)
            {
                let state = if seen.active_state.is_some() {
                    seen.json()
                } else {
                    "null".into()
                };
                seen = UnitState::default();
                self.send(&format!("{{\"type\":\"removed\",\"state\":{state}}}"))?;
            }
        }
    }
}

/// The units of the VMs `entries` place in the broker's `vm/slots`.
fn home_units(entries: &[slots::Entry], install: &Install) -> Vec<String> {
    let home = install.slots_dir();
    entries
        .iter()
        .filter(|entry| OsStr::new(&entry.slots_dir) == home && slots::is_vm_id(&entry.vm))
        .map(|entry| slots::unit_of(&entry.vm))
        .collect()
}

/// [`home_units`] of the user's map.
fn units_here(install: &Install) -> Result<Vec<String>, Failure> {
    Ok(home_units(&slots::read(&slots::user_map_dir()?)?, install))
}

/// The VM id in a unit name `unit_name` accepted.
fn vm_of(unit: &str) -> &str {
    &unit["f10-vm-".len()..unit.len() - ".service".len()]
}

/// Refuses a start of a slot the map doesn't give that unit's VM in the broker's `vm/slots`.
fn check_assigned(
    entries: &[slots::Entry],
    install: &Install,
    unit: &str,
    slot: u64,
) -> Result<(), Failure> {
    let home = install.slots_dir();
    let assigned = home
        .to_str()
        .is_some_and(|home| slots::assigned(entries, home, vm_of(unit), slot));
    if assigned {
        Ok(())
    } else {
        Err(failure(
            EXIT_NOT_ASSIGNED,
            format!("the slot map doesn't give slot {slot} to {unit} here"),
        ))
    }
}

/// Sets `op`'s ACLs in `slot` if the map in `map_dir` gives it to `unit`'s VM in the broker's home
/// (as `start` requires), for the VM uid the broker derives itself.
fn set_slot_acl(
    map_dir: &Path,
    install: &Install,
    op: slot_acl::Op,
    unit: &str,
    slot: u64,
    writable_setup: bool,
) -> Result<(), Failure> {
    let (vm_uid, _) = vm_ids(slot)?;
    // Held throughout, so a `release` can't free the slot meanwhile.
    let _lock = slots::lock(map_dir)?;
    check_assigned(&slots::read(map_dir)?, install, unit, slot)?;
    let owner = unsafe { libc::getuid() };
    let (slot_dir, _) = open_slot_dir(&install.slot_dir(slot), owner)?;
    slot_acl::apply(
        op,
        writable_setup,
        slot_dir.as_fd(),
        slot_acl::Ids { owner, vm_uid },
    )
}

/// The VM's host uid and gid for `slot`, as `isolatedVmIds` gives them and the launcher maps.
pub fn vm_ids(slot: u64) -> Result<(u32, u32), Failure> {
    let (subuid, subgid) = caller_ranges();
    let id = |range: Option<ids::Range>, file: &str| {
        let range =
            range.ok_or_else(|| failure(EXIT_IDS, format!("{file} has no line for you")))?;
        ids::host_id(range, slot).ok_or_else(|| {
            failure(
                EXIT_IDS,
                format!("slot {slot} is outside the lower half of your {file} range"),
            )
        })
    };
    Ok((id(subuid, "/etc/subuid")?, id(subgid, "/etc/subgid")?))
}

/// The connection systemd's socket activation passed: descriptor 3, the only one.
fn activated_connection() -> Result<UnixStream, Failure> {
    let pid = std::env::var("LISTEN_PID").ok();
    let fds = std::env::var("LISTEN_FDS").ok();
    if pid.as_deref() != Some(&std::process::id().to_string()) || fds.as_deref() != Some("1") {
        return Err(failure(
            EXIT_USAGE,
            "broker runs from a socket unit with Accept=yes (LISTEN_FDS=1)",
        ));
    }
    let fd = unsafe { OwnedFd::from_raw_fd(3) };
    let stat = sys::fstat(fd.as_fd())
        .map_err(|error| failure(EXIT_USAGE, format!("descriptor 3: {error}")))?;
    if !sys::is_type(&stat, libc::S_IFSOCK) {
        return Err(failure(EXIT_USAGE, "descriptor 3 is not a socket"));
    }
    sys::set_cloexec(3, true)
        .map_err(|error| failure(EXIT_SYSTEM, format!("descriptor 3: {error}")))?;
    Ok(UnixStream::from(fd))
}

pub fn manager_socket() -> Result<OsString, Failure> {
    match std::env::var_os("XDG_RUNTIME_DIR") {
        Some(dir) if dir.as_bytes().starts_with(b"/") => Ok(join(&dir, "systemd/private")),
        _ => Err(failure(EXIT_CONNECT, "XDG_RUNTIME_DIR is not set")),
    }
}

fn own_dir() -> Result<OsString, Failure> {
    let exe = sys::readlink(c"/proc/self/exe")
        .map_err(|error| failure(EXIT_SYSTEM, format!("/proc/self/exe: {error}")))?;
    let end = exe.iter().rposition(|byte| *byte == b'/').unwrap_or(0);
    Ok(OsString::from_vec(exe[..end].to_vec()))
}

/// The `probe` reply. It reports an unreachable user manager rather than failing on it.
fn probe_host(install: &Install) -> String {
    let uid = unsafe { libc::getuid() };
    let passwd = std::fs::read_to_string("/etc/passwd").unwrap_or_default();
    let name = ids::passwd_name(&passwd, uid);
    host_probe::Report {
        kvm: host_probe::read_writable(c"/dev/kvm"),
        user_manager: manager_socket().is_ok_and(|socket| {
            Connection::open_within(&socket, host_probe::USER_MANAGER_TIMEOUT).is_ok()
        }),
        subuid: host_probe::read_subids("/etc/subuid", name, uid),
        subgid: host_probe::read_subids("/etc/subgid", name, uid),
        // `probe` reports what this process may do (user namespaces, /dev/kvm, Landlock): the
        // broker's own unit must stay unhardened, or the answer describes its sandbox, not the
        // launcher's VM units.
        app_launcher: host_probe::run(
            &install.launcher(Launcher::App),
            &["probe"],
            host_probe::PROBE_TIMEOUT,
        ),
        system_launcher: host_probe::system_launcher(SYSTEM_LAUNCHER, host_probe::PROBE_TIMEOUT),
    }
    .json()
}

/// One request line from the client, all of it within [`REQUEST_TIMEOUT`].
fn read_request(mut client: &UnixStream) -> Result<Vec<u8>, Refusal> {
    let deadline = Instant::now() + REQUEST_TIMEOUT;
    let mut line = Vec::new();
    let mut byte = [0u8; 1];
    while line.last() != Some(&b'\n') {
        if line.len() > MAX_REQUEST {
            return Err(failure(EXIT_USAGE, "the request is too long").into());
        }
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return Err(failure(EXIT_USAGE, "the request took too long").into());
        }
        client
            .set_read_timeout(Some(left))
            .map_err(|error| failure(EXIT_SYSTEM, error.to_string()))?;
        match client.read(&mut byte) {
            Ok(0) => return Err(failure(EXIT_USAGE, "the request ended without a newline").into()),
            Ok(_) => line.push(byte[0]),
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => {}
            Err(error)
                if matches!(
                    error.kind(),
                    std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                ) =>
            {
                return Err(failure(EXIT_USAGE, "the request took too long").into())
            }
            Err(error) => {
                return Err(failure(EXIT_USAGE, format!("reading the request: {error}")).into())
            }
        }
    }
    line.pop();
    Ok(line)
}

pub fn run(args: Broker) -> Result<(), Failure> {
    let install = Install {
        vm_dir: args.vm_dir,
        own_dir: own_dir()?,
    };
    let mut client = activated_connection()?;
    let hello = format!("{{\"type\":\"hello\",\"protocol\":{PROTOCOL}}}\n");
    if client.write_all(hello.as_bytes()).is_err() {
        return Ok(());
    }
    let outcome = (|| -> Result<(), Refusal> {
        let line = read_request(&client)?;
        let request = parse_request(&line).map_err(|message| failure(EXIT_USAGE, message))?;
        if request == Request::Probe {
            let reply = probe_host(&install);
            return (&client)
                .write_all(format!("{reply}\n").as_bytes())
                .map_err(|_| Refusal::Gone);
        }
        let socket = manager_socket()?;
        let mut session = Session {
            bus: Connection::open(&socket).map_err(bus_refusal("connect"))?,
            client: client
                .try_clone()
                .map_err(|error| failure(EXIT_SYSTEM, error.to_string()))?,
        };
        // As SystemdUnits does on connecting: without it the manager sends no signals.
        session.call("Subscribe", MANAGER_PATH, MANAGER, "", &[])?;
        session.handle(request, &install)
    })();
    match outcome {
        Ok(()) | Err(Refusal::Gone) => Ok(()),
        Err(refusal) => {
            let _ = client.write_all(format!("{}\n", refusal.reply()).as_bytes());
            Err(failure(refusal.code(), refusal.message()))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;

    const UNIT_NAME: &str = "f10-vm-0123456789abcdef.service";

    fn start(extra: &str) -> Result<Request, String> {
        parse_request(
            format!(
                r#"{{"protocol":1,"op":"start","unit":"{UNIT_NAME}","slot":7,"launcher":"app","writableSetup":false{extra}}}"#
            )
            .as_bytes(),
        )
    }

    #[test]
    fn parses_every_op() {
        assert_eq!(
            start(""),
            Ok(Request::Start {
                unit: UNIT_NAME.into(),
                slot: 7,
                launcher: Launcher::App,
                writable_setup: false,
            })
        );
        let parse = |text: &str| parse_request(text.as_bytes());
        assert_eq!(
            parse(
                r#"{"op":"start","protocol":1,"unit":"f10-vm-ffffffffffffffff.service","slot":99999,"launcher":"system","writableSetup":true}"#
            ),
            Ok(Request::Start {
                unit: "f10-vm-ffffffffffffffff.service".into(),
                slot: 99999,
                launcher: Launcher::System,
                writable_setup: true,
            })
        );
        assert_eq!(
            parse(&format!(
                r#"{{"protocol":1,"op":"stop","unit":"{UNIT_NAME}","wait":false}}"#
            )),
            Ok(Request::Stop {
                unit: UNIT_NAME.into(),
                wait: false
            })
        );
        assert_eq!(parse(r#"{"protocol":1,"op":"list"}"#), Ok(Request::List));
        assert_eq!(parse(r#"{"protocol":1,"op":"probe"}"#), Ok(Request::Probe));
        // The broker probes its two fixed launchers; a caller can't name another.
        assert_eq!(
            parse(r#"{"protocol":1,"op":"probe","launcher":"/bin/sh"}"#),
            Err(r#"probe takes no "launcher""#.into())
        );
        assert_eq!(
            parse(&format!(
                r#"{{"protocol":1,"op":"read","unit":"{UNIT_NAME}"}}"#
            )),
            Ok(Request::Read {
                unit: UNIT_NAME.into()
            })
        );
        assert_eq!(
            parse(&format!(
                r#"{{"protocol":1,"op":"watch","unit":"{UNIT_NAME}"}}"#
            )),
            Ok(Request::Watch {
                unit: UNIT_NAME.into()
            })
        );
    }

    #[test]
    fn refuses_other_protocols_and_unknown_ops() {
        let parse = |text: &str| parse_request(text.as_bytes());
        for bad in [
            r#"{"op":"list"}"#,
            r#"{"protocol":2,"op":"list"}"#,
            r#"{"protocol":0,"op":"list"}"#,
            r#"{"protocol":"1","op":"list"}"#,
            r#"{"protocol":1}"#,
            r#"{"protocol":1,"op":"exec"}"#,
            r#"{"protocol":1,"op":"List"}"#,
            r#"{"protocol":1,"op":"list","pattern":"*"}"#,
            "not json",
        ] {
            assert!(parse(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn refuses_what_the_caller_may_not_choose() {
        for extra in [
            r#","execStart":"/bin/sh""#,
            r#","ExecStart":"/bin/sh""#,
            r#","argv":"--bind""#,
            r#","properties":"x""#,
            r#","slotDir":"/etc""#,
            r#","uid":0"#,
            r#","firecracker":"/tmp/fc""#,
            r#","unit":"x""#,
        ] {
            assert!(start(extra).is_err(), "{extra}");
        }
        let with = |field: &str, value: &str| {
            let base = [
                ("unit", format!("\"{UNIT_NAME}\"")),
                ("slot", "7".to_string()),
                ("launcher", "\"app\"".to_string()),
                ("writableSetup", "false".to_string()),
            ];
            let fields: Vec<String> = base
                .iter()
                .map(|(key, default)| {
                    format!("\"{key}\":{}", if *key == field { value } else { default })
                })
                .collect();
            parse_request(
                format!(r#"{{"protocol":1,"op":"start",{}}}"#, fields.join(",")).as_bytes(),
            )
        };
        for bad_unit in [
            r#""f10-vm-0123456789abcdef.scope""#,
            r#""f10-vm-0123456789ABCDEF.service""#,
            r#""f10-vm-0123456789abcde.service""#,
            r#""f10-vm-0123456789abcdef0.service""#,
            r#""f10-vm-../../etc.service""#,
            r#""dbus.service""#,
            r#""f10code.service""#,
            r#""f10-vm-0123456789abcdef.service\u0000""#,
            r#""""#,
            "7",
        ] {
            assert!(with("unit", bad_unit).is_err(), "{bad_unit}");
        }
        for bad_slot in [
            r#""00007""#,
            r#""7/..""#,
            r#""../00007""#,
            r#""/etc""#,
            r#""/home/u/.f10/vm/slots/00007""#,
            "100000",
            "-1",
            "7.0",
            "true",
        ] {
            assert!(with("slot", bad_slot).is_err(), "{bad_slot}");
        }
        for bad_launcher in [r#""/usr/bin/f10-vm-launch""#, r#""App""#, "1", r#""""#] {
            assert!(with("launcher", bad_launcher).is_err(), "{bad_launcher}");
        }
        assert!(with("writableSetup", "1").is_err());
        assert!(with("writableSetup", r#""true""#).is_err());
        let missing = format!(r#"{{"protocol":1,"op":"start","unit":"{UNIT_NAME}","slot":7}}"#);
        assert!(parse_request(missing.as_bytes()).is_err());
    }

    fn install() -> Install {
        Install {
            vm_dir: "/home/u/.var/app/app.f10code.F10Code/data/f10/vm".into(),
            own_dir: "/app/libexec/f10-vm".into(),
        }
    }

    /// The ExecStart and properties as `golden.json` records them, so the TS side
    /// (`launcher.test.ts`) checks `launcherArguments`, `vmExecStart` and `ISOLATED_UNIT_SANDBOX`
    /// against the same text.
    fn golden_case(writable_setup: bool) -> String {
        let install = install();
        let slot = 7;
        let strings = |values: Vec<OsString>| {
            values
                .iter()
                .map(|value| json::string(&value.to_string_lossy()))
                .collect::<Vec<_>>()
                .join(",")
        };
        let path = |value: OsString| json::string(&value.to_string_lossy());
        format!(
            "{{\"input\":{{\"launcher\":{},\"slot\":{slot},\"slotDirectory\":{},\"firecracker\":{},\"bwrap\":{},\"writableSetup\":{writable_setup}}},\"execStart\":{{\"path\":\"/usr/bin/env\",\"argv\":[{}]}},\"sandbox\":{{\"UMask\":\"{UMASK:04o}\",\"KeyringMode\":{}}},\"properties\":{{\"Type\":{},\"CollectMode\":{},\"WorkingDirectory\":{},\"Description\":{}}}}}",
            path(install.launcher(Launcher::App)),
            path(install.slot_dir(slot)),
            path(join(&install.own_dir, "firecracker")),
            path(join(&install.own_dir, "bwrap")),
            strings(install.exec_start(Launcher::App, slot, writable_setup)),
            json::string(KEYRING_MODE),
            json::string(UNIT_TYPE),
            json::string(COLLECT_MODE),
            path(install.slot_dir(slot)),
            json::string(DESCRIPTION),
        )
    }

    /// JSON text without the whitespace between tokens, so the formatter's layout doesn't count.
    fn compact(text: &str) -> String {
        let (mut out, mut in_string, mut escaped) = (String::new(), false, false);
        for c in text.chars() {
            if in_string {
                escaped = !escaped && c == '\\';
                in_string = escaped || c != '"';
            } else if c == '"' {
                in_string = true;
            } else if c.is_whitespace() {
                continue;
            }
            out.push(c);
        }
        out
    }

    #[test]
    fn builds_the_unit_as_the_server_does() {
        let stored = compact(include_str!("broker-golden.json"));
        assert_eq!(
            format!("[{},{}]", golden_case(false), golden_case(true)),
            stored
        );
        assert_eq!(
            install().exec_start(Launcher::System, 12, false)[2],
            OsString::from(SYSTEM_LAUNCHER)
        );
        assert_eq!(
            install().slot_dir(12),
            OsString::from("/home/u/.var/app/app.f10code.F10Code/data/f10/vm/slots/00012")
        );
    }

    #[test]
    fn sends_systemd_the_units_properties() {
        let argv = install().exec_start(Launcher::App, 7, false);
        let body = start_body(UNIT_NAME, &argv, OsStr::new("/s/00007"));
        let bytes = dbus::method_call(
            1,
            MANAGER_PATH,
            MANAGER,
            "StartTransientUnit",
            "ssa(sv)a(sa(sv))",
            &body,
        );
        let message = dbus::parse_message(&bytes).unwrap();
        let Value::Array(properties) = &message.body[2] else {
            panic!()
        };
        let names: Vec<_> = properties
            .iter()
            .map(|property| match property {
                Value::Struct(pair) => pair[0].str().unwrap().to_owned(),
                _ => panic!(),
            })
            .collect();
        assert_eq!(
            names,
            [
                "Type",
                "ExecStart",
                "WorkingDirectory",
                "CollectMode",
                "UMask",
                "KeyringMode",
                "Description"
            ]
        );
        assert_eq!(message.body[1].str(), Some("fail"));
    }

    #[test]
    fn reports_unit_state_as_systemd_units_does() {
        let mut seen = UnitState::default();
        assert_eq!(
            seen.json(),
            r#"{"mainPid":0,"activeState":"inactive","result":"success","execMainStatus":0}"#
        );
        seen.merge(UnitState {
            main_pid: Some(42),
            result: Some("exit-code".into()),
            ..UnitState::default()
        });
        seen.merge(UnitState {
            active_state: Some("failed".into()),
            exec_main_status: Some(66),
            ..UnitState::default()
        });
        assert_eq!(
            seen.json(),
            r#"{"mainPid":42,"activeState":"failed","result":"exit-code","execMainStatus":66}"#
        );
    }

    #[test]
    fn error_replies_carry_what_the_server_maps() {
        let job = Refusal::Job {
            method: "StartTransientUnit",
            result: "failed".into(),
        };
        assert_eq!(
            job.reply(),
            r#"{"type":"error","code":75,"message":"systemd's StartTransientUnit job ended with failed","method":"StartTransientUnit","result":"failed"}"#
        );
        let call = Refusal::Call {
            method: "StopUnit",
            dbus_error: Some("org.freedesktop.DBus.Error.AccessDenied".into()),
            message: "no".into(),
        };
        assert!(call.reply().contains(r#""code":74"#));
        assert!(call
            .reply()
            .contains(r#""dbusError":"org.freedesktop.DBus.Error.AccessDenied""#));
        assert!(is_missing(&Refusal::Call {
            method: "GetUnit",
            dbus_error: Some(NO_SUCH_UNIT.into()),
            message: String::new(),
        }));
        let refused = Refusal::from(failure(EXIT_USAGE, "unknown op \"exec\""));
        assert_eq!(
            refused.reply(),
            r#"{"type":"error","code":64,"message":"unknown op \"exec\""}"#
        );
    }

    /// A scratch `vm/` folder with `slots/`, removed when dropped.
    struct Scratch(std::path::PathBuf);

    impl Scratch {
        fn new(name: &str) -> Scratch {
            let dir =
                std::env::temp_dir().join(format!("f10-broker-test-{name}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(dir.join("vm/slots")).unwrap();
            Scratch(dir)
        }

        fn install(&self) -> Install {
            Install {
                vm_dir: self.0.join("vm").into_os_string(),
                own_dir: "/unused".into(),
            }
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn opens_only_the_callers_own_real_slot_folder() {
        let uid = unsafe { libc::getuid() };
        let scratch = Scratch::new("slots");
        let install = scratch.install();
        let slots = scratch.0.join("vm/slots");
        std::fs::create_dir(slots.join("00001")).unwrap();
        assert!(open_slot_dir(&install.slot_dir(1), uid).is_ok());

        // Missing.
        assert_eq!(
            open_slot_dir(&install.slot_dir(2), uid).err().unwrap().code,
            66
        );
        // Someone else's.
        assert_eq!(
            open_slot_dir(&install.slot_dir(1), uid + 1)
                .err()
                .unwrap()
                .code,
            66
        );
        // A symlink to a folder the caller owns.
        std::fs::create_dir(scratch.0.join("elsewhere")).unwrap();
        symlink(scratch.0.join("elsewhere"), slots.join("00003")).unwrap();
        assert_eq!(
            open_slot_dir(&install.slot_dir(3), uid).err().unwrap().code,
            66
        );
        // A file.
        std::fs::write(slots.join("00004"), "").unwrap();
        assert_eq!(
            open_slot_dir(&install.slot_dir(4), uid).err().unwrap().code,
            66
        );
        // `slots` itself swapped for a symlink.
        std::fs::rename(&slots, scratch.0.join("vm/real-slots")).unwrap();
        symlink(scratch.0.join("vm/real-slots"), &slots).unwrap();
        assert_eq!(
            open_slot_dir(&install.slot_dir(1), uid).err().unwrap().code,
            66
        );
    }

    #[test]
    fn parses_the_slot_ops() {
        let op = |text: &str| parse_request(format!(r#"{{"protocol":1,{text}}}"#).as_bytes());
        let unit = format!(r#""unit":"{UNIT_NAME}""#);
        assert_eq!(
            op(&format!(r#""op":"allocate",{unit}"#)),
            Ok(Request::Allocate {
                unit: UNIT_NAME.into()
            })
        );
        assert_eq!(
            op(&format!(r#""op":"release",{unit}"#)),
            Ok(Request::Release {
                unit: UNIT_NAME.into()
            })
        );
        assert_eq!(op(r#""op":"slots""#), Ok(Request::Slots));
        // The caller names a VM, never a slot, folder or map.
        assert!(op(&format!(r#""op":"allocate",{unit},"slot":3"#)).is_err());
        assert!(op(&format!(r#""op":"allocate",{unit},"slotsDirectory":"/""#)).is_err());
        assert!(op(r#""op":"allocate","unit":"dbus.service""#).is_err());
        assert!(op(r#""op":"slots","map":"/""#).is_err());
        assert_eq!(vm_of(UNIT_NAME), "0123456789abcdef");

        for (name, acl) in [
            ("grantVm", slot_acl::Op::GrantVm),
            ("grantSnapshot", slot_acl::Op::GrantSnapshot),
            ("restrictRun", slot_acl::Op::RestrictRun),
        ] {
            let restrict = acl == slot_acl::Op::RestrictRun;
            // Grants say whether a setup build's output is granted too; restrictRun can't.
            let setup = if restrict {
                ""
            } else {
                r#","writableSetup":true"#
            };
            assert_eq!(
                op(&format!(r#""op":"{name}",{unit},"slot":3{setup}"#)),
                Ok(Request::SlotAcl {
                    op: acl,
                    unit: UNIT_NAME.into(),
                    slot: 3,
                    writable_setup: !restrict,
                })
            );
            assert_eq!(
                op(&format!(r#""op":"{name}",{unit},"slot":3"#)).is_err(),
                !restrict
            );
            if restrict {
                assert!(op(&format!(
                    r#""op":"{name}",{unit},"slot":3,"writableSetup":false"#
                ))
                .is_err());
            } else {
                assert!(op(&format!(
                    r#""op":"{name}",{unit},"slot":3,"writableSetup":1"#
                ))
                .is_err());
            }
            // The broker derives the uid and the files; the caller names neither.
            for extra in [
                r#","uid":0"#,
                r#","path":"/home""#,
                r#","files":"data.ext4""#,
                r#","sockets":"x""#,
                r#","setup":"setup.img""#,
            ] {
                assert!(op(&format!(r#""op":"{name}",{unit},"slot":3{setup}{extra}"#)).is_err());
            }
            assert!(op(&format!(r#""op":"{name}",{unit}"#)).is_err());
            assert!(op(&format!(r#""op":"{name}",{unit},"slot":100000"#)).is_err());
            assert!(op(&format!(r#""op":"{name}",{unit},"slot":"../.ssh""#)).is_err());
            assert!(op(&format!(r#""op":"{name}","unit":"dbus.service","slot":3"#)).is_err());
        }
    }

    #[test]
    fn sets_acls_only_in_the_slot_the_map_gives_that_vm_here() {
        let scratch = Scratch::new("slot-acl");
        let install = scratch.install();
        let map = scratch.0.join("map");
        let home = slots::SlotsDir::open(&install.slots_dir()).unwrap();
        let limits = slots::Limits {
            share: None,
            unloaded_units_only: false,
        };
        let allocate =
            |vm: &str| slots::allocate(&map, &home, vm, 10, limits, &mut |_| false).unwrap();
        let slot = allocate("0123456789abcdef");
        let other = allocate("00000000000000aa");
        let Ok((vm_uid, _)) = vm_ids(slot) else {
            return eprintln!("skipped: no subordinate ids for this user");
        };
        let slot_dir = std::path::PathBuf::from(install.slot_dir(slot));
        for name in ["run", "hibernation"] {
            std::fs::create_dir(slot_dir.join(name)).unwrap();
        }
        std::fs::write(slot_dir.join("data.ext4"), "").unwrap();
        let acl = |path: &Path| {
            std::process::Command::new("getfacl")
                .args(["-cpn"])
                .arg(path)
                .output()
                .map(|output| String::from_utf8_lossy(&output.stdout).into_owned())
                .unwrap_or_default()
        };

        for (unit, slot) in [
            // Another VM's slot here, a slot no entry holds, a VM the map doesn't know.
            (UNIT_NAME, other),
            (UNIT_NAME, 7),
            ("f10-vm-00000000000000cc.service", slot),
        ] {
            let refused = set_slot_acl(&map, &install, slot_acl::Op::GrantVm, unit, slot, false);
            assert_eq!(refused.err().map(|failure| failure.code), Some(78));
        }
        assert!(!acl(&slot_dir.join("data.ext4")).contains(&vm_uid.to_string()));

        match set_slot_acl(
            &map,
            &install,
            slot_acl::Op::GrantVm,
            UNIT_NAME,
            slot,
            false,
        ) {
            Ok(()) => {
                assert!(acl(&slot_dir.join("data.ext4")).contains(&format!("user:{vm_uid}:rw-")))
            }
            // A Nix build sandbox maps no subordinate uid.
            Err(failure) => assert_eq!(failure.code, EXIT_SYSTEM, "{}", failure.message),
        }
    }

    #[test]
    fn remove_setup_takes_nothing_from_the_caller() {
        let op = |text: &str| parse_request(format!(r#"{{"protocol":1,{text}}}"#).as_bytes());
        assert_eq!(op(r#""op":"remove-setup""#), Ok(Request::RemoveSetup));
        // It deletes the broker's own VM folder: never one the request names.
        for payload in [
            r#""vmDir":"/home/u""#,
            r#""path":"/""#,
            r#""unit":"f10-vm-0123456789abcdef.service""#,
        ] {
            assert_eq!(
                op(&format!(r#""op":"remove-setup",{payload}"#))
                    .map_err(|m| m.starts_with("remove-setup takes no")),
                Err(true)
            );
        }
    }

    #[test]
    fn starts_only_the_slot_the_map_gives_that_vm_here() {
        let scratch = Scratch::new("assigned");
        let install = scratch.install();
        let home = install.slots_dir().into_string().unwrap();
        let entry = |vm: &str, slot: u64, slots_dir: &str| slots::Entry {
            vm: vm.into(),
            slot,
            slots_dir: slots_dir.into(),
            unit: Some(slots::unit_of(vm)),
        };
        let entries = [
            entry("0123456789abcdef", 3, &home),
            entry("00000000000000aa", 4, &home),
            // A host server's VM.
            entry("00000000000000bb", 5, "/home/u/.f10/vm/slots"),
        ];
        assert!(check_assigned(&entries, &install, UNIT_NAME, 3).is_ok());
        for (unit, slot) in [
            // Another VM's slot in this home.
            (UNIT_NAME, 4),
            // A slot no entry holds.
            (UNIT_NAME, 6),
            // The host server's VM's slot.
            (UNIT_NAME, 5),
            ("f10-vm-00000000000000bb.service", 5),
            // A VM the map doesn't know.
            ("f10-vm-00000000000000cc.service", 3),
        ] {
            let refused = check_assigned(&entries, &install, unit, slot).err();
            assert_eq!(
                refused.map(|failure| failure.code),
                Some(78),
                "{unit} {slot}"
            );
        }
    }

    #[test]
    fn sees_only_the_vms_the_map_places_here() {
        let scratch = Scratch::new("home-units");
        let install = scratch.install();
        let home = install.slots_dir().into_string().unwrap();
        let entry = |vm: &str, slots_dir: &str| slots::Entry {
            vm: vm.into(),
            slot: 0,
            slots_dir: slots_dir.into(),
            unit: None,
        };
        let entries = [
            entry("0123456789abcdef", &home),
            // A host server's VM, and one no unit name can carry.
            entry("00000000000000bb", "/home/u/.f10/vm/slots"),
            entry("not-a-vm-id", &home),
        ];
        assert_eq!(home_units(&entries, &install), vec![UNIT_NAME.to_owned()]);
    }

    #[test]
    fn a_sandbox_cant_take_a_host_vms_id_or_its_slot() {
        let scratch = Scratch::new("host-vm");
        let install = scratch.install();
        let map = scratch.0.join("map");
        std::fs::create_dir_all(scratch.0.join("host/slots")).unwrap();
        let host = slots::SlotsDir::open(scratch.0.join("host/slots").as_os_str()).unwrap();
        let here = slots::SlotsDir::open(&install.slots_dir()).unwrap();
        let (x, y) = ("0123456789abcdef", "00000000000000aa");
        let none = &mut |_: &str| false;
        assert_eq!(
            slots::allocate(&map, &host, x, 10, slots::Limits::default(), none).unwrap(),
            0
        );
        // The host's VM id, through the broker's home: refused, the host's entry kept.
        let broker = slots::Limits {
            share: Some(5),
            unloaded_units_only: true,
        };
        let taken = slots::allocate(&map, &here, x, 10, broker, none).err();
        assert_eq!(taken.map(|failure| failure.code), Some(79));
        // A VM the map doesn't know whose unit runs (a host contained VM, a pre-02b one): the
        // sandbox can't claim it, and so can't stop, read or watch it.
        let z = "00000000000000ab";
        let z_runs = &mut |unit: &str| unit == slots::unit_of(z);
        let claimed = slots::allocate(&map, &here, z, 10, broker, z_runs).err();
        assert_eq!(claimed.map(|failure| failure.code), Some(79));
        let y_slot = slots::allocate(&map, &here, y, 10, broker, none).unwrap();
        assert_eq!(y_slot, 1);
        let entries = slots::read(&map).unwrap();
        let y_unit = slots::unit_of(y);
        assert!(check_assigned(&entries, &install, &y_unit, 0).is_err());
        assert!(check_assigned(&entries, &install, &y_unit, 1).is_ok());
        assert!(check_assigned(&entries, &install, UNIT_NAME, 0).is_err());
        assert_eq!(home_units(&entries, &install), vec![y_unit]);
    }
}
