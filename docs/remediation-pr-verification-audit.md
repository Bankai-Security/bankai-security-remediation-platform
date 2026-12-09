# Remediation PR verification audit

Started as a static review on 2026-12-09, then re-checked row by row against the code and, where possible, run live against Docker Engine 29.6.1 and Jenkins 2.580.3 (see remediation-jenkins-live-matrix.md).

- Finding: **confirmed** = reproduced by a test or found in the current code. **Refuted** = the code does not have the defect.
- Status:
  - **fixed (live)** = fixed and run on real Docker/kind/Jenkins.
  - **fixed (unit)** = fixed and covered by tests only.
  - **open**.

## Original rows

| # | Area | Failure | Finding | Status | Commit | Test |
|---|---|---|---|---|---|---|
| A1 | Connect | Jenkinsfile.verification needs a `trusted-docker` agent with python3, kind, docker, skopeo, kubectl | Confirmed | Fixed (live): for a controller on the user's computer, connect installs the required plugins and starts the Docker agent. Remote controllers get every missing prerequisite reported at once | 454b8b6, be7432f, e1aae72 | jenkins-preflight.test.cjs (3 tests), live preflight |
| A2 | Authorization | Checkout needs a reachable broker and valid enrollment | Confirmed (by design) | Open: connect does not test a broker checkout | — | — |
| A3 | CSRF | Crumb failures not surfaced on every path | Confirmed on jenkins-managed.cjs and jenkins-direct.cjs (N1) | Fixed (unit) | be7432f | jenkins-crumb.test.cjs (3 tests) |
| A4 | Queue | lastBuild hides earlier completions | Confirmed | Fixed (live): `findMatchingBuild` found run IDs across real out-of-order build history | 3fb2f6c | jenkins-reconciliation.test.cjs, live recovery |
| A5 | Job layout | HTTPS and `PR-<n>` only | Confirmed | Fixed (live) via agent environment: `BANKAI_ALLOW_LOCAL_JENKINS_HTTP=1` (loopback only) and `BANKAI_CI_JOB_PATH`. A wrong path fails as `configuration/invalid_request`. Not yet in the Bankai deployment config | 454b8b6 | Live enterprise run (folder path) |
| A6 | Identity | Manifest re-encoded before hashing | Confirmed | Fixed (live) | ce1f743 | `test_digest_mismatches_fail_closed` |
| A7 | Deployment | Fixed kind name shared by every attempt | Confirmed | Fixed (live): unique per attempt, cleanup on abort, orphan janitor | 17c8cbe, 95d028f | test_review_resources, test_verifier_resilience, live abort and janitor |
| A8 | Rollout | Reads used the wrong namespace | Confirmed | Fixed (live) | 17c8cbe | Live happy path |
| A9 | Verification | artifact-provenance never set | Confirmed | Fixed (live). The running-identity half was still wrong until L2 | ce1f743, e1aae72 | `test_matching_manifest_exits_zero`, live happy path |
| A10 | Health | Strict bodies, no retry | Confirmed | Fixed (live): backoff with jitter. A missing /ready or /smoke gives Limited verification | b09b2e8, fb137e8 | test_health_policy (4 tests), live "no /ready" |
| A11 | Evidence | Report written only in `finally` | Confirmed | Fixed (live): atomic checkpoints, archived in `post { always }`, archived on a Jenkins abort | b8cc676, 95d028f | `test_partial_report_is_readable_before_deploy`, live abort |
| A12 | Publication | 2000/1000-row project-wide loads | Confirmed | Fixed (unit) | 9978a6c | `finds current evidence behind 2501 unrelated deliveries` |
| A13 | State | Failures collapsed to exception class; cleanup errors swallowed | Confirmed | Fixed (live): `failureClass` code / infrastructure / configuration, `failureCode`, `nextAction`, `cleanupErrors` | 95d028f | test_verifier_resilience, live registry outage |
| A14 | Trust | Expected values are Jenkins parameters; CI binding checks only the URL shape | Confirmed. Live runs show the verifier never contacts Jenkins about the CI build | Open: the backend claim requires the ticket's PR and fix SHA, but the verifier still trusts its parameters. Needs a Bankai-signed expectation (see "Needs a decision") | — | — |
| A15 | Status | Stored head; passed substituted when disabled | Confirmed | Fixed (unit): one decision (`deriveVerificationState` → `pipelineReadiness`) re-reads the live PR | 3bf08c2, 38463bb, 9f5ca21 | pipeline-ticket-state.test (4), remediation-verification-state.test (11) |
| A16 | Finding coverage | Runtime probes say nothing about the vulnerability | Confirmed | Fixed (unit): separate `vulnerabilityRecheck` field, "passed" only for a check linked to the finding on the same SHA. Nothing writes it yet, so it shows "untested" | 9f5ca21 | `vulnerabilityRecheck passes only for a linked check on the same revision` |

