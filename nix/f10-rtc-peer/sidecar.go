package main

import (
	"encoding/binary"
	"io"
	"sync"
	"sync/atomic"
	"time"

	"github.com/pion/ice/v4"
	"github.com/pion/logging"
	"github.com/pion/webrtc/v4"
)

const defaultLow = 256 * 1024

// Emitters wait while this much output is unwritten, so a server that stops reading stops the
// channels too instead of growing memory.
const outputLimit = 1024 * 1024

type options struct {
	loopback bool
}

// output batches frames from every goroutine into few writes, from one flusher goroutine.
type output struct {
	mu      sync.Mutex
	room    sync.Cond
	pending []byte
	spare   []byte
	writing bool
	failed  bool
	kick    chan struct{}
}

func newOutput(w io.Writer) *output {
	o := &output{kick: make(chan struct{}, 1)}
	o.room.L = &o.mu
	go o.flush(w)
	return o
}

func (o *output) emit(t byte, peer uint32, ch byte, payload []byte) {
	o.mu.Lock()
	for len(o.pending) >= outputLimit && !o.failed {
		o.room.Wait()
	}
	if !o.failed {
		o.pending = appendFrame(o.pending, t, peer, ch, payload)
	}
	o.mu.Unlock()
	select {
	case o.kick <- struct{}{}:
	default:
	}
}

func (o *output) flush(w io.Writer) {
	for range o.kick {
		o.mu.Lock()
		b := o.pending
		o.pending = o.spare[:0]
		o.writing = true
		o.mu.Unlock()
		_, err := w.Write(b)
		o.mu.Lock()
		o.spare = b
		o.writing = false
		o.failed = o.failed || err != nil
		o.room.Broadcast()
		o.mu.Unlock()
	}
}

// drain waits until everything emitted so far is written, or writing failed.
func (o *output) drain() {
	o.mu.Lock()
	for (len(o.pending) > 0 || o.writing) && !o.failed {
		o.room.Wait()
	}
	o.mu.Unlock()
}

type sidecar struct {
	out *output
	// Indexed by the OFFER's offerNoMDNS flag.
	apis  [2]*webrtc.API
	mu    sync.Mutex
	peers map[uint32]*peer
}

func newAPI(opts options, mdns ice.MulticastDNSMode) *webrtc.API {
	var se webrtc.SettingEngine
	se.LoggerFactory = &logging.DefaultLoggerFactory{Writer: io.Discard, DefaultLogLevel: logging.LogLevelDisabled}
	se.SetICEMulticastDNSMode(mdns)
	se.SetNetworkTypes([]webrtc.NetworkType{webrtc.NetworkTypeUDP4, webrtc.NetworkTypeUDP6})
	se.SetIncludeLoopbackCandidate(opts.loopback)
	se.SetSCTPMaxMessageSize(maxPayload)
	return webrtc.NewAPI(webrtc.WithSettingEngine(se))
}

func run(in io.Reader, w io.Writer, opts options) error {
	s := &sidecar{
		out: newOutput(w),
		apis: [2]*webrtc.API{
			newAPI(opts, ice.MulticastDNSModeQueryOnly),
			newAPI(opts, ice.MulticastDNSModeDisabled),
		},
		peers: map[uint32]*peer{},
	}
	s.out.emit(tHello, 0, chanPeer, binary.BigEndian.AppendUint32(nil, protocolVersion))
	for {
		f, err := readFrame(in)
		if err == nil {
			err = s.handle(f)
		}
		if err != nil {
			s.closeAll()
			s.out.drain()
			return err
		}
	}
}

func (s *sidecar) closeAll() {
	s.mu.Lock()
	all := s.peers
	s.peers = map[uint32]*peer{}
	s.mu.Unlock()
	var wg sync.WaitGroup
	for _, p := range all {
		p.finish(tClosed, closedByServer)
		wg.Go(func() { p.pc.Close() })
	}
	done := make(chan struct{})
	go func() { wg.Wait(); close(done) }()
	select {
	case <-done:
	case <-time.After(time.Second):
	}
}

func (s *sidecar) lookup(id uint32) *peer {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.peers[id]
}

