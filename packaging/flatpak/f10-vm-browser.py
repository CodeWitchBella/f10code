"""Runs the browser of one VM's servers in Flatpak sandboxes of its own, for the desktop's main
process (apps/desktop/src/preview/VmPreviewBrowsers.ts). Why it is built so:
docs/internals/05_remote.md.

    start <folder> <chrome> <chrome args>    in the app's sandbox
      hold     in a sandbox with the session bus, for zypak, and no network
        browse in one below it, without a bus: Chrome, which runs its own processes sandboxed

`folder` holds main's `proxy` socket. Chrome's pipes are fds 3 and 4. Prints `ready` once Chrome's
processes are sandboxed. Everything ends when stdin closes, and with the process that holds it."""

import array
import asyncio
import contextlib
import ctypes
import errno
import functools
import os
import resource
import signal
import socket
import struct
import subprocess
import sys
import threading
import time

LAUNCHER = os.path.abspath(__file__)
PROXY_PORT = 1080  # As VmPreviewBrowsers.ts tells Chrome.
MEMORY_BYTES = 2 * 1024**3
MAX_PROCESSES = 256
MAX_TASKS = 2048  # Threads too.
MAX_FILES, MAX_FILES_OF_ONE = 8192, 2048
NICENESS = 5
LEAST_FREE_MEMORY = 0.05
POLL_SECONDS = 0.1
# How often it looks at open files, and for how long of a poll.
FILES_EVERY_SECONDS, FILES_SECONDS = 1, 0.02
START_SECONDS = 20
EXIT_MEMORY, EXIT_SANDBOX = 3, 4
PR_SET_PDEATHSIG, PR_SET_DUMPABLE, PR_SET_SECCOMP, PR_SET_NO_NEW_PRIVS = 1, 4, 22, 38
SYS_LANDLOCK_CREATE_RULESET, SYS_LANDLOCK_RESTRICT_SELF = 444, 446
LANDLOCK_SCOPES = 3  # Abstract sockets and signals, from ABI 6.
AUDIT_ARCH, SYS_SETPRIORITY, *SYS_ABOUT_A_PID = {
    # sched_setparam, sched_setscheduler, sched_setaffinity, prlimit64 and sched_setattr.
    "x86_64": (0xC000003E, 141, 142, 144, 203, 302, 314),
    "aarch64": (0xC00000B7, 140, 118, 119, 122, 261, 274),
}[os.uname().machine]
libc = ctypes.CDLL(None, use_errno=True)


def end(code, reason):
    """Whoever reads the reason may be gone, or have stopped reading."""
    signal.alarm(1)
    try:
        os.write(2, f"f10-vm-browser: {reason}\n".encode())
    finally:
        os._exit(code)


ending = threading.Lock()


def end_all(code, reason):
    """bubblewrap would wait for what is left, which needn't end by itself."""
    # Never released: what else ends because of it isn't the reason.
    ending.acquire()
    with contextlib.suppress(OSError):
        os.kill(-1, signal.SIGKILL)
    end(code, reason)


def sandbox(*flags):
    # The folder that the app was started from needn't exist in there. No --clear-env: Flatpak
    # 1.16 then forgets where its installation and the session bus are, and 1.18 passes all variables on
    # just because of it. See forget_environment.
    return ["/usr/bin/flatpak-spawn", "--watch-bus", "--sandbox", "--no-network",
            "--directory=/", "--forward-fd=3", "--forward-fd=4", *flags,
            "/usr/bin/python3", "-I", LAUNCHER]


def forget_environment():
    """The user's variables, which may hold secrets, get this far. After an exec /proc has only what is
    kept, and Landlock hides the processes that still have the others from the browser."""
    kept = {name: os.environ[name] for name in ("DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR")
            if name in os.environ} | {"PATH": "/app/bin:/usr/bin", "LANG": "C.UTF-8"}
    if dict(os.environ) != kept:
        os.execve("/usr/bin/python3", ["python3", "-I", LAUNCHER, *sys.argv[1:]], kept)


