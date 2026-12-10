import { createHash, createSign } from "node:crypto";
import { env } from "../env.js";
import { logger } from "./logger.js";

// Repository access that survives a revoked user token. A project's saved GitHub OAuth token can stop working at any
// time: GitHub keeps at most ten tokens per user and OAuth App and revokes the oldest when another is issued (every
// reconnect, from any Bankai environment sharing the app, issues one), and users revoke apps. When that happens Bankai
// falls back to a token for the Bankai GitHub App installation on the repository. Those are minted on demand from the
// App's private key, so no user action can revoke them while the App stays installed.

const API = "https://api.github.com";
const OAUTH_CHECK_TTL_MS = 10 * 60_000;
const INSTALLATION_TOKEN_MARGIN_MS = 5 * 60_000;

type Fetch = typeof fetch;
const oauthChecks = new Map<string, { accepted: boolean; until: number }>();
const installationTokens = new Map<string, { token: string; expiresAt: number }>();

export function githubAppConfigured(): boolean {
  return Boolean(env.BANKAI_GITHUB_APP_ID && env.BANKAI_GITHUB_APP_PRIVATE_KEY);
}

/** A short-lived JWT that authenticates as the Bankai GitHub App. Throws when the App key is missing or invalid. */
export function githubAppJwt(nowSeconds = Math.floor(Date.now() / 1000)): string {
  const appId = env.BANKAI_GITHUB_APP_ID;
  const key = env.BANKAI_GITHUB_APP_PRIVATE_KEY;
  if (!appId || !key) throw new Error("The Bankai GitHub App ID and private key are not configured.");
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const numericId = Number(appId);
  const issuer = Number.isSafeInteger(numericId) && numericId > 0 ? numericId : appId;
  const unsigned = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({ iss: issuer, iat: nowSeconds - 60, exp: nowSeconds + 540 })}`;
  return `${unsigned}.${createSign("RSA-SHA256").update(unsigned).sign(key.replaceAll("\\n", "\n"), "base64url")}`;
}

function headers(token: string): Record<string, string> {
  return { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" };
}

/**
 * Whether GitHub still accepts a user OAuth token. Only a 401 counts as rejected; network errors and outages count as
 * accepted so a GitHub blip never switches credentials. /rate_limit does not use up the API rate limit.
 */
export async function oauthTokenAccepted(token: string, { fetchImpl = fetch, now = Date.now() }: { fetchImpl?: Fetch; now?: number } = {}): Promise<boolean> {
  const key = createHash("sha256").update(token).digest("hex");
  const cached = oauthChecks.get(key);
  if (cached && cached.until > now) return cached.accepted;
  let accepted = true;
  try {
    const response = await fetchImpl(`${API}/rate_limit`, { headers: headers(token), signal: AbortSignal.timeout(10_000) });
    accepted = response.status !== 401;
  } catch { /* Treated as accepted: see above. */ }
  oauthChecks.set(key, { accepted, until: now + OAUTH_CHECK_TTL_MS });
  return accepted;
}

/**
 * A token for the Bankai GitHub App installation on `repo` ("owner/name"), scoped to that one repository with every
 * permission the installation grants. Null when the App is not configured or not installed on the repository.
 */
export async function installationTokenForRepo(repo: string, { fetchImpl = fetch, now = Date.now() }: { fetchImpl?: Fetch; now?: number } = {}): Promise<string | null> {
  if (!githubAppConfigured()) return null;
  const key = repo.toLowerCase();
  const cached = installationTokens.get(key);
  if (cached && cached.expiresAt - INSTALLATION_TOKEN_MARGIN_MS > now) return cached.token;
  try {
    const jwt = githubAppJwt(Math.floor(now / 1000));
    const installation = await fetchImpl(`${API}/repos/${repo}/installation`, { headers: headers(jwt), signal: AbortSignal.timeout(15_000) });
    if (installation.status === 404) return null;
    if (!installation.ok) throw new Error(`installation lookup returned ${installation.status}`);
    const { id } = (await installation.json()) as { id: number };
    const issued = await fetchImpl(`${API}/app/installations/${id}/access_tokens`, {
      method: "POST", headers: { ...headers(jwt), "Content-Type": "application/json" }, signal: AbortSignal.timeout(15_000),
      body: JSON.stringify({ repositories: [repo.split("/")[1]] }),
    });
    if (!issued.ok) throw new Error(`token request returned ${issued.status}`);
    const body = (await issued.json()) as { token: string; expires_at: string };
    installationTokens.set(key, { token: body.token, expiresAt: Date.parse(body.expires_at) });
    return body.token;
  } catch (err) {
    logger.warn({ err, repo }, "Could not issue a Bankai GitHub App token for the repository");
    return null;
  }
}

/**
 * The token Bankai uses for a connected repository: the saved OAuth token while GitHub accepts it, otherwise the
 * App installation token. When neither is confirmed usable it returns the saved token (if any), so callers report
 * GitHub's own error rather than "not connected".
 */
export async function resolveRepositoryToken(repo: string, savedToken: string | null, options: { fetchImpl?: Fetch; now?: number } = {}):
  Promise<{ token: string; source: "oauth" | "app" } | null> {
  if (savedToken && await oauthTokenAccepted(savedToken, options)) return { token: savedToken, source: "oauth" };
  const appToken = await installationTokenForRepo(repo, options);
  if (appToken) {
    if (savedToken) logger.info({ repo }, "Saved GitHub token was rejected; using the Bankai GitHub App installation instead");
    return { token: appToken, source: "app" };
  }
  return savedToken ? { token: savedToken, source: "oauth" } : null;
}

/** Test hook. */
export function resetGithubRepoAccessCaches(): void {
  oauthChecks.clear();
  installationTokens.clear();
}
