//! Wire format shared with `packages/vm-firecracker/src/guestAgent.ts`: a kind byte, a big-endian
//! u32 payload length, then the payload. Bump `PROTOCOL_VERSION` on any change the host must know.

use std::io::{self, Read, Write};

pub const PROTOCOL_VERSION: &str = "3";
pub const MAX_PAYLOAD: usize = 1 << 20;

// Host to guest.
pub const OPEN: u8 = 1;
pub const STDIN: u8 = 2;
pub const STDIN_END: u8 = 3;
pub const RESIZE: u8 = 4;
pub const SIGNAL: u8 = 5;
/// Carries the host's time in milliseconds since 1970, a big-endian u64; see `clock.rs`.
pub const PING: u8 = 6;
/// Carries a detachable session on a new connection: `{session, stdout, stderr}`, the output
/// bytes the host already has of each stream.
pub const ATTACH: u8 = 7;
/// Ends a detachable session, as a dropped connection ends any other.
pub const END: u8 = 8;
/// Reboots the guest cleanly, which ends Firecracker.
pub const SHUTDOWN: u8 = 9;

// Guest to host.
pub const STARTED: u8 = 0x81;
pub const STDOUT: u8 = 0x82;
pub const STDERR: u8 = 0x83;
pub const EXIT: u8 = 0x84;
pub const ERROR: u8 = 0x85;
pub const PONG: u8 = 0x86;
/// Answers an attach with the stdin bytes the session received (a big-endian u64), so the host
/// resends the rest; then the output the host missed follows.
pub const ATTACHED: u8 = 0x87;

pub struct Frame {
    pub kind: u8,
    pub payload: Vec<u8>,
}

/// `Ok(None)` on a clean end of stream before a header.
pub fn read_frame(reader: &mut impl Read) -> io::Result<Option<Frame>> {
    let mut header = [0u8; 5];
    let mut filled = 0;
    while filled < header.len() {
        match reader.read(&mut header[filled..]) {
            Ok(0) if filled == 0 => return Ok(None),
            Ok(0) => return Err(io::ErrorKind::UnexpectedEof.into()),
            Ok(n) => filled += n,
            Err(error) if error.kind() == io::ErrorKind::Interrupted => {}
            Err(error) => return Err(error),
        }
    }
    let length = u32::from_be_bytes([header[1], header[2], header[3], header[4]]) as usize;
    if length > MAX_PAYLOAD {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "frame too large",
        ));
    }
    let mut payload = vec![0u8; length];
    reader.read_exact(&mut payload)?;
    Ok(Some(Frame {
        kind: header[0],
        payload,
    }))
}

pub fn write_frame(writer: &mut impl Write, kind: u8, payload: &[u8]) -> io::Result<()> {
    let mut buffer = Vec::with_capacity(5 + payload.len());
    buffer.push(kind);
    buffer.extend_from_slice(&(payload.len() as u32).to_be_bytes());
    buffer.extend_from_slice(payload);
    writer.write_all(&buffer)?;
    writer.flush()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trips_frames() {
        let mut wire = Vec::new();
        write_frame(&mut wire, STDOUT, b"hello").unwrap();
        write_frame(&mut wire, EXIT, &[]).unwrap();
        let mut reader = wire.as_slice();
        let first = read_frame(&mut reader).unwrap().unwrap();
        assert_eq!(
            (first.kind, first.payload.as_slice()),
            (STDOUT, &b"hello"[..])
        );
        let second = read_frame(&mut reader).unwrap().unwrap();
        assert_eq!((second.kind, second.payload.len()), (EXIT, 0));
        assert!(read_frame(&mut reader).unwrap().is_none());
    }

    #[test]
    fn rejects_truncated_and_oversized_frames() {
        let mut truncated: &[u8] = &[STDOUT, 0, 0];
        assert!(read_frame(&mut truncated).is_err());
        let mut oversized: &[u8] = &[STDOUT, 0xff, 0xff, 0xff, 0xff];
        assert!(read_frame(&mut oversized).is_err());
    }
}
