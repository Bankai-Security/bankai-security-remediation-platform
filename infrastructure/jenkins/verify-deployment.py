"""Create an isolated kind cluster, deploy the exact CI image, and verify it."""
import datetime
import hashlib
import json
import os
from pathlib import Path
import re
import random
import signal
import socket
import subprocess
import sys
import threading
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request



KIND_NODE_IMAGE = "kindest/node:v1.37.0@sha256:a1ed56cfb0e7b93589bdf97c8cd566405a265939e3620fc4f5de89adff580ae5"


class CodeFailure(ValueError):
    """The artifact or application under review behaved incorrectly. Never retried automatically."""
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


class DigestMismatch(CodeFailure):
    def __init__(self, source, message):
        super().__init__(source + "_digest_mismatch", message)


class InfraError(RuntimeError):
    """A prerequisite of the verification agent failed after capped retries."""
    def __init__(self, code, message, action):
        super().__init__(message)
        self.code = code
        self.action = action


class Aborted(BaseException):
    pass


CODE_ACTION = "Push a fix to the pull request. Bankai verifies the new revision automatically."
SECRET_PATTERN = re.compile(r"(?i)(authorization|bearer|token|password|passwd|secret|api[_-]?key|crumb)([\"']?\s*[:=]\s*|\s+)[^\s,;\"']+")


def redact(text):
    text = re.sub(r"(?i)(https?://)[^/@\s]+@", r"\1[redacted]@", str(text))
    text = re.sub(r"(?i)(authorization\s*[:=]\s*)[^\r\n]+", r"\1[redacted]", text)
    return SECRET_PATTERN.sub(lambda m: m.group(1) + m.group(2) + "[redacted]", text)[:500]


def resource_suffix(repo, pr, sha, run_id, environment, build_url):
    identity = [repo.lower(), pr, sha, run_id, environment, build_url]
    return hashlib.sha256(json.dumps(identity).encode()).hexdigest()[:20]


def now():
    return datetime.datetime.now(datetime.timezone.utc).isoformat()


def command(args, *, timeout=120, input_text=None, raw=False, env=None):
    extra = {"env": env} if env is not None else {}
    if raw:
        return subprocess.check_output(args, timeout=timeout, stderr=subprocess.PIPE, **extra)
    return subprocess.check_output(args, timeout=timeout, input=input_text, text=True,
                                   stderr=subprocess.STDOUT, **extra)


def infra(code, action, args, *, timeout=120, attempts=3, raw=False, before_retry=None):
    """Run an agent prerequisite with capped exponential backoff and jitter, then classify the failure."""
    for attempt in range(attempts):
        try:
            return command(args, timeout=timeout, raw=raw)
        except (subprocess.CalledProcessError, subprocess.TimeoutExpired, OSError) as error:
            detail = getattr(error, "stderr", None) or getattr(error, "output", None) or error
            if isinstance(detail, bytes):
                detail = detail.decode(errors="replace")
            cause = f"{' '.join(args[:3])} failed after {attempt + 1} attempt(s): {redact(detail).strip()}"
            print(cause, file=sys.stderr)
            if attempt + 1 == attempts:
                raise InfraError(code, cause, action) from None
            if before_retry:
                before_retry()
            time.sleep(min(30, 2 * 2 ** attempt) * random.uniform(0.5, 1))


def _created(value):
    value = re.sub(r"(\.\d{6})\d*", r"\1", value.strip()).replace("Z", "+00:00")
    return datetime.datetime.fromisoformat(value)


def reap_orphan_clusters(max_age_hours=2):
    """Delete Bankai review clusters left behind by killed agents. Returns cleanup errors instead of hiding them."""
    errors = []
    try:
        names = command(["kind", "get", "clusters"], timeout=30).split()
    except Exception as error:
        return ["kind get clusters: " + redact(error)]
    cutoff = datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(hours=max_age_hours)
    for name in names:
        if not re.fullmatch(r"bankai-[0-9a-f]{20}", name):
            continue
        try:
            if _created(command(["docker", "inspect", "-f", "{{.Created}}", name + "-control-plane"], timeout=30)) < cutoff:
                command(["kind", "delete", "cluster", "--name", name], timeout=60)
        except Exception as error:
            errors.append(f"orphan {name}: " + redact(error))
    for error in errors:
        print("Cleanup failed: " + error, file=sys.stderr)
    return errors


