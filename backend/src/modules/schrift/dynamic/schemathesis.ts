// What Schemathesis is asked to try, and what its reports mean. It sends values a route does not expect, and looks for server errors.
import { createHash } from "node:crypto";
import { z } from "zod";
import { openPath, type Route } from "./requests.js";
import type { Problem } from "./types.js";

export const SCHEMATHESIS_VERSION = "4.36.5";
/** Exactly one version, so that two tests of the same commit send the same values. */
export const SCHEMATHESIS_IMAGE = `schemathesis/schemathesis:${SCHEMATHESIS_VERSION}@sha256:99257264f68626e01d55a07478fc8a58f4f6a4a09d1899c1ddc5a98fb3239ba4`;
/** Only the methods the code has. Otherwise one crash is reported once for every method there is. */
export const SCHEMATHESIS_CONFIG = "hooks = \"/work/long_headers.py\"\n[phases.coverage]\nunexpected-methods = []\n";
/** Python refuses an answer with a header line over 64 KB. An app that repeats a long value in a cookie gives one, and the tool
 *  then takes it for a broken connection and skips the route's other values. */
export const LONG_HEADERS = "import http.client\n\nhttp.client._MAXLINE = 1024 * 1024\n";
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
const failuresSchema = z.object({
  cut: z.boolean(),
  errors: z.array(z.object({ label: z.string(), type: z.string() })),
  failures: z.array(z.object({ method: z.string(), path: z.string(), url: z.string(), contentType: z.string().nullable(), body: z.string(), status: z.number(), answer: z.string() })),
});
/** One request that got a server error. `path` is written as in the description of the routes. */
export type Failure = z.infer<typeof failuresSchema>["failures"][number];
// eslint-disable-next-line no-control-regex
const plain = (value: string, length: number) => value.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").slice(0, length);

/** Seconds a route has to answer. */
export const ANSWER_LIMIT = 5;
const MAX_NAMED = 5;

/** Which routes did not answer, and how. The tool's own message is left out, because it can quote the app. */
function withoutAnswer(errors: Array<{ label: string; type: string }>, routes: Route[]): string {
  const how = (type: string) => /timeout/i.test(type) ? `got no answer within ${ANSWER_LIMIT} seconds` : type === "LineTooLong" ? "got an answer with a header that is too long to read" : /connection|chunked|protocol/i.test(type) ? "got no answer, because the app broke off the connection" : "could not be sent or read";
  const groups = new Map<string, Set<string>>();
  for (const { label, type } of errors) {
    const [method = "", path = ""] = [label.slice(0, label.indexOf(" ")), label.slice(label.indexOf(" ") + 1)];
    const route = routes.find((item) => openPath(item.path).path === path);
    const names = groups.get(how(type)) ?? new Set();
    groups.set(how(type), names.add(plain(`${method} ${route?.path ?? path}`.trim(), 120)));
  }
  // Without names there is still something missing.
  if (!groups.size) return "Some requests of Schemathesis got no answer.";
  return [...groups].map(([what, names]) => `Some requests ${what}: ${[...names].slice(0, MAX_NAMED).join(", ")}${names.size > MAX_NAMED ? ` and ${names.size - MAX_NAMED} more` : ""}.`).join(" ");
}

/** `unfinished` says why not everything was tried. The tool's own "complete" is also true after the app crashed, so it is not used. */
export function readSchemathesis(summary: string, record: string, routes: Route[]): { failures: Failure[]; unfinished: string | null } {
  let ended: z.infer<typeof summarySchema>, found: z.infer<typeof failuresSchema>;
  try { ended = summarySchema.parse(JSON.parse(summary)); found = failuresSchema.parse(JSON.parse(record)); } catch { throw new Error("Schemathesis's report could not be read."); }
  const unfinished = ended.stop_reason === "server_unavailable" ? "The app stopped answering while Schemathesis sent it unexpected values."
    : ended.stop_reason !== "completed" || ended.operations.tested < ended.operations.selected ? "Schemathesis ran out of time before it had tried everything."
    : ended.errors.length || found.errors.length ? withoutAnswer(found.errors, routes)
    : found.cut ? "A part of what Schemathesis recorded could not be read." : null;
  return { failures: found.failures, unfinished };
}

/** Stands in for the address of a problem that is not about one route. */
export const ANY_ADDRESS = "any address";

/** One problem for each route, and one for all failures in `anywhere`, which would happen at any address. */
export function problemsOf(failures: Failure[], anywhere: ReadonlySet<Failure>, root: string, routes: Route[]): { problems: Problem[]; cut: boolean } {
  const problems = new Map<string, Problem>();
  for (const failure of failures) {
    const shared = anywhere.has(failure);
    const route = shared ? null : routes.find((item) => openPath(item.path).path === failure.path && (item.method === failure.method || /^(ALL|ANY|USE)$/.test(item.method))) ?? null;
    const path = shared ? ANY_ADDRESS : route?.path ?? failure.path;
    const fingerprint = `schemathesis:${createHash("sha256").update(JSON.stringify(shared ? [root, RULE, path] : [root, RULE, failure.method, path])).digest("hex")}`;
    const earlier = problems.get(fingerprint);
    if (earlier) { earlier.places++; continue; }
    problems.set(fingerprint, {
      fingerprint, rule: RULE, severity: "Low", confidence: "High", cwe: "CWE-755", method: plain(failure.method, 20), path: plain(path, 300), input: null,
      title: shared ? "Server error on an unexpected body, at any address" : "Server error on an unexpected value",
      attack: plain(`${failure.method} ${failure.url.replace(/^https?:\/\/[^/]*/, "")}${failure.body ? `\n${failure.body}` : ""}`, 500),
      evidence: plain(`${failure.status} ${failure.answer}`, 500).trim(),
      description: shared
        ? "The app answers a body of this form with a server error, even at an address that no route has. So the cause is not one route, but code that every request passes, such as what reads the body. Such errors can reveal details about the app."
        : "The route answered with a server error, although it works with an ordinary value. The code does not handle a value of this form. Such errors can reveal details about the app, and can hide a more serious problem.",
      solution: shared ? "Answer a body that cannot be read with status 400, for example in the app's error handler." : "Check the type and form of every input, and answer with status 400 when it is wrong.",
      file: route?.file ?? null, line: route?.line ?? null, places: 1,
    });
  }
  const all = [...problems.values()].sort((a, b) => (a.fingerprint < b.fingerprint ? -1 : 1));
  return { problems: all.slice(0, MAX_PROBLEMS), cut: all.length > MAX_PROBLEMS };
}
