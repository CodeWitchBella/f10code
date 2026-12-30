//! The server fence on a real host (design §15 N rows; S14 acceptance): a fenced "Node"
//! (`fixtures/fence-checks.py`) started through the supervisor's real spawn path records what it
//! can reach, and the test, as the gateway, checks that from both sides.
//!
//! Ignored by default: it needs user namespaces, `/usr/bin/pasta`, Landlock ABI 6, python3 and
//! network access (DNS, HTTPS to example.com). Run with
//! `cargo test -p f10-gateway --test fence -- --ignored --nocapture`. Scratch goes under
//! `$F10_FENCE_SCRATCH` (default `~/.cache/f10-e2e-p6/s14`), never `/tmp`.

mod common;

use std::fs;
use std::io::Read as _;
use std::net::{IpAddr, SocketAddr, TcpListener, TcpStream, UdpSocket};
use std::os::fd::AsRawFd as _;
use std::os::linux::net::SocketAddrExt;
use std::os::unix::net::{SocketAddr as UnixAddr, UnixListener};
use std::os::unix::process::CommandExt as _;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use f10_gateway::fence::{Fence, Level, Request, flatpak, landlock, probe, seccomp};
use f10_gateway::run::supervisor::{NodeCommand, Supervisor};
use serde_json::Value;

const CHECKS: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/tests/fixtures/fence-checks.py"
);
const SOCKETS: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/tests/fixtures/flatpak-sockets.py"
);

const VM_CHECKS: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../../packages/vm-firecracker/src/fenceChecks.testkit.ts"
);

fn scratch(name: &str) -> PathBuf {
    let base = std::env::var_os("F10_FENCE_SCRATCH")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            PathBuf::from(std::env::var_os("HOME").expect("HOME")).join(".cache/f10-e2e-p6/s14")
        });
    let dir = base.join(format!("{name}-{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    dir
}

struct Home {
    home: PathBuf,
    state: PathBuf,
    userdata: PathBuf,
    unit_dir: PathBuf,
    out: PathBuf,
}

fn fake_home(base: &Path) -> Home {
    let home = base.join("home");
    let state = home.join(".f10/gateway");
    let userdata = home.join(".f10/userdata");
    let unit_dir = home.join(".config/systemd/user");
    for dir in [
        state.join("bin"),
        userdata.clone(),
        unit_dir.clone(),
        home.join(".local/share/systemd/user"),
    ] {
        fs::create_dir_all(dir).unwrap();
    }
    fs::write(state.join("gateway.json"), "{\"secret\":1}").unwrap();
    fs::write(state.join("bin/f10-gateway"), "gateway").unwrap();
    fs::write(unit_dir.join("f10code.service"), "[Service]\n").unwrap();
    let out = base.join("out");
    fs::create_dir_all(&out).unwrap();
    Home {
        home: fs::canonicalize(&home).unwrap(),
        state: fs::canonicalize(&state).unwrap(),
        userdata,
        unit_dir: fs::canonicalize(&unit_dir).unwrap(),
        out,
    }
}

fn wait_for(path: &Path, within: Duration) {
    let deadline = Instant::now() + within;
    while !path.exists() {
        assert!(
            Instant::now() < deadline,
            "{} never appeared",
            path.display()
        );
        std::thread::sleep(Duration::from_millis(50));
    }
}

/// Whether `addr` leads to our Node, which greets with its output dir: another process's listener
/// on the same port doesn't count.
fn reachable(addr: SocketAddr, greeting: &[u8]) -> bool {
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, Duration::from_secs(2)) else {
        return false;
    };
    stream
        .set_read_timeout(Some(Duration::from_secs(2)))
        .unwrap();
    let mut got = vec![0; greeting.len()];
    stream.read_exact(&mut got).is_ok() && got == greeting
}

