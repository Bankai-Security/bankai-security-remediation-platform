import type { SupabaseClient } from "@supabase/supabase-js";
import { recordActivity } from "../../lib/activity.js";
import { HttpError } from "../../lib/http-error.js";
import { logger } from "../../lib/logger.js";
import type { Severity } from "../findings/finding-types.js";
import { computeSlaStatus, type SlaPolicyDays, ttrStatusLabel } from "../findings/sla.js";
import type { GithubCredentials } from "../integrations/github/github.js";
import { addIssueToSprint, buildFindingDescription, createIssue, JiraApiError, type JiraCredentials } from "../integrations/jira/jira.js";
import { maybeEnqueueFixPrJob } from "./start-remediation.js";
import { countOpenFindingsForService, resolveRecommendations, type TicketFormatContext } from "./ticket-format.js";
import { SELECT_TICKET, type TicketRow, toPublicTicket } from "./ticket.js";

// The per-finding "create a ticket, best-effort sync it to Jira, best-effort
// create a remediation branch" core, shared by two callers with very
// different auth contexts:
//  - ticket.controller.ts's createTickets: an interactive HTTP request, run
//    as the requesting user via a user-scoped Supabase client, gated by
//    requireRole and the create_project_ticket RPC's own project_role()
//    check.
//  - the repo-scan worker (M3): a BullMQ job with no user session, run as
//    the service-role client, calling create_project_ticket_system instead
//    (see supabase/migrations/20260718110000_add_ai_repo_scan.sql for why
//    that's a separate RPC rather than reusing create_project_ticket).
// Which RPC to call is the caller's decision (via `rpcName`), not inferred
// here, so this module never has to guess which auth context it's in.

export interface FindingForTicket {
  id: string;
  fingerprint: string;
  title: string;
  service: string | null;
  severity: Severity;
  sla_due_date: string | null;
  external_id: string | null;
  rationale: string | null;
  cvss_score: number | null;
  cwe: string | null;
  component: string | null;
  file_path: string | null;
  finding_type: string | null;
  source_status: string | null;
  date_found: string | null;
  description: string | null;
  fix_available: string | null;
  source_url: string | null;
  environment: string | null;
  cves: string | null;
  affected_packages: string | null;
  current_versions: string | null;
  fixed_versions: string | null;
  recommendations: string | null;
  remediation_guidance: string | null;
  commit_sha: string | null;
  line_start: number | null;
  line_end: number | null;
  source: "csv" | "github_ai" | "jira_import";
}

export interface TicketingActor {
  id: string | null;
  label: string;
}

export interface CreateTicketForFindingInput {
  requestId?: string | undefined;
  projectId: string;
  finding: FindingForTicket;
  jira: { creds: JiraCredentials; projectKey: string; targetSprintId: number | null } | null;
  github: { creds: GithubCredentials; defaultBranch: string } | null;
  actor: TicketingActor;
  // create_project_ticket (RLS/project_role()-gated, for an interactive user
  // session) or create_project_ticket_system (service-role only, for the
  // repo-scan worker) — see the comment at the top of this file.
  rpcName: "create_project_ticket" | "create_project_ticket_system";
  // Needed for the ticket description's Team/Image/Finding Count/TTR Status
  // fields — loaded once by the caller (loadTicketFormatContext), not
  // per-finding, since team_name/github_repo don't vary within a project.
  formatContext: TicketFormatContext;
  slaPolicyDays: SlaPolicyDays;
  activityMeta?: string;
}

