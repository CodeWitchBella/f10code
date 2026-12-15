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
	b = appendFrame(b, tMsgStr, 7, []byte("hello"))
	b = appendFrame(b, tOpen, 0xfffffffe, nil)
	b = appendFrame(b, tMsgBin, 1, make([]byte, maxPayload))
	r := bytes.NewReader(b)
	for _, want := range []frame{{tMsgStr, 7, []byte("hello")}, {tOpen, 0xfffffffe, []byte{}}, {tMsgBin, 1, make([]byte, maxPayload)}} {
		got, err := readFrame(r)
		if err != nil || got.t != want.t || got.peer != want.peer || !bytes.Equal(got.payload, want.payload) {
			t.Fatalf("got %v %d %d (%d bytes), want %d %d (%d bytes)", err, got.t, got.peer, len(got.payload), want.t, want.peer, len(want.payload))
		}
	}
	if _, err := readFrame(r); err != io.EOF {
		t.Fatalf("after the last frame: %v", err)
	}
}

func TestMalformedFrames(t *testing.T) {
	header := func(n uint32) []byte { return binary.BigEndian.AppendUint32(nil, n) }
	cases := map[string][]byte{
		"shorter than its header": append(header(4), 0, 0, 0, 0, 0),
		"over the payload cap":    append(header(5+maxPayload+1), make([]byte, 5+maxPayload+1)...),
		"truncated payload":       append(header(10), tSendStr, 0, 0, 0, 1, 'a'),
	}
	for name, input := range cases {
		if _, err := readFrame(bytes.NewReader(input)); !errors.Is(err, errFrame) {
			t.Errorf("%s: %v", name, err)
		}
	}
}

func TestRunRejectsBadInput(t *testing.T) {
	cases := map[string][]byte{
		"unknown type":     appendFrame(nil, 42, 1, nil),
		"peer 0":           appendFrame(nil, tClose, 0, nil),
		"short SET_LOW":    appendFrame(nil, tSetLow, 1, []byte{1}),
		"a sidecar's type": appendFrame(nil, tAnswer, 1, nil),
		"OFFER, no flags":  appendFrame(nil, tOffer, 1, nil),
		"unknown flag":     appendFrame(nil, tOffer, 1, []byte{0x80, 'v'}),
	}
	for name, input := range cases {
		var out bytes.Buffer
		if err := run(bytes.NewReader(input), &out, options{}); !errors.Is(err, errFrame) {
			t.Errorf("%s: %v", name, err)
		}
	}
}
