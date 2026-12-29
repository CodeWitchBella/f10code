//! Spawns Node with its end of the link on fd 8 and restarts it (design §5.1, §5.3): SIGTERM, 5 s
//! (20 s while Node saves its VMs, never after a fault), SIGKILL by the PID captured at spawn;
//! backoff 1 s doubling to 30 s; three deaths within 30 s of
//! their start mean `node_crash_loop` until a run lasts 30 s. A launcher that exits with
//! [`RELINK_EXIT_CODE`] wants a fresh link at once (one link per Node, S13): no backoff, at most
//! [`MAX_RELINKS`] a minute. The fence (design §9) wraps this spawn.

use std::collections::VecDeque;
use std::ffi::OsString;
use std::io;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};
use std::os::unix::net::UnixStream;
use std::os::unix::process::CommandExt;
use std::process::{Child, Command, ExitStatus};
use std::rc::Rc;
use std::time::{Duration, Instant};

use super::bootstrap::Bootstrap;
use super::output::Output;
use crate::fence::Fence;
use crate::fence::pasta::Pasta;

pub const LINK_FD_ENV: &str = "F10_GATEWAY_FD";
pub const STOP_GRACE: Duration = Duration::from_secs(5);
/// The grace of an ordinary stop once Node said it is saving VMs, which it limits to 15 s itself.
/// Whatever waits for the gateway must wait longer than this.
pub const SAVE_GRACE: Duration = Duration::from_secs(20);
/// How long Node may outlive its closed link before it is stopped: a relinking launcher closes
/// the link and exits 76 on its own.
pub const LINK_CLOSE_GRACE: Duration = Duration::from_secs(2);
pub const STABLE_RUN: Duration = Duration::from_secs(30);
const FIRST_BACKOFF: Duration = Duration::from_secs(1);
const MAX_BACKOFF: Duration = Duration::from_secs(30);
const CRASH_LOOP_DEATHS: u32 = 3;
/// Relinks within [`RELINK_WINDOW`] past which an exit 76 counts as a death like any other.
pub const MAX_RELINKS: usize = 10;
const RELINK_WINDOW: Duration = Duration::from_secs(60);
pub use crate::service::RELINK_EXIT_CODE;
const CLOSE_RANGE_CLOEXEC: libc::c_uint = 1 << 2;

pub struct NodeCommand {
    pub argv: Vec<OsString>,
    /// The fd number Node finds the link on (`F10_GATEWAY_FD`).
    pub link_fd: RawFd,
    /// Inherited descriptors handed to Node unchanged (desktop: 4–7).
    pub pass_fds: Vec<RawFd>,
    /// The startup configuration; each Node gets its own copy (desktop: on 3).
    pub bootstrap: Option<Bootstrap>,
    /// Node's RLIMIT_NOFILE soft limit, as the gateway was started with (it raises its own).
    pub nofile_soft: Option<libc::rlim_t>,
    /// Applied around every spawn (design §9).
    pub fence: Fence,
    /// None (tests): Node shares the gateway's own.
    pub output: Option<Rc<Output>>,
}

struct Running {
    child: Child,
    /// Readable once the process exits (pidfd_open); None on kernels without it.
    pidfd: Option<OwnedFd>,
    started: Instant,
    /// SIGKILL is due then (a SIGTERM went out).
    kill_at: Option<Instant>,
    /// The link closed: SIGTERM is due then unless Node exits first.
    term_at: Option<Instant>,
    /// When the gateway stopped it (fault, shutdown): its exit code means nothing.
    stopped_at: Option<Instant>,
    /// Node said it is saving VMs. It may say so before it is stopped: a logout signals both.
    saving: bool,
    /// Stopped for a fault: no longer grace.
    faulty: bool,
    /// Node's network; stopped when this run is dropped (Node reaped).
    _pasta: Option<Pasta>,
}

pub struct Supervisor {
    command: NodeCommand,
    running: Option<Running>,
    /// Deaths in a row whose run lasted less than [`STABLE_RUN`].
    quick_deaths: u32,
    next_start: Option<Instant>,
    starts: u64,
    relinks: VecDeque<Instant>,
}

