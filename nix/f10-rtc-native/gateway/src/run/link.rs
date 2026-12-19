//! The gateway ↔ Node link on fd 8 (design §5.2).

/// The link protocol versions this gateway speaks, as `[min, max]`.
pub const PROTOCOL: [u32; 2] = [1, 1];
