//! `<state>/update.json`: which program is installed, which is on trial, and the oldest release Node
//! may still stage. Apart from `gateway.json`, which a program that is taken back must still read.
//!
//! What a crash leaves behind is decided by the running program's own hash: the committed one drops
//! a trial, the one on trial continues it, and any other was put there from a terminal.

use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use super::release::{Release, TrustRoot, Version};
use super::stage::{NEW, PREVIOUS, PROGRAM, open_dir, read_release};
use super::{Refusal, sha256_of};
use crate::run::output::log;
use crate::store::file::{sync_dir, write_new};

const FILE: &str = "update.json";
const TEMP_FILE: &str = "update.json.tmp";
/// A trial that starts this often without a server connecting is taken back.
const MAX_STARTS: u32 = 3;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct Installed {
    sha256: String,
    /// 0 when no signed release says what this is.
    #[serde(default)]
    seq: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    version: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct Trial {
    #[serde(flatten)]
    program: Installed,
    #[serde(default)]
    starts: u32,
}

/// Unknown fields are ignored: a trial may write more than the program it is taken back to knows.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct Record {
    current: Installed,
    /// Node can stage only what is newer. Raised once a trial worked, never lowered by an update.
    #[serde(default)]
    floor: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    trial: Option<Trial>,
    /// The highest release that was taken back.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    failed: Option<Installed>,
}

/// Why this gateway doesn't update itself, or its record.
enum Mode {
    Off(Refusal),
    On(Box<Record>),
}

pub struct Updates {
    state: PathBuf,
    trust: TrustRoot,
    own: Installed,
    mode: Mode,
}

/// What a start should do.
pub enum Start {
    Run(Updates),
    /// The trial failed and the previous program is in place again: run that.
    TakenBack(Updates),
}

impl From<Release> for Installed {
    fn from(release: Release) -> Self {
        Self {
            sha256: release.sha256,
            seq: release.seq,
            version: Some(release.version),
        }
    }
}

/// `<state>/bin/f10-gateway` when that is the running program; anything else is installed and
/// updated by someone else.
pub fn is_archive_install(state: &Path) -> bool {
    use std::os::unix::fs::MetadataExt as _;
    let id = |path: &Path| fs::metadata(path).map(|meta| (meta.dev(), meta.ino())).ok();
    let running = id(Path::new("/proc/self/exe"));
    running.is_some() && running == id(&state.join("bin").join(PROGRAM))
}

fn hash(path: &Path) -> std::io::Result<String> {
    fs::File::open(path).and_then(sha256_of)
}

/// Empty when unreadable: no release has that hash.
fn own_hash() -> String {
    hash(Path::new("/proc/self/exe")).unwrap_or_default()
}

fn read(path: &Path) -> Result<Option<Record>, String> {
    match fs::read(path) {
        Ok(bytes) => serde_json::from_slice(&bytes)
            .map(Some)
            .map_err(|error| error.to_string()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.to_string()),
    }
}

impl Updates {
    /// Decides what this start is. `covered`: this is an archive install that nothing else
    /// updates. Call it with the state locked, before anything that could fail.
    pub fn start(state: &Path, covered: bool, trust: TrustRoot) -> Start {
        Self::start_as(state, covered, trust, own_hash())
    }

    /// This program, however it was installed.
    pub fn describe(trust: TrustRoot) -> Self {
        let mut updates = match Self::start(Path::new(""), false, trust) {
            Start::Run(updates) | Start::TakenBack(updates) => updates,
        };
        // In `<state>/bin`, only the record knows what an update installed.
        let record = std::env::current_exe()
            .ok()
            .and_then(|exe| Some(exe.parent()?.parent()?.join(FILE)))
            .and_then(|path| read(&path).ok()?);
        if let Some(record) = record {
            let known = [
                Some(record.current),
                record.trial.map(|trial| trial.program),
            ];
            let own = known
                .into_iter()
                .flatten()
                .find(|known| known.sha256 == updates.own.sha256);
            updates.own = own.unwrap_or(updates.own);
        }
        updates
    }

