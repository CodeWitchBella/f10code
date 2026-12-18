// f10-rtc-peer answers WebRTC offers for the F10 Code server and relays each peer's two data channels
// over stdin/stdout. The server keeps every secret, signature, cap and SDP filter; this process sees
// only offer SDP and application bytes after DTLS.
//
// Frame (both directions): u32 BE n | u8 type | u32 BE peer | u8 channel | payload, where
// n = 6 + len(payload) and n <= 6 + 256 KiB. Peer 0 is the process itself; the server picks every
// other peer id. Channel 0 is the peer as a whole; channel 1 is the browser's "rpc" channel and 2
// its "http" channel. HELLO, CONFIG, OFFER, ANSWER and ERROR name channel 0; CLOSE and CLOSED name
// 0 or a channel; every other type names a channel.
//
// Sidecar -> server:
//
//	HELLO    0  peer 0, u32 protocol version. Always the first frame.
//	ANSWER   2  answer SDP once ICE gathering completes, or with the candidates gathered so far
//	            once the latest CONFIG's stunTimeoutMs plus answerSlack has passed (no trickle).
//	ERROR    9  u8 code (errRejectedOffer, errAnswer). Ends the peer.
//	OPEN    10  the channel is open. Always precedes the channel's first MSG.
//	MSG_STR 11  a text message (UTF-8 bytes); MSG_BIN 12 a binary one. At most 256 KiB.
//	DRAINED 13  u64 cumulative bytes sent from the channel's buffer. Never decreases.
//	CLOSED  14  u8 reason (closedChannel, closedFailed, closedByServer). On channel 0 it ends the
//	            peer and both channels; on a channel it ends only that channel.
//
// Server -> sidecar:
//
//	CONFIG   7  peer 0, JSON {"iceServers":[{"urls":["stun:host:port"]}],"stunTimeoutMs":1200}.
//	            The environment's ICE servers (stun: only; no credentials) and how long a STUN
//	            binding may take, 1-5000 ms. Sent after HELLO and again when the settings change;
//	            each applies to OFFERs read after it, live peers keep theirs. Before the first,
//	            peers get no ICE servers. Unknown fields, another scheme or a URL Pion can't parse
//	            are malformed.
//	OFFER    1  u8 flags | offer SDP. Flag offerNoMDNS turns off mDNS, which is otherwise
//	            query-only (resolves the browser's .local candidates, never announces any).
//	            Other flags must be 0, and the peer must not be live. Answered by ANSWER, or ERROR.
//	SEND_STR 3  text to send (UTF-8); SEND_BIN 4 binary. Ignored unless the channel is open.
//	CLOSE    5  close the peer (channel 0) or one channel; CLOSED follows unless it already ended.
//	SET_LOW  6  u32 buffered-amount-low threshold for the channel (default 256 KiB).
//
// Every OFFER ends with exactly one ERROR or CLOSED on channel 0, after which no frame names that
// peer; a channel gets at most one CLOSED, and no frame names it after that. The server's
// bufferedAmount (per channel) is bytes it sent minus the latest DRAINED, so bytes still in the
// pipe count as buffered. DRAINED follows any SEND that leaves the buffer at or below the threshold
// and every crossing to it, so below the threshold it may lag by up to the threshold until the
// next SEND. The browser's channels are adopted by label, once each. A channel with another label,
// one whose label was already adopted (or that the server closed before the browser opened it),
// and an unordered or lossy "http" are closed without a frame; an unordered or lossy "rpc" ends
// the peer with CLOSED closedChannel. A message over 256 KiB from the
// browser ends its channel with CLOSED closedChannel, except one over SCTP's 1 MiB receive buffer:
// it never completes, so the peer stalls, with bounded memory, until the server closes it. A
// malformed frame from the server (including an OFFER or CONFIG it may not send), or EOF on
// stdin, ends every peer with CLOSED closedByServer and exits.
package main

import (
	"bufio"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"os"

	"golang.org/x/sys/unix"
)

