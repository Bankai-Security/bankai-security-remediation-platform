import type { Request, Response } from "express";
import { HttpError } from "../lib/http-error.js";
import { isReplaced } from "../modules/findings/replaced.js";
import { buildRemediationHistory, type HistoryFindingRow } from "../modules/remediation/remediation-history.js";
import { createUserScopedSupabaseClient } from "../lib/supabase.js";
import { repairPrematureDoneTickets } from "../modules/tickets/lifecycle.js";

type TicketRel = NonNullable<HistoryFindingRow["ticket"]>;

interface FindingQueryRow extends Omit<HistoryFindingRow, "ticket" | "collateral"> {
  source: string | null;
  source_status: string | null;
  tickets: TicketRel | TicketRel[] | null;
}

function one<T>(value: T | T[] | null | undefined): T | null {
  if (Array.isArray(value)) return value[0] ?? null;
  return value ?? null;
}

export async function getHistory(req: Request, res: Response): Promise<void> {
  const supabase = createUserScopedSupabaseClient(req.accessToken as string);
  const projectId = req.project!.id;
  await repairPrematureDoneTickets(supabase, projectId);

  const [findingsRes, collateralRes] = await Promise.all([
    supabase
      .from("findings")
      .select(
        "id, title, severity, service, external_id, cves, bucket, source, source_status, first_seen_at, resolved_at, tickets ( key, status, completed_at, github_pr_number, github_pr_url )",
      )
      .eq("project_id", projectId)
      .neq("source", "jira_import"),
    supabase
      .from("finding_resolution_events")
      .select("finding_id, source_pr_number, resolved_at")
      .eq("project_id", projectId)
      .order("resolved_at", { ascending: true }),
  ]);

  if (findingsRes.error || collateralRes.error) {
    throw new HttpError(500, "Could not load the remediation history.");
  }

  // Earliest collateral resolution per finding is when it was first fixed.
  const collateralByFinding = new Map<string, { source_pr_number: number; resolved_at: string }>();
  for (const event of collateralRes.data ?? []) {
    if (!collateralByFinding.has(event.finding_id)) {
      collateralByFinding.set(event.finding_id, { source_pr_number: event.source_pr_number, resolved_at: event.resolved_at });
    }
  }

  const rows: HistoryFindingRow[] = ((findingsRes.data ?? []) as unknown as FindingQueryRow[]).filter((finding) => !isReplaced(finding)).map(({ tickets, source: _source, source_status: _status, ...finding }) => ({
    ...finding,
    ticket: one(tickets),
    collateral: collateralByFinding.get(finding.id) ?? null,
  }));

  res.status(200).json({ history: buildRemediationHistory(rows) });
}
