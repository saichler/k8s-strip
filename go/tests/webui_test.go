package tests

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes/fake"

	"github.com/saichler/k8s-strip/go/strip/cluster"
	"github.com/saichler/k8s-strip/go/strip/config"
	"github.com/saichler/k8s-strip/go/strip/webui"
)

const goodLogin = `{"username":"admin","password":"secret"}`

// ui runs the real handler and store against an in-memory API server. The
// controller needs a real one and is covered by the end-to-end tests.
type ui struct {
	t      *testing.T
	url    string
	client *http.Client
	store  *config.Store
}

func startUI(t *testing.T, stored string, lifetime time.Duration) *ui {
	t.Helper()
	client := fake.NewClientset(&corev1.ConfigMap{
		ObjectMeta: metav1.ObjectMeta{Namespace: config.SelfNamespace, Name: config.ConfigMapName},
		Data:       map[string]string{config.FileKey: stored},
	})
	store := config.NewStore(client)
	controller, err := cluster.NewController(client, store, cluster.NewProber(client), nil)
	if err != nil {
		t.Fatal(err)
	}
	handler, err := webui.NewHandler(controller, store, &webui.Admin{Username: "admin", Password: "secret"}, lifetime)
	if err != nil {
		t.Fatal(err)
	}
	server := httptest.NewTLSServer(handler)
	t.Cleanup(server.Close)
	jar, err := cookiejar.New(nil)
	if err != nil {
		t.Fatal(err)
	}
	httpClient := server.Client()
	httpClient.Jar = jar
	return &ui{t: t, url: server.URL, client: httpClient, store: store}
}

func (u *ui) call(method, path, body string, headers ...string) (int, string) {
	u.t.Helper()
	request, err := http.NewRequest(method, u.url+path, strings.NewReader(body))
	if err != nil {
		u.t.Fatal(err)
	}
	for i := 0; i < len(headers); i += 2 {
		request.Header.Set(headers[i], headers[i+1])
	}
	response, err := u.client.Do(request)
	if err != nil {
		u.t.Fatal(err)
	}
	defer response.Body.Close()
	data, err := io.ReadAll(response.Body)
	if err != nil {
		u.t.Fatal(err)
	}
	return response.StatusCode, string(data)
}

func (u *ui) expect(want int, method, path, body string, headers ...string) string {
	u.t.Helper()
	code, text := u.call(method, path, body, headers...)
	if code != want {
		u.t.Fatalf("%s %s %s: HTTP %d, want %d: %s", method, path, body, code, want, text)
	}
	return text
}

func (u *ui) entries() []string {
	u.t.Helper()
	configMap, err := u.store.Get(context.Background())
	if err != nil {
		u.t.Fatal(err)
	}
	cfg, err := config.Read(configMap)
	if err != nil {
		u.t.Fatal(err)
	}
	return cfg.Namespaces
}

func (u *ui) expectLoginRequired() {
	u.t.Helper()
	for _, endpoint := range [][2]string{
		{"GET", "/api/status"}, {"GET", "/api/cluster-namespaces"}, {"GET", "/api/affected-namespaces"}, {"POST", "/api/namespaces"},
		{"DELETE", "/api/namespaces/a"}, {"POST", "/api/logout"}, {"GET", "/api/unknown"},
	} {
		u.expect(http.StatusUnauthorized, endpoint[0], endpoint[1], "{}")
	}
}

func TestEveryEndpointNeedsALogin(t *testing.T) {
	u := startUI(t, "namespaces: []", time.Hour)
	u.expectLoginRequired()
	u.expect(http.StatusUnauthorized, "POST", "/api/login", `{"username":"admin","password":"wrong"}`)
	u.expectLoginRequired()
	u.expect(http.StatusNoContent, "POST", "/api/login", goodLogin)
	u.expect(http.StatusOK, "GET", "/api/status", "")
	u.expect(http.StatusNoContent, "POST", "/api/logout", "")
	u.expectLoginRequired()
}

