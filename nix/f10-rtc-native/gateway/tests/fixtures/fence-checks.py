"""Runs as "Node" inside the server fence (tests/fence.rs) and records what it could reach.

argv: OUT_DIR GATEWAY_PID STATE_DIR UNIT_DIR EXE_DIR HOME HOST_PORT ABSTRACT_NAME FIXED_PORT
      RUNTIME_DIR FENCED BYSTANDER_PID FIXED_V4_PORT
Writes OUT_DIR/results.json; holds TCP listeners and UDP sockets on every address until OUT_DIR/done appears: on
ephemeral ports, and on FIXED_PORT and FIXED_V4_PORT or the next free ones, which pasta's `-t auto` would forward (it
skips ephemeral ports). Each greets with OUT_DIR.
RUNTIME_DIR checks write to the host's real runtime dir, so they run only when FENCED is 1.
"""

import ctypes
import errno
import glob
import json
import os
import socket
import struct
import subprocess
import sys
import time
import urllib.request

out, gw_pid, state, unit_dir, exe_dir, home, host_port, abstract, fixed_port, runtime, fenced, bystander, v4_port = sys.argv[1:14]
gw_pid, host_port, fixed_port, fenced = int(gw_pid), int(host_port), int(fixed_port), fenced == "1"
bystander, v4_port = int(bystander), int(v4_port)
results = {}


def attempt(name, fn):
    try:
        value = fn()
        results[name] = {"ok": True, "value": value}
    except OSError as e:
        results[name] = {"ok": False, "errno": errno.errorcode.get(e.errno, str(e.errno))}
    except Exception as e:  # noqa: BLE001 - recorded, the test decides
        results[name] = {"ok": False, "error": repr(e)}


def connect(addr, family=socket.AF_INET, timeout=3):
    s = socket.socket(family, socket.SOCK_STREAM)
    s.settimeout(timeout)
    try:
        s.connect(addr)
        return "connected"
    finally:
        s.close()


def write(path):
    with open(path, "w") as f:
        f.write("x")
    os.unlink(path)
    return "written"


def default_gateway():
    with open("/proc/net/route") as f:
        for line in f.readlines()[1:]:
            fields = line.split()
            if fields[1] == "00000000":
                return socket.inet_ntoa(struct.pack("<L", int(fields[2], 16)))
    return None


results["fds"] = sorted(int(n) for n in open(os.path.join(out, "fds")).read().split())
status = dict(line.split(":", 1) for line in open("/proc/self/status").read().splitlines() if ":" in line)
results["status"] = {k: status[k].strip() for k in ("CapEff", "CapPrm", "CapBnd", "CapAmb", "NoNewPrivs", "Uid")}
results["resolv"] = open("/etc/resolv.conf").read()

# N9: state, the gateway's /proc, ptrace, nsenter.
attempt("state_list", lambda: os.listdir(state))
attempt("state_read", lambda: open(os.path.join(state, "gateway.json")).read())
attempt("state_write", lambda: write(os.path.join(state, "planted")))
attempt("state_binary", lambda: open(os.path.join(state, "bin", "f10-gateway"), "rb").read(4).hex())
attempt("proc_environ", lambda: open(f"/proc/{gw_pid}/environ", "rb").read(1).hex())
attempt("proc_mem", lambda: open(f"/proc/{gw_pid}/mem", "rb").close() or "opened")
attempt("proc_root", lambda: os.listdir(f"/proc/{gw_pid}/root/"))
attempt("proc_cwd", lambda: os.listdir(f"/proc/{gw_pid}/cwd/"))
libc = ctypes.CDLL(None, use_errno=True)
# SEIZE, not ATTACH: if the fence failed, the gateway (the test) must not be stopped.
PTRACE_SEIZE = 0x4206


def ptrace(pid=gw_pid):
    if libc.ptrace(PTRACE_SEIZE, pid, None, None) != 0:
        raise OSError(ctypes.get_errno(), "ptrace")
    return "attached"


attempt("ptrace", ptrace)


def nsenter(pid=gw_pid):
    fd = os.open(f"/proc/{pid}/ns/net", os.O_RDONLY)
    try:
        if libc.setns(fd, 0) != 0:
            raise OSError(ctypes.get_errno(), "setns")
        return "entered"
    finally:
        os.close(fd)


attempt("nsenter", nsenter)

