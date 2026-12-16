-- Automatic remediation loop: when CI, deployment or verification of a remediation PR fails, Kido is sent the
-- failure and commits a fix (or proposes a pipeline change in a setup PR) until all stages pass or the loop stops.
-- The ci_/cd_ columns keep describing the latest pipeline run; these columns describe the loop itself.
alter table public.tickets
  add column if not exists auto_fix_status text not null default 'idle'
    check (auto_fix_status in ('idle','fixing','waiting_setup','rebuilding','stopped')),
  add column if not exists auto_fix_stage text check (auto_fix_stage in ('ci','deploy','verify')),
  add column if not exists auto_fix_setup_pr_url text,
  add column if not exists auto_fix_message text;

-- A merged setup PR resumes every ticket in its project that waits on one.
create index if not exists tickets_auto_fix_waiting_idx on public.tickets(project_id) where auto_fix_status = 'waiting_setup';

-- A CI run that failed for a temporary Jenkins or network reason is re-queued once, without Kido.
alter table public.pipeline_runs add column if not exists auto_rebuilt boolean not null default false;
