import { expect, it, vi } from "vitest";
import { loadPipelineTicketStates } from "./pipeline-ticket-state.js";

const db = vi.hoisted(() => vi.fn());
const readPr = vi.hoisted(() => vi.fn());
vi.mock("../../../lib/supabase.js", () => ({supabaseAdmin:{from:db}}));
vi.mock("../../integrations/github/github.js", () => ({getPullRequest:readPr}));
vi.mock("../../integrations/github/credentials.js", () => ({loadGithubCreds:async () => ({creds:{}})}));

const sha = "a".repeat(40);
const digest = "sha256:" + "b".repeat(64);
const ticket = {id:"ticket",github_pr_number:3,github_pr_state:"open",github_fix_commit_sha:sha,jira_issue_key:null};
const updates: Record<string, unknown>[] = [];
function seed(unrelated = 0) {
  updates.length = 0;
  const row = {id:"run",project_id:"project",ticket_id:"ticket",commit_sha:sha,conclusion:"passed",
    deployment_status:"passed",verification_status:"passed",artifact_digest:digest,artifact_manifest_digest:digest,
    verification_commit_sha:sha,verification_artifact_digest:digest};
  const receipt = {project_id:"project",run_id:"run",destination:"github",status:"published"};
  const tables: Record<string, Record<string, unknown>[]> = {
    projects:[{id:"project",jenkins_deployment_config:{enabled:false}}],
    pipeline_runs:[row], pipeline_evidence_deliveries:[
      ...Array.from({length:unrelated}, (_,i)=>({...receipt,run_id:String(i)})), receipt],
  };
  db.mockImplementation((name:string) => {
    let rows = tables[name] ?? [];
    const query = {select:()=>query,order:()=>query,is:()=>query,update:(values:Record<string, unknown>)=>{updates.push(values);return query;},
      eq:(key:string,value:unknown)=>{rows=rows.filter(r=>r[key]===value);return query;},
      limit:(n:number)=>{rows=rows.slice(0,n);return query;},
      single:async()=>({data:rows[0]}),maybeSingle:async()=>({data:rows[0]??null}),
      then:(resolve:(value:unknown)=>void)=>resolve({data:rows})};
    return query;
  });
}
it("rechecks the PR at each readiness decision", async () => {
  seed();
  const decide = await loadPipelineTicketStates("project");
  readPr.mockResolvedValue({headSha:sha,state:"open"});
  expect((await decide(ticket)).ready).toBe(true);
  readPr.mockResolvedValue({headSha:"c".repeat(40),state:"open"});
  expect((await decide(ticket)).ready).toBe(false);
  readPr.mockResolvedValue({headSha:sha,state:"closed"});
  expect((await decide(ticket)).ready).toBe(false);
  readPr.mockRejectedValue(new Error("offline"));
  expect((await decide(ticket)).ready).toBe(false);
});
it("finds current evidence behind 2501 unrelated deliveries", async () => {
  seed(2501);
  readPr.mockResolvedValue({headSha:sha,state:"open"});
  const decide = await loadPipelineTicketStates("project");
  expect((await decide(ticket)).ready).toBe(true);
});
it("persists the per-revision state with its deadline and keeps the re-check separate", async () => {
  seed();
  readPr.mockResolvedValue({headSha:sha,state:"open",fromFork:false});
  const decide = await loadPipelineTicketStates("project");
  const state = await decide(ticket);
  expect(state).toMatchObject({ready:true,verificationState:"ready",vulnerabilityRecheck:"untested"});
  expect(updates).toContainEqual(expect.objectContaining({verification_state:"ready",verification_state_deadline_at:null}));
});
it("skips untrusted fork heads even when every check passed", async () => {
  seed();
  readPr.mockResolvedValue({headSha:sha,state:"open",fromFork:true});
  const state = await (await loadPipelineTicketStates("project"))(ticket);
  expect(state).toMatchObject({ready:false,verificationState:"skipped"});
});