// Claims a ticket key, creates the Bankai ticket, then best-effort syncs it
// to Jira and best-effort creates a remediation branch. Throws only for the
// ticket-claim step itself (a real failure to create); Jira/GitHub failures
// are captured on the ticket row instead, matching the rest of this
// codebase's "best-effort integrations" convention.
export async function createTicketForFinding(
  supabase: SupabaseClient,
  input: CreateTicketForFindingInput,
): Promise<{ ticket: ReturnType<typeof toPublicTicket>; remediationQueued: boolean }> {
  const { projectId, finding, jira, actor, rpcName, formatContext, slaPolicyDays } = input;

  const { data: ticket, error: rpcError } = await supabase.rpc(rpcName, {
    p_project_id: projectId,
    p_finding_id: finding.id,
    p_title: finding.title,
    p_service: finding.service,
    p_severity: finding.severity,
    p_due_date: finding.sla_due_date,
  });

  if (rpcError || !ticket) {
    if (rpcError?.code === "42501") {
      throw new HttpError(403, "You do not have permission to create tickets in this project.");
    }
    if (rpcError?.code === "P0002") {
      throw new HttpError(404, "Project not found");
    }
    throw new HttpError(500, `Could not create a ticket for "${finding.title}".`);
  }

  let ticketRow = ticket as TicketRow;

  // Best-effort: a Jira outage or misconfiguration must not fail ticket
  // creation in Bankai — the internal ticket already exists either way.
  if (jira) {
    try {
      const summary = `[${finding.service ?? "Unassigned"}] ${finding.title}`;
      const findingCount = await countOpenFindingsForService(supabase, projectId, finding.service);
      const ttrStatus = ttrStatusLabel(computeSlaStatus(finding.severity, finding.sla_due_date, slaPolicyDays));
      const description = buildFindingDescription({
        id: finding.id,
        fingerprint: finding.fingerprint,
        externalId: finding.external_id,
        title: finding.title,
        severity: finding.severity,
        cvssScore: finding.cvss_score,
        cwe: finding.cwe,
        component: finding.component,
        filePath: finding.file_path,
        findingType: finding.finding_type,
        sourceStatus: finding.source_status,
        dateFound: finding.date_found,
        description: finding.description ?? finding.rationale,
        fixAvailable: finding.fix_available,
        sourceUrl: finding.source_url,
        commitSha: finding.commit_sha,
        lineStart: finding.line_start,
        lineEnd: finding.line_end,
        teamName: formatContext.teamName,
        service: finding.service,
        environment: finding.environment,
        findingCount,
        ttrStatus,
        cves: finding.cves,
        repository: formatContext.repository,
        affectedPackages: finding.affected_packages,
        currentVersions: finding.current_versions,
        fixedVersions: finding.fixed_versions,
        recommendations: resolveRecommendations(finding.recommendations, finding.remediation_guidance, finding.fix_available),
      });

      const issue = await createIssue(jira.creds, {
        projectKey: jira.projectKey,
        title: summary,
        description,
        severity: finding.severity,
        dueDate: finding.sla_due_date,
      });
      if (jira.targetSprintId) {
        const sprintResult = await addIssueToSprint(jira.creds, jira.targetSprintId, issue.key);
        if (!sprintResult.ok) {
          logger.error(
            { status: sprintResult.status, message: sprintResult.message, ticketId: ticketRow.id, issueKey: issue.key, sprintId: jira.targetSprintId },
            "Jira issue was created but could not be added to the target sprint",
          );
        }
      }

      const { data: updated } = await supabase
        .from("tickets")
        .update({
          jira_issue_key: issue.key,
          jira_issue_url: issue.url,
          jira_sync_error: null,
        })
        .eq("id", ticketRow.id)
        .select(SELECT_TICKET)
        .single();
      if (updated) ticketRow = updated as TicketRow;
    } catch (err) {
      const message = err instanceof JiraApiError ? err.message : "Could not create a Jira issue for this ticket.";
      logger.error({ err, ticketId: ticketRow.id }, "Jira issue creation failed");
      const { data: updated } = await supabase
        .from("tickets")
        .update({ jira_sync_error: message })
        .eq("id", ticketRow.id)
        .select(SELECT_TICKET)
        .single();
      if (updated) ticketRow = updated as TicketRow;
    }
  }

  // Always enqueue Bankai's fix generation and pull-request handoff. The worker
  // loads GitHub credentials with the service role.
  const enqueued = await maybeEnqueueFixPrJob(ticketRow.id, projectId, finding.source, input.requestId);
  const { data: updated } = await supabase.from("tickets").select(SELECT_TICKET).eq("id", ticketRow.id).single();
  if (updated) ticketRow = updated as TicketRow;

  const publicTicket = toPublicTicket(ticketRow);

  await recordActivity(supabase, {
    projectId,
    actorId: actor.id,
    actorLabel: actor.label,
    eventType: "ticket",
    summary: "created",
    linkLabel: publicTicket.key,
    linkTo: "tickets",
    meta: input.activityMeta ?? `${finding.title} · from a marked-for-Jira finding`,
  });

  return { ticket: publicTicket, remediationQueued: enqueued };
}
