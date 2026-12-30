// Routes from an app's own OpenAPI description. A description is only a claim: it can be old, or be about another app. A route
// that is only there is tested when the running app shows that it has it.
import { z } from "zod";
import { concretePath, openPath, type Route } from "./requests.js";

const MAX_CANDIDATES = 200;

const names = z.array(z.string());
const outputSchema = z.object({
  documents: z.array(z.object({ from: z.string(), base: z.string(), routes: z.array(z.object({ method: z.string(), path: z.string(), query: names, body: names })) })),
  unreadable: names,
  cut: z.boolean(),
});

export interface Descriptions {
  /** Files in the repository, or addresses of the running app. */
  from: string[];
  unreadable: string[];
  /** The code's routes, with the inputs that only a description names. */
  routes: Route[];
  /** What the code did not show. Each may be at one of several addresses. */
  candidates: Route[][];
  /** Whether there was more than Bankai looks at. */
  cut: boolean;
}

const METHOD = /^(GET|POST|PUT|PATCH|DELETE)$/;
// eslint-disable-next-line no-control-regex
const usable = (text: string, length: number) => text.length > 0 && text.length <= length && !/[\u0000-\u001f\u007f]/.test(text);
const sameRoute = (code: Route, method: string, path: string) => (code.method === method || /^(ALL|ANY|USE)$/.test(code.method)) && openPath(code.path).path.replace(/(.)\/$/, "$1") === openPath(path).path.replace(/(.)\/$/, "$1");

/** What the description says, beside the routes known from the code. The text comes from the app and its repository. */
export function readDescriptions(output: unknown, code: Route[]): Descriptions | null {
  const parsed = outputSchema.safeParse(output);
  if (!parsed.success) return null;
  const { documents, unreadable, cut } = parsed.data;
  const routes = code.map((route) => ({ ...route, inputs: [...route.inputs] }));
  const candidates = new Map<string, Route[]>();
  let more = cut;
  for (const { base, routes: described } of documents) {
    for (const { method, path, query, body } of described) {
      if (!METHOD.test(method) || !path.startsWith("/") || !usable(path, 300)) continue;
      const inputs: Route["inputs"] = [...query.map((name) => ({ name, in: "query" as const })), ...body.map((name) => ({ name, in: "body" as const }))].filter(({ name }) => usable(name, 100));
      // The base is often that of another installation, so the address without it counts too.
      const prefix = base.startsWith("/") && usable(base, 200) ? base.replace(/\/+$/, "") : "";
      const paths = [...new Set([`${prefix}${path}`, path])];
      const known = routes.filter((route) => paths.some((item) => sameRoute(route, method, item)));
      for (const route of known) for (const input of inputs) if (!route.inputs.some((item) => item.in === input.in && item.name === input.name)) route.inputs.push(input);
      if (known.length) continue;
      const key = `${method} ${openPath(paths[0]!).path}`;
      if (candidates.has(key)) continue;
      if (candidates.size >= MAX_CANDIDATES) { more = true; continue; }
      candidates.set(key, paths.map((item) => ({ method, path: item, file: null, line: null, inputs })));
    }
  }
  return { from: documents.map((document) => document.from.slice(0, 300)), unreadable: unreadable.map((item) => item.slice(0, 300)), routes, candidates: [...candidates.values()], cut: more };
}

/** An address beside this one that no app has. What answers there answers for every address, and proves no route. */
export function besideAddress(path: string): string {
  const parts = openPath(path).path.split("/");
  const last = parts.findLastIndex((part) => part !== "" && !part.includes("{"));
  if (last < 0) return "/bankai-no-such-address/1/1";
  parts[last] = "bankai-no-such-address";
  return concretePath(parts.join("/"));
}