func (s *sidecar) handle(f frame) error {
	if f.peer == 0 {
		return errFrame
	}
	if f.t == tOffer {
		// Only this goroutine adds peers, so a peer absent here is still absent in offer.
		if f.ch != chanPeer || len(f.payload) < 1 || f.payload[0]&^offerNoMDNS != 0 || s.lookup(f.peer) != nil {
			return errFrame
		}
		s.offer(f.peer, f.payload[0], string(f.payload[1:]))
		return nil
	}
	if f.t == tClose && f.ch == chanPeer {
		if p := s.lookup(f.peer); p != nil {
			p.end(tClosed, closedByServer)
		}
		return nil
	}
	if f.ch != chanRPC && f.ch != chanHTTP {
		return errFrame
	}
	if f.t == tSetLow && len(f.payload) != 4 {
		return errFrame
	}
	if f.t != tSendStr && f.t != tSendBin && f.t != tSetLow && f.t != tClose {
		return errFrame
	}
	p := s.lookup(f.peer)
	if p == nil {
		return nil
	}
	c := &p.chans[f.ch]
	switch f.t {
	case tSendStr, tSendBin:
		p.send(c, f.t == tSendStr, f.payload)
	case tSetLow:
		p.setLow(c, uint64(binary.BigEndian.Uint32(f.payload)))
	case tClose:
		p.endChannel(c, closedByServer)
	}
	return nil
}

type channel struct {
	id byte

	// Guarded by peer.mu. taken: adopted, or closed before the browser opened it.
	dc    *webrtc.DataChannel
	low   uint64
	taken bool

	// Guarded by peer.ev.
	opened  bool
	ended   bool
	drained uint64

	// Written only by the input goroutine.
	accepted atomic.Uint64
}

type peer struct {
	id   uint32
	s    *sidecar
	pc   *webrtc.PeerConnection
	done chan struct{}

	// Never held across a send, or taken in Pion's buffered-amount callback.
	mu sync.Mutex

	// Orders this peer's frames: OPEN before a channel's MSG, nothing after its CLOSED or the
	// peer's ERROR or CLOSED.
	ev    sync.Mutex
	ended bool

	// Indexed by channel id; chans[chanPeer] is unused.
	chans [3]channel
}

func (s *sidecar) offer(id uint32, flags byte, sdp string) {
	s.mu.Lock()
	pc, err := s.apis[flags&offerNoMDNS].NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		s.mu.Unlock()
		s.out.emit(tError, id, chanPeer, []byte{errAnswer})
		return
	}
	p := &peer{id: id, s: s, pc: pc, done: make(chan struct{})}
	for i := range p.chans {
		p.chans[i].id = byte(i)
		p.chans[i].low = defaultLow
	}
	s.peers[id] = p
	s.mu.Unlock()

	pc.OnDataChannel(p.adopt)
	pc.OnConnectionStateChange(func(state webrtc.PeerConnectionState) {
		switch state {
		case webrtc.PeerConnectionStateFailed:
			p.end(tClosed, closedFailed)
		case webrtc.PeerConnectionStateClosed:
			p.end(tClosed, closedChannel)
		}
	})
	go p.answer(sdp)
}

func (p *peer) answer(sdp string) {
	err := p.pc.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeOffer, SDP: sdp})
	if err != nil {
		p.end(tError, errRejectedOffer)
		return
	}
	answer, err := p.pc.CreateAnswer(nil)
	if err != nil {
		p.end(tError, errAnswer)
		return
	}
	gathered := webrtc.GatheringCompletePromise(p.pc)
	if err := p.pc.SetLocalDescription(answer); err != nil {
		p.end(tError, errAnswer)
		return
	}
	select {
	case <-gathered:
		p.event(nil, tAnswer, []byte(p.pc.LocalDescription().SDP))
	case <-p.done:
	}
}