def start(folder, chrome, args):
    command = sandbox("--sandbox-flag=allow-dbus", f"--sandbox-expose-path={folder}",
                      f"--sandbox-expose-path-ro={chrome}")
    os.execv(command[0], [*command, "hold", folder, chrome, *args])


def forward_messages(browser, bus, close_the_others):
    """What zypak says, up to its one Spawn, which is over before the browser has a page. The portal
    would also open links on the user's desktop, and start sandboxes with a network."""
    received, fds = b"", array.array("i")
    greeted = False
    while True:
        data, control, _, _ = browser.recvmsg(65536, socket.CMSG_SPACE(253 * 4))
        for level, kind, passed in control:
            if (level, kind) == (socket.SOL_SOCKET, socket.SCM_RIGHTS):
                fds.frombytes(passed[: len(passed) - len(passed) % 4])
        if not data:
            return bus.shutdown(socket.SHUT_WR)
        received += data
        if not greeted:
            lines, begin, rest = received.partition(b"BEGIN\r\n")
            bus.sendall(lines + begin)
            greeted, received = bool(begin), rest
        while greeted and len(received) >= 16:
            order = "little" if received[:1] == b"l" else "big"
            body, _, fields = (int.from_bytes(received[at : at + 4], order) for at in (4, 8, 12))
            size = 16 + (fields + 7) // 8 * 8 + body
            if len(received) < size:
                break
            message, received = received[:size], received[size:]
            spawn = b"\x05\x00\x00\x00Spawn\x00" in message[: size - body]
            if spawn:
                close_the_others()
            rights = [(socket.SOL_SOCKET, socket.SCM_RIGHTS, fds)] if spawn else []
            sent = bus.sendmsg([message], rights)
            bus.sendall(message[sent:])
            if spawn:
                for fd in fds:
                    os.close(fd)
                while browser.recv(65536):
                    pass
                return


def relay_bus():
    """zypak opens two connections, and nothing of the browser gets a third. In a process of its own,
    since the browser may slow down its later threads (filter_calls)."""
    listener = socket.socket(socket.AF_UNIX)
    listener.bind("bus")
    listener.listen(2)
    if os.fork():
        return listener.close()
    for fd in (0, 1, 3, 4):
        os.close(fd)
    address = os.environ["DBUS_SESSION_BUS_ADDRESS"].removeprefix("unix:path=").split(",")[0]
    links = []
    spawned, changing = threading.Event(), threading.Lock()

    def answer(bus, browser):
        while data := bus.recv(65536):
            browser.sendall(data)

    def close_all_but(bus):
        with changing:
            spawned.set()
            for link in links:
                if bus not in link:
                    for end in link:
                        with contextlib.suppress(OSError):
                            end.shutdown(socket.SHUT_RDWR)

    for _ in range(2):
        browser, _ = listener.accept()
        with changing:
            if spawned.is_set():
                break
            bus = socket.socket(socket.AF_UNIX)
            bus.connect(address)
            links.append((browser, bus))
        forward = (browser, bus, functools.partial(close_all_but, bus))
        for target, ends in ((forward_messages, forward), (answer, (bus, browser))):
            threading.Thread(target=target, args=ends).start()
    listener.close()
    for thread in threading.enumerate():
        if thread is not threading.current_thread():
            thread.join()
    os._exit(0)


def processes():
    pids = [name for name in os.listdir("/proc") if name.isdigit()]
    if len(pids) > MAX_PROCESSES:
        end_all(EXIT_MEMORY, f"the browser has {len(pids)} processes")
    for pid in pids:
        try:
            with open(f"/proc/{pid}/status") as file:
                fields = (line.partition(":") for line in file)
                yield int(pid), {key: value for key, _, value in fields}
        except (FileNotFoundError, ProcessLookupError):
            pass


def is_zygote(pid):
    try:
        with open(f"/proc/{pid}/cmdline") as file:
            return "--type=zygote" in file.read().replace("\0", " ").split(" ")
    except OSError:
        return False


