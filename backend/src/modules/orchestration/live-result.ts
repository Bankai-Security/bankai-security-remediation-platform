// Adds to a finished live test what Bankai already knows: which findings of the same commit may be the cause of a problem,
// and what changed since the test before. It only adds to the result. No finding, ticket or fingerprint changes.
import type { SupabaseClient } from "@supabase/supabase-js";
import { logger } from "../../lib/logger.js";
import { isOpen } from "../findings/replaced.js";
import { compare, matchProblems, type AppToRun, type CodeFinding, type Comparison, type LiveRun, type Match, type Problem, type ProfiledApp } from "../schrift/index.js";

type Tested = "test" | "api" | "browser";
type Since = Comparison & { commitSha: string };
type TestedApp = LiveRun["apps"][number];
export interface LinkedRun extends Omit<LiveRun, "apps"> {
  apps: Array<Omit<TestedApp, "trace"> & {
    /** Which files answered each route. The lines were only needed for matching. */
    trace: { status: string; reason: string | null; routes: Array<{ method: string; path: string; files: string[] }> } | null;
    /** What a later test must have in common with this one to be compared. */
    scope: { services: string; login: string; routes: string };
    /** Since the last finished test. Missing when there was none. */
    since?: Partial<Record<Tested, Since>>;
  }>;
}
type LinkedProblem = Problem & { match?: Match };

const PAGE = 1_000;
const MAX_FILES = 20;
/** Bankai's ways to find routes. A new way finds problems that were there before, so a change makes two tests not comparable. */
const ROUTE_SOURCES = "code, OpenAPI, browser";

/** Findings of one project and one commit. */
async function findingsOf(supabase: SupabaseClient, projectId: string, commitSha: string): Promise<CodeFinding[]> {
  const all: CodeFinding[] = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await supabase.from("findings").select("id, fingerprint, title, cwe, component, commit_sha, file_path, line_start, external_id, bucket, source, source_status, scanner_provenance")
      .eq("project_id", projectId).eq("commit_sha", commitSha).order("id", { ascending: true }).range(from, from + PAGE - 1);
    if (error) throw new Error(`Could not load findings: ${error.message}`);
    for (const row of data ?? []) {
      if (!isOpen(row)) continue;
      const seen = (Array.isArray(row.scanner_provenance) ? row.scanner_provenance : []) as Array<{ nativeId?: unknown; locations?: Array<{ path?: unknown; line?: unknown }> } | null>;
      const places = seen.flatMap((item) => (Array.isArray(item?.locations) ? item.locations : [])).flatMap((place) => (typeof place?.path === "string" ? [{ file: place.path, line: typeof place.line === "number" ? place.line : null }] : []));
      all.push({
        id: row.id as string, fingerprint: row.fingerprint as string, title: row.title as string, cwe: row.cwe as string | null, component: row.component as string | null, commitSha: row.commit_sha as string | null,
        rules: [row.external_id, ...seen.map((item) => item?.nativeId)].filter((rule): rule is string => typeof rule === "string"),
        places: places.length ? places : row.file_path ? [{ file: row.file_path as string, line: row.line_start as number | null }] : [],
      });
    }
    if ((data ?? []).length < PAGE) return all;
  }
}

async function testBefore(supabase: SupabaseClient, test: { id: string; projectId: string; repository: string }): Promise<{ commitSha: string; result: Partial<LinkedRun> } | null> {
  const { data, error } = await supabase.from("live_tests").select("id, commit_sha, result").eq("project_id", test.projectId).eq("repository", test.repository).eq("status", "done")
    .order("created_at", { ascending: false }).limit(1);
  if (error) throw new Error(`Could not load the test before: ${error.message}`);
  const row = data?.[0];
  return row && row.id !== test.id ? { commitSha: row.commit_sha as string, result: (row.result ?? {}) as Partial<LinkedRun> } : null;
}

/** Whatever goes wrong here is written into the result. It must not cost a test that has already run. */
export async function linkResult(supabase: SupabaseClient, test: { id: string; projectId: string; repository: string; commitSha: string }, run: LiveRun, approved: AppToRun[], profile: { apps: ProfiledApp[] }): Promise<LinkedRun> {
  const failed = (what: string) => (cause: unknown) => { logger.error({ err: cause, liveTestId: test.id }, what); return null; };
  const [findings, before] = await Promise.all([
    findingsOf(supabase, test.projectId, test.commitSha).catch(failed("Could not match a live test with findings")),
    testBefore(supabase, test).catch(failed("Could not compare a live test with the one before")),
  ]);
  const linked = (app: LiveRun["apps"][number], problems: Problem[]): LinkedProblem[] => {
    const matches = findings && matchProblems({ commitSha: test.commitSha, app, apps: profile.apps, problems, findings, ran: app.trace?.routes ?? [] });
    return problems.map((problem, index) => ({ ...problem, match: matches?.[index] ?? { links: [], reason: "Bankai could not load the findings to compare with." } }));
  };
  return {
    ...run,
    apps: run.apps.map((app) => {
      const setup = approved.find((item) => item.root === app.root && item.ecosystem === app.ecosystem);
      const scope = { services: [...setup?.services ?? []].sort().join(", ") || "none", login: setup?.login ? "yes" : "no", routes: ROUTE_SOURCES };
      const earlier = before?.result.apps?.find((item) => item.root === app.root && item.ecosystem === app.ecosystem);
      const since: Partial<Record<Tested, Since>> = {};
      for (const part of ["test", "api", "browser"] as const) {
        const [old, now] = [earlier?.[part], app[part]];
        if (!before || !old || !now || old.status === "failed" || now.status === "failed") continue;
        const observed = (tested: typeof now, allowed: Partial<typeof scope> | undefined) => ({
          scope: { "the tool's version": tested.version, "the allowed databases": allowed?.services ?? null, "the login": allowed?.login ?? null, "how routes are found": allowed?.routes ?? null },
          complete: tested.status === "complete", fingerprints: tested.problems.map((problem) => problem.fingerprint),
        });
        since[part] = { ...compare(observed(old, earlier?.scope), observed(now, scope)), commitSha: before.commitSha };
      }
      return {
        ...app, scope, trace: app.trace ? { ...app.trace, routes: app.trace.routes.map(({ method, path, code }) => ({ method, path, files: code.slice(0, MAX_FILES).map((item) => item.file) })) } : null, ...(Object.keys(since).length ? { since } : {}),
        test: app.test && { ...app.test, problems: linked(app, app.test.problems) },
        api: app.api && { ...app.api, problems: linked(app, app.api.problems) },
        // Missing in runs from before there was a browser.
        browser: app.browser && { ...app.browser, problems: linked(app, app.browser.problems) },
      };
    }),
  };
}
