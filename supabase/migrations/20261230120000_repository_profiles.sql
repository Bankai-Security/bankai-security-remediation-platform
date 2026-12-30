-- How a repository is built and run, for one commit, as a scan worked it out. It holds names and commands Bankai put
-- together, never settings' values or file contents. A person's approval sits beside the guess and never changes it:
-- signed-in users may update the approval columns only, and nobody may update the profile. A new commit gets a new row,
-- so an approval never covers code nobody looked at.
create table public.repository_profiles (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references public.projects(id) on delete cascade,
  repository text not null,
  commit_sha text not null check (commit_sha ~ '^[0-9a-f]{40,64}$'),
  profiler_version integer not null,
  profile jsonb not null,
  created_at timestamptz not null default now(),
  approval jsonb,
  approved_by uuid references auth.users(id) on delete set null,
  approved_at timestamptz,
  unique (project_id, repository, commit_sha, profiler_version),
  check ((approval is null) = (approved_at is null)),
  check (approval is not null or approved_by is null)
);
create index repository_profiles_latest_idx on public.repository_profiles(project_id, repository, created_at desc);
alter table public.repository_profiles enable row level security;

revoke all on public.repository_profiles from anon, authenticated, service_role;
grant select, insert, delete on public.repository_profiles to service_role;
grant select on public.repository_profiles to authenticated;
grant update (approval, approved_by, approved_at) on public.repository_profiles to authenticated;

create policy "Project members can view repository profiles"
  on public.repository_profiles for select
  using (public.project_role(project_id) is not null);

create policy "Owners and admins can approve repository profiles"
  on public.repository_profiles for update
  using (public.project_role(project_id) in ('owner', 'admin'))
  with check (public.project_role(project_id) in ('owner', 'admin') and (approval is null or approved_by = auth.uid()));
