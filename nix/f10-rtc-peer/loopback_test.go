package main

import (
	"bufio"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/pion/ice/v4"
	"github.com/pion/webrtc/v4"
)

// The sidecar runs in-process; the test peer is the real binary, built once, so its CLI (which the
// server's integration tests drive) is covered too.
var testPeerBin string

func TestMain(m *testing.M) {
	dir, err := os.MkdirTemp("", "f10-rtc-peer-test")
	if err != nil {
		panic(err)
	}
	testPeerBin = filepath.Join(dir, "testpeer")
	build := exec.Command("go", "build", "-o", testPeerBin, "./testpeer")
	build.Stderr = os.Stderr
	if err := build.Run(); err != nil {
		panic(err)
	}
	code := m.Run()
	os.RemoveAll(dir)
	os.Exit(code)
}

type harness struct {
	t      *testing.T
	in     *io.PipeWriter
	frames chan frame
	exited chan error
}

func startSidecar(t *testing.T) *harness {
	inR, inW := io.Pipe()
	outR, outW := io.Pipe()
	h := &harness{t: t, in: inW, frames: make(chan frame, 4096), exited: make(chan error, 1)}
	go func() { h.exited <- run(inR, outW, options{loopback: true}) }()
	go func() {
		for {
			f, err := readFrame(outR)
			if err != nil {
				close(h.frames)
				return
			}
			h.frames <- f
		}
	}()
	t.Cleanup(func() { inW.Close() })
	f := h.next(5 * time.Second)
	if f.t != tHello || f.peer != 0 || f.ch != chanPeer || len(f.payload) != 4 || binary.BigEndian.Uint32(f.payload) != protocolVersion {
		t.Fatalf("first frame %d/%d %x is not HELLO", f.t, f.peer, f.payload)
	}
	return h
}

func (h *harness) send(t byte, peer uint32, ch byte, payload []byte) {
	if _, err := h.in.Write(appendFrame(nil, t, peer, ch, payload)); err != nil {
		h.t.Fatal(err)
	}
}

func (h *harness) expectExit(want error) {
	h.t.Helper()
	select {
	case err := <-h.exited:
		if !errors.Is(err, want) {
			h.t.Fatalf("run returned %v, want %v", err, want)
		}
	case <-time.After(5 * time.Second):
		h.t.Fatal("run did not return")
	}
}

func (h *harness) next(timeout time.Duration) frame {
	h.t.Helper()
	select {
	case f, ok := <-h.frames:
		if !ok {
			h.t.Fatal("sidecar output ended")
		}
		return f
	case <-time.After(timeout):
		h.t.Fatal("no frame from the sidecar")
	}
	return frame{}
}

func (h *harness) expect(t byte, peer uint32, ch byte) frame {
	h.t.Helper()
	f := h.next(30 * time.Second)
	if f.t != t || f.peer != peer || f.ch != ch {
		h.t.Fatalf("got frame %d for peer %d/%d (%q), want %d for peer %d/%d", f.t, f.peer, f.ch, f.payload, t, peer, ch)
	}
	return f
}

type testPeer struct {
	t      *testing.T
	stdin  io.WriteCloser
	lines  chan string
	opened map[string]bool
}

func startTestPeer(t *testing.T, args ...string) (*testPeer, string) {
	cmd := exec.Command(testPeerBin, append([]string{"-loopback"}, args...)...)
	cmd.Stderr = os.Stderr
	stdin, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	p := &testPeer{t: t, stdin: stdin, lines: make(chan string, 64), opened: map[string]bool{}}
	go func() {
		s := bufio.NewScanner(stdout)
		s.Buffer(make([]byte, 1024*1024), 1024*1024)
		for s.Scan() {
			p.lines <- s.Text()
		}
		close(p.lines)
	}()
	t.Cleanup(func() { stdin.Close(); cmd.Process.Kill(); cmd.Wait() })
	offer, ok := strings.CutPrefix(p.waitFor("offer "), "offer ")
	if !ok {
		t.Fatal("no offer")
	}
	sdp, err := base64.StdEncoding.DecodeString(offer)
	if err != nil {
		t.Fatal(err)
	}
	return p, string(sdp)
}

func (p *testPeer) command(format string, args ...any) {
	if _, err := fmt.Fprintf(p.stdin, format+"\n", args...); err != nil {
		p.t.Fatal(err)
	}
}

