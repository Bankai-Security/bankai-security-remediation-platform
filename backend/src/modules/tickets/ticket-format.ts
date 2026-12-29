import type { SupabaseClient } from "@supabase/supabase-js";
import { logger } from "../../lib/logger.js";
import { REPLACED } from "../findings/replaced.js";

export interface TicketFormatContext {
  teamName: string | null;
  // The standardized ticket description's "Repository" line is just the
  // project's connected GitHub repo, not a separately entered value.
  repository: string | null;
}

interface ProjectTicketFormatRow {
  team_name: string | null;
  github_repo: string | null;
}

// Loaded once per request (not per finding) by every buildFindingDescription
// caller — team_name/github_repo don't vary per finding within a project.
export async function loadTicketFormatContext(supabase: SupabaseClient, projectId: string): Promise<TicketFormatContext> {
  const { data } = await supabase.from("projects").select("team_name, github_repo").eq("id", projectId).single();

  const row = data as ProjectTicketFormatRow | null;
  return { teamName: row?.team_name ?? null, repository: row?.github_repo ?? null };
}

// "Finding Count" on the standardized ticket format: how many currently-open
// findings (any bucket but Resolved, and not replaced by a newer rule) this project has for the same service
// as the finding the ticket is being built for — computed fresh on every
// call rather than stored, so it always reflects current state. Falls back
// to 1 (the finding itself) on a query error rather than 0, since the
// finding being ticketed is always at least one open finding.
export async function countOpenFindingsForService(
  supabase: SupabaseClient,
  projectId: string,
  service: string | null,
): Promise<number> {
  const unresolved = () => {
    const query = supabase
      .from("findings")
      .select("id", { count: "exact", head: true })
      .eq("project_id", projectId)
      .neq("bucket", "Resolved");
    return service === null ? query.is("service", null) : query.eq("service", service);
  };

  const [{ count, error }, replaced] = await Promise.all([unresolved(), unresolved().eq("source", "github_ai").eq("source_status", REPLACED)]);
  if (error) {
    logger.error({ err: error, projectId, service }, "Could not count open findings for the Finding Count ticket field");
    return 1;
  }
  return Math.max(1, (count ?? 1) - (replaced.count ?? 0));
}

// The ticket description's "Recommendations" field is populated directly
// from a CSV import's `recommendations` column when present (container/
// package-style findings). AI/GitHub-sourced findings never have that
// column, but do have Gemini's own detailed remediationGuidance text (see
// gemini.ts) — falling back to that (then to the shorter fixAvailable flag)
// means AI-sourced findings still get a useful Recommendations block instead
// of a bare "—".
export function resolveRecommendations(
  recommendations: string | null,
  remediationGuidance: string | null,
  fixAvailable: string | null,
): string | null {
  return recommendations ?? remediationGuidance ?? fixAvailable;
}
