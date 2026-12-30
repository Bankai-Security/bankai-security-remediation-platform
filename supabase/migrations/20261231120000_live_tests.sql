-- One live test of one approved commit: who asked for it, how far it got, and what it found. Its results stay here, apart
-- from findings and tickets. Owners and admins ask for a test, only with an approval of exactly that commit. Only the
-- worker writes what happened. A project has at most one test that is waiting or running.
create table public.live_tests (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references public.projects(id) on delete cascade,
  profile_id uuid not null references public.repository_profiles(id) on delete cascade,
  repository text not null,
  commit_sha text not null check (commit_sha ~ '^[0-9a-f]{40,64}$'),
  status text not null default 'queued' check (status in ('queued', 'running', 'done', 'failed')),
  requested_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  started_at timestamptz,
  finished_at timestamptz,
  result jsonb,
  error text,
  check ((status = 'done') = (result is not null)),
  check ((status = 'failed') = (error is not null)),
  check ((status in ('done', 'failed')) = (finished_at is not null))
);
create unique index live_tests_one_at_a_time_idx on public.live_tests(project_id) where status in ('queued', 'running');
create index live_tests_latest_idx on public.live_tests(project_id, created_at desc);
alter table public.live_tests enable row level security;

revoke all on public.live_tests from anon, authenticated, service_role;
grant select on public.live_tests to authenticated, service_role;
grant insert (project_id, profile_id, repository, commit_sha, requested_by) on public.live_tests to authenticated;
grant update (status, started_at, finished_at, result, error) on public.live_tests to service_role;

create policy "Project members can view live tests"
  on public.live_tests for select
  using (public.project_role(project_id) is not null);

create policy "Owners and admins can ask for a live test of an approved commit"
  on public.live_tests for insert
  with check (
    public.project_role(project_id) in ('owner', 'admin') and requested_by = auth.uid()
    and exists (
      select 1 from public.repository_profiles profile
      where profile.id = profile_id and profile.project_id = live_tests.project_id and profile.repository = live_tests.repository
        and profile.commit_sha = live_tests.commit_sha and profile.approval is not null
    )
  );
