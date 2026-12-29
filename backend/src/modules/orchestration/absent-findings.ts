// Decides which findings missing from a scan are really gone. Used by the full scan and before a fix starts.
import type { SupabaseClient } from "@supabase/supabase-js";
import { logger } from "../../lib/logger.js";
import { canonicalPath, sameFindingIdentity, type ExistingFinding, type NormalizedFinding } from "../findings/csv-ingest.js";
import type { GithubCredentials } from "../integrations/github/github.js";
import { fileEvidence, sameTools, scannerName, scanRepository, toolsUsed, whyNotChecked, whyNotFixed, type FileEvidence, type RepositoryScan, type ScannerRun } from "../schrift/index.js";

export const STORED_FINDING_COLUMNS = "id, fingerprint, severity, cvss_score, bucket, file_path, external_id, component, finding_type, cves, first_seen_at, last_seen_at, source, commit_sha, scan_id, rationale, scanner_provenance";

export interface StoredFinding {
  id: string;
  fingerprint: string;
  severity: ExistingFinding["severity"];
  cvss_score: number | null;
  bucket: ExistingFinding["bucket"];
  file_path: string | null;
  external_id: string | null;
  component: string | null;
  finding_type: string | null;
  cves: string | null;
  first_seen_at?: string | null;
  last_seen_at: string | null;
  source: string | null;
  commit_sha: string | null;
  scan_id: string | null;
  rationale: string | null;
  scanner_provenance: unknown[] | null;
}

export type AbsenceVerdict = { gone: true } | { gone: false; reason: string; lastSeen?: LastSeenCheck };

/** Kept in `scanner_provenance` until the finding is seen again, so that its old commit is not scanned after every push. */
interface LastSeenCheck extends FileEvidence { kind: "last-seen-check"; commitSha: string }

/** Findings are usually last seen in the previous scan. More commits than this wait for the next scan. */
const MAX_OLD_COMMITS = 3;

export function toExisting(row: StoredFinding): ExistingFinding {
  return {
    fingerprint: row.fingerprint, severity: row.severity, cvssScore: row.cvss_score, bucket: row.bucket, filePath: row.file_path,
    externalId: row.external_id, component: row.component, findingType: row.finding_type, cves: row.cves, lastSeenAt: row.last_seen_at,
  };
}

const reports = (scan: RepositoryScan, row: StoredFinding) => scan.findings.some((found) => found.fingerprint === row.fingerprint || sameFindingIdentity(toExisting(row), found));
const lower = (value: string | null | undefined) => value?.trim().toLowerCase() ?? "";

/** Another file where the same rule started to match after this finding was last seen: the problem may have moved there. */
function movedTo(row: StoredFinding, found: NormalizedFinding[], known: StoredFinding[]): string | null {
  const path = canonicalPath(row.file_path);
  if (!row.external_id || !path) return null;
  for (const item of found) {
    const itemPath = canonicalPath(item.filePath);
    if (!itemPath || itemPath === path || scannerName(item) !== scannerName({ findingType: row.finding_type })
      || lower(item.externalId) !== lower(row.external_id) || lower(item.component) !== lower(row.component)) continue;
    const earlier = known.find((other) => other.fingerprint === item.fingerprint);
    const isNew = !earlier || earlier.bucket === "Resolved" || Date.parse(earlier.first_seen_at ?? "") > Date.parse(row.last_seen_at ?? "");
    if (isNew) return item.filePath;
  }
  return null;
}

/**
 * Judges each finding that `scan` does not report. "Gone" needs proof: the scanner looked at the file, the problem did not
 * move, and the same tools do report it in the commit where it was last seen. When the tools changed since then, that
 * commit is scanned again with today's.
 */
