# Remediation verification state and wording contract

## Implementation status (2026-12-09)

Implemented in `backend/src/modules/quincy/verification/remediation-verification-state.ts` (`deriveVerificationState`):
- All 18 states below.
- Per-state deadlines (`STATE_DEADLINE_MINUTES`), measured from the persisted timestamp that started each stage, so they survive a restart.
- `ready` comes only from `pipelineReadiness`, using the PR head re-read at decision time.

`loadPipelineTicketStates` stores `verification_state`, `verification_state_deadline_at` and `verification_state_reason` on `pipeline_runs` with a compare-and-set write (migration 20261209130000).

Still target, not implemented:
- No background reconciler acts on an expired deadline yet. The state is re-derived and stored as `timed_out` when the ticket is read.
- Superseded Jenkins builds are not cancelled automatically.
- `vulnerability_recheck` is written after a pull request scan, for Jenkins runs only. It does not affect readiness. See `docs/architecture/QUINCY_ARCHITECTURE.md`.

Restart reconciliation of Jenkins builds is done by Desktop (`findMatchingBuild` on run ID + SHA). Evidence publication keys are `(run_id, destination)`, and existing GitHub checks are reconciled by `external_id`.

A run belongs to one ticket and full PR head SHA. A new head supersedes all earlier evidence for readiness. Historical results remain visible.

| State | Ticket wording | Required observation or next action |
|---|---|---|
| queued | Waiting for Jenkins | Record the queue item and reconcile its executable |
| ci_running | CI running | Poll the exact build for its terminal result |
| ci_failed | CI failed | Present the failed test or build step |
| ci_passed | CI passed | Require successful CI for this SHA and bind the immutable artifact before dispatch |
| deploying | Deploying | Observe the isolated deployment attempt |
| deploy_failed | Deployment failed | Show the rollout or artifact mismatch |
| deployed | Deployed | Require completed rollout and matching artifact |
| verifying | Checking the running app | Inspect revision, artifact and configured application probes |
| verify_failed | Verification failed | Show the failing application check |
| limited | Limited verification | Identify fallback probes and missing coverage. Keep the full-verification gate closed |
| verified | Verified | All required runtime checks passed against this artifact and SHA |
| evidence_publishing | Evidence pending | Reconcile each required destination independently |
| ready | Ready for manual merge | Re-read the open PR head and require complete evidence for that SHA |
| infra_error | Infrastructure error | Show the failed prerequisite and one corrective action after capped retries |
| timed_out | Timed out | Record which deadline expired and cancel pending work |
| superseded | Superseded by a newer revision | Cancel the old attempt and enqueue the new head |
| not_configured | Verification setup incomplete | List missing prerequisites and corrective actions |
| skipped | Verification skipped | Record policy reason, including untrusted fork execution |

Transient states require a persisted deadline. A worker must reconcile the external operation before retrying after restart. Code failures require a new revision or explicit retry. Evidence publication retries must reuse a destination-specific key and preserve already published receipts. A ready decision expires on head change or PR closure.

Finding-specific re-check is a separate field. Display “Vulnerability re-check passed” only when a test or scan linked to the original finding passes on the same revision. Otherwise display its actual failed, pending, or untested status.
