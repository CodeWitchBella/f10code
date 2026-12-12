//! The ACLs that let an isolated VM's uid use its slot (`grantVm`, `grantSnapshot` and
//! `restrictRun` in `packages/vm-firecracker/src/vmAccess.ts`), set by the broker because a
//! sandboxed server can't name that uid. The slot folder is the sandbox's to change, so nothing
//! here goes by path: every file is opened beneath the one descriptor of the slot folder (the
//! snapshot files beneath the checked `hibernation`'s), through no symlink or mount, checked, and
//! its ACL set on that descriptor (`fsetxattr`), never through `setfacl`, which follows links.
//!
//! A slot file must be a regular file the user owns with no other hard link (one to a file
//! outside would otherwise pass: `RESOLVE_NO_XDEV` stops only mount crossings), or a folder the
//! user owns. Every file is checked before any ACL changes, so a refusal changes nothing. A write
//! that fails partway (say ENOSPC, the xattr space full) can leave the files before it granted:
//! only the slot's own files, which passed the checks.

use std::ffi::CStr;
use std::io;
use std::os::fd::{AsFd, AsRawFd, BorrowedFd, OwnedFd};

use crate::{failure, sys, Failure, EXIT_SLOT_DIR, EXIT_SYSTEM};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Op {
    /// While the VM runs: its folder, `hibernation`, its files, and binding in `run`.
    GrantVm,
    /// The files a snapshot writes, made since the VM started; `run` stays restricted.
    GrantSnapshot,
    /// Once Firecracker bound both sockets, before the guest runs: the VM can't add or swap any.
    RestrictRun,
}

impl Op {
    pub fn parse(name: &str) -> Option<Op> {
        match name {
            "grantVm" => Some(Op::GrantVm),
            "grantSnapshot" => Some(Op::GrantSnapshot),
            "restrictRun" => Some(Op::RestrictRun),
            _ => None,
        }
    }
}

#[derive(Clone, Copy, Debug)]
pub struct Ids {
    /// The user, who owns every file.
    pub owner: u32,
    pub vm_uid: u32,
}

const HIBERNATION: &CStr = c"hibernation";
const RUN: &CStr = c"run";
/// `vmFilesIn`'s `readWrite`, in its order: the disk and logs in the slot folder, then the
/// snapshot files in `hibernation`.
const READ_WRITE: [(&CStr, bool); 6] = [
    (c"data.ext4", false),
    (c"firecracker.log", false),
    (c"serial.log", false),
    (c"memory", true),
    (c"vmstate", true),
    (c"vmstate.pending", true),
];
/// A setup build's output (`THREAD_SETUP_FILE`), its VM's own until it moves to the store, so
/// granted only when asked (`writableSetup`). A thread's `setup.img` is a hard link to the store's
/// image, which the hard-link check refuses anyway.
const SETUP: &CStr = c"setup.img";
/// What Firecracker binds in `run`: its API socket and the vsock (`RUN_SOCKETS` in
/// `FirecrackerVmRuntime.ts`, held equal by the fixture).
const RUN_SOCKETS: [&CStr; 2] = [c"api.sock", c"v.sock"];

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
enum Tag {
    UserObj,
    User(u32),
    GroupObj,
    Mask,
    Other,
}

const R: u16 = 4;
const W: u16 = 2;
const X: u16 = 1;

type Entries = Vec<(Tag, u16)>;

