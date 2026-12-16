alter table public.pipeline_runs
  add column if not exists automation_version smallint not null default 0,
  add column if not exists followup_claimed_at timestamptz,
  add column if not exists workflow_configuration jsonb;

-- Follow-up claims never change the successful CI result. Old executions are
-- excluded until deliberately migrated; only new automation_version=1 runs qualify.
create or replace function public.claim_jenkins_followup(p_project uuid, p_device text)
returns setof public.pipeline_runs
language plpgsql security definer set search_path = public as $$
declare
  candidate public.pipeline_runs;
  config jsonb;
begin
  select jenkins_deployment_config into config from public.projects where id = p_project;
  if config is null or config->>'enabled' <> 'true' or config->>'verificationEnabled' <> 'true'
     or coalesce(config->>'jobUrl', '') = '' then return; end if;
  select r.* into candidate from public.pipeline_runs r
    join public.tickets t on t.id = r.ticket_id and t.project_id = r.project_id
    where r.project_id = p_project and r.automation_version = 1
      and r.status = 'completed' and r.conclusion = 'passed'
      and t.github_pr_state = 'open' and t.github_pr_number = r.pull_request_number
      and t.github_fix_commit_sha = r.commit_sha
      and (r.deployment_status is null or r.deployment_status = 'running'
        or (r.deployment_status = 'passed' and (r.verification_status is null or r.verification_status = 'running')))
      and (r.followup_claimed_at is null or r.followup_claimed_at < now() - interval '2 minutes')
    order by r.created_at for update of r skip locked limit 1;
  if candidate.id is null then return; end if;
  return query update public.pipeline_runs set claimed_by = p_device,
    followup_claimed_at = now(), updated_at = now(),
    workflow_configuration = coalesce(workflow_configuration, config)
    where id = candidate.id returning *;
end;
$$;
revoke all on function public.claim_jenkins_followup(uuid, text) from public, anon, authenticated;
grant execute on function public.claim_jenkins_followup(uuid, text) to service_role;
