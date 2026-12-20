// Package admission removes CPU and memory requests and limits, and Java -Xms
// flags, from pods. It only removes: it never adds or sets a value.
package admission

import (
	"fmt"

	corev1 "k8s.io/api/core/v1"
)

const (
	opRemove  = "remove"
	opReplace = "replace"
)

// Operation is one JSON Patch (RFC 6902) operation.
type Operation struct {
	Op    string `json:"op"`
	Path  string `json:"path"`
	Value any    `json:"value,omitempty"`
}

// Result says what has to be removed from a pod, and what cannot be.
type Result struct {
	Patch []Operation
	// Notes explain what was deliberately left in the pod.
	Notes []string
}

// IsStripped reports whether nothing is left in the pod to remove.
func (r *Result) IsStripped() bool {
	return len(r.Patch) == 0 && len(r.Notes) == 0
}

func (r *Result) remove(path string) {
	r.Patch = append(r.Patch, Operation{Op: opRemove, Path: path})
}

func (r *Result) replace(path string, value any) {
	r.Patch = append(r.Patch, Operation{Op: opReplace, Path: path, Value: value})
}

type containerGroup struct {
	path       string
	containers []corev1.Container
}

func containerGroups(spec *corev1.PodSpec) []containerGroup {
	return []containerGroup{
		{path: "/spec/initContainers", containers: spec.InitContainers},
		{path: "/spec/containers", containers: spec.Containers},
	}
}

// Strip inspects a pod. It is the single definition of "stripped": the webhook
// applies its patch and the UI reports on its result.
func Strip(pod *corev1.Pod) *Result {
	result := &Result{}
	keepResources := usesHugePages(&pod.Spec)
	if keepResources {
		result.Notes = append(result.Notes, hugePagesNote)
	} else if pod.Spec.Resources != nil {
		result.stripResources("/spec/resources", pod.Spec.Resources)
	}
	for _, group := range containerGroups(&pod.Spec) {
		for i := range group.containers {
			container := &group.containers[i]
			path := fmt.Sprintf("%s/%d", group.path, i)
			if !keepResources {
				result.stripResources(path+"/resources", &container.Resources)
			}
			result.stripXms(path, container)
		}
	}
	return result
}