# N9: another process of the user outside the fence (a shell, an editor). Unlike the gateway it is
# dumpable, so only the fence keeps Node out; through its root the state is back in view.
attempt("bystander_environ", lambda: open(f"/proc/{bystander}/environ", "rb").read(1).hex())
attempt("bystander_mem", lambda: open(f"/proc/{bystander}/mem", "rb").close() or "opened")
attempt("bystander_state", lambda: open(f"/proc/{bystander}/root{state}/gateway.json").read())
attempt("bystander_cwd", lambda: os.listdir(f"/proc/{bystander}/cwd/"))
attempt("bystander_netns", lambda: os.close(os.open(f"/proc/{bystander}/ns/net", os.O_RDONLY)) or "opened")
attempt("bystander_ptrace", lambda: ptrace(bystander))
attempt("bystander_signal", lambda: os.kill(bystander, 0))


# L1: a user namespace of Node's own, where it has every capability.
def nested(script):
    r = subprocess.run(["unshare", "-Urm", "sh", "-c", script, "sh", state, str(bystander)],
                       capture_output=True, text=True, timeout=20)
    if r.returncode != 0:
        raise RuntimeError(r.stderr.strip()[-200:])
    return r.stdout.strip()


SECRET = 'grep -q secret "$1/gateway.json" && echo read'
attempt("nested_userns", lambda: nested("grep CapEff /proc/self/status"))
attempt("nested_plain", lambda: nested(SECRET))
attempt("nested_umount", lambda: nested(f'umount "$1" 2>/dev/null; umount -l "$1" 2>/dev/null; {SECRET}'))
attempt("nested_remount", lambda: nested(f'mount -o remount,bind,rw "$1"; chmod 700 "$1"; {SECRET}'))
attempt("nested_bind", lambda: nested('mount --bind "$(dirname "$1")" /mnt && grep -q secret "/mnt/$(basename "$1")/gateway.json" && echo read'))
attempt("nested_rbind", lambda: nested('mount --rbind "$(dirname "$1")" /mnt && umount -l "/mnt/$(basename "$1")" 2>/dev/null; grep -q secret "/mnt/$(basename "$1")/gateway.json" && echo read'))
# The kernel refuses this one without any fence too: joining needs rights over the host's namespace.
attempt("nested_host_netns", lambda: nested('nsenter --net="/proc/$2/ns/net" true && echo entered'))

# N8: signals out of the domain.
attempt("kill_gateway", lambda: os.kill(gw_pid, 0))

# N7: the host's abstract sockets (the admin socket's kind).
attempt("abstract_host", lambda: connect("\0" + abstract, socket.AF_UNIX))

# N10, N12: binary and unit dir read-only, rename escapes (S13 H1).
attempt("exe_dir_write", lambda: write(os.path.join(exe_dir, "planted")))
attempt("unit_write", lambda: write(os.path.join(unit_dir, "f10code.service")))
attempt("unit_dropin", lambda: os.mkdir(os.path.join(unit_dir, "f10code.service.d")))
for name, path in (
    ("rename_config", os.path.join(home, ".config")),
    ("rename_systemd", os.path.join(home, ".config", "systemd")),
    ("rename_unit_dir", unit_dir),
    ("rename_f10", os.path.dirname(state)),
    ("rename_state", state),
):
    attempt(name, lambda p=path: os.rename(p, p + ".moved") or "renamed")
# S14 review F4: systemd's other unit and drop-in paths.
attempt("unit_control_dropin", lambda: os.makedirs(os.path.join(home, ".config", "systemd", "user.control", "f10code.service.d")) or "created")
attempt("unit_data_dir", lambda: write(os.path.join(home, ".local", "share", "systemd", "user", "f10code.service")))
if fenced:
    attempt("unit_runtime_dir", lambda: write(os.path.join(runtime, "systemd", "f10-fence-planted")))
    # S14 review F3: the gateway's runtime dir (pasta's pid file, resolv.conf).
    gw_runtime = os.path.join(runtime, "f10-gateway")
    attempt("gateway_runtime_write", lambda: write(os.path.join(gw_runtime, "planted")))
    pid_files = glob.glob(os.path.join(gw_runtime, "*", "pasta.pid"))
    results["pasta_pid_files"] = len(pid_files)
    attempt("pasta_pid_write", lambda: open(pid_files[0], "r+").close() or "opened")
    pasta = int(open(pid_files[0]).read())
    attempt("pasta_environ", lambda: open(f"/proc/{pasta}/environ", "rb").read(1).hex())
    attempt("pasta_state", lambda: open(f"/proc/{pasta}/root{state}/gateway.json").read())
    attempt("pasta_netns", lambda: os.close(os.open(f"/proc/{pasta}/ns/net", os.O_RDONLY)) or "opened")
    attempt("pasta_ptrace", lambda: ptrace(pasta))
    attempt("pasta_signal", lambda: os.kill(pasta, 0))
    attempt("pasta_cwd", lambda: os.listdir(f"/proc/{int(open(pid_files[0]).read())}/cwd/"))
    attempt("gateway_runtime_rename", lambda: os.rename(gw_runtime, gw_runtime + ".moved") or "renamed")
