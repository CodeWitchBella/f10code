# Starts the browser of a VM's servers in the Flatpak, as the desktop's main process does
# (apps/desktop/src/preview/VmPreviewBrowsers.ts), and looks at its processes from outside: a change
# in zypak, Flatpak or the runtime must not leave a page with less of a sandbox. It fails unless the
# page loads through the proxy's socket, every renderer has its own network and pid namespaces and
# Chrome's own seccomp filter besides Flatpak's, no process has the host's network, --no-sandbox or more
# files and tasks than the launcher allows, or a variable of the user's environment, zypak's one
# connection to the bus is the only one left, and all of it ends when stdin closes, also when whoever
# started it dies with all its pipes.
# Its session bus is one of its own, with nothing on it but Flatpak's portal: CI has no session, and
# a developer's is not the smoke's to use. Run it outside the sandbox, with HOME, XDG_RUNTIME_DIR and
# FLATPAK_USER_DIR at scratch:
#   f10-flatpak-browser-smoke.py <run-dir> <app-ref> <chrome.zip> <vmBrowserArgs as JSON>
import collections, json, os, select, shutil, socket, subprocess, sys, threading, time, zipfile

SECONDS = 60
PORTAL = "/usr/libexec/flatpak-portal"
LAUNCHER = "/app/libexec/f10-vm-browser/launch.py"
PAGE = b"<title>drawn</title>"
root, app, archive, chrome_args = os.path.abspath(sys.argv[1]), sys.argv[2], sys.argv[3], json.loads(sys.argv[4])
deadline = time.monotonic() + SECONDS
started = []


def fail(reason):
    print(f"FAIL: {reason}", flush=True)
    for name in ("portal.log", "browser.log"):
        path = os.path.join(root, name)
        if os.path.exists(path):
            with open(path, errors="replace") as log:
                print(f"--- {name} (last 30 lines) ---\n" + "".join(log.readlines()[-30:]))
    stop()
    sys.exit(1)


def stop():
    for process in reversed(started):
        if process.stdin and not process.stdin.closed:
            # Its sandboxes end by themselves; without the portal parts of them would stay.
            process.stdin.close()
            time.sleep(1)
        if process.poll() is None:
            process.terminate()
            try:
                process.wait(10)
            except subprocess.TimeoutExpired:
                process.kill()


def spawn(name, command, **options):
    with open(os.path.join(root, name + ".log"), "wb") as log:
        process = subprocess.Popen(command, **{"stderr": log, **options})
    started.append(process)
    return process


def wait_for(ready, what):
    while not (found := ready()):
        if time.monotonic() > deadline:
            fail(what)
        time.sleep(0.05)
    return found


def serve_page(listener):
    """What the VM's proxy does for the one page: SOCKS5, then HTTP."""
    def answer(connection):
        with connection:
            connection.recv(300)
            connection.sendall(b"\5\0")
            connection.recv(300)
            connection.sendall(b"\5\0\0\1" + bytes(6))
            connection.recv(65536)
            connection.sendall(b"HTTP/1.1 200 OK\r\ncontent-type: text/html\r\nconnection: close\r\n"
                               b"content-length: %d\r\n\r\n" % len(PAGE) + PAGE)
    while True:
        threading.Thread(target=answer, args=(listener.accept()[0],), daemon=True).start()


def text_of(pid, name):
    try:
        with open(f"/proc/{pid}/{name}", errors="replace") as file:
            return file.read()
    except OSError:
        return ""


def namespace(pid, kind):
    try:
        return os.readlink(f"/proc/{pid}/ns/{kind}")
    except OSError:
        return None


def below(parents):
    """Every process that `parents` started, and those started."""
    children = {}
    for pid in filter(str.isdigit, os.listdir("/proc")):
        if stat := text_of(pid, "stat"):
            children.setdefault(int(stat.rpartition(")")[2].split()[1]), []).append(int(pid))
    found, left = [], list(parents)
    while left:
        for child in children.get(left.pop(), []):
            found.append(child)
            left.append(child)
    return found


def status(pid, key):
    for line in text_of(pid, "status").splitlines():
        if line.startswith(key + ":"):
            return line.split()[1:]
    return []


class Browser:
    def __init__(self, input, output):
        self.input, self.output, self.received, self.count = input, output, b"", 0
        self.crashed = False

    def call(self, method, params={}, session=None):
        self.count += 1
        message = {"id": self.count, "method": method, "params": params}
        if session:
            message["sessionId"] = session
        os.write(self.input, json.dumps(message).encode() + b"\0")
        while True:
            while b"\0" not in self.received:
                if not select.select([self.output], [], [], max(0, deadline - time.monotonic()))[0]:
                    fail(f"the browser did not answer {method}")
                data = os.read(self.output, 1 << 20)
                if not data:
                    fail(f"the browser ended at {method}")
                self.received += data
            line, _, self.received = self.received.partition(b"\0")
            answer = json.loads(line)
            self.crashed |= answer.get("method") == "Target.targetCrashed"
            if answer.get("id") == self.count:
                if "error" in answer:
                    fail(f"{method}: {answer['error']}")
                return answer["result"]