#[derive(Debug, PartialEq)]
struct Acl {
    access: Entries,
    /// A folder's default ACL; `None` removes it, as `setfacl --restore` does for one not listed.
    default: Option<Entries>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Kind {
    Folder,
    File,
}

struct Target {
    /// In its folder; `.` is the slot folder itself.
    name: &'static CStr,
    /// In `hibernation`, not the slot folder.
    in_hibernation: bool,
    kind: Kind,
    /// Skipped when missing, as `vmAccess.ts` skips files that don't exist.
    optional: bool,
    acl: Acl,
}

// group:: stays empty: systemd chmods the slot folder 0710 on each start, which with an ACL sets
// only the mask, so the user's group never gets in.
fn with_vm(owner: u16, vm_uid: u32, vm: u16) -> Entries {
    vec![
        (Tag::UserObj, owner),
        (Tag::User(vm_uid), vm),
        (Tag::GroupObj, 0),
        (Tag::Mask, vm),
        (Tag::Other, 0),
    ]
}

// Sockets Firecracker binds there inherit the user's entry, so the server can connect; the
// server's proxy socket inherits the VM's.
fn run_defaults(ids: Ids) -> Entries {
    vec![
        (Tag::UserObj, R | W | X),
        (Tag::User(ids.owner), R | W | X),
        (Tag::User(ids.vm_uid), R | W | X),
        (Tag::GroupObj, 0),
        (Tag::Mask, R | W | X),
        (Tag::Other, 0),
    ]
}

/// What `op` sets, in `vmAccess.ts`'s order, each with its whole ACL. `setup`: a setup build's,
/// whose output follows the six files, as the server appends it.
fn targets(op: Op, setup: bool, ids: Ids) -> Vec<Target> {
    let folder = |name, optional| Target {
        name,
        in_hibernation: false,
        kind: Kind::Folder,
        optional,
        acl: Acl {
            access: with_vm(R | W | X, ids.vm_uid, X),
            default: None,
        },
    };
    let run = |vm| Target {
        name: RUN,
        in_hibernation: false,
        kind: Kind::Folder,
        optional: false,
        acl: Acl {
            access: with_vm(R | W | X, ids.vm_uid, vm),
            default: Some(run_defaults(ids)),
        },
    };
    if op == Op::RestrictRun {
        return vec![run(R | X)];
    }
    let mut targets = vec![folder(c".", false), folder(HIBERNATION, true)];
    let setup = setup.then_some((SETUP, false));
    targets.extend(
        READ_WRITE
            .iter()
            .chain(&setup)
            .map(|&(name, in_hibernation)| Target {
                name,
                in_hibernation,
                kind: Kind::File,
                optional: true,
                acl: Acl {
                    access: with_vm(R | W, ids.vm_uid, R | W),
                    default: None,
                },
            }),
    );
    if op == Op::GrantVm {
        targets.push(run(R | W | X));
    }
    targets
}

/// `system.posix_acl_*`'s value: version 2, then `{tag, perm, id}` per entry, little-endian,
/// sorted by tag and id as the kernel requires.
fn xattr(entries: &Entries) -> Vec<u8> {
    const UNDEFINED_ID: u32 = u32::MAX;
    let mut sorted = entries.clone();
    sorted.sort();
    let mut bytes = 2u32.to_le_bytes().to_vec();
    for (tag, perm) in sorted {
        let (code, id): (u16, u32) = match tag {
            Tag::UserObj => (0x01, UNDEFINED_ID),
            Tag::User(uid) => (0x02, uid),
            Tag::GroupObj => (0x04, UNDEFINED_ID),
            Tag::Mask => (0x10, UNDEFINED_ID),
            Tag::Other => (0x20, UNDEFINED_ID),
        };
        bytes.extend(code.to_le_bytes());
        bytes.extend(perm.to_le_bytes());
        bytes.extend(id.to_le_bytes());
    }
    bytes
}

fn check(result: libc::c_int) -> io::Result<()> {
    if result < 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

/// `name` beneath `dir` as an `O_PATH` descriptor: no symlink (the last component included), no
/// `..` out of it, no mount crossed.
fn open_beneath(dir: BorrowedFd, name: &CStr) -> io::Result<OwnedFd> {
    let mut how: libc::open_how = unsafe { std::mem::zeroed() };
    how.flags = (libc::O_PATH | libc::O_CLOEXEC) as u64;
    how.resolve = libc::RESOLVE_BENEATH
        | libc::RESOLVE_NO_SYMLINKS
        | libc::RESOLVE_NO_XDEV
        | libc::RESOLVE_NO_MAGICLINKS;
    let fd = unsafe {
        libc::syscall(
            libc::SYS_openat2,
            dir.as_raw_fd(),
            name.as_ptr(),
            &how as *const libc::open_how,
            std::mem::size_of::<libc::open_how>(),
        )
    };
    if fd < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(unsafe { std::os::fd::FromRawFd::from_raw_fd(fd as libc::c_int) })
}

/// The same file as `fd`, read-only, which `fsetxattr` needs: never a path lookup again.
fn reopen(fd: BorrowedFd, kind: Kind) -> io::Result<OwnedFd> {
    let path = sys::cstring(format!("/proc/self/fd/{}", fd.as_raw_fd()).as_bytes())?;
    let flags = match kind {
        Kind::Folder => libc::O_RDONLY | libc::O_DIRECTORY,
        Kind::File => libc::O_RDONLY | libc::O_NOCTTY | libc::O_NONBLOCK,
    };
    sys::openat(None, &path, flags)
}

fn shown(name: &CStr) -> String {
    match name.to_bytes() {
        b"." => "the slot folder".into(),
        bytes => String::from_utf8_lossy(bytes).into_owned(),
    }
}

/// The target's name from the slot folder, as messages and `vmAccess.ts` give it.
fn path_of(target: &Target) -> String {
    let name = shown(target.name);
    if target.in_hibernation {
        format!("{}/{name}", shown(HIBERNATION))
    } else {
        name
    }
}

fn refuse(shown: &str, reason: &str) -> Failure {
    failure(EXIT_SLOT_DIR, format!("{shown} {reason}"))
}

fn open_error(name: &str) -> impl Fn(io::Error) -> Failure + '_ {
    move |error| match error.raw_os_error() {
        Some(libc::ELOOP) => refuse(name, "is or goes through a symlink"),
        Some(libc::EXDEV) => refuse(name, "is or goes through another mount"),
        Some(libc::ENOTDIR) => refuse(name, "goes through a file"),
        _ => failure(EXIT_SYSTEM, format!("{name}: {error}")),
    }
}

/// `leaf` in `dir`, opened and checked, or `None` if it is optional and missing. `name` is how
/// messages show it.
fn open_target(
    dir: BorrowedFd,
    leaf: &CStr,
    name: &str,
    kind: Kind,
    optional: bool,
    owner: u32,
) -> Result<Option<OwnedFd>, Failure> {
    let fd = match open_beneath(dir, leaf) {
        Err(error) if optional && error.raw_os_error() == Some(libc::ENOENT) => return Ok(None),
        result => result.map_err(open_error(name))?,
    };
    let stat = sys::fstat(fd.as_fd()).map_err(open_error(name))?;
    match kind {
        Kind::Folder if !sys::is_type(&stat, libc::S_IFDIR) => {
            return Err(refuse(name, "is not a folder"))
        }
        Kind::File if !sys::is_type(&stat, libc::S_IFREG) => {
            return Err(refuse(name, "is not a regular file"))
        }
        Kind::File if stat.st_nlink != 1 => return Err(refuse(name, "has other hard links")),
        _ => {}
    }
    if stat.st_uid != owner {
        return Err(refuse(name, "is not yours"));
    }
    Ok(Some(reopen(fd.as_fd(), kind).map_err(open_error(name))?))
}

/// Fails unless each of Firecracker's sockets in `run` is a socket the VM's uid bound.
fn check_sockets(run: BorrowedFd, vm_uid: u32) -> Result<(), Failure> {
    for name in RUN_SOCKETS {
        let owned = open_beneath(run, name)
            .and_then(|fd| sys::fstat(fd.as_fd()))
            .is_ok_and(|stat| sys::is_type(&stat, libc::S_IFSOCK) && stat.st_uid == vm_uid);
        if !owned {
            return Err(failure(
                EXIT_SLOT_DIR,
                format!(
                    "run/{} is not a socket the VM's own uid bound",
                    name.to_string_lossy()
                ),
            ));
        }
    }
    Ok(())
}

fn set(fd: BorrowedFd, name: &str, kind: Kind, acl: &Acl) -> Result<(), Failure> {
    let failed = |error: io::Error| failure(EXIT_SYSTEM, format!("{name}: {error}"));
    let write = |attribute: &CStr, entries: &Entries| {
        let value = xattr(entries);
        check(unsafe {
            libc::fsetxattr(
                fd.as_raw_fd(),
                attribute.as_ptr(),
                value.as_ptr().cast(),
                value.len(),
                0,
            )
        })
    };
    write(c"system.posix_acl_access", &acl.access).map_err(failed)?;
    if kind == Kind::Folder {
        match &acl.default {
            Some(entries) => write(c"system.posix_acl_default", entries).map_err(failed)?,
            None => match check(unsafe {
                libc::fremovexattr(fd.as_raw_fd(), c"system.posix_acl_default".as_ptr())
            }) {
                Err(error) if error.raw_os_error() != Some(libc::ENODATA) => {
                    return Err(failed(error))
                }
                _ => {}
            },
        }
    }
    Ok(())
}

/// Sets `op`'s ACLs in the slot folder `slot` (a descriptor opened through no symlink, as
/// `open_slot_dir` gives it), for the VM uid the broker derived itself; `setup` adds a setup
/// build's output.
pub fn apply(op: Op, setup: bool, slot: BorrowedFd, ids: Ids) -> Result<(), Failure> {
    let mut opened = Vec::new();
    let mut hibernation: Option<OwnedFd> = None;
    for target in targets(op, setup, ids) {
        let dir = match (target.in_hibernation, &hibernation) {
            (false, _) => slot,
            (true, Some(fd)) => fd.as_fd(),
            // No `hibernation`, so none of its files.
            (true, None) => continue,
        };
        let name = path_of(&target);
        let fd = open_target(
            dir,
            target.name,
            &name,
            target.kind,
            target.optional,
            ids.owner,
        )?;
        if let Some(fd) = fd {
            if op == Op::RestrictRun {
                check_sockets(fd.as_fd(), ids.vm_uid)?;
            }
            if target.name == HIBERNATION {
                let copy = fd
                    .try_clone()
                    .map_err(|error| failure(EXIT_SYSTEM, format!("{name}: {error}")))?;
                hibernation = Some(copy);
            }
            opened.push((fd, name, target));
        }
    }
    for (fd, name, target) in &opened {
        set(fd.as_fd(), name, target.kind, &target.acl)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::iter::Peekable;
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::fs::{symlink, PermissionsExt};
    use std::os::unix::net::UnixListener;
    use std::path::{Path, PathBuf};
    use std::str::Chars;

    /// The target's path from the slot folder.
    fn name_of(target: &Target) -> String {
        match target.name.to_bytes() {
            b"." => ".".into(),
            _ => path_of(target),
        }
    }

    /// One ACL as `vmAccess.ts` (and `getfacl -E`) writes it.
    fn lines(acl: &Acl) -> Vec<String> {
        let line = |prefix: &str, (tag, perm): &(Tag, u16)| {
            let bits: String = [(R, 'r'), (W, 'w'), (X, 'x')]
                .iter()
                .map(|(bit, letter)| if perm & bit != 0 { *letter } else { '-' })
                .collect();
            let (kind, id) = match tag {
                Tag::UserObj => ("user", String::new()),
                Tag::User(uid) => ("user", uid.to_string()),
                Tag::GroupObj => ("group", String::new()),
                Tag::Mask => ("mask", String::new()),
                Tag::Other => ("other", String::new()),
            };
            format!("{prefix}{kind}:{id}:{bits}")
        };
        let mut lines: Vec<String> = acl.access.iter().map(|entry| line("", entry)).collect();
        if let Some(default) = &acl.default {
            lines.extend(default.iter().map(|entry| line("default:", entry)));
        }
        lines
    }

    /// `vmAccess.ts`'s `restoreSpec` text for what `op` sets when `existing` exist.
    fn spec(op: Op, setup: bool, directory: &str, existing: &[String], ids: Ids) -> String {
        targets(op, setup, ids)
            .iter()
            .filter(|target| {
                !target.optional || existing.iter().any(|name| *name == name_of(target))
            })
            .map(|target| {
                let file = match name_of(target).as_str() {
                    "." => directory.to_owned(),
                    name => format!("{directory}/{name}"),
                };
                format!("# file: {file}\n{}\n\n", lines(&target.acl).join("\n"))
            })
            .collect()
    }

    #[derive(Debug)]
    enum Json {
        Bool(bool),
        Text(String),
        Number(u32),
        List(Vec<Json>),
        Object(Vec<(String, Json)>),
    }

    impl Json {
        fn get(&self, key: &str) -> &Json {
            let Json::Object(fields) = self else {
                panic!("{self:?}")
            };
            &fields.iter().find(|(name, _)| name == key).unwrap().1
        }
        fn text(&self) -> String {
            let Json::Text(text) = self else {
                panic!("{self:?}")
            };
            text.clone()
        }
        fn number(&self) -> u32 {
            let Json::Number(number) = self else {
                panic!("{self:?}")
            };
            *number
        }
    }

    /// Just enough JSON for the fixture, whatever its formatting.
    fn parse(text: &mut Peekable<Chars>) -> Json {
        fn skip(text: &mut Peekable<Chars>) {
            while text
                .next_if(|c| c.is_whitespace() || *c == ',' || *c == ':')
                .is_some()
            {}
        }
        fn closes(text: &mut Peekable<Chars>, close: char) -> bool {
            skip(text);
            text.next_if_eq(&close).is_some()
        }
        skip(text);
        match text.next().unwrap() {
            '"' => {
                let mut value = String::new();
                loop {
                    match text.next().unwrap() {
                        '"' => break Json::Text(value),
                        '\\' => value.push(match text.next().unwrap() {
                            'n' => '\n',
                            other => other,
                        }),
                        c => value.push(c),
                    }
                }
            }
            '[' => {
                let mut items = Vec::new();
                while !closes(text, ']') {
                    items.push(parse(text));
                }
                Json::List(items)
            }
            '{' => {
                let mut fields = Vec::new();
                while !closes(text, '}') {
                    let key = parse(text).text();
                    fields.push((key, parse(text)));
                }
                Json::Object(fields)
            }
            first @ ('t' | 'f') => {
                let mut word = first.to_string();
                while let Some(letter) = text.next_if(char::is_ascii_alphabetic) {
                    word.push(letter);
                }
                Json::Bool(word == "true")
            }
            first => {
                let mut digits = first.to_string();
                while let Some(digit) = text.next_if(char::is_ascii_digit) {
                    digits.push(digit);
                }
                Json::Number(digits.parse().unwrap())
            }
        }
    }

    /// The fixture `vmAccess.test.ts` checks against `grantSpec` and `restrictRunSpec`.
    #[test]
    fn sets_what_the_server_sets() {
        let golden = parse(&mut include_str!("slot-acl-golden.json").chars().peekable());
        let Json::List(sockets) = golden.get("runSockets") else {
            panic!()
        };
        let sockets: Vec<String> = sockets.iter().map(Json::text).collect();
        assert_eq!(sockets, RUN_SOCKETS.map(|name| name.to_str().unwrap()));
        let Json::List(cases) = golden.get("cases") else {
            panic!()
        };
        assert_eq!(cases.len(), 5);
        for case in cases {
            let op = Op::parse(&case.get("op").text()).unwrap();
            let Json::Object(fields) = case else { panic!() };
            let setup = fields
                .iter()
                .any(|(key, value)| key == "writableSetup" && matches!(value, Json::Bool(true)));
            let ids = Ids {
                owner: case.get("owner").number(),
                vm_uid: case.get("vmUid").number(),
            };
            let Json::List(existing) = case.get("existing") else {
                panic!()
            };
            let existing: Vec<String> = existing.iter().map(Json::text).collect();
            assert_eq!(
                spec(op, setup, &case.get("directory").text(), &existing, ids),
                case.get("spec").text(),
                "{op:?} {existing:?}"
            );
        }
    }

    #[test]
    fn encodes_acls_as_the_kernel_reads_them() {
        let mut expected = 2u32.to_le_bytes().to_vec();
        for (tag, perm, id) in [
            (0x01u16, 7u16, u32::MAX),
            (0x02, 1, 1879100042),
            (0x04, 0, u32::MAX),
            (0x10, 1, u32::MAX),
            (0x20, 0, u32::MAX),
        ] {
            expected.extend(tag.to_le_bytes());
            expected.extend(perm.to_le_bytes());
            expected.extend(id.to_le_bytes());
        }
        assert_eq!(xattr(&with_vm(R | W | X, 1879100042, X)), expected);
        // Named users sort by id whatever order they're listed in.
        let defaults = xattr(&run_defaults(Ids {
            owner: 5000,
            vm_uid: 4000,
        }));
        assert_eq!(defaults[16..20], 4000u32.to_le_bytes());
        assert_eq!(defaults[24..28], 5000u32.to_le_bytes());
    }

    fn uid() -> u32 {
        unsafe { libc::getuid() }
    }

    struct Slot {
        root: PathBuf,
        dir: PathBuf,
        /// Stands for the user's own files outside the slot.
        outside: PathBuf,
        ids: Ids,
    }

    impl Drop for Slot {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.root);
        }
    }

