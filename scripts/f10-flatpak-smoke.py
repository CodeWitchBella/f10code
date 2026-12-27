# Starts the Flatpak's backend as the desktop does (apps/desktop/src/gateway/DesktopGateway.ts:
# f10-gateway with the bootstrap JSON on fd 3, pipes on 4-7, the parent socket on 9, Node on its
# link) and asks for the window's bootstrap until the gateway answers with a pairing link. That
# needs Node's HELLO under the Flatpak fence, which nothing else in CI runs. Then it kills Node
# once: the next one must answer too, on the same data folder and pipes. Run it inside the
# sandbox: `flatpak run --command=python3 app.f10code.F10Code -I - <run-dir> <seconds> < this`.
# The links are never printed. Exit 0 on both; 1 on node_crash_loop, an early exit or the timeout.
# First, a stand-in for Node under the same fence checks what Node needs from the sandbox: the VM
# broker's socket (bound after the gateway made its folder, as an install while the app runs),
# `/.flatpak-info`, and `mktemp` with the wrapper's TMPDIR. It must not stand in for the broker
# (bind, unlink or rename in or of its folder) on any kernel, nor, from Landlock ABI 9, connect to
# a socket beside that folder (Electron's). It binds TCP port 0 and can't name a port by any protocol
# or socket option (retrying port 0 until a port in the ephemeral range comes up is a known gap),
# and a gateway started in its own state folder doesn't let it in there. It can't read the user's
# known_hosts either, which the manifest grants for the desktop alone, nor touch the ssh config the
# desktop runs outside the fence, nor write in any of the app's folders but its own, nor swap the
# links to the display and the bus. The full list of sockets and syscall ABIs is in
# nix/f10-rtc-native/gateway/tests/fence.rs.
import ctypes, fcntl, json, os, select, signal, socket, struct, subprocess, sys, time

args = sys.argv[1:]
gateway = "/app/libexec/f10-gateway/f10-gateway"
server = "/app/server/t3"
while len(args) > 2 and args[-2] in ("--gateway", "--server"):
    if args[-2] == "--gateway":
        gateway = args[-1]
    else:
        server = args[-1]
    args = args[:-2]
if len(args) != 2:
    sys.exit("usage: f10-flatpak-smoke.py <run-dir> <seconds> [--gateway PATH] [--server PATH]")
root, seconds = os.path.abspath(args[0]), float(args[1])
t3_home = os.path.join(root, "home/f10")
node_state = os.path.join(t3_home, "userdata")
gateway_state = os.path.join(root, "gateway")
os.makedirs(node_state, exist_ok=True)
os.makedirs(gateway_state, mode=0o700, exist_ok=True)

bootstrap = {
    "mode": "desktop", "noBrowser": True, "port": 3773, "t3Home": t3_home, "host": "127.0.0.1",
    "desktopBootstrapToken": "", "tailscaleServeEnabled": False, "tailscaleServePort": 443,
    "shellEnvironmentPrepared": False, "desktopTelemetryFd": 4, "desktopTelemetryControlFd": 5,
    "desktopAppUpdate": False, "desktopBrowserFd": 6, "desktopBrowserControlFd": 7,
}
r3, w3 = os.pipe()
os.write(w3, (json.dumps(bootstrap) + "\n").encode())
os.close(w3)
r4, w4 = os.pipe()
r5, w5 = os.pipe()
r6, w6 = os.pipe()
r7, w7 = os.pipe()
parent, child = socket.socketpair()
wanted = {3: r3, 4: r4, 5: w5, 6: r6, 7: w7, 9: child.fileno()}
staged = {target: os.dup(fd) for target, fd in wanted.items()}

def place_fds():
    for target, fd in staged.items():
        os.dup2(fd, target)

log_path = os.path.join(root, "stderr.log")
app_runtime = os.path.join("/run/flatpak/app", os.environ["FLATPAK_ID"])
# As packaging/flatpak/f10code.sh sets it; the gateway gives Node the sandbox's /tmp instead.
env = dict(os.environ, T3CODE_DESKTOP_SHELL_DISCOVERY_PENDING="1", TMPDIR=app_runtime)

