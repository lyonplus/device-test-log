package main

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"log"
	"mime"
	"net"
	"net/http"
	"strconv"
	"strings"
	"time"
)

func init() {
	// The standard map does not know the PWA manifest extension.
	_ = mime.AddExtensionType(".webmanifest", "application/manifest+json")
}

// Handler is the HTTP API plus optional static files. A nil logger uses the
// standard logger. Health checks that succeed are not logged, so kube probes
// do not fill the log; failures and every other request are logged.
func Handler(cfg Config, store Store, logger *log.Logger) http.Handler {
	if logger == nil {
		logger = log.Default()
	}
	mux := http.NewServeMux()
	h := &api{store: store}
	mux.HandleFunc("GET /healthz", h.health)
	mux.HandleFunc("GET /api/v1/sync", h.pull)
	mux.HandleFunc("POST /api/v1/sync", h.push)
	if cfg.StaticDir != "" {
		mux.Handle("/", http.FileServer(http.Dir(cfg.StaticDir)))
	}
	return logRequests(logger, corsMiddleware(cfg, authMiddleware(cfg, mux)))
}

type api struct {
	store Store
}

func (a *api) health(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 2*time.Second)
	defer cancel()
	if err := a.store.Ping(ctx); err != nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"status": "unavailable", "db": "error"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok", "db": "ok"})
}

func (a *api) pull(w http.ResponseWriter, r *http.Request) {
	since, err := parseSince(r)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	limit, err := parseLimit(r)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	page, err := a.store.Pull(r.Context(), since, limit)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "could not read entries"})
		return
	}
	if page.Entries == nil {
		page.Entries = []Entry{}
	}
	writeJSON(w, http.StatusOK, page)
}

func (a *api) push(w http.ResponseWriter, r *http.Request) {
	body := http.MaxBytesReader(w, r.Body, 8<<20)
	defer body.Close()
	dec := json.NewDecoder(body)
	var req struct {
		Entries []Entry `json:"entries"`
	}
	if err := dec.Decode(&req); err != nil {
		status := http.StatusBadRequest
		msg := "invalid JSON body"
		var max *http.MaxBytesError
		if errors.As(err, &max) {
			status = http.StatusRequestEntityTooLarge
			msg = "request body is too large"
		}
		writeJSON(w, status, map[string]string{"error": msg})
		return
	}
	if req.Entries == nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "entries array is required"})
		return
	}
	if len(req.Entries) > maxPushBatch {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "too many entries in one push"})
		return
	}
	for i, e := range req.Entries {
		if err := validateEntry(e, i); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
			return
		}
	}
	results, err := a.store.Push(r.Context(), req.Entries)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "could not save entries"})
		return
	}
	if results == nil {
		results = []PushResult{}
	}
	writeJSON(w, http.StatusOK, map[string]any{"results": results})
}

func parseSince(r *http.Request) (int64, error) {
	raw := strings.TrimSpace(r.URL.Query().Get("since"))
	if raw == "" {
		return 0, nil
	}
	n, err := strconv.ParseInt(raw, 10, 64)
	if err != nil || n < 0 {
		return 0, errors.New("since must be a non-negative integer sync cursor")
	}
	return n, nil
}

func parseLimit(r *http.Request) (int, error) {
	raw := strings.TrimSpace(r.URL.Query().Get("limit"))
	if raw == "" {
		return defaultPullLimit, nil
	}
	n, err := strconv.Atoi(raw)
	if err != nil || n < 1 {
		return 0, errors.New("limit must be a positive integer")
	}
	if n > maxPullLimit {
		n = maxPullLimit
	}
	return n, nil
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(status)
	enc := json.NewEncoder(w)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(v)
}

func authMiddleware(cfg Config, next http.Handler) http.Handler {
	token := cfg.APIToken
	if token == "" {
		return next
	}
	want := []byte(token)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodOptions || r.URL.Path == "/healthz" || !strings.HasPrefix(r.URL.Path, "/api/") {
			next.ServeHTTP(w, r)
			return
		}
		got := []byte(bearerToken(r.Header.Get("Authorization")))
		if len(got) != len(want) || subtle.ConstantTimeCompare(got, want) != 1 {
			writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "missing or invalid bearer token"})
			return
		}
		next.ServeHTTP(w, r)
	})
}

func bearerToken(header string) string {
	const prefix = "Bearer "
	if len(header) < len(prefix) || !strings.EqualFold(header[:len(prefix)], prefix) {
		return ""
	}
	return strings.TrimSpace(header[len(prefix):])
}

func corsMiddleware(cfg Config, next http.Handler) http.Handler {
	allowed := map[string]struct{}{}
	for _, origin := range cfg.CORSOrigins {
		allowed[origin] = struct{}{}
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		origin := r.Header.Get("Origin")
		if origin != "" && (cfg.AllowAllCORS || containsOrigin(allowed, origin)) {
			if cfg.AllowAllCORS {
				w.Header().Set("Access-Control-Allow-Origin", "*")
			} else {
				w.Header().Set("Access-Control-Allow-Origin", origin)
				w.Header().Set("Vary", "Origin")
			}
			w.Header().Set("Access-Control-Allow-Headers", "Authorization, Content-Type, Accept")
			w.Header().Set("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
			w.Header().Set("Access-Control-Max-Age", "600")
		}
		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		next.ServeHTTP(w, r)
	})
}

func containsOrigin(allowed map[string]struct{}, origin string) bool {
	_, ok := allowed[origin]
	return ok
}

type statusWriter struct {
	http.ResponseWriter
	status int
	n      int
}

func (s *statusWriter) WriteHeader(code int) {
	if s.status == 0 {
		s.status = code
	}
	s.ResponseWriter.WriteHeader(code)
}

func (s *statusWriter) Write(b []byte) (int, error) {
	if s.status == 0 {
		s.status = http.StatusOK
	}
	n, err := s.ResponseWriter.Write(b)
	s.n += n
	return n, err
}

func logRequests(logger *log.Logger, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		start := time.Now()
		sw := &statusWriter{ResponseWriter: w}
		next.ServeHTTP(sw, r)
		if sw.status == 0 {
			sw.status = http.StatusOK
		}
		if r.URL.Path == "/healthz" && sw.status == http.StatusOK {
			return
		}
		logger.Printf("%s %s %d %dB %s", r.Method, r.URL.Path, sw.status, sw.n, time.Since(start).Truncate(time.Millisecond))
	})
}

// serveOn listens until ctx is cancelled, then shuts the server down.
// ListenAndServe's ErrServerClosed is not returned as a failure.
func serveOn(srv *http.Server, ln net.Listener, ctx context.Context) error {
	errCh := make(chan error, 1)
	go func() {
		err := srv.Serve(ln)
		if errors.Is(err, http.ErrServerClosed) {
			err = nil
		}
		errCh <- err
	}()
	select {
	case err := <-errCh:
		return err
	case <-ctx.Done():
		sh, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		err := srv.Shutdown(sh)
		<-errCh
		return err
	}
}
