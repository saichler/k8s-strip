# k8s-strip

**Run large Kubernetes systems on small test machines.**

k8s-strip is a small admission controller that removes CPU and memory requests and limits
from pods as they are created. Kubernetes then schedules them as BestEffort, so a system
sized for a full production cluster fits on a laptop, a test machine or a
[KIND](https://kind.sigs.k8s.io/) cluster. You choose the namespaces in a web UI or a config
file, and k8s-strip restarts their pods for you.

> [!WARNING]
> k8s-strip is for testbeds only. It deletes pods to restart them, bypasses
> PodDisruptionBudgets, and leaves workloads without any resource guarantees.

![The k8s-strip UI with four configured namespaces and the state of their pods](docs/images/overview.png)

## Contents

- [Features](#features)
- [How it works](#how-it-works)
- [Installation](#installation)
- [Usage](#usage)
- [Limitations](#limitations)
- [Security](#security)
- [Development](#development)

## Features

- **Strips requests and limits** for CPU and memory from containers, init containers,
  sidecars and pod-level resources. GPUs, ephemeral storage and other resources are kept.
- **Strips Java `-Xms`**, the initial heap size, from commands, arguments and environment
  values in the pod spec. `-Xmx` is not touched.
- **Only removes, never adds.** Deployments, StatefulSets and other workload definitions stay
  as they are, so nothing drifts from Git or Helm.
- **Applies changes immediately** by restarting the affected pods. Removing a namespace
  restarts its pods with their original settings.
- **Covers one namespace or all of them.** `*` selects every namespace except the system ones,
  including namespaces created later.
- **Shows what needs attention**: pods it cannot restart safely, and policies that make
  Kubernetes reject stripped pods.

## How it works

```mermaid
flowchart LR
    ui[Web UI] --> config[Config file<br>in a ConfigMap]
    kubectl[kubectl edit] --> config
    config --> strip[k8s-strip]
    strip -- "1. sets the covered namespaces" --> api[Kubernetes API server]
    strip -- "2. restarts the pods" --> api
    api -- "3. sends each new pod" --> strip
    strip -- "4. returns it stripped" --> api
```

1. The config file lists the namespaces. The UI and `kubectl` both edit the same file.
2. On a change, k8s-strip updates its mutating webhook and checks that the API server already
   uses it.
3. It deletes the pods in the covered namespaces, and in those just removed from the list.
4. Their controllers recreate them, and the webhook strips each one on the way in.

For example:

| | Before | After |
|---|---|---|
| `resources.requests` | `cpu: 8`, `memory: 16Gi`, `ephemeral-storage: 1Gi` | `ephemeral-storage: 1Gi` |
| `resources.limits` | `cpu: 8`, `memory: 16Gi`, `nvidia.com/gpu: 1` | `nvidia.com/gpu: 1` |
| `args` | `java -Xms8g -Xmx12g -jar app.jar` | `java -Xmx12g -jar app.jar` |

## Installation

### Requirements

- A Kubernetes cluster and `kubectl` with cluster-admin rights. Tested with Kubernetes 1.37.
- Cluster nodes that can reach `registry.layer-8.dev:44443`.

The image is public, so no registry account or pull secret is needed:

```
registry.layer-8.dev:44443/k8s-strip/k8s-strip:latest
```

### Try it on a new KIND cluster

```bash
k8s/kind-start.sh
```

This creates the three-node cluster `k8s-strip-e2e`, deploys k8s-strip and prints how to open the UI and
read the generated admin password. `k8s/kind-stop.sh` deletes the cluster.

### Install on an existing cluster

1. Create the namespace and the admin user. There is no default password.

   ```bash
   kubectl create namespace k8s-strip
   kubectl -n k8s-strip create secret generic k8s-strip-admin \
     --from-literal=username=admin --from-literal=password='<password>'
   ```

2. Deploy:

   ```bash
   kubectl apply -f k8s/k8s-strip-config.yaml
   kubectl apply -f k8s/k8s-strip.yaml
   kubectl -n k8s-strip rollout status deployment/k8s-strip
   ```

### Upgrade

```bash
kubectl apply -f k8s/k8s-strip.yaml
kubectl -n k8s-strip rollout restart deployment/k8s-strip
```

Do not apply `k8s-strip-config.yaml` again: it would reset your list of namespaces.

### Uninstall

```bash
kubectl delete -f k8s/k8s-strip.yaml
```

Pods that are already running stay stripped until you restart them. To have k8s-strip do that,
remove all namespaces in the UI first.

## Usage

### Web UI

```bash
kubectl -n k8s-strip port-forward service/k8s-strip-ui 9443:443
```

Open <https://localhost:9443> and log in with the admin user. The browser warns about the
certificate because it is self-signed.

![The login page](docs/images/login.png)

To add a namespace, pick or type its name, or enter `*` for all except the system namespaces.
Every change asks for confirmation and names the namespaces whose pods will restart. That
includes the ones already in the list.

![The confirmation before adding a namespace](docs/images/confirm.png)

The **Pods** section shows the result for each namespace:

| Shown | Meaning | What to do |
|---|---|---|
| `8 of 8 stripped` | Every live pod runs without CPU and memory settings | Nothing |
| `Not created yet` | The namespace is listed but does not exist | Nothing; it is covered once created |
| Needs manual restart | Restarting the pod could lose it or its work | Recreate the pod yourself when it suits you |
| Conflict | A policy makes Kubernetes reject stripped pods | Remove the policy, or the namespace from the list |
| Not fully stripped | The pod has settings that cannot be removed safely | See the reason shown |

The UI also works on phones and follows the system's dark mode:

<img src="docs/images/phone-dark.png" alt="The UI on a phone in dark mode" width="300">

### Config file

```bash
kubectl -n k8s-strip edit configmap k8s-strip-config
```

```yaml
namespaces:
  - payments
  - webshop
```

Or, for everything except the system namespaces (the quotes are required):

```yaml
namespaces:
  - "*"
```

Changes apply when you save. If the file is invalid, the UI shows the error, the previous
config stays active and no pod is restarted.

`kube-system`, `kube-public`, `kube-node-lease`, `local-path-storage` and `k8s-strip` are system
namespaces. They are never touched and cannot be listed.

### Change the admin password

```bash
kubectl -n k8s-strip create secret generic k8s-strip-admin \
  --from-literal=username=admin --from-literal=password='<new password>' \
  --dry-run=client -o yaml | kubectl apply -f -
kubectl -n k8s-strip rollout restart deployment/k8s-strip
```

## Limitations

- **Quotas and limit ranges.** With a ResourceQuota on CPU or memory, or a LimitRange with a
  minimum, maximum or ratio, Kubernetes rejects stripped pods. The namespace's pods are then
  deleted but **do not come back** until you resolve the conflict. Check for these before adding
  a namespace, especially with `*`:
  `kubectl get resourcequota,limitrange --all-namespaces`
- **Pods without a controller** are not restarted, because nothing would recreate them.
- **Running Jobs** are not restarted, because that can fail a Job or make Kubernetes report it as
  complete. Job pods still waiting for a node are restarted; a Job with `backoffLimit: 0` fails
  when that happens.
- **`-Xms` outside the pod spec** is not removed: in a ConfigMap or Secret, inside the image, or
  added by a start script.
- **`-Xms` computed with backticks**, such as ``-Xms`echo 4g` ``, is not removed.
- **Java without `-Xmx`** sizes its maximum heap from the memory of the host, by default a quarter
  of it, once the container limit is gone.
- **Huge pages.** Pods that use them keep their CPU and memory settings, as Kubernetes requires.
- **Autoscaling** on CPU or memory utilization stops working, because it needs requests.
- **Static pods** keep their settings, because only the file on their node can change them.
- **If k8s-strip is down**, new pods in the covered namespaces wait until it is back.

## Security

- The UI has one admin user, stored in a Kubernetes Secret. k8s-strip does not start without it.
- The UI and the webhook use HTTPS. The certificate is created in memory at every start.
- Sessions last 8 hours and end when k8s-strip restarts. To change that, set the environment
  variable `SESSION_LIFETIME` of the Deployment, for example to `30m`. After five failed logins, logging in is
  blocked for a minute.
- The UI is not exposed outside the cluster; it is reached through `kubectl port-forward`.
- k8s-strip can list, create and delete pods in the whole cluster. It creates pods only as dry
  runs, to check its webhook.

## Development

| Path | Content |
|---|---|
| `go/strip/` | The application: `admission`, `cluster`, `config`, `webui`, `app` |
| `go/tests/` | Tests of the webhook, the config and the API |
| `e2e/` | Playwright tests of the UI and the behavior on a KIND cluster |
| `k8s/` | Manifests and KIND scripts |
| `plans/` | The design and its progress log |

```bash
(cd go && go test ./tests/...)           # needs Go 1.26
go/build.sh                              # builds the image and pushes it (needs a registry login)

k8s/kind-start.sh                        # creates the test cluster
(cd e2e && npm ci && npx playwright install chromium firefox && npm test)
k8s/kind-stop.sh
```

The end-to-end tests change the k8s-strip config and reinstall it, so run them only against the
test cluster. They always use the context `kind-k8s-strip-e2e`, or `kind-$CLUSTER_NAME` if set.
They cover Chromium, Firefox and WebKit, the engine of Safari, which runs in a Docker container.
To test another Kubernetes version, set `NODE_IMAGE` for `kind-start.sh`, for example to
`kindest/node:v1.34.11`. One run changes one cluster, so to run projects in parallel, give each
its own cluster: `CLUSTER_NAME=second npx playwright test --no-deps --project=firefox`.

## License

[Apache License 2.0](LICENSE)
