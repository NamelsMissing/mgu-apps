package main

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"sync"
	"time"
)

type vehicle interface {
	ReadFrame() ([]byte, error)
	WriteFrame([]byte) error
	Close() error
}

type gatewaySession struct{ net.Conn }

type leasedVehicle struct {
	vehicle
	release func()
	once    sync.Once
}

func (v *leasedVehicle) Close() error { e := v.vehicle.Close(); v.once.Do(v.release); return e }

func (g gatewaySession) ReadFrame() ([]byte, error) { return readFrame(g.Conn) }
func (g gatewaySession) WriteFrame(b []byte) error {
	g.SetWriteDeadline(time.Now().Add(10 * time.Second))
	return writeAll(g.Conn, b)
}

func writeAll(w io.Writer, b []byte) error {
	for len(b) != 0 {
		n, e := w.Write(b)
		if e != nil {
			return e
		}
		if n == 0 {
			return io.ErrShortWrite
		}
		b = b[n:]
	}
	return nil
}

type status struct {
	ClientIP               string          `json:"clientIp,omitempty"`
	TASUTrace              tasuTrace       `json:"tasuTrace"`
	DME                    dmeReadEvidence `json:"dmeReads"`
	LastDeniedIdentifier   string          `json:"lastDeniedIdentifier,omitempty"`
	Version                string          `json:"version"`
	Enabled                bool            `json:"enabled"`
	State                  string          `json:"state"`
	Hotspot                string          `json:"hotspot"`
	Address                string          `json:"address"`
	Backend                string          `json:"backend"`
	Client                 bool            `json:"clientConnected"`
	LastError              string          `json:"lastError,omitempty"`
	Requests               uint64          `json:"requests"`
	Responses              uint64          `json:"responses"`
	Capabilities           []string        `json:"capabilities"`
	Validation             string          `json:"validation"`
	Firewall               string          `json:"firewall"`
	ExpectedHotspot        string          `json:"expectedHotspot"`
	TCPAccepted            uint64          `json:"tcpAccepted"`
	TCPRejected            uint64          `json:"tcpRejected"`
	TCPReplaced            uint64          `json:"tcpReplaced"`
	DiscoveryWriteFailures uint64          `json:"discoveryWriteFailures"`
	DiscoveryInvalid       uint64          `json:"discoveryInvalid"`
	DiscoveryRequests      uint64          `json:"discoveryRequests"`
	DiscoveryReplies       uint64          `json:"discoveryReplies"`
	TASU                   string          `json:"tasu"`
	TASURoute              string          `json:"tasuRoute,omitempty"`
	AppRelay               bool            `json:"appRelay"`
	TASUError              string          `json:"tasuError,omitempty"`
	TASUVINError           string          `json:"tasuVinError,omitempty"`
	TASUVINTarget          string          `json:"tasuVinTarget,omitempty"`
	TASUVINNRC             string          `json:"tasuVinNrc,omitempty"`
	DeniedRequests         uint64          `json:"deniedRequests"`
	Link                   linkStatus      `json:"motorscope"`
	LastDeniedService      string          `json:"lastDeniedService,omitempty"`
}

type service struct {
	mu                sync.Mutex
	probeGate         chan struct{}
	config            config
	status            status
	operations        []diagnosticOperation
	events            []event
	current           gateway
	gatewayAt         time.Time
	lastProbeFailure  time.Time
	probeFailure      error
	client            net.Conn
	nextClient        net.Conn // newest connection waiting in takeOver
	cancelListeners   context.CancelFunc
	resolve           func(context.Context) (gateway, error)
	open              func(context.Context, gateway) (vehicle, error)
	firewall          *firewall
	tasuMu            sync.Mutex
	tasu              vehicle
	appRelay          *tasuRelay
	discoveryProbing  bool
	newTASU           func(context.Context) (vehicle, error)
	hotspotMAC        func() (net.HardwareAddr, error)
	tasuContext       context.Context
	vinAttemptTimeout time.Duration
	history           *historyStore
	vin               string // read from the car, for the MotorScope interface
	identifying       bool
	linkAddress       string
	lastSync          time.Time
	syncs             uint64
	vehicleLinks      []vehicleListener
	vehicleRetry      map[string]time.Time // only used by run
}

