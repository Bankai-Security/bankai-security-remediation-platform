import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RepositoryScan, ScannerRun } from "../schrift/index.js";
import type { StoredFinding } from "./absent-findings.js";

const { scanRepository } = vi.hoisted(() => ({ scanRepository: vi.fn() }));
vi.mock("../schrift/index.js", async (original) => ({ ...await original<object>(), scanRepository }));
const { judgeAbsentFindings } = await import("./absent-findings.js");

const [OLD, NEW] = ["a".repeat(40), "b".repeat(40)];
const run = (extra: Partial<ScannerRun> = {}): ScannerRun => ({ scanner: "bandit", version: "1.9.4", rules: "built in", repeatable: true, findings: 0, status: "complete", ...extra });
const issue = (filePath = "app.py", extra = {}) => ({ fingerprint: `bandit:${filePath}`, findingType: "bandit", externalId: "B602", component: null, filePath, cves: null, ...extra });
const scanOf = (extra: Partial<RepositoryScan> = {}) => ({ findings: [], scanners: [run()], complete: true, filesScanned: 2, files: ["app.py", "other.py"], filesRead: { bandit: ["app.py", "other.py"] }, silencers: { comments: {}, settings: {} }, ...extra }) as RepositoryScan;
const silenced = (comments: number, settings?: string) => ({ comments: { bandit: { "app.py": comments } }, settings: settings ? { bandit: settings } : {} });
const row = (extra: Partial<StoredFinding> = {}): StoredFinding => ({
  id: "f1", fingerprint: "bandit:app.py", severity: "High", cvss_score: null, bucket: "In Progress", file_path: "app.py", external_id: "B602", component: null, finding_type: "bandit", cves: null,
  first_seen_at: "2026-01-01", last_seen_at: "2026-02-01", source: "github_ai", commit_sha: OLD, scan_id: "s1", rationale: null, scanner_provenance: null, ...extra,
});

let earlier: ScannerRun[];
beforeEach(() => { vi.clearAllMocks(); earlier = [run()]; scanRepository.mockResolvedValue(scanOf({ findings: [issue()] as never })); });

async function judge(scan: Partial<RepositoryScan> = {}, finding = row(), known: StoredFinding[] = [finding]) {
  const supabase = { from: () => ({ select: () => ({ in: async () => ({ data: [{ id: "s1", scanner_runs: earlier }], error: null }) }) }) } as never;
  return (await judgeAbsentFindings({ supabase, creds: { repo: "o/r", token: "t" }, scan: scanOf(scan), commitSha: NEW, absent: [finding], known })).get(finding.id)!;
}
const reason = (verdict: Awaited<ReturnType<typeof judge>>) => verdict.gone ? "gone" : verdict.reason;

describe("a finding missing from a scan", () => {
  it("is gone when the same tools read the file, without another scan", async () => {
    expect(await judge()).toEqual({ gone: true });
    expect(scanRepository).not.toHaveBeenCalled();
  });

  it.each([
    ["the file was not read", { filesRead: { bandit: ["other.py"] } }, "did not read the file"],
    ["the scanner failed", { scanners: [run({ status: "failed" })] }, "did not finish"],
    ["the scanner was skipped although the file exists", { scanners: [run({ status: "skipped" })], filesRead: {} }, "did not run"],
    ["it moved to another file", { findings: [issue("other.py")] }, "now appears in other.py"],
    ["it moved with the deleted file", { files: ["new.py"], filesRead: { bandit: ["new.py"] }, findings: [issue("new.py")] }, "now appears in new.py"],
    ["another record of it is still reported", { findings: [issue("app.py", { fingerprint: "bandit:other-id" })] }, "another record"],
  ])("stays open when %s", async (_case, scan, why) => {
    expect(reason(await judge(scan as never))).toContain(why);
    expect(scanRepository).not.toHaveBeenCalled();
  });

  it("stays open in later scans after it moved, but not because of older findings of the same rule", async () => {
    const other = (first_seen_at: string) => row({ id: "f2", fingerprint: "bandit:other.py", file_path: "other.py", first_seen_at });
    const scan = { findings: [issue("other.py")] } as never;
    expect(reason(await judge(scan, row(), [row(), other("2026-03-01")]))).toContain("may have moved");
    expect(await judge(scan, row(), [row(), other("2026-01-01")])).toEqual({ gone: true });
  });

  it("is gone when its file was deleted, also when that left the scanner nothing to read", async () => {
    expect(await judge({ files: ["other.py"], filesRead: { bandit: ["other.py"] } })).toEqual({ gone: true });
    scanRepository.mockResolvedValue(scanOf({ findings: [issue()] as never, silencers: silenced(0, "x") }));
    expect(await judge({ files: ["README.md"], filesRead: {}, scanners: [run({ status: "skipped", version: "not-run" })] })).toEqual({ gone: true });
    expect(scanRepository).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["version", { version: "1.9.3" }], ["rules", { rules: "older" }], ["advisories", { advisories: "older" }], ["ignore settings", { settings: "older" }], ["exact tools, which are unknown", { repeatable: false }],
  ])("is checked in its last commit when the scan used other %s", async (_case, change) => {
    earlier = [run(change)];
    expect(await judge()).toEqual({ gone: true });
    expect(scanRepository).toHaveBeenCalledWith({ repo: "o/r", token: "t" }, OLD);
  });

  it("stays open when today's scanner misses it in the old commit too, and does not scan that commit twice", async () => {
    earlier = [];
    scanRepository.mockResolvedValue(scanOf());
    const verdict = await judge();
    expect(reason(verdict)).toContain("the scanner changed and not the code");
    const again = await judge({}, row({ scanner_provenance: [(verdict as { lastSeen: unknown }).lastSeen] }));
    expect(reason(again)).toBe(reason(verdict));
    expect(scanRepository).toHaveBeenCalledTimes(1);
    await judge({ scanners: [run({ version: "2.0.0" })] }, row({ scanner_provenance: [(verdict as { lastSeen: unknown }).lastSeen] }));
    expect(scanRepository).toHaveBeenCalledTimes(2);
  });

  it("stays open when a comment or a setting now hides it", async () => {
    expect(reason(await judge({ silencers: silenced(1) }))).toContain("tells bandit to ignore code");
    expect(reason(await judge({ scanners: [run({ settings: "x" })], silencers: silenced(0, "x") }))).toContain("changed what bandit ignores");
    scanRepository.mockResolvedValue(scanOf({ findings: [issue()] as never, silencers: silenced(1) }));
    expect(await judge({ silencers: silenced(1) })).toEqual({ gone: true });
  });

  it.each([
    ["cannot be fetched", () => scanRepository.mockRejectedValue(new Error("404"))],
    ["cannot be scanned", () => scanRepository.mockResolvedValue(scanOf({ scanners: [run({ status: "failed" })] }))],
  ])("stays open when the old commit %s", async (_case, arrange) => {
    earlier = [];
    arrange();
    expect(await judge()).toEqual({ gone: false, reason: "Bankai could not scan the commit it was last seen in again." });
  });

  it("stays open when its commit is unknown or is the one just scanned", async () => {
    expect(reason(await judge({}, row({ commit_sha: null })))).toContain("does not know which commit");
    expect(reason(await judge({}, row({ commit_sha: NEW })))).toContain("the code did not change");
  });

  it("scans each old commit once and only a few per scan", async () => {
    earlier = [];
    const rows = [0, 0, 1, 2, 3].map((commit, index) => row({ id: `f${index}`, commit_sha: `${commit}`.repeat(40) }));
    const verdicts = await judgeAbsentFindings({ supabase: { from: () => ({ select: () => ({ in: async () => ({ data: [], error: null }) }) }) } as never, creds: { repo: "o/r", token: "t" }, scan: scanOf(), commitSha: NEW, absent: rows, known: rows });
    expect(scanRepository).toHaveBeenCalledTimes(3);
    expect(rows.map((item) => verdicts.get(item.id)!.gone)).toEqual([true, true, true, true, false]);
  });
});