## Findings added during the review

| # | Area | Failure | Finding | Status | Commit | Test |
|---|---|---|---|---|---|---|
| N1 | CSRF | Managed and direct provisioning POSTs had no crumb | Confirmed | Fixed (unit) | be7432f | jenkins-crumb.test.cjs |
| N2 | Cleanup | SIGTERM killed the verifier before `finally`; cleanup errors swallowed; half-built clusters on retry | Confirmed: the abort test killed the test process before the fix | Fixed (live): abort through Jenkins `/stop` and SIGTERM | 95d028f | `test_abort_signal_still_cleans_up_and_reports`, live |
| N3 | Classification | Infrastructure and code failures looked identical | Confirmed | Fixed (live) | 95d028f | test_verifier_resilience |
| N4 | Limited | Limited verification turns the Jenkins build red | Reasoned only | Won't fix: the gate stays closed and Bankai shows "Limited verification" from the report | — | — |
| N5 | Fork PRs | Nothing checked the PR head repository | Partly refuted: managed repositories strip fork discovery. Confirmed for readiness | Fixed (unit): fork heads are `skipped` | 9f5ca21 | `skips untrusted fork heads even when every check passed` |
| N6 | Secrets | Command output could put credentials in the archived report | Confirmed | Fixed (unit): URL credentials, Authorization headers and key=value secrets are redacted | 95d028f | `test_registry_credentials_do_not_reach_the_report` (written with the fix, not shown failing first) |
| N7 | Honesty | No separate vulnerability re-check | Confirmed | See A16 | 9f5ca21 | — |
| N8 | Supersede | Superseded Jenkins builds keep running | Confirmed (code reading) | Open: the state is reported as `superseded`, but the build is not cancelled automatically | — | — |
| N9 | Preflight | The CI agent label was not checked; idle cloud labels counted as missing | Confirmed | Fixed (live): preflight flagged exactly the missing `pr-container` agent | be7432f | jenkins-preflight.test.cjs |
| N10 | Concurrency | `disableConcurrentBuilds()` serializes PRs | Executed: 4 concurrent triggers ran one after another and all finished | Open (throughput only) | — | — |
| N11 | Evidence delivery | GitHub rate limits are retried with exponential backoff, but `Retry-After` is ignored | Confirmed (code reading). Duplicates are avoided by reconciling `external_id` | Open (minor) | — | jenkins-evidence-delivery.test |

## Defects found only by live runs

The simulated tests passed while all of these were broken.

