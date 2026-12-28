package main

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net"
	"sync/atomic"
	"testing"
	"time"
)

func warmService(t *testing.T) (*service, context.Context) {
	t.Helper()
	s := newService(defaults())
	s.firewall = nil
	s.config.TCPPort, s.config.DiscoveryPort, s.config.LinkPort = 0, 0, 0
	s.hotspotMAC = func() (net.HardwareAddr, error) { return net.HardwareAddr{2, 0, 0, 0, 0, 1}, nil }
	s.resolve = s.discoverTASU
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	svc, app := net.Pipe()
	t.Cleanup(func() { app.Close() })
	startFakeApp(t, app, otherWayVIN)
	s.attachRelay(ctx, svc) // the app connects first, there is no hotspot yet
	return s, ctx
}

func waitFor(t *testing.T, what string, ok func() bool) {
	t.Helper()
	for deadline := time.Now().Add(3 * time.Second); !ok(); time.Sleep(5 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatal(what)
		}
	}
}

// Seen in the car on 1.4.2: the hotspot came up after the app, the VIN was read
// only when MotorScope searched, and the answer was six seconds late.
func TestHotspotAfterAppReadsIdentityInAdvance(t *testing.T) {
	s, ctx := warmService(t)
	cached := func() bool { _, ok := s.cachedGateway(); return ok }
	for round := 0; round < 2; round++ { // the hotspot may also come back later
		if e := s.startListeners(ctx, loopbackLink()); e != nil {
			t.Fatal(e)
		}
		waitFor(t, "no identity before the first search", cached)
		s.stopListeners()
		if cached() {
			t.Fatal("identity survived the end of the hotspot")
		}
	}
}

func TestFailedReadInAdvanceDoesNotDelayTheFirstSearch(t *testing.T) {
	s, ctx := warmService(t)
	var calls atomic.Int32
	s.resolve = func(context.Context) (gateway, error) { calls.Add(1); return gateway{}, errors.New("ignition off") }
	s.warmRoute(ctx, false)
	s.probe(ctx, false)
	if calls.Load() != 2 {
		t.Fatalf("the first search was refused, %d reads", calls.Load())
	}
	s.probe(ctx, false)
	if calls.Load() != 2 {
		t.Fatal("the cooldown after a failed search is gone")
	}
}

// A phone that gave up and searches again while the VIN is still being read:
// the abandoned connections must not cost the new one its place.
func TestSearchAgainWhileTheIdentityIsRead(t *testing.T) {
	s, ctx := warmService(t)
	read := make(chan struct{})
	s.resolve = func(c context.Context) (gateway, error) { <-read; return s.discoverTASU(c) }
	if e := s.startListeners(ctx, loopbackLink()); e != nil {
		t.Fatal(e)
	}
	defer s.stopListeners()
	connect := func() net.Conn {
		c, e := net.Dial("tcp4", s.snapshot().Address)
		if e != nil {
			t.Fatal(e)
		}
		time.Sleep(50 * time.Millisecond)
		return c
	}
	connect().Close()
	connect().Close()
	c := connect()
	defer c.Close()
	alive := []byte{0, 0, 0, 2, 0, 0x12, 0xf4, 0x10}
	if _, e := c.Write(alive); e != nil {
		t.Fatal(e)
	}
	time.Sleep(3500 * time.Millisecond) // the car needs about six seconds
	close(read)
	c.SetReadDeadline(time.Now().Add(3 * time.Second))
	answer := make([]byte, 8)
	if _, e := io.ReadFull(c, answer); e != nil || !bytes.Equal(answer, frame(2, alive[6:])) {
		t.Fatalf("the current search was dropped: %x %v", answer, e)
	}
}