describe("a finding of a Semgrep rule that Bankai no longer runs", () => {
  const OLD_RULE = "python.lang.security.audit.eval-detected.eval-detected";
  const semgrep = run({ scanner: "semgrep", rules: "new" });
  const files = { scanners: [semgrep], filesRead: { semgrep: ["app.py"] } };
  const newer = (lineStart = 9, externalId = "gitlab.python_eval_rule-eval", filePath = "app.py") => ({ fingerprint: `semgrep:${externalId}`, findingType: "semgrep", externalId, component: null, filePath, lineStart, cves: null });
  const old = (extra: Partial<StoredFinding> = {}) => row({ finding_type: "semgrep", fingerprint: "semgrep:old", external_id: OLD_RULE, line_start: 9, commit_sha: NEW, ...extra });
  const lines = (count: number, ...at: number[]) => [{ scanner: "semgrep", locations: at.map((line) => ({ path: "app.py", line })), locationCount: count }];
  const judgeIn = (found: object[], finding = old()) => judge({ ...files, findings: found as never }, finding);

  it("is replaced when a rule of today reports the same weakness on the same line", async () => {
    expect(await judgeIn([newer()])).toEqual({ gone: false, reason: "A newer rule now checks for the same problem: gitlab.python_eval_rule-eval.", replacedBy: ["gitlab.python_eval_rule-eval"] });
    expect(await judgeIn([newer(9), newer(20)], old({ scanner_provenance: lines(2, 9, 20) }))).toMatchObject({ replacedBy: ["gitlab.python_eval_rule-eval"] });
    expect(scanRepository).not.toHaveBeenCalled();
  });

  it.each([
    ["another line", [newer(10)], old()],
    ["another weakness on that line", [newer(9, "gitlab.python_flask_rule-app-debug")], old()],
    ["another file", [newer(9, "gitlab.python_eval_rule-eval", "other.py")], old()],
    ["only one of its lines", [newer(9)], old({ scanner_provenance: lines(2, 9, 20) })],
    ["the lines Bankai kept, when it did not keep all", [newer(9)], old({ scanner_provenance: lines(120, 9) })],
    ["a rule whose meaning is not known", [newer(9)], old({ external_id: "ruby.lang.security.no-eval.ruby-eval" })],
    ["a line that is not known", [newer(9)], old({ line_start: null })],
  ])("stays open when they report %s", async (_case, found, finding) => {
    const verdict = await judgeIn(found, finding);
    expect(verdict.gone).toBe(false);
    expect(verdict).not.toHaveProperty("replacedBy");
  });

  it("is looked up in the commit it was last seen in, because lines move, and only once when nothing replaces it", async () => {
    scanRepository.mockResolvedValue(scanOf({ ...files, findings: [newer(9)] as never }));
    expect(await judgeIn([newer(30)], old({ commit_sha: OLD }))).toMatchObject({ replacedBy: ["gitlab.python_eval_rule-eval"] });
    scanRepository.mockClear().mockResolvedValue(scanOf(files));
    const verdict = await judgeIn([], old({ commit_sha: OLD }));
    expect(verdict).toMatchObject({ gone: false, lastSeen: { reported: false } });
    await judgeIn([], old({ commit_sha: OLD, scanner_provenance: [(verdict as { lastSeen: unknown }).lastSeen] }));
    expect(scanRepository).toHaveBeenCalledTimes(1);
  });
});