export async function judgeAbsentFindings(input: {
  supabase: SupabaseClient;
  creds: GithubCredentials;
  scan: RepositoryScan;
  commitSha: string;
  /** The findings to judge. */
  absent: StoredFinding[];
  /** Every finding of the project. */
  known: StoredFinding[];
}): Promise<Map<string, AbsenceVerdict>> {
  const { supabase, creds, scan, commitSha, absent, known } = input;
  const verdicts = new Map<string, AbsenceVerdict>();
  const earlierRuns = await loadScannerRuns(supabase, absent);
  const oldScans = new Map<string, Promise<RepositoryScan | null>>();
  const scanAgain = (sha: string) => {
    const started = oldScans.get(sha) ?? scanRepository(creds, sha).catch((err: unknown) => {
      logger.warn({ err, commitSha: sha }, "Could not scan the commit a finding was last seen in");
      return null;
    });
    oldScans.set(sha, started);
    return started;
  };

  const judge = async (row: StoredFinding): Promise<AbsenceVerdict> => {
    const no = (reason: string, lastSeen?: LastSeenCheck): AbsenceVerdict => ({ gone: false, reason, ...(lastSeen ? { lastSeen } : {}) });
    const finding = { findingType: row.finding_type, component: row.component, filePath: row.file_path ? canonicalPath(row.file_path) : null };
    const scanner = scannerName(finding);
    const notChecked = whyNotChecked(scan, finding);
    if (notChecked) return no(notChecked);
    if (reports(scan, row)) return no("The scan still reports it under another record.");
    const moved = movedTo(row, scan.findings, known);
    if (moved) return no(`The same problem now appears in ${moved}, so it may have moved there.`);
    const lastCommit = row.commit_sha;
    if (!lastCommit) return no("Bankai does not know which commit it was last seen in.");
    if (lastCommit === commitSha) return no(`${scanner} reported it in this same commit before, so the code did not change.`);

    const now = fileEvidence(scan, finding, false);
    if (now.comments === 0 && sameTools(earlierRuns.get(row.scan_id ?? "") ?? [], scan.scanners, scanner)) return { gone: true };

    const stored = row.scanner_provenance?.find((item): item is LastSeenCheck => (item as LastSeenCheck | null)?.kind === "last-seen-check");
    if (stored && stored.commitSha === lastCommit && stored.tools === now.tools) {
      const reason = whyNotFixed(stored, now, scanner);
      if (reason) return no(reason, stored);
    }

    if (!oldScans.has(lastCommit) && oldScans.size >= MAX_OLD_COMMITS) return no("The commit it was last seen in has not been scanned again yet.");
    const old = await scanAgain(lastCommit);
    const oldRuns = old?.scanners.filter((run) => scannerName({ findingType: run.scanner }) === scanner) ?? [];
    if (!old || !oldRuns.some((run) => run.status === "complete") || oldRuns.some((run) => run.status === "failed")) {
      return no("Bankai could not scan the commit it was last seen in again.");
    }
    const before = fileEvidence(old, finding, reports(old, row));
    // Nothing is left for this scanner to read, so it did not run now and its version cannot be compared.
    if (now.tools && toolsUsed(old, scanner) !== now.tools) return no(`${scanner} changed between the two scans.`);
    const reason = whyNotFixed(before, now, scanner);
    return reason ? no(reason, { kind: "last-seen-check", commitSha: lastCommit, ...before }) : { gone: true };
  };

  // One at a time: a scan is heavy, and findings of the same commit share one.
  for (const row of absent) verdicts.set(row.id, await judge(row));
  return verdicts;
}

async function loadScannerRuns(supabase: SupabaseClient, rows: StoredFinding[]): Promise<Map<string, ScannerRun[]>> {
  const ids = [...new Set(rows.map((row) => row.scan_id).filter((id): id is string => Boolean(id)))];
  if (!ids.length) return new Map();
  const { data, error } = await supabase.from("scans").select("id, scanner_runs").in("id", ids);
  // Without them the old commit is scanned again, which is slower but just as sure.
  if (error) logger.warn({ err: error }, "Could not load the scans in which findings were last seen");
  return new Map((data ?? []).map((scan) => [scan.id as string, (scan.scanner_runs ?? []) as ScannerRun[]]));
}

const UPDATES_AT_ONCE = 10;

/** Says on each finding why it stays open. Its bucket does not change. */
export async function noteUnverifiedFindings(supabase: SupabaseClient, projectId: string, rows: StoredFinding[], verdicts: Map<string, AbsenceVerdict>): Promise<void> {
  const updates = rows.flatMap((row) => {
    const verdict = verdicts.get(row.id);
    if (!verdict || verdict.gone) return [];
    const rationale = `Not reported by the latest scan, but Bankai couldn't verify that it is fixed. ${verdict.reason}`;
    if (rationale === row.rationale) return [];
    const kept = (row.scanner_provenance ?? []).filter((item) => (item as { kind?: string } | null)?.kind !== "last-seen-check");
    return [{ id: row.id, change: { rationale, ...(verdict.lastSeen ? { scanner_provenance: [...kept, verdict.lastSeen] } : {}) } }];
  });
  for (let start = 0; start < updates.length; start += UPDATES_AT_ONCE) {
    const results = await Promise.all(updates.slice(start, start + UPDATES_AT_ONCE).map(({ id, change }) => supabase.from("findings").update(change).eq("id", id).eq("project_id", projectId)));
    const failed = results.find((result) => result.error);
    if (failed) logger.error({ err: failed.error, projectId }, "Could not note why a finding stays open");
  }
}
