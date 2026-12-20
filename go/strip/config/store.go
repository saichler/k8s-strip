package config

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/util/retry"
)

const (
	// ConfigMapName is the ConfigMap that holds the config file.
	ConfigMapName = "k8s-strip-config"
	// FileKey is the config file inside the ConfigMap.
	FileKey = "config.yaml"
	// appliedAnnotation records the last config whose restart has completed.
	appliedAnnotation = "k8s-strip.io/applied"
)

var (
	// ErrAlreadyListed is returned when adding an entry that exists.
	ErrAlreadyListed = errors.New("is already in the list")
	// ErrNotListed is returned when removing an entry that does not exist.
	ErrNotListed = errors.New("is not in the list")
	// ErrInvalidStored means the stored config has to be repaired by hand.
	ErrInvalidStored = errors.New("the stored config is invalid, fix the ConfigMap first")
)

// Store reads and writes the config in its ConfigMap, the only place it exists.
type Store struct {
	client kubernetes.Interface
}

// NewStore creates a Store.
func NewStore(client kubernetes.Interface) *Store {
	return &Store{client: client}
}

// Read parses the config out of the ConfigMap.
func Read(configMap *corev1.ConfigMap) (*Config, error) {
	data, ok := configMap.Data[FileKey]
	if !ok {
		return nil, fmt.Errorf("ConfigMap %s has no key %s", ConfigMapName, FileKey)
	}
	return Parse([]byte(data))
}

// ReadStored is Read for changes made through the UI, which must not touch a
// config that has to be repaired first.
func ReadStored(configMap *corev1.ConfigMap) (*Config, error) {
	cfg, err := Read(configMap)
	if err != nil {
		return nil, fmt.Errorf("%w: %w", ErrInvalidStored, err)
	}
	return cfg, nil
}

// Applied returns the last applied config. Before the first one it is empty.
func Applied(configMap *corev1.ConfigMap) (*Config, error) {
	applied := &Config{}
	data, ok := configMap.Annotations[appliedAnnotation]
	if !ok {
		return applied, nil
	}
	if err := json.Unmarshal([]byte(data), applied); err != nil {
		return nil, fmt.Errorf("invalid annotation %s: %w", appliedAnnotation, err)
	}
	return applied, nil
}

// Get fetches the ConfigMap.
func (s *Store) Get(ctx context.Context) (*corev1.ConfigMap, error) {
	configMap, err := s.client.CoreV1().ConfigMaps(SelfNamespace).Get(ctx, ConfigMapName, metav1.GetOptions{})
	if err != nil {
		return nil, fmt.Errorf("cannot read ConfigMap %s/%s: %w", SelfNamespace, ConfigMapName, err)
	}
	return configMap, nil
}

// MarkApplied records the config as applied.
func (s *Store) MarkApplied(ctx context.Context, cfg *Config) error {
	applied, err := json.Marshal(cfg)
	if err != nil {
		return err
	}
	patch, err := json.Marshal(map[string]any{
		"metadata": map[string]any{"annotations": map[string]string{appliedAnnotation: string(applied)}},
	})
	if err != nil {
		return err
	}
	_, err = s.client.CoreV1().ConfigMaps(SelfNamespace).Patch(
		ctx, ConfigMapName, types.MergePatchType, patch, metav1.PatchOptions{})
	if err != nil {
		return fmt.Errorf("cannot record the applied config: %w", err)
	}
	return nil
}

// Add adds an entry to the stored namespace list.
func (s *Store) Add(ctx context.Context, entry string) error {
	return s.edit(ctx, func(entries []string) ([]string, error) {
		if slices.Contains(entries, entry) {
			return nil, fmt.Errorf("%q %w", entry, ErrAlreadyListed)
		}
		return append(entries, entry), nil
	})
}

// Remove removes an entry from the stored namespace list.
func (s *Store) Remove(ctx context.Context, entry string) error {
	return s.edit(ctx, func(entries []string) ([]string, error) {
		index := slices.Index(entries, entry)
		if index < 0 {
			return nil, fmt.Errorf("%q %w", entry, ErrNotListed)
		}
		return slices.Delete(entries, index, index+1), nil
	})
}

func (s *Store) edit(ctx context.Context, change func(entries []string) ([]string, error)) error {
	return retry.RetryOnConflict(retry.DefaultRetry, func() error {
		configMap, err := s.Get(ctx)
		if err != nil {
			return err
		}
		cfg, err := ReadStored(configMap)
		if err != nil {
			return err
		}
		if cfg.Namespaces, err = change(cfg.Namespaces); err != nil {
			return err
		}
		data, err := cfg.Marshal()
		if err != nil {
			return err
		}
		configMap.Data[FileKey] = string(data)
		_, err = s.client.CoreV1().ConfigMaps(SelfNamespace).Update(ctx, configMap, metav1.UpdateOptions{})
		return err
	})
}
