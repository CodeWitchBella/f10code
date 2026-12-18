//! The two channels a peer carries, and messages str0m's SCTP buffer has not taken yet.

use std::collections::VecDeque;

use str0m::channel::ChannelId;
use str0m::{Rtc, RtcError};

use super::{CHAN_HTTP, CHAN_RPC};

#[derive(Default)]
pub(crate) struct Chan {
    pub(crate) id: Option<ChannelId>,
    pub(crate) open: bool,
    pub(crate) closed: bool,
    /// Accepted by `send`, refused so far by `Channel::write` (its buffer is full).
    pub(crate) overflow: VecDeque<(bool, Vec<u8>)>,
}

#[derive(Default)]
pub(crate) struct Channels {
    pub(crate) rpc: Chan,
    pub(crate) http: Chan,
}

impl Channels {
    pub(crate) fn get(&mut self, chan: u8) -> &mut Chan {
        if chan == CHAN_RPC {
            &mut self.rpc
        } else {
            &mut self.http
        }
    }

    pub(crate) fn by_id(&self, id: ChannelId) -> Option<u8> {
        if self.rpc.id == Some(id) {
            Some(CHAN_RPC)
        } else if self.http.id == Some(id) {
            Some(CHAN_HTTP)
        } else {
            None
        }
    }

    /// Writes queued messages into str0m while it accepts them. Reports whether any was written.
    pub(crate) fn flush(&mut self, rtc: &mut Rtc) -> Result<bool, RtcError> {
        let mut wrote = false;
        for chan in [&mut self.rpc, &mut self.http] {
            let Some(id) = chan.id.filter(|_| chan.open && !chan.closed) else {
                continue;
            };
            while let Some((binary, data)) = chan.overflow.front() {
                let Some(mut channel) = rtc.channel(id) else {
                    break;
                };
                if !channel.write(*binary, data)? {
                    break;
                }
                chan.overflow.pop_front();
                wrote = true;
            }
        }
        Ok(wrote)
    }
}
