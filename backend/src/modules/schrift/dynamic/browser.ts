// What a real browser saw: pages, the requests their code sends, and inputs whose text ran as code. The result comes from the
// app's own pages and is untrusted.
import { createHash } from "node:crypto";
import { z } from "zod";
import { concretePath, openPath, type Route } from "./requests.js";
import type { Problem } from "./types.js";

/** Playwright's own image with Chromium, made for its MCP server. Bankai uses only the browser and the library in it. */
export const BROWSER_VERSION = "mcp-0.0.88";
export const BROWSER_IMAGE = "mcr.microsoft.com/playwright/mcp:v0.0.88@sha256:e2b408bd18452f9fcdbdda0d00c8377c430aaa6525cdc647e06557e4ec240fd3";
const RULE = "dom_marker_ran";

const names = z.array(z.string().max(200)).max(200);
const resultSchema = z.object({
  finished: z.boolean(), cut: z.boolean(), silent: z.number(), pages: z.number(), scripts: names,
  requests: z.array(z.object({ method: z.string(), path: z.string(), query: names, body: names })).max(1_000),
  found: z.array(z.object({ path: z.string(), input: z.string().nullable(), sent: z.string(), fromServer: z.boolean() })).max(1_000),
});
export type BrowserResult = z.infer<typeof resultSchema>;

export function readBrowser(json: string): BrowserResult {
  try { return resultSchema.parse(JSON.parse(json)); } catch { throw new Error("The browser's report could not be read."); }
}

// eslint-disable-next-line no-control-regex
const plain = (value: string, length: number) => value.replace(/[\u0000-\u001f\u007f]/g, "").slice(0, length);

/** Whether a request to this address reaches the route. */
export function answers(route: Route, method: string, address: string): boolean {
  if (route.method !== method && !/^(ALL|ANY|USE)$/.test(route.method)) return false;
  const pattern = openPath(route.path).path.split(/\{p\d+\}/).map((part) => encodeURI(part).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("[^/]+").replace(/(.)\/$/, "$1");
  return new RegExp(`^${pattern}/?$`).test(address);
}

/** One problem for each address and input. The browser ran the marker, so it is not a guess. */
export function browserProblems(found: BrowserResult["found"], root: string, routes: Route[]): Problem[] {
  const problems = new Map<string, Problem>();
  for (const { path, input, sent, fromServer } of found) {
    const route = routes.find((item) => concretePath(item.path) === path) ?? routes.find((item) => answers(item, "GET", path));
    const place = route?.path ?? path;
    const fingerprint = `playwright:${createHash("sha256").update(JSON.stringify([root, RULE, place, input])).digest("hex")}`;
    if (problems.has(fingerprint)) { problems.get(fingerprint)!.places++; continue; }
    problems.set(fingerprint, {
      fingerprint, rule: RULE, severity: "High", confidence: "High", cwe: "CWE-79", method: "GET", path: plain(place, 300), input: input === null ? "the part after #" : plain(input, 100),
      title: fromServer ? "Cross-site scripting, confirmed in a browser" : "Cross-site scripting in the page's own code, confirmed in a browser",
      attack: plain(sent, 500), evidence: "The browser ran the marker that Bankai had put into the address.",
      description: fromServer
        ? "The server writes this input into the page without making it harmless. Someone who gets a user to open a prepared link can run code as that user."
        : "The page's own JavaScript writes this input into the page as HTML. Someone who gets a user to open a prepared link can run code as that user. A test that only reads the server's answers does not see this.",
      solution: fromServer ? "Escape the value for the place where it is written, for example with the template engine's own escaping." : "Write the value as text, for example with textContent, or clean it before it is used as HTML.",
      // The cause is in the page's code, which the route only serves.
      file: fromServer ? route?.file ?? null : null, line: fromServer ? route?.line ?? null : null, places: 1,
    });
  }
  return [...problems.values()].sort((a, b) => (a.fingerprint < b.fingerprint ? -1 : 1));
}
