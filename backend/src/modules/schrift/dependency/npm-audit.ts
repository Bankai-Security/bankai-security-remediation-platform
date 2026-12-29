import type { AddFinding } from "../core/finding.js";
import { arr, object, str } from "../core/json.js";

export const npmAuditArgs = (): string[] => ["audit", "--package-lock-only", "--json", "--userconfig", "/dev/null", "--registry", "https://registry.npmjs.org"];

export function normalizeNpmAudit(data: unknown, add: AddFinding): void {
  const root = object(data);
  for (const [name, raw] of Object.entries(object(root.vulnerabilities))) { const v = object(raw); for (const via of arr(v.via)) { if (typeof via === "string") continue; const item = object(via); add({ id: str(item.url) || `npm:${name}`, title: str(item.title) || `${name} vulnerability`, severity: v.severity, path: "package-lock.json", component: name, description: str(item.title), url: str(item.url), fixed: typeof v.fixAvailable === "object" ? String(object(v.fixAvailable).version ?? "") || null : null }); } }
}
