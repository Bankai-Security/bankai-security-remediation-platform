import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RepositoryScan } from "./types.js";

const { api, SandboxFailedError } = vi.hoisted(() => ({
  api: { create: vi.fn(), list: vi.fn(), connect: vi.fn() },
  SandboxFailedError: class extends Error { constructor(readonly reason: string) { super(reason); } },
}));
vi.mock("railway", () => ({ Sandbox: api, SandboxFailedError }));

const { readResult, sandboxSettings, scanInSandbox, withRefused } = await import("./sandbox.js");
const { scanRepository } = await import("./scan.js");
const { whyNotChecked } = await import("./evidence.js");

const SHA = "a".repeat(40);
const settings = { token: "made-up", environmentId: "scan-env", image: "ghcr.io/acme/scan:1" };
const item = (extra = {}) => ({
  fingerprint: "bandit:1", externalId: "B1", title: "Problem", severity: "High", cvssScore: null, cwe: null, component: null, filePath: "app.py", findingType: "bandit", sourceStatus: null,
  dateFound: null, description: null, fixAvailable: null, sourceUrl: "https://example.test/rule", service: null, environment: null, cves: null, affectedPackages: null, currentVersions: null,
  fixedVersions: null, recommendations: null, commitSha: SHA, source: "github_ai", ...extra,
});
const result = (extra = {}) => ({
  findings: [item()], scanners: [{ scanner: "bandit", version: "1", findings: 1, status: "complete" }], complete: true, filesScanned: 1, files: ["app.py"],
  silencers: { comments: {}, settings: {} }, filesRead: {}, ...extra,
});

let folder: string;
let archive: string;
let output: string;
let machine: Record<string, any>;
beforeEach(async () => {
  vi.clearAllMocks();
  folder = await mkdtemp(join(tmpdir(), "bankai-test-"));
  archive = join(folder, "repo.tar.gz");
  await writeFile(archive, "the code");
  output = JSON.stringify(result());
  machine = {
    id: "box", networkIsolation: "ISOLATED", uploaded: "",
    files: {
      write: vi.fn(async (_path: string, open: () => AsyncIterable<Uint8Array>) => { for await (const part of open()) machine.uploaded += Buffer.from(part).toString(); }),
      stat: vi.fn(async () => ({ size: output.length })), read: vi.fn(async () => output),
    },
    exec: vi.fn(async () => ({ exitCode: 0, stdout: '{"refused":{}}\n', stderr: "", timedOut: false })), destroy: vi.fn(async () => undefined),
  };
  api.create.mockReset().mockResolvedValue(machine);
  api.list.mockReset().mockResolvedValue([]);
});
afterEach(async () => { vi.useRealTimers(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); await rm(folder, { recursive: true }); });

const scan = (extra = {}) => scanInSandbox(settings, { archive, repo: "acme/shop", commitSha: SHA, ...extra });

describe("a scan in a sandbox", () => {
  it("sends only the code to a machine without a private network, and destroys it", async () => {
    expect(await scan()).toMatchObject({ complete: true, findings: [{ fingerprint: "bandit:1" }] });
    const options = api.create.mock.calls[0]![0];
    expect(options).toMatchObject({ image: settings.image, environmentId: "scan-env", authType: "project-token", networkIsolation: "ISOLATED" });
    expect(options).not.toHaveProperty("env");
    expect(machine.uploaded).toBe("the code");
    expect(machine.exec.mock.calls[0][0]).not.toContain("made-up");
    expect(machine.exec.mock.calls[0][1]).not.toHaveProperty("env");
    // Only the guard is started. It limits the network and then starts the scan.
    expect(machine.exec.mock.calls[0][0]).toMatch(/^exec node \S+\/scan-guard\.js 1800 acme\/shop a{40} /);
    expect(machine.destroy).toHaveBeenCalledOnce();
  });

  it.each([
    ["the scan fails", () => machine.exec.mockResolvedValue({ exitCode: 1, stderr: "boom", timedOut: false }), "boom"],
    ["the scan takes too long", () => machine.exec.mockResolvedValue({ exitCode: -1, stderr: "", timedOut: true }), "stopped"],
    ["the guard says nothing about the network", () => machine.exec.mockResolvedValue({ exitCode: 0, stdout: "", stderr: "", timedOut: false }), "no report about the network"],
    ["the code cannot be sent", () => machine.files.write.mockRejectedValue(new Error("no connection")), "no connection"],
    ["the result is too large", () => machine.files.stat.mockResolvedValue({ size: 1e9 }), "too large"],
    ["the machine is on a private network", () => { machine.networkIsolation = "PRIVATE"; }, "not isolated"],
  ])("fails and destroys the machine when %s", async (_name, break_, message) => {
    break_();
    await expect(scan()).rejects.toThrow(message);
    expect(machine.destroy).toHaveBeenCalledOnce();
  });

  it("puts no unexpected name into a command", async () => {
    await expect(scan({ repo: "acme/shop';id;'" })).rejects.toThrow("unexpected name");
    await expect(scan({ commitSha: "main; id" })).rejects.toThrow("unexpected name");
    expect(api.create).not.toHaveBeenCalled();
  });

  it("waits for an image that is not published yet, but not for other errors", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    api.create.mockRejectedValueOnce(new SandboxFailedError("IMAGE_NOT_FOUND"));
    const waiting = scan();
    await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1));
    await vi.advanceTimersByTimeAsync(60_000);
    await waiting;
    expect(api.create).toHaveBeenCalledTimes(2);
    api.create.mockRejectedValueOnce(new Error("over the limit"));
    await expect(scan()).rejects.toThrow("over the limit");
  });

  it("destroys what a stopped backend left behind, and nothing newer", async () => {
    const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
    api.list.mockResolvedValue([{ id: "old", status: "RUNNING", createdAt: minutesAgo(90) }, { id: "busy", status: "RUNNING", createdAt: minutesAgo(5) }]);
    const old = { destroy: vi.fn() };
    api.connect.mockResolvedValue(old);
    await scan();
    expect(api.connect.mock.calls.map(([id]) => id)).toEqual(["old"]);
    expect(old.destroy).toHaveBeenCalledOnce();
  });
});

