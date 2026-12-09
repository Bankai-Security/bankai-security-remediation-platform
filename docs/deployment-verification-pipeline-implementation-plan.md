# Deployment and verification pipeline implementation plan

**Status:** Implementation plan. This document does not implement the pipeline.

## Goal

For every eligible remediation pull request, Bankai must build an artifact from the remediation branch's exact commit, deploy that artifact to the repository's configured non-production verification environment after CI passes, and verify what is actually running. The ticket and PR must show separate CI, deployment, and verification results for the same revision. The pull request remains open for human review and merge.

Users must not select a branch or Jenkins job for each ticket. Bankai derives the repository, PR, remediation branch, and commit from the assigned ticket and linked pull request. Environment and deployment policy are configured once per repository or workspace. A trusted deploy executor consumes the artifact produced by the PR build; it does not check out or execute the unreviewed PR's Jenkinsfile with deployment credentials.

## Non-negotiable invariants

1. **Artifact provenance:** Every deployable artifact is tied to the full Git commit SHA, repository, PR number, Bankai run ID, and originating Jenkins CI build.
2. **Exact artifact:** Deployment consumes the immutable artifact digest produced by CI. It never rebuilds from the default branch, uses a mutable `latest` tag, or checks out a different commit.
3. **One revision at a time:** A result is current only if its commit SHA matches the latest eligible head SHA of the ticket's linked PR. Older executions remain in history and cannot make the current revision ready.
4. **Trusted deployment:** PR-controlled code receives no staging credentials, production credentials, deployment token, or privileged Jenkins identity. Only a Bankai-managed trusted deploy executor receives narrowly scoped non-production access.
5. **Evidence-based verification:** Deployment is passed only after rollout evidence is valid. Verification is passed only after the environment reports the expected commit/artifact and all required health checks pass.
6. **Fail closed:** Missing, stale, conflicting, or mismatched evidence is pending or `needs_review`; it is never a pass.
7. **No production rollout:** The automatic remediation pipeline targets an isolated verification environment. Production deployment requires a separate, explicitly approved release workflow.
8. **Human merge control:** Bankai reports evidence and readiness. It does not merge the PR.

## Target workflow

```mermaid
flowchart TD
    A[Ticket assigned] --> B[Bankai remediation creates or updates PR]
    B --> C[Jenkins multibranch PR child runs CI at exact head SHA]
    C --> D{CI passed and PR SHA still current?}
    D -- no --> E[Record CI failure or superseded revision]
    D -- yes --> F[Build and archive immutable artifact plus provenance]
    F --> G[Bankai starts managed trusted deploy executor]
    G --> H{Artifact identity and policy valid?}
    H -- no --> I[Deployment needs review]
    H -- yes --> J[Deploy artifact to isolated verification environment]
    J --> K{Rollout completed?}
    K -- no --> L[Deployment failed]
    K -- yes --> M[Run post-deployment checks against live service]
    M --> N{Observed SHA and digest match?}
    N -- no --> O[Verification failed or needs review]
    N -- yes --> P{All required health checks pass?}
    P -- no --> O
    P -- yes --> Q[Publish GitHub and Jira evidence]
    Q --> R[Ticket ready for human PR review and merge]
```

### Stage ownership

| Stage | Runs where | Executes PR-controlled code? | Required output |
| --- | --- | --- | --- |
| Remediation and PR creation | Bankai remediation worker | Produces the remediation commit | Ticket ↔ repo ↔ PR ↔ branch ↔ head SHA links |
| CI and artifact build | The repository's Jenkins multibranch `PR-<number>` child | Yes, with an isolated, least-privilege build agent | CI result, full checked-out SHA, immutable artifact, provenance manifest |
| Deployment | Bankai-managed trusted Jenkins job, provisioned once per repository/environment | No; it runs a trusted deployment definition | Deployment result, environment, deployed SHA and artifact digest |
| Post-deployment verification | Trusted deploy job or its trusted verification stage | It tests the deployed service; it does not run PR scripts with deployment secrets | Observed running SHA/digest, named checks, timestamps, report digest |
| Evidence and readiness | Bankai backend plus connected Desktop reconciliation agent | No | Ticket and GitHub Checks/evidence updated for the current SHA |

The Jenkins multibranch job remains one per repository, with its existing `PR-<number>` child job reused across commits. Bankai may provision one repository/environment deployment executor. It must not create a Jenkins job per ticket, PR, or commit.

## Detailed stage contracts

### 1. Ticket and revision binding

When a ticket is assigned, Bankai reuses its persisted remediation execution or starts one. When remediation opens or updates the linked PR, Bankai records:

- workspace, project, repository ID, and repository full name;
- ticket ID and key;
- PR number, source branch, base branch, and PR URL;
- full PR head SHA and the event that observed it;
- remediation execution ID and automation/policy version.

The identity for one revision is `(repository_id, pull_request_number, full_head_sha, pipeline_policy_version)`. Duplicate assignment events, webhook deliveries, and Desktop reconnects attach to that identity rather than creating duplicate remediation or deployment work.

Jenkins must build the PR head revision used by Bankai's run record. If Jenkins builds a synthetic merge commit, Bankai must retain both the PR head SHA and Jenkins checkout SHA and validate their relationship explicitly; it must not label the merge SHA as the PR head. Before deployment, the current PR head is checked again. If it advanced, the old execution is marked `superseded` and deployment is skipped.

### 2. CI and artifact production on the remediation branch

The managed multibranch PR child runs the repository's reviewed build/test pipeline for the PR revision. A successful test command alone is insufficient for CD. The CI contract must build a deployable artifact and archive it with a provenance manifest.

The CI manifest (`bankai-artifact.json`) contains at least:

```json
{
  "schemaVersion": 1,
  "repository": "owner/repository",
  "pullRequest": 123,
  "commitSha": "<40-character PR head SHA>",
  "bankaiRunId": "<Bankai run UUID>",
  "jenkinsBuildUrl": "<immutable Jenkins build URL>",
  "artifact": {
    "type": "jar-or-oci-image",
    "uri": "<immutable artifact location>",
    "digest": "sha256:<digest>"
  },
  "createdAt": "<UTC timestamp>"
}
```

Rules:

- Jenkins archives the manifest and artifact under the completed CI build URL, or publishes to an approved immutable artifact store with a content digest.
- Bankai and the deploy executor independently compute or verify the digest. A manifest supplied by an untrusted pipeline is not trusted without matching the actual artifact bytes or registry digest.
- The artifact may not be replaced in place. Identical retries may reuse it only when the digest, source SHA, and producing build identity match.
- The CI build agent uses an ephemeral workspace and has no deployment credentials. Artifact publishing is narrowly scoped to a quarantine/repository namespace or uses Jenkins artifact archiving so the PR job needs no registry-write credential.
- No artifact or manifest containing credentials, environment secrets, or raw logs is accepted.
- The Jenkinsfile must be available on the default branch before automatic PR checks are trusted, and its deployment policy must be reviewed by a repository administrator. PR changes cannot weaken Bankai's trust boundary or select production.

CI becomes `passed` only when required tests/checks pass and the artifact and provenance are available and validated. Report `artifact_status` separately if build and test status need different UI treatment. CD cannot start without both `ci_status=passed` and `artifact_status=ready` for the same SHA.

### 3. Trusted deployment executor

After CI and artifact validation, Bankai starts the repository/environment's managed deployment executor. The executor is provisioned once during environment setup; Bankai resolves it automatically. There is no ticket-level job picker.

The invocation carries only validated references and identifiers:

- `BANKAI_RUN_ID`;
- repository ID/full name and PR number;
- expected full commit SHA;
- immutable Jenkins CI build URL;
- artifact URI and verified digest;
- environment ID/name;
- idempotency key and execution attempt number.

It carries no source branch selector. The branch and commit are evidence already bound to the artifact. The executor downloads or reads the artifact from the exact successful CI build, verifies the manifest and digest, and deploys that artifact without running its build scripts or PR Jenkinsfile.

The trusted executor:

1. Validates the Bankai run, expected commit, CI pass, artifact identity, and environment policy server-side.
2. Confirms the PR still points to the expected head SHA immediately before rollout.
3. Uses Jenkins-managed credentials scoped to the isolated non-production environment. Secrets never enter Bankai's database, a PR build, Jenkins parameters visible in logs, or GitHub/Jira evidence.
4. Deploys the immutable artifact and records the rollout/deployment identifier and target URL when safe to expose.
5. Confirms the deployment platform reports rollout completion before starting verification.
6. Archives a deployment report even on partial rollout or failure.

An environment may be a Kubernetes namespace, ephemeral review environment, or another supported non-production target. Each adapter must define how it deploys a digest, detects rollout completion, observes the running revision, and cleans up short-lived resources. The first release should support a deliberately small set of documented adapters; it must not claim generic deployment support for arbitrary Jenkins jobs.

### 4. Post-deployment verification

Verification starts only after the trusted executor confirms rollout completion. It checks the running target, not the source tree and not a build artifact in isolation.

Required checks for v1:

