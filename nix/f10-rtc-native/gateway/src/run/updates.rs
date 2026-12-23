//! The event loop's side of a signed update (`crate::update`): a worker checks what Node staged,
//! then this process continues as the new program, which goes back unless a server connects to it.

use std::path::PathBuf;
use std::time::{Duration, Instant};

use super::event_loop::{Gateway, Msg};
use super::link::{StageOutcome, ToNode};
use super::output::log;
use super::takeover::end_old_server;
use crate::update::Refusal;
use crate::update::record::{Updates, is_archive_install};
use crate::update::release::{Release, Version};
use crate::update::stage::{self, Checked, Claim, Job};

/// How long a trial may run without a compatible HELLO: several tries of a server that starts.
const TRIAL_TIME: Duration = Duration::from_secs(5 * 60);
/// A server stages its release soon after it says HELLO. Later than this, it won't.
const STAGING_TIME: Duration = Duration::from_secs(10 * 60);
/// Releases one Node may stage: it can't keep the disk and a core busy.
const STAGES_PER_LINK: u32 = 8;

/// Longer than any disk takes to read the few MB Node staged.
const READ_TIME: Duration = Duration::from_secs(60);
/// Workers that Node's files may keep waiting: each holds a thread until the read returns.
const MAX_STUCK: u32 = 3;
const TAKE_BACK_RETRY: Duration = Duration::from_secs(60);

/// What continues in this process once Node has stopped.
pub(super) enum TakeOver {
    /// The checked program in `<state>/bin`.
    Install(Release),
    /// The one before the trial.
    TakeBack,
}

struct Check {
    id: u64,
    /// Which start of Node asked: a later one never hears the answer.
    node: u64,
    version: String,
    claim: Claim,
    /// None once the worker has read everything: the rest has its own limits.
    until: Option<Instant>,
}

pub(super) struct UpdateState {
    pub updates: Updates,
    /// `runtime/versions` beside Node's state.
    pub runtimes: PathBuf,
    /// The managed policy lets the gateway be updated.
    allowed: bool,
    /// A worker is checking a release, or its answer is on the way.
    checking: Option<Check>,
    checks: u64,
    stuck: u32,
    trial_until: Option<Instant>,
    /// The last release Node staged could not be installed.
    failed: bool,
    hello_at: Option<Instant>,
}

impl UpdateState {
    pub fn new(updates: Updates, runtimes: PathBuf, allowed: bool, now: Instant) -> Self {
        Self {
            trial_until: updates.on_trial().then(|| now + TRIAL_TIME),
            updates,
            runtimes,
            allowed,
            checking: None,
            checks: 0,
            stuck: 0,
            failed: false,
            hello_at: None,
        }
    }

    pub fn next_wake(&self) -> Option<Instant> {
        let read_by = self.checking.as_ref().and_then(|check| check.until);
        [self.trial_until, read_by].into_iter().flatten().min()
    }

    /// Why Node can't stage anything, if so.
    pub fn refuses(&self) -> Option<Refusal> {
        let managed = (!self.allowed).then_some(Refusal::NotCovered);
        self.updates.refuses().or(managed)
    }

