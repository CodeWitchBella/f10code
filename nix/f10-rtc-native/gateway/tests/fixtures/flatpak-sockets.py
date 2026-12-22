"""Runs under the Flatpak profile's socket rules (tests/fence.rs) and prints, as JSON, "ok" or the
errno for each way to a listening internet socket. argv: a free fixed port.
"""

import ctypes
import errno
import json
import mmap
import platform
import socket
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
    # push rbx; mov eax, 359 (i386 socket); mov ebx, edi; mov ecx, esi; int 0x80; pop rbx; ret
    code = mmap.mmap(-1, 4096, prot=mmap.PROT_READ | mmap.PROT_WRITE | mmap.PROT_EXEC)
    code.write(bytes.fromhex("53b86701000089fb89f1cd805bc3"))
    entry = ctypes.addressof(ctypes.c_char.from_buffer(code))
    i386_socket = ctypes.CFUNCTYPE(ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int)(entry)
    fd = i386_socket(socket.AF_INET, socket.SOCK_STREAM, MPTCP)
    results["mptcp_i386"] = "ok" if fd >= 0 else name(-fd)

print(json.dumps(results))