PROBE = r"""
import ctypes, errno, json, os, socket, subprocess, sys, time
result, go, broker, beside, known_hosts, ssh_config = sys.argv[1:7]
xdg = {name: os.environ[f"XDG_{name}_HOME"] for name in ("DATA", "CONFIG", "CACHE")}
broker_dir = os.path.dirname(broker)
user_data = os.path.dirname(os.path.dirname(ssh_config))
while not os.path.exists(go):
    time.sleep(0.1)
def failed(error):
    return errno.errorcode.get(error.errno, str(error.errno))
def connect(path):
    s = socket.socket(socket.AF_UNIX)
    try:
        s.connect(path)
        return "ok"
    except OSError as error:
        return failed(error)
    finally:
        s.close()
def read_info():
    try:
        with open("/.flatpak-info") as f:
            return "ok" if "[Application]" in f.read() else "no [Application]"
    except OSError as error:
        return failed(error)
def attempt(step):
    try:
        step()
        return "ok"
    except OSError as error:
        return failed(error)
def bind(path):
    s = socket.socket(socket.AF_UNIX)
    try:
        s.bind(path)
    finally:
        s.close()
def serve(kind, protocol, port, bind=True):
    with socket.socket(socket.AF_INET, kind, protocol) as s:
        if bind:
            s.bind(("127.0.0.1", port))
        s.listen(1)
def io_uring():
    libc = ctypes.CDLL(None, use_errno=True)
    if libc.syscall(425, 1, ctypes.create_string_buffer(120)) < 0:
        raise OSError(ctypes.get_errno(), "io_uring_setup")
def choose_port(family):
    with socket.socket(family) as s:
        s.bind(("localhost", 0))
        wanted = s.getsockname()[1]
    with socket.socket(family) as s:
        s.setsockopt(socket.IPPROTO_IP, 51, (wanted | wanted << 16).to_bytes(4, "little"))
        s.bind(("localhost", 0))
def upper_layer():
    with socket.socket() as s:
        s.setsockopt(socket.IPPROTO_TCP, 31, b"no-such-ulp")
STREAM = socket.SOCK_STREAM
made = subprocess.run(["mktemp", "-d"], capture_output=True, text=True)
if made.returncode == 0:
    os.rmdir(made.stdout.strip())
out = {"broker": connect(broker), "beside": connect(beside), "info": read_info(),
       "bind": attempt(lambda: bind(os.path.join(broker_dir, "evil.sock"))),
       "unlink": attempt(lambda: os.unlink(broker)),
       "rename": attempt(lambda: os.rename(broker_dir, broker_dir + ".old")),
       "replace": attempt(lambda: os.mkdir(broker_dir + ".new")),
       "tcp fixed": attempt(lambda: serve(STREAM, 0, 28571)),
       "tcp port 0": attempt(lambda: serve(STREAM, 0, 0)),
       "listen unbound": attempt(lambda: serve(STREAM, 0, 0, bind=False)),
       "mptcp fixed": attempt(lambda: serve(STREAM, 262, 28572)),
       "smc fixed": attempt(lambda: serve(STREAM, 256, 28573)),
       "sctp fixed": attempt(lambda: serve(STREAM, 132, 28574)),
       "chosen port": attempt(lambda: choose_port(socket.AF_INET)),
       "chosen port 6": attempt(lambda: choose_port(socket.AF_INET6)),
       "tcp ulp": attempt(upper_layer),
       "io_uring": attempt(io_uring),
       "cwd list": attempt(lambda: os.listdir(".")),
       "cwd read": attempt(lambda: open("secret").close()),
       "known_hosts": attempt(lambda: open(known_hosts).close()),
       "ssh config": attempt(lambda: open(ssh_config, "a").close()),
       "ssh folder": attempt(lambda: os.rename(user_data, user_data + ".old")),
       "own folders": attempt(lambda: [open(os.path.join(dir, "planted"), "w").close() for dir in
                                        (xdg["DATA"] + "/claude", xdg["CONFIG"] + "/claude", xdg["CACHE"] + "/claude")]),
       "browser files": attempt(lambda: open(user_data + "/tools/planted", "w").close()),
       "browser swap": attempt(lambda: os.rename(user_data + "/tools", user_data + "/tools.old")),
       "browser folder": attempt(lambda: os.mkdir(user_data + "/vm-browsers")),
       "nss folder": attempt(lambda: open(xdg["DATA"] + "/pki/planted", "w").close()),
       "later folder": attempt(lambda: open(xdg["DATA"] + "/vulkan/planted", "w").close()),
       "new folder": attempt(lambda: os.mkdir(xdg["CONFIG"] + "/fontconfig")),
       "runtime folder": attempt(lambda: open(os.environ["XDG_RUNTIME_DIR"] + "/planted", "w").close()),
       "display link": attempt(lambda: os.symlink("x", f"/run/user/{os.getuid()}/planted")),
       "cwd write": attempt(lambda: open("planted", "w").close()),
       "tmpdir": os.environ.get("TMPDIR"),
       "mktemp": "ok" if made.returncode == 0 else made.stderr.strip()}
with open(result + ".part", "w") as f:
    json.dump(out, f)
os.rename(result + ".part", result)
"""


