-- Lessons Kido returns at the end of each run (the test and build commands that worked, tools the environment
-- lacks, where the fix went). Kido stores nothing between runs: Bankai keeps them per project and repository and
-- sends the latest back to later runs on the same repository. They never cross projects, so one customer's
-- repository cannot shape another's runs. A lesson holds paths, commands and outcomes, never file contents.
create table public.kido_lessons (
  id bigint generated always as identity primary key,
  project_id uuid not null references public.projects(id) on delete cascade,
  repository text not null,
  ticket_id uuid references public.tickets(id) on delete set null,
  kido_run_id text not null,
  lesson jsonb not null,
  created_at timestamptz not null default now()
);
create index kido_lessons_repository_idx on public.kido_lessons(project_id, repository, created_at desc);
alter table public.kido_lessons enable row level security;
revoke all on public.kido_lessons from anon, authenticated;
grant select, insert, delete on public.kido_lessons to service_role;
