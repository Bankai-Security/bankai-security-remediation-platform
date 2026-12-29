import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { FakeRepo, repos, resetWorld, table, tools } from "../regression/harness.js";

// npm answers per folder, and exits 1 both for vulnerabilities and for an error, so it needs its own stand-in.
const npm = vi.hoisted(() => ({ audits: {} as Record<string, unknown>, calls: [] as string[] }));
vi.mock("bullmq", async () => (await import("../regression/harness.js")).bullmqFake);
vi.mock("ioredis", async () => (await import("../regression/harness.js")).ioredisFake);
vi.mock("@arcjet/node", async () => (await import("../regression/harness.js")).arcjetFake);
vi.mock("node:child_process", async () => {
  const { childProcessFake } = await import("../regression/harness.js");
  return {
    ...childProcessFake,
    spawn: (command: string, args: string[], options: { cwd: string }) => {
      if (command !== "npm" || args[0] !== "audit") return childProcessFake.spawn(command, args);
      const folder = options.cwd.replaceAll("\\", "/").split("/repo")[1]!.slice(1) || ".";
      npm.calls.push(`${folder}${args.includes("--prefix") ? " --prefix" : ""}`);
      const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: () => true });
      setImmediate(() => {
        child.stdout.emit("data", Buffer.from(JSON.stringify(answer(folder))));
        child.emit("close", 1);
      });
      return child;
    },
  };
});

const { processRepoScanJob } = await import("./repo-scan.job.js");
const { processFixPrJob } = await import("./fix-pr.job.js");
const { encrypt } = await import("../lib/crypto.js");

// All three as npm 10 prints them.
const unreadable = { error: { code: "ENOLOCK", summary: "This command requires an existing lockfile.", detail: "Try creating one first" } };
const unreachable = { message: "request to https://registry.npmjs.org/-/npm/v1/security/audits/quick failed, reason: connect ECONNREFUSED", error: { summary: "", detail: "" } };
const report = (...names: string[]) => ({
  auditReportVersion: 2,
  vulnerabilities: Object.fromEntries(names.map((name) => [name, { severity: "high", via: [{ url: `https://github.com/advisories/${name}`, title: `${name} problem` }], fixAvailable: false }])),
});

/** A list answers one audit after the other: first the new commit, then the one where a finding was last seen. */
const answer = (folder: string) => { const audits = npm.audits[folder]; return (Array.isArray(audits) ? audits.shift() : audits) ?? unreadable; };
const push = () => repos["acme/shop"]!.commit("main", { ...tools.files, "README.md": "fixed" });

function commit(...lockfiles: string[]) {
  tools.files = Object.fromEntries(lockfiles.map((file) => [file, "{}"]));
  repos["acme/shop"] = new FakeRepo("acme/shop", tools.files);
}

beforeEach(() => {
  resetWorld();
  npm.calls.length = 0;
  tools.output = { trivy: {}, semgrep: { results: [] }, gitleaks: [], "osv-scanner": { results: [] } };
  table("projects").push({ id: "p1", name: "Shop", status: "active", sla_critical_days: 7, sla_high_days: 14, sla_medium_days: 30, sla_low_days: 90, github_repo: "acme/shop", github_token_enc: encrypt("gh-token"), github_default_branch: "main", github_connected_at: "2026-01-01" });
});

async function scan(id: string) {
  table("scans").push({ id, project_id: "p1", status: "Queued" });
  await processRepoScanJob({ id: `job-${id}`, data: { scanId: id, projectId: "p1", triggerType: "manual" } } as never);
}
const npmRuns = (id: string) => table("scans").find((row) => row.id === id)!.scanner_runs.filter((run: { scanner: string }) => run.scanner === "npm-audit");
const findings = () => table("findings").map((row) => `${row.component} ${row.file_path}${row.bucket === "Resolved" ? " resolved" : ""}`).sort();

