# Staging validation (phase G)

Not started. Merging into `staging` deploys it, so this needs the founder's approval.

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
| Health | `/healthz` answers; the log shows the worker and the API starting | |
| Sign in and out | Works; a signed-out request is refused | |
| Create and edit an organisation (no automated test) | Saved; another user cannot see it | |
| Create a project, connect GitHub | Connected | |
| Import a CSV twice | The second import adds nothing new | |
| Scan the repository | Findings match the last scan; none are "new" because of the move | |
| Triage, create a ticket | A Jira issue appears | |
| Sync Jira both ways (no automated test) | Statuses agree | |
| Fix with Kido | A pull request with the right "tested" or "not tested" wording | |
| Fix a dependency | The lockfile is rebuilt | |
| Fix that changes an executable script | It stays executable | |
| GitHub webhook | A new commit starts a pull request scan | |
| Bankai Desktop and Jenkins (no automated test of a real build) | Connected; a build reports its result | |
| Deployment evidence | Appears on the pull request and in Jira | |
| Queues | No failed or stuck jobs after an hour | |

Write "failed" or "not run" where that is the truth. Production waits until every row passes.
