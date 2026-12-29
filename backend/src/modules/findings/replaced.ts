// A finding whose rule Bankai no longer runs, while a newer rule reports the same problem. It is neither open nor fixed.
// The mark is in `source_status`, which a scan leaves empty and clears when it reports the finding again.
export const REPLACED = "replaced-by-newer-rule";

export interface FindingState { bucket?: string | null; source?: string | null; source_status?: string | null }

export const isReplaced = (finding: FindingState): boolean => finding.source === "github_ai" && finding.source_status === REPLACED;
export const isOpen = (finding: FindingState): boolean => finding.bucket !== "Resolved" && !isReplaced(finding);