def network_of(pid):
    try:
        return os.readlink(f"/proc/{pid}/ns/net")
    except OSError:
        return None


def memory_folders(pid):
    """The browser's folders that are memory, which no process shows."""
    with open(f"/proc/{pid}/mountinfo") as file:
        mounts = [line.split(" - ") for line in file]
    root = os.open(f"/proc/{pid}/root", os.O_PATH)
    places = [mount.split()[4] for mount, source in mounts if source.startswith("tmpfs ")]
    return [os.open("." + place, os.O_PATH | os.O_DIRECTORY, dir_fd=root)
            for place in places if place in ("/", "/dev")]


class UnnamedFiles:
    """Memory in files without a folder, by inode, since several processes hold one. A look takes
    longer the more files a page opens, so each call goes on with the last one's for a moment."""

    def __init__(self):
        self.last, self.sum, self.look, self.due = 0, 0, None, 0

    def bytes(self, pids):
        now = time.monotonic()
        if self.look is None and now >= self.due:
            self.sum, self.look, self.due = 0, self.walk(pids), now + FILES_EVERY_SECONDS
        while self.look and time.monotonic() < now + FILES_SECONDS:
            if next(self.look, self) is self:
                self.last, self.look = self.sum, None
        return max(self.last, self.sum)

    def walk(self, pids):
        seen, count = set(), 0
        for pid in pids:
            with contextlib.suppress(OSError):
                for name in os.listdir(f"/proc/{pid}/fd"):
                    count += 1
                    if count > MAX_FILES:
                        end_all(EXIT_MEMORY, f"the browser has over {MAX_FILES} open files")
                    with contextlib.suppress(OSError):
                        path = f"/proc/{pid}/fd/{name}"
                        if os.readlink(path).startswith("/memfd:"):
                            found = os.stat(path)
                            if (found.st_dev, found.st_ino) not in seen:
                                seen.add((found.st_dev, found.st_ino))
                                self.sum += found.st_blocks * 512
                    yield


def free_memory():
    with open("/proc/meminfo") as file:
        fields = {line.split(":")[0]: int(line.split()[1]) for line in file}
    return fields["MemAvailable"] / fields["MemTotal"]


def limit(pid):
    """What `pid` and all it starts can't undo. Few files and tasks also keep the watcher quick, and so
    does its precedence over them."""
    for what, most in ((resource.RLIMIT_DATA, MEMORY_BYTES), (resource.RLIMIT_CORE, 0),
                       (resource.RLIMIT_NOFILE, MAX_FILES_OF_ONE), (resource.RLIMIT_NPROC, MAX_TASKS)):
        resource.prlimit(pid, what, (most, most))
    os.setpriority(os.PRIO_PROCESS, pid, NICENESS)


def watch(inside):
    folders = memory_folders(inside)
    networks = {network_of("self"), network_of(inside)}
    if None in networks or len(networks) != 2 or not folders:
        end_all(EXIT_SANDBOX, "the browser's sandbox is not its own")
    files = UnnamedFiles()
    ready, limited, deadline = False, set(), time.monotonic() + START_SECONDS
    while True:
        found = list(processes())
        used = sum(int(status.get(key, "0").split()[0]) * 1024 for _, status in found
                   for key in ("RssAnon", "RssShmem", "VmSwap"))
        used += files.bytes([pid for pid, _ in found])
        for folder in folders:
            space = os.fstatvfs(folder)
            used += (space.f_blocks - space.f_bfree) * space.f_frsize
        if used > MEMORY_BYTES:
            end_all(EXIT_MEMORY, f"the browser used {used >> 20} MB")
        # Memory held in a way that isn't counted above.
        if free_memory() < LEAST_FREE_MEMORY:
            end_all(EXIT_MEMORY, "this computer is out of memory")
        if not ready:
            if time.monotonic() > deadline:
                end_all(EXIT_SANDBOX, "Chrome's own sandbox didn't start")
            # The sandbox that zypak asked the portal for, and Chrome's own within it. Its first process is
            # bubblewrap's own, which starts nothing more and runs before Chrome's, with Chrome's
            # arguments in its own. Ubuntu's AppArmor refuses to have it limited. Any process may show
            # the network: Chrome's zygote hides its own moments after it starts.
            inner = {pid: status["NSpid"].split()[1] for pid, status in found
                     if len(status["NSpid"].split()) == 2}
            boxed = {pid for pid, pid_inside in inner.items() if pid_inside != "1"}
            alone = any(network_of(pid) not in {None, *networks} for pid in inner)
            if alone and any(map(is_zygote, boxed)):
                new = boxed - limited
                for pid in new:
                    # AppArmor also refuses it for the second process until that one runs Chrome's.
                    with contextlib.suppress(ProcessLookupError, PermissionError):
                        limit(pid)
                        limited.add(pid)
                # One of them may have started another before it was limited, or was refused.
                if new:
                    continue
                ready = True
                print("ready", flush=True)
        time.sleep(POLL_SECONDS)


