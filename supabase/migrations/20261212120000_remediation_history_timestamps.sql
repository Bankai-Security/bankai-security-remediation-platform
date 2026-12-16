-- Record when a CVIT was remediated, for the History page and MTTR.
--
-- tickets.completed_at: set when status becomes Done, cleared when it leaves Done.
-- findings.resolved_at: set when bucket becomes Resolved, cleared when it leaves Resolved.
--
-- Both are maintained by BEFORE triggers so every write path (API, jobs, Jira
-- sync, webhooks) gets them for free. Postgres fires same-timing triggers in
-- name order, so the zz_ prefix keeps these after enforce_ticket_completion_gate:
-- a Done that the gate demotes never gets a completion time.

alter table public.tickets add column if not exists completed_at timestamptz;
alter table public.findings add column if not exists resolved_at timestamptz;

-- Backfill: rows that were already Done / Resolved before this migration only
-- have updated_at to go on, so their timestamps are approximate.
update public.tickets set completed_at = updated_at where status = 'Done' and completed_at is null;
update public.findings set resolved_at = updated_at where bucket = 'Resolved' and resolved_at is null;

create index if not exists tickets_project_completed_at_idx on public.tickets (project_id, completed_at);
create index if not exists findings_project_resolved_at_idx on public.findings (project_id, resolved_at);

create or replace function public.set_ticket_completed_at()
returns trigger language plpgsql set search_path = public as $$
begin
  if new.status = 'Done' then
    if tg_op = 'INSERT' or old.status is distinct from 'Done' or new.completed_at is null then
      new.completed_at := coalesce(case when tg_op = 'UPDATE' and old.status = 'Done' then old.completed_at end, now());
    end if;
  else
    new.completed_at := null;
  end if;
  return new;
end;
$$;

drop trigger if exists zz_set_ticket_completed_at on public.tickets;
create trigger zz_set_ticket_completed_at
  before insert or update on public.tickets
  for each row execute function public.set_ticket_completed_at();

create or replace function public.set_finding_resolved_at()
returns trigger language plpgsql set search_path = public as $$
begin
  if new.bucket = 'Resolved' then
    if tg_op = 'INSERT' or old.bucket is distinct from 'Resolved' or new.resolved_at is null then
      new.resolved_at := coalesce(case when tg_op = 'UPDATE' and old.bucket = 'Resolved' then old.resolved_at end, now());
    end if;
  else
    new.resolved_at := null;
  end if;
  return new;
end;
$$;

drop trigger if exists zz_set_finding_resolved_at on public.findings;
create trigger zz_set_finding_resolved_at
  before insert or update on public.findings
  for each row execute function public.set_finding_resolved_at();

comment on column public.tickets.completed_at is 'When the ticket last entered Done; null while not Done. Pre-2026-12-12 values backfilled from updated_at.';
comment on column public.findings.resolved_at is 'When the finding last entered Resolved; null while open. Pre-2026-12-12 values backfilled from updated_at.';
