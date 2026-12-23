//! The event loop's side of a signed update (`crate::update`): a worker checks what Node staged,
//! then this process continues as the new program, which goes back unless a server connects to it.

use std::path::PathBuf;
use std::time::{Duration, Instant};

use super::event_loop::{Gateway, Msg};
use super::link::{StageOutcome, ToNode};
use super::output::log;
use crate::update::Refusal;
use crate::update::record::{Updates, is_archive_install};
use crate::update::release::Version;
use crate::update::stage::{self, Checked, Job};

/// How long a trial may run without a compatible HELLO: several tries of a server that starts.
const TRIAL_TIME: Duration = Duration::from_secs(5 * 60);
/// A server stages its release soon after it says HELLO. Later than this, it won't.
const STAGING_TIME: Duration = Duration::from_secs(10 * 60);
/// Releases one Node may stage: it can't keep the disk and a core busy.
const STAGES_PER_LINK: u32 = 8;

pub(super) struct UpdateState {
    pub updates: Updates,
    /// `runtime/versions` beside Node's state.
    pub runtimes: PathBuf,
    /// A worker is checking a release, or its answer is on the way.
    checking: bool,
    trial_until: Option<Instant>,
    /// The last release Node staged could not be installed.
    failed: bool,
    hello_at: Option<Instant>,
}

impl UpdateState {
    pub fn new(updates: Updates, runtimes: PathBuf, now: Instant) -> Self {
        Self {
            trial_until: updates.on_trial().then(|| now + TRIAL_TIME),
            updates,
            runtimes,
            checking: false,
            failed: false,
            hello_at: None,
        }
    }

    pub fn next_wake(&self) -> Option<Instant> {
        self.trial_until
    }

    /// The status warning, if there is something to do about the gateway's own version.
    pub fn warning(&self, server: &str, now: Instant) -> Option<&'static str> {
        let taken_back = self
            .updates
            .failed()
            .is_some_and(|failed| failed > self.updates.floor());
        if self.failed || taken_back {
            return Some("update_failed");
        }
        let may_still_stage = self.updates.refuses().is_none()
            && self
                .hello_at
                .is_none_or(|at| now.saturating_duration_since(at) < STAGING_TIME);
        let behind = self
            .updates
            .release()
            .zip(Version::parse(server))
            .is_some_and(|(own, server)| own.older_than(&server));
        (behind && !may_still_stage).then_some("gateway_behind")
    }
}

impl Gateway {
    /// STAGE_UPDATE: Node says that `version`'s signed release is in its runtime folder.
    pub(super) fn stage(&mut self, version: String) {
        let Some(link) = self.link.as_mut() else {
            return;
        };
        link.staged = link.staged.saturating_add(1);
        let count = link.staged;
        let node_proto = link.state.hello().map_or([0, 0], |hello| hello.proto);
        let update = &self.update;
        let refusal = update
            .updates
            .refuses()
            .or_else(|| (!is_archive_install(self.dir.path())).then_some(Refusal::NotCovered))
            .or_else(|| {
                let busy = update.checking || update.updates.on_trial() || count > STAGES_PER_LINK;
                busy.then_some(Refusal::Busy)
            });
        if let Some(refusal) = refusal {
            return self.stage_refused(version, refusal);
        }
        let job = Job {
            trust: update.updates.trust().clone(),
            version: version.clone(),
            runtimes: update.runtimes.clone(),
            state: self.dir.path().to_owned(),
            running: update.updates.sha256().to_owned(),
            floor: update.updates.floor(),
            failed: update.updates.failed(),
            node_proto,
        };
        let (tx, wake) = (self.tx.clone(), self.wake.clone());
        let worker = std::thread::Builder::new()
            .name("update".into())
            .spawn(move || {
                let outcome = stage::check(&job);
                if tx.send(Msg::Staged { version, outcome }).is_ok() {
                    wake.wake();
                }
            });
        match worker {
            Ok(_) => self.update.checking = true,
            Err(error) => log(format!("could not check an update: {error}")),
        }
    }

