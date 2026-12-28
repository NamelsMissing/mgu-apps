package main

import (
	"context"
	"errors"
	"net"
	"testing"
	"time"
)

const otherWayVIN = "WBA12345678901234"

// The hotspot was on and is off again: over the OBD adapter the car must still
// be identified, without waiting for the hotspot or a restart.
func TestVINIsReadableAfterTheHotspotWentAway(t *testing.T) {
	s := newService(defaults())
	s.firewall = nil
	hotspot, off := context.WithCancel(context.Background())
	s.tasuContext, s.cancelListeners = hotspot, off
	s.newTASU = func(context.Context) (vehicle, error) { return newVINVehicle(otherWayVIN), nil }
	s.hotspotMAC = func() (net.HardwareAddr, error) { return net.HardwareAddr{2, 0, 0, 0, 0, 1}, nil }
	s.resolve = s.discoverTASU
	s.stopListeners()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if _, e := s.probe(ctx, true); e != nil {
		t.Fatalf("no identification once the hotspot is off: %v", e)
	}
	if s.vehicleVIN() != otherWayVIN {
		t.Fatalf("VIN not kept: %q", s.vehicleVIN())
	}
}

// The hotspot MAC only completes the ENET identification for clients in the
// hotspot. A VIN that was read is valid without it.
func TestVINIsKeptWithoutAHotspotInterface(t *testing.T) {
	s := newService(defaults())
	s.newTASU = func(context.Context) (vehicle, error) { return newVINVehicle(otherWayVIN), nil }
	s.hotspotMAC = func() (net.HardwareAddr, error) { return nil, errors.New("no such network interface") }
	s.resolve = s.discoverTASU
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	s.probe(ctx, true)
	if s.vehicleVIN() != otherWayVIN {
		t.Fatalf("the VIN was read but thrown away: %q", s.vehicleVIN())
	}
}
