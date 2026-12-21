-- Device Test Log entries. Field names match the IndexedDB records the PWA already
-- stores (camelCase in JSON, snake_case here). Idempotent: safe to run on every boot.
-- There is no photo/blob column; the page does not store one.

CREATE TABLE IF NOT EXISTS schema_migrations (
    version TEXT PRIMARY KEY,
    applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE SEQUENCE IF NOT EXISTS entries_sync_rev_seq AS BIGINT;

CREATE TABLE IF NOT EXISTS entries (
    id TEXT PRIMARY KEY,
    company TEXT NOT NULL DEFAULT '',
    product_name TEXT NOT NULL DEFAULT '',
    model TEXT NOT NULL DEFAULT '',
    serial TEXT NOT NULL DEFAULT '',
    screen_size TEXT NOT NULL DEFAULT '',
    appearance TEXT NOT NULL DEFAULT '',
    functionality TEXT NOT NULL DEFAULT '',
    lock_state TEXT NOT NULL DEFAULT '',
    missing_parts TEXT NOT NULL DEFAULT '',
    missing_none BOOLEAN NOT NULL DEFAULT FALSE,
    hardware_state JSONB,
    final_grade TEXT NOT NULL DEFAULT '',
    start_time TEXT NOT NULL DEFAULT '',
    finish_time TEXT NOT NULL DEFAULT '',
    notes TEXT NOT NULL DEFAULT '',
    created_at TIMESTAMPTZ NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL,
    deleted_at TIMESTAMPTZ,
    sync_rev BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS entries_sync_rev_idx ON entries (sync_rev);
CREATE INDEX IF NOT EXISTS entries_updated_at_idx ON entries (updated_at);
