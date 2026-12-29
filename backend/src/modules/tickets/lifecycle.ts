import type { SupabaseClient } from "@supabase/supabase-js";
import { recordActivity } from "../../lib/activity.js";
import { HttpError } from "../../lib/http-error.js";
import { logger } from "../../lib/logger.js";
import type { Bucket } from "../findings/finding-types.js";
import { loadJiraCreds } from "../integrations/jira/credentials.js";
import { type JiraCredentials, transitionIssue } from "../integrations/jira/jira.js";
import { AUTO_FIX_RESET } from "../remediation/auto-fix.js";
import type { FindingForTicket, TicketingActor } from "./create-ticket.js";
import { moveJiraIssue } from "./move-jira-issue.js";
import { maybeEnqueueFixPrJob } from "./start-remediation.js";
import { statusAllowedByCompletionGate } from "./ticket-status-sync.js";
import { SELECT_TICKET, type TicketRow } from "./ticket.js";

// Repairs legacy or racing writes that marked a ticket Done before its PR merged.
export async function repairPrematureDoneTickets(supabase: SupabaseClient, projectId: string): Promise<number> {
  const { data, error } = await supabase
    .from("tickets")
    .select("id, github_branch_name, github_pr_number, github_pr_state")
    .eq("project_id", projectId)
    .eq("status", "Done");

  if (error) {
    logger.error({ err: error, projectId }, "Could not inspect Done tickets for completion drift");
    return 0;
  }

  const repairs = (data ?? []).flatMap((ticket) => {
    const status = statusAllowedByCompletionGate("Done", {
      githubBranchName: ticket.github_branch_name,
      githubPrNumber: ticket.github_pr_number,
      githubPrState: ticket.github_pr_state,
    });
    return status === "Done" ? [] : [{ id: ticket.id as string, status }];
  });

  let repaired = 0;
  for (const repair of repairs) {
    const { error: updateError, count } = await supabase
      .from("tickets")
      .update({ status: repair.status }, { count: "exact" })
      .eq("id", repair.id)
      .eq("project_id", projectId)
      .eq("status", "Done");
    if (updateError) {
      logger.error({ err: updateError, projectId, ticketId: repair.id }, "Could not repair a premature Done ticket");
    } else {
      repaired += count ?? 0;
    }
  }

  if (repaired > 0) logger.warn({ projectId, repaired }, "Repaired tickets that reached Done before PR merge");
  return repaired;
}

// A complete baseline scan verifies the live default branch. If a finding is
// absent and there is no in-flight remediation PR, that is sufficient evidence
// that the ticket is stale (including fixes made outside Bankai). Incomplete
// scans never call this function, and present findings are never passed here.
export async function closeTicketsForResolvedFindings(
  supabase: SupabaseClient,
  input: { projectId: string; resolvedFindingIds: string[]; jira: JiraCredentials | null },
): Promise<void> {
  const { projectId, resolvedFindingIds, jira } = input;
  if (resolvedFindingIds.length === 0) return;

  const { data: candidates, error: selectError } = await supabase
    .from("tickets")
    .select("id, key, title, jira_issue_key, github_pr_state")
    .eq("project_id", projectId)
    .in("finding_id", resolvedFindingIds)
    .neq("status", "Done");

  if (selectError) {
    logger.error({ err: selectError, projectId }, "Could not auto-close tickets for resolved findings");
    return;
  }

  // Keep an open PR actionable. A closed-but-unmerged PR is not in flight;
  // a complete baseline finding absence confirms the issue is already fixed.
  const toClose = (candidates ?? []).filter((t) => t.github_pr_state !== "open");
  if (toClose.length === 0) return;

  const closedRows: { id: string; jira_issue_key: string | null }[] = [];
  for (const [group, status] of [
    [toClose.filter((ticket) => ticket.github_pr_state === "merged"), "merged"],
    [toClose.filter((ticket) => ticket.github_pr_state !== "merged"), "resolved_externally"],
  ] as const) {
    if (group.length === 0) continue;
    const { data, error } = await supabase
      .from("tickets")
      .update({ status: "Done", ...(status === "resolved_externally" ? { github_pr_state: status } : { github_pr_error: null }) })
      .in("id", group.map((ticket) => ticket.id))
      .select("id, jira_issue_key");
    if (error) {
      logger.error({ err: error, projectId, resolution: status }, "Could not auto-close tickets for resolved findings");
      continue;
    }
    closedRows.push(...(data ?? []));
    if (status === "merged") for (const closed of data ?? []) {
      const ticket = group.find(({ id }) => id === closed.id)!;
      await recordActivity(supabase, {
        projectId, actorId: null, actorLabel: "AI Scan", eventType: "ticket", summary: "confirmed the merged fix for", linkLabel: ticket.key, linkTo: "tickets",
        meta: `${ticket.title} · no longer found on the default branch`,
      });
    }
  }

  if (jira) {
    const withJiraIssue = (closedRows ?? []).filter((t): t is { id: string; jira_issue_key: string } => !!t.jira_issue_key);
    await Promise.allSettled(withJiraIssue.map((t) => moveJiraIssue(supabase, jira, t.id, t.jira_issue_key, "Done")));
  }
}

