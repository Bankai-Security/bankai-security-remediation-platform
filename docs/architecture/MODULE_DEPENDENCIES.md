# Module dependencies

`backend/src/modules/boundaries.test.ts` enforces everything under "Rules".

## Modules

| Module | Holds | May use |
|---|---|---|
| `findings` | Finding vocabulary, CSV import, deduplication, due dates | |
| `integrations` | GitHub, Jira, Jenkins and Kido clients, and loading a project's credentials | `findings` |
| `schrift` | Scanning | `findings`, `integrations` |
| `quincy` | Verification and evidence | `integrations` |
| `remediation` | Writing fixes, retry limits, lockfiles, lessons | `findings`, `integrations` |
| `tickets` | Creating tickets, starting fixes, closing and reopening, Jira sync | `findings`, `integrations`, `remediation` |
| `orchestration` | Saving a scan's results and updating tickets | `findings`, `integrations`, `schrift`, `tickets` |

Every module may use `lib/` (logger, database client, queues, encryption, AI providers) and `contracts/`.

## Rules

- A module uses only the modules in its row, so there are no loops.
- Modules never import controllers, routes, middleware, jobs or entry points.
- `lib/` and `contracts/` never import a module.
- The four integrations do not import each other. The one exception: Jenkins uses GitHub's types to fetch a Jenkinsfile.
- Schrift is used through `index.ts` and `reporting/`, Quincy through `index.ts`. The other modules are used file by file.
- Schrift's scanning and Quincy's decisions use no database.

A new module must be added to the table in the test, with what it may use.

## Where future work goes

Except where noted, none of this exists yet. Create a folder when there is code for it, not before.

| Work | Place | Joins at |
|---|---|---|
| A new scanner | `schrift/static` or `schrift/dependency` | `core/normalize.ts` and `core/scan.ts` |
| Dynamic or interactive scanning | `schrift/dynamic`, `schrift/interactive` | `schrift/dynamic` tests an app with ZAP and Schemathesis and returns its own results, kept apart from findings |
| Matching static and dynamic findings | `schrift/correlation` | Exists. `orchestration/live-result.ts` calls it when a live test ends. It only adds links to the result |
| Comparing scans before and after a fix | `quincy/differential` | Exists for the original finding. Two live tests are compared in `schrift/correlation/compare.ts`. Comparing whole scans does not exist. Does not start a scan |
| Policy rules | `quincy/policy` | Before a fix is called ready, beside `verification/pipeline-readiness.ts` |
| Security immunity: tests that stop a fixed vulnerability from returning | `quincy/immunity` | Needs a new table, an approval step, and an isolated runner |
| Dependency graph | `modules/dependency-graph` | Reads findings and lockfiles; used by `remediation`. Needs new tables |

## Still outside the modules

Controllers hold some logic, most of all `pipeline.controller.ts` and `github.controller.ts`. Projects, organisations, sign-in and audit are still in controllers and `lib/`. Moving them means splitting functions, so each needs its own change with its own tests. `lib/repo-file-filter.ts` is not used by anything. `scripts/backfill-pr-webhooks.ts` cannot run, because a function it needs was removed before this work.
