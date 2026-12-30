// What Schemathesis is asked to try, and what its reports mean. It sends values a route does not expect, and looks for server errors.
import { createHash } from "node:crypto";
import { z } from "zod";
import { openPath, type Route } from "./requests.js";
import type { Problem } from "./types.js";

export const SCHEMATHESIS_VERSION = "4.36.5";
/** Exactly one version, so that two tests of the same commit send the same values. */
export const SCHEMATHESIS_IMAGE = `schemathesis/schemathesis:${SCHEMATHESIS_VERSION}@sha256:99257264f68626e01d55a07478fc8a58f4f6a4a09d1899c1ddc5a98fb3239ba4`;
/** Only the methods the code has. Otherwise one crash is reported once for every method there is. */
export const SCHEMATHESIS_CONFIG = "[phases.coverage]\nunexpected-methods = []\n";
const RULE = "not_a_server_error";
const MAX_PROBLEMS = 200;

/** The routes as an OpenAPI document. Every input is optional text, because the code does not say more. */
export function openApi(routes: Route[]): string {
  const paths: Record<string, Record<string, object>> = {};
  for (const route of routes) {
    const { path, names } = openPath(route.path);
    for (const method of /^(ALL|ANY|USE)$/.test(route.method) ? ["get", "post"] : [route.method.toLowerCase()]) {
      if (!/^(get|post|put|patch|delete)$/.test(method)) continue;
      // The first route with an address answers it.
      if (paths[path]?.[method]) continue;
      const inputs = (place: "query" | "body") => [...new Set(route.inputs.filter((input) => input.in === place).map((input) => input.name))];
      const schema = { type: "object", properties: Object.fromEntries(inputs("body").map((name) => [name, { type: "string" }])) };
      (paths[path] ??= {})[method] = {
        parameters: [...names.map((name) => ({ name, in: "path", required: true, schema: { type: "string", minLength: 1 } })), ...inputs("query").map((name) => ({ name, in: "query", schema: { type: "string" } }))],
        ...(/^(post|put|patch)$/.test(method) ? { requestBody: { content: { "application/json": { schema }, "application/x-www-form-urlencoded": { schema } } } } : {}),
        responses: { default: { description: "Any answer" } },
      };
    }
  }
  return JSON.stringify({ openapi: "3.0.3", info: { title: "app", version: "1" }, paths });
}

const summarySchema = z.object({ stop_reason: z.string(), operations: z.object({ selected: z.number(), tested: z.number() }), errors: z.array(z.unknown()) });
const reportSchema = z.object({
  vulnerabilities: z.array(z.object({
    location: z.object({ method: z.string(), path: z.string() }),
    evidence: z.object({ request: z.object({ url: z.string(), body: z.string().nullish() }), response: z.object({ status_code: z.number(), body: z.string().nullish() }).nullish() }),
  })),
});
// eslint-disable-next-line no-control-regex
const plain = (value: string, length: number) => value.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").slice(0, length);

/** `unfinished` says why not everything was tried. The tool's own "complete" is also true after the app crashed, so it is not used. */
export function readSchemathesis(summary: string, report: string, root: string, routes: Route[]): { problems: Problem[]; unfinished: string | null } {
  let ended: z.infer<typeof summarySchema>, found: z.infer<typeof reportSchema>;
  try { ended = summarySchema.parse(JSON.parse(summary)); found = reportSchema.parse(JSON.parse(report)); } catch { throw new Error("Schemathesis's report could not be read."); }
  const problems = new Map<string, Problem>();
  for (const { location, evidence } of found.vulnerabilities) {
    const route = routes.find((item) => openPath(item.path).path === location.path && (item.method === location.method || /^(ALL|ANY|USE)$/.test(item.method))) ?? null;
    const path = route?.path ?? location.path;
    const fingerprint = `schemathesis:${createHash("sha256").update(JSON.stringify([root, RULE, location.method, path])).digest("hex")}`;
    const earlier = problems.get(fingerprint);
    if (earlier) { earlier.places++; continue; }
    problems.set(fingerprint, {
      fingerprint, rule: RULE, title: "Server error on an unexpected value", severity: "Low", confidence: "High", cwe: "CWE-755", method: plain(location.method, 20), path: plain(path, 300), input: null,
      attack: plain(`${location.method} ${evidence.request.url.replace(/^https?:\/\/[^/]*/, "")}${evidence.request.body ? `\n${evidence.request.body}` : ""}`, 500),
      evidence: evidence.response ? plain(`${evidence.response.status_code} ${evidence.response.body ?? ""}`, 500).trim() : null,
      description: "The route answered with a server error, although it works with an ordinary value. The code does not handle a value of this form. Such errors can reveal details about the app, and can hide a more serious problem.",
      solution: "Check the type and form of every input, and answer with status 400 when it is wrong.",
      file: route?.file ?? null, line: route?.line ?? null, places: 1,
    });
  }
  const all = [...problems.values()].sort((a, b) => (a.fingerprint < b.fingerprint ? -1 : 1));
  const unfinished = ended.stop_reason === "server_unavailable" ? "The app stopped answering while Schemathesis sent it unexpected values."
    : ended.stop_reason !== "completed" || ended.operations.tested < ended.operations.selected ? "Schemathesis ran out of time before it had tried everything."
    : ended.errors.length ? "Some requests of Schemathesis got no answer."
    : all.length > MAX_PROBLEMS ? "Schemathesis reported more problems than Bankai keeps." : null;
  return { problems: all.slice(0, MAX_PROBLEMS), unfinished };
}