type event struct {
	Time string `json:"time"`
	Code string `json:"code"`
}

func newService(c config) *service {
	s := &service{config: c, history: newHistoryStore(), probeGate: make(chan struct{}, 1), status: status{
		Version: version, Enabled: true, State: "waiting_hotspot", Backend: "unverified",
		Capabilities: []string{"bm3_protocol", "diagnostic_reads", "connection_sessions", "dme_metadata_reads", "bounded_dynamic_memory_probe", "hsfz_keepalive", "tasu_app_relay", "tcp_vehicle_identification", "motorscope_service_history"},
		Validation:   "ENET transport tested in simulation; BimmerLink compatibility unverified on a vehicle",
	}}
	s.firewall = newFirewall(runNFT)
	s.status.ExpectedHotspot = c.HotspotInterface
	s.newTASU = s.openTASU
	s.hotspotMAC = func() (net.HardwareAddr, error) {
		i, e := net.InterfaceByName(c.HotspotInterface)
		if e != nil {
			return nil, e
		}
		return i.HardwareAddr, nil
	}
	s.resolve = s.resolveVehicle
	s.open = func(ctx context.Context, g gateway) (vehicle, error) {
		if g.Backend == "tasu" {
			return s.ensureTASU(ctx)
		}
		release, e := s.firewall.acquire(gatewayRules(g, c.GatewayPort))
		if e != nil {
			return nil, errFirewall
		}
		n, e := dialGateway(ctx, g, c.GatewayPort)
		if e != nil {
			release()
			return nil, e
		}
		return &leasedVehicle{vehicle: gatewaySession{n}, release: release}, nil
	}
	return s
}

func (s *service) record(code string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.events = append(s.events, event{time.Now().UTC().Format(time.RFC3339Nano), code})
	if len(s.events) > 100 {
		s.events = s.events[len(s.events)-100:]
	}
}

func (s *service) fail(code string) {
	s.mu.Lock()
	s.status.LastError = code
	s.mu.Unlock()
	s.record(code)
}

func (s *service) enabled() bool { s.mu.Lock(); defer s.mu.Unlock(); return s.status.Enabled }

func (s *service) snapshot() status {
	s.mu.Lock()
	st := s.status
	if s.client != nil {
		st.ClientIP, _, _ = net.SplitHostPort(s.client.RemoteAddr().String())
	}
	s.mu.Unlock()
	st.Link = s.linkSnapshot()
	if s.firewall != nil {
		st.Firewall = s.firewall.snapshot()
	}
	return st
}

const failedRouteCooldown = 30 * time.Second

// A real ENET gateway is re-discovered after 30 seconds. A TASU identity is
// the VIN this head unit already validated; it stays valid until the hotspot
// binding, the app relay or the TASU transport goes away.
const gatewayCacheTTL = 30 * time.Second

func (s *service) cachedLocked() bool {
	if s.current.Address == "" {
		return false
	}
	if s.current.Backend == "tasu" {
		return true
	}
	return time.Since(s.gatewayAt) < gatewayCacheTTL
}

func (s *service) cachedGateway() (gateway, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.client != nil || !s.cachedLocked() {
		return gateway{}, false
	}
	return s.current, true
}

var errDiagnosticClientActive = errors.New("diagnostic client owns the vehicle response stream")

