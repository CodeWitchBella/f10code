//! The user's isolated slot map: which slot, and so which subordinate uid, each isolated VM of the
//! account holds, whichever F10 home (an AppImage's, a `vm:prove` home, a sandboxed Flatpak's) it
//! is in. The launcher is its only writer: host servers run `slot allocate|release`, the broker
//! calls the same code. The file is `vmSlots.ts`'s (`<map>/slots.json`), written by rename, so a
//! read needs no lock; changes run under `flock` on `<map>/slots.lock`, as servers that predate
//! the launcher's map take it with flock(1).
//!
//! An entry is free once its slot folder is gone and its unit isn't loaded: another home's VM keeps
//! its uid while it runs, even with its folder removed.

use std::ffi::{OsStr, OsString};
use std::io::Write;
use std::os::fd::{AsFd, AsRawFd, BorrowedFd, OwnedFd};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
use std::path::{Path, PathBuf};

use crate::dbus::{self, BusError, Connection};
use crate::json::{self, Node, Value};
use crate::{caller_ranges, failure, open_slot_dir, sys, Failure, EXIT_IDS, EXIT_SYSTEM};

pub const MAP_FILE: &str = "slots.json";
const LOCK_FILE: &str = "slots.lock";
const LOCK_TIMEOUT_SECONDS: u32 = 10;
/// As `SLOT_LIMIT` in `packages/vm-firecracker/src/vmLayout.ts`.
pub const SLOT_LIMIT: u64 = 100_000;

/// The map can't be read or isn't one: it never reads as empty, which would free every slot.
pub const EXIT_MAP: i32 = 76;
/// Every slot the caller's subordinate ids allow is taken, or the home's share of them.
pub const EXIT_FULL: i32 = 77;
/// The VM holds a slot in another home whose folder is there or whose unit is loaded.
pub const EXIT_ELSEWHERE: i32 = 79;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Entry {
    /// The VM's id: `vmUnitName`'s 16 hex digits for every entry a server or launcher writes.
    pub vm: String,
    pub slot: u64,
    /// The `vm/slots` folder of the F10 home it is in.
    pub slots_dir: String,
    pub unit: Option<String>,
}

/// The unit of the VM `vm`, as `vmUnitName` names it.
pub fn unit_of(vm: &str) -> String {
    format!("f10-vm-{vm}.service")
}

