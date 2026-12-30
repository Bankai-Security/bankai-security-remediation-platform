// Keeps the profile a scan worked out, and what a person approved of it. A live test runs the
// approval of that exact commit, never the profile's guesses.
import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import { logger } from "../../lib/logger.js";
import { OFFERED_VERSIONS, PROFILER_VERSION, repoProfileSchema, type ProfiledApp, type RepoProfile } from "../schrift/index.js";

/** One line, so that it is what the person saw. */
const command = z.string().trim().max(300).regex(/^[^\u0000-\u001f\u007f]*$/, "Must be a single line").transform((text) => text || null).nullable();

const address = z.string().trim().max(300).regex(/^\/[\x21-\x7e]*$/, "Must start with / and have no spaces");
const field = z.object({ name: z.string().trim().min(1).max(100).regex(/^[^\u0000-\u001f\u007f]*$/), value: z.string().max(500).regex(/^[^\u0000-\u001f\u007f]*$/, "Must be a single line") });
/** A made-up account for the test. Every member of the project can read it. */
const loginSchema = z.object({
  path: address,
  format: z.enum(["json", "form"]),
  fields: z.array(field).min(1).max(10),
  passwordField: z.string().min(1).max(100),
  signup: z.object({ path: address, fields: z.array(field).max(20) }).nullable(),
}).refine((login) => login.fields.some((item) => item.name === login.passwordField), "Needs a password field");

export const approvedAppSchema = z.object({
  root: z.string().min(1).max(300),
  ecosystem: z.enum(["node", "python"]),
  /** The language version. Null only in approvals from before it was asked for. */
  version: z.string().max(20).nullable().default(null),
  install: command,
  build: command,
  start: z.string().trim().min(1, "Needs a start command").max(300).regex(/^[^\u0000-\u001f\u007f]*$/, "Must be a single line"),
  test: command,
  port: z.number().int().min(1).max(65_535),
  /** Databases and queues Bankai may start beside the app. */
  services: z.array(z.string().max(300)).max(20),
  /** Made-up values for a test run. Every member of the project can read them. */
  settings: z.array(z.object({ name: z.string().min(1).max(300), value: z.string().min(1).max(500).regex(/^[^\u0000-\u001f\u007f]*$/, "Must be a single line") })).max(200).default([]),
  login: loginSchema.nullable().default(null),
  /** Whether a recorder may run inside the app during a live test. */
  trace: z.boolean().default(false),
});
export const approvalSchema = z.object({ profileId: z.uuid(), apps: z.array(approvedAppSchema).max(50) });
export type ApprovedApp = z.infer<typeof approvedAppSchema>;

export interface StoredProfile {
  id: string;
  commitSha: string;
  createdAt: string;
  profile: RepoProfile;
  approval: { apps: ApprovedApp[]; approvedAt: string } | null;
}

interface Row { id: string; commit_sha: string; created_at: string; profile: unknown; approval: unknown; approved_at: string | null }
const COLUMNS = "id, commit_sha, created_at, profile, approval, approved_at";

/** Never fails the scan. A commit that already has a profile keeps it. */
export async function saveRepositoryProfile(supabase: SupabaseClient, input: { projectId: string; repository: string; commitSha: string; profile: RepoProfile | undefined }): Promise<void> {
  const { projectId, repository, commitSha, profile } = input;
  if (!profile) return;
  // Postgres cannot hold a NUL in jsonb, and a file name may contain anything.
  const clean = JSON.parse(JSON.stringify(profile, (_key, value: unknown) => (typeof value === "string" ? value.replaceAll("\0", "") : value)));
  const { error } = await supabase.from("repository_profiles").upsert(
    { project_id: projectId, repository, commit_sha: commitSha, profiler_version: PROFILER_VERSION, profile: clean },
    { onConflict: "project_id,repository,commit_sha,profiler_version", ignoreDuplicates: true },
  );
  if (error) logger.warn({ projectId, commitSha, reason: error.message }, "Could not save the repository profile");
}

