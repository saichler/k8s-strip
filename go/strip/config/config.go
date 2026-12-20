// Package config owns the k8s-strip configuration: its format, its validation
// and the ConfigMap it is stored in.
package config

import (
	"errors"
	"fmt"
	"slices"
	"strings"

	"k8s.io/apimachinery/pkg/util/validation"
	"sigs.k8s.io/yaml"
)

const (
	// AllNamespaces covers every namespace except the system ones.
	AllNamespaces = "*"
	// SelfNamespace is where k8s-strip itself runs.
	SelfNamespace = "k8s-strip"
)

// Config is the content of config.yaml.
type Config struct {
	Namespaces []string `json:"namespaces"`
}

// SystemNamespaces returns the namespaces that are never stripped or restarted:
// doing so could block the cluster, or k8s-strip itself.
func SystemNamespaces() []string {
	return []string{"kube-system", "kube-public", "kube-node-lease", "local-path-storage", SelfNamespace}
}

// IsSystem reports whether the namespace is a system namespace.
func IsSystem(namespace string) bool {
	return slices.Contains(SystemNamespaces(), namespace)
}

// Parse reads and validates config.yaml. Unknown fields are errors.
func Parse(data []byte) (*Config, error) {
	if strings.TrimSpace(string(data)) == "" {
		return nil, errors.New("config is empty; expected a 'namespaces' list")
	}
	cfg := &Config{}
	if err := yaml.UnmarshalStrict(data, cfg); err != nil {
		return nil, fmt.Errorf("invalid config: %w", err)
	}
	if err := cfg.validate(); err != nil {
		return nil, err
	}
	return cfg, nil
}

// Marshal writes the config in the format Parse reads.
func (c *Config) Marshal() ([]byte, error) {
	return yaml.Marshal(c)
}

func (c *Config) validate() error {
	var errs []error
	seen := map[string]bool{}
	for _, entry := range c.Namespaces {
		if err := ValidateEntry(entry); err != nil {
			errs = append(errs, err)
		}
		if seen[entry] {
			errs = append(errs, fmt.Errorf("namespace %q is listed twice", entry))
		}
		seen[entry] = true
	}
	return errors.Join(errs...)
}

// ValidateEntry checks one entry of the namespaces list.
func ValidateEntry(entry string) error {
	if entry == AllNamespaces {
		return nil
	}
	if IsSystem(entry) {
		return fmt.Errorf("%q is a system namespace and cannot be stripped", entry)
	}
	if problems := validation.IsDNS1123Label(entry); len(problems) > 0 {
		return fmt.Errorf("invalid namespace name %q: %s", entry, strings.Join(problems, "; "))
	}
	return nil
}

// CoversAll reports whether the config contains "*".
func (c *Config) CoversAll() bool {
	return slices.Contains(c.Namespaces, AllNamespaces)
}

// Covers reports whether pods in the namespace are stripped.
func (c *Config) Covers(namespace string) bool {
	if IsSystem(namespace) {
		return false
	}
	return c.CoversAll() || slices.Contains(c.Namespaces, namespace)
}

// Equal compares two configs, ignoring the order of the entries.
func (c *Config) Equal(other *Config) bool {
	return slices.Equal(sorted(c.Namespaces), sorted(other.Namespaces))
}

func sorted(entries []string) []string {
	result := slices.Clone(entries)
	slices.Sort(result)
	return result
}