def safe_url(value, jenkins_url):
    target = urllib.parse.urlsplit(value)
    base = urllib.parse.urlsplit(jenkins_url)
    local_http = (os.environ.get("BANKAI_ALLOW_LOCAL_JENKINS_HTTP") == "1"
                  and target.scheme == "http" and target.hostname in {"localhost", "127.0.0.1", "::1"})
    if (target.scheme != base.scheme or (target.scheme != "https" and not local_http) or target.netloc != base.netloc or target.username or target.password
            or target.query or target.fragment or not target.path.startswith(base.path.rstrip("/") + "/job/")):
        raise ValueError("CI build is outside the connected HTTPS Jenkins server")
    return value.rstrip("/")


def find_available_port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def fetch_probe(port, path):
    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, *args):
            return None
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect)
    # Refused, reset and timed-out connections are what a port-forward reports while the pod warms up or the agent is
    # loaded. A response with the wrong body is definitive and returns immediately.
    transient = (TimeoutError, ConnectionRefusedError, ConnectionResetError, ConnectionAbortedError, socket.timeout)
    attempts = 7
    for attempt in range(attempts):
        try:
            # `port` may be a callable that restarts a dead port-forward and returns its current local port.
            with opener.open(f"http://127.0.0.1:{port() if callable(port) else port}{path}", timeout=8) as response:
                return response.read(4097).strip()
        except urllib.error.HTTPError as error:
            if error.code not in (502, 503, 504) or attempt == attempts - 1:
                raise
        except (urllib.error.URLError, *transient) as error:
            cause = getattr(error, "reason", error)
            if not isinstance(cause, transient) or attempt == attempts - 1:
                raise
        time.sleep(random.uniform(0.5, 1) * min(4, 0.5 * 2**attempt))


# Contract endpoints an app may lack. A 404 on one degrades the result to `limited` instead of failing it, as long as
# the app answers on `/` and every digest check passed.
COVERAGE_CHECKS = {"/version": "version-matches", "/ready": "health-endpoint", "/smoke": "smoke"}


def version_probe(port):
    """Returns (observed revision, missing). A 404 on /version counts as missing once / answers."""
    try:
        return fetch_probe(port, "/version").decode().strip(), False
    except urllib.error.HTTPError as error:
        if error.code != 404:
            raise
    fetch_probe(port, "/")
    return None, True


def application_probe(port, path, expected):
    try:
        return fetch_probe(port, path) == expected, False
    except urllib.error.HTTPError as error:
        if error.code != 404 or path not in ("/ready", "/smoke"):
            raise
    fetch_probe(port, "/")
    return True, True


def save_report(report):
    path = Path("bankai-verification.json")
    with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, delete=False, encoding="utf-8") as pending:
        json.dump(report, pending)
        pending.flush()
        os.fsync(pending.fileno())
    os.replace(pending.name, path)