if not os.path.exists(PORTAL):
    fail(f"{PORTAL} is missing: without Flatpak's portal the app can't make a sandbox")
os.makedirs(root, exist_ok=True)
bus = os.path.join(os.environ["XDG_RUNTIME_DIR"], "bus")
with open(os.path.join(root, "bus.conf"), "w") as file:
    file.write('<!DOCTYPE busconfig PUBLIC "-//freedesktop//DTD D-Bus Bus Configuration 1.0//EN"'
               ' "http://www.freedesktop.org/standards/dbus/1.0/busconfig.dtd">'
               f"<busconfig><type>session</type><listen>unix:path={bus}</listen><auth>EXTERNAL</auth>"
               '<policy context="default"><allow send_destination="*" eavesdrop="true"/>'
               '<allow eavesdrop="true"/><allow own="*"/></policy></busconfig>')
SECRET = "F10_SMOKE_SECRET"
environment = dict(os.environ, DBUS_SESSION_BUS_ADDRESS=f"unix:path={bus}", **{SECRET: "leaked"})
spawn("bus", ["dbus-daemon", f"--config-file={root}/bus.conf", "--nofork", "--nopidfile"])
wait_for(lambda: os.path.exists(bus), "the session bus did not start")
portal = spawn("portal", [PORTAL], env=environment)

# In the app's own config folder, as in production.
private = os.path.join(os.environ["HOME"], ".var/app", app.split("/")[0], "config/f10code/smoke")
folder, chrome = os.path.join(private, "browser"), os.path.join(private, "WidevineCdm")
os.makedirs(folder, mode=0o700)
with zipfile.ZipFile(archive) as files:
    for entry in files.infolist():
        files.extract(entry, private)
        if mode := entry.external_attr >> 16 & 0o777:
            os.chmod(os.path.join(private, entry.filename), mode)
    top = files.namelist()[0].split("/")[0]
os.rename(os.path.join(private, top), chrome)
# Where a user starts the app from may be a folder that only the app itself was granted.
granted = os.path.join(root, "granted")
os.mkdir(granted)


def launch(**options):
    """The launcher as main starts it, with main's ends of Chrome's pipes."""
    # `flatpak run` passes only stdio on.
    pipes = [os.path.join(private, name) for name in ("in", "out")]
    for pipe in pipes:
        if not os.path.exists(pipe):
            os.mkfifo(pipe)
    ends = [os.open(pipe, os.O_RDWR | os.O_CLOEXEC) for pipe in pipes]
    process = spawn("browser", ["flatpak", "run", "--user", f"--filesystem={granted}", "--command=sh", app,
                                "-c", 'exec 3<"$1" 4>"$2"; shift 2; exec python3 -I "$@"', "sh", *pipes,
                                LAUNCHER, "start", folder, chrome, *chrome_args],
                    env=environment, cwd=granted, stdin=subprocess.PIPE, stdout=subprocess.PIPE, **options)
    while not select.select([process.stdout], [], [], 0.2)[0]:
        if time.monotonic() > deadline:
            fail("the browser never said it is ready")
        refuse_flags()
    if process.stdout.readline() != b"ready\n":
        fail("the browser did not start")
    return process, ends


def refuse_flags():
    commands = {pid: text_of(pid, "cmdline").replace("\0", " ") for pid in below([portal.pid])}
    if any("--no-sandbox" in command and "f10-vm-browser" not in command for command in commands.values()):
        fail("a browser process runs with --no-sandbox")
    return {pid: command for pid, command in commands.items()
            if chrome in command and "f10-vm-browser" not in command
            and len(status(pid, "NSpid")) > 1}


def bus_connections():
    """How many each process has, among them the proxy that stands between a sandbox and the bus."""
    def ask(method, *arguments):
        return subprocess.run(["dbus-send", "--session", "--print-reply", "--dest=org.freedesktop.DBus", "/",
                               f"org.freedesktop.DBus.{method}", *arguments],
                              env=environment, capture_output=True, text=True).stdout
    names = [line.split('"')[1] for line in ask("ListNames").splitlines() if '":' in line]
    return collections.Counter(
        answer.split()[-1] for name in names
        if (answer := ask("GetConnectionUnixProcessID", f"string:{name}")))


def ended(pids, why):
    global deadline
    deadline = min(deadline, time.monotonic() + 5)
    wait_for(lambda: not any(os.path.exists(f"/proc/{pid}") for pid in pids), why)
    deadline = time.monotonic() + SECONDS


