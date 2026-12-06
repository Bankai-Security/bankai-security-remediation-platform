# Bankai Repository Automation Plan

## Purpose

Plan a low-friction workflow for connecting a source repository, scanning and triaging security findings, creating remediation tickets, preparing pull requests, verifying them with CI, and keeping Jira and pull request evidence in sync. This document describes the target workflow; checked-in implementation status is tracked separately in `bankai-cicd-implementation-checklist.md`.

## Product goals

- Let a new user get from repository connection to an initial scan without first configuring CI or Jira.
- Prefer one-click authorization and guided setup over asking users to find and copy URLs, usernames, and API tokens.
- Support users with existing Jenkins, users with local Jenkins, users without Jenkins, and users who choose hosted CI.
- Run at most one automatic CI build for each pull request revision and report its result against the exact commit.
- Keep human review and merge control. Bankai must not merge remediation pull requests automatically.
- Treat unavailable or unconfigured integrations as skipped or awaiting setup, never as passed.

## Target user journey

1. **Add a repository.** The user authorizes GitHub and selects a repository, preferably through a repository picker.
2. **Scan automatically.** Once the repository is connected, Bankai queues an initial scan and shows progress. Findings appear in AI Triage.
3. **Triage findings.** Bankai groups, deduplicates, prioritizes, and explains findings with confidence and source context.
4. **Create or assign tickets.** The user selects findings to create or assign remediation tickets. An optional policy may automatically create tickets for findings that meet configured severity and confidence thresholds; default behavior should avoid creating noisy or duplicate tickets.
5. **Choose a verification path.** Offer three clear choices: **Use existing Jenkins**, **Set up Jenkins**, or **Use hosted CI**. The user may continue scanning and ticketing without choosing CI.
6. **Connect Jira if desired.** A one-click authorization discovers the user's Jira sites and projects. The user selects the destination project, then Bankai links tickets and synchronizes agreed status fields.
7. **Prepare a remediation pull request.** When a ticket is assigned for remediation, Bankai proposes and implements a fix and opens or updates a pull request. A human reviews and merges it.
8. **Scan and build each pull request revision.** A GitHub pull request open or update event queues a PR-scoped scan for the exact head commit. The selected CI system builds that revision. Bankai reports scan and build results on the ticket and adds concise, secret-free evidence to the pull request.
9. **Recover safely.** Delays, disconnections, expired authorization, and ambiguous results remain visible as waiting or needs-review states. Bankai reconciles existing work before offering a retry.

For Bankai-generated remediation pull requests, PR scanning verifies the proposed change but must not create duplicate findings or tickets from Bankai's own remediation branch. Repeated webhook deliveries must be idempotent.

## Repository onboarding and scanning

- Connecting GitHub should enqueue one initial scan automatically; users should not need a second manual “Scan repository” action to get started.
- If automatic webhook registration is unavailable, guide the user through adding the required webhook and clearly show whether ongoing scans are active.
- Default-branch pushes may queue subsequent full repository scans.
- Pull request open and synchronize events should queue a scan bound to the PR head SHA and base revision. PR scan results should be distinguishable from baseline scans.
- Ignore deleted branches, duplicate deliveries, and Bankai's own remediation branches where scanning would cause feedback loops.
- Present findings in AI Triage with a clear path to select, assign, or create tickets. Auto-ticketing, if enabled, must be configurable and deduplicated by finding fingerprint.

## Jenkins setup paths

At setup, explain the available paths before asking for connection details.

### Use existing Jenkins

- Prefer a **Connect Jenkins** authorization or secure pairing flow that avoids manual URL, username, and API-token entry where supported.
- Discover the Jenkins endpoint, accessible jobs, and a matching multibranch pipeline after authorization.
- If no matching multibranch pipeline exists, offer guided creation and configuration for the selected repository. Verify that PR branch discovery and GitHub event triggers work before marking setup complete.
- Keep manual URL and API-token entry as a supported fallback. Store credentials securely and never include them in source files, logs, or PR evidence.

### Set up Jenkins

- If the user has no Jenkins installation, offer setup guidance for a supported Jenkins installation or recommend the hosted CI option for the shortest path.
- Do not imply Jenkins is included or available until it is reachable and setup has been verified.
- Do not expose a local Jenkins server publicly just to make it reachable by Bankai.

### Local Jenkins

- Support Jenkins running on the user's own computer through Bankai Desktop or a secure local companion.
- Make the runtime dependency explicit: if the local connection or companion is required to observe builds and it is offline, show that reporting is paused and resume reconciliation when it reconnects.
- Do not send local Jenkins credentials to Bankai's hosted service. Use protected local storage and a scoped pairing protocol.
- A remote hosted Bankai service must not assume it can access `localhost` or a private-network Jenkins server.

### Use hosted CI

- Offer hosted CI, such as a repository-native GitHub Actions workflow, when Jenkins is absent or the user wants to avoid installing and maintaining Jenkins.
- Show any proposed workflow for review before adding it to the repository. Do not invent deployment destinations or credentials.
- Keep scan, triage, ticketing, and remediation usable if the user chooses no CI provider.

## Jenkins multibranch and job behavior

- Jenkins multibranch pipelines should discover pull requests and create the PR job automatically. Bankai should guide the user to create and configure the multibranch parent only when no suitable one exists.
- A Jenkins job is associated with a repository/project, not newly created for each finding or PR.
- Validate repository identity, PR discovery, and one test PR event as part of connection setup. Explain missing Jenkins permissions, webhook support, or branch-source plugins with an actionable setup step.
- Keep deployment jobs separate from PR verification jobs. Deployment remains optional, uses an explicitly selected job, and runs only after configured checks pass.

