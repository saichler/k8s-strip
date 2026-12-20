package cluster

import (
	"fmt"
	"slices"
	"strings"

	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/labels"
	corelisters "k8s.io/client-go/listers/core/v1"

	"github.com/saichler/k8s-strip/go/strip/admission"
	"github.com/saichler/k8s-strip/go/strip/config"
)

// NamespaceStatus is the state of one covered namespace.
type NamespaceStatus struct {
	Name   string `json:"name"`
	Exists bool   `json:"exists"`
	// Pods counts live pods: not finished and not terminating.
	Pods     int `json:"pods"`
	Stripped int `json:"stripped"`
	// ManualRestart lists the pods that k8s-strip cannot restart safely, and why.
	ManualRestart []string `json:"manualRestart"`
	// Notes explain pods that cannot be fully stripped.
	Notes []string `json:"notes"`
	// Conflicts are policies that make Kubernetes reject stripped pods.
	Conflicts []string `json:"conflicts"`
}

// Status is the state of k8s-strip.
type Status struct {
	// Entries is the active namespace list, as configured.
	Entries []string `json:"entries"`
	// Applying is true while a config change is being rolled out.
	Applying bool `json:"applying"`
	// Errors are config or restart problems that need attention.
	Errors     []string          `json:"errors"`
	Namespaces []NamespaceStatus `json:"namespaces"`
}

// reporter builds the status from the informer caches.
type reporter struct {
	namespaces  corelisters.NamespaceLister
	pods        corelisters.PodLister
	quotas      corelisters.ResourceQuotaLister
	limitRanges corelisters.LimitRangeLister
}

// existing returns the names of the non-system namespaces, sorted.
func (r *reporter) existing() ([]string, error) {
	namespaces, err := r.namespaces.List(labels.Everything())
	if err != nil {
		return nil, fmt.Errorf("cannot list the namespaces: %w", err)
	}
	names := []string{}
	for _, namespace := range namespaces {
		if !config.IsSystem(namespace.Name) && namespace.Status.Phase != corev1.NamespaceTerminating {
			names = append(names, namespace.Name)
		}
	}
	slices.Sort(names)
	return names, nil
}

// report describes every covered namespace, including listed ones that do not
// exist yet.
func (r *reporter) report(cfg *config.Config) ([]NamespaceStatus, error) {
	existing, err := r.existing()
	if err != nil {
		return nil, err
	}
	result := []NamespaceStatus{}
	for _, name := range existing {
		if !cfg.Covers(name) {
			continue
		}
		status, err := r.reportNamespace(name)
		if err != nil {
			return nil, err
		}
		result = append(result, *status)
	}
	for _, entry := range cfg.Namespaces {
		if entry != config.AllNamespaces && !slices.Contains(existing, entry) {
			result = append(result, *newNamespaceStatus(entry, false))
		}
	}
	slices.SortFunc(result, func(a, b NamespaceStatus) int { return strings.Compare(a.Name, b.Name) })
	return result, nil
}

func newNamespaceStatus(name string, exists bool) *NamespaceStatus {
	return &NamespaceStatus{Name: name, Exists: exists, ManualRestart: []string{}, Notes: []string{}, Conflicts: []string{}}
}

func (r *reporter) reportNamespace(name string) (*NamespaceStatus, error) {
	status := newNamespaceStatus(name, true)
	pods, err := r.pods.Pods(name).List(labels.Everything())
	if err != nil {
		return nil, fmt.Errorf("cannot list the pods of %s: %w", name, err)
	}
	for _, pod := range pods {
		status.addPod(pod)
	}
	slices.Sort(status.ManualRestart)
	slices.Sort(status.Notes)

	quotas, err := r.quotas.ResourceQuotas(name).List(labels.Everything())
	if err != nil {
		return nil, fmt.Errorf("cannot list the quotas of %s: %w", name, err)
	}
	for _, quota := range quotas {
		status.addConflict(quotaConflict(quota))
	}
	limitRanges, err := r.limitRanges.LimitRanges(name).List(labels.Everything())
	if err != nil {
		return nil, fmt.Errorf("cannot list the limit ranges of %s: %w", name, err)
	}
	for _, limitRange := range limitRanges {
		status.addConflict(limitRangeConflict(limitRange))
	}
	slices.Sort(status.Conflicts)
	return status, nil
}

func (s *NamespaceStatus) addConflict(conflict string) {
	if conflict != "" {
		s.Conflicts = append(s.Conflicts, conflict)
	}
}

func (s *NamespaceStatus) addPod(pod *corev1.Pod) {
	kind := kindOf(pod)
	if kind == podFinished || kind == podTerminating {
		return
	}
	s.Pods++
	result := admission.Strip(pod)
	if result.IsStripped() {
		s.Stripped++
		return
	}
	for _, note := range result.Notes {
		s.Notes = append(s.Notes, pod.Name+": "+note)
	}
	if reason := kind.manualRestartReason(); reason != "" && len(result.Patch) > 0 {
		s.ManualRestart = append(s.ManualRestart, pod.Name+": "+reason)
	}
}
