package admission

import (
	"fmt"
	"strings"

	corev1 "k8s.io/api/core/v1"
)

const hugePagesNote = "CPU and memory kept: Kubernetes requires them alongside huge pages"

// strippedResources are the only resources that are removed.
var strippedResources = []corev1.ResourceName{corev1.ResourceCPU, corev1.ResourceMemory}

// stripResources removes cpu and memory from one resources block.
func (r *Result) stripResources(path string, resources *corev1.ResourceRequirements) {
	r.stripList(path+"/requests", resources.Requests)
	r.stripList(path+"/limits", resources.Limits)
}

func (r *Result) stripList(path string, list corev1.ResourceList) {
	var found []corev1.ResourceName
	for _, name := range strippedResources {
		if _, ok := list[name]; ok {
			found = append(found, name)
		}
	}
	if len(found) > 0 && len(found) == len(list) {
		r.remove(path)
		return
	}
	for _, name := range found {
		r.remove(fmt.Sprintf("%s/%s", path, name))
	}
}

func usesHugePages(spec *corev1.PodSpec) bool {
	if spec.Resources != nil && hasHugePages(spec.Resources) {
		return true
	}
	for _, group := range containerGroups(spec) {
		for i := range group.containers {
			if hasHugePages(&group.containers[i].Resources) {
				return true
			}
		}
	}
	return false
}

func hasHugePages(resources *corev1.ResourceRequirements) bool {
	for _, list := range []corev1.ResourceList{resources.Requests, resources.Limits} {
		for name := range list {
			if strings.HasPrefix(string(name), corev1.ResourceHugePagesPrefix) {
				return true
			}
		}
	}
	return false
}
