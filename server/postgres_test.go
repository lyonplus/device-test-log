package main

import (
	"context"
	"errors"
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"syscall"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

var pgDSN string

func TestMain(m *testing.M) {
	dsn, cleanup, err := bootPostgres()
	if err == nil {
		pgDSN = dsn
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		pool, perr := pgxpool.New(ctx, dsn)
		if perr == nil {
			perr = Apply(ctx, pool)
			pool.Close()
		}
		cancel()
		if perr != nil {
			fmt.Fprintf(os.Stderr, "migrate test database: %v\n", perr)
			if cleanup != nil {
				cleanup()
			}
			os.Exit(1)
		}
	} else if !errors.Is(err, errNoPostgres) {
		fmt.Fprintf(os.Stderr, "postgres: %v\n", err)
		if cleanup != nil {
			cleanup()
		}
		os.Exit(1)
	}
	code := m.Run()
	if cleanup != nil {
		cleanup()
	}
	os.Exit(code)
}

func TestPostgresSync(t *testing.T) {
	exerciseSync(t, NewPostgresStore(openPG(t)))
}

func TestPostgresMigrationIsRepeatable(t *testing.T) {
	pool := openPG(t)
	ctx := context.Background()
	if err := Apply(ctx, pool); err != nil {
		t.Fatal(err)
	}
	if err := Apply(ctx, pool); err != nil {
		t.Fatalf("second apply: %v", err)
	}
	var cols int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM information_schema.columns WHERE table_name = 'entries'`).Scan(&cols); err != nil {
		t.Fatal(err)
	}
	if cols < 20 {
		t.Fatalf("entries has %d columns", cols)
	}
	var versions int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM schema_migrations WHERE version = 'migrations/001_entries.sql'`).Scan(&versions); err != nil {
		t.Fatal(err)
	}
	if versions != 1 {
		t.Fatalf("migration version rows: %d", versions)
	}
	// A row written before the second apply is still there after it.
	when := at(0)
	if _, err := NewPostgresStore(pool).Push(ctx, []Entry{sampleEntry("keep", when, "still here")}); err != nil {
		t.Fatal(err)
	}
	if err := Apply(ctx, pool); err != nil {
		t.Fatal(err)
	}
	page, err := NewPostgresStore(pool).Pull(ctx, 0, 10)
	if err != nil {
		t.Fatal(err)
	}
	if len(page.Entries) != 1 || page.Entries[0].Notes != "still here" {
		t.Fatalf("row lost across migrate: %#v", page.Entries)
	}
}

func openPG(t *testing.T) *pgxpool.Pool {
	t.Helper()
	if pgDSN == "" {
		t.Skip("postgres binaries not installed; SQL shape tests still run")
	}
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, pgDSN)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	if _, err := pool.Exec(ctx, `TRUNCATE entries`); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `ALTER SEQUENCE entries_sync_rev_seq RESTART WITH 1`); err != nil {
		t.Fatal(err)
	}
	return pool
}

var errNoPostgres = errors.New("postgres binaries not installed")

func bootPostgres() (string, func(), error) {
	bin := postgresBinDir()
	if bin == "" {
		return "", nil, errNoPostgres
	}
	dir, err := os.MkdirTemp("", "device-test-log-pg-")
	if err != nil {
		return "", nil, err
	}
	cleanupDir := true
	defer func() {
		if cleanupDir {
			os.RemoveAll(dir)
		}
	}()
	data := filepath.Join(dir, "data")
	sock := filepath.Join(dir, "sock")
	if err := os.MkdirAll(sock, 0o700); err != nil {
		return "", nil, err
	}
	init := exec.Command(filepath.Join(bin, "initdb"), "-D", data, "-U", "test", "--auth-local=trust", "--auth-host=trust", "--no-sync")
	init.Env = append(os.Environ(), "LC_ALL=C")
	if out, err := init.CombinedOutput(); err != nil {
		return "", nil, fmt.Errorf("initdb: %w\n%s", err, out)
	}
	port, err := freePort()
	if err != nil {
		return "", nil, err
	}
	logPath := filepath.Join(dir, "postgres.log")
	logFile, err := os.Create(logPath)
	if err != nil {
		return "", nil, err
	}
	proc := exec.Command(filepath.Join(bin, "postgres"),
		"-D", data,
		"-p", port,
		"-k", sock,
		"-c", "listen_addresses=127.0.0.1",
		"-c", "unix_socket_directories="+sock,
		"-c", "fsync=off",
		"-c", "synchronous_commit=off",
		"-c", "max_connections=20",
	)
	proc.Stdout = logFile
	proc.Stderr = logFile
	if err := proc.Start(); err != nil {
		logFile.Close()
		return "", nil, err
	}
	dsn := "postgres://test@127.0.0.1:" + port + "/postgres?sslmode=disable"
	ready := false
	deadline := time.Now().Add(20 * time.Second)
	for time.Now().Before(deadline) {
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		pool, err := pgxpool.New(ctx, dsn)
		if err == nil {
			err = pool.Ping(ctx)
			pool.Close()
		}
		cancel()
		if err == nil {
			ready = true
			break
		}
		time.Sleep(200 * time.Millisecond)
	}
	if !ready {
		proc.Process.Kill()
		proc.Wait()
		logFile.Close()
		logged, _ := os.ReadFile(logPath)
		return "", nil, fmt.Errorf("postgres did not start\n%s", logged)
	}
	cleanupDir = false
	cleanup := func() {
		_ = proc.Process.Signal(syscall.SIGINT)
		done := make(chan struct{})
		go func() {
			proc.Wait()
			close(done)
		}()
		select {
		case <-done:
		case <-time.After(5 * time.Second):
			_ = proc.Process.Kill()
			<-done
		}
		logFile.Close()
		os.RemoveAll(dir)
	}
	return dsn, cleanup, nil
}

func postgresBinDir() string {
	if p, err := exec.LookPath("initdb"); err == nil {
		return filepath.Dir(p)
	}
	matches, _ := filepath.Glob("/usr/lib/postgresql/*/bin/initdb")
	if len(matches) == 0 {
		return ""
	}
	sort.Strings(matches)
	return filepath.Dir(matches[len(matches)-1])
}

func freePort() (string, error) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return "", err
	}
	defer ln.Close()
	_, port, err := net.SplitHostPort(ln.Addr().String())
	return port, err
}
