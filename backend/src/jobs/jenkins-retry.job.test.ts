import { describe, expect, it, vi } from "vitest";

vi.mock("../lib/supabase.js", () => ({ supabaseAdmin: {} }));
vi.mock("../lib/queue.js", () => ({}));
const { unexpectedFailureMessage } = await import("./jenkins-retry.job.js");
const { GithubApiError } = await import("../modules/integrations/github/github.js");

describe("unexpectedFailureMessage", () => {
  it("says which step failed and why", () => {
    expect(unexpectedFailureMessage("committing to the pull request branch", new Error("GitHub API 422: Reference update failed")))
      .toBe("Bankai's fix attempt failed while committing to the pull request branch: GitHub API 422: Reference update failed. Retry CI to try again.");
  });

  it("explains a GitHub App without write access (BT-30)", () => {
    const message = unexpectedFailureMessage("committing to the pull request branch", new GithubApiError("Resource not accessible by integration", 403));
    expect(message).toMatch(/^Bankai's fix attempt failed while committing to the pull request branch\. GitHub refused the write: your saved GitHub sign-in no longer works/);
    expect(message).toContain('"Contents: Read and write"');
    expect(message).toMatch(/approve the update on the repository's installation, then retry CI\.$/);
    expect(unexpectedFailureMessage("reading the pull request from GitHub", new GithubApiError("Bad credentials", 401)))
      .toBe("Bankai's fix attempt failed while reading the pull request from GitHub. GitHub rejected Bankai's credentials. Reconnect GitHub in Bankai, then retry CI.");
  });

  it("reads Supabase errors, which are plain objects, and keeps secrets out", () => {
    expect(unexpectedFailureMessage("loading the ticket", { message: "column tickets.x does not exist", code: "42703" }))
      .toBe("Bankai's fix attempt failed while loading the ticket: column tickets.x does not exist. Retry CI to try again.");
    expect(unexpectedFailureMessage("running Kido", new Error("bad token=ghp_abcdefghijklmnopqrstuvwxyz123456"))).not.toContain("ghp_");
  });
});
