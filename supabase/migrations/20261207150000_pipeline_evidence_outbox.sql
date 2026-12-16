create table if not exists public.pipeline_evidence_deliveries (
  id uuid primary key default gen_random_uuid(),
  run_id uuid not null references public.pipeline_runs(id) on delete cascade,
  project_id uuid not null references public.projects(id) on delete cascade,
  destination text not null check (destination in ('github','jira')),
  payload jsonb not null,
  payload_hash text not null,
  status text not null default 'queued' check (status in ('queued','sending','published','failed')),
  attempts integer not null default 0,
  next_attempt_at timestamptz not null default now(),
  lease_token uuid,
  lease_until timestamptz,
  external_id text,
  external_url text,
  last_error text,
  updated_at timestamptz not null default now(),
  unique(run_id,destination)
);
alter table public.pipeline_evidence_deliveries enable row level security;
-- Only server workers can read or write delivery payloads and provider results.
revoke all on public.pipeline_evidence_deliveries from anon, authenticated;
grant all on public.pipeline_evidence_deliveries to service_role;

create or replace function public.enqueue_pipeline_evidence(p_run uuid, p_project uuid, p_destination text, p_payload jsonb, p_hash text)
returns void language sql security definer set search_path=public as $$
  insert into public.pipeline_evidence_deliveries(run_id,project_id,destination,payload,payload_hash)
  values(p_run,p_project,p_destination,p_payload,p_hash)
  on conflict(run_id,destination) do update set payload=excluded.payload,payload_hash=excluded.payload_hash,
    status='queued',attempts=0,next_attempt_at=now(),lease_token=null,lease_until=null,last_error=null,updated_at=now()
  where pipeline_evidence_deliveries.payload_hash <> excluded.payload_hash;
$$;
create or replace function public.claim_pipeline_evidence()
returns setof public.pipeline_evidence_deliveries language plpgsql security definer set search_path=public as $$
declare candidate uuid;
begin
  select id into candidate from public.pipeline_evidence_deliveries
    where status <> 'published' and next_attempt_at <= now() and (lease_until is null or lease_until < now())
    order by next_attempt_at for update skip locked limit 1;
  if candidate is null then return; end if;
  return query update public.pipeline_evidence_deliveries set status='sending',lease_token=gen_random_uuid(),
    lease_until=now()+interval '2 minutes',attempts=attempts+1,updated_at=now() where id=candidate returning *;
end;
$$;
revoke all on function public.enqueue_pipeline_evidence(uuid,uuid,text,jsonb,text) from public,anon,authenticated;
revoke all on function public.claim_pipeline_evidence() from public,anon,authenticated;
grant execute on function public.enqueue_pipeline_evidence(uuid,uuid,text,jsonb,text) to service_role;
grant execute on function public.claim_pipeline_evidence() to service_role;