// Called from webhook.controller.ts's pull_request handler when a PR is
// merged. A merge is not proof: the ticket and its Jira issue stay In Review until a
// scan of the default branch confirms the fix (closeTicketsForResolvedFindings).
// Returns whether the merge is recorded.
export async function markTicketPrMerged(
  supabase: SupabaseClient,
  input: { projectId: string; prNumber: number },
): Promise<boolean> {
  const { data: ticket, error: loadError } = await supabase
    .from("tickets")
    .select("id, key, title, jira_issue_key, status, ci_status, finding_id, github_pr_state")
    .eq("project_id", input.projectId)
    .eq("github_pr_number", input.prNumber)
    .maybeSingle();

  if (loadError) {
    logger.error({ err: loadError, ...input }, "Could not load the ticket for a merged PR");
    return false;
  }
  if (!ticket) return false;

  // "Sync" reports every merged pull request again. Only the scan that ran since may have changed something.
  if (ticket.github_pr_state === "merged") {
    if (ticket.status !== "Done") await closeIfResolved(supabase, input.projectId, ticket.finding_id);
    return true;
  }

  const { data: updated, error: updateError } = await supabase
    .from("tickets")
    .update({
      github_pr_state: "merged", github_pr_error: null, ...(ticket.status === "Done" ? {} : { status: "In Review" }), ...AUTO_FIX_RESET,
      ...(ticket.ci_status === "queued" || ticket.ci_status === "running" || ticket.ci_status === "retrying"
        ? { ci_status: "cancelled", ci_error: "The pull request merged before Jenkins verification finished." }
        : {}),
    })
    .eq("id", ticket.id)
    .eq("project_id", input.projectId)
    .select("id")
    .maybeSingle();
  if (updateError || !updated) {
    logger.error({ err: updateError, ticketId: ticket.id, prNumber: input.prNumber }, "Could not record that the ticket's PR merged");
    return false;
  }

  if (ticket.ci_status === "queued" || ticket.ci_status === "running") {
    await supabase.from("pipeline_runs").update({ status: "cancelled", conclusion: "pull_request_merged", completed_at: new Date().toISOString() })
      .eq("ticket_id", ticket.id).eq("project_id", input.projectId).in("status", ["queued", "in_progress"]);
  }

  if (ticket.status === "Done") return true;

  if (ticket.jira_issue_key) {
    const jira = await loadJiraCreds(supabase, input.projectId);
    if (jira) await moveJiraIssue(supabase, jira.creds, ticket.id, ticket.jira_issue_key, "In Review");
  }

  await recordActivity(supabase, {
    projectId: input.projectId,
    actorId: null,
    actorLabel: "GitHub",
    eventType: "ticket",
    summary: "pull request merged for",
    linkLabel: ticket.key,
    linkTo: "tickets",
    meta: `${ticket.title} · PR #${input.prNumber}`,
  });
  // Read after the merge is saved: a scan that finished first left the ticket alone, because its pull request was still open.
  await closeIfResolved(supabase, input.projectId, ticket.finding_id);
  return true;
}

async function closeIfResolved(supabase: SupabaseClient, projectId: string, findingId: string): Promise<void> {
  const { data: finding } = await supabase.from("findings").select("bucket").eq("id", findingId).eq("project_id", projectId).maybeSingle();
  if (finding?.bucket !== "Resolved") return;
  const jira = await loadJiraCreds(supabase, projectId);
  await closeTicketsForResolvedFindings(supabase, { projectId, resolvedFindingIds: [findingId], jira: jira?.creds ?? null });
}

