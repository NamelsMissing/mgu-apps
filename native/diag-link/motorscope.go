package main

import (
	"context"
	"encoding/json"
	"io"
	"mime"
	"net"
	"net/http"
	"strconv"
	"sync"
	"time"
)

// Diag Link interface v1 for MotorScope: plain HTTP/1.1 with JSON on the car
// hotspot and, for an OBD adapter, the vehicle-interface address; port 18780. It is read-only and separate from the
// diagnostic ports; a request here never sends anything to the vehicle except
// the VIN read this service already uses to identify the car.
//
//   GET  /diaglink/v1/info             what answers here (contains no VIN)
//   POST /diaglink/v1/service-history  {"vin":"...","refresh":true|false}
//
// The VIN in the request ties the answer to the car MotorScope is connected
// to. The VIN is no secret on the car's own networks (vehicle identification
// reports it), so access control is physical reach: each listener is bound to
// one interface and answers only that interface's subnet, with one tagged
// firewall rule each - the hotspot, and (for OBD) the vehicle interfaces.
// Pages in a browser are refused.

const (
	linkAPI            = 1
	linkPlatform       = "MGU"
	linkInfoPath       = "/diaglink/v1/info"
	linkHistoryPath    = "/diaglink/v1/service-history"
	maxLinkRequest     = 1024
	maxLinkConnections = 8
)

type linkHistoryInfo struct {
	State  string `json:"state"`
	ReadAt string `json:"readAt,omitempty"`
	Count  int    `json:"count"`
}

type linkStatus struct {
	Address          string          `json:"address"`
	History          linkHistoryInfo `json:"history"`
	LastSync         string          `json:"lastSync,omitempty"`
	Syncs            uint64          `json:"syncs"`
	VehicleAddresses []string        `json:"vehicleAddresses,omitempty"`
}

func stamp(t time.Time) string {
	if t.IsZero() {
		return ""
	}
	return t.UTC().Format(time.RFC3339)
}

func (s *service) linkSnapshot() linkStatus {
	h := s.history.snapshot()
	s.mu.Lock()
	defer s.mu.Unlock()
	var vehicle []string
	for _, v := range s.vehicleLinks {
		vehicle = append(vehicle, v.addr)
	}
	return linkStatus{Address: s.linkAddress, LastSync: stamp(s.lastSync), Syncs: s.syncs, VehicleAddresses: vehicle,
		History: linkHistoryInfo{State: h.State, ReadAt: stamp(h.ReadAt), Count: h.Count}}
}

// vehicleVIN is the VIN this service has read from the car. It stays valid
// for the life of the process: a head unit does not change cars while it runs.
func (s *service) vehicleVIN() string { s.mu.Lock(); defer s.mu.Unlock(); return s.vin }

// identifyVehicle reads the VIN once in the background when nobody asked for
// it yet. It reports whether that is still running.
func (s *service) identifyVehicle(ctx context.Context) bool {
	s.mu.Lock()
	running := s.identifying
	failed := !s.lastProbeFailure.IsZero() && time.Since(s.lastProbeFailure) < failedRouteCooldown
	busy := s.client != nil
	start := !running && !failed && !busy
	if start {
		s.identifying = true
	}
	s.mu.Unlock()
	if start {
		go func() {
			defer func() { s.mu.Lock(); s.identifying = false; s.mu.Unlock() }()
			s.probe(ctx, false)
		}()
	}
	// While a diagnostic client connects, its own session identifies the car.
	return start || running || busy
}