    pub(crate) fn start_as(state: &Path, covered: bool, trust: TrustRoot, own: String) -> Start {
        let beside = std::env::current_exe().ok();
        let beside = match covered {
            true => Some(state.join("bin")),
            false => beside.as_deref().and_then(Path::parent).map(Path::to_owned),
        };
        // The installer leaves the signed release beside the program.
        let installed = beside
            .and_then(|dir| open_dir(&dir).ok())
            .and_then(|dir| read_release(&trust, &dir).ok())
            .filter(|release| release.sha256 == own)
            .map_or_else(
                || Installed {
                    sha256: own.clone(),
                    seq: 0,
                    version: None,
                },
                Installed::from,
            );
        let mut updates = Self {
            state: state.to_owned(),
            own: installed,
            mode: match covered {
                _ if trust.is_empty() => Mode::Off(Refusal::NoKey),
                false => Mode::Off(Refusal::NotCovered),
                true => Mode::On(Box::new(Record {
                    current: Installed {
                        sha256: String::new(),
                        seq: 0,
                        version: None,
                    },
                    floor: 0,
                    trial: None,
                    failed: None,
                })),
            },
            trust,
        };
        if matches!(updates.mode, Mode::On(_)) && updates.resume(&own) {
            return Start::TakenBack(updates);
        }
        Start::Run(updates)
    }

    /// Never updates (tests).
    #[cfg(test)]
    pub fn none() -> Self {
        Self {
            state: PathBuf::new(),
            trust: TrustRoot::parse("").unwrap(),
            own: Installed {
                sha256: String::new(),
                seq: 0,
                version: None,
            },
            mode: Mode::Off(Refusal::NoKey),
        }
    }

    /// Continues from what the last start left. Returns whether the previous program is back in
    /// place and must run instead.
    fn resume(&mut self, own: &str) -> bool {
        let _ = fs::remove_file(self.bin(NEW));
        let path = self.state.join(FILE);
        let read = match own {
            "" => Err("this program can't be read".into()),
            _ => read(&path),
        };
        let before = match read {
            Ok(before) => before,
            // Starting over would forget the floor. A person can, by deleting the file.
            Err(error) => {
                let why = format!("{}: {error}", path.display());
                log(format!(
                    "the gateway takes no updates until its update record can be read or is \
                     deleted: {why}"
                ));
                self.mode = Mode::Off(Refusal::Io(why));
                return false;
            }
        };
        let record = match before.clone() {
            Some(mut record) if record.current.sha256 == own => {
                if let Some(trial) = record.trial.take()
                    && trial.starts > 0
                {
                    // It ran, and the crash came while it was being taken back.
                    record.failed = Some(trial.program);
                }
                record
            }
            Some(record)
                if record
                    .trial
                    .as_ref()
                    .is_some_and(|t| t.program.sha256 == own) =>
            {
                record
            }
            // Someone at a terminal chose this program, also when it is older.
            _ => Record {
                floor: self.own.seq,
                current: self.own.clone(),
                trial: None,
                failed: None,
            },
        };
        self.mode = Mode::On(Box::new(record));
        let Mode::On(record) = &mut self.mode else {
            return false;
        };
        let Some(trial) = &mut record.trial else {
            self.own = record.current.clone();
            let _ = fs::remove_file(self.bin(PREVIOUS));
            if before.as_ref() != self.record() {
                self.write_or_log();
            }
            return false;
        };
        trial.starts += 1;
        let starts = trial.starts;
        self.own = trial.program.clone();
        // A start that isn't counted could repeat for ever.
        let counted = self.write();
        if let Err(error) = &counted {
            log(format!("could not count this start: {error}"));
        }
        if starts < MAX_STARTS && counted.is_ok() {
            log(format!("new gateway {} on trial", self.version()));
            return false;
        }
        self.take_back()
    }

