import { describe, expect, it } from "vitest";
import { buildRemediationHistory, toLedgerEntry, type HistoryFindingRow } from "./remediation-history.js";

function row(overrides: Partial<HistoryFindingRow> = {}): HistoryFindingRow {
  return {
    id: "f1",
    title: "minimist: prototype pollution",
    severity: "Critical",
    service: "api",
    external_id: null,
    cves: "CVE-2021-44906, GHSA-xvch-5gv4-984h",
    bucket: "In Progress",
    first_seen_at: "2026-11-01T00:00:00Z",
    resolved_at: null,
    ticket: null,
    collateral: null,
    ...overrides,
  };
}

const doneTicket = {
  key: "BT-31",
  status: "Done",
  completed_at: "2026-11-04T12:00:00Z",
  github_pr_number: 5,
  github_pr_url: "https://github.com/o/r/pull/5",
};

describe("toLedgerEntry", () => {
  it("treats a Done ticket as remediated by its pull request", () => {
    const entry = toLedgerEntry(row({ ticket: doneTicket }));
    expect(entry).toMatchObject({
      cve: "CVE-2021-44906",
      method: "pull_request",
      remediatedAt: "2026-11-04T12:00:00Z",
      daysToRemediate: 3.5,
      ticketKey: "BT-31",
      prNumber: 5,
    });
  });

  it("leaves a ticket that is not Done open", () => {
    const entry = toLedgerEntry(row({ ticket: { ...doneTicket, status: "In Review", completed_at: null } }));
    expect(entry.method).toBeNull();
    expect(entry.remediatedAt).toBeNull();
    expect(entry.daysToRemediate).toBeNull();
  });

  it("credits a collateral fix to the source pull request", () => {
    const entry = toLedgerEntry(
      row({ bucket: "Resolved", resolved_at: "2026-11-02T00:00:00Z", collateral: { source_pr_number: 9, resolved_at: "2026-11-02T00:00:00Z" } }),
    );
    expect(entry).toMatchObject({ method: "collateral", prNumber: 9, prUrl: null, daysToRemediate: 1 });
  });

  it("counts a finding a rescan no longer detects as remediated", () => {
    const entry = toLedgerEntry(row({ bucket: "Resolved", resolved_at: "2026-11-11T00:00:00Z", cves: null, external_id: "SNYK-1" }));
    expect(entry).toMatchObject({ method: "rescan", daysToRemediate: 10, cve: "SNYK-1" });
  });
});

describe("buildRemediationHistory", () => {
  it("summarises lifetime counts, median and monthly flow", () => {
    const history = buildRemediationHistory(
      [
        row({ id: "a", ticket: doneTicket }),
        row({ id: "b", severity: "High", first_seen_at: "2026-10-15T00:00:00Z", bucket: "Resolved", resolved_at: "2026-11-14T00:00:00Z" }),
        row({ id: "c", severity: "Low", first_seen_at: "2026-12-01T00:00:00Z" }),
      ],
      new Date("2026-12-12T00:00:00Z"),
    );

    expect(history.kpis).toEqual({
      lifetimeCvits: 3,
      remediated: 2,
      open: 1,
      remediationRatePct: 66.7,
      medianDaysToRemediate: 16.8,
      fastestDays: 3.5,
      slowestDays: 30,
    });
    expect(history.monthly).toEqual([
      { month: "2026-10", found: 1, remediated: 0, openAtEnd: 1 },
      { month: "2026-11", found: 1, remediated: 2, openAtEnd: 0 },
      { month: "2026-12", found: 1, remediated: 0, openAtEnd: 1 },
    ]);
    expect(history.bySeverity.find((s) => s.label === "Critical")).toEqual({ label: "Critical", found: 1, remediated: 1 });
    expect(history.ledger.map((e) => e.id)).toEqual(["c", "b", "a"]);
  });

  it("returns empty series for a project with no findings", () => {
    const history = buildRemediationHistory([]);
    expect(history.kpis.lifetimeCvits).toBe(0);
    expect(history.kpis.medianDaysToRemediate).toBeNull();
    expect(history.monthly).toEqual([]);
  });
});
