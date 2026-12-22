package main

import (
	"encoding/json"
	"fmt"
	"strings"
	"time"
	"unicode/utf8"
)

// Entry is one device test log row. JSON names match the PWA and are stable
// for a future native client. updatedAt is the client's last-write-wins clock.
// deletedAt is a soft-delete tombstone; null means the row is live.
// syncRev is assigned by the server and is the incremental pull cursor.
type Entry struct {
	ID            string     `json:"id"`
	Company       string     `json:"company"`
	ProductName   string     `json:"productName"`
	Model         string     `json:"model"`
	Serial        string     `json:"serial"`
	ScreenSize    string     `json:"screenSize"`
	Appearance    string     `json:"appearance"`
	Functionality string     `json:"functionality"`
	LockState     string     `json:"lockState"`
	MissingParts  string     `json:"missingParts"`
	MissingNone   bool       `json:"missingNone"`
	HardwareState []string   `json:"hardwareState,omitempty"`
	FinalGrade    string     `json:"finalGrade"`
	StartTime     string     `json:"startTime"`
	FinishTime    string     `json:"finishTime"`
	Notes         string     `json:"notes"`
	CreatedAt     time.Time  `json:"createdAt"`
	UpdatedAt     time.Time  `json:"updatedAt"`
	DeletedAt     *time.Time `json:"deletedAt"`
	SyncRev       int64      `json:"syncRev,omitempty"`
}

func (e Entry) MarshalJSON() ([]byte, error) {
	type alias Entry
	out := alias(e)
	out.CreatedAt = normTime(out.CreatedAt)
	out.UpdatedAt = normTime(out.UpdatedAt)
	if out.DeletedAt != nil {
		t := normTime(*out.DeletedAt)
		out.DeletedAt = &t
	}
	if len(out.HardwareState) == 0 {
		out.HardwareState = nil
	}
	return json.Marshal(out)
}

func normTime(t time.Time) time.Time {
	if t.IsZero() {
		return t
	}
	return t.UTC().Truncate(time.Microsecond)
}

func validateEntry(e Entry, index int) error {
	prefix := fmt.Sprintf("entry %d", index)
	if strings.TrimSpace(e.ID) == "" {
		return fmt.Errorf("%s: id is required", prefix)
	}
	if utf8.RuneCountInString(e.ID) > 80 {
		return fmt.Errorf("%s: id is too long", prefix)
	}
	if e.UpdatedAt.IsZero() {
		return fmt.Errorf("%s: updatedAt is required", prefix)
	}
	if e.CreatedAt.IsZero() {
		return fmt.Errorf("%s: createdAt is required", prefix)
	}
	limits := []struct {
		name string
		val  string
		max  int
	}{
		{"company", e.Company, 500},
		{"productName", e.ProductName, 500},
		{"model", e.Model, 500},
		{"serial", e.Serial, 500},
		{"screenSize", e.ScreenSize, 200},
		{"appearance", e.Appearance, 200},
		{"functionality", e.Functionality, 200},
		{"lockState", e.LockState, 200},
		{"missingParts", e.MissingParts, 2000},
		{"finalGrade", e.FinalGrade, 200},
		{"startTime", e.StartTime, 80},
		{"finishTime", e.FinishTime, 80},
		{"notes", e.Notes, 20000},
	}
	for _, f := range limits {
		if utf8.RuneCountInString(f.val) > f.max {
			return fmt.Errorf("%s: %s is too long", prefix, f.name)
		}
	}
	if len(e.HardwareState) > 40 {
		return fmt.Errorf("%s: hardwareState has too many items", prefix)
	}
	for _, item := range e.HardwareState {
		if utf8.RuneCountInString(item) > 500 {
			return fmt.Errorf("%s: hardwareState item is too long", prefix)
		}
	}
	return nil
}

// decide is last-write-wins on updatedAt.
// A strictly newer client write replaces the stored row (including tombstones
// and resurrections). An identical replay is unchanged and does not allocate a
// new sync cursor. An equal or older write that differs keeps the stored row.
func decide(existing *Entry, incoming Entry) (store bool, status string) {
	if existing == nil {
		return true, "accepted"
	}
	in := normTime(incoming.UpdatedAt)
	have := normTime(existing.UpdatedAt)
	if in.After(have) {
		return true, "accepted"
	}
	if in.Equal(have) && samePayload(*existing, incoming) {
		return false, "unchanged"
	}
	return false, "conflict"
}

func samePayload(a, b Entry) bool {
	if a.Company != b.Company || a.ProductName != b.ProductName || a.Model != b.Model ||
		a.Serial != b.Serial || a.ScreenSize != b.ScreenSize || a.Appearance != b.Appearance ||
		a.Functionality != b.Functionality || a.LockState != b.LockState ||
		a.MissingParts != b.MissingParts || a.MissingNone != b.MissingNone ||
		a.FinalGrade != b.FinalGrade || a.StartTime != b.StartTime || a.FinishTime != b.FinishTime ||
		a.Notes != b.Notes {
		return false
	}
	if !normTime(a.CreatedAt).Equal(normTime(b.CreatedAt)) {
		return false
	}
	if !sameDeleted(a.DeletedAt, b.DeletedAt) {
		return false
	}
	return sameHardware(a.HardwareState, b.HardwareState)
}

func sameDeleted(a, b *time.Time) bool {
	if a == nil || a.IsZero() {
		return b == nil || b.IsZero()
	}
	if b == nil || b.IsZero() {
		return false
	}
	return normTime(*a).Equal(normTime(*b))
}

func sameHardware(a, b []string) bool {
	if len(a) == 0 && len(b) == 0 {
		return true
	}
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

// PushResult is one row of a push response. Entry is set only when the server
// copy won, so the client can replace its local row.
type PushResult struct {
	ID      string `json:"id"`
	Status  string `json:"status"`
	SyncRev int64  `json:"syncRev,omitempty"`
	Entry   *Entry `json:"entry,omitempty"`
}

// PullPage is an incremental read. Cursor is the syncRev of the last row in
// this page, or Since when the page is empty. Clients must advance their
// cursor only from a pull, never from a push: a push cursor can skip rows
// another device wrote earlier.
type PullPage struct {
	Since   int64   `json:"since"`
	Cursor  int64   `json:"cursor"`
	HasMore bool    `json:"hasMore"`
	Entries []Entry `json:"entries"`
}