func (p *peer) adopt(dc *webrtc.DataChannel) {
	reliable := dc.Ordered() && dc.MaxRetransmits() == nil && dc.MaxPacketLifeTime() == nil
	id, known := channelLabels[dc.Label()]
	var c *channel
	p.mu.Lock()
	if known && reliable && !p.chans[id].taken {
		c = &p.chans[id]
		c.taken = true
		c.dc = dc
		dc.SetBufferedAmountLowThreshold(c.low)
	}
	p.mu.Unlock()
	if c == nil {
		dc.Close()
		// The peer exists for "rpc": one that can't carry it ends the peer now, not at the
		// server's connect timeout.
		if known && id == chanRPC && !reliable {
			p.end(tClosed, closedChannel)
		}
		return
	}
	dc.OnOpen(func() { p.event(c, tOpen, nil) })
	dc.OnMessage(func(m webrtc.DataChannelMessage) {
		if m.IsString {
			p.event(c, tMsgStr, m.Data)
		} else {
			p.event(c, tMsgBin, m.Data)
		}
	})
	dc.OnBufferedAmountLow(func() { p.reportDrained(c, dc) })
	dc.OnClose(func() { p.endChannel(c, closedChannel) })
}

// event emits a frame for the peer (c nil) or a channel unless that has ended, with the channel's
// OPEN first if a message beats OnOpen.
func (p *peer) event(c *channel, t byte, payload []byte) {
	p.ev.Lock()
	defer p.ev.Unlock()
	if p.ended {
		return
	}
	if c == nil {
		p.s.out.emit(t, p.id, chanPeer, payload)
		return
	}
	if c.ended {
		return
	}
	if !c.opened {
		c.opened = true
		p.s.out.emit(tOpen, p.id, c.id, nil)
	}
	if t != tOpen {
		p.s.out.emit(t, p.id, c.id, payload)
	}
}

func (p *peer) end(t byte, code byte) {
	if p.finish(t, code) {
		go p.pc.Close()
	}
}

// finish emits the peer's terminal frame unless it already ended, and reports whether it did. The
// id is free before the frame goes out, so the server may OFFER it again as soon as it reads it.
func (p *peer) finish(t byte, code byte) bool {
	p.ev.Lock()
	defer p.ev.Unlock()
	if p.ended {
		return false
	}
	p.ended = true
	p.s.mu.Lock()
	if p.s.peers[p.id] == p {
		delete(p.s.peers, p.id)
	}
	p.s.mu.Unlock()
	p.s.out.emit(t, p.id, chanPeer, []byte{code})
	close(p.done)
	return true
}

// endChannel emits the channel's CLOSED unless it or the peer already ended, and closes it. A
// channel the browser has not opened yet is refused when it does.
func (p *peer) endChannel(c *channel, code byte) {
	p.ev.Lock()
	emitted := !p.ended && !c.ended
	if emitted {
		c.ended = true
		p.s.out.emit(tClosed, p.id, c.id, []byte{code})
	}
	p.ev.Unlock()
	if !emitted {
		return
	}
	p.mu.Lock()
	c.taken = true
	dc := c.dc
	p.mu.Unlock()
	if dc != nil {
		go dc.Close()
	}
}

func (p *peer) send(c *channel, text bool, payload []byte) {
	p.mu.Lock()
	dc := c.dc
	low := c.low
	p.mu.Unlock()
	if dc == nil || dc.ReadyState() != webrtc.DataChannelStateOpen {
		return
	}
	var err error
	if text {
		err = dc.SendText(string(payload))
	} else {
		err = dc.Send(payload)
	}
	if err != nil {
		// A message the browser never gets breaks the ordered stream, so the channel ends.
		p.endChannel(c, closedChannel)
		return
	}
	c.accepted.Add(uint64(len(payload)))
	if dc.BufferedAmount() <= low {
		p.reportDrained(c, dc)
	}
}

func (p *peer) setLow(c *channel, low uint64) {
	p.mu.Lock()
	c.low = low
	if c.dc != nil {
		c.dc.SetBufferedAmountLowThreshold(low)
	}
	p.mu.Unlock()
}

func (p *peer) reportDrained(c *channel, dc *webrtc.DataChannel) {
	accepted := c.accepted.Load()
	buffered := dc.BufferedAmount()
	if buffered > accepted {
		return
	}
	value := accepted - buffered
	p.ev.Lock()
	defer p.ev.Unlock()
	if p.ended || c.ended || value <= c.drained {
		return
	}
	c.drained = value
	p.s.out.emit(tDrained, p.id, c.id, binary.BigEndian.AppendUint64(nil, value))
}
