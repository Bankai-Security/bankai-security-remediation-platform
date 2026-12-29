import { resolveRepositoryToken } from "../modules/integrations/github/github-repo-access.js";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Request, Response } from "express";
import { randomUUID } from "node:crypto";
import { decrypt } from "../lib/crypto.js";
import { deleteBranch, deleteWebhook, type GithubCredentials } from "../modules/integrations/github/github.js";
import { HttpError } from "../lib/http-error.js";
import { deleteIssue, type JiraCredentials } from "../modules/integrations/jira/jira.js";
import { loadJiraOAuthCredentials } from "../modules/integrations/jira/atlassian-oauth.js";
import { logger } from "../lib/logger.js";
import { computeProjectStats } from "../modules/tickets/project-stats.js";
import type { ProjectRole } from "../lib/roles.js";
import { requireRole } from "../lib/roles.js";
import { createUserScopedSupabaseClient } from "../lib/supabase.js";
import type { CreateProjectInput, DeleteProjectInput, UpdateProjectSettingsInput } from "../schemas/project.schema.js";

// The `project_teams ( teams ( ... ) )` embed follows the join table to every
// team the project belongs to, each carrying its org id — so a single fetch
// carries the project's full team list and (since all teams share one org) its
// org, without a second round trip.
const PROJECT_COLUMNS =
  "id, name, description, team_name, jira_site, jira_key, jira_connected_at, sla_critical_days, sla_high_days, sla_medium_days, sla_low_days, status, created_at, project_teams ( teams ( id, name, org_id ) )";

type TeamEmbed = { id: string; name: string; org_id: string };

interface ProjectRow {
  id: string;
  name: string;
  description: string | null;
  team_name: string | null;
  project_teams: { teams: TeamEmbed | TeamEmbed[] | null }[] | null;
  jira_site: string | null;
  jira_key: string | null;
  jira_connected_at: string | null;
  sla_critical_days: number;
  sla_high_days: number;
  sla_medium_days: number;
  sla_low_days: number;
  status: "not_connected" | "active";
  created_at: string;
  project_services: { name: string }[];
}

function decryptCleanupCredential(
  encryptedValue: string,
  integration: "jira" | "github",
  projectId: string,
): string | null {
  try {
    return decrypt(encryptedValue);
  } catch (err) {
    // External cleanup is best-effort. Legacy/corrupt ciphertext must not
    // prevent the owner from deleting the Bankai project and its local data.
    logger.warn({ err, integration, projectId }, "Could not decrypt integration credential during project deletion");
    return null;
  }
}

// Flatten the join-table embed to the list of teams the project belongs to.
function teamsOf(row: ProjectRow): TeamEmbed[] {
  return (row.project_teams ?? [])
    .map((link) => (Array.isArray(link.teams) ? link.teams[0] : link.teams))
    .filter((t): t is TeamEmbed => t != null);
}

// Fail-fast preflight used ONLY by createProject, so an invalid team selection
// is rejected before the project row is created (updateProjectSettings instead
// delegates all validation to the set_project_teams() SQL function). Every id
// must be visible to the caller (teams SELECT RLS scopes the lookup, so a team
// in an org they don't belong to simply won't come back), and — since a project
// belongs to a single org — all must share one org. The enforce_project_single_org
// trigger backs this at the DB layer regardless. Throws 422 on any violation.
async function validateTeamIds(supabase: SupabaseClient, teamIds: string[]): Promise<string[]> {
  const distinct = [...new Set(teamIds)];
  if (distinct.length === 0) return [];

  const { data, error } = await supabase.from("teams").select("id, org_id").in("id", distinct);
  if (error) {
    throw new HttpError(500, "Could not validate the selected teams.");
  }
  const found = (data ?? []) as { id: string; org_id: string }[];
  if (found.length !== distinct.length) {
    throw new HttpError(422, "One or more teams don't exist or you don't have access to them.");
  }
  if (new Set(found.map((t) => t.org_id)).size > 1) {
    throw new HttpError(422, "All of a project's teams must be in the same organization.");
  }
  return distinct;
}

