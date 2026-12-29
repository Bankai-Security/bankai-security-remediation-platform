import { logger } from "../../lib/logger.js";
import { enqueueFixPrResume, FIX_PR_QUEUE_NAME } from "../../lib/queue.js";
import { supabaseAdmin } from "../../lib/supabase.js";
import { buildBranchName, createBranch, GithubApiError, type GithubCredentials } from "../integrations/github/github.js";
import { addBranchComment, type JiraCredentials, transitionIssue } from "../integrations/jira/jira.js";

// Best-effort, same contract as Jira issue creation: a remediation branch is
// a convenience, not something that should fail ticket creation/sync if
// GitHub is unreachable or misconfigured. Returns the columns to fold into
// the caller's own `tickets` update — never throws. On success, also posts a
// best-effort comment on the linked Jira issue so the branch is visible from
// Jira itself, not just Bankai.
export async function attemptBranchCreation(
  github: { creds: GithubCredentials; defaultBranch: string } | null,
  jiraCreds: JiraCredentials | null,
  issueKey: string | null,
  fingerprint: string,
  cwe: string | null,
  filePath: string | null,
  ticketId: string,
  projectId: string,
  ticketKey: string,
): Promise<
  | {
      github_branch_name: string;
      github_branch_url: string;
      github_branch_error: null;
      github_pr_error: null;
      status: "In Progress";
    }
  | { github_branch_name: null; github_branch_url: null; github_branch_error: string }
  | null
> {
  if (!github) return null;
  try {
    const name = buildBranchName(fingerprint, cwe, filePath, { projectId, ticketKey });
    const branch = await createBranch(github.creds, { baseBranch: github.defaultBranch, branchName: name });

    // Jira is optional: a GitHub-only project has no issue to comment on or
    // transition. Same best-effort pattern as the rest of this module.
    if (jiraCreds && issueKey) {
      const comment = await addBranchComment(jiraCreds, issueKey, branch);
      if (!comment.ok) {
        logger.error(
          { ticketId, issueKey, status: comment.status, message: comment.message },
          "Could not post the remediation branch link as a Jira comment",
        );
      }
      void transitionIssue(jiraCreds, issueKey, "In Progress");
    }

    return {
      github_branch_name: branch.name,
      github_branch_url: branch.url,
      github_branch_error: null,
      github_pr_error: null,
      status: "In Progress",
    };
  } catch (err) {
    const message = err instanceof GithubApiError ? err.message : "Could not create a remediation branch.";
    logger.error({ err, ticketId }, "GitHub branch creation failed");
    return { github_branch_name: null, github_branch_url: null, github_branch_error: message };
  }
}

// Best-effort enqueue of the fix-pr job whenever a ticket needs automated
// remediation. Uses a fresh BullMQ id each time so a stale completed/failed
// `fix-pr-${ticketId}` job cannot silently suppress a new assignment/retry.
export async function maybeEnqueueFixPrJob(
  ticketId: string,
  projectId: string,
  findingSource?: "csv" | "github_ai" | "jira_import" | null,
  requestId?: string,
): Promise<boolean> {
  try {
    const job = await enqueueFixPrResume({ ticketId, projectId, requestId });
    const { error: statusError } = await supabaseAdmin
      .from("tickets")
      .update({ status: "In Progress", github_pr_error: null })
      .eq("id", ticketId)
      .eq("project_id", projectId);
    if (statusError) {
      logger.error({ err: statusError, ticketId, projectId }, "Could not mark an enqueued remediation ticket In Progress");
    }
    logger.info(
      { ticketId, projectId, findingSource: findingSource ?? null, queue: FIX_PR_QUEUE_NAME, jobId: job.id ?? null },
      "Enqueued fix-pr job",
    );
    return true;
  } catch (err) {
    logger.error({ err, ticketId, projectId, queue: FIX_PR_QUEUE_NAME }, "Could not enqueue the fix-pr job");
    const { error: persistError } = await supabaseAdmin
      .from("tickets")
      .update({
        github_pr_error: "Could not enqueue the automated remediation job. Check the Bankai worker and Redis.",
      })
      .eq("id", ticketId);
    if (persistError) {
      logger.error({ err: persistError, ticketId, projectId }, "Could not persist fix-pr enqueue failure on the ticket");
    }
    return false;
  }
}
