-- Persisted per-ticket, per-head-SHA verification state (docs/remediation-verification-states.md).
-- Additive only: existing readers keep using the stage columns.
alter table public.pipeline_runs
  add column if not exists verification_state text check (verification_state in ('queued','ci_running','ci_failed','ci_passed',
    'deploying','deploy_failed','deployed','verifying','verify_failed','limited','verified','evidence_publishing','ready',
    'infra_error','timed_out','superseded','not_configured','skipped')),
  add column if not exists verification_state_deadline_at timestamptz,
  add column if not exists verification_state_reason text,
  add column if not exists verification_state_changed_at timestamptz,
  -- Result of a test or scan linked to the original finding: {status, commitSha, findingId, evidenceUrl}.
  add column if not exists vulnerability_recheck jsonb;

-- Lets a reconciler find runs whose non-terminal state has outlived its deadline.
create index if not exists pipeline_runs_verification_deadline_idx on public.pipeline_runs(verification_state_deadline_at)
  where verification_state_deadline_at is not null;