    impl Slot {
        fn open(&self) -> OwnedFd {
            crate::open_slot_dir(self.dir.as_os_str(), uid()).unwrap().0
        }

        fn apply(&self, op: Op) -> Result<(), Failure> {
            apply(op, false, self.open().as_fd(), self.ids)
        }
    }

    /// A slot with every file `vmFilesIn` names and run/ holding the two sockets (bound by the
    /// test's uid), or `None` where ACLs naming another uid can't be set: a Nix build sandbox
    /// maps only its own uid, and some file systems keep no ACLs.
    fn slot(test: &str) -> Option<Slot> {
        let root = std::env::temp_dir().join(format!("f10-slot-acl-{test}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let dir = root.join("slots/00042");
        let outside = root.join("outside");
        std::fs::create_dir_all(dir.join("hibernation")).unwrap();
        std::fs::create_dir_all(dir.join("run")).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(outside.join("secret"), "x").unwrap();
        for (name, in_hibernation) in READ_WRITE {
            let folder = if in_hibernation {
                dir.join("hibernation")
            } else {
                dir.clone()
            };
            std::fs::write(folder.join(name.to_str().unwrap()), "").unwrap();
        }
        for name in RUN_SOCKETS {
            UnixListener::bind(dir.join("run").join(name.to_str().unwrap())).unwrap();
        }
        for path in [&dir, &outside] {
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700)).unwrap();
        }
        let slot = Slot {
            ids: Ids {
                owner: uid(),
                vm_uid: uid() + 1,
            },
            root,
            dir,
            outside,
        };
        std::fs::create_dir(slot.root.join("probe")).unwrap();
        let probe = folder(&slot.root.join("probe"));
        let target = &targets(Op::RestrictRun, false, slot.ids)[0];
        match set(probe.as_fd(), "probe", Kind::Folder, &target.acl) {
            Ok(()) => Some(slot),
            Err(failure) => {
                eprintln!(
                    "skipped: no ACL naming uid {} here: {}",
                    slot.ids.vm_uid, failure.message
                );
                None
            }
        }
    }