// This protects readers inside the bridge, not TASU access by other HU apps.
// The cross-process coordinator still releases after each transaction.
func (s *service) lockProbe(ctx context.Context) error {
	if e := ctx.Err(); e != nil {
		return e
	}
	select {
	case s.probeGate <- struct{}{}:
		if e := ctx.Err(); e != nil {
			s.unlockProbe()
			return e
		}
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}
func (s *service) unlockProbe()       { <-s.probeGate }
func (s *service) clientActive() bool { s.mu.Lock(); defer s.mu.Unlock(); return s.client != nil }
func (s *service) probe(ctx context.Context, fresh bool) (gateway, error) {
	if s.clientActive() {
		return gateway{}, errDiagnosticClientActive
	}
	if e := s.lockProbe(ctx); e != nil {
		return gateway{}, e
	}
	defer s.unlockProbe()
	if s.clientActive() {
		return gateway{}, errDiagnosticClientActive
	}
	return s.probeLocked(ctx, fresh)
}

func (s *service) probeLocked(ctx context.Context, fresh bool) (gateway, error) {
	if e := ctx.Err(); e != nil {
		return gateway{}, e
	}
	s.mu.Lock()
	if !fresh && s.cachedLocked() {
		g := s.current
		s.mu.Unlock()
		return g, nil
	}
	if !fresh && time.Since(s.lastProbeFailure) < failedRouteCooldown {
		err := s.probeFailure
		s.mu.Unlock()
		return gateway{}, err
	}
	s.mu.Unlock()
	g, e := s.resolve(ctx)
	if e != nil {
		s.mu.Lock()
		s.current = gateway{}
		if ctx.Err() == nil {
			s.lastProbeFailure = time.Now()
			s.probeFailure = e
		}
		s.status.Backend = "unverified"
		s.mu.Unlock()
		if errors.Is(e, errVehicleUnavailable) {
			s.fail("gateway_and_tasu_unavailable")
		} else if errors.Is(e, errFirewall) {
			s.fail("vehicle_firewall_failed")
		} else {
			s.fail("gateway_unreachable_or_ambiguous")
		}
		return gateway{}, e
	}
	s.mu.Lock()
	if err := ctx.Err(); err != nil {
		s.mu.Unlock()
		return gateway{}, err
	}
	s.current = g
	if vin, ok := identification(g.Identification); ok && validVIN(vin) {
		s.vin = vin
	}
	s.lastProbeFailure = time.Time{}
	s.probeFailure = nil
	s.gatewayAt = time.Now()
	if g.Backend == "tasu" {
		s.status.Backend = "tasu_vin_verified"
	} else {
		s.status.Backend = "gateway_discovered"
	}
	s.status.LastError = ""
	s.mu.Unlock()
	s.record("gateway_discovered")
	return g, nil
}

func (s *service) run(ctx context.Context) error {
	tick := time.NewTicker(time.Second)
	defer tick.Stop()
	var binding string
	var retryAfter, refreshAfter time.Time
	refreshFailed := false
	defer s.firewall.close()
	defer s.stopListeners()
	defer s.syncVehicleLink(ctx, nil)
	for {
		st := s.snapshot()
		available := links([]string{s.config.HotspotInterface})
		var h link
		for _, l := range available {
			if l.Name == s.config.HotspotInterface {
				if h.Name != "" {
					h = link{}
					break
				}
				h = l
			}
		}
		key := ""
		if st.Enabled && h.Name != "" {
			ap := true
			if s.config.RequireHotspotAP {
				ap, _ = isHotspotAP(h.Name)
			}
			if ap {
				key = h.Name + "/" + h.IP.String() + "/" + itoa(h.Index)
			} else {
				s.mu.Lock()
				s.status.LastError = "hotspot_ap_mode_unavailable"
				s.mu.Unlock()
			}
		}
		if key != binding && (key == "" || time.Now().After(retryAfter)) {
			s.stopListeners()
			binding = ""
			if key != "" {
				if e := s.startListeners(ctx, h); e != nil {
					if errors.Is(e, errFirewall) {
						s.fail("hotspot_firewall_failed")
					} else {
						s.fail("hotspot_bind_failed")
					}
					s.mu.Lock()
					s.status.State = "network_error"
					s.mu.Unlock()
					retryAfter = time.Now().Add(5 * time.Second)
				} else {
					binding = key
					refreshAfter = time.Now().Add(30 * time.Second)
				}
			}
		}
		if (binding != "" || len(st.Link.VehicleAddresses) > 0) && time.Now().After(refreshAfter) {
			e := s.firewall.refresh()
			if e != nil && binding == "" && !refreshFailed {
				s.record("vehicle_link_firewall_unavailable")
			}
			refreshFailed = e != nil
			if e != nil && binding != "" {
				s.stopListeners()
				binding = ""
				retryAfter = time.Now().Add(5 * time.Second)
				s.fail("hotspot_firewall_failed")
				s.mu.Lock()
				s.status.State = "network_error"
				s.mu.Unlock()
			}
			refreshAfter = time.Now().Add(30 * time.Second)
		}
		// A disable/re-enable between ticks still needs to recreate listeners.
		if key != "" && key == binding {
			s.mu.Lock()
			stopped := s.cancelListeners == nil
			s.mu.Unlock()
			if stopped {
				binding = ""
			}
		}
		if key == "" {
			s.mu.Lock()
			if s.status.Enabled {
				s.status.State = "waiting_hotspot"
			} else {
				s.status.State = "disabled"
			}
			s.mu.Unlock()
		}
		// The MotorScope interface on the vehicle interfaces (OBD), independent
		// of the hotspot: a plugged-in adapter has no hotspot. Best-effort.
		var veh []link
		if st.Enabled {
			veh = links(s.config.VehicleInterfaces)
		}
		s.syncVehicleLink(ctx, veh)
		select {
		case <-ctx.Done():
			return nil
		case <-tick.C:
		}
	}
}

func (s *service) stopListeners() {
	s.mu.Lock()
	cancel := s.cancelListeners
	s.cancelListeners = nil
	c := s.client
	s.status.Address = ""
	s.status.Hotspot = ""
	s.linkAddress = ""
	s.lastProbeFailure = time.Time{}
	s.probeFailure = nil
	s.current = gateway{}
	s.status.Backend = "unverified"
	// Its context ends here. Left in place, no TASU session could be opened any
	// more and the car stayed unidentified over the OBD adapter.
	s.tasuContext = nil
	s.mu.Unlock()
	if cancel != nil {
		cancel()
	}
	if c != nil {
		c.Close()
	}
	s.closeTASU()
	if s.firewall != nil {
		if e := s.firewall.setListeners(nil, 0, 0); e != nil {
			s.fail("firewall_cleanup_failed")
		}
	}
}

// vehicleListener is the MotorScope interface on one vehicle interface.
type vehicleListener struct {
	key, addr string
	stop      func()
}

const vehicleLinkRetry = 15 * time.Second

// syncVehicleLink offers the MotorScope interface (read-only, VIN-bound) on
// exactly these vehicle interfaces, so the service history is reachable over an
// OBD/ENET adapter and not only over the hotspot. Additive and best-effort: the
// diagnostic relay is untouched, and an interface whose port or firewall rule
// does not open is tried again later without disturbing the others. Each
// listener is fenced to its own subnet.
func (s *service) syncVehicleLink(ctx context.Context, routes []link) {
	if s.config.LinkPort <= 0 || !s.config.VehicleLink {
		routes = nil
	}
	wanted := map[string]bool{}
	for _, l := range routes {
		wanted[vehicleLinkKey(l)] = true
	}
	open := map[string]bool{}
	var keep, gone []vehicleListener
	s.mu.Lock()
	for _, v := range s.vehicleLinks {
		if wanted[v.key] {
			keep = append(keep, v)
			open[v.key] = true
		} else {
			gone = append(gone, v)
		}
	}
	s.vehicleLinks = keep
	s.mu.Unlock()
	for _, v := range gone {
		v.stop()
	}
	for key := range s.vehicleRetry {
		if !wanted[key] {
			delete(s.vehicleRetry, key)
		}
	}
	for _, l := range routes {
		key := vehicleLinkKey(l)
		retry, failed := s.vehicleRetry[key]
		if open[key] || time.Now().Before(retry) {
			continue
		}
		v, problem := s.openVehicleLink(ctx, l)
		if problem != "" {
			if !failed { // the log is short, so say it once
				s.record(problem)
			}
			if s.vehicleRetry == nil {
				s.vehicleRetry = map[string]time.Time{}
			}
			s.vehicleRetry[key] = time.Now().Add(vehicleLinkRetry)
			continue
		}
		delete(s.vehicleRetry, key)
		open[key] = true
		s.mu.Lock()
		s.vehicleLinks = append(s.vehicleLinks, v)
		s.mu.Unlock()
		s.record("vehicle_link_listening")
	}
}

func vehicleLinkKey(l link) string { return l.Name + "/" + l.IP.String() + "/" + itoa(l.Index) }

func (s *service) openVehicleLink(parent context.Context, l link) (vehicleListener, string) {
	ctx, cancel := context.WithCancel(parent)
	lc := net.ListenConfig{Control: socketControl(l.Name)}
	ln, e := lc.Listen(ctx, "tcp4", net.JoinHostPort(l.IP.String(), itoa(s.config.LinkPort)))
	if e != nil {
		cancel()
		return vehicleListener{}, "vehicle_link_port_unavailable"
	}
	release := func() {}
	if s.firewall != nil {
		release, e = s.firewall.acquire([]firewallRule{hotspotTCPRule(l, s.config.LinkPort)})
		if e != nil {
			ln.Close()
			cancel()
			return vehicleListener{}, "vehicle_link_firewall_unavailable"
		}
	}
	go s.serveLink(ctx, ln, l.Network)
	return vehicleListener{vehicleLinkKey(l), ln.Addr().String(), func() { cancel(); ln.Close(); release() }}, ""
}

func (s *service) startListeners(parent context.Context, h link) error {
	ctx, cancel := context.WithCancel(parent)
	lc := net.ListenConfig{Control: socketControl(h.Name)}
	tcp, e := lc.Listen(ctx, "tcp4", net.JoinHostPort(h.IP.String(), itoa(s.config.TCPPort)))
	if e != nil {
		cancel()
		return e
	}
	udp, e := listenPacket(ctx, h.Name, net.JoinHostPort("0.0.0.0", itoa(s.config.DiscoveryPort)))
	if e != nil {
		tcp.Close()
		cancel()
		return e
	}
	// The MotorScope interface is an addition: diagnostics keep working when
	// its port cannot be opened.
	var linkListener net.Listener
	var linkPorts []int
	if s.config.LinkPort > 0 {
		if ln, e := lc.Listen(ctx, "tcp4", net.JoinHostPort(h.IP.String(), itoa(s.config.LinkPort))); e == nil {
			linkListener, linkPorts = ln, []int{s.config.LinkPort}
		} else {
			s.record("motorscope_port_unavailable")
		}
	}
	if s.firewall != nil {
		if e = s.firewall.setListeners(&h, s.config.TCPPort, s.config.DiscoveryPort, linkPorts...); e != nil {
			tcp.Close()
			udp.Close()
			if linkListener != nil {
				linkListener.Close()
			}
			cancel()
			s.firewall.setListeners(nil, 0, 0)
			return errFirewall
		}
	}
	s.mu.Lock()
	s.tasuContext = ctx
	s.cancelListeners = cancel
	s.status.Address = tcp.Addr().String()
	s.status.Hotspot = h.Name
	if linkListener != nil {
		s.linkAddress = linkListener.Addr().String()
	}
	s.status.State = "listening_unverified"
	s.status.LastError = ""
	s.mu.Unlock()
	s.record("hotspot_listening")
	go func() { <-ctx.Done(); tcp.Close(); udp.Close() }()
	go s.serveTCP(ctx, tcp, h.Network)
	go s.serveDiscovery(ctx, udp, h.Network)
	if linkListener != nil {
		go s.serveLink(ctx, linkListener, h.Network)
	}
	if s.tasuAllowed() {
		go func() {
			if _, e := s.ensureTASU(ctx); e != nil {
				if ctx.Err() == nil {
					s.record("tasu_helper_unavailable")
				}
				return
			}
			// The app may have connected before the hotspot came up. Without the
			// app this waits for it (attachRelay).
			if s.currentRelay() != nil {
				s.warmRoute(ctx, false)
			}
		}()
	}
	return nil
}

func peerInNetwork(addr net.Addr, n *net.IPNet) bool {
	if n == nil {
		return false
	}
	h, _, e := net.SplitHostPort(addr.String())
	return e == nil && n.Contains(net.ParseIP(h))
}

func (s *service) serveDiscovery(ctx context.Context, pc net.PacketConn, network *net.IPNet) {
	defer pc.Close()
	buf := make([]byte, 4096)
	for {
		n, addr, e := pc.ReadFrom(buf)
		if e != nil {
			return
		}
		if !peerInNetwork(addr, network) {
			continue
		}
		if !isDiscoveryRequest(buf[:n]) {
			s.mu.Lock()
			s.status.DiscoveryInvalid++
			s.mu.Unlock()
			continue
		}
		s.mu.Lock()
		busy := s.client != nil
		enabled := s.status.Enabled
		s.status.DiscoveryRequests++
		s.mu.Unlock()
		if busy || !enabled {
			continue
		}
		reply := func(g gateway, to net.Addr) {
			if _, e := pc.WriteTo(g.Identification, to); e == nil {
				s.mu.Lock()
				s.status.DiscoveryReplies++
				s.mu.Unlock()
			} else {
				s.mu.Lock()
				s.status.DiscoveryWriteFailures++
				s.mu.Unlock()
				s.record("discovery_reply_write_failed")
			}
		}
		if g, ok := s.cachedGateway(); ok {
			reply(g, addr)
			continue
		}
		// Until warmRoute has the identity, a request reads it from the vehicle.
		// No discovery polling. The route check runs beside this loop, so later
		// datagrams (clients retry every second or two) are still answered.
		s.mu.Lock()
		start := !s.discoveryProbing
		s.discoveryProbing = true
		s.mu.Unlock()
		if !start {
			continue
		}
		go func(to net.Addr) {
			g, e := s.probe(ctx, false)
			s.mu.Lock()
			s.discoveryProbing = false
			s.mu.Unlock()
			if e == nil {
				reply(g, to)
			}
		}(addr)
	}
}

// isDiscoveryRequest accepts the empty HSFZ vehicle identification request.
// Some clients pad it or send a short payload; the control word decides.
func isDiscoveryRequest(b []byte) bool {
	if len(b) < 6 || len(b) > 64 || binary.BigEndian.Uint16(b[4:]) != 0x11 {
		return false
	}
	return int(binary.BigEndian.Uint32(b)) == len(b)-6
}

func (s *service) serveTCP(ctx context.Context, ln net.Listener, network *net.IPNet) {
	defer ln.Close()
	for {
		c, e := ln.Accept()
		if e != nil {
			return
		}
		s.mu.Lock()
		if !peerInNetwork(c.RemoteAddr(), network) || !s.status.Enabled {
			s.status.TCPRejected++
			s.mu.Unlock()
			c.Close()
			continue
		}
		if old := s.client; old != nil {
			if !sameHost(old.RemoteAddr(), c.RemoteAddr()) {
				s.status.TCPRejected++
				s.mu.Unlock()
				c.Close()
				continue
			}
			// The same device opens a new diagnostic channel (MotorScope does
			// this after an unanswered request; clients also reconnect after
			// a lost Wi-Fi frame). Its previous connection is stale: end it
			// and hand over instead of refusing the device that owns the bridge.
			s.nextClient = c // only the newest connection is wanted
			s.mu.Unlock()
			go s.takeOver(ctx, old, c)
			continue
		}
		s.acceptLocked(c)
		s.mu.Unlock()
		go s.handleClient(ctx, c)
	}
}

func (s *service) acceptLocked(c net.Conn) {
	s.status.TCPAccepted++
	s.client = c
	s.status.Client = true
	s.status.DME = dmeReadEvidence{}
	s.status.LastDeniedService = ""
	s.status.LastDeniedIdentifier = ""
	s.status.LastError = ""
	s.operations = nil
	s.status.State = "connecting_vehicle"
}

// The old connection may still be waiting for the VIN read (about six seconds in
// the car); it lets go only after that.
const takeOverWait = 15 * time.Second

func (s *service) takeOver(ctx context.Context, old, c net.Conn) {
	old.Close()
	deadline := time.Now().Add(takeOverWait)
	for {
		s.mu.Lock()
		if s.nextClient == c && s.client == nil && s.status.Enabled && ctx.Err() == nil {
			s.nextClient = nil
			s.status.TCPReplaced++
			s.acceptLocked(c)
			s.mu.Unlock()
			s.record("client_replaced")
			go s.handleClient(ctx, c)
			return
		}
		if s.nextClient != c || (s.client != old && s.client != nil) || !s.status.Enabled || ctx.Err() != nil || !time.Now().Before(deadline) {
			s.status.TCPRejected++
			s.mu.Unlock()
			c.Close()
			return
		}
		s.mu.Unlock()
		time.Sleep(20 * time.Millisecond)
	}
}

func sameHost(a, b net.Addr) bool {
	ha, _, e1 := net.SplitHostPort(a.String())
	hb, _, e2 := net.SplitHostPort(b.String())
	return e1 == nil && e2 == nil && ha == hb
}

func (s *service) handleClient(parent context.Context, c net.Conn) {
	ctx, cancel := context.WithCancel(parent)
	defer cancel()
	defer func() {
		c.Close()
		s.mu.Lock()
		if s.client == c {
			s.client = nil
			s.status.Client = false
			if s.status.Enabled {
				if s.status.Address != "" {
					s.status.State = "listening_unverified"
				} else {
					s.status.State = "waiting_hotspot"
				}
			} else {
				s.status.State = "disabled"
			}
		}
		s.mu.Unlock()
		s.record("client_disconnected")
		if s.tasuAllowed() && parent.Err() == nil {
			go func() { s.ensureTASU(parent) }()
		}
	}()
	go func() { <-ctx.Done(); c.Close() }()
	if e := s.lockProbe(ctx); e != nil {
		return
	}
	defer s.unlockProbe()
	g, e := s.probeLocked(ctx, false)
	var v vehicle
	if e != nil {
		return
	}
	v, e = s.open(ctx, g)
	if e != nil && g.Backend != "tasu" && s.tasuAllowed() {
		g, e = s.discoverTASU(ctx)
		if e == nil {
			v, e = s.ensureTASU(ctx)
		}
	}
	if e != nil {
		s.fail("vehicle_transport_unavailable")
		return
	}
	if t, ok := v.(*tasuSession); ok {
		// Keep the shared TASU session for the next client; close only this view.
		v = t.attach()
	}
	defer v.Close()
	s.mu.Lock()
	s.status.State = "connected_unverified"
	s.mu.Unlock()
	s.record("client_connected")
	if e := s.relay(ctx, c, v, tasuGatewayVIN(g)); e != nil && !errors.Is(e, io.EOF) {
		s.fail("session_closed_transport_or_operation_error")
	}
}

func (s *service) relay(ctx context.Context, c net.Conn, v vehicle, localVIN ...string) error {
	done := make(chan error, 2)
	pendingReads := make(map[byte]byte)
	virtualGateway := len(localVIN) == 1 && validVIN(localVIN[0])
	var writer sync.Mutex
	writeClient := func(frames ...[]byte) error {
		writer.Lock()
		defer writer.Unlock()
		c.SetWriteDeadline(time.Now().Add(10 * time.Second))
		for _, b := range frames {
			if e := writeAll(c, b); e != nil {
				return e
			}
		}
		return nil
	}
	activity := func() { c.SetReadDeadline(time.Now().Add(time.Duration(s.config.IdleTimeoutSeconds) * time.Second)) }
	activity()
	go func() {
		for {
			b, e := readFrame(c)
			if e != nil {
				done <- e
				return
			}
			if e = checkRequest(b); e != nil {
				var denied requestDenied
				if errors.As(e, &denied) {
					s.mu.Lock()
					s.status.DeniedRequests++
					s.status.LastDeniedIdentifier = ""
					if len(b) >= 12 && (b[8] == 0x31 || b[8] == 0x2c) {
						s.status.LastDeniedIdentifier = fmt.Sprintf("0x%04X", binary.BigEndian.Uint16(b[10:12]))
					}
					s.status.LastDeniedService = fmt.Sprintf("0x%02X", b[8])
					s.mu.Unlock()
					s.logOperation(b, "request", "blocked")
					s.record("operation_unavailable")
					activity()
					if e = writeClient(frame(2, b[6:]), frame(1, []byte{b[7], b[6], 0x7f, b[8], denied.nrc})); e == nil {
						continue
					}
				}
				s.record("operation_unvalidated_or_malformed")
				done <- e
				return
			}
			activity()
			control := binary.BigEndian.Uint16(b[4:])
			if virtualGateway && control == 0x11 {
				// Vehicle identification over TCP: answer as the gateway does.
				mac, e := s.hotspotMAC()
				var ident []byte
				if e == nil {
					ident, e = tasuIdentification(localVIN[0], tasuGatewayAddress, mac)
				}
				if e == nil {
					e = writeClient(ident)
				}
				if e != nil {
					done <- e
					return
				}
				continue
			}
			if virtualGateway && control != 1 {
				// HSFZ keepalives terminate at the virtual gateway. TASU
				// receives only diagnostic requests.
				if control == hsfzAliveCheck && len(b) == 8 && isTesterAddress(b[6]) && b[7] == tasuGatewayAddress {
					if e = writeClient(frame(2, b[6:])); e != nil {
						done <- e
						return
					}
				}
				continue
			}
			if virtualGateway && len(b) == 11 && bytes.Equal(b[7:], []byte{tasuGatewayAddress, 0x22, 0xf1, 0x90}) {
				s.logOperation(b, "request", "gateway_vin_cache")
				// TASU exposes a virtual ENET gateway. Its VIN is the same real
				// vehicle VIN already validated during this discovery session.
				response := frame(1, append([]byte{tasuGatewayAddress, b[6], 0x62, 0xf1, 0x90}, []byte(localVIN[0])...))
				if e = writeClient(frame(2, b[6:]), response); e != nil {
					done <- e
					return
				}
				s.mu.Lock()
				s.status.Requests++
				s.status.Responses++
				s.mu.Unlock()
				continue
			}
			s.noteDMERequest(pendingReads, b)
			s.logOperation(b, "request", "allowed")
			if e = v.WriteFrame(b); e != nil {
				done <- e
				return
			}
			s.mu.Lock()
			s.status.Requests++
			s.mu.Unlock()
		}
	}()
	go func() {
		for {
			b, e := v.ReadFrame()
			if e != nil {
				done <- e
				return
			}
			activity()
			s.noteDMEReply(pendingReads, b)
			s.logOperation(b, "response", "received")
			if e = writeClient(b); e != nil {
				done <- e
				return
			}
			if binary.BigEndian.Uint16(b[4:]) == 1 {
				s.mu.Lock()
				s.status.Responses++
				s.mu.Unlock()
			}
		}
	}()
	var err error
	received := 0
	select {
	case err = <-done:
		received = 1
	case <-ctx.Done():
		err = ctx.Err()
	}
	c.Close()
	v.Close()
	// Both pumps terminate when their transports close; no session survives a
	// disconnect and no diagnostic write is ever retried automatically.
	for ; received < 2; received++ {
		<-done
	}
	return err
}
