import { afterEach, expect, it, vi } from "vitest";

const { privateKey } = vi.hoisted(() => require("node:crypto").generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } }) as { privateKey: string });
vi.mock("../../../env.js", () => ({ env: { BANKAI_GITHUB_APP_ID: "123", BANKAI_GITHUB_APP_PRIVATE_KEY: privateKey, BANKAI_GITHUB_APP_SLUG: "bankai-test" } }));
vi.mock("./github.js", () => ({ getPullRequest: vi.fn(async () => ({ state: "open" })) }));
import { issueRepositoryAppCredentials } from "./github-app-token.js";

afterEach(() => vi.unstubAllGlobals());

it("asks for pull request write access, which GitHub requires to comment on a pull request", async () => {
  let requested: Record<string, string> | undefined;
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname;
    if (path === "/repos/o/r") return Response.json({ id: 7, full_name: "o/r", default_branch: "main", owner: { id: 1, login: "o" } });
    if (path === "/repos/o/r/installation") return Response.json({ id: 99 });
    if (path === "/app/installations/99/access_tokens") {
      requested = JSON.parse(String(init?.body)).permissions;
      return Response.json({ token: "ghs_test", expires_at: "2026-12-09T18:00:00Z" });
    }
    return new Response("{}", { status: 404 });
  }));
  const access = await issueRepositoryAppCredentials({ repo: "o/r", token: "oauth" }, undefined, 5);
  expect(requested).toEqual({ contents: "read", issues: "write", pull_requests: "write" });
  expect(access.authorLogin).toBe("bankai-test[bot]");
});