    fn folder(path: &Path) -> OwnedFd {
        let name = sys::cstring(path.as_os_str().as_bytes()).unwrap();
        sys::openat(None, &name, libc::O_RDONLY | libc::O_DIRECTORY).unwrap()
    }

    fn get_acl(path: &Path, attribute: &CStr) -> Option<Vec<u8>> {
        let name = sys::cstring(path.as_os_str().as_bytes()).unwrap();
        let mut buffer = vec![0u8; 512];
        let length = unsafe {
            libc::lgetxattr(
                name.as_ptr(),
                attribute.as_ptr(),
                buffer.as_mut_ptr().cast(),
                buffer.len(),
            )
        };
        (length >= 0).then(|| buffer[..length as usize].to_vec())
    }

    fn access(path: &Path) -> Option<Vec<u8>> {
        get_acl(path, c"system.posix_acl_access")
    }

    fn default(path: &Path) -> Option<Vec<u8>> {
        get_acl(path, c"system.posix_acl_default")
    }

    fn mode(path: &Path) -> u32 {
        std::fs::symlink_metadata(path)
            .unwrap()
            .permissions()
            .mode()
            & 0o777
    }

    fn assert_outside_untouched(slot: &Slot) {
        for path in [slot.outside.clone(), slot.outside.join("secret")] {
            assert_eq!(access(&path), None, "{path:?}");
        }
        assert_eq!(default(&slot.outside), None);
        assert_eq!(mode(&slot.outside), 0o700);
        assert_eq!(mode(&slot.outside.join("secret")), 0o644);
    }

