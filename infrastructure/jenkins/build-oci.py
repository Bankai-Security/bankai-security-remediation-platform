"""Run on a disposable, unprivileged Linux CI agent after repository tests."""
import datetime
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import uuid

policy = json.loads(Path("/etc/bankai/ci-artifact.json").read_text())
env = os.environ
run_id = str(uuid.UUID(env["BANKAI_RUN_ID"]))
sha = subprocess.check_output(["git", "rev-parse", "HEAD"], text=True).strip()
if not re.fullmatch("[0-9a-f]{40}", sha) or sha != env["BANKAI_COMMIT_SHA"]:
    raise SystemExit("CI checkout differs from the current PR revision")
if "imageRepository" in policy:
    # A dedicated agent for one repository names it and its image directly.
    source_repository, repository = policy["repository"], policy["imageRepository"]
else:
    # A shared agent names only the registry. Jenkins sets CHANGE_URL for the pull request it checked out.
    change = re.fullmatch(r"https://github\.com/([A-Za-z0-9-]{1,39})/([A-Za-z0-9._-]{1,100})/pull/([0-9]+)", env.get("CHANGE_URL", ""))
    if not change or change.group(3) != env["CHANGE_ID"]:
        raise SystemExit("CI build is not a GitHub pull request build")
    source_repository = change.group(1) + "/" + change.group(2)
    repository = policy["registry"].rstrip("/") + "/" + source_repository.lower()
ref = repository + ":build-" + run_id
# An agent may build for another CPU than its own (an Apple Silicon Mac building for Intel/AMD servers).
platform = policy.get("platform", "")
if platform and not re.fullmatch("linux/(amd64|arm64)", platform):
    raise SystemExit("CI artifact policy has an unsupported platform")
subprocess.run(["buildah", "bud", "--format", "oci", *(["--platform", platform] if platform else []),
                "--build-arg", "BANKAI_COMMIT_SHA=" + sha,
                "--label", "org.opencontainers.image.revision=" + sha, "-t", ref, "."], check=True)
Path("artifacts").mkdir(exist_ok=True)
subprocess.run(["buildah", "push", "--digestfile", "artifacts/image.digest", ref, "docker://" + ref], check=True)
digest = Path("artifacts/image.digest").read_text().strip()
if not re.fullmatch("sha256:[0-9a-f]{64}", digest):
    raise SystemExit("Registry returned an invalid digest")
uri = repository + "@" + digest
manifest = subprocess.check_output(["skopeo", "inspect", "--raw", "docker://" + uri])
if "sha256:" + hashlib.sha256(manifest).hexdigest() != digest:
    raise SystemExit("Published image digest mismatch")
Path("artifacts/oci-manifest.json").write_bytes(manifest)
Path("bankai-artifact.json").write_text(json.dumps(dict(schemaVersion=1, repository=source_repository,
    pullRequest=int(env["CHANGE_ID"]), commitSha=sha, bankaiRunId=run_id, jenkinsBuildUrl=env["BUILD_URL"],
    artifact=dict(type="oci-image", uri=uri, digest=digest),
    createdAt=datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"))))