1. **Target identity:** The environment is the configured verification environment for this repository.
2. **Rollout health:** The deployment platform reports all required replicas/instances healthy and ready.
3. **Revision identity:** The running service's version endpoint, deployment metadata, or platform image metadata reports the expected full commit SHA.
4. **Artifact identity:** The observed image/package digest matches the immutable artifact digest from CI.
5. **Application readiness:** A configured readiness/health endpoint returns the expected healthy response within a bounded timeout.
6. **Smoke checks:** Run the repository/environment's approved, bounded smoke checks against the deployed endpoint. Checks must not mutate production data; verification is limited to an isolated non-production environment.

Verification is `passed` only if every required check is present, current, and true. A generic HTTP 200 is not enough when the deployed SHA or artifact digest cannot be established. If the app cannot expose a commit/version endpoint, a trusted deployment adapter may use platform metadata only when it can prove the running digest. If neither is available, the UI says `needs_review` and explains the missing identity proof.

The verification report (`bankai-verification.json`) contains:

```json
{
  "schemaVersion": 1,
  "bankaiRunId": "<Bankai run UUID>",
  "repository": "owner/repository",
  "pullRequest": 123,
  "expectedCommitSha": "<40-character PR head SHA>",
  "observedCommitSha": "<40-character commit serving traffic>",
  "expectedArtifactDigest": "sha256:<digest>",
  "observedArtifactDigest": "sha256:<digest>",
  "environment": "staging",
  "deploymentId": "<platform deployment ID>",
  "deploymentOutcome": "passed",
  "checks": [
    {"name": "rollout-ready", "passed": true, "observedAt": "<UTC timestamp>"},
    {"name": "version-matches", "passed": true, "observedAt": "<UTC timestamp>"},
    {"name": "health-endpoint", "passed": true, "observedAt": "<UTC timestamp>"}
  ],
  "startedAt": "<UTC timestamp>",
  "completedAt": "<UTC timestamp>"
}
```

Reports are archived at the immutable Jenkins deployment build URL. Bankai reads the report through the connected Desktop Jenkins session and submits the parsed evidence to the backend. The backend compares it with values persisted when the run started; it never trusts a Jenkins report's expected SHA or environment without that comparison.

### 5. Bankai state and user experience

Show independent statuses and evidence for the current PR head:

| Stage | Example states | Pass rule |
| --- | --- | --- |
| CI | `waiting`, `queued`, `running`, `passed`, `failed`, `superseded` | Matching PR child build for the full current SHA; required checks pass |
| Artifact | `building`, `ready`, `failed`, `needs_review` | Immutable bytes/digest validate and manifest matches the CI run |
| Deployment | `not_configured`, `waiting`, `queued`, `running`, `passed`, `failed`, `cancelled`, `needs_review`, `superseded` | Trusted executor deployed the matching immutable digest and confirms rollout |
| Verification | `not_configured`, `waiting`, `running`, `passed`, `failed`, `needs_review`, `superseded` | Every required live check passes for the expected SHA and digest |
| Evidence | `pending`, `published`, `failed` | Stable GitHub/Jira evidence update succeeds for this run |

The ticket card should show the current SHA, stage badges, artifact digest (shortened), Jenkins links, environment name, and concise failure reason. An expandable execution history retains prior commits and attempts. Prior successful runs remain visible but are visually marked historical when a newer SHA exists.

The readiness UI reports CI, artifact, deployment, verification, and evidence readiness independently. It identifies a missing Jenkins plugin, unreviewed/missing Jenkinsfile, absent artifact contract, unsupported deploy adapter, missing environment, missing health/version endpoint, or invalid credential permission with a specific recovery path. It never labels an unconfigured stage as passed.

### 6. Persistence and API contract

Use the existing pipeline run as the ticket/PR/revision root. Preserve and extend its links to the Jenkins CI build, artifact, trusted deployment build, deployment ID, verification report, GitHub Check Run, and Jira evidence.

Additive schema proposal:

- `pipeline_runs`: retain current SHA-bound workflow record and add artifact status/manifest digest, deployment execution ID, environment ID, verification report digest, current/superseded marker, and pipeline policy version as needed.
- `pipeline_stage_attempts`: append-only rows keyed by run, stage, and attempt. Store status, idempotency key, expected SHA, artifact digest, target environment, Jenkins job/build URLs, started/completed times, failure code, sanitized summary, and report digest. Do not store secrets or whole console logs.
- `deployment_environments`: non-secret repository/workspace configuration for adapter type, environment name/ID, readiness URL or platform reference, required verification checks, and enabled state. Store secret credential IDs/references only; actual secret material remains in Jenkins' credential store.
- Unique constraints prevent duplicate execution starts for the same idempotency key. Transactions ensure only the current eligible SHA advances and only one active deployment claim exists per repository/environment when the environment is exclusive.

