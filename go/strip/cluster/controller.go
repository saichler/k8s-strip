package cluster

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"sync"
	"time"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/fields"
	"k8s.io/client-go/informers"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/tools/cache"

	"github.com/saichler/k8s-strip/go/strip/config"
)

// retryDelay is how long to wait before retrying a change that failed.
const retryDelay = 15 * time.Second

// Controller applies every config change to the cluster, one at a time.
type Controller struct {
	client   kubernetes.Interface
	store    *config.Store
	prober   *Prober
	caBundle []byte
	reporter *reporter
	wake     chan struct{}

	clusterInformers informers.SharedInformerFactory
	configInformers  informers.SharedInformerFactory

	mutex    sync.Mutex
	active   *config.Config
	ready    bool
	applying bool
	lastErr  error
}

// NewController creates a Controller. Run starts it.
func NewController(client kubernetes.Interface, store *config.Store, prober *Prober, caBundle []byte) (*Controller, error) {
	clusterInformers := informers.NewSharedInformerFactory(client, 0)
	core := clusterInformers.Core().V1()
	c := &Controller{
		client:   client,
		store:    store,
		prober:   prober,
		caBundle: caBundle,
		reporter: &reporter{
			namespaces:  core.Namespaces().Lister(),
			pods:        core.Pods().Lister(),
			quotas:      core.ResourceQuotas().Lister(),
			limitRanges: core.LimitRanges().Lister(),
		},
		wake:             make(chan struct{}, 1),
		clusterInformers: clusterInformers,
		configInformers: informers.NewSharedInformerFactoryWithOptions(client, 0,
			informers.WithNamespace(config.SelfNamespace),
			informers.WithTweakListOptions(func(options *metav1.ListOptions) {
				options.FieldSelector = fields.OneTermEqualSelector(metav1.ObjectNameField, config.ConfigMapName).String()
			})),
		active: &config.Config{},
	}
	_, err := c.configInformers.Core().V1().ConfigMaps().Informer().AddEventHandler(cache.ResourceEventHandlerFuncs{
		AddFunc:    func(any) { c.trigger() },
		UpdateFunc: func(any, any) { c.trigger() },
		DeleteFunc: func(any) { c.trigger() },
	})
	if err != nil {
		return nil, fmt.Errorf("cannot watch the config: %w", err)
	}
	return c, nil
}

// trigger asks for another pass. Requests made during a pass are combined.
func (c *Controller) trigger() {
	select {
	case c.wake <- struct{}{}:
	default:
	}
}

// Run applies the stored config, then follows its changes until ctx ends. It
// returns an error when k8s-strip cannot start.
func (c *Controller) Run(ctx context.Context) error {
	configMap, err := c.store.Get(ctx)
	if err != nil {
		return err
	}
	cfg, err := config.Read(configMap)
	if err != nil {
		return err
	}
	// The certificate is new after a start, so the webhook needs it first.
	if err := c.activate(ctx, cfg); err != nil {
		return err
	}
	c.clusterInformers.Start(ctx.Done())
	c.configInformers.Start(ctx.Done())
	for _, synced := range []map[any]bool{syncResult(c.clusterInformers, ctx), syncResult(c.configInformers, ctx)} {
		for informer, ok := range synced {
			if !ok {
				return fmt.Errorf("cannot load the cluster state: %v", informer)
			}
		}
	}
	c.setReady()
	c.follow(ctx)
	return nil
}

func syncResult(factory informers.SharedInformerFactory, ctx context.Context) map[any]bool {
	result := map[any]bool{}
	for informer, ok := range factory.WaitForCacheSync(ctx.Done()) {
		result[informer] = ok
	}
	return result
}

func (c *Controller) follow(ctx context.Context) {
	for {
		var retry <-chan time.Time
		if err := c.reconcile(ctx); err != nil {
			slog.Error("cannot apply the config", "error", err)
			retry = time.After(retryDelay)
		}
		select {
		case <-ctx.Done():
			return
		case <-c.wake:
		case <-retry:
		}
	}
}

// reconcile applies the stored config if it differs from the last applied one.
func (c *Controller) reconcile(ctx context.Context) error {
	err := c.reconcileStored(ctx)
	c.mutex.Lock()
	defer c.mutex.Unlock()
	c.applying = false
	c.lastErr = err
	return err
}

