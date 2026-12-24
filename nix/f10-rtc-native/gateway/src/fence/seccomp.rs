//! The Flatpak profile's seccomp filter: no socket that gets around Landlock's port-0-only bind,
//! and no option that names the port.
//!
//! Landlock's bind rules see plain TCP and UDP sockets only. MPTCP and SMC sockets bind any port
//! and still accept plain TCP clients, and SCTP isn't covered at all, so `socket()` is an
//! allowlist for IPv4 and IPv6: TCP, UDP, ping and raw (which needs a capability Node hasn't).
//! A refusal is `EPROTONOSUPPORT`, what a kernel without that protocol says, so callers that
//! prefer MPTCP (Go's listeners) fall back to TCP. Other families pass here: the ones that listen
//! on a network (RxRPC, RDS, TIPC, vsock, ...) are refused by Flatpak's own filter.
//!
//! Two options are refused with `ENOPROTOOPT`: `IP_LOCAL_PORT_RANGE` narrows what `bind(0)` picks
//! from to one port (IPv6 sockets take it at the IPv4 level too), and `TCP_ULP` can turn a TCP
//! socket into an SMC one before Linux 7.0. The latter also turns off kernel TLS, for which
//! TLS libraries fall back to their own.
//!
//! The other ways to the same socket: x32 and 32-bit syscalls (a 64-bit process can make those
//! with `int 0x80`), `socketcall`, whose arguments a filter can't read, and io_uring, which
//! creates sockets without a syscall. Its setup is refused as `kernel.io_uring_disabled` does;
//! libuv then uses epoll and threads.
//!
//! What is left to Node: a port the kernel picks from `net.ipv4.ip_local_port_range`, through
//! `bind(0)` or a bare `listen()`. Repeating that until a wanted port in the range comes up works,
//! so only ports outside the range are safe from it.

use std::io;

use libc::sock_filter;

#[cfg(target_arch = "x86_64")]
mod abi {
    /// `AUDIT_ARCH_X86_64`; x32 shares it and sets [`X32_BIT`] in the number.
    pub const NATIVE: u32 = 0xc000_003e;
    /// `AUDIT_ARCH_I386`.
    pub const COMPAT: u32 = 0x4000_0003;
    pub const X32_BIT: u32 = 0x4000_0000;
    pub const COMPAT_SOCKET: u32 = 359;
    /// x32 has a number of its own for it.
    pub const X32_SETSOCKOPT: u32 = 541;
    pub const COMPAT_SETSOCKOPT: u32 = 366;
}
#[cfg(target_arch = "aarch64")]
mod abi {
    /// `AUDIT_ARCH_AARCH64`.
    pub const NATIVE: u32 = 0xc000_00b7;
    /// `AUDIT_ARCH_ARM`.
    pub const COMPAT: u32 = 0x4000_0028;
    pub const X32_BIT: u32 = 0;
    pub const COMPAT_SOCKET: u32 = 281;
    pub const X32_SETSOCKOPT: u32 = super::SETSOCKOPT;
    pub const COMPAT_SETSOCKOPT: u32 = 294;
}

const SOCKET: u32 = libc::SYS_socket as u32;
const SETSOCKOPT: u32 = libc::SYS_setsockopt as u32;
/// One number on every architecture.
const IO_URING_SETUP: u32 = 425;
/// i386 only; 32-bit Arm's EABI leaves the number unused.
const COMPAT_SOCKETCALL: u32 = 102;
const SOCKETCALL_SOCKET: u32 = 1;
const SOCKETCALL_SETSOCKOPT: u32 = 14;
const IP_LOCAL_PORT_RANGE: u32 = 51;
const TCP_ULP: u32 = 31;
const AF_SMC: u32 = 43;
const SOCK_TYPE_MASK: u32 = 0xf;

// Offsets in `struct seccomp_data`. Arguments are 64-bit; the kernel uses the low half of these.
const NR: u32 = 0;
const ARCH: u32 = 4;
const fn arg(n: u32) -> u32 {
    16 + 8 * n
}

const fn load(offset: u32) -> sock_filter {
    stmt(libc::BPF_LD | libc::BPF_W | libc::BPF_ABS, offset)
}
const fn and(mask: u32) -> sock_filter {
    stmt(libc::BPF_ALU | libc::BPF_AND | libc::BPF_K, mask)
}
const fn ret(action: u32) -> sock_filter {
    stmt(libc::BPF_RET | libc::BPF_K, action)
}
const fn stmt(code: u32, k: u32) -> sock_filter {
    sock_filter {
        code: code as u16,
        jt: 0,
        jf: 0,
        k,
    }
}
/// The instruction at `at`: to `yes` when the loaded word is `k`, else to `no` (both absolute).
const fn is(at: usize, k: u32, yes: usize, no: usize) -> sock_filter {
    sock_filter {
        code: (libc::BPF_JMP | libc::BPF_JEQ | libc::BPF_K) as u16,
        jt: (yes - at - 1) as u8,
        jf: (no - at - 1) as u8,
        k,
    }
}

