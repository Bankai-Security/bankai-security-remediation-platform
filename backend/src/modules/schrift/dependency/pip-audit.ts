import type { AddFinding } from "../core/finding.js";
import { arr, object, str } from "../core/json.js";

// The versions are already exact, so pip-audit only looks them up and does not start pip on them.
export const pipAuditArgs = (resolvedFile: string): string[] => ["--format", "json", "--no-deps", "--disable-pip", "-r", resolvedFile];

// pip-audit emits no JSON when an audit is clean; it reports the result via
// stderr and exit code instead. For non-empty reports, tolerate incidental
// output before the JSON object while requiring the expected report shape.
export function parsePipAuditOutput(output: string, stderr = "", exitCode?: number): unknown {
  const text = output.trim();
  if (!text && (exitCode === 0 || /No known vulnerabilities found/i.test(stderr))) return { dependencies: [] };
  for (let start = text.indexOf("{"); start >= 0; start = text.indexOf("{", start + 1)) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let end = start; end < text.length; end++) {
      const character = text[end]!;
      if (inString) {
        if (escaped) escaped = false;
        else if (character === "\\") escaped = true;
        else if (character === '"') inString = false;
        continue;
      }
      if (character === '"') inString = true;
      else if (character === "{" || character === "[") depth++;
      else if (character === "}" || character === "]") depth--;
      if (depth !== 0) continue;

      try {
        const parsed: unknown = JSON.parse(text.slice(start, end + 1));
        if (Array.isArray(object(parsed).dependencies)) return parsed;
      } catch {
        // Keep looking: a log line may itself contain braces before the
        // actual report, or stdout may contain a non-JSON prefix.
      }
      break;
    }
  }

  const excerpt = text.slice(0, 240).replace(/\s+/g, " ");
  const diagnostic = stderr.trim().replace(/\s+/g, " ").slice(-1200);
  throw new Error([
    `pip-audit exited ${exitCode ?? "unknown"}`,
    excerpt ? `no JSON dependency report found; stdout began: ${excerpt}` : "no JSON dependency report found; stdout was empty",
    diagnostic ? `stderr: ${diagnostic}` : "stderr was empty",
  ].join("; "));
}

export function isPipAuditAdvisoryServiceFailure(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const message = error.message.toLowerCase();
  // Retry only failures that indicate an advisory feed/network problem. An
  // empty or malformed report can instead mean pip-audit failed while
  // resolving the requirements; switching advisory feeds cannot fix that.
  return /vulnerability service|advisory service|pypi\.org|osv\.dev|connection (?:error|refused|reset)|timed? out|network is unreachable|temporary failure in name resolution|name or service not known|ssl|tls|http (?:429|5\d\d)/i.test(message);
}

export function normalizePipAudit(data: unknown, add: AddFinding): void {
  const root = object(data);
  for (const dep of arr(root.dependencies).map(object)) for (const v of arr(dep.vulns).map(object)) add({ id: str(v.id), title: str(v.description) || `${String(dep.name)} vulnerability`, severity: "high", path: str(dep.name), component: str(dep.name), description: str(v.description), url: str(arr(v.aliases).map(String).find(a => a.startsWith("https://")) ?? null), cves: arr(v.aliases).map(String), fixed: arr(v.fix_versions).join(", ") || null });
}
