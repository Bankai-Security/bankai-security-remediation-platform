import { z } from "zod";
import { HttpError } from "../../../lib/http-error.js";
import type { GithubCredentials } from "./github.js";
import { getPullRequest } from "./github.js";
import { createSign } from "node:crypto";
import { env } from "../../../env.js";

async function request(path: string, token: string, init: RequestInit = {}) {
  return fetch(`https://api.github.com${path}`, { ...init, redirect: "error", signal: AbortSignal.timeout(15000),
    headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "Content-Type": "application/json" } });
}

export async function issueRepositoryAppToken(creds: GithubCredentials, permissions: Record<string, "read" | "write">, expectedRepositoryId?: number, pullRequestNumber?: number) {
  const response = await request(`/repos/${creds.repo}`, creds.token);
  if ([401, 403, 404].includes(response.status)) throw new HttpError(409, "Reconnect GitHub and authorize this repository for Bankai.");
  if (!response.ok) throw new HttpError(503, "GitHub repository access is temporarily unavailable.");
  const repository = z.object({
    id:z.number().int().positive(),
    full_name:z.string(),
    default_branch:z.string(),
    owner:z.object({id:z.number().int().positive(),login:z.string().min(1)}),
  }).parse(await response.json());
  if(expectedRepositoryId!==undefined && repository.id!==expectedRepositoryId) throw new HttpError(403,"This GitHub connection now points to a different repository. Reconnect Jenkins for the selected repository.");
  if(pullRequestNumber!==undefined) {
    const pr=await getPullRequest(creds,pullRequestNumber);
    if(!pr || pr.state!=="open")throw new HttpError(409,"The remediation pull request is no longer open.");
  }
  const appId=env.BANKAI_GITHUB_APP_ID;
  if(!appId || !env.BANKAI_GITHUB_APP_PRIVATE_KEY) throw new HttpError(503,"Configure the Bankai GitHub App ID and private key on the backend.");
  const now=Math.floor(Date.now()/1000),encode=(value:object)=>Buffer.from(JSON.stringify(value)).toString("base64url");
  const numericId=Number(appId);
  const issuer=Number.isSafeInteger(numericId)&&numericId>0?numericId:appId;
  const unsigned=`${encode({alg:"RS256",typ:"JWT"})}.${encode({iss:issuer,iat:now-60,exp:now+540})}`;
  let jwt:string;
  try { jwt=`${unsigned}.${createSign("RSA-SHA256").update(unsigned).sign(env.BANKAI_GITHUB_APP_PRIVATE_KEY.replaceAll("\\n","\n"),"base64url")}`; }
  catch { throw new HttpError(503,"The configured Bankai GitHub App private key is invalid."); }
  const permissionResponse=await request(`/repos/${repository.full_name}/installation`,jwt);
  if(permissionResponse.status===404) {
    const installUrl=env.BANKAI_GITHUB_APP_SLUG
      ? `https://github.com/apps/${encodeURIComponent(env.BANKAI_GITHUB_APP_SLUG)}/installations/new`
      : null;
    throw new HttpError(409,"GitHub approval is required to let Bankai access this repository.",{
      code:"GITHUB_APP_INSTALLATION_REQUIRED",installUrl,repository:repository.full_name,accountLogin:repository.owner.login,
    });
  }
  if(!permissionResponse.ok)throw new HttpError(503,"GitHub could not verify the Bankai App installation.");
  const installation=z.object({id:z.number().int().positive()}).parse(await permissionResponse.json());
  const issued=await request(`/app/installations/${installation.id}/access_tokens`,jwt,
    {method:"POST",body:JSON.stringify({repository_ids:[repository.id],permissions})});
  if(issued.status===403||issued.status===422) {
    const labels:Record<string,string>={contents:"Contents",pull_requests:"Pull requests",checks:"Checks",statuses:"Commit statuses",issues:"Issues"};
    const requested=Object.entries(permissions).map(([key,value])=>`${labels[key]??key}: ${value}`).join(", ");
    throw new HttpError(409,`The Bankai GitHub App installation does not grant the requested repository permissions (${requested}). Update the GitHub App settings, approve the permission update for this repository, then retry.`);
  }
  if(issued.status===404)throw new HttpError(409,
    "GitHub found the Bankai App but could not access this repository through its installation. Update the installation to include this repository, then retry.");
  if(!issued.ok)throw new HttpError(503,"GitHub could not issue a repository access token.");
  const result=z.object({token:z.string().min(1),expires_at:z.string().datetime()}).parse(await issued.json());
  return {repository,token:result.token,expiresAt:result.expires_at};
}

/** Issue a repo-scoped App token for GitHub comments; OAuth tokens are not used for evidence writes. */
export async function issueRepositoryAppCredentials(creds: GithubCredentials, expectedRepositoryId?: number, pullRequestNumber?: number) {
  if(!env.BANKAI_GITHUB_APP_SLUG) throw new HttpError(503,"Configure BANKAI_GITHUB_APP_SLUG to reconcile Bankai evidence comments.");
  const access=await issueRepositoryAppToken(creds,{contents:"read",issues:"write",pull_requests:"write"},expectedRepositoryId,pullRequestNumber);
  return {repository:access.repository,creds:{repo:access.repository.full_name,token:access.token},authorLogin:`${env.BANKAI_GITHUB_APP_SLUG}[bot]`};
}
