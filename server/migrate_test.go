package main

import (
	"io/fs"
	"strings"
	"testing"
)

func TestMigrationSQLIsIdempotentAndComplete(t *testing.T) {
	names, err := fs.Glob(migrationFS, "migrations/*.sql")
	if err != nil {
		t.Fatal(err)
	}
	if len(names) != 1 || names[0] != "migrations/001_entries.sql" {
		t.Fatalf("migrations: %v", names)
	}
	body, err := migrationFS.ReadFile(names[0])
	if err != nil {
		t.Fatal(err)
	}
	sql := string(body)
	upper := strings.ToUpper(sql)
	if strings.Contains(upper, "DROP ") {
		t.Fatal("migration must not drop objects")
	}
	stmts := splitSQL(sql)
	if len(stmts) < 4 {
		t.Fatalf("expected several statements, got %d", len(stmts))
	}
	var creates int
	for _, stmt := range stmts {
		u := strings.ToUpper(strings.TrimSpace(stmt))
		switch {
		case strings.HasPrefix(u, "CREATE TABLE"), strings.HasPrefix(u, "CREATE SEQUENCE"), strings.HasPrefix(u, "CREATE INDEX"):
			creates++
			if !strings.Contains(u, "IF NOT EXISTS") {
				t.Fatalf("not idempotent:\n%s", stmt)
			}
		default:
			t.Fatalf("unexpected statement:\n%s", stmt)
		}
	}
	if creates < 4 {
		t.Fatalf("creates %d", creates)
	}
	for _, col := range []string{
		"id", "company", "product_name", "model", "serial", "screen_size", "appearance",
		"functionality", "lock_state", "missing_parts", "missing_none", "hardware_state",
		"final_grade", "start_time", "finish_time", "notes", "created_at", "updated_at",
		"deleted_at", "sync_rev",
	} {
		if !strings.Contains(sql, col) {
			t.Fatalf("schema missing %s", col)
		}
	}
	if !strings.Contains(sql, "entries_sync_rev_idx") || !strings.Contains(sql, "schema_migrations") {
		t.Fatal("missing sync cursor index or migration table")
	}
}

func TestSplitSQLIgnoresCommentSemicolons(t *testing.T) {
	got := splitSQL("-- keep; this comment\nCREATE TABLE IF NOT EXISTS t (id TEXT);\n")
	if len(got) != 1 || !strings.Contains(got[0], "CREATE TABLE") {
		t.Fatalf("%#v", got)
	}
}