API operations should be idempotent:

1. Claim/record CI build correlation for `(repo, PR, SHA, policyVersion)`.
2. Accept CI and artifact evidence only from an authorized connected Desktop/device and validate it against the saved Jenkins build/revision.
3. Atomically claim a deployment attempt only after CI and artifact gates pass and the SHA remains current.
4. Accept deployment and verification reports only for the claimed deployment build, environment, artifact digest, and run ID.
5. Accept duplicate matching reports idempotently; reject conflicting or stale reports into `needs_review`.
6. Reconcile evidence publication and ticket state from persisted records, never by trusting front-end state.

Use the repository's existing migration workflow for additive changes. Deploy the backend only after the migration is applied. Keep reads compatible with existing records whose deployment is `not_configured`.

### 7. Scheduling, retries, cancellation, and recovery

- New PR head SHA: create a new run and let the existing multibranch PR child execute CI for it. The new SHA supersedes old results for readiness.
- Duplicate assignment/event: return the existing run or stage attempt.
- Jenkins start request timeout: reconcile the queue/build and Bankai run correlation before another POST. Never blindly replay a build/deployment start request.
- Deploy transient failure: retry only when the adapter proves rollout is safe to repeat and the artifact digest/SHA remain current. Use bounded exponential backoff and append a new attempt record.
- Verification failure: preserve deployment as passed if rollout actually completed; mark verification failed or needs review according to the evidence. Retry only the check when it is safe and the target is still serving the same artifact.
- Environment not ready: leave the ticket in setup/waiting state. When configuration becomes ready, a reconciler resumes at the first incomplete stage without repeating passed stages for the same SHA.
- Desktop offline: show `Waiting for Bankai Desktop`; when it reconnects, reconcile by Jenkins build/run IDs before starting anything. No duplicate deployments are started to recover monitoring.
- PR changes during a queued/running deployment: prevent rollout if it has not started; if rollout is already in progress, finish safe cleanup/rollback policy, record the exact observed state, and mark that attempt superseded. The new SHA gets a new run.
- Cancellation: project editors may cancel queued work. Active rollout cancellation is adapter-specific; Bankai must report whether cancellation actually succeeded and must not call a partial rollout passed.
- Cleanup: ephemeral environments have a configured TTL, owner, and deletion policy. Preserve reports and run history after environment cleanup.

### 8. Security and environment policy

- CI runs unreviewed remediation code with no deploy credentials, no production secret, minimal network egress, and ephemeral workspace/agent where possible.
- The deploy executor is controlled by Bankai/plugin-owned or administrator-reviewed code. It does not execute shell commands, scripts, or Jenkinsfile content from the PR.
- Deployment credentials are separate from source checkout credentials and scoped to a non-production namespace/account/project. No production role is available to remediation CI or automatic verification deployment.
- Protect image/artifact references against path traversal, alternate hosts, mutable tags, and digest substitution. Restrict registries and environment IDs to configured allowlists.
- Require branch protection/review for trusted deployment definitions and environment policy. Do not let a PR modify which environment receives its own deployment.
- Redact URLs with credentials, tokens, parameters, and secrets from status messages and evidence. Publish links and bounded sanitized summaries, never raw console logs.
- If the app can reach user data or external services, verification must use synthetic data and an isolated test account. Keep the verification environment inaccessible to the public unless explicitly designed and approved for that purpose.

### 9. Evidence publication and final ticket state

Publish one stable Bankai evidence comment/check summary per PR, updated as stages change. Evidence includes ticket key, PR, full commit SHA, CI build, artifact digest, environment, deployment build/result, observed deployed SHA/digest, verification checks, timestamps, attempt count, and next action. Link to Jenkins logs instead of copying them.

The final pipeline-ready condition is:

```text
current PR head SHA == run SHA
AND CI passed for run SHA
AND artifact digest is verified for run SHA
AND deployment passed for that digest in the configured verification environment
AND verification passed for the same deployed digest and SHA
AND required evidence publication succeeded (or is explicitly tracked as an evidence failure)
```

Bankai may set the ticket to its ready-for-review state only after these conditions pass. It never merges the PR. A merge after review remains a user action; production release is a separate workflow.

## Implementation phases

### Phase 0 — Contract and trust boundary

