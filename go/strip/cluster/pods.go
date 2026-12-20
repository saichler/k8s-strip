// Package cluster makes the cluster follow the config: it keeps the webhook
// registration in sync, restarts pods and reports their state.
package cluster

import (
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
)

// podKind says how a pod takes part in restarts and in the status.
type podKind int

const (
	podUnspecified podKind = iota
	// podManaged has a controller that recreates it.
	podManaged
	// podBare has no controller: once deleted, it is gone.
	podBare
	// podStatic is run by a kubelet from a file and bypasses the webhook.
	podStatic
	// podFinished has completed or failed.
	podFinished
	// podTerminating is already being deleted.
	podTerminating
)

func kindOf(pod *corev1.Pod) podKind {
	if pod.DeletionTimestamp != nil {
		return podTerminating
	}
	if pod.Status.Phase == corev1.PodSucceeded || pod.Status.Phase == corev1.PodFailed {
		return podFinished
	}
	if _, mirrored := pod.Annotations[corev1.MirrorPodAnnotationKey]; mirrored {
		return podStatic
	}
	if metav1.GetControllerOf(pod) == nil {
		return podBare
	}
	return podManaged
}
