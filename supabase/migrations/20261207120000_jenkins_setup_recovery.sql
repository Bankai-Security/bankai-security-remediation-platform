-- Setup failures are resumable; ambiguous execution failures are not.
alter table public.pipeline_runs
  add column if not exists setup_blocked boolean not null default false;
create index if not exists pipeline_runs_setup_blocked_idx
  on public.pipeline_runs(project_id) where setup_blocked;
