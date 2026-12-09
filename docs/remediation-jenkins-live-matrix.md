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

The claim does not hold yet for a fresh controller. These steps still need a human:
1. Install the GitHub Branch Source, Pipeline Multibranch, Pipeline Declarative and Folders plugins. Desktop installs only the Bankai plugin. Preflight names the missing ones.
2. Provision a `trusted-docker` agent with the Docker socket, for example from `infrastructure/jenkins/agent`.
3. Provision a `pr-container` CI agent.
4. Create a Jenkins API token. A password fails POSTs with 403 (L6).
5. On a plain-HTTP controller, set `BANKAI_ALLOW_LOCAL_JENKINS_HTTP=1` on the agent. For non-default job layouts, set `BANKAI_CI_JOB_PATH`. For a private registry, provide `REGISTRY_AUTH_FILE`. Behind a proxy, set `HTTP(S)_PROXY`. These are agent settings, not Bankai config.

Once those are done, the verification job runs with no further steps for every case executed above.
