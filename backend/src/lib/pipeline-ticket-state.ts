import { supabaseAdmin } from "./supabase.js";
import { getPullRequest } from "./github.js";
import { loadGithubCreds } from "./ticketing.js";
import { pipelineReadiness } from "./pipeline-readiness.js";

export async function loadPipelineTicketStates(projectId: string) {
  const {data:project,error:projectError} = await supabaseAdmin.from("projects")
    .select("jenkins_deployment_config,jira_connected_at").eq("id",projectId).single();
  if (projectError) throw projectError;
  let credentials: ReturnType<typeof loadGithubCreds> | undefined;
  return async (ticket: {id:string;github_pr_number:number|null;github_fix_commit_sha?:string|null;github_pr_state:string|null;jira_issue_key:string|null}) => {
    const pr = ticket.github_pr_number ? await (async () => {
      credentials ??= loadGithubCreds(supabaseAdmin, projectId);
      const github = await credentials;
      return github ? getPullRequest(github.creds, ticket.github_pr_number!) : null;
    })().catch(() => null) : null;
    const liveSha = pr?.headSha ?? null;
    const ticketRuns = () => supabaseAdmin.from("pipeline_runs")
      .select("id,ticket_id,commit_sha,status,conclusion,deployment_status,verification_status,verification_report,artifact_digest,artifact_manifest_digest,verification_artifact_digest,verification_commit_sha,jenkins_build_url,html_url,verification_build_url,created_at")
      .eq("project_id",projectId).eq("ticket_id",ticket.id);
    const [recent, revision] = await Promise.all([
      ticketRuns().order("created_at",{ascending:false}).limit(20),
      liveSha ? ticketRuns().eq("commit_sha",liveSha).maybeSingle() : {data:null,error:null},
    ]);
    if (recent.error || revision.error) throw recent.error ?? revision.error;
    const history = recent.data ?? [];
    const current = revision.data;
    const receipts = current ? await supabaseAdmin.from("pipeline_evidence_deliveries")
      .select("run_id,destination,status,external_url,last_error").eq("project_id",projectId).eq("run_id",current.id)
      : {data:[],error:null};
    if (receipts.error) throw receipts.error;
    const evidence = receipts.data ?? [];
    const github = evidence.find(item=>item.destination==="github");
    const jira = evidence.find(item=>item.destination==="jira");
    const jiraRequired = Boolean(project?.jira_connected_at && ticket.jira_issue_key);
    const deploymentReady = Boolean(project?.jenkins_deployment_config?.enabled);
    const readiness = pipelineReadiness({currentSha:liveSha,runSha:current?.commit_sha??null,
      prOpen:pr?.state==="open",ci:current?.conclusion??null,deployment:current?.deployment_status??null,
      verification:current?.verification_report?.verificationState === "limited" ? "limited" : current?.verification_status??null,artifactDigest:current?.artifact_digest??null,
      observedDigest:current?.verification_artifact_digest??null,observedSha:current?.verification_commit_sha??null,
      githubEvidence:github?.status??null,jiraRequired,jiraEvidence:jira?.status??null,
      artifactProvenance:current?.artifact_manifest_digest??null});
    return { ...readiness, ...(!pr && ticket.github_pr_number ? {reason:"Could not confirm the current PR revision"} : {}), commitSha:liveSha,
      deploymentConfigured:deploymentReady,
      evidence:evidence.map(item=>({destination:item.destination,status:item.status,url:item.external_url,error:item.last_error})),
      history:history.slice(0,20).map(run=>({runId:run.id,commitSha:run.commit_sha,ci:run.conclusion??run.status,
        deployment:run.deployment_status,verification:run.verification_status,artifactDigest:run.artifact_digest,
        buildUrl:run.jenkins_build_url??run.html_url,verificationBuildUrl:run.verification_build_url,superseded:Boolean(liveSha && run.commit_sha!==liveSha)})) };
  };
}