impl Supervisor {
    pub fn new(command: NodeCommand) -> Self {
        Self {
            command,
            running: None,
            quick_deaths: 0,
            next_start: Some(Instant::now()),
            starts: 0,
            relinks: VecDeque::new(),
        }
    }

    pub fn is_running(&self) -> bool {
        self.running.is_some()
    }

    pub fn pid(&self) -> Option<u32> {
        self.running.as_ref().map(|r| r.child.id())
    }

    /// The pasta attached to the running Node (servers).
    pub fn pasta_pid(&self) -> Option<i32> {
        self.running
            .as_ref()
            .and_then(|r| r._pasta.as_ref().map(Pasta::pid))
    }

    /// Three quick deaths in a row, and no run has lasted [`STABLE_RUN`] since.
    pub fn crash_loop(&self) -> bool {
        self.quick_deaths >= CRASH_LOOP_DEATHS
    }

    pub fn starts(&self) -> u64 {
        self.starts
    }

    /// Starts Node now; returns the gateway's end of the link (non-blocking, close-on-exec).
    pub fn start(&mut self, now: Instant) -> io::Result<UnixStream> {
        debug_assert!(self.running.is_none());
        self.next_start = None;
        let (ours, theirs) = UnixStream::pair()?;
        ours.set_nonblocking(true)?;
        let mut command = Command::new(&self.command.argv[0]);
        command
            .args(&self.command.argv[1..])
            .env(LINK_FD_ENV, self.command.link_fd.to_string())
            .envs(self.command.fence.child_env());
        if let Some(output) = &self.command.output {
            let [stdin, stdout, stderr] = output.node_stdio()?;
            command.stdin(stdin).stdout(stdout).stderr(stderr);
        }
        let link_fd = self.command.link_fd;
        let node_end = theirs.as_raw_fd();
        let bootstrap = match &self.command.bootstrap {
            Some(bootstrap) => Some((bootstrap.copy()?, bootstrap.fd())),
            None => None,
        };
        let moved = bootstrap.as_ref().map(|(end, fd)| (end.as_raw_fd(), *fd));
        let keep: Vec<RawFd> = self.command.pass_fds.clone();
        let nofile = self.command.nofile_soft;
        // SAFETY: getpid has no preconditions.
        let parent = unsafe { libc::getpid() };
        // Sorted here: the child must not allocate (another thread may hold an allocator lock).
        let mut kept: Vec<RawFd> = keep
            .iter()
            .copied()
            .chain([link_fd])
            .chain(moved.map(|(_, fd)| fd))
            .collect();
        kept.sort_unstable();
        let reserved = kept.last().copied().unwrap_or(link_fd);
        let fence = self.command.fence.prepare(reserved)?;
        let steps = fence.child();
        // SAFETY: only async-signal-safe calls and no allocation (dup2, fcntl, close_range, prctl,
        // getppid, setrlimit, and the fence's raw syscalls on prebuilt buffers) until exec.
        unsafe {
            command.pre_exec(move || {
                steps.enter(parent)?;
                child_setup(node_end, link_fd, moved, &keep, &kept, nofile, parent)?;
                steps.seal()
            });
        }
        let spawned = command.spawn();
        drop((theirs, bootstrap));
        let pasta = fence.finish();
        let (child, pasta) = match (spawned, pasta) {
            (Ok(child), Ok(pasta)) => (child, pasta),
            (Ok(mut child), Err(error)) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(error);
            }
            // Without pasta the child only sees its pipe close, and the other way round.
            (Err(_), Err(error)) if error.kind() != io::ErrorKind::BrokenPipe => return Err(error),
            (Err(error), _) => return Err(error),
        };
        let pidfd = pidfd_open(child.id());
        self.running = Some(Running {
            child,
            pidfd,
            started: now,
            kill_at: None,
            term_at: None,
            stopped_at: None,
            saving: false,
            faulty: false,
            _pasta: pasta,
        });
        self.starts += 1;
        Ok(ours)
    }

    /// Starts Node at once after a stop of ours, which says nothing about how it runs.
    pub fn start_now(&mut self, now: Instant) {
        self.quick_deaths = 0;
        self.next_start = Some(now);
    }

    /// The pidfd to poll for Node's exit.
    pub fn exit_fd(&self) -> Option<RawFd> {
        self.running
            .as_ref()
            .and_then(|r| r.pidfd.as_ref().map(AsRawFd::as_raw_fd))
    }

    /// SIGTERM now, SIGKILL after [`STOP_GRACE`], or [`SAVE_GRACE`] while Node saves VMs.
    /// Idempotent.
    pub fn stop(&mut self, now: Instant) {
        if let Some(running) = self.running.as_mut()
            && running.stopped_at.is_none()
        {
            signal(&running.child, libc::SIGTERM);
            running.stopped_at = Some(now);
            let grace = if running.saving && !running.faulty {
                SAVE_GRACE
            } else {
                STOP_GRACE
            };
            running.kill_at = Some(now + grace);
        }
    }

    /// Stops a Node that broke the link: [`STOP_GRACE`] from now at most, even mid-stop.
    pub fn stop_faulty(&mut self, now: Instant) {
        if let Some(running) = self.running.as_mut() {
            running.faulty = true;
            running.kill_at = running.kill_at.map(|at| at.min(now + STOP_GRACE));
        }
        self.stop(now);
    }

    /// Node is saving its VMs: a stop, begun or still to come, gets [`SAVE_GRACE`].
    pub fn saving(&mut self) {
        if let Some(running) = self.running.as_mut() {
            running.saving = true;
            if let Some(stopped_at) = running.stopped_at
                && running.kill_at.is_some()
                && !running.faulty
            {
                running.kill_at = Some(stopped_at + SAVE_GRACE);
            }
        }
    }

    /// Whether a stop is waiting for Node to save its VMs.
    pub fn is_saving(&self) -> bool {
        self.running
            .as_ref()
            .is_some_and(|r| r.saving && !r.faulty && r.stopped_at.is_some())
    }

    /// SIGKILL now. Returns whether Node was running.
    pub fn kill(&mut self) -> bool {
        let Some(running) = self.running.as_mut() else {
            return false;
        };
        signal(&running.child, libc::SIGKILL);
        running.kill_at = None;
        true
    }

    /// Node closed the link: it should be exiting (a relink exits 76); stopped if it lingers.
    pub fn link_closed(&mut self, now: Instant) {
        if let Some(running) = self.running.as_mut()
            && running.stopped_at.is_none()
            && running.term_at.is_none()
        {
            running.term_at = Some(now + LINK_CLOSE_GRACE);
        }
    }

    /// Reaps Node if it exited; schedules the restart. Returns its status once.
    pub fn reap(&mut self, now: Instant) -> Option<ExitStatus> {
        let running = self.running.as_mut()?;
        let status = running.child.try_wait().ok().flatten()?;
        let lasted = now.saturating_duration_since(running.started);
        let asked = running.stopped_at.is_some();
        self.running = None;
        while self
            .relinks
            .front()
            .is_some_and(|at| now.saturating_duration_since(*at) >= RELINK_WINDOW)
        {
            self.relinks.pop_front();
        }
        if !asked && status.code() == Some(RELINK_EXIT_CODE) && self.relinks.len() < MAX_RELINKS {
            self.relinks.push_back(now);
            self.next_start = Some(now);
            return Some(status);
        }
        self.death(now, lasted);
        Some(status)
    }

    /// Spawning failed: retried like a quick death.
    pub fn failed_start(&mut self, now: Instant) {
        self.death(now, Duration::ZERO);
    }

    fn death(&mut self, now: Instant, lasted: Duration) {
        if lasted >= STABLE_RUN {
            self.quick_deaths = 0;
        }
        self.quick_deaths += u32::from(lasted < STABLE_RUN);
        let doublings = self.quick_deaths.saturating_sub(1).min(5);
        let delay = (FIRST_BACKOFF * (1 << doublings)).min(MAX_BACKOFF);
        self.next_start = Some(now + delay);
    }

    /// Sends SIGKILL when due and clears the crash loop after a stable run.
    pub fn tick(&mut self, now: Instant) {
        if self
            .running
            .as_ref()
            .and_then(|r| r.term_at)
            .is_some_and(|at| now >= at)
        {
            // Nobody asked for this stop, so there is no save to wait for.
            if let Some(running) = self.running.as_mut() {
                running.saving = false;
            }
            self.stop(now);
        }
        if let Some(running) = self.running.as_mut() {
            if running.kill_at.is_some_and(|at| now >= at) {
                signal(&running.child, libc::SIGKILL);
                running.kill_at = None;
            }
            if now.saturating_duration_since(running.started) >= STABLE_RUN {
                self.quick_deaths = 0;
            }
        }
    }

    /// Whether a restart is due.
    pub fn due(&self, now: Instant) -> bool {
        self.running.is_none() && self.next_start.is_some_and(|at| now >= at)
    }

    pub fn next_wake(&self) -> Option<Instant> {
        match &self.running {
            Some(running) => {
                let stable = (self.quick_deaths > 0).then(|| running.started + STABLE_RUN);
                // Without a pidfd, exits are noticed by polling.
                let reap = running
                    .pidfd
                    .is_none()
                    .then(|| Instant::now() + Duration::from_millis(250));
                let term = running.term_at.filter(|_| running.stopped_at.is_none());
                [running.kill_at, term, stable, reap]
                    .into_iter()
                    .flatten()
                    .min()
            }
            None => self.next_start,
        }
    }
}