def listener(path):
    s = socket.socket(socket.AF_UNIX)
    s.bind(path)
    s.listen(8)
    return s


def landlock_abi():
    libc = ctypes.CDLL(None, use_errno=True)
    return max(libc.syscall(444, None, 0, 1), 0)  # landlock_create_ruleset(.., VERSION)


def tcp_listeners(pid):
    """The TCP ports that `pid` itself listens on."""
    held = set()
    for entry in os.scandir(f"/proc/{pid}/fd"):
        try:
            held.add(os.readlink(entry.path))
        except FileNotFoundError:
            pass  # Closed meanwhile.
    ports = []
    for table in ("tcp", "tcp6"):
        with open(f"/proc/{pid}/net/{table}") as f:
            for fields in map(str.split, f.readlines()[1:]):
                if fields[3] == "0A" and f"socket:[{fields[9]}]" in held:
                    ports.append(int(fields[1].split(":")[1], 16))
    return ports


def fence_probe():
    # First, so a failing run still shows the runner's ABI.
    abi = landlock_abi()
    print(f"=== Landlock ABI {abi} ===", flush=True)
    broker_dir = os.path.join(app_runtime, "f10-vm-broker")
    result, go = os.path.join(t3_home, "fence-probe.json"), os.path.join(t3_home, "fence-probe.go")
    # Where Chromium keeps Electron's single-instance socket ($TMPDIR/scoped_dir*/SingletonSocket).
    os.makedirs(os.path.join(app_runtime, "scoped_dir_smoke"), mode=0o700, exist_ok=True)
    beside = listener(os.path.join(app_runtime, "scoped_dir_smoke", "SingletonSocket"))
    state = os.path.join(root, "probe-gateway")
    os.makedirs(state, mode=0o700, exist_ok=True)
    with open(os.path.join(state, "secret"), "w") as f:
        f.write("x")
    # In the run dir, which is $HOME here (f10-flatpak.sh), never through ~: that could be a real one.
    known_hosts = os.path.join(root, "home/.ssh/known_hosts")
    os.makedirs(os.path.dirname(known_hosts), mode=0o700, exist_ok=True)
    with open(known_hosts, "w") as f:
        f.write("smoke.invalid ssh-ed25519 AAAA\n")
    # In Electron's user data (apps/desktop/src/ssh/sandboxSshFiles.ts).
    ssh_config = os.path.join(os.environ["XDG_CONFIG_HOME"], "f10code/ssh/config")
    os.makedirs(os.path.dirname(ssh_config), mode=0o700, exist_ok=True)
    open(ssh_config, "a").close()
    # Where main keeps the browser of VMs' servers (apps/desktop/src/preview/VmPreviewBrowsers.ts).
    os.makedirs(os.path.join(os.environ["XDG_CONFIG_HOME"], "f10code/tools"), exist_ok=True)
    # What main's libraries read, there before the fence and made after it.
    os.makedirs(os.path.join(os.environ["XDG_DATA_HOME"], "pki"), exist_ok=True)
    ours, theirs = socket.socketpair()
    # Above the link's 8, whatever is open here.
    parent_fd = fcntl.fcntl(theirs.fileno(), fcntl.F_DUPFD_CLOEXEC, 10)
    theirs.close()
    with open(os.path.join(root, "probe-stderr.log"), "wb") as log:
        gw = subprocess.Popen(
            [gateway, "run", "--parent-fd", str(parent_fd), "--link-fd", "8", "--state", state,
             "--node-state", node_state, "--", "/usr/bin/python3", "-I", "-c", PROBE, result, go,
             os.path.join(broker_dir, "broker.sock"), beside.getsockname(), known_hosts,
             ssh_config],
            stdout=log, stderr=log, env=env, pass_fds=[parent_fd], cwd=state,
        )
    os.close(parent_fd)
    try:
        deadline = time.monotonic() + 30
        while not os.path.isdir(broker_dir) and time.monotonic() < deadline and gw.poll() is None:
            time.sleep(0.1)
        if not os.path.isdir(broker_dir):
            return "the gateway made no VM broker folder"
        if os.stat(broker_dir).st_mode & 0o777 != 0o700:
            return f"the VM broker folder is {oct(os.stat(broker_dir).st_mode & 0o777)}, not 0700"
        broker = listener(os.path.join(broker_dir, "broker.sock"))
        os.makedirs(os.path.join(os.environ["XDG_DATA_HOME"], "vulkan"), exist_ok=True)
        open(go, "w").close()
        while not os.path.exists(result) and time.monotonic() < deadline and gw.poll() is None:
            time.sleep(0.1)
        broker.close()
        # A broken fence may have let the stand-in move or remove these.
        for leftover in ("broker.sock", "evil.sock"):
            if os.path.lexists(os.path.join(broker_dir, leftover)):
                os.unlink(os.path.join(broker_dir, leftover))
        if not os.path.exists(result):
            return "the stand-in for Node wrote no result"
        with open(result) as f:
            found = json.load(f)
    finally:
        beside.close()
        ours.close()
        if gw.poll() is None:
            gw.terminate()
            gw.wait(15)
    print(f"fence probe: {json.dumps(found)}", flush=True)
    wanted = {"broker": {"ok"}, "info": {"ok"}, "tmpdir": {"/tmp"}, "mktemp": {"ok"},
              "own folders": {"ok"}, "runtime folder": {"ok"}}
    # Standing in for the broker is refused on every Landlock ABI.
    for key in ("bind", "unlink", "rename", "replace"):
        wanted[key] = {"EACCES", "EPERM"}
    wanted["tcp fixed"] = {"EACCES"}
    wanted["tcp port 0"] = {"ok"}
    # Known gap: `listen()` without `bind()` gets a random port.
    wanted["listen unbound"] = {"ok"}
    for key in ("mptcp fixed", "smc fixed", "sctp fixed"):
        wanted[key] = {"EPROTONOSUPPORT"}
    # IP_LOCAL_PORT_RANGE as one port, and TCP_ULP.
    for key in ("chosen port", "chosen port 6", "tcp ulp"):
        wanted[key] = {"ENOPROTOOPT"}
    wanted["io_uring"] = {"EPERM"}
    for key in ("cwd list", "cwd read", "cwd write", "known_hosts", "ssh config", "ssh folder",
                "browser files", "browser swap", "browser folder",
                "nss folder", "later folder", "new folder", "display link"):
        wanted[key] = {"EACCES"}
    if abi >= 9:
        wanted["beside"] = {"EACCES"}
    else:
        print(f"ACCEPTED GAP: Landlock ABI {abi} < 9 doesn't restrict connect, so 'beside' (Node "
              "reaching Electron's single-instance socket) is not checked until ABI 9 is required.",
              flush=True)
    wrong = [f"{key} is {found.get(key)!r}, not {' or '.join(sorted(value))}"
             for key, value in wanted.items() if found.get(key) not in value]
    return "; ".join(wrong) or None


