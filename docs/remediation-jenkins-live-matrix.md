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
4. Preflight passed, with one warning: no `pr-container` CI agent. (Superseded by the CI agent run below.)
5. A second connect changed nothing.
6. A verification job on the auto-provisioned agent passed: SUCCESS, report archived, Desktop parse OK, cluster cleaned up.

### CI agent and the full chain (2026-12-09)

On a second fresh controller, connect also set up the `pr-container` CI agent. It created a private Docker network `bankai-ci` and a registry on it (`bankai-registry:5000`, not published on the host), and ran both agents on that network. Executed:

1. Connect provisioned plugins, Jenkins URL, verification agent (8 s) and CI agent (7 s). Preflight passed with **no warnings**. A second connect changed nothing.
2. A CI build at `owner-app/PR-1` ran on `bankai-pr-container-local` as `jenkins` (uid 1000). The agent had no Docker socket, no added capabilities and default seccomp off. The build used the generated Jenkinsfile's `python3 /opt/bankai/build-oci.py` step: rootless buildah built and pushed the PR image, and the step wrote `bankai-artifact.json` with the repository taken from the PR URL.
3. Verification on `bankai-trusted-docker-local` pulled that image by digest from the private registry and passed all checks, including `ci-build-binding`, `registry-manifest-digest`, `artifact-provenance` and `smoke`. No cluster was left behind.
4. Before that run, the rootless buildah setup was checked on four Dockerfile patterns: busybox `RUN`, alpine `apk add` + `adduser`, debian `apt-get`, and node `npm install` + `COPY --chown`. All built and pushed.

Not covered: a real GitHub multibranch PR job (the CI job's Jenkins variables were set by hand) and Bankai's backend/Jira steps.

Steps that still need a human:
- Create a Jenkins API token. The UI asks for it; a password fails POSTs (L6).
- Remote controllers: Bankai never attaches the user's computer as an agent. Their trusted-docker and pr-container agents, push/pull registry credentials, proxy and job path stay manual (see infrastructure/jenkins/README.md).
- A controller whose update center is unreachable (air-gapped) gets the exact plugin list to install manually.

Test-only setup in this run: the throwaway registry was plain HTTP, so the agent was told to treat it as insecure. Real registries use HTTPS.