// Reopens a Done ticket whose finding is still open (bucket != Resolved) so
// triage can drive remediation again — e.g. after a stale Done was inherited
// from a linked Jira issue that another project had already closed. Refuses
// when the finding is Resolved (that ticket's work is genuinely finished).
// Best-effort transitions the linked Jira issue back to "In Progress".
export async function reopenTicket(
  supabase: SupabaseClient,
  input: { projectId: string; ticketId: string; actor: TicketingActor },
): Promise<TicketRow> {
  const { projectId, ticketId, actor } = input;

  const { data: existing, error: loadError } = await supabase
    .from("tickets")
    .select("id, key, title, status, jira_issue_key, github_pr_number, github_pr_state, findings ( bucket, source )")
    .eq("id", ticketId)
    .eq("project_id", projectId)
    .maybeSingle();

  if (loadError) {
    throw new HttpError(500, "Could not load this ticket to reopen.");
  }
  if (!existing) {
    throw new HttpError(404, "Ticket not found");
  }
  if (existing.status !== "Done") {
    throw new HttpError(422, "Only a Done ticket can be reopened.");
  }

  const findingRel = Array.isArray(existing.findings) ? existing.findings[0] : existing.findings;
  const bucket = (findingRel as { bucket: Bucket } | null | undefined)?.bucket ?? null;
  if (bucket === "Resolved" && existing.github_pr_number != null) {
    throw new HttpError(422, "Cannot reopen a ticket whose finding is Resolved.");
  }

  const { data: updated, error: updateError } = await supabase
    .from("tickets")
    .update({
      status: "In Progress",
      // Not waiting for a scan any more: this offers "Redo fix".
      ...(existing.github_pr_state === "merged" ? { github_pr_error: "Reopened after its fix was merged. Use Redo fix to have Bankai write another one." } : {}),
    })
    .eq("id", ticketId)
    .eq("project_id", projectId)
    .select(SELECT_TICKET)
    .maybeSingle();

  if (updateError || !updated) {
    throw new HttpError(500, "Could not reopen this ticket.");
  }

  const ticketRow = updated as TicketRow;
  const reopenedFinding = Array.isArray(existing.findings) ? existing.findings[0] : existing.findings;
  const reopenedSource = (reopenedFinding as { source?: FindingForTicket["source"] } | null | undefined)?.source ?? null;
  if (existing.github_pr_number == null) {
    await maybeEnqueueFixPrJob(ticketId, projectId, reopenedSource);
  }

  if (ticketRow.jira_issue_key) {
    const jira = await loadJiraCreds(supabase, projectId);
    if (jira) void transitionIssue(jira.creds, ticketRow.jira_issue_key, "In Progress");
  }

  await recordActivity(supabase, {
    projectId,
    actorId: actor.id,
    actorLabel: actor.label,
    eventType: "ticket",
    summary: "reopened",
    linkLabel: ticketRow.key,
    linkTo: "tickets",
    meta: `${ticketRow.title} · status Done → In Progress (finding still open)`,
  });

  return ticketRow;
}

// Called when a PR is closed WITHOUT being merged. Deliberately does not
// touch ticket.status (stays at "In Review") or auto-retry fix generation —
// "closed without merge" is ambiguous (wrong fix vs. superseded vs. no
// longer needed), and retrying automatically risks a second competing
// commit landing on the same branch. Surfacing github_pr_error is enough for
// a human to notice and decide what to do next; a manual retry action is a
// reasonable future addition, not built here.
export async function markTicketPrClosedWithoutMerge(
  supabase: SupabaseClient,
  input: { projectId: string; prNumber: number },
): Promise<void> {
  const { data: ticket, error: loadError } = await supabase.from("tickets").select("id,ci_status")
    .eq("project_id", input.projectId).eq("github_pr_number", input.prNumber).maybeSingle();
  if (loadError) {
    logger.error({ err: loadError, ...input }, "Could not load ticket after its PR was closed");
    return;
  }
  const hasActiveCi = ticket?.ci_status === "queued" || ticket?.ci_status === "running" || ticket?.ci_status === "retrying";
  const { error } = await supabase
    .from("tickets")
    .update({ github_pr_state: "closed", github_pr_error: "Pull request was closed without being merged.", ...AUTO_FIX_RESET,
      ...(hasActiveCi ? { ci_status: "cancelled", ci_error: "The pull request was closed without merging; Jenkins verification was stopped." } : {}) })
    .eq("project_id", input.projectId)
    .eq("github_pr_number", input.prNumber);

  if (error) {
    logger.error({ err: error, ...input }, "Could not mark ticket's PR as closed-without-merge");
    return;
  }
  if (hasActiveCi && ticket) await supabase.from("pipeline_runs").update({ status: "cancelled", conclusion: "pull_request_closed", completed_at: new Date().toISOString() })
    .eq("ticket_id", ticket.id).eq("project_id", input.projectId).in("status", ["queued", "in_progress"]);
}
