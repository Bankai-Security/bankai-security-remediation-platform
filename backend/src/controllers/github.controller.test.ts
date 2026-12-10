import { describe, expect, it } from "vitest";
import { buildSetupPullRequest, planSetupDockerfile } from "./github.controller.js";

const blob = (path: string) => ({ path, type: "blob", sha: "0".repeat(40), mode: "100644" }) as never;
const pkg = { path: "package.json", content: JSON.stringify({ scripts: { start: "node server.js" } }) };

describe("Bankai setup pull request", () => {
  it("adds an allowlisted Dockerfile when the repository has none", () => {
    const dockerfile = planSetupDockerfile([blob("package.json"), blob("package-lock.json")], [pkg]);
    expect(dockerfile).toMatchObject({ ecosystem: "node", containerPort: 3000 });
    const setup = buildSetupPullRequest({ repo: "acme/app", jenkinsfile: "pipeline {}", dockerfile, summary: "Runs tests.", assumptions: [], baseSha: "a".repeat(40) });
    expect(setup.files.map((file) => file.path)).toEqual(["Jenkinsfile", "Dockerfile"]);
    expect(setup.title).toBe("Bankai setup: Jenkinsfile and Dockerfile for acme/app");
    expect(setup.body).toContain("**Dockerfile (node, port 3000):**");
    expect(setup.body).toContain("Review `Jenkinsfile` and `Dockerfile` before merging.");
  });

  it("keeps an existing Dockerfile and proposes the Jenkinsfile alone", () => {
    expect(planSetupDockerfile([blob("package.json"), blob("Dockerfile")], [pkg])).toBeNull();
  });

  it("explains CI-only completion when no template fits", () => {
    const dockerfile = planSetupDockerfile([blob("requirements.txt")], [{ path: "requirements.txt", content: "requests" }]);
    expect(dockerfile).toBeNull();
    const setup = buildSetupPullRequest({ repo: "acme/lib", jenkinsfile: "pipeline {}", dockerfile, summary: "Runs tests.", assumptions: ["Check pytest."], baseSha: "a".repeat(40) });
    expect(setup.files.map((file) => file.path)).toEqual(["Jenkinsfile"]);
    expect(setup.body).toContain("complete after CI without deployment verification");
    expect(setup.body).toContain("- Check pytest.");
  });
});
