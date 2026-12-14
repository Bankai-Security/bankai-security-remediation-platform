"""Exercise build-oci.py with simulated git, buildah and skopeo."""
import hashlib
import json
import os
from pathlib import Path
import runpy
import tempfile
import unittest
from unittest.mock import patch

SCRIPT = Path(__file__).with_name("build-oci.py").resolve()
SHA = "b" * 40
RUN = "aaaaaaaa-0000-4000-8000-000000000001"
MANIFEST = b'{"schemaVersion":2}'
DIGEST = "sha256:" + hashlib.sha256(MANIFEST).hexdigest()
REAL_READ = Path.read_text


def run_build(policy, **env):
    calls = []

    def check_output(args, **_):
        calls.append(args)
        return SHA + "\n" if args[:2] == ["git", "rev-parse"] else MANIFEST

    def run(args, **_):
        calls.append(args)
        if args[:2] == ["buildah", "push"]:
            Path(args[args.index("--digestfile") + 1]).write_text(DIGEST)

    def read_text(path, *a, **k):
        return json.dumps(policy) if str(path).replace("\\", "/").endswith("/etc/bankai/ci-artifact.json") else REAL_READ(path, *a, **k)

    base = {"BANKAI_RUN_ID": RUN, "BANKAI_COMMIT_SHA": SHA, "CHANGE_ID": "7", "BUILD_URL": "http://jenkins/job/PR-7/1/"}
    with tempfile.TemporaryDirectory() as work:
        cwd = os.getcwd()
        os.chdir(work)
        try:
            with patch.dict(os.environ, {**base, **env}, clear=False), patch("subprocess.check_output", check_output), \
                    patch("subprocess.run", run), patch.object(Path, "read_text", read_text):
                runpy.run_path(str(SCRIPT), run_name="__main__")
            return calls, json.loads(Path(work, "bankai-artifact.json").read_text())
        finally:
            os.chdir(cwd)


class BuildOciTest(unittest.TestCase):
    def test_registry_policy_names_the_image_after_the_pull_request_repository(self):
        calls, artifact = run_build({"registry": "bankai-registry:5000"}, CHANGE_URL="https://github.com/Owner/App/pull/7")
        self.assertIn("bankai-registry:5000/owner/app:build-" + RUN, calls[1])
        self.assertEqual(artifact["repository"], "Owner/App")
        self.assertEqual(artifact["artifact"]["uri"], "bankai-registry:5000/owner/app@" + DIGEST)

    def test_registry_policy_rejects_a_change_url_for_another_pull_request(self):
        with self.assertRaises(SystemExit):
            run_build({"registry": "bankai-registry:5000"}, CHANGE_URL="https://github.com/Owner/App/pull/8")

    def test_registry_policy_rejects_a_change_url_that_is_not_a_github_pull_request(self):
        with self.assertRaises(SystemExit):
            run_build({"registry": "bankai-registry:5000"}, CHANGE_URL="https://evil.example/Owner/App/pull/7")

    def test_fixed_repository_policy_still_works(self):
        _, artifact = run_build({"repository": "o/r", "imageRepository": "reg.example/o/r"}, CHANGE_URL="https://github.com/x/y/pull/7")
        self.assertEqual(artifact["repository"], "o/r")
        self.assertEqual(artifact["artifact"]["uri"], "reg.example/o/r@" + DIGEST)

    def test_builds_for_the_policy_platform_only_when_one_is_set(self):
        calls, _ = run_build({"registry": "r:5000", "platform": "linux/amd64"}, CHANGE_URL="https://github.com/o/a/pull/7")
        bud = next(c for c in calls if c[:2] == ["buildah", "bud"])
        self.assertEqual(bud[bud.index("--platform") + 1], "linux/amd64")
        calls, _ = run_build({"registry": "r:5000"}, CHANGE_URL="https://github.com/o/a/pull/7")
        self.assertNotIn("--platform", next(c for c in calls if c[:2] == ["buildah", "bud"]))

    def test_rejects_an_unsupported_platform(self):
        with self.assertRaises(SystemExit):
            run_build({"registry": "r:5000", "platform": "linux/amd64 --squash"}, CHANGE_URL="https://github.com/o/a/pull/7")


if __name__ == "__main__":
    unittest.main()
