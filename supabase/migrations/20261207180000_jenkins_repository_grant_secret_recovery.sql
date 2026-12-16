-- Older workspaces may have applied the initial grant migration before
-- encrypted enrollment secrets were persisted. A hash cannot be reversed, so
-- revoke those grants and let the next Bankai reconciliation issue a fresh one.
alter table public.jenkins_repository_grants
  add column if not exists secret_enc text;

alter table public.jenkins_repository_grants
  alter column secret_enc drop not null;

update public.jenkins_repository_grants
set revoked_at = coalesce(revoked_at, now())
where secret_enc is null and revoked_at is null;
