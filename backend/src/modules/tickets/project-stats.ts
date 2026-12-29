import type { SupabaseClient } from "@supabase/supabase-js";
import type { Severity } from "../findings/finding-types.js";
import { isOpen, isReplaced } from "../findings/replaced.js";
import { computeSlaStatus, type SlaPolicyDays } from "../findings/sla.js";
import { statusAllowedByCompletionGate } from "./ticket-status-sync.js";

export interface ProjectStats {
  totalCvits: number;
  slaBreachedPct: number;
  openTickets: number;
  lastIntakeAt: string | null;
}

export async function computeProjectStats(supabase: SupabaseClient, projectId: string, policyDays: SlaPolicyDays): Promise<ProjectStats> {
  const [findingsRes, ticketsRes, scanRes] = await Promise.all([
    supabase
      .from("findings")
      .select("severity, bucket, sla_due_date, source, source_status")
      .eq("project_id", projectId)
      .neq("source", "jira_import"),
    supabase
      .from("tickets")
      .select("status, github_branch_name, github_pr_number, github_pr_state")
      .eq("project_id", projectId),
    supabase
      .from("scans")
      .select("created_at")
      .eq("project_id", projectId)
      .eq("status", "Done")
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle(),
  ]);

  // A replaced finding is the same problem as a newer one, so it is not counted twice.
  const findings = (findingsRes.data ?? []).filter((f) => !isReplaced(f));
  const open = findings.filter(isOpen);
  const missed = open.filter((f) => computeSlaStatus(f.severity as Severity, f.sla_due_date, policyDays) === "Missed").length;
  // "Total CVITs" is every CVIT this project has scanned, including ones since
  // resolved — jira-imported findings are already excluded by the query above.
  const totalCvits = findings.length;
  // SLA breach rate stays scoped to still-open findings: a resolved finding
  // can't breach, so it must not sit in the denominator.
  const slaBreachedPct = open.length > 0 ? Math.round((missed / open.length) * 1000) / 10 : 0;
  const openTickets = (ticketsRes.data ?? []).filter(
    (ticket) =>
      statusAllowedByCompletionGate(ticket.status, {
        githubBranchName: ticket.github_branch_name,
        githubPrNumber: ticket.github_pr_number,
        githubPrState: ticket.github_pr_state,
      }) !== "Done",
  ).length;

  return {
    totalCvits,
    slaBreachedPct,
    openTickets,
    lastIntakeAt: (scanRes.data as { created_at: string } | null)?.created_at ?? null,
  };
}