/** The profile of the commit Bankai last scanned on the default branch. A profile of another commit is never returned. */
export async function currentProfile(supabase: SupabaseClient, projectId: string): Promise<{ repository: string | null; scannedCommit: string | null; current: StoredProfile | null }> {
  const { data: project, error: projectError } = await supabase.from("projects").select("github_repo").eq("id", projectId).maybeSingle();
  if (projectError) throw new Error("Could not load the project's repository.");
  const repository = (project?.github_repo as string | null | undefined) ?? null;
  if (!repository) return { repository, scannedCommit: null, current: null };
  const { data: scans, error: scanError } = await supabase.from("scans").select("commit_sha").eq("project_id", projectId).eq("source", "github_ai").eq("status", "Done")
    .neq("scan_type", "pull_request").order("created_at", { ascending: false }).limit(1);
  if (scanError) throw new Error("Could not load the last scan.");
  const scannedCommit = (scans?.[0]?.commit_sha as string | null | undefined) ?? null;
  if (!scannedCommit) return { repository, scannedCommit, current: null };
  const { data, error } = await supabase.from("repository_profiles").select(COLUMNS).eq("project_id", projectId).eq("repository", repository).eq("commit_sha", scannedCommit)
    .order("profiler_version", { ascending: false }).limit(1);
  if (error) throw new Error("Could not load the repository profile.");
  return { repository, scannedCommit, current: data?.[0] ? stored(data[0] as Row) : null };
}

/** One profile of this project, with its approval. */
export async function profileById(supabase: SupabaseClient, projectId: string, id: string): Promise<StoredProfile | null> {
  const { data, error } = await supabase.from("repository_profiles").select(COLUMNS).eq("project_id", projectId).eq("id", id).limit(1);
  if (error) throw new Error("Could not load the repository profile.");
  return data?.[0] ? stored(data[0] as Row) : null;
}

/** What was approved last for an earlier commit, or for an earlier profile of this one. Only a starting point for the form: it approves nothing. */
export async function earlierApproval(supabase: SupabaseClient, projectId: string, repository: string, currentId: string): Promise<ApprovedApp[]> {
  const { data } = await supabase.from("repository_profiles").select(COLUMNS).eq("project_id", projectId).eq("repository", repository).neq("id", currentId)
    .not("approval", "is", null).order("approved_at", { ascending: false }).limit(1);
  return data?.[0] ? stored(data[0] as Row)?.approval?.apps ?? [] : [];
}

/** The shapes of well-known keys. It catches a mistake, not every secret. */
const REAL_SECRET = /-----BEGIN |\b(AKIA|ASIA)[A-Z0-9]{16}\b|\bgh[pousr]_[A-Za-z0-9]{30,}|\bgithub_pat_\w{30,}|\b[sr]k_live_\w{10,}|\bxox[abprs]-[\w-]{10,}|\bAIza[\w-]{30,}|\bsk-[\w-]{20,}|\beyJ[\w-]{10,}\.[\w-]{10,}\./;

/** Why these apps cannot be approved, or null. */
export function approvalProblem(profile: RepoProfile, apps: ApprovedApp[]): string | null {
  const seen = new Set<string>();
  for (const app of apps) {
    const key = `${app.ecosystem}:${app.root}`;
    const found: ProfiledApp | undefined = profile.apps.find((item) => item.root === app.root && item.ecosystem === app.ecosystem);
    if (!found) return `${app.root} is not in this profile.`;
    if (!found.supported) return `${app.root} is not supported yet.`;
    if (seen.has(key)) return `${app.root} is listed twice.`;
    seen.add(key);
    const unknown = app.services.find((name) => !found.services.some((service) => service.name === name));
    if (unknown) return `${unknown} was not found in ${app.root}.`;
    if (!app.version || !(OFFERED_VERSIONS[app.ecosystem] as readonly string[]).includes(app.version)) return `Choose a language version for ${app.root}.`;
    const names = app.settings.map((setting) => setting.name);
    const unread = names.find((name, index) => !found.settings.some((setting) => setting.name === name) || names.indexOf(name) !== index);
    if (unread) return `${unread} is not a setting of ${app.root}, or is listed twice.`;
    const real = app.settings.find((setting) => REAL_SECRET.test(setting.value));
    if (real) return `The value of ${real.name} looks like a real secret. Use a made-up value.`;
    if ([...app.login?.fields ?? [], ...app.login?.signup?.fields ?? []].some((item) => REAL_SECRET.test(item.value))) return "The test account holds something that looks like a real secret. Use made-up values.";
  }
  return null;
}

function stored(row: Row): StoredProfile | null {
  const profile = repoProfileSchema.safeParse(row.profile);
  if (!profile.success) {
    logger.warn({ profileId: row.id }, "A stored repository profile has an unexpected form");
    return null;
  }
  const approval = z.object({ apps: z.array(approvedAppSchema) }).safeParse(row.approval);
  return {
    id: row.id, commitSha: row.commit_sha, createdAt: row.created_at, profile: profile.data,
    approval: approval.success && row.approved_at ? { apps: approval.data.apps, approvedAt: row.approved_at } : null,
  };
}
