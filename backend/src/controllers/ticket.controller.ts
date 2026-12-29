import type { Request, Response } from "express";
import { AUTO_FIX_RESET } from "../modules/remediation/auto-fix.js";
import { loadPipelineTicketStates } from "../modules/quincy/index.js";
import { recordActivity } from "../lib/activity.js";
import { closePullRequest, deleteBranch, getPullRequest, GithubApiError } from "../modules/integrations/github/github.js";
import { HttpError } from "../lib/http-error.js";
import {
  addIssueToSprint,
  buildFindingDescription,
  createIssue,
  getTargetSprintId,
  getIssueSnapshot,
  JiraApiError,
  transitionIssue,
} from "../modules/integrations/jira/jira.js";
import { logger } from "../lib/logger.js";
import { enqueueFixPrResume } from "../lib/queue.js";
import { requireRole } from "../lib/roles.js";
import { isReplaced } from "../modules/findings/replaced.js";
import { computeSlaStatus, ttrStatusLabel } from "../modules/findings/sla.js";
import { createUserScopedSupabaseClient, supabaseAdmin } from "../lib/supabase.js";
import type { Severity, TicketStatus } from "../modules/findings/finding-types.js";
import { reconciledTicketStatus } from "../modules/tickets/ticket-status-sync.js";
import { loadGithubCreds } from "../modules/integrations/github/credentials.js";
import { loadJiraCreds } from "../modules/integrations/jira/credentials.js";
import { createTicketForFinding, type FindingForTicket } from "../modules/tickets/create-ticket.js";
import { reconcileJiraTickets } from "../modules/tickets/jira-sync.js";
import { closeTicketsForResolvedFindings, markTicketPrClosedWithoutMerge, markTicketPrMerged, repairPrematureDoneTickets, reopenTicket } from "../modules/tickets/lifecycle.js";
import { maybeEnqueueFixPrJob } from "../modules/tickets/start-remediation.js";
import { countOpenFindingsForService, loadTicketFormatContext, resolveRecommendations } from "../modules/tickets/ticket-format.js";
import { SELECT_TICKET, toPublicTicket, type TicketRow } from "../modules/tickets/ticket.js";
import { displayNameFromUser } from "../lib/user-display.js";
import type { CreateTicketsInput, UpdateTicketInput } from "../schemas/ticket.schema.js";

function userScopedClient(req: Request) {
  return createUserScopedSupabaseClient(req.accessToken as string);
}

export async function listTickets(req: Request, res: Response): Promise<void> {
  const supabase = userScopedClient(req);
  await repairPrematureDoneTickets(supabase, req.project!.id);
  let query = supabase.from("tickets").select(SELECT_TICKET).eq("project_id", req.project!.id);

  const { service, severity, status } = req.query;
  if (typeof service === "string" && service !== "all") query = query.eq("service", service);
  if (typeof severity === "string" && severity !== "all") query = query.eq("severity", severity);
  if (typeof status === "string" && status !== "all") query = query.eq("status", status);

  const { data, error } = await query.order("created_at", { ascending: false });
  if (error) {
    throw new HttpError(500, "Could not load tickets.");
  }

  const tickets = data as TicketRow[];
  const pipelineState = await loadPipelineTicketStates(req.project!.id);

  res.status(200).json({ tickets: await Promise.all(tickets.map(async (ticket) => ({
    ...toPublicTicket(ticket),
    pipeline: await pipelineState(ticket),
  }))) });
}

