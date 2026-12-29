export type VerificationProvider = "none" | "jenkins" | "hosted_ci";
export type CiReset = { ci_status: "pending_setup" | null; ci_error: string; ci_run_url?: null };

/**
 * What to write onto open remediation PRs when a project's CI provider is saved.
 * Saving the provider the project already uses changes nothing: its recorded CI results stay valid.
 */
export function ciResetForProviderChange(previous: string | null | undefined, next: VerificationProvider, bootstrapStatus: string | null | undefined): CiReset | null {
  if ((previous ?? "none") === next) return null;
  if (next === "none") return { ci_status: null, ci_error: "No CI provider is configured for this project.", ci_run_url: null };
  if (next === "hosted_ci" && bootstrapStatus !== "ready") return { ci_status: "pending_setup", ci_error: "Review and merge the hosted CI workflow setup pull request before CI can report a result." };
  return { ci_status: "pending_setup", ci_error: next === "jenkins" ? "Waiting for Jenkins to report the exact pull request commit." : "Hosted CI will report the exact commit when its workflow runs." };
}