| # | Failure | Status | Commit | Test |
|---|---|---|---|---|
| L1 | Docker 29's containerd image store returns a manifest digest from `docker image inspect .Id`, so every valid image failed `image_config_mismatch` | Fixed (live) | e1aae72 | Provenance fixture now uses real config bytes |
| L2 | `kind load` re-imports images, so the pod imageID is an import reference and never the registry digest. Every valid image failed `running_digest_mismatch` | Fixed (live): compares the running container's runtime image ID (crictl) with the verified config digest | e1aae72 | `test_digest_mismatches_fail_closed` (running) |
| L3 | A containerized agent could not reach kind's loopback API server | Fixed (live) | e1aae72 | `test_containerized_agent_joins_the_kind_network_and_uses_internal_kubeconfig` |
| L4 | Concurrent verifications failed with URLError: port-forward reset or exited before the app listened | Fixed (live): TCP readiness probe, supervised port-forward, resets treated as transient | fb137e8 | `test_connection_reset_is_transient`, PortForward tests |
| L5 | Behind a corporate proxy, kubectl sent kind API traffic to the proxy (denied) | Fixed (live) | 4655d56 | CorporateProxy tests |
| L6 | Password Basic auth: the crumb is bound to a web session, so POSTs return 403 without the session cookie | Observed live with a password. Desktop asks for an API token, which works | Open: Desktop should say "use an API token" when this happens | — |
| L7 | A fresh controller has no Jenkins URL until the setup wizard is finished, so builds get no `JENKINS_URL` and verification fails | Fixed (live): connect sets the URL to the connected address, and only when none is set | this commit | `sets the Jenkins URL to the connected address when a fresh controller has none` |
| L8 | Plugin auto-install treated unknown update-center statuses as finished and restarted Jenkins mid-download. The stock Jenkins image then exits and stays down without a restart policy | Fixed (live): waits for a terminal status on every requested plugin. A dynamic load needs no restart | edaf357 | `waits for every requested plugin to finish before checking or restarting` |
| L9 | Docker 29 `docker push` uploads an OCI index with attestations. The verifier accepts only single-platform manifests | Open (minor): Bankai CI pushes with buildah (single manifest) | — | — |
| L10 | A plugin download failure from an earlier connect stays in Jenkins' update-center list until restart, so every retry of connect failed immediately | Fixed (unit; job list observed live): connect only looks at update-center jobs created by its own request | this commit | `a retry ignores update-center failures left over from an earlier attempt` |
| L11 | A repository connected with an older Desktop kept its old verification job. Desktop refused to run it ("executor definition differs") and never replaced it, so verification stayed broken after an upgrade | Fixed (live): Desktop replaces any job that differs from the pipeline it ships, then checks it again. It still refuses to run the job if Jenkins won't accept the replacement | this commit | `replaces a job built from an older verifier with the managed pipeline` |
| L12 | No `pr-container` agent existed, so container-image CI builds queued forever. `build-oci.py` read one fixed repository from its policy file, so one agent couldn't serve several repositories | Fixed (live, full chain): `infrastructure/jenkins/ci-agent` image. Connect provisions it with a private registry for a local controller. `build-oci.py` accepts a registry-only policy and takes the repository from the PR URL Jenkins sets | this commit | `test_build_oci.py`, `provisions an unprivileged pr-container CI agent and a local registry for a local controller` |
| L13 | A passing CI run with no recorded image (digest, image record or location missing, or run created before deployment was on) can never be picked up for deployment, yet the ticket card said "waiting for Bankai Desktop" indefinitely (seen on BT-25) | Fixed (unit; not verified live): the state is now "Verification setup incomplete" with the reason "no built image" and says to push a new commit. The card says "Deployment not started" unless the run is actually waiting to be claimed. No merge-readiness check changed. The missing retry path is L15 | this commit | `does not wait for Bankai Desktop when the passing CI run recorded no deployable image`, `deployment-pending-text.test.ts` |
| L14 | The Deployment verification settings warned local-Jenkins users that verification would queue until they configured a trusted-docker cloud. Since connect provisions the agents (A1, L12), that was no longer true | Fixed (unit; not verified in the app): the note now says Bankai Desktop starts the verification and CI agents in Docker on connect | this commit | `JenkinsDeploymentSetup.test.tsx` |
| L15 | With deployment enabled, the CI retry endpoint refused every retry ("Retry from the Deployment stage"), and the deployment retry needs a recorded image. A passing run with no image, or a failed CI run, could never be retried | Fixed (unit; not verified live): CI retry accepts a passing, undeployed run with no recorded image, and failed or unconfirmed CI. Every requeued run takes the current deployment settings and drops the old image fields, so the rebuild must publish a new image. The card shows the retry button for it. Deployment and verification checks are unchanged | this commit | `canRebuildWithoutImage`, `jenkins-retry.test.ts` |
| L16 | Bankai adds the image publish stage to a generated Jenkinsfile only when the repository has a root Dockerfile, but nothing told the user. bankai-security-test-repo has no Dockerfile and no HTTP service, so its CI passed without an image and deployment could never start | Fixed (unit; not verified in the app): the Jenkins setup status reports whether the default branch can build the image, and the Deployment verification panel shows the problem. Open: the test repo still needs a Dockerfile, an HTTP service with `/version`, `/ready` and `/smoke`, and the regenerated Jenkinsfile on `main` | this commit | `says when the default branch cannot produce the image deployment verification needs`, `warns that deployment cannot run when the repository builds no image` |
| L17 | The `pr-container` CI agent image had no `unzip`. Without it, the Maven wrapper downloads the `.tar.gz` but still checks it against the `.zip` checksum in `maven-wrapper.properties`, so every repository with a checksum-pinned wrapper failed CI with "Failed to validate Maven distribution SHA-256" | Fixed (executed in a locally built image; not verified through Jenkins): `unzip` added to `infrastructure/jenkins/ci-agent/Dockerfile`. With it, `./mvnw -B -ntp test` passes in the image; without it, the same run fails. An agent already provisioned keeps the old image until it is rebuilt | this commit | manual: `./mvnw test` in the old and new agent images |