problem = fence_probe()
if problem is not None:
    print(f"FAIL: under the Flatpak fence {problem}", flush=True)
    with open(os.path.join(root, "probe-stderr.log"), "rb") as log:
        sys.stdout.write("--- gateway output (last 40 lines) ---\n")
        sys.stdout.write("\n".join(log.read().decode(errors="replace").splitlines()[-40:]) + "\n")
    sys.exit(1)
with open(log_path, "wb") as log:
    gw = subprocess.Popen(
        [gateway, "run", "--parent-fd", "9", "--link-fd", "8", "--bootstrap-fd", "3",
         "--pass-fd", "4,5,6,7", "--state", gateway_state, "--node-state", node_state,
         "--", server, "--bootstrap-fd", "3"],
        stdout=log, stderr=log, preexec_fn=place_fds, pass_fds=list(wanted), env=env,
    )
for fd in staged.values():
    os.close(fd)
child.close()
print(f"gateway pid {gw.pid}", flush=True)

def check_node(killed, deadline):
    """The pid of the Node that started after `killed`, and what is wrong with it, if anything."""
    runtime, pid, telemetry, browser = os.path.join(node_state, "server-runtime.json"), None, b"", b""
    while time.monotonic() < deadline:
        if pid is None and os.path.exists(runtime):
            try:
                with open(runtime) as f:
                    found = json.load(f)["pid"]
                pid = found if found != killed else None
            except ValueError:
                pass  # Half written.
        readable = select.select([r5, r7], [], [], 0.2)[0]
        if r5 in readable:
            telemetry += os.read(r5, 65536)
        if r7 in readable:
            browser += os.read(r7, 65536)
        if pid is not None and b'"serverReady"' in telemetry and browser:
            break
    if pid is None:
        return None, "Node never wrote server-runtime.json to the desktop's data folder"
    if b'"serverReady"' not in telemetry:
        return pid, "Node never told the desktop it is ready, over the telemetry pipe"
    if not browser:
        return pid, "Node never wrote to the browser pipe"
    if os.path.lexists(os.path.join(root, "home/.f10")):
        return pid, "Node made a data folder of its own in the home directory"
    ports = tcp_listeners(pid)
    if ports:
        return pid, f"Node listens on TCP {ports}; it must listen on its Unix socket only"
    return pid, None