    /// Refused with code 66 before anything changed, in the slot or outside it.
    fn refused(slot: &Slot, op: Op, reason: &str) {
        let error = slot.apply(op).unwrap_err();
        assert_eq!(error.code, EXIT_SLOT_DIR, "{}", error.message);
        assert_eq!(error.message, reason);
        assert_eq!(access(&slot.dir), None);
        assert_eq!(access(&slot.dir.join("run")), None);
        assert_outside_untouched(slot);
    }

    #[test]
    fn grants_the_vm_each_file_on_its_descriptor() {
        let Some(slot) = slot("grant") else { return };
        let ids = slot.ids;
        // A default ACL on the slot folder goes, as `setfacl --restore` drops one not listed.
        let target = &targets(Op::GrantVm, false, ids)[8];
        set(folder(&slot.dir).as_fd(), ".", Kind::Folder, &target.acl).unwrap();
        assert!(default(&slot.dir).is_some());
        std::fs::remove_file(slot.dir.join("hibernation/vmstate")).unwrap();

        slot.apply(Op::GrantVm).unwrap();
        let folder_acl = xattr(&with_vm(R | W | X, ids.vm_uid, X));
        assert_eq!(access(&slot.dir), Some(folder_acl.clone()));
        assert_eq!(default(&slot.dir), None);
        assert_eq!(mode(&slot.dir), 0o710);
        assert_eq!(access(&slot.dir.join("hibernation")), Some(folder_acl));
        for name in ["data.ext4", "firecracker.log", "hibernation/memory"] {
            let path = slot.dir.join(name);
            assert_eq!(
                access(&path),
                Some(xattr(&with_vm(R | W, ids.vm_uid, R | W))),
                "{name}"
            );
            assert_eq!(mode(&path), 0o660, "{name}");
        }
        assert!(!slot.dir.join("hibernation/vmstate").exists());
        let run = slot.dir.join("run");
        assert_eq!(
            access(&run),
            Some(xattr(&with_vm(R | W | X, ids.vm_uid, R | W | X)))
        );
        assert_eq!(default(&run), Some(xattr(&run_defaults(ids))));
        assert_outside_untouched(&slot);
    }

