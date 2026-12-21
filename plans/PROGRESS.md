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
| 4 Packaging | Done | Image is in Harbor project `k8s-strip` (public); `k8s/kind-start.sh` deploys it |
| 5 End-to-end verification | Done | all 120 tests pass, with the image pulled from Harbor |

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
- Phase 5 done. Found and fixed by the tests:
  - Deleting the pod of a running Job can make Kubernetes report the Job as complete or failed.
    Running Jobs are now left alone and flagged in the UI (plan D3, test E9).
  - The Remove button wrapped on phones with long namespace names.
- The session expiry time is tested in `go/tests`; the browser test covers a session the server no longer knows.
- **All phases are complete.** The KIND cluster `k8s-strip-e2e` is still running; `k8s/kind-stop.sh` deletes it.
- After phase 5: the confirmation could omit a namespace added seconds before, because it used the page's status. The server now names the affected namespaces (`/api/affected-namespaces`), with a regression test in E5.
- UI coverage review: `e2e/COVERAGE.md` maps every UI element to its test, with the new tests in
  `e2e/tests/screens.spec.ts`. The browser tests run every line of `app.js`.
- Found by the new tests: a policy that rejects the check pod (for example, only images from one
  registry) blocked config changes. Fixed in `go/strip/cluster/probe.go`, test E17.
- The Harbor project is now public: the manifest, the KIND script and the README no longer use pull credentials.
- Added tests for what only Go tests or nothing covered: the login lockout ending after a minute (E16),
  a webhook change that never takes effect (E18) and the dark theme with colour contrast in both themes (E16).
- Every behavior now has an end-to-end test (E19-E31, `e2e/COVERAGE.md`), also in Firefox and WebKit, on a
  three-node cluster, and on Kubernetes 1.34 as well as 1.37. Measured with a coverage build, the tests run
  95.5% of the Go code, up from 85%; the rest is error handling that cannot be provoked from outside.
- Found by the new tests and fixed: static pods started in a covered namespace were shown as stripped although
  they were not (E27), and Enter did not submit the add field in Safari (E16).
- New optional setting `SESSION_LIFETIME`, 8 hours by default (E25).
