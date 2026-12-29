import type { SupabaseClient } from "@supabase/supabase-js";
import { recordActivity } from "../../lib/activity.js";
import { logger } from "../../lib/logger.js";
import { type FindingUpsertRow, normalizeDate, normalizeSeverity } from "../findings/csv-ingest.js";
import type { Bucket, Severity } from "../findings/finding-types.js";
import { isOpen } from "../findings/replaced.js";
import { computeSlaDueDate, computeSlaStatus, type SlaPolicyDays, ttrStatusLabel } from "../findings/sla.js";
import { buildFindingDescription, type JiraCredentials, type JiraIssueSummary, searchIssuesInProject, updateIssue } from "../integrations/jira/jira.js";
import type { TicketingActor } from "./create-ticket.js";
import { countOpenFindingsForService, loadTicketFormatContext, resolveRecommendations } from "./ticket-format.js";
import type { TicketRow } from "./ticket.js";

// Best-effort membership set for the scan-ingestion Jira dedup check (see
// excludeAlreadyTicketedFindings in csv-ingest.ts): every fingerprint that
// already has a Jira issue tracking it in the connected Jira project,
// regardless of which Bankai project/account originally created that
// issue — same cross-account reach as reconcileJiraTickets below, since
// this is a direct Jira API query, not a Bankai DB query. Never throws —
// an unreachable, rate-limited, or deauthorized Jira must not fail or
// block the surrounding scan; any failure degrades to "treat nothing as
// already-ticketed."
export async function fetchAlreadyTicketedFingerprints(
  jira: { creds: JiraCredentials; projectKey: string } | null,
): Promise<Set<string>> {
  if (!jira) return new Set();
  try {
    const issues = await searchIssuesInProject(jira.creds, jira.projectKey);
    return new Set(issues.flatMap((issue) => (issue.fingerprint ? [issue.fingerprint] : [])));
  } catch (err) {
    logger.error(
      { err, projectKey: jira.projectKey },
      "Could not check Jira for already-ticketed fingerprints during scan ingestion — proceeding without filtering",
    );
    return new Set();
  }
}

export interface ReconcileJiraTicketsInput {
  projectId: string;
  jira: { creds: JiraCredentials; projectKey: string };
  actor: TicketingActor;
  // Same distinction as CreateTicketForFindingInput.rpcName — an
  // interactive request (connectJira, syncTickets) uses the RLS-gated RPC.
  rpcName: "create_project_ticket" | "create_project_ticket_system";
  // Needed to compute sla_due_date on any finding imported fresh from a
  // Jira issue (see the import pass below) — same policy planIngest uses.
  slaPolicyDays: SlaPolicyDays;
}

interface ReconcileCandidateFinding {
  id: string;
  fingerprint: string;
  title: string;
  source: "csv" | "github_ai" | "jira_import";
  external_id: string | null;
  component: string | null;
  file_path: string | null;
  finding_type: string | null;
  service: string | null;
  severity: Severity;
  sla_due_date: string | null;
  bucket: Bucket;
  source_status: string | null;
  tickets: { id: string }[] | { id: string } | null;
}

