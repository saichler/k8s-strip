package cluster

import (
	"context"
	"errors"
	"fmt"
	"log/slog"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes"
)

// restartPods deletes the namespace's managed pods, so that their controllers
// recreate them through the webhook. Deleting, unlike a rolling update, also
// works for waiting Jobs and operator-owned pods and cannot get stuck on Pending pods.
func restartPods(ctx context.Context, client kubernetes.Interface, namespace string) error {
	pods, err := client.CoreV1().Pods(namespace).List(ctx, metav1.ListOptions{})
	if err != nil {
		return fmt.Errorf("cannot list the pods of %s: %w", namespace, err)
	}
	var errs []error
	restarted := 0
	for i := range pods.Items {
		pod := &pods.Items[i]
		if kindOf(pod) != podManaged {
			continue
		}
		err := client.CoreV1().Pods(namespace).Delete(ctx, pod.Name, metav1.DeleteOptions{
			Preconditions: metav1.NewUIDPreconditions(string(pod.UID)),
		})
		// Gone or replaced since it was listed: it has been restarted.
		if apierrors.IsNotFound(err) || apierrors.IsConflict(err) {
			continue
		}
		if err != nil {
			errs = append(errs, fmt.Errorf("cannot restart pod %s/%s: %w", namespace, pod.Name, err))
			continue
		}
		restarted++
	}
	slog.Info("pods restarted", "namespace", namespace, "count", restarted)
	return errors.Join(errs...)
}
