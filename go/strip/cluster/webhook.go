package cluster

import (
	"context"
	"fmt"

	admissionregistrationv1 "k8s.io/api/admissionregistration/v1"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/util/retry"

	"github.com/saichler/k8s-strip/go/strip/admission"
	"github.com/saichler/k8s-strip/go/strip/config"
)

const (
	webhookConfigName     = "k8s-strip"
	webhookName           = "pods.k8s-strip.io"
	webhookService        = "k8s-strip-webhook"
	webhookTimeoutSeconds = int32(10)

	// WebhookHost is the name the API server uses to reach the webhook.
	WebhookHost = webhookService + "." + config.SelfNamespace + ".svc"
)

// syncWebhook makes the registered webhook cover exactly the config's
// namespaces. The registration object itself belongs to the manifest, so that
// deleting the manifest also removes the webhook.
func syncWebhook(ctx context.Context, client kubernetes.Interface, cfg *config.Config, caBundle []byte) error {
	configs := client.AdmissionregistrationV1().MutatingWebhookConfigurations()
	err := retry.RetryOnConflict(retry.DefaultRetry, func() error {
		registered, err := configs.Get(ctx, webhookConfigName, metav1.GetOptions{})
		if err != nil {
			return err
		}
		registered.Webhooks = webhooksFor(cfg, caBundle)
		_, err = configs.Update(ctx, registered, metav1.UpdateOptions{})
		return err
	})
	if err != nil {
		return fmt.Errorf("cannot update MutatingWebhookConfiguration %s: %w", webhookConfigName, err)
	}
	return nil
}

func webhooksFor(cfg *config.Config, caBundle []byte) []admissionregistrationv1.MutatingWebhook {
	if len(cfg.Namespaces) == 0 {
		return nil
	}
	path := admission.MutatePath
	timeout := webhookTimeoutSeconds
	// Fail: better to delay a pod than to silently run it unstripped.
	failurePolicy := admissionregistrationv1.Fail
	// IfNeeded: LimitRange defaults are re-added after the first pass.
	reinvocation := admissionregistrationv1.IfNeededReinvocationPolicy
	sideEffects := admissionregistrationv1.SideEffectClassNone
	scope := admissionregistrationv1.NamespacedScope
	return []admissionregistrationv1.MutatingWebhook{{
		Name: webhookName,
		ClientConfig: admissionregistrationv1.WebhookClientConfig{
			Service:  &admissionregistrationv1.ServiceReference{Namespace: config.SelfNamespace, Name: webhookService, Path: &path},
			CABundle: caBundle,
		},
		Rules: []admissionregistrationv1.RuleWithOperations{{
			Operations: []admissionregistrationv1.OperationType{admissionregistrationv1.Create},
			Rule: admissionregistrationv1.Rule{
				APIGroups: []string{""}, APIVersions: []string{"v1"}, Resources: []string{"pods"}, Scope: &scope,
			},
		}},
		NamespaceSelector:       namespaceSelector(cfg),
		FailurePolicy:           &failurePolicy,
		ReinvocationPolicy:      &reinvocation,
		SideEffects:             &sideEffects,
		TimeoutSeconds:          &timeout,
		AdmissionReviewVersions: []string{"v1"},
	}}
}

func namespaceSelector(cfg *config.Config) *metav1.LabelSelector {
	requirement := metav1.LabelSelectorRequirement{
		Key: corev1.LabelMetadataName, Operator: metav1.LabelSelectorOpIn, Values: cfg.Namespaces,
	}
	if cfg.CoversAll() {
		requirement.Operator = metav1.LabelSelectorOpNotIn
		requirement.Values = config.SystemNamespaces()
	}
	return &metav1.LabelSelector{MatchExpressions: []metav1.LabelSelectorRequirement{requirement}}
}