## Single-build rule and exact-commit reconciliation

Jenkins's native PR trigger is the sole automatic trigger for PR verification. Bankai observes and reports the build; it must not start a second build just because the first build is slow to appear.

- Define an automatic run identity using repository, pull request number, full head commit SHA, and verification policy/version.
- Match a Jenkins build using PR identity and the full checked-out commit SHA, not only the job's latest build timestamp.
- After a PR event, display **Waiting for Jenkins** while reconciling the matching queue item/build. Continue reconciliation after temporary outages or when Bankai Desktop reconnects.
- Do not fall back to a Jenkins build-start request when discovery is delayed or the result is ambiguous.
- Allow another build only for a new PR head SHA or an explicit retry after the previous build is confirmed terminal. A remediation retry that changes code must create a new commit and therefore a new run identity.
- Before retrying after a timeout, app restart, or lost connection, check Jenkins queue/build state. If identity cannot be proven, stop for review instead of risking duplicate work.
- Keep build-start POST requests non-retryable unless Jenkins confirms no queue item/build was created.
- Treat duplicate GitHub webhooks and duplicate terminal Jenkins reports as idempotent updates to the same run.

## Jira connection and issue synchronization

- Prefer a **Connect Jira** one-click Atlassian OAuth flow for Jira Cloud.
- After authorization, discover accessible Jira sites and projects and ask the user to select the destination project.
- Keep manual URL/token setup as a fallback. Store credentials securely and limit permissions to the operations Bankai needs.
- Link Jira issues to Bankai tickets, findings, and remediation pull requests. Synchronize an explicitly defined set of statuses and relevant verification results.
- Make issue creation and updates idempotent so webhook retries or repeated synchronization do not create duplicate Jira issues.
- Explain permissions or site-access failures and let the user continue with Bankai tickets without Jira.
- For Jira Data Center or private deployments, determine whether a local companion or another approved network path is needed; do not assume the hosted service can reach private endpoints.

## Evidence, retries, and human control

- PR evidence may include finding summary, ticket key, exact commit SHA, scan outcome, Jenkins/hosted CI result and build link, timestamps, bounded retry count, and deployment result when configured.
- Evidence must not include credentials, tokens, raw console logs, or sensitive environment values. Link to CI logs rather than copying them into pull request comments.
- Update a stable Bankai evidence comment rather than creating a new comment for every retry or status update.
- Bound automated remediation retries. Retry only actionable code/test/build failures; route setup, permission, infrastructure, identity mismatch, and ambiguous failures to human review.
- Never present a skipped, not-configured, pending, or locally unverified result as a successful required check.
- Keep pull request review, merge, and deployment approvals under the user's configured policy; this plan does not authorize automatic merging.

## Delivery phases

1. **Contracts and state model:** Define project integration choices, scan types, ticket-creation policy, PR run identity, CI states, Jira synchronization states, retry rules, and evidence contract.
2. **Low-friction repository onboarding:** Add GitHub repository selection, automatic initial scan, clear webhook readiness, triage flow, and optional threshold-based ticket creation.
3. **PR scan lifecycle:** Handle PR open/update events, bind scans to exact SHAs, deduplicate events/results, and prevent remediation feedback loops.
4. **CI choice and setup:** Add existing Jenkins, guided Jenkins setup, local Jenkins/companion, and hosted CI options. Preserve scan and ticketing when CI is skipped.
5. **Jenkins job discovery and creation:** Implement authorization/pairing, multibranch discovery, guided creation when missing, PR-discovery validation, and clear recovery instructions.
6. **Single-build reporting:** Make Jenkins PR builds event-driven and read-only from Bankai's perspective; correlate exact commit results and reconcile without duplicate starts.
7. **One-click Jira and synchronization:** Add Atlassian OAuth, site/project selection, ticket linking, idempotent issue creation, and defined status synchronization.
8. **Hardening and rollout:** Verify retries, outages, offline Desktop, webhook duplicates, permissions, local/private networking, evidence redaction, and migration behavior. Roll out behind per-project settings and monitor duplicate-build, scan, and issue-creation rates.

## Acceptance criteria

- Connecting a repository automatically queues exactly one initial scan.
- Findings are deduplicated and available in triage; ticket creation follows the user's selected or configured policy.
- Jenkins setup supports an existing installation, a guided setup when absent, and local Jenkins without public exposure.
- If a multibranch job is missing, Bankai guides the user through creating and validating it.
- Hosted CI is offered when Jenkins is unavailable, and all non-CI Bankai features remain usable if no CI is configured.
- Jira Cloud can be connected with one-click authorization and project selection; issue synchronization does not create duplicates.
- Every PR head revision receives at most one automatic scan and one automatic CI build, and reported results identify the exact full SHA.
- Delayed results, Desktop restarts, and connectivity failures do not trigger a second build automatically.
- Tickets and PR evidence show accurate scan, CI, and Jira status, with clear recovery steps and no exposed secrets.
- Users retain control of PR review and merge.

## Explicitly out of scope for this plan

- Automatically merging pull requests.
- Automatically inventing deployment destinations or adding deployment credentials to repositories.
- Requiring users to expose a local Jenkins or private Jira server to the public internet.
- Treating an unverified local CI result as a trusted passing check.
- Unbounded retries or automatic ticket creation without user-configured deduplication and thresholds.
