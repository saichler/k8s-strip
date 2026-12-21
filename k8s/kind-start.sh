#!/usr/bin/env bash
# Creates a KIND cluster and deploys k8s-strip into it. The image comes from the
# public registry, so no registry credentials are needed.
#
# CLUSTER_NAME    default k8s-strip-e2e
# NODE_IMAGE      default: the one of the installed kind; sets the Kubernetes version
# ADMIN_PASSWORD  default: random. Read it back with the command printed at the end
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"

CLUSTER_NAME="${CLUSTER_NAME:-k8s-strip-e2e}"
CONTEXT="kind-${CLUSTER_NAME}"
KUBECTL=(kubectl --context "$CONTEXT")

command -v kind >/dev/null || { echo "Error: kind is not installed" >&2; exit 1; }
if kind get clusters 2>/dev/null | grep -qx "$CLUSTER_NAME"; then
    echo "Error: KIND cluster '$CLUSTER_NAME' already exists; run kind-stop.sh first" >&2
    exit 1
fi

# `kind create cluster` changes the current context; put the user's one back.
PREVIOUS_CONTEXT="$(kubectl config current-context 2>/dev/null || true)"
kind create cluster --name "$CLUSTER_NAME" --config kind-config.yaml --wait 120s ${NODE_IMAGE:+--image "$NODE_IMAGE"}
if [ -n "$PREVIOUS_CONTEXT" ]; then
    kubectl config use-context "$PREVIOUS_CONTEXT"
fi

"${KUBECTL[@]}" create namespace k8s-strip
"${KUBECTL[@]}" -n k8s-strip create secret generic k8s-strip-admin \
    --from-literal=username=admin \
    --from-literal=password="${ADMIN_PASSWORD:-$(openssl rand -hex 12)}"
"${KUBECTL[@]}" apply -f k8s-strip-config.yaml
"${KUBECTL[@]}" apply -f k8s-strip.yaml
"${KUBECTL[@]}" -n k8s-strip rollout status deployment/k8s-strip --timeout=180s

cat <<EOF

k8s-strip is running. Open the UI at https://localhost:9443 (user: admin) with:
  kubectl --context $CONTEXT -n k8s-strip port-forward service/k8s-strip-ui 9443:443
Show the password:
  kubectl --context $CONTEXT -n k8s-strip get secret k8s-strip-admin -o jsonpath='{.data.password}' | base64 -d
EOF
