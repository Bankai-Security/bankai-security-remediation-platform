-- Authoritative deployment settings travel with the project across devices.
alter table public.projects add column if not exists jenkins_deployment_config jsonb;
