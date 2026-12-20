// k8s-strip removes CPU and memory requests and limits from pods, so that large
// systems fit on small test machines.
package main

import (
	"context"
	"log/slog"
	"os"
	"os/signal"
	"syscall"

	"github.com/saichler/k8s-strip/go/strip/app"
)

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := app.Run(ctx); err != nil {
		slog.Error("k8s-strip stopped", "error", err)
		os.Exit(1)
	}
}
