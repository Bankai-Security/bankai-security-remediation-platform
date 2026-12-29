import { describe, expect, it } from "vitest";
import { ciResetForProviderChange } from "./verification-provider-reset.js";

describe("ciResetForProviderChange", () => {
  it("keeps recorded CI results when the same provider is saved again", () => {
    expect(ciResetForProviderChange("jenkins", "jenkins", null)).toBeNull();
    expect(ciResetForProviderChange("hosted_ci", "hosted_ci", "ready")).toBeNull();
  });

  it("resets open pull requests when the provider changes", () => {
    expect(ciResetForProviderChange("none", "jenkins", null)).toEqual({ ci_status: "pending_setup", ci_error: "Waiting for Jenkins to report the exact pull request commit." });
    expect(ciResetForProviderChange("jenkins", "none", null)).toEqual({ ci_status: null, ci_error: "No CI provider is configured for this project.", ci_run_url: null });
    expect(ciResetForProviderChange("jenkins", "hosted_ci", null)?.ci_error).toBe("Review and merge the hosted CI workflow setup pull request before CI can report a result.");
  });
});
