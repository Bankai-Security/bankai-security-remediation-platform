import type { SupabaseClient } from "@supabase/supabase-js";
import { decrypt } from "../../../lib/crypto.js";
import { resolveRepositoryToken } from "./github-repo-access.js";
import type { GithubCredentials } from "./github.js";

export interface ProjectGithubRow {
  github_repo: string | null;
  github_token_enc: string | null;
  github_default_branch: string | null;
  github_connected_at: string | null;
}

export async function loadGithubCreds(
  supabase: SupabaseClient,
  projectId: string,
): Promise<{ creds: GithubCredentials; defaultBranch: string } | null> {
  const { data } = await supabase
    .from("projects")
    .select("github_repo, github_token_enc, github_default_branch, github_connected_at")
    .eq("id", projectId)
    .single();

  const row = data as ProjectGithubRow | null;
  // A project stays connected while its repository is linked: a revoked saved token falls back to the Bankai GitHub App.
  if (!row?.github_connected_at || !row.github_repo || !row.github_default_branch) {
    return null;
  }
  const access = await resolveRepositoryToken(row.github_repo, row.github_token_enc ? decrypt(row.github_token_enc) : null);
  if (!access) return null;

  return {
    creds: { repo: row.github_repo, token: access.token },
    defaultBranch: row.github_default_branch,
  };
}
