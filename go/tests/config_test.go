package tests

import (
	"strings"
	"testing"

	"github.com/saichler/k8s-strip/go/strip/config"
)

func TestParseConfig(t *testing.T) {
	cases := []struct{ name, yaml, wantError string }{
		{"list", "namespaces: [a, b]", ""},
		{"empty list", "namespaces: []", ""},
		{"star", "namespaces: ['*']", ""},
		{"star and name", "namespaces: ['*', a]", ""},
		{"empty file", "", "empty"},
		{"unknown field", "namespace: [a]", "unknown field"},
		{"bad yaml", "namespaces: [a", "invalid config"},
		{"bad name", "namespaces: [A_b]", "invalid namespace name"},
		{"partial wildcard", "namespaces: ['a*']", "invalid namespace name"},
		{"twice", "namespaces: [a, a]", "listed twice"},
		{"system", "namespaces: [kube-system]", "system namespace"},
		{"itself", "namespaces: [k8s-strip]", "system namespace"},
	}
	for _, c := range cases {
		_, err := config.Parse([]byte(c.yaml))
		if c.wantError == "" && err != nil {
			t.Errorf("%s: %v", c.name, err)
		}
		if c.wantError != "" && (err == nil || !strings.Contains(err.Error(), c.wantError)) {
			t.Errorf("%s: got error %v, want %q", c.name, err, c.wantError)
		}
	}
}

func TestCovers(t *testing.T) {
	star := &config.Config{Namespaces: []string{config.AllNamespaces}}
	listed := &config.Config{Namespaces: []string{"a"}}
	for _, system := range config.SystemNamespaces() {
		if star.Covers(system) {
			t.Errorf("* must not cover %s", system)
		}
	}
	if !star.Covers("anything") || !listed.Covers("a") || listed.Covers("b") {
		t.Error("wrong coverage")
	}
}