/// `vmUnitName`'s id: 16 lowercase hex digits.
pub fn is_vm_id(value: &str) -> bool {
    value.len() == 16
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn malformed(message: impl std::fmt::Display) -> Failure {
    failure(EXIT_MAP, format!("the slot map is malformed: {message}"))
}

/// `{"version":1,"slots":{<vm>:{"slot","slotsDirectory","unit"?}}}`, every key known.
pub fn parse_map(bytes: &[u8]) -> Result<Vec<Entry>, Failure> {
    let top = json::parse_object(bytes, 2).map_err(malformed)?;
    let mut version = None;
    let mut slots = None;
    for (key, node) in top {
        match (key.as_str(), node) {
            ("version", Node::Value(Value::Number(number))) => version = Some(number),
            ("slots", Node::Object(entries)) => slots = Some(entries),
            (key, _) => return Err(malformed(format!("unexpected {}", json::string(key)))),
        }
    }
    if version != Some(1) {
        return Err(malformed("version is not 1"));
    }
    let mut entries = Vec::new();
    for (vm, node) in slots.ok_or_else(|| malformed("slots is missing"))? {
        let Node::Object(fields) = node else {
            return Err(malformed(format!("{} is not an object", json::string(&vm))));
        };
        let (mut slot, mut slots_dir, mut unit) = (None, None, None);
        for (key, node) in fields {
            match (key.as_str(), node) {
                ("slot", Node::Value(Value::Number(number))) if number < SLOT_LIMIT => {
                    slot = Some(number)
                }
                ("slotsDirectory", Node::Value(Value::String(dir))) => slots_dir = Some(dir),
                ("unit", Node::Value(Value::String(name))) => unit = Some(name),
                (key, _) => {
                    return Err(malformed(format!(
                        "{}'s {} is not what the map holds",
                        json::string(&vm),
                        json::string(key)
                    )))
                }
            }
        }
        let (Some(slot), Some(slots_dir)) = (slot, slots_dir) else {
            return Err(malformed(format!(
                "{} lacks its slot or slotsDirectory",
                json::string(&vm)
            )));
        };
        entries.push(Entry {
            vm,
            slot,
            slots_dir,
            unit,
        });
    }
    Ok(entries)
}

/// The map's text, entries in order, as `vmSlots.ts` wrote it.
pub fn format_map(entries: &[Entry]) -> String {
    let slots: Vec<String> = entries
        .iter()
        .map(|entry| {
            let unit = entry.unit.as_deref().map_or(String::new(), |unit| {
                format!(",\"unit\":{}", json::string(unit))
            });
            format!(
                "{}:{{\"slot\":{},\"slotsDirectory\":{}{unit}}}",
                json::string(&entry.vm),
                entry.slot,
                json::string(&entry.slots_dir)
            )
        })
        .collect();
    format!("{{\"version\":1,\"slots\":{{{}}}}}", slots.join(","))
}

/// The map's entries; none while it doesn't exist.
pub fn read(map_dir: &Path) -> Result<Vec<Entry>, Failure> {
    match std::fs::read(map_dir.join(MAP_FILE)) {
        Ok(bytes) => parse_map(&bytes),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(error) => Err(failure(EXIT_MAP, format!("the slot map: {error}"))),
    }
}

fn write(map_dir: &Path, entries: &[Entry]) -> Result<(), Failure> {
    let system = |error: std::io::Error| failure(EXIT_SYSTEM, format!("the slot map: {error}"));
    let pending = map_dir.join(format!("{MAP_FILE}.{}.pending", std::process::id()));
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(&pending)
        .map_err(system)?;
    file.write_all(format_map(entries).as_bytes())
        .map_err(system)?;
    drop(file);
    std::fs::rename(&pending, map_dir.join(MAP_FILE)).map_err(system)
}

/// The map's lock, held until dropped (the kernel drops it if the process dies).
pub struct Lock(#[allow(dead_code)] OwnedFd);

/// Takes the map's lock, making its folder (mode 0700) if missing; gives up after 10 s.
pub fn lock(map_dir: &Path) -> Result<Lock, Failure> {
    let system = |error: std::io::Error| {
        failure(
            EXIT_SYSTEM,
            format!("the slot map's lock in {}: {error}", map_dir.display()),
        )
    };
    std::fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(map_dir)
        .map_err(system)?;
    let path = sys::cstring(map_dir.join(LOCK_FILE).as_os_str().as_bytes()).map_err(system)?;
    let fd = sys::openat(None, &path, libc::O_RDWR | libc::O_CREAT | libc::O_NOFOLLOW)
        .map_err(system)?;
    if sys::flock_exclusive_within(fd.as_fd(), LOCK_TIMEOUT_SECONDS).map_err(system)? {
        return Ok(Lock(fd));
    }
    Err(failure(
        EXIT_SYSTEM,
        format!(
            "the slot map in {} stayed locked for {LOCK_TIMEOUT_SECONDS} s",
            map_dir.display()
        ),
    ))
}

/// How many slots the caller's subordinate ids allow: half the smaller range, as
/// `isolatedSlotCapacity` says.
pub fn capacity() -> Result<u64, Failure> {
    match caller_ranges() {
        (Some(uid), Some(gid)) => Ok(uid.count.min(gid.count) / 2),
        _ => Err(failure(
            EXIT_IDS,
            "/etc/subuid or /etc/subgid has no line for you",
        )),
    }
}

/// `<home>/f10-vm/isolated-slots` under `$XDG_STATE_HOME`, else `~/.local/state`, as
/// `isolatedSlotMapDirectory` finds it.
pub fn user_map_dir() -> Result<PathBuf, Failure> {
    let absolute =
        |name: &str| std::env::var_os(name).filter(|value| value.as_bytes().first() == Some(&b'/'));
    let state = match absolute("XDG_STATE_HOME") {
        Some(state) => PathBuf::from(state),
        None => {
            PathBuf::from(absolute("HOME").ok_or_else(|| failure(EXIT_SYSTEM, "HOME is not set"))?)
                .join(".local/state")
        }
    };
    Ok(state.join("f10-vm/isolated-slots"))
}

/// Whether the user manager has `unit` loaded, connecting on first use; yes when it can't tell, so
/// a VM that may run keeps its slot.
pub fn manager_unit_loaded() -> impl FnMut(&str) -> bool {
    let mut bus: Option<Option<Connection>> = None;
    move |unit| {
        let connection = bus.get_or_insert_with(|| {
            let socket = crate::broker::manager_socket().ok()?;
            Connection::open(&socket).ok()
        });
        let Some(connection) = connection else {
            return true;
        };
        let mut body = dbus::Writer::default();
        body.str(unit);
        let reply = connection.call(
            "/org/freedesktop/systemd1",
            "org.freedesktop.systemd1.Manager",
            "GetUnit",
            "s",
            &body.bytes,
        );
        !matches!(reply, Err(BusError::Call { dbus_error: Some(name), .. })
            if name == "org.freedesktop.systemd1.NoSuchUnit")
    }
}

fn slot_name(slot: u64) -> OsString {
    format!("{slot:05}").into()
}

/// Whether something is at `slot`'s folder in `dir`; an error that can't tell counts as yes.
fn present_at(dir: BorrowedFd, slot: u64) -> bool {
    let Ok(name) = sys::cstring(slot_name(slot).as_bytes()) else {
        return true;
    };
    let mut stat: libc::stat = unsafe { std::mem::zeroed() };
    let result = unsafe {
        libc::fstatat(
            dir.as_raw_fd(),
            name.as_ptr(),
            &mut stat,
            libc::AT_SYMLINK_NOFOLLOW,
        )
    };
    result == 0 || std::io::Error::last_os_error().raw_os_error() != Some(libc::ENOENT)
}

/// Whether another home's slot folder is there; an error that can't tell counts as yes.
fn present_elsewhere(slots_dir: &str, slot: u64) -> bool {
    match std::fs::symlink_metadata(Path::new(slots_dir).join(slot_name(slot))) {
        Ok(_) => true,
        Err(error) => error.kind() != std::io::ErrorKind::NotFound,
    }
}

/// A home's `vm/slots` folder: the caller's, reached through no symlink; it must exist.
pub struct SlotsDir {
    pub path: String,
    fd: OwnedFd,
}

impl SlotsDir {
    pub fn open(path: &OsStr) -> Result<SlotsDir, Failure> {
        let text = path
            .to_str()
            .ok_or_else(|| failure(crate::EXIT_USAGE, "the slots folder's path is not UTF-8"))?;
        // The same check as a slot folder's, named as this folder.
        let (fd, _) = open_slot_dir(path, unsafe { libc::getuid() }).map_err(|refused| {
            failure(
                refused.code,
                refused
                    .message
                    .replacen("--slot-dir", "the slots folder", 1),
            )
        })?;
        Ok(SlotsDir {
            path: text.to_owned(),
            fd,
        })
    }

    fn holds(&self, entry: &Entry) -> bool {
        if entry.slots_dir == self.path {
            present_at(self.fd.as_fd(), entry.slot)
        } else {
            present_elsewhere(&entry.slots_dir, entry.slot)
        }
    }
}

/// Drops entries whose folder is gone and whose unit isn't loaded, but `keep`'s in `slots`.
fn drop_stale(
    entries: &mut Vec<Entry>,
    slots: &SlotsDir,
    keep: &str,
    unit_loaded: &mut dyn FnMut(&str) -> bool,
) -> bool {
    let before = entries.len();
    entries.retain(|entry| {
        (entry.vm == keep && entry.slots_dir == slots.path)
            || slots.holds(entry)
            || entry.unit.as_deref().is_some_and(&mut *unit_loaded)
    });
    entries.len() != before
}

/// What a home may take: the host's homes anything, the broker's a share, and only VMs whose
/// unit isn't running already.
#[derive(Clone, Copy, Debug, Default)]
pub struct Limits {
    /// At most this many entries in the home.
    pub share: Option<u64>,
    /// A new entry only for a VM whose unit isn't loaded.
    pub unloaded_units_only: bool,
}

/// The VM's slot in `slots`, held under the map's lock: its own if the map gives it one in that
/// home, else the first free one below `capacity` (in no entry, with no folder there; a folder no
/// entry names holds something). Makes the slot's folder (mode 0700) if missing, and drops stale
/// entries on the way. A kept slot at or above `capacity` is still returned: the caller decides.
/// Refuses a VM still held in another home (one id, one uid), and a new slot past `limits.share`
/// entries in this home or, with `limits.unloaded_units_only`, for a VM whose unit already runs
/// without an entry (another home's contained VM, or one from before the map had units).
pub fn allocate(
    map_dir: &Path,
    slots: &SlotsDir,
    vm: &str,
    capacity: u64,
    limits: Limits,
    unit_loaded: &mut dyn FnMut(&str) -> bool,
) -> Result<u64, Failure> {
    let _lock = lock(map_dir)?;
    let mut entries = read(map_dir)?;
    let mut changed = drop_stale(&mut entries, slots, vm, unit_loaded);
    let unit = Some(unit_of(vm));
    let own = entries
        .iter()
        .position(|entry| entry.vm == vm && entry.slots_dir == slots.path);
    let slot = match own {
        Some(index) => {
            if entries[index].unit != unit {
                entries[index].unit = unit;
                changed = true;
            }
            entries[index].slot
        }
        None => {
            // Stale ones are gone: what's left is in use there.
            if let Some(held) = entries.iter().find(|entry| entry.vm == vm) {
                return Err(failure(
                    EXIT_ELSEWHERE,
                    format!(
                        "VM {vm} holds slot {} in {}, which is still in use",
                        held.slot, held.slots_dir
                    ),
                ));
            }
            let in_home = entries
                .iter()
                .filter(|entry| entry.slots_dir == slots.path)
                .count() as u64;
            if limits.unloaded_units_only && unit_loaded(&unit_of(vm)) {
                if changed {
                    write(map_dir, &entries)?;
                }
                return Err(failure(
                    EXIT_ELSEWHERE,
                    format!("{} runs without a slot here", unit_of(vm)),
                ));
            }
            if let Some(limit) = limits.share.filter(|limit| in_home >= *limit) {
                if changed {
                    write(map_dir, &entries)?;
                }
                return Err(failure(
                    EXIT_FULL,
                    format!("this home holds {in_home} slots, its share of {limit}"),
                ));
            }
            let free = (0..capacity.min(SLOT_LIMIT)).find(|&slot| {
                !entries.iter().any(|entry| entry.slot == slot)
                    && !present_at(slots.fd.as_fd(), slot)
            });
            let slot = free.ok_or_else(|| {
                failure(
                    EXIT_FULL,
                    format!("all {capacity} slots your subordinate ids allow are taken"),
                )
            })?;
            entries.push(Entry {
                vm: vm.to_owned(),
                slot,
                slots_dir: slots.path.clone(),
                unit,
            });
            changed = true;
            slot
        }
    };
    if changed {
        write(map_dir, &entries)?;
    }
    let name = sys::cstring(slot_name(slot).as_bytes())
        .map_err(|error| failure(EXIT_SYSTEM, error.to_string()))?;
    sys::ensure_directory(slots.fd.as_fd(), &name, 0o700)
        .map_err(|error| failure(EXIT_SYSTEM, format!("slot {slot}'s folder: {error}")))?;
    Ok(slot)
}

/// Frees the VM's slot in `slots` once its folder is gone and its unit isn't loaded; else keeps
/// it (a later allocation drops it then). Whether it was freed.
pub fn release(
    map_dir: &Path,
    slots: &SlotsDir,
    vm: &str,
    unit_loaded: &mut dyn FnMut(&str) -> bool,
) -> Result<bool, Failure> {
    let _lock = lock(map_dir)?;
    let mut entries = read(map_dir)?;
    let Some(index) = entries
        .iter()
        .position(|entry| entry.vm == vm && entry.slots_dir == slots.path)
    else {
        return Ok(false);
    };
    let entry = &entries[index];
    if slots.holds(entry) || entry.unit.as_deref().is_some_and(&mut *unit_loaded) {
        return Ok(false);
    }
    entries.remove(index);
    write(map_dir, &entries)?;
    Ok(true)
}

/// Drops the entries of the home whose `vm/slots` is `slots_dir` once their folder is gone and
/// their unit isn't loaded, as after that home is removed; how many. Others stay. The caller holds
/// the map's lock across the removal, so no allocation or start slips in between.
pub fn forget_home(
    map_dir: &Path,
    _held: &Lock,
    slots_dir: &str,
    unit_loaded: &mut dyn FnMut(&str) -> bool,
) -> Result<usize, Failure> {
    let mut entries = read(map_dir)?;
    let before = entries.len();
    entries.retain(|entry| {
        entry.slots_dir != slots_dir
            || present_elsewhere(&entry.slots_dir, entry.slot)
            || entry.unit.as_deref().is_some_and(&mut *unit_loaded)
    });
    let dropped = before - entries.len();
    if dropped > 0 {
        write(map_dir, &entries)?;
    }
    Ok(dropped)
}

/// Whether the map gives `slot` in `slots_dir` to `vm`.
pub fn assigned(entries: &[Entry], slots_dir: &str, vm: &str, slot: u64) -> bool {
    entries
        .iter()
        .any(|entry| entry.vm == vm && entry.slots_dir == slots_dir && entry.slot == slot)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;
    use std::time::{Duration, Instant};

    const A: &str = "00000000000000aa";
    const B: &str = "00000000000000bb";

    /// A scratch folder holding a map folder and two homes' `vm/slots`, removed when dropped.
    struct Scratch(PathBuf);

    impl Scratch {
        fn new(name: &str) -> Scratch {
            let dir =
                std::env::temp_dir().join(format!("f10-slots-test-{name}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            for home in ["app", "prove"] {
                std::fs::create_dir_all(dir.join(home).join("vm/slots")).unwrap();
            }
            Scratch(dir)
        }

        fn map(&self) -> PathBuf {
            self.0.join("state/f10-vm/isolated-slots")
        }

        fn home(&self, name: &str) -> SlotsDir {
            SlotsDir::open(self.0.join(name).join("vm/slots").as_os_str()).unwrap()
        }

        fn slot_dir(&self, home: &str, slot: u64) -> PathBuf {
            self.0.join(home).join(format!("vm/slots/{slot:05}"))
        }

        fn map_text(&self) -> String {
            std::fs::read_to_string(self.map().join(MAP_FILE)).unwrap()
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn none_loaded() -> impl FnMut(&str) -> bool {
        |_| false
    }

    #[test]
    fn allocates_keeps_and_releases_a_vms_slot() {
        let scratch = Scratch::new("allocate");
        let app = scratch.home("app");
        // A folder no entry names holds something: no VM gets its slot.
        std::fs::create_dir(scratch.slot_dir("app", 0)).unwrap();

        let a = allocate(
            &scratch.map(),
            &app,
            A,
            10,
            Limits::default(),
            &mut none_loaded(),
        )
        .unwrap();
        assert_eq!(a, 1);
        let folder = std::fs::metadata(scratch.slot_dir("app", 1)).unwrap();
        assert!(folder.is_dir());
        assert_eq!(folder.permissions().mode() & 0o777, 0o700);
        let map_dir = std::fs::metadata(scratch.map()).unwrap();
        assert_eq!(map_dir.permissions().mode() & 0o777, 0o700);
        assert_eq!(
            scratch.map_text(),
            format!(
                r#"{{"version":1,"slots":{{"{A}":{{"slot":1,"slotsDirectory":"{}","unit":"f10-vm-{A}.service"}}}}}}"#,
                app.path
            )
        );
        let mode = std::fs::metadata(scratch.map().join(MAP_FILE)).unwrap();
        assert_eq!(mode.permissions().mode() & 0o777, 0o600);

        // Kept, and its folder made again if it went.
        assert_eq!(
            allocate(
                &scratch.map(),
                &app,
                A,
                10,
                Limits::default(),
                &mut none_loaded()
            )
            .unwrap(),
            1
        );
        assert_eq!(
            allocate(
                &scratch.map(),
                &app,
                B,
                10,
                Limits::default(),
                &mut none_loaded()
            )
            .unwrap(),
            2
        );
        std::fs::remove_dir(scratch.slot_dir("app", 1)).unwrap();
        assert_eq!(
            allocate(
                &scratch.map(),
                &app,
                A,
                10,
                Limits::default(),
                &mut none_loaded()
            )
            .unwrap(),
            1
        );
        assert!(scratch.slot_dir("app", 1).is_dir());

        // Released only once its folder is gone and its unit isn't loaded.
        assert!(!release(&scratch.map(), &app, A, &mut none_loaded()).unwrap());
        std::fs::remove_dir(scratch.slot_dir("app", 1)).unwrap();
        assert!(!release(&scratch.map(), &app, A, &mut |_| true).unwrap());
        assert!(release(&scratch.map(), &app, A, &mut none_loaded()).unwrap());
        assert!(!scratch.map_text().contains(A));
        assert!(!release(&scratch.map(), &app, A, &mut none_loaded()).unwrap());
        assert_eq!(
            allocate(
                &scratch.map(),
                &app,
                A,
                10,
                Limits::default(),
                &mut none_loaded()
            )
            .unwrap(),
            1
        );
    }

    #[test]
    fn homes_share_the_map_and_never_a_slot() {
        let scratch = Scratch::new("homes");
        let (app, prove) = (scratch.home("app"), scratch.home("prove"));
        assert_eq!(
            allocate(
                &scratch.map(),
                &app,
                A,
                10,
                Limits::default(),
                &mut none_loaded()
            )
            .unwrap(),
            0
        );
        assert_eq!(
            allocate(
                &scratch.map(),
                &prove,
                B,
                10,
                Limits::default(),
                &mut none_loaded()
            )
            .unwrap(),
            1
        );
        // A home can't release another's VM.
        std::fs::remove_dir(scratch.slot_dir("prove", 1)).unwrap();
        assert!(!release(&scratch.map(), &app, B, &mut none_loaded()).unwrap());

        // Its folder gone while its unit runs, the slot's uid is still that VM's.
        let c = "00000000000000cc";
        let mut loaded = |unit: &str| unit == format!("f10-vm-{B}.service");
        assert_eq!(
            allocate(&scratch.map(), &app, c, 10, Limits::default(), &mut loaded).unwrap(),
            2
        );
        // Stopped, a later allocation drops its entry and hands the slot out.
        let d = "00000000000000dd";
        assert_eq!(
            allocate(
                &scratch.map(),
                &app,
                d,
                10,
                Limits::default(),
                &mut none_loaded()
            )
            .unwrap(),
            1
        );
        assert!(!scratch.map_text().contains(B));

        // One VM id is one uid: another home can't take it while its slot is in use there,
        // nor so free the slot for another VM.
        let held = allocate(
            &scratch.map(),
            &prove,
            A,
            10,
            Limits::default(),
            &mut none_loaded(),
        )
        .err();
        assert_eq!(held.map(|failure| failure.code), Some(EXIT_ELSEWHERE));
        std::fs::remove_dir(scratch.slot_dir("app", 0)).unwrap();
        let mut a_runs = |unit: &str| unit == format!("f10-vm-{A}.service");
        let held = allocate(
            &scratch.map(),
            &prove,
            A,
            10,
            Limits::default(),
            &mut a_runs,
        )
        .err();
        assert_eq!(held.map(|failure| failure.code), Some(EXIT_ELSEWHERE));
        let e = "00000000000000ee";
        assert_eq!(
            allocate(
                &scratch.map(),
                &prove,
                e,
                10,
                Limits::default(),
                &mut a_runs
            )
            .unwrap(),
            3
        );
        // Stale there, it moves.
        let moved = allocate(
            &scratch.map(),
            &prove,
            A,
            10,
            Limits::default(),
            &mut none_loaded(),
        )
        .unwrap();
        assert_eq!(moved, 0);
        let entries = read(&scratch.map()).unwrap();
        let a: Vec<_> = entries.iter().filter(|entry| entry.vm == A).collect();
        assert_eq!(a.len(), 1);
        assert_eq!(a[0].slots_dir, prove.path);
    }

    #[test]
    fn caps_a_homes_share() {
        let scratch = Scratch::new("share");
        let (app, prove) = (scratch.home("app"), scratch.home("prove"));
        for vm in ["00000000000000a1", "00000000000000a2"] {
            allocate(
                &scratch.map(),
                &app,
                vm,
                10,
                Limits {
                    share: Some(2),
                    ..Limits::default()
                },
                &mut none_loaded(),
            )
            .unwrap();
        }
        let over = allocate(
            &scratch.map(),
            &app,
            A,
            10,
            Limits {
                share: Some(2),
                ..Limits::default()
            },
            &mut none_loaded(),
        )
        .err();
        assert_eq!(over.map(|failure| failure.code), Some(EXIT_FULL));
        // Its own VMs keep their slots; other homes aren't held to its share.
        let kept = allocate(
            &scratch.map(),
            &app,
            "00000000000000a1",
            10,
            Limits {
                share: Some(2),
                ..Limits::default()
            },
            &mut none_loaded(),
        );
        assert_eq!(kept.unwrap(), 0);
        assert_eq!(
            allocate(
                &scratch.map(),
                &prove,
                B,
                10,
                Limits::default(),
                &mut none_loaded()
            )
            .unwrap(),
            2
        );
        // A freed slot makes room again.
        std::fs::remove_dir(scratch.slot_dir("app", 1)).unwrap();
        assert_eq!(
            allocate(
                &scratch.map(),
                &app,
                A,
                10,
                Limits {
                    share: Some(2),
                    ..Limits::default()
                },
                &mut none_loaded()
            )
            .unwrap(),
            1
        );
    }

    #[test]
    fn refuses_past_its_capacity() {
        let scratch = Scratch::new("full");
        let app = scratch.home("app");
        allocate(
            &scratch.map(),
            &app,
            A,
            1,
            Limits::default(),
            &mut none_loaded(),
        )
        .unwrap();
        let full = allocate(
            &scratch.map(),
            &app,
            B,
            1,
            Limits::default(),
            &mut none_loaded(),
        )
        .err()
        .unwrap();
        assert_eq!(full.code, EXIT_FULL);
        // A slot kept from a larger range is still the VM's: the server decides.
        assert_eq!(
            allocate(
                &scratch.map(),
                &app,
                A,
                0,
                Limits::default(),
                &mut none_loaded()
            )
            .unwrap(),
            0
        );
    }

    #[test]
    fn concurrent_allocations_never_share_a_slot() {
        let scratch = Scratch::new("concurrent");
        let map = scratch.map();
        let homes = [
            scratch.0.join("app/vm/slots"),
            scratch.0.join("prove/vm/slots"),
        ];
        let threads: Vec<_> = (0..24u64)
            .map(|index| {
                let map = map.clone();
                let home = homes[(index % 2) as usize].clone();
                std::thread::spawn(move || {
                    let slots = SlotsDir::open(home.as_os_str()).unwrap();
                    let vm = format!("{index:016x}");
                    allocate(&map, &slots, &vm, 100, Limits::default(), &mut |_| false).unwrap()
                })
            })
            .collect();
        let mut slots: Vec<u64> = threads.into_iter().map(|t| t.join().unwrap()).collect();
        slots.sort();
        assert_eq!(slots, (0..24).collect::<Vec<_>>());
        assert_eq!(read(&map).unwrap().len(), 24);
    }

    #[test]
    fn waits_for_a_lock_another_process_holds() {
        let scratch = Scratch::new("lock");
        let app = scratch.home("app");
        let held = lock(&scratch.map()).unwrap();
        let map = scratch.map();
        let path = app.path.clone();
        let waiter = std::thread::spawn(move || {
            let slots = SlotsDir::open(OsStr::new(&path)).unwrap();
            allocate(&map, &slots, A, 10, Limits::default(), &mut |_| false).unwrap()
        });
        std::thread::sleep(Duration::from_millis(200));
        assert!(!scratch.map().join(MAP_FILE).exists());
        drop(held);
        assert_eq!(waiter.join().unwrap(), 0);
    }

    /// As `vmSlots.ts` (JSON.stringify of its Schema) wrote it, with an entry from before units.
    const TS_MAP: &str = r#"{"version":1,"slots":{"ef209834aea8d8df":{"slot":0,"slotsDirectory":"/home/u/.cache/f10-prove/base/vm/slots","unit":"f10-vm-ef209834aea8d8df.service"},"0123456789abcdef":{"slot":7,"slotsDirectory":"/home/u/.f10/vm/slots"}}}"#;

    #[test]
    fn reads_and_writes_the_servers_map_unchanged() {
        let entries = parse_map(TS_MAP.as_bytes()).unwrap();
        assert_eq!(
            entries,
            vec![
                Entry {
                    vm: "ef209834aea8d8df".into(),
                    slot: 0,
                    slots_dir: "/home/u/.cache/f10-prove/base/vm/slots".into(),
                    unit: Some("f10-vm-ef209834aea8d8df.service".into()),
                },
                Entry {
                    vm: "0123456789abcdef".into(),
                    slot: 7,
                    slots_dir: "/home/u/.f10/vm/slots".into(),
                    unit: None,
                },
            ]
        );
        assert_eq!(format_map(&entries), TS_MAP);
        assert_eq!(parse_map(br#"{"version":1,"slots":{}}"#), Ok(vec![]));
    }

    #[test]
    fn refuses_a_malformed_map_and_leaves_it() {
        for bad in [
            "",
            "{",
            "[]",
            r#"{"version":2,"slots":{}}"#,
            r#"{"slots":{}}"#,
            r#"{"version":1}"#,
            r#"{"version":1,"slots":{},"extra":1}"#,
            r#"{"version":1,"slots":{"a":1}}"#,
            r#"{"version":1,"slots":{"a":{"slot":1}}}"#,
            r#"{"version":1,"slots":{"a":{"slotsDirectory":"/s"}}}"#,
            r#"{"version":1,"slots":{"a":{"slot":100000,"slotsDirectory":"/s"}}}"#,
            r#"{"version":1,"slots":{"a":{"slot":-1,"slotsDirectory":"/s"}}}"#,
            r#"{"version":1,"slots":{"a":{"slot":1.5,"slotsDirectory":"/s"}}}"#,
            r#"{"version":1,"slots":{"a":{"slot":"1","slotsDirectory":"/s"}}}"#,
            r#"{"version":1,"slots":{"a":{"slot":1,"slotsDirectory":"/s","unit":null}}}"#,
            r#"{"version":1,"slots":{"a":{"slot":1,"slotsDirectory":"/s","x":1}}}"#,
            r#"{"version":1,"slots":{"a":{"slot":1,"slotsDirectory":"/s"},"a":{"slot":2,"slotsDirectory":"/s"}}}"#,
        ] {
            let refused = parse_map(bad.as_bytes()).err();
            assert_eq!(
                refused.map(|failure| failure.code),
                Some(EXIT_MAP),
                "{bad:?}"
            );
        }
        let scratch = Scratch::new("malformed");
        let app = scratch.home("app");
        std::fs::create_dir_all(scratch.map()).unwrap();
        std::fs::write(scratch.map().join(MAP_FILE), "{").unwrap();
        let refused = allocate(
            &scratch.map(),
            &app,
            A,
            10,
            Limits::default(),
            &mut none_loaded(),
        )
        .err();
        assert_eq!(refused.map(|failure| failure.code), Some(EXIT_MAP));
        assert_eq!(scratch.map_text(), "{");
        assert!(!scratch.slot_dir("app", 0).exists());
    }

    #[test]
    fn opens_only_the_callers_real_slots_folder() {
        let scratch = Scratch::new("open");
        std::os::unix::fs::symlink(scratch.0.join("app"), scratch.0.join("link")).unwrap();
        let through_link = SlotsDir::open(scratch.0.join("link/vm/slots").as_os_str());
        assert_eq!(through_link.err().map(|failure| failure.code), Some(66));
        let missing = SlotsDir::open(scratch.0.join("gone/vm/slots").as_os_str());
        assert_eq!(missing.err().map(|failure| failure.code), Some(66));
    }

    #[test]
    fn a_held_lock_gives_up_at_its_deadline() {
        let scratch = Scratch::new("deadline");
        let _held = lock(&scratch.map()).unwrap();
        let path = sys::cstring(scratch.map().join(LOCK_FILE).as_os_str().as_bytes()).unwrap();
        // In a child, whose alarm no other test thread can reset.
        let child = unsafe { libc::fork() };
        if child == 0 {
            // Other tests' sockets, whose hangups this copy would hide.
            let _ = sys::close_from(3, false);
            let fd = sys::openat(None, &path, libc::O_RDWR).unwrap();
            let started = Instant::now();
            let timed_out = matches!(sys::flock_exclusive_within(fd.as_fd(), 1), Ok(false))
                && started.elapsed() >= Duration::from_millis(900);
            unsafe { libc::_exit(if timed_out { 0 } else { 1 }) };
        }
        let mut status = 0;
        unsafe { libc::waitpid(child, &mut status, 0) };
        assert!(libc::WIFEXITED(status) && libc::WEXITSTATUS(status) == 0);
    }

    #[test]
    fn may_refuse_a_vm_whose_unit_runs_without_an_entry() {
        let scratch = Scratch::new("running");
        let app = scratch.home("app");
        let broker = Limits {
            unloaded_units_only: true,
            ..Limits::default()
        };
        let mut a_runs = |unit: &str| unit == unit_of(A);
        let refused = allocate(&scratch.map(), &app, A, 10, broker, &mut a_runs).err();
        assert_eq!(refused.map(|failure| failure.code), Some(EXIT_ELSEWHERE));
        assert!(!scratch.map().join(MAP_FILE).exists());
        // Its own VM, once placed, keeps its slot while it runs.
        assert_eq!(
            allocate(&scratch.map(), &app, A, 10, broker, &mut none_loaded()).unwrap(),
            0
        );
        assert_eq!(
            allocate(&scratch.map(), &app, A, 10, broker, &mut a_runs).unwrap(),
            0
        );
        // Host servers aren't held to it.
        assert_eq!(
            allocate(&scratch.map(), &app, B, 10, Limits::default(), &mut |_| {
                true
            })
            .unwrap(),
            1
        );
    }

    #[test]
    fn forgets_a_removed_homes_entries_but_running_ones() {
        let scratch = Scratch::new("forget");
        let (app, prove) = (scratch.home("app"), scratch.home("prove"));
        let c = "00000000000000cc";
        for vm in [A, c] {
            allocate(
                &scratch.map(),
                &app,
                vm,
                10,
                Limits::default(),
                &mut none_loaded(),
            )
            .unwrap();
        }
        allocate(
            &scratch.map(),
            &prove,
            B,
            10,
            Limits::default(),
            &mut none_loaded(),
        )
        .unwrap();
        let home = app.path.clone();
        drop(app);
        std::fs::remove_dir_all(scratch.0.join("app/vm")).unwrap();

        let mut c_runs = |unit: &str| unit == unit_of(c);
        let held = lock(&scratch.map()).unwrap();
        assert_eq!(
            forget_home(&scratch.map(), &held, &home, &mut c_runs).unwrap(),
            1
        );
        drop(held);
        let left: Vec<String> = read(&scratch.map())
            .unwrap()
            .into_iter()
            .map(|entry| entry.vm)
            .collect();
        assert_eq!(left, [c, B]);
        // With no map there is nothing to forget, and no map is written for it.
        let empty = scratch.0.join("no-map");
        let held = lock(&empty).unwrap();
        assert_eq!(
            forget_home(&empty, &held, &home, &mut none_loaded()).unwrap(),
            0
        );
        assert!(!empty.join(MAP_FILE).exists());
    }
}