export async function createTickets(req: Request, res: Response): Promise<void> {
  const project = req.project!;
  requireRole(project.myRole, ["owner", "admin", "editor"]);
  const { findingIds } = req.body as CreateTicketsInput;
  const supabase = userScopedClient(req);

  logger.info({ projectId: project.id, findingIdCount: findingIds.length, findingIds }, "createTickets received finding IDs");

  const { data: findings, error: findingsError } = await supabase
    .from("findings")
    .select(
      "id, fingerprint, title, service, severity, sla_due_date, external_id, rationale, cvss_score, cwe, component, file_path, finding_type, source_status, date_found, description, fix_available, source_url, environment, cves, affected_packages, current_versions, fixed_versions, recommendations, remediation_guidance, commit_sha, line_start, line_end, source, tickets ( id, status, github_pr_number, github_pr_state )",
    )
    .eq("project_id", project.id)
    .in("id", findingIds);

  if (findingsError) {
    throw new HttpError(500, "Could not load the selected findings.");
  }

  const loadedFindings = findings ?? [];
  const loadedIds = new Set(loadedFindings.map((finding) => finding.id));
  const missingIds = findingIds.filter((id) => !loadedIds.has(id));
  logger.info(
    { projectId: project.id, requestedCount: findingIds.length, loadedCount: loadedFindings.length, missingIds },
    "createTickets loaded findings",
  );

  const jiraCreds = await loadJiraCreds(supabase, project.id);
  const targetSprintId = jiraCreds ? await getTargetSprintId(jiraCreds.creds, jiraCreds.projectKey) : null;
  const jira = jiraCreds ? { ...jiraCreds, targetSprintId } : null;
  const github = await loadGithubCreds(supabase, project.id);
  logger.info(
    { projectId: project.id, githubConnected: Boolean(github), jiraConnected: Boolean(jira) },
    "createTickets integration status",
  );
  const formatContext = await loadTicketFormatContext(supabase, project.id);

  const created: ReturnType<typeof toPublicTicket>[] = [];
  const skipped: string[] = [];
  const queued: string[] = [];
  const failed: string[] = [];
  const actorLabel = displayNameFromUser(req.user!);

  for (const finding of loadedFindings) {
    const tickets = Array.isArray(finding.tickets) ? finding.tickets : finding.tickets ? [finding.tickets] : [];
    const alreadyTicketed = tickets.length > 0;
    if (!alreadyTicketed && isReplaced(finding)) {
      skipped.push(finding.id);
      continue;
    }
    logger.info(
      {
        projectId: project.id,
        findingId: finding.id,
        source: finding.source,
        alreadyTicketed,
        ticketIds: tickets.map((ticket) => ticket?.id).filter(Boolean),
        filePath: finding.file_path,
        externalId: finding.external_id,
      },
      "createTickets processing finding",
    );
    if (alreadyTicketed) {
      skipped.push(finding.id);
      for (const ticket of tickets) {
        if (!ticket) continue;
        if (ticket.github_pr_state === "merged") continue;
        if (ticket.github_pr_number != null && ticket.github_pr_state === "open") { skipped.push(finding.id); continue; }
        if (ticket.github_pr_number != null) {
          await supabase.from("tickets").update({ github_pr_error: "The previous pull request is closed. Use Redo fix on the ticket to have Bankai write a new one." }).eq("id", ticket.id);
          failed.push(finding.id);
          continue;
        }
        logger.info({ projectId: project.id, findingId: finding.id, ticketId: ticket.id }, "createTickets calling maybeEnqueueFixPrJob for existing ticket");
        const enqueued = await maybeEnqueueFixPrJob(ticket.id, project.id, finding.source, String(req.id));
        (enqueued ? queued : failed).push(finding.id);
        logger.info({ projectId: project.id, findingId: finding.id, ticketId: ticket.id, enqueued }, "createTickets existing-ticket enqueue result");
      }
      continue;
    }

    const { ticket, remediationQueued } = await createTicketForFinding(supabase, {
      requestId: String(req.id),
      projectId: project.id,
      finding: finding as FindingForTicket,
      jira,
      github,
      actor: { id: req.user!.id, label: actorLabel },
      rpcName: "create_project_ticket",
      formatContext,
      slaPolicyDays: project.slaPolicyDays,
    });
    created.push(ticket);
    (remediationQueued ? queued : failed).push(finding.id);
  }

  res.status(201).json({ tickets: created, skipped, queued, failed });
}