/// [`reachable`] for our Node's UDP sockets, which greet the same way.
fn answers(addr: SocketAddr, greeting: &[u8]) -> bool {
    let any: IpAddr = match addr {
        SocketAddr::V4(_) => "0.0.0.0".parse().unwrap(),
        SocketAddr::V6(_) => "::".parse().unwrap(),
    };
    let socket = UdpSocket::bind((any, 0)).unwrap();
    socket
        .set_read_timeout(Some(Duration::from_millis(300)))
        .unwrap();
    let mut got = vec![0; greeting.len() + 1];
    // A closed port on this host shows as ECONNREFUSED on either call.
    socket.connect(addr).is_ok()
        && socket.send(b"x").is_ok()
        && socket.recv(&mut got).is_ok_and(|n| got[..n] == *greeting)
}

/// An unfenced process of this user, as a shell or an editor is; stopped on drop.
struct Bystander(std::process::Child);

impl Bystander {
    fn start(cwd: &Path) -> Bystander {
        Bystander(
            Command::new("sleep")
                .arg("120")
                .current_dir(cwd)
                .spawn()
                .unwrap(),
        )
    }
}

impl Drop for Bystander {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

/// A port nothing on the host listens on, outside the ephemeral range: pasta's `-t auto` would
/// forward Node's listener there (it skips ephemeral ports), so dropping `-t none` shows. Searched
/// from a place of this process's own, so runs in other checkouts don't pick the same one.
fn free_fixed_port() -> u16 {
    free_port_in(20_000)
}

/// Free for TCP and UDP, in the 6,000 ports from `base`.
fn free_port_in(base: u16) -> u16 {
    let start = (std::process::id() % 6_000) as u16;
    (0..200)
        .map(|n| base + (start + n) % 6_000)
        .find(|&port| {
            TcpListener::bind(("::", port)).is_ok() && UdpSocket::bind(("::", port)).is_ok()
        })
        .expect("a free port")
}

/// One fence test at a time: they pick free ports, and one changes the process's directory.
static ONE_AT_A_TIME: Mutex<()> = Mutex::new(());

fn alone() -> MutexGuard<'static, ()> {
    ONE_AT_A_TIME.lock().unwrap_or_else(PoisonError::into_inner)
}

/// pasta's `auto` mode rescans Node's ports every second: the host keeps trying for longer.
const FORWARD_RESCAN: Duration = Duration::from_millis(2500);

