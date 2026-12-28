package main

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

// The MotorScope interface is meant to be reachable over an OBD adapter too,
// so it must also be offered on the vehicle interfaces, not only the hotspot.
func TestVehicleLinkOnByDefault(t *testing.T) {
	if !defaults().VehicleLink {
		t.Fatal("the vehicle-interface (OBD) MotorScope link should be on by default")
	}
}

func loopbackLink() link {
	ip, n, _ := net.ParseCIDR("127.0.0.1/8")
	return link{Name: "", IP: ip.To4(), Network: n} // no device confinement in tests (cross-platform)
}

func TestVehicleLinkServesHistoryAndReleasesFirewall(t *testing.T) {
	n := newFakeNft()
	s := newService(defaults())
	s.firewall = newFirewall(n.run)
	s.vin = linkTestVIN
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	s.syncVehicleLink(ctx, []link{loopbackLink()})
	defer s.syncVehicleLink(ctx, nil)

	st := s.snapshot().Link
	if len(st.VehicleAddresses) != 1 {
		t.Fatalf("vehicle addresses not reported: %+v", st.VehicleAddresses)
	}
	if c := n.count(); c != 1 {
		t.Fatalf("one firewall rule expected for the vehicle interface, got %d", c)
	}
	addr := st.VehicleAddresses[0]

	// The same read-only interface answers over the vehicle interface, and
	// names the addresses it listens on so a car test can find them.
	res, e := http.Get("http://" + addr + linkInfoPath)
	if e != nil {
		t.Fatal(e)
	}
	var v map[string]interface{}
	json.NewDecoder(res.Body).Decode(&v)
	res.Body.Close()
	if res.StatusCode != 200 || v["platform"] != "MGU" || v["service"] != "diag-link" {
		t.Fatalf("info over the vehicle interface: %d %v", res.StatusCode, v)
	}
	vl, ok := v["vehicleLink"].([]interface{})
	if !ok || len(vl) != 1 || vl[0] != addr {
		t.Fatalf("vehicleLink addresses not in info: %v", v["vehicleLink"])
	}

	// A browser (sends Origin) is refused here as well.
	req, _ := http.NewRequest("GET", "http://"+addr+linkInfoPath, nil)
	req.Header.Set("Origin", "http://x.test")
	r2, e := http.DefaultClient.Do(req)
	if e != nil {
		t.Fatal(e)
	}
	code := r2.StatusCode
	r2.Body.Close()
	if code != 403 {
		t.Fatalf("a browser must be refused over the vehicle interface too: %d", code)
	}

	// Stopping releases the firewall rule and clears the addresses; the
	// diagnostic rules are not ours to touch and stay untouched.
	s.syncVehicleLink(ctx, nil)
	if c := n.count(); c != 0 {
		t.Fatalf("firewall rule not released on stop: %d", c)
	}
	if len(s.snapshot().Link.VehicleAddresses) != 0 {
		t.Fatal("vehicle addresses not cleared on stop")
	}
	s.syncVehicleLink(ctx, nil) // idempotent
}

// With the port turned off, nothing is opened and the firewall is untouched.
func TestVehicleLinkOffOpensNothing(t *testing.T) {
	n := newFakeNft()
	s := newService(defaults())
	s.config.VehicleLink = false
	s.firewall = newFirewall(n.run)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	s.syncVehicleLink(ctx, []link{loopbackLink()})
	if len(s.snapshot().Link.VehicleAddresses) != 0 || n.count() != 0 {
		t.Fatal("vehicle link opened while disabled")
	}
}

// While the service is switched off, the interface answers nothing, at once,
// not only after the run loop closes the listeners on its next pass.
func TestLinkRefusedWhileDisabled(t *testing.T) {
	s, h := linkTestService(linkTestVIN)
	s.status.Enabled = false
	w := httptest.NewRecorder()
	h.ServeHTTP(w, httptest.NewRequest("GET", linkInfoPath, nil))
	if w.Code != 503 {
		t.Fatalf("a disabled service must refuse info, got %d", w.Code)
	}
	if code, _ := ask(h, linkTestVIN, false); code != 503 {
		t.Fatalf("a disabled service must refuse the history, got %d", code)
	}
	s.status.Enabled = true
	w = httptest.NewRecorder()
	h.ServeHTTP(w, httptest.NewRequest("GET", linkInfoPath, nil))
	if w.Code != 200 {
		t.Fatalf("enabled again, info should answer, got %d", w.Code)
	}
}

// One interface that cannot open its port is tried again on its own. What runs
// on the other one, such as reading the VIN, must not be cut off for that.
func TestVehicleLinkRetryLeavesTheOthersAlone(t *testing.T) {
	blocker, e := net.Listen("tcp4", "127.0.0.2:0")
	if e != nil {
		t.Skip("second loopback address not available")
	}
	n := newFakeNft()
	s := newService(defaults())
	s.config.LinkPort = blocker.Addr().(*net.TCPAddr).Port
	s.firewall = newFirewall(n.run)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	second := loopbackLink()
	second.IP = net.IPv4(127, 0, 0, 2).To4()
	routes := []link{loopbackLink(), second}
	s.syncVehicleLink(ctx, routes)
	defer s.syncVehicleLink(ctx, nil)
	if got := s.snapshot().Link.VehicleAddresses; len(got) != 1 || n.count() != 1 {
		t.Fatalf("one of two should be open: %v, %d rules", got, n.count())
	}
	running, e := net.Dial("tcp4", s.snapshot().Link.VehicleAddresses[0])
	if e != nil {
		t.Fatal(e)
	}
	defer running.Close()
	io.WriteString(running, "GET "+linkInfoPath+" HTTP/1.1\r\nHost: x\r\n") // unfinished
	time.Sleep(50 * time.Millisecond)

	s.syncVehicleLink(ctx, routes) // too early for another try
	blocker.Close()
	for key := range s.vehicleRetry {
		s.vehicleRetry[key] = time.Time{}
	}
	s.syncVehicleLink(ctx, routes)
	if got := s.snapshot().Link.VehicleAddresses; len(got) != 2 || n.count() != 2 {
		t.Fatalf("the second one was not opened: %v, %d rules", got, n.count())
	}
	io.WriteString(running, "\r\n")
	running.SetReadDeadline(time.Now().Add(3 * time.Second))
	res, e := http.ReadResponse(bufio.NewReader(running), nil)
	if e != nil || res.StatusCode != 200 {
		t.Fatalf("the running request was cut off: %v", e)
	}
	if c := countEvents(s, "vehicle_link_port_unavailable"); c != 1 {
		t.Fatalf("the failure should be in the log once, got %d", c)
	}
}

// From outside a refused device only sees a dead line, so the log has to say it.
func TestRefusedDeviceIsLogged(t *testing.T) {
	s := newService(defaults())
	s.firewall = nil
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	l := loopbackLink()
	_, l.Network, _ = net.ParseCIDR("172.16.74.0/24")
	s.syncVehicleLink(ctx, []link{l})
	defer s.syncVehicleLink(ctx, nil)
	for i := 0; i < 3; i++ {
		if res, e := http.Get("http://" + s.snapshot().Link.VehicleAddresses[0] + linkInfoPath); e == nil {
			res.Body.Close()
			t.Fatal("a device from another network was answered")
		}
	}
	if c := countEvents(s, "motorscope_peer_refused"); c != 1 {
		t.Fatalf("expected one log entry, got %d", c)
	}
}

func countEvents(s *service, code string) int {
	s.mu.Lock()
	defer s.mu.Unlock()
	c := 0
	for _, e := range s.events {
		if e.Code == code {
			c++
		}
	}
	return c
}
