alter table public.pipeline_runs add column if not exists artifact_manifest_digest text;

create table public.pipeline_stage_attempts (
  id bigint generated always as identity primary key,
  run_id uuid not null references public.pipeline_runs(id) on delete cascade,
  stage text not null,
  status text not null,
  commit_sha text,
  artifact_digest text,
  environment text,
  build_url text,
  recorded_at timestamptz not null default now()
);
alter table public.pipeline_stage_attempts enable row level security;
create index pipeline_stage_attempts_run_id_idx on public.pipeline_stage_attempts(run_id, id);
create function public.record_pipeline_stage_transition() returns trigger language plpgsql
set search_path = public as $$
begin
  if new.deployment_status is distinct from old.deployment_status and new.deployment_status is not null then
    insert into pipeline_stage_attempts(run_id, stage, status, commit_sha, artifact_digest, environment, build_url)
    values(new.id, 'deployment', new.deployment_status, new.commit_sha, new.artifact_digest, new.verification_expected_environment, new.deployment_build_url);
  end if;
  if new.verification_status is distinct from old.verification_status and new.verification_status is not null then
    insert into pipeline_stage_attempts(run_id, stage, status, commit_sha, artifact_digest, environment, build_url)
    values(new.id, 'verification', new.verification_status, new.commit_sha, new.verification_artifact_digest, new.verification_environment, new.verification_build_url);
  end if;
  return new;
end;
$$;
create trigger pipeline_stage_transition after update of deployment_status, verification_status on public.pipeline_runs
for each row execute function public.record_pipeline_stage_transition();

create or replace function public.claim_jenkins_followup(p_project uuid, p_device text)
returns setof public.pipeline_runs
language plpgsql security definer set search_path = public as $$
declare
  candidate public.pipeline_runs;
  config jsonb;
begin
  select jenkins_deployment_config into config from public.projects where id = p_project;
  if config is null or coalesce(config->>'enabled', 'false') <> 'true'
     or coalesce(config->>'verificationEnabled', 'false') <> 'true' or coalesce(config->>'jobUrl', '') = '' then return; end if;

  select r.* into candidate from public.pipeline_runs r
    join public.tickets t on t.id = r.ticket_id and t.project_id = r.project_id
    where r.project_id = p_project and r.automation_version = 1
      and r.artifact_manifest_digest is not null and r.artifact_digest is not null and r.artifact_uri is not null
      and r.status = 'completed' and r.conclusion = 'passed'
      and t.github_pr_state = 'open' and t.github_pr_number = r.pull_request_number
      and t.github_fix_commit_sha = r.commit_sha
      and (r.deployment_status is null or r.deployment_status = 'running'
        or (r.deployment_status = 'needs_review' and r.deployment_build_url is null
          and r.artifact_manifest_digest is not null and r.artifact_digest is not null and r.artifact_uri is not null)
        or (config->>'verificationEnabled' = 'true' and r.deployment_status = 'passed'
          and (r.verification_status is null or r.verification_status in ('running', 'needs_review'))))
      and (r.followup_claimed_at is null or r.followup_claimed_at < now() - interval '2 minutes')
    order by r.created_at for update of r skip locked limit 1;
  if candidate.id is null then return; end if;
  return query update public.pipeline_runs set claimed_by = p_device,
    followup_claimed_at = now(), updated_at = now(),
    deployment_status = case when deployment_status = 'needs_review' and deployment_build_url is null then null else deployment_status end,
    deployment_error = case when deployment_status = 'needs_review' and deployment_build_url is null then null else deployment_error end,
    verification_status = case when config->>'verificationEnabled' = 'true' and deployment_status = 'passed' and verification_status = 'needs_review' then null else verification_status end,
    verification_environment = case when config->>'verificationEnabled' = 'true' and deployment_status = 'passed' and verification_status = 'needs_review' then null else verification_environment end,
    verification_commit_sha = case when config->>'verificationEnabled' = 'true' and deployment_status = 'passed' and verification_status = 'needs_review' then null else verification_commit_sha end,
    verification_artifact_digest = case when config->>'verificationEnabled' = 'true' and deployment_status = 'passed' and verification_status = 'needs_review' then null else verification_artifact_digest end,
    verification_report = case when config->>'verificationEnabled' = 'true' and deployment_status = 'passed' and verification_status = 'needs_review' then null else verification_report end,
    verification_build_url = case when config->>'verificationEnabled' = 'true' and deployment_status = 'passed' and verification_status = 'needs_review' then null else verification_build_url end,
    verification_started_at = case when config->>'verificationEnabled' = 'true' and deployment_status = 'passed' and verification_status = 'needs_review' then null else verification_started_at end,
    verification_completed_at = case when config->>'verificationEnabled' = 'true' and deployment_status = 'passed' and verification_status = 'needs_review' then null else verification_completed_at end,
    workflow_configuration = case when candidate.deployment_started_at is null then config else coalesce(candidate.workflow_configuration, config) end
    where id = candidate.id returning *;
end;
$$;
revoke all on function public.claim_jenkins_followup(uuid, text) from public, anon, authenticated;
grant execute on function public.claim_jenkins_followup(uuid, text) to service_role;
