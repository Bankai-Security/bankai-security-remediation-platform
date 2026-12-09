# Remediation verification state and wording contract

This is the target contract. The current implementation still derives readiness from separate CI, deployment, verification and delivery fields. A run belongs to one ticket and full PR head SHA. A new head supersedes all earlier evidence for readiness. Historical results remain visible.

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
