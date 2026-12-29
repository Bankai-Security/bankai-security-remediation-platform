import { describe, expect, it, vi } from "vitest";
vi.mock("../../../lib/supabase.js", () => ({ supabaseAdmin: {} }));
vi.mock("../../../lib/logger.js", () => ({ logger: { warn: vi.fn() } }));
import { buildEvidenceMarkdown } from "./jenkins-evidence.js";

const sha = "a16ed331a6dc4e08229e81fb63573213b2f1b7e0";
const digest = "sha256:bbd92db5829fbcd8a3ec75b5f3b84f5da38b6498765a45f9ffd1353b762878e";
const ticket = { key: "BT-27", severity: "Medium", title: "Fix log4j bridge", ci_status: "passed" };
const passed = {
  commit_sha: sha, artifact_digest: digest, verification_artifact_digest: digest,
  jenkins_build_number: 2, jenkins_build_url: "http://localhost:8080/job/bankai/job/PR-5/2/",
  started_at: "2026-12-09T15:39:59Z", completed_at: "2026-12-09T15:41:30Z",
  deployment_status: "passed", deployment_build_number: 3, deployment_build_url: "http://localhost:8080/job/verify/3/",
  deployment_started_at: "2026-12-09T15:43:42Z", deployment_completed_at: "2026-12-09T15:45:18Z",
  verification_status: "passed", verification_environment: "staging", verification_commit_sha: sha,
  verification_build_url: "http://localhost:8080/job/verify/3/", verification_report: { checks: [] },
};

describe("buildEvidenceMarkdown", () => {
  it("reports limited verification as passed with the missing endpoints, not as fully verified", () => {
    const md = buildEvidenceMarkdown(ticket, { ...passed, verification_commit_sha: null, verification_report: {
      verificationState: "limited", missingCoverage: ["/version", "/ready"],
      checks: [{ name: "version-matches", passed: false }, { name: "http-root-for-version-matches", passed: true }, { name: "health-endpoint", passed: false }] } }, 0);
    expect(md.split("\n")[0]).toBe("## ✅ Verified (limited): ready for your review");
    expect(md).toContain("deployed and responding");
    expect(md).toContain("no /version, /ready endpoints");
    expect(md).toMatch(/\| Verification \| ✅ Passed \(limited\)/);
    expect(md).not.toContain("**Failed checks:**");
  });

  it("completes CI-only when the run built no image, instead of waiting", () => {
    const md = buildEvidenceMarkdown(ticket, { ...passed, conclusion: "passed", artifact_digest: null, deployment_status: null,
      verification_status: null, verification_artifact_digest: null, verification_report: null }, 0);
    expect(md.split("\n")[0]).toBe("## ✅ CI passed: deployment not verified");
    expect(md).toContain("no root Dockerfile");
    expect(md).toContain("Merge the Bankai setup pull request");
    expect(md).not.toContain("in progress");
  });

  it("leads with the outcome and a stage table, keeping run details collapsed", () => {
    const md = buildEvidenceMarkdown(ticket, passed, 0);
    const lines = md.split("\n");
    expect(lines[0]).toMatch(/^## .*Verified/);
    expect(md).toContain("| Stage | Result | Details |");
    expect(lines.find((l) => l.startsWith("| CI |"))).toMatch(/Passed.*Jenkins build \\#2.*1m 31s/);
    expect(lines.find((l) => l.startsWith("| Deployment |"))).toMatch(/Passed.*Deployment \\#3.*1m 36s/);
    expect(lines.find((l) => l.startsWith("| Verification |"))).toMatch(/Passed.*staging.*`a16ed33`/);
    const details = md.slice(md.indexOf("<details>"), md.indexOf("</details>"));
    expect(details).toContain(sha);
    expect(details).toContain(digest);
    expect(md.indexOf("**Next step:**")).toBeLessThan(md.indexOf("<details>"));
    expect(md).toContain("Review the pull request diff and checks, then merge manually if satisfied.");
  });

  it("calls out failures with the failed checks", () => {
    const md = buildEvidenceMarkdown(ticket, { ...passed, verification_status: "failed",
      verification_report: { deploymentOutcome: "passed", checks: [{ name: "health", passed: false }] } }, 1);
    expect(md.split("\n")[0]).toMatch(/^## .*Needs attention/);
    expect(md).toContain("Deployed · Health check failed");
    expect(md).toContain("**Failed checks:** health");
    expect(md).toContain("Review the deployment result and pull request changes; resolve any issue before merging.");
  });
});
