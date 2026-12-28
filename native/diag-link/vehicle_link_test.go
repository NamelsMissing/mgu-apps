package main

import (
	"context"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"testing"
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

	s.startVehicleLink(ctx, []link{loopbackLink()})
	defer s.stopVehicleLink()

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
	s.stopVehicleLink()
	if c := n.count(); c != 0 {
		t.Fatalf("firewall rule not released on stop: %d", c)
	}
	if len(s.snapshot().Link.VehicleAddresses) != 0 {
		t.Fatal("vehicle addresses not cleared on stop")
	}
	s.stopVehicleLink() // idempotent
}

// With the port turned off, nothing is opened and the firewall is untouched.
func TestVehicleLinkOffOpensNothing(t *testing.T) {
	n := newFakeNft()
	s := newService(defaults())
	s.config.VehicleLink = false
	s.firewall = newFirewall(n.run)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	s.startVehicleLink(ctx, []link{loopbackLink()})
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
