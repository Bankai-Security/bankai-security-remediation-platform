import { logger } from "../../../lib/logger.js";
import { supabaseAdmin } from "../../../lib/supabase.js";
import { compareCommits, type GithubCredentials } from "../../integrations/github/github.js";
import type { FindingRevalidationIdentity } from "../baseline/finding-revalidation.js";
import { recheckFinding, type ChangedFile, type FindingRecheck, type FixScan } from "./finding-recheck.js";

/** GitHub lists at most this many files in a comparison and does not say when it left some out. */
const MAX_COMPARED_FILES = 300;

interface FindingRow {
  id: string; fingerprint: string; external_id: string | null; title: string; component: string | null; affected_packages: string | null;
  file_path: string | null; finding_type: string | null; description: string | null; cves: string | null;
}

/**
 * Checks a fix's pull request scan for the finding its ticket is about, and stores the answer with the CI run of that
 * exact commit. Returns null when the pull request belongs to no ticket or the check itself broke: the ticket then
 * keeps saying "untested". Never throws, so it cannot fail a scan that worked.
 */
export async function recordFindingRecheck(input: {
  projectId: string;
  pullRequestNumber: number;
  baseSha: string | null;
  headSha: string;
  creds: GithubCredentials;
  scan: FixScan;
  absenceIsEvidence: (finding: FindingRevalidationIdentity) => boolean;
}): Promise<FindingRecheck | null> {
  const { projectId, pullRequestNumber, headSha } = input;
  try {
    const { data: ticket, error } = await supabaseAdmin.from("tickets")
      .select("id, findings ( id, fingerprint, external_id, title, component, affected_packages, file_path, finding_type, description, cves )")
      .eq("project_id", projectId).eq("github_pr_number", pullRequestNumber).maybeSingle();
    if (error) throw error;
    const row = (Array.isArray(ticket?.findings) ? ticket.findings[0] : ticket?.findings) as FindingRow | null | undefined;
    if (!ticket || !row) return null;

    const finding: FindingRevalidationIdentity = {
      fingerprint: row.fingerprint, externalId: row.external_id, title: row.title, component: row.component, affectedPackages: row.affected_packages,
      filePath: row.file_path, findingType: row.finding_type, description: row.description, cves: row.cves,
    };
    const recheck = recheckFinding({ finding, scan: input.scan, changes: await changedFiles(input), absenceIsEvidence: input.absenceIsEvidence(finding) });

    // Only Jenkins runs have a row here. Without one the answer is shown on the pull request alone.
    const { error: saveError } = await supabaseAdmin.from("pipeline_runs")
      .update({ vulnerability_recheck: { ...recheck, commitSha: headSha, findingId: row.id } })
      .eq("project_id", projectId).eq("ticket_id", ticket.id).eq("commit_sha", headSha);
    if (saveError) logger.error({ err: saveError, projectId, ticketId: ticket.id, headSha }, "Could not save the vulnerability re-check");
    logger.info({ projectId, ticketId: ticket.id, headSha, status: recheck.status, reason: recheck.reason }, "Re-checked the finding on the fixed commit");
    return recheck;
  } catch (err) {
    logger.error({ err, projectId, pullRequestNumber, headSha }, "Could not re-check the finding on the fixed commit");
    return null;
  }
}

async function changedFiles(input: { creds: GithubCredentials; baseSha: string | null; headSha: string }): Promise<ChangedFile[] | null> {
  if (!input.baseSha) return null;
  try {
    const files = await compareCommits(input.creds, input.baseSha, input.headSha);
    return files.length < MAX_COMPARED_FILES ? files : null;
  } catch (err) {
    logger.warn({ err, headSha: input.headSha }, "Could not compare the fixed commit with its base");
    return null;
  }
}