- Confirm supported application artifact types and the first non-production deployment adapter.
- Define source SHA semantics for Jenkins PR builds (head vs synthetic merge) and use full SHA throughout.
- Define report schemas, state transitions, idempotency keys, failure taxonomy, and evidence fields.
- Define the trust model for a PR-controlled Jenkinsfile, artifact publishing, and trusted deployment code.
- Decide environment-level concurrency and superseded-deployment policy.

### Phase 1 — Environment onboarding and readiness

- Replace the per-ticket job picker with one-time repository/workspace environment configuration.
- Provision or validate a managed trusted deployment executor for each configured repository/environment.
- Validate Jenkins permissions/plugins, artifact storage, credentials references, target health/version identification, and non-production policy.
- Show stage readiness independently; leave deployment disabled until the target passes validation.

### Phase 2 — CI artifact contract

- Update the sample and supported repository Jenkinsfile templates to build/test the remediation branch, archive artifact bytes, and emit `bankai-artifact.json`.
- Confirm commit and digest against Jenkins SCM/build metadata and the artifact bytes.
- Ensure PR execution has no deploy credentials and cannot select an environment.

### Phase 3 — Trusted deployment and verification

- Implement the first trusted deployment adapter and provisioned executor.
- Add exact artifact download, digest verification, environment allowlist, deployment, rollout polling, and safe cleanup.
- Implement version/digest observation and required health/smoke checks.
- Archive machine-readable deployment and verification reports on every terminal path.

### Phase 4 — Persistence and orchestration

- Apply additive database migration(s) and implement atomic claims, idempotent reports, current-SHA gating, and stage history.
- Update the Desktop Jenkins agent to start the managed executor only after CI/artifact gates pass and to resume reconciliation after restart.
- Ensure failed/missing setup does not require ticket reassignment.

### Phase 5 — UI, GitHub, and Jira evidence

- Show per-stage state and historical revisions on tickets.
- Publish/update the stable PR check/evidence as CI, deployment, and verification complete.
- Synchronize Jira evidence and status without duplicating comments or marking incomplete stages passed.

### Phase 6 — Staging acceptance and rollout

- Run acceptance scenarios in isolated staging, including good deployment, failed deployment, health failure, wrong SHA/digest, superseded commit, Desktop disconnect/restart, duplicate events, and retry.
- Verify no deploy secrets are exposed to PR builds and no production target can be selected by PR-controlled content.
- Roll out behind a feature flag or per-repository readiness gate. Enable only after setup validates the target and evidence pipeline end to end.

## Acceptance tests

1. Connect Jenkins for a workspace with repository A; Bankai reuses its one multibranch pipeline and provisions/validates the managed trusted deployment executor when an environment is configured.
2. Add repository B; it receives its own multibranch pipeline and environment binding without a ticket-level Jenkins job selection.
3. Assign a ticket; remediation creates or updates the PR, the PR child builds the full current SHA, and a validated immutable artifact is archived.
4. CI failure prevents deployment and produces no deployment-pass evidence.
5. CI success starts deployment automatically for the artifact digest from that exact PR build; the deploy executor does not check out or execute PR-controlled deployment code.
6. A successful rollout with the wrong observed SHA or digest fails verification.
7. A healthy rollout with a failing readiness/smoke check shows deployment passed and verification failed.
8. A passing deployment and verification for SHA A cannot make SHA B ready after the PR advances.
9. Repeated assignment/webhook/report events create no duplicate CI run, deploy attempt, or evidence comment.
10. Desktop disconnect and restart resume monitoring by persisted build IDs without repeating a successful deployment.
11. Missing environment, artifact, credential reference, or health identity remains an actionable setup state and resumes automatically when fixed.
12. The PR remains open for human review and merge; no production deployment occurs through this workflow.

## Current sample-repository limitation

The current `bankai-security-test-repo` Jenkinsfile only runs Maven tests and archives test results. Its README describes it as an intentionally vulnerable, non-production fixture that must not be deployed or exposed. It does not build a long-running service or define a deployment target, and the observed Jenkins run had no artifact digest. Therefore it can validate CI today, but it cannot legitimately demonstrate deployment or live-service verification until a safe isolated deployable test target and its adapter are added. Do not convert a CI pass into a synthetic deployment pass to clear the ticket.

## Related documents

- [`cd-verification-implementation-plan.md`](cd-verification-implementation-plan.md) — earlier report/health-check outline.
- [`bankai-cicd-workflow-plan.md`](bankai-cicd-workflow-plan.md) — repository, remediation, Jenkins, evidence, and user workflow context.
- [`bankai-cicd-implementation-checklist.md`](bankai-cicd-implementation-checklist.md) — current implementation checklist and existing CD behavior.
