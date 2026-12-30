# System architecture

Bankai finds vulnerabilities in a customer's repository, has them fixed in a pull request, and checks that the fix works. People merge.

## Parts

| Part | Where | What it does |
|---|---|---|
| Frontend | `frontend/` | React app |
| API | `backend/src/server.ts` | Express: sign-in, projects, findings, tickets, settings, webhooks |
| Workers | `backend/src/worker.ts` | Scans, fixes, CI retries, evidence delivery, deadlines |
| Schrift | `backend/src/modules/schrift/` | Finds vulnerabilities ([details](SCHRIFT_ARCHITECTURE.md)) |
| Quincy | `backend/src/modules/quincy/` | Checks that a fix works ([details](QUINCY_ARCHITECTURE.md)) |
| Kido | [Its own repository](https://github.com/Bankai-Security/kido-coding-agent) | Writes fixes ([details](KIDO_INTEGRATION.md)) |
| Lockfile runner | `lockfile-runner/` | Rebuilds lockfiles without any of Bankai's secrets |
| Bankai Desktop | `tools/bankai-desktop/` | Runs a customer's Jenkins on their computer |
| Database and sign-in | `supabase/` | PostgreSQL with row-level security |
| Queue | Redis | BullMQ jobs |

The API and the workers run in one container today. Schrift and Quincy are modules, not services.

## From finding to merge

1. A scan or CSV import saves findings. Repeated findings are recognised by their fingerprint.
2. A finding becomes a ticket, and a Jira issue when Jira is connected.
3. The fix job asks Kido for a change to one exact commit. Dependency updates with a known fixed version skip Kido.
4. Bankai checks the change, rebuilds lockfiles and opens a pull request.
5. Jenkins or hosted CI builds it. Quincy follows the build, deployment and checks for that commit.
6. A failure goes back to Kido, up to a limit. The evidence goes to GitHub and Jira.
7. A person merges. The next scan of the default branch confirms the fix, which closes the ticket.

## Jobs

| Queue | At once | Work |
|---|---|---|
| `repo-scan` | 1 | Scan a repository or pull request |
| `fix-pr` | 2 | Write a fix and open its pull request |
| `jenkins-retry` | 1 | Repair a failed build, deployment or check |

Timers in the worker deliver evidence every 15 seconds, and check deadlines and measure the queues every minute.

## Not built

Interactive scanning, matching static with dynamic findings, policy rules, security immunity, the dependency graph and Soul King do not exist. No part of Bankai pretends to have them. Dynamic scanning is limited to testing an approved app with ZAP and Schemathesis, with a made-up test account when one was approved, when a person starts it.