async function toPublicProject(supabase: SupabaseClient, row: ProjectRow) {
  const policyDays = {
    Critical: row.sla_critical_days,
    High: row.sla_high_days,
    Medium: row.sla_medium_days,
    Low: row.sla_low_days,
  };
  const [stats, { data: myRole }] = await Promise.all([
    computeProjectStats(supabase, row.id, policyDays),
    supabase.rpc("project_role", { p_project_id: row.id }),
  ]);
  const teams = teamsOf(row);
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    teamName: row.team_name,
    // Hierarchy placement: every team the project belongs to, plus its org
    // (all teams share one org). Empty teams[] / null orgId = unassigned.
    teams: teams.map((t) => ({ id: t.id, name: t.name })),
    orgId: teams[0]?.org_id ?? null,
    status: row.status,
    services: row.project_services.map((s) => s.name),
    jiraSite: row.jira_site,
    jiraKey: row.jira_key,
    jiraConnected: row.jira_connected_at !== null,
    slaPolicyDays: { critical: policyDays.Critical, high: policyDays.High, medium: policyDays.Medium, low: policyDays.Low },
    myRole: (myRole as ProjectRole | null) ?? "viewer",
    stats: { totalCvits: stats.totalCvits, slaBreachedPct: stats.slaBreachedPct, openTickets: stats.openTickets },
    lastIntakeAt: stats.lastIntakeAt,
    createdAt: row.created_at,
  };
}

function userScopedClient(req: Request) {
  // requireAuth guarantees req.accessToken is set before any handler here runs.
  return createUserScopedSupabaseClient(req.accessToken as string);
}

// Ticket keys look like "<prefix>-101" (e.g. an "Acquisitions Audit" project
// gets "AA"). Multi-word names use initials; single-word names use the first
// three letters. Falls back to "PRJ" for names with no letters at all.
function deriveKeyPrefix(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  const letters =
    words.length > 1
      ? words
          .slice(0, 4)
          .map((w) => w[0])
          .join("")
      : (words[0] ?? "").slice(0, 3);

  const prefix = letters.replace(/[^a-zA-Z]/g, "").toUpperCase();
  return prefix || "PRJ";
}

export async function listProjects(req: Request, res: Response): Promise<void> {
  const supabase = userScopedClient(req);
  const { data, error } = await supabase
    .from("projects")
    .select(`${PROJECT_COLUMNS}, project_services ( name )`)
    .order("created_at", { ascending: false });

  if (error) {
    throw new HttpError(500, "Could not load projects.");
  }

  const projects = await Promise.all((data as ProjectRow[]).map((row) => toPublicProject(supabase, row)));
  res.status(200).json({ projects });
}

export async function getProject(req: Request, res: Response): Promise<void> {
  const supabase = userScopedClient(req);
  const { data, error } = await supabase
    .from("projects")
    .select(`${PROJECT_COLUMNS}, project_services ( name )`)
    .eq("id", req.params.id)
    .maybeSingle();

  if (error) {
    throw new HttpError(500, "Could not load project.");
  }
  if (!data) {
    throw new HttpError(404, "Project not found");
  }

  res.status(200).json({ project: await toPublicProject(supabase, data as ProjectRow) });
}

// PATCH /projects/:projectId — set the full list of teams the project belongs
// to (replace semantics; an empty list unassigns it from every team). The whole
// replace runs inside the set_project_teams() SQL function so a failure can't
// leave the project half-assigned (the old delete-then-insert had that window).
// The function owns validation too: role gate (42501), team visibility and the
// single-org invariant (both 22023, with user-appropriate messages).
export async function updateProjectSettings(req: Request, res: Response): Promise<void> {
  requireRole(req.project!.myRole, ["owner", "admin"]);
  const { teamIds } = req.body as UpdateProjectSettingsInput;
  const supabase = userScopedClient(req);

  const { data, error } = await supabase.rpc("set_project_teams", {
    p_project_id: req.project!.id,
    p_team_ids: teamIds,
  });

  if (error) {
    if (error.code === "42501") {
      throw new HttpError(403, "You do not have permission to change this project's teams.");
    }
    if (error.code === "22023") {
      throw new HttpError(422, error.message);
    }
    throw new HttpError(500, "Could not update the project's teams.");
  }

  res.status(200).json({ teamIds: (data as string[] | null) ?? [] });
}

