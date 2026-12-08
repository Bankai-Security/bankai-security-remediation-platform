import { z } from "zod";
import { supabaseAdmin } from "./supabase.js";
import { loadGithubCreds, loadJiraCreds } from "./ticketing.js";
import { issueRepositoryAppToken } from "./github-app-token.js";
import { getPullRequest, type GithubCredentials } from "./github.js";
import { upsertPipelineEvidenceComment } from "./jira.js";
import { logger } from "./logger.js";

const payloadSchema = z.object({
  ticketId:z.string().uuid(), pr:z.number().int().positive(), sha:z.string().regex(/^[0-9a-f]{40}$/i),
  markdown:z.string().max(60000), conclusion:z.enum(["success","failure","action_required","pending"]),
  issueKey:z.string().nullable(),
});

async function githubCheck(projectId: string, runId: string, payload: z.infer<typeof payloadSchema>) {
  const github = await loadGithubCreds(supabaseAdmin, projectId);
  if (!github) throw new Error("Reconnect GitHub to publish remediation evidence.");
  const access = await issueRepositoryAppToken(github.creds, {checks:"write",contents:"read",issues:"write",pull_requests:"read"},undefined,payload.pr);
  const request = async (path: string, init: RequestInit = {}) => {
    const response = await fetch(`https://api.github.com/repos/${access.repository.full_name}${path}`, {
      ...init, redirect:"error",signal:AbortSignal.timeout(15000),
      headers:{Authorization:`Bearer ${access.token}`,Accept:"application/vnd.github+json","Content-Type":"application/json"},
    });
    if (!response.ok) throw new Error(`GitHub evidence request failed (HTTP ${response.status}).`);
    return response.json();
  };
  // Reconcile an accepted POST with a lost response before creating a check.
  let existing: {id:number}|undefined;
  for (let page=1; page<=10; page++) {
    const response = await request(`/commits/${payload.sha}/check-runs?check_name=Bankai%20remediation&filter=all&per_page=100&page=${page}`);
    const checks = z.object({check_runs:z.array(z.object({id:z.number(),external_id:z.string().nullable(),app:z.object({id:z.number()})}))}).parse(response).check_runs;
    existing = checks.find(check => check.external_id === runId);
    if (existing || checks.length < 100) break;
    if (page === 10) throw new Error("GitHub check history exceeds the safe reconciliation limit.");
  }
  const pr = await getPullRequest(github.creds, payload.pr);
  const current = pr?.state === "open" && pr.headSha?.toLowerCase() === payload.sha.toLowerCase();
  const pending = current && payload.conclusion === "pending";
  const body = {name:"Bankai remediation",...(existing ? {} : {head_sha:payload.sha}),external_id:runId,
    status:pending ? "in_progress" : "completed",
    ...(pending ? {} : {conclusion:current ? payload.conclusion : "neutral",completed_at:new Date().toISOString()}),
    output:{title:current ? "Remediation verification" : "Superseded remediation revision",summary:payload.markdown}};
  const result = z.object({id:z.number(),html_url:z.string()}).parse(await request(existing ? `/check-runs/${existing.id}` : "/check-runs",
    {method:existing ? "PATCH":"POST",body:JSON.stringify(body)}));
  if (current) await upsertJenkinsEvidenceCommentWithToken(github.creds,payload.pr,payload.markdown,access.token);
  return {external_id:String(result.id),external_url:result.html_url};
}

async function upsertJenkinsEvidenceCommentWithToken(creds:GithubCredentials,pr:number,markdown:string,token:string) {
  const root=`https://api.github.com/repos/${creds.repo}/issues/${pr}/comments`;
  const request=async(url:string,init:RequestInit={})=>fetch(url,{...init,redirect:"error",signal:AbortSignal.timeout(15000),
    headers:{Authorization:`Bearer ${token}`,Accept:"application/vnd.github+json","Content-Type":"application/json",...init.headers}});
  let comment:{id:number;body:string;html_url:string}|undefined;
  for(let page=1;page<=10;page++) {
    const response=await request(`${root}?per_page=100&page=${page}`);
    if(!response.ok)throw new Error(`GitHub evidence comment lookup failed (HTTP ${response.status}).`);
    const rows=z.array(z.object({id:z.number(),body:z.string(),html_url:z.string()})).parse(await response.json());
    comment=rows.find(row=>row.body.includes("<!-- bankai-jenkins-evidence -->"));
    if(comment||rows.length<100)break;
    if(page===10)throw new Error("GitHub comment history exceeds the safe reconciliation limit.");
  }
  const body=`<!-- bankai-jenkins-evidence -->\n${markdown}`;
  const saved=await request(comment?`${root}/${comment.id}`:root,{method:comment?"PATCH":"POST",body:JSON.stringify({body})});
  if(!saved.ok)throw new Error(`GitHub evidence comment could not be published (HTTP ${saved.status}).`);
  return z.object({html_url:z.string()}).parse(await saved.json()).html_url;
}

/** Called by the existing worker. Provider failures retry only delivery. */
export async function deliverNextPipelineEvidence(): Promise<boolean> {
  const {data, error} = await supabaseAdmin.rpc("claim_pipeline_evidence");
  if (error) throw error;
  const item = data?.[0];
  if (!item) return false;
  try {
    const payload = payloadSchema.parse(item.payload);
    let published: {external_id:string;external_url:string};
    if (item.destination === "github") published = await githubCheck(item.project_id,item.run_id,payload);
    else {
      const jira = await loadJiraCreds(supabaseAdmin,item.project_id);
      if (!jira || !payload.issueKey) throw new Error("Reconnect Jira to publish the configured ticket evidence.");
      published = await upsertPipelineEvidenceComment(jira.creds,payload.issueKey,item.run_id,payload.markdown);
    }
    const {error:saveError} = await supabaseAdmin.from("pipeline_evidence_deliveries").update({
      ...published,status:"published",lease_until:null,lease_token:null,last_error:null,updated_at:new Date().toISOString(),
    }).eq("id",item.id).eq("lease_token",item.lease_token).eq("payload_hash",item.payload_hash);
    if (saveError) throw saveError;
  } catch (error) {
    const message = error instanceof Error ? error.message.replace(/gh[pousr]_[A-Za-z0-9_]+/g,"[redacted]").slice(0,500) : "Evidence publication failed.";
    const next = new Date(Date.now()+Math.min(3600,15*2**Math.min(item.attempts,8))*1000).toISOString();
    const {error:saveError} = await supabaseAdmin.from("pipeline_evidence_deliveries").update({status:"failed",last_error:message,
      next_attempt_at:next,lease_until:null,lease_token:null,updated_at:new Date().toISOString()})
      .eq("id",item.id).eq("lease_token",item.lease_token).eq("payload_hash",item.payload_hash);
    if (saveError) throw saveError;
    logger.warn({deliveryId:item.id,destination:item.destination},"Pipeline evidence will retry independently");
  }
  return true;
}