    /// Puts the previous program back for the caller to run; false when there is none, or someone
    /// installed another one meanwhile. If this stops halfway, the next start finishes it.
    pub fn take_back(&mut self) -> bool {
        let Mode::On(record) = &mut self.mode else {
            return false;
        };
        let Some(trial) = &record.trial else {
            return false;
        };
        let version = trial.program.version.clone().unwrap_or_default();
        let why = format!("gateway {version} did not work");
        let bin = self.state.join("bin");
        let (program, previous) = (bin.join(PROGRAM), bin.join(PREVIOUS));
        let there = hash(&program).ok();
        if there.as_ref() != Some(&record.current.sha256) {
            if there.is_some_and(|there| there != trial.program.sha256) {
                log(format!(
                    "{why}, but another one was installed: that one stays"
                ));
                record.trial = None;
                self.write_or_log();
                let _ = fs::remove_file(&previous);
                return false;
            }
            let moved = match hash(&previous) {
                Ok(hash) if hash == record.current.sha256 => {
                    fs::rename(&previous, &program).map_err(|error| error.to_string())
                }
                Ok(_) => Err("it is damaged".into()),
                Err(error) => Err(error.to_string()),
            };
            if let Err(error) = moved {
                log(format!(
                    "{why}, and the previous one can't be used ({}: {error})",
                    previous.display()
                ));
                // Nothing to go back to, so this one stays.
                self.commit();
                return false;
            }
            // Without it a power cut may bring the trial back, which then ends the same way.
            if let Err(error) = sync_dir(&bin) {
                log(error.to_string());
            }
        }
        log(format!("{why}: going back to the previous one"));
        if let Mode::On(record) = &mut self.mode
            && let Some(trial) = record.trial.take()
        {
            record.failed = Some(trial.program);
        }
        self.write_or_log();
        true
    }

    /// Puts a checked program in place, on trial. The caller stops Node and runs it.
    pub fn put_in_place(&mut self, release: Release) -> Result<(), String> {
        let bin = self.state.join("bin");
        let (program, previous) = (self.program(), self.bin(PREVIOUS));
        let _ = fs::remove_file(&previous);
        let io = |path: &Path, error: std::io::Error| format!("{}: {error}", path.display());
        fs::hard_link(&program, &previous).map_err(|error| io(&previous, error))?;
        sync_dir(&bin).map_err(|error| error.to_string())?;
        let Mode::On(record) = &mut self.mode else {
            return Err("updates are off".into());
        };
        record.trial = Some(Trial {
            program: release.into(),
            starts: 0,
        });
        let placed = self.write().and_then(|()| {
            fs::rename(self.bin(NEW), &program).map_err(|error| io(&program, error))
        });
        if let Err(error) = placed {
            if let Mode::On(record) = &mut self.mode {
                record.trial = None;
            }
            self.write_or_log();
            return Err(error);
        }
        // The new program is in place whatever this says; without it a power cut may undo that.
        if let Err(error) = sync_dir(&bin) {
            log(error.to_string());
        }
        Ok(())
    }

    /// A server connected: the trial worked.
    pub fn commit(&mut self) {
        let Mode::On(record) = &mut self.mode else {
            return;
        };
        let Some(trial) = record.trial.take() else {
            return;
        };
        record.floor = record.floor.max(trial.program.seq);
        record.current = trial.program;
        self.write_or_log();
        let _ = fs::remove_file(self.bin(PREVIOUS));
        log(format!("gateway {} works and stays", self.version()));
    }

    /// The running program is also this release's: only what is known about it changes.
    pub fn same(&mut self, release: Release) {
        let Mode::On(record) = &mut self.mode else {
            return;
        };
        if release.seq <= record.floor && record.current.version.is_some() {
            return;
        }
        record.floor = record.floor.max(release.seq);
        record.current = release.into();
        self.own = record.current.clone();
        self.write_or_log();
    }

    pub fn on_trial(&self) -> bool {
        self.record().is_some_and(|record| record.trial.is_some())
    }

    /// Why nothing can be staged, if so.
    pub fn refuses(&self) -> Option<Refusal> {
        match &self.mode {
            Mode::Off(why) => Some(why.clone()),
            Mode::On(_) => None,
        }
    }

    pub fn trust(&self) -> &TrustRoot {
        &self.trust
    }

    pub fn floor(&self) -> u64 {
        self.record().map_or(0, |record| record.floor)
    }

    pub fn failed(&self) -> Option<u64> {
        self.record()?.failed.as_ref().map(|failed| failed.seq)
    }

    pub fn sha256(&self) -> &str {
        &self.own.sha256
    }

    /// Removes a checked program that won't be installed.
    pub fn discard(&self) {
        let _ = fs::remove_file(self.bin(NEW));
    }

    /// The release this program is from.
    pub fn release(&self) -> Option<Version> {
        Version::parse(self.own.version.as_deref()?)
    }

    /// [`Self::release`], or which build this is when no signed release says so.
    pub fn version(&self) -> String {
        self.own.version.clone().unwrap_or_else(|| {
            let build = self.own.sha256.get(..12).unwrap_or("unknown");
            format!("build-{build}")
        })
    }

    fn record(&self) -> Option<&Record> {
        match &self.mode {
            Mode::On(record) => Some(record),
            Mode::Off(_) => None,
        }
    }

