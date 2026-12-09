import type { Request, Response } from "express";
import { z } from "zod";
import { requireRole } from "../lib/roles.js";
import { HttpError } from "../lib/http-error.js";
import { supabaseAdmin } from "../lib/supabase.js";

export const deploymentConfigSchema = z.object({
  enabled: z.boolean(), verificationEnabled: z.boolean(),
  environment: z.string().trim().regex(/^(?!prod(?:uction)?(?:-|$))[a-z][a-z0-9-]{0,39}$/),
  containerPort: z.number().int().min(1).max(65535).default(8080),
  jobUrl: z.string().max(2048).refine(value => {
    if (!value) return true;
    try { const url = new URL(value); return ["http:", "https:"].includes(url.protocol)
      && !url.username && !url.password && url.pathname.includes("/job/") && !url.search && !url.hash; }
    catch { return false; }
  }, "Use a Jenkins job URL."),
  parameters: z.record(z.string().max(100), z.string().max(2000)).refine(values =>
    Object.keys(values).length <= 30 && !Object.keys(values).some(name => /password|token|secret|credential|private[_-]?key/i.test(name)),
    "Store secrets in Jenkins credentials, not deployment parameters."),
}).strict().refine(value => !value.enabled || (value.verificationEnabled && !!value.jobUrl), "Enabled deployment requires a verification environment and executor.");

export type JenkinsDeploymentConfiguration = z.infer<typeof deploymentConfigSchema>;

export async function getJenkinsDeploymentSettings(req: Request, res: Response) {
  const { data, error } = await supabaseAdmin.from("projects").select("jenkins_deployment_config").eq("id", req.project!.id).single();
  if (error) throw new HttpError(500, "Could not load deployment configuration.");
  res.json({ configuration: data.jenkins_deployment_config ?? null });
}

export async function saveJenkinsDeploymentSettings(req: Request, res: Response) {
  requireRole(req.project!.myRole, ["owner", "admin"]);
  const parsed = deploymentConfigSchema.safeParse(req.body);
  if (!parsed.success) throw new HttpError(400, "Invalid deployment configuration. Use a valid job, environment, and non-secret parameters.");
  const { error } = await supabaseAdmin.from("projects").update({ jenkins_deployment_config: parsed.data }).eq("id", req.project!.id);
  if (error) throw new HttpError(500, "Could not save deployment configuration.");
  res.json({ configuration: parsed.data });
}
