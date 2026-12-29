import { repositoryRelativePath } from "./finding.js";
import { arr, object, str } from "./json.js";

const paths = (values: unknown[]) => values.map(str).filter((path): path is string => path !== null);

// A file these scanners cannot parse is a note in their output, not a failure, and gives no findings. Bandit lists such
// a file in its metrics as well.
const READERS: Record<string, (root: Record<string, unknown>) => { read: string[]; unread: string[] }> = {
  semgrep: (root) => ({ read: paths(arr(object(root.paths).scanned)), unread: paths(arr(root.errors).map((item) => object(item).path)) }),
  bandit: (root) => ({ read: Object.keys(object(root.metrics)).filter((name) => name !== "_totals"), unread: paths(arr(root.errors).map((item) => object(item).filename)) }),
  // Trivy skips a file it cannot parse and still exits 0, but names each lockfile and configuration file it read. It does
  // not name a file it only searched for secrets.
  trivy: (root) => ({ read: paths(arr(root.Results).map((item) => object(item).Target)), unread: [] }),
  // npm audit answers with an error object instead of a report when it cannot read the lockfile or reach the registry.
  "npm-audit": (root) => ({ read: root.auditReportVersion ? ["package-lock.json"] : [], unread: [] }),
};

/** The files a scanner fully read, from its own output, or null for a scanner that does not say. */
export function filesRead(scanner: string, data: unknown, repoRoot: string): string[] | null {
  const files = READERS[scanner]?.(object(data));
  if (!files) return null;
  const relative = (path: string) => repositoryRelativePath(path, repoRoot) ?? path;
  const unread = new Set(files.unread.map(relative));
  return files.read.map(relative).filter((path) => !unread.has(path));
}