// Finds Jira issues in the connected Jira project that carry the portable
// "Fingerprint:" marker buildFindingDescription embeds, and either:
//  - links one to a matching finding this project already has but hasn't
//    ticketed yet (Pass 1), or
//  - imports a brand-new finding + ticket from one that matches nothing
//    this project knows about at all (Pass 2) — e.g. an issue created by a
//    different Bankai account for the same github_repo pointed at the same
//    Jira project.
// Issues whose parsed "Repo:" marker disagrees with this project's
// github_repo are skipped entirely, so two Bankai projects sharing one
// Jira project (but wired to different GitHub repos) cannot cross-link or
// import each other's issues when fingerprints collide. Legacy issues with
// no "Repo:" line keep fingerprint-only matching (with a warning).
// Either way, RLS/ownership stay untouched: each project only ever writes
// its own findings/tickets, and tickets.finding_id stays NOT NULL/unique —
// Pass 2 always inserts the finding before claiming a ticket for it, same
// contract as every other ticket-creation path in this module.
//
// Resolved findings are excluded from Pass 1 (reconciling a finding that's
// already closed would immediately need to be re-closed) but still count
// toward "already known" for Pass 2, so a resolved finding's issue is never
// re-imported as a duplicate.
export async function reconcileJiraTickets(
  supabase: SupabaseClient,
  input: ReconcileJiraTicketsInput,
): Promise<{ reconciled: number; imported: number }> {
  const { projectId, jira, actor, rpcName, slaPolicyDays } = input;

  const [{ data: findings, error }, { data: projectRow }] = await Promise.all([
    supabase.from("findings").select("id, fingerprint, title, source, external_id, component, file_path, finding_type, service, severity, sla_due_date, bucket, source_status, tickets ( id )").eq("project_id", projectId),
    supabase.from("projects").select("github_repo").eq("id", projectId).single(),
  ]);

  if (error) {
    logger.error({ err: error, projectId }, "Could not load findings for Jira reconciliation");
    return { reconciled: 0, imported: 0 };
  }

  const projectRepo = (projectRow as { github_repo: string | null } | null)?.github_repo ?? null;

  const allFindings = (findings ?? []) as ReconcileCandidateFinding[];
  const knownFingerprints = new Set(allFindings.map((f) => f.fingerprint));
  const candidates = allFindings.filter(
    (f) => isOpen(f) && (Array.isArray(f.tickets) ? f.tickets.length === 0 : !f.tickets),
  );

  const issues = await searchIssuesInProject(jira.creds, jira.projectKey);
  const issueByFingerprint = new Map<string, JiraIssueSummary>();
  // Issues come back ORDER BY created DESC — first-write-wins keeps the
  // newest matching issue if more than one somehow shares a fingerprint
  // (e.g. a manually duplicated issue).
  for (const issue of issues) {
    if (!issue.fingerprint) continue;

    // Repo-aware gate: a present-and-mismatched Repo always skips. A missing
    // Repo (legacy issues) falls through to fingerprint-only matching.
    if (issue.repo != null) {
      if (issue.repo !== projectRepo) continue;
    } else {
      logger.warn(
        { issueKey: issue.key, projectId, projectRepo, fingerprint: issue.fingerprint },
        "Jira issue has no Repo marker; matching by fingerprint only (legacy)",
      );
    }

    if (!issueByFingerprint.has(issue.fingerprint)) {
      issueByFingerprint.set(issue.fingerprint, issue);
    }
  }

  // Jira-imported findings are only a local cache of the linked issue's
  // scanner details. Refresh those fields on sync so old records (for
  // example, a pip-audit package name stored as file_path) inherit corrected
  // source paths and stable advisory IDs from the current Jira description.
  for (const [fingerprint, issue] of issueByFingerprint) {
    const existing = allFindings.find((finding) => finding.fingerprint === fingerprint && finding.source === "jira_import");
    if (!existing) continue;
    const { error: refreshError } = await supabase.from("findings").update({
      external_id: issue.externalId ?? existing.external_id,
      component: issue.component ?? existing.component,
      file_path: issue.filePath ?? existing.file_path,
      finding_type: issue.findingType ?? existing.finding_type,
      source_status: issue.sourceStatus ?? null,
      date_found: issue.dateFound ?? null,
      description: issue.description ?? null,
      fix_available: issue.fixAvailable ?? null,
      source_url: issue.sourceUrl ?? null,
      affected_packages: issue.affectedPackages ?? issue.component ?? null,
      current_versions: issue.currentVersions ?? null,
      fixed_versions: issue.fixedVersions ?? null,
      recommendations: issue.recommendations ?? null,
      remediation_guidance: issue.recommendations ?? null,
    }).eq("id", existing.id).eq("project_id", projectId);
    if (refreshError) {
      logger.error({ err: refreshError, findingId: existing.id, issueKey: issue.key }, "Could not refresh Jira-imported finding details");
    }
  }
  if (issueByFingerprint.size === 0) return { reconciled: 0, imported: 0 };

  let reconciled = 0;
  for (const finding of candidates) {
    const issue = issueByFingerprint.get(finding.fingerprint);
    if (!issue) continue;

    const { data: ticket, error: rpcError } = await supabase.rpc(rpcName, {
      p_project_id: projectId,
      p_finding_id: finding.id,
      p_title: finding.title,
      p_service: finding.service,
      p_severity: finding.severity,
      p_due_date: finding.sla_due_date,
    });
    if (rpcError || !ticket) {
      logger.error({ err: rpcError, findingId: finding.id }, "Could not claim a ticket during Jira reconciliation");
      continue;
    }

    const ticketRow = ticket as TicketRow;
    const { error: linkError } = await supabase
      .from("tickets")
      .update({ jira_issue_key: issue.key, jira_issue_url: issue.url })
      .eq("id", ticketRow.id);
    if (linkError) {
      logger.error({ err: linkError, ticketId: ticketRow.id }, "Could not link reconciled ticket to its Jira issue");
      continue;
    }

    reconciled++;
    await recordActivity(supabase, {
      projectId,
      actorId: actor.id,
      actorLabel: actor.label,
      eventType: "ticket",
      summary: "linked to existing Jira issue",
      linkLabel: ticketRow.key,
      linkTo: "tickets",
      meta: `${finding.title} · matched Jira issue ${issue.key} by fingerprint`,
    });
  }

  let imported = 0;
  const now = new Date();
  for (const [fingerprint, issue] of issueByFingerprint) {
    if (knownFingerprints.has(fingerprint)) continue;

    const severity = normalizeSeverity(issue.severity ?? undefined, issue.cvssScore ?? null);
    const dateFound = normalizeDate(issue.dateFound ?? undefined);
    const dueFrom = dateFound ? new Date(`${dateFound}T00:00:00Z`) : now;

    const row: FindingUpsertRow = {
      project_id: projectId,
      scan_id: null,
      fingerprint,
      external_id: issue.externalId ?? null,
      title: issue.title || `Untitled finding imported from Jira issue ${issue.key}`,
      severity,
      cvss_score: issue.cvssScore ?? null,
      cwe: issue.cwe ?? null,
      component: issue.component ?? null,
      file_path: issue.filePath ?? null,
      finding_type: issue.findingType ?? null,
      source_status: issue.sourceStatus ?? null,
      date_found: dateFound,
      description: issue.description ?? null,
      fix_available: issue.fixAvailable ?? null,
      source_url: issue.sourceUrl ?? null,
      service: issue.service ?? null,
      environment: null,
      cves: null,
      affected_packages: issue.affectedPackages ?? issue.component ?? null,
      current_versions: issue.currentVersions ?? null,
      fixed_versions: issue.fixedVersions ?? null,
      recommendations: issue.recommendations ?? null,
      bucket: "New Delta",
      confidence: 80,
      rationale: `Imported from Jira issue ${issue.key} — created by a different Bankai project sharing this Jira connection.`,
      sla_due_date: computeSlaDueDate(severity, dueFrom, slaPolicyDays),
      last_seen_at: now.toISOString(),
      remediation_guidance: null,
      line_start: null,
      line_end: null,
      commit_sha: null,
      source: "jira_import",
    };

    // Upsert (not insert) purely as a concurrency backstop against a
    // same-project race with another reconcile run — not because duplicates
    // are expected in the common case.
    const { data: newFinding, error: insertError } = await supabase
      .from("findings")
      .upsert(row, { onConflict: "project_id,fingerprint" })
      .select("id, title, service, severity, sla_due_date")
      .single();
    if (insertError || !newFinding) {
      logger.error({ err: insertError, fingerprint }, "Could not import a finding from a Jira issue during reconciliation");
      continue;
    }

    const { data: ticket, error: rpcError } = await supabase.rpc(rpcName, {
      p_project_id: projectId,
      p_finding_id: newFinding.id,
      p_title: newFinding.title,
      p_service: newFinding.service,
      p_severity: newFinding.severity,
      p_due_date: newFinding.sla_due_date,
    });
    if (rpcError || !ticket) {
      logger.error({ err: rpcError, findingId: newFinding.id }, "Could not claim a ticket for a Jira-imported finding");
      continue;
    }

    const ticketRow = ticket as TicketRow;
    const { error: linkError } = await supabase
      .from("tickets")
      .update({ jira_issue_key: issue.key, jira_issue_url: issue.url })
      .eq("id", ticketRow.id);
    if (linkError) {
      logger.error({ err: linkError, ticketId: ticketRow.id }, "Could not link an imported ticket to its Jira issue");
      continue;
    }

    imported++;
    await recordActivity(supabase, {
      projectId,
      actorId: actor.id,
      actorLabel: actor.label,
      eventType: "ticket",
      summary: "imported from Jira",
      linkLabel: ticketRow.key,
      linkTo: "tickets",
      meta: `${newFinding.title} · imported from Jira issue ${issue.key} — no matching local finding existed`,
    });
  }

  return { reconciled, imported };
}

