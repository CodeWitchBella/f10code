//! `f10-gateway run`: the event loop, the Node link and Node's supervision.

mod auth;
pub mod bootstrap;
pub mod event_loop;
mod hooks;
pub mod link;
mod offers;
pub mod output;
mod program;
pub mod stun_dns;
pub mod supervisor;
pub mod takeover;
mod updates;

use std::io;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};
use std::os::unix::net::UnixStream;
use std::path::PathBuf;
use std::process::ExitCode;
use std::rc::Rc;

use bootstrap::Bootstrap;
use event_loop::{Gateway, Startup, now_ms};
use output::{Output, log};
use program::Program;
use supervisor::NodeCommand;
use takeover::{Inherited, Stopped};

use crate::cli::RunArgs;
use crate::fence::{self, Fence};
use crate::policy::{POLICY_PATH, Policy};
use crate::store::file::{Loaded, StateDir, discard_node_ntfy_token};
use crate::update::record::{Start, Updates, is_archive_install};
use crate::update::release::TrustRoot;

/// The gateway's own file limit: peers hold up to 16 UDP sockets each.
const NOFILE_WANTED: libc::rlim_t = 8192;

fn is_open(fd: RawFd) -> bool {
    // SAFETY: F_GETFD only reads the descriptor's flags.
    unsafe { libc::fcntl(fd, libc::F_GETFD) >= 0 }
}

fn is_socket(fd: RawFd) -> bool {
    // SAFETY: fstat into a zeroed stat buffer.
    unsafe {
        let mut stat: libc::stat = std::mem::zeroed();
        libc::fstat(fd, &mut stat) == 0 && (stat.st_mode & libc::S_IFMT) == libc::S_IFSOCK
    }
}

fn is_dir(fd: RawFd) -> bool {
    // SAFETY: fstat into a zeroed stat buffer.
    unsafe {
        let mut stat: libc::stat = std::mem::zeroed();
        libc::fstat(fd, &mut stat) == 0 && (stat.st_mode & libc::S_IFMT) == libc::S_IFDIR
    }
}

fn set_cloexec(fd: RawFd) {
    // SAFETY: fcntl on a descriptor we were handed.
    unsafe {
        let flags = libc::fcntl(fd, libc::F_GETFD);
        if flags >= 0 {
            libc::fcntl(fd, libc::F_SETFD, flags | libc::FD_CLOEXEC);
        }
    }
}

/// Holds a number Node finds a descriptor of its own on (the link, the startup configuration) with
/// a close-on-exec `/dev/null` for the gateway's lifetime: left free, std's exec-error pipe can land
/// there, the child's `dup2` then closes it, and a failed spawn reads as success with its errno
/// written onto the link.
fn reserve_fd(fd: RawFd) -> io::Result<OwnedFd> {
    let null = OwnedFd::from(std::fs::File::open("/dev/null")?);
    if null.as_raw_fd() == fd {
        return Ok(null);
    }
    // SAFETY: dup3 onto a number nothing in this process owns (closed at startup, or the startup
    // configuration's, which this closes).
    if unsafe { libc::dup3(null.as_raw_fd(), fd, libc::O_CLOEXEC) } < 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: dup3 just opened `fd`, and nothing else owns it.
    Ok(unsafe { OwnedFd::from_raw_fd(fd) })
}

/// The managed policy; `run --dev` honours `T3CODE_DEV_MANAGED_POLICY_PATH` (design §12), as the
/// dev server does.
fn policy_path(dev: bool) -> PathBuf {
    match std::env::var_os("T3CODE_DEV_MANAGED_POLICY_PATH") {
        Some(path) if dev && cfg!(feature = "dev") => PathBuf::from(path),
        _ => PathBuf::from(POLICY_PATH),
    }
}

fn fail(message: impl AsRef<str>) -> ExitCode {
    log(format!("refusing to start: {}", message.as_ref()));
    ExitCode::FAILURE
}

/// Continues as the program now in place, or as the previous one if that can't run. Returns only
/// when neither can.
fn become_program(mut updates: Updates, output: &Output, inherited: &Inherited) -> ExitCode {
    let program = updates.program();
    loop {
        log(format!("continuing as {}", program.display()));
        output.finish();
        let error = takeover::exec(&program, inherited);
        log(format!("could not run {}: {error}", program.display()));
        if !updates.on_trial() || !updates.take_back() {
            return ExitCode::FAILURE;
        }
    }
}

