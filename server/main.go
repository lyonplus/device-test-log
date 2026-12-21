package main

import (
	"context"
	"errors"
	"log"
	"net"
	"net/http"
	"os/signal"
	"syscall"
	"time"
)

func main() {
	cfg, err := configFromEnv()
	if err != nil {
		log.Fatal(err)
	}
	logConfig(cfg)

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	pool, err := connect(ctx, cfg.DatabaseURL, 12, 5*time.Second)
	if err != nil {
		log.Fatal(err)
	}
	defer pool.Close()

	if err := Apply(ctx, pool); err != nil {
		log.Fatalf("migrate: %v", err)
	}
	log.Printf("schema ready")

	srv := &http.Server{
		Addr:              cfg.Addr,
		Handler:           Handler(cfg, NewPostgresStore(pool), nil),
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       30 * time.Second,
		WriteTimeout:      60 * time.Second,
		IdleTimeout:       120 * time.Second,
	}
	ln, err := net.Listen("tcp", cfg.Addr)
	if err != nil {
		log.Fatal(err)
	}
	log.Printf("listening on %s", ln.Addr().String())
	if err := serveOn(srv, ln, ctx); err != nil && !errors.Is(err, http.ErrServerClosed) {
		log.Fatal(err)
	}
	log.Printf("shutdown complete")
}
