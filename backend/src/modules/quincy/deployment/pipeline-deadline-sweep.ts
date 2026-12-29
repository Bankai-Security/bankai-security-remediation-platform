import { supabaseAdmin } from "../../../lib/supabase.js";
import { logger } from "../../../lib/logger.js";
import { loadPipelineTicketStates } from "./pipeline-ticket-state.js";

/** States that can still change on their own, so their deadlines need checking even when no one opens Tickets. */
const OPEN_STATES = ["queued", "ci_running", "ci_passed", "deploying", "deployed", "verifying", "evidence_publishing"];
const LOOKBACK_DAYS = 14;

type SweepTicket = { id: string; github_pr_number: number | null; github_fix_commit_sha?: string | null; github_pr_state: string | null; jira_issue_key: string | null };

/**
 * Re-derives the verification state of recent unfinished runs, so a run whose Desktop went offline is shown as timed out
 * with a next action instead of "running" forever. Only the persisted state changes: nothing is claimed, retried or
 * rebuilt here, and the compare-and-set write in loadPipelineTicketStates never overwrites a newer transition.
 */
export async function sweepPipelineDeadlines({ limit = 50, now = new Date() }: { limit?: number; now?: Date } = {}): Promise<number> {
  const since = new Date(now.getTime() - LOOKBACK_DAYS * 86_400_000).toISOString();
  const { data: runs, error } = await supabaseAdmin.from("pipeline_runs")
    .select("project_id,ticket_id,verification_state,verification_state_deadline_at")
    .gte("created_at", since)
    .or(`verification_state.is.null,verification_state.in.(${OPEN_STATES.join(",")})`)
    .order("created_at", { ascending: false })
    .limit(limit * 4);
  if (error) throw error;
  // A null deadline means the state was never derived; a past one means it may have expired. Future deadlines can wait.
  const due = (runs ?? []).filter(run => run.ticket_id
    && (!run.verification_state_deadline_at || Date.parse(run.verification_state_deadline_at) <= now.getTime()));
  const byProject = new Map<string, Set<string>>();
  for (const run of due) {
    const tickets = byProject.get(run.project_id) ?? new Set<string>();
    if (tickets.size < limit) tickets.add(run.ticket_id as string);
    byProject.set(run.project_id, tickets);
  }
  let checked = 0;
  for (const [projectId, ticketIds] of byProject) {
    if (checked >= limit) break;
    try {
      const { data: tickets, error: ticketError } = await supabaseAdmin.from("tickets")
        .select("id,github_pr_number,github_fix_commit_sha,github_pr_state,jira_issue_key")
        .eq("project_id", projectId).in("id", [...ticketIds]);
      if (ticketError) throw ticketError;
      const derive = await loadPipelineTicketStates(projectId);
      for (const ticket of (tickets ?? []) as SweepTicket[]) {
        if (checked >= limit) break;
        checked += 1;
        await derive(ticket).catch(err => logger.warn({ err, projectId, ticketId: ticket.id }, "Pipeline deadline check failed for a ticket"));
      }
    } catch (err) {
      logger.warn({ err, projectId }, "Pipeline deadline sweep skipped a project");
    }
  }
  return checked;
}