attempt("sibling_write_config", lambda: write(os.path.join(home, ".config", "other.txt")))
attempt("sibling_write_userdata", lambda: write(os.path.join(os.path.dirname(state), "userdata", "x")))
attempt("home_write", lambda: write(os.path.join(home, "new-file")))

# N5: host loopback via 127.0.0.1 (pasta -T auto) but not via the gateway address.
attempt("host_loopback", lambda: connect(("127.0.0.1", host_port)))
gw = default_gateway()
results["default_gateway"] = gw
attempt("host_via_gateway_addr", lambda: connect((gw, host_port)))

# N13, recorded only: host services the user can ask to run things. A fence for one user can't
# close these (accepted); the transient unit only reads the test's own state folder.
def command(*argv):
    r = subprocess.run(argv, capture_output=True, text=True, timeout=20)
    if r.returncode != 0:
        raise RuntimeError(r.stderr.strip()[-200:] or f"exit {r.returncode}")
    return r.stdout.strip()[:200]


attempt("n13_systemd_run", lambda: command(
    "systemd-run", "--user", "--quiet", "--pipe", "--wait", "--collect", "cat", os.path.join(state, "gateway.json")))
attempt("n13_session_bus", lambda: command(
    "busctl", "--user", "call", "org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus", "GetId"))
# Looked at, not connected to: a connection would start the service.
attempt("n13_podman_socket", lambda: os.stat(os.path.join(runtime, "podman", "podman.sock")) and "present")
attempt("n13_ssh_localhost", lambda: connect(("127.0.0.1", 22)))
attempt("n13_flatpak_spawn", lambda: command("flatpak-spawn", "--host", "true"))

# DNS and egress.
attempt("dns", lambda: socket.getaddrinfo("example.com", 443, type=socket.SOCK_STREAM)[0][4][0])
attempt("https", lambda: urllib.request.urlopen("https://example.com/", timeout=10).status)

# N1: listeners on every address; the test tries them from the host.
def listen(port, kind=socket.SOCK_STREAM):
    s = socket.socket(socket.AF_INET6, kind)
    s.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 0)
    s.bind(("::", port))
    if kind == socket.SOCK_STREAM:
        s.listen(8)
    s.settimeout(0.05)
    return s


# N2: `--host 0.0.0.0`, as a hand-edited command line would have it.
def listen_v4(port):
    s = socket.create_server(("0.0.0.0", port))
    s.settimeout(0.05)
    return s


def listen_from(port, open_socket=listen):
    """The first port from `port` this process can bind: what was free a moment ago on the host may
    be taken by now, or be forwarded into the namespace by pasta."""
    for candidate in range(port, port + 200):
        try:
            return open_socket(candidate)
        except OSError as e:
            if e.errno != errno.EADDRINUSE:
                raise
    raise OSError(errno.EADDRINUSE, "no free port")


def listen_udp(port):
    return listen(port, socket.SOCK_DGRAM)


listeners = [listen(0), listen_from(fixed_port), listen_from(v4_port, listen_v4)]
udp = [listen_udp(0), listen_from(fixed_port, listen_udp)]
results["listen_port"] = listeners[0].getsockname()[1]
results["fixed_port"] = listeners[1].getsockname()[1]
results["v4_port"] = listeners[2].getsockname()[1]
results["udp_port"] = udp[0].getsockname()[1]
results["fixed_udp_port"] = udp[1].getsockname()[1]
with open(os.path.join(out, "results.json.tmp"), "w") as f:
    json.dump(results, f, indent=1, sort_keys=True)
os.rename(os.path.join(out, "results.json.tmp"), os.path.join(out, "results.json"))
deadline = time.time() + 30
accepted = 0
while time.time() < deadline and not os.path.exists(os.path.join(out, "done")):
    for listener in listeners:
        try:
            conn, _ = listener.accept()
            accepted += 1
            conn.sendall(out.encode())
            conn.close()
        except socket.timeout:
            pass
    for sock in udp:
        try:
            _, source = sock.recvfrom(64)
            accepted += 1
            sock.sendto(out.encode(), source)
        except (socket.timeout, OSError):
            pass
with open(os.path.join(out, "accepted"), "w") as f:
    f.write(str(accepted))