def run():
    env = os.environ
    sha = env.get("BANKAI_COMMIT_SHA", "")
    digest = env.get("BANKAI_ARTIFACT_DIGEST", "")
    image = env.get("BANKAI_ARTIFACT_URI", "")
    repo = env.get("BANKAI_REPOSITORY", "")
    run_id = env.get("BANKAI_RUN_ID", "")
    environment = env.get("BANKAI_ENVIRONMENT", "")
    pr_text = env.get("BANKAI_PULL_REQUEST", "")
    port_text = env.get("BANKAI_CONTAINER_PORT", "")
    report = dict(schemaVersion=1, partial=True, bankaiRunId=run_id, repository=repo, expectedCommitSha=sha,
                  expectedArtifactDigest=digest, environment=environment, deploymentOutcome="failed",
                  checks=[dict(name=name, passed=False, observedAt=now()) for name in (
                      "artifact-provenance", "cluster-provisioned", "rollout-ready", "artifact-matches",
                      "version-matches", "health-endpoint", "smoke", "report-complete")], startedAt=now(),
                  jenkinsBuildUrl=env.get("BANKAI_CI_BUILD_URL", ""),
                  pullRequest=int(pr_text) if pr_text.isdigit() else 0, observedCommitSha=None)
    save_report(report)
    janitor_errors = reap_orphan_clusters(float(env.get("BANKAI_ORPHAN_MAX_AGE_HOURS", "2")))
    if janitor_errors:
        report["janitorErrors"] = janitor_errors
    suffix = resource_suffix(repo, pr_text, sha, run_id, environment, env.get("BUILD_URL", ""))
    cluster = "bankai-" + suffix
    cluster_attempted = False
    context = "kind-" + cluster
    namespace = "bankai-review-" + suffix
    deployment = "app"
    container = "app"
    service = "app"
    port_forward = None

    def check(name, passed):
        entry = next((item for item in report["checks"] if item["name"] == name), None)
        if entry is None:
            entry = dict(name=name, passed=False, observedAt=now())
            report["checks"].append(entry)
        entry.update(passed=bool(passed), observedAt=now())
        save_report(report)

    # Registry traffic may need the corporate proxy; the local review cluster never does.
    bypass = [item for item in (env.get("NO_PROXY") or env.get("no_proxy") or "").split(",") if item]
    bypass += [cluster + "-control-plane", "127.0.0.1", "localhost"]
    kube_env = {**env, "NO_PROXY": ",".join(bypass), "no_proxy": ",".join(bypass)}

    def kubectl(*args, timeout=120, input_text=None, raw_errors=False):
        try:
            return command(["kubectl", "--context", context, *args], timeout=timeout, input_text=input_text, env=kube_env)
        except (subprocess.CalledProcessError, subprocess.TimeoutExpired) as error:
            if raw_errors:
                raise
            raise InfraError("cluster_unreachable", f"kubectl {args[0] if args[0] != '--namespace' else args[2]} failed: "
                             + redact(getattr(error, "output", None) or error),
                             "Check that the verification agent can reach its local kind cluster without a proxy.") from None

    def classify(failure_class, code, summary, action):
        if "failureCode" not in report:
            report.update(failureClass=failure_class, failureCode=code, failureSummary=redact(summary), nextAction=action)

    def abort(signum, frame):
        raise Aborted()

    handle_signals = threading.current_thread() is threading.main_thread()
    if handle_signals:
        previous = {sig: signal.signal(sig, abort) for sig in (signal.SIGTERM, signal.SIGINT)}

    registry_action = "Check registry reachability and pull credentials on the verification agent."
    docker_action = "Check that the verification agent's Docker engine is running with free CPU, memory and disk."

    try:
        if not re.fullmatch(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+", repo):
            raise ValueError("Invalid repository identity")
        if not re.fullmatch(r"[0-9a-f]{40}", sha) or not re.fullmatch(r"sha256:[0-9a-f]{64}", digest):
            raise ValueError("Invalid revision or artifact digest")
        if not re.fullmatch(r"[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}", run_id, re.I):
            raise ValueError("Invalid Bankai run identifier")
        if not re.fullmatch(r"[a-z][a-z0-9-]{0,39}", environment) or re.match(r"^prod(?:uction)?(?:-|$)", environment):
            raise ValueError("Verification environment must be non-production")
        if not pr_text.isdigit() or int(pr_text) < 1 or not port_text.isdigit() or not 1 <= int(port_text) <= 65535:
            raise ValueError("Invalid pull request or application port")
        if not re.fullmatch(r"[a-z0-9.-]+(?::[0-9]+)?/[A-Za-z0-9_./-]+@sha256:[a-f0-9]{64}", image, re.I):
            raise ValueError("Artifact reference must be an immutable registry digest")
        if image.rsplit("@", 1)[1] != digest:
            raise DigestMismatch("ci", "CI artifact reference differs from the expected digest")

        jenkins_url = env.get("JENKINS_URL", "")
        build = safe_url(report["jenkinsBuildUrl"], jenkins_url)
        build_path = urllib.parse.urlsplit(build).path
        job_template = env.get("BANKAI_CI_JOB_PATH")
        if job_template:
            if "{pr}" not in job_template or not re.fullmatch(r"(?:/job/[A-Za-z0-9_.{}-]+)+", job_template):
                raise ValueError("BANKAI_CI_JOB_PATH must be a Jenkins job path containing {pr}")
            expected_path = urllib.parse.urlsplit(jenkins_url).path.rstrip("/") + job_template.replace("{pr}", pr_text)
            matches_job = re.fullmatch(re.escape(expected_path) + r"/[1-9][0-9]*", build_path)
        else:
            matches_job = re.search(r"/job/PR-" + re.escape(pr_text) + r"/[1-9][0-9]*$", build_path)
        if not matches_job:
            raise ValueError("CI build is not the matching pull request child")

        manifest = infra("registry_unreachable", registry_action, ["skopeo", "inspect", "--raw", "docker://" + image], timeout=60, raw=True)
        if "sha256:" + hashlib.sha256(manifest).hexdigest() != digest:
            raise DigestMismatch("registry", "Registry manifest differs from the expected digest")
        manifest_data = json.loads(manifest)
        if "manifests" in manifest_data:
            raise ValueError("This executor requires a single-platform image manifest")
        config_digest = manifest_data.get("config", {}).get("digest", "")
        if not re.fullmatch(r"sha256:[a-f0-9]{64}", config_digest):
            raise ValueError("Registry manifest has no valid image configuration digest")
        check("ci-build-binding", True)
        check("registry-manifest-digest", True)

        local_image = "bankai-verification/" + hashlib.sha256(repo.lower().encode()).hexdigest()[:12] + ":" + suffix
        infra("image_pull_failed", registry_action, ["skopeo", "copy", "docker://" + image, "docker-daemon:" + local_image], timeout=180)
        # Hash the config blob the daemon holds. `docker image inspect .Id` is the manifest digest on the containerd image store.
        local_config = infra("docker_unavailable", docker_action, ["skopeo", "inspect", "--config", "--raw", "docker-daemon:" + local_image], raw=True)
        local_config_digest = "sha256:" + hashlib.sha256(local_config).hexdigest()
        if local_config_digest != config_digest:
            raise CodeFailure("image_config_mismatch", "Downloaded image configuration does not match the verified registry manifest")

        cluster_attempted = True
        def reset_cluster():
            try:
                command(["kind", "delete", "cluster", "--name", cluster], timeout=60)
            except Exception as error:
                print("Cleanup before retry failed: " + redact(error), file=sys.stderr)
        infra("cluster_setup_failed", docker_action, ["kind", "create", "cluster", "--name", cluster, "--image", KIND_NODE_IMAGE,
              "--wait", "180s"], timeout=240, before_retry=reset_cluster)
        infra("cluster_setup_failed", docker_action, ["kind", "load", "docker-image", local_image, "--name", cluster], timeout=180)
        if env.get("BANKAI_AGENT_IN_CONTAINER") == "1":
            # kind publishes the API server on the Docker host's loopback, which a containerized agent cannot reach.
            # Join the kind network and talk to the control plane by its container name instead.
            try:
                command(["docker", "network", "connect", "kind", socket.gethostname()], timeout=30)
            except subprocess.CalledProcessError as error:
                if "already exists" not in (error.output or ""):
                    raise InfraError("cluster_setup_failed", "Could not attach the agent container to the kind network: "
                                     + redact(error.output or error), "Run the agent container with access to the host Docker socket.") from None
            infra("cluster_setup_failed", docker_action, ["kind", "export", "kubeconfig", "--name", cluster, "--internal"], timeout=30)
        check("cluster-provisioned", True)

        kubectl("create", "namespace", namespace)
        kubectl("label", "namespace", namespace, "pod-security.kubernetes.io/enforce=baseline", "--overwrite")
        container_port = int(port_text)
        app = {"apiVersion": "apps/v1", "kind": "Deployment", "metadata": {"name": deployment, "namespace": namespace},
               "spec": {"replicas": 1, "selector": {"matchLabels": {"app": deployment}}, "template": {"metadata": {"labels": {"app": deployment}},
                   "spec": {"automountServiceAccountToken": False, "containers": [{"name": container, "image": local_image,
                       "imagePullPolicy": "Never", "ports": [{"containerPort": container_port}],
                       "readinessProbe": {"tcpSocket": {"port": container_port}, "periodSeconds": 2, "failureThreshold": 55},
                       "securityContext": {"allowPrivilegeEscalation": False, "capabilities": {"drop": ["ALL"]},
                           "seccompProfile": {"type": "RuntimeDefault"}}}]}}}}
        svc = {"apiVersion": "v1", "kind": "Service", "metadata": {"name": service, "namespace": namespace},
               "spec": {"type": "ClusterIP", "selector": {"app": deployment}, "ports": [{"name": "http", "port": container_port,
                   "targetPort": container_port, "protocol": "TCP"}]}}
        kubectl("apply", "-f", "-", input_text=json.dumps({"apiVersion": "v1", "kind": "List", "items": [app, svc]}))
        try:
            kubectl("--namespace", namespace, "rollout", "status", "deployment/" + deployment, "--timeout=120s", timeout=130, raw_errors=True)
        except (subprocess.CalledProcessError, subprocess.TimeoutExpired) as error:
            raise CodeFailure("rollout_failed", "The deployment did not become ready within 120 seconds: "
                              + redact(getattr(error, "output", "") or "")) from None
        live = json.loads(kubectl("--namespace", namespace, "get", "deployment", deployment, "-o", "json"))
        report["deploymentId"] = live["metadata"]["uid"] + "/" + str(live["metadata"]["generation"])
        if not any(c["name"] == container and c["image"] == local_image for c in live["spec"]["template"]["spec"]["containers"]):
            raise CodeFailure("rollout_image_mismatch", "Rollout did not select the image copied from the verified artifact")

        pods = json.loads(kubectl("--namespace", namespace, "get", "pods", "-l", "app=" + deployment, "-o", "json"))["items"]
        ready = bool(pods) and all(any(c["type"] == "Ready" and c["status"] == "True"
                                        for c in p["status"].get("conditions", [])) for p in pods)
        check("rollout-ready", ready)
        if not ready:
            raise CodeFailure("rollout_failed", "Pods of the deployment are not Ready")
        # A loaded image runs under kind's import reference, not the registry digest. Ask the node's runtime which image
        # each running container uses: its image ID is the config digest that the verified registry manifest binds.
        refs = [c.get("containerID", "") for p in pods for c in p["status"].get("containerStatuses", []) if c["name"] == container]
        running_ids = set()
        for ref in refs:
            if not re.fullmatch(r"containerd://[a-f0-9]{64}", ref):
                raise CodeFailure("running_digest_mismatch", "The running container has no containerd identity")
            inspected = infra("cluster_setup_failed", docker_action, ["docker", "exec", cluster + "-control-plane", "crictl",
                              "inspect", "-o", "json", ref.removeprefix("containerd://")], timeout=30)
            running_ids.add(json.loads(inspected).get("status", {}).get("imageId"))
        report["runningImageConfigDigests"] = sorted(str(item) for item in running_ids)
        identical = bool(pods) and len(refs) == len(pods) and running_ids == {config_digest}
        check("artifact-matches", identical)
        if not identical:
            raise DigestMismatch("running", "Running container does not report the expected manifest digest")
        check("artifact-provenance", True)
        report["deploymentOutcome"] = "passed" if ready and identical else "failed"
        report["rolloutCommitSha"] = sha
        report["rolloutArtifactDigest"] = digest if identical else None
        report["observedArtifactDigest"] = digest if identical else None
        report["deploymentCompletedAt"] = now()

        if report["deploymentOutcome"] == "passed":
            forward_state = {"port": None, "restarts": -1}

            def forwarded_port():
                """Return a live local port, restarting kubectl port-forward if it exited (it does on stream errors)."""
                nonlocal port_forward
                if port_forward is not None and port_forward.poll() is None:
                    return forward_state["port"]
                if port_forward is not None:
                    detail = port_forward.stderr.read().decode(errors="replace") if port_forward.stderr else ""
                    report.setdefault("portForwardRestarts", []).append(redact(detail.strip() or "exited"))
                forward_state["restarts"] += 1
                if forward_state["restarts"] > 5:
                    raise InfraError("port_forward_failed", "kubectl port-forward kept exiting",
                                     "Check the verification agent's CPU and memory and its access to the local cluster.")
                forward_state["port"] = find_available_port()
                port_forward = subprocess.Popen(["kubectl", "--context", context, "--namespace", namespace, "port-forward",
                    "service/" + service, str(forward_state["port"]) + ":" + str(container_port), "--address=127.0.0.1"],
                    stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, start_new_session=True, env=kube_env)
                for _ in range(100):
                    if port_forward.poll() is not None:
                        break
                    try:
                        with socket.create_connection(("127.0.0.1", forward_state["port"]), timeout=0.2):
                            return forward_state["port"]
                    except OSError:
                        time.sleep(0.2)
                return forwarded_port()

            forwarded_port()
            missing = []
            try:
                observed_sha, version_missing = version_probe(forwarded_port)
            except (urllib.error.URLError, OSError) as error:
                raise CodeFailure("app_unreachable", f"The application did not answer on container port {container_port}: "
                                  + redact(getattr(error, "reason", error))) from None
            report["observedCommitSha"] = observed_sha
            if version_missing:
                # No /version: the app answered on /, and the artifact digest checks above still prove which image runs.
                missing.append("/version")
                check("http-root-for-version-matches", True)
                check("version-matches", False)
            else:
                check("version-matches", observed_sha == sha)
                if observed_sha != sha:
                    classify("code", "version_mismatch", "The running application reports revision " + observed_sha[:40]
                             + " instead of the pull request head", CODE_ACTION)
            for name, path, expected in (("health-endpoint", "/ready", b"ready"), ("smoke", "/smoke", b"ok")):
                passed, fallback = application_probe(forwarded_port, path, expected)
                if fallback:
                    missing.append(path)
                    check("http-root-for-" + name, passed)
                check(name, passed and not fallback)
                if not passed:
                    classify("code", name + "_failed", f"{path} returned an unexpected response", CODE_ACTION)
            if missing and (observed_sha == sha or "/version" in missing) and all(item["passed"] for item in report["checks"]
                    if item["name"] not in ({"report-complete"} | {COVERAGE_CHECKS[p] for p in missing})):
                report["verificationState"] = "limited"
                report["missingCoverage"] = missing
    except CodeFailure as error:
        classify("code", error.code, str(error), CODE_ACTION)
    except InfraError as error:
        classify("infrastructure", error.code, str(error), error.action)
    except (Aborted, KeyboardInterrupt):
        classify("infrastructure", "aborted", "Verification was stopped before it finished",
                 "Bankai reconciles the stopped build and starts a new verification attempt.")
    except ValueError as error:
        classify("configuration", "invalid_request", str(error), "Reconnect Jenkins in Bankai so it can resend valid parameters.")
    except Exception as error:
        classify("infrastructure", "verifier_error", "Trusted verification could not complete: " + type(error).__name__
                 + ": " + redact(getattr(error, "reason", error)),
                 "Re-run verification. If it repeats, attach bankai-verification.json to a support request.")
    finally:
        if handle_signals:
            for sig in previous:
                signal.signal(sig, signal.SIG_IGN)
        if port_forward is not None:
            port_forward.terminate()
            try:
                port_forward.wait(timeout=5)
            except subprocess.TimeoutExpired:
                port_forward.kill()
        try:
            if cluster_attempted:
                command(["kind", "delete", "cluster", "--name", cluster], timeout=60)
        except Exception as error:
            message = f"kind delete cluster {cluster}: " + redact(getattr(error, "output", None) or error)
            print("Cleanup failed: " + message, file=sys.stderr)
            report.setdefault("cleanupErrors", []).append(message)
        report["completedAt"] = now()
        report["partial"] = False
        check("report-complete", True)
        if handle_signals:
            for sig, handler in previous.items():
                signal.signal(sig, handler)
    return report


if __name__ == "__main__":
    result = run()
    if result["deploymentOutcome"] != "passed" or any(not item["passed"] for item in result["checks"]):
        raise SystemExit(1)
