# Threat model

Scope: Bankai's API, workers, Kido, the lockfile runner, Bankai Desktop and the Jenkins it manages. It guides S02's work and is reviewed whenever a boundary below changes. This repository is public, so open weaknesses are tracked privately and not listed here. Report vulnerabilities privately, not in an issue.

## What must be protected
- Customers' source code and findings.
- Credentials: GitHub App keys and tokens, Jira and Jenkins tokens, the database service role, AI provider keys.
- The truth of a result: what "fixed", "tested" and "verified" mean.

## Who may be hostile
- The author of any connected repository or pull request, including its dependencies.
- A signed-in user who tries to reach another project.
- Text in code, advisories, logs or Kido's lessons that tries to steer the model.

## Boundaries

| Boundary | Control today | Planned |
|---|---|---|
| Browser → API | Session, project membership checks, row-level security | Cross-project tests with the job model |
| API ↔ workers | Separate modules | Two services (decision 2) |
| Workers → customer repositories | Scanners get a reduced environment, a time limit and an output limit | A sandbox per scan (decision 4): turned on in staging and production. In it, only the scanners' own sources can be reached |
| Bankai → Kido | Service token, pinned commit, versioned contract, change set checked file by file | Isolated runner (decision 4) |
| Bankai → lockfile runner | Own service, no Bankai secrets | Refuse unsupported lockfiles |
| Desktop → Jenkins | Loopback address, generated password, credentials in the OS store | Run only on computers whose owner accepts that; hosted runner later |
| Jobs → results | Pull request head checked before "ready" | `job_runs` (decision 3) |
| Merge → closed ticket | People merge. A scan of the default branch must prove the fix before the ticket closes, unless a person closes it | |

## Rules
1. No customer workload is offered as isolated until the isolation tests below pass.
2. Missing, partial, stale or timed-out evidence is never shown as passed.
3. Model output never widens access, edits CI pipelines directly or merges.
4. Logs name fields and identifiers, not file contents or tokens.

## Isolation test plan
Run on staging with a synthetic repository before a runner is accepted. Each must fail for the hostile code:
1. Read Bankai's environment variables, files or other processes.
2. Reach the database, Redis, the metadata address or a private network address.
3. Reach any host outside the dependency allowlist, including through a redirect.
4. Use the container engine or gain root.
5. Exceed CPU, memory, disk, process or time limits.
6. Leave a file or process that a later job can see.
7. Return a result for another job, project or commit, or after its lease expired.
