// f10-rtc-peer-testpeer plays the browser against f10-rtc-peer in tests and benchmarks. Never shipped.
//
// It prints "offer <base64 SDP>" first, then takes one command per stdin line and prints one event
// per stdout line. Binary data and SDP are base64. Exits when stdin closes.
//
// Flags: -loopback (offer 127.0.0.1/::1 candidates), -tamper-offer (flip a digit of the offer's
// DTLS fingerprint), -early TEXT (send TEXT as soon as the channel opens), -unordered, -label L
// (the channel's label, default "rpc"), -http (also open a reliable "http" channel).
//
// Commands:
//
//	answer <sdp>          apply the answer
//	send-str <b64>        send a text message; send-bin <b64> a binary one
//	echo                  from now on, send every message received back instead of printing it
//	bulk <bytes> <part>   send <bytes> of text in <part>-byte messages, pausing above 1 MiB
//	                      buffered until 256 KiB, then print "bulk-sent <bytes> <ms>"
//	expect <bytes>        count messages instead of printing them; at <bytes> received print
//	                      "received <bytes> <messages> <ms>"
//	channel2 [label]      open another channel (label "second" by default); prints
//	                      "channel2-closed" when it closes
//	http-send-str <b64>   send on the "http" channel; http-send-bin <b64> binary
//	http-close            close the "http" channel
//	close                 close the connection
//
// Events: open, msg-str <b64>, msg-bin <b64>, closed (the channel), state <connection state>,
// error <text>; the "http" channel's are http-open, http-msg-str, http-msg-bin and http-closed.
package main

import (
	"bufio"
	"encoding/base64"
	"flag"
	"fmt"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/pion/ice/v4"
	"github.com/pion/logging"
	"github.com/pion/webrtc/v4"
)

var (
	outMu sync.Mutex
	out   = bufio.NewWriter(os.Stdout)
)

func event(format string, args ...any) {
	outMu.Lock()
	defer outMu.Unlock()
	fmt.Fprintf(out, format+"\n", args...)
	out.Flush()
}

func fail(err error) {
	event("error %s", strings.ReplaceAll(err.Error(), "\n", " "))
	os.Exit(1)
}

type receiver struct {
	mu       sync.Mutex
	echo     bool
	expect   int
	got      int
	messages int
	start    time.Time
}

func (r *receiver) message(dc *webrtc.DataChannel, m webrtc.DataChannelMessage) {
	r.mu.Lock()
	if r.echo {
		r.mu.Unlock()
		if m.IsString {
			dc.SendText(string(m.Data))
		} else {
			dc.Send(m.Data)
		}
		return
	}
	if r.expect > 0 {
		r.got += len(m.Data)
		r.messages++
		if r.got >= r.expect {
			event("received %d %d %d", r.got, r.messages, time.Since(r.start).Milliseconds())
			r.expect, r.got, r.messages = 0, 0, 0
		}
		r.mu.Unlock()
		return
	}
	r.mu.Unlock()
	if m.IsString {
		event("msg-str %s", base64.StdEncoding.EncodeToString(m.Data))
	} else {
		event("msg-bin %s", base64.StdEncoding.EncodeToString(m.Data))
	}
}

func bulk(dc *webrtc.DataChannel, total, part int) {
	low := make(chan struct{}, 1)
	dc.SetBufferedAmountLowThreshold(256 * 1024)
	dc.OnBufferedAmountLow(func() {
		select {
		case low <- struct{}{}:
		default:
		}
	})
	chunk := strings.Repeat("x", part)
	start := time.Now()
	for sent := 0; sent < total; {
		for dc.BufferedAmount() > 1024*1024 {
			<-low
		}
		n := min(part, total-sent)
		if err := dc.SendText(chunk[:n]); err != nil {
			fail(err)
		}
		sent += n
	}
	event("bulk-sent %d %d", total, time.Since(start).Milliseconds())
}

func tamper(sdp string) string {
	const key = "a=fingerprint:sha-256 "
	i := strings.Index(sdp, key)
	if i < 0 {
		fail(fmt.Errorf("offer has no sha-256 fingerprint"))
	}
	i += len(key)
	b := []byte(sdp)
	if b[i] == '0' {
		b[i] = '1'
	} else {
		b[i] = '0'
	}
	return string(b)
}

func atoi(s string) int {
	n, err := strconv.Atoi(s)
	if err != nil || n <= 0 {
		fail(fmt.Errorf("bad number %q", s))
	}
	return n
}

