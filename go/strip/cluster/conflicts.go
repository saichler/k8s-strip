package cluster

import (
	"fmt"
	"slices"
	"strings"

	corev1 "k8s.io/api/core/v1"
)

// quotaConflict explains why a ResourceQuota rejects stripped pods, or returns
// "" when it does not.
func quotaConflict(quota *corev1.ResourceQuota) string {
	if appliesOnlyToNotBestEffort(quota) {
		return ""
	}
	blocking := []corev1.ResourceName{
		corev1.ResourceCPU, corev1.ResourceMemory,
		corev1.ResourceRequestsCPU, corev1.ResourceRequestsMemory,
		corev1.ResourceLimitsCPU, corev1.ResourceLimitsMemory,
	}
	var found []string
	for _, name := range blocking {
		if _, ok := quota.Spec.Hard[name]; ok {
			found = append(found, string(name))
		}
	}
	if len(found) == 0 {
		return ""
	}
	return fmt.Sprintf("ResourceQuota %q limits %s: Kubernetes rejects pods without them",
		quota.Name, strings.Join(found, ", "))
}

// appliesOnlyToNotBestEffort is true for quotas that ignore stripped pods.
func appliesOnlyToNotBestEffort(quota *corev1.ResourceQuota) bool {
	if slices.Contains(quota.Spec.Scopes, corev1.ResourceQuotaScopeNotBestEffort) {
		return true
	}
	if quota.Spec.ScopeSelector == nil {
		return false
	}
	for _, requirement := range quota.Spec.ScopeSelector.MatchExpressions {
		if requirement.ScopeName == corev1.ResourceQuotaScopeNotBestEffort {
			return true
		}
	}
	return false
}

// limitRangeConflict explains why a LimitRange rejects stripped pods, or
// returns "". Defaults are not a conflict: the webhook strips them.
func limitRangeConflict(limitRange *corev1.LimitRange) string {
	var found []string
	for _, item := range limitRange.Spec.Limits {
		if item.Type != corev1.LimitTypeContainer && item.Type != corev1.LimitTypePod {
			continue
		}
		found = append(found, computeBounds("min", item.Min)...)
		found = append(found, computeBounds("max", item.Max)...)
		found = append(found, computeBounds("maxLimitRequestRatio", item.MaxLimitRequestRatio)...)
	}
	if len(found) == 0 {
		return ""
	}
	return fmt.Sprintf("LimitRange %q sets %s: Kubernetes rejects pods without requests and limits",
		limitRange.Name, strings.Join(found, ", "))
}

func computeBounds(bound string, list corev1.ResourceList) []string {
	var found []string
	for _, name := range []corev1.ResourceName{corev1.ResourceCPU, corev1.ResourceMemory} {
		if _, ok := list[name]; ok {
			found = append(found, bound+" "+string(name))
		}
	}
	return found
}