def hold(*arguments):
    try:
        run_browser(*arguments)
    except Exception as error:
        end_all(1, f"the browser can't be watched: {error!r}")


def run_browser(folder, chrome, args):
    """Has the bus, and all of the browser's processes below it, which end with this one."""
    # The browser shares its pid namespace, where /proc/<pid>/root would lead back to the bus.
    libc.prctl(PR_SET_DUMPABLE, 0, 0, 0, 0)
    os.chdir(folder)
    relay_bus()
    # Chrome checks the pids of its zygotes, which the portal puts below this sandbox's.
    command = sandbox("--share-pids", f"--sandbox-expose-path-ro={folder}",
                      f"--sandbox-expose-path-ro={chrome}")
    started = threading.Event()

    def until_browser_ends():
        started.wait()
        end_all(1, f"the browser ended ({browser.wait()})")

    def until_let_go():
        with contextlib.suppress(OSError):
            while os.read(0, 4096):
                pass
        end_all(0, "the desktop let go")

    # All threads that this process ever has, from before the browser (filter_calls).
    for target in (until_browser_ends, until_let_go):
        threading.Thread(target=target, daemon=True).start()
    browser = subprocess.Popen([*command, "browse", folder, chrome, *args], pass_fds=(3, 4),
                               stdin=subprocess.DEVNULL, stdout=subprocess.PIPE)
    started.set()
    os.close(3)
    os.close(4)
    # It says its pid before it runs anything else.
    said = browser.stdout.readline()
    if not said:
        end_all(EXIT_SANDBOX, "the browser's sandbox didn't start")
    watch(int(said))


def forward_connections():
    async def pipe(reader, writer):
        try:
            while data := await reader.read(65536):
                writer.write(data)
                await writer.drain()
        except OSError:
            pass
        finally:
            writer.close()

    async def serve(reader, writer):
        try:
            proxy_reader, proxy_writer = await asyncio.open_unix_connection("proxy")
        except OSError:
            return writer.close()
        await asyncio.gather(pipe(reader, proxy_writer), pipe(proxy_reader, writer))

    async def listen():
        server = await asyncio.start_server(serve, "127.0.0.1", PROXY_PORT)
        os.write(listening[1], b"x")
        await server.serve_forever()

    listening = os.pipe()
    if os.fork() == 0:
        libc.prctl(PR_SET_PDEATHSIG, signal.SIGKILL, 0, 0, 0)
        os.close(3)
        os.close(4)
        asyncio.run(listen())
    os.close(listening[1])
    if not os.read(listening[0], 1):
        end(EXIT_SANDBOX, "nothing forwards the browser's connections")
    os.close(listening[0])