    fn bin(&self, name: &str) -> PathBuf {
        self.state.join("bin").join(name)
    }

    /// `<state>/bin/f10-gateway`.
    pub fn program(&self) -> PathBuf {
        self.bin(PROGRAM)
    }

    fn write(&self) -> Result<(), String> {
        let Some(record) = self.record() else {
            return Ok(());
        };
        let bytes = serde_json::to_vec_pretty(record).map_err(|error| error.to_string())?;
        let (temp, path) = (self.state.join(TEMP_FILE), self.state.join(FILE));
        write_new(&temp, 0o600, &bytes).map_err(|error| error.to_string())?;
        fs::rename(&temp, &path).map_err(|error| format!("{}: {error}", path.display()))?;
        sync_dir(&self.state).map_err(|error| error.to_string())
    }

    fn write_or_log(&self) {
        if let Err(error) = self.write() {
            log(format!("could not write the update record: {error}"));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::update::sha256;
    use crate::update::testkit::{manifest, sign, trust, version};

    struct Install(PathBuf);

    impl Install {
        /// `old` installed from a terminal, without a signed release beside it.
        fn new(name: &str) -> Self {
            let dir = std::env::temp_dir()
                .join(format!("f10-update-{}", std::process::id()))
                .join("record")
                .join(name);
            let _ = fs::remove_dir_all(&dir);
            fs::create_dir_all(dir.join("bin")).unwrap();
            fs::write(dir.join("bin").join(PROGRAM), "old").unwrap();
            Self(dir)
        }

        fn program(&self) -> String {
            fs::read_to_string(self.0.join("bin").join(PROGRAM)).unwrap()
        }

        /// What systemd would start now.
        fn start(&self) -> Start {
            Updates::start_as(&self.0, true, trust(), sha256(self.program().as_bytes()))
        }

        fn run(&self) -> Updates {
            match self.start() {
                Start::Run(updates) => updates,
                Start::TakenBack(_) => panic!("taken back"),
            }
        }

        /// Steps up to a checked `.new`.
        fn checked(&self, seq: u64, program: &str) -> Release {
            fs::write(self.0.join("bin").join(NEW), program).unwrap();
            super::super::release::verify(
                &trust(),
                &manifest(seq, program.as_bytes()),
                &sign(&manifest(seq, program.as_bytes())),
            )
            .unwrap()
        }

        fn files(&self) -> Vec<String> {
            let mut names: Vec<String> = fs::read_dir(self.0.join("bin"))
                .unwrap()
                .map(|entry| entry.unwrap().file_name().into_string().unwrap())
                .collect();
            names.sort();
            names
        }
    }

    #[test]
    fn a_trial_that_works_raises_the_floor() {
        let install = Install::new("good");
        let mut old = install.run();
        assert_eq!((old.floor(), old.on_trial()), (0, false));
        assert!(old.version().starts_with("build-"));
        old.put_in_place(install.checked(7, "new")).unwrap();
        assert_eq!(install.program(), "new");
        let mut new = install.run();
        assert!(new.on_trial());
        assert_eq!((new.floor(), new.version()), (0, version(7)));
        new.commit();
        assert_eq!(install.files(), [PROGRAM]);
        let again = install.run();
        assert_eq!((again.floor(), again.on_trial()), (7, false));
        assert_eq!(again.version(), version(7));
    }

    #[test]
    fn a_trial_that_never_works_is_taken_back_at_its_third_start() {
        let install = Install::new("bad");
        install
            .run()
            .put_in_place(install.checked(7, "bad"))
            .unwrap();
        assert!(install.run().on_trial());
        assert!(install.run().on_trial());
        assert!(matches!(install.start(), Start::TakenBack(_)));
        assert_eq!(install.program(), "old");
        let old = install.run();
        assert_eq!((old.floor(), old.failed()), (0, Some(7)));
        assert!(!old.on_trial());
        assert_eq!(install.files(), [PROGRAM]);
    }

    #[test]
    fn a_crash_at_any_step_leaves_a_gateway() {
        // While staging.
        let install = Install::new("crash");
        install.checked(7, "new");
        assert!(!install.run().on_trial());
        assert_eq!(install.files(), [PROGRAM]);
        // The trial is recorded, but the program isn't in place.
        let mut old = install.run();
        let release = install.checked(7, "new");
        old.put_in_place(release).unwrap();
        fs::rename(
            install.0.join("bin").join(PREVIOUS),
            install.0.join("bin").join(PROGRAM),
        )
        .unwrap();
        let old = install.run();
        assert_eq!((old.on_trial(), old.failed()), (false, None));
        // While taking a trial back: the program is, the record isn't yet.
        let mut old = install.run();
        old.put_in_place(install.checked(7, "new")).unwrap();
        install.run();
        fs::rename(
            install.0.join("bin").join(PREVIOUS),
            install.0.join("bin").join(PROGRAM),
        )
        .unwrap();
        let old = install.run();
        assert_eq!((old.on_trial(), old.failed()), (false, Some(7)));
    }

    #[test]
    fn a_terminal_may_install_anything() {
        let install = Install::new("terminal");
        install
            .run()
            .put_in_place(install.checked(7, "new"))
            .unwrap();
        install.run().commit();
        fs::write(install.0.join("bin").join(PROGRAM), "older").unwrap();
        assert_eq!(install.run().floor(), 0, "no signed release beside it");
        let bytes = manifest(3, b"older");
        let bin = install.0.join("bin");
        fs::write(bin.join("gateway-release.json"), &bytes).unwrap();
        fs::write(bin.join("gateway-release.json.sig"), sign(&bytes)).unwrap();
        fs::remove_file(install.0.join(FILE)).unwrap();
        let updates = install.run();
        assert_eq!((updates.floor(), updates.version()), (3, version(3)));
        // One that describes another program says nothing.
        fs::write(bin.join(PROGRAM), "other").unwrap();
        assert_eq!(install.run().floor(), 0);
    }

    #[test]
    fn the_same_program_in_a_newer_release_only_raises_the_floor() {
        let install = Install::new("same");
        let mut updates = install.run();
        let release = install.checked(9, "old");
        updates.same(release);
        updates.same(install.checked(8, "old"));
        let updates = install.run();
        assert_eq!((updates.floor(), updates.version()), (9, version(9)));
    }

    #[test]
    fn without_a_key_nothing_is_touched() {
        let install = Install::new("no-key");
        fs::write(install.0.join("bin").join(NEW), "x").unwrap();
        let none = TrustRoot::parse("").unwrap();
        let Start::Run(mut updates) = Updates::start_as(&install.0, true, none, "x".into()) else {
            panic!("taken back");
        };
        assert_eq!(updates.refuses(), Some(Refusal::NoKey));
        updates.same(install.checked(9, "old"));
        assert!(updates.put_in_place(install.checked(9, "new")).is_err());
        assert_eq!(install.program(), "old");
        assert!(!install.0.join(FILE).exists());
    }

    #[test]
    fn a_later_gateways_record_and_a_broken_one() {
        let install = Install::new("record");
        let own = sha256(b"old");
        let later =
            format!(r#"{{"current":{{"sha256":"{own}","seq":5,"x":1}},"floor":5,"new":[]}}"#);
        fs::write(install.0.join(FILE), later).unwrap();
        assert_eq!(install.run().floor(), 5);
        // Damaged: the floor in it is unknown, so nothing may be staged above a made-up one.
        fs::write(install.0.join(FILE), "{").unwrap();
        let damaged = install.run();
        assert!(matches!(damaged.refuses(), Some(Refusal::Io(_))));
        assert_eq!(fs::read(install.0.join(FILE)).unwrap(), b"{");
    }

    #[test]
    fn taking_back_leaves_what_a_terminal_installed() {
        let install = Install::new("take-back-terminal");
        install
            .run()
            .put_in_place(install.checked(7, "new"))
            .unwrap();
        let mut trial = install.run();
        fs::write(install.0.join("bin").join(PROGRAM), "installed").unwrap();
        assert!(!trial.take_back());
        assert!(!trial.on_trial());
        assert_eq!(install.program(), "installed");
        assert!(!install.run().on_trial());
    }

    #[test]
    fn a_trial_without_a_previous_program_stays() {
        let install = Install::new("no-previous");
        install
            .run()
            .put_in_place(install.checked(7, "new"))
            .unwrap();
        // Damaged is as good as gone.
        let previous = install.0.join("bin").join(PREVIOUS);
        fs::remove_file(&previous).unwrap();
        fs::write(&previous, "").unwrap();
        for _ in 0..4 {
            install.run();
        }
        assert_eq!(install.program(), "new");
    }
}