// Three-way, but all of it only runs when this is called (there's no
// webhook — that would need a publicly reachable HTTPS endpoint, which a
// local dev backend doesn't have):
//  - a ticket never linked to Jira (created before Jira was connected, or
//    whose automatic sync at creation time failed) gets a fresh issue created;
//  - a ticket whose linked issue still exists gets its current Jira status
//    pulled back into Bankai;
//  - a ticket whose linked issue was deleted directly in Jira is removed
//    from Bankai entirely (not recreated) — this frees its finding to be
//    re-added from AI Triage as a brand-new ticket/issue, rather than
//    silently resurrecting one the user deliberately deleted.
// Best-effort per ticket, same as createTickets.
export async function syncTickets(req: Request, res: Response): Promise<void> {
  const project = req.project!;
  requireRole(project.myRole, ["owner", "admin", "editor"]);
  const supabase = userScopedClient(req);

  const jira = await loadJiraCreds(supabase, project.id);
  if (!jira) {
    throw new HttpError(422, "Connect Jira in Settings before syncing tickets.");
  }

  const actorLabel = displayNameFromUser(req.user!);

  // Catches tickets whose finding was resolved before this fix existed (or
  // any other drift) — same close logic a scan now runs automatically. A
  // ticket this closes will just be re-checked as a harmless no-op by the
  // per-ticket loop below (already "Done", its Jira issue already transitioned).
  const { data: resolvedFindings } = await supabase
    .from("findings")
    .select("id")
    .eq("project_id", project.id)
    .eq("bucket", "Resolved");
  await closeTicketsForResolvedFindings(supabase, {
    projectId: project.id,
    resolvedFindingIds: (resolvedFindings ?? []).map((f) => f.id),
    jira: jira.creds,
  });

  // Best-effort: catches Jira issues that already exist for findings this
  // project knows about (e.g. created by a different Bankai project/account
  // pointed at this same Jira project) but have no Bankai ticket yet, so
  // syncing repeatedly over time keeps picking up new matches as this
  // project accumulates findings — not just at initial connect time.
  const { reconciled, imported } = await reconcileJiraTickets(supabase, {
    projectId: project.id,
    jira: { creds: jira.creds, projectKey: jira.projectKey },
    actor: { id: req.user!.id, label: actorLabel },
    rpcName: "create_project_ticket",
    slaPolicyDays: project.slaPolicyDays,
  });

  const targetSprintId = await getTargetSprintId(jira.creds, jira.projectKey);
  const github = await loadGithubCreds(supabase, project.id);
  const formatContext = await loadTicketFormatContext(supabase, project.id);

  // Manual fallback for merge detection, folded into the same "Sync with
  // Jira" action rather than a separate button: if GitHub's pull_request
  // webhook can't reach this backend (most commonly local dev with no
  // publicly reachable BACKEND_PUBLIC_URL, so no webhook was ever
  // registered at all — see github.controller.ts's persistGithubConnection),
  // this polls every open-PR ticket's real GitHub state and applies the
  // same transitions the webhook would have. Skipped entirely if GitHub
  // isn't connected — this sync only ever requires Jira.
  let prMerged = 0;
  let prClosed = 0;
  let prFailed = 0;
  const openPrTickets = new Set<string>();
  if (github) {
    const { data: prRows } = await supabase
      .from("tickets")
      .select("id, github_pr_number")
      .eq("project_id", project.id)
      .not("github_pr_number", "is", null);

    for (const row of prRows ?? []) {
      if (row.github_pr_number == null) continue;
      try {
        const pr = await getPullRequest(github.creds, row.github_pr_number);
        if (!pr) continue; // PR no longer reachable — leave the ticket as-is
        if (pr.merged) {
          const completed = await markTicketPrMerged(supabase, { projectId: project.id, prNumber: row.github_pr_number });
          if (completed) prMerged++;
          else prFailed++;
        } else if (pr.state === "closed") {
          await markTicketPrClosedWithoutMerge(supabase, { projectId: project.id, prNumber: row.github_pr_number });
          prClosed++;
        } else if (pr.state === "open") {
          openPrTickets.add(row.id);
        }
      } catch (err) {
        const message = err instanceof GithubApiError ? err.message : "Could not check this ticket's pull request status.";
        logger.error({ err, message, ticketId: row.id }, "GitHub PR status sync failed for a ticket");
      }
    }
  }

  const { data: rows, error } = await supabase
    .from("tickets")
    .select(
      "id, key, title, service, severity, status, due_date, jira_issue_key, github_branch_name, github_pr_number, github_pr_state, finding_id, findings ( fingerprint, external_id, rationale, cvss_score, cwe, component, file_path, finding_type, source_status, date_found, description, fix_available, source_url, environment, cves, affected_packages, current_versions, fixed_versions, recommendations, remediation_guidance, commit_sha, line_start, line_end, source )",
    )
    .eq("project_id", project.id);

  if (error) {
    throw new HttpError(500, "Could not load tickets to sync.");
  }

  let synced = 0;
  let failed = 0;
  let statusPulled = 0;
  let removed = 0;

  for (const row of rows ?? []) {
    const findingRel = Array.isArray(row.findings) ? row.findings[0] : row.findings;

    if (row.jira_issue_key) {
      const snapshot = await getIssueSnapshot(jira.creds, row.jira_issue_key);
      if (snapshot.exists) {
        // Pull non-Done status changes made directly in Jira. Never inherit
        // Done from Jira alone — a linked issue may be Done for another
        // Bankai project's resolution (or a manual close) while this
        // finding is still open. Only closeTicketsForResolvedFindings
        // (finding Resolved) may mark a ticket Done.
        const nextStatus = reconciledTicketStatus(row.status as TicketStatus, snapshot.status, openPrTickets.has(row.id), {
          githubBranchName: row.github_branch_name,
          githubPrNumber: row.github_pr_number,
          githubPrState: row.github_pr_state,
        });
        const statusColumns = nextStatus !== row.status ? { status: nextStatus } : null;
        if (openPrTickets.has(row.id) && snapshot.status !== nextStatus) {
          const transitioned = await transitionIssue(jira.creds, row.jira_issue_key, nextStatus);
          if (!transitioned) {
            failed++;
            logger.warn({ ticketId: row.id }, "Could not reconcile Jira status with the open pull request");
          }
        }
        if (statusColumns) statusPulled++;
        if (statusColumns) {
          await supabase
            .from("tickets")
            .update(statusColumns)
            .eq("id", row.id);
        }
        if (!row.github_branch_name) {
          await maybeEnqueueFixPrJob(row.id, project.id, findingRel?.source ?? null);
        }
        continue;
      }

      const { error: deleteError, count } = await supabase
        .from("tickets")
        .delete({ count: "exact" })
        .eq("id", row.id);
      if (deleteError || !count) {
        logger.error({ err: deleteError, ticketId: row.id }, "Could not remove ticket for a deleted Jira issue");
        failed++;
        continue;
      }

      removed++;
      await recordActivity(supabase, {
        projectId: project.id,
        actorId: req.user!.id,
        actorLabel,
        eventType: "ticket",
        summary: "removed",
        linkLabel: row.key,
        linkTo: "tickets",
        meta: `${row.title} · linked Jira issue ${row.jira_issue_key} was deleted`,
      });
      continue;
    }

    if (!findingRel) {
      logger.error({ ticketId: row.id, findingId: row.finding_id }, "Ticket's finding relation missing during Jira sync");
      failed++;
      continue;
    }
    const summary = `[${row.service ?? "Unassigned"}] ${row.title}`;
    const findingCount = await countOpenFindingsForService(supabase, project.id, row.service);
    const ttrStatus = ttrStatusLabel(computeSlaStatus(row.severity as Severity, row.due_date, project.slaPolicyDays));
    const description = buildFindingDescription({
      id: row.finding_id,
      fingerprint: findingRel.fingerprint,
      externalId: findingRel?.external_id ?? null,
      title: row.title,
      severity: row.severity as Severity,
      cvssScore: findingRel?.cvss_score ?? null,
      cwe: findingRel?.cwe ?? null,
      component: findingRel?.component ?? null,
      filePath: findingRel?.file_path ?? null,
      findingType: findingRel?.finding_type ?? null,
      sourceStatus: findingRel?.source_status ?? null,
      dateFound: findingRel?.date_found ?? null,
      description: findingRel?.description ?? findingRel?.rationale ?? null,
      fixAvailable: findingRel?.fix_available ?? null,
      sourceUrl: findingRel?.source_url ?? null,
      commitSha: findingRel?.commit_sha ?? null,
      lineStart: findingRel?.line_start ?? null,
      lineEnd: findingRel?.line_end ?? null,
      teamName: formatContext.teamName,
      service: row.service,
      environment: findingRel?.environment ?? null,
      findingCount,
      ttrStatus,
      cves: findingRel?.cves ?? null,
      repository: formatContext.repository,
      affectedPackages: findingRel?.affected_packages ?? null,
      currentVersions: findingRel?.current_versions ?? null,
      fixedVersions: findingRel?.fixed_versions ?? null,
      recommendations: resolveRecommendations(
        findingRel?.recommendations ?? null,
        findingRel?.remediation_guidance ?? null,
        findingRel?.fix_available ?? null,
      ),
    });

    try {
      const issue = await createIssue(jira.creds, {
        projectKey: jira.projectKey,
        title: summary,
        description,
        severity: row.severity as Severity,
        dueDate: row.due_date,
      });
      if (targetSprintId) {
        const sprintResult = await addIssueToSprint(jira.creds, targetSprintId, issue.key);
        if (!sprintResult.ok) {
          logger.error(
            { status: sprintResult.status, message: sprintResult.message, ticketId: row.id, issueKey: issue.key, sprintId: targetSprintId },
            "Jira issue was created but could not be added to the target sprint",
          );
        }
      }
      await supabase
        .from("tickets")
        .update({
          jira_issue_key: issue.key,
          jira_issue_url: issue.url,
          jira_sync_error: null,
        })
        .eq("id", row.id);
      await maybeEnqueueFixPrJob(row.id, project.id, findingRel.source);
      synced++;
    } catch (err) {
      const message = err instanceof JiraApiError ? err.message : "Could not create a Jira issue for this ticket.";
      logger.error({ err, ticketId: row.id }, "Jira sync failed");
      await supabase.from("tickets").update({ jira_sync_error: message }).eq("id", row.id);
      failed++;
    }
  }

  if (synced > 0 || statusPulled > 0 || prMerged > 0 || prClosed > 0) {
    const prPart = prMerged > 0 || prClosed > 0 ? ` · ${prMerged} PR(s) merged, ${prClosed} closed without merge` : "";
    await recordActivity(supabase, {
      projectId: project.id,
      actorId: req.user!.id,
      actorLabel,
      eventType: "ticket",
      summary: "synced with Jira",
      meta: `${synced} ticket(s) created, ${statusPulled} status update(s) pulled${failed > 0 ? `, ${failed} failed` : ""}${prPart}`,
    });
  }

  res.status(200).json({ synced, failed, statusPulled, removed, reconciled, imported, prMerged, prClosed, prFailed });
}

