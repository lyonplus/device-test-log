package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// PostgresStore persists entries in PostgreSQL. Push locks rows in id order
// and applies the same decide() rules as MemoryStore.
type PostgresStore struct {
	pool *pgxpool.Pool
}

func NewPostgresStore(pool *pgxpool.Pool) *PostgresStore {
	return &PostgresStore{pool: pool}
}

func (p *PostgresStore) Ping(ctx context.Context) error {
	var one int
	return p.pool.QueryRow(ctx, "SELECT 1").Scan(&one)
}

func (p *PostgresStore) Push(ctx context.Context, incoming []Entry) ([]PushResult, error) {
	tx, err := p.pool.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx)

	ids := make([]string, 0, len(incoming))
	seen := map[string]struct{}{}
	for _, e := range incoming {
		if _, ok := seen[e.ID]; ok {
			continue
		}
		seen[e.ID] = struct{}{}
		ids = append(ids, e.ID)
	}
	sort.Strings(ids)

	locked := make(map[string]*Entry, len(ids))
	for _, id := range ids {
		row, err := scanEntry(tx.QueryRow(ctx, selectEntrySQL+` WHERE id = $1 FOR UPDATE`, id))
		if errors.Is(err, pgx.ErrNoRows) {
			continue
		}
		if err != nil {
			return nil, err
		}
		locked[id] = &row
	}

	results := make([]PushResult, 0, len(incoming))
	for _, raw := range incoming {
		in := normalizeStored(raw)
		existing := locked[in.ID]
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
		var rev int64
		if err := tx.QueryRow(ctx, `SELECT nextval('entries_sync_rev_seq')`).Scan(&rev); err != nil {
			return nil, err
		}
		in.SyncRev = rev
		if existing == nil {
			if err := insertEntry(ctx, tx, in); err != nil {
				return nil, err
			}
		} else if err := updateEntry(ctx, tx, in); err != nil {
			return nil, err
		}
		stored := cloneEntry(in)
		locked[in.ID] = &stored
		results = append(results, PushResult{ID: in.ID, Status: "accepted", SyncRev: rev})
	}
	if err := tx.Commit(ctx); err != nil {
		return nil, err
	}
	return results, nil
}

func (p *PostgresStore) Pull(ctx context.Context, since int64, limit int) (PullPage, error) {
	limit = clampLimit(limit)
	rows, err := p.pool.Query(ctx, selectEntrySQL+` WHERE sync_rev > $1 ORDER BY sync_rev ASC LIMIT $2`, since, limit+1)
	if err != nil {
		return PullPage{}, err
	}
	defer rows.Close()
	page := PullPage{Since: since, Cursor: since, Entries: []Entry{}}
	for rows.Next() {
		e, err := scanEntry(rows)
		if err != nil {
			return PullPage{}, err
		}
		page.Entries = append(page.Entries, e)
	}
	if err := rows.Err(); err != nil {
		return PullPage{}, err
	}
	if len(page.Entries) > limit {
		page.HasMore = true
		page.Entries = page.Entries[:limit]
	}
	if len(page.Entries) > 0 {
		page.Cursor = page.Entries[len(page.Entries)-1].SyncRev
	}
	return page, nil
}

const entryCols = `id, company, product_name, model, serial, screen_size, appearance,
	functionality, lock_state, missing_parts, missing_none, hardware_state::text,
	final_grade, start_time, finish_time, notes, created_at, updated_at, deleted_at, sync_rev`

const selectEntrySQL = `SELECT ` + entryCols + ` FROM entries`

type rowScanner interface {
	Scan(dest ...any) error
}

func scanEntry(row rowScanner) (Entry, error) {
	var e Entry
	var hw *string
	var deleted *time.Time
	err := row.Scan(
		&e.ID, &e.Company, &e.ProductName, &e.Model, &e.Serial, &e.ScreenSize, &e.Appearance,
		&e.Functionality, &e.LockState, &e.MissingParts, &e.MissingNone, &hw,
		&e.FinalGrade, &e.StartTime, &e.FinishTime, &e.Notes, &e.CreatedAt, &e.UpdatedAt, &deleted, &e.SyncRev,
	)
	if err != nil {
		return Entry{}, err
	}
	e.CreatedAt = normTime(e.CreatedAt)
	e.UpdatedAt = normTime(e.UpdatedAt)
	if deleted != nil && !deleted.IsZero() {
		t := normTime(*deleted)
		e.DeletedAt = &t
	}
	if hw != nil && *hw != "" && *hw != "null" {
		if err := json.Unmarshal([]byte(*hw), &e.HardwareState); err != nil {
			return Entry{}, fmt.Errorf("hardware_state: %w", err)
		}
	}
	return e, nil
}

func insertEntry(ctx context.Context, tx pgx.Tx, e Entry) error {
	hw, err := hardwareArg(e.HardwareState)
	if err != nil {
		return err
	}
	_, err = tx.Exec(ctx, `
		INSERT INTO entries (
			id, company, product_name, model, serial, screen_size, appearance,
			functionality, lock_state, missing_parts, missing_none, hardware_state,
			final_grade, start_time, finish_time, notes, created_at, updated_at, deleted_at, sync_rev
		) VALUES (
			$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13,$14,$15,$16,$17,$18,$19,$20
		)`,
		e.ID, e.Company, e.ProductName, e.Model, e.Serial, e.ScreenSize, e.Appearance,
		e.Functionality, e.LockState, e.MissingParts, e.MissingNone, hw,
		e.FinalGrade, e.StartTime, e.FinishTime, e.Notes, e.CreatedAt, e.UpdatedAt, e.DeletedAt, e.SyncRev,
	)
	return err
}

func updateEntry(ctx context.Context, tx pgx.Tx, e Entry) error {
	hw, err := hardwareArg(e.HardwareState)
	if err != nil {
		return err
	}
	_, err = tx.Exec(ctx, `
		UPDATE entries SET
			company = $2, product_name = $3, model = $4, serial = $5, screen_size = $6,
			appearance = $7, functionality = $8, lock_state = $9, missing_parts = $10,
			missing_none = $11, hardware_state = $12::jsonb, final_grade = $13,
			start_time = $14, finish_time = $15, notes = $16, created_at = $17,
			updated_at = $18, deleted_at = $19, sync_rev = $20
		WHERE id = $1`,
		e.ID, e.Company, e.ProductName, e.Model, e.Serial, e.ScreenSize,
		e.Appearance, e.Functionality, e.LockState, e.MissingParts,
		e.MissingNone, hw, e.FinalGrade, e.StartTime, e.FinishTime, e.Notes,
		e.CreatedAt, e.UpdatedAt, e.DeletedAt, e.SyncRev,
	)
	return err
}

func hardwareArg(items []string) (any, error) {
	if len(items) == 0 {
		return nil, nil
	}
	b, err := json.Marshal(items)
	if err != nil {
		return nil, err
	}
	return string(b), nil
}
