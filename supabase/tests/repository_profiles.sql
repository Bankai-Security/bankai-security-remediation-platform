-- Who may read, approve and change a repository profile. Rolls back at the end.
begin;

insert into auth.users (id, email, raw_user_meta_data) values
  ('00000000-0000-0000-0000-0000000000a1', 'profile-owner@test.local', '{}'), ('00000000-0000-0000-0000-0000000000a2', 'profile-viewer@test.local', '{}'),
  ('00000000-0000-0000-0000-0000000000a3', 'profile-stranger@test.local', '{}');
insert into public.organizations (id, owner_id, name) values ('00000000-0000-0000-0000-0000000000b1', '00000000-0000-0000-0000-0000000000a1', 'Profile Org');
insert into public.teams (id, org_id, name) values ('00000000-0000-0000-0000-0000000000c1', '00000000-0000-0000-0000-0000000000b1', 'T1');
insert into public.org_members (org_id, user_id, role, email) values ('00000000-0000-0000-0000-0000000000b1', '00000000-0000-0000-0000-0000000000a2', 'viewer', 'profile-viewer@test.local');
insert into public.team_members (team_id, user_id, role, email) values ('00000000-0000-0000-0000-0000000000c1', '00000000-0000-0000-0000-0000000000a2', 'viewer', 'profile-viewer@test.local');
insert into public.projects (id, owner_id, name) values ('00000000-0000-0000-0000-0000000000d1', '00000000-0000-0000-0000-0000000000a1', 'Profile project');
insert into public.project_teams (project_id, team_id) values ('00000000-0000-0000-0000-0000000000d1', '00000000-0000-0000-0000-0000000000c1');

-- The worker saves a profile, saves it only once, and cannot change it.
set local role service_role;
insert into public.repository_profiles (id, project_id, repository, commit_sha, profiler_version, profile)
  values ('00000000-0000-0000-0000-0000000000e1', '00000000-0000-0000-0000-0000000000d1', 'o/r', repeat('a', 40), 1, '{"apps":[]}');
insert into public.repository_profiles (project_id, repository, commit_sha, profiler_version, profile)
  values ('00000000-0000-0000-0000-0000000000d1', 'o/r', repeat('a', 40), 1, '{"apps":["other"]}') on conflict do nothing;
do $$ begin
  assert (select count(*) = 1 and bool_and(profile = '{"apps":[]}') from public.repository_profiles), 'a commit has one profile';
  begin update public.repository_profiles set profile = '{}'; raise exception 'the worker changed a profile';
  exception when insufficient_privilege then null; end;
end $$;

-- The owner approves, in their own name only, and cannot touch the profile.
reset role; set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"00000000-0000-0000-0000-0000000000a1"}', true);
do $$ declare changed integer; begin
  update public.repository_profiles set approval = '{"apps":[]}', approved_by = auth.uid(), approved_at = now();
  get diagnostics changed = row_count; assert changed = 1, 'the owner can approve';
  begin update public.repository_profiles set approved_by = '00000000-0000-0000-0000-0000000000a2'; raise exception 'approved in another name';
  exception when insufficient_privilege then null; end;
  begin update public.repository_profiles set profile = '{}'; raise exception 'the owner changed a profile';
  exception when insufficient_privilege then null; end;
  begin insert into public.repository_profiles (project_id, repository, commit_sha, profiler_version, profile)
    values ('00000000-0000-0000-0000-0000000000d1', 'o/r', repeat('b', 40), 1, '{}'); raise exception 'the owner made a profile';
  exception when insufficient_privilege then null; end;
  update public.repository_profiles set approval = null, approved_by = null, approved_at = null;
  get diagnostics changed = row_count; assert changed = 1, 'the owner can withdraw an approval';
end $$;

-- A viewer reads but cannot approve. A stranger sees nothing.
select set_config('request.jwt.claims', '{"sub":"00000000-0000-0000-0000-0000000000a2"}', true);
do $$ declare changed integer; begin
  assert (select count(*) from public.repository_profiles) = 1, 'a viewer can read';
  update public.repository_profiles set approval = '{}', approved_by = auth.uid(), approved_at = now();
  get diagnostics changed = row_count; assert changed = 0, 'a viewer cannot approve';
end $$;
select set_config('request.jwt.claims', '{"sub":"00000000-0000-0000-0000-0000000000a3"}', true);
do $$ begin assert (select count(*) from public.repository_profiles) = 0, 'a stranger sees nothing'; end $$;

rollback;
