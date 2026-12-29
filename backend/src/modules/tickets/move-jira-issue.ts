import type { SupabaseClient } from "@supabase/supabase-js";
import { logger } from "../../lib/logger.js";
import { type JiraCredentials, transitionIssue } from "../integrations/jira/jira.js";

export const JIRA_STATUS_WARNING = "Jira does not show this ticket's status. Check that its workflow has steps that lead to In Review and Done.";

/** Moves the linked Jira issue, and says so on the ticket when Jira did not follow. Never throws. */
export async function moveJiraIssue(
  supabase: SupabaseClient,
  jira: JiraCredentials,
  ticketId: string,
  issueKey: string,
  status: "In Review" | "Done",
): Promise<void> {
  try {
    const moved = await transitionIssue(jira, issueKey, status);
    if (!moved) logger.warn({ ticketId, status }, "Jira issue did not move to the ticket's status");
    const { error } = moved
      ? await supabase.from("tickets").update({ jira_sync_error: null }).eq("id", ticketId).eq("jira_sync_error", JIRA_STATUS_WARNING)
      : await supabase.from("tickets").update({ jira_sync_error: JIRA_STATUS_WARNING }).eq("id", ticketId);
    if (error) logger.error({ err: error, ticketId }, "Could not save whether Jira followed the ticket's status");
  } catch (err) {
    logger.error({ err, ticketId }, "Could not move the Jira issue");
  }
}
