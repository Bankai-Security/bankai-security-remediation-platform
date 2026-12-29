import { afterEach, beforeEach, expect, it, vi } from "vitest";

const { privateKey } = vi.hoisted(() => require("node:crypto").generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } }) as { privateKey: string });
const appEnv = vi.hoisted(() => ({ env: { BANKAI_GITHUB_APP_ID: "123", BANKAI_GITHUB_APP_PRIVATE_KEY: "" as string | undefined } }));
vi.mock("../../../env.js", () => appEnv);
import { resetGithubRepoAccessCaches, resolveRepositoryToken } from "./github-repo-access.js";

const NOW = Date.parse("2026-12-10T12:00:00Z");

const WRITE = { contents: "write", pull_requests: "write", metadata: "read" };
const READ_ONLY = { contents: "read", metadata: "read" };

function github({ oauth = 200, installed = true, permissions = READ_ONLY }: { oauth?: number; installed?: boolean; permissions?: Record<string, string> } = {}) {
  const calls: string[] = [];
  const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname;
    calls.push(`${init?.method ?? "GET"} ${path}`);
    if (path === "/rate_limit") return new Response("{}", { status: oauth });
    if (path === "/repos/o/r/installation") return installed ? Response.json({ id: 9 }) : new Response("{}", { status: 404 });
    if (path === "/app/installations/9/access_tokens") {
      expect(JSON.parse(String(init?.body))).toEqual({ repositories: ["r"] });
      return Response.json({ token: "ghs_app", expires_at: "2026-12-10T13:00:00Z", permissions });
    }
    return new Response("{}", { status: 404 });
  });
  return { calls, fetchImpl: fetchImpl as unknown as typeof fetch };
}

beforeEach(() => { appEnv.env.BANKAI_GITHUB_APP_PRIVATE_KEY = privateKey; resetGithubRepoAccessCaches(); });
afterEach(() => vi.restoreAllMocks());

it("uses the GitHub App first when its installation can write, so a revoked sign-in never needs a reconnect", async () => {
  const { calls, fetchImpl } = github({ permissions: WRITE });
  expect(await resolveRepositoryToken("o/r", "gho_saved", { fetchImpl, now: NOW })).toEqual({ token: "ghs_app", source: "app" });
  expect(calls).not.toContain("GET /rate_limit");
});

it("keeps using the saved token while GitHub accepts it and the App installation is read-only", async () => {
  const { calls, fetchImpl } = github();
  expect(await resolveRepositoryToken("o/r", "gho_saved", { fetchImpl, now: NOW })).toEqual({ token: "gho_saved", source: "oauth" });
  expect(calls).toContain("GET /rate_limit");
});

it("keeps using the saved token while GitHub accepts it and the App is not installed", async () => {
  const { fetchImpl } = github({ installed: false });
  expect(await resolveRepositoryToken("o/r", "gho_saved", { fetchImpl, now: NOW })).toEqual({ token: "gho_saved", source: "oauth" });
});

it("switches to the GitHub App when the saved token was revoked, instead of disconnecting the project", async () => {
  const { fetchImpl } = github({ oauth: 401 });
  expect(await resolveRepositoryToken("o/r", "gho_revoked", { fetchImpl, now: NOW })).toEqual({ token: "ghs_app", source: "app" });
});

it("uses the GitHub App for a project with no saved token", async () => {
  const { fetchImpl } = github();
  expect(await resolveRepositoryToken("o/r", null, { fetchImpl, now: NOW })).toEqual({ token: "ghs_app", source: "app" });
});

it("caches the token check and the App token instead of calling GitHub on every request", async () => {
  const { calls, fetchImpl } = github({ oauth: 401 });
  await resolveRepositoryToken("o/r", "gho_revoked", { fetchImpl, now: NOW });
  await resolveRepositoryToken("o/r", "gho_revoked", { fetchImpl, now: NOW + 60_000 });
  expect(calls.filter(call => call === "GET /rate_limit")).toHaveLength(1);
  expect(calls.filter(call => call.endsWith("/access_tokens"))).toHaveLength(1);
  // The App token is renewed before it expires.
  await resolveRepositoryToken("o/r", "gho_revoked", { fetchImpl, now: Date.parse("2026-12-10T12:56:00Z") });
  expect(calls.filter(call => call.endsWith("/access_tokens"))).toHaveLength(2);
});

it("a GitHub outage never switches credentials away from the saved token", async () => {
  const fetchImpl = vi.fn(async () => { throw new Error("network down"); }) as unknown as typeof fetch;
  expect(await resolveRepositoryToken("o/r", "gho_saved", { fetchImpl, now: NOW })).toEqual({ token: "gho_saved", source: "oauth" });
});

it("without the App installed, returns the saved token so the caller reports GitHub's real error", async () => {
  const { fetchImpl } = github({ oauth: 401, installed: false });
  expect(await resolveRepositoryToken("o/r", "gho_revoked", { fetchImpl, now: NOW })).toEqual({ token: "gho_revoked", source: "oauth" });
  expect(await resolveRepositoryToken("o/r", null, { fetchImpl, now: NOW })).toBeNull();
});

it("without the App configured, behaves as before", async () => {
  appEnv.env.BANKAI_GITHUB_APP_PRIVATE_KEY = undefined;
  const { calls, fetchImpl } = github({ oauth: 401 });
  expect(await resolveRepositoryToken("o/r", "gho_revoked", { fetchImpl, now: NOW })).toEqual({ token: "gho_revoked", source: "oauth" });
  expect(calls).toEqual(["GET /rate_limit"]);
});
