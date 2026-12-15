// f10-rtc-peer answers WebRTC offers for the F10 Code server and relays one data channel per peer
// over stdin/stdout. The server keeps every secret, signature, cap and SDP filter; this process sees
// only offer SDP and application bytes after DTLS.
//
// Frame (both directions): u32 BE n | u8 type | u32 BE peer | payload, where n = 5 + len(payload)
// and n <= 5 + 256 KiB. Peer 0 is the process itself; the server picks every other peer id.
//
// Sidecar -> server:
//
//	HELLO    0  peer 0, u32 protocol version. Always the first frame.
//	ANSWER   2  answer SDP, ICE gathering complete (no trickle).
//	ERROR    9  u8 code (errRejectedOffer, errAnswer). Ends the peer.
//	OPEN    10  the channel is open. Always precedes the peer's first MSG.
//	MSG_STR 11  a text message (UTF-8 bytes); MSG_BIN 12 a binary one. At most 256 KiB.
//	DRAINED 13  u64 cumulative bytes sent from the channel's buffer. Never decreases.
//	CLOSED  14  u8 reason (closedChannel, closedFailed, closedByServer). Ends the peer.
//
// Server -> sidecar:
//
//	OFFER    1  u8 flags | offer SDP. Flag offerNoMDNS turns off mDNS, which is otherwise
//	            query-only (resolves the browser's .local candidates, never announces any).
//	            Other flags must be 0, and the peer must not be live. Answered by ANSWER, or ERROR.
//	SEND_STR 3  text to send (UTF-8); SEND_BIN 4 binary. Ignored before OPEN and after the end.
//	CLOSE    5  close the peer; CLOSED follows unless the peer already ended.
//	SET_LOW  6  u32 buffered-amount-low threshold (default 256 KiB).
//
// Every OFFER ends with exactly one ERROR or CLOSED, after which no frame names that peer. The
// server's bufferedAmount is bytes it sent minus the latest DRAINED, so bytes still in the pipe
// count as buffered. DRAINED follows any SEND that leaves the buffer at or below the threshold and
// every crossing to it, so below the threshold it may lag by up to the threshold until the next
// SEND. The first channel the browser opens is the peer's; later ones are closed, and so is a first
// one that is unordered or may drop messages. A message over 256 KiB from the browser ends the peer
// with CLOSED closedChannel, except one over SCTP's 1 MiB receive buffer: it never completes, so
// the channel stalls, with bounded memory, until the server closes it. A malformed frame from the
// server (including an OFFER it may not send), or EOF on stdin, ends every peer with CLOSED
// closedByServer and exits.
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

const protocolVersion = 1

const maxPayload = 256 * 1024

const (
	tHello   = 0
	tOffer   = 1
	tAnswer  = 2
	tSendStr = 3
	tSendBin = 4
	tClose   = 5
	tSetLow  = 6
	tError   = 9
	tOpen    = 10
	tMsgStr  = 11
	tMsgBin  = 12
	tDrained = 13
	tClosed  = 14
)

const offerNoMDNS = 1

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
	payload []byte
}

var errFrame = errors.New("malformed frame")

func readFrame(r io.Reader) (frame, error) {
	var h [9]byte
	if _, err := io.ReadFull(r, h[:]); err != nil {
		return frame{}, err
	}
	n := binary.BigEndian.Uint32(h[0:])
	if n < 5 || n > 5+maxPayload {
		return frame{}, errFrame
	}
	f := frame{t: h[4], peer: binary.BigEndian.Uint32(h[5:]), payload: make([]byte, n-5)}
	if _, err := io.ReadFull(r, f.payload); err != nil {
		return frame{}, errFrame
	}
	return f, nil
}

func appendFrame(b []byte, t byte, peer uint32, payload []byte) []byte {
	b = binary.BigEndian.AppendUint32(b, uint32(5+len(payload)))
	b = append(b, t)
	b = binary.BigEndian.AppendUint32(b, peer)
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
