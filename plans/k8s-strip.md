# Plan: k8s-strip

Status: **approved** (2026-12-20). Execution status: [PROGRESS.md](PROGRESS.md).

k8s-strip is a standalone Kubernetes admission component for testbeds and KIND
clusters. Pods created in the configured namespaces lose their CPU and memory
requests and limits, so they run as BestEffort and large systems fit on small
machines. Java `-Xms` flags are removed as well. k8s-strip only removes settings: it never
sets a replacement value. It uses no Layer 8 components, libraries or base images.

## 1. Decisions

| # | Topic | Decision |
|---|---|---|
| D1 | Java | Remove `-Xms` only. `-Xmx` is untouched and nothing is injected |
| D2 | Scope | Listed namespaces, or `*` for all namespaces except the system ones. A config change restarts the pods in every covered namespace |
| D3 | Pods with no controller (bare pods), and pods of running Jobs | Not deleted, because nothing would recreate them, or the Job could fail or falsely complete. Shown in the UI as "needs manual restart" |
| D4 | UI access | Login with one admin user |

Namespaces that a change *removes* from coverage are restarted too. Otherwise their pods would stay stripped until something else restarts them.

## 2. How stripping works

A `MutatingWebhookConfiguration` sends pod `CREATE` requests to k8s-strip, which
answers with a JSON Patch.

**Removed:** `cpu` and `memory` under `requests` and `limits`, for containers, init
containers (including sidecars) and pod-level `spec.resources`; and Java `-Xms` flags (section 3).
**Kept:** everything else, such as `ephemeral-storage`, GPUs and other extended resources.
**Added:** nothing, not even a label. The UI works out whether a pod is stripped from its spec.

Only pods change. Deployments and StatefulSets still show their original requests,
so nothing drifts from Git or Helm.

Design points:

- **Scope.** The app derives the webhook's `namespaceSelector` from the config: `In` the
  listed namespaces, or for `*`, `NotIn` the system namespaces. Other namespaces never
  call k8s-strip. With `*`, namespaces created later are covered automatically.
- **`failurePolicy: Fail`.** If k8s-strip is down, pod creation in the covered
  namespaces waits (controllers retry) instead of silently creating unstripped pods.
