package cluster

import (
	"context"
	"fmt"
	"strings"
	"sync"
	"time"

	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/util/uuid"
	"k8s.io/apimachinery/pkg/util/wait"
	"k8s.io/client-go/kubernetes"
)

const (
	probePrefix   = "k8s-strip-probe-"
	probeImage    = "k8s-strip/probe"
	probeInterval = 250 * time.Millisecond
	probeTimeout  = time.Minute
)

// Prober finds out whether the API server already applies a webhook change. It
// creates a pod in dry-run mode, which runs admission but stores nothing, and
// checks whether the webhook was asked about it. Looking at what the webhook
// saw works even where a quota or a policy then rejects the pod.
type Prober struct {
	client kubernetes.Interface
	mutex  sync.Mutex
	seen   map[string]bool
}

// NewProber creates a Prober.
func NewProber(client kubernetes.Interface) *Prober {
	return &Prober{client: client, seen: map[string]bool{}}
}

// Observe is told the name of every pod the webhook is asked about.
func (p *Prober) Observe(podName string) {
	if !strings.HasPrefix(podName, probePrefix) {
		return
	}
	p.mutex.Lock()
	defer p.mutex.Unlock()
	p.seen[podName] = true
}

func (p *Prober) takeSeen(podName string) bool {
	p.mutex.Lock()
	defer p.mutex.Unlock()
	seen := p.seen[podName]
	delete(p.seen, podName)
	return seen
}

// waitFor blocks until the webhook covers the namespace, or no longer does.
func (p *Prober) waitFor(ctx context.Context, namespace string, covered bool) error {
	var lastErr error
	err := wait.PollUntilContextTimeout(ctx, probeInterval, probeTimeout, true, func(ctx context.Context) (bool, error) {
		name := probePrefix + string(uuid.NewUUID())
		_, lastErr = p.client.CoreV1().Pods(namespace).Create(ctx, probePod(name), metav1.CreateOptions{
			DryRun: []string{metav1.DryRunAll},
		})
		seen := p.takeSeen(name)
		if isGone(lastErr) {
			return true, nil
		}
		if covered {
			return seen, nil
		}
		return !seen && passedWebhooks(lastErr), nil
	})
	if err != nil {
		return fmt.Errorf("webhook change is not active in namespace %s (last probe error: %v): %w", namespace, lastErr, err)
	}
	return nil
}

// passedWebhooks is true when the request got past the mutating webhooks: it
// succeeded, or a quota or policy, which decide later, rejected it.
func passedWebhooks(err error) bool {
	return err == nil || apierrors.IsForbidden(err) || apierrors.IsInvalid(err) || apierrors.IsBadRequest(err)
}

// isGone is true when the namespace was deleted in the meantime.
func isGone(err error) bool {
	return apierrors.IsNotFound(err) || apierrors.HasStatusCause(err, corev1.NamespaceTerminatingCause)
}

// probePod satisfies the strictest pod security standard.
func probePod(name string) *corev1.Pod {
	yes, no := true, false
	return &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{Name: name},
		Spec: corev1.PodSpec{
			AutomountServiceAccountToken: &no,
			SecurityContext: &corev1.PodSecurityContext{
				RunAsNonRoot:   &yes,
				SeccompProfile: &corev1.SeccompProfile{Type: corev1.SeccompProfileTypeRuntimeDefault},
			},
			Containers: []corev1.Container{{
				Name:  "probe",
				Image: probeImage,
				SecurityContext: &corev1.SecurityContext{
					AllowPrivilegeEscalation: &no,
					Capabilities:             &corev1.Capabilities{Drop: []corev1.Capability{"ALL"}},
				},
			}},
		},
	}
}