    /// The status warning, if there is something to do about the gateway's own version.
    pub fn warning(&self, server: &str, now: Instant) -> Option<&'static str> {
        let taken_back = self
            .updates
            .failed()
            .is_some_and(|failed| failed > self.updates.floor());
        let unreadable = matches!(self.updates.refuses(), Some(Refusal::Io(_)));
        if self.failed || taken_back || unreadable {
            return Some("update_failed");
        }
        let may_still_stage = self.refuses().is_none()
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
        let node = self.sup.starts();
        let update = &mut self.update;
        let refusal = update
            .refuses()
            .or_else(|| (!is_archive_install(self.dir.path())).then_some(Refusal::NotCovered))
            .or_else(|| {
                let busy = update.checking.is_some()
                    || update.stuck >= MAX_STUCK
                    || update.updates.on_trial()
                    || count > STAGES_PER_LINK;
                busy.then_some(Refusal::Busy)
            });
        if let Some(refusal) = refusal {
            return self.stage_refused(node, version, refusal);
        }
        let claim = Claim::default();
        let job = Job {
            trust: update.updates.trust().clone(),
            version: version.clone(),
            runtimes: update.runtimes.clone(),
            state: self.dir.path().to_owned(),
            running: update.updates.sha256().to_owned(),
            floor: update.updates.floor(),
            failed: update.updates.failed(),
            node_proto,
            claim: claim.clone(),
        };
        update.checks += 1;
        let check = update.checks;
        let asked = version.clone();
        let (tx, wake) = (self.tx.clone(), self.wake.clone());
        let worker = std::thread::Builder::new()
            .name("update".into())
            .spawn(move || {
                let outcome = stage::check(&job);
                let answer = Msg::Staged {
                    check,
                    version,
                    outcome,
                };
                if tx.send(answer).is_ok() {
                    wake.wake();
                }
            });
        match worker {
            Ok(_) => {
                update.checking = Some(Check {
                    id: check,
                    node,
                    version: asked,
                    claim,
                    until: Some(Instant::now() + READ_TIME),
                });
            }
            Err(error) => log(format!("could not check an update: {error}")),
        }
    }

    pub(super) fn staged(
        &mut self,
        check: u64,
        version: String,
        outcome: Result<Checked, Refusal>,
    ) {
        let Some(Check { node, .. }) = self.update.checking.take_if(|c| c.id == check) else {
            self.update.stuck = self.update.stuck.saturating_sub(1);
            return;
        };
        if self.shutdown {
            return;
        }
        match outcome {
            Ok(Checked::Same(release)) => {
                self.update.failed = false;
                self.update.updates.same(release);
                self.stage_result(node, version, StageOutcome::Current);
            }
            // An installer may have put another program there meanwhile.
            Ok(Checked::Ready(_)) if !is_archive_install(self.dir.path()) => {
                self.update.updates.discard();
                self.stage_refused(node, version, Refusal::NotCovered);
            }
            // Before Node is stopped for nothing.
            Ok(Checked::Ready(_)) if !self.saved() => {
                self.update.updates.discard();
                let why = "the gateway's own state can't be saved".into();
                self.stage_refused(node, version, Refusal::Io(why));
            }
            Ok(Checked::Ready(release)) => {
                log(format!("installing gateway {version}"));
                self.stage_result(node, version, StageOutcome::Installing);
                self.hand_over(TakeOver::Install(release));
            }
            Err(refusal) => self.stage_refused(node, version, refusal),
        }
    }

    /// Node has stopped: puts the program that continues in place. False when this one must go on.
    /// Another program reads the state from disk, where a revoked device would still be allowed if
    /// the last change isn't saved.
    pub(super) fn take_over(&mut self, next: TakeOver, now: Instant) -> bool {
        end_old_server();
        let saved = self.saved();
        match next {
            TakeOver::Install(release) => {
                let placed = if saved {
                    self.update.updates.put_in_place(release)
                } else {
                    Err("the gateway's own state can't be saved".into())
                };
                if let Err(error) = &placed {
                    log(format!("not updating the gateway: {error}"));
                    self.update.updates.discard();
                    self.update.failed = true;
                }
                placed.is_ok()
            }
            TakeOver::TakeBack if saved => self.update.updates.take_back(),
            TakeOver::TakeBack => {
                self.update.trial_until = Some(now + TAKE_BACK_RETRY);
                false
            }
        }
    }

    fn stage_refused(&mut self, node: u64, version: String, refusal: Refusal) {
        // Busy says nothing about the release, and any number of them may come.
        if refusal != Refusal::Busy {
            self.update.failed = refusal.is_failure();
        }
        if refusal.is_failure() {
            log(format!("not updating the gateway: {refusal}"));
        }
        let reason = refusal.code().to_owned();
        self.stage_result(node, version, StageOutcome::Refused { reason });
    }

    /// Answers the start of Node that asked.
    fn stage_result(&mut self, node: u64, version: String, outcome: StageOutcome) {
        let same = node == self.sup.starts();
        if let Some(link) = self.link.as_mut().filter(|_| same) {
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
        if self.shutdown {
            return;
        }
        if let Some(check) = self.update.checking.as_mut()
            && check.until.is_some_and(|at| now >= at)
        {
            check.until = None;
            if check.claim.take() {
                let (node, version) = (check.node, std::mem::take(&mut check.version));
                self.update.checking = None;
                self.update.stuck += 1;
                self.stage_refused(node, version, Refusal::TimedOut);
            }
        }
        if self.update.trial_until.is_none_or(|at| now < at) {
            return;
        }
        if !self.saved() {
            self.update.trial_until = Some(now + TAKE_BACK_RETRY);
            return;
        }
        self.update.trial_until = None;
        log("no server connected to the new gateway");
        self.hand_over(TakeOver::TakeBack);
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
        gateway.update = UpdateState::new(start(&state), PathBuf::new(), true, now);
        gateway.update_timers(now + TRIAL_TIME - Duration::from_millis(1));
        assert!(gateway.handing_over.is_none());
        gateway.update_timers(now + TRIAL_TIME);
        let next = gateway.handing_over.take().unwrap();
        // Not while something is unsaved.
        fs::create_dir(state.join("gateway.json.tmp")).unwrap();
        assert!(!gateway.take_over(TakeOver::TakeBack, now));
        assert_eq!(fs::read(bin.join(stage::PROGRAM)).unwrap(), b"bad");
        fs::remove_dir(state.join("gateway.json.tmp")).unwrap();
        assert!(gateway.take_over(next, now));
        assert_eq!(fs::read(bin.join(stage::PROGRAM)).unwrap(), b"good");

        let mut update = UpdateState::new(start(&state), PathBuf::new(), true, now);
        assert_eq!(update.warning(&version(8), now), Some("update_failed"));
        // The next one works, and later a server is newer than it.
        put(&mut update.updates, 9, "better");
        let mut update = UpdateState::new(start(&state), PathBuf::new(), true, now);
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
