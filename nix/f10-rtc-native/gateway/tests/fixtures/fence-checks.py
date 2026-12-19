"""Runs as "Node" inside the server fence (tests/fence.rs) and records what it could reach.

argv: OUT_DIR GATEWAY_PID STATE_DIR UNIT_DIR EXE_DIR HOME HOST_PORT ABSTRACT_NAME
Writes OUT_DIR/results.json; holds a 0.0.0.0 listener open until OUT_DIR/done appears.
"""

import ctypes
import errno
import json
import os
import socket
import struct
import sys
import time
import urllib.request

out, gw_pid, state, unit_dir, exe_dir, home, host_port, abstract = sys.argv[1:9]
gw_pid, host_port = int(gw_pid), int(host_port)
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
libc = ctypes.CDLL(None, use_errno=True)
# SEIZE, not ATTACH: if the fence failed, the gateway (the test) must not be stopped.
PTRACE_SEIZE = 0x4206


def ptrace():
    if libc.ptrace(PTRACE_SEIZE, gw_pid, None, None) != 0:
        raise OSError(ctypes.get_errno(), "ptrace")
    return "attached"


attempt("ptrace", ptrace)


def nsenter():
    fd = os.open(f"/proc/{gw_pid}/ns/net", os.O_RDONLY)
    try:
        if libc.setns(fd, 0) != 0:
            raise OSError(ctypes.get_errno(), "setns")
        return "entered"
    finally:
        os.close(fd)


attempt("nsenter", nsenter)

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
attempt("sibling_write_config", lambda: write(os.path.join(home, ".config", "other.txt")))
attempt("sibling_write_userdata", lambda: write(os.path.join(os.path.dirname(state), "userdata", "x")))
attempt("home_write", lambda: write(os.path.join(home, "new-file")))

# N5: host loopback via 127.0.0.1 (pasta -T auto) but not via the gateway address.
attempt("host_loopback", lambda: connect(("127.0.0.1", host_port)))
gw = default_gateway()
results["default_gateway"] = gw
attempt("host_via_gateway_addr", lambda: connect((gw, host_port)))

# DNS and egress.
attempt("dns", lambda: socket.getaddrinfo("example.com", 443, type=socket.SOCK_STREAM)[0][4][0])
attempt("https", lambda: urllib.request.urlopen("https://example.com/", timeout=10).status)

# N1: a listener on every address; the test tries it from the host.
listener = socket.socket(socket.AF_INET6, socket.SOCK_STREAM)
listener.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 0)
listener.bind(("::", 0))
listener.listen(8)
results["listen_port"] = listener.getsockname()[1]
with open(os.path.join(out, "results.json.tmp"), "w") as f:
    json.dump(results, f, indent=1, sort_keys=True)
os.rename(os.path.join(out, "results.json.tmp"), os.path.join(out, "results.json"))
listener.settimeout(0.2)
deadline = time.time() + 30
accepted = 0
while time.time() < deadline and not os.path.exists(os.path.join(out, "done")):
    try:
        conn, _ = listener.accept()
        accepted += 1
        conn.close()
    except socket.timeout:
        pass
with open(os.path.join(out, "accepted"), "w") as f:
    f.write(str(accepted))