    /// What `getfacl` reads back is the text the server's `setfacl --restore` is given.
    #[test]
    fn reads_back_as_set_with_setfacl() {
        let Some(slot) = slot("getfacl") else { return };
        if !Path::new("/usr/bin/getfacl").exists() {
            return eprintln!("skipped: no /usr/bin/getfacl");
        }
        slot.apply(Op::GrantVm).unwrap();
        for target in targets(Op::GrantVm, false, slot.ids) {
            let output = std::process::Command::new("/usr/bin/getfacl")
                .args(["-cpnE"])
                .arg(slot.dir.join(name_of(&target)))
                .output()
                .unwrap();
            let text = String::from_utf8(output.stdout).unwrap();
            assert_eq!(
                text.trim_end().lines().collect::<Vec<_>>(),
                lines(&target.acl)
            );
        }
    }

    #[test]
    fn grants_a_setup_builds_output_only_when_asked() {
        let Some(slot) = slot("setup") else { return };
        let output = slot.dir.join("setup.img");
        std::fs::write(&output, "").unwrap();
        slot.apply(Op::GrantVm).unwrap();
        assert_eq!(access(&output), None);
        apply(Op::GrantVm, true, slot.open().as_fd(), slot.ids).unwrap();
        assert_eq!(
            access(&output),
            Some(xattr(&with_vm(R | W, slot.ids.vm_uid, R | W)))
        );
        // A thread's setup.img is the store's image, hard-linked: never granted.
        std::fs::remove_file(&output).unwrap();
        std::fs::hard_link(slot.outside.join("secret"), &output).unwrap();
        let error = apply(Op::GrantVm, true, slot.open().as_fd(), slot.ids).unwrap_err();
        assert_eq!(error.code, EXIT_SLOT_DIR);
        assert!(
            error.message.contains("setup.img has other hard links"),
            "{}",
            error.message
        );
    }