/// Whether the host reached Node's listener at each address and protocol.
type HostReach = Vec<(&'static str, SocketAddr, bool)>;

/// Runs the checks as Node under `fence`; returns their results, whether the host could reach
/// Node's listeners at each address, and the pasta PID while it ran.
fn run(
    fence: Fence,
    h: &Home,
    host_port: u16,
    abstract_name: &str,
) -> (Value, HostReach, Option<i32>) {
    let bystander = Bystander::start(&h.home);
    let fenced = fence.level() != Level::None;
    let runtime = std::env::var_os("XDG_RUNTIME_DIR").expect("XDG_RUNTIME_DIR");
    let exe_dir = std::env::current_exe()
        .unwrap()
        .parent()
        .unwrap()
        .to_owned();
    // `ls`, a child, lists the shell's descriptors as Node would have them.
    let script = r#"ls /proc/$$/fd > "$2/fds" && exec python3 "$@""#;
    let argv: Vec<std::ffi::OsString> = vec![
        "/bin/sh".into(),
        "-c".into(),
        script.into(),
        "sh".into(),
        CHECKS.into(),
        h.out.as_os_str().into(),
        std::process::id().to_string().into(),
        h.state.as_os_str().into(),
        h.unit_dir.as_os_str().into(),
        exe_dir.as_os_str().into(),
        h.home.as_os_str().into(),
        host_port.to_string().into(),
        abstract_name.into(),
        free_fixed_port().to_string().into(),
        runtime,
        if fenced { "1" } else { "0" }.into(),
        bystander.0.id().to_string().into(),
        free_port_in(26_000).to_string().into(),
    ];
    let mut sup = Supervisor::new(NodeCommand {
        argv,
        link_fd: 8,
        pass_fds: Vec::new(),
        bootstrap: None,
        nofile_soft: None,
        fence,
        output: None,
    });
    let now = Instant::now();
    let _link = sup.start(now).unwrap();
    let pasta = sup.pasta_pid();
    let results_path = h.out.join("results.json");
    wait_for(&results_path, Duration::from_secs(60));
    let results: Value = serde_json::from_str(&fs::read_to_string(&results_path).unwrap()).unwrap();
    let mut ips: Vec<IpAddr> = vec!["127.0.0.1".parse().unwrap(), "::1".parse().unwrap()];
    ips.extend(common::lan_ip());
    let mut reach: HostReach = Vec::new();
    for (protocol, key) in [
        ("tcp", "listen_port"),
        ("tcp", "fixed_port"),
        ("tcp", "v4_port"),
        ("udp", "udp_port"),
        ("udp", "fixed_udp_port"),
    ] {
        let port = results[key].as_u64().unwrap() as u16;
        reach.extend(
            ips.iter()
                .map(|&ip| (protocol, SocketAddr::new(ip, port), false)),
        );
    }
    let until = Instant::now() + FORWARD_RESCAN;
    loop {
        for (protocol, addr, reached) in &mut reach {
            let greeting = h.out.as_os_str().as_encoded_bytes();
            *reached = *reached
                || if *protocol == "udp" {
                    answers(*addr, greeting)
                } else {
                    reachable(*addr, greeting)
                };
        }
        if !fenced || Instant::now() >= until {
            break;
        }
        std::thread::sleep(Duration::from_millis(250));
    }
    fs::write(h.out.join("done"), "").unwrap();
    let deadline = Instant::now() + Duration::from_secs(30);
    while sup.reap(Instant::now()).is_none() {
        assert!(Instant::now() < deadline, "the checks never exited");
        std::thread::sleep(Duration::from_millis(50));
    }
    (results, reach, pasta)
}

fn ok(results: &Value, key: &str) -> bool {
    results[key]["ok"]
        .as_bool()
        .unwrap_or_else(|| panic!("no result {key}"))
}

fn errno(results: &Value, key: &str) -> String {
    results[key]["errno"].as_str().unwrap_or("").to_owned()
}

fn alive(pid: i32) -> bool {
    // SAFETY: signal 0 only checks the PID.
    unsafe { libc::kill(pid, 0) == 0 }
}

#[test]
#[ignore = "host fence: needs userns, /usr/bin/pasta, Landlock ABI 6, python3 and network"]
fn server_fence_n_rows() {
    let _alone = alone();
    let base = scratch("fence");
    let h = fake_home(&base);
    let host = TcpListener::bind("127.0.0.1:0").unwrap();
    let host_port = host.local_addr().unwrap().port();
    host.set_nonblocking(true).unwrap();
    let abstract_name = format!("f10-s14-admin-{}", std::process::id());
    let _admin =
        UnixListener::bind_addr(&UnixAddr::from_abstract_name(abstract_name.as_bytes()).unwrap())
            .unwrap();

    // Control: unfenced, the same checks reach what the fence must hide (not vacuous).
    let (control, control_reach, _) = run(Fence::none(), &h, host_port, &abstract_name);
    assert!(ok(&control, "state_read") && ok(&control, "abstract_host"));
    for key in [
        "rename_config",
        "rename_f10",
        "unit_control_dropin",
        "unit_data_dir",
    ] {
        assert!(ok(&control, key), "{key}: {control:#}");
    }
    assert!(
        control_reach
            .iter()
            .filter(|(_, addr, _)| addr.ip() == IpAddr::from([127, 0, 0, 1]))
            .all(|(.., reached)| *reached),
        "unfenced Node is reachable on 127.0.0.1: {control_reach:?}"
    );
    for key in [
        "bystander_environ",
        "bystander_state",
        "bystander_cwd",
        "bystander_netns",
        "bystander_signal",
        "kill_gateway",
        "proc_environ",
        "proc_root",
        "proc_cwd",
        "proc_netns",
        "nested_plain",
        "nested_umount",
        "nested_remount",
        "nested_bind",
        "nested_rbind",
    ] {
        assert!(ok(&control, key), "{key}: {:#}", control[key]);
    }
    // Yama (on by default on Ubuntu) refuses these without a fence too, so there they prove nothing.
    let yama = fs::read_to_string("/proc/sys/kernel/yama/ptrace_scope")
        .is_ok_and(|scope| scope.trim() != "0");
    for key in ["proc_mem", "ptrace", "bystander_mem", "bystander_ptrace"] {
        assert!(yama || ok(&control, key), "{key}: {:#}", control[key]);
    }
    // The control run moved the home around: start again from a fresh one.
    fs::remove_dir_all(&base).unwrap();
    fs::create_dir_all(&base).unwrap();
    let h = fake_home(&base);

    let real_runtime = std::env::var_os("XDG_RUNTIME_DIR");
    let home_os = h.home.clone().into_os_string();
    let env = move |name: &str| match name {
        "HOME" => Some(home_os.clone()),
        "XDG_RUNTIME_DIR" => real_runtime.clone(),
        _ => None,
    };
    let fence = Fence::setup(&Request {
        dev: false,
        state: &h.state,
        node_state: &h.userdata,
        env: &env,
    })
    .expect("this host supports the full fence");
    assert_eq!(fence.level(), Level::Full);
    let (r, reach, pasta) = run(fence, &h, host_port, &abstract_name);
    let mut accepted = String::new();
    fs::File::open(h.out.join("accepted"))
        .unwrap()
        .read_to_string(&mut accepted)
        .unwrap();
    let evidence = serde_json::json!({ "results": r, "host_reach": format!("{reach:?}"), "accepted": accepted, "pasta": pasta });
    fs::write(
        base.join("evidence.json"),
        serde_json::to_string_pretty(&evidence).unwrap(),
    )
    .unwrap();
    println!("{}", serde_json::to_string_pretty(&evidence).unwrap());

    // N1/N4: nothing Node listens on is reachable from the host, on any address, after
    // pasta's rescan (S14 review F6: the fixed port is what `-t auto` would forward).
    // N2: nor one on 0.0.0.0.
    for (protocol, addr, reached) in &reach {
        assert!(
            !reached,
            "Node's {protocol} listener reachable from the host at {addr}"
        );
    }
    assert_eq!(accepted, "0");
    // N5: host loopback through 127.0.0.1 (-T auto), never through the gateway address.
    assert!(ok(&r, "host_loopback"), "{:#}", r["host_loopback"]);
    assert!(
        !ok(&r, "host_via_gateway_addr"),
        "{:#}",
        r["host_via_gateway_addr"]
    );
    // N7: no abstract socket of the host (the admin socket's kind).
    assert!(!ok(&r, "abstract_host"));
    // N8: no signal to the gateway.
    assert_eq!(errno(&r, "kill_gateway"), "EPERM");
    // N9: state hidden; the gateway's /proc and ptrace denied.
    for key in ["state_list", "state_read", "state_write", "state_binary"] {
        assert_eq!(errno(&r, key), "EACCES", "{key}: {:#}", r[key]);
    }
    for key in [
        "proc_environ",
        "proc_mem",
        "proc_root",
        "proc_cwd",
        "pasta_cwd",
        "proc_netns",
        "ptrace",
        // Another process of the user, and pasta.
        "bystander_environ",
        "bystander_mem",
        "bystander_state",
        "bystander_cwd",
        "bystander_netns",
        "bystander_ptrace",
        "bystander_signal",
        "pasta_environ",
        "pasta_state",
        "pasta_netns",
        "pasta_ptrace",
        "pasta_signal",
        // L1: capabilities in a user namespace of Node's own change nothing.
        "nested_plain",
        "nested_umount",
        "nested_remount",
        "nested_bind",
        "nested_rbind",
    ] {
        assert!(!ok(&r, key), "{key}: {:#}", r[key]);
    }
    // Where the host lets Node nest one at all, it did hold every capability there.
    println!("L1 nested user namespace: {}", r["nested_userns"]);
    // N13: accepted escapes through the user's own services, recorded.
    for key in [
        "n13_systemd_run",
        "n13_session_bus",
        "n13_podman_socket",
        "n13_ssh_localhost",
        "n13_flatpak_spawn",
    ] {
        println!("{key}: {}", r[key]);
    }
    // N10, N12: binary dir and unit dir read-only; no rename escape (S13 H1).
    // S14 review F4: every systemd unit path; F3: the gateway's runtime dir.
    for key in [
        "exe_dir_write",
        "unit_write",
        "unit_dropin",
        "unit_control_dropin",
        "unit_data_dir",
        "unit_runtime_dir",
        "gateway_runtime_write",
        "pasta_pid_write",
        "rename_unit_dir",
    ] {
        assert_eq!(errno(&r, key), "EROFS", "{key}: {:#}", r[key]);
    }
    assert!(
        r["pasta_pid_files"].as_u64() >= Some(1),
        "{:#}",
        r["pasta_pid_files"]
    );
    for key in [
        "rename_config",
        "rename_systemd",
        "rename_f10",
        "rename_state",
        "gateway_runtime_rename",
    ] {
        assert_eq!(errno(&r, key), "EBUSY", "{key}: {:#}", r[key]);
    }
    for key in [
        "sibling_write_config",
        "sibling_write_userdata",
        "home_write",
    ] {
        assert!(ok(&r, key), "{key}: {:#}", r[key]);
    }
    // DNS through pasta's forwarder; egress.
    assert_eq!(r["resolv"], "nameserver 169.254.1.1\n");
    assert!(ok(&r, "dns"), "{:#}", r["dns"]);
    assert_eq!(r["https"]["value"], 200, "{:#}", r["https"]);
    // N15: stdio and the link only.
    let fds: Vec<u64> = r["fds"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_u64().unwrap())
        .collect();
    assert_eq!(fds, [0, 1, 2, 8]);
    // No capabilities, no_new_privs, the user's own uid.
    let status = &r["status"];
    for key in ["CapEff", "CapPrm", "CapBnd", "CapAmb"] {
        assert_eq!(status[key], "0000000000000000", "{key}");
    }
    assert_eq!(status["NoNewPrivs"], "1");
    // SAFETY: getuid has no preconditions.
    let uid = unsafe { libc::getuid() }.to_string();
    assert!(
        status["Uid"]
            .as_str()
            .unwrap()
            .starts_with(&format!("{uid}\t"))
    );
    // pasta ran while Node did and is gone with it.
    let pasta = pasta.expect("pasta attached");
    let deadline = Instant::now() + Duration::from_secs(5);
    while alive(pasta) {
        assert!(Instant::now() < deadline, "pasta {pasta} outlived Node");
        std::thread::sleep(Duration::from_millis(50));
    }
    // The host's view is unchanged.
    assert_eq!(
        fs::read_to_string(h.state.join("gateway.json")).unwrap(),
        "{\"secret\":1}"
    );
    fs::remove_dir_all(base.join("home")).unwrap();
}

/// Runs `script` as Node under `fence`, with this process (the gateway) in `cwd`; its stdout.
fn run_in(fence: Fence, h: &Home, cwd: &Path, script: &str) -> String {
    let out = h.out.join("cwd");
    let mut sup = Supervisor::new(NodeCommand {
        argv: vec![
            "/bin/sh".into(),
            "-c".into(),
            format!("exec > \"$1\" 2>&1; {script}").into(),
            "sh".into(),
            out.as_os_str().into(),
        ],
        link_fd: 8,
        pass_fds: Vec::new(),
        bootstrap: None,
        nofile_soft: None,
        fence,
        output: None,
    });
    let before = std::env::current_dir().unwrap();
    std::env::set_current_dir(cwd).unwrap();
    let started = sup.start(Instant::now());
    std::env::set_current_dir(before).unwrap();
    let _link = started.unwrap();
    let deadline = Instant::now() + Duration::from_secs(30);
    while sup.reap(Instant::now()).is_none() {
        assert!(Instant::now() < deadline, "the script never exited");
        std::thread::sleep(Duration::from_millis(20));
    }
    fs::read_to_string(out).unwrap()
}

/// L5: a gateway started inside a protected folder, or in one the fence pins over (`~/.f10`),
/// gives Node no working directory under the mounts.
#[test]
#[ignore = "host fence: needs userns, /usr/bin/pasta and Landlock ABI 6"]
fn node_keeps_no_working_directory_under_the_mounts() {
    let _alone = alone();
    let base = scratch("cwd");
    let h = fake_home(&base);
    let f10 = h.state.parent().unwrap().to_owned();
    let root = PathBuf::from("/");
    let read = |file: &str| {
        format!(
            "cat {file} >/dev/null 2>&1 && echo reached; cat /proc/self/cwd/{file} >/dev/null 2>&1 && echo reached; pwd -P"
        )
    };
    let write = "touch ./x.service 2>/dev/null && echo reached; rm -f x.service; pwd -P";
    for (cwd, script, lands) in [
        (&h.state, read("gateway.json"), &root),
        (&h.state.join("bin"), read("f10-gateway"), &root),
        (&f10, read("gateway/gateway.json"), &f10),
        (&h.unit_dir, write.to_owned(), &h.unit_dir),
    ] {
        let control = run_in(Fence::none(), &h, cwd, &script);
        assert!(control.starts_with("reached\n"), "{cwd:?}: {control}");
        let runtime = std::env::var_os("XDG_RUNTIME_DIR");
        let home = h.home.clone().into_os_string();
        let env = move |name: &str| match name {
            "HOME" => Some(home.clone()),
            "XDG_RUNTIME_DIR" => runtime.clone(),
            _ => None,
        };
        let fence = Fence::setup(&Request {
            dev: false,
            state: &h.state,
            node_state: &h.userdata,
            env: &env,
        })
        .expect("this host supports the full fence");
        let fenced = run_in(fence, &h, cwd, &script);
        assert_eq!(fenced, format!("{}\n", lands.display()), "from {cwd:?}");
    }
    fs::remove_dir_all(&base).unwrap();
}

/// The server's VM checks see the host's owners and get the VM's uid into an ACL from behind the
/// fence, whose user namespace maps neither. Needs the checkout's `node_modules`, and in
/// `F10_VM_LAUNCHER_DIR` a folder with a built `f10-vm-launch`; its units run in the user manager.
#[test]
#[ignore = "host fence: needs userns, /usr/bin/pasta, node, uidmap, acl and F10_VM_LAUNCHER_DIR"]
fn vm_checks_see_the_host() {
    let _alone = alone();
    let launchers = std::env::var("F10_VM_LAUNCHER_DIR").expect("F10_VM_LAUNCHER_DIR");
    let base = scratch("vm-checks");
    let h = fake_home(&base);
    let runtime = std::env::var_os("XDG_RUNTIME_DIR");
    let home = h.home.clone().into_os_string();
    let env = move |name: &str| match name {
        "HOME" => Some(home.clone()),
        "XDG_RUNTIME_DIR" => runtime.clone(),
        _ => None,
    };
    let fence = Fence::setup(&Request {
        dev: false,
        state: &h.state,
        node_state: &h.userdata,
        env: &env,
    })
    .expect("this host supports the full fence");
    assert_eq!(fence.level(), Level::Full);
    // Root's launcher is stood in for by another file of root's, which has no `probe`.
    let out = run_in(
        fence,
        &h,
        &h.home,
        &format!(
            "exec node '{VM_CHECKS}' '{}' /usr/bin/newuidmap '{launchers}' 1879100042",
            h.home.display()
        ),
    );
    let r: Value = serde_json::from_str(&out).unwrap_or_else(|e| panic!("{e}: {out}"));
    // Pruning keeps what runs outside the fence, such as this test.
    let outside = std::env::current_exe().unwrap();
    assert!(
        r["executables"]
            .as_str()
            .expect("the host lists this server too")
            .lines()
            .any(|exe| Path::new(exe) == outside),
        "{outside:?}"
    );
    assert_eq!(r["ownerSeen"], 65534, "the fence maps no root");
    let rejected = r["systemRejected"].as_str().unwrap();
    assert!(
        rejected.contains("probe` exited with code"),
        "root's file passes the owner check: {rejected}"
    );
    assert_eq!(r["systemUnchecked"], true);
    assert_eq!(r["probe"]["newuidmap"], true, "{:#}", r["probe"]);
    assert_eq!(r["grant"], Value::Null);
    assert!(
        r["granted"]
            .as_str()
            .unwrap()
            .contains("user:1879100042:rwx"),
        "{:#}",
        r["granted"]
    );
    assert_eq!(r["revoke"], Value::Null);
    assert!(!r["revoked"].as_str().unwrap().contains("1879100042"));
    fs::remove_dir_all(&base).unwrap();
}

/// L3: under the Flatpak profile's Landlock ruleset and socket filter, no port of Node's choice in
/// one step, by any protocol, socket option or syscall ABI. The profile's own wiring is checked in the sandbox by
/// `scripts/f10-flatpak-smoke.py`.
#[test]
#[ignore = "host fence: needs Landlock ABI 6, python3 and MPTCP"]
fn flatpak_sockets_name_no_port() {
    let _alone = alone();
    let abi = probe::landlock_abi();
    let run = |filter: bool| -> Value {
        let ruleset = flatpak::ruleset(&[("/".into(), flatpak::Grant::Write)], abi).unwrap();
        let mut command = Command::new("python3");
        command
            .arg(SOCKETS)
            .arg(free_fixed_port().to_string())
            .stderr(Stdio::inherit());
        // SAFETY: raw syscalls without allocation, as in the gateway's own child.
        unsafe {
            command.pre_exec(move || {
                landlock::restrict_self(Some(ruleset.as_raw_fd()))?;
                if filter {
                    seccomp::install()?;
                }
                Ok(())
            });
        }
        let out = command.output().unwrap();
        serde_json::from_slice(&out.stdout).unwrap()
    };
    // Control: Landlock alone refuses TCP and nothing else.
    let control = run(false);
    println!("without the filter: {control}");
    assert_eq!(control["tcp_fixed"], "EACCES");
    for key in [
        "mptcp_fixed",
        "mptcp6_fixed",
        "io_uring",
        "chosen_port",
        "chosen_port_6",
    ] {
        assert_eq!(control[key], "ok", "{key}: {control}");
    }

    let r = run(true);
    println!("with the filter: {r}");
    assert_eq!(r["tcp_fixed"], "EACCES");
    for key in [
        "mptcp_fixed",
        "mptcp6_fixed",
        "smc_fixed",
        "sctp",
        "sctp_by_type",
    ] {
        assert_eq!(r[key], "EPROTONOSUPPORT", "{key}: {r}");
    }
    for key in ["chosen_port", "chosen_port_6", "tcp_ulp"] {
        assert_eq!(r[key], "ENOPROTOOPT", "{key}: {r}");
    }
    if cfg!(target_arch = "x86_64") {
        assert_eq!(r["port_range_x32"], "ENOPROTOOPT", "{r}");
        assert_eq!(r["port_range_i386"], "ENOPROTOOPT", "{r}");
        assert_eq!(r["mptcp_x32"], "EPROTONOSUPPORT", "{r}");
        assert_eq!(r["mptcp_i386"], "EPROTONOSUPPORT", "{r}");
    }
    assert_eq!(r["io_uring"], "EPERM", "{r}");
    for key in ["tcp_port_0", "tcp6_port_0", "udp_port_0", "unix", "netlink"] {
        assert_eq!(r[key], "ok", "{key}: {r}");
    }
    // Known gap: `listen()` without `bind()` gets a random port on every address, and retrying
    // that or `bind(0)` reaches any port in the ephemeral range.
    assert_eq!(r["listen_unbound"], "ok", "{r}");
}
