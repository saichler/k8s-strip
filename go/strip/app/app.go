// Package app assembles k8s-strip and runs it.
package app

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"time"

	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/rest"

	"github.com/saichler/k8s-strip/go/strip/admission"
	"github.com/saichler/k8s-strip/go/strip/cluster"
	"github.com/saichler/k8s-strip/go/strip/config"
	"github.com/saichler/k8s-strip/go/strip/webui"
)

const (
	adminDir          = "/etc/k8s-strip/admin"
	webhookAddress    = ":8443"
	uiAddress         = ":9443"
	readHeaderTimeout = 10 * time.Second
	shutdownTimeout   = 5 * time.Second

	// Restarting a big testbed needs more than client-go's default of 5 per second.
	clientQPS   = 100
	clientBurst = 200
)

// Run runs k8s-strip until ctx ends or a part of it fails.
func Run(ctx context.Context) error {
	admin, err := webui.LoadAdmin(adminDir)
	if err != nil {
		return err
	}
	sessionLifetime, err := webui.SessionLifetime()
	if err != nil {
		return err
	}
	client, err := newClient()
	if err != nil {
		return err
	}
	identity, err := admission.NewIdentity(cluster.WebhookHost, "localhost")
	if err != nil {
		return err
	}
	store := config.NewStore(client)
	prober := cluster.NewProber(client)
	controller, err := cluster.NewController(client, store, prober, identity.CABundle)
	if err != nil {
		return err
	}
	ui, err := webui.NewHandler(controller, store, admin, sessionLifetime)
	if err != nil {
		return err
	}
	webhook := http.NewServeMux()
	webhook.Handle("POST "+admission.MutatePath, admission.NewHandler(prober.Observe))

	return runAll(ctx,
		controller.Run,
		serve(webhookAddress, webhook, identity),
		serve(uiAddress, ui, identity),
	)
}

func newClient() (kubernetes.Interface, error) {
	restConfig, err := rest.InClusterConfig()
	if err != nil {
		return nil, fmt.Errorf("k8s-strip has to run inside a cluster: %w", err)
	}
	restConfig.QPS = clientQPS
	restConfig.Burst = clientBurst
	return kubernetes.NewForConfig(restConfig)
}

// runAll runs every part until the first one ends, then stops the others.
func runAll(ctx context.Context, parts ...func(context.Context) error) error {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	results := make(chan error, len(parts))
	for _, part := range parts {
		go func() { results <- part(ctx) }()
	}
	var errs []error
	for range parts {
		errs = append(errs, <-results)
		cancel()
	}
	return errors.Join(errs...)
}

func serve(address string, handler http.Handler, identity *admission.Identity) func(context.Context) error {
	return func(ctx context.Context) error {
		server := &http.Server{
			Addr: address, Handler: handler, TLSConfig: identity.ServerConfig(), ReadHeaderTimeout: readHeaderTimeout,
		}
		failed := make(chan error, 1)
		go func() { failed <- server.ListenAndServeTLS("", "") }()
		select {
		case err := <-failed:
			return fmt.Errorf("cannot serve on %s: %w", address, err)
		case <-ctx.Done():
		}
		shutdownCtx, cancel := context.WithTimeout(context.Background(), shutdownTimeout)
		defer cancel()
		return server.Shutdown(shutdownCtx)
	}
}