// waitFor returns the first line starting with prefix, skipping connection state lines and
// channel opens: either channel may open first, so a skipped open satisfies a later wait for it.
func (p *testPeer) waitFor(prefix string) string {
	p.t.Helper()
	if p.opened[prefix] {
		return prefix
	}
	timeout := time.After(30 * time.Second)
	for {
		select {
		case line, ok := <-p.lines:
			if !ok {
				p.t.Fatalf("test peer exited waiting for %q", prefix)
			}
			if line == "open" || line == "http-open" {
				p.opened[line] = true
			}
			if strings.HasPrefix(line, prefix) {
				return line
			}
			if p.opened[line] {
				continue
			}
			if !strings.HasPrefix(line, "state ") {
				p.t.Fatalf("test peer said %q waiting for %q", line, prefix)
			}
		case <-timeout:
			p.t.Fatalf("test peer never said %q", prefix)
		}
	}
}

// connect offers from a new test peer as peer id and returns once both ends are open.
func connect(h *harness, id uint32, flags byte, args ...string) *testPeer {
	p, sdp := startTestPeer(h.t, args...)
	h.send(tOffer, id, chanPeer, append([]byte{flags}, sdp...))
	answer := h.expect(tAnswer, id, chanPeer)
	if strings.Contains(string(answer.payload), ".local") {
		h.t.Fatal("the answer announces an mDNS name")
	}
	p.command("answer %s", base64.StdEncoding.EncodeToString(answer.payload))
	p.waitFor("open")
	if slices.Contains(args, "-http") {
		p.waitFor("http-open")
	}
	return p
}

func b64(s string) string { return base64.StdEncoding.EncodeToString([]byte(s)) }

func TestOpenEarlyMessageAndClose(t *testing.T) {
	h := startSidecar(t)
	p := connect(h, 1, 0, "-early", "hello-early")
	h.expect(tOpen, 1, chanRPC)
	if f := h.expect(tMsgStr, 1, chanRPC); string(f.payload) != "hello-early" {
		t.Fatalf("early message %q", f.payload)
	}

	h.send(tSendStr, 1, chanRPC, []byte("from server"))
	h.send(tSendBin, 1, chanRPC, []byte{0, 1, 2})
	if line := p.waitFor("msg-"); line != "msg-str "+b64("from server") {
		t.Fatal(line)
	}
	if line := p.waitFor("msg-"); line != "msg-bin "+base64.StdEncoding.EncodeToString([]byte{0, 1, 2}) {
		t.Fatal(line)
	}
	p.command("send-bin %s", b64("bin"))
	for f := h.next(10 * time.Second); f.t != tMsgBin; f = h.next(10 * time.Second) {
		if f.t != tDrained {
			t.Fatalf("frame %d before the binary message", f.t)
		}
	}

	h.send(tClose, 1, chanPeer, nil)
	for f := h.next(10 * time.Second); f.t != tClosed; f = h.next(10 * time.Second) {
		if f.t != tDrained {
			t.Fatalf("frame %d before CLOSED", f.t)
		}
	}
	p.waitFor("closed")
	h.send(tClose, 1, chanPeer, nil)
	h.send(tSendStr, 1, chanRPC, []byte("late"))
	select {
	case f := <-h.frames:
		t.Fatalf("frame %d after CLOSED", f.t)
	case <-time.After(200 * time.Millisecond):
	}
}

func TestBulkBothWays(t *testing.T) {
	h := startSidecar(t)
	p := connect(h, 5, offerNoMDNS)
	h.expect(tOpen, 5, chanRPC)

	const total = 8 * 1024 * 1024
	const part = 16 * 1024
	low := uint64(128 * 1024)
	h.send(tSetLow, 5, chanRPC, binary.BigEndian.AppendUint32(nil, uint32(low)))
	p.command("expect %d", total)
	chunk := []byte(strings.Repeat("y", part))
	var written, drained uint64
	readDrained := func() {
		f := h.expect(tDrained, 5, chanRPC)
		v := binary.BigEndian.Uint64(f.payload)
		if v <= drained || v > written {
			t.Fatalf("DRAINED %d after %d with %d written", v, drained, written)
		}
		drained = v
	}
	for written < total {
		for written-drained > 1024*1024 {
			readDrained()
		}
		h.send(tSendStr, 5, chanRPC, chunk)
		written += part
	}
	p.waitFor("received ")
	// Pion reports only the crossing, so DRAINED may stay up to the threshold behind.
	for written-drained > low {
		readDrained()
	}

	p.command("bulk %d %d", total, part)
	got := 0
	for got < total {
		f := h.expect(tMsgStr, 5, chanRPC)
		got += len(f.payload)
	}
	if got != total {
		t.Fatalf("received %d bytes, sent %d", got, total)
	}
	p.waitFor("bulk-sent ")
}

