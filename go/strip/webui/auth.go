package webui

import (
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

const (
	// defaultSessionLifetime is how long a login lasts.
	defaultSessionLifetime = 8 * time.Hour
	// sessionLifetimeVariable is the environment variable that changes it.
	sessionLifetimeVariable = "SESSION_LIFETIME"

	sessionCookie    = "k8s-strip-session"
	maxLoginFailures = 5
	loginLockout     = time.Minute
)

var (
	errWrongCredentials = errors.New("wrong username or password")
	errTooManyFailures  = errors.New("too many failed logins, try again in a minute")
)

// SessionLifetime returns how long a login lasts, for example "30m" or "8h".
func SessionLifetime() (time.Duration, error) {
	text := os.Getenv(sessionLifetimeVariable)
	if text == "" {
		return defaultSessionLifetime, nil
	}
	lifetime, err := time.ParseDuration(text)
	if err != nil {
		return 0, fmt.Errorf("invalid %s: %w", sessionLifetimeVariable, err)
	}
	if lifetime < time.Second {
		return 0, fmt.Errorf("invalid %s %q: it has to be at least 1s", sessionLifetimeVariable, text)
	}
	return lifetime, nil
}

// Admin is the one user of the UI.
type Admin struct {
	Username string
	Password string
}

// LoadAdmin reads the admin user from a mounted Secret. There is no default.
func LoadAdmin(dir string) (*Admin, error) {
	username, err := readCredential(dir, "username")
	if err != nil {
		return nil, err
	}
	password, err := readCredential(dir, "password")
	if err != nil {
		return nil, err
	}
	return &Admin{Username: username, Password: password}, nil
}

func readCredential(dir, key string) (string, error) {
	data, err := os.ReadFile(filepath.Join(dir, key))
	if err != nil {
		return "", fmt.Errorf("cannot read the admin %s: %w", key, err)
	}
	// Secrets made from files often end with a newline nobody typed.
	value := strings.TrimRight(string(data), "\r\n")
	if value == "" {
		return "", fmt.Errorf("the admin %s is empty", key)
	}
	return value, nil
}

func (a *Admin) matches(username, password string) bool {
	return sameText(a.Username, username)&sameText(a.Password, password) == 1
}

// sameText compares in constant time, independent of the lengths.
func sameText(a, b string) int {
	hashA, hashB := sha256.Sum256([]byte(a)), sha256.Sum256([]byte(b))
	return subtle.ConstantTimeCompare(hashA[:], hashB[:])
}

// sessions keeps the logins in memory, so a restart ends all of them.
type sessions struct {
	admin    *Admin
	lifetime time.Duration

	mutex       sync.Mutex
	expiry      map[string]time.Time
	failures    int
	lockedUntil time.Time
}

func newSessions(admin *Admin, lifetime time.Duration) *sessions {
	return &sessions{admin: admin, lifetime: lifetime, expiry: map[string]time.Time{}}
}

func (s *sessions) login(username, password string) (string, error) {
	s.mutex.Lock()
	defer s.mutex.Unlock()
	now := time.Now()
	if now.Before(s.lockedUntil) {
		return "", errTooManyFailures
	}
	if !s.admin.matches(username, password) {
		s.failures++
		if s.failures >= maxLoginFailures {
			s.failures = 0
			s.lockedUntil = now.Add(loginLockout)
		}
		return "", errWrongCredentials
	}
	s.failures = 0
	for token, expiry := range s.expiry {
		if now.After(expiry) {
			delete(s.expiry, token)
		}
	}
	token := rand.Text()
	s.expiry[token] = now.Add(s.lifetime)
	return token, nil
}

func (s *sessions) logout(token string) {
	s.mutex.Lock()
	defer s.mutex.Unlock()
	delete(s.expiry, token)
}

func (s *sessions) valid(r *http.Request) bool {
	cookie, err := r.Cookie(sessionCookie)
	if err != nil {
		return false
	}
	s.mutex.Lock()
	defer s.mutex.Unlock()
	expiry, ok := s.expiry[cookie.Value]
	return ok && time.Now().Before(expiry)
}

func newCookie(token string, lifetime time.Duration) *http.Cookie {
	return &http.Cookie{
		Name: sessionCookie, Value: token, Path: "/", MaxAge: int(lifetime.Seconds()),
		HttpOnly: true, Secure: true, SameSite: http.SameSiteStrictMode,
	}
}

func expiredCookie() *http.Cookie {
	cookie := newCookie("", 0)
	cookie.MaxAge = -1
	return cookie
}
