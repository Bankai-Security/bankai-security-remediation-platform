import { describe, expect, it, vi } from "vitest";

vi.mock("../lib/supabase.js", () => ({ supabaseAdmin: {} }));
vi.mock("../lib/queue.js", () => ({}));
const { unexpectedFailureMessage } = await import("./jenkins-retry.job.js");

describe("unexpectedFailureMessage", () => {
  it("says which step failed and why", () => {
    expect(unexpectedFailureMessage("committing to the pull request branch", new Error("GitHub API 422: Reference update failed")))
      .toBe("Bankai's fix attempt failed while committing to the pull request branch: GitHub API 422: Reference update failed. Retry CI to try again.");
  });

  it("reads Supabase errors, which are plain objects, and keeps secrets out", () => {
    expect(unexpectedFailureMessage("loading the ticket", { message: "column tickets.x does not exist", code: "42703" }))
      .toBe("Bankai's fix attempt failed while loading the ticket: column tickets.x does not exist. Retry CI to try again.");
    expect(unexpectedFailureMessage("running Kido", new Error("bad token=ghp_abcdefghijklmnopqrstuvwxyz123456"))).not.toContain("ghp_");
  });
});