describe("npm audit in a repository scan", () => {
  it("reads a report that exits 1, and resolves what a later report leaves out", async () => {
    commit("package-lock.json");
    npm.audits = { ".": report("axios", "lodash") };
    await scan("s1");
    expect(npmRuns("s1")).toMatchObject([{ status: "complete", findings: 2 }]);
    push();
    npm.audits = { ".": [report("lodash"), report("axios", "lodash")] };
    await scan("s2");
    expect(findings()).toEqual(["axios package-lock.json resolved", "lodash package-lock.json"]);
  });

  it.each([["cannot read the lockfile", unreadable, "ENOLOCK"], ["cannot reach the registry", unreachable, "ECONNREFUSED"], ["prints no report", {}, "no report"]])("fails and resolves nothing when npm %s", async (_case, output, reason) => {
    commit("package-lock.json");
    npm.audits = { ".": report("axios") };
    await scan("s1");
    npm.audits = { ".": output };
    await expect(scan("s2")).rejects.toThrow("Scanner coverage was incomplete (npm-audit)");
    expect(npmRuns("s2")).toMatchObject([{ status: "failed", reason: expect.stringContaining(reason) }]);
    expect(table("scans")[1]).toMatchObject({ status: "Failed", scan_complete: false });
    expect(findings()).toEqual(["axios package-lock.json"]);
  });

  it("audits every folder that has a lockfile, and no installed package", async () => {
    commit("web/package-lock.json", "api/npm-shrinkwrap.json", "api/package-lock.json", "web/node_modules/dep/package-lock.json");
    npm.audits = { web: report("axios"), api: report("axios") };
    await scan("s1");
    expect(npm.calls.sort()).toEqual(["api --prefix", "web --prefix"]);
    expect(npmRuns("s1")).toMatchObject([{ status: "complete", findings: 2 }]);
    expect(findings()).toEqual(["axios api/npm-shrinkwrap.json", "axios web/package-lock.json"]);
  });

  it("finishes when a subfolder's lockfile is unreadable, and resolves nothing found there", async () => {
    commit("package-lock.json", "web/package-lock.json");
    npm.audits = { ".": report("lodash"), web: report("axios") };
    await scan("s1");
    push();
    npm.audits = { ".": [report(), report("lodash")], web: unreadable };
    await scan("s2");
    expect(npmRuns("s2")).toMatchObject([{ status: "complete", findings: 0 }, { status: "skipped", reason: expect.stringContaining("web/package-lock.json") }]);
    expect(findings()).toEqual(["axios web/package-lock.json", "lodash package-lock.json resolved"]);
  });

  it("keeps a ticket open before a fix when npm cannot read the finding's lockfile", async () => {
    commit("package-lock.json", "web/package-lock.json");
    npm.audits = { ".": report(), web: unreadable };
    const finding = { id: "f1", project_id: "p1", fingerprint: "npm-audit:stored", external_id: "GHSA-1", title: "axios problem", severity: "High", component: "axios", file_path: "web/package-lock.json", finding_type: "npm-audit", bucket: "In Progress" };
    table("findings").push(finding);
    table("tickets").push({ id: "t1", project_id: "p1", key: "SHO-1", status: "Open", finding_id: "f1", findings: finding });
    await processFixPrJob({ id: "j1", data: { ticketId: "t1", projectId: "p1" } } as never);
    expect(table("tickets")[0]).toMatchObject({ github_pr_error: expect.stringContaining("npm could not read web/package-lock.json") });
    expect(table("tickets")[0]!.status).not.toBe("Done");
    expect(finding.bucket).toBe("In Progress");
  });

  it("fails when the registry cannot be reached for a subfolder", async () => {
    commit("package-lock.json", "web/package-lock.json");
    npm.audits = { ".": report(), web: unreachable };
    await expect(scan("s1")).rejects.toThrow("npm-audit");
  });

  it("skips npm audit without a lockfile", async () => {
    commit("web/package.json");
    await scan("s1");
    expect(npm.calls).toEqual([]);
    expect(npmRuns("s1")).toMatchObject([{ status: "skipped", reason: "No npm lockfile was found." }]);
  });
});
