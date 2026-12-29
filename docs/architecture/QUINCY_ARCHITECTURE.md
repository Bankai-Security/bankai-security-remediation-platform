# Quincy: proving a fix works

Quincy follows a fix through CI, deployment and runtime checks for one exact commit, decides its state, and publishes the evidence. It lives in `backend/src/modules/quincy/` and runs in the API and the worker, as the code did before. It is a module, not a service.

| Folder | Holds |
|---|---|
| `index.ts` | Everything the rest of Bankai may use |
| `baseline/` | Whether the original finding is still present in a new scan |
| `differential/` | Whether a fix's own commit still has the original finding, and saving that answer |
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

## The vulnerability re-check

After Bankai scans a fix's pull request, the scan job gives the results to `recordFindingRecheck`. It compares them with the ticket's original finding for that exact commit:

| Answer | When |
|---|---|
| Failed | The finding is still reported |
| Passed | The scanner ran, read the file, and no longer reports the finding in code or dependencies the pull request changed |
| Untested | Anything else: the scanner failed, was skipped or could not read the file; the file was deleted or moved; the fix tells the scanner to ignore it; the finding came from a tool Bankai does not run |

Trivy does not say which files it searched for secrets, so its secret findings usually stay "untested".

"Passed" means the scanner no longer finds the problem. Nobody tried to attack the running app.

The answer appears in the scan comment on the pull request. It is also saved in `pipeline_runs.vulnerability_recheck`, which the ticket shows. Only Jenkins creates those rows, so with hosted CI or no CI the ticket still shows "untested". The answer does not decide whether a fix is ready to merge.

## After the merge

A merge is not proof. `markTicketPrMerged` records it, and the ticket and its Jira issue stay In Review. The scan of the default branch then decides (`orchestration/merged-fixes.ts`):

| The scan | The ticket |
|---|---|
| Proves that the finding is gone | Done, in Jira too |
| Still finds it | Stays In Review and says so. "Redo fix" writes another fix |
| Cannot tell, or cannot check this kind of finding | Stays In Review with the reason. A person checks it and marks it Done |
| Does not contain the merge commit yet | Waits for the next scan |

"Merged, not confirmed yet" is status In Review with `github_pr_state` `merged`; `github_pr_error` holds the reason. A ticket that a person closes without that proof says so.

## Not done yet

These were missing before the move, and the move does not change them:
- The re-check does not affect "Ready for manual merge", and is saved only for Jenkins runs.
- Older Jenkins builds are not cancelled when a newer commit arrives.
- The pipeline endpoints in `controllers/pipeline.controller.ts` still hold logic, such as claiming runs and recording results, that belongs here. Moving it means splitting functions, not only files, so it needs its own change.