export async function updateTicket(req: Request, res: Response): Promise<void> {
  requireRole(req.project!.myRole, ["owner", "admin", "editor"]);
  const { status } = req.body as UpdateTicketInput;
  const supabase = userScopedClient(req);

  const { data: current, error: loadError } = await supabase
    .from("tickets")
    .select(
      "id, key, github_pr_number, github_pr_state, github_branch_name, jira_issue_key, findings ( fingerprint, cwe, file_path, bucket, source )",
    )
    .eq("id", req.params.ticketId)
    .eq("project_id", req.project!.id)
    .maybeSingle();
  if (loadError) {
    throw new HttpError(500, "Could not load this ticket.");
  }
  if (!current) {
    throw new HttpError(404, "Ticket not found");
  }

  const findingRel = Array.isArray(current.findings) ? current.findings[0] : current.findings;
  const finding = findingRel as
    | {
        fingerprint: string;
        cwe: string | null;
        file_path: string | null;
        bucket: string | null;
        source: "csv" | "github_ai" | "jira_import" | null;
      }
    | null
    | undefined;
  // Done requires a merged fix PR for automated tickets.
  // Manual PATCH must not close a ticket that still has open
  // work — use reopenTicket to go the other direction.
  if (status === "Done") {
    const resolvedSignal = current.github_pr_state === "merged" || current.github_pr_state === "resolved_externally";
    if (!resolvedSignal) {
      throw new HttpError(
        422,
        "An automated ticket can only be marked Done after its fix pull request has merged.",
      );
    }
  }

  // Assignment explicitly requests remediation; a scanner omission must not
  // prevent the worker from validating the stored finding against the repo.

  const { data, error } = await supabase
    .from("tickets")
    .update({ status })
    .eq("id", req.params.ticketId)
    .eq("project_id", req.project!.id)
    .select(SELECT_TICKET)
    .maybeSingle();

  if (error) {
    throw new HttpError(500, "Could not update this ticket.");
  }
  if (!data) {
    throw new HttpError(404, "Ticket not found");
  }

  const ticketRow = data as TicketRow;

  if (status === "In Progress" && ticketRow.github_pr_number == null) {
    await maybeEnqueueFixPrJob(ticketRow.id, req.project!.id, finding?.source ?? null);
  }

  // Best-effort — a missing/mismatched Jira transition must not fail the
  // status update in Bankai.
  if (ticketRow.jira_issue_key) {
    const jira = await loadJiraCreds(supabase, req.project!.id);
    if (jira) {
      void transitionIssue(jira.creds, ticketRow.jira_issue_key, status);
    }
  }

  res.status(200).json({ ticket: toPublicTicket(ticketRow) });
}

