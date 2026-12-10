"""Exercise the verifier entry point with simulated registry, cluster and app responses."""
import contextlib
import hashlib
import io
import json
import os
from pathlib import Path
import runpy
import tempfile
import unittest
import urllib.error
from unittest.mock import MagicMock, patch

SCRIPT = Path(__file__).with_name("verify-deployment.py").resolve()
SHA = "a" * 40
CONFIG_BYTES = b'{"architecture":"amd64","config":{}}'
CONFIG = "sha256:" + hashlib.sha256(CONFIG_BYTES).hexdigest()
MANIFEST = json.dumps({"schemaVersion": 2, "config": {"digest": CONFIG}, "layers": []}).encode()
EXPECTED = "sha256:" + hashlib.sha256(MANIFEST).hexdigest()
OTHER = "sha256:" + "c" * 64


class VerifierProvenance(unittest.TestCase):
    def execute(self, mismatch=None, checkpoint=None, hook=None, probes=(SHA.encode(), b"ready", b"ok"), extra_env=None, poll=None):
        deployment = {}
        def output(args, **options):
            if hook:
                handled = hook(args, options)
                if handled is not None:
                    return handled
            if args[:3] == ["skopeo", "inspect", "--config"]:
                if checkpoint:
                    checkpoint()
                return CONFIG_BYTES if not options.get("text") else CONFIG_BYTES.decode()
            if args[:2] == ["skopeo", "inspect"]:
                data = MANIFEST + (b" " if mismatch == "registry" else b"")
                return data.decode() if options.get("text") else data
            if "apply" in args:
                deployment.update(json.loads(options["input"])["items"][0])
                deployment["metadata"].update(uid="fixture", generation=1)
            if "get" in args and "deployment" in args:
                return json.dumps(deployment)
            if "crictl" in args:
                # The runtime reports the running container's image ID, which is the config digest.
                assert args[-1] == "9" * 64, args
                return json.dumps({"status":{"imageId":OTHER if mismatch == "running" else CONFIG}})
            if "pods" in args:
                return json.dumps({"items":[{"status":{"conditions":[{"type":"Ready","status":"True"}],
                    "containerStatuses":[{"name":"app","containerID":"containerd://" + "9" * 64,
                        "imageID":"docker.io/library/import-2026-12-09@sha256:" + "8" * 64}]}}]})
            return ""
        env = dict(BANKAI_COMMIT_SHA=SHA, BANKAI_ARTIFACT_DIGEST=EXPECTED,
                   BANKAI_ARTIFACT_URI="registry/app@" + (OTHER if mismatch == "ci" else EXPECTED),
                   BANKAI_REPOSITORY="owner/app", BANKAI_RUN_ID="aaaaaaaa-0000-4000-8000-000000000000",
                   BANKAI_ENVIRONMENT="review", BANKAI_PULL_REQUEST="1", BANKAI_CONTAINER_PORT="8080",
                   JENKINS_URL="https://ci.example", BANKAI_CI_BUILD_URL="https://ci.example/job/PR-1/1/", **(extra_env or {}))
        with tempfile.TemporaryDirectory() as directory, contextlib.chdir(directory), patch.dict(os.environ, env), patch(
            "subprocess.check_output", side_effect=output), patch("subprocess.Popen") as process, patch(
            "socket.create_connection"), patch("urllib.request.build_opener") as opener:
            process.return_value.poll.return_value = None
            if poll:
                process.return_value.poll.side_effect = poll
            process.return_value.stderr.read.return_value = b"error: lost connection to pod"
            opener.return_value.open.side_effect = [value if isinstance(value, Exception) else io.BytesIO(value) for value in probes]
            code = 0
            try:
                with patch("time.sleep"):
                    runpy.run_path(str(SCRIPT), run_name="__main__")
            except SystemExit as error:
                code = error.code
            return code, json.loads(Path("bankai-verification.json").read_text())

    def test_matching_manifest_exits_zero(self):
        code, report = self.execute()
        self.assertEqual(code, 0, report)
        self.assertTrue(all(check["passed"] for check in report["checks"]))

    def test_digest_mismatches_fail_closed(self):
        for source in ("ci", "registry", "running"):
            with self.subTest(source=source):
                code, report = self.execute(source)
                self.assertEqual(code, 1)
                self.assertEqual(report["failureCode"], source + "_digest_mismatch")
                self.assertFalse(next(x["passed"] for x in report["checks"] if x["name"] == "artifact-provenance"))

    def test_partial_report_is_readable_before_deploy(self):
        snapshots = []
        def capture():
            snapshots.append(json.loads(Path("bankai-verification.json").read_text()))
        code, final = self.execute(checkpoint=capture)
        self.assertEqual(code, 0)
        self.assertTrue(snapshots[0]["partial"])
        checks = {item["name"]:item["passed"] for item in snapshots[0]["checks"]}
        self.assertTrue(checks["registry-manifest-digest"])
        self.assertFalse(checks["report-complete"])
        self.assertFalse(final["partial"])

    def test_missing_version_endpoint_is_limited_not_failed(self):
        missing = urllib.error.HTTPError("http://127.0.0.1/version", 404, "Not Found", {}, None)
        code, report = self.execute(probes=(missing, b"home", b"ready", b"ok"))
        checks = {item["name"]: item["passed"] for item in report["checks"]}
        self.assertEqual(report.get("verificationState"), "limited", report)
        self.assertEqual(report["missingCoverage"], ["/version"])
        self.assertIsNone(report["observedCommitSha"])
        self.assertTrue(checks["artifact-matches"] and checks["http-root-for-version-matches"])
        self.assertFalse(checks["version-matches"])
        self.assertNotIn("failureCode", report)

    def test_missing_every_contract_endpoint_is_limited(self):
        def missing(path):
            return urllib.error.HTTPError("http://127.0.0.1" + path, 404, "Not Found", {}, None)
        code, report = self.execute(probes=(missing("/version"), b"home", missing("/ready"), b"home", missing("/smoke"), b"home"))
        self.assertEqual(report.get("verificationState"), "limited", report)
        self.assertEqual(report["missingCoverage"], ["/version", "/ready", "/smoke"])

    def test_missing_version_still_requires_matching_digests(self):
        missing = urllib.error.HTTPError("http://127.0.0.1/version", 404, "Not Found", {}, None)
        code, report = self.execute("running", probes=(missing, b"home", b"ready", b"ok"))
        self.assertEqual(code, 1)
        self.assertNotEqual(report.get("verificationState"), "limited")