func TestTamperedFingerprintFailsClosed(t *testing.T) {
	h := startSidecar(t)
	p, sdp := startTestPeer(t, "-tamper-offer")
	h.send(tOffer, 2, chanPeer, append([]byte{offerNoMDNS}, sdp...))
	answer := h.expect(tAnswer, 2, chanPeer)
	p.command("answer %s", base64.StdEncoding.EncodeToString(answer.payload))
	if f := h.expect(tClosed, 2, chanPeer); f.payload[0] != closedFailed {
		t.Fatalf("closed with reason %d", f.payload[0])
	}
}

// expectOpens reads the OPEN of both channels, in either order.
func (h *harness) expectOpens(id uint32) {
	h.t.Helper()
	seen := map[byte]bool{}
	for range 2 {
		f := h.next(30 * time.Second)
		if f.t != tOpen || f.peer != id || f.ch == chanPeer || seen[f.ch] {
			h.t.Fatalf("got frame %d for peer %d/%d, want both channels' OPEN for %d", f.t, f.peer, f.ch, id)
		}
		seen[f.ch] = true
	}
}

func TestHTTPChannelBothWays(t *testing.T) {
	h := startSidecar(t)
	p := connect(h, 1, 0, "-http")
	p.waitFor("http-open")
	h.expectOpens(1)
	p.command("http-send-bin %s", b64("request"))
	if f := h.expect(tMsgBin, 1, chanHTTP); string(f.payload) != "request" {
		t.Fatalf("got %q", f.payload)
	}
	h.send(tSendBin, 1, chanHTTP, []byte("response"))
	if line := p.waitFor("http-msg-"); line != "http-msg-bin "+b64("response") {
		t.Fatal(line)
	}

	// Closing one channel leaves the other up; closing the peer ends both.
	h.send(tClose, 1, chanHTTP, nil)
	if f := h.expect(tClosed, 1, chanHTTP); f.payload[0] != closedByServer {
		t.Fatalf("closed with reason %d", f.payload[0])
	}
	p.waitFor("http-closed")
	h.send(tSendBin, 1, chanHTTP, []byte("late"))
	p.command("send-str %s", b64("still here"))
	if f := h.expect(tMsgStr, 1, chanRPC); string(f.payload) != "still here" {
		t.Fatalf("got %q", f.payload)
	}
	h.send(tClose, 1, chanPeer, nil)
	h.expect(tClosed, 1, chanPeer)
	p.waitFor("closed")
}

func TestBrowserClosesOneChannel(t *testing.T) {
	h := startSidecar(t)
	p := connect(h, 2, 0, "-http")
	p.waitFor("http-open")
	h.expectOpens(2)
	p.command("http-close")
	if f := h.expect(tClosed, 2, chanHTTP); f.payload[0] != closedChannel {
		t.Fatalf("closed with reason %d", f.payload[0])
	}
	p.command("send-str %s", b64("still here"))
	if f := h.expect(tMsgStr, 2, chanRPC); string(f.payload) != "still here" {
		t.Fatalf("got %q", f.payload)
	}
}