def filter_calls():
    """Landlock lets a process slow down or starve any other of the same user, by a thread's id too. The
    browser may do so only to itself and to what started after it, which leaves out the holder."""
    LOAD, EQUAL, AT_LEAST, RETURN = 0x20, 0x15, 0x35, 0x06
    ALLOW, REFUSE = 0x7FFF0000, 0x50000 | errno.EPERM
    NUMBER, ARCH, FIRST, SECOND = 0, 4, 16, 24  # In seccomp_data, of little-endian machines.
    X32 = 0x40000000
    checks = [(LOAD, ARCH), (EQUAL, AUDIT_ARCH, None, "refuse"),
              (LOAD, NUMBER), (AT_LEAST, X32, "refuse", None),
              (EQUAL, SYS_SETPRIORITY, "priority", None),
              *((EQUAL, number, "first", None) for number in SYS_ABOUT_A_PID),
              (RETURN, ALLOW),
              "priority", (LOAD, FIRST), (EQUAL, os.PRIO_PROCESS, None, "refuse"),
              (LOAD, SECOND), (EQUAL, 0, "allow", None), (AT_LEAST, os.getpid(), "allow", "refuse"),
              "first", (LOAD, FIRST), (EQUAL, 0, "allow", None), (AT_LEAST, os.getpid(), "allow", "refuse"),
              "allow", (RETURN, ALLOW), "refuse", (RETURN, REFUSE)]
    places, lines = {}, []
    for check in checks:
        if isinstance(check, str):
            places[check] = len(lines)
        else:
            lines.append(check)
    code = b""
    for at, (kind, value, *jumps) in enumerate(lines):
        yes, no = (places[to] - at - 1 if to else 0 for to in jumps or (None, None))
        code += struct.pack("HBBI", kind, yes, no, value)
    program = struct.pack("HxxxxxxP", len(lines),
                          ctypes.cast(ctypes.c_char_p(code), ctypes.c_void_p).value)
    return libc.prctl(PR_SET_SECCOMP, 2, program, 0, 0)


def leave_the_rest_alone():
    """With Landlock nothing here can signal the holder, nor look into it through /proc."""
    scoped = (ctypes.c_uint64 * 3)(0, 0, LANDLOCK_SCOPES)
    ruleset = libc.syscall(SYS_LANDLOCK_CREATE_RULESET, scoped, ctypes.sizeof(scoped), 0)
    if (ruleset < 0 or libc.prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0)
            or libc.syscall(SYS_LANDLOCK_RESTRICT_SELF, ruleset, 0) or filter_calls()):
        end(EXIT_SANDBOX, "this kernel's Landlock or seccomp is too old")
    os.close(ruleset)


def browse(folder, chrome, args):
    networks = [name for _, name in socket.if_nameindex()]
    if os.path.exists("/run/flatpak/bus") or networks != ["lo"]:
        end(EXIT_SANDBOX, "Flatpak gave the browser a bus or a network")
    print(os.getpid(), flush=True)
    os.chdir(folder)
    leave_the_rest_alone()
    limit(0)
    with open("/proc/self/oom_score_adj", "w") as file:
        file.write("1000")
    forward_connections()
    home = "/tmp/browser"
    os.mkdir(home, 0o700)
    environment = {
        "PATH": "/app/bin:/usr/bin", "LANG": "C.UTF-8",
        "HOME": home, "TMPDIR": home, "XDG_CONFIG_HOME": home,
        "DBUS_SESSION_BUS_ADDRESS": "unix:path=bus",
        # The one folder besides /app that zypak shows Chrome's sandboxed processes. It takes only
        # one named WidevineCdm.
        "ZYPAK_EXPOSE_WIDEVINE_PATH": chrome,
    }
    os.execve("/app/bin/zypak-wrapper",
              ["zypak-wrapper", f"{chrome}/chrome-headless-shell", *args,
               f"--user-data-dir={home}/profile"], environment)


if __name__ == "__main__":
    if sys.argv[1] != "start":
        forget_environment()
    {"start": start, "hold": hold, "browse": browse}[sys.argv[1]](*sys.argv[2:4], sys.argv[4:])
