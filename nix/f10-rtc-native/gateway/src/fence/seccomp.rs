//! The Flatpak profile's seccomp filter: no socket that gets around Landlock's port-0-only bind.
//!
//! Landlock's bind rules see plain TCP and UDP sockets only. MPTCP and SMC sockets bind any port
//! and still accept plain TCP clients, and SCTP isn't covered at all, so `socket()` is an
//! allowlist for IPv4 and IPv6: TCP, UDP, ping and raw (which needs a capability Node hasn't).
//! A refusal is `EPROTONOSUPPORT`, what a kernel without that protocol says, so callers that
//! prefer MPTCP (Go's listeners) fall back to TCP.
//!
//! The other ways to the same socket: x32 and 32-bit syscalls (a 64-bit process can make those
//! with `int 0x80`), `socketcall`, whose arguments a filter can't read, and io_uring, which
//! creates sockets without a syscall. Its setup is refused as `kernel.io_uring_disabled` does;
//! libuv then uses epoll and threads.
//!
//! Known gap: `listen()` on an unbound socket still gets a random port.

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
}
#[cfg(target_arch = "aarch64")]
mod abi {
    /// `AUDIT_ARCH_AARCH64`.
    pub const NATIVE: u32 = 0xc000_00b7;
    /// `AUDIT_ARCH_ARM`.
    pub const COMPAT: u32 = 0x4000_0028;
    pub const X32_BIT: u32 = 0;
    pub const COMPAT_SOCKET: u32 = 281;
}

const SOCKET: u32 = libc::SYS_socket as u32;
/// One number on every architecture.
const IO_URING_SETUP: u32 = 425;
/// i386 only; 32-bit Arm's EABI leaves the number unused.
const COMPAT_SOCKETCALL: u32 = 102;
const SOCKETCALL_SOCKET: u32 = 1;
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

const COMPAT: usize = 7;
const ARGS: usize = 13;
const INET: usize = 17;
const STREAM: usize = 22;
const DGRAM: usize = 25;
const ALLOW: usize = 30;
const REFUSE: usize = 31;
const NO_URING: usize = 32;
const KILL: usize = 33;

static FILTER: [sock_filter; 34] = [
    load(ARCH),
    is(1, abi::COMPAT, COMPAT, 2),
    is(2, abi::NATIVE, 3, KILL),
    load(NR),
    and(!abi::X32_BIT),
    is(5, IO_URING_SETUP, NO_URING, 6),
    is(6, SOCKET, ARGS, ALLOW),
    // COMPAT
    load(NR),
    is(8, IO_URING_SETUP, NO_URING, 9),
    is(9, abi::COMPAT_SOCKET, ARGS, 10),
    is(10, COMPAT_SOCKETCALL, 11, ALLOW),
    load(arg(0)),
    is(12, SOCKETCALL_SOCKET, REFUSE, ALLOW),
    // ARGS: socket(family, type, protocol)
    load(arg(0)),
    is(14, libc::AF_INET as u32, INET, 15),
    is(15, libc::AF_INET6 as u32, INET, 16),
    is(16, AF_SMC, REFUSE, ALLOW),
    // INET: SOCK_SEQPACKET with protocol 0 is SCTP.
    load(arg(1)),
    and(SOCK_TYPE_MASK),
    is(19, libc::SOCK_STREAM as u32, STREAM, 20),
    is(20, libc::SOCK_DGRAM as u32, DGRAM, 21),
    is(21, libc::SOCK_RAW as u32, ALLOW, REFUSE),
    // STREAM
    load(arg(2)),
    is(23, 0, ALLOW, 24),
    is(24, libc::IPPROTO_TCP as u32, ALLOW, REFUSE),
    // DGRAM
    load(arg(2)),
    is(26, 0, ALLOW, 27),
    is(27, libc::IPPROTO_UDP as u32, ALLOW, 28),
    is(28, libc::IPPROTO_ICMP as u32, ALLOW, 29),
    is(29, libc::IPPROTO_ICMPV6 as u32, ALLOW, REFUSE),
    ret(libc::SECCOMP_RET_ALLOW),
    ret(libc::SECCOMP_RET_ERRNO | libc::EPROTONOSUPPORT as u32),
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
        assert_eq!(verdict(abi::COMPAT, COMPAT_SOCKETCALL, [2, 0, 0]), PASS);
        assert_eq!(
            verdict(0, SOCKET, [2, 1, 0]),
            libc::SECCOMP_RET_KILL_PROCESS
        );
    }
}
