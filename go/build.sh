#!/usr/bin/env bash
# Builds the k8s-strip image and pushes it to Harbor.
# Pulling is public, but pushing needs a login, once per machine:
#   ../../l8secure/harbor/harbor-login.sh k8s-strip
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"

IMAGE="registry.layer-8.dev:44443/k8s-strip/k8s-strip:latest"

docker build --no-cache --platform=linux/amd64 -t "$IMAGE" .
docker push "$IMAGE"
