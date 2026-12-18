package main

import (
	"bytes"
	"encoding/binary"
	"errors"
	"io"
	"testing"
)

func TestFrameRoundTrip(t *testing.T) {
	var b []byte
	b = appendFrame(b, tMsgStr, 7, chanRPC, []byte("hello"))
	b = appendFrame(b, tOpen, 0xfffffffe, chanHTTP, nil)
	b = appendFrame(b, tMsgBin, 1, chanRPC, make([]byte, maxPayload))
	r := bytes.NewReader(b)
	for _, want := range []frame{{tMsgStr, 7, chanRPC, []byte("hello")}, {tOpen, 0xfffffffe, chanHTTP, []byte{}}, {tMsgBin, 1, chanRPC, make([]byte, maxPayload)}} {
		got, err := readFrame(r)
		if err != nil || got.t != want.t || got.peer != want.peer || got.ch != want.ch || !bytes.Equal(got.payload, want.payload) {
			t.Fatalf("got %v %d %d/%d (%d bytes), want %d %d/%d (%d bytes)", err, got.t, got.peer, got.ch, len(got.payload), want.t, want.peer, want.ch, len(want.payload))
		}
	}
	if _, err := readFrame(r); err != io.EOF {
		t.Fatalf("after the last frame: %v", err)
	}
}

func TestMalformedFrames(t *testing.T) {
	header := func(n uint32) []byte { return binary.BigEndian.AppendUint32(nil, n) }
	cases := map[string][]byte{
		"shorter than its header": append(header(5), 0, 0, 0, 0, 0, 0),
		"over the payload cap":    append(header(6+maxPayload+1), make([]byte, 6+maxPayload+1)...),
		"truncated payload":       append(header(11), tSendStr, 0, 0, 0, 1, chanRPC, 'a'),
	}
	for name, input := range cases {
		if _, err := readFrame(bytes.NewReader(input)); !errors.Is(err, errFrame) {
			t.Errorf("%s: %v", name, err)
		}
	}
}

func TestRunRejectsBadInput(t *testing.T) {
	cases := map[string][]byte{
		"unknown type":          appendFrame(nil, 42, 1, chanRPC, nil),
		"peer 0":                appendFrame(nil, tClose, 0, chanPeer, nil),
		"short SET_LOW":         appendFrame(nil, tSetLow, 1, chanRPC, []byte{1}),
		"a sidecar's type":      appendFrame(nil, tAnswer, 1, chanPeer, nil),
		"OFFER, no flags":       appendFrame(nil, tOffer, 1, chanPeer, nil),
		"unknown flag":          appendFrame(nil, tOffer, 1, chanPeer, []byte{0x80, 'v'}),
		"OFFER on a channel":    appendFrame(nil, tOffer, 1, chanRPC, []byte{0, 'v'}),
		"SEND to the peer":      appendFrame(nil, tSendStr, 1, chanPeer, []byte("x")),
		"SET_LOW to the peer":   appendFrame(nil, tSetLow, 1, chanPeer, []byte{0, 0, 0, 1}),
		"unknown channel":       appendFrame(nil, tSendBin, 1, 3, []byte("x")),
		"CLOSE unknown channel": appendFrame(nil, tClose, 1, 3, nil),
		"CONFIG to a peer":      appendFrame(nil, tConfig, 1, chanPeer, []byte(`{"stunTimeoutMs":1}`)),
		"CONFIG on a channel":   appendFrame(nil, tConfig, 0, chanRPC, []byte(`{"stunTimeoutMs":1}`)),
		"CONFIG not JSON":       appendFrame(nil, tConfig, 0, chanPeer, []byte("stun:a")),
		"CONFIG unknown field":  appendFrame(nil, tConfig, 0, chanPeer, []byte(`{"stunTimeoutMs":1,"x":1}`)),
		"CONFIG no timeout":     appendFrame(nil, tConfig, 0, chanPeer, []byte(`{"iceServers":[]}`)),
		"CONFIG long timeout":   appendFrame(nil, tConfig, 0, chanPeer, []byte(`{"stunTimeoutMs":5001}`)),
		"CONFIG wrapping timeout": appendFrame(nil, tConfig, 0, chanPeer,
			[]byte(`{"stunTimeoutMs":18446744073710}`)),
		"CONFIG no URLs": appendFrame(nil, tConfig, 0, chanPeer, []byte(`{"iceServers":[{}],"stunTimeoutMs":1}`)),
		"CONFIG turn:": appendFrame(nil, tConfig, 0, chanPeer,
			[]byte(`{"iceServers":[{"urls":["turn:t.example"]}],"stunTimeoutMs":1}`)),
		"CONFIG stun query": appendFrame(nil, tConfig, 0, chanPeer,
			[]byte(`{"iceServers":[{"urls":["stun:s.example?transport=tcp"]}],"stunTimeoutMs":1}`)),
	}
	for name, input := range cases {
		var out bytes.Buffer
		if err := run(bytes.NewReader(input), &out, options{}); !errors.Is(err, errFrame) {
			t.Errorf("%s: %v", name, err)
		}
	}
}

// Every form the server's settings accept (isRtcStunUrl) parses in Pion too.
func TestConfigAcceptsStunURLs(t *testing.T) {
	for _, url := range []string{"stun:stun.f10code.app:443", "stun:s.example", "stun:203.0.113.1:19302", "stun:[2001:db8::1]:3478", "stun:[::ffff:192.0.2.1]"} {
		payload := []byte(`{"iceServers":[{"urls":["` + url + `"]}],"stunTimeoutMs":1200}`)
		var out bytes.Buffer
		if err := run(bytes.NewReader(appendFrame(nil, tConfig, 0, chanPeer, payload)), &out, options{}); !errors.Is(err, io.EOF) {
			t.Errorf("%s: %v", url, err)
		}
	}
}
