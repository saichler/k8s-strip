# End-to-end test coverage

The tests run against a real KIND cluster. Update these lists when the behavior changes.

## UI

Every element of the UI and the Playwright test that checks it. Tests are in `tests/ui.spec.ts` (E5-E14, E18), `tests/screens.spec.ts` (E16) and
`tests/phone.spec.ts` (E15). They run in Chromium, Firefox and WebKit (Safari), E16 also at phone size.

| Screen | Element | Checked | Test |
|---|---|---|---|
| Login | Title, heading, initial focus | Shown, username focused | E16 login |
| Login | Username, Password | Required, masked password, wrong values, emptied after use | E14, E16 login |
| Login | Log in button, Enter key | Both submit | E14, E15, E16 login |
| Login | Error text | Wrong username, wrong password, lockout, cleared on success | E14, E16 login |
| Login | Lockout | Five failures lock the login; the right password works again after a minute | E16 login |
| Main | Log out button | Ends the session on the server | E14, E16 login |
| Main | Session | Kept on reload; an ended one leads to the login | E14, E16 login |
| Main | Connection banner | Appears offline, disappears online | E16 banner |
| Main | Config error banner | Invalid config, cleared when repaired | E7 |
| Main | Apply error banner | Webhook change that does not take effect: reported, nothing restarted, retried | E18 |
| Main | Applying banner | Shown while a change is applied, then hidden | E16 banner |
| Main | Configured list | Empty text, entries, `*` explanation | E5, E6, E15, E16 |
| Main | Remove button | Opens the popup; error when the config is invalid | E5, E7, E13, E15, E16 popup |
| Main | Add field | Required, trimmed, invalid, duplicate and system names, emptied after adding | E5, E12, E16 main page |
| Main | Name suggestions | `*` and existing names; no system or configured names | E16 main page |
| Main | Add button, Enter key | Both open the popup | E5, E15, E16 main page |
| Main | Pods list | Empty text, counts, "Not created yet" | E5, E6, E15, E16 main page |
| Main | Conflict | ResourceQuota, LimitRange | E8 |
| Main | Needs manual restart | Bare pod, running Job | E9, E15 |
| Main | Not fully stripped | Reason shown | E16 notes |
| Popup | Title, text, namespace list | Add, remove, out-of-date page, nothing affected | E5, E13, E15, E16 popup |
| Popup | Cancel button, Escape key | Close it and change nothing | E5, E16 popup |
| Popup | Confirm button | Add, remove, usable again after an error | E5, E13, E15, E16 popup |
| Popup | Error text | Change refused by the server, cleared on reopening | E16 popup |
| Popup | Session ends while open | Noticed by itself or on confirming: closes it and shows the login | E16 popup |
| All | Phone layout | Nothing cut off, button labels on one line | E15 |
| All | Dark theme | Follows the system setting on every screen and the popup; text and controls readable in both themes | E16 dark theme |

## Behavior

| Area | Checked | Test |
|---|---|---|
| Stripping | Every workload kind, init containers, sidecars, pod-level resources, other resources kept, pods with nothing to strip unchanged | E1, E2, E20 |
| Stripping | Huge pages, LimitRange defaults | E8, E21 |
| `-Xms` | Every way to write it, in command, arguments and variables; shell scripts and real JVMs still run | E4, E19 |
| Webhook | Requests it cannot understand; refuses pods rather than letting them in unstripped | E10, E22 |
| Coverage | Listed, unlisted, system and later created namespaces, `*` | E3, E12, E13 |
| Restarts | Deployment, StatefulSet, DaemonSet, waiting Job; a hundred pods on several nodes | E2, E5, E30 |
| No restart | Bare, running Job, static and finished pods; k8s-strip restarting | E9, E10, E27 |
| Config | Every mistake in the file; missing key, ConfigMap or record; edits at the same time | E6, E7, E23, E29 |
| Start | Missing or empty credentials, invalid config, missing ConfigMap or webhook, outside a cluster | E14, E24 |
| Login | Wrong credentials, lockout, expiry after 8 hours or as configured, ended sessions | E14, E16, E25 |
| API | Login needed everywhere, bad input, requests from other sites, headers, health check | E14, E29 |
| Conflicts | Every blocking kind of ResourceQuota and LimitRange, compared with what Kubernetes does | E8, E28 |
| Failures | Webhook not live or missing, pods that cannot be deleted, missing permissions, namespaces being deleted, image policies | E17, E18, E26, E27, E31 |
| Installation | Install, upgrade, uninstall | E11 |

Measured with a coverage build (`go build -cover`) of k8s-strip in the test cluster. The code that
no end-to-end test runs is error handling that cannot be provoked from outside: a failing random
number generator, JSON encoding or informer cache, a port that is in use, and a pod that disappears
between being listed and being deleted.
