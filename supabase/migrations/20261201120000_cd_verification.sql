alter table public.pipeline_runs
  add column if not exists verification_status text
    check (verification_status in ('not_configured','queued','running','passed','failed','needs_review','cancelled')),
  add column if not exists verification_environment text,
  add column if not exists verification_expected_environment text,
  add column if not exists verification_build_url text,
  add column if not exists verification_device_id text,
  add column if not exists verification_commit_sha text,
  add column if not exists verification_report jsonb,
  add column if not exists verification_started_at timestamptz,
  add column if not exists verification_completed_at timestamptz;

alter table public.tickets
  add column if not exists cd_verification_status text not null default 'not_configured'
    check (cd_verification_status in ('not_configured','queued','running','passed','failed','needs_review','cancelled')),
  add column if not exists cd_verification_environment text,
  add column if not exists cd_verification_error text;
