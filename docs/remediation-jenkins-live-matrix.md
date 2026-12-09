# Live Jenkins matrix execution

Run on 2026-12-09:
- Docker Desktop, Engine 29.6.1 (containerd image store)
- Jenkins 2.580.3 LTS (JDK 21), run from `infrastructure/jenkins/live/controller`
- A `trusted-docker` inbound agent built from `infrastructure/jenkins/agent`
- kind v0.33.0 with node image kindest/node:v1.37.0
- registry 2.8.3; squid 6.10 as the corporate proxy

The verification job was installed from tools/bankai-desktop/Jenkinsfile.verification the same way Desktop does it: verifier embedded as Base64, Groovy sandbox on, parameter definitions taken from the template (`live/jenkins-run.cjs`). Each archived report was read back with Desktop's `parseVerificationReport`.

- **Individual profile:** plain-HTTP loopback controller with the explicit opt-in, `PR-<n>` job path, public test registry, no proxy.
- **Enterprise profile:** folder job path `/job/platform/job/app/job/change-{pr}`, `trusted-docker` node in EXCLUSIVE mode, private registry requiring auth (credentials generated per run, not stored), all agent HTTP(S) through the proxy, non-default environment name.

What was not run: the Bankai backend, GitHub, Jira, and the CI half of the pipeline. Running them needs an enrolled Bankai project, a GitHub repository and app installation, and a Jira site, which this run did not have.

## Results

| Case | Individual | Enterprise |
|---|---|---|
| Fresh controller connect preflight | Executed, failed as expected. A stock controller reported four missing plugins and no trusted-docker executor in one response. After provisioning, it reported only the missing pr-container CI agent | Not executed separately (same preflight) |
| Happy path (verify job) | **Executed and passed.** SUCCESS, report archived, all checks green, Desktop parse OK | **Executed and passed** (after fix L5) |
| CI fails | Not executed: needs the GitHub-backed PR CI job | Not executed (same reason) |
| Digest mismatch | **Executed and passed.** FAILURE with `code/ci_digest_mismatch`, nothing deployed | **Executed and passed** |
| Rollout ok, app reports old SHA | **Executed and passed.** `code/version_mismatch`, observed SHA recorded | **Executed and passed** |
| New commit mid-run (superseded) | Not executed live: decided in the backend. Unit: `superseded` state, readiness re-reads the live head | Not executed |
| Duplicate trigger | **Executed and passed.** Jenkins merged both triggers into queue item 9: one build | Not executed separately |
| Desktop offline at completion, recovered | **Executed (reconciliation half).** Desktop's `findMatchingBuild` found run IDs in real build history, including an out-of-order build. The Desktop→backend report was not run | Not executed |
| Agent offline, then recovers | **Executed and passed.** The build waited in the queue while the agent was offline and passed after it reconnected | Not executed separately |
| Two concurrent PRs, one repo | **Executed and passed.** Three builds for PRs 2–4 serialized (`disableConcurrentBuilds`). Three direct concurrent verifier runs also passed after fix L4 | **Executed and passed.** Four concurrent triggers all finished |
| App without /ready | **Executed and passed.** `verificationState: limited`, missing /ready and /smoke, never verified | **Executed and passed** |
| Fork PR | Not executed live. Unit: `skipped` | Not executed |
| GitHub publish rate-limited, then succeeds | Not executed live. Unit: delivery retries with backoff and reconciles by `external_id` | Not executed |
| Jira required but unreachable | Not executed live. Unit: `evidence_publishing`, then `timed_out` after 60 minutes | Not executed |
| Jenkins abort mid-run | **Executed and passed.** ABORTED, report archived with `infrastructure/aborted`, cluster deleted | Not executed |
| Registry unreachable, then recovers | **Executed and passed** (direct verifier run). Three attempts, then `infrastructure/registry_unreachable` with a next action; passed once the registry returned | Not executed |
| Orphaned cluster janitor | **Executed and passed.** A planted `bankai-…` cluster was reaped | — |
| Wrong CI job path | — | **Executed and passed.** `configuration/invalid_request` |

## One-time connect claim

Re-run on 2026-12-09 against a stock `jenkins/jenkins:2.580.3-lts-jdk21` container. It started with no plugins, no agents and the setup wizard not completed, and ran with no restart policy. Desktop's connect provisioning (`tools/bankai-desktop/jenkins-provision.cjs`) was called directly. Executed:

1. Required plugins: all four installed from the update center in 187 s. They loaded dynamically, so Jenkins did not restart.
2. Jenkins URL: the controller had none (the wizard was never finished). Connect set it to the connected address. Without it, builds have no `JENKINS_URL`, and the verifier failed with `configuration/invalid_request` (executed, before the fix).
3. Verification agent: Bankai created an EXCLUSIVE `trusted-docker` node and started the Docker agent over WebSocket. It was online in 8 s.
4. Preflight passed, with one warning: no `pr-container` CI agent.
5. A second connect changed nothing.
6. A verification job on the auto-provisioned agent passed: SUCCESS, report archived, Desktop parse OK, cluster cleaned up.

Steps that still need a human:
- Create a Jenkins API token. The UI asks for it; a password fails POSTs (L6).
- Provide a `pr-container` CI agent for container-image builds. Connect warns about it but does not block.
- Remote controllers: Bankai never attaches the user's computer as an agent. Their trusted-docker agent and agent settings (private registry auth, proxy, job path) stay manual.
- A controller whose update center is unreachable (air-gapped) gets the exact plugin list to install manually.

Test-only setup in this run: the throwaway registry was plain HTTP, so the agent was told to treat it as insecure. Real registries use HTTPS.