func (s *service) linkHandler(ctx context.Context) http.Handler {
	respond := func(w http.ResponseWriter, code int, v map[string]interface{}) {
		v["service"], v["api"] = "diag-link", linkAPI
		b, _ := json.Marshal(v)
		w.Header().Set("Content-Type", "application/json")
		// Always a length, never chunked: simple clients can detect a cut answer.
		w.Header().Set("Content-Length", strconv.Itoa(len(b)))
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.WriteHeader(code)
		w.Write(b)
	}
	fail := func(w http.ResponseWriter, code int, reason string) {
		respond(w, code, map[string]interface{}{"error": reason})
	}
	mux := http.NewServeMux()
	mux.HandleFunc(linkInfoPath, func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "GET" {
			fail(w, 405, "method")
			return
		}
		st, link := s.snapshot(), s.linkSnapshot()
		respond(w, 200, map[string]interface{}{"version": version, "platform": linkPlatform, "features": []string{"diagnostics", "service-history"},
			"diagnostics":  map[string]interface{}{"protocol": "HSFZ", "port": s.config.TCPPort, "discoveryPort": s.config.DiscoveryPort, "readOnly": true, "clientConnected": st.Client},
			"appConnected": st.AppRelay, "history": link.History, "vehicleLink": link.VehicleAddresses})
	})
	mux.HandleFunc(linkHistoryPath, func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "POST" {
			fail(w, 405, "method")
			return
		}
		if kind, _, e := mime.ParseMediaType(r.Header.Get("Content-Type")); e != nil || kind != "application/json" {
			fail(w, 415, "content_type")
			return
		}
		var q struct {
			VIN     string `json:"vin"`
			Refresh bool   `json:"refresh"`
		}
		b, e := io.ReadAll(io.LimitReader(r.Body, maxLinkRequest+1))
		if e != nil || len(b) > maxLinkRequest || json.Unmarshal(b, &q) != nil || !validVIN(q.VIN) {
			fail(w, 400, "request")
			return
		}
		state := func(v map[string]interface{}) {
			v["platform"], v["at"] = linkPlatform, stamp(time.Now())
			respond(w, 200, v)
		}
		vin := s.vehicleVIN()
		if vin == "" {
			if s.identifyVehicle(ctx) {
				state(map[string]interface{}{"state": "identifying"})
			} else {
				state(map[string]interface{}{"state": "error", "code": "vehicle_not_identified"})
			}
			return
		}
		if vin != q.VIN {
			s.record("motorscope_other_vehicle")
			fail(w, 403, "other_vehicle")
			return
		}
		if s.currentRelay() == nil || (q.Refresh && !s.refreshHistory()) {
			state(map[string]interface{}{"state": "error", "code": "app_not_running"})
			return
		}
		h := s.history.snapshot()
		if h.State == "none" { // nothing read since the app connected
			s.refreshHistory()
			h = s.history.snapshot()
		}
		switch h.State {
		case "ok":
			s.mu.Lock()
			s.lastSync = time.Now()
			s.syncs++
			s.mu.Unlock()
			s.record("motorscope_history_sent")
			state(map[string]interface{}{"state": "ok", "readAt": stamp(h.ReadAt), "status": h.Status, "sets": h.Sets})
		case "error":
			state(map[string]interface{}{"state": "error", "code": h.Code})
		default:
			state(map[string]interface{}{"state": "reading"})
		}
	})
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Native apps send no Origin. A web page opened on a phone in the
		// hotspot must not reach this interface.
		if r.Header.Get("Origin") != "" {
			fail(w, 403, "browser")
			return
		}
		if !s.enabled() {
			fail(w, 503, "disabled")
			return
		}
		mux.ServeHTTP(w, r)
	})
}

// hotspotListener drops peers outside the hotspot subnet and bounds how many
// connections are open at once.
type hotspotListener struct {
	net.Listener
	network *net.IPNet
	slots   chan struct{}
	refused func() // a device outside the network was turned away
}

type hotspotConn struct {
	net.Conn
	release func()
}

func (c hotspotConn) Close() error { e := c.Conn.Close(); c.release(); return e }

func (l hotspotListener) Accept() (net.Conn, error) {
	for {
		c, e := l.Listener.Accept()
		if e != nil {
			return nil, e
		}
		if !peerInNetwork(c.RemoteAddr(), l.network) {
			c.Close()
			if l.refused != nil {
				l.refused()
			}
			continue
		}
		select {
		case l.slots <- struct{}{}:
			return hotspotConn{c, sync.OnceFunc(func() { <-l.slots })}, nil
		default:
			c.Close()
		}
	}
}

func (s *service) serveLink(ctx context.Context, ln net.Listener, network *net.IPNet) {
	server := &http.Server{Handler: s.linkHandler(ctx), ReadHeaderTimeout: 3 * time.Second, ReadTimeout: 5 * time.Second,
		WriteTimeout: 10 * time.Second, IdleTimeout: 10 * time.Second, MaxHeaderBytes: 4096}
	go func() { <-ctx.Done(); server.Close() }()
	// Otherwise it looks like a dead line from outside. Accept runs in one
	// goroutine, so the time needs no lock; once a minute keeps the log usable.
	var last time.Time
	refused := func() {
		if time.Since(last) > time.Minute {
			last = time.Now()
			s.record("motorscope_peer_refused")
		}
	}
	server.Serve(hotspotListener{ln, network, make(chan struct{}, maxLinkConnections), refused})
}
