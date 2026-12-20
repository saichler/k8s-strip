# k8s-strip

Removes CPU and memory requests and limits from pods, so that large systems fit on
small test machines and KIND clusters. **For testbeds only.**

- Pods created in the configured namespaces become BestEffort. Other resources, such as
  GPUs and ephemeral storage, are kept.
- Java `-Xms` flags are removed from container commands, arguments and literal env values.
- Nothing is ever added to a pod, and Deployments, StatefulSets etc. are not modified.
- A config change restarts the pods in all configured namespaces, and in those just removed.

## Install

```bash
kubectl create namespace k8s-strip

# The admin user of the UI. There is no default password.
kubectl -n k8s-strip create secret generic k8s-strip-admin \
  --from-literal=username=admin --from-literal=password='<password>'

# Credentials to pull the image from the private Harbor project.
../l8secure/harbor/harbor-pull-secret.sh k8s-strip <context>

kubectl apply -f k8s/k8s-strip-config.yaml   # once: applying it again resets the namespaces
kubectl apply -f k8s/k8s-strip.yaml
```

Remove it with `kubectl delete -f k8s/k8s-strip.yaml`, then restart your pods to give them
their requests and limits back.

## Use

Open <https://localhost:9443> (the certificate is self-signed) after running:

```bash
kubectl -n k8s-strip port-forward service/k8s-strip-ui 9443:443
```

Or edit the config file directly:

```bash
kubectl -n k8s-strip edit configmap k8s-strip-config
```

```yaml
namespaces:
  - my-testbed     # or "*" for all namespaces except the system ones
```

System namespaces are never touched: `kube-system`, `kube-public`, `kube-node-lease`,
`local-path-storage` and `k8s-strip`.

To change the admin password, replace the Secret and run
`kubectl -n k8s-strip rollout restart deployment/k8s-strip`.

## Good to know

- **Pods without a controller** are not restarted, because nothing would recreate them. The
  UI lists them as "Needs manual restart".
- **Running Jobs** are not restarted either and are listed the same way. Deleting the pod of a
  running Job can fail the Job, or make Kubernetes report it as complete. Job pods that are
  still waiting for a node are restarted; with `backoffLimit: 0` that fails the Job.
- **ResourceQuotas** on CPU or memory, and **LimitRanges** with a minimum, maximum or ratio,
  make Kubernetes reject stripped pods, so the namespace's pods do not come back after
  the restart. The UI shows them as conflicts: remove the policy or the namespace.
- **`-Xms` outside the pod spec** cannot be removed: in a ConfigMap or Secret, inside the
  image, or added by a start script. Change it there.
- **Java without `-Xmx`** takes up to a quarter of the host's memory once the container
  limit is gone.
- **If k8s-strip is down**, new pods in the configured namespaces wait until it is back.
- HPAs that use CPU or memory utilization stop working, as they need requests.

## Develop

```bash
cd go && go test ./tests/...     # webhook, config and API tests
go/build.sh                      # build the image and push it to Harbor
k8s/kind-start.sh                # KIND cluster with k8s-strip from Harbor
cd e2e && npm ci && npm test     # end-to-end tests against that cluster
k8s/kind-stop.sh
```
