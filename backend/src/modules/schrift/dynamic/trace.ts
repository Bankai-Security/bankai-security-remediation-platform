// Which lines of the repository ran for each route, as the recorder inside the app reported it. The app can write anything
// there, so it only ever helps to point at a finding that a scan made. It never proves or removes one.
import { z } from "zod";
import type { Route } from "./requests.js";
import type { TraceRun } from "./types.js";

const range = z.tuple([z.number().int().positive(), z.number().int().positive()]);
const schema = z.object({
  recorders: z.number(), finished: z.boolean(),
  routes: z.array(z.object({ route: z.number().int().nonnegative(), code: z.array(z.object({ file: z.string().min(1).max(300), lines: z.array(range).max(500) })).max(100) })).max(2_000),
});

export function readTrace(json: string, routes: Route[]): Pick<TraceRun, "status" | "reason" | "routes"> {
  let found: z.infer<typeof schema>;
  try { found = schema.parse(JSON.parse(json)); } catch { throw new Error("The recorder's report could not be read."); }
  if (!found.recorders) return { status: "failed", reason: "The recorder did not start inside the app.", routes: [] };
  const traced = found.routes.flatMap(({ route, code }) => { const known = routes[route]; return known && code.length ? [{ method: known.method, path: known.path, code }] : []; });
  return { status: found.finished ? "complete" : "partial", reason: found.finished ? null : "Time ran out before every route was called.", routes: traced };
}