const protocolVersion = 3

const maxPayload = 256 * 1024

const (
	tHello   = 0
	tOffer   = 1
	tAnswer  = 2
	tSendStr = 3
	tSendBin = 4
	tClose   = 5
	tSetLow  = 6
	tConfig  = 7
	tError   = 9
	tOpen    = 10
	tMsgStr  = 11
	tMsgBin  = 12
	tDrained = 13
	tClosed  = 14
)

const offerNoMDNS = 1

const (
	chanPeer = 0
	chanRPC  = 1
	chanHTTP = 2
)

// Labels of the channels a peer adopts, by channel id.
var channelLabels = map[string]byte{"rpc": chanRPC, "http": chanHTTP}

const (
	errRejectedOffer = 1
	errAnswer        = 2
)

const (
	closedChannel  = 1 // the channel closed, or the browser closed the connection
	closedFailed   = 2 // ICE or DTLS failed, including a fingerprint that doesn't match
	closedByServer = 3
)

type frame struct {
	t       byte
	peer    uint32
	ch      byte
	payload []byte
}

const headerSize = 10

var errFrame = errors.New("malformed frame")

func readFrame(r io.Reader) (frame, error) {
	var h [headerSize]byte
	if _, err := io.ReadFull(r, h[:]); err != nil {
		return frame{}, err
	}
	n := binary.BigEndian.Uint32(h[0:])
	if n < headerSize-4 || n > headerSize-4+maxPayload {
		return frame{}, errFrame
	}
	f := frame{t: h[4], peer: binary.BigEndian.Uint32(h[5:]), ch: h[9], payload: make([]byte, n-(headerSize-4))}
	if _, err := io.ReadFull(r, f.payload); err != nil {
		return frame{}, errFrame
	}
	return f, nil
}

func appendFrame(b []byte, t byte, peer uint32, ch byte, payload []byte) []byte {
	b = binary.BigEndian.AppendUint32(b, uint32(headerSize-4+len(payload)))
	b = append(b, t)
	b = binary.BigEndian.AppendUint32(b, peer)
	b = append(b, ch)
	return append(b, payload...)
}

// Frames go out on a private copy of fd 1, and fd 1 then points at /dev/null, so nothing a library
// prints to stdout can corrupt the stream.
func protocolOutput() (*os.File, error) {
	fd, err := unix.FcntlInt(1, unix.F_DUPFD_CLOEXEC, 3)
	if err != nil {
		return nil, err
	}
	null, err := unix.Open("/dev/null", unix.O_WRONLY|unix.O_CLOEXEC, 0)
	if err != nil {
		return nil, err
	}
	if err := unix.Dup3(null, 1, 0); err != nil {
		return nil, err
	}
	unix.Close(null)
	return os.NewFile(uintptr(fd), "protocol"), nil
}

func main() {
	if err := unix.Prctl(unix.PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0); err != nil {
		fmt.Fprintln(os.Stderr, "f10-rtc-peer: no_new_privs:", err)
		os.Exit(1)
	}
	loopback := false
	for _, arg := range os.Args[1:] {
		switch arg {
		case "--test-loopback":
			loopback = true
		case "--version":
			fmt.Fprintln(os.Stderr, "f10-rtc-peer protocol", protocolVersion)
			os.Exit(0)
		default:
			fmt.Fprintln(os.Stderr, "f10-rtc-peer: unknown argument", arg)
			os.Exit(2)
		}
	}
	out, err := protocolOutput()
	if err != nil {
		fmt.Fprintln(os.Stderr, "f10-rtc-peer: stdout:", err)
		os.Exit(1)
	}
	err = run(bufio.NewReaderSize(os.Stdin, 64*1024), out, options{loopback: loopback})
	if err != nil && !errors.Is(err, io.EOF) {
		fmt.Fprintln(os.Stderr, "f10-rtc-peer:", err)
		os.Exit(1)
	}
}
