# Remediation PR verification audit

Started as a static review on 2026-12-09, then re-checked row by row against the code. "Confirmed" means the defect was reproduced by a test or found by reading the current code. "Refuted" means the code does not have the defect. Status is one of: open, fixed (commit + test), or fixed but unverified live. "Live" means it ran against a real Jenkins controller and Docker engine.

## Original rows

| # | Area | Failure and location | Finding | Status | Commit | Test |
|---|---|---|---|---|---|---|
| A1 | Connect | Jenkinsfile.verification needs a `trusted-docker` agent with python3, kind, docker, skopeo, kubectl | Confirmed | Preflight reports it. Fixed but unverified live: the provided agent image (A1b below) | 454b8b6 | jenkins-preflight.test.cjs `preflight reports missing plugins, agent and crumb together` |
| A2 | Authorization | RepositoryCredentials.getPassword needs a reachable broker and valid enrollment | Confirmed (by design) | Open: connect preflight doesn't test broker checkout yet | — | — |
| A3 | CSRF | Desktop tolerates crumb failures on some paths | Confirmed on a different path: main.cjs now reads crumbs everywhere (454b8b6), but jenkins-managed.cjs job/credential writes and jenkins-direct.cjs send POSTs with no crumb at all | See N1 | — | — |
| A4 | Queue | Recovery uses lastBuild, so a burst of builds hides earlier completions | Confirmed | Fixed: history is paged and matched on run ID + SHA | 3fb2f6c | jenkins-reconciliation.test.cjs `recovers an earlier build that finishes last across history pages` |
| A5 | Job layout | safe_url requires HTTPS and a `PR-<n>` child | Confirmed | Fixed through agent environment: `BANKAI_ALLOW_LOCAL_JENKINS_HTTP=1` (loopback only) and `BANKAI_CI_JOB_PATH` (folders and custom names). Not yet part of the Bankai deployment config | 454b8b6 | Not yet tested (reasoned only) |
| A6 | Identity | Manifest read as text and re-encoded before hashing | Confirmed | Fixed: hashes raw bytes | ce1f743 | test_verifier_provenance `test_digest_mismatches_fail_closed` (registry) |
| A7 | Deployment | Fixed kind name deleted before and after every attempt | Confirmed | Fixed: name is unique per attempt. Cleanup on abort, logged cleanup errors and an orphan janitor are in N2 | 17c8cbe | test_review_resources `test_attempts_get_distinct_resources` |
| A8 | Rollout | Objects created in the review namespace, but rollout reads used the default namespace | Confirmed | Fixed | 17c8cbe | Covered by the provenance happy path (simulated) |
| A9 | Verification | artifact-provenance starts false and is never set | Confirmed | Fixed: set only when CI, registry and running digests all match | ce1f743 | `test_matching_manifest_exits_zero`, `test_digest_mismatches_fail_closed` |
| A10 | Health | Strict bodies, no retry | Confirmed | Fixed: capped backoff with jitter. 404 on /ready or /smoke falls back to `/` and records Limited verification | b09b2e8 | test_health_policy (3 tests) |
| A11 | Evidence | Report written only in `finally` | Confirmed | Fixed: atomic checkpoint after each check. Archived in `post { always }`. Desktop rejects partial reports | b8cc676 | `test_partial_report_is_readable_before_deploy` |
| A12 | Publication | ticket-state loads 2000 deliveries and 1000 runs | Confirmed | Fixed: lookup by ticket + SHA, then run ID | 9978a6c | pipeline-ticket-state.test `finds current evidence behind 2501 unrelated deliveries` |
| A13 | State | Failures collapsed to exception class; cleanup errors swallowed | Confirmed | See N2/N3 | — | — |
| A14 | Trust | Expected values are Jenkins parameters; CI binding checks URL shape | Confirmed | Open, see N5/N6 | — | — |
| A15 | Status | ticket-state used the stored head and substituted "passed" when deployment was disabled | Confirmed | Fixed: one decision function (`pipelineReadiness`) reads the live PR head on every decision | 3bf08c2, 38463bb | pipeline-ticket-state.test `rechecks the PR at each readiness decision` |
| A16 | Finding coverage | Runtime probes say nothing about the original vulnerability | Confirmed | Open, see N7 | — | — |

## New findings

| # | Area | Failure and location | Finding | Status | Commit | Test |
|---|---|---|---|---|---|---|
| N1 | CSRF | jenkins-managed.cjs (disable/credential/enable writes) and jenkins-direct.cjs POST without a crumb. On a controller that requires crumbs for this auth mode, the failure looks like a generic HTTP 403 | Confirmed (code reading) | Open | — | — |
| N2 | Cleanup | A Jenkins abort sends SIGTERM. Python died without running `finally`: no cluster deletion, report left partial. `kind delete` failures were swallowed. A failed `kind create` left a half-built cluster | Confirmed: the abort test killed the test process (exit 3) before the fix | Open | — | — |
| N3 | Classification | Every failure was reported as an exception class name. Agent and registry problems looked the same as a bad image | Confirmed | Open | — | — |
| N4 | Limited | The verifier exits 1 on Limited verification, so the Jenkins build turns red even though the app passed what was checked | Reasoned only. Intended: the full-verification gate stays closed and Bankai shows "Limited verification" from the report | Won't fix | — | — |
| N5 | Fork PRs | The multibranch source discovers fork PRs (`ForkPullRequestDiscoveryTrait`, TrustPermission). Deployment claims need a ticket PR + fix SHA, but nothing checks that the PR head repository is the base repository | Confirmed (code reading) | Open | — | — |
| N6 | Secrets | Verifier failure text could carry command output with registry credentials or tokens into the archived report | Confirmed (code reading) | Open | — | — |
| N7 | Honesty | There is no separate vulnerability re-check field | Confirmed | Open | — | — |
| N8 | Supersede | Backend marks old-SHA runs `superseded`, but their Jenkins builds keep running until they finish. Cancellation is manual (`bankai:jenkins-cancel-build`). Readiness can't go green, because the live head is re-read | Confirmed (code reading) | Open | — | — |
| N9 | Preflight | Preflight checks only the `trusted-docker` label. The generated CI Jenkinsfile for OCI artifacts needs a different label, so a fresh controller can pass preflight and still queue CI forever | Confirmed (code reading) | Open | — | — |
| N10 | Concurrency | Jenkinsfile.verification uses `disableConcurrentBuilds()`, so concurrent PRs queue behind each other with a 20-minute timeout each | Reasoned only. Safe, but slow | Open (throughput only) | — | — |

Webhook replay is covered by the unique `pipeline_runs(ticket_id, commit_sha)` index and the `(run_id, destination)` delivery key. Live replay has not been run.

## Execution log

| Item | Status | Evidence |
|---|---|---|
| Docker engine | Executed | Docker Desktop 4.80.0, Engine 29.6.1 linux/amd64 (`docker version` shows Server) |
| Fresh controller preflight | Executed and failed (as expected) | Jenkins 2.580.3 reported four missing plugins and no trusted-docker executor in one response. See remediation-jenkins-live-matrix.md |
