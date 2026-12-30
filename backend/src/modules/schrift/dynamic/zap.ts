// ZAP's plan, and what its report means. The report quotes the app's answers, so it is untrusted text.
import { createHash } from "node:crypto";
import { z } from "zod";
import { concretePath, type Route, type TestRequest } from "./requests.js";
import type { Problem } from "./types.js";

export const ZAP_VERSION = "2.17.1";
/** Exactly one version, so that two tests of the same commit use the same rules. */
export const ZAP_IMAGE = `zaproxy/zap-stable:${ZAP_VERSION}@sha256:d0fa70b1d435b883ed66ab97f8b50a5406dc75e9fbaeef80a8884293c8f9437c`;
const MAX_PROBLEMS = 200;

/** Active rules: they send attacks. ZAP's passive rules, which only read answers, always run. */
const RULES = [
  6, 7, // reading files: path traversal, remote file inclusion
  40012, 40014, 40016, 40017, // cross-site scripting, reflected and stored
  40018, // SQL injection
  90019, 90020, 90037, // code and command injection
  20019, // redirects to other sites
];
const DATABASE_RULES: Record<string, number> = { MySQL: 40019, PostgreSQL: 40022 };

export function zapPlan(origin: string, requests: TestRequest[], services: string[], scanMinutes: number, session: Record<string, string> = {}): string {
  const rules = [...RULES, ...services.flatMap((name) => DATABASE_RULES[name] ?? [])];
  const signedIn = Object.keys(session).length > 0;
  const jobs: object[] = [...(signedIn ? [{
    type: "replacer", parameters: { deleteAllRules: true },
    rules: Object.entries(session).map(([name, value]) => ({ description: name, matchType: "req_header", matchString: name, matchRegex: false, replacementString: value })),
  }] : []), {
    type: "requestor",
    requests: requests.map(({ method, path, headers, body }) => ({ url: `${origin}${path}`, method, headers: Object.entries(headers).map(([name, value]) => `${name}: ${value}`), data: body })),
  }];
  // Without known routes, links are the only way to find any.
  if (requests.every((request) => request.route === null)) jobs.push({ type: "spider", parameters: { context: "app", maxDuration: 1 } });
  jobs.push(
    { type: "passiveScan-wait", parameters: { maxDuration: 1 } },
    { type: "activeScan", parameters: { context: "app", maxScanDurationInMins: scanMinutes, threadPerHost: 4 }, policyDefinition: { defaultStrength: "medium", defaultThreshold: "off", rules: rules.map((id) => ({ id, strength: "medium", threshold: "medium" })) } },
    { type: "passiveScan-wait", parameters: { maxDuration: 1 } },
    { type: "report", parameters: { template: "traditional-json", reportDir: "/zap/wrk", reportFile: "report.json" } },
  );
  // JSON is also YAML, which is what ZAP reads.
  return JSON.stringify({ env: { contexts: [{ name: "app", urls: [origin], includePaths: [`${origin.replaceAll(".", "\\.")}.*`], excludePaths: signedIn ? [".*(?i)(log|sign)[-_]?(out|off)\\b.*"] : [] }], parameters: { failOnError: false, progressToStdout: true } }, jobs });
}

/** Whether the attack part ran to its end, from ZAP's own log. */
export function scanEnded(log: string, scanMinutes: number): boolean {
  const time = /Job activeScan finished, time taken: (\d+):(\d+):(\d+)/.exec(log);
  return time !== null && Number(time[1]) * 3600 + Number(time[2]) * 60 + Number(time[3]) < scanMinutes * 60;
}

const text = z.string().default("");
const reportSchema = z.object({
  site: z.array(z.object({
    alerts: z.array(z.object({
      pluginid: z.string().regex(/^-?\d{1,8}$/), alert: z.string().min(1), riskcode: z.enum(["0", "1", "2", "3"]), confidence: z.string(), desc: text, solution: text, cweid: text,
      instances: z.array(z.object({ uri: z.string(), method: z.string(), param: text, attack: text, evidence: text })).default([]),
    })).default([]),
  })).default([]),
});

const ENTITIES: Record<string, string> = { "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'", "&amp;": "&" };
// eslint-disable-next-line no-control-regex
const plain = (value: string, length: number) => value.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").slice(0, length);
const withoutTags = (value: string) => plain(value.slice(0, 10_000).replace(/<\/p>\s*<p>/g, "\n").replace(/<[^<>]{0,200}>/g, "").replace(/&(?:lt|gt|quot|amp|#39);/g, (entity) => ENTITIES[entity]!), 2_000).trim();
const severity = { 3: "High", 2: "Medium", 1: "Low" } as const;

/** One problem per rule, address and input. What ZAP saw without attacking, such as a missing header, is one problem for the whole app. */
export function readReport(json: string, root: string, routes: Route[]): { problems: Problem[]; cut: boolean } {
  let data: unknown;
  try { data = JSON.parse(json); } catch { throw new Error("ZAP's report could not be read."); }
  const parsed = reportSchema.safeParse(data);
  if (!parsed.success) throw new Error(`ZAP's report has an unexpected form (${parsed.error.issues[0]?.path.join(".")}).`);
  const known = new Map(routes.map((route) => [`${route.method} ${concretePath(route.path)}`, route]));
  const found = new Map<string, Problem>();
  for (const { alerts } of parsed.data.site) {
    for (const alert of alerts) {
      // Risk 0 is information. Confidence 0 is what ZAP itself calls a false positive.
      if (alert.riskcode === "0" || alert.confidence === "0") continue;
      for (const instance of alert.instances) {
        const address = pathOf(instance.uri);
        const route = known.get(`${instance.method} ${address}`) ?? known.get(`ALL ${address}`) ?? known.get(`ANY ${address}`) ?? null;
        const attacked = instance.attack !== "";
        const place = attacked ? [instance.method, route?.path ?? address, instance.param] : ["", "", ""];
        const fingerprint = `zap:${createHash("sha256").update(JSON.stringify([root, alert.pluginid, alert.alert, ...place])).digest("hex")}`;
        const earlier = found.get(fingerprint);
        if (earlier) { earlier.places++; continue; }
        found.set(fingerprint, {
          fingerprint, rule: alert.pluginid, title: plain(alert.alert, 300), severity: severity[Number(alert.riskcode) as 1 | 2 | 3], confidence: alert.confidence === "1" ? "Low" : alert.confidence === "2" ? "Medium" : "High",
          cwe: /^[1-9]\d{0,5}$/.test(alert.cweid) ? `CWE-${alert.cweid}` : null, method: plain(instance.method, 20), path: plain(route?.path ?? address, 300), input: plain(instance.param, 200) || null,
          attack: plain(instance.attack, 500) || null, evidence: plain(instance.evidence, 500) || null, description: withoutTags(alert.desc), solution: withoutTags(alert.solution),
          file: route?.file ?? null, line: route?.line ?? null, places: 1,
        });
      }
    }
  }
  const order = { High: 0, Medium: 1, Low: 2 };
  const problems = [...found.values()].sort((a, b) => order[a.severity] - order[b.severity] || (a.fingerprint < b.fingerprint ? -1 : 1));
  return { problems: problems.slice(0, MAX_PROBLEMS), cut: problems.length > MAX_PROBLEMS };
}

function pathOf(uri: string): string {
  try { return new URL(uri).pathname; } catch { return "/"; }
}
