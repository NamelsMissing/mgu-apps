package main

import (
	"encoding/json"
	"errors"
	"sync"
	"time"
)

// Service history ("Serviceheft") of the head unit.
//
// The Diag Link app reads it through the head unit's own ServiceHistory
// interface and hands it to this service over the group-restricted relay
// socket. The service only keeps the last reading in memory and serves it to
// MotorScope (motorscope.go). Nothing is written to the vehicle or to disk.
//
// Service -> app:  {"op":"history","id":N}
// App -> service:  {"rid":0,"type":"history","id":N,"ok":true,"status":"E_OK","sets":[...]}
//                  {"rid":0,"type":"history","id":N,"ok":false,"code":"read_failed"}
// The app may also send a reading by itself (start, change in the head unit);
// it then repeats the last id it was asked for, or 0.

const (
	maxHistorySets  = 60
	maxHistoryBytes = 256 * 1024
	historyTimeout  = 25 * time.Second
)

type historyMessage struct {
	Type   string          `json:"type"`
	ID     uint64          `json:"id"`
	OK     bool            `json:"ok"`
	Code   string          `json:"code"`
	Status string          `json:"status"`
	Sets   json.RawMessage `json:"sets"`
}

type historyReading struct {
	State  string // none, reading, ok, error
	Code   string
	Status string
	ReadAt time.Time
	Sets   json.RawMessage
	Count  int
}

type historyStore struct {
	mu       sync.Mutex
	asked    uint64 // id of the newest reading that was requested
	answered uint64 // highest id the app has answered
	askedAt  time.Time
	last     historyReading
	now      func() time.Time
}

func newHistoryStore() *historyStore {
	return &historyStore{now: time.Now, last: historyReading{State: "none"}}
}

// ask starts a reading that begins after this call. Readings the app has not
// answered yet are superseded: only the answer to the newest id counts.
func (h *historyStore) ask() uint64 {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.asked++
	h.askedAt = h.now()
	return h.asked
}

func (h *historyStore) snapshot() historyReading {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.asked > h.answered {
		if h.now().Sub(h.askedAt) < historyTimeout {
			return historyReading{State: "reading"}
		}
		return historyReading{State: "error", Code: "timeout"}
	}
	return h.last
}

// reset forgets everything of an app connection that has ended.
func (h *historyStore) reset() {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.answered = h.asked
	h.last = historyReading{State: "none"}
}

func validCode(s string, max int) bool {
	if len(s) > max {
		return false
	}
	for _, c := range []byte(s) {
		if !(c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || c == '_') {
			return false
		}
	}
	return true
}

func (h *historyStore) accept(m historyMessage) error {
	reading := historyReading{State: "error", Code: m.Code}
	if m.OK {
		var sets []map[string]interface{}
		if len(m.Sets) > maxHistoryBytes || json.Unmarshal(m.Sets, &sets) != nil || sets == nil ||
			len(sets) > maxHistorySets || !validCode(m.Status, 40) || m.Status == "" {
			return errors.New("invalid service history")
		}
		reading = historyReading{State: "ok", Status: m.Status, Sets: append(json.RawMessage(nil), m.Sets...), Count: len(sets)}
	} else if m.Code == "" || !validCode(m.Code, 40) {
		return errors.New("invalid service history error")
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if m.ID > h.asked || m.ID < h.answered {
		return errors.New("service history reply out of order")
	}
	reading.ReadAt = h.now().UTC()
	h.answered = m.ID
	h.last = reading
	return nil
}

// refreshHistory asks the app for a new reading; false when no app is there.
func (s *service) refreshHistory() bool {
	r := s.currentRelay()
	if r == nil {
		return false
	}
	return r.write(map[string]interface{}{"op": "history", "id": s.history.ask()}) == nil
}

func (s *service) handleHistory(line []byte) {
	var m historyMessage
	if json.Unmarshal(line, &m) != nil || m.Type != "history" {
		return
	}
	if e := s.history.accept(m); e != nil {
		s.record("service_history_rejected")
		return
	}
	if m.OK {
		s.record("service_history_read")
	} else {
		s.record("service_history_unavailable")
	}
}
