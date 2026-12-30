import type { Request, Response } from "express";
import { HttpError } from "../lib/http-error.js";
import { requireRole } from "../lib/roles.js";
import { isOpen, isReplaced } from "../modules/findings/replaced.js";
import { computeSlaStatus, type SlaPolicyDays } from "../modules/findings/sla.js";
import { createUserScopedSupabaseClient } from "../lib/supabase.js";
import type { Bucket, Severity, TicketStatus } from "../modules/findings/finding-types.js";
import { repairPrematureDoneTickets } from "../modules/tickets/lifecycle.js";
import { toSarif, type SarifFinding } from "../modules/schrift/reporting/sarif.js";
import type { ScannerRun } from "../modules/schrift/index.js";
import type { UpdateFindingInput } from "../schemas/finding.schema.js";

function userScopedClient(req: Request) {
  return createUserScopedSupabaseClient(req.accessToken as string);
}

interface FindingRow {
  id: string;
  external_id: string | null;
  title: string;
  service: string | null;
  severity: Severity;
  cvss_score: number | null;
  cwe: string | null;
  component: string | null;
  file_path: string | null;
  finding_type: string | null;
  bucket: Bucket;
  confidence: number;
  rationale: string | null;
  description: string | null;
  fix_available: string | null;
  source_url: string | null;
  date_found: string | null;
  sla_due_date: string | null;
  first_seen_at: string;
  created_at: string;
  last_seen_at: string;
  source: "csv" | "github_ai" | "jira_import";
  remediation_guidance: string | null;
  line_start: number | null;
  line_end: number | null;
  commit_sha: string | null;
  source_status: string | null;
  tickets: { id: string; key: string; status: TicketStatus }[] | { id: string; key: string; status: TicketStatus } | null;
}

function toPublicFinding(row: FindingRow, policyDays: SlaPolicyDays) {
  const ticket = Array.isArray(row.tickets) ? row.tickets[0] : row.tickets;
  const evidence = [
    row.component && `component: ${row.component}`,
    row.file_path && `path: ${row.file_path}`,
    row.cwe && `cwe: ${row.cwe}`,
    row.source_url && `reference: ${row.source_url}`,
  ]
    .filter(Boolean)
    .join("\n");

  return {
    id: row.id,
    externalId: row.external_id,
    title: row.title,
    service: row.service ?? "Unassigned",
    severity: row.severity,
    cvssScore: row.cvss_score,
    sla: computeSlaStatus(row.severity, row.sla_due_date, policyDays),
    slaDueDate: row.sla_due_date,
    bucket: row.bucket,
    replaced: isReplaced(row),
    notDetectedInLatestScan: false,
    confidence: row.confidence,
    firstSeen: row.first_seen_at,
    dateFound: row.date_found,
    findingType: row.finding_type,
    description: row.description,
    evidence,
    rationale: row.rationale,
    fixAvailable: row.fix_available,
    sourceUrl: row.source_url,
    ticketId: ticket?.id ?? null,
    ticketKey: ticket?.key ?? null,
    ticketStatus: ticket?.status ?? null,
    createdAt: row.created_at,
    source: row.source,
    remediationGuidance: row.remediation_guidance,
    lineStart: row.line_start,
    lineEnd: row.line_end,
    commitSha: row.commit_sha,
  };
}

const SELECT_FINDING =
  "id, external_id, title, service, severity, cvss_score, cwe, component, file_path, finding_type, bucket, confidence, rationale, description, fix_available, source_url, date_found, sla_due_date, first_seen_at, created_at, last_seen_at, source, source_status, remediation_guidance, line_start, line_end, commit_sha, tickets ( id, key, status )";