    #[test]
    fn grants_a_snapshot_without_reopening_run() {
        let Some(slot) = slot("snapshot") else { return };
        slot.apply(Op::GrantSnapshot).unwrap();
        assert_eq!(
            access(&slot.dir.join("hibernation/vmstate.pending")),
            Some(xattr(&with_vm(R | W, slot.ids.vm_uid, R | W)))
        );
        assert_eq!(access(&slot.dir.join("run")), None);
    }

    #[test]
    fn opens_snapshot_files_only_in_the_checked_hibernation() {
        let Some(slot) = slot("no-hibernation") else {
            return;
        };
        std::fs::remove_dir_all(slot.dir.join("hibernation")).unwrap();
        slot.apply(Op::GrantSnapshot).unwrap();
        assert!(access(&slot.dir.join("data.ext4")).is_some());
        // Its files are opened beneath its descriptor, so they are where it is.
        let names: Vec<String> = targets(Op::GrantSnapshot, false, slot.ids)
            .iter()
            .filter(|target| target.in_hibernation)
            .map(path_of)
            .collect();
        assert_eq!(
            names,
            [
                "hibernation/memory",
                "hibernation/vmstate",
                "hibernation/vmstate.pending"
            ]
        );
    }

    #[test]
    fn restricts_run_once_the_vm_bound_both_sockets() {
        let Some(mut slot) = slot("restrict") else {
            return;
        };
        let run = slot.dir.join("run");
        // The test's uid bound the sockets, not the VM's.
        refused(
            &slot,
            Op::RestrictRun,
            "run/api.sock is not a socket the VM's own uid bound",
        );

        // Here the test's uid plays the VM; the user's own entry is the default's.
        slot.ids.vm_uid = uid();
        slot.apply(Op::RestrictRun).unwrap();
        assert_eq!(access(&run), Some(xattr(&with_vm(R | W | X, uid(), R | X))));
        assert_eq!(default(&run), Some(xattr(&run_defaults(slot.ids))));
        assert_outside_untouched(&slot);
    }

    #[test]
    fn refuses_run_holding_anything_but_the_vms_sockets() {
        let Some(mut slot) = slot("sockets") else {
            return;
        };
        slot.ids.vm_uid = uid();
        let socket = slot.dir.join("run/v.sock");
        let reason = "run/v.sock is not a socket the VM's own uid bound";
        std::fs::remove_file(&socket).unwrap();
        refused(&slot, Op::RestrictRun, reason);
        // A link to a socket elsewhere is no socket the VM bound there.
        UnixListener::bind(slot.root.join("elsewhere.sock")).unwrap();
        symlink(slot.root.join("elsewhere.sock"), &socket).unwrap();
        refused(&slot, Op::RestrictRun, reason);
        std::fs::remove_file(&socket).unwrap();
        std::fs::write(&socket, "").unwrap();
        refused(&slot, Op::RestrictRun, reason);
    }

    #[test]
    fn refuses_a_symlink_to_a_file_outside() {
        let Some(slot) = slot("symlink") else { return };
        let log = slot.dir.join("serial.log");
        std::fs::remove_file(&log).unwrap();
        symlink(slot.outside.join("secret"), &log).unwrap();
        refused(
            &slot,
            Op::GrantVm,
            "serial.log is or goes through a symlink",
        );
        // A dangling one too: nothing is made through it.
        std::fs::remove_file(&log).unwrap();
        symlink(slot.outside.join("new"), &log).unwrap();
        refused(
            &slot,
            Op::GrantVm,
            "serial.log is or goes through a symlink",
        );
        assert!(!slot.outside.join("new").exists());
    }