    pub(super) fn staged(&mut self, version: String, outcome: Result<Checked, Refusal>) {
        self.update.checking = false;
        if self.shutdown {
            return;
        }
        match outcome {
            Ok(Checked::Same(release)) => {
                self.update.failed = false;
                self.update.updates.same(release);
                self.stage_result(version, StageOutcome::Current);
            }
            // An installer may have put another program there meanwhile.
            Ok(Checked::Ready(_)) if !is_archive_install(self.dir.path()) => {
                self.stage_refused(version, Refusal::NotCovered);
            }
            Ok(Checked::Ready(release)) => match self.update.updates.put_in_place(release) {
                Ok(()) => {
                    log(format!("installing gateway {version}"));
                    self.stage_result(version, StageOutcome::Installing);
                    self.hand_over();
                }
                Err(error) => self.stage_refused(version, Refusal::Io(error)),
            },
            Err(refusal) => self.stage_refused(version, refusal),
        }
    }

    fn stage_refused(&mut self, version: String, refusal: Refusal) {
        // Busy says nothing about the release, and any number of them may come.
        if refusal != Refusal::Busy {
            self.update.failed = refusal.is_failure();
        }
        if refusal.is_failure() {
            log(format!("not updating the gateway: {refusal}"));
        }
        let reason = refusal.code().to_owned();
        self.stage_result(version, StageOutcome::Refused { reason });
    }

    fn stage_result(&mut self, version: String, outcome: StageOutcome) {
        if let Some(link) = self.link.as_mut() {
            link.send(&ToNode::StageResult { version, outcome });
        }
    }

    /// A server that speaks our protocol connected.
    pub(super) fn update_works(&mut self, now: Instant) {
        self.update.hello_at = Some(now);
        self.update.trial_until = None;
        self.update.updates.commit();
    }

    pub(super) fn update_timers(&mut self, now: Instant) {
        if self.update.trial_until.is_none_or(|at| now < at) || self.shutdown {
            return;
        }
        self.update.trial_until = None;
        log("no server connected to the new gateway");
        if self.update.updates.take_back() {
            self.hand_over();
        }
    }
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::Path;

    use super::*;
    use crate::policy::Policy;
    use crate::run::event_loop::Startup;
    use crate::store::file::StateDir;
    use crate::update::record::Start;
    use crate::update::release::verify;
    use crate::update::sha256;
    use crate::update::testkit::{manifest, sign, trust, version};

    fn start(state: &Path) -> Updates {
        let program = fs::read(state.join("bin").join(stage::PROGRAM)).unwrap();
        match Updates::start_as(state, true, trust(), sha256(&program)) {
            Start::Run(updates) => updates,
            Start::TakenBack(_) => panic!("taken back"),
        }
    }

    #[test]
    fn a_trial_ends_when_no_server_connects_and_a_gateway_left_behind_shows() {
        let root = std::env::temp_dir().join(format!("f10-trial-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let dir = StateDir::open(&root.join("gateway")).unwrap();
        let data = dir.first_start("env-1", None).unwrap();
        let state = dir.path().to_owned();
        let bin = state.join("bin");
        fs::create_dir_all(&bin).unwrap();
        let put = |updates: &mut Updates, seq, program: &str| {
            fs::write(bin.join(stage::NEW), program).unwrap();
            let bytes = manifest(seq, program.as_bytes());
            let release = verify(&trust(), &bytes, &sign(&bytes)).unwrap();
            updates.put_in_place(release).unwrap();
        };
        fs::write(bin.join(stage::PROGRAM), "old").unwrap();
        put(&mut start(&state), 7, "good");
        start(&state).commit();
        put(&mut start(&state), 8, "bad");

        let mut gateway = Gateway::new(Startup::for_test(dir, data, Policy::none())).unwrap();
        let now = Instant::now();
        gateway.update = UpdateState::new(start(&state), PathBuf::new(), now);
        gateway.update_timers(now + TRIAL_TIME - Duration::from_millis(1));
        assert!(!gateway.handing_over);
        gateway.update_timers(now + TRIAL_TIME);
        assert!(gateway.handing_over);
        assert_eq!(fs::read(bin.join(stage::PROGRAM)).unwrap(), b"good");

        let mut update = UpdateState::new(start(&state), PathBuf::new(), now);
        assert_eq!(update.warning(&version(8), now), Some("update_failed"));
        // The next one works, and later a server is newer than it.
        put(&mut update.updates, 9, "better");
        let mut update = UpdateState::new(start(&state), PathBuf::new(), now);
        update.updates.commit();
        update.hello_at = Some(now);
        assert_eq!(update.warning(&version(10), now), None, "may still stage");
        let later = now + STAGING_TIME;
        assert_eq!(update.warning(&version(10), later), Some("gateway_behind"));
        assert_eq!(update.warning(&version(9), later), None);
        assert_eq!(update.warning("dev", later), None);
        drop(gateway);
        let _ = fs::remove_dir_all(&root);
    }
}
