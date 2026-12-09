import importlib.util
from pathlib import Path
import unittest

spec = importlib.util.spec_from_file_location("verify", Path(__file__).with_name("verify-deployment.py"))
verify = importlib.util.module_from_spec(spec)
spec.loader.exec_module(verify)


class ReviewResourcesTest(unittest.TestCase):
    def test_attempts_get_distinct_resources(self):
        identity = ("owner/repo", "17", "a" * 40, "run", "review")
        first = verify.resource_suffix(*identity, "jenkins/job/verify/1/")
        self.assertEqual(first, verify.resource_suffix(*identity, "jenkins/job/verify/1/"))
        self.assertNotEqual(first, verify.resource_suffix(*identity, "jenkins/job/verify/2/"))
        self.assertNotEqual(first, verify.resource_suffix("owner/repo", "18", *identity[2:], "jenkins/job/verify/1/"))


if __name__ == "__main__":
    unittest.main()
