create table public.jenkins_repository_grants (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references public.projects(id) on delete cascade,
  repository_id bigint not null, repository_name text not null,
  controller_url text not null, secret_hash text not null unique,
  secret_enc text not null,
  revoked_at timestamptz, created_at timestamptz not null default now()
);
create unique index jenkins_repository_grants_binding_idx
  on public.jenkins_repository_grants(project_id,repository_id,controller_url);
alter table public.jenkins_repository_grants enable row level security;
revoke all on public.jenkins_repository_grants from anon,authenticated;
grant all on public.jenkins_repository_grants to service_role;