const COMPAT: usize = 9;
const ARGS: usize = 17;
const INET: usize = 21;
const STREAM: usize = 26;
const DGRAM: usize = 29;
const OPTION: usize = 34;
const ALLOW: usize = 41;
const REFUSE: usize = 42;
const NO_OPTION: usize = 43;
const NO_URING: usize = 44;
const KILL: usize = 45;

static FILTER: [sock_filter; 46] = [
    load(ARCH),
    is(1, abi::COMPAT, COMPAT, 2),
    is(2, abi::NATIVE, 3, KILL),
    load(NR),
    and(!abi::X32_BIT),
    is(5, IO_URING_SETUP, NO_URING, 6),
    is(6, SOCKET, ARGS, 7),
    is(7, SETSOCKOPT, OPTION, 8),
    is(8, abi::X32_SETSOCKOPT, OPTION, ALLOW),
    // COMPAT
    load(NR),
    is(10, IO_URING_SETUP, NO_URING, 11),
    is(11, abi::COMPAT_SOCKET, ARGS, 12),
    is(12, abi::COMPAT_SETSOCKOPT, OPTION, 13),
    is(13, COMPAT_SOCKETCALL, 14, ALLOW),
    load(arg(0)),
    is(15, SOCKETCALL_SOCKET, REFUSE, 16),
    is(16, SOCKETCALL_SETSOCKOPT, NO_OPTION, ALLOW),
    // ARGS: socket(family, type, protocol)
    load(arg(0)),
    is(18, libc::AF_INET as u32, INET, 19),
    is(19, libc::AF_INET6 as u32, INET, 20),
    is(20, AF_SMC, REFUSE, ALLOW),
    // INET: SOCK_SEQPACKET with protocol 0 is SCTP.
    load(arg(1)),
    and(SOCK_TYPE_MASK),
    is(23, libc::SOCK_STREAM as u32, STREAM, 24),
    is(24, libc::SOCK_DGRAM as u32, DGRAM, 25),
    is(25, libc::SOCK_RAW as u32, ALLOW, REFUSE),
    // STREAM
    load(arg(2)),
    is(27, 0, ALLOW, 28),
    is(28, libc::IPPROTO_TCP as u32, ALLOW, REFUSE),
    // DGRAM
    load(arg(2)),
    is(30, 0, ALLOW, 31),
    is(31, libc::IPPROTO_UDP as u32, ALLOW, 32),
    is(32, libc::IPPROTO_ICMP as u32, ALLOW, 33),
    is(33, libc::IPPROTO_ICMPV6 as u32, ALLOW, REFUSE),
    // OPTION: setsockopt(fd, level, name, ...)
    load(arg(1)),
    is(35, libc::IPPROTO_IP as u32, 36, 38),
    load(arg(2)),
    is(37, IP_LOCAL_PORT_RANGE, NO_OPTION, ALLOW),
    is(38, libc::IPPROTO_TCP as u32, 39, ALLOW),
    load(arg(2)),
    is(40, TCP_ULP, NO_OPTION, ALLOW),
    ret(libc::SECCOMP_RET_ALLOW),
    ret(libc::SECCOMP_RET_ERRNO | libc::EPROTONOSUPPORT as u32),
    ret(libc::SECCOMP_RET_ERRNO | libc::ENOPROTOOPT as u32),
    ret(libc::SECCOMP_RET_ERRNO | libc::EPERM as u32),
    ret(libc::SECCOMP_RET_KILL_PROCESS),
];

