// Package cluster makes the cluster follow the config: it keeps the webhook
// registration in sync, restarts pods and reports their state.
package cluster

import (
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
)

const jobKind = "Job"

// podKind says how a pod takes part in restarts and in the status.
type podKind int

const (
	podUnspecified podKind = iota
	// podManaged has a controller that recreates it.
	podManaged
	// podBare has no controller: once deleted, it is gone.
	podBare
	// podStatic is run by a kubelet from a file, which the webhook cannot change.
	podStatic
	// podRunningJob belongs to a Job and has started. Deleting it would fail the
	// Job, or even complete it if the process exits cleanly when stopped.
	podRunningJob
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
	controller := metav1.GetControllerOf(pod)
	if controller == nil {
		return podBare
	}
	if controller.Kind == jobKind && pod.Spec.NodeName != "" {
		return podRunningJob
	}
	return podManaged
}

// manualRestartReason says why k8s-strip does not restart this kind of pod. It
// is empty for the kinds that are restarted, or that need no restart.
func (k podKind) manualRestartReason() string {
	switch k {
	case podBare:
		return "no controller would recreate it"
	case podStatic:
		return "static pod, only its file on the node can change it"
	case podRunningJob:
		return "running Job, a restart could fail or complete it"
	default:
		return ""
	}
}
