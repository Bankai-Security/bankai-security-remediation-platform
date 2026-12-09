import type { Request, Response } from "express";
import { recordActivity } from "../lib/activity.js";
import { HttpError } from "../lib/http-error.js";
import { requireRole } from "../lib/roles.js";
import { createUserScopedSupabaseClient, supabaseAdmin } from "../lib/supabase.js";
import { displayNameFromUser } from "../lib/user-display.js";

import { ciResetForProviderChange, type VerificationProvider } from "../lib/verification-provider-reset.js";

function userScopedClient(req: Request) {
  return createUserScopedSupabaseClient(req.accessToken as string);
}

export async function getVerificationSettings(req: Request, res: Response): Promise<void> {
  const { data, error } = await userScopedClient(req).from("projects")
    .select("verification_provider,ci_bootstrap_status,ci_bootstrap_pr_url")
    .eq("id", req.project!.id).single();
  if (error || !data) throw new HttpError(500, "Could not load verification settings.");
  res.status(200).json(data);
}

export async function setVerificationProvider(req: Request, res: Response): Promise<void> {
  const project = req.project!;
  requireRole(project.myRole, ["owner", "admin", "editor"]);
  const provider = req.body?.provider as VerificationProvider;
  if (provider === "jenkins") {
    const {data: saved, error: configError} = await supabaseAdmin.from("projects").select("jenkins_deployment_config").eq("id", project.id).single();
    const config = saved?.jenkins_deployment_config;
    if (configError) throw new HttpError(500, "Could not load the Jenkins environment configuration.");
    if (config?.enabled && (!config.verificationEnabled || !config.jobUrl)) {
      throw new HttpError(409, "Configure the managed isolated verification environment before enabling Jenkins deployment.");
    }
  }
  const supabase = userScopedClient(req);
  const { data: current } = await supabase.from("projects").select("verification_provider,ci_bootstrap_status,ci_bootstrap_pr_url")
    .eq("id", project.id).single();
  const reset = ciResetForProviderChange(current?.verification_provider, provider, current?.ci_bootstrap_status);
  const { data, error } = await supabase.from("projects").update({ verification_provider: provider }).eq("id", project.id)
    .select("verification_provider,ci_bootstrap_status,ci_bootstrap_pr_url").single();
  if (error || !data) throw new HttpError(500, "Could not save the verification provider.");

  // Re-saving the same provider (reconnecting Jenkins, clicking Use Jenkins again) must not erase CI results.
  if (!reset) { res.status(200).json(data); return; }
  await supabase.from("tickets").update(reset).eq("project_id", project.id).eq("github_pr_state", "open");
  await recordActivity(supabase, { projectId: project.id, actorId: req.user!.id, actorLabel: displayNameFromUser(req.user!),
    eventType: "pipeline", summary: provider === "none" ? "disabled CI verification for" : `selected ${provider === "jenkins" ? "Jenkins" : "hosted CI"} verification for`, linkLabel: project.name, linkTo: "settings" });
  res.status(200).json(data);
}
