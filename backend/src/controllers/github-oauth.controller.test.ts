import { expect, it, vi } from "vitest";
import type { Request, Response } from "express";

vi.mock("../env.js", () => ({ env: { TOKEN_ENC_KEY: "k".repeat(64), FRONTEND_ORIGIN: "https://app.example", GITHUB_OAUTH_CLIENT_ID: "Ov23test", PORT: 4000 } }));
vi.mock("../lib/supabase.js", () => ({ supabaseAdmin: {}, createUserScopedSupabaseClient: () => ({}) }));
import { getGithubAuthorizationUrl, githubAccountCallback } from "./github-oauth.controller.js";

function stateFor(body: unknown): string {
  let url = "";
  const res = { status: () => res, json: (value: { authorizationUrl: string }) => { url = value.authorizationUrl; } } as unknown as Response;
  getGithubAuthorizationUrl({ user: { id: "user-1" }, body } as unknown as Request, res);
  return new URL(url).searchParams.get("state")!;
}

async function callbackRedirect(state: string): Promise<string> {
  let location = "";
  const res = { redirect: (value: string) => { location = value; } } as unknown as Response;
  // Declined on GitHub's consent screen: the quickest path that still reaches a redirect.
  await githubAccountCallback({ query: { state, error: "access_denied" } } as unknown as Request, res);
  return location;
}

it("returns a connect started in Bankai Desktop to the app, not the browser version of Bankai", async () => {
  expect(await callbackRedirect(stateFor({ desktop: true }))).toBe("bankai://settings?github_account=error");
});

it("keeps browser connects in the browser", async () => {
  expect(await callbackRedirect(stateFor({}))).toBe("https://app.example/settings?github_account=error");
});

it("a forged or tampered state never sends the user into the app", async () => {
  const [payload] = stateFor({}).split(".");
  const forged = `${Buffer.from(JSON.stringify({ nonce: "n", userId: "user-1", issuedAt: Date.now(), desktop: true })).toString("base64url")}.${payload}`;
  expect(await callbackRedirect(forged)).toBe("https://app.example/settings?github_account=error");
});