export async function listFindings(req: Request, res: Response): Promise<void> {
  if (req.query.format === "sarif") return exportSarif(req, res);
  const supabase = userScopedClient(req);
  await repairPrematureDoneTickets(supabase, req.project!.id);
  let query = supabase
    .from("findings")
    .select(SELECT_FINDING)
    .eq("project_id", req.project!.id)
    .neq("source", "jira_import");

  const { service, severity, bucket } = req.query;
  if (typeof service === "string" && service !== "all") query = query.eq("service", service);
  if (typeof severity === "string" && severity !== "all") query = query.eq("severity", severity);
  if (typeof bucket === "string" && bucket !== "all") query = query.eq("bucket", bucket);

  const { data, error } = await query.order("created_at", { ascending: false });
  if (error) {
    throw new HttpError(500, "Could not load findings.");
  }

  const { data: latestScan, error: latestScanError } = await supabase
    .from("scans")
    .select("created_at")
    .eq("project_id", req.project!.id)
    .eq("source", "github_ai")
    .eq("status", "Done")
    .eq("scan_complete", true)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (latestScanError) throw new HttpError(500, "Could not check the latest completed repository scan.");

  const latestScanAt = latestScan?.created_at ? new Date(latestScan.created_at).getTime() : null;
  let findings = (data as unknown as FindingRow[]).map((row) => ({
    ...toPublicFinding(row, req.project!.slaPolicyDays),
    notDetectedInLatestScan: !isReplaced(row) && latestScanAt !== null && new Date(row.last_seen_at).getTime() < latestScanAt,
  }));

  const { sla } = req.query;
  if (typeof sla === "string" && sla !== "all") {
    findings = findings.filter((f) => f.sla === sla);
  }

  res.status(200).json({ findings });
}

const SARIF_COLUMNS = "id, fingerprint, external_id, title, severity, cvss_score, cwe, component, file_path, finding_type, description, remediation_guidance, fix_available, source_url, line_start, line_end, commit_sha, scanner_provenance, bucket, source, source_status";
const PAGE = 1_000;

/** The open findings of Bankai's own scans, for other security tools. Uploaded findings and live tests are not in it. */
async function exportSarif(req: Request, res: Response): Promise<void> {
  const supabase = userScopedClient(req);
  const projectId = req.project!.id;
  const findings: SarifFinding[] = [];
  // The database returns at most 1,000 rows at a time, and a report must not leave any out silently.
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await supabase.from("findings").select(SARIF_COLUMNS).eq("project_id", projectId).eq("source", "github_ai")
      .order("id", { ascending: true }).range(from, from + PAGE - 1);
    if (error) throw new HttpError(500, "Could not load findings.");
    findings.push(...(data as unknown as Array<SarifFinding & { bucket: string; source: string; source_status: string | null }>).filter(isOpen));
    if (data.length < PAGE) break;
  }
  const [project, scans] = await Promise.all([
    supabase.from("projects").select("github_repo").eq("id", projectId).maybeSingle(),
    supabase.from("scans").select("commit_sha, scanner_runs, scan_complete").eq("project_id", projectId).eq("source", "github_ai").eq("status", "Done")
      .neq("scan_type", "pull_request").order("created_at", { ascending: false }).limit(1),
  ]);
  if (project.error || scans.error) throw new HttpError(500, "Could not load the last repository scan.");
  const last = scans.data?.[0] as { commit_sha: string | null; scanner_runs: ScannerRun[] | null; scan_complete: boolean | null } | undefined;
  if (!last?.commit_sha) throw new HttpError(409, "Scan the repository first. There is nothing to export yet.");
  res.status(200).json(toSarif(findings, {
    repository: (project.data?.github_repo as string | null | undefined) ?? null, commitSha: last.commit_sha, scanners: last.scanner_runs ?? [], complete: last.scan_complete === true,
  }));
}

export async function updateFinding(req: Request, res: Response): Promise<void> {
  requireRole(req.project!.myRole, ["owner", "admin", "editor"]);
  const { bucket, service } = req.body as UpdateFindingInput;
  const supabase = userScopedClient(req);

  if (bucket || service) {
    const { data: linkedTicket, error: ticketError } = await supabase
      .from("tickets")
      .select("id, key")
      .eq("project_id", req.project!.id)
      .eq("finding_id", req.params.findingId)
      .maybeSingle();
    if (ticketError) throw new HttpError(500, "Could not check whether this finding is assigned.");
    if (linkedTicket) {
      throw new HttpError(409, `This finding is assigned to ${linkedTicket.key}. Update it through the ticket instead.`);
    }
  }

  const update: Record<string, string> = {};
  if (bucket) {
    update.bucket = bucket;
    update.rationale = `Manually reassigned to ${bucket}.`;
  }
  if (service) {
    update.service = service;
  }

  const { data, error } = await supabase
    .from("findings")
    .update(update)
    .eq("id", req.params.findingId)
    .eq("project_id", req.project!.id)
    .select(SELECT_FINDING)
    .maybeSingle();

  if (error) {
    throw new HttpError(500, "Could not update this finding.");
  }
  if (!data) {
    throw new HttpError(404, "Finding not found");
  }

  res.status(200).json({ finding: toPublicFinding(data as unknown as FindingRow, req.project!.slaPolicyDays) });
}
