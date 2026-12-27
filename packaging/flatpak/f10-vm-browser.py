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
import ctypes
import os
import resource
import signal
import socket
import subprocess
import sys
import threading
import time

LAUNCHER = os.path.abspath(__file__)
PROXY_PORT = 1080  # As VmPreviewBrowsers.ts tells Chrome.
MEMORY_BYTES = 2 * 1024**3
MAX_PROCESSES = 256
LEAST_FREE_MEMORY = 0.05
POLL_SECONDS = 0.1
START_SECONDS = 20
EXIT_MEMORY, EXIT_SANDBOX = 3, 4
PR_SET_PDEATHSIG, PR_SET_DUMPABLE, PR_SET_NO_NEW_PRIVS = 1, 4, 38
SYS_LANDLOCK_CREATE_RULESET, SYS_LANDLOCK_RESTRICT_SELF = 444, 446
LANDLOCK_SCOPES = 3  # Abstract sockets and signals, from ABI 6.
libc = ctypes.CDLL(None, use_errno=True)


def end(code, reason):
    print(f"f10-vm-browser: {reason}", file=sys.stderr, flush=True)
    os._exit(code)


def end_all(code, reason):
    """bubblewrap would wait for what is left, which needn't end by itself."""
    try:
        os.kill(-1, signal.SIGKILL)
    except ProcessLookupError:
        pass
    end(code, reason)


def sandbox(*flags):
    return ["/usr/bin/flatpak-spawn", "--clear-env", "--watch-bus", "--sandbox", "--no-network",
            "--forward-fd=3", "--forward-fd=4", *flags, "/usr/bin/python3", "-I", LAUNCHER]


def start(folder, chrome, args):
    command = sandbox("--sandbox-flag=allow-dbus", f"--sandbox-expose-path={folder}",
                      f"--sandbox-expose-path-ro={chrome}")
    os.execv(command[0], [*command, "hold", folder, chrome, *args])


def forward_messages(browser, bus):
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
    """zypak opens two connections, and nothing of the browser gets a third."""
    listener = socket.socket(socket.AF_UNIX)
    listener.bind("bus")
    listener.listen(2)
    address = os.environ["DBUS_SESSION_BUS_ADDRESS"].removeprefix("unix:path=").split(",")[0]

    def answer(bus, browser):
        while data := bus.recv(65536):
            browser.sendall(data)

    def accept():
        for _ in range(2):
            browser, _ = listener.accept()
            bus = socket.socket(socket.AF_UNIX)
            bus.connect(address)
            for target, ends in ((forward_messages, (browser, bus)), (answer, (bus, browser))):
                threading.Thread(target=target, args=ends, daemon=True).start()
        listener.close()

    threading.Thread(target=accept, daemon=True).start()


def processes():
    for pid in filter(str.isdigit, os.listdir("/proc")):
        try:
            with open(f"/proc/{pid}/status") as file:
                fields = (line.partition(":") for line in file)
                yield int(pid), {key: value for key, _, value in fields}
        except OSError:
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


def unnamed_files(pids):
    """Memory in files without a folder, by inode, since several processes hold one."""
    sizes = {}
    for pid in pids:
        try:
            for held in os.scandir(f"/proc/{pid}/fd"):
                if os.readlink(held.path).startswith("/memfd:"):
                    found = os.stat(held.path)
                    sizes[found.st_ino] = found.st_blocks * 512
        except OSError:
            pass
    return sum(sizes.values())


def free_memory():
    with open("/proc/meminfo") as file:
        fields = {line.split(":")[0]: int(line.split()[1]) for line in file}
    return fields["MemAvailable"] / fields["MemTotal"]


