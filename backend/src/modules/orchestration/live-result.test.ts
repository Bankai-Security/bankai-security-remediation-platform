import type { SupabaseClient } from "@supabase/supabase-js";
import { beforeEach, describe, expect, it } from "vitest";
import { REPLACED } from "../findings/replaced.js";
import type { AppToRun, LiveRun, Problem, ProfiledApp } from "../schrift/index.js";
import { linkResult } from "./live-result.js";

type Row = Record<string, unknown>;
const SHA = "a".repeat(40);
const problem = (fingerprint: string): Problem => ({ fingerprint, rule: "90020", title: "Remote OS Command Injection", severity: "High", confidence: "Medium", cwe: "CWE-78", method: "GET", path: "/ping", input: "host", attack: "a;id", evidence: null, description: "", solution: "", file: "a.js", line: 1, places: 1 });
const run = (fingerprints = ["zap:1"], status: "complete" | "partial" = "complete") => ({
  commitSha: SHA, seconds: 1, apps: [{ root: ".", ecosystem: "node", outcome: "ran", log: "", test: { tool: "zap", version: "2", status, reason: null, problems: fingerprints.map(problem) }, api: null }],
}) as unknown as LiveRun;
const profile = { apps: [{ root: ".", ecosystem: "node", routes: [{ method: "GET", path: "/ping", file: "a.js", line: 1, mounted: true, inputs: [] }] }] as unknown as ProfiledApp[] };
const approved = (services: string[] = []) => [{ root: ".", ecosystem: "node", services, login: null }] as unknown as AppToRun[];
const finding = (id: string, extra: Row = {}): Row => ({
  id, project_id: "x", commit_sha: SHA, fingerprint: `f-${id}`, title: "Command injection", cwe: null, component: null, file_path: "a.js", line_start: 2, external_id: null, bucket: "In Progress", source: "github_ai", source_status: null,
  scanner_provenance: [{ scanner: "semgrep", nativeId: "command-injection", locations: [{ path: "a.js", line: 2 }] }], ...extra,
});

let tables: Record<string, Row[]>;
let broken: string | null;
const supabase = { from: (name: string) => {
  const wanted: Array<[string, unknown]> = [];
  let [first, last] = [0, Infinity], newest = false;
  const query = {
    select: () => query, eq: (column: string, value: unknown) => { wanted.push([column, value]); return query; }, order: (_column: string, { ascending }: { ascending: boolean }) => { newest = !ascending; return query; },
    limit: (count: number) => { last = count - 1; return query; }, range: (from: number, to: number) => { [first, last] = [from, to]; return query; },
    then: (done: (result: unknown) => void) => {
      const hit = tables[name]!.filter((row) => wanted.every(([column, value]) => row[column] === value));
      done(broken === name ? { data: null, error: { message: "down" } } : { data: (newest ? hit.reverse() : hit).slice(first, last + 1), error: null });
    },
  };
  return query;
} } as unknown as SupabaseClient;
const test = { id: "now", projectId: "x", repository: "o/r", commitSha: SHA };
const link = (result = run(), apps = approved()) => linkResult(supabase, test, result, apps, profile);
const matchOf = async (result?: LiveRun) => ((await link(result)).apps[0]!.test!.problems[0] as Problem & { match: { links: Array<{ findingId: string }>; reason: string | null } }).match;
beforeEach(() => { broken = null; tables = { findings: [finding("a")], live_tests: [{ id: "now", project_id: "x", repository: "o/r", status: "running" }] }; });

describe("what a live test's result says about the findings", () => {
  it("links the finding, and changes nothing about the problem or the finding", async () => {
    const before = structuredClone(tables);
    const result = await link();
    expect(result.apps[0]!.test!.problems[0]).toMatchObject({ ...problem("zap:1"), match: { reason: null, links: [{ findingId: "a", confidence: "High" }] } });
    expect(result.apps[0]).not.toHaveProperty("since");
    expect(tables).toEqual(before);
  });

  it("never looks at another project, another commit, or a finding that is resolved or replaced", async () => {
    tables.findings = [finding("b", { project_id: "y" }), finding("c", { commit_sha: "b".repeat(40) }), finding("d", { bucket: "Resolved" }), finding("e", { source_status: REPLACED })];
    expect((await matchOf()).links).toEqual([]);
  });

  it("uses the lines a recorder saw, and keeps only the names of the files", async () => {
    tables.findings = [finding("far", { scanner_provenance: [{ nativeId: "command-injection", locations: [{ path: "lib/run.js", line: 7 }] }] })];
    const traced = run();
    traced.apps[0]!.trace = { status: "complete", reason: null, routes: [{ method: "GET", path: "/ping", code: [{ file: "lib/run.js", lines: [[5, 9]] }] }] };
    const [result] = (await link(traced)).apps;
    expect(result!.test!.problems[0]).toMatchObject({ match: { links: [{ findingId: "far", confidence: "High" }] } });
    expect(result!.trace).toEqual({ status: "complete", reason: null, routes: [{ method: "GET", path: "/ping", files: ["lib/run.js"] }] });
  });

  it("reads all findings of a large scan", async () => {
    tables.findings = [...Array.from({ length: 1_000 }, (_item, index) => finding(`n${index}`, { scanner_provenance: null, file_path: "b.js" })), finding("late")];
    expect((await matchOf()).links.map((item) => item.findingId)).toEqual(["late"]);
  });

  it("keeps the result, and says so, when the findings cannot be loaded", async () => {
    broken = "findings";
    expect(await matchOf()).toEqual({ links: [], reason: expect.stringContaining("could not load") });
  });
});

describe("what changed since the test before", () => {
  const earlier = async (fingerprints: string[], extra: Row = {}, apps = approved()) => { tables.live_tests!.push({ id: "before", project_id: "x", repository: "o/r", status: "done", commit_sha: "b".repeat(40), result: await link(run(fingerprints), apps), ...extra }); };

  it("names new and missing problems", async () => {
    await earlier(["zap:1", "zap:2"]);
    expect((await link(run(["zap:2", "zap:3"]))).apps[0]!.since).toEqual({ test: { comparable: true, added: ["zap:3"], missing: ["zap:1"], same: ["zap:2"], commitSha: "b".repeat(40) } });
  });

  it("does not compare tests with other databases, or with one from before this was saved", async () => {
    await earlier(["zap:1"], {}, approved(["MySQL"]));
    expect((await link()).apps[0]!.since).toMatchObject({ test: { comparable: false, reason: expect.stringContaining("databases") } });
    tables.live_tests!.at(-1)!.result = run();
    expect((await link()).apps[0]!.since).toMatchObject({ test: { comparable: false, reason: "At least one of the two tests did not record how routes are found and the allowed databases and the login." } });
  });

  it("does not use the test of another project or repository", async () => {
    await earlier(["zap:1"], { project_id: "y" });
    await earlier(["zap:1"], { repository: "o/other" });
    expect((await link()).apps[0]).not.toHaveProperty("since");
  });
});