/// Startup (design §4, §5.1, §8.1): the state directory and file, the parent fd, then the loop.
pub fn run(args: RunArgs) -> ExitCode {
    #[cfg(feature = "dev")]
    let dev = args.dev;
    #[cfg(not(feature = "dev"))]
    let dev = false;
    // Every descriptor a launcher left open beyond the declared ones would live as long as the
    // gateway. No `/proc/self/fd` fallback without close_range: Node's spawn needs it too.
    let mut declared: Vec<RawFd> = args
        .pass_fds
        .iter()
        .copied()
        .chain(args.parent_fd)
        .chain(args.bootstrap_fd)
        .collect();
    declared.sort_unstable();
    if let Err(error) = supervisor::close_range_except(&declared, 0) {
        return fail(format!("closing inherited descriptors: {error}"));
    }
    fence::harden_gateway();
    // Node can open the terminal, make itself its foreground and have it stop everyone else who
    // writes there. Reading would stop us the same way, but the gateway never reads one.
    // SAFETY: sets a disposition; `child_setup` puts it back for Node.
    let sigttou = unsafe { libc::signal(libc::SIGTTOU, libc::SIG_IGN) };
    let _link_fd = match reserve_fd(args.link_fd) {
        Ok(placeholder) => placeholder,
        Err(error) => return fail(format!("--link-fd {}: {error}", args.link_fd)),
    };

    // Node gets these, and `openat` on a directory opened before its mounts goes under them.
    if let Some(fd) = (0..=2)
        .chain(args.pass_fds.iter().copied())
        .find(|&fd| is_dir(fd))
    {
        return fail(format!("descriptor {fd} is a directory"));
    }
    for &fd in &args.pass_fds {
        if !is_open(fd) {
            return fail(format!("--pass-fd {fd} is not open"));
        }
        // Node's child clears this again; no other child gets them.
        set_cloexec(fd);
    }
    let bootstrap = match args.bootstrap_fd.map(|fd| Bootstrap::read(fd, reserve_fd)) {
        None => None,
        Some(Ok(bootstrap)) => Some(bootstrap),
        // Without it Node would start as another kind of server, on another home.
        Some(Err(error)) => return fail(format!("the startup configuration: {error}")),
    };
    let parent = match args.parent_fd {
        None => None,
        Some(fd) if is_socket(fd) => {
            // Never reaches Node.
            set_cloexec(fd);
            // SAFETY: an inherited socket handed to us by number, owned from here on.
            Some(unsafe { UnixStream::from_raw_fd(fd) })
        }
        Some(fd) => return fail(format!("--parent-fd {fd} is not a socket")),
    };
    if parent.is_some() {
        // The desktop's main process going away ends the gateway (and Node with it).
        // SAFETY: prctl with integer arguments.
        unsafe { libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGTERM as libc::c_ulong) };
    }

    // After every inherited descriptor was checked by its number. Dropped last, once the state
    // lock is free.
    let output = match Output::start() {
        Ok(output) => Rc::new(output),
        Err(error) => return fail(format!("the output threads: {error}")),
    };

    let env = |name: &str| std::env::var_os(name);
    if fence::enforced(dev, &env)
        && let Err(error) = fence::check_state_path(&args.state)
    {
        return fail(error);
    }
    let dir = match StateDir::open(&args.state) {
        Ok(dir) => dir,
        Err(error) => return fail(error.to_string()),
    };
    let inherited = Inherited {
        nofile_soft: None,
        sigttou,
    };
    // The state is locked, so no other start counts as one of a trial's; and nothing a broken
    // program does later can keep it from being taken back.
    let covered = !dev
        && parent.is_none()
        && args.pass_fds.is_empty()
        && bootstrap.is_none()
        && !fence::probe::in_flatpak()
        && is_archive_install(dir.path());
    let updates = match Updates::start(dir.path(), covered, TrustRoot::compiled_in()) {
        Start::Run(updates) => updates,
        Start::TakenBack(updates) => return become_program(updates, &output, &inherited),
    };
    let (state, reset_at, warnings) = match dir.load(now_ms()) {
        Ok(Loaded::State { state, dropped }) => {
            for detail in &dropped {
                log(format!("state: {detail}"));
            }
            let warnings = dropped
                .iter()
                .map(|d| format!("state_dropped: {d}"))
                .collect();
            (Some(*state), None, warnings)
        }
        Ok(Loaded::Missing) => (None, None, Vec::new()),
        Ok(Loaded::Reset { moved_to }) => {
            match moved_to {
                Some(path) => log(format!(
                    "the state file was corrupt and was moved to {}; starting fresh with new keys \
                     (every device pairs again)",
                    path.display()
                )),
                None => log(
                    "the state file is gone though a gateway ran here before; starting fresh with \
                     new keys (every device pairs again)",
                ),
            }
            (None, Some(now_ms()), Vec::new())
        }
        // A newer gateway's file, or an unsafe file.
        Err(error) => return fail(error.to_string()),
    };
    if let Err(error) = discard_node_ntfy_token(&args.node_state) {
        log(error.to_string());
    }
    let fence = match Fence::setup(&fence::Request {
        dev,
        state: dir.path(),
        node_state: &args.node_state,
        env: &env,
    }) {
        Ok(fence) => fence,
        Err(error) => return fail(error),
    };
    let level = fence.level().as_str();
    log(format!("fence: {level}"));
    let mut warnings = warnings;
    warnings.extend(fence.warnings());

    let (nofile_soft, fd_limit) = supervisor::raise_nofile(NOFILE_WANTED);
    let startup = Startup {
        dir,
        state,
        reset_at,
        warnings,
        node: NodeCommand {
            argv: args.node,
            link_fd: args.link_fd,
            pass_fds: args.pass_fds,
            bootstrap,
            nofile_soft,
            fence,
            output: Some(output.clone()),
        },
        parent,
        policy: Policy::load(&policy_path(dev)),
        dev,
        fence: level,
        fd_limit: fd_limit as usize,
        program: Program::started_by_systemd(),
        updates,
        runtimes: args
            .node_state
            .parent()
            .unwrap_or(&args.node_state)
            .join("runtime/versions"),
    };
    let gateway = match Gateway::new(startup) {
        Ok(gateway) => gateway,
        Err(error) => return fail(error.to_string()),
    };
    match gateway.run() {
        Ok(Stopped::Exit) => ExitCode::SUCCESS,
        Ok(Stopped::TakenOver(updates)) => {
            let inherited = Inherited {
                nofile_soft,
                ..inherited
            };
            become_program(updates, &output, &inherited)
        }
        Err(error) => {
            log(format!("stopped: {error}"));
            ExitCode::FAILURE
        }
    }
}
