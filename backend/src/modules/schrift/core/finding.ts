// Turns a scanner's result into Bankai's finding. Fingerprints are stored in customers' projects: changing how one is
// made turns every known finding into a new one.
import { createHash } from "node:crypto";
import type { NormalizedFinding } from "../../findings/csv-ingest.js";
import type { Severity } from "../../findings/finding-types.js";

function severity(value: unknown): Severity {
  const s = String(value ?? "medium").toLowerCase();
  if (s === "critical" || s === "error") return "Critical";
  if (s === "high") return "High";
  if (["warning", "moderate", "medium", "med"].includes(s)) return "Medium";
  if (["low", "info", "informational", "note"].includes(s)) return "Low";
  return "High";
}

function stableFingerprint(scanner: string, identity: string): string {
  return `${scanner}:${createHash("sha256").update(identity.toLowerCase()).digest("hex")}`;
}

export function repositoryRelativePath(path: string | null, repoRoot: string): string | null {
  if (!path) return null;
  let normalized = path.trim();
  if (/^file:\/\//i.test(normalized)) {
    try { normalized = decodeURIComponent(new URL(normalized).pathname); } catch { /* Preserve the source path if it is not a valid file URI. */ }
  }
  normalized = normalized.replaceAll("\\", "/").replace(/^\/[a-z]:\//i, (drivePath) => drivePath.slice(1));
  const root = repoRoot.replaceAll("\\", "/").replace(/\/+$/, "");
  if (normalized.toLowerCase().startsWith(`${root.toLowerCase()}/`)) return normalized.slice(root.length + 1);
  const marker = normalized.match(/(?:^|\/)tmp\/bankai-scan-[^/]+\/repo\/(.+)$/i);
  return marker?.[1] ?? normalized.replace(/^\.\//, "");
}

export function advisoryAliases(primary: string | null, aliases: string[]): string[] {
  const ids = [primary, ...aliases].filter((value): value is string => Boolean(value));
  const cves = ids.filter((value) => /^CVE-\d{4}-\d+$/i.test(value));
  return cves.length ? [...new Set(cves.map((value) => value.toUpperCase()))] : ids.map((value) => value.toUpperCase());
}

export function finding(input: {
  scanner: string; id?: string | null; title?: string | null; severity?: unknown; path?: string | null; repoRoot: string;
  line?: number | null; component?: string | null; description?: string | null; url?: string | null;
  cves?: string[]; fixed?: string | null; guidance?: string | null; commitSha: string; __repo?: string;
}): NormalizedFinding {
  const path = repositoryRelativePath(input.path ?? null, input.repoRoot);
  const id = input.id ?? null;
  const title = input.title || id || `${input.scanner} finding`;
  const component = input.component?.trim().toLowerCase() ?? null;
  const stableId = id?.trim().toLowerCase() ?? null;
  const advisoryIds = input.cves?.length ? advisoryAliases(id, input.cves) : [];
  const identity = advisoryIds.length
    ? `${advisoryIds.sort().join(",")}|${component ?? ""}`
    : stableId ? `${stableId}|${component ?? ""}|${path ?? ""}` : `${path ?? "repo"}|${component ?? ""}|${title.toLowerCase()}`;
  const anchor = input.line ? `#L${input.line}` : "";
  return {
    fingerprint: stableFingerprint(advisoryIds.length ? "advisory" : input.scanner, identity), externalId: id, title, severity: severity(input.severity),
    cvssScore: null, cwe: null, component: input.component ?? null, filePath: path,
    findingType: input.scanner, sourceStatus: null, dateFound: null, description: input.description ?? title,
    fixAvailable: input.fixed ?? null, sourceUrl: input.url ?? (path ? `https://github.com/${input.__repo ?? ""}/blob/${input.commitSha}/${path}${anchor}` : null),
    service: null, environment: null, cves: input.cves?.join(", ") ?? null, affectedPackages: input.component ?? null,
    currentVersions: null, fixedVersions: input.fixed ?? null, recommendations: input.guidance ?? null,
    remediationGuidance: input.guidance ?? input.description ?? null, lineStart: input.line ?? null, lineEnd: input.line ?? null,
    commitSha: input.commitSha, source: "github_ai",
    scannerProvenance: [{ scanner: input.scanner, nativeId: id, component: input.component ?? null }],
  } as NormalizedFinding;
}

/** What a scanner's own file supplies for one finding; the rest is the same for the whole scan. */
export type AddFinding = (value: Omit<Parameters<typeof finding>[0], "scanner" | "commitSha" | "__repo" | "repoRoot">) => void;