export async function createProject(req: Request, res: Response): Promise<void> {
  const { name, description, teamIds, teamName, services } = req.body as CreateProjectInput;
  const supabase = userScopedClient(req);

  // Validate the requested teams up front (visibility + single-org), same gate
  // as updateProjectSettings — the projects INSERT policy only checks ownership.
  const validTeamIds = await validateTeamIds(supabase, teamIds);

  // Insert without chaining .select(): PostgREST would turn that into
  // INSERT ... RETURNING, which re-checks the projects SELECT policy
  // (project_role(id) is not null) against the row from *this same*
  // statement — and project_role()'s own lookup into projects can't see
  // that not-yet-committed row, so the RETURNING check spuriously fails
  // with a row-level security violation even though the INSERT's own WITH
  // CHECK passed. Generating the id here lets us fetch the row back in a
  // separate request afterward, once it's committed and visible normally.
  const projectId = randomUUID();
  const { error: insertError } = await supabase.from("projects").insert({
    id: projectId,
    owner_id: req.user!.id,
    name,
    description: description || null,
    team_name: teamName || null,
    key_prefix: deriveKeyPrefix(name),
  });

  if (insertError) {
    logger.error({ err: insertError, userId: req.user!.id }, "Could not create project");
    throw new HttpError(500, "Could not create project.");
  }

  // Attach the project to its teams. The project row is committed above, so
  // project_role(projectId) resolves to 'owner' for the creator and the
  // project_teams INSERT policy passes.
  if (validTeamIds.length > 0) {
    const { error: teamsError } = await supabase
      .from("project_teams")
      .insert(validTeamIds.map((teamId) => ({ project_id: projectId, team_id: teamId })));
    if (teamsError) {
      throw new HttpError(500, "Project created, but its teams could not be saved.");
    }
  }

  if (services.length > 0) {
    const { error: servicesError } = await supabase
      .from("project_services")
      .insert(services.map((serviceName) => ({ project_id: projectId, name: serviceName })));

    if (servicesError) {
      throw new HttpError(500, "Project created, but services could not be saved.");
    }
  }

  const { data: project, error: fetchError } = await supabase
    .from("projects")
    .select(`${PROJECT_COLUMNS}, project_services ( name )`)
    .eq("id", projectId)
    .single();

  if (fetchError || !project) {
    throw new HttpError(500, "Project created, but could not be loaded.");
  }

  res.status(201).json({ project: await toPublicProject(supabase, project as ProjectRow) });
}

