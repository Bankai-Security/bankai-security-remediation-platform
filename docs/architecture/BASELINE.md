# Baseline before the restructuring

What worked, and what did not, before any file moved. Later phases are compared with this. Recorded on 2026-12-29.

| Repository | `staging` (baseline) | `main` (production) | Branch |
|---|---|---|---|
| Bankai | `228a7ad4` | `d1ac9420` | `refactor/architecture` |
| Kido | `f2f954a` | `b45b9be` | `refactor/architecture` |

Bankai's branch starts from the baseline plus two open pull requests: the contracts and end-to-end test (#31) and the safer Python dependency scan (#32).

## Results on the baseline commits

| Suite | Result |
|---|---|
| Backend: type check, lint, build | Pass (lint has warnings) |
| Backend: unit | 304 pass |
| Backend: integration | 4 pass |
| Backend: queue against a real Redis | 1 pass (timed out once while the Redis image was downloading) |
| Backend: packaged image | **Fails**, see below |
| Backend: image, started with Railway's command | Healthy; worker and API start |
| Frontend: lint, build, image | Pass (lint has warnings) |
| Frontend: unit | 97 pass |
| Lockfile runner: unit | 27 pass |
| Bankai Desktop | 132 pass |
| Jenkins scripts (Python) | 70 pass |
| Kido: unit | 441 run, 8 skipped, none fail |
| Kido: wheel | Builds |

These ran on GitHub on this branch, not on the baseline commits. The branch does not change the code they test.

| Suite | Result |
|---|---|
| Images: Kido (also starts and answers `/v1/health`), four Jenkins images, the live test app | Build |
| Jenkins plugin (Maven) | Pass |
| All 71 migrations on an empty database | Apply |
| Organisation rules in the database | Pass |

The lockfile runner's image test had only run on Windows and could not write its own files on Linux, which is fixed. It rebuilds real lockfiles from public registries; see the `image-lockfile-runner` check for its result.

## Problems that were already there

1. The packaged-image test waited for a log line that commit `8823d041` removed, so it could not pass. It now waits for the line the worker writes.
2. `supabase/tests/remediation_state_machine.sql` tests a database function that migration `20261120160000` dropped. The check skips it and says so. Whether to delete the file is open.
3. GitHub ran neither the frontend, integration, queue, lockfile runner nor Jenkins script tests, and built no images. It does on this branch.

## What must not change

`backend/src/regression/` runs Bankai's code with stand-ins for Supabase, GitHub, Kido, Jira, Redis and the scanners. It replaces only packages and network calls, never Bankai's own files, so moving files must not require editing it. A failure means behaviour changed.

It passes on the baseline commit too, apart from one recorded difference: the pip and pip-audit options that #32 changed.

| Workflow | Checked by |
|---|---|
| Sign-in, session, request origin | `regression/api` |
| Project creation and access | `regression/api` |
| All 131 routes and their guards | `regression/api-routes.txt` |
| CSV findings, deduplication | `regression/api`, `findings/csv-ingest` |
| Repository scan, normalised findings, fingerprints, scanner options | `regression/repo-scan` |
| Tickets, Jira issue creation | `regression/api`, `tickets/ticketing`, `integrations/jira/jira` |
| Jira status sync | `tickets/ticket-status-sync`, `tickets/ticketing` (parts) |
| Fix job, pull request, resume, refusals | `regression/fix-pr` |
| Kido request and result | `regression/fix-pr`, `contracts/`, `e2e/`, Kido's `tests/test_contract.py` |
| Lockfiles | `remediation/lockfile-sync`, `remediation/npm-lockfile`, lockfile runner tests |
| GitHub webhooks | `regression/api`, `controllers/webhook` |
| GitHub connection | `controllers/github`, `controllers/github-oauth` |
| Jenkins connection, CI/CD, evidence | `controllers/pipeline`, `controllers/jenkins-settings`, `integrations/jenkins/`, `quincy/` |
| Queues, workers, timers, entry points | `regression/wiring`, `lib/queue.component` |
| Railway start command and health check | `.github/scripts/railway-start.sh` |
| Organisation rules in the database | `supabase/tests/hierarchy_assertions.sql` |
| Desktop connection | Desktop tests |

Not covered by any automated test: creating and editing organisations through the API (only its routes and database rules are), the two-way Jira sync endpoint, and a real Jenkins build. Check these by hand on staging before a release.

## Fixed points

- Railway imports `dist/worker.js`, then `dist/server.js`, in one container. Both paths stay.
- Fingerprints are stored in customers' projects. A changed fingerprint makes a known finding look new.
- Queue names, job names and job data are shared with jobs already waiting in Redis during a deployment.