def watch(inside):
    folders = memory_folders(inside)
    networks = {network_of("self"), network_of(inside)}
    if None in networks or len(networks) != 2 or not folders:
        end_all(EXIT_SANDBOX, "the browser's sandbox is not its own")
    tick = unnamed = 0
    ready, deadline = False, time.monotonic() + START_SECONDS
    while True:
        found = list(processes())
        used = sum(int(status.get(key, "0").split()[0]) * 1024 for _, status in found
                   for key in ("RssAnon", "RssShmem", "VmSwap"))
        if tick % 10 == 0:
            unnamed = unnamed_files(pid for pid, _ in found)
        tick += 1
        used += unnamed
        for folder in folders:
            space = os.fstatvfs(folder)
            used += (space.f_blocks - space.f_bfree) * space.f_frsize
        if used > MEMORY_BYTES:
            end_all(EXIT_MEMORY, f"the browser used {used >> 20} MB")
        if len(found) > MAX_PROCESSES:
            end_all(EXIT_MEMORY, f"the browser has {len(found)} processes")
        # Memory held in a way that isn't counted above.
        if free_memory() < LEAST_FREE_MEMORY:
            end_all(EXIT_MEMORY, "this computer is out of memory")
        if not ready:
            # The sandbox that zypak asked the portal for, and Chrome's own within it.
            boxed = [pid for pid, status in found if len(status["NSpid"].split()) == 2]
            alone = [pid for pid in boxed if network_of(pid) not in {None, *networks}]
            if alone and any(map(is_zygote, boxed)):
                for pid in boxed:
                    try:
                        resource.prlimit(pid, resource.RLIMIT_DATA, (MEMORY_BYTES, MEMORY_BYTES))
                    except ProcessLookupError:
                        pass
                ready = True
                print("ready", flush=True)
            elif time.monotonic() > deadline:
                end_all(EXIT_SANDBOX, "Chrome's own sandbox didn't start")
        time.sleep(POLL_SECONDS)


def hold(folder, chrome, args):
    """Has the bus, and all of the browser's processes below it, which end with this one."""
    # The browser shares its pid namespace, where /proc/<pid>/root would lead back to the bus.
    libc.prctl(PR_SET_DUMPABLE, 0, 0, 0, 0)
    os.chdir(folder)
    relay_bus()
    # Chrome checks the pids of its zygotes, which the portal puts below this sandbox's.
    command = sandbox("--share-pids", f"--sandbox-expose-path-ro={folder}",
                      f"--sandbox-expose-path-ro={chrome}")
    browser = subprocess.Popen([*command, "browse", folder, chrome, *args], pass_fds=(3, 4),
                               stdin=subprocess.DEVNULL, stdout=subprocess.PIPE)
    os.close(3)
    os.close(4)

    def until_browser_ends():
        end_all(1, f"the browser ended ({browser.wait()})")

    def until_let_go():
        while os.read(0, 4096):
            pass
        end_all(0, "the desktop let go")

    for target in (until_browser_ends, until_let_go):
        threading.Thread(target=target, daemon=True).start()
    # It says its pid before it runs anything else.
    said = browser.stdout.readline()
    if not said:
        end_all(EXIT_SANDBOX, "the browser's sandbox didn't start")
    try:
        watch(int(said))
    except Exception as error:
        end_all(1, f"the browser can't be watched: {error!r}")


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


def leave_the_rest_alone():
    """With Landlock nothing here can signal the holder, nor look into it through /proc."""
    scoped = (ctypes.c_uint64 * 3)(0, 0, LANDLOCK_SCOPES)
    ruleset = libc.syscall(SYS_LANDLOCK_CREATE_RULESET, scoped, ctypes.sizeof(scoped), 0)
    if (ruleset < 0 or libc.prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0)
            or libc.syscall(SYS_LANDLOCK_RESTRICT_SELF, ruleset, 0)):
        end(EXIT_SANDBOX, "this kernel's Landlock is too old")
    os.close(ruleset)


def browse(folder, chrome, args):
    networks = [name for _, name in socket.if_nameindex()]
    if os.path.exists("/run/flatpak/bus") or networks != ["lo"]:
        end(EXIT_SANDBOX, "Flatpak gave the browser a bus or a network")
    print(os.getpid(), flush=True)
    os.chdir(folder)
    leave_the_rest_alone()
    resource.setrlimit(resource.RLIMIT_DATA, (MEMORY_BYTES, MEMORY_BYTES))
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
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
    {"start": start, "hold": hold, "browse": browse}[sys.argv[1]](*sys.argv[2:4], sys.argv[4:])
