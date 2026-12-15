# Jenkins images for Bankai Desktop

These are the images and scripts Bankai Desktop uses to run Jenkins for remediation: the managed controller (`managed-controller/`), the trusted verification agent (`agent/`), the pull-request CI agent (`ci-agent/`), the image publisher (`build-oci.py`) and the deployment verifier (`verify-deployment.py`).

## Remediation deployment verification

Users do not install Kubernetes on their computers or provision a cluster. The
trusted verification agent image ships pinned `kind` and `kubectl` binaries
(see below). Each managed verification build
creates a single-use Kubernetes cluster inside that agent's Docker daemon,
loads the exact CI image, deploys it to a generated namespace, checks the live
service, archives the report, then deletes the cluster. A failed build still
archives its verification report. The app runs on an isolated loopback port
forward; the temporary Service is never exposed outside the agent.

The verification pod has no service-account
token, drops Linux capabilities, disallows privilege escalation, and runs in a
Pod Security `baseline` namespace. The host is a one-build agent and is
terminated after the job. Jenkins must continue to restrict the
`trusted-docker` label to trusted managed jobs; labels alone do not enforce
authorization.

The generated Jenkinsfile embeds the reviewed verifier source from this
repository, so no hand-installed script or Kubernetes configuration file is
needed on the worker. The build receives only the repository, PR, environment,
container port, immutable image reference, digest, run ID, and successful CI
build URL. The source PR Jenkinsfile is not used for deployment.

The generated Jenkinsfile for a repository with a root Dockerfile accepts
`BANKAI_RUN_ID` and `BANKAI_COMMIT_SHA`. Its artifact stage runs after tests,
publishes the image, and archives both manifests. Existing repositories need
the equivalent reviewed stage on the default branch. Jenkins agents need read
access to the image registry and CI artifacts; keep registry credentials in
the Jenkins credential store, never in build parameters.

In project Jenkins settings, an administrator enables deployment, selects a
non-production environment name, and enters the app's container port (default
8080). The container must serve HTTP on that port and return its full Git SHA at `/version`, `ready` at `/ready`,
and `ok` at `/smoke`. Use an isolated synthetic test image and data. The current
sample security-test repository only runs Maven tests and does not build a
long-running deployable application, so it cannot pass this flow until it adds
a reviewed Dockerfile and the three endpoints.

Apply the verification attempt history migration before rolling out the
backend. The first live acceptance needs the trusted Jenkins fleet, registry
read access, a deployable test image, and an active Desktop reconciliation
agent. No pre-existing Kubernetes installation or cluster is required.

Runtime verification reads the full revision from /version and expects the body ready at /ready and ok at /smoke. A missing health or smoke endpoint (HTTP 404) triggers a GET to / on the same port. A successful root response records limited verification and lists the missing paths. This result keeps merge readiness closed. Connection refusal, timeouts and HTTP 502/503 get up to four attempts with jittered delays capped at two seconds. A wrong revision is definitive.

The verifier accepts HTTP for loopback Jenkins only when its trusted agent environment sets BANKAI_ALLOW_LOCAL_JENKINS_HTTP=1. For a folder or custom multibranch child name set BANKAI_CI_JOB_PATH on the agent, for example /job/services/job/api/job/change-{pr}. The path is relative to the controller context and must identify the PR.

## Trusted verification agent image

`agent/Dockerfile` builds a Jenkins inbound agent with python3, skopeo, docker CLI, kind v0.33.0 and kubectl v1.37.4. The kind and kubectl binaries are checksum-verified. Run it with the host Docker socket, connected to a node labelled `trusted-docker`:

```
docker run -d -v /var/run/docker.sock:/var/run/docker.sock bankai-verification-agent   -url https://jenkins.example -secret <node secret> -name trusted-docker-1 -workDir /home/jenkins/agent
```

The Docker socket gives this agent root on its host. Use a dedicated host or VM, and never label it for PR CI.

Optional agent environment:
- `REGISTRY_AUTH_FILE`: private registry pull credentials.
- `HTTP_PROXY` / `HTTPS_PROXY` / `NO_PROXY`: registry traffic goes through the proxy, and the verifier bypasses it for the local cluster.
- `BANKAI_ALLOW_LOCAL_JENKINS_HTTP=1`: loopback plain-HTTP controllers only.
- `BANKAI_CI_JOB_PATH`: folder or custom PR job names.
- `BANKAI_ORPHAN_MAX_AGE_HOURS`: janitor age, default 2.

## Pull-request CI agent image

`ci-agent/Dockerfile` builds the `pr-container` agent that Bankai's generated Jenkinsfiles run on. It contains:
- The toolchains Bankai can detect: Node.js with npm, pnpm and yarn; Python, with `python`/`pip` pointing at a writable virtual environment; Go; Maven; make; git.
- Rootless buildah and skopeo, used by `build-oci.py` to build and push the PR image.

Rust (cargo), Bun and a wrapper-less `gradle` are not included; add them in a derived image if your repositories need them.

Build it from this directory, naming the registry CI pushes to. Each repository's image goes to `<registry>/<owner>/<repo>`:

```
docker build -f ci-agent/Dockerfile --build-arg BANKAI_IMAGE_REGISTRY=registry.example.com/bankai -t bankai-ci-agent .
docker run -d --security-opt seccomp=unconfined -e REGISTRY_AUTH_FILE=/run/secrets/push-auth.json -v <auth file>:/run/secrets/push-auth.json:ro   bankai-ci-agent -url https://jenkins.example -secret <node secret> -name pr-container-1 -webSocket -workDir /home/jenkins/agent
```

This agent runs untrusted pull-request code:
- Never mount the Docker socket, add capabilities or use `--privileged`.
- Give it registry push rights only, and no other credentials.
- `seccomp=unconfined` is needed only because Docker's default profile blocks the user namespaces rootless buildah uses. A custom profile that allows `unshare`/`clone` with `CLONE_NEWUSER` is tighter.

The trusted verification agent must be able to pull from the same registry.

Bankai Desktop does all of this automatically when Jenkins runs on the same computer:
- It creates a private Docker network `bankai-ci` with a registry on it (`bankai-registry:5000`, plain HTTP, never published on the host).
- It runs both agents on that network.

`live/` holds a throwaway controller, test app and scripts for exercising the deployment verifier against a real local Jenkins.