fn signal(child: &Child, sig: libc::c_int) {
    let Ok(pid) = libc::pid_t::try_from(child.id()) else {
        return;
    };
    // SAFETY: the PID of our own unreaped child: it cannot have been reused.
    unsafe { libc::kill(pid, sig) };
}

fn pidfd_open(pid: u32) -> Option<OwnedFd> {
    // SAFETY: pidfd_open takes a pid and flags; the result is checked.
    let fd = unsafe { libc::syscall(libc::SYS_pidfd_open, pid as libc::c_long, 0 as libc::c_long) };
    // SAFETY: a fresh descriptor that nothing else owns.
    (fd >= 0).then(|| unsafe { OwnedFd::from_raw_fd(fd as RawFd) })
}

fn clear_cloexec(fd: RawFd) -> io::Result<()> {
    // SAFETY: fcntl on an inherited descriptor.
    let flags = unsafe { libc::fcntl(fd, libc::F_GETFD) };
    // SAFETY: as above.
    if flags < 0 || unsafe { libc::fcntl(fd, libc::F_SETFD, flags & !libc::FD_CLOEXEC) } < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

/// In the forked child: the link at `link_fd`, the startup configuration's copy at its number
/// (`bootstrap` is from, to), the pass-through fds kept (`kept` is all of these, sorted), every
/// other descriptor above stdio close-on-exec (`close_range`, so std's exec-error pipe still
/// works), SIGKILL if the gateway dies, the original file limit.
fn child_setup(
    node_end: RawFd,
    link_fd: RawFd,
    bootstrap: Option<(RawFd, RawFd)>,
    keep: &[RawFd],
    kept: &[RawFd],
    nofile: Option<libc::rlim_t>,
    parent: libc::pid_t,
) -> io::Result<()> {
    if node_end == link_fd {
        clear_cloexec(link_fd)?;
    } else {
        // SAFETY: both are valid descriptors; dup2 clears close-on-exec on the copy.
        if unsafe { libc::dup2(node_end, link_fd) } < 0 {
            return Err(io::Error::last_os_error());
        }
    }
    if let Some((from, to)) = bootstrap {
        // SAFETY: a valid descriptor onto a number the gateway holds, so the two differ.
        if unsafe { libc::dup2(from, to) } < 0 {
            return Err(io::Error::last_os_error());
        }
    }
    for &fd in keep {
        clear_cloexec(fd)?;
    }
    close_range_except(kept, CLOSE_RANGE_CLOEXEC)?;
    // Ignored signals stay ignored across exec, and a shell's job control needs this one.
    // SAFETY: signal(2) is async-signal-safe.
    unsafe { libc::signal(libc::SIGTTOU, libc::SIG_DFL) };
    // SAFETY: prctl with integer arguments.
    if unsafe { libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL as libc::c_ulong) } < 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: getppid has no preconditions. The gateway died before the prctl took effect.
    if unsafe { libc::getppid() } != parent {
        return Err(io::Error::from_raw_os_error(libc::ESRCH));
    }
    if let Some(soft) = nofile {
        set_nofile(soft);
    }
    Ok(())
}