// Owner-only, and requires typing the exact project name back — this is
// irreversible and cascades to every scan/finding/ticket/activity
// event/member/invite for the project (all FKs are `on delete cascade`).
// The projects table's DELETE RLS policy is already owner-only and
// unchanged since the very first migration, but the explicit checks below
// give a clear 403/422 instead of a bare 404 from a silently blocked RLS
// delete — the same belt-and-suspenders reasoning as every other gated
// mutation added this session.
export async function deleteProject(req: Request, res: Response): Promise<void> {
  const { confirmName } = req.body as DeleteProjectInput;
  const supabase = userScopedClient(req);

  const { data: project, error: fetchError } = await supabase
    .from("projects")
    .select(
      "id, name, owner_id, jira_site, jira_key, jira_email, jira_api_token_enc, jira_oauth_access_token_enc, jira_cloud_id, jira_connected_at, github_repo, github_token_enc, github_connected_at, github_webhook_id",
    )
    .eq("id", req.params.id)
    .maybeSingle();

  if (fetchError) {
    throw new HttpError(500, "Could not load this project.");
  }
  if (!project) {
    throw new HttpError(404, "Project not found");
  }
  if (project.owner_id !== req.user!.id) {
    throw new HttpError(403, "Only the project owner can delete this project.");
  }
  if (confirmName !== project.name) {
    throw new HttpError(422, "Type the exact project name to confirm deletion.");
  }

  // Gathered before the delete below (which cascades and removes these rows)
  // so the linked Jira issues and GitHub remediation branches can still be
  // cleaned up afterward.
  const jiraToken =
    project.jira_connected_at && project.jira_site && project.jira_email && project.jira_api_token_enc
      ? decryptCleanupCredential(project.jira_api_token_enc, "jira", project.id)
      : null;
  let jiraCreds: JiraCredentials | null = jiraToken && project.jira_site && project.jira_email
    ? { site: project.jira_site, email: project.jira_email, apiToken: jiraToken }
    : null;
  if (!jiraCreds && project.jira_connected_at && project.jira_cloud_id && project.jira_oauth_access_token_enc) {
    try {
      const oauth = await loadJiraOAuthCredentials(project.id);
      if (oauth?.cloudId && oauth.site) jiraCreds = { site: oauth.site, cloudId: oauth.cloudId, accessToken: oauth.accessToken };
    } catch (error) { logger.warn({ err: error, projectId: project.id }, "Could not refresh Jira OAuth credentials while deleting project"); }
  }
  const savedGithubToken =
    project.github_connected_at && project.github_repo && project.github_token_enc
      ? decryptCleanupCredential(project.github_token_enc, "github", project.id)
      : null;
  const githubToken = project.github_connected_at && project.github_repo
    ? (await resolveRepositoryToken(project.github_repo, savedGithubToken))?.token ?? null
    : null;
  const githubCreds: GithubCredentials | null = githubToken
    ? { repo: project.github_repo, token: githubToken }
    : null;

  let jiraIssueKeys: string[] = [];
  let githubBranchNames: string[] = [];
  if (jiraCreds || githubCreds) {
    const { data: ticketRows } = await supabase
      .from("tickets")
      .select("jira_issue_key, github_branch_name")
      .eq("project_id", project.id);
    for (const t of ticketRows ?? []) {
      if (jiraCreds && t.jira_issue_key) jiraIssueKeys.push(t.jira_issue_key);
      if (githubCreds && t.github_branch_name) githubBranchNames.push(t.github_branch_name);
    }
  }

  const { error, count } = await supabase.from("projects").delete({ count: "exact" }).eq("id", project.id);

  if (error) {
    throw new HttpError(500, "Could not delete this project.");
  }
  if (!count) {
    throw new HttpError(404, "Project not found");
  }

  // Best-effort: the project is already gone from Bankai either way — a
  // Jira outage or a since-deleted issue must not turn a successful project
  // deletion into an error response.
  if (jiraCreds && jiraIssueKeys.length > 0) {
    const results = await Promise.allSettled(jiraIssueKeys.map((key) => deleteIssue(jiraCreds, key)));
    const failed = results.filter((r) => r.status === "rejected" || !r.value).length;
    if (failed > 0) {
      logger.error({ projectId: project.id, failed, total: jiraIssueKeys.length }, "Could not delete some Jira issues for a deleted project");
    }
  }

  // Same best-effort contract as the Jira cleanup above.
  if (githubCreds && githubBranchNames.length > 0) {
    const results = await Promise.allSettled(githubBranchNames.map((name) => deleteBranch(githubCreds, name)));
    const failed = results.filter((r) => r.status === "rejected" || !r.value).length;
    if (failed > 0) {
      logger.error({ projectId: project.id, failed, total: githubBranchNames.length }, "Could not delete some GitHub branches for a deleted project");
    }
  }
  if (githubCreds && project.github_webhook_id) {
    try {
      await deleteWebhook(githubCreds, project.github_webhook_id);
    } catch (err) {
      logger.warn({ err, projectId: project.id }, "Could not remove the GitHub webhook for a deleted project");
    }
  }

  res.status(204).send();
}