func (c *Controller) reconcileStored(ctx context.Context) error {
	configMap, err := c.store.Get(ctx)
	if err != nil {
		return err
	}
	cfg, err := config.Read(configMap)
	if err != nil {
		return fmt.Errorf("config not applied, the previous one stays active: %w", err)
	}
	applied, err := config.Applied(configMap)
	if err != nil {
		return err
	}
	if cfg.Equal(applied) && cfg.Equal(c.activeConfig()) {
		return nil
	}
	// After a failed or reverted change, the active config can cover
	// namespaces that the applied one does not.
	previous := []*config.Config{applied, c.activeConfig()}
	c.setApplying()
	if err := c.activate(ctx, cfg); err != nil {
		return err
	}
	if err := c.restart(ctx, cfg, previous); err != nil {
		return err
	}
	return c.store.MarkApplied(ctx, cfg)
}

// activate points the webhook at the config's namespaces.
func (c *Controller) activate(ctx context.Context, cfg *config.Config) error {
	if err := syncWebhook(ctx, c.client, cfg, c.caBundle); err != nil {
		return err
	}
	c.mutex.Lock()
	defer c.mutex.Unlock()
	c.active = cfg
	slog.Info("config active", "namespaces", cfg.Namespaces)
	return nil
}

// restart restarts the pods of every namespace that is covered, or was covered
// before. It first makes sure that the webhook change is live everywhere, or
// pods would come back unchanged.
func (c *Controller) restart(ctx context.Context, cfg *config.Config, previous []*config.Config) error {
	namespaces, err := c.client.CoreV1().Namespaces().List(ctx, metav1.ListOptions{})
	if err != nil {
		return fmt.Errorf("cannot list the namespaces: %w", err)
	}
	var affected []string
	for _, namespace := range namespaces.Items {
		if namespace.Status.Phase == corev1.NamespaceTerminating {
			continue
		}
		if coveredByAny(append(previous, cfg), namespace.Name) {
			affected = append(affected, namespace.Name)
		}
	}
	for _, namespace := range affected {
		if err := c.prober.waitFor(ctx, namespace, cfg.Covers(namespace)); err != nil {
			return err
		}
	}
	var errs []error
	for _, namespace := range affected {
		errs = append(errs, restartPods(ctx, c.client, namespace))
	}
	return errors.Join(errs...)
}

// coveredByAny decides which namespaces restart: those covered by the new
// config, and those covered by one that it replaces.
func coveredByAny(configs []*config.Config, namespace string) bool {
	return slices.ContainsFunc(configs, func(cfg *config.Config) bool { return cfg.Covers(namespace) })
}

func (c *Controller) activeConfig() *config.Config {
	c.mutex.Lock()
	defer c.mutex.Unlock()
	return c.active
}

func (c *Controller) setReady() {
	c.mutex.Lock()
	defer c.mutex.Unlock()
	c.ready = true
}

func (c *Controller) setApplying() {
	c.mutex.Lock()
	defer c.mutex.Unlock()
	c.applying = true
}

// Ready reports whether the webhook is registered and the state is loaded.
func (c *Controller) Ready() bool {
	c.mutex.Lock()
	defer c.mutex.Unlock()
	return c.ready
}

// Status describes the active config and every covered namespace.
func (c *Controller) Status() (*Status, error) {
	c.mutex.Lock()
	active, applying, lastErr := c.active, c.applying, c.lastErr
	c.mutex.Unlock()

	namespaces, err := c.reporter.report(active)
	if err != nil {
		return nil, err
	}
	status := &Status{Entries: append([]string{}, active.Namespaces...), Applying: applying, Errors: []string{}, Namespaces: namespaces}
	if lastErr != nil {
		status.Errors = append(status.Errors, lastErr.Error())
	}
	return status, nil
}

// Candidates returns the existing namespaces that can be added to the config.
func (c *Controller) Candidates() ([]string, error) {
	return c.reporter.existing()
}

// Affected returns the existing namespaces whose pods restart when the stored
// config changes now. entry is the one about to be added, or empty. It counts
// stored changes that are not active yet, which the status does not show.
func (c *Controller) Affected(ctx context.Context, entry string) ([]string, error) {
	configMap, err := c.store.Get(ctx)
	if err != nil {
		return nil, err
	}
	stored, err := config.ReadStored(configMap)
	if err != nil {
		return nil, err
	}
	applied, err := config.Applied(configMap)
	if err != nil {
		return nil, err
	}
	configs := []*config.Config{stored, applied, c.activeConfig()}
	if entry != "" {
		configs = append(configs, &config.Config{Namespaces: []string{entry}})
	}
	existing, err := c.reporter.existing()
	if err != nil {
		return nil, err
	}
	return slices.DeleteFunc(existing, func(name string) bool { return !coveredByAny(configs, name) }), nil
}
