import { object, str } from "./json.js";
import { run, version } from "./process.js";
import type { ScannerRun } from "./types.js";

/** What a scanner's answer depended on besides the code. */
export type ToolDetails = Pick<ScannerRun, "version" | "rules" | "advisories" | "repeatable">;

// Only an exact version can be compared with a later scan. Semgrep downloads its rules, and the advisory services
// answer with whatever they know that day, so none of these can be repeated.
const LIVE: Record<string, Pick<ScannerRun, "rules" | "advisories">> = {
  semgrep: { rules: "p/security-audit, downloaded for each scan" },
  "npm-audit": { advisories: "registry.npmjs.org, live" },
  "pip-audit": { advisories: "PyPI, live" },
  osv: { advisories: "osv.dev, live" },
};

/** Call after the scan: Trivy updates its database while scanning. */
export async function toolDetails(scanner: string, command: string): Promise<ToolDetails> {
  if (scanner === "trivy") return trivyDetails(await run(command, ["--version", "--format", "json"], process.cwd()).then((result) => result.stdout, () => ""));
  const installed = await version(command, ["--version"]).catch(() => null);
  const live = LIVE[scanner];
  return { version: installed ?? "version unavailable", ...(live ?? { rules: "built in" }), repeatable: !live && installed !== null && installed !== "unknown" };
}

export function trivyDetails(output: string): ToolDetails {
  let data: Record<string, unknown> = {};
  try { data = object(JSON.parse(output)); } catch { /* Not JSON: only the first line is known. */ }
  const installed = str(data.Version);
  const checks = str(object(data.CheckBundle).Digest);
  const database = str(object(data.VulnerabilityDB).UpdatedAt);
  return {
    version: installed ? `Version: ${installed}` : output.trim().split(/\r?\n/)[0] || "version unavailable",
    ...(checks ? { rules: checks } : {}),
    ...(database ? { advisories: `database of ${database}` } : {}),
    repeatable: Boolean(installed && checks && database),
  };
}
