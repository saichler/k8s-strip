// Package webui serves the admin UI and its API.
package webui

import (
	"context"
	"embed"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"net/http"
	"time"

	"github.com/saichler/k8s-strip/go/strip/cluster"
	"github.com/saichler/k8s-strip/go/strip/config"
)

const maxBodyBytes = 4 << 10

//go:embed web
var webFiles embed.FS

// Cluster is what the UI shows.
type Cluster interface {
	Ready() bool
	Status() (*cluster.Status, error)
	Candidates() ([]string, error)
	// Affected names the namespaces that restart on a change. entry is the one
	// to be added, or empty.
	Affected(ctx context.Context, entry string) ([]string, error)
}

// Entries is what the UI changes.
type Entries interface {
	Add(ctx context.Context, entry string) error
	Remove(ctx context.Context, entry string) error
}

type server struct {
	cluster  Cluster
	entries  Entries
	sessions *sessions
}

type loginRequest struct {
	Username string `json:"username"`
	Password string `json:"password"`
}

type namespaceRequest struct {
	Name string `json:"name"`
}

type namespaceList struct {
	Namespaces []string `json:"namespaces"`
}

type errorResponse struct {
	Error string `json:"error"`
}

// NewHandler creates the UI's HTTP handler.
func NewHandler(clusterState Cluster, entries Entries, admin *Admin, sessionLifetime time.Duration) (http.Handler, error) {
	static, err := fs.Sub(webFiles, "web")
	if err != nil {
		return nil, fmt.Errorf("cannot load the web files: %w", err)
	}
	s := &server{cluster: clusterState, entries: entries, sessions: newSessions(admin, sessionLifetime)}

	api := http.NewServeMux()
	api.HandleFunc("POST /api/logout", s.logout)
	api.HandleFunc("GET /api/status", s.status)
	api.HandleFunc("GET /api/cluster-namespaces", s.candidates)
	api.HandleFunc("GET /api/affected-namespaces", s.affected)
	api.HandleFunc("POST /api/namespaces", s.add)
	api.HandleFunc("DELETE /api/namespaces/{name}", s.remove)

	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", s.health)
	mux.HandleFunc("POST /api/login", s.login)
	mux.Handle("/api/", s.requireSession(api))
	mux.Handle("/", http.FileServerFS(static))
	return secureHeaders(http.NewCrossOriginProtection().Handler(mux)), nil
}

func secureHeaders(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Security-Policy", "default-src 'self'; frame-ancestors 'none'")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Cache-Control", "no-store")
		next.ServeHTTP(w, r)
	})
}

// requireSession guards the whole API, so a new endpoint is protected by default.
func (s *server) requireSession(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !s.sessions.valid(r) {
			respondError(w, http.StatusUnauthorized, errors.New("login required"))
			return
		}
		next.ServeHTTP(w, r)
	})
}

func (s *server) health(w http.ResponseWriter, _ *http.Request) {
	if !s.cluster.Ready() {
		http.Error(w, "starting", http.StatusServiceUnavailable)
		return
	}
	w.WriteHeader(http.StatusOK)
}

func (s *server) login(w http.ResponseWriter, r *http.Request) {
	request := &loginRequest{}
	if !readBody(w, r, request) {
		return
	}
	token, err := s.sessions.login(request.Username, request.Password)
	if err != nil {
		slog.Warn("login refused", "reason", err)
		code := http.StatusUnauthorized
		if errors.Is(err, errTooManyFailures) {
			code = http.StatusTooManyRequests
		}
		respondError(w, code, err)
		return
	}
	http.SetCookie(w, newCookie(token, s.sessions.lifetime))
	w.WriteHeader(http.StatusNoContent)
}

func (s *server) logout(w http.ResponseWriter, r *http.Request) {
	cookie, err := r.Cookie(sessionCookie)
	if err != nil {
		respondError(w, http.StatusUnauthorized, err)
		return
	}
	s.sessions.logout(cookie.Value)
	http.SetCookie(w, expiredCookie())
	w.WriteHeader(http.StatusNoContent)
}

func (s *server) status(w http.ResponseWriter, _ *http.Request) {
	status, err := s.cluster.Status()
	if err != nil {
		respondError(w, http.StatusInternalServerError, err)
		return
	}
	respond(w, http.StatusOK, status)
}

func (s *server) candidates(w http.ResponseWriter, _ *http.Request) {
	names, err := s.cluster.Candidates()
	if err != nil {
		respondError(w, http.StatusInternalServerError, err)
		return
	}
	respond(w, http.StatusOK, &namespaceList{Namespaces: names})
}

// affected previews a change: ?add=<entry> for an addition, nothing for a removal.
func (s *server) affected(w http.ResponseWriter, r *http.Request) {
	entry := ""
	if r.URL.Query().Has("add") {
		entry = r.URL.Query().Get("add")
		if err := config.ValidateEntry(entry); err != nil {
			respondError(w, http.StatusBadRequest, err)
			return
		}
	}
	names, err := s.cluster.Affected(r.Context(), entry)
	if err != nil {
		respondChangeError(w, err)
		return
	}
	respond(w, http.StatusOK, &namespaceList{Namespaces: names})
}

func (s *server) add(w http.ResponseWriter, r *http.Request) {
	request := &namespaceRequest{}
	if !readBody(w, r, request) {
		return
	}
	if err := config.ValidateEntry(request.Name); err != nil {
		respondError(w, http.StatusBadRequest, err)
		return
	}
	s.finishChange(w, "added", request.Name, s.entries.Add(r.Context(), request.Name))
}

func (s *server) remove(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("name")
	s.finishChange(w, "removed", name, s.entries.Remove(r.Context(), name))
}

func (s *server) finishChange(w http.ResponseWriter, action, name string, err error) {
	if err != nil {
		respondChangeError(w, err)
		return
	}
	slog.Info("namespace "+action, "name", name)
	w.WriteHeader(http.StatusNoContent)
}

func respondChangeError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, config.ErrNotListed):
		respondError(w, http.StatusNotFound, err)
	case errors.Is(err, config.ErrAlreadyListed), errors.Is(err, config.ErrInvalidStored):
		respondError(w, http.StatusConflict, err)
	default:
		slog.Error("cannot change the config", "error", err)
		respondError(w, http.StatusInternalServerError, err)
	}
}

// readBody decodes a JSON body. It answers the request itself on failure.
func readBody(w http.ResponseWriter, r *http.Request, target any) bool {
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxBodyBytes))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(target); err != nil {
		respondError(w, http.StatusBadRequest, fmt.Errorf("invalid request: %w", err))
		return false
	}
	return true
}

func respondError(w http.ResponseWriter, code int, err error) {
	respond(w, code, &errorResponse{Error: err.Error()})
}

func respond(w http.ResponseWriter, code int, body any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	if err := json.NewEncoder(w).Encode(body); err != nil {
		slog.Error("cannot send the response", "error", err)
	}
}
