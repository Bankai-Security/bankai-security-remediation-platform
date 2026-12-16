alter table public.pipeline_runs
  add column if not exists artifact_digest text,
  add column if not exists artifact_uri text,
  add column if not exists verification_artifact_digest text;
alter table public.pipeline_runs add constraint pipeline_artifact_digest_format
  check (artifact_digest is null or artifact_digest ~ '^sha256:[a-f0-9]{64}$');
alter table public.pipeline_runs add constraint pipeline_verification_digest_format
  check (verification_artifact_digest is null or verification_artifact_digest ~ '^sha256:[a-f0-9]{64}$');
