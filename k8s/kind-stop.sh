#!/usr/bin/env bash
# Deletes the KIND cluster created by kind-start.sh.
set -euo pipefail
kind delete cluster --name "${CLUSTER_NAME:-k8s-strip-e2e}"