- **System namespaces.** `kube-system`, `kube-public`, `kube-node-lease`,
  `local-path-storage` (KIND's storage provisioner) and `k8s-strip` itself are never
  stripped or restarted. `*` skips them and naming one explicitly is rejected, so the
  component cannot block itself or the cluster.
- **LimitRange.** Kubernetes can re-add default requests after a webhook changes a
  pod. `reinvocationPolicy: IfNeeded` should strip them again; the e2e tests verify it.
- **Conflicts that cannot be stripped.** A ResourceQuota on CPU/memory, or a
  LimitRange with a `min`, `max` or ratio, makes Kubernetes *reject* pods without requests. The UI
  shows these as conflicts. k8s-strip does not modify or delete them.
- **Huge pages.** Kubernetes requires CPU or memory alongside huge pages, so such pods
  are left unchanged and reported.
- **TLS.** The app generates an in-memory CA and certificate at startup and writes the
  `caBundle`. No cert-manager and no stored key. One replica, `Recreate` strategy.

Expected side effects: BestEffort pods are evicted first under memory pressure, and
HPAs based on CPU/memory utilization stop working because they need requests.

## 3. Java `-Xms`

`-Xms` sets the initial heap, so it works like a memory request inside the JVM. The webhook
removes it wherever it is visible in the pod spec, for containers and init containers:

| Where | Example | Result |
|---|---|---|
| Own argument in `command`/`args` | `["java","-Xms4g","-Xmx8g","-jar","a.jar"]` | The `-Xms4g` element is removed |
| Inside a shell string | `sh -c "java -Xms4g -Xmx8g -jar a.jar"` | Only the `-Xms4g` token is cut out |
| Literal env value | `JAVA_OPTS="-Xms4g -Xmx8g"` | `JAVA_OPTS="-Xmx8g"` |

Variable forms such as `-Xms${HEAP}` and `-Xms$(HEAP)` are handled too. No Java detection is
needed, because the flag itself identifies the target.

One exception: if `-Xms` is a container's only argument and no `command` is set, removing it
would make Kubernetes run the image's default arguments instead. That container's `-Xms` is
left in place and logged.

**What it cannot reach.** The webhook sees only the pod spec. It cannot remove an `-Xms` that
is in a ConfigMap or Secret (`envFrom`, `valueFrom`, a mounted `jvm.options`), built into the
image, or added by a start script. Those must be changed at their source: overriding them
would mean injecting a value, which D1 rules out.

**What the JVM does afterwards.** Without `-Xms` it picks its own initial heap, 1/64 of the
memory it sees (measured: about 490 MB on this 30 GB machine, Java 8 and 21). With the
container limit gone, a JVM that has no `-Xmx` sizes its maximum from the host's memory
(measured: about 8 GB here). Apps that set `-Xmx` keep their maximum.

## 4. Configuration and restart

The config file is the key `config.yaml` in the ConfigMap `k8s-strip/k8s-strip-config`.
It is the only source of truth: the UI and `kubectl edit` both change it.

```yaml
namespaces:
  - my-testbed      # or "*" for every namespace except the system ones
```

`*` must be quoted in YAML. If it is listed together with names, `*` applies. An empty list
strips nothing.

The app watches the ConfigMap through the API, because a mounted file can lag by a
minute or more. On a change:

1. **Validate.** An invalid config is not applied: the last good one stays active, the UI
   shows the error and nothing restarts. At startup, an invalid config stops the app with
   a clear error.
2. **Update** the webhook's `namespaceSelector`.
3. **Confirm it is live** with a server-side dry-run pod in each covered namespace,
   retried with a bounded timeout. Otherwise pods could restart before the webhook applies.
4. **Restart** by deleting the pods in all covered namespaces, and in those just removed from
   coverage (D2), so their controllers recreate them.
   This covers Deployments, StatefulSets, DaemonSets, waiting Jobs and operator-owned pods, and
   avoids rolling updates that get stuck on Pending pods. Finished, terminating, static
   and bare pods are skipped, and so are running Jobs: deleting their pods can fail a Job
   or make Kubernetes report it as complete (found in phase 5). It bypasses PodDisruptionBudgets, which suits testbeds only.
5. **Record** the applied config in an annotation, so restarting k8s-strip does not
   restart pods again, and a change made while it was down is still applied.

A listed namespace that does not exist yet is allowed and takes effect once created.

## 5. UI

One responsive page in plain HTML/CSS/JS, embedded in the binary. It shows:

- each covered namespace with total pods, stripped pods, pods needing manual restart, and
  conflicts;
- add (pick an existing namespace, type a name, or choose `*`) and remove, each with a confirmation
  that names the namespaces about to restart;
- any config or restart error.

| Method | Path | Purpose |
|---|---|---|
| POST | `/api/login`, `/api/logout` | Start and end the admin session |
| GET | `/api/status` | Configured entries, covered namespaces, counts, conflicts, errors |
| GET | `/api/cluster-namespaces` | Choices for the add control |
| GET | `/api/affected-namespaces` | Namespaces that would restart; `?add=<name>` for an addition |
| POST | `/api/namespaces` | Add `{"name": "..."}` |
| DELETE | `/api/namespaces/{name}` | Remove |
| GET | `/healthz` | Probes (the only data endpoint without login) |

**Admin login (D4).** One admin user, whose username and password live in the Secret
`k8s-strip/k8s-strip-admin`. It is created once at install time and is never in the manifest
or the repository:

```bash
kubectl -n k8s-strip create secret generic k8s-strip-admin \
  --from-literal=username=admin --from-literal=password='<password>'
```

- Without the Secret, or with an empty value, the app does not start. There is no default password.
- Every `/api` call except login requires a valid session. Sessions are random tokens held in
  memory, in an `HttpOnly`, `Secure`, `SameSite=Strict` cookie that expires after 8 hours.
  Restarting k8s-strip logs the user out.
- Repeated failed logins are rate limited.
- The UI is served over HTTPS with the app's self-signed certificate, so the password is never
  sent in clear text. The browser shows a certificate warning.
- The Service is `ClusterIP`, reached with `kubectl port-forward`.

Input is validated on the server, unknown fields are rejected, and cross-origin writes
are refused, so another web page cannot use an open port-forward. The UI port is separate
from the webhook's TLS port.

## 6. Layout

```
go/
  main.go              wiring only
  strip/config/        parse, validate, watch, save
  strip/admission/     AdmissionReview handler, patch builder, TLS
  strip/cluster/       webhook sync, pod classification, restart
  strip/app/           assembles and runs the parts
  strip/webui/         login, API and embedded page
  tests/               all Go tests, through HTTP endpoints only
  Dockerfile, build.sh
k8s/
  k8s-strip.yaml           Namespace, RBAC, Deployment, Services, webhook config
  k8s-strip-config.yaml    the ConfigMap
  kind-start.sh, kind-stop.sh
e2e/                   Playwright UI tests and cluster scenarios
plans/
```

- **Two manifest files on purpose:** re-applying `k8s-strip.yaml` for an upgrade must not
  reset the namespace list.
- The webhook config is in the manifest, so `kubectl delete -f` removes it and does not
  leave pod creation blocked. The app only updates it.
- **RBAC:** list/watch/delete pods; create pods (dry-run probe); read namespaces, quotas
  and limit ranges; update only its own ConfigMap and webhook config.
- **Dependencies:** `k8s.io/client-go`, `api`, `apimachinery` and `sigs.k8s.io/yaml`.
- **Image:** `registry.layer-8.dev:44443/k8s-strip/k8s-strip:latest`, built from pinned
  public `golang` and `distroless/static` images. Public Harbor project, so no pull
  credentials are needed (changed from private on 2026-12-20). `imagePullPolicy: Always`, per
  the deployment guidelines.
- One manifest serves all environments, as there is no storage to vary.

## 7. Phases

**Phase 0: duplication audit.** New repository, so nothing to extract. Two places could
grow duplicates and get one implementation each: stripping (containers, init containers,
pod level) and pod classification (restart and UI status).

**Phase 1: config and admission.** Config parsing and validation including `*`, patch
builder, `-Xms` removal, TLS. Go tests post real AdmissionReview requests to the HTTPS endpoint.

**Phase 2: cluster control.** Webhook sync, readiness probe, restart, conflict detection,
applied-config record.

**Phase 3: UI and API,** including the admin login.

**Phase 4: packaging.** Dockerfile, build script, manifests, KIND scripts, README, and
ignore rules for build output. Creates the Harbor project `k8s-strip` and pushes the image.

**Phase 5: end-to-end verification** on a dedicated KIND cluster, `k8s-strip-e2e`. Every
command pins that context, so the running `probler` cluster is not touched. The image is
pulled from Harbor, as in a real deployment. Tests wait on state, never on fixed sleeps.

Tests marked **Browser** are Playwright tests that drive the real UI against the KIND
cluster, with no mocks, and check the result in the cluster as well as on the page. Tests
marked **Cluster** check Kubernetes behavior and need no browser. Both live in `e2e/`.

| Test | Runs in | Expected |
|---|---|---|
| E1 Deployment requesting more CPU/memory than the node has | Cluster | Pending; after adding its namespace, all pods Running and BestEffort |
| E2 StatefulSet, DaemonSet, Job, init container, sidecar | Cluster | Stripped; other resources kept |
| E3 Namespace that is not listed | Cluster | Pods unchanged and not restarted |
| E4 Java with `-Xms` as an argument, in a shell string and in an env value | Cluster | Running JVM has no `-Xms`; `-Xmx` and all other flags are unchanged; nothing was added |
| E5 Add and remove a namespace in the browser | Browser | Confirmation names the namespaces to restart; ConfigMap updated, pods restarted; after removal, requests are back |
| E6 Same change with `kubectl edit` | Browser | Same result, and the UI shows it |
| E7 Invalid config | Browser | Error visible in the UI, nothing restarted, old config active |
| E8 LimitRange defaults; ResourceQuota on CPU | Browser | Defaults stripped; quota shown as a conflict |
| E9 Bare pod; running Job | Browser | Not deleted; UI shows "needs manual restart" |
| E10 k8s-strip pod restarted | Cluster | No workload restarts; a change made while it was down is applied |
| E11 Manifest re-applied, then deleted | Cluster | Namespace list survives; after deletion pods are created normally |
| E12 System namespace named explicitly | Browser | Refused with a visible message in the UI; also rejected by the config validation |
| E13 `*` added, then removed | Browser | All non-system pods restarted and stripped; system pods have the same UIDs as before; a namespace created later is covered; after removal, requests are back |
| E14 Login | Browser | Wrong password, no session and expired session are refused on every API call; correct login and logout work; no Secret means no start |
| E15 Small screen: login, status, add, remove | Browser | Same flows work at phone size with touch; nothing is cut off or overlapping |
| E16 Every other screen, popup, button and field, see [COVERAGE.md](../e2e/COVERAGE.md) | Browser, desktop and phone size | Each element works, including its error and empty states |
| E17 A cluster policy that rejects unknown images | Cluster | Config changes are still applied |
| E18 A webhook change that does not take effect | UI | Reported in the UI, no pod restarted, applied once the cause is gone |
| E19 Every way to write `-Xms` | Cluster | Removed; shell scripts still run with the right arguments |
| E20 Resources at every level of the pod | Cluster | Only CPU and memory removed; a pod with nothing to strip is unchanged |
| E21 Huge pages | Browser | Resources kept, reason shown |
| E22 Requests the webhook cannot understand | Cluster | Refused |
| E23 Every mistake in the config file or the ConfigMap | Browser | Reported, nothing restarted |
| E24 Start with something missing or invalid | Cluster | Does not start, the log says why |
| E25 Session expiry | Browser | 8 hours by default, `SESSION_LIFETIME` changes it; then the login appears |
| E26 Webhook registration missing; pods that cannot be deleted | Browser | Reported, then applied once repaired |
| E27 Finished and static pods, namespaces being deleted | Browser | Left alone, static pods flagged |
| E28 Quotas and limit ranges of every kind | Browser | Shown as a conflict exactly when Kubernetes refuses the pod |
| E29 The API called directly | Cluster | Input checked, no change lost when made at the same time |
| E30 A hundred pods on several nodes | Browser | All restarted, stripped and restored |
| E31 Missing permissions; a namespace deleted during a change | Browser | Reported, work goes on afterwards |

## 8. Traceability

One platform: a single responsive web page, tested at desktop and phone size.

| # | Requirement | Phase | Verified by |
|---|---|---|---|
| 1 | Go admission component | 1 | E1, E2 |
| 2 | Strip CPU/memory requests and limits, making pods BestEffort | 1 | E1, E2, E8 |
| 3 | Config file with the namespaces | 1, 2 | E3, E6, E7 |
| 4 | Java `-Xms` removed from the pod spec, nothing injected | 1 | E4 |
| 5 | Config change restarts the pods | 2 | E5, E6, E9, E10, E13 |
| 6 | UI shows the namespaces | 3 | E5, E6, E8, E15 |
| 7 | UI adds and removes namespaces | 3 | E5, E12, E15 |
| 8 | End-to-end test on KIND | 5 | E1-E31 |
| 9 | Deployment manifest | 4 | E11 |
| 10 | Image in the documented registry | 4 | Phase 5 pulls from Harbor |
| 11 | No Layer 8 components | all | Review of `go.mod`, Dockerfile and UI |
| 12 | `*` covers all but the system namespaces | 1, 2 | E13 |
| 13 | Admin user for the UI | 3 | E14 |
| 14 | Playwright UI tests against the KIND cluster | 5 | E5-E9, E12-E16, E18, E21, E23, E25-E28, E30, E31 |

## 9. Rule compliance

Checked against `engineering-101-rulebook.md`, plus the general parts of
`layer-8-guide-lines.md` (planning, tests, KIND, images).

| Rules | How the plan follows them |
|---|---|
| 1 Basics, 4 Structure | Small packages, files under 500 lines, `main.go` only wires. No Go generics in our code |
| 2 Fail fast | `failurePolicy: Fail`, strict config, errors and conflicts shown in the UI |
| 3 One source of truth | The ConfigMap is the only namespace list; the webhook selector is derived from it |
| 5 Boundaries, 11 Build | Standard `client-go`; pinned base images; no vendored code or binaries committed |
| 6, 7, 8 Data and parity | The UI shows every status field; the server rejects unknown fields; one manifest everywhere |
| 9 Security | Admin credentials only in a Secret, login on every API call, HTTPS, validated input, limited RBAC |
| 10 Testing | Tests in `go/tests` and `e2e` use public endpoints, a real cluster and a real browser |
| 12 Process | This plan, its approval, and phase 5 |
| 13 Protobuf | Not applicable: no protobuf model |