func TestSessionExpires(t *testing.T) {
	// The lifetime is already over when the next request arrives.
	u := startUI(t, "namespaces: []", time.Nanosecond)
	request, err := http.NewRequest("GET", u.url+"/api/status", nil)
	if err != nil {
		t.Fatal(err)
	}
	response, err := u.client.Post(u.url+"/api/login", "application/json", strings.NewReader(goodLogin))
	if err != nil {
		t.Fatal(err)
	}
	response.Body.Close()
	cookie := response.Cookies()[0]
	if !cookie.HttpOnly || !cookie.Secure || cookie.SameSite != http.SameSiteStrictMode {
		t.Errorf("cookie is not protected: %+v", cookie)
	}
	// Send it by hand, or the client would drop the expired cookie itself.
	request.AddCookie(&http.Cookie{Name: cookie.Name, Value: cookie.Value})
	response, err = u.client.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	response.Body.Close()
	if response.StatusCode != http.StatusUnauthorized {
		t.Errorf("expired session: HTTP %d", response.StatusCode)
	}
}

func TestFailedLoginsAreLimited(t *testing.T) {
	u := startUI(t, "namespaces: []", time.Hour)
	for range 5 {
		u.expect(http.StatusUnauthorized, "POST", "/api/login", `{"username":"admin","password":"wrong"}`)
	}
	u.expect(http.StatusTooManyRequests, "POST", "/api/login", goodLogin)
}

func TestAddAndRemoveNamespaces(t *testing.T) {
	u := startUI(t, "namespaces: [a]", time.Hour)
	u.expect(http.StatusNoContent, "POST", "/api/login", goodLogin)
	u.expect(http.StatusNoContent, "POST", "/api/namespaces", `{"name":"b"}`)
	u.expect(http.StatusNoContent, "POST", "/api/namespaces", `{"name":"*"}`)
	if got := strings.Join(u.entries(), ","); got != "a,b,*" {
		t.Errorf("entries: %s", got)
	}
	u.expect(http.StatusConflict, "POST", "/api/namespaces", `{"name":"a"}`)
	u.expect(http.StatusNoContent, "DELETE", "/api/namespaces/%2A", "")
	u.expect(http.StatusNoContent, "DELETE", "/api/namespaces/a", "")
	u.expect(http.StatusNotFound, "DELETE", "/api/namespaces/a", "")
	if got := strings.Join(u.entries(), ","); got != "b" {
		t.Errorf("entries: %s", got)
	}
}

func TestRejectsBadInput(t *testing.T) {
	u := startUI(t, "namespaces: []", time.Hour)
	u.expect(http.StatusNoContent, "POST", "/api/login", goodLogin)
	for _, body := range []string{`{"name":"kube-system"}`, `{"name":"k8s-strip"}`, `{"name":"Bad_Name"}`, `{"name":""}`,
		`{"name":"a","extra":1}`, `not json`} {
		u.expect(http.StatusBadRequest, "POST", "/api/namespaces", body)
	}
	u.expect(http.StatusBadRequest, "GET", "/api/affected-namespaces?add=kube-system", "")
	u.expect(http.StatusBadRequest, "GET", "/api/affected-namespaces?add=", "")
	u.expect(http.StatusForbidden, "POST", "/api/namespaces", `{"name":"a"}`, "Origin", "https://evil.example")
	if got := u.entries(); len(got) != 0 {
		t.Errorf("entries: %v", got)
	}
}

func TestInvalidStoredConfigIsNotOverwritten(t *testing.T) {
	u := startUI(t, "namespaces: [kube-system]", time.Hour)
	u.expect(http.StatusNoContent, "POST", "/api/login", goodLogin)
	u.expect(http.StatusConflict, "GET", "/api/affected-namespaces", "")
	text := u.expect(http.StatusConflict, "POST", "/api/namespaces", `{"name":"a"}`)
	answer := map[string]string{}
	if err := json.Unmarshal([]byte(text), &answer); err != nil || !strings.Contains(answer["error"], "fix the ConfigMap") {
		t.Errorf("unhelpful answer: %s", text)
	}
}

func TestAdminHasNoDefault(t *testing.T) {
	dir := t.TempDir()
	if _, err := webui.LoadAdmin(dir); err == nil {
		t.Error("missing credentials must be an error")
	}
	write := func(key, value string) {
		if err := os.WriteFile(filepath.Join(dir, key), []byte(value), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	write("username", "admin")
	write("password", "\n")
	if _, err := webui.LoadAdmin(dir); err == nil {
		t.Error("an empty password must be an error")
	}
	write("password", "secret\n")
	if admin, err := webui.LoadAdmin(dir); err != nil || admin.Password != "secret" {
		t.Errorf("got %+v, %v", admin, err)
	}
}
