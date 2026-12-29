import type { Severity, TicketStatus } from "../findings/finding-types.js";

export interface TicketRow {
  id: string;
  key: string;
  title: string;
  service: string | null;
  severity: Severity;
  status: TicketStatus;
  due_date: string | null;
  finding_id: string;
  created_at: string;
  jira_issue_key: string | null;
  jira_issue_url: string | null;
  jira_sync_error: string | null;
  github_branch_name: string | null;
  github_branch_url: string | null;
  github_branch_error: string | null;
  github_pr_number: number | null;
  github_pr_url: string | null;
  github_pr_state: string | null;
  github_fix_commit_sha?: string | null;
  github_pr_error: string | null;
  github_pr_low_confidence?: boolean;
  ci_status?: string | null;
  ci_run_url?: string | null;
  ci_error?: string | null;
  cd_status?: string | null;
  cd_verification_status?: string | null;
  cd_verification_environment?: string | null;
  cd_verification_error?: string | null;
  cd_run_url?: string | null;
  cd_error?: string | null;
  cd_target_url?: string | null;
  auto_fix_status?: string | null;
  auto_fix_stage?: string | null;
  auto_fix_setup_pr_url?: string | null;
  auto_fix_message?: string | null;
  source?: "csv" | "github_ai" | "jira_import";
  // Only present when selected via SELECT_TICKET's join — absent on rows
  // returned directly from the create_project_ticket* RPCs.
  findings?: TicketFinding | TicketFinding[] | null;
}

interface TicketFinding { external_id: string | null; bucket?: string | null }

/** A merge is not proof. "confirmed": a scan of the default branch no longer finds it. "closed": a person closed it without that. */
export type MergedFix = "waiting" | "unconfirmed" | "confirmed" | "closed";

function mergedFix(row: TicketRow, finding: TicketFinding | null | undefined): MergedFix | null {
  if (row.github_pr_state !== "merged") return null;
  if (row.status === "Done") return finding?.bucket === "Resolved" ? "confirmed" : "closed";
  return row.github_pr_error ? "unconfirmed" : "waiting";
}

export function toPublicTicket(row: TicketRow) {
  const overdue = row.status !== "Done" && !!row.due_date && new Date(`${row.due_date}T00:00:00Z`) < new Date();
  const findingRel = Array.isArray(row.findings) ? row.findings[0] : row.findings;
  return {
    id: row.id,
    key: row.key,
    title: row.title,
    service: row.service ?? "Unassigned",
    severity: row.severity,
    status: row.status,
    dueDate: row.due_date,
    overdue,
    findingId: row.finding_id,
    findingExternalId: findingRel?.external_id ?? null,
    jiraIssueKey: row.jira_issue_key ?? null,
    jiraIssueUrl: row.jira_issue_url ?? null,
    jiraSyncError: row.jira_sync_error ?? null,
    githubBranchName: row.github_branch_name ?? null,
    githubBranchUrl: row.github_branch_url ?? null,
    githubBranchError: row.github_branch_error ?? null,
    githubPrNumber: row.github_pr_number ?? null,
    githubPrUrl: row.github_pr_url ?? null,
    githubPrState: row.github_pr_state ?? null,
    githubPrError: row.github_pr_error ?? null,
    mergedFix: mergedFix(row, findingRel),
    githubPrLowConfidence: row.github_pr_low_confidence ?? false,
    ciStatus: row.ci_status ?? null,
    ciRunUrl: row.ci_run_url ?? null,
    ciError: row.ci_error ?? null,
    cdStatus: row.cd_status ?? "not_configured",
    cdVerificationStatus: row.cd_verification_status ?? "not_configured",
    cdVerificationEnvironment: row.cd_verification_environment ?? null,
    cdVerificationError: row.cd_verification_error ?? null,
    cdRunUrl: row.cd_run_url ?? null,
    cdError: row.cd_error ?? null,
    cdTargetUrl: row.cd_target_url ?? null,
    autoFix: {
      status: row.auto_fix_status ?? "idle",
      stage: row.auto_fix_stage ?? null,
      setupPrUrl: row.auto_fix_setup_pr_url ?? null,
      message: row.auto_fix_message ?? null,
    },
    createdAt: row.created_at,
  };
}

export const SELECT_TICKET =
  "id, key, title, service, severity, status, due_date, finding_id, created_at, jira_issue_key, jira_issue_url, jira_sync_error, github_branch_name, github_branch_url, github_branch_error, github_pr_number, github_pr_url, github_pr_state, github_fix_commit_sha, github_pr_error, github_pr_low_confidence, ci_status, ci_run_url, ci_error, cd_status, cd_run_url, cd_error, cd_target_url, cd_verification_status, cd_verification_environment, cd_verification_error, auto_fix_status, auto_fix_stage, auto_fix_setup_pr_url, auto_fix_message, findings ( external_id, bucket )";