/// Sets the RLIMIT_NOFILE soft limit. Async-signal-safe: it also runs between fork and exec.
pub(super) fn set_nofile(soft: libc::rlim_t) {
    let mut limit = libc::rlimit {
        rlim_cur: 0,
        rlim_max: 0,
    };
    // SAFETY: valid rlimit pointers.
    unsafe {
        if libc::getrlimit(libc::RLIMIT_NOFILE, &mut limit) == 0 {
            limit.rlim_cur = soft.min(limit.rlim_max);
            libc::setrlimit(libc::RLIMIT_NOFILE, &limit);
        }
    }
}

/// close_range(2) with `flags` over every descriptor above stdio but `kept` (sorted). No
/// allocation: it also runs between fork and exec.
pub(super) fn close_range_except(kept: &[RawFd], flags: libc::c_uint) -> io::Result<()> {
    let mut from: libc::c_uint = 3;
    for &fd in kept {
        let fd = fd as libc::c_uint;
        if fd > from {
            close_range(from, fd - 1, flags)?;
        }
        from = from.max(fd + 1);
    }
    close_range(from, libc::c_uint::MAX, flags)
}

fn close_range(first: libc::c_uint, last: libc::c_uint, flags: libc::c_uint) -> io::Result<()> {
    // SAFETY: the callers own every descriptor in the range (or, with CLOSE_RANGE_CLOEXEC, only
    // flags change).
    let r = unsafe {
        libc::syscall(
            libc::SYS_close_range,
            first as libc::c_long,
            last as libc::c_long,
            flags as libc::c_long,
        )
    };
    if r < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

/// Raises the gateway's own RLIMIT_NOFILE soft limit toward `want` (peers hold up to 16 UDP
/// sockets each); returns the soft limit it had, for Node, and the one it has now.
pub fn raise_nofile(want: libc::rlim_t) -> (Option<libc::rlim_t>, libc::rlim_t) {
    let mut limit = libc::rlimit {
        rlim_cur: 0,
        rlim_max: 0,
    };
    // SAFETY: a valid rlimit pointer.
    if unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, &mut limit) } != 0 {
        return (None, 1024);
    }
    let original = limit.rlim_cur;
    let raised = want.min(limit.rlim_max).max(original);
    if raised > original {
        limit.rlim_cur = raised;
        // SAFETY: a valid rlimit pointer.
        if unsafe { libc::setrlimit(libc::RLIMIT_NOFILE, &limit) } != 0 {
            return (Some(original), original);
        }
    }
    (Some(original), raised)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sh(script: &str) -> Supervisor {
        Supervisor::new(NodeCommand {
            argv: vec!["/bin/sh".into(), "-c".into(), script.into()],
            link_fd: 8,
            pass_fds: Vec::new(),
            bootstrap: None,
            nofile_soft: None,
            fence: Fence::none(),
            output: None,
        })
    }

    fn wait_exit(sup: &mut Supervisor, at: Instant) -> ExitStatus {
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            if let Some(status) = sup.reap(at) {
                return status;
            }
            assert!(Instant::now() < deadline, "child did not exit");
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    #[test]
    fn link_on_fd_8_and_nothing_else_above_stdio() {
        let mut sup = sh(r#"[ "$F10_GATEWAY_FD" = 8 ] || exit 3
               [ -S /proc/self/fd/8 ] || exit 4
               for n in 3 4 5 6 7 9 10 11 12 13 14 15 16 17 18 19 20; do [ -e /proc/$$/fd/$n ] && exit 5; done
               exit 0"#);
        let now = Instant::now();
        let _link = sup.start(now).unwrap();
        assert_eq!(wait_exit(&mut sup, now).code(), Some(0));
    }

    #[test]
    fn backoff_doubles_and_three_quick_deaths_are_a_crash_loop() {
        let mut sup = sh("exit 1");
        let t0 = Instant::now();
        let mut delays = Vec::new();
        for _ in 0..4 {
            let _ = sup.start(t0).unwrap();
            wait_exit(&mut sup, t0);
            delays.push(sup.next_start.unwrap() - t0);
        }
        assert_eq!(
            delays,
            [1, 2, 4, 8].map(Duration::from_secs),
            "backoff 1 s doubling"
        );
        assert!(sup.crash_loop());
        // A run that lasts 30 s ends the crash loop and the backoff.
        let _ = sup.start(t0).unwrap();
        sup.tick(t0 + STABLE_RUN);
        assert!(!sup.crash_loop());
        wait_exit(&mut sup, t0 + STABLE_RUN);
        assert_eq!(sup.next_start, Some(t0 + STABLE_RUN + FIRST_BACKOFF));
    }

    #[test]
    fn exit_76_relinks_at_once_up_to_the_cap() {
        let mut sup = sh("exit 76");
        let t0 = Instant::now();
        for _ in 0..MAX_RELINKS {
            let _ = sup.start(t0).unwrap();
            wait_exit(&mut sup, t0);
            assert_eq!(sup.next_start, Some(t0), "no backoff");
            assert!(!sup.crash_loop());
        }
        let _ = sup.start(t0).unwrap();
        wait_exit(&mut sup, t0);
        assert_eq!(
            sup.next_start,
            Some(t0 + FIRST_BACKOFF),
            "over the cap: a death"
        );
        // A minute later the window has room again.
        let later = t0 + RELINK_WINDOW;
        let _ = sup.start(later).unwrap();
        wait_exit(&mut sup, later);
        assert_eq!(sup.next_start, Some(later));
    }

    #[test]
    fn stop_terms_then_kills_later_while_node_saves() {
        let grace = |tell: &dyn Fn(&mut Supervisor, Instant)| {
            let mut sup = sh("trap '' TERM; exec sleep 60");
            let now = Instant::now();
            let _link = sup.start(now).unwrap();
            tell(&mut sup, now);
            let at = sup.running.as_ref().unwrap().kill_at.unwrap();
            sup.kill();
            wait_exit(&mut sup, now);
            at - now
        };
        assert_eq!(grace(&|sup, now| sup.stop(now)), STOP_GRACE);
        // Said before the stop (a logout signals both) or during it, counted from the stop.
        let saving_first = |sup: &mut Supervisor, now| {
            sup.saving();
            sup.stop(now);
        };
        let saving_after = |sup: &mut Supervisor, now| {
            sup.stop(now);
            sup.saving();
            sup.stop(now + STOP_GRACE);
        };
        assert_eq!(grace(&saving_first), SAVE_GRACE);
        assert_eq!(grace(&saving_after), SAVE_GRACE);
        // A fault gets no more, before or after Node says so.
        let faulty_first = |sup: &mut Supervisor, now| {
            sup.stop_faulty(now);
            sup.saving();
        };
        let faulty_after = |sup: &mut Supervisor, now| {
            saving_first(sup, now);
            sup.stop_faulty(now);
        };
        assert_eq!(grace(&faulty_first), STOP_GRACE);
        assert_eq!(grace(&faulty_after), STOP_GRACE);
        // Nor does a Node that said so, closed its link and hung.
        let mut sup = sh("trap '' TERM; exec sleep 60");
        let now = Instant::now();
        let _link = sup.start(now).unwrap();
        sup.saving();
        sup.link_closed(now);
        let term_at = now + LINK_CLOSE_GRACE;
        sup.tick(term_at);
        let kill_at = sup.running.as_ref().unwrap().kill_at;
        sup.kill();
        wait_exit(&mut sup, now);
        assert_eq!(kill_at, Some(term_at + STOP_GRACE));

        let mut sup = sh("trap '' TERM; while :; do sleep 1; done");
        let now = Instant::now();
        let _link = sup.start(now).unwrap();
        std::thread::sleep(Duration::from_millis(100));
        sup.stop(now);
        std::thread::sleep(Duration::from_millis(200));
        assert!(sup.reap(now).is_none(), "ignores SIGTERM");
        sup.tick(now + STOP_GRACE);
        let status = wait_exit(&mut sup, now + STOP_GRACE);
        use std::os::unix::process::ExitStatusExt;
        assert_eq!(status.signal(), Some(libc::SIGKILL));
    }
}
