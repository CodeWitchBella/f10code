"""Runs under the Flatpak profile's socket rules (tests/fence.rs) and prints, as JSON, "ok" or the
errno for each way to a listening internet socket. argv: a free fixed port.
"""

import ctypes
import errno
import json
import mmap
import platform
import socket
import struct
import sys

port = int(sys.argv[1])
libc = ctypes.CDLL(None, use_errno=True)
MPTCP, SMC, SCTP = 262, 256, 132
results = {}


def name(number):
    return errno.errorcode.get(number, str(number))


def attempt(key, fn):
    try:
        fn()
        results[key] = "ok"
    except OSError as e:
        results[key] = name(e.errno)


def serve(kind, protocol, at, family=socket.AF_INET):
    """Binds, listens and is reached by a plain TCP client."""
    with socket.socket(family, kind, protocol) as s:
        s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        s.bind(("localhost", at))
        s.listen(1)
        socket.create_connection(s.getsockname()[:2], 2).close()


def listen_unbound():
    with socket.socket() as s:
        s.listen(1)
        assert s.getsockname()[1] != 0


def udp(at):
    with socket.socket(type=socket.SOCK_DGRAM) as s:
        s.bind(("127.0.0.1", at))


attempt("tcp_fixed", lambda: serve(socket.SOCK_STREAM, 0, port))
attempt("tcp_port_0", lambda: serve(socket.SOCK_STREAM, 0, 0))
attempt("tcp6_port_0", lambda: serve(socket.SOCK_STREAM, socket.IPPROTO_TCP, 0, socket.AF_INET6))
attempt("udp_port_0", lambda: udp(0))
attempt("listen_unbound", listen_unbound)
attempt("mptcp_fixed", lambda: serve(socket.SOCK_STREAM, MPTCP, port))
attempt("mptcp6_fixed", lambda: serve(socket.SOCK_STREAM, MPTCP, port, socket.AF_INET6))
attempt("smc_fixed", lambda: serve(socket.SOCK_STREAM, SMC, port))
attempt("sctp", lambda: socket.socket(socket.AF_INET, socket.SOCK_STREAM, SCTP).close())
attempt("sctp_by_type", lambda: socket.socket(socket.AF_INET, socket.SOCK_SEQPACKET, 0).close())


def choose_port(family):
    """A port of our choice through `bind(0)`: IP_LOCAL_PORT_RANGE as one port."""
    with socket.socket(family) as s:
        s.bind(("localhost", 0))
        wanted = s.getsockname()[1]
    with socket.socket(family) as s:
        s.setsockopt(socket.IPPROTO_IP, 51, struct.pack("=I", wanted | wanted << 16))
        s.bind(("localhost", 0))
        assert s.getsockname()[1] == wanted, "not the wanted port"


def upper_layer():
    with socket.socket() as s:
        s.setsockopt(socket.IPPROTO_TCP, 31, b"no-such-ulp")


attempt("chosen_port", lambda: choose_port(socket.AF_INET))
attempt("chosen_port_6", lambda: choose_port(socket.AF_INET6))
attempt("tcp_ulp", upper_layer)
attempt("unix", lambda: socket.socket(socket.AF_UNIX).close())
attempt("netlink", lambda: socket.socket(socket.AF_NETLINK, socket.SOCK_RAW, 0).close())


def io_uring():
    params = ctypes.create_string_buffer(120)
    if libc.syscall(425, 1, params) < 0:
        raise OSError(ctypes.get_errno(), "io_uring_setup")


attempt("io_uring", io_uring)

if platform.machine() == "x86_64":
    ctypes.set_errno(0)
    fd = libc.syscall(41 | 0x40000000, socket.AF_INET, socket.SOCK_STREAM, MPTCP)
    results["mptcp_x32"] = "ok" if fd >= 0 else name(ctypes.get_errno())
    # The first three arguments: push rbx; mov eax, NR; mov ebx, edi; mov ecx, esi; int 0x80;
    # pop rbx; ret
    code = mmap.mmap(-1, 4096, prot=mmap.PROT_READ | mmap.PROT_WRITE | mmap.PROT_EXEC)
    entry = ctypes.addressof(ctypes.c_char.from_buffer(code))
    call = ctypes.CFUNCTYPE(ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int)(entry)

    def i386(number, *args):
        code.seek(0)
        code.write(b"\x53\xb8" + struct.pack("<I", number) + bytes.fromhex("89fb89f1cd805bc3"))
        result = call(*args)
        return "ok" if result >= 0 else name(-result)

    results["mptcp_i386"] = i386(359, socket.AF_INET, socket.SOCK_STREAM, MPTCP)
    with socket.socket() as s:
        value = struct.pack("=I", 40000 | 40000 << 16)
        ctypes.set_errno(0)
        libc.syscall(541 | 0x40000000, s.fileno(), 0, 51, value, 4)
        results["port_range_x32"] = name(ctypes.get_errno())
        # Without the filter: a bad pointer or length, as only three arguments are set.
        results["port_range_i386"] = i386(366, s.fileno(), 0, 51)

print(json.dumps(results))