/// In the child, after no_new_privs: the filter, for this thread and everything it runs. Raw
/// syscall on a static program, no allocation.
pub fn install() -> io::Result<()> {
    let program = libc::sock_fprog {
        len: FILTER.len() as libc::c_ushort,
        filter: FILTER.as_ptr().cast_mut(),
    };
    // SAFETY: a valid program the kernel copies and never writes.
    if unsafe {
        libc::syscall(
            libc::SYS_seccomp,
            libc::SECCOMP_SET_MODE_FILTER,
            0,
            &program,
        )
    } != 0
    {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const EPROTO: u32 = libc::SECCOMP_RET_ERRNO | libc::EPROTONOSUPPORT as u32;
    const NO_SUCH_OPTION: u32 = libc::SECCOMP_RET_ERRNO | libc::ENOPROTOOPT as u32;
    const NOT_PERMITTED: u32 = libc::SECCOMP_RET_ERRNO | libc::EPERM as u32;
    const PASS: u32 = libc::SECCOMP_RET_ALLOW;

    /// Runs [`FILTER`] as the kernel does: covers the architectures and protocols this host lacks.
    fn verdict(arch: u32, nr: u32, args: [u64; 3]) -> u32 {
        let word = |offset: u32| match offset {
            NR => nr,
            ARCH => arch,
            _ => args[(offset as usize - 16) / 8] as u32,
        };
        let (mut at, mut acc) = (0, 0);
        loop {
            let i = &FILTER[at];
            at += 1;
            match u32::from(i.code) {
                c if c == libc::BPF_LD | libc::BPF_W | libc::BPF_ABS => acc = word(i.k),
                c if c == libc::BPF_ALU | libc::BPF_AND | libc::BPF_K => acc &= i.k,
                c if c == libc::BPF_RET | libc::BPF_K => return i.k,
                _ => at += usize::from(if acc == i.k { i.jt } else { i.jf }),
            }
        }
    }

    #[test]
    fn only_tcp_udp_ping_and_raw_internet_sockets_on_every_abi() {
        let mut abis = vec![(abi::NATIVE, SOCKET), (abi::COMPAT, abi::COMPAT_SOCKET)];
        if abi::X32_BIT != 0 {
            abis.push((abi::NATIVE, SOCKET | abi::X32_BIT));
        }
        let flags = (libc::SOCK_CLOEXEC | libc::SOCK_NONBLOCK) as u64;
        // What the kernel ignores must not hide a protocol from the filter.
        let high = 0xdead_beef_0000_0000;
        for (arch, nr) in abis {
            for family in [libc::AF_INET as u64, libc::AF_INET6 as u64] {
                let socket =
                    |kind, protocol| verdict(arch, nr, [family | high, kind | flags, protocol]);
                for (kind, protocol) in [(1, 0), (1, 6), (2, 0), (2, 17), (2, 1), (2, 58), (3, 1)] {
                    assert_eq!(socket(kind, protocol), PASS, "{kind} {protocol}");
                }
                // MPTCP, SMC, SCTP (its protocol, then its type alone), UDP-Lite, DCCP.
                for (kind, protocol) in [
                    (1, 262),
                    (1, 262 | high),
                    (1, 256),
                    (1, 132),
                    (5, 132),
                    (5, 0),
                    (2, 136),
                    (6, 33),
                ] {
                    assert_eq!(socket(kind, protocol), EPROTO, "{kind} {protocol}");
                }
            }
            assert_eq!(verdict(arch, nr, [AF_SMC.into(), 1, 0]), EPROTO);
            // Unix and netlink.
            assert_eq!(verdict(arch, nr, [1, 1, 0]), PASS);
            assert_eq!(verdict(arch, nr, [16, 3, 16]), PASS);
            assert_eq!(verdict(arch, IO_URING_SETUP, [8, 0, 0]), NOT_PERMITTED);
        }
        assert_eq!(verdict(abi::COMPAT, COMPAT_SOCKETCALL, [1, 0, 0]), EPROTO);
        assert_eq!(
            verdict(abi::COMPAT, COMPAT_SOCKETCALL, [14, 0, 0]),
            NO_SUCH_OPTION
        );
        assert_eq!(verdict(abi::COMPAT, COMPAT_SOCKETCALL, [2, 0, 0]), PASS);
        assert_eq!(
            verdict(0, SOCKET, [2, 1, 0]),
            libc::SECCOMP_RET_KILL_PROCESS
        );
    }

    #[test]
    fn no_option_that_names_a_port_or_swaps_the_protocol_on_any_abi() {
        let high = 0xdead_beef_0000_0000;
        for (arch, nr) in [
            (abi::NATIVE, SETSOCKOPT),
            (abi::NATIVE, abi::X32_SETSOCKOPT | abi::X32_BIT),
            (abi::COMPAT, abi::COMPAT_SETSOCKOPT),
        ] {
            let option = |level, name| verdict(arch, nr, [9, level, name]);
            for (level, name) in [(0, 51), (6, 31)] {
                assert_eq!(option(level, name), NO_SUCH_OPTION);
                assert_eq!(option(level | high, name | high), NO_SUCH_OPTION);
            }
            // IP_TOS, TCP_NODELAY, SO_REUSEADDR, and the same numbers at other levels
            // (41, 51 is IPV6_RECVHOPLIMIT).
            for (level, name) in [(0, 1), (6, 1), (1, 2), (41, 51), (1, 31), (0, 31), (6, 51)] {
                assert_eq!(option(level, name), PASS, "{level} {name}");
            }
        }
    }
}
