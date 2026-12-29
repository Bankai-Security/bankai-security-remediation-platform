# Quincy: proving a fix works

Quincy follows a fix through CI, deployment and runtime checks for one exact commit, decides its state, and publishes the evidence. It lives in `backend/src/modules/quincy/` and runs in the API and the worker, as the code did before. It is a module, not a service.

| Folder | Holds |
|---|---|
| `index.ts` | Everything the rest of Bankai may use |
| `baseline/` | Whether the original finding is still present in a new scan |
| `verification/` | The verification states, their deadlines, and when a fix is ready to merge |
| `deployment/` | Checking the built image against the commit, storing each ticket's state, timing out stuck runs, resets when the CI provider changes |
| `evidence/` | Writing the evidence report and delivering it to GitHub and Jira |

The states and their wording are in [remediation-verification-states.md](../remediation-verification-states.md).

## Rules

`backend/src/modules/boundaries.test.ts` enforces these:
- The rest of Bankai imports only `index.ts`.
- `baseline/` and `verification/` import nothing outside their own folder: no database, network or settings.
- Quincy does not import controllers, routes, middleware, jobs or Schrift.

## How a scan reaches Quincy

The fix job (`jobs/fix-pr.job.ts`) asks Schrift to scan the fixed commit and gives the findings to `findingStillPresent`. Neither module knows the other.

## Not done yet

These were missing before the move, and the move does not change them:
- A merged pull request marks its ticket Done even when verification did not finish.
- Nothing writes `vulnerability_recheck`, so that check shows "untested".
- Older Jenkins builds are not cancelled when a newer commit arrives.
- The pipeline endpoints in `controllers/pipeline.controller.ts` still hold logic, such as claiming runs and recording results, that belongs here. Moving it means splitting functions, not only files, so it needs its own change.
- Quincy still takes GitHub, Jira and credential functions from `lib/`. Those move in phase F.