listener = socket.socket(socket.AF_UNIX)
folder_fd = os.open(folder, os.O_PATH)
# A socket's own path may have only 107 bytes.
listener.bind(f"/proc/self/fd/{folder_fd}/proxy")
listener.listen(16)
threading.Thread(target=serve_page, args=(listener,), daemon=True).start()
launched, ends = launch()
browser = Browser(*ends)
browser.call("Target.setDiscoverTargets", {"discover": True})
target = browser.call("Target.createTarget", {"url": "http://localhost:5173/"})["targetId"]


def loaded():
    return any(info["targetId"] == target and info["title"] == "drawn"
               for info in browser.call("Target.getTargets")["targetInfos"])


# A page that never loads says less than what its sandbox lacks, so that is looked at first.
patience = time.monotonic() + 5
while not (drawn := loaded()) and time.monotonic() < patience:
    if browser.crashed:
        fail("the page's renderer crashed, as it does without Chrome's own seccomp filter")
    time.sleep(0.05)

chromes = refuse_flags()
renderers = [pid for pid, command in chromes.items() if "--type=renderer" in command]
mains = [pid for pid, command in chromes.items() if "--type=" not in command]
print(f"{len(chromes)} browser processes, {len(renderers)} of them renderers", flush=True)
if not renderers or not mains:
    fail("the page has no renderer process of its own")
host = {kind: namespace("self", kind) for kind in ("net", "pid", "user", "mnt")}
main = {kind: namespace(mains[0], kind) for kind in host}
for pid, command in chromes.items():
    what = command.partition("--type=")[2].split(" ")[0] or "browser"
    seccomp, filters = status(pid, "Seccomp"), status(pid, "Seccomp_filters")
    print(f"  {what}: net {namespace(pid, 'net')}, pid {namespace(pid, 'pid')}, "
          f"{' '.join(filters)} seccomp filters", flush=True)
    for kind, theirs in host.items():
        if namespace(pid, kind) in (None, theirs):
            fail(f"the {what} process is in the host's {kind} namespace")
    if seccomp != ["2"] or status(pid, "NoNewPrivs") != ["1"] or status(pid, "CapEff") != ["0" * 16]:
        fail(f"the {what} process has no seccomp filter, or may gain privileges")
    if pid in renderers:
        for kind in ("net", "pid"):
            if namespace(pid, kind) == main[kind]:
                fail(f"a renderer shares the browser's {kind} namespace")
        if int(filters[0]) < 2:
            fail("a renderer has only Flatpak's seccomp filter, not Chrome's own")
    if status(pid, "Name") == ["bwrap"]:
        continue  # The one that holds the renderers' sandbox. The launcher doesn't limit it.
    limits = {line[:26].strip(): line.split()[-2] for line in text_of(pid, "limits").splitlines()}
    for kind in ("Max open files", "Max processes"):
        if not limits[kind].isdigit() or int(limits[kind]) > 4096:
            fail(f"the {what} process has a hard limit of {limits[kind]} for {kind!r}")

# What a page that took the browser over could look into: Chrome, and the launcher's part beside it.
beside = [pid for pid in below([portal.pid])
          if text_of(pid, "cmdline").split("\0")[1:5] == ["-I", LAUNCHER, "browse", folder]]
if not beside:
    fail("the launcher's part beside the browser was not found")
if not all(text_of(pid, "environ") for pid in beside):
    fail("the environment of the launcher's part beside the browser can't be read")
# Chrome's sandboxed processes hide theirs, from each other too.
if any(SECRET in text_of(pid, "environ") for pid in (*chromes, *beside)):
    fail("a process beside the page has the user's environment")

# zypak's place on the bus, once the browser runs.
taken = socket.socket(socket.AF_UNIX)
try:
    taken.connect(f"/proc/self/fd/{folder_fd}/bus")
    fail("the browser could still reach the session bus")
except ConnectionRefusedError:
    pass
# Of the outer sandbox: its flatpak-spawn's, and the one that zypak asked for a sandbox with.
connections = max(bus_connections().values())
if connections != 2:
    fail(f"a sandbox has {connections} connections to the session bus, not 2")
if not drawn:
    fail("the page did not load through the proxy's socket")

launched.stdin.close()
# Its pipes stay open: a page that took the browser over would not end with them.
ended(chromes, "the browser went on without the desktop")

# All that its starter had dies at once, so the launcher can tell nobody why it ends.
os.unlink(os.path.join(folder, "bus"))
launched, ends = launch(stderr=subprocess.PIPE)
everything = below([launched.pid, portal.pid])
for end in (*ends, launched.stdout, launched.stderr, launched.stdin):
    os.close(end) if isinstance(end, int) else end.close()
ended(everything, "the browser or its app went on after the desktop died")
stop()
shutil.rmtree(private)
print("The browser of a VM's servers is sandboxed", flush=True)
