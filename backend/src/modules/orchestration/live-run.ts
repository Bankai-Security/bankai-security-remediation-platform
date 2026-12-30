// Runs what a person approved, for exactly the commit they approved it for. Nothing calls it yet: the button, the limit of
// one run at a time and the saved results come with the live test itself.
import type { SupabaseClient } from "@supabase/supabase-js";
import type { GithubCredentials } from "../integrations/github/github.js";
import { runCommit, type AppToRun, type LiveRun } from "../schrift/index.js";
import { currentProfile, type StoredProfile } from "./repository-profile.js";

/** The approved apps, or an error when there is nothing approved to run. */
export function approvedApps(stored: StoredProfile | null): AppToRun[] {
  const apps = stored?.approval?.apps ?? [];
  if (!stored || !apps.length) throw new Error("No app of this commit is approved to run.");
  return apps.map(({ root, ecosystem, version, install, build, start, port, services, settings }) => {
    const found = stored.profile.apps.find((app) => app.root === root && app.ecosystem === ecosystem);
    return { root, ecosystem, version, install, build, start, port, services, settings, reads: found?.settings.map((setting) => setting.name) ?? [] };
  });
}

export async function runApprovedApps(supabase: SupabaseClient, projectId: string, creds: GithubCredentials): Promise<LiveRun> {
  const { repository, current } = await currentProfile(supabase, projectId);
  const apps = approvedApps(current);
  if (repository !== creds.repo) throw new Error("The project's repository has changed since it was approved.");
  return await runCommit(creds, current!.commitSha, apps);
}
