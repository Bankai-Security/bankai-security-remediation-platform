"""Cleanup, abort, infrastructure retry and failure-class behaviour of the verifier."""
import datetime
import json
import signal
import subprocess
import unittest
from unittest.mock import patch
from test_review_resources import verify
from test_verifier_provenance import VerifierProvenance, SHA


def fail(args):
    raise subprocess.CalledProcessError(1, args, output="boom")


class VerifierResilience(VerifierProvenance):
    def test_cleanup_failure_is_recorded_not_swallowed(self):
        def hook(args, options):
            if args[:3] == ["kind", "delete", "cluster"]:
                fail(args)
        code, report = self.execute(hook=hook)
        self.assertEqual(code, 0, "a leaked cluster is reaped later and does not invalidate the result")
        self.assertEqual(len(report["cleanupErrors"]), 1)
        self.assertIn("kind delete cluster", report["cleanupErrors"][0])

    def test_abort_signal_still_cleans_up_and_reports(self):
        deleted = []
        def hook(args, options):
            if args[:3] == ["kind", "load", "docker-image"]:
                signal.raise_signal(signal.SIGTERM)
            if args[:3] == ["kind", "delete", "cluster"]:
                deleted.append(args[-1])
                return ""
        code, report = self.execute(hook=hook)
        self.assertEqual(code, 1)
        self.assertEqual(len(deleted), 1)
        self.assertEqual(report["failureCode"], "aborted")
        self.assertFalse(report["partial"])

    def test_transient_infrastructure_failure_is_retried(self):
        attempts = []
        def hook(args, options):
            if args[:3] == ["kind", "create", "cluster"]:
                attempts.append(1)
                if len(attempts) < 3:
                    fail(args)
                return ""
        code, report = self.execute(hook=hook)
        self.assertEqual((code, len(attempts)), (0, 3), report)

    def test_persistent_infrastructure_failure_is_classified(self):
        attempts = []
        def hook(args, options):
            if args[:3] == ["kind", "create", "cluster"]:
                attempts.append(1)
                fail(args)
        code, report = self.execute(hook=hook)
        self.assertEqual(code, 1)
        self.assertEqual(len(attempts), 3)
        self.assertEqual(report["failureClass"], "infrastructure")
        self.assertEqual(report["failureCode"], "cluster_setup_failed")
        self.assertTrue(report["nextAction"])

    def test_old_revision_is_a_code_failure_without_retry(self):
        code, report = self.execute(probes=(b"b" * 40, b"ready", b"ok"))
        self.assertEqual(code, 1)
        self.assertEqual(report["failureClass"], "code")
        self.assertEqual(report["failureCode"], "version_mismatch")
        self.assertEqual(report["observedCommitSha"], "b" * 40)

    def test_digest_mismatch_is_a_code_failure(self):
        code, report = self.execute("running")
        self.assertEqual(report["failureClass"], "code")


class PortForward(VerifierProvenance):
    def test_dead_port_forward_is_restarted(self):
        code, report = self.execute(poll=[1, 1] + [None] * 50)
        self.assertEqual(code, 0, report)
        self.assertEqual(report["portForwardRestarts"], ["error: lost connection to pod"])

    def test_rollout_waits_until_the_app_accepts_connections(self):
        applied = []
        def hook(args, options):
            if "apply" in args:
                applied.append(json.loads(options["input"]))
        self.execute(hook=hook)
        container = applied[0]["items"][0]["spec"]["template"]["spec"]["containers"][0]
        self.assertEqual(container["readinessProbe"]["tcpSocket"], {"port": 8080})

    def test_port_forward_that_never_stays_up_is_infrastructure(self):
        code, report = self.execute(poll=[1] * 100)
        self.assertEqual((report["failureClass"], report["failureCode"]), ("infrastructure", "port_forward_failed"))


class CorporateProxy(VerifierProvenance):
    def test_cluster_traffic_bypasses_the_proxy(self):
        envs = []
        def hook(args, options):
            if args[0] == "kubectl":
                envs.append(options.get("env") or {})
        code, report = self.execute(hook=hook, extra_env={"HTTPS_PROXY": "http://proxy:3128", "NO_PROXY": "jenkins"})
        self.assertEqual(code, 0, report)
        self.assertTrue(envs)
        for env in envs:
            entries = env["NO_PROXY"].split(",")
            self.assertIn("jenkins", entries)
            self.assertTrue(any(e.endswith("-control-plane") for e in entries))
            self.assertEqual(env["NO_PROXY"], env["no_proxy"])

    def test_unreachable_cluster_is_infrastructure(self):
        def hook(args, options):
            if args[0] == "kubectl" and "namespace" in args:
                fail(args)
        code, report = self.execute(hook=hook)
        self.assertEqual((report["failureClass"], report["failureCode"]), ("infrastructure", "cluster_unreachable"))


class ContainerAgent(VerifierProvenance):
    def test_containerized_agent_joins_the_kind_network_and_uses_internal_kubeconfig(self):
        calls = []
        def hook(args, options):
            calls.append(args)
        with patch("socket.gethostname", return_value="agent123"):
            code, report = self.execute(hook=hook, extra_env={"BANKAI_AGENT_IN_CONTAINER": "1"})
        self.assertEqual(code, 0, report)
        self.assertIn(["docker", "network", "connect", "kind", "agent123"], calls)
        export = next(c for c in calls if c[:3] == ["kind", "export", "kubeconfig"])
        self.assertIn("--internal", export)
        create = next(i for i, c in enumerate(calls) if c[:3] == ["kind", "create", "cluster"])
        self.assertLess(create, calls.index(export))


class SecretRedaction(VerifierProvenance):
    def test_registry_credentials_do_not_reach_the_report(self):
        def hook(args, options):
            if args[:2] == ["skopeo", "inspect"]:
                raise subprocess.CalledProcessError(1, args, stderr=b"GET https://bot:ghp_abcdefghijklmnopqrstuvwxyz@reg/v2 password=hunter2 Authorization: Bearer xyz")
        code, report = self.execute(hook=hook)
        text = json.dumps(report)
        self.assertEqual(report["failureCode"], "registry_unreachable")
        for secret in ("hunter2", "ghp_abcdefghijklmnopqrstuvwxyz", "xyz\"", "bot:"):
            self.assertNotIn(secret, text)


class OrphanJanitor(unittest.TestCase):
    def test_reaps_only_old_bankai_clusters(self):
        old = (datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(hours=3)).isoformat()
        young = datetime.datetime.now(datetime.timezone.utc).isoformat()
        names = {"bankai-" + "a" * 20: old, "bankai-" + "b" * 20: young, "mycluster": old}
        deleted = []
        def output(args, **options):
            if args[:3] == ["kind", "get", "clusters"]:
                return "\n".join(names)
            if args[:2] == ["docker", "inspect"]:
                return names[args[-1].removesuffix("-control-plane")]
            if args[:3] == ["kind", "delete", "cluster"]:
                deleted.append(args[-1])
                return ""
            raise AssertionError(args)
        with patch("subprocess.check_output", side_effect=output):
            errors = verify.reap_orphan_clusters(max_age_hours=2)
        self.assertEqual((deleted, errors), (["bankai-" + "a" * 20], []))


if __name__ == "__main__":
    unittest.main()