func TestChannelsAdoptedByLabelOnce(t *testing.T) {
	h := startSidecar(t)
	p := connect(h, 3, 0)
	h.expect(tOpen, 3, chanRPC)
	p.command("channel2")
	p.waitFor("channel2-closed")
	p.command("channel2 rpc")
	p.waitFor("channel2-closed")
	p.command("send-str %s", b64("still here"))
	if f := h.expect(tMsgStr, 3, chanRPC); string(f.payload) != "still here" {
		t.Fatalf("got %q", f.payload)
	}
	// Closed by the server before the browser opened it: refused when it does.
	h.send(tClose, 3, chanHTTP, nil)
	h.expect(tClosed, 3, chanHTTP)
	p.command("channel2 http")
	p.waitFor("channel2-closed")

	unordered, sdp := startTestPeer(t, "-unordered")
	h.send(tOffer, 4, chanPeer, append([]byte{0}, sdp...))
	unordered.command("answer %s", base64.StdEncoding.EncodeToString(h.expect(tAnswer, 4, chanPeer).payload))
	// An "rpc" that can't carry RPC ends the peer at once.
	if f := h.expect(tClosed, 4, chanPeer); f.payload[0] != closedChannel {
		t.Fatalf("closed with reason %d", f.payload[0])
	}
	unordered.waitFor("closed")
}

func TestRejectedOffer(t *testing.T) {
	h := startSidecar(t)
	h.send(tOffer, 3, chanPeer, []byte("\x00v=0\r\nnot sdp"))
	if f := h.expect(tError, 3, chanPeer); f.payload[0] != errRejectedOffer {
		t.Fatalf("bad SDP: %d", f.payload[0])
	}
	// An ended peer's id is free again.
	_, sdp := startTestPeer(t)
	h.send(tOffer, 3, chanPeer, append([]byte{0}, sdp...))
	h.expect(tAnswer, 3, chanPeer)
}

func TestOfferForLivePeerEndsEverything(t *testing.T) {
	h := startSidecar(t)
	_, sdp := startTestPeer(t)
	h.send(tOffer, 4, chanPeer, append([]byte{0}, sdp...))
	h.send(tOffer, 4, chanPeer, append([]byte{0}, sdp...))
	f := h.next(10 * time.Second)
	if f.t == tAnswer {
		f = h.next(10 * time.Second)
	}
	if f.t != tClosed || f.peer != 4 || f.payload[0] != closedByServer {
		t.Fatalf("got frame %d for peer %d (%v), want CLOSED closedByServer for 4", f.t, f.peer, f.payload)
	}
	h.expectExit(errFrame)
}

func TestInputEOFClosesEveryPeer(t *testing.T) {
	h := startSidecar(t)
	p := connect(h, 9, 0)
	h.expect(tOpen, 9, chanRPC)
	h.in.Close()
	h.expectExit(io.EOF)
	if f := h.expect(tClosed, 9, chanPeer); f.payload[0] != closedByServer {
		t.Fatalf("closed with reason %d", f.payload[0])
	}
	p.waitFor("closed")
}

// rawPeer is a Pion peer that ignores the answer's max-message-size, as a hostile browser could.
func rawPeer(h *harness, id uint32) *webrtc.DataChannel {
	var se webrtc.SettingEngine
	se.SetICEMulticastDNSMode(ice.MulticastDNSModeDisabled)
	se.SetIncludeLoopbackCandidate(true)
	se.SetNetworkTypes([]webrtc.NetworkType{webrtc.NetworkTypeUDP4})
	pc, err := webrtc.NewAPI(webrtc.WithSettingEngine(se)).NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		h.t.Fatal(err)
	}
	h.t.Cleanup(func() { pc.Close() })
	dc, err := pc.CreateDataChannel("rpc", nil)
	if err != nil {
		h.t.Fatal(err)
	}
	open := make(chan struct{})
	dc.OnOpen(func() { close(open) })
	offer, err := pc.CreateOffer(nil)
	if err != nil {
		h.t.Fatal(err)
	}
	gathered := webrtc.GatheringCompletePromise(pc)
	if err := pc.SetLocalDescription(offer); err != nil {
		h.t.Fatal(err)
	}
	<-gathered
	h.send(tOffer, id, chanPeer, append([]byte{offerNoMDNS}, pc.LocalDescription().SDP...))
	answer := regexp.MustCompile(`a=max-message-size:\d+`).
		ReplaceAllString(string(h.expect(tAnswer, id, chanPeer).payload), "a=max-message-size:67108864")
	if err := pc.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: answer}); err != nil {
		h.t.Fatal(err)
	}
	<-open
	h.expect(tOpen, id, chanRPC)
	return dc
}

func TestMessageOverTheCapEndsTheChannel(t *testing.T) {
	h := startSidecar(t)
	dc := rawPeer(h, 6)
	if err := dc.SendText(strings.Repeat("z", 300*1024)); err != nil {
		t.Fatal(err)
	}
	if f := h.expect(tClosed, 6, chanRPC); f.payload[0] != closedChannel {
		t.Fatalf("closed with reason %d", f.payload[0])
	}
}

