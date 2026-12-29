import type { SupabaseClient } from "@supabase/supabase-js";
import { decrypt } from "../../../lib/crypto.js";
import { logger } from "../../../lib/logger.js";
import { loadJiraAccountOAuthCredentials, loadJiraOAuthCredentials } from "./atlassian-oauth.js";
import type { JiraCredentials } from "./jira.js";

export interface ProjectJiraRow {
  jira_site: string | null;
  jira_key: string | null;
  jira_email: string | null;
  jira_api_token_enc: string | null;
  jira_connected_at: string | null;
  jira_cloud_id?: string | null;
  jira_oauth_access_token_enc?: string | null;
  jira_oauth_user_id?: string | null;
}

export async function loadJiraCreds(
  supabase: SupabaseClient,
  projectId: string,
): Promise<{ creds: JiraCredentials; projectKey: string } | null> {
  const { data } = await supabase
    .from("projects")
    .select("jira_site, jira_key, jira_email, jira_api_token_enc, jira_connected_at, jira_cloud_id, jira_oauth_access_token_enc, jira_oauth_user_id")
    .eq("id", projectId)
    .single();

  const row = data as ProjectJiraRow | null;
  if (!row?.jira_connected_at || !row.jira_site || !row.jira_key) {
    return null;
  }

  if ((row.jira_oauth_access_token_enc || row.jira_oauth_user_id) && row.jira_cloud_id) {
    try {
      const oauth = row.jira_oauth_user_id
        ? await loadJiraAccountOAuthCredentials(row.jira_oauth_user_id)
        : await loadJiraOAuthCredentials(projectId);
      if (oauth && (!('cloudId' in oauth) || (oauth.cloudId && oauth.site))) {
        return { creds: { site: row.jira_site, cloudId: row.jira_cloud_id, accessToken: oauth.accessToken }, projectKey: row.jira_key };
      }
    } catch (error) {
      logger.warn({ err: error, projectId }, "Jira OAuth credentials need reconnection");
    }
    return null;
  }

  if (!row.jira_email || !row.jira_api_token_enc) return null;

  return {
    creds: { site: row.jira_site, email: row.jira_email, apiToken: decrypt(row.jira_api_token_enc) },
    projectKey: row.jira_key,
  };
}