export interface UpdateTicketsForChangedFindingsInput {
  projectId: string;
  findingIds: string[];
  jira: JiraCredentials | null;
  slaPolicyDays: SlaPolicyDays;
}

interface FindingChangeSnapshot {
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
}

interface ChangedTicketRow {
  id: string;
  title: string;
  service: string | null;
  severity: Severity;
  due_date: string | null;
  jira_issue_key: string | null;
  findings: FindingChangeSnapshot | FindingChangeSnapshot[] | null;
}

// Called right after a scan's findings upsert (both the CSV and GitHub-AI
// paths) — for every just-upserted finding that already has a linked
// ticket, compares the finding's current mirrored fields against the
// ticket's stored copies and propagates any drift, both to Bankai's own
// ticket row and (best-effort) to the linked Jira issue. Deliberately not
// gated by the "Changed" bucket — bucket classification (planIngest() in
// csv-ingest.ts) only flags severity/CVSS drift, but title/service/due-date
// drift is just as real and just as worth pushing. tickets.finding_id is
// UNIQUE, so this is a cheap 1:1 lookup, not a search.
export async function updateTicketsForChangedFindings(
  supabase: SupabaseClient,
  input: UpdateTicketsForChangedFindingsInput,
): Promise<{ updated: number }> {
  const { projectId, findingIds, jira, slaPolicyDays } = input;
  if (findingIds.length === 0) return { updated: 0 };

  const { data: rows, error } = await supabase
    .from("tickets")
    .select(
      "id, title, service, severity, due_date, jira_issue_key, finding_id, findings ( id, fingerprint, title, service, severity, sla_due_date, external_id, rationale, cvss_score, cwe, component, file_path, finding_type, source_status, date_found, description, fix_available, source_url, environment, cves, affected_packages, current_versions, fixed_versions, recommendations, remediation_guidance, commit_sha, line_start, line_end )",
    )
    .eq("project_id", projectId)
    .in("finding_id", findingIds);

  if (error) {
    logger.error({ err: error, projectId }, "Could not load tickets to check for finding-change propagation");
    return { updated: 0 };
  }

  const formatContext = await loadTicketFormatContext(supabase, projectId);
  let updated = 0;
  for (const row of (rows ?? []) as ChangedTicketRow[]) {
    const finding = Array.isArray(row.findings) ? row.findings[0] : row.findings;
    if (!finding) continue;

    const changed =
      finding.title !== row.title ||
      finding.service !== row.service ||
      finding.severity !== row.severity ||
      finding.sla_due_date !== row.due_date;
    if (!changed) continue;

    const { error: updateError } = await supabase
      .from("tickets")
      .update({ title: finding.title, service: finding.service, severity: finding.severity, due_date: finding.sla_due_date })
      .eq("id", row.id);
    if (updateError) {
      logger.error({ err: updateError, ticketId: row.id }, "Could not propagate finding changes to ticket");
      continue;
    }
    updated++;

    if (jira && row.jira_issue_key) {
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
      const ok = await updateIssue(jira, row.jira_issue_key, {
        title: `[${finding.service ?? "Unassigned"}] ${finding.title}`,
        description,
        severity: finding.severity,
        dueDate: finding.sla_due_date,
      });
      await supabase
        .from("tickets")
        .update({ jira_sync_error: ok ? null : "Could not update the linked Jira issue with the latest finding details." })
        .eq("id", row.id);
    }
  }

  return { updated };
}
