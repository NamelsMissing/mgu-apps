package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

const linkTestVIN = "TESTG21000A123456"

// historyApp plays the app's side of the relay socket for history requests.
type historyApp struct {
	conn net.Conn
	asks chan uint64
}

func attachHistoryApp(t *testing.T, s *service) *historyApp {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	svc, app := net.Pipe()
	a := &historyApp{conn: app, asks: make(chan uint64, 8)}
	t.Cleanup(func() { cancel(); app.Close() })
	go func() {
		scan := bufio.NewScanner(app)
		for scan.Scan() {
			var m struct {
				Op string `json:"op"`
				ID uint64 `json:"id"`
			}
			if json.Unmarshal(scan.Bytes(), &m) == nil && m.Op == "history" {
				a.asks <- m.ID
			}
		}
	}()
	s.attachRelay(ctx, svc)
	return a
}

func (a *historyApp) send(t *testing.T, line string) {
	t.Helper()
	a.conn.SetWriteDeadline(time.Now().Add(2 * time.Second))
	if _, e := a.conn.Write([]byte(line + "\n")); e != nil {
		t.Fatal(e)
	}
}

func (a *historyApp) nextAsk(t *testing.T) uint64 {
	t.Helper()
	select {
	case id := <-a.asks:
		return id
	case <-time.After(2 * time.Second):
		t.Fatal("app was not asked for the service history")
		return 0
	}
}

