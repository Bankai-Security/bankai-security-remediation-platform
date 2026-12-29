import type { TicketStatus } from "../findings/finding-types.js";

export interface TicketCompletionEvidence {
  githubBranchName?: string | null;
  githubPrNumber?: number | null;
  githubPrState?: string | null;
}

export function statusAllowedByCompletionGate(
  current: TicketStatus,
  evidence: TicketCompletionEvidence,
): TicketStatus {
  if (current !== "Done") return current;
  if (evidence.githubPrState === "merged" || evidence.githubPrState === "resolved_externally") return "Done";
  return evidence.githubPrNumber != null ? "In Review" : "In Progress";
}

export function reconciledTicketStatus(
  current: TicketStatus,
  jira: TicketStatus | null,
  hasOpenPr: boolean,
  evidence: TicketCompletionEvidence = {},
): TicketStatus {
  // Completion comes from resolution/merge handlers, never a Jira pull.
  const gatedCurrent = statusAllowedByCompletionGate(current, evidence);
  if (current === "Done") return gatedCurrent;
  if (hasOpenPr) return "In Review";
  // A merged fix waits for a scan, whatever Jira says.
  if (current === "In Review" && evidence.githubPrState === "merged") return current;
  return jira && jira !== "Done" ? jira : gatedCurrent;
}
