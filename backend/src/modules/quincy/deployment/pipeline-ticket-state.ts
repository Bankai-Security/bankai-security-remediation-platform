import { supabaseAdmin } from "../../../lib/supabase.js";
import { getPullRequest } from "../../integrations/github/github.js";
import { loadGithubCreds } from "../../integrations/github/credentials.js";
import { canRebuildWithoutImage, deriveVerificationState, vulnerabilityRecheck } from "../verification/remediation-verification-state.js";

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
      .select("id,ticket_id,commit_sha,status,conclusion,failure_summary,deployment_status,verification_status,verification_report,artifact_digest,artifact_manifest_digest,artifact_uri,automation_version,verification_artifact_digest,verification_commit_sha,jenkins_build_url,html_url,verification_build_url,created_at,claimed_at,completed_at,deployment_started_at,deployment_completed_at,verification_started_at,verification_completed_at,verification_state,verification_state_deadline_at,verification_state_reason,vulnerability_recheck")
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
    const decision = !ticket.github_pr_number
      ? {state:"queued" as const, label:"Waiting for a remediation pull request", reason:"No remediation pull request yet", deadlineAt:null, nextAction:undefined}
      : deriveVerificationState({now:new Date(),
      pr:pr ? {open:pr.state === "open", headSha:liveSha, fromFork:pr.fromFork === true} : null, run:current ?? null,
      deploymentConfigured:deploymentReady, verificationConfigured:project?.jenkins_deployment_config?.verificationEnabled === true,
      githubEvidence:github?.status ?? null, jiraRequired, jiraEvidence:jira?.status ?? null});
    if (current && (current.verification_state !== decision.state || current.verification_state_deadline_at !== decision.deadlineAt
      || current.verification_state_reason !== decision.reason)) {
      // Compare-and-set on the loaded state so concurrent readers never overwrite a newer transition.
      let write = supabaseAdmin.from("pipeline_runs").update({verification_state:decision.state, verification_state_deadline_at:decision.deadlineAt,
        verification_state_reason:decision.reason, verification_state_changed_at:new Date().toISOString()}).eq("id", current.id);
      write = current.verification_state == null ? write.is("verification_state", null) : write.eq("verification_state", current.verification_state);
      await write;
    }
    return { ready:decision.state === "ready", reason:decision.reason, verificationState:decision.state, verificationLabel:decision.label,
      deadlineAt:decision.deadlineAt, nextAction:decision.nextAction ?? null,
      vulnerabilityRecheck:current ? vulnerabilityRecheck(current.commit_sha, current.vulnerability_recheck ?? null) : "untested", commitSha:liveSha,
      deploymentConfigured:deploymentReady,
      // Only meaningful while the ticket shows CI passed; the card combines it with ci_status.
      ciRebuildable:canRebuildWithoutImage(deploymentReady, "passed", current ?? null),
      evidence:evidence.map(item=>({destination:item.destination,status:item.status,url:item.external_url,error:item.last_error})),
      history:history.slice(0,20).map(run=>({runId:run.id,commitSha:run.commit_sha,ci:run.conclusion??run.status,
        deployment:run.deployment_status,verification:run.verification_status,artifactDigest:run.artifact_digest,
        buildUrl:run.jenkins_build_url??run.html_url,verificationBuildUrl:run.verification_build_url,superseded:Boolean(liveSha && run.commit_sha!==liveSha)})) };
  };
}
