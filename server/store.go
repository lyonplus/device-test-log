package main

import (
	"context"
	"sort"
	"sync"
)

// Store is the sync database. MemoryStore backs the HTTP tests. PostgresStore
// applies the same last-write-wins rules inside a row lock.
type Store interface {
	Ping(ctx context.Context) error
	Push(ctx context.Context, entries []Entry) ([]PushResult, error)
	Pull(ctx context.Context, since int64, limit int) (PullPage, error)
}

const (
	defaultPullLimit = 500
	maxPullLimit     = 2000
	maxPushBatch     = 1000
)

// MemoryStore is an in-process sync database. It is safe for concurrent use.
type MemoryStore struct {
	mu   sync.Mutex
	rev  int64
	rows map[string]Entry
	ping error
}

func NewMemoryStore() *MemoryStore {
	return &MemoryStore{rows: map[string]Entry{}}
}

func (m *MemoryStore) Ping(ctx context.Context) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.ping
}

func (m *MemoryStore) Push(ctx context.Context, incoming []Entry) ([]PushResult, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	results := make([]PushResult, 0, len(incoming))
	for _, raw := range incoming {
		in := normalizeStored(raw)
		var existing *Entry
		if cur, ok := m.rows[in.ID]; ok {
			copy := cloneEntry(cur)
			existing = &copy
		}
		store, status := decide(existing, in)
		if !store {
			res := PushResult{ID: in.ID, Status: status, SyncRev: existing.SyncRev}
			if status == "conflict" {
				winner := cloneEntry(*existing)
				res.Entry = &winner
			}
			results = append(results, res)
			continue
		}
		m.rev++
		in.SyncRev = m.rev
		m.rows[in.ID] = in
		results = append(results, PushResult{ID: in.ID, Status: "accepted", SyncRev: in.SyncRev})
	}
	return results, nil
}

func (m *MemoryStore) Pull(ctx context.Context, since int64, limit int) (PullPage, error) {
	if err := ctx.Err(); err != nil {
		return PullPage{}, err
	}
	limit = clampLimit(limit)
	m.mu.Lock()
	defer m.mu.Unlock()
	all := make([]Entry, 0, len(m.rows))
	for _, e := range m.rows {
		if e.SyncRev > since {
			all = append(all, cloneEntry(e))
		}
	}
	sort.Slice(all, func(i, j int) bool {
		if all[i].SyncRev == all[j].SyncRev {
			return all[i].ID < all[j].ID
		}
		return all[i].SyncRev < all[j].SyncRev
	})
	page := PullPage{Since: since, Cursor: since, Entries: []Entry{}}
	if len(all) > limit {
		page.HasMore = true
		all = all[:limit]
	}
	if len(all) > 0 {
		page.Cursor = all[len(all)-1].SyncRev
		page.Entries = all
	}
	return page, nil
}

func clampLimit(limit int) int {
	if limit <= 0 {
		return defaultPullLimit
	}
	if limit > maxPullLimit {
		return maxPullLimit
	}
	return limit
}

func normalizeStored(e Entry) Entry {
	e = cloneEntry(e)
	e.CreatedAt = normTime(e.CreatedAt)
	e.UpdatedAt = normTime(e.UpdatedAt)
	if e.DeletedAt != nil {
		if e.DeletedAt.IsZero() {
			e.DeletedAt = nil
		} else {
			t := normTime(*e.DeletedAt)
			e.DeletedAt = &t
		}
	}
	if len(e.HardwareState) == 0 {
		e.HardwareState = nil
	}
	e.SyncRev = 0
	return e
}

func cloneEntry(e Entry) Entry {
	out := e
	if e.DeletedAt != nil {
		t := *e.DeletedAt
		out.DeletedAt = &t
	}
	if len(e.HardwareState) > 0 {
		out.HardwareState = append([]string(nil), e.HardwareState...)
	} else {
		out.HardwareState = nil
	}
	return out
}
