# Remediation PR verification audit

Static review of the checkout on 2026-12-09. Severity describes the effect if the condition occurs.

| Area | Failure and location | Visible effect | Severity |
|---|---|---|---|
| Connect | Jenkinsfile.verification requires trusted-docker and a Unix shell with Python, kind, Docker, skopeo and kubectl | Fresh controller queues indefinitely or fails at execution until someone provisions an agent | High |
| Authorization | RepositoryCredentials.getPassword requires a reachable Bankai broker and valid enrollment | Checkout fails with repository authorization unavailable | High |
| CSRF | Desktop main.cjs tolerates non-success crumb responses on some provisioning paths and rejects them on trigger paths | Setup can report a downstream POST failure without the crumb failure | Medium |
| Queue and triggers | Desktop recovery includes a lastBuild lookup | A burst of builds can hide an earlier completion from that lookup | High |
| Job layout | safe_url and PR child pattern require HTTPS and a PR-number child | Plain HTTP local controllers and alternate job naming fail verification | High |
| Identity | Registry manifest is read as text and re-encoded for hashing | Newline conversion can reject valid bytes | Medium |
| Deployment | Fixed kind name is deleted before and after every attempt, including invalid requests | Jobs sharing Docker can destroy each other's cluster | Critical |
| Rollout | Objects are created in the review namespace but rollout and reads use the context default | A healthy deployment can report a timeout or failed lookup | High |
| Verification | artifact-provenance starts false and is never updated | Even matching runtime checks produce a failed verifier exit | High |
| Health | Strict version, ready and smoke bodies and no probe retry | Apps without the contract fail, transient errors look permanent | High |
| Evidence | Report written by Python finally and archived from workspace | Abrupt termination can leave no artifact to reconcile | High |
| Publication | ticket-state loads only 2000 project-wide deliveries and 1000 runs | Older evidence or the entire ticket run can disappear from readiness | High |
| State | Verifier collapses failures to exception class, cleanup errors are swallowed | Infrastructure failures are hard to distinguish from a bad image or application | High |
| Trust | Expected values are Jenkins parameters and CI binding checks a URL shape | Correct attribution depends on restricted job-build permission and authenticated dispatch | High |
| Status | ticket-state uses stored head and substitutes passed when deployment configuration is disabled | A stale head or missing check can influence displayed readiness | Critical |
| Finding coverage | Runtime probes check image identity and application responses | A green run supplies no evidence specific to the original vulnerability | High |

Fork isolation, least privilege, webhook replay, cancellation, private registry access, plugin upgrades, proxy behavior, and partial GitHub/Jira publication require additional verification. No live-run evidence is recorded here.

## Execution log

| Item | Status | Evidence |
|---|---|---|
| 0 Docker engine | Fixed on this host | Docker version failed on the missing Desktop Linux pipe before startup. After docker desktop start, docker --context default version reported Docker Desktop 4.80.0, Engine 29.6.1, linux/amd64. |
| 1 Artifact provenance | Fixed but unverified live | test_matching_manifest_exits_zero and test_digest_mismatches_fail_closed exercised the Python entry point with simulated tools. Registry hashing now uses raw bytes. Item 0 commit 9e21f6b. |
| 2 Status | Fixed but unverified live | rechecks the PR at each readiness decision exercised open, changed, closed and unreachable results. Both readiness paths use pipelineReadiness. Item 1 commit ce1f743. |
| 3 Publication lookup | Fixed but unverified live | finds current evidence behind 2501 unrelated deliveries passes with a query double. Current evidence uses ticket + SHA, then run ID. Existing migrations index both lookups. Item 2 commit 38463bb. |
| 4 Queue and triggers | Fixed but unverified live | recovers an earlier build that finishes last across history pages searched 105 fixture builds. Configured runs match the per-ticket revision run ID and SHA. Existing backend replay comparison includes build URL and artifact digest; duplicate delivery was not exercised. Item 3 commit 9978a6c. |
| 5 Evidence | Fixed but unverified live | test_partial_report_is_readable_before_deploy observed a partial checkpoint and then the completed report. The Jenkinsfile already archives in post always. Workspace loss can still prevent archival. Item 4 commit 3fb2f6c. |
| 6 Health policy | Fixed but unverified live in Jenkins | test_transient_service_unavailable, test_absent_ready_uses_root and test_wrong_version_is_definitive passed against a loopback HTTP server. Limited coverage is stored in the report with needs_review for older clients. Item 5 commit b8cc676. |
| 7 Connect/preflight | Still open | preflight reports missing plugins, agent and crumb together passed. The verifier checks tools and registry before deployment. Broker checkout, registry and tool access on the chosen agent have not been demonstrated at connect. Item 6 commit b09b2e8. |
| 8 Live matrix | Still open | Real Jenkins 2.580.3 returned authenticated=true and the five expected fresh-controller preflight failures. See remediation-jenkins-live-matrix.md for every case. Item 7 commit 454b8b6. |