func main() {
	loopback := flag.Bool("loopback", false, "offer loopback candidates")
	tamperOffer := flag.Bool("tamper-offer", false, "flip a digit of the offer's fingerprint")
	early := flag.String("early", "", "text to send when the channel opens")
	unordered := flag.Bool("unordered", false, "open an unordered channel")
	label := flag.String("label", "rpc", "the channel's label")
	withHTTP := flag.Bool("http", false, "also open an \"http\" channel")
	flag.Parse()

	var se webrtc.SettingEngine
	se.LoggerFactory = &logging.DefaultLoggerFactory{Writer: os.Stderr, DefaultLogLevel: logging.LogLevelDisabled}
	se.SetICEMulticastDNSMode(ice.MulticastDNSModeDisabled)
	se.SetIncludeLoopbackCandidate(*loopback)
	se.SetNetworkTypes([]webrtc.NetworkType{webrtc.NetworkTypeUDP4, webrtc.NetworkTypeUDP6})
	pc, err := webrtc.NewAPI(webrtc.WithSettingEngine(se)).NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		fail(err)
	}
	ordered := !*unordered
	dc, err := pc.CreateDataChannel(*label, &webrtc.DataChannelInit{Ordered: &ordered})
	if err != nil {
		fail(err)
	}
	var http *webrtc.DataChannel
	if *withHTTP {
		if http, err = pc.CreateDataChannel("http", nil); err != nil {
			fail(err)
		}
		http.OnOpen(func() { event("http-open") })
		http.OnMessage(func(m webrtc.DataChannelMessage) {
			if m.IsString {
				event("http-msg-str %s", base64.StdEncoding.EncodeToString(m.Data))
			} else {
				event("http-msg-bin %s", base64.StdEncoding.EncodeToString(m.Data))
			}
		})
		http.OnClose(func() { event("http-closed") })
	}
	var recv receiver
	dc.OnOpen(func() {
		event("open")
		if *early != "" {
			dc.SendText(*early)
		}
	})
	dc.OnMessage(func(m webrtc.DataChannelMessage) { recv.message(dc, m) })
	dc.OnClose(func() { event("closed") })
	pc.OnConnectionStateChange(func(s webrtc.PeerConnectionState) { event("state %s", s) })

	offer, err := pc.CreateOffer(nil)
	if err != nil {
		fail(err)
	}
	gathered := webrtc.GatheringCompletePromise(pc)
	if err := pc.SetLocalDescription(offer); err != nil {
		fail(err)
	}
	<-gathered
	sdp := pc.LocalDescription().SDP
	if *tamperOffer {
		sdp = tamper(sdp)
	}
	event("offer %s", base64.StdEncoding.EncodeToString([]byte(sdp)))

	in := bufio.NewScanner(os.Stdin)
	in.Buffer(make([]byte, 1024*1024), 1024*1024)
	for in.Scan() {
		fields := strings.Fields(in.Text())
		if len(fields) == 0 {
			continue
		}
		arg := func(i int) string {
			if len(fields) <= i {
				fail(fmt.Errorf("%s needs %d arguments", fields[0], i))
			}
			return fields[i]
		}
		decode := func(s string) []byte {
			b, err := base64.StdEncoding.DecodeString(s)
			if err != nil {
				fail(err)
			}
			return b
		}
		switch fields[0] {
		case "answer":
			err := pc.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: string(decode(arg(1)))})
			if err != nil {
				fail(err)
			}
		case "send-str":
			if err := dc.SendText(string(decode(arg(1)))); err != nil {
				fail(err)
			}
		case "send-bin":
			if err := dc.Send(decode(arg(1))); err != nil {
				fail(err)
			}
		case "echo":
			recv.mu.Lock()
			recv.echo = true
			recv.mu.Unlock()
		case "bulk":
			total, part := atoi(arg(1)), atoi(arg(2))
			go bulk(dc, total, part)
		case "expect":
			recv.mu.Lock()
			recv.expect, recv.got, recv.messages, recv.start = atoi(arg(1)), 0, 0, time.Now()
			recv.mu.Unlock()
		case "http-send-str", "http-send-bin":
			if http == nil {
				fail(fmt.Errorf("%s needs -http", fields[0]))
			}
			if fields[0] == "http-send-str" {
				err = http.SendText(string(decode(arg(1))))
			} else {
				err = http.Send(decode(arg(1)))
			}
			if err != nil {
				fail(err)
			}
		case "http-close":
			if http == nil {
				fail(fmt.Errorf("http-close needs -http"))
			}
			http.Close()
		case "channel2":
			name := "second"
			if len(fields) > 1 {
				name = fields[1]
			}
			second, err := pc.CreateDataChannel(name, nil)
			if err != nil {
				fail(err)
			}
			second.OnClose(func() { event("channel2-closed") })
		case "close":
			pc.Close()
		default:
			fail(fmt.Errorf("unknown command %q", fields[0]))
		}
	}
	pc.Close()
}
