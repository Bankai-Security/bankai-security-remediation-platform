import { z } from "zod";
import { createSign } from "node:crypto";
import type { GithubCredentials } from "./github.js";
import { HttpError } from "./http-error.js";

const api = "https://api.github.com";
async function request(path: string, token: string, init: RequestInit = {}) {
  return fetch(api + path, { ...init, redirect: "error", signal: AbortSignal.timeout(15000),
    headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "Content-Type": "application/json" } });
}

export function getJenkinsfileReadiness(content: string | null, branch: string, validate: (content: string) => string | null) {
  if (!content) return {ready:false,message:`Add a reviewed Jenkinsfile to ${branch} before enabling automatic Jenkins CI.`};
  const error = validate(content);
  return error ? {ready:false,message:`The Jenkinsfile on ${branch} needs review: ${error}`} : {ready:true,message:`Reviewed Jenkinsfile found on ${branch}.`};
}

export async function prepareCheckout(creds: GithubCredentials, pr: number, sha: string,
  app: { id?: string | undefined; key?: string | undefined; slug?: string | undefined }) {
  if (!Number.isSafeInteger(pr) || pr < 1 || typeof sha !== "string" || !/^[a-f0-9]{40}$/.test(sha)) throw new HttpError(400, "Invalid PR or checkout revision.");
  const root = `/repos/${creds.repo}`;
  const [repoRes, prRes] = await Promise.all([request(root, creds.token), request(root + "/pulls/" + pr, creds.token)]);
  if (!repoRes.ok || !prRes.ok) throw new HttpError(422, "Reconnect the repository so Bankai can verify the pull request.");
  const identity = z.object({id:z.number().int().positive()});
  const repo = identity.extend({default_branch:z.string().min(1),visibility:z.enum(["public","internal","private"])}).parse(await repoRes.json());
  const side = z.object({repo:identity.nullable(), ref:z.string(), sha:z.string()});
  const pull = z.object({state:z.string(), head:side, base:side}).parse(await prRes.json());
  if (pull.state !== "open" || pull.head?.sha !== sha || pull.head?.repo?.id !== repo.id || pull.base?.repo?.id !== repo.id || pull.base.ref !== repo.default_branch)
    throw new HttpError(409, "Direct verification requires a current, same-repository PR targeting the default branch.");
  // Inspect the Git tree, since the contents endpoint follows symlinks.
  async function pipelineBlob(ref: string) {
    const res = await request(root + "/git/trees/" + encodeURIComponent(ref), creds.token);
    if (!res.ok) throw new HttpError(502, "GitHub could not verify the Jenkinsfile.");
    const tree = z.object({tree:z.array(z.object({path:z.string(),mode:z.string(),sha:z.string()}))}).parse(await res.json());
    return tree.tree?.find((e: {path: string; mode: string}) => e.path === "Jenkinsfile" && ["100644", "100755"].includes(e.mode))?.sha;
  }
  const [base, head] = await Promise.all([pipelineBlob(repo.default_branch), pipelineBlob(sha)]);
  if (!base || head !== base) throw new HttpError(409, "Review and merge the Jenkinsfile on the default branch before running automatic checks.");
  if (repo.visibility === "public") return { repo: creds.repo, token: null };
  if (!app.id || !app.key || !app.slug) throw new HttpError(503, "The Bankai operator must configure the GitHub App for private checkouts.");
  const appId = Number(app.id);
  if (!Number.isSafeInteger(appId) || appId < 1) throw new HttpError(503, "The Bankai GitHub App ID is invalid.");
  const now = Math.floor(Date.now() / 1000);
  const encode = (obj: object) => Buffer.from(JSON.stringify(obj)).toString("base64url");
  const body = encode({alg:"RS256",typ:"JWT"}) + "." + encode({iss:appId,iat:now-60,exp:now+540});
  const jwt = body + "." + createSign("RSA-SHA256").update(body).sign(app.key.replaceAll("\\n", "\n"), "base64url");
  const install = await request(root + "/installation", jwt);
  if (install.status === 404) throw new HttpError(422, `Grant Bankai access to this repository at https://github.com/apps/${app.slug}/installations/new and retry.`);
  if (!install.ok) throw new HttpError(502, "GitHub could not verify the Bankai installation.");
  const installation = identity.parse(await install.json());
  const issued = await request(`/app/installations/${installation.id}/access_tokens`, jwt, {method:"POST", body: JSON.stringify({repository_ids:[repo.id], permissions:{contents:"read"}})});
  if (!issued.ok) throw new HttpError(502, "GitHub could not issue a read-only repository checkout token.");
  const {token} = z.object({token:z.string().min(1)}).parse(await issued.json());
  if (typeof token !== "string" || !token) throw new HttpError(502, "GitHub returned no checkout token.");
  return {repo:creds.repo, token};
}
