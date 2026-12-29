# Staging validation (phase G)

Run on 2026-12-29 against Bankai `6ba5f5b7` and Kido `131f62dc`. Mostly passed; the open rows are below. The founder released the same code to production before this list was finished.

## Before merging

1. Every check on both pull requests is green.
2. Staging uses its own database, Redis, GitHub App, Jira app and service tokens. This was true on 2026-12-29; check again.
3. No scan or fix is running on staging.
4. The versions running now are written down, for [rollback](ROLLBACK_RUNBOOK.md).

Merge Kido first, then Bankai. Either order works, because the contract only gained descriptions of what Kido already does.

## After the deployment

Use a test project and a test repository.

| Workflow | Expected | Result |
|---|---|---|
| Health | `/healthz` answers; the log shows the worker and the API starting | Passed |
| Sign in and out | Works; a signed-out request is refused | Sign-in and refusing signed-out requests passed. Signing out: not run |
| Create and edit an organisation (no automated test) | Saved; another user cannot see it | Create and rename passed. Second user: not run |
| Create a project, connect GitHub | Connected | Create passed. Connecting again: not run; the existing connection works |
| Import a CSV twice | The second import adds nothing new | Passed: 3 new, then 0 new |
| Scan the repository | Findings match the last scan; none are "new" because of the move | Passed: 0 new, 0 changed, 0 missing; every scanner completed |
| Triage, create a ticket | A Jira issue appears | Passed, twice |
| Sync Jira both ways (no automated test) | Statuses agree | Failed for both open pull requests: Jira was not moved to In Review. Changes made in Jira: not run |
| Fix with Kido | A pull request with the right "tested" or "not tested" wording | Passed: a one-line fix, correctly marked "Not tested" |
| Fix a dependency | The lockfile is rebuilt | Passed: the lockfile was rebuilt |
| Fix that changes an executable script | It stays executable | Not run here; covered by a unit test |
| GitHub webhook | A new commit starts a pull request scan | Passed: both pull requests were scanned |
| Bankai Desktop and Jenkins (no automated test of a real build) | Connected; a build reports its result | Passed for both fixes, on the second attempt to connect (see below) |
| Deployment evidence | Appears on the pull request and in Jira | Passed for both fixes: deployed to a temporary environment, the running image matched the build, evidence published to both |
| Queues | No failed or stuck jobs after an hour | Not run: watched for about 20 minutes, no new failures |

Write "failed" or "not run" where that is the truth. Production normally waits until every row passes.

## Found on staging

None of these comes from the restructuring as far as the code and older logs show.

| Problem | Effect | Next step |
|---|---|---|
| Moving a Jira issue to In Review fails | The issue keeps its old status while the pull request is open | Check whether the Jira project offers an "In Review" step |
| The `kido_lessons` migration was not applied | Kido started every fix without earlier lessons | Applied to staging and production on 2026-12-29; the table exists and refuses public access. Saving a lesson is not yet confirmed: check after the next Kido fix |
| Reconnecting GitHub can leave the old webhook behind | GitHub's calls to it are refused; the new one works | Delete the old webhook, then fix the reconnect |
| Desktop can start a new build agent before Docker has removed the old one | Connecting Jenkins fails with "container name is already in use"; trying again works | Wait for the removal to finish |
| Desktop stops an agent image build after 15 minutes | Setup can fail on a slow connection; it took about 13 minutes here | Raise the limit or show progress |

Staging and production copies of Desktop on one computer share one Jenkins and one pipeline per repository. The last copy to connect owns the pipeline, so disconnect the staging copy after testing and open the project in the production copy.