// A message larger than the SCTP receive buffer (1 MiB) never completes, so Pion never checks its
// size: the channel stalls until the server closes it.
func TestMessageOverTheReceiveBufferStallsThePeer(t *testing.T) {
	h := startSidecar(t)
	dc := rawPeer(h, 7)
	if err := dc.SendText(strings.Repeat("z", 4<<20)); err != nil {
		t.Fatal(err)
	}
	if err := dc.SendText("after"); err != nil {
		t.Fatal(err)
	}
	select {
	case f := <-h.frames:
		t.Fatalf("frame %d (%d bytes) from a stalled peer", f.t, len(f.payload))
	case <-time.After(time.Second):
	}
	h.send(tClose, 7, chanPeer, nil)
	if f := h.expect(tClosed, 7, chanPeer); f.payload[0] != closedByServer {
		t.Fatalf("closed with reason %d", f.payload[0])
	}
}

// stunServer answers every Binding request with mapped as XOR-MAPPED-ADDRESS, or, silent, never.
func stunServer(t *testing.T, mapped *net.UDPAddr, silent bool) string {
	conn, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { conn.Close() })
	go func() {
		buf := make([]byte, 1500)
		for {
			n, from, err := conn.ReadFromUDP(buf)
			if err != nil {
				return
			}
			// Binding request: type 0x0001, magic cookie 0x2112A442, 12-byte transaction id.
			if silent || n < 20 || binary.BigEndian.Uint16(buf) != 0x0001 {
				continue
			}
			const cookie = 0x2112A442
			attr := binary.BigEndian.AppendUint16(nil, 0x0020)
			attr = binary.BigEndian.AppendUint16(attr, 8)
			attr = append(attr, 0, 1)
			attr = binary.BigEndian.AppendUint16(attr, uint16(mapped.Port)^(cookie>>16))
			attr = binary.BigEndian.AppendUint32(attr, binary.BigEndian.Uint32(mapped.IP.To4())^cookie)
			res := binary.BigEndian.AppendUint16(nil, 0x0101)
			res = binary.BigEndian.AppendUint16(res, uint16(len(attr)))
			res = append(append(res, buf[4:20]...), attr...)
			conn.WriteToUDP(res, from)
		}
	}()
	return conn.LocalAddr().String()
}

func configure(h *harness, stun string, timeoutMs int) {
	h.send(tConfig, 0, chanPeer, []byte(fmt.Sprintf(`{"iceServers":[{"urls":["stun:%s"]}],"stunTimeoutMs":%d}`, stun, timeoutMs)))
}

func TestConfigGathersSrflx(t *testing.T) {
	h := startSidecar(t)
	configure(h, stunServer(t, &net.UDPAddr{IP: net.IPv4(203, 0, 113, 5), Port: 40000}, false), 1200)
	p, sdp := startTestPeer(t)
	h.send(tOffer, 1, chanPeer, append([]byte{0}, sdp...))
	answer := h.expect(tAnswer, 1, chanPeer).payload
	if !strings.Contains(string(answer), " 203.0.113.5 40000 typ srflx") {
		t.Fatalf("no srflx candidate in %q", answer)
	}
	// The unreachable srflx is only one more candidate: the host pair still connects.
	p.command("answer %s", base64.StdEncoding.EncodeToString(answer))
	p.waitFor("open")
	h.expect(tOpen, 1, chanRPC)
}

func TestSilentSTUNServerBoundsTheAnswer(t *testing.T) {
	h := startSidecar(t)
	configure(h, stunServer(t, nil, true), 400)
	_, sdp := startTestPeer(t)
	start := time.Now()
	h.send(tOffer, 1, chanPeer, append([]byte{0}, sdp...))
	answer := h.expect(tAnswer, 1, chanPeer)
	if elapsed := time.Since(start); elapsed > 400*time.Millisecond+answerSlack+500*time.Millisecond {
		t.Fatalf("answered after %v", elapsed)
	}
	if !strings.Contains(string(answer.payload), "typ host") || strings.Contains(string(answer.payload), "typ srflx") {
		t.Fatalf("answer %q", answer.payload)
	}
}