func post(h http.Handler, path, body string, header map[string]string) (int, map[string]interface{}) {
	r := httptest.NewRequest("POST", path, strings.NewReader(body))
	r.Header.Set("Content-Type", "application/json")
	for k, v := range header {
		r.Header.Set(k, v)
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	var v map[string]interface{}
	json.Unmarshal(w.Body.Bytes(), &v)
	return w.Code, v
}

func ask(h http.Handler, vin string, refresh bool) (int, map[string]interface{}) {
	b, _ := json.Marshal(map[string]interface{}{"vin": vin, "refresh": refresh})
	return post(h, linkHistoryPath, string(b), nil)
}

func waitState(t *testing.T, h http.Handler, want string) map[string]interface{} {
	t.Helper()
	var v map[string]interface{}
	for end := time.Now().Add(2 * time.Second); time.Now().Before(end); time.Sleep(5 * time.Millisecond) {
		if _, v = ask(h, linkTestVIN, false); v["state"] == want {
			return v
		}
	}
	t.Fatalf("state %v, want %s", v, want)
	return nil
}

func linkTestService(vin string) (*service, http.Handler) {
	s := newService(defaults())
	s.firewall = nil
	s.vin = vin
	s.resolve = func(context.Context) (gateway, error) { return gateway{}, errors.New("no vehicle") }
	return s, s.linkHandler(context.Background())
}

func TestMotorScopeGetsAFreshServiceHistory(t *testing.T) {
	s, h := linkTestService(linkTestVIN)
	app := attachHistoryApp(t, s)
	if code, v := ask(h, linkTestVIN, true); code != 200 || v["state"] != "reading" || v["sets"] != nil {
		t.Fatal(code, v)
	}
	id := app.nextAsk(t)
	app.send(t, `{"rid":0,"type":"history","id":`+itoa(int(id))+`,"ok":true,"status":"E_OK","sets":[{"date":"2024-05-02","km":41200,"services":[{"code":1}]}]}`)
	v := waitState(t, h, "ok")
	if v["service"] != "diag-link" || v["api"] != 1.0 || v["status"] != "E_OK" || v["readAt"] == "" || len(v["sets"].([]interface{})) != 1 {
		t.Fatal(v)
	}
	if st := s.snapshot().Link; st.Syncs == 0 || st.LastSync == "" || st.History.Count != 1 {
		t.Fatalf("%+v", st)
	}
	b, _ := json.Marshal(s.snapshot())
	if strings.Contains(string(b), linkTestVIN) {
		t.Fatal("VIN in status")
	}
}

// After writing, MotorScope needs a reading that started later than the write:
// the answer to an earlier request must not be taken for it.
func TestOnlyTheNewestReadingAnswersARefresh(t *testing.T) {
	s, h := linkTestService(linkTestVIN)
	app := attachHistoryApp(t, s)
	ask(h, linkTestVIN, true)
	first := app.nextAsk(t)
	ask(h, linkTestVIN, true)
	second := app.nextAsk(t)
	app.send(t, `{"rid":0,"type":"history","id":`+itoa(int(first))+`,"ok":true,"status":"E_OK","sets":[]}`)
	time.Sleep(30 * time.Millisecond)
	if _, v := ask(h, linkTestVIN, false); v["state"] != "reading" {
		t.Fatal("old reading answered the newer request", v)
	}
	app.send(t, `{"rid":0,"type":"history","id":`+itoa(int(second))+`,"ok":true,"status":"E_OK","sets":[{}]}`)
	if v := waitState(t, h, "ok"); len(v["sets"].([]interface{})) != 1 {
		t.Fatal(v)
	}
}

func TestServiceHistoryRequestsAreFenced(t *testing.T) {
	s, h := linkTestService(linkTestVIN)
	attachHistoryApp(t, s)
	other := "TESTF11000B654321"
	body := `{"vin":"` + linkTestVIN + `","refresh":false}`
	for name, c := range map[string]struct {
		path, body string
		header     map[string]string
		want       int
	}{
		"other car":    {linkHistoryPath, `{"vin":"` + other + `"}`, nil, 403},
		"no vin":       {linkHistoryPath, `{}`, nil, 400},
		"bad vin":      {linkHistoryPath, `{"vin":"short"}`, nil, 400},
		"not json":     {linkHistoryPath, `vin`, nil, 400},
		"too long":     {linkHistoryPath, `{"vin":"` + linkTestVIN + `","x":"` + strings.Repeat("a", maxLinkRequest) + `"}`, nil, 400},
		"content type": {linkHistoryPath, body, map[string]string{"Content-Type": "text/plain"}, 415},
		"web page":     {linkHistoryPath, body, map[string]string{"Origin": "http://example.test"}, 403},
		"info by post": {linkInfoPath, body, nil, 405},
		"unknown path": {"/diaglink/v1/other", body, nil, 404},
		"control path": {"/enabled", `{"enabled":false}`, nil, 404},
	} {
		if code, v := post(h, c.path, c.body, c.header); code != c.want || v["sets"] != nil {
			t.Errorf("%s: %d %v", name, code, v)
		}
	}
}

func TestInfoNamesTheInterfaceWithoutTheVIN(t *testing.T) {
	_, h := linkTestService(linkTestVIN)
	w := httptest.NewRecorder()
	h.ServeHTTP(w, httptest.NewRequest("GET", linkInfoPath, nil))
	var v map[string]interface{}
	if json.Unmarshal(w.Body.Bytes(), &v); w.Code != 200 || v["service"] != "diag-link" || v["platform"] != "MGU" || v["appConnected"] != false ||
		v["version"] != version || v["diagnostics"].(map[string]interface{})["port"] != 6801.0 {
		t.Fatal(w.Code, w.Body.String())
	}
	if strings.Contains(w.Body.String(), linkTestVIN) {
		t.Fatal("VIN in info")
	}
}

func TestMissingAppAndReadErrorsAreNamed(t *testing.T) {
	s, h := linkTestService(linkTestVIN)
	if _, v := ask(h, linkTestVIN, true); v["state"] != "error" || v["code"] != "app_not_running" {
		t.Fatal(v)
	}
	app := attachHistoryApp(t, s)
	ask(h, linkTestVIN, false) // nothing read yet: starts by itself
	app.send(t, `{"rid":0,"type":"history","id":`+itoa(int(app.nextAsk(t)))+`,"ok":false,"code":"read_failed"}`)
	if v := waitState(t, h, "error"); v["code"] != "read_failed" {
		t.Fatal(v)
	}
	// An answer of the previous app connection is gone with it.
	attachHistoryApp(t, s)
	if st := s.history.snapshot(); st.State != "none" {
		t.Fatal(st)
	}
}

func TestSilentAppTimesOut(t *testing.T) {
	h := newHistoryStore()
	at := time.Now()
	h.now = func() time.Time { return at }
	h.ask()
	if h.snapshot().State != "reading" {
		t.Fatal("not reading")
	}
	at = at.Add(historyTimeout)
	if r := h.snapshot(); r.State != "error" || r.Code != "timeout" {
		t.Fatal(r)
	}
}

func TestMalformedReadingsAreRefused(t *testing.T) {
	h := newHistoryStore()
	id := h.ask()
	many := "[" + strings.TrimSuffix(strings.Repeat("{},", maxHistorySets+1), ",") + "]"
	for _, m := range []historyMessage{
		{ID: id, OK: true, Status: "E_OK"},
		{ID: id, OK: true, Status: "E_OK", Sets: json.RawMessage(`null`)},
		{ID: id, OK: true, Status: "E_OK", Sets: json.RawMessage(`{"a":1}`)},
		{ID: id, OK: true, Status: "E OK<", Sets: json.RawMessage(`[]`)},
		{ID: id, OK: true, Status: "E_OK", Sets: json.RawMessage(many)},
		{ID: id + 1, OK: true, Status: "E_OK", Sets: json.RawMessage(`[]`)},
		{ID: id, OK: false, Code: "free text"},
	} {
		if h.accept(m) == nil {
			t.Errorf("accepted %+v", m)
		}
	}
	if h.snapshot().State != "reading" {
		t.Fatal("a refused message must not end the reading")
	}
}

func TestUnknownVehicleIsIdentifiedOnceThenReported(t *testing.T) {
	s, h := linkTestService("")
	release, calls := make(chan struct{}), make(chan struct{}, 4)
	s.resolve = func(context.Context) (gateway, error) {
		calls <- struct{}{}
		<-release
		return gateway{}, errors.New("no vehicle")
	}
	for i := 0; i < 3; i++ {
		if _, v := ask(h, linkTestVIN, true); v["state"] != "identifying" {
			t.Fatal(v)
		}
	}
	close(release)
	if v := waitState(t, h, "error"); v["code"] != "vehicle_not_identified" {
		t.Fatal(v)
	}
	if len(calls) != 1 {
		t.Fatal("vehicle asked more than once:", len(calls))
	}
}

func TestIdentifiedVehicleOpensTheHistory(t *testing.T) {
	s, h := linkTestService("")
	ident, e := tasuIdentification(linkTestVIN, tasuGatewayAddress, net.HardwareAddr{2, 0, 0, 0, 0, 1})
	if e != nil {
		t.Fatal(e)
	}
	s.resolve = func(context.Context) (gateway, error) {
		return gateway{Address: "tasu", Backend: "tasu", Identification: ident}, nil
	}
	if _, v := ask(h, linkTestVIN, false); v["state"] != "identifying" {
		t.Fatal(v)
	}
	if v := waitState(t, h, "error"); v["code"] != "app_not_running" {
		t.Fatal(v)
	}
	if code, _ := ask(h, "TESTF11000B654321", false); code != 403 {
		t.Fatal(code)
	}
}

func TestLinkListenerKeepsOtherNetworksOut(t *testing.T) {
	for _, c := range []struct {
		cidr string
		want bool
	}{{"127.0.0.0/8", true}, {"10.0.0.0/24", false}} {
		ln, e := net.Listen("tcp4", "127.0.0.1:0")
		if e != nil {
			t.Fatal(e)
		}
		s, _ := linkTestService(linkTestVIN)
		_, network, _ := net.ParseCIDR(c.cidr)
		ctx, cancel := context.WithCancel(context.Background())
		go s.serveLink(ctx, ln, network)
		client := http.Client{Timeout: 2 * time.Second}
		res, e := client.Get("http://" + ln.Addr().String() + linkInfoPath)
		if (e == nil && res.StatusCode == 200) != c.want {
			t.Errorf("%s: %v %v", c.cidr, res, e)
		}
		if res != nil {
			res.Body.Close()
		}
		cancel()
	}
}

// Simple clients read until the announced length; a long history must not
// switch to chunked transfer.
func TestLongHistoryHasAContentLength(t *testing.T) {
	s := newService(defaults())
	s.vin = linkTestVIN
	app := attachHistoryApp(t, s)
	server := httptest.NewServer(s.linkHandler(context.Background()))
	defer server.Close()
	ask := func(refresh bool) (*http.Response, []byte) {
		r, e := http.Post(server.URL+linkHistoryPath, "application/json", strings.NewReader(fmt.Sprintf(`{"vin":%q,"refresh":%t}`, linkTestVIN, refresh)))
		if e != nil {
			t.Fatal(e)
		}
		defer r.Body.Close()
		b, _ := io.ReadAll(r.Body)
		return r, b
	}
	ask(true)
	set := `{"date":"2024-05-02","km":41200,"dealer":"12345","dealerType":1,"status":1,"correction":0,"services":[{"code":1,"name":"OELSERVICE","status":1,"remainingKm":30000,"remainingTime":24}]}`
	app.send(t, fmt.Sprintf(`{"rid":0,"type":"history","id":%d,"ok":true,"status":"E_OK","sets":[%s]}`, app.nextAsk(t), strings.TrimSuffix(strings.Repeat(set+",", 40), ",")))
	for i := 0; i < 200; i++ {
		r, b := ask(false)
		if strings.Contains(string(b), `"state":"ok"`) {
			if len(b) < 4096 || r.ContentLength != int64(len(b)) || len(r.TransferEncoding) != 0 {
				t.Fatal(len(b), r.ContentLength, r.TransferEncoding)
			}
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatal("no history")
}