describe("what a scan was refused", () => {
  const scanned = (extra = {}) => ({ findings: [], filesScanned: 1, files: ["pom.xml", "Dockerfile"], scanners: [{ scanner: "trivy", version: "1", findings: 0, status: "complete", ...extra }], complete: true }) as unknown as RepositoryScan;
  const refusing = (refused: object, extra = {}) => withRefused(scanned(extra), JSON.stringify({ refused }));

  it("is written on the scanner that asked, beside what was already said", () => {
    expect(refusing({ trivy: ["repo.example.com"] }, { reason: "Partly." }).scanners[0]).toMatchObject({ status: "complete", unreached: ["repo.example.com"], reason: "Partly. Bankai's scans may not reach repo.example.com, so what is only there was not checked." });
    expect(refusing({ osv: ["x.example"] }).scanners[0]).not.toHaveProperty("reason");
    expect(() => refusing({ trivy: ["<b>"] })).toThrow("no report");
  });

  it("adds to what the scan itself says a server did not answer", () => {
    const scan = refusing({ trivy: ["repo.example.com"] }, { unreached: ["repo.maven.apache.org"], reason: "Refused." });
    expect(scan.scanners[0]).toMatchObject({ unreached: ["repo.maven.apache.org", "repo.example.com"] });
    expect(whyNotChecked(refusing({}, { unreached: ["repo.maven.apache.org"] }), { findingType: "trivy", filePath: "pom.xml" })).toBe("trivy could not reach repo.maven.apache.org.");
  });

  it("keeps a missing finding from looking fixed, but only where another server matters", () => {
    const missing = (filePath: string | null, findingType = "trivy") => whyNotChecked(refusing({ trivy: ["repo.example.com"] }), { findingType, filePath });
    expect(missing("pom.xml")).toBe("trivy could not reach repo.example.com.");
    expect(missing(null)).toBe("trivy could not reach repo.example.com.");
    expect(missing("Dockerfile")).toBeNull();
    expect(missing("gone/pom.xml")).toBeNull();
    expect(whyNotChecked(refusing({}), { findingType: "trivy", filePath: "pom.xml" })).toBeNull();
  });
});

describe("the result of a sandbox", () => {
  const read = (extra: object) => readResult(JSON.stringify(result(extra)), SHA);

  it("decides itself whether the scan is complete, and keeps only known fields", () => {
    const failed = read({ complete: true, project_id: "other", scanners: [{ scanner: "trivy", version: "1", findings: 0, status: "failed" }] });
    expect(failed.complete).toBe(false);
    expect(failed).not.toHaveProperty("project_id");
  });

  it("refuses another commit's findings, other sources and broken output", () => {
    expect(() => read({ findings: [item({ commitSha: "b".repeat(40) })] })).toThrow("unexpected form");
    expect(() => read({ findings: [item({ source: "csv" })] })).toThrow("unexpected form");
    expect(() => read({ scanners: [] })).toThrow("unexpected form");
    expect(() => readResult("{", SHA)).toThrow("could not be read");
  });

  it("drops a link that is not a web address", () => {
    expect(read({ findings: [item({ sourceUrl: "javascript:alert(1)" })] }).findings[0]!.sourceUrl).toBeNull();
  });
});

describe("choosing where a scan runs", () => {
  const env = { SCAN_SANDBOX_TOKEN: "t", SCAN_SANDBOX_ENVIRONMENT_ID: "e", SCAN_SANDBOX_IMAGE: "ghcr.io/acme/scan" };

  it("uses the backend's own commit as the image's tag", () => {
    expect(sandboxSettings({})).toBeNull();
    expect(sandboxSettings({ ...env, RAILWAY_GIT_COMMIT_SHA: SHA })?.image).toBe(`ghcr.io/acme/scan:${SHA}`);
    expect(sandboxSettings({ ...env, SCAN_SANDBOX_IMAGE: "ghcr.io/acme/scan:2" })?.image).toBe("ghcr.io/acme/scan:2");
    expect(() => sandboxSettings(env)).toThrow("needs a tag");
  });

  it("refuses half a configuration and the backend's own environment", () => {
    expect(() => sandboxSettings({ SCAN_SANDBOX_TOKEN: "t" })).toThrow("together");
    expect(() => sandboxSettings({ ...env, RAILWAY_ENVIRONMENT_ID: "e" })).toThrow("own environment");
  });

  it("never scans in the backend when the sandbox fails", async () => {
    vi.stubGlobal("fetch", async () => new Response("the code"));
    for (const [name, value] of Object.entries({ ...env, RAILWAY_GIT_COMMIT_SHA: SHA })) vi.stubEnv(name, value);
    api.create.mockRejectedValue(new Error("no sandbox today"));
    await expect(scanRepository({ repo: "acme/shop", token: "gh" } as never, SHA)).rejects.toThrow("no sandbox today");
  });
});