export async function reopenTicketHandler(req: Request, res: Response): Promise<void> {
  requireRole(req.project!.myRole, ["owner", "admin", "editor"]);
  const supabase = userScopedClient(req);
  const ticketRow = await reopenTicket(supabase, {
    projectId: req.project!.id,
    ticketId: req.params.ticketId as string,
    actor: { id: req.user!.id, label: displayNameFromUser(req.user!) },
  });
  res.status(200).json({ ticket: toPublicTicket(ticketRow) });
}

// Manual "run Bankai's fix again" for a ticket. Two cases:
//  - fix generation failed before a pull request existed: clear the error and
//    re-queue the worker on the existing branch (the original escape hatch);
//  - a pull request already exists (open, closed, or merged without a confirmed fix): close it,
//    delete its branch, reset every PR/CI/CD column so the ticket looks freshly
//    created, then re-queue. The worker recreates the branch from the current
//    default branch, generates a new fix, opens a new PR, and starts the
//    pipeline again. Earlier pipeline runs stay in history.
export async function retryTicketFix(req: Request, res: Response): Promise<void> {
  requireRole(req.project!.myRole, ["owner", "admin", "editor"]);
  const supabase = userScopedClient(req);
  const projectId = req.project!.id;

  const { data, error } = await supabase
    .from("tickets")
    .select("id, key, status, jira_issue_key, github_branch_name, github_pr_number, github_pr_state, github_pr_error")
    .eq("id", req.params.ticketId)
    .eq("project_id", projectId)
    .maybeSingle();

  if (error) {
    throw new HttpError(500, "Could not retry this ticket's fix generation.");
  }
  if (!data) {
    throw new HttpError(404, "Ticket not found");
  }
  const merged = data.github_pr_state === "merged";
  if (data.status === "Done") {
    throw new HttpError(422, "This ticket is Done. Reopen the ticket if the vulnerability came back.");
  }
  if (merged && !data.github_pr_error) {
    throw new HttpError(422, "This ticket's fix is merged. Bankai confirms it in the next complete scan of the default branch.");
  }

  if (data.github_pr_number == null) {
    if (!data.github_pr_error) {
      throw new HttpError(422, "Bankai is still working on this ticket's fix.");
    }
    const { error: updateError } = await supabase
      .from("tickets")
      .update({ status: "In Progress", github_pr_error: null })
      .eq("id", data.id);
    if (updateError) {
      throw new HttpError(500, "Could not retry this ticket's fix generation.");
    }
    await enqueueFixPrResume({ ticketId: data.id, projectId, requestId: String(req.id) });
    res.status(202).json({ queued: true });
    return;
  }

  const prNumber = data.github_pr_number as number;
  const github = await loadGithubCreds(supabase, projectId);
  if (!github) {
    throw new HttpError(409, "Reconnect the GitHub repository before redoing this fix.");
  }

  // GitHub first: if this fails nothing in Bankai has changed yet.
  try {
    if (data.github_pr_state !== "closed" && !merged) {
      await closePullRequest(
        github.creds,
        prNumber,
        "Bankai is generating a fresh fix for this vulnerability, so this pull request was closed. A new pull request will replace it.",
      );
    }
  } catch (err) {
    logger.error({ err, ticketId: data.id, prNumber }, "Could not close the previous remediation PR");
    throw new HttpError(502, err instanceof GithubApiError ? err.message : "Could not close the previous pull request on GitHub.");
  }
  if (data.github_branch_name && !(await deleteBranch(github.creds, data.github_branch_name))) {
    // The worker would otherwise reuse a branch that still carries the old fix.
    throw new HttpError(502, `${merged ? "Left merged" : "Closed"} PR #${prNumber}, but could not delete branch ${data.github_branch_name}. Delete it in GitHub, then redo the fix.`);
  }

  // Guarded on the PR number so a concurrent redo or webhook can't be clobbered.
  const { data: reset, error: resetError } = await supabase
    .from("tickets")
    .update({
      status: "In Progress",
      github_branch_name: null,
      github_branch_url: null,
      github_branch_error: null,
      github_pr_number: null,
      github_pr_url: null,
      github_pr_state: null,
      github_pr_error: null,
      github_pr_low_confidence: false,
      github_fix_commit_sha: null,
      security_verified_commit_sha: null,
      ci_status: null,
      ci_run_url: null,
      ci_error: null,
      ci_fix_attempt: 1,
      cd_status: "not_configured",
      cd_verification_status: "not_configured",
      cd_verification_environment: null,
      cd_verification_error: null,
      cd_run_url: null,
      cd_error: null,
      cd_target_url: null,
      ...AUTO_FIX_RESET,
    })
    .eq("id", data.id)
    .eq("project_id", projectId)
    .eq("github_pr_number", prNumber)
    .select("id")
    .maybeSingle();
  if (resetError || !reset) {
    logger.error({ err: resetError, ticketId: data.id, prNumber }, "Could not reset ticket for a fix redo");
    throw new HttpError(409, "This ticket changed while redoing the fix. Refresh and try again.");
  }

  const { error: runsError } = await supabaseAdmin
    .from("pipeline_runs")
    .update({ status: "cancelled", conclusion: "cancelled", completed_at: new Date().toISOString() })
    .eq("ticket_id", data.id)
    .eq("project_id", projectId)
    .in("status", ["queued", "in_progress"]);
  if (runsError) {
    logger.error({ err: runsError, ticketId: data.id }, "Could not cancel pipeline runs for the superseded PR");
  }

  await enqueueFixPrResume({ ticketId: data.id, projectId, requestId: String(req.id) });

  if (data.jira_issue_key) {
    try {
      const jira = await loadJiraCreds(supabase, projectId);
      if (jira) void transitionIssue(jira.creds, data.jira_issue_key as string, "In Progress");
    } catch (err) {
      logger.error({ err, ticketId: data.id }, "Could not move the Jira issue back to In Progress");
    }
  }

  await recordActivity(supabase, {
    projectId,
    actorId: req.user!.id,
    actorLabel: displayNameFromUser(req.user!),
    eventType: "ticket",
    summary: "asked Bankai to redo the fix for",
    linkLabel: data.key as string,
    linkTo: "tickets",
    meta: `${merged ? "The scan did not confirm merged" : "Closed"} PR #${prNumber}; a new fix and pull request are on the way.`,
  });

  res.status(202).json({ queued: true });
}
