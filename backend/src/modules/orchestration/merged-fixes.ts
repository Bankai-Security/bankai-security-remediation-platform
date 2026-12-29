// After a scan of the default branch: is each merged fix confirmed? A ticket stays In Review from the merge until this scan
// proves that its finding is gone. When it cannot, the ticket says why.
import type { SupabaseClient } from "@supabase/supabase-js";
import { logger } from "../../lib/logger.js";
import { commitContains, getPullRequest, type GithubCredentials } from "../integrations/github/github.js";
import type { JiraCredentials } from "../integrations/jira/jira.js";
import { isScannerFinding } from "../schrift/index.js";
import { closeTicketsForResolvedFindings } from "../tickets/lifecycle.js";
import type { AbsenceVerdict, StoredFinding } from "./absent-findings.js";

export interface MergedFixInput {
  supabase: SupabaseClient;
  projectId: string;
  creds: GithubCredentials;
  jira: JiraCredentials | null;
  branch: string;
  commitSha: string;
  /** The project's findings as they were before this scan. */
  stored: StoredFinding[];
  reportedFingerprints: Set<string>;
  verdicts: Map<string, AbsenceVerdict>;
}

const BY_HAND = "Check the code, then mark the ticket Done yourself.";

/** Why the scan does not confirm the fix, "resolved" when an earlier one did, or null when this scan says nothing about it. */
export function unconfirmedReason(finding: StoredFinding, input: Pick<MergedFixInput, "branch" | "reportedFingerprints" | "verdicts">): string | null {
  if (input.reportedFingerprints.has(finding.fingerprint)) return `The fix was merged, but a scan of ${input.branch} still finds this problem.`;
  if (finding.bucket === "Resolved") return "resolved";
  if (finding.source !== "github_ai" || !isScannerFinding({ findingType: finding.finding_type })) return `The fix was merged, but Bankai's scans cannot check this finding. ${BY_HAND}`;
  const verdict = input.verdicts.get(finding.id);
  return verdict && !verdict.gone ? `The fix was merged, but Bankai could not confirm it. ${verdict.reason} ${BY_HAND}` : null;
}

/** Runs after the scan's own results are saved. It never fails the scan. */
export async function reviewMergedFixes(input: MergedFixInput): Promise<void> {
  const { supabase, projectId, creds, commitSha } = input;
  const { data, error } = await supabase.from("tickets").select("id, finding_id, github_pr_number, github_pr_error")
    .eq("project_id", projectId).eq("github_pr_state", "merged").neq("status", "Done");
  if (error) {
    logger.error({ err: error, projectId }, "Could not load the tickets whose fix was merged");
    return;
  }
  const findings = new Map(input.stored.map((row) => [row.id, row]));
  const resolved: string[] = [];
  for (const ticket of data ?? []) {
    const finding = findings.get(ticket.finding_id as string);
    const reason = finding && unconfirmedReason(finding, input);
    if (reason === "resolved") resolved.push(finding!.id);
    if (!reason || reason === "resolved" || reason === ticket.github_pr_error || ticket.github_pr_number == null) continue;
    try {
      // The scan may have started before the merge. It then says nothing about the fix.
      const mergeSha = (await getPullRequest(creds, ticket.github_pr_number as number))?.mergeCommitSha;
      if (!mergeSha || !await commitContains(creds, mergeSha, commitSha)) continue;
      const { error: noteError } = await supabase.from("tickets").update({ github_pr_error: reason })
        .eq("id", ticket.id).eq("project_id", projectId).eq("github_pr_state", "merged").neq("status", "Done");
      if (noteError) throw noteError;
    } catch (err) {
      logger.warn({ err, projectId, ticketId: ticket.id }, "Could not note why a merged fix is not confirmed");
    }
  }
  await closeTicketsForResolvedFindings(supabase, { projectId, resolvedFindingIds: resolved, jira: input.jira });
}
