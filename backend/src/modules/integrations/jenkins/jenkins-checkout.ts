import { z } from "zod";
import { createSign } from "node:crypto";
import type { GithubCredentials } from "../github/github.js";
import { HttpError } from "../../../lib/http-error.js";
import { validateJenkinsfile } from "./jenkinsfile-generator.js";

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

/** Deployment verification deploys the image CI publishes; the generated publish stage builds it from a root Dockerfile. */
export function getImageBuildReadiness(jenkinsfile: string | null, hasDockerfile: boolean, branch: string): {ready: boolean; message: string} {
  if (!hasDockerfile) return {ready:false, message:`Add a Dockerfile at the root of ${branch}. Deployment verification deploys the image CI builds from it.`};
  const publishes = !!jenkinsfile && jenkinsfile.includes("/opt/bankai/build-oci.py") && jenkinsfile.includes("bankai-artifact.json")
    && /label\s+['"]pr-container['"]/.test(jenkinsfile);
  if (!publishes) return {ready:false, message:`The Jenkinsfile on ${branch} has no Bankai image publish stage, so CI builds no image to deploy. Regenerate the Jenkinsfile after adding the Dockerfile.`};
  return {ready:true, message:`${branch} can build the image deployment verification needs.`};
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
  const base = await pipelineBlob(repo.default_branch);
  if (!base) throw new HttpError(409, `Add and review a Jenkinsfile on ${repo.default_branch} before running automatic checks.`);
  const baseContent = await request(root + "/git/blobs/" + base, creds.token);
  if (!baseContent.ok) throw new HttpError(502, "GitHub could not verify the Jenkinsfile on the default branch.");
  const blob = z.object({encoding:z.string(),content:z.string()}).parse(await baseContent.json());
  let content: string;
  try { content = Buffer.from(blob.content, blob.encoding as BufferEncoding).toString("utf8"); }
  catch { throw new HttpError(502, "GitHub returned an unreadable Jenkinsfile from the default branch."); }
  const pipelineError = validateJenkinsfile(content);
  if (pipelineError) throw new HttpError(409, `The Jenkinsfile on ${repo.default_branch} needs review: ${pipelineError}`);

  // Compare the PR's changed-file list, rather than blob IDs. Blob IDs differ
  // when the default branch has advanced since the PR was opened, even when
  // the PR never touched the pipeline. Jenkins builds the PR merged with the
  // current base, so only an actual PR edit to the pipeline is unreviewed.
  let pipelineChanged = false;
  for (let page = 1; page <= 30; page++) {
    const filesRes = await request(`${root}/pulls/${pr}/files?per_page=100&page=${page}`, creds.token);
    if (!filesRes.ok) throw new HttpError(502, "GitHub could not verify which files the pull request changes.");
    const files = z.array(z.object({filename:z.string(),previous_filename:z.string().optional()})).parse(await filesRes.json());
    if (files.some(file => file.filename === "Jenkinsfile" || file.previous_filename === "Jenkinsfile")) {
      pipelineChanged = true;
      break;
    }
    if (files.length < 100) break;
    if (page === 30) throw new HttpError(502, "This pull request changes too many files for Bankai to safely verify its Jenkinsfile.");
  }
  if (pipelineChanged) throw new HttpError(409, "This pull request changes Jenkinsfile. Review and merge the pipeline change on the default branch before automatic checks.");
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