    #[test]
    fn refuses_a_symlinked_folder() {
        let Some(slot) = slot("symlink-folder") else {
            return;
        };
        std::fs::write(slot.outside.join("memory"), "").unwrap();
        std::fs::remove_dir_all(slot.dir.join("hibernation")).unwrap();
        symlink(&slot.outside, slot.dir.join("hibernation")).unwrap();
        refused(
            &slot,
            Op::GrantSnapshot,
            "hibernation is or goes through a symlink",
        );
        assert_eq!(access(&slot.outside.join("memory")), None);
        std::fs::remove_file(slot.dir.join("hibernation")).unwrap();
        std::fs::remove_dir_all(slot.dir.join("run")).unwrap();
        symlink(&slot.outside, slot.dir.join("run")).unwrap();
        refused(&slot, Op::RestrictRun, "run is or goes through a symlink");
    }

    #[test]
    fn refuses_a_hard_link_to_a_file_outside() {
        let Some(slot) = slot("hardlink") else { return };
        let disk = slot.dir.join("data.ext4");
        std::fs::remove_file(&disk).unwrap();
        std::fs::hard_link(slot.outside.join("secret"), &disk).unwrap();
        refused(&slot, Op::GrantVm, "data.ext4 has other hard links");
        // Even once the outside name is gone, a file the VM's uid owns isn't granted.
        std::fs::remove_file(&disk).unwrap();
        std::fs::write(&disk, "").unwrap();
        let not_owner = Ids {
            owner: slot.ids.vm_uid,
            vm_uid: slot.ids.owner,
        };
        let error = apply(Op::GrantVm, false, slot.open().as_fd(), not_owner).unwrap_err();
        assert_eq!(error.message, "the slot folder is not yours");
    }

    #[test]
    fn refuses_a_fifo_or_device_node() {
        let Some(slot) = slot("fifo") else { return };
        let log = slot.dir.join("firecracker.log");
        let reason = "firecracker.log is not a regular file";
        std::fs::remove_file(&log).unwrap();
        let name = sys::cstring(log.as_os_str().as_bytes()).unwrap();
        assert_eq!(unsafe { libc::mkfifo(name.as_ptr(), 0o600) }, 0);
        refused(&slot, Op::GrantVm, reason);
        std::fs::remove_file(&log).unwrap();
        UnixListener::bind(&log).unwrap();
        refused(&slot, Op::GrantVm, reason);
        std::fs::remove_file(&log).unwrap();
        std::fs::write(&log, "").unwrap();
        std::fs::remove_dir_all(slot.dir.join("hibernation")).unwrap();
        std::fs::write(slot.dir.join("hibernation"), "").unwrap();
        refused(&slot, Op::GrantVm, "hibernation is not a folder");
        // Without privileges no test can make a device node in the slot; one is refused by its
        // type before anything opens it for reading.
        let dev = folder(Path::new("/dev"));
        let error = open_target(dev.as_fd(), c"null", "null", Kind::File, false, 0).unwrap_err();
        assert_eq!(error.message, "null is not a regular file");
    }

    #[test]
    fn refuses_a_folder_on_another_mount() {
        let Some(slot) = slot("mount") else { return };
        let error = open_target(
            folder(Path::new("/")).as_fd(),
            c"proc",
            "proc",
            Kind::Folder,
            false,
            0,
        )
        .unwrap_err();
        assert_eq!(error.message, "proc is or goes through another mount");
        drop(slot);
    }

    #[test]
    fn acts_on_the_folder_it_opened_when_the_slot_is_swapped() {
        let Some(slot) = slot("race") else { return };
        let fd = slot.open();
        // Between open and use the slot folder moves away and a link to the user's files takes
        // its name, with the same names in it.
        let moved = slot.root.join("moved");
        std::fs::rename(&slot.dir, &moved).unwrap();
        symlink(&slot.outside, &slot.dir).unwrap();
        std::fs::create_dir(slot.outside.join("run")).unwrap();
        std::fs::write(slot.outside.join("data.ext4"), "").unwrap();
        apply(Op::GrantVm, false, fd.as_fd(), slot.ids).unwrap();
        assert!(access(&moved.join("data.ext4")).is_some());
        for name in ["run", "data.ext4"] {
            assert_eq!(access(&slot.outside.join(name)), None, "{name}");
        }
        assert_outside_untouched(&slot);
    }

    #[test]
    fn touches_only_the_names_vm_files_in_gives() {
        let Some(slot) = slot("names") else { return };
        let others = [
            "rootfs.ext4",
            "layer.ext4",
            "data.ext4.pending",
            "hibernation/other",
        ];
        for name in others {
            std::fs::write(slot.dir.join(name), "").unwrap();
        }
        std::fs::create_dir(slot.dir.join("run/sub")).unwrap();
        slot.apply(Op::GrantVm).unwrap();
        for name in others.iter().chain(&["run/sub", "run/api.sock"]) {
            assert_eq!(access(&slot.dir.join(name)), None, "{name}");
        }
    }
}
