//! Steps the guest's clock to the host's as soon as a restore resumes the guest. The clock stood
//! still while hibernated, and phc2sys (`t3-clock.service`) takes about half a second to step it,
//! after the host's first commands have run. Firecracker's VMClock device wakes a `poll` on
//! /dev/vmclock0 at each restore, and /dev/ptp_kvm reads the host's clock through KVM.
//!
//! KVM offers that device only while the host's own clocksource is the TSC, which it often isn't on a
//! host that is a VM itself. The time in the host's ping, the first thing it sends after a boot or
//! restore, then sets the clock.

use std::fs::File;
use std::io;
use std::os::fd::AsRawFd;
use std::os::unix::fs::FileExt;
use std::thread;
use std::time::Duration;

const VMCLOCK: &str = "/dev/vmclock0";
// A udev rule names it, after the agent may have started; it is there by any restore.
const PTP_KVM: &str = "/dev/ptp_kvm";

/// Without the device (an older Firecracker, or a host test) only phc2sys and the host's pings
/// keep the clock right.
pub fn spawn_restore_watch() {
    let Ok(vmclock) = File::open(VMCLOCK) else {
        return;
    };
    thread::spawn(move || {
        if let Err(error) = watch(vmclock) {
            eprintln!("t3-vm-agent: clock: {error}");
        }
    });
}

fn watch(vmclock: File) -> io::Result<()> {
    let mut page = [0u8; 256];
    loop {
        // A read marks the device's state seen, so the next poll waits for it to change. One past
        // the device's page marks nothing, so each starts at 0.
        let _ = vmclock.read_at(&mut page, 0)?;
        let mut target = libc::pollfd {
            fd: vmclock.as_raw_fd(),
            events: libc::POLLIN,
            revents: 0,
        };
        // SAFETY: poll reads and writes one pollfd we own.
        if unsafe { libc::poll(&mut target, 1, -1) } < 0 {
            let error = io::Error::last_os_error();
            if error.kind() == io::ErrorKind::Interrupted {
                continue;
            }
            return Err(error);
        }
        // The driver hangs up when the device sends no notifications.
        if target.revents & libc::POLLIN == 0 {
            return Err(io::Error::other(
                "the VMClock device sends no restore notifications",
            ));
        }
        if let Err(error) = step_to_host() {
            eprintln!("t3-vm-agent: clock: could not step to the host's: {error}");
        }
    }
}

/// Before the ping is answered, so the host's first command sees the right time.
pub fn follow_ping(host_millis: u64) {
    if step_to_host().is_ok() {
        return;
    }
    let host = Duration::from_millis(host_millis);
    let now = libc::timespec {
        tv_sec: host.as_secs() as libc::time_t,
        tv_nsec: host.subsec_nanos() as libc::c_long,
    };
    // SAFETY: clock_settime reads one timespec we own.
    if unsafe { libc::clock_settime(libc::CLOCK_REALTIME, &now) } < 0 {
        let error = io::Error::last_os_error();
        eprintln!("t3-vm-agent: clock: could not set it to the host's time: {error}");
    }
}

fn step_to_host() -> io::Result<()> {
    let ptp = File::open(PTP_KVM)?;
    // FD_TO_CLOCKID from the kernel's posix-timers.h: a dynamic clock named by its descriptor.
    let clock = ((!ptp.as_raw_fd()) << 3) | 3;
    // SAFETY: clock_gettime and clock_settime read and write one timespec we own.
    unsafe {
        let mut now: libc::timespec = std::mem::zeroed();
        if libc::clock_gettime(clock, &mut now) < 0
            || libc::clock_settime(libc::CLOCK_REALTIME, &now) < 0
        {
            return Err(io::Error::last_os_error());
        }
    }
    Ok(())
}
