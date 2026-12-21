package main

import (
	"context"
	"fmt"
	"log"
	"net/url"
	"os"
	"strings"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

// Config is process configuration. An empty APIToken disables bearer auth so
// a laptop can run the server with only DATABASE_URL. Set API_TOKEN on the cluster.
type Config struct {
	Addr         string
	DatabaseURL  string
	APIToken     string
	CORSOrigins  []string
	AllowAllCORS bool
	StaticDir    string
}

func configFromEnv() (Config, error) {
	cfg := Config{
		Addr:        ":8080",
		DatabaseURL: strings.TrimSpace(os.Getenv("DATABASE_URL")),
		APIToken:    strings.TrimSpace(os.Getenv("API_TOKEN")),
		StaticDir:   strings.TrimSpace(os.Getenv("STATIC_DIR")),
	}
	if addr := strings.TrimSpace(os.Getenv("ADDR")); addr != "" {
		cfg.Addr = addr
	} else if port := strings.TrimSpace(os.Getenv("PORT")); port != "" {
		cfg.Addr = ":" + port
	}
	cfg.AllowAllCORS, cfg.CORSOrigins = parseOrigins(os.Getenv("CORS_ALLOWED_ORIGINS"))
	if cfg.DatabaseURL == "" {
		return Config{}, fmt.Errorf("DATABASE_URL is required (postgres connection string)")
	}
	return cfg, nil
}

func parseOrigins(raw string) (allowAll bool, origins []string) {
	seen := map[string]struct{}{}
	for _, part := range strings.Split(raw, ",") {
		part = strings.TrimSpace(part)
		if part == "" {
			continue
		}
		if part == "*" {
			allowAll = true
			continue
		}
		if _, ok := seen[part]; ok {
			continue
		}
		seen[part] = struct{}{}
		origins = append(origins, part)
	}
	return allowAll, origins
}

func redactDatabaseURL(raw string) string {
	u, err := url.Parse(raw)
	if err != nil || u.User == nil {
		return "configured"
	}
	name := u.User.Username()
	u.User = url.UserPassword(name, "redacted")
	return u.String()
}

func connect(ctx context.Context, databaseURL string, attempts int, wait time.Duration) (*pgxpool.Pool, error) {
	if attempts < 1 {
		attempts = 1
	}
	var last error
	for i := 1; i <= attempts; i++ {
		pool, err := pgxpool.New(ctx, databaseURL)
		if err == nil {
			ping, cancel := context.WithTimeout(ctx, 3*time.Second)
			err = pool.Ping(ping)
			cancel()
			if err == nil {
				return pool, nil
			}
			pool.Close()
		}
		last = err
		if i == attempts {
			break
		}
		timer := time.NewTimer(wait)
		select {
		case <-ctx.Done():
			timer.Stop()
			return nil, ctx.Err()
		case <-timer.C:
		}
	}
	return nil, fmt.Errorf("postgres: %w", last)
}

func logConfig(cfg Config) {
	auth := "disabled"
	if cfg.APIToken != "" {
		auth = "enabled"
	}
	static := "off"
	if cfg.StaticDir != "" {
		static = cfg.StaticDir
	}
	cors := "same-origin only"
	if cfg.AllowAllCORS {
		cors = "*"
	} else if len(cfg.CORSOrigins) > 0 {
		cors = strings.Join(cfg.CORSOrigins, ", ")
	}
	log.Printf("config addr=%s auth=%s static=%s cors=%s database=%s", cfg.Addr, auth, static, cors, redactDatabaseURL(cfg.DatabaseURL))
}
