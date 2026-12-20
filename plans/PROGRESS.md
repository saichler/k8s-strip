# k8s-strip: execution progress

Plan: [k8s-strip.md](k8s-strip.md). To resume after a crash: read this file, run
`git status` and `git log`, then continue at the first phase that is not "Done".
Each phase is committed and pushed to `main` when it is finished.

| Phase | Status | Notes |
|---|---|---|
| 0 Duplication audit | Done | New repository, nothing to extract |
| 1 Config and admission | Done | `go/strip/config`, `go/strip/admission`, tests in `go/tests` |
| 2 Cluster control | Done | `go/strip/cluster`, `go/strip/config/store.go`. Proven against a real API server in phase 5 |
| 3 UI and API | Done | `go/strip/webui`, wiring in `go/strip/app` and `go/main.go` |
| 4 Packaging | Done | Image is in Harbor project `k8s-strip` (private); `k8s/kind-start.sh` deploys it |
| 5 End-to-end verification | In progress | Cluster `k8s-strip-e2e`, tests in `e2e/` |

## How to verify

- Go: `cd go && go build ./... && go vet ./... && go test ./tests/...`
- Image: `go/build.sh`, then `kubectl --context kind-k8s-strip-e2e -n k8s-strip rollout restart deploy/k8s-strip`
- End to end: `k8s/kind-start.sh`, then `cd e2e && npm ci && npm test`

## Log

- 2026-12-20: plan approved, execution started.
- Phase 1 done. `client-go` is pinned to 0.37.0: 0.38 needs Go 1.27, and KIND runs Kubernetes 1.37.
- Phase 2 done. Keep `client-go` pinned when running `go mod tidy`; check that `go.mod` still says 0.37.0 and Go 1.26.
- Phase 3 done.
- Phase 4 done: Harbor project created, image pushed, KIND deployment ready.
