// Turns the routes a profile found into requests, so that ZAP knows every address and every name the code reads.
import type { ProfiledApp } from "../profiling/types.js";

/** `file` and `line` are null when the code did not show the route. */
export type Route = Pick<ProfiledApp["routes"][number], "method" | "path" | "inputs"> & { file: string | null; line: number | null };
export interface TestRequest { method: string; /** With its query. */ path: string; headers: Record<string, string>; body: string; /** Index of its route, or null for the start page. */ route: number | null }

/** Harmless values that the usual checks accept, so that a request gets past them. */
function sample(name: string): string {
  if (/^(url|uri|next|to|return|returnto|return_to|redirect|redirect_uri|continue|callback|goto)$/i.test(name)) return "/";
  if (/host|^ip$/i.test(name)) return "127.0.0.1";
  if (/mail/i.test(name)) return "a@example.com";
  if (/file|path|template/i.test(name)) return "a.txt";
  return "1";
}

/** Placeholders in an address: ":id", "{id}", "<int:id>", "[id]" and "*". */
const PLACEHOLDER = /<[^<>/]{1,100}>|\{[^{}/]{1,100}\}|\[{1,2}[^[\]/]{1,100}\]{1,2}|:\w{1,60}(?:\([^()/]{0,60}\))?[?*+]?|\*\w{0,60}/g;

/** An address with a value for each placeholder. */
export function concretePath(path: string): string {
  const filled = path.replace(PLACEHOLDER, "1");
  return encodeURI(filled.startsWith("/") ? filled : `/${filled}`).replaceAll("?", "%3F").replaceAll("#", "%23");
}

/** The same address as OpenAPI writes it, with numbered placeholders. */
export function openPath(path: string): { path: string; names: string[] } {
  const names: string[] = [];
  const filled = path.replace(PLACEHOLDER, () => { names.push(`p${names.length + 1}`); return `{${names.at(-1)}}`; });
  return { path: filled.startsWith("/") ? filled : `/${filled}`, names };
}

/** A visit there would end the session. */
export const LOGOUT = /(log|sign)[-_]?(out|off)\b/i;

export function requestsFor(routes: Route[]): TestRequest[] {
  const all: TestRequest[] = [{ method: "GET", path: "/", headers: {}, body: "", route: null }];
  routes.forEach((route, index) => {
    const names = (place: "query" | "body") => route.inputs.filter((input) => input.in === place).map((input) => [input.name, sample(input.name)] as const);
    const query = new URLSearchParams(names("query").map(([name, value]) => [name, value])).toString();
    const path = `${concretePath(route.path)}${query ? `?${query}` : ""}`;
    const body = names("body");
    for (const method of /^(ALL|ANY|USE)$/.test(route.method) ? ["GET", "POST"] : [route.method]) {
      if (/^(GET|DELETE)$/.test(method)) all.push({ method, path, headers: {}, body: "", route: index });
      if (!/^(POST|PUT|PATCH)$/.test(method)) continue;
      // The code does not say which form it reads, so it gets both.
      all.push({ method, path, headers: { "Content-Type": "application/json" }, body: JSON.stringify(Object.fromEntries(body)), route: index });
      if (body.length) all.push({ method, path, headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(body.map(([name, value]) => [name, value])).toString(), route: index });
    }
  });
  // What deletes comes last, so that there is something left to test before it.
  return all.sort((a, b) => Number(a.method === "DELETE") - Number(b.method === "DELETE"));
}