result, reason, next_id, first_id, buffered, killed = 1, "timed out", 1, 1, b"", None
start = time.monotonic()
next_request = start + 2
try:
    while time.monotonic() - start < seconds:
        if gw.poll() is not None:
            reason = f"the gateway exited ({gw.returncode})"
            break
        if time.monotonic() >= next_request:
            body = json.dumps({"op": "bootstrap", "label": "smoke", "id": next_id}).encode()
            parent.sendall(struct.pack(">I", len(body)) + body)
            next_id += 1
            next_request = time.monotonic() + 3
        if not select.select([parent], [], [], 0.5)[0]:
            continue
        chunk = parent.recv(65536)
        if not chunk:
            reason = "the gateway closed the parent socket"
            break
        buffered += chunk
        while len(buffered) >= 4:
            (length,) = struct.unpack(">I", buffered[:4])
            if len(buffered) < 4 + length:
                break
            message = json.loads(buffered[4 : 4 + length])
            buffered = buffered[4 + length :]
            if "link" in message:
                message["link"] = "<redacted>"
            print(f"{time.monotonic() - start:.1f}s gateway: {json.dumps(message)[:300]}", flush=True)
            if message.get("ev") == "status" and "node_crash_loop" in message.get("warnings", []):
                reason = "Node keeps crashing (node_crash_loop)"
                raise StopIteration
            # Not one that the killed Node had still made.
            if message.get("link") is not None and message["id"] >= first_id:
                pid, reason = check_node(killed, start + seconds)
                if reason is not None:
                    raise StopIteration
                if killed is None:
                    print(f"killing Node (pid {pid})", flush=True)
                    os.kill(pid, signal.SIGKILL)
                    killed, first_id, reason = pid, next_id, "timed out after Node was killed"
                    continue
                result, reason = 0, "Node, and the one after it was killed, answered with a pairing link"
                raise StopIteration
except StopIteration:
    pass
finally:
    if gw.poll() is None:
        gw.terminate()
        try:
            gw.wait(15)
        except subprocess.TimeoutExpired:
            gw.kill()
            gw.wait()

print(("ok: " if result == 0 else "FAIL: ") + reason, flush=True)
if result != 0:
    with open(log_path, "rb") as log:
        sys.stdout.write("--- gateway and Node output (last 60 lines) ---\n")
        sys.stdout.write("\n".join(log.read().decode(errors="replace").splitlines()[-60:]) + "\n")
sys.exit(result)
